use regex::Regex;
use serde::{Deserialize, Serialize};
use std::sync::OnceLock;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TextQualityReport {
    pub char_count: usize,
    pub non_ws_count: usize,
    pub readable_ratio: f32,
    pub replacement_count: usize,
    pub pua_count: usize,
    pub control_count: usize,
    pub cid_artifact_count: usize,
    pub mojibake_ratio: f32,
    pub is_empty: bool,
    pub is_garbled: bool,
    pub score: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

fn cid_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\(cid:\d+\)").expect("valid cid regex"))
}

fn is_pua(ch: char) -> bool {
    matches!(ch as u32, 0xE000..=0xF8FF | 0xF0000..=0xFFFFD | 0x100000..=0x10FFFD)
}

fn is_cjk_or_ea(ch: char) -> bool {
    matches!(
        ch as u32,
        0x2E80..=0x2EFF
            | 0x3000..=0x303F // CJK symbols & punctuation
            | 0x3040..=0x30FF // Hiragana / Katakana
            | 0x3100..=0x312F // Bopomofo
            | 0x3130..=0x318F // Hangul compat
            | 0x3200..=0x33FF // Enclosed CJK / compat
            | 0x3400..=0x4DBF // CJK Ext A
            | 0x4E00..=0x9FFF // CJK Unified
            | 0xAC00..=0xD7AF // Hangul Syllables
            | 0xF900..=0xFAFF // CJK Compat Ideographs
            | 0xFE30..=0xFE4F // CJK Compat Forms
            | 0xFF00..=0xFFEF // Halfwidth / Fullwidth
            | 0x20000..=0x323AF // CJK Ext B..I
    )
}

fn is_readable_char(ch: char) -> bool {
    if ch.is_ascii() {
        return (' '..='~').contains(&ch);
    }
    if is_cjk_or_ea(ch) {
        return true;
    }
    // Common typography punctuation (dashes, quotes, ellipsis, bullets, arrows, math, currency)
    if matches!(
        ch,
        '\u{00A0}'..='\u{00BF}'
            | '\u{2000}'..='\u{206F}'
            | '\u{20A0}'..='\u{20CF}'
            | '\u{2100}'..='\u{21FF}'
            | '\u{2200}'..='\u{22FF}'
            | '\u{2500}'..='\u{25FF}'
            | '\u{2600}'..='\u{26FF}'
            | '\u{2700}'..='\u{27BF}'
    ) {
        // Note: U+0080..=U+00BF is handled separately for mojibake; don't mark U+0080..=U+009F readable.
        return !matches!(ch as u32, 0x0080..=0x009F);
    }
    // Latin-1/Extended letters, Greek, Cyrillic, Arabic, Hebrew, Thai, Devanagari, etc.
    if matches!(
        ch as u32,
        0x00C0..=0x024F
            | 0x0370..=0x052F
            | 0x0590..=0x06FF
            | 0x0900..=0x097F
            | 0x0E00..=0x0E7F
            | 0x1E00..=0x1EFF
    ) {
        return true;
    }
    ch.is_alphanumeric() && !is_pua(ch)
}

/// Detect common UTF-8-interpreted-as-Latin1 mojibake characters and C1 controls.
fn count_mojibake_signals(text: &str) -> usize {
    let chars: Vec<char> = text.chars().collect();
    let mut hits = 0usize;
    for i in 0..chars.len() {
        let ch = chars[i];
        let code = ch as u32;
        if (0x0080..=0x009F).contains(&code) {
            hits += 1;
            continue;
        }
        // Classic UTF-8-as-Latin1 byte lead markers (Ã, Â, æ, ç, è, é, å, ä, ö, ü, ï, ð, ñ)
        // followed by a Latin-1 symbol/control/non-ASCII continuation byte.
        let is_lead = matches!(
            ch,
            'Ã' | 'Â' | 'æ' | 'ç' | 'è' | 'é' | 'å' | 'ä' | 'ë' | 'ì' | 'í' | 'î' | 'ï' | 'ð' | 'ñ' | 'ò' | 'ó' | 'ô' | 'õ' | 'ö' | 'ø' | 'ù' | 'ú' | 'û' | 'ü' | 'ý' | 'þ' | 'ÿ'
        );
        if is_lead {
            if let Some(&next) = chars.get(i + 1) {
                let nc = next as u32;
                let looks_like_cont = (0x0080..=0x00BF).contains(&nc)
                    || matches!(next, 'œ' | 'š' | 'ž' | 'Ÿ' | 'ƒ' | '€' | '‚' | '„' | '…' | '†' | '‡' | '‰' | '‹' | '›' | '™' | '¢' | '£' | '¤' | '¥' | '¦' | '§' | '¨' | '©' | 'ª' | '«' | '¬' | '®' | '¯' | '°' | '±' | '²' | '³' | '´' | 'µ' | '¶' | '·' | '¸' | '¹' | 'º' | '»' | '¼' | '½' | '¾' | '¿');
                if looks_like_cont {
                    hits += 2;
                    continue;
                }
            }
        }
        // Isolated Latin-1 currency/symbol soup adjacent to another Latin-1 extended char.
        if (0x00A1..=0x00BF).contains(&code)
            && !matches!(ch, '°' | '±' | '·' | '×' | '÷' | '©' | '®' | '§' | '£' | '¥' | '«' | '»' | '¿' | '¡')
        {
            let prev_ext = i > 0 && (0x0080..=0x00FF).contains(&(chars[i - 1] as u32));
            let next_ext = chars.get(i + 1).is_some_and(|&c| (0x0080..=0x00FF).contains(&(c as u32)));
            if prev_ext || next_ext {
                hits += 1;
            }
        }
    }
    hits
}

fn looks_like_raw_pdf_binary(text: &str) -> bool {
    let sample = text.trim_start();
    if sample.starts_with("%PDF-") {
        return true;
    }
    let marker_count = ["endobj", "endstream", "/FlateDecode", "/Type /Page", "xref"]
        .iter()
        .filter(|m| text.contains(**m))
        .count();
    marker_count >= 3
}

pub fn evaluate_text_quality(text: &str) -> TextQualityReport {
    let mut char_count = 0usize;
    let mut non_ws_count = 0usize;
    let mut readable_count = 0usize;
    let mut replacement_count = 0usize;
    let mut pua_count = 0usize;
    let mut control_count = 0usize;

    for ch in text.chars() {
        char_count += 1;
        if ch.is_whitespace() {
            continue;
        }
        non_ws_count += 1;
        if ch == '\u{FFFD}' {
            replacement_count += 1;
        } else if is_pua(ch) {
            pua_count += 1;
        } else if ch.is_control() && !matches!(ch, '\n' | '\r' | '\t') {
            control_count += 1;
        } else if is_readable_char(ch) {
            readable_count += 1;
        }
    }

    if non_ws_count == 0 {
        return TextQualityReport {
            char_count,
            non_ws_count: 0,
            readable_ratio: 0.0,
            replacement_count,
            pua_count,
            control_count,
            cid_artifact_count: 0,
            mojibake_ratio: 0.0,
            is_empty: true,
            is_garbled: false,
            score: 0.0,
            reason: Some("empty".into()),
        };
    }

    let cid_artifact_count = cid_regex().find_iter(text).count();
    let mojibake_hits = count_mojibake_signals(text);
    let denom = non_ws_count as f32;
    let readable_ratio = (readable_count as f32 / denom).clamp(0.0, 1.0);
    let replacement_ratio = replacement_count as f32 / denom;
    let pua_ratio = pua_count as f32 / denom;
    let control_ratio = control_count as f32 / denom;
    let cid_ratio = (cid_artifact_count * 6) as f32 / denom;
    let mojibake_ratio = (mojibake_hits as f32 / denom).clamp(0.0, 1.0);

    let mut reason: Option<String> = None;
    if looks_like_raw_pdf_binary(text) {
        reason = Some("raw PDF binary stream detected".into());
    } else if replacement_ratio > 0.05 || (replacement_count >= 4 && replacement_ratio > 0.02) {
        reason = Some(format!(
            "excessive replacement characters ({replacement_count}/{non_ws_count})"
        ));
    } else if pua_ratio > 0.08 || (pua_count >= 6 && pua_ratio > 0.03) {
        reason = Some(format!(
            "excessive private-use glyphs ({pua_count}/{non_ws_count})"
        ));
    } else if control_ratio > 0.03 {
        reason = Some(format!(
            "excessive control characters ({control_count}/{non_ws_count})"
        ));
    } else if cid_artifact_count >= 3 && cid_ratio > 0.15 {
        reason = Some(format!(
            "unresolved CID glyph artifacts ({cid_artifact_count})"
        ));
    } else if non_ws_count >= 16 && readable_ratio < 0.45 {
        reason = Some(format!(
            "low readable character ratio ({:.1}%)",
            readable_ratio * 100.0
        ));
    } else if non_ws_count >= 16 && mojibake_ratio > 0.22 {
        reason = Some(format!(
            "probable encoding mojibake ({:.1}%)",
            mojibake_ratio * 100.0
        ));
    }

    let is_garbled = reason.is_some();
    let score = if is_garbled {
        0.0
    } else {
        let penalty = replacement_ratio * 2.5
            + pua_ratio * 2.0
            + control_ratio * 3.0
            + cid_ratio.min(1.0) * 1.5
            + mojibake_ratio * 1.2;
        (readable_ratio - penalty).clamp(0.0, 1.0)
    };

    TextQualityReport {
        char_count,
        non_ws_count,
        readable_ratio,
        replacement_count,
        pua_count,
        control_count,
        cid_artifact_count,
        mojibake_ratio,
        is_empty: false,
        is_garbled,
        score,
        reason,
    }
}

fn cjk_density(text: &str) -> f32 {
    let mut non_ws = 0usize;
    let mut cjk = 0usize;
    for ch in text.chars() {
        if !ch.is_whitespace() {
            non_ws += 1;
            if is_cjk_or_ea(ch) {
                cjk += 1;
            }
        }
    }
    if non_ws == 0 {
        0.0
    } else {
        cjk as f32 / non_ws as f32
    }
}

/// Decode text bytes with BOM detection, strict UTF-8 validation, and multi-encoding probing.
pub fn decode_text_bytes(bytes: &[u8]) -> (String, &'static str) {
    if bytes.is_empty() {
        return (String::new(), "utf-8");
    }
    if let Some(rest) = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]) {
        if let Ok(s) = std::str::from_utf8(rest) {
            return (s.to_string(), "utf-8-bom");
        }
        let (cow, _, _) = encoding_rs::UTF_8.decode(rest);
        return (cow.into_owned(), "utf-8-bom");
    }
    if bytes.starts_with(&[0xFF, 0xFE]) {
        let (cow, _, _) = encoding_rs::UTF_16LE.decode(&bytes[2..]);
        return (cow.into_owned(), "utf-16le");
    }
    if bytes.starts_with(&[0xFE, 0xFF]) {
        let (cow, _, _) = encoding_rs::UTF_16BE.decode(&bytes[2..]);
        return (cow.into_owned(), "utf-16be");
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return (s.to_string(), "utf-8");
    }

    let candidates: [(&'static encoding_rs::Encoding, &'static str); 4] = [
        (encoding_rs::GB18030, "gb18030"),
        (encoding_rs::BIG5, "big5"),
        (encoding_rs::SHIFT_JIS, "shift_jis"),
        (encoding_rs::WINDOWS_1252, "windows-1252"),
    ];

    let mut best: Option<(String, &'static str, bool, f32, f32)> = None;
    for (enc, name) in candidates {
        let (cow, _, had_errors) = enc.decode(bytes);
        let text = cow.into_owned();
        let report = evaluate_text_quality(&text);
        let cjk = cjk_density(&text);
        let rank_score = report.score
            + if !had_errors { 0.2 } else { 0.0 }
            + if name == "gb18030" && cjk > 0.2 {
                0.08
            } else {
                0.0
            };
        let is_better = match &best {
            None => true,
            Some((_, _, best_ok, best_score, best_cjk)) => {
                let this_ok = !had_errors && !report.is_garbled;
                let prev_ok = *best_ok;
                if this_ok != prev_ok {
                    this_ok
                } else if (rank_score - *best_score).abs() > 0.01 {
                    rank_score > *best_score
                } else if name == "gb18030" && cjk > *best_cjk {
                    true
                } else {
                    false
                }
            }
        };
        if is_better {
            best = Some((text, name, !had_errors && !report.is_garbled, rank_score, cjk));
        }
    }

    if let Some((text, name, _, _, _)) = best {
        return (text, name);
    }
    (String::from_utf8_lossy(bytes).into_owned(), "utf-8-lossy")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_clean_cjk_english_code_and_accented_text() {
        for sample in [
            "这是一个包含中文标点（括号、引号“测试”）、数字 123 和 Unity 6 的正常段落。",
            "Public static bool Raycast(Vector3 origin, Vector3 direction) { return origin.x >= 0; }",
            "| 列A | 列B |\n| --- | --- |\n| 123 | café résumé naïve |",
            "日本語のテキストと한국어 텍스트도 정상적으로 처리되어야 합니다.",
        ] {
            let report = evaluate_text_quality(sample);
            assert!(!report.is_garbled, "false positive on: {sample} -> {report:?}");
            assert!(report.score > 0.6, "unexpected low score: {sample} -> {report:?}");
        }
    }

    #[test]
    fn flags_replacement_pua_control_cid_and_raw_pdf_streams() {
        let repl = "正常文字".to_string() + &"\u{FFFD}".repeat(12);
        assert!(evaluate_text_quality(&repl).is_garbled);

        let pua: String = "\u{E001}\u{E002}\u{E003}\u{E004}\u{E005}\u{E006}\u{E007}\u{E008}abc".into();
        assert!(evaluate_text_quality(&pua).is_garbled);

        let ctrl = "abc\x01\x02\x03\x04defghijklmnop";
        assert!(evaluate_text_quality(ctrl).is_garbled);

        let cid = "(cid:12)(cid:34)(cid:56)(cid:78)(cid:90)";
        assert!(evaluate_text_quality(cid).is_garbled);

        let raw_pdf = "%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\nstream\n\x01\x02\nendstream\n";
        assert!(evaluate_text_quality(raw_pdf).is_garbled);
    }

    #[test]
    fn decodes_utf8_utf16le_and_gb18030_cleanly() {
        let utf8 = "你好，知识库 UTF-8".as_bytes();
        let (decoded, enc) = decode_text_bytes(utf8);
        assert_eq!(enc, "utf-8");
        assert_eq!(decoded, "你好，知识库 UTF-8");

        let mut utf16 = vec![0xFFu8, 0xFE];
        for unit in "你好世界 UTF-16".encode_utf16() {
            utf16.extend_from_slice(&unit.to_le_bytes());
        }
        let (decoded, enc) = decode_text_bytes(&utf16);
        assert_eq!(enc, "utf-16le");
        assert_eq!(decoded, "你好世界 UTF-16");

        let (gbk_bytes, _, had_errors) = encoding_rs::GB18030.encode("中文知识库编码自动识别测试文档，包含常见汉字和标点。");
        assert!(!had_errors);
        let (decoded, enc) = decode_text_bytes(&gbk_bytes);
        assert_eq!(enc, "gb18030");
        assert!(decoded.contains("中文知识库编码自动识别"));
        assert!(!decoded.contains('\u{FFFD}'));
    }
}
