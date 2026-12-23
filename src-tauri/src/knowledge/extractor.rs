use super::epub::{decode_html_entities, extract_epub, extract_xhtml_sections};
use super::pdf_native;
use super::quality::{decode_text_bytes, evaluate_text_quality};
use quick_xml::events::{BytesStart, Event};
use quick_xml::Reader;
use regex::Regex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::File;
use std::io::Read;
use std::path::Path;
use std::sync::OnceLock;
use zip::ZipArchive;

const MAX_ZIP_ENTRY_BYTES: u64 = 20 * 1024 * 1024;
const MAX_ZIP_TOTAL_BYTES: u64 = 100 * 1024 * 1024;

pub const KNOWLEDGE_SUPPORTED_EXTENSIONS: &[&str] = &[
    "epub", "pdf", "docx", "pptx", "xlsx", "xls", "csv", "tsv", "html", "htm", "md", "markdown",
    "txt", "rst", "json", "yaml", "yml", "toml", "xml", "cs", "ts", "tsx", "js", "jsx", "py", "rs",
    "go", "java", "c", "cpp", "h", "hpp", "gd", "verse", "shader", "hlsl", "sql",
];

pub fn is_supported_extension(ext: &str) -> bool {
    let lower = ext.trim().trim_start_matches('.').to_ascii_lowercase();
    KNOWLEDGE_SUPPORTED_EXTENSIONS.contains(&lower.as_str())
}

pub fn apply_limits(
    blocks: &[Value],
    max_chars: usize,
    max_blocks: usize,
) -> (Vec<Value>, String, usize, bool) {
    let full_parts: Vec<&str> = blocks
        .iter()
        .filter_map(|b| b.get("text").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
        .collect();
    let total_char_count: usize = full_parts.iter().map(|s| s.chars().count()).sum::<usize>()
        + full_parts.len().saturating_sub(1) * 2;

    let mut limited = Vec::new();
    let mut remaining = max_chars;
    let mut truncated = false;
    let mut non_empty_count = 0usize;

    for block in blocks {
        let Some(raw_text) = block.get("text").and_then(Value::as_str) else {
            continue;
        };
        if raw_text.is_empty() {
            continue;
        }
        non_empty_count += 1;
        if limited.len() >= max_blocks || remaining == 0 {
            truncated = true;
            continue;
        }
        let raw_chars = raw_text.chars().count();
        let (text, block_truncated) = if raw_chars > remaining {
            let keep = remaining.saturating_sub(3);
            let cut: String = if keep > 0 {
                raw_text.chars().take(keep).collect::<String>() + "..."
            } else {
                raw_text.chars().take(remaining).collect()
            };
            truncated = true;
            (cut, true)
        } else {
            (raw_text.to_string(), false)
        };
        let mut shaped = block.as_object().cloned().unwrap_or_default();
        shaped.insert("text".into(), Value::String(text.clone()));
        shaped.insert("charCount".into(), json!(raw_chars));
        if block_truncated {
            shaped.insert("truncated".into(), Value::Bool(true));
        }
        remaining = remaining.saturating_sub(text.chars().count());
        limited.push(Value::Object(shaped));
    }
    if limited.len() < non_empty_count {
        truncated = true;
    }
    let content = limited
        .iter()
        .filter_map(|b| b.get("text").and_then(Value::as_str))
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n\n");
    (limited, content, total_char_count, truncated)
}

fn local_name(bytes: &[u8]) -> &[u8] {
    bytes.rsplit(|&b| b == b':').next().unwrap_or(bytes)
}

fn attr_val(e: &BytesStart<'_>, name: &str) -> Option<String> {
    for attr in e.attributes().flatten() {
        let key = attr.key.as_ref();
        if key == name.as_bytes() || local_name(key) == name.as_bytes() {
            if let Ok(v) = attr.unescape_value() {
                return Some(v.into_owned());
            }
        }
    }
    None
}

fn normalize_text(text: &str) -> String {
    let unified = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut out = Vec::new();
    let mut blank_seen = false;
    for line in unified.split('\n') {
        let t = line.trim();
        if t.is_empty() {
            if !out.is_empty() && !blank_seen {
                out.push(String::new());
                blank_seen = true;
            }
        } else {
            out.push(t.to_string());
            blank_seen = false;
        }
    }
    out.join("\n").trim().to_string()
}

fn read_zip_text_bounded(
    archive: &mut ZipArchive<File>,
    name: &str,
    total_read: &mut u64,
) -> Result<Option<String>, String> {
    let Ok(entry) = archive.by_name(name) else {
        return Ok(None);
    };
    let rem = MAX_ZIP_TOTAL_BYTES.saturating_sub(*total_read);
    let limit = MAX_ZIP_ENTRY_BYTES.min(rem);
    if limit == 0 {
        return Err("文档解压体积超过安全上限 (100 MB)".into());
    }
    let mut buf = Vec::new();
    entry
        .take(limit + 1)
        .read_to_end(&mut buf)
        .map_err(|e| format!("读取压缩条目 `{name}` 失败: {e}"))?;
    if buf.len() as u64 > limit {
        return Err(format!("文档条目 `{name}` 超过解压安全上限"));
    }
    *total_read += buf.len() as u64;
    Ok(Some(decode_text_bytes(&buf).0))
}

fn decode_general_ref(e: &quick_xml::events::BytesRef<'_>) -> String {
    decode_html_entities(&format!("&{};", String::from_utf8_lossy(e.as_ref())))
}

fn xml_text_value(e: &quick_xml::events::BytesText<'_>) -> String {
    decode_html_entities(&String::from_utf8_lossy(e.as_ref()))
}

fn extract_markdown(path: &Path, max_chars: usize, max_blocks: usize) -> Result<Value, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("读取 Markdown 文件失败: {e}"))?;
    let (raw, encoding) = decode_text_bytes(&bytes);
    let text = raw.replace("\r\n", "\n").replace('\r', "\n");
    let mut heading_stack: Vec<(usize, String)> = Vec::new();
    let mut blocks = Vec::new();
    let mut outline = Vec::new();
    let mut current_lines: Vec<String> = Vec::new();
    let mut in_fence = false;
    let mut fence_marker = "";

    let flush = |lines: &mut Vec<String>,
                 stack: &[(usize, String)],
                 blocks: &mut Vec<Value>| {
        let joined = normalize_text(&lines.join("\n"));
        lines.clear();
        if joined.is_empty() {
            return;
        }
        let heading = (!stack.is_empty()).then(|| {
            stack
                .iter()
                .map(|(_, h)| h.as_str())
                .collect::<Vec<_>>()
                .join(" > ")
        });
        let source_label = heading
            .clone()
            .unwrap_or_else(|| format!("Section {}", blocks.len() + 1));
        blocks.push(json!({
            "kind": "section",
            "heading": heading,
            "sourceLabel": source_label,
            "text": joined,
        }));
    };

    for line in text.split('\n') {
        let trimmed = line.trim_start();
        if !in_fence {
            if trimmed.starts_with("```") {
                in_fence = true;
                fence_marker = "```";
                current_lines.push(line.to_string());
                continue;
            }
            if trimmed.starts_with("~~~") {
                in_fence = true;
                fence_marker = "~~~";
                current_lines.push(line.to_string());
                continue;
            }
            let hashes = trimmed.chars().take_while(|&c| c == '#').count();
            if (1..=6).contains(&hashes) {
                let after = &trimmed[hashes..];
                if after.starts_with(' ') || after.starts_with('\t') {
                    let h_text = after.trim().trim_end_matches('#').trim();
                    if !h_text.is_empty() {
                        flush(&mut current_lines, &heading_stack, &mut blocks);
                        while heading_stack.last().is_some_and(|(l, _)| *l >= hashes) {
                            heading_stack.pop();
                        }
                        heading_stack.push((hashes, h_text.to_string()));
                        if outline.len() < 300 {
                            let crumb = heading_stack
                                .iter()
                                .map(|(_, h)| h.as_str())
                                .collect::<Vec<_>>()
                                .join(" > ");
                            outline.push(json!({
                                "heading": crumb,
                                "level": hashes,
                            }));
                        }
                        continue;
                    }
                }
            }
        } else if trimmed.starts_with(fence_marker) {
            in_fence = false;
        }
        current_lines.push(line.to_string());
    }
    flush(&mut current_lines, &heading_stack, &mut blocks);

    let title = heading_stack
        .first()
        .map(|(_, h)| h.clone())
        .or_else(|| {
            outline
                .first()
                .and_then(|v| v.get("heading").and_then(Value::as_str))
                .map(|s| s.to_string())
        })
        .or_else(|| {
            path.file_stem()
                .and_then(|s| s.to_str())
                .map(|s| s.to_string())
        });

    let (limited, content, char_count, truncated) = apply_limits(&blocks, max_chars, max_blocks);
    let quality = evaluate_text_quality(&content);
    let quality_status = if quality.is_empty {
        "empty"
    } else if quality.is_garbled {
        "garbled"
    } else {
        "clean"
    };

    Ok(json!({
        "path": path.to_string_lossy(),
        "documentType": "markdown",
        "title": title,
        "content": content,
        "charCount": char_count,
        "truncated": truncated,
        "metadata": {
            "extension": path.extension().and_then(|s| s.to_str()).map(|s| format!(".{}", s.to_lowercase())),
            "encoding": encoding,
            "blockCount": blocks.len(),
            "outline": outline,
            "qualityStatus": quality_status,
            "qualitySummary": {
                "engine": "rust_markdown",
                "encoding": encoding,
                "qualityStatus": quality_status,
            },
        },
        "blocks": limited,
    }))
}

fn extract_plain_text(path: &Path, max_chars: usize, max_blocks: usize) -> Result<Value, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("读取文本文件失败: {e}"))?;
    let (raw, encoding) = decode_text_bytes(&bytes);
    let unified = raw.replace("\r\n", "\n").replace('\r', "\n");
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| format!(".{}", s.to_lowercase()))
        .unwrap_or_default();
    let is_code = !matches!(ext.as_str(), ".txt" | ".rst" | "");

    let mut blocks = Vec::new();
    if is_code {
        // Keep code lines grouped neatly in chunks rather than shattering every blank line.
        let mut group = Vec::new();
        let mut len = 0usize;
        let mut start_line = 1usize;
        for (idx, line) in unified.split('\n').enumerate() {
            if len + line.chars().count() > 2400 && !group.is_empty() {
                blocks.push(json!({
                    "kind": "code",
                    "sourceLabel": format!("Lines {start_line}-{idx}"),
                    "text": group.join("\n"),
                }));
                group.clear();
                len = 0;
                start_line = idx + 1;
            }
            len += line.chars().count() + 1;
            group.push(line.to_string());
        }
        if !group.is_empty() {
            let text = group.join("\n").trim().to_string();
            if !text.is_empty() {
                blocks.push(json!({
                    "kind": "code",
                    "sourceLabel": format!("Lines {start_line}+"),
                    "text": text,
                }));
            }
        }
    } else {
        for (idx, seg) in unified.split("\n\n").enumerate() {
            let cleaned = normalize_text(seg);
            if cleaned.is_empty() {
                continue;
            }
            blocks.push(json!({
                "kind": "section",
                "sourceLabel": format!("Section {}", idx + 1),
                "text": cleaned,
            }));
        }
    }

    let (limited, content, char_count, truncated) = apply_limits(&blocks, max_chars, max_blocks);
    let quality = evaluate_text_quality(&content);
    let quality_status = if quality.is_empty {
        "empty"
    } else if quality.is_garbled {
        "garbled"
    } else {
        "clean"
    };
    let mut metadata = json!({
        "extension": ext,
        "encoding": encoding,
        "blockCount": blocks.len(),
        "qualityStatus": quality_status,
        "qualitySummary": {
            "engine": "rust_text",
            "encoding": encoding,
            "qualityStatus": quality_status,
        },
    });
    if quality_status == "garbled" {
        metadata["warning"] = json!("文本存在编码乱码，未能提取可读内容。");
    }

    Ok(json!({
        "path": path.to_string_lossy(),
        "documentType": if is_code { "code" } else { "text" },
        "title": path.file_stem().and_then(|s| s.to_str()),
        "content": content,
        "charCount": char_count,
        "truncated": truncated,
        "metadata": metadata,
        "blocks": if quality_status == "garbled" { Vec::new() } else { limited },
    }))
}

fn extract_html(path: &Path, max_chars: usize, max_blocks: usize) -> Result<Value, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("读取 HTML 文件失败: {e}"))?;
    let (raw, encoding) = decode_text_bytes(&bytes);
    let (page_title, sections) = extract_xhtml_sections(&raw, None);
    let mut blocks = Vec::new();
    let mut outline = Vec::new();
    for (idx, sec) in sections.into_iter().enumerate() {
        let label = sec
            .heading
            .clone()
            .unwrap_or_else(|| format!("Section {}", idx + 1));
        if let Some(ref h) = sec.heading {
            if outline.len() < 300 {
                outline.push(json!({ "heading": h, "level": sec.level.max(1) }));
            }
        }
        blocks.push(json!({
            "kind": "html-section",
            "heading": sec.heading,
            "sourceLabel": label,
            "text": sec.text,
        }));
    }
    let (limited, content, char_count, truncated) = apply_limits(&blocks, max_chars, max_blocks);
    Ok(json!({
        "path": path.to_string_lossy(),
        "documentType": "html",
        "title": page_title.or_else(|| path.file_stem().and_then(|s| s.to_str()).map(|s| s.to_string())),
        "content": content,
        "charCount": char_count,
        "truncated": truncated,
        "metadata": {
            "extension": path.extension().and_then(|s| s.to_str()).map(|s| format!(".{}", s.to_lowercase())),
            "encoding": encoding,
            "blockCount": blocks.len(),
            "outline": outline,
            "qualityStatus": if limited.is_empty() { "empty" } else { "clean" },
            "qualitySummary": {
                "engine": "rust_html",
                "encoding": encoding,
                "qualityStatus": if limited.is_empty() { "empty" } else { "clean" },
            },
        },
        "blocks": limited,
    }))
}

fn docx_heading_level(style_val: &str) -> Option<usize> {
    let lower = style_val.trim().to_ascii_lowercase();
    if lower == "title" || lower == "标题" {
        return Some(1);
    }
    if let Some(rest) = lower.strip_prefix("heading") {
        let digits = rest.trim();
        if let Ok(n) = digits.parse::<usize>() {
            return (1..=6).contains(&n).then_some(n);
        }
    }
    if let Some(rest) = style_val.trim().strip_prefix("标题") {
        if let Ok(n) = rest.trim().parse::<usize>() {
            return (1..=6).contains(&n).then_some(n);
        }
    }
    None
}

fn extract_docx(path: &Path, max_chars: usize, max_blocks: usize) -> Result<Value, String> {
    let file = File::open(path).map_err(|e| format!("无法打开 DOCX 文件: {e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("DOCX ZIP 解析失败: {e}"))?;
    let mut total_read = 0u64;

    let mut core_title: Option<String> = None;
    if let Some(core_xml) = read_zip_text_bounded(&mut archive, "docProps/core.xml", &mut total_read)? {
        let mut r = Reader::from_str(&core_xml);
        r.config_mut().trim_text(true);
        r.config_mut().check_end_names = false;
        let mut buf = Vec::new();
        let mut in_title = false;
        loop {
            match r.read_event_into(&mut buf) {
                Ok(Event::Start(e)) if local_name(e.name().as_ref()).eq_ignore_ascii_case(b"title") => {
                    in_title = true;
                }
                Ok(Event::Text(e)) if in_title => {
                    let t = xml_text_value(&e);
                    if !t.trim().is_empty() {
                        core_title = Some(t.trim().to_string());
                    }
                }
                Ok(Event::End(e)) if local_name(e.name().as_ref()).eq_ignore_ascii_case(b"title") => {
                    in_title = false;
                }
                Ok(Event::Eof) | Err(_) => break,
                _ => {}
            }
            buf.clear();
        }
    }

    let doc_xml = read_zip_text_bounded(&mut archive, "word/document.xml", &mut total_read)?
        .ok_or_else(|| "无效的 DOCX 文件：缺少 word/document.xml".to_string())?;
    let mut r = Reader::from_str(&doc_xml);
    r.config_mut().trim_text(false);
    r.config_mut().check_end_names = false;
    let mut buf = Vec::new();

    let mut blocks = Vec::new();
    let mut heading_stack: Vec<(usize, String)> = Vec::new();
    let mut outline = Vec::new();
    let mut para_index = 0usize;
    let mut table_index = 0usize;

    let mut in_body = false;
    let mut table_depth = 0usize;
    let mut in_para = false;
    let mut in_text = false;
    let mut para_text = String::new();
    let mut para_heading_level: Option<usize> = None;

    let mut current_table_rows: Vec<Vec<String>> = Vec::new();
    let mut current_row_cells: Vec<String> = Vec::new();
    let mut in_cell = false;
    let mut cell_text = String::new();

    loop {
        match r.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let qn = e.name();
                let ln = local_name(qn.as_ref());
                if ln == b"body" {
                    in_body = true;
                } else if in_body {
                    match ln {
                        b"tbl" => {
                            table_depth += 1;
                            if table_depth == 1 {
                                current_table_rows.clear();
                            }
                        }
                        b"tr" if table_depth == 1 => current_row_cells.clear(),
                        b"tc" if table_depth == 1 => {
                            in_cell = true;
                            cell_text.clear();
                        }
                        b"p" if table_depth == 0 => {
                            in_para = true;
                            para_text.clear();
                            para_heading_level = None;
                        }
                        b"pStyle" if in_para && table_depth == 0 => {
                            if let Some(val) = attr_val(&e, "val") {
                                para_heading_level = docx_heading_level(&val);
                            }
                        }
                        b"outlineLvl" if in_para && table_depth == 0 => {
                            if para_heading_level.is_none() {
                                if let Some(val) = attr_val(&e, "val") {
                                    if let Ok(n) = val.parse::<usize>() {
                                        if n < 6 {
                                            para_heading_level = Some(n + 1);
                                        }
                                    }
                                }
                            }
                        }
                        b"t" => in_text = true,
                        _ => {}
                    }
                }
            }
            Ok(Event::Empty(e)) if in_body => {
                let qn = e.name();
                let ln = local_name(qn.as_ref());
                match ln {
                    b"pStyle" if in_para && table_depth == 0 => {
                        if let Some(val) = attr_val(&e, "val") {
                            para_heading_level = docx_heading_level(&val);
                        }
                    }
                    b"outlineLvl" if in_para && table_depth == 0 => {
                        if para_heading_level.is_none() {
                            if let Some(val) = attr_val(&e, "val") {
                                if let Ok(n) = val.parse::<usize>() {
                                    if n < 6 {
                                        para_heading_level = Some(n + 1);
                                    }
                                }
                            }
                        }
                    }
                    b"tab" => {
                        if in_cell {
                            cell_text.push(' ');
                        } else if in_para {
                            para_text.push('\t');
                        }
                    }
                    b"br" | b"cr" => {
                        if in_cell {
                            cell_text.push(' ');
                        } else if in_para {
                            para_text.push('\n');
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Text(e)) if in_body && in_text => {
                let s = xml_text_value(&e);
                if in_cell {
                    cell_text.push_str(&s);
                } else if in_para {
                    para_text.push_str(&s);
                }
            }
            Ok(Event::GeneralRef(e)) if in_body && in_text => {
                let s = decode_general_ref(&e);
                if in_cell {
                    cell_text.push_str(&s);
                } else if in_para {
                    para_text.push_str(&s);
                }
            }
            Ok(Event::End(e)) => {
                let qn = e.name();
                let ln = local_name(qn.as_ref());
                match ln {
                    b"body" => in_body = false,
                    b"t" => in_text = false,
                    b"p" if table_depth > 0 && in_cell => {
                        if !cell_text.is_empty() && !cell_text.ends_with(' ') {
                            cell_text.push(' ');
                        }
                    }
                    b"p" if in_para && table_depth == 0 => {
                        in_para = false;
                        let cleaned = normalize_text(&para_text);
                        if !cleaned.is_empty() {
                            para_index += 1;
                            if let Some(lvl) = para_heading_level {
                                while heading_stack.last().is_some_and(|(l, _)| *l >= lvl) {
                                    heading_stack.pop();
                                }
                                heading_stack.push((lvl, cleaned.clone()));
                                if outline.len() < 300 {
                                    let crumb = heading_stack
                                        .iter()
                                        .map(|(_, h)| h.as_str())
                                        .collect::<Vec<_>>()
                                        .join(" > ");
                                    outline.push(json!({ "heading": crumb, "level": lvl }));
                                }
                            }
                            let heading = (!heading_stack.is_empty()).then(|| {
                                heading_stack
                                    .iter()
                                    .map(|(_, h)| h.as_str())
                                    .collect::<Vec<_>>()
                                    .join(" > ")
                            });
                            blocks.push(json!({
                                "kind": "paragraph",
                                "paragraph": para_index,
                                "heading": heading,
                                "sourceLabel": format!("Paragraph {para_index}"),
                                "text": cleaned,
                            }));
                        }
                    }
                    b"tc" if table_depth == 1 => {
                        in_cell = false;
                        current_row_cells.push(cell_text.split_whitespace().collect::<Vec<_>>().join(" "));
                    }
                    b"tr" if table_depth == 1 => {
                        if current_row_cells.iter().any(|c| !c.is_empty()) {
                            current_table_rows.push(std::mem::take(&mut current_row_cells));
                        } else {
                            current_row_cells.clear();
                        }
                    }
                    b"tbl" if table_depth > 0 => {
                        table_depth -= 1;
                        if table_depth == 0 && !current_table_rows.is_empty() {
                            table_index += 1;
                            let lines = current_table_rows
                                .iter()
                                .map(|row| row.join("\t"))
                                .collect::<Vec<_>>()
                                .join("\n");
                            let heading = (!heading_stack.is_empty()).then(|| {
                                heading_stack
                                    .iter()
                                    .map(|(_, h)| h.as_str())
                                    .collect::<Vec<_>>()
                                    .join(" > ")
                            });
                            blocks.push(json!({
                                "kind": "table",
                                "table": table_index,
                                "heading": heading,
                                "sourceLabel": format!("Table {table_index}"),
                                "text": lines,
                            }));
                            current_table_rows.clear();
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    let (limited, content, char_count, truncated) = apply_limits(&blocks, max_chars, max_blocks);
    Ok(json!({
        "path": path.to_string_lossy(),
        "documentType": "docx",
        "title": core_title.or_else(|| path.file_stem().and_then(|s| s.to_str()).map(|s| s.to_string())),
        "content": content,
        "charCount": char_count,
        "truncated": truncated,
        "metadata": {
            "paragraphCount": para_index,
            "tableCount": table_index,
            "blockCount": blocks.len(),
            "outline": outline,
            "qualityStatus": if limited.is_empty() { "empty" } else { "clean" },
            "qualitySummary": {
                "engine": "rust_docx",
                "qualityStatus": if limited.is_empty() { "empty" } else { "clean" },
            },
        },
        "blocks": limited,
    }))
}

fn parse_rels(xml: &str, base_dir: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let mut r = Reader::from_str(xml);
    r.config_mut().trim_text(true);
    r.config_mut().check_end_names = false;
    let mut buf = Vec::new();
    loop {
        match r.read_event_into(&mut buf) {
            Ok(Event::Empty(e)) | Ok(Event::Start(e))
                if local_name(e.name().as_ref()).eq_ignore_ascii_case(b"Relationship") =>
            {
                if let (Some(id), Some(target)) = (attr_val(&e, "Id"), attr_val(&e, "Target")) {
                    if let Some(resolved) = if let Some(stripped) = target.strip_prefix('/') {
                        Some(stripped.to_string())
                    } else {
                        super::epub::resolve_zip_path(base_dir, &target)
                    } {
                        map.insert(id, resolved);
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    map
}

fn extract_drawing_text(xml: &str) -> (Option<String>, Vec<String>) {
    let mut r = Reader::from_str(xml);
    r.config_mut().trim_text(false);
    r.config_mut().check_end_names = false;
    let mut buf = Vec::new();
    let mut in_sp = false;
    let mut is_title_shape = false;
    let mut in_p = false;
    let mut in_t = false;
    let mut in_tr = false;
    let mut in_tc = false;
    let mut p_text = String::new();
    let mut row_cells: Vec<String> = Vec::new();
    let mut cell_text = String::new();
    let mut title: Option<String> = None;
    let mut lines: Vec<String> = Vec::new();

    loop {
        match r.read_event_into(&mut buf) {
            Ok(Event::Start(e)) => {
                let qn = e.name();
                let ln = local_name(qn.as_ref());
                match ln {
                    b"sp" => {
                        in_sp = true;
                        is_title_shape = false;
                    }
                    b"ph" if in_sp => {
                        if let Some(t) = attr_val(&e, "type") {
                            if t == "title" || t == "ctrTitle" {
                                is_title_shape = true;
                            }
                        }
                    }
                    b"tr" => {
                        in_tr = true;
                        row_cells.clear();
                    }
                    b"tc" if in_tr => {
                        in_tc = true;
                        cell_text.clear();
                    }
                    b"p" => {
                        in_p = true;
                        p_text.clear();
                    }
                    b"t" if in_p => in_t = true,
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                let qn = e.name();
                let ln = local_name(qn.as_ref());
                if ln == b"ph" && in_sp {
                    if let Some(t) = attr_val(&e, "type") {
                        if t == "title" || t == "ctrTitle" {
                            is_title_shape = true;
                        }
                    }
                } else if ln == b"br" && in_p {
                    p_text.push(' ');
                }
            }
            Ok(Event::Text(e)) if in_t => {
                p_text.push_str(&xml_text_value(&e));
            }
            Ok(Event::GeneralRef(e)) if in_t => {
                p_text.push_str(&decode_general_ref(&e));
            }
            Ok(Event::End(e)) => {
                let qn = e.name();
                let ln = local_name(qn.as_ref());
                match ln {
                    b"t" => in_t = false,
                    b"p" if in_p => {
                        in_p = false;
                        let cleaned = p_text.trim();
                        if !cleaned.is_empty() {
                            if in_tc {
                                if !cell_text.is_empty() {
                                    cell_text.push(' ');
                                }
                                cell_text.push_str(cleaned);
                            } else if is_title_shape && title.is_none() {
                                title = Some(cleaned.to_string());
                                lines.push(cleaned.to_string());
                            } else {
                                lines.push(cleaned.to_string());
                            }
                        }
                    }
                    b"tc" if in_tc => {
                        in_tc = false;
                        row_cells.push(std::mem::take(&mut cell_text));
                    }
                    b"tr" if in_tr => {
                        in_tr = false;
                        if row_cells.iter().any(|c| !c.is_empty()) {
                            lines.push(row_cells.join("\t"));
                        }
                        row_cells.clear();
                    }
                    b"sp" => {
                        in_sp = false;
                        is_title_shape = false;
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }
    (title, lines)
}

fn extract_pptx(path: &Path, max_chars: usize, max_blocks: usize) -> Result<Value, String> {
    let file = File::open(path).map_err(|e| format!("无法打开 PPTX 文件: {e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("PPTX ZIP 解析失败: {e}"))?;
    let mut total_read = 0u64;

    let pres_xml = read_zip_text_bounded(&mut archive, "ppt/presentation.xml", &mut total_read)?
        .ok_or_else(|| "无效的 PPTX 文件：缺少 ppt/presentation.xml".to_string())?;
    let rels_xml = read_zip_text_bounded(&mut archive, "ppt/_rels/presentation.xml.rels", &mut total_read)?
        .unwrap_or_default();
    let rels = parse_rels(&rels_xml, "ppt");

    let mut slide_ids = Vec::new();
    let mut r = Reader::from_str(&pres_xml);
    r.config_mut().trim_text(true);
    r.config_mut().check_end_names = false;
    let mut buf = Vec::new();
    loop {
        match r.read_event_into(&mut buf) {
            Ok(Event::Empty(e)) | Ok(Event::Start(e))
                if local_name(e.name().as_ref()) == b"sldId" =>
            {
                if let Some(rid) = attr_val(&e, "id") {
                    if let Some(target) = rels.get(&rid) {
                        slide_ids.push(target.clone());
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    if slide_ids.is_empty() {
        for i in 0..archive.len() {
            if let Ok(entry) = archive.by_index(i) {
                if let Ok(raw_name) = entry.name() {
                    let name = raw_name.to_string();
                    if name.starts_with("ppt/slides/slide") && name.ends_with(".xml") {
                        slide_ids.push(name);
                    }
                }
            }
        }
        slide_ids.sort();
    }

    let mut blocks = Vec::new();
    let mut outline = Vec::new();
    for (idx, slide_path) in slide_ids.iter().enumerate() {
        let slide_num = idx + 1;
        let Some(xml) = read_zip_text_bounded(&mut archive, slide_path, &mut total_read)? else {
            continue;
        };
        let (title, mut lines) = extract_drawing_text(&xml);

        // Include speaker notes if referenced in slide rels.
        if let Some(file_name) = slide_path.rsplit('/').next() {
            let rels_path = format!("ppt/slides/_rels/{file_name}.rels");
            if let Some(s_rels_xml) = read_zip_text_bounded(&mut archive, &rels_path, &mut total_read)? {
                let s_rels = parse_rels(&s_rels_xml, "ppt/slides");
                if let Some(notes_path) = s_rels.values().find(|p| p.contains("notesSlides/")) {
                    if let Some(notes_xml) = read_zip_text_bounded(&mut archive, notes_path, &mut total_read)? {
                        let (_, note_lines) = extract_drawing_text(&notes_xml);
                        let filtered: Vec<String> = note_lines
                            .into_iter()
                            .filter(|l| !l.chars().all(|c| c.is_ascii_digit()))
                            .collect();
                        if !filtered.is_empty() {
                            lines.push(String::new());
                            lines.push("[备注]".into());
                            lines.extend(filtered);
                        }
                    }
                }
            }
        }

        let text = normalize_text(&lines.join("\n"));
        if text.is_empty() {
            continue;
        }
        let heading = title.clone().unwrap_or_else(|| format!("Slide {slide_num}"));
        outline.push(json!({ "heading": heading, "level": 1, "page": slide_num }));
        blocks.push(json!({
            "kind": "slide",
            "page": slide_num,
            "heading": heading,
            "sourceLabel": format!("Slide {slide_num} · {heading}"),
            "text": text,
        }));
    }

    let (limited, content, char_count, truncated) = apply_limits(&blocks, max_chars, max_blocks);
    Ok(json!({
        "path": path.to_string_lossy(),
        "documentType": "pptx",
        "title": path.file_stem().and_then(|s| s.to_str()),
        "content": content,
        "charCount": char_count,
        "truncated": truncated,
        "metadata": {
            "slideCount": slide_ids.len(),
            "blockCount": blocks.len(),
            "outline": outline,
            "qualityStatus": if limited.is_empty() { "empty" } else { "clean" },
            "qualitySummary": {
                "engine": "rust_pptx",
                "totalSlides": slide_ids.len(),
                "qualityStatus": if limited.is_empty() { "empty" } else { "clean" },
            },
        },
        "blocks": limited,
    }))
}

fn col_index_from_ref(cell_ref: &str) -> Option<usize> {
    let letters: String = cell_ref.chars().take_while(|c| c.is_ascii_alphabetic()).collect();
    if letters.is_empty() {
        return None;
    }
    let mut idx = 0usize;
    for b in letters.to_ascii_uppercase().bytes() {
        idx = idx * 26 + (b - b'A' + 1) as usize;
    }
    Some(idx - 1)
}

fn col_letter(mut idx_1based: usize) -> String {
    let mut out = String::new();
    while idx_1based > 0 {
        let rem = (idx_1based - 1) % 26;
        out.insert(0, (b'A' + rem as u8) as char);
        idx_1based = (idx_1based - 1) / 26;
    }
    out
}

fn rows_to_blocks_with_header(
    sheet_name: &str,
    rows: &[(usize, Vec<String>)],
    kind: &str,
    chunk_size: usize,
) -> Vec<Value> {
    if rows.is_empty() {
        return Vec::new();
    }
    let header_line = rows[0].1.join("\t");
    let mut blocks = Vec::new();
    for (chunk_idx, chunk) in rows.chunks(chunk_size).enumerate() {
        let max_width = chunk.iter().map(|(_, r)| r.len()).max().unwrap_or(1).max(1);
        let first_row = chunk[0].0;
        let last_row = chunk.last().unwrap().0;
        let mut lines = Vec::with_capacity(chunk.len() + 1);
        if chunk_idx > 0 && !header_line.trim().is_empty() {
            lines.push(header_line.clone());
        }
        for (_, values) in chunk {
            lines.push(values.join("\t"));
        }
        let cell_range = format!("A{first_row}:{}{last_row}", col_letter(max_width));
        blocks.push(json!({
            "kind": kind,
            "sheet": sheet_name,
            "heading": sheet_name,
            "cellRange": cell_range,
            "rowStart": first_row,
            "rowEnd": last_row,
            "sourceLabel": format!("{sheet_name}!{cell_range}"),
            "text": lines.join("\n"),
        }));
    }
    blocks
}

fn extract_xlsx(path: &Path, max_chars: usize, max_blocks: usize) -> Result<Value, String> {
    let file = File::open(path).map_err(|e| format!("无法打开 XLSX 文件: {e}"))?;
    let mut archive = ZipArchive::new(file).map_err(|e| format!("XLSX ZIP 解析失败: {e}"))?;
    let mut total_read = 0u64;

    // 1. Shared strings
    let mut shared_strings: Vec<String> = Vec::new();
    if let Some(ss_xml) = read_zip_text_bounded(&mut archive, "xl/sharedStrings.xml", &mut total_read)? {
        let mut r = Reader::from_str(&ss_xml);
        r.config_mut().trim_text(false);
        r.config_mut().check_end_names = false;
        let mut buf = Vec::new();
        let mut in_si = false;
        let mut in_t = false;
        let mut cur = String::new();
        loop {
            match r.read_event_into(&mut buf) {
                Ok(Event::Start(e)) => {
                    let qn = e.name();
                    let ln = local_name(qn.as_ref());
                    if ln == b"si" {
                        in_si = true;
                        cur.clear();
                    } else if ln == b"t" && in_si {
                        in_t = true;
                    }
                }
                Ok(Event::Text(e)) if in_t => cur.push_str(&xml_text_value(&e)),
                Ok(Event::End(e)) => {
                    let qn = e.name();
                    let ln = local_name(qn.as_ref());
                    if ln == b"t" {
                        in_t = false;
                    } else if ln == b"si" {
                        in_si = false;
                        shared_strings.push(std::mem::take(&mut cur));
                    }
                }
                Ok(Event::Eof) | Err(_) => break,
                _ => {}
            }
            buf.clear();
        }
    }

    // 2. Workbook sheets & rels
    let wb_xml = read_zip_text_bounded(&mut archive, "xl/workbook.xml", &mut total_read)?
        .ok_or_else(|| "无效的 XLSX 文件：缺少 xl/workbook.xml".to_string())?;
    let rels_xml = read_zip_text_bounded(&mut archive, "xl/_rels/workbook.xml.rels", &mut total_read)?
        .unwrap_or_default();
    let rels = parse_rels(&rels_xml, "xl");

    let mut sheets: Vec<(String, String)> = Vec::new();
    let mut r = Reader::from_str(&wb_xml);
    r.config_mut().trim_text(true);
    r.config_mut().check_end_names = false;
    let mut buf = Vec::new();
    loop {
        match r.read_event_into(&mut buf) {
            Ok(Event::Empty(e)) | Ok(Event::Start(e))
                if local_name(e.name().as_ref()) == b"sheet" =>
            {
                if let (Some(name), Some(rid)) = (attr_val(&e, "name"), attr_val(&e, "id")) {
                    if let Some(target) = rels.get(&rid) {
                        sheets.push((name, target.clone()));
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
        buf.clear();
    }

    let mut blocks = Vec::new();
    let mut sheet_names = Vec::new();
    let mut outline = Vec::new();
    for (sheet_name, sheet_path) in sheets {
        sheet_names.push(sheet_name.clone());
        let Some(ws_xml) = read_zip_text_bounded(&mut archive, &sheet_path, &mut total_read)? else {
            continue;
        };
        let mut r = Reader::from_str(&ws_xml);
        r.config_mut().trim_text(false);
        r.config_mut().check_end_names = false;
        let mut buf = Vec::new();
        let mut rows: Vec<(usize, Vec<String>)> = Vec::new();
        let mut row_num = 0usize;
        let mut row_vals: Vec<String> = Vec::new();
        let mut cell_type = String::new();
        let mut cell_col = 0usize;
        let mut in_v = false;
        let mut in_t = false;
        let mut cell_buf = String::new();

        loop {
            match r.read_event_into(&mut buf) {
                Ok(Event::Start(e)) => {
                    let qn = e.name();
                    let ln = local_name(qn.as_ref());
                    match ln {
                        b"row" => {
                            row_num = attr_val(&e, "r")
                                .and_then(|s| s.parse::<usize>().ok())
                                .unwrap_or(row_num + 1);
                            row_vals.clear();
                        }
                        b"c" => {
                            cell_type = attr_val(&e, "t").unwrap_or_default();
                            cell_col = attr_val(&e, "r")
                                .and_then(|s| col_index_from_ref(&s))
                                .unwrap_or(row_vals.len());
                            cell_buf.clear();
                        }
                        b"v" => in_v = true,
                        b"t" => in_t = true,
                        _ => {}
                    }
                }
                Ok(Event::Text(e)) if in_v || in_t => cell_buf.push_str(&xml_text_value(&e)),
                Ok(Event::GeneralRef(e)) if in_v || in_t => cell_buf.push_str(&decode_general_ref(&e)),
                Ok(Event::End(e)) => {
                    let qn = e.name();
                    let ln = local_name(qn.as_ref());
                    match ln {
                        b"v" => in_v = false,
                        b"t" => in_t = false,
                        b"c" => {
                            let val = if cell_type == "s" {
                                cell_buf
                                    .trim()
                                    .parse::<usize>()
                                    .ok()
                                    .and_then(|i| shared_strings.get(i))
                                    .cloned()
                                    .unwrap_or_default()
                            } else if cell_type == "b" {
                                if cell_buf.trim() == "1" {
                                    "TRUE".into()
                                } else {
                                    "FALSE".into()
                                }
                            } else {
                                cell_buf.trim().to_string()
                            };
                            if !val.is_empty() {
                                if row_vals.len() <= cell_col {
                                    row_vals.resize(cell_col + 1, String::new());
                                }
                                row_vals[cell_col] = val;
                            }
                        }
                        b"row" => {
                            while row_vals.last().is_some_and(|s| s.is_empty()) {
                                row_vals.pop();
                            }
                            if !row_vals.is_empty() {
                                rows.push((row_num, std::mem::take(&mut row_vals)));
                            }
                        }
                        _ => {}
                    }
                }
                Ok(Event::Eof) | Err(_) => break,
                _ => {}
            }
            buf.clear();
        }
        if !rows.is_empty() {
            outline.push(json!({ "heading": sheet_name, "level": 1 }));
            blocks.extend(rows_to_blocks_with_header(&sheet_name, &rows, "sheet", 40));
        }
    }

    let (limited, content, char_count, truncated) = apply_limits(&blocks, max_chars, max_blocks);
    Ok(json!({
        "path": path.to_string_lossy(),
        "documentType": "spreadsheet",
        "title": path.file_stem().and_then(|s| s.to_str()),
        "content": content,
        "charCount": char_count,
        "truncated": truncated,
        "metadata": {
            "sheetCount": sheet_names.len(),
            "sheetNames": sheet_names,
            "blockCount": blocks.len(),
            "outline": outline,
            "qualityStatus": if limited.is_empty() { "empty" } else { "clean" },
            "qualitySummary": {
                "engine": "rust_xlsx",
                "sheetCount": sheet_names.len(),
                "qualityStatus": if limited.is_empty() { "empty" } else { "clean" },
            },
        },
        "blocks": limited,
    }))
}

fn parse_delimited_rows(text: &str, sep: char) -> Vec<(usize, Vec<String>)> {
    let unified = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut rows = Vec::new();
    let mut cur_row: Vec<String> = Vec::new();
    let mut cur_field = String::new();
    let mut in_quotes = false;
    let mut chars = unified.chars().peekable();
    let mut row_num = 1usize;

    while let Some(ch) = chars.next() {
        if in_quotes {
            if ch == '"' {
                if chars.peek() == Some(&'"') {
                    chars.next();
                    cur_field.push('"');
                } else {
                    in_quotes = false;
                }
            } else {
                cur_field.push(ch);
            }
        } else if ch == '"' && cur_field.is_empty() {
            in_quotes = true;
        } else if ch == sep {
            cur_row.push(cur_field.trim().to_string());
            cur_field.clear();
        } else if ch == '\n' {
            cur_row.push(cur_field.trim().to_string());
            cur_field.clear();
            while cur_row.last().is_some_and(|s| s.is_empty()) {
                cur_row.pop();
            }
            if !cur_row.is_empty() {
                rows.push((row_num, std::mem::take(&mut cur_row)));
            } else {
                cur_row.clear();
            }
            row_num += 1;
        } else {
            cur_field.push(ch);
        }
    }
    if !cur_field.is_empty() || !cur_row.is_empty() {
        cur_row.push(cur_field.trim().to_string());
        while cur_row.last().is_some_and(|s| s.is_empty()) {
            cur_row.pop();
        }
        if !cur_row.is_empty() {
            rows.push((row_num, cur_row));
        }
    }
    rows
}

fn extract_delimited(path: &Path, sep: char, max_chars: usize, max_blocks: usize) -> Result<Value, String> {
    let bytes = std::fs::read(path).map_err(|e| format!("读取表格文件失败: {e}"))?;
    let (raw, encoding) = decode_text_bytes(&bytes);
    let rows = parse_delimited_rows(&raw, sep);
    let name = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("Table");
    let blocks = rows_to_blocks_with_header(name, &rows, "table", 40);
    let (limited, content, char_count, truncated) = apply_limits(&blocks, max_chars, max_blocks);
    Ok(json!({
        "path": path.to_string_lossy(),
        "documentType": "table",
        "title": name,
        "content": content,
        "charCount": char_count,
        "truncated": truncated,
        "metadata": {
            "encoding": encoding,
            "rowCount": rows.len(),
            "blockCount": blocks.len(),
            "qualityStatus": if limited.is_empty() { "empty" } else { "clean" },
            "qualitySummary": {
                "engine": "rust_csv",
                "encoding": encoding,
                "rowCount": rows.len(),
                "qualityStatus": if limited.is_empty() { "empty" } else { "clean" },
            },
        },
        "blocks": limited,
    }))
}

fn digit_norm_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\d+").expect("valid digit regex"))
}

fn strip_repeated_headers_and_footers(pages: &mut [(usize, String, Option<String>, bool)]) {
    if pages.len() < 4 {
        return;
    }
    let threshold = ((pages.len() as f32) * 0.6).ceil() as usize;
    let mut first_counts: HashMap<String, usize> = HashMap::new();
    let mut last_counts: HashMap<String, usize> = HashMap::new();
    for (_, text, _, _) in pages.iter() {
        let non_empty: Vec<&str> = text.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
        if non_empty.len() < 2 {
            continue;
        }
        let f = non_empty[0];
        if f.chars().count() <= 80 {
            let key = digit_norm_regex().replace_all(f, "#").into_owned();
            *first_counts.entry(key).or_insert(0) += 1;
        }
        let l = non_empty[non_empty.len() - 1];
        if l.chars().count() <= 80 {
            let key = digit_norm_regex().replace_all(l, "#").into_owned();
            *last_counts.entry(key).or_insert(0) += 1;
        }
    }
    let repeated_first: std::collections::HashSet<String> = first_counts
        .into_iter()
        .filter(|(_, c)| *c >= threshold)
        .map(|(k, _)| k)
        .collect();
    let repeated_last: std::collections::HashSet<String> = last_counts
        .into_iter()
        .filter(|(_, c)| *c >= threshold)
        .map(|(k, _)| k)
        .collect();
    if repeated_first.is_empty() && repeated_last.is_empty() {
        return;
    }
    for (_, text, _, _) in pages.iter_mut() {
        let mut lines: Vec<&str> = text.lines().collect();
        if let Some(pos) = lines.iter().position(|l| !l.trim().is_empty()) {
            let key = digit_norm_regex().replace_all(lines[pos].trim(), "#");
            if repeated_first.contains(key.as_ref()) {
                lines.remove(pos);
            }
        }
        if let Some(pos) = lines.iter().rposition(|l| !l.trim().is_empty()) {
            let key = digit_norm_regex().replace_all(lines[pos].trim(), "#");
            if repeated_last.contains(key.as_ref()) {
                lines.remove(pos);
            }
        }
        *text = lines.join("\n");
    }
}

pub fn extract_pdf_with_fallback<F>(
    path: &Path,
    max_chars: usize,
    max_blocks: usize,
    python_fallback: F,
) -> Result<Value, String>
where
    F: FnOnce(&Path) -> Result<Value, String>,
{
    let native_res = pdf_native::extract_pdf_macos(path, true, 80);

    let (title, page_count, mut page_entries, outline_json, engine_label) = match native_res {
        Ok(doc) => {
            let needs_fallback = doc.pages.iter().any(|p| p.quality.is_empty || p.quality.is_garbled);
            let mut entries: Vec<(usize, String, Option<String>, bool)> = doc
                .pages
                .into_iter()
                .map(|p| (p.page, p.text, p.heading, p.used_ocr))
                .collect();
            let mut engine = "pdfkit".to_string();
            if entries.iter().any(|(_, _, _, ocr)| *ocr) {
                engine = "pdfkit+vision_ocr".to_string();
            }
            if needs_fallback {
                if let Ok(py) = python_fallback(path) {
                    let mut py_pages: HashMap<usize, String> = HashMap::new();
                    if let Some(arr) = py.get("blocks").and_then(Value::as_array) {
                        for b in arr {
                            if let (Some(p), Some(t)) = (
                                b.get("page").and_then(Value::as_u64).map(|n| n as usize),
                                b.get("text").and_then(Value::as_str),
                            ) {
                                py_pages.insert(p, t.to_string());
                            }
                        }
                    }
                    let mut replaced = false;
                    for entry in &mut entries {
                        let cur_q = evaluate_text_quality(&entry.1);
                        if cur_q.is_empty || cur_q.is_garbled {
                            if let Some(cand) = py_pages.get(&entry.0) {
                                let cand_q = evaluate_text_quality(cand);
                                if !cand_q.is_empty && !cand_q.is_garbled && cand_q.score > cur_q.score {
                                    entry.1 = cand.clone();
                                    entry.3 = false;
                                    replaced = true;
                                }
                            }
                        }
                    }
                    if replaced {
                        engine.push_str("+python");
                    }
                }
            }
            let outline_json: Vec<Value> = doc
                .outline
                .into_iter()
                .map(|(h, lvl, p)| json!({ "heading": h, "level": lvl, "page": p }))
                .collect();
            (doc.title, doc.page_count, entries, outline_json, engine)
        }
        Err(native_err) => {
            // Encrypted PDF error should be surfaced verbatim instead of swallowing it.
            if native_err.contains("加密锁定") {
                return Err(native_err);
            }
            let py = python_fallback(path).map_err(|py_err| {
                format!("PDF 解析失败（原生: {native_err} | 备用: {py_err}）")
            })?;
            let title = py.get("title").and_then(Value::as_str).map(|s| s.to_string());
            let page_count = py
                .pointer("/metadata/pageCount")
                .and_then(Value::as_u64)
                .map(|n| n as usize)
                .unwrap_or(0);
            let mut entries = Vec::new();
            if let Some(arr) = py.get("blocks").and_then(Value::as_array) {
                for (idx, b) in arr.iter().enumerate() {
                    let page = b
                        .get("page")
                        .and_then(Value::as_u64)
                        .map(|n| n as usize)
                        .unwrap_or(idx + 1);
                    let text = b.get("text").and_then(Value::as_str).unwrap_or("").to_string();
                    entries.push((page, text, None, false));
                }
            }
            let eng = py
                .pointer("/metadata/engine")
                .and_then(Value::as_str)
                .unwrap_or("python_pdf")
                .to_string();
            (title, page_count.max(entries.len()), entries, Vec::new(), eng)
        }
    };

    strip_repeated_headers_and_footers(&mut page_entries);

    let mut blocks = Vec::new();
    let mut readable_pages = 0usize;
    let mut ocr_pages = 0usize;
    let mut garbled_pages = 0usize;
    let mut empty_pages = 0usize;

    for (page_num, raw_text, heading, used_ocr) in page_entries {
        let text = normalize_text(&raw_text);
        let quality = evaluate_text_quality(&text);
        if quality.is_empty {
            empty_pages += 1;
            continue;
        }
        if quality.is_garbled {
            garbled_pages += 1;
            continue;
        }
        readable_pages += 1;
        if used_ocr {
            ocr_pages += 1;
        }
        let mut obj = json!({
            "kind": "page",
            "page": page_num,
            "sourceLabel": format!("Page {page_num}"),
            "text": text,
        });
        if let Some(h) = heading.filter(|s| !s.is_empty()) {
            obj["heading"] = Value::String(h);
        }
        if used_ocr {
            obj["ocr"] = Value::Bool(true);
        }
        blocks.push(obj);
    }

    let (limited, content, char_count, truncated) = apply_limits(&blocks, max_chars, max_blocks);
    let total_pages = page_count.max(readable_pages + garbled_pages + empty_pages);
    let (quality_status, warning) = if limited.is_empty() && garbled_pages > 0 {
        (
            "garbled",
            Some(
                "PDF 文本存在编码乱码，未能提取可读内容（可能是非标准字体 CMap 或损坏文本层）。建议转换为 EPUB 或使用 OCR 重新生成。"
                    .to_string(),
            ),
        )
    } else if limited.is_empty() {
        (
            "needs_ocr",
            Some("未提取到文本，该 PDF 可能是纯图片扫描件，需要 OCR 处理。".to_string()),
        )
    } else if garbled_pages > 0 {
        (
            "partial",
            Some(format!(
                "已过滤 {garbled_pages} 个乱码页，保留 {readable_pages} 个可读页。"
            )),
        )
    } else if ocr_pages > 0 {
        ("ocr_recovered", None)
    } else {
        ("clean", None)
    };

    let mut metadata = json!({
        "pageCount": total_pages,
        "blockCount": blocks.len(),
        "outline": outline_json,
        "qualityStatus": quality_status,
        "qualitySummary": {
            "engine": engine_label,
            "totalPages": total_pages,
            "readablePages": readable_pages,
            "ocrPages": ocr_pages,
            "garbledPages": garbled_pages,
            "emptyPages": empty_pages,
            "qualityStatus": quality_status,
        },
    });
    if let Some(w) = warning {
        metadata["warning"] = Value::String(w);
    }

    Ok(json!({
        "path": path.to_string_lossy(),
        "documentType": "pdf",
        "title": title,
        "content": content,
        "charCount": char_count,
        "truncated": truncated,
        "metadata": metadata,
        "blocks": limited,
    }))
}

pub fn extract_document_native_first<F>(
    path: &Path,
    max_chars: usize,
    max_blocks: usize,
    python_fallback: F,
) -> Result<Value, String>
where
    F: FnOnce(&Path) -> Result<Value, String>,
{
    let ext = path
        .extension()
        .and_then(|s| s.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "epub" => extract_epub(path, max_chars, max_blocks),
        "pdf" => extract_pdf_with_fallback(path, max_chars, max_blocks, python_fallback),
        "docx" => extract_docx(path, max_chars, max_blocks),
        "pptx" => extract_pptx(path, max_chars, max_blocks),
        "xlsx" => extract_xlsx(path, max_chars, max_blocks),
        "csv" => extract_delimited(path, ',', max_chars, max_blocks),
        "tsv" => extract_delimited(path, '\t', max_chars, max_blocks),
        "html" | "htm" => extract_html(path, max_chars, max_blocks),
        "md" | "markdown" => extract_markdown(path, max_chars, max_blocks),
        "xls" => python_fallback(path),
        other if is_supported_extension(other) => extract_plain_text(path, max_chars, max_blocks),
        other => Err(format!("不支持的文档格式: .{}", if other.is_empty() { "[无扩展名]" } else { other })),
    }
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
    fn markdown_tracks_headings_and_ignores_hash_inside_code_fences() {
        let dir = tempfile::tempdir().unwrap();
        let md = dir.path().join("arch.md");
        std::fs::write(
            &md,
            "# 第一章 架构\n\n导言内容。\n\n## 1.1 运行时\n\n```bash\n# 这不是标题\necho hi\n```\n",
        )
        .unwrap();
        let res = extract_markdown(&md, 100_000, 100).unwrap();
        let blocks = res["blocks"].as_array().unwrap();
        assert_eq!(blocks.len(), 2);
        assert_eq!(blocks[0]["heading"], "第一章 架构");
        assert_eq!(blocks[1]["heading"], "第一章 架构 > 1.1 运行时");
        assert!(blocks[1]["text"].as_str().unwrap().contains("# 这不是标题"));
    }

    #[test]
    fn docx_preserves_interleaved_paragraph_and_table_order_with_headings() {
        let dir = tempfile::tempdir().unwrap();
        let docx = dir.path().join("spec.docx");
        let core = r#"<cp:coreProperties><dc:title>设计规范</dc:title></cp:coreProperties>"#;
        let doc = r#"<w:document><w:body>
<w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>概述</w:t></w:r></w:p>
<w:p><w:r><w:t>第一段正文</w:t></w:r></w:p>
<w:tbl><w:tr><w:tc><w:p><w:r><w:t>字段</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>含义</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
<w:p><w:r><w:t>表格后正文</w:t></w:r></w:p>
</w:body></w:document>"#;
        write_zip(
            &docx,
            &[
                ("docProps/core.xml", core.as_bytes()),
                ("word/document.xml", doc.as_bytes()),
            ],
        );
        let res = extract_docx(&docx, 100_000, 100).unwrap();
        assert_eq!(res["title"], "设计规范");
        let blocks = res["blocks"].as_array().unwrap();
        assert_eq!(blocks.len(), 4);
        assert_eq!(blocks[1]["kind"], "paragraph");
        assert_eq!(blocks[2]["kind"], "table");
        assert_eq!(blocks[2]["heading"], "概述");
        assert_eq!(blocks[3]["text"], "表格后正文");
    }

    #[test]
    fn pptx_xlsx_and_gbk_csv_extract_cleanly() {
        let dir = tempfile::tempdir().unwrap();

        let pptx = dir.path().join("deck.pptx");
        let pres = r#"<p:presentation><p:sldIdLst><p:sldId id="256" r:id="rId1"/></p:sldIdLst></p:presentation>"#;
        let pres_rels = r#"<Relationships><Relationship Id="rId1" Target="slides/slide1.xml"/></Relationships>"#;
        let slide = r#"<p:sld><p:cSld><p:spTree>
<p:sp><p:nvSpPr><p:nvPr><p:ph type="title"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>架构评审</a:t></a:r></a:p></p:txBody></p:sp>
<p:sp><p:txBody><a:p><a:r><a:t>核心模块已解耦</a:t></a:r></a:p></p:txBody></p:sp>
</p:spTree></p:cSld></p:sld>"#;
        let slide_rels = r#"<Relationships><Relationship Id="rId2" Target="../notesSlides/notesSlide1.xml"/></Relationships>"#;
        let notes = r#"<p:notes><p:cSld><p:spTree><p:sp><p:txBody><a:p><a:r><a:t>提醒确认发布日期</a:t></a:r></a:p></p:txBody></p:sp></p:spTree></p:cSld></p:notes>"#;
        write_zip(
            &pptx,
            &[
                ("ppt/presentation.xml", pres.as_bytes()),
                ("ppt/_rels/presentation.xml.rels", pres_rels.as_bytes()),
                ("ppt/slides/slide1.xml", slide.as_bytes()),
                ("ppt/slides/_rels/slide1.xml.rels", slide_rels.as_bytes()),
                ("ppt/notesSlides/notesSlide1.xml", notes.as_bytes()),
            ],
        );
        let p_res = extract_pptx(&pptx, 100_000, 100).unwrap();
        assert_eq!(p_res["blocks"][0]["heading"], "架构评审");
        assert!(p_res["blocks"][0]["text"].as_str().unwrap().contains("提醒确认发布日期"));

        let xlsx = dir.path().join("data.xlsx");
        let wb = r#"<workbook><sheets><sheet name="汇总" r:id="rId1"/></sheets></workbook>"#;
        let wb_rels = r#"<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>"#;
        let ss = r#"<sst><si><t>名称</t></si><si><t>数值</t></si><si><t>帧率</t></si></sst>"#;
        let ws = r#"<worksheet><sheetData>
<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row>
<row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>60</v></c></row>
</sheetData></worksheet>"#;
        write_zip(
            &xlsx,
            &[
                ("xl/workbook.xml", wb.as_bytes()),
                ("xl/_rels/workbook.xml.rels", wb_rels.as_bytes()),
                ("xl/sharedStrings.xml", ss.as_bytes()),
                ("xl/worksheets/sheet1.xml", ws.as_bytes()),
            ],
        );
        let x_res = extract_xlsx(&xlsx, 100_000, 100).unwrap();
        assert_eq!(x_res["blocks"][0]["sheet"], "汇总");
        assert!(x_res["blocks"][0]["text"].as_str().unwrap().contains("帧率\t60"));

        let csv = dir.path().join("gbk.csv");
        let (gbk_bytes, _, _) = encoding_rs::GB18030.encode("姓名,城市\n张三,北京\n李四,上海\n");
        std::fs::write(&csv, gbk_bytes).unwrap();
        let c_res = extract_delimited(&csv, ',', 100_000, 100).unwrap();
        assert_eq!(c_res["metadata"]["encoding"], "gb18030");
        assert!(c_res["content"].as_str().unwrap().contains("张三\t北京"));
    }

    #[test]
    fn pdf_quality_gate_rejects_garbled_python_fallback_output() {
        let dir = tempfile::tempdir().unwrap();
        let fake_pdf = dir.path().join("garbled.pdf");
        std::fs::write(&fake_pdf, b"not a valid pdf for pdfkit").unwrap();
        let garbled = "\u{FFFD}".repeat(30) + "abc";
        let res = extract_pdf_with_fallback(&fake_pdf, 100_000, 100, |_| {
            Ok(json!({
                "documentType": "pdf",
                "content": garbled,
                "blocks": [{ "kind": "page", "page": 1, "text": garbled }],
                "metadata": { "pageCount": 1 },
            }))
        })
        .unwrap();
        assert_eq!(res["metadata"]["qualityStatus"], "garbled");
        assert!(res["blocks"].as_array().unwrap().is_empty());
        assert!(res["metadata"]["warning"].as_str().unwrap().contains("乱码"));
    }
}
