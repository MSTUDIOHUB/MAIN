use super::quality::{decode_text_bytes, evaluate_text_quality};
use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs::File;
use std::io::Read;
use std::path::Path;
use zip::ZipArchive;

const MAX_TOTAL_UNCOMPRESSED_BYTES: u64 = 100 * 1024 * 1024;
const MAX_SINGLE_ENTRY_BYTES: u64 = 20 * 1024 * 1024;

const IDPF_FONT_OBFUSCATION: &str = "http://www.idpf.org/2008/embedding";
const ADOBE_FONT_OBFUSCATION: &str = "http://ns.adobe.com/pdf/enc#RC";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EpubOutlineEntry {
    pub heading: String,
    pub level: usize,
    pub chapter_index: usize,
    pub href: String,
}

#[derive(Debug, Clone)]
struct ManifestItem {
    href: String,
    media_type: String,
    properties: String,
}

#[derive(Debug, Clone, Default)]
struct OpfData {
    title: Option<String>,
    author: Option<String>,
    language: Option<String>,
    description: Option<String>,
    manifest: HashMap<String, ManifestItem>,
    spine_toc_id: Option<String>,
    spine: Vec<String>,
}

fn local_name(bytes: &[u8]) -> &[u8] {
    bytes
        .rsplit(|&b| b == b':')
        .next()
        .unwrap_or(bytes)
}

fn attr_value(event: &BytesStart<'_>, name: &str) -> Option<String> {
    for attr in event.attributes().flatten() {
        let key = attr.key.as_ref();
        if key == name.as_bytes() || local_name(key) == name.as_bytes() {
            if let Ok(val) = attr.unescape_value() {
                return Some(val.into_owned());
            }
        }
    }
    None
}

fn exact_or_local_attr(event: &BytesStart<'_>, full_name: &str, local: &str) -> Option<String> {
    for attr in event.attributes().flatten() {
        let key = attr.key.as_ref();
        if key == full_name.as_bytes() || local_name(key) == local.as_bytes() {
            if let Ok(val) = attr.unescape_value() {
                return Some(val.into_owned());
            }
        }
    }
    None
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(hi), Some(lo)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((hi << 4) | lo);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

/// Safely resolves a relative href inside an EPUB zip archive, rejecting root escapes.
pub fn resolve_zip_path(base_dir: &str, href: &str) -> Option<String> {
    let without_frag = href.split('#').next().unwrap_or("");
    let without_query = without_frag.split('?').next().unwrap_or("");
    let decoded = percent_decode(without_query).replace('\\', "/");
    let trimmed = decoded.trim();
    if trimmed.is_empty() || trimmed.starts_with('/') {
        return None;
    }
    // Reject URL schemes like http:// or data:
    if let Some(colon) = trimmed.find(':') {
        let slash = trimmed.find('/').unwrap_or(trimmed.len());
        if colon < slash {
            return None;
        }
    }
    let mut stack: Vec<&str> = Vec::new();
    let base_norm = base_dir.replace('\\', "/");
    for seg in base_norm.split('/') {
        if !seg.is_empty() && seg != "." {
            stack.push(seg);
        }
    }
    for seg in trimmed.split('/') {
        match seg {
            "" | "." => {}
            ".." => {
                stack.pop()?;
            }
            other => stack.push(other),
        }
    }
    if stack.is_empty() {
        return None;
    }
    Some(stack.join("/"))
}

fn parent_dir(zip_path: &str) -> &str {
    match zip_path.rfind('/') {
        Some(pos) => &zip_path[..pos],
        None => "",
    }
}

struct BoundedZipReader<'a> {
    archive: ZipArchive<File>,
    total_read: u64,
    name_lookup: HashMap<String, String>,
    _marker: std::marker::PhantomData<&'a ()>,
}

impl<'a> BoundedZipReader<'a> {
    fn open(path: &Path) -> Result<Self, String> {
        let file = File::open(path).map_err(|e| format!("无法打开 EPUB 文件: {e}"))?;
        let mut archive =
            ZipArchive::new(file).map_err(|e| format!("EPUB ZIP 结构损坏或无效: {e}"))?;
        let mut name_lookup = HashMap::with_capacity(archive.len());
        for i in 0..archive.len() {
            if let Ok(entry) = archive.by_index(i) {
                if let Ok(raw_name) = entry.name() {
                    let raw = raw_name.replace('\\', "/");
                    name_lookup.entry(raw.to_lowercase()).or_insert(raw);
                }
            }
        }
        Ok(Self {
            archive,
            total_read: 0,
            name_lookup,
            _marker: std::marker::PhantomData,
        })
    }

    fn resolve_actual_name(&self, logical: &str) -> Option<String> {
        let norm = logical.replace('\\', "/");
        if self.name_lookup.values().any(|n| n == &norm) {
            return Some(norm);
        }
        self.name_lookup.get(&norm.to_lowercase()).cloned()
    }

    fn find_first_opf(&self) -> Option<String> {
        self.name_lookup
            .values()
            .find(|n| n.to_ascii_lowercase().ends_with(".opf"))
            .cloned()
    }

    fn read_entry_optional(&mut self, logical: &str) -> Result<Option<Vec<u8>>, String> {
        let Some(name) = self.resolve_actual_name(logical) else {
            return Ok(None);
        };
        let entry = self
            .archive
            .by_name(&name)
            .map_err(|e| format!("读取 EPUB 条目 `{name}` 失败: {e}"))?;
        let remaining_total = MAX_TOTAL_UNCOMPRESSED_BYTES.saturating_sub(self.total_read);
        let limit = MAX_SINGLE_ENTRY_BYTES.min(remaining_total);
        if limit == 0 {
            return Err("EPUB 解压体积超过安全上限 (100 MB)".into());
        }
        let mut buf = Vec::new();
        entry
            .take(limit + 1)
            .read_to_end(&mut buf)
            .map_err(|e| format!("解压 EPUB 条目 `{name}` 失败: {e}"))?;
        if buf.len() as u64 > limit {
            if limit == MAX_SINGLE_ENTRY_BYTES {
                return Err(format!("EPUB 条目 `{name}` 解压体积超过单文件上限 (20 MB)"));
            }
            return Err("EPUB 解压总体积超过安全上限 (100 MB)".into());
        }
        self.total_read += buf.len() as u64;
        Ok(Some(buf))
    }
}

fn check_drm(zip: &mut BoundedZipReader<'_>) -> Result<(), String> {
    let Some(bytes) = zip.read_entry_optional("META-INF/encryption.xml")? else {
        return Ok(());
    };
    let (xml, _) = decode_text_bytes(&bytes);
    let mut reader = Reader::from_str(&xml);
    reader.config_mut().trim_text(true);
    reader.config_mut().check_end_names = false;
    let mut buf = Vec::new();
    let mut inside_encrypted_data = false;
    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let qn = e.name();
                let ln = local_name(qn.as_ref());
                if ln.eq_ignore_ascii_case(b"EncryptedData") {
                    inside_encrypted_data = true;
                } else if inside_encrypted_data && ln.eq_ignore_ascii_case(b"EncryptionMethod") {
                    let alg = attr_value(&e, "Algorithm").unwrap_or_default();
                    if alg != IDPF_FONT_OBFUSCATION && alg != ADOBE_FONT_OBFUSCATION {
                        return Err(
                            "该 EPUB 文件受 DRM 加密保护，无法提取文本。请导入无 DRM 版本。".into(),
                        );
                    }
                }
            }
            Ok(Event::Empty(e)) => {
                let qn = e.name();
                let ln = local_name(qn.as_ref());
                if inside_encrypted_data && ln.eq_ignore_ascii_case(b"EncryptionMethod") {
                    let alg = attr_value(&e, "Algorithm").unwrap_or_default();
                    if alg != IDPF_FONT_OBFUSCATION && alg != ADOBE_FONT_OBFUSCATION {
                        return Err(
                            "该 EPUB 文件受 DRM 加密保护，无法提取文本。请导入无 DRM 版本。".into(),
                        );
                    }
                }
            }
            Ok(Event::End(e)) => {
                if local_name(e.name().as_ref()).eq_ignore_ascii_case(b"EncryptedData") {
                    inside_encrypted_data = false;
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    Ok(())
}

fn find_opf_path(zip: &mut BoundedZipReader<'_>) -> Result<String, String> {
    if let Some(bytes) = zip.read_entry_optional("META-INF/container.xml")? {
        let (xml, _) = decode_text_bytes(&bytes);
        let mut reader = Reader::from_str(&xml);
        reader.config_mut().trim_text(true);
        reader.config_mut().check_end_names = false;
        let mut buf = Vec::new();
        loop {
            match reader.read_event_into(&mut buf) {
                Ok(Event::Empty(e)) | Ok(Event::Start(e)) => {
                    if local_name(e.name().as_ref()).eq_ignore_ascii_case(b"rootfile") {
                        if let Some(full_path) = attr_value(&e, "full-path") {
                            let clean = percent_decode(full_path.trim()).replace('\\', "/");
                            if !clean.starts_with('/') && !clean.split('/').any(|s| s == "..") {
                                return Ok(clean);
                            }
                        }
                    }
                }
                Ok(Event::Eof) => break,
                Err(_) => break,
                _ => {}
            }
            buf.clear();
        }
    }
    zip.find_first_opf()
        .ok_or_else(|| "无效的 EPUB 文件：未找到 OPF 清单文件".to_string())
}

fn parse_opf(xml: &str) -> OpfData {
    let mut opf = OpfData::default();
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    reader.config_mut().check_end_names = false;
    let mut buf = Vec::new();
    let mut in_metadata = false;
    let mut active_meta: Option<String> = None;
    let mut in_manifest = false;
    let mut in_spine = false;

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let ln = String::from_utf8_lossy(local_name(e.name().as_ref())).to_lowercase();
                match ln.as_str() {
                    "metadata" => in_metadata = true,
                    "manifest" => in_manifest = true,
                    "spine" => {
                        in_spine = true;
                        opf.spine_toc_id = attr_value(&e, "toc");
                    }
                    "item" if in_manifest => push_manifest_item(&mut opf, &e),
                    "itemref" if in_spine => push_spine_item(&mut opf, &e),
                    "title" | "creator" | "language" | "description" if in_metadata => {
                        active_meta = Some(ln);
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                let ln = String::from_utf8_lossy(local_name(e.name().as_ref())).to_lowercase();
                match ln.as_str() {
                    "item" if in_manifest => push_manifest_item(&mut opf, &e),
                    "itemref" if in_spine => push_spine_item(&mut opf, &e),
                    _ => {}
                }
            }
            Ok(Event::Text(e)) => {
                if let Some(ref field) = active_meta {
                    let text = decode_xml_text(&e);
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        match field.as_str() {
                            "title" if opf.title.is_none() => opf.title = Some(trimmed.to_string()),
                            "creator" if opf.author.is_none() => {
                                opf.author = Some(trimmed.to_string())
                            }
                            "language" if opf.language.is_none() => {
                                opf.language = Some(trimmed.to_string())
                            }
                            "description" if opf.description.is_none() => {
                                opf.description = Some(trimmed.to_string())
                            }
                            _ => {}
                        }
                    }
                }
            }
            Ok(Event::End(e)) => {
                let ln = String::from_utf8_lossy(local_name(e.name().as_ref())).to_lowercase();
                match ln.as_str() {
                    "metadata" => {
                        in_metadata = false;
                        active_meta = None;
                    }
                    "manifest" => in_manifest = false,
                    "spine" => in_spine = false,
                    "title" | "creator" | "language" | "description" => active_meta = None,
                    _ => {}
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    opf
}

fn push_manifest_item(opf: &mut OpfData, e: &BytesStart<'_>) {
    if let (Some(id), Some(href)) = (attr_value(e, "id"), attr_value(e, "href")) {
        let media_type = attr_value(e, "media-type").unwrap_or_default().to_lowercase();
        let properties = attr_value(e, "properties").unwrap_or_default().to_lowercase();
        opf.manifest.insert(
            id,
            ManifestItem {
                href,
                media_type,
                properties,
            },
        );
    }
}

fn push_spine_item(opf: &mut OpfData, e: &BytesStart<'_>) {
    if let Some(idref) = attr_value(e, "idref") {
        let linear = attr_value(e, "linear").unwrap_or_default();
        if !linear.eq_ignore_ascii_case("no") {
            opf.spine.push(idref);
        }
    }
}

fn decode_general_ref(e: &quick_xml::events::BytesRef<'_>) -> String {
    let raw = String::from_utf8_lossy(e.as_ref());
    decode_html_entities(&format!("&{raw};"))
}

fn decode_xml_text(e: &quick_xml::events::BytesText<'_>) -> String {
    let raw = String::from_utf8_lossy(e.as_ref());
    decode_html_entities(&raw)
}

pub fn decode_html_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_string();
    }
    let mut out = String::with_capacity(input.len());
    let mut chars = input.char_indices().peekable();
    while let Some((i, ch)) = chars.next() {
        if ch != '&' {
            out.push(ch);
            continue;
        }
        let rest = &input[i + 1..];
        let Some(semi) = rest.find(';').filter(|&p| p <= 16) else {
            out.push('&');
            continue;
        };
        let entity = &rest[..semi];
        let replacement = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            "nbsp" => Some(' '),
            "mdash" => Some('—'),
            "ndash" => Some('–'),
            "hellip" => Some('…'),
            "lsquo" => Some('‘'),
            "rsquo" => Some('’'),
            "ldquo" => Some('“'),
            "rdquo" => Some('”'),
            "copy" => Some('©'),
            "reg" => Some('®'),
            "times" => Some('×'),
            "divide" => Some('÷'),
            _ if entity.starts_with("#x") || entity.starts_with("#X") => {
                u32::from_str_radix(&entity[2..], 16).ok().and_then(char::from_u32)
            }
            _ if entity.starts_with('#') => entity[1..].parse::<u32>().ok().and_then(char::from_u32),
            _ => None,
        };
        if let Some(decoded) = replacement {
            out.push(decoded);
            // Advance iterator past `entity;`
            for _ in 0..=semi {
                chars.next();
            }
        } else {
            out.push('&');
        }
    }
    out
}

fn join_breadcrumb(stack: &[String]) -> String {
    let mut deduped: Vec<&str> = Vec::new();
    for item in stack {
        let trimmed = item.trim();
        if trimmed.is_empty() {
            continue;
        }
        if deduped.last().copied() != Some(trimmed) {
            deduped.push(trimmed);
        }
    }
    deduped.join(" > ")
}

fn parse_nav_toc(xml: &str, nav_dir: &str) -> HashMap<String, String> {
    let mut toc_map: HashMap<String, String> = HashMap::new();
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);
    reader.config_mut().check_end_names = false;
    let mut buf = Vec::new();

    // Parse preferred epub:type="toc" nav first; fall back to first nav if needed.
    let mut fallback_map: HashMap<String, String> = HashMap::new();
    let mut found_toc_nav = false;
    let mut in_nav = false;
    let mut in_toc_nav = false;
    let mut nav_depth = 0usize;
    let mut ol_depth = 0usize;
    let mut in_anchor = false;
    let mut anchor_href: Option<String> = None;
    let mut anchor_text = String::new();
    let mut li_stack: Vec<(usize, Option<String>)> = Vec::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let ln = String::from_utf8_lossy(local_name(e.name().as_ref())).to_lowercase();
                match ln.as_str() {
                    "nav" => {
                        if !in_nav {
                            in_nav = true;
                            nav_depth = 1;
                            let epub_type = exact_or_local_attr(&e, "epub:type", "type")
                                .unwrap_or_default()
                                .to_lowercase();
                            in_toc_nav = epub_type.split_whitespace().any(|t| t == "toc");
                            if in_toc_nav {
                                found_toc_nav = true;
                            }
                        } else {
                            nav_depth += 1;
                        }
                    }
                    "ol" if in_nav => ol_depth += 1,
                    "li" if in_nav => li_stack.push((ol_depth, None)),
                    "a" if in_nav => {
                        in_anchor = true;
                        anchor_href = attr_value(&e, "href");
                        anchor_text.clear();
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(e)) if in_anchor => {
                anchor_text.push_str(&decode_xml_text(&e));
            }
            Ok(Event::GeneralRef(e)) if in_anchor => {
                anchor_text.push_str(&decode_general_ref(&e));
            }
            Ok(Event::End(e)) => {
                let ln = String::from_utf8_lossy(local_name(e.name().as_ref())).to_lowercase();
                match ln.as_str() {
                    "a" if in_anchor => {
                        in_anchor = false;
                        let title = normalize_compact(&anchor_text);
                        if !title.is_empty() {
                            if let Some(last) = li_stack.last_mut() {
                                if last.1.is_none() {
                                    last.1 = Some(title.clone());
                                }
                            }
                            if let Some(href) = anchor_href.take() {
                                if let Some(resolved) = resolve_zip_path(nav_dir, &href) {
                                    let crumbs: Vec<String> = li_stack
                                        .iter()
                                        .filter_map(|(_, t)| t.clone())
                                        .collect();
                                    let crumb = if crumbs.is_empty() {
                                        title
                                    } else {
                                        join_breadcrumb(&crumbs)
                                    };
                                    let target = if in_toc_nav {
                                        &mut toc_map
                                    } else {
                                        &mut fallback_map
                                    };
                                    target.entry(resolved).or_insert(crumb);
                                }
                            }
                        }
                    }
                    "li" if in_nav => {
                        li_stack.pop();
                    }
                    "ol" if in_nav => {
                        ol_depth = ol_depth.saturating_sub(1);
                    }
                    "nav" if in_nav => {
                        nav_depth = nav_depth.saturating_sub(1);
                        if nav_depth == 0 {
                            in_nav = false;
                            in_toc_nav = false;
                            li_stack.clear();
                            ol_depth = 0;
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    if found_toc_nav && !toc_map.is_empty() {
        toc_map
    } else {
        fallback_map
    }
}

fn parse_ncx_toc(xml: &str, ncx_dir: &str) -> HashMap<String, String> {
    let mut toc_map: HashMap<String, String> = HashMap::new();
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    reader.config_mut().check_end_names = false;
    let mut buf = Vec::new();

    let mut stack: Vec<(Option<String>, Option<String>)> = Vec::new();
    let mut in_nav_label = false;
    let mut in_text = false;
    let mut current_label = String::new();

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let ln = String::from_utf8_lossy(local_name(e.name().as_ref())).to_lowercase();
                match ln.as_str() {
                    "navpoint" => stack.push((None, None)),
                    "navlabel" if !stack.is_empty() => in_nav_label = true,
                    "text" if in_nav_label => {
                        in_text = true;
                        current_label.clear();
                    }
                    "content" if !stack.is_empty() => {
                        if let Some(src) = attr_value(&e, "src") {
                            if let Some(last) = stack.last_mut() {
                                if last.1.is_none() {
                                    last.1 = Some(src);
                                }
                            }
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                let ln = String::from_utf8_lossy(local_name(e.name().as_ref())).to_lowercase();
                if ln == "content" && !stack.is_empty() {
                    if let Some(src) = attr_value(&e, "src") {
                        if let Some(last) = stack.last_mut() {
                            if last.1.is_none() {
                                last.1 = Some(src);
                            }
                        }
                    }
                }
            }
            Ok(Event::Text(e)) if in_text => {
                current_label.push_str(&decode_xml_text(&e));
            }
            Ok(Event::GeneralRef(e)) if in_text => {
                current_label.push_str(&decode_general_ref(&e));
            }
            Ok(Event::End(e)) => {
                let ln = String::from_utf8_lossy(local_name(e.name().as_ref())).to_lowercase();
                match ln.as_str() {
                    "text" if in_text => {
                        in_text = false;
                        let title = normalize_compact(&current_label);
                        if !title.is_empty() {
                            if let Some(last) = stack.last_mut() {
                                if last.0.is_none() {
                                    last.0 = Some(title);
                                }
                            }
                        }
                    }
                    "navlabel" => in_nav_label = false,
                    "navpoint" => {
                        if let Some((Some(label), Some(src))) = stack.last().cloned() {
                            if let Some(resolved) = resolve_zip_path(ncx_dir, &src) {
                                let mut crumbs: Vec<String> = stack
                                    .iter()
                                    .filter_map(|(l, _)| l.clone())
                                    .collect();
                                if crumbs.is_empty() {
                                    crumbs.push(label);
                                }
                                toc_map
                                    .entry(resolved)
                                    .or_insert_with(|| join_breadcrumb(&crumbs));
                            }
                        }
                        stack.pop();
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    toc_map
}

fn normalize_compact(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn normalize_block_text(text: &str) -> String {
    let unified = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut out = Vec::new();
    let mut blank_seen = false;
    for line in unified.split('\n') {
        let trimmed = line.trim_end();
        if trimmed.trim().is_empty() {
            if !out.is_empty() && !blank_seen {
                out.push(String::new());
                blank_seen = true;
            }
        } else {
            out.push(trimmed.trim_start().to_string());
            blank_seen = false;
        }
    }
    out.join("\n").trim().to_string()
}

#[derive(Debug, Clone)]
pub struct StructuredTextBlock {
    pub heading: Option<String>,
    pub level: usize,
    pub text: String,
}

/// Shared XHTML/HTML extractor splitting on h1..h4 while preserving tables, lists, and <pre>.
pub fn extract_xhtml_sections(xml: &str, base_heading: Option<&str>) -> (Option<String>, Vec<StructuredTextBlock>) {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);
    reader.config_mut().check_end_names = false;
    reader.config_mut().expand_empty_elements = true;
    let mut buf = Vec::new();

    let mut page_title: Option<String> = None;
    let mut in_title = false;
    let mut title_buf = String::new();

    let mut skip_depth = 0usize;
    let mut pre_depth = 0usize;
    let mut row_cells: Option<Vec<String>> = None;
    let mut in_cell = false;
    let mut cell_buf = String::new();

    let mut heading_level: Option<usize> = None;
    let mut heading_buf = String::new();
    let mut heading_stack: Vec<(usize, String)> = Vec::new();
    if let Some(base) = base_heading.map(str::trim).filter(|s| !s.is_empty()) {
        heading_stack.push((0, base.to_string()));
    }

    let mut current_text = String::new();
    let mut sections: Vec<StructuredTextBlock> = Vec::new();

    let flush_section = |current_text: &mut String,
                         heading_stack: &[(usize, String)],
                         sections: &mut Vec<StructuredTextBlock>| {
        let normalized = normalize_block_text(current_text);
        current_text.clear();
        if normalized.is_empty() {
            return;
        }
        let crumbs: Vec<String> = heading_stack.iter().map(|(_, t)| t.clone()).collect();
        let heading = (!crumbs.is_empty()).then(|| join_breadcrumb(&crumbs));
        let level = heading_stack.last().map(|(l, _)| *l).unwrap_or(0);
        sections.push(StructuredTextBlock {
            heading,
            level,
            text: normalized,
        });
    };

    loop {
        match reader.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let ln = String::from_utf8_lossy(local_name(e.name().as_ref())).to_lowercase();
                if ln == "title" && page_title.is_none() {
                    in_title = true;
                    title_buf.clear();
                    buf.clear();
                    continue;
                }
                if matches!(ln.as_str(), "head" | "script" | "style" | "noscript" | "svg" | "rt" | "rp") {
                    skip_depth += 1;
                    buf.clear();
                    continue;
                }
                if skip_depth > 0 {
                    buf.clear();
                    continue;
                }
                match ln.as_str() {
                    "h1" | "h2" | "h3" | "h4" => {
                        flush_section(&mut current_text, &heading_stack, &mut sections);
                        let lvl = ln[1..].parse::<usize>().unwrap_or(1);
                        heading_level = Some(lvl);
                        heading_buf.clear();
                    }
                    "h5" | "h6" => current_text.push_str("\n\n"),
                    "pre" => {
                        pre_depth += 1;
                        current_text.push_str("\n\n");
                    }
                    "tr" => {
                        row_cells = Some(Vec::new());
                    }
                    "td" | "th" => {
                        in_cell = true;
                        cell_buf.clear();
                    }
                    "li" => current_text.push_str("\n- "),
                    "br" => current_text.push('\n'),
                    "p" | "div" | "section" | "article" | "blockquote" | "table" | "hr" => {
                        current_text.push_str("\n\n");
                    }
                    _ => {}
                }
            }
            Ok(Event::End(e)) => {
                let ln = String::from_utf8_lossy(local_name(e.name().as_ref())).to_lowercase();
                if ln == "title" && in_title {
                    in_title = false;
                    let cleaned = normalize_compact(&title_buf);
                    if !cleaned.is_empty() {
                        page_title = Some(cleaned);
                    }
                    buf.clear();
                    continue;
                }
                if matches!(ln.as_str(), "head" | "script" | "style" | "noscript" | "svg" | "rt" | "rp")
                    && skip_depth > 0
                {
                    skip_depth -= 1;
                    buf.clear();
                    continue;
                }
                if skip_depth > 0 {
                    buf.clear();
                    continue;
                }
                match ln.as_str() {
                    "h1" | "h2" | "h3" | "h4" => {
                        if let Some(lvl) = heading_level.take() {
                            let h = normalize_compact(&heading_buf);
                            if !h.is_empty() {
                                while heading_stack.last().is_some_and(|(l, _)| *l >= lvl) {
                                    heading_stack.pop();
                                }
                                // Avoid duplicating base TOC title when h1 matches it exactly.
                                let matches_parent = heading_stack.last().is_some_and(|(_, p)| {
                                    p.eq_ignore_ascii_case(&h) || p.ends_with(&format!("> {h}"))
                                });
                                if !matches_parent {
                                    heading_stack.push((lvl, h));
                                }
                            }
                        }
                    }
                    "pre" => {
                        pre_depth = pre_depth.saturating_sub(1);
                        current_text.push_str("\n\n");
                    }
                    "td" | "th" => {
                        in_cell = false;
                        if let Some(ref mut row) = row_cells {
                            row.push(normalize_compact(&cell_buf));
                        }
                        cell_buf.clear();
                    }
                    "tr" => {
                        if let Some(row) = row_cells.take() {
                            if row.iter().any(|c| !c.is_empty()) {
                                current_text.push('\n');
                                current_text.push_str(&row.join("\t"));
                            }
                        }
                    }
                    "p" | "div" | "section" | "article" | "blockquote" | "table" => {
                        current_text.push_str("\n\n");
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(e)) => {
                let raw = decode_xml_text(&e);
                if in_title {
                    title_buf.push_str(&raw);
                } else if skip_depth > 0 {
                    // skip
                } else if heading_level.is_some() {
                    heading_buf.push_str(&raw);
                } else if in_cell {
                    cell_buf.push_str(&raw);
                } else if pre_depth > 0 {
                    current_text.push_str(&raw);
                } else {
                    let starts_ws = raw.starts_with(char::is_whitespace);
                    let ends_ws = raw.ends_with(char::is_whitespace);
                    let compact = raw.split_whitespace().collect::<Vec<_>>().join(" ");
                    if !compact.is_empty() {
                        if starts_ws
                            && !current_text.is_empty()
                            && !current_text.ends_with('\n')
                            && !current_text.ends_with(' ')
                        {
                            current_text.push(' ');
                        }
                        current_text.push_str(&compact);
                        if ends_ws {
                            current_text.push(' ');
                        }
                    } else if !raw.is_empty()
                        && !current_text.is_empty()
                        && !current_text.ends_with('\n')
                        && !current_text.ends_with(' ')
                    {
                        current_text.push(' ');
                    }
                }
            }
            Ok(Event::GeneralRef(e)) => {
                let raw = decode_general_ref(&e);
                if in_title {
                    title_buf.push_str(&raw);
                } else if skip_depth > 0 {
                    // skip
                } else if heading_level.is_some() {
                    heading_buf.push_str(&raw);
                } else if in_cell {
                    cell_buf.push_str(&raw);
                } else if pre_depth > 0 {
                    current_text.push_str(&raw);
                } else if !raw.is_empty() {
                    current_text.push_str(&raw);
                }
            }
            Ok(Event::CData(e)) if skip_depth == 0 => {
                let raw = String::from_utf8_lossy(e.as_ref());
                if pre_depth > 0 {
                    current_text.push_str(&raw);
                } else if heading_level.is_some() {
                    heading_buf.push_str(&raw);
                } else if in_cell {
                    cell_buf.push_str(&raw);
                } else {
                    current_text.push_str(&raw);
                }
            }
            Ok(Event::Eof) => break,
            Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    flush_section(&mut current_text, &heading_stack, &mut sections);
    (page_title, sections)
}

pub fn extract_epub(path: &Path, max_chars: usize, max_blocks: usize) -> Result<Value, String> {
    let mut zip = BoundedZipReader::open(path)?;
    check_drm(&mut zip)?;

    let opf_path = find_opf_path(&mut zip)?;
    let opf_dir = parent_dir(&opf_path).to_string();
    let opf_bytes = zip
        .read_entry_optional(&opf_path)?
        .ok_or_else(|| format!("无法读取 EPUB OPF 清单: {opf_path}"))?;
    let (opf_xml, _) = decode_text_bytes(&opf_bytes);
    let opf = parse_opf(&opf_xml);

    // Load TOC from EPUB 3 nav first, then EPUB 2 NCX.
    let mut toc_map: HashMap<String, String> = HashMap::new();
    if let Some(nav_item) = opf
        .manifest
        .values()
        .find(|item| item.properties.split_whitespace().any(|p| p == "nav"))
    {
        if let Some(nav_path) = resolve_zip_path(&opf_dir, &nav_item.href) {
            let nav_dir = parent_dir(&nav_path).to_string();
            if let Some(bytes) = zip.read_entry_optional(&nav_path)? {
                let (xml, _) = decode_text_bytes(&bytes);
                toc_map = parse_nav_toc(&xml, &nav_dir);
            }
        }
    }
    if toc_map.is_empty() {
        let ncx_item = opf
            .spine_toc_id
            .as_ref()
            .and_then(|id| opf.manifest.get(id))
            .or_else(|| {
                opf.manifest
                    .values()
                    .find(|item| item.media_type.contains("dtbncx"))
            });
        if let Some(ncx_item) = ncx_item {
            if let Some(ncx_path) = resolve_zip_path(&opf_dir, &ncx_item.href) {
                let ncx_dir = parent_dir(&ncx_path).to_string();
                if let Some(bytes) = zip.read_entry_optional(&ncx_path)? {
                    let (xml, _) = decode_text_bytes(&bytes);
                    toc_map = parse_ncx_toc(&xml, &ncx_dir);
                }
            }
        }
    }

    let mut blocks: Vec<Value> = Vec::new();
    let mut outline: Vec<EpubOutlineEntry> = Vec::new();
    let mut seen_outline: HashSet<String> = HashSet::new();
    let mut chapter_count = 0usize;
    let mut garbled_chapters = 0usize;

    let spine_ids: Vec<String> = if !opf.spine.is_empty() {
        opf.spine.clone()
    } else {
        let mut fallback: Vec<_> = opf
            .manifest
            .iter()
            .filter(|(_, item)| {
                item.media_type.contains("xhtml") || item.media_type.contains("html")
            })
            .map(|(id, _)| id.clone())
            .collect();
        fallback.sort();
        fallback
    };

    for idref in spine_ids {
        let Some(item) = opf.manifest.get(&idref) else {
            continue;
        };
        let is_html = item.media_type.contains("xhtml")
            || item.media_type.contains("html")
            || item.href.to_ascii_lowercase().ends_with(".xhtml")
            || item.href.to_ascii_lowercase().ends_with(".html")
            || item.href.to_ascii_lowercase().ends_with(".htm");
        if !is_html {
            continue;
        }
        let Some(chapter_path) = resolve_zip_path(&opf_dir, &item.href) else {
            continue;
        };
        let Some(bytes) = zip.read_entry_optional(&chapter_path)? else {
            continue;
        };
        chapter_count += 1;
        let (raw_xml, _) = decode_text_bytes(&bytes);
        let toc_heading = toc_map.get(&chapter_path).map(|s| s.as_str());
        let (page_title, sections) = extract_xhtml_sections(&raw_xml, toc_heading);

        for section in sections {
            let quality = evaluate_text_quality(&section.text);
            if quality.is_empty {
                continue;
            }
            if quality.is_garbled {
                garbled_chapters += 1;
                continue;
            }
            let heading = section
                .heading
                .or_else(|| toc_heading.map(str::to_string))
                .or_else(|| page_title.clone());
            let source_label = match &heading {
                Some(h) if !h.is_empty() => format!("Ch.{chapter_count} · {h}"),
                _ => format!("Ch.{chapter_count}"),
            };
            if let Some(ref h) = heading {
                let key = format!("{chapter_count}:{h}");
                if seen_outline.insert(key) && outline.len() < 300 {
                    outline.push(EpubOutlineEntry {
                        heading: h.clone(),
                        level: section.level.max(1),
                        chapter_index: chapter_count,
                        href: chapter_path.clone(),
                    });
                }
            }
            blocks.push(json!({
                "kind": "chapter",
                "chapterIndex": chapter_count,
                "heading": heading,
                "sourceLabel": source_label,
                "href": chapter_path,
                "text": section.text,
            }));
        }
    }

    let (limited_blocks, content, char_count, truncated) =
        super::extractor::apply_limits(&blocks, max_chars, max_blocks);
    let title = opf.title.clone().or_else(|| {
        path.file_stem()
            .and_then(|s| s.to_str())
            .map(|s| s.to_string())
    });

    let (quality_status, warning) = if limited_blocks.is_empty() && garbled_chapters > 0 {
        (
            "garbled",
            Some("EPUB 章节文本存在编码乱码，未能提取可读内容。请检查原书编码或转换后重试。".to_string()),
        )
    } else if limited_blocks.is_empty() {
        (
            "needs_ocr",
            Some("该 EPUB 未提取到可用文本，可能是纯图片或固定版式电子书，需要 OCR 处理。".to_string()),
        )
    } else if garbled_chapters > 0 {
        ("partial", None)
    } else {
        ("clean", None)
    };

    let mut metadata = json!({
        "format": "epub",
        "author": opf.author,
        "language": opf.language,
        "description": opf.description,
        "chapterCount": chapter_count,
        "blockCount": blocks.len(),
        "outline": outline,
        "qualityStatus": quality_status,
        "qualitySummary": {
            "engine": "rust_epub",
            "totalChapters": chapter_count,
            "readableBlocks": blocks.len(),
            "garbledChapters": garbled_chapters,
            "qualityStatus": quality_status,
        },
    });
    if let Some(w) = warning {
        metadata["warning"] = Value::String(w);
    }

    Ok(json!({
        "path": path.to_string_lossy(),
        "documentType": "epub",
        "title": title,
        "content": content,
        "charCount": char_count,
        "truncated": truncated,
        "metadata": metadata,
        "blocks": limited_blocks,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;

    fn write_zip(path: &Path, entries: &[(&str, &[u8])]) {
        let file = File::create(path).unwrap();
        let mut writer = zip::ZipWriter::new(file);
        let opts = SimpleFileOptions::default();
        for (name, body) in entries {
            writer.start_file(*name, opts).unwrap();
            writer.write_all(body).unwrap();
        }
        writer.finish().unwrap();
    }

    #[test]
    fn resolves_zip_paths_safely_and_rejects_traversal() {
        assert_eq!(
            resolve_zip_path("OEBPS", "Text/%E7%AC%AC1%E7%AB%A0.xhtml#sec1"),
            Some("OEBPS/Text/第1章.xhtml".to_string())
        );
        assert_eq!(
            resolve_zip_path("OEBPS/nav", "../Text/ch1.xhtml?foo=1"),
            Some("OEBPS/Text/ch1.xhtml".to_string())
        );
        assert_eq!(resolve_zip_path("OEBPS", "../../etc/passwd"), None);
        assert_eq!(resolve_zip_path("OEBPS", "/etc/passwd"), None);
        assert_eq!(resolve_zip_path("OEBPS", "https://evil.example/a"), None);
    }

    #[test]
    fn extracts_epub3_with_nav_toc_chinese_chapters_and_headings() {
        let dir = tempfile::tempdir().unwrap();
        let epub_path = dir.path().join("book.epub");
        let container = br#"<?xml version="1.0"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
  <rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>"#;
        let opf = r#"<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>游戏架构指南</dc:title>
    <dc:creator>张三</dc:creator>
    <dc:language>zh</dc:language>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="Text/%E7%AC%AC1%E7%AB%A0.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="Text/ch2.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/>
    <itemref idref="ch2"/>
  </spine>
</package>"#;
        let nav = r#"<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops">
<body><nav epub:type="toc"><ol>
  <li><a href="Text/%E7%AC%AC1%E7%AB%A0.xhtml">第1章 状态模式</a></li>
  <li><a href="Text/ch2.xhtml">第2章 对象池</a></li>
</ol></nav></body></html>"#;
        let ch1 = r#"<html><head><title>Ch1</title><style>body{color:red}</style></head>
<body><h1>第1章 状态模式</h1><p>状态模式将行为封装进独立对象。</p>
<h2>1.1 适用场景</h2><p>当角色在 idle、run、jump 之间切换时非常适合。</p></body></html>"#;
        let ch2 = r#"<html><body><h1>第2章 对象池</h1><p>复用子弹对象减少 GC 压力。</p>
<table><tr><th>指标</th><th>提升</th></tr><tr><td>Alloc</td><td>90%</td></tr></table></body></html>"#;
        write_zip(
            &epub_path,
            &[
                ("mimetype", b"application/epub+zip"),
                ("META-INF/container.xml", container),
                ("OEBPS/content.opf", opf.as_bytes()),
                ("OEBPS/nav.xhtml", nav.as_bytes()),
                ("OEBPS/Text/第1章.xhtml", ch1.as_bytes()),
                ("OEBPS/Text/ch2.xhtml", ch2.as_bytes()),
            ],
        );

        let extracted = extract_epub(&epub_path, 500_000, 1000).unwrap();
        assert_eq!(extracted["documentType"], "epub");
        assert_eq!(extracted["title"], "游戏架构指南");
        assert_eq!(extracted["metadata"]["author"], "张三");
        assert_eq!(extracted["metadata"]["qualityStatus"], "clean");
        let blocks = extracted["blocks"].as_array().unwrap();
        assert_eq!(blocks.len(), 3);
        assert_eq!(blocks[0]["heading"], "第1章 状态模式");
        assert_eq!(blocks[1]["heading"], "第1章 状态模式 > 1.1 适用场景");
        assert_eq!(blocks[2]["heading"], "第2章 对象池");
        assert!(blocks[2]["text"].as_str().unwrap().contains("Alloc\t90%"));
        assert!(!extracted["content"].as_str().unwrap().contains("color:red"));
        assert_eq!(extracted["metadata"]["outline"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn extracts_epub2_with_ncx_and_rejects_drm_encrypted_epub() {
        let dir = tempfile::tempdir().unwrap();
        let epub2 = dir.path().join("legacy.epub");
        let opf = r#"<package version="2.0"><metadata><dc:title>旧版书籍</dc:title></metadata>
<manifest><item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
<item id="c1" href="c1.xhtml" media-type="application/xhtml+xml"/></manifest>
<spine toc="ncx"><itemref idref="c1"/></spine></package>"#;
        let ncx = r#"<ncx><navMap><navPoint id="p1"><navLabel><text>序言</text></navLabel>
<content src="c1.xhtml"/></navPoint></navMap></ncx>"#;
        write_zip(
            &epub2,
            &[
                ("book.opf", opf.as_bytes()),
                ("toc.ncx", ncx.as_bytes()),
                ("c1.xhtml", b"<html><body><p>Hello EPUB2 &amp; NCX!</p></body></html>"),
            ],
        );
        let result = extract_epub(&epub2, 100_000, 100).unwrap();
        assert_eq!(result["title"], "旧版书籍");
        assert_eq!(result["blocks"][0]["heading"], "序言");
        assert!(result["blocks"][0]["text"].as_str().unwrap().contains("Hello EPUB2 & NCX!"));

        let drm_epub = dir.path().join("drm.epub");
        let enc = br#"<encryption><EncryptedData><EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes128-cbc"/></EncryptedData></encryption>"#;
        write_zip(
            &drm_epub,
            &[
                ("META-INF/encryption.xml", enc),
                ("book.opf", opf.as_bytes()),
                ("c1.xhtml", b"<p>locked</p>"),
            ],
        );
        let err = extract_epub(&drm_epub, 100_000, 100).unwrap_err();
        assert!(err.contains("DRM"));
    }
}
