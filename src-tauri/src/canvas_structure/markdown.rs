//! Bounded, read-only Markdown knowledge & doc-to-code link graph extractor for Canvas.
//! Extracts frontmatter metadata (title, tags, aliases), headings with section content hashes,
//! standard relative links, Obsidian `[[wikilinks]]` / `![[embeds]]`, and broken links.
use super::{
    include_component, is_markdown_file, read_source, truncate_utf8, valid_entry,
    BrokenLinkReason, Relation, StructureBrokenLink, StructureFile, StructureSnapshot,
    StructureType, MAX_BROKEN_LINKS, MAX_BYTES, MAX_ENTRIES, MAX_FILES, MAX_FILE_BYTES, MAX_LINKS,
    MAX_MEMBERS, MAX_TAGS, MAX_TYPES,
};
use ignore::WalkBuilder;
use pulldown_cmark::{Event, Options, Parser, Tag, TagEnd};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    io::Read,
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

const MAX_LABEL_BYTES: usize = 192;

struct HeadingInfo {
    level: u8,
    title: String,
    start_byte: usize,
    line: usize,
}

enum RawLinkKind {
    Standard { is_embed: bool },
    Wiki { is_embed: bool },
}

struct RawLink {
    kind: RawLinkKind,
    target: String,
    anchor: Option<String>,
    line: usize,
    enclosing_heading: String,
}

struct ParsedDoc {
    title: String,
    title_line: usize,
    tags: Vec<String>,
    aliases: Vec<String>,
    methods: Vec<(String, usize)>,
    method_hashes: Vec<String>,
    anchor_map: HashMap<String, String>,
    raw_links: Vec<RawLink>,
}

enum ResolvedTarget {
    Node(usize),
    Directory,
}

pub(super) fn scan_roots(root: &Path, scope: &str) -> Vec<PathBuf> {
    if !scope.is_empty() {
        return vec![root.join(scope)];
    }
    vec![root.to_owned()]
}

fn clean_label(raw: &str) -> String {
    let normalized: String = raw
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect();
    let trimmed = normalized.split_whitespace().collect::<Vec<_>>().join(" ");
    truncate_utf8(&trimmed, MAX_LABEL_BYTES).trim().to_owned()
}

fn strip_quotes(raw: &str) -> &str {
    let trimmed = raw.trim();
    if trimmed.len() >= 2
        && ((trimmed.starts_with('"') && trimmed.ends_with('"'))
            || (trimmed.starts_with('\'') && trimmed.ends_with('\'')))
    {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    }
}

fn push_unique_label(target: &mut Vec<String>, seen: &mut HashSet<String>, raw: &str, strip_hash: bool) {
    if target.len() >= MAX_TAGS {
        return;
    }
    let unquoted = strip_quotes(raw);
    let trimmed = if strip_hash {
        unquoted.trim_start_matches('#').trim()
    } else {
        unquoted.trim()
    };
    let cleaned = clean_label(trimmed);
    if !cleaned.is_empty() && seen.insert(cleaned.to_lowercase()) {
        target.push(cleaned);
    }
}

fn parse_inline_list(value: &str) -> Vec<&str> {
    let trimmed = value.trim();
    let inner = trimmed
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(trimmed);
    if inner.trim().is_empty() {
        return Vec::new();
    }
    inner.split(',').map(str::trim).filter(|s| !s.is_empty()).collect()
}

/// Extract optional YAML frontmatter (`title`, `tags`, `aliases`) and return the byte offset
/// where the Markdown body begins so all downstream offsets remain relative to the full file.
fn parse_frontmatter(source: &str) -> (usize, Option<String>, Vec<String>, Vec<String>) {
    let bom_len = usize::from(source.starts_with('\u{feff}'));
    let rest = &source[bom_len..];
    let Some(after_open) = rest
        .strip_prefix("---\r\n")
        .or_else(|| rest.strip_prefix("---\n"))
    else {
        return (0, None, Vec::new(), Vec::new());
    };
    let open_len = rest.len() - after_open.len();
    let mut pos = 0usize;
    let mut close_end = None;
    for chunk in after_open.split_inclusive('\n') {
        let line = chunk.trim_end_matches(['\r', '\n']);
        if line == "---" || line == "..." {
            close_end = Some((pos, pos + chunk.len()));
            break;
        }
        pos += chunk.len();
    }
    let Some((yaml_end, body_rel_end)) = close_end else {
        return (0, None, Vec::new(), Vec::new());
    };
    let yaml = &after_open[..yaml_end];
    let mut title = None;
    let mut tags = Vec::new();
    let mut tag_seen = HashSet::new();
    let mut aliases = Vec::new();
    let mut alias_seen = HashSet::new();
    let mut list_key: Option<&str> = None;

    for raw_line in yaml.lines() {
        let trimmed = raw_line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some(item) = trimmed.strip_prefix("- ") {
            match list_key {
                Some("tags") => push_unique_label(&mut tags, &mut tag_seen, item, true),
                Some("aliases") => push_unique_label(&mut aliases, &mut alias_seen, item, false),
                _ => {}
            }
            continue;
        }
        if !raw_line.starts_with([' ', '\t']) {
            list_key = None;
            if let Some((key, value)) = raw_line.split_once(':') {
                let key = key.trim().to_ascii_lowercase();
                let value = value.trim();
                match key.as_str() {
                    "title" if !value.is_empty() => {
                        let cleaned = clean_label(strip_quotes(value));
                        if !cleaned.is_empty() {
                            title = Some(cleaned);
                        }
                    }
                    "tags" | "tag" => {
                        if value.is_empty() {
                            list_key = Some("tags");
                        } else {
                            for item in parse_inline_list(value) {
                                push_unique_label(&mut tags, &mut tag_seen, item, true);
                            }
                        }
                    }
                    "aliases" | "alias" => {
                        if value.is_empty() {
                            list_key = Some("aliases");
                        } else {
                            for item in parse_inline_list(value) {
                                push_unique_label(&mut aliases, &mut alias_seen, item, false);
                            }
                        }
                    }
                    _ => {}
                }
            }
        }
    }
    (bom_len + open_len + body_rel_end, title, tags, aliases)
}

fn slugify_heading(title: &str, collapse_hyphens: bool) -> String {
    let mut out = String::new();
    for ch in title.trim().chars() {
        if ch.is_alphanumeric() || ch == '_' {
            for lower in ch.to_lowercase() {
                out.push(lower);
            }
        } else if ch.is_whitespace() || ch == '-' {
            if !collapse_hyphens || !out.ends_with('-') {
                out.push('-');
            }
        }
    }
    if collapse_hyphens {
        out.trim_matches('-').to_owned()
    } else {
        out
    }
}

fn percent_decode(raw: &str) -> String {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_value(bytes[i + 1]), hex_value(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out).unwrap_or_else(|_| raw.to_owned())
}

fn hex_value(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn is_external_url(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.starts_with("//") {
        return true;
    }
    let Some(colon) = trimmed.find(':') else {
        return false;
    };
    let before_colon = &trimmed[..colon];
    if before_colon.contains(['/', '?', '#']) {
        return false;
    }
    // Single ASCII letter followed by `:` is likely a Windows drive path, also non-workspace.
    before_colon.len() == 1 && before_colon.as_bytes()[0].is_ascii_alphabetic()
        || (before_colon.len() >= 2
            && before_colon
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.')))
}

fn file_stem(path: &str) -> &str {
    let name = path.rsplit_once('/').map_or(path, |(_, n)| n);
    let lower = name.to_ascii_lowercase();
    if lower.ends_with(".markdown") && name.len() > ".markdown".len() {
        &name[..name.len() - ".markdown".len()]
    } else if lower.ends_with(".md") && name.len() > ".md".len() {
        &name[..name.len() - ".md".len()]
    } else {
        name
    }
}

fn hash_normalized_section(bytes: &[u8]) -> String {
    let mut hash = Sha256::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'\r' && i + 1 < bytes.len() && bytes[i + 1] == b'\n' {
            hash.update([b'\n']);
            i += 2;
        } else {
            hash.update([bytes[i]]);
            i += 1;
        }
    }
    format!("{:x}", hash.finalize())
}

fn split_target_and_anchor(raw: &str) -> (&str, Option<&str>) {
    match raw.split_once('#') {
        Some((path, anchor)) => {
            let clean_anchor = anchor.trim();
            (path, (!clean_anchor.is_empty()).then_some(clean_anchor))
        }
        None => (raw, None),
    }
}

fn normalize_relative_path(source_path: &str, raw_target: &str) -> Option<String> {
    let mut target = raw_target.trim().replace('\\', "/");
    let rooted = target.starts_with('/');
    if rooted {
        target = target.trim_start_matches('/').to_owned();
    }
    if target.is_empty() {
        return None;
    }
    let mut segments: Vec<&str> = if rooted {
        Vec::new()
    } else {
        source_path
            .rsplit_once('/')
            .map_or_else(Vec::new, |(dir, _)| dir.split('/').collect())
    };
    for part in target.split('/') {
        match part {
            "" | "." => continue,
            ".." => {
                segments.pop()?;
            }
            seg => segments.push(seg),
        }
    }
    if segments.is_empty() {
        return None;
    }
    let joined = segments.join("/");
    valid_entry(&joined).then_some(joined)
}

struct InlineRun {
    buf: String,
    last_end: usize,
    anchors: Vec<(usize, usize)>,
}

impl InlineRun {
    fn new() -> Self {
        Self {
            buf: String::new(),
            last_end: 0,
            anchors: Vec::new(),
        }
    }

    fn abs_offset(&self, buf_offset: usize) -> usize {
        let idx = self
            .anchors
            .partition_point(|&(off, _)| off <= buf_offset)
            .saturating_sub(1);
        let (anchor_buf, anchor_abs) = self.anchors[idx];
        anchor_abs + buf_offset.saturating_sub(anchor_buf)
    }

    fn push(&mut self, abs_start: usize, abs_end: usize, text: &str) {
        if !self.buf.is_empty() && self.last_end != abs_start {
            self.clear();
        }
        self.anchors.push((self.buf.len(), abs_start));
        self.buf.push_str(text);
        self.last_end = abs_end;
    }

    fn clear(&mut self) {
        self.buf.clear();
        self.anchors.clear();
        self.last_end = 0;
    }
}

fn parse_markdown_source(rel_path: &str, source: &str, collect_links: bool) -> ParsedDoc {
    let (body_offset, fm_title, tags, aliases) = parse_frontmatter(source);
    let body = &source[body_offset..];
    let line_breaks: Vec<usize> = source.match_indices('\n').map(|(idx, _)| idx).collect();
    let line_at = |abs_byte: usize| line_breaks.partition_point(|&idx| idx < abs_byte) + 1;

    let mut headings: Vec<HeadingInfo> = Vec::new();
    let mut raw_links: Vec<RawLink> = Vec::new();
    let mut current_heading: Option<(u8, String, usize, usize)> = None;
    let mut active_heading_name = String::new();
    let mut in_code_block = false;
    let mut in_link = false;
    let mut inline_run = InlineRun::new();
    let flush_run = |run: &mut InlineRun, active_heading: &str, out: &mut Vec<RawLink>| {
        if !run.buf.is_empty() {
            extract_wikilinks(run, source, &line_breaks, active_heading, out);
            run.clear();
        }
    };

    let options =
        Options::ENABLE_STRIKETHROUGH | Options::ENABLE_TABLES | Options::ENABLE_TASKLISTS;
    for (event, range) in Parser::new_ext(body, options).into_offset_iter() {
        let abs_start = body_offset + range.start;
        let abs_end = body_offset + range.end;
        let mut keep_run = false;
        match event {
            Event::Start(Tag::CodeBlock(_)) => {
                flush_run(&mut inline_run, &active_heading_name, &mut raw_links);
                in_code_block = true;
            }
            Event::End(TagEnd::CodeBlock) => {
                in_code_block = false;
            }
            Event::Start(Tag::Heading { level, .. }) => {
                flush_run(&mut inline_run, &active_heading_name, &mut raw_links);
                current_heading = Some((level as u8, String::new(), abs_start, line_at(abs_start)));
            }
            Event::End(TagEnd::Heading(_)) => {
                flush_run(&mut inline_run, &active_heading_name, &mut raw_links);
                if let Some((level, raw_title, start_byte, line)) = current_heading.take() {
                    let title = clean_label(&raw_title);
                    if !title.is_empty() {
                        active_heading_name = title.clone();
                        headings.push(HeadingInfo {
                            level,
                            title,
                            start_byte,
                            line,
                        });
                    }
                }
            }
            Event::Start(Tag::Link { dest_url, .. }) => {
                flush_run(&mut inline_run, &active_heading_name, &mut raw_links);
                in_link = true;
                if collect_links && !in_code_block {
                    record_standard_link(
                        &dest_url,
                        false,
                        line_at(abs_start),
                        &active_heading_name,
                        &mut raw_links,
                    );
                }
            }
            Event::End(TagEnd::Link) => {
                in_link = false;
            }
            Event::Start(Tag::Image { dest_url, .. }) => {
                flush_run(&mut inline_run, &active_heading_name, &mut raw_links);
                in_link = true;
                if collect_links && !in_code_block {
                    record_standard_link(
                        &dest_url,
                        true,
                        line_at(abs_start),
                        &active_heading_name,
                        &mut raw_links,
                    );
                }
            }
            Event::End(TagEnd::Image) => {
                in_link = false;
            }
            Event::Text(text) => {
                if let Some((_, title, _, _)) = &mut current_heading {
                    title.push_str(&text);
                }
                if collect_links && !in_code_block && !in_link {
                    if !inline_run.buf.is_empty() && inline_run.last_end != abs_start {
                        flush_run(&mut inline_run, &active_heading_name, &mut raw_links);
                    }
                    inline_run.push(abs_start, abs_end, &text);
                    keep_run = true;
                }
            }
            Event::Code(text) => {
                flush_run(&mut inline_run, &active_heading_name, &mut raw_links);
                if let Some((_, title, _, _)) = &mut current_heading {
                    title.push_str(&text);
                }
            }
            _ => {}
        }
        if !keep_run {
            flush_run(&mut inline_run, &active_heading_name, &mut raw_links);
        }
    }
    flush_run(&mut inline_run, &active_heading_name, &mut raw_links);

    let first_h1 = headings.iter().find(|h| h.level == 1);
    let title = fm_title
        .or_else(|| first_h1.map(|h| h.title.clone()))
        .unwrap_or_else(|| {
            let cleaned = clean_label(file_stem(rel_path));
            if cleaned.is_empty() {
                "doc".into()
            } else {
                cleaned
            }
        });
    let title_line = first_h1.map_or(1, |h| h.line);

    let mut methods = Vec::new();
    let mut method_hashes = Vec::new();
    let mut anchor_map = HashMap::new();
    let mut slug_counts: HashMap<String, usize> = HashMap::new();
    let bytes = source.as_bytes();

    for (i, h) in headings.iter().enumerate() {
        let end_byte = headings[i + 1..]
            .iter()
            .find(|next| next.level <= h.level)
            .map_or(bytes.len(), |next| next.start_byte);
        methods.push((h.title.clone(), h.line));
        method_hashes.push(hash_normalized_section(&bytes[h.start_byte..end_byte]));

        let lower_raw = h.title.trim().to_lowercase();
        anchor_map
            .entry(lower_raw)
            .or_insert_with(|| h.title.clone());
        let slug = slugify_heading(&h.title, false);
        if !slug.is_empty() {
            let count = slug_counts.entry(slug.clone()).or_insert(0);
            let indexed = if *count == 0 {
                slug.clone()
            } else {
                format!("{slug}-{count}")
            };
            *count += 1;
            anchor_map.entry(indexed).or_insert_with(|| h.title.clone());
        }
        let collapsed = slugify_heading(&h.title, true);
        if !collapsed.is_empty() {
            anchor_map
                .entry(collapsed)
                .or_insert_with(|| h.title.clone());
        }
    }

    ParsedDoc {
        title,
        title_line,
        tags,
        aliases,
        methods,
        method_hashes,
        anchor_map,
        raw_links,
    }
}

fn record_standard_link(
    dest_url: &str,
    is_embed: bool,
    line: usize,
    enclosing_heading: &str,
    out: &mut Vec<RawLink>,
) {
    let trimmed = dest_url
        .trim()
        .strip_prefix('<')
        .and_then(|s| s.strip_suffix('>'))
        .unwrap_or(dest_url.trim());
    if trimmed.is_empty() || is_external_url(trimmed) {
        return;
    }
    let decoded = percent_decode(trimmed);
    let (path_and_query, anchor_opt) = split_target_and_anchor(&decoded);
    let path_part = path_and_query
        .split_once('?')
        .map_or(path_and_query, |(p, _)| p)
        .trim();
    if path_part.is_empty() && anchor_opt.is_none() {
        return;
    }
    out.push(RawLink {
        kind: RawLinkKind::Standard { is_embed },
        target: path_part.to_owned(),
        anchor: anchor_opt.map(|a| a.to_owned()),
        line,
        enclosing_heading: enclosing_heading.to_owned(),
    });
}

fn extract_wikilinks(
    run: &InlineRun,
    source: &str,
    line_breaks: &[usize],
    enclosing_heading: &str,
    out: &mut Vec<RawLink>,
) {
    let text = run.buf.as_str();
    let src_bytes = source.as_bytes();
    let mut cursor = 0usize;
    while let Some(rel_open) = text[cursor..].find("[[") {
        let open = cursor + rel_open;
        let abs_open = run.abs_offset(open);
        let backslashes = src_bytes[..abs_open]
            .iter()
            .rev()
            .take_while(|&&b| b == b'\\')
            .count();
        if backslashes % 2 == 1 {
            cursor = open + 2;
            continue;
        }
        let content_start = open + 2;
        let Some(rel_close) = text[content_start..].find("]]") else {
            break;
        };
        let close = content_start + rel_close;
        let inner = &text[content_start..close];
        cursor = close + 2;
        if inner.contains(['\n', '\r']) {
            continue;
        }
        let without_alias = inner.split_once('|').map_or(inner, |(target, _)| target);
        let trimmed = without_alias.trim();
        if trimmed.is_empty() || is_external_url(trimmed) {
            continue;
        }
        let is_embed = open > 0 && text[..open].ends_with('!');
        let (path_part, anchor_opt) = split_target_and_anchor(trimmed);
        let line = line_breaks.partition_point(|&idx| idx < abs_open) + 1;
        out.push(RawLink {
            kind: RawLinkKind::Wiki { is_embed },
            target: path_part.trim().to_owned(),
            anchor: anchor_opt.map(|a| a.to_owned()),
            line,
            enclosing_heading: enclosing_heading.to_owned(),
        });
    }
}

fn is_code_line_anchor(anchor: &str) -> bool {
    let Some(rest) = anchor.strip_prefix('L').or_else(|| anchor.strip_prefix('l')) else {
        return false;
    };
    let mut parts = rest.split('-');
    let first_ok = parts
        .next()
        .is_some_and(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    match (first_ok, parts.next(), parts.next()) {
        (true, None, None) => true,
        (true, Some(end), None) => {
            let end = end
                .strip_prefix('L')
                .or_else(|| end.strip_prefix('l'))
                .unwrap_or(end);
            !end.is_empty() && end.bytes().all(|b| b.is_ascii_digit())
        }
        _ => false,
    }
}

fn read_raw_bytes(root: &Path, path: &str) -> Option<Vec<u8>> {
    if root.join(path).canonicalize().ok()? != root.join(path) {
        return None;
    }
    let file = crate::open_regular_workspace_file(path, root).ok()?;
    if file.metadata().ok()?.len() > MAX_FILE_BYTES as u64 {
        return None;
    }
    let mut bytes = Vec::new();
    file.take((MAX_FILE_BYTES + 1) as u64)
        .read_to_end(&mut bytes)
        .ok()?;
    (bytes.len() <= MAX_FILE_BYTES).then_some(bytes)
}

fn anchor_matches(anchor_map: &HashMap<String, String>, raw_anchor: &str) -> Option<String> {
    let trimmed = raw_anchor.trim();
    if trimmed.is_empty() || trimmed.starts_with('^') {
        return None;
    }
    let lower = trimmed.to_lowercase();
    anchor_map
        .get(&lower)
        .or_else(|| anchor_map.get(&slugify_heading(trimmed, false)))
        .or_else(|| anchor_map.get(&slugify_heading(trimmed, true)))
        .cloned()
}

fn inventory(root: &Path, data: &mut StructureSnapshot, entry: &str) -> Result<(), String> {
    let mut remaining = MAX_ENTRIES;
    'roots: for dir in scan_roots(root, &data.scope) {
        let walk = WalkBuilder::new(dir)
            .standard_filters(false)
            .parents(false)
            .require_git(false)
            .git_ignore(true)
            .follow_links(false)
            .sort_by_file_name(|a, b| a.cmp(b))
            .max_depth(Some(40))
            .filter_entry(|e| {
                e.depth() == 0
                    || e.file_type().is_some_and(|ty| {
                        !ty.is_symlink() && e.file_name().to_str().is_some_and(include_component)
                    })
            })
            .build();
        for item in walk {
            if remaining == 0 {
                data.truncated = true;
                break 'roots;
            }
            remaining -= 1;
            let Ok(item) = item else {
                data.skipped += 1;
                continue;
            };
            if item.error().is_some() {
                data.skipped += 1;
            }
            if !item.file_type().is_some_and(|ty| ty.is_file()) {
                data.truncated |= item.depth() == 40;
                continue;
            }
            let Some(name) = item.file_name().to_str() else {
                continue;
            };
            if !is_markdown_file(name) {
                continue;
            }
            let Some(path) = item
                .path()
                .strip_prefix(root)
                .ok()
                .and_then(crate::portable_relative_path)
                .filter(|p| valid_entry(p))
            else {
                data.skipped += 1;
                continue;
            };
            if data.files.len() >= MAX_FILES {
                data.truncated = true;
                continue;
            }
            data.files.push(StructureFile {
                path,
                assembly: None,
                digest: String::new(),
            });
        }
    }
    if data.files.is_empty() {
        return Err("CANVAS_STRUCTURE_EMPTY".into());
    }
    data.files.sort_by_key(|f| f.path != entry);
    if is_markdown_file(entry) && !data.files.iter().any(|f| f.path == entry) {
        return Err("CANVAS_STRUCTURE_NOT_FOUND".into());
    }
    Ok(())
}

struct GraphBuilder<'a> {
    root: &'a Path,
    view: &'a mut StructureSnapshot,
    path_map: HashMap<String, usize>,
    anchor_maps: Vec<HashMap<String, String>>,
    members_count: usize,
    seen_links: HashSet<(usize, usize, Relation, usize)>,
    seen_broken: HashSet<(usize, usize, String, BrokenLinkReason)>,
}

impl GraphBuilder<'_> {
    fn push_broken(&mut self, source: usize, line: usize, raw_target: &str, reason: BrokenLinkReason) {
        if self.view.broken_links.len() >= MAX_BROKEN_LINKS {
            self.view.truncated = true;
            return;
        }
        let target = clean_label(raw_target);
        if target.is_empty() {
            return;
        }
        if self
            .seen_broken
            .insert((source, line, target.clone(), reason))
        {
            self.view.broken_links.push(StructureBrokenLink {
                source,
                line,
                target,
                reason,
            });
        }
    }

    fn resolve_or_add_file(&mut self, normalized: &str) -> Option<ResolvedTarget> {
        if let Some(&idx) = self.path_map.get(normalized) {
            return Some(ResolvedTarget::Node(idx));
        }
        if !valid_entry(normalized) {
            return None;
        }
        let abs = self.root.join(normalized);
        if abs.canonicalize().ok().as_deref() != Some(&abs) {
            return None;
        }
        if abs.is_dir() {
            for index_name in ["README.md", "index.md"] {
                let candidate = format!("{normalized}/{index_name}");
                if valid_entry(&candidate) {
                    if let Some(&idx) = self.path_map.get(&candidate) {
                        return Some(ResolvedTarget::Node(idx));
                    }
                    let index_abs = self.root.join(&candidate);
                    if index_abs.is_file()
                        && index_abs.canonicalize().ok().as_deref() == Some(&index_abs)
                    {
                        return self
                            .add_external_target(&candidate, true)
                            .map(ResolvedTarget::Node);
                    }
                }
            }
            return Some(ResolvedTarget::Directory);
        }
        if !abs.is_file() {
            return None;
        }
        self.add_external_target(normalized, is_markdown_file(normalized))
            .map(ResolvedTarget::Node)
    }

    fn add_external_target(&mut self, rel_path: &str, as_doc: bool) -> Option<usize> {
        if self.view.files.len() >= MAX_FILES || self.view.types.len() >= MAX_TYPES {
            self.view.truncated = true;
            return None;
        }
        if as_doc {
            let bytes = read_source(self.root, rel_path)?;
            let text = std::str::from_utf8(&bytes).ok()?;
            let digest = format!("{:x}", Sha256::digest(&bytes));
            let mut parsed = parse_markdown_source(rel_path, text, false);
            if self.members_count + parsed.methods.len() > MAX_MEMBERS {
                let allow = MAX_MEMBERS.saturating_sub(self.members_count);
                parsed.methods.truncate(allow);
                parsed.method_hashes.truncate(allow);
                self.view.truncated = true;
            }
            self.members_count += parsed.methods.len();
            let file_idx = self.view.files.len();
            let type_idx = self.view.types.len();
            self.view.files.push(StructureFile {
                path: rel_path.to_owned(),
                assembly: None,
                digest,
            });
            self.view.types.push(StructureType {
                file: file_idx,
                line: parsed.title_line,
                namespace: String::new(),
                name: parsed.title,
                arity: 0,
                kind: "doc".into(),
                methods: parsed.methods,
                method_hashes: parsed.method_hashes,
                tests: Vec::new(),
                tags: parsed.tags,
            });
            self.anchor_maps.push(parsed.anchor_map);
            self.path_map.insert(rel_path.to_owned(), type_idx);
            Some(type_idx)
        } else {
            let bytes = read_raw_bytes(self.root, rel_path)?;
            let digest = format!("{:x}", Sha256::digest(&bytes));
            let name = clean_label(rel_path.rsplit_once('/').map_or(rel_path, |(_, n)| n));
            if name.is_empty() {
                return None;
            }
            let file_idx = self.view.files.len();
            let type_idx = self.view.types.len();
            self.view.files.push(StructureFile {
                path: rel_path.to_owned(),
                assembly: None,
                digest,
            });
            self.view.types.push(StructureType {
                file: file_idx,
                line: 1,
                namespace: String::new(),
                name,
                arity: 0,
                kind: "code".into(),
                methods: Vec::new(),
                method_hashes: Vec::new(),
                tests: Vec::new(),
                tags: Vec::new(),
            });
            self.anchor_maps.push(HashMap::new());
            self.path_map.insert(rel_path.to_owned(), type_idx);
            Some(type_idx)
        }
    }

    fn resolve_relative_with_md(&mut self, source_path: &str, raw_target: &str) -> Option<ResolvedTarget> {
        let normalized = normalize_relative_path(source_path, raw_target)?;
        if let Some(found) = self.resolve_or_add_file(&normalized) {
            return Some(found);
        }
        let last = normalized.rsplit_once('/').map_or(normalized.as_str(), |(_, n)| n);
        if !last.contains('.') {
            let with_md = format!("{normalized}.md");
            if let Some(found) = self.resolve_or_add_file(&with_md) {
                return Some(found);
            }
        }
        None
    }

    fn emit_link(
        &mut self,
        source_idx: usize,
        target_idx: usize,
        kind: Relation,
        line: usize,
        caller: &str,
        callee: &str,
    ) {
        if source_idx == target_idx {
            return;
        }
        if self.view.links.len() >= MAX_LINKS {
            self.view.truncated = true;
            return;
        }
        if self.seen_links.insert((source_idx, target_idx, kind, line)) {
            self.view.links.push((
                source_idx,
                target_idx,
                kind,
                line,
                clean_label(caller),
                clean_label(callee),
            ));
        }
    }

    fn check_anchor(
        &mut self,
        source_idx: usize,
        target_idx: usize,
        line: usize,
        raw_target: &str,
        anchor: Option<&str>,
    ) -> String {
        let Some(anchor) = anchor else {
            return String::new();
        };
        if anchor.starts_with('^') {
            return String::new();
        }
        if self.view.types[target_idx].kind == "code" {
            if is_code_line_anchor(anchor) {
                return String::new();
            }
            return String::new();
        }
        if let Some(heading) = anchor_matches(&self.anchor_maps[target_idx], anchor) {
            return heading;
        }
        let label_target = if raw_target.is_empty() {
            format!("#{anchor}")
        } else {
            format!("{raw_target}#{anchor}")
        };
        self.push_broken(source_idx, line, &label_target, BrokenLinkReason::MissingAnchor);
        String::new()
    }
}

pub(super) fn extract(
    root: &Path,
    entry: &str,
    view: &mut StructureSnapshot,
) -> Result<(), String> {
    inventory(root, view, entry)?;
    let files = std::mem::take(&mut view.files);
    let mut budget = MAX_BYTES;
    let start = Instant::now();
    let mut docs: Vec<ParsedDoc> = Vec::new();
    let mut members_count = 0usize;
    let mut path_map = HashMap::new();
    let mut stem_map: HashMap<String, Vec<usize>> = HashMap::new();
    let mut alias_map: HashMap<String, Vec<usize>> = HashMap::new();
    let mut anchor_maps = Vec::new();

    for mut f in files {
        let Some(bytes) = read_source(root, &f.path) else {
            if f.path == entry {
                return Err("CANVAS_STRUCTURE_NOT_FOUND".into());
            }
            view.skipped += 1;
            continue;
        };
        if bytes.len() > budget
            || view.types.len() >= MAX_TYPES
            || start.elapsed() > Duration::from_secs(15)
        {
            view.truncated = true;
            break;
        }
        let Ok(text) = std::str::from_utf8(&bytes) else {
            if f.path == entry {
                return Err("CANVAS_STRUCTURE_INVALID_PATH".into());
            }
            view.skipped += 1;
            continue;
        };
        budget -= bytes.len();
        f.digest = format!("{:x}", Sha256::digest(&bytes));
        let mut parsed = parse_markdown_source(&f.path, text, true);
        if members_count + parsed.methods.len() > MAX_MEMBERS {
            let allow = MAX_MEMBERS.saturating_sub(members_count);
            parsed.methods.truncate(allow);
            parsed.method_hashes.truncate(allow);
            view.truncated = true;
        }
        members_count += parsed.methods.len();
        let file_idx = view.files.len();
        let type_idx = view.types.len();
        let rel_path = f.path.clone();
        view.files.push(f);
        view.types.push(StructureType {
            file: file_idx,
            line: parsed.title_line,
            namespace: String::new(),
            name: parsed.title.clone(),
            arity: 0,
            kind: "doc".into(),
            methods: parsed.methods.clone(),
            method_hashes: parsed.method_hashes.clone(),
            tests: Vec::new(),
            tags: parsed.tags.clone(),
        });
        path_map.insert(rel_path.clone(), type_idx);
        stem_map
            .entry(file_stem(&rel_path).to_lowercase())
            .or_default()
            .push(type_idx);
        let mut seen_alias = HashSet::new();
        for key in std::iter::once(parsed.title.as_str())
            .chain(parsed.aliases.iter().map(String::as_str))
        {
            let lower = key.trim().to_lowercase();
            if !lower.is_empty() && seen_alias.insert(lower.clone()) {
                alias_map.entry(lower).or_default().push(type_idx);
            }
        }
        anchor_maps.push(std::mem::take(&mut parsed.anchor_map));
        docs.push(parsed);
    }

    if is_markdown_file(entry) && !path_map.contains_key(entry) {
        return Err("CANVAS_STRUCTURE_NOT_FOUND".into());
    }

    let mut builder = GraphBuilder {
        root,
        view,
        path_map,
        anchor_maps,
        members_count,
        seen_links: HashSet::new(),
        seen_broken: HashSet::new(),
    };

    for (source_idx, doc) in docs.into_iter().enumerate() {
        let source_path = builder.view.files[builder.view.types[source_idx].file].path.clone();
        for raw in doc.raw_links {
            if raw.target.is_empty() {
                if let Some(anchor) = raw.anchor.as_deref() {
                    let _ = builder.check_anchor(source_idx, source_idx, raw.line, "", Some(anchor));
                }
                continue;
            }
            match raw.kind {
                RawLinkKind::Standard { is_embed } => {
                    match builder.resolve_relative_with_md(&source_path, &raw.target) {
                        Some(ResolvedTarget::Directory) => {}
                        Some(ResolvedTarget::Node(target_idx)) => {
                            let callee = builder.check_anchor(
                                source_idx,
                                target_idx,
                                raw.line,
                                &raw.target,
                                raw.anchor.as_deref(),
                            );
                            if target_idx != source_idx {
                                let target_kind = builder.view.types[target_idx].kind.as_str();
                                let rel = if target_kind == "code" {
                                    Relation::References
                                } else if is_embed {
                                    Relation::Embeds
                                } else {
                                    Relation::Links
                                };
                                builder.emit_link(
                                    source_idx,
                                    target_idx,
                                    rel,
                                    raw.line,
                                    &raw.enclosing_heading,
                                    &callee,
                                );
                            }
                        }
                        None => {
                            let display = match raw.anchor.as_deref() {
                                Some(anchor) => format!("{}#{anchor}", raw.target),
                                None => raw.target.clone(),
                            };
                            builder.push_broken(
                                source_idx,
                                raw.line,
                                &display,
                                BrokenLinkReason::MissingFile,
                            );
                        }
                    }
                }
                RawLinkKind::Wiki { is_embed } => {
                    let resolved = if raw.target.contains('/') {
                        builder.resolve_relative_with_md(&source_path, &raw.target)
                    } else {
                        let key = file_stem(&raw.target).trim().to_lowercase();
                        let by_stem = stem_map.get(&key);
                        if let Some(matches) = by_stem {
                            if matches.len() == 1 {
                                Some(ResolvedTarget::Node(matches[0]))
                            } else {
                                builder.view.ambiguous += 1;
                                builder.push_broken(
                                    source_idx,
                                    raw.line,
                                    &raw.target,
                                    BrokenLinkReason::Ambiguous,
                                );
                                continue;
                            }
                        } else if let Some(matches) = alias_map.get(&raw.target.trim().to_lowercase()) {
                            if matches.len() == 1 {
                                Some(ResolvedTarget::Node(matches[0]))
                            } else {
                                builder.view.ambiguous += 1;
                                builder.push_broken(
                                    source_idx,
                                    raw.line,
                                    &raw.target,
                                    BrokenLinkReason::Ambiguous,
                                );
                                continue;
                            }
                        } else {
                            // Try same-directory or workspace-root relative path (e.g. `[[foo.ts]]` or `![[shot.png]]`).
                            builder
                                .resolve_relative_with_md(&source_path, &raw.target)
                                .or_else(|| {
                                    let rooted = format!("/{}", raw.target.trim_start_matches('/'));
                                    builder.resolve_relative_with_md(&source_path, &rooted)
                                })
                        }
                    };
                    match resolved {
                        Some(ResolvedTarget::Directory) => {}
                        Some(ResolvedTarget::Node(target_idx)) => {
                            let callee = builder.check_anchor(
                                source_idx,
                                target_idx,
                                raw.line,
                                &raw.target,
                                raw.anchor.as_deref(),
                            );
                            if target_idx != source_idx {
                                let target_kind = builder.view.types[target_idx].kind.as_str();
                                let rel = if target_kind == "code" {
                                    Relation::References
                                } else if is_embed {
                                    Relation::Embeds
                                } else {
                                    Relation::Links
                                };
                                builder.emit_link(
                                    source_idx,
                                    target_idx,
                                    rel,
                                    raw.line,
                                    &raw.enclosing_heading,
                                    &callee,
                                );
                            }
                        }
                        None => {
                            let display = match raw.anchor.as_deref() {
                                Some(anchor) => format!("{}#{anchor}", raw.target),
                                None => raw.target.clone(),
                            };
                            builder.push_broken(
                                source_idx,
                                raw.line,
                                &display,
                                BrokenLinkReason::MissingFile,
                            );
                        }
                    }
                }
            }
        }
    }

    builder
        .view
        .broken_links
        .sort_by(|a, b| a.source.cmp(&b.source).then(a.line.cmp(&b.line)).then(a.target.cmp(&b.target)));
    Ok(())
}
