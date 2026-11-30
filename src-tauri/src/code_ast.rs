use serde::Serialize;
use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;
use tree_sitter::{Language, Node, Parser};
use walkdir::WalkDir;

pub(crate) const MAX_AST_FILE_BYTES: u64 = 2 * 1024 * 1024;
const MAX_REFERENCE_FILE_BYTES: u64 = 768 * 1024;
const MAX_REFERENCE_FILES: usize = 500;
const DEFAULT_RESULT_LIMIT: usize = 80;
const MAX_RESULT_LIMIT: usize = 200;
const MAX_REPORTED_SYNTAX_ERRORS: usize = 32;
const MAX_NAVIGATION_CANDIDATES: usize = 8;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AstSymbol {
    pub name: String,
    pub kind: String,
    pub syntax_kind: String,
    pub start_line: usize,
    pub start_column: usize,
    pub end_line: usize,
    pub signature: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AstQueryResult {
    pub path: String,
    pub language: String,
    pub query: String,
    pub root_kind: String,
    pub has_errors: bool,
    pub error_count: usize,
    pub size_bytes: u64,
    pub modified_ms: u128,
    pub version_token: String,
    pub exact_match_count: usize,
    pub symbols: Vec<AstSymbol>,
    pub truncated: bool,
    pub note: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolOccurrence {
    pub path: String,
    pub language: String,
    pub role: String,
    pub syntax_kind: String,
    pub line: usize,
    pub column: usize,
    pub context: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SymbolReferencesResult {
    pub symbol: String,
    pub scope: String,
    pub scanned_files: usize,
    pub skipped_files: usize,
    pub parse_failures: usize,
    pub occurrences: Vec<SymbolOccurrence>,
    pub truncated: bool,
    pub note: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceSyntaxError {
    pub line: usize,
    pub column: usize,
    pub kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub symbol: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceSyntaxCheckResult {
    pub path: String,
    pub language: Option<String>,
    pub applicable: bool,
    pub has_errors: bool,
    pub error_count: usize,
    pub first_error_line: Option<usize>,
    pub first_error_column: Option<usize>,
    pub errors: Vec<SourceSyntaxError>,
    pub errors_truncated: bool,
    /// Exact ES module export names in this in-memory post-image. The
    /// mutation preflight compares this with the current file and checks real
    /// workspace imports before permitting a public API removal.
    pub module_exports: Vec<String>,
}

fn language_for_path(path: &Path) -> Option<(&'static str, Language)> {
    let extension = path.extension()?.to_str()?.to_ascii_lowercase();
    match extension.as_str() {
        "ts" => Some((
            "typescript",
            tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        )),
        "tsx" => Some(("tsx", tree_sitter_typescript::LANGUAGE_TSX.into())),
        "js" | "jsx" | "mjs" | "cjs" => {
            Some(("javascript", tree_sitter_javascript::LANGUAGE.into()))
        }
        "rs" => Some(("rust", tree_sitter_rust::LANGUAGE.into())),
        "py" => Some(("python", tree_sitter_python::LANGUAGE.into())),
        "cs" => Some(("csharp", tree_sitter_c_sharp::LANGUAGE.into())),
        "go" => Some(("go", tree_sitter_go::LANGUAGE.into())),
        _ => None,
    }
}

fn relative_path(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/")
}

fn compact_text(value: &str, max_chars: usize) -> String {
    let normalized = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if normalized.chars().count() <= max_chars {
        return normalized;
    }
    let prefix = normalized.chars().take(max_chars).collect::<String>();
    format!("{}...", prefix.trim_end())
}

fn node_text<'a>(node: Node<'a>, source: &'a [u8]) -> &'a str {
    node.utf8_text(source).unwrap_or_default()
}

fn is_declaration_kind(kind: &str) -> bool {
    matches!(
        kind,
        "function_declaration"
            | "function_definition"
            | "method_definition"
            | "method_declaration"
            | "constructor_declaration"
            | "class_declaration"
            | "class_definition"
            | "interface_declaration"
            | "type_alias_declaration"
            | "enum_declaration"
            | "struct_item"
            | "enum_item"
            | "trait_item"
            | "function_item"
            | "mod_item"
            | "const_item"
            | "static_item"
            | "type_item"
            | "impl_item"
            | "struct_declaration"
            | "record_declaration"
            | "property_declaration"
            | "field_declaration"
            | "namespace_declaration"
            | "type_declaration"
            | "type_spec"
            | "variable_declarator"
    )
}

fn normalized_symbol_kind(kind: &str) -> &'static str {
    if kind.contains("function") || kind.contains("method") || kind == "constructor_declaration" {
        "function"
    } else if kind.contains("class") || kind == "record_declaration" {
        "class"
    } else if kind.contains("interface") || kind == "trait_item" {
        "interface"
    } else if kind.contains("struct") {
        "struct"
    } else if kind.contains("enum") {
        "enum"
    } else if kind.contains("namespace") || kind == "mod_item" {
        "module"
    } else if kind.contains("property") || kind.contains("field") {
        "property"
    } else if kind.contains("type") {
        "type"
    } else if kind.contains("const") || kind.contains("static") || kind == "variable_declarator" {
        "variable"
    } else if kind == "impl_item" {
        "implementation"
    } else {
        "symbol"
    }
}

fn find_named_descendant<'a>(node: Node<'a>, field: &str, max_depth: usize) -> Option<Node<'a>> {
    if let Some(found) = node.child_by_field_name(field) {
        return Some(found);
    }
    if max_depth == 0 {
        return None;
    }
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        if let Some(found) = find_named_descendant(child, field, max_depth - 1) {
            return Some(found);
        }
    }
    None
}

fn symbol_name_node<'a>(node: Node<'a>) -> Option<Node<'a>> {
    node.child_by_field_name("name")
        .or_else(|| node.child_by_field_name("type"))
        .or_else(|| find_named_descendant(node, "name", 2))
}

fn signature_for_node(node: Node<'_>, source: &[u8]) -> String {
    let end = node
        .child_by_field_name("body")
        .map(|body| body.start_byte())
        .unwrap_or_else(|| node.end_byte());
    let start = node.start_byte().min(source.len());
    let end = end.min(source.len()).max(start);
    let mut signature = String::from_utf8_lossy(&source[start..end]).to_string();
    if node.kind() == "variable_declarator" {
        signature = signature
            .split('=')
            .next()
            .unwrap_or(&signature)
            .trim()
            .to_string();
    }
    compact_text(&signature, 360)
}

fn parse_source(path: &Path, source: &[u8]) -> Result<(&'static str, tree_sitter::Tree), String> {
    let (language_name, language) = language_for_path(path).ok_or_else(|| {
        format!(
            "AST_UNSUPPORTED_LANGUAGE: {}. Supported extensions: ts, tsx, js, jsx, mjs, cjs, rs, py, cs, go.",
            path.display()
        )
    })?;
    Ok((language_name, parse_with_language(language, source)?))
}

fn parse_with_language(language: Language, source: &[u8]) -> Result<tree_sitter::Tree, String> {
    let mut parser = Parser::new();
    parser
        .set_language(&language)
        .map_err(|error| format!("AST_LANGUAGE_INIT_FAILED: {error}"))?;
    parser
        .parse(source, None)
        .ok_or_else(|| "AST_PARSE_FAILED: parser returned no syntax tree.".to_string())
}

fn navigation_languages(path: &Path) -> Vec<Language> {
    if let Some((_, language)) = language_for_path(path) {
        return vec![language];
    }
    let Some(ext) = path.extension().and_then(|value| value.to_str()) else {
        return Vec::new();
    };
    match ext.to_ascii_lowercase().as_str() {
        "c" => vec![tree_sitter_c::LANGUAGE.into()],
        "cc" | "cpp" | "cxx" | "c++" | "hpp" | "hh" | "hxx" | "h++" => {
            vec![tree_sitter_cpp::LANGUAGE.into()]
        }
        "h" => vec![
            tree_sitter_c::LANGUAGE.into(),
            tree_sitter_cpp::LANGUAGE.into(),
        ],
        "gd" => vec![tree_sitter_gdscript::LANGUAGE.into()],
        _ => Vec::new(),
    }
}

fn markdown_path(path: &Path) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|ext| matches!(ext.to_ascii_lowercase().as_str(), "md" | "markdown"))
}

pub(crate) fn supports_source_navigation(path: &Path) -> bool {
    markdown_path(path) || !navigation_languages(path).is_empty()
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct NavigationSymbol {
    pub name: String,
    pub qualified_name: String,
    pub selector: String,
    pub signature: String,
    pub start_line: usize,
    pub end_line: usize,
}

#[derive(Debug, Default)]
pub(crate) struct NavigationSymbols {
    pub symbols: Vec<NavigationSymbol>,
    pub match_count: usize,
    pub candidate_total: usize,
    candidates: Vec<(usize, NavigationSymbol)>,
}

fn split_identifier_tokens(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut tokens = Vec::new();
    let mut current = String::new();

    let flush = |buf: &mut String, out: &mut Vec<String>| {
        if !buf.is_empty() {
            let lower = buf.to_lowercase();
            let keep = if lower.is_ascii() {
                lower.len() >= 3
            } else {
                lower.chars().count() >= 2
            };
            if keep {
                out.push(lower);
            }
            buf.clear();
        }
    };

    for (index, &ch) in chars.iter().enumerate() {
        if !ch.is_alphanumeric() {
            flush(&mut current, &mut tokens);
            continue;
        }
        if ch.is_uppercase() && !current.is_empty() {
            let prev = chars[index - 1];
            let next_is_lower = chars.get(index + 1).is_some_and(|next| next.is_lowercase());
            if prev.is_lowercase() || prev.is_numeric() || (prev.is_uppercase() && next_is_lower) {
                flush(&mut current, &mut tokens);
            }
        }
        current.push(ch);
    }
    flush(&mut current, &mut tokens);
    tokens
}

fn bounded_edit_distance(a: &str, b: &str, max_dist: usize) -> Option<usize> {
    let ac: Vec<char> = a.chars().collect();
    let bc: Vec<char> = b.chars().collect();
    if ac.len().abs_diff(bc.len()) > max_dist {
        return None;
    }
    let mut prev: Vec<usize> = (0..=bc.len()).collect();
    let mut curr = vec![0usize; bc.len() + 1];
    for (i, &ca) in ac.iter().enumerate() {
        curr[0] = i + 1;
        let mut row_min = curr[0];
        for (j, &cb) in bc.iter().enumerate() {
            let cost = usize::from(ca != cb);
            curr[j + 1] = (prev[j + 1] + 1).min(curr[j] + 1).min(prev[j] + cost);
            row_min = row_min.min(curr[j + 1]);
        }
        if row_min > max_dist {
            return None;
        }
        std::mem::swap(&mut prev, &mut curr);
    }
    let dist = prev[bc.len()];
    (dist <= max_dist).then_some(dist)
}

fn score_navigation_candidate(query: &str, symbol: &NavigationSymbol) -> usize {
    let base = query.split_once('@').map_or(query, |(head, _)| head).trim();
    if base.is_empty() {
        return 0;
    }
    let base_lower = base.to_lowercase();
    let name_lower = symbol.name.to_lowercase();
    let qualified_lower = symbol.qualified_name.to_lowercase();

    let norm_key = |value: &str| -> String {
        value
            .chars()
            .filter(|ch| ch.is_alphanumeric())
            .flat_map(|ch| ch.to_lowercase())
            .collect()
    };
    let norm_base = norm_key(base);
    let norm_name = norm_key(&symbol.name);
    let norm_qualified = norm_key(&symbol.qualified_name);

    let mut score = 0usize;
    if base == symbol.name || base == symbol.qualified_name {
        score = score.max(1000);
    } else if base_lower == name_lower || base_lower == qualified_lower {
        score = score.max(950);
    } else if !norm_base.is_empty() && (norm_base == norm_name || norm_base == norm_qualified) {
        score = score.max(900);
    } else if qualified_lower.ends_with(&format!(".{base_lower}"))
        || base_lower.ends_with(&format!(".{name_lower}"))
    {
        score = score.max(800);
    } else if base_lower.chars().count() >= 2 {
        if name_lower.starts_with(&base_lower) || base_lower.starts_with(&name_lower) {
            score = score.max(500);
        } else if name_lower.contains(&base_lower) || base_lower.contains(&name_lower) {
            score = score.max(400);
        } else if qualified_lower.contains(&base_lower) {
            score = score.max(300);
        }
    }

    let mut q_tokens = split_identifier_tokens(base);
    q_tokens.sort();
    q_tokens.dedup();
    let s_tokens = split_identifier_tokens(&symbol.qualified_name);
    let overlap = q_tokens
        .iter()
        .filter(|token| s_tokens.contains(token))
        .count();
    score += overlap * 120;

    let tail = base_lower.rsplit('.').next().unwrap_or(&base_lower);
    if tail.chars().count() >= 4 && name_lower.chars().count() >= 4 {
        if let Some(dist) = bounded_edit_distance(tail, &name_lower, 2) {
            if dist > 0 {
                score = score.max(250usize.saturating_sub(dist * 50));
            }
        }
    }

    score
}

impl NavigationSymbols {
    fn record(&mut self, symbol: NavigationSymbol, query: Option<&str>, limit: usize) {
        if let Some(query) = query {
            let exact = query == symbol.name
                || query == symbol.qualified_name
                || query == symbol.selector;
            if exact {
                if self.match_count == 0 {
                    self.candidates.clear();
                }
                self.match_count += 1;
                if self.symbols.len() < limit {
                    self.symbols.push(symbol);
                }
            } else if self.match_count == 0 {
                let score = score_navigation_candidate(query, &symbol);
                if score > 0 {
                    self.candidates.push((score, symbol));
                }
            }
            return;
        }
        self.match_count += 1;
        if self.symbols.len() < limit {
            self.symbols.push(symbol);
        }
    }

    fn finish(mut self, limit: usize) -> Self {
        if self.match_count == 0 && !self.candidates.is_empty() {
            let mut candidates = std::mem::take(&mut self.candidates);
            self.candidate_total = candidates.len();
            candidates.sort_by(|a, b| {
                b.0.cmp(&a.0)
                    .then_with(|| a.1.start_line.cmp(&b.1.start_line))
                    .then_with(|| a.1.selector.cmp(&b.1.selector))
            });
            self.symbols = candidates
                .into_iter()
                .take(limit.min(MAX_NAVIGATION_CANDIDATES))
                .map(|(_, symbol)| symbol)
                .collect();
        } else {
            self.candidates.clear();
        }
        self
    }
}

fn inner_declarator(node: Node<'_>) -> Option<Node<'_>> {
    if let Some(child) = node.child_by_field_name("declarator") {
        return Some(child);
    }
    if matches!(
        node.kind(),
        "reference_declarator" | "parenthesized_declarator" | "attributed_declarator"
    ) {
        let mut cursor = node.walk();
        return node.named_children(&mut cursor).find(|child| {
            let kind = child.kind();
            kind.ends_with("declarator")
                || kind.ends_with("identifier")
                || matches!(
                    kind,
                    "operator_name" | "destructor_name" | "template_function" | "template_method"
                )
        });
    }
    None
}

fn navigation_name(node: Node<'_>, source: &[u8]) -> Option<String> {
    let mut declarator = inner_declarator(node);
    while let Some(current) = declarator {
        if current.kind().ends_with("identifier")
            || matches!(current.kind(), "operator_name" | "destructor_name")
        {
            return Some(compact_text(node_text(current, source), 160).replace("::", "."));
        }
        declarator = inner_declarator(current);
    }
    symbol_name_node(node).map(|part| compact_text(node_text(part, source), 160).replace("::", "."))
}

fn has_function_declarator(node: Node<'_>) -> bool {
    let mut declarator = inner_declarator(node);
    while let Some(current) = declarator {
        if current.kind() == "function_declarator" {
            return true;
        }
        declarator = inner_declarator(current);
    }
    false
}

fn is_navigation_declaration(node: Node<'_>) -> bool {
    let kind = node.kind();
    is_declaration_kind(kind)
        || matches!(
            kind,
            "class_specifier"
                | "struct_specifier"
                | "enum_specifier"
                | "union_specifier"
                | "namespace_definition"
                | "file_scoped_namespace_declaration"
                | "class_name_statement"
                | "signal_statement"
                | "preproc_def"
                | "preproc_function_def"
                | "type_definition"
        )
        || (matches!(kind, "declaration" | "field_declaration") && has_function_declarator(node))
}

fn navigation_qualifier(node: Node<'_>, source: &[u8]) -> String {
    let mut scopes = Vec::new();
    let mut parent = node.parent();
    while let Some(scope) = parent {
        if matches!(
            scope.kind(),
            "class_declaration"
                | "class_definition"
                | "class_specifier"
                | "struct_specifier"
                | "struct_declaration"
                | "enum_specifier"
                | "enum_declaration"
                | "union_specifier"
                | "namespace_declaration"
                | "namespace_definition"
                | "module"
                | "mod_item"
                | "impl_item"
                | "interface_declaration"
                | "record_declaration"
                | "trait_item"
        ) {
            if let Some(name) = navigation_name(scope, source) {
                scopes.push(name);
            }
        }
        parent = scope.parent();
    }
    scopes.reverse();
    scopes.join(".")
}

fn declaration_for_navigation(node: Node<'_>) -> Node<'_> {
    if let Some(parent) = node.parent() {
        if matches!(
            parent.kind(),
            "export_statement" | "decorated_definition" | "template_declaration"
        ) {
            return parent;
        }
    }
    node
}

fn markdown_navigation_symbols(
    source: &str,
    query: Option<&str>,
    limit: usize,
) -> NavigationSymbols {
    use pulldown_cmark::{Event, Parser, Tag, TagEnd};

    let mut headings = Vec::new();
    let mut current = None;
    let line_breaks = source
        .match_indices('\n')
        .map(|(index, _)| index)
        .collect::<Vec<_>>();
    for (event, range) in Parser::new(source).into_offset_iter() {
        match event {
            Event::Start(Tag::Heading { level, .. }) => {
                let line = line_breaks.partition_point(|index| *index < range.start) + 1;
                current = Some((level as usize, line, String::new()));
            }
            Event::Text(text) | Event::Code(text) => {
                if let Some((_, _, title)) = &mut current {
                    title.push_str(&text);
                }
            }
            Event::End(TagEnd::Heading(_)) => {
                if let Some(heading) = current.take() {
                    headings.push(heading);
                }
            }
            _ => {}
        }
    }

    let mut sections: Vec<NavigationSymbol> = Vec::new();
    let mut parents: Vec<(usize, usize)> = Vec::new();
    let last_line = line_breaks.len() + usize::from(!source.ends_with('\n'));
    for (level, start_line, title) in headings {
        while parents
            .last()
            .is_some_and(|(parent_level, _)| *parent_level >= level)
        {
            if let Some((_, index)) = parents.pop() {
                let symbol: &mut NavigationSymbol = &mut sections[index];
                symbol.end_line = start_line - 1;
            }
        }
        let name = compact_text(&title, 160);
        let qualified_name = parents.last().map_or_else(
            || name.clone(),
            |(_, index)| format!("{}.{}", sections[*index].qualified_name, name),
        );
        parents.push((level, sections.len()));
        sections.push(NavigationSymbol {
            selector: format!("{qualified_name}@{start_line}:1"),
            signature: format!("{} {name}", "#".repeat(level)),
            name,
            qualified_name,
            start_line,
            end_line: last_line,
        });
    }
    let mut result = NavigationSymbols::default();
    for section in sections {
        result.record(section, query, limit);
    }
    result.finish(limit)
}

pub(crate) fn source_navigation_symbols(
    path: &Path,
    source: &str,
    query: Option<&str>,
    limit: usize,
) -> Result<NavigationSymbols, String> {
    let query = query.map(|value| value.trim().replace("::", "."));
    if markdown_path(path) {
        return Ok(markdown_navigation_symbols(source, query.as_deref(), limit));
    }
    let mut best_tree = None;
    for language in navigation_languages(path) {
        let parsed = parse_with_language(language, source.as_bytes())?;
        let errors = count_errors(parsed.root_node());
        if best_tree.as_ref().is_none_or(|(count, _)| errors < *count) {
            best_tree = Some((errors, parsed));
        }
        if errors == 0 {
            break;
        }
    }
    let Some((_, tree)) = best_tree else {
        return Err("SOURCE_NAVIGATION_UNSUPPORTED_LANGUAGE".to_string());
    };
    let mut result = NavigationSymbols::default();
    let bytes = source.as_bytes();
    let mut stack = vec![tree.root_node()];
    while let Some(node) = stack.pop() {
        if is_navigation_declaration(node) && !node.has_error() {
            if let Some(declared_name) =
                navigation_name(node, bytes).filter(|value| !value.is_empty())
            {
                let scope = navigation_qualifier(node, bytes);
                let name = declared_name
                    .rsplit('.')
                    .next()
                    .unwrap_or(&declared_name)
                    .to_string();
                let qualified_name = if scope.is_empty() {
                    declared_name
                } else {
                    format!("{scope}.{declared_name}")
                };
                let declaration = declaration_for_navigation(node);
                let start = declaration.start_position();
                let end = declaration.end_position();
                let start_line = start.row + 1;
                result.record(
                    NavigationSymbol {
                        selector: format!("{qualified_name}@{start_line}:{}", start.column + 1),
                        name,
                        qualified_name,
                        signature: signature_for_node(node, bytes),
                        start_line,
                        end_line: (end.row + usize::from(end.column != 0)).max(start_line),
                    },
                    query.as_deref(),
                    limit,
                );
            }
        }
        let mut cursor = node.walk();
        let children = node.named_children(&mut cursor).collect::<Vec<_>>();
        stack.extend(children.into_iter().rev());
    }
    Ok(result.finish(limit))
}

fn count_errors(root: Node<'_>) -> usize {
    let mut count = 0;
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        if node.is_error() || node.is_missing() {
            count += 1;
        }
        let mut cursor = node.walk();
        stack.extend(node.children(&mut cursor));
    }
    count
}

fn module_export_name(node: Node<'_>, source: &[u8]) -> String {
    node_text(node, source)
        .trim()
        .trim_matches(|character| character == '\'' || character == '"')
        .to_string()
}

fn declaration_export_names<'a>(
    declaration: Node<'a>,
    source: &'a [u8],
) -> Vec<(String, usize, usize)> {
    if matches!(
        declaration.kind(),
        "lexical_declaration" | "variable_declaration"
    ) {
        let mut names = Vec::new();
        let mut stack = vec![declaration];
        while let Some(node) = stack.pop() {
            if node.kind() == "variable_declarator" {
                if let Some(name) = node.child_by_field_name("name") {
                    let value = module_export_name(name, source);
                    if !value.is_empty() {
                        let position = name.start_position();
                        names.push((value, position.row, position.column));
                    }
                }
                continue;
            }
            let mut cursor = node.walk();
            stack.extend(node.named_children(&mut cursor));
        }
        return names;
    }

    declaration
        .child_by_field_name("name")
        .map(|name| {
            let position = name.start_position();
            (
                module_export_name(name, source),
                position.row,
                position.column,
            )
        })
        .filter(|(name, _, _)| !name.is_empty())
        .into_iter()
        .collect()
}

fn export_statement_names<'a>(
    statement: Node<'a>,
    source: &'a [u8],
) -> Vec<(String, usize, usize)> {
    let mut cursor = statement.walk();
    if let Some(default_node) = statement
        .children(&mut cursor)
        .find(|child| child.kind() == "default")
    {
        let position = default_node.start_position();
        return vec![("default".to_string(), position.row, position.column)];
    }

    if let Some(declaration) = statement.child_by_field_name("declaration") {
        return declaration_export_names(declaration, source);
    }

    let mut names = Vec::new();
    let mut stack = vec![statement];
    while let Some(node) = stack.pop() {
        if node.kind() == "export_specifier" {
            if let Some(name) = node
                .child_by_field_name("alias")
                .or_else(|| node.child_by_field_name("name"))
            {
                let value = module_export_name(name, source);
                if !value.is_empty() {
                    let position = name.start_position();
                    names.push((value, position.row, position.column));
                }
            }
            continue;
        }
        let mut cursor = node.walk();
        stack.extend(node.named_children(&mut cursor));
    }
    names
}

fn duplicate_module_export_positions(
    root: Node<'_>,
    source: &[u8],
    language_name: &str,
) -> Vec<(usize, usize, String)> {
    if !matches!(language_name, "javascript" | "typescript" | "tsx") {
        return Vec::new();
    }
    let mut seen = HashSet::new();
    let mut duplicates = Vec::new();
    let mut cursor = root.walk();
    for statement in root.named_children(&mut cursor) {
        if statement.kind() != "export_statement" {
            continue;
        }
        for (name, row, column) in export_statement_names(statement, source) {
            if !seen.insert(name.clone()) {
                duplicates.push((row, column, name));
            }
        }
    }
    duplicates
}

fn module_export_names(root: Node<'_>, source: &[u8], language_name: &str) -> Vec<String> {
    if !matches!(language_name, "javascript" | "typescript" | "tsx") {
        return Vec::new();
    }
    let mut names = Vec::new();
    let mut seen = HashSet::new();
    let mut cursor = root.walk();
    for statement in root.named_children(&mut cursor) {
        if statement.kind() != "export_statement" {
            continue;
        }
        for (name, _, _) in export_statement_names(statement, source) {
            if !name.is_empty() && seen.insert(name.clone()) {
                names.push(name);
            }
        }
    }
    names
}

pub fn check_source_syntax(path: &Path, source: &[u8]) -> Result<SourceSyntaxCheckResult, String> {
    if source.len() as u64 > MAX_AST_FILE_BYTES {
        return Err(format!(
            "AST_SOURCE_TOO_LARGE: {} bytes exceeds the {} byte parser limit.",
            source.len(),
            MAX_AST_FILE_BYTES
        ));
    }
    let Some((language_name, language)) = language_for_path(path) else {
        return Ok(SourceSyntaxCheckResult {
            path: path.to_string_lossy().replace('\\', "/"),
            language: None,
            applicable: false,
            has_errors: false,
            error_count: 0,
            first_error_line: None,
            first_error_column: None,
            errors: Vec::new(),
            errors_truncated: false,
            module_exports: Vec::new(),
        });
    };
    let mut parser = Parser::new();
    parser
        .set_language(&language)
        .map_err(|error| format!("AST_LANGUAGE_INIT_FAILED: {error}"))?;
    let tree = parser
        .parse(source, None)
        .ok_or_else(|| "AST_PARSE_FAILED: parser returned no syntax tree.".to_string())?;
    let root = tree.root_node();
    let mut errors = Vec::new();
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        if node.is_error() || node.is_missing() {
            let position = node.start_position();
            errors.push((
                position.row,
                position.column,
                if node.is_missing() {
                    format!("missing_{}", node.kind())
                } else {
                    "parse_error".to_string()
                },
                None,
            ));
        }
        let mut cursor = node.walk();
        stack.extend(node.children(&mut cursor));
    }
    errors.extend(
        duplicate_module_export_positions(root, source, language_name)
            .into_iter()
            .map(|(row, column, symbol)| {
                (row, column, "duplicate_export".to_string(), Some(symbol))
            }),
    );
    errors.sort_unstable();
    errors.dedup_by(|left, right| left.0 == right.0 && left.1 == right.1);
    let first = errors.first();
    let reported_errors = errors
        .iter()
        .take(MAX_REPORTED_SYNTAX_ERRORS)
        .map(|(row, column, kind, symbol)| SourceSyntaxError {
            line: row + 1,
            column: column + 1,
            kind: kind.clone(),
            symbol: symbol.clone(),
        })
        .collect::<Vec<_>>();
    Ok(SourceSyntaxCheckResult {
        path: path.to_string_lossy().replace('\\', "/"),
        language: Some(language_name.to_string()),
        applicable: true,
        has_errors: !errors.is_empty(),
        error_count: errors.len(),
        first_error_line: first.map(|position| position.0 + 1),
        first_error_column: first.map(|position| position.1 + 1),
        errors_truncated: errors.len() > reported_errors.len(),
        errors: reported_errors,
        module_exports: module_export_names(root, source, language_name),
    })
}

pub fn query_file(
    workspace: &Path,
    path: &Path,
    query: Option<&str>,
    kinds: Option<&str>,
    max_results: Option<usize>,
) -> Result<AstQueryResult, String> {
    let metadata_before =
        fs::metadata(path).map_err(|error| format!("AST_FILE_METADATA_FAILED: {error}"))?;
    if metadata_before.len() > MAX_AST_FILE_BYTES {
        return Err(format!(
            "AST_FILE_TOO_LARGE: {} bytes exceeds the {} byte parser limit.",
            metadata_before.len(),
            MAX_AST_FILE_BYTES
        ));
    }
    let modified_before = metadata_before
        .modified()
        .map_err(|error| format!("AST_FILE_METADATA_FAILED: {error}"))?
        .duration_since(UNIX_EPOCH)
        .map_err(|error| format!("AST_FILE_METADATA_FAILED: {error}"))?
        .as_millis();
    let source = fs::read(path).map_err(|error| format!("AST_FILE_READ_FAILED: {error}"))?;
    let metadata =
        fs::metadata(path).map_err(|error| format!("AST_FILE_METADATA_FAILED: {error}"))?;
    let modified_ms = metadata
        .modified()
        .map_err(|error| format!("AST_FILE_METADATA_FAILED: {error}"))?
        .duration_since(UNIX_EPOCH)
        .map_err(|error| format!("AST_FILE_METADATA_FAILED: {error}"))?
        .as_millis();
    if metadata.len() != metadata_before.len() || modified_ms != modified_before {
        return Err(
            "AST_FILE_CHANGED_DURING_PARSE: retry the query against the current file version."
                .to_string(),
        );
    }
    let (language, tree) = parse_source(path, &source)?;
    let root = tree.root_node();
    let query = query.unwrap_or_default().trim().to_ascii_lowercase();
    let kind_filter = kinds
        .unwrap_or_default()
        .split(',')
        .map(|kind| kind.trim().to_ascii_lowercase())
        .filter(|kind| !kind.is_empty())
        .collect::<Vec<_>>();
    let limit = max_results
        .unwrap_or(DEFAULT_RESULT_LIMIT)
        .clamp(1, MAX_RESULT_LIMIT);
    let mut exact_symbols = Vec::new();
    let mut fuzzy_symbols = Vec::new();
    let mut matched_count = 0;
    let mut exact_match_count = 0;
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        if node.is_named() && is_declaration_kind(node.kind()) {
            if let Some(name_node) = symbol_name_node(node) {
                let name = compact_text(node_text(name_node, &source), 160);
                let kind = normalized_symbol_kind(node.kind()).to_string();
                let signature = signature_for_node(node, &source);
                let normalized_name = name.to_ascii_lowercase();
                let exact_query_match = !query.is_empty() && normalized_name == query;
                let matches_query = query.is_empty()
                    || normalized_name.contains(&query)
                    || signature.to_ascii_lowercase().contains(&query)
                    || node.kind().to_ascii_lowercase().contains(&query);
                let matches_kind = kind_filter.is_empty()
                    || kind_filter
                        .iter()
                        .any(|expected| expected == &kind || expected == node.kind());
                if !name.is_empty() && matches_query && matches_kind {
                    matched_count += 1;
                    if exact_query_match {
                        exact_match_count += 1;
                    }
                    let target = if exact_query_match {
                        &mut exact_symbols
                    } else {
                        &mut fuzzy_symbols
                    };
                    if target.len() < limit {
                        let start = node.start_position();
                        target.push(AstSymbol {
                            name,
                            kind,
                            syntax_kind: node.kind().to_string(),
                            start_line: start.row + 1,
                            start_column: start.column + 1,
                            end_line: node.end_position().row + 1,
                            signature,
                        });
                    }
                }
            }
        }
        let mut cursor = node.walk();
        stack.extend(node.named_children(&mut cursor));
    }
    exact_symbols.sort_by_key(|symbol| (symbol.start_line, symbol.start_column));
    fuzzy_symbols.sort_by_key(|symbol| (symbol.start_line, symbol.start_column));
    let remaining = limit.saturating_sub(exact_symbols.len());
    let mut symbols = exact_symbols;
    symbols.extend(fuzzy_symbols.into_iter().take(remaining));
    let error_count = count_errors(root);
    Ok(AstQueryResult {
        path: relative_path(workspace, path),
        language: language.to_string(),
        query,
        root_kind: root.kind().to_string(),
        has_errors: root.has_error(),
        error_count,
        size_bytes: metadata.len(),
        modified_ms,
        version_token: format!("{}:{}", metadata.len(), modified_ms),
        exact_match_count,
        symbols,
        truncated: matched_count > limit,
        note: "Tree-sitter syntax tree query. Results are parser-backed but do not include compiler type resolution."
            .to_string(),
    })
}

fn should_visit(path: &Path) -> bool {
    let normalized = path.to_string_lossy().replace('\\', "/");
    ![
        "/.git/",
        "/node_modules/",
        "/dist/",
        "/target/",
        "/.MAIN/traces/",
        "/test-results/",
        "/playwright-report/",
    ]
    .iter()
    .any(|part| normalized.contains(part))
}

fn collect_reference_files(scope: &Path) -> Vec<PathBuf> {
    if scope.is_file() {
        return language_for_path(scope)
            .map(|_| vec![scope.to_path_buf()])
            .unwrap_or_default();
    }
    WalkDir::new(scope)
        .into_iter()
        .filter_entry(|entry| should_visit(entry.path()))
        .filter_map(Result::ok)
        .filter(|entry| entry.file_type().is_file() && language_for_path(entry.path()).is_some())
        .map(|entry| entry.into_path())
        .take(MAX_REFERENCE_FILES)
        .collect()
}

fn is_identifier_kind(kind: &str) -> bool {
    kind == "identifier"
        || kind == "type_identifier"
        || kind == "field_identifier"
        || kind == "property_identifier"
        || kind == "namespace_identifier"
}

fn occurrence_role(node: Node<'_>) -> &'static str {
    let Some(parent) = node.parent() else {
        return "reference";
    };
    if is_declaration_kind(parent.kind()) {
        if let Some(name) = symbol_name_node(parent) {
            if name.start_byte() == node.start_byte() && name.end_byte() == node.end_byte() {
                return "definition";
            }
        }
    }
    if parent.kind().contains("import") || parent.kind().contains("use_") {
        return "import";
    }
    if parent.kind().contains("call") || parent.kind() == "macro_invocation" {
        return "call";
    }
    "reference"
}

fn source_line(source: &[u8], row: usize) -> String {
    let text = String::from_utf8_lossy(source);
    compact_text(text.lines().nth(row).unwrap_or_default(), 260)
}

pub fn find_references(
    workspace: &Path,
    scope: &Path,
    symbol: &str,
    max_results: Option<usize>,
) -> Result<SymbolReferencesResult, String> {
    let symbol = symbol.trim();
    if symbol.is_empty() {
        return Err("AST_SYMBOL_REQUIRED: symbol cannot be empty.".to_string());
    }
    let limit = max_results
        .unwrap_or(DEFAULT_RESULT_LIMIT)
        .clamp(1, MAX_RESULT_LIMIT);
    let files = collect_reference_files(scope);
    let mut occurrences = Vec::new();
    let mut total_matches = 0;
    let mut scanned_files = 0;
    let mut skipped_files = 0;
    let mut parse_failures = 0;

    for path in files {
        let metadata = match fs::metadata(&path) {
            Ok(metadata) if metadata.len() <= MAX_REFERENCE_FILE_BYTES => metadata,
            _ => {
                skipped_files += 1;
                continue;
            }
        };
        if metadata.len() == 0 {
            continue;
        }
        let source = match fs::read(&path) {
            Ok(source) => source,
            Err(_) => {
                skipped_files += 1;
                continue;
            }
        };
        let (language, tree) = match parse_source(&path, &source) {
            Ok(parsed) => parsed,
            Err(_) => {
                parse_failures += 1;
                continue;
            }
        };
        scanned_files += 1;
        let mut stack = vec![tree.root_node()];
        while let Some(node) = stack.pop() {
            if is_identifier_kind(node.kind()) && node_text(node, &source) == symbol {
                total_matches += 1;
                if occurrences.len() < limit {
                    let position = node.start_position();
                    occurrences.push(SymbolOccurrence {
                        path: relative_path(workspace, &path),
                        language: language.to_string(),
                        role: occurrence_role(node).to_string(),
                        syntax_kind: node.kind().to_string(),
                        line: position.row + 1,
                        column: position.column + 1,
                        context: source_line(&source, position.row),
                    });
                }
            }
            let mut cursor = node.walk();
            stack.extend(node.named_children(&mut cursor));
        }
    }
    occurrences.sort_by(|left, right| {
        left.path
            .cmp(&right.path)
            .then(left.line.cmp(&right.line))
            .then(left.column.cmp(&right.column))
    });
    Ok(SymbolReferencesResult {
        symbol: symbol.to_string(),
        scope: relative_path(workspace, scope),
        scanned_files,
        skipped_files,
        parse_failures,
        occurrences,
        truncated: total_matches > limit,
        note: "Tree-sitter syntax-level references. Same-name identifiers may refer to different semantic symbols; verify compiler/type information when ambiguity matters."
            .to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::{check_source_syntax, find_references, query_file};
    use std::fs;
    use std::path::Path;
    use tempfile::tempdir;

    #[test]
    fn typescript_ast_query_returns_real_declarations() {
        let root = tempdir().unwrap();
        let path = root.path().join("sample.ts");
        fs::write(
            &path,
            "export class Greeter { greet(name: string) { return name; } }\nexport function buildGreeter() { return new Greeter(); }\n",
        )
        .unwrap();
        let result = query_file(root.path(), &path, None, None, Some(20)).unwrap();
        assert_eq!(result.language, "typescript");
        assert_eq!(result.query, "");
        assert_eq!(result.exact_match_count, 0);
        assert_eq!(result.size_bytes, fs::metadata(&path).unwrap().len());
        assert_eq!(
            result.version_token,
            format!("{}:{}", result.size_bytes, result.modified_ms)
        );
        assert!(result.symbols.iter().any(|symbol| symbol.name == "Greeter"));
        assert!(result
            .symbols
            .iter()
            .any(|symbol| symbol.name == "buildGreeter"));
    }

    #[test]
    fn source_syntax_check_rejects_the_malformed_md_viewer_edit() {
        let malformed = check_source_syntax(
            Path::new("src/toolbar.js"),
            b"export function bindToolbar() { return true; }\n}entFile(filePath) {\n",
        )
        .unwrap();
        assert!(malformed.applicable);
        assert!(malformed.has_errors);
        assert!(malformed.error_count > 0);
        assert_eq!(malformed.first_error_line, Some(2));
        assert!(malformed.errors.iter().any(|error| error.line == 2));

        let valid = check_source_syntax(
            Path::new("src/toolbar.tsx"),
            b"export const Toolbar = () => <button>Save</button>;\n",
        )
        .unwrap();
        assert!(valid.applicable);
        assert!(!valid.has_errors);

        let unsupported = check_source_syntax(Path::new("README.md"), b"# MAIN\n").unwrap();
        assert!(!unsupported.applicable);
    }

    #[test]
    fn source_syntax_check_rejects_duplicate_module_exports() {
        let duplicate = check_source_syntax(
            Path::new("src/toolbar.js"),
            b"export function updateTheme(theme) { return theme; }\nexport function updateTheme(theme) { return theme; }\n",
        )
        .unwrap();

        assert!(duplicate.applicable);
        assert!(duplicate.has_errors);
        assert!(duplicate.error_count > 0);
        assert_eq!(duplicate.first_error_line, Some(2));
        assert!(duplicate
            .errors
            .iter()
            .any(|error| error.kind == "duplicate_export"
                && error.symbol.as_deref() == Some("updateTheme")));
        assert_eq!(duplicate.module_exports, vec!["updateTheme"]);
    }

    #[test]
    fn source_syntax_check_exposes_independent_md_viewer_errors_for_stepwise_repair() {
        let broken = check_source_syntax(
            Path::new("src/toolbar.js"),
            b"export function updateTheme(theme) { return theme; }\n}entFile(filePath) {}\nexport function updateTheme(theme) { return theme; }\n",
        )
        .unwrap();
        assert!(broken
            .errors
            .iter()
            .any(|error| error.kind == "parse_error"));
        assert!(broken.errors.iter().any(|error| {
            error.kind == "duplicate_export" && error.symbol.as_deref() == Some("updateTheme")
        }));

        let parser_repaired = check_source_syntax(
            Path::new("src/toolbar.js"),
            b"export function updateTheme(theme) { return theme; }\nexport function setCurrentFile(filePath) {}\nexport function updateTheme(theme) { return theme; }\n",
        )
        .unwrap();
        assert!(parser_repaired.error_count < broken.error_count);
        assert!(parser_repaired
            .errors
            .iter()
            .all(|error| error.kind == "duplicate_export"));
    }

    #[test]
    fn ast_query_prioritizes_exact_names_over_many_fuzzy_matches() {
        let root = tempdir().unwrap();
        let path = root.path().join("sample.ts");
        let mut source = String::from("function target() { return 1; }\n");
        for index in 0..24 {
            source.push_str(&format!(
                "function targetFuzzy{index}() {{ return {index}; }}\n"
            ));
        }
        source.push_str("function target() { return 2; }\n");
        fs::write(&path, source).unwrap();

        let result = query_file(root.path(), &path, Some("  TARGET  "), None, Some(3)).unwrap();

        assert_eq!(result.query, "target");
        assert_eq!(result.exact_match_count, 2);
        assert_eq!(result.symbols.len(), 3);
        assert_eq!(result.symbols[0].name, "target");
        assert_eq!(result.symbols[1].name, "target");
        assert_eq!(
            result
                .symbols
                .iter()
                .filter(|symbol| symbol.name == "target")
                .count(),
            2
        );
        assert!(result.truncated);
    }

    #[test]
    fn syntax_reference_search_ignores_comments_and_strings() {
        let root = tempdir().unwrap();
        let path = root.path().join("sample.ts");
        fs::write(
            &path,
            "function target() { return 1; }\nconst value = target();\n// target\nconst text = 'target';\n",
        )
        .unwrap();
        let result = find_references(root.path(), root.path(), "target", Some(20)).unwrap();
        assert_eq!(result.occurrences.len(), 2);
        assert!(result
            .occurrences
            .iter()
            .any(|item| item.role == "definition"));
        assert!(result.occurrences.iter().any(|item| item.role == "call"));
    }
}
