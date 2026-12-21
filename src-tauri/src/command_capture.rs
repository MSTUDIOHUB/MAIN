//! Bounded diagnostics for ordinary shell commands. Structured consumers
//! (screenshots, isolated-test stdout, login environment, etc.) keep their
//! exact, prefix-only readers.
use crate::{terminal_credentials, CapturedPipe, COMMAND_OUTPUT_LIMIT_BYTES as LIMIT};
use regex::bytes::Regex;
use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read};
use std::sync::OnceLock;

const HEAD: usize = LIMIT * 5 / 8;
const TAIL: usize = LIMIT / 4;
const EXCERPTS: usize = LIMIT - HEAD - TAIL - 256;
const GAP: &[u8] = b"\n[... output omitted ...]\n";
const WITHHELD: &str = "[Command output withheld: incomplete or sensitive record]";

fn is_diagnostic(line: &[u8]) -> bool {
    static PATTERN: OnceLock<Regex> = OnceLock::new();
    line.len() >= 5 && PATTERN.get_or_init(|| Regex::new(
        r"(?i-u)\b(?:error|fatal|failed|failure|exception|panic|traceback|assertion|expected|actual)\b|错误|失败"
    ).expect("diagnostic markers")).is_match(line)
}

#[derive(Default)]
struct Overflow {
    tail: VecDeque<u8>,
    excerpts: Vec<u8>,
    skipped: bool,
    following: usize,
}

impl Overflow {
    // Move only complete lines between windows. Never retain a suffix whose
    // credential name, escape sequence or opening quote was discarded.
    fn push(&mut self, line: &[u8]) {
        while !self.tail.is_empty() && self.tail.len() + line.len() > TAIL {
            let count = self
                .tail
                .iter()
                .position(|b| *b == b'\n')
                .map_or(self.tail.len(), |i| i + 1);
            let first = if self.tail.as_slices().0.len() < count {
                self.tail.make_contiguous()
            } else {
                self.tail.as_slices().0
            };
            Self::excerpt(
                &mut self.excerpts,
                &mut self.skipped,
                &mut self.following,
                &first[..count],
            );
            self.tail.drain(..count);
        }
        if line.len() <= TAIL {
            self.tail.extend(line);
        } else {
            Self::excerpt(
                &mut self.excerpts,
                &mut self.skipped,
                &mut self.following,
                line,
            );
        }
    }

    fn excerpt(out: &mut Vec<u8>, skipped: &mut bool, following: &mut usize, line: &[u8]) {
        let diagnostic = is_diagnostic(line);
        if (diagnostic || *following > 0) && out.len() + GAP.len() + line.len() <= EXCERPTS {
            if *skipped {
                out.extend_from_slice(GAP);
            }
            out.extend_from_slice(line);
            *skipped = false;
        } else {
            *skipped = true;
        }
        *following = if diagnostic {
            2
        } else {
            following.saturating_sub(1)
        };
    }
}

// After the line limit we can still safely discard a continuing opaque
// value. Another field or escape can introduce a multiline credential whose
// label would be discarded. Drain the pipe in either case, without retaining
// a second copy of the line or letting the writer block.
fn discard_continuation(reader: &mut impl BufRead, prefix: &[u8]) -> std::io::Result<bool> {
    let atom = |b: &u8| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.');
    // Look back past the longest standalone credential flag. A cut inside a
    // new word at the seam is not enough to establish a safe continuation.
    let mut simple = prefix.iter().rev().take(32).all(atom);
    loop {
        let buf = reader.fill_buf()?;
        if buf.is_empty() {
            return Ok(simple);
        }
        let newline = buf.iter().position(|&b| b == b'\n');
        let end = newline.unwrap_or(buf.len());
        simple = simple && buf[..end].iter().all(atom);
        reader.consume(end + usize::from(newline.is_some()));
        if newline.is_some() {
            return Ok(simple);
        }
    }
}

pub(super) fn read(reader: impl Read) -> CapturedPipe {
    let mut reader = BufReader::new(reader);
    let mut prefix = Vec::new();
    let mut overflow = None;
    let mut line = Vec::new();
    let mut truncated = false;
    let mut unsafe_stream = false;
    loop {
        line.clear();
        let count = match reader
            .by_ref()
            .take((LIMIT + 1) as u64)
            .read_until(b'\n', &mut line)
        {
            Ok(0) => break,
            Ok(n) => n,
            Err(_) => {
                truncated = true;
                break;
            }
        };
        if terminal_credentials::unsafe_command_record(&line) {
            unsafe_stream = true;
        }
        if count > LIMIT {
            // Drain pathological lines without allocating in proportion to
            // their length. A cut through an unknown secret is not recoverable.
            if !line.ends_with(b"\n") {
                match discard_continuation(&mut reader, &line) {
                    Ok(simple) => unsafe_stream |= !simple,
                    Err(_) => {
                        unsafe_stream = true;
                        break;
                    }
                }
            }
            line.clear();
            line.extend_from_slice(GAP);
            truncated = true;
        }
        if overflow.is_none() && prefix.len() + line.len() <= LIMIT {
            prefix.extend_from_slice(&line);
            continue;
        }
        let more = overflow.get_or_insert_with(|| {
            let boundary = prefix[..prefix.len().min(HEAD)]
                .iter()
                .rposition(|b| *b == b'\n')
                .map_or(0, |i| i + 1);
            let mut more = Overflow::default();
            for record in prefix[boundary..].split_inclusive(|b| *b == b'\n') {
                more.push(record);
            }
            prefix.truncate(boundary);
            more
        });
        more.push(&line);
    }
    if unsafe_stream {
        return CapturedPipe {
            text: WITHHELD.into(),
            truncated: true,
        };
    }
    if let Some(more) = overflow {
        prefix.extend_from_slice(&more.excerpts);
        if more.skipped {
            prefix.extend_from_slice(GAP);
        }
        prefix.extend(more.tail);
        truncated = true;
    }
    let clean = terminal_credentials::redact_command(&String::from_utf8_lossy(&prefix));
    if clean.len() > LIMIT {
        return CapturedPipe {
            text: WITHHELD.into(),
            truncated: true,
        };
    }
    CapturedPipe {
        text: clean,
        truncated,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    #[test]
    fn retains_short_output_and_diagnostics_between_disjoint_windows() {
        let short = "a\r\n输出  \n";
        let output = read(short.as_bytes());
        assert_eq!(output.text, short);
        assert!(!output.truncated);
        let stream = format!(
            "start\n{}mid.rs:20: error missing\nmore context\n{}end\n",
            "noise\n".repeat(200_000),
            "padding\n".repeat(70_000)
        );
        let output = read(Cursor::new(stream));
        assert!(output.truncated && output.text.len() <= LIMIT);
        assert!(output.text.starts_with("start\n") && output.text.ends_with("end\n"));
        assert!(output
            .text
            .contains("mid.rs:20: error missing\nmore context"));
        assert!(output.text.contains("output omitted"));
    }

    #[test]
    fn withholds_ambiguous_multiline_values_even_if_the_label_would_be_evicted() {
        for label in [
            "API_KEY=",
            "AUTHORIZATION: Bearer",
            "token=part\\",
            "-----BEGIN SSH PRIVATE KEY-----",
        ] {
            let input = format!(
                "{}{}\n{}error: secret-suffix\n",
                "noise\n".repeat(200_000),
                label,
                "padding\n".repeat(60_000)
            );
            assert_eq!(read(Cursor::new(input)).text, WITHHELD);
        }
        assert!(!read(b"API_KEY=[REDACTED]suffix\n".as_slice())
            .text
            .contains("suffix"));
    }

    #[test]
    fn ambiguous_quoted_and_cli_values_cannot_expose_their_next_line() {
        for stream in [
            "API_KEY=\"start\nprivate-suffix\"\n",
            "--password 'first\nprivate-suffix'\n",
            "--accessToken\nprivate-suffix\n",
            "--token \"escaped\\\"quote\r\nprivate-suffix\"\r\n",
            "Authorization: Bearer \"first\nprivate-suffix\"\n",
            "client_secret: |-\n  private-suffix\n",
        ] {
            let result = read(stream.as_bytes());
            assert_eq!(result.text, WITHHELD);
            assert!(result.truncated);
        }
        let safe =
            read(b"API_KEY=\"safe\\\"value\"\n--refresh-token demo\nerror: proof\n".as_slice());
        assert!(!safe.truncated);
        assert!(safe.text.ends_with("error: proof\n"));
        assert!(!safe.text.contains("demo") && !safe.text.contains("value"));
    }

    #[test]
    fn also_checks_discarded_suffixes_and_standalone_authorization_schemes() {
        for input in [
            format!("{} API_KEY=\nfake-value\n", "x".repeat(LIMIT + 80)),
            format!("{} API_KEY=\nfake-value\n", "x".repeat(LIMIT - 4)),
            format!(
                "{} password=\"{}\nfake-value\n",
                "x".repeat(LIMIT + 2),
                "x".repeat(LIMIT + 3)
            ),
            format!(
                "{}Bearer\nerror: fake-value\n{}",
                "row\n".repeat(240_000),
                "row\n".repeat(150_000)
            ),
        ] {
            let capture = read(Cursor::new(input));
            assert!(capture.truncated && !capture.text.contains("fake-value"));
        }
        let simple = read(Cursor::new(format!(
            "{}\nerror: after long line\n",
            "x".repeat(LIMIT * 3)
        )));
        assert!(simple.truncated && simple.text.ends_with("error: after long line\n"));
    }

    #[test]
    fn never_keeps_partial_credentials_across_reads_gaps_or_huge_lines() {
        let input = format!("{}--accessToken private-alpha\n{}error: API_KEY=private-beta\n{}password={}\nactual failure\n",
            " ".repeat(8184), "a\n".repeat(550_000), "b\n".repeat(200_000), "private-gamma".repeat(90_000));
        let output = read(Cursor::new(input));
        assert!(output.truncated);
        assert!(!output.text.contains("private-"));
        assert!(output.text.ends_with("actual failure\n"));
        assert_eq!(
            read(b"-----BEGIN PRIVATE KEY-----\nsecret\n".as_slice()).text,
            WITHHELD
        );
    }
}
