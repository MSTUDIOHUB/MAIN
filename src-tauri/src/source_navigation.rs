use crate::code_ast::{self, NavigationSymbol, NavigationSymbols};
use crate::{
    open_regular_workspace_file, read_file_window_from_reader, resolve_workspace_root,
    run_file_read_io, ReadFileWindowResult, WorkspaceState,
};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::io::{BufRead, BufReader, Cursor, Read, Seek};
use std::path::{Path, PathBuf};
use tauri::State;
use walkdir::WalkDir;

const OUTLINE_LINE_THRESHOLD: usize = 800;
const MAX_OUTLINE_SYMBOLS: usize = 80;
const MAX_OUTLINE_CHARS: usize = 10_000;
const MAX_SKELETON_ENTRIES: usize = 512;
const MAX_SKELETON_FILES: usize = 24;
const MAX_SKELETON_FILE_BYTES: u64 = 256 * 1024;
const MAX_SKELETON_BYTES: u64 = 2 * 1024 * 1024;

#[derive(Serialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub(crate) enum SourceNavigationResult {
    Source {
        window: ReadFileWindowResult,
    },
    Navigation {
        path: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        content_version: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        total_lines: Option<usize>,
        reason: &'static str,
        symbols: Vec<NavigationSymbol>,
        truncated: bool,
    },
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct ReadRequest {
    symbol: Option<String>,
    expected_version: Option<String>,
    auto_outline: bool,
    outline_only: bool,
    start_line: Option<usize>,
    end_line: Option<usize>,
    max_lines: Option<usize>,
    max_chars: Option<usize>,
    start_char: Option<usize>,
}

impl ReadRequest {
    fn verify_version(&self, version: &str) -> Result<(), String> {
        if self
            .expected_version
            .as_deref()
            .is_some_and(|expected| expected != version)
        {
            return Err(format!("SOURCE_VERSION_MISMATCH: current file version is {version}. Refresh the outline or source range before retrying."));
        }
        Ok(())
    }

    fn exact_window<R: BufRead>(
        &self,
        path: String,
        reader: &mut R,
    ) -> Result<SourceNavigationResult, String> {
        let window = read_file_window_from_reader(
            path,
            reader,
            self.start_line,
            self.end_line,
            self.max_lines,
            self.max_chars,
            self.start_char,
        )?;
        self.verify_version(&window.content_version)?;
        Ok(SourceNavigationResult::Source { window })
    }

    fn outline(
        &self,
        path: String,
        version: Option<String>,
        lines: Option<usize>,
        reason: &'static str,
        result: NavigationSymbols,
    ) -> SourceNavigationResult {
        let mut remaining = self
            .max_chars
            .unwrap_or(MAX_OUTLINE_CHARS)
            .min(MAX_OUTLINE_CHARS);
        let symbols = result
            .symbols
            .into_iter()
            .take_while(|symbol| {
                let chars = serde_json::to_string(symbol)
                    .map_or(remaining, |value| value.chars().count() + 1);
                if chars > remaining {
                    return false;
                }
                remaining -= chars;
                true
            })
            .collect::<Vec<_>>();
        let total = if result.match_count > 0 {
            result.match_count
        } else {
            result.candidate_total
        };
        SourceNavigationResult::Navigation {
            path,
            content_version: version,
            total_lines: lines,
            reason,
            truncated: total > symbols.len(),
            symbols,
        }
    }

    fn symbol_window(
        &self,
        path: String,
        source: &str,
        symbol: &NavigationSymbol,
    ) -> Result<SourceNavigationResult, String> {
        let start = self.start_line.unwrap_or(symbol.start_line);
        let end = self.end_line.unwrap_or(symbol.end_line);
        if start < symbol.start_line
            || end > symbol.end_line
            || start > end
            || self.start_char.is_some() && (self.start_line.is_some() || self.end_line.is_some())
        {
            return Err(
                "SOURCE_SYMBOL_RANGE_INVALID: continuation must stay within the selected symbol."
                    .to_string(),
            );
        }
        let mut char_end = None;
        let mut max_chars = self.max_chars;
        if self.start_char.is_some() {
            let mut lines = source
                .split_inclusive('\n')
                .map(|line| line.chars().count());
            let from = lines.by_ref().take(symbol.start_line - 1).sum::<usize>();
            let to = from
                + lines
                    .take(symbol.end_line - symbol.start_line + 1)
                    .sum::<usize>();
            let cursor = self.start_char.unwrap_or_default();
            if !(from..to).contains(&cursor) {
                return Err(
                    "SOURCE_SYMBOL_RANGE_INVALID: character cursor is outside the selected symbol."
                        .to_string(),
                );
            }
            char_end = Some(to);
            max_chars = Some(
                max_chars
                    .unwrap_or(crate::READ_FILE_WINDOW_DEFAULT_MAX_CHARS)
                    .min(to - cursor),
            );
        }
        let mut window = read_file_window_from_reader(
            path,
            &mut Cursor::new(source.as_bytes()),
            Some(start),
            Some(end),
            self.max_lines,
            max_chars,
            self.start_char,
        )?;
        window.next_start_line = window.next_start_line.filter(|line| *line <= end);
        if let Some(to) = char_end {
            window.next_start_char = window.next_start_char.filter(|position| *position < to);
        }
        Ok(SourceNavigationResult::Source { window })
    }
}

fn read_in_workspace(
    path: String,
    workspace: &Path,
    request: &ReadRequest,
) -> Result<SourceNavigationResult, String> {
    let mut file = open_regular_workspace_file(&path, workspace)?;
    let query = request
        .symbol
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let explicit_outline = request.outline_only || query.is_some();
    let automatic_outline = request.auto_outline
        && request.start_line.is_none()
        && request.end_line.is_none()
        && request.max_lines.is_none()
        && request.start_char.is_none();
    if !explicit_outline && !automatic_outline {
        return request.exact_window(path, &mut BufReader::new(file));
    }

    let unavailable = if !code_ast::supports_source_navigation(Path::new(&path)) {
        Some("unsupported_language")
    } else if file.metadata().map_err(|error| error.to_string())?.len()
        > code_ast::MAX_AST_FILE_BYTES
    {
        Some("parse_limit")
    } else {
        None
    };
    if let Some(reason) = unavailable {
        return if explicit_outline {
            unavailable_outline(path, file, request, reason)
        } else {
            request.exact_window(path, &mut BufReader::new(file))
        };
    }

    // Use one opened, bounded snapshot for symbol ranges, source bytes and the
    // version. Reopening by path could race a file change between parse and read.
    let mut bytes = Vec::new();
    Read::by_ref(&mut file)
        .take(code_ast::MAX_AST_FILE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| error.to_string())?;
    if bytes.len() as u64 > code_ast::MAX_AST_FILE_BYTES {
        file.rewind().map_err(|error| error.to_string())?;
        return if explicit_outline {
            unavailable_outline(path, file, request, "parse_limit")
        } else {
            request.exact_window(path, &mut BufReader::new(file))
        };
    }
    let source = std::str::from_utf8(&bytes).map_err(|error| error.to_string())?;
    let total_lines = source.lines().count();
    if !explicit_outline && total_lines <= OUTLINE_LINE_THRESHOLD {
        return request.exact_window(path, &mut Cursor::new(&bytes));
    }

    let content_version = format!("sha256-{:x}", Sha256::digest(&bytes));
    request.verify_version(&content_version)?;
    let symbols = match code_ast::source_navigation_symbols(
        Path::new(&path),
        source,
        query,
        MAX_OUTLINE_SYMBOLS,
    ) {
        Ok(symbols) => symbols,
        Err(_) if !explicit_outline => return request.exact_window(path, &mut Cursor::new(&bytes)),
        Err(error) => return Err(error),
    };
    let reason = if query.is_some() {
        match symbols.match_count {
            0 => "symbol_not_found",
            1 if request.outline_only => "file_outline",
            1 => return request.symbol_window(path, source, &symbols.symbols[0]),
            _ => "ambiguous_symbol",
        }
    } else if request.outline_only {
        "file_outline"
    } else if symbols.match_count == 0 {
        return request.exact_window(path, &mut Cursor::new(&bytes));
    } else {
        "large_file"
    };
    Ok(request.outline(
        path,
        Some(content_version),
        Some(total_lines),
        reason,
        symbols,
    ))
}

fn unavailable_outline(
    path: String,
    file: std::fs::File,
    request: &ReadRequest,
    reason: &'static str,
) -> Result<SourceNavigationResult, String> {
    if request.expected_version.is_some() {
        let window = read_file_window_from_reader(
            path.clone(),
            &mut BufReader::new(file),
            None,
            None,
            Some(1),
            Some(1),
            None,
        )?;
        request.verify_version(&window.content_version)?;
        return Ok(request.outline(
            path,
            Some(window.content_version),
            Some(window.total_lines),
            reason,
            NavigationSymbols::default(),
        ));
    }
    Ok(request.outline(path, None, None, reason, NavigationSymbols::default()))
}

#[tauri::command]
pub(crate) async fn read_source_navigation(
    state: State<'_, WorkspaceState>,
    path: String,
    workspace: Option<String>,
    symbol: Option<String>,
    expected_version: Option<String>,
    auto_outline: Option<bool>,
    outline_only: Option<bool>,
    start_line: Option<usize>,
    end_line: Option<usize>,
    max_lines: Option<usize>,
    max_chars: Option<usize>,
    start_char: Option<usize>,
    full_access: Option<bool>,
) -> Result<SourceNavigationResult, String> {
    let default_root = if workspace
        .as_deref()
        .is_some_and(|value| !value.trim().is_empty())
    {
        PathBuf::new()
    } else {
        state.get_root()?
    };
    run_file_read_io(move || {
        let workspace = resolve_workspace_root(&WorkspaceState::new(default_root), workspace)?;
        let root = crate::file_tool_root(&workspace, &path, full_access).to_path_buf();
        read_in_workspace(
            path,
            &root,
            &ReadRequest {
                symbol,
                expected_version,
                auto_outline: auto_outline.unwrap_or(false),
                outline_only: outline_only.unwrap_or(false),
                start_line,
                end_line,
                max_lines,
                max_chars,
                start_char,
            },
        )
    })
    .await
}

#[doc(hidden)]
pub fn read_source_navigation_for_harness(
    workspace: &Path,
    path: String,
    args: &serde_json::Value,
) -> Result<serde_json::Value, String> {
    let request = serde_json::from_value(args.clone()).map_err(|error| error.to_string())?;
    serde_json::to_value(read_in_workspace(path, workspace, &request)?)
        .map_err(|error| error.to_string())
}

pub(crate) fn limit_skeleton_output(mut output: String, max_chars: usize, omitted: bool) -> String {
    if !omitted && output.chars().count() <= max_chars {
        return output;
    }
    let marker = "... [more entries omitted; narrow path or increase depth/budget]\n";
    let keep = max_chars.saturating_sub(marker.chars().count());
    if let Some((byte_index, _)) = output.char_indices().nth(keep) {
        output.truncate(byte_index);
        if let Some(last_line) = output.rfind('\n') {
            output.truncate(last_line + 1);
        }
    }
    let remaining = max_chars.saturating_sub(output.chars().count());
    output.extend(marker.chars().take(remaining));
    output
}

pub(crate) fn project_symbol_skeleton(
    workspace: &Path,
    root: &Path,
    depth: usize,
    max_chars: usize,
) -> String {
    let relative = |path: &Path| {
        path.strip_prefix(workspace)
            .unwrap_or(path)
            .to_string_lossy()
            .replace('\\', "/")
    };
    let scope = relative(root);
    let mut output = format!(
        "PROJECT_SKELETON {}\n",
        if scope.is_empty() { "." } else { &scope }
    );
    let mut output_chars = output.chars().count();
    let mut bytes_left = MAX_SKELETON_BYTES;
    let mut analyzed = 0;
    let mut omitted = false;
    let entries = WalkDir::new(root)
        .follow_links(false)
        .sort_by_file_name()
        .max_depth(depth.saturating_add(1))
        .into_iter()
        .filter_entry(|entry| {
            entry.depth() == 0
                || (!entry.path_is_symlink()
                    && !entry
                        .file_name()
                        .to_str()
                        .is_some_and(crate::should_skip_source_search_dir))
        });
    for (index, entry) in entries.enumerate() {
        if index >= MAX_SKELETON_ENTRIES || output_chars >= max_chars {
            omitted = true;
            break;
        }
        let Ok(entry) = entry else {
            omitted = true;
            continue;
        };
        if entry.depth() == 0 {
            continue;
        }
        let path = relative(entry.path());
        let mut row = if entry.file_type().is_dir() {
            format!("{path}/\n")
        } else if entry.file_type().is_file()
            && (code_ast::supports_source_navigation(entry.path())
                || entry
                    .path()
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .is_some_and(|ext| crate::SKELETON_WHITELIST_EXT.contains(&ext)))
        {
            format!("{path}\n")
        } else {
            continue;
        };
        let supported_file =
            entry.file_type().is_file() && code_ast::supports_source_navigation(entry.path());
        if supported_file && analyzed < MAX_SKELETON_FILES && bytes_left > 0 {
            let cap = bytes_left.min(MAX_SKELETON_FILE_BYTES);
            if let Ok(file) = open_regular_workspace_file(&path, workspace) {
                let size = file.metadata().map_or(u64::MAX, |metadata| metadata.len());
                if size <= cap {
                    // Charge the read even if the file changed or its parser fails.
                    // A second unbounded read cannot bypass this subtree budget.
                    analyzed += 1;
                    let mut bytes = Vec::new();
                    if file.take(size + 1).read_to_end(&mut bytes).is_ok()
                        && bytes.len() as u64 <= size
                    {
                        bytes_left = bytes_left.saturating_sub(bytes.len() as u64);
                        if let Ok(source) = std::str::from_utf8(&bytes) {
                            if let Ok(outline) =
                                code_ast::source_navigation_symbols(entry.path(), source, None, 4)
                            {
                                row = format!(
                                    "{path} ({} lines, sha256-{:x})\n",
                                    source.lines().count(),
                                    Sha256::digest(&bytes)
                                );
                                for symbol in &outline.symbols {
                                    row.push_str(&format!(
                                        "  L{}-{} {}  {}\n",
                                        symbol.start_line,
                                        symbol.end_line,
                                        symbol.selector,
                                        symbol.signature
                                    ));
                                }
                                if outline.match_count > outline.symbols.len() {
                                    row.push_str(&format!(
                                        "  [... {} more symbols]\n",
                                        outline.match_count - outline.symbols.len()
                                    ));
                                }
                            }
                        }
                    } else {
                        bytes_left = bytes_left.saturating_sub(size);
                    }
                } else {
                    row.push_str("  [outline exceeds the subtree read budget]\n");
                }
            }
        } else if supported_file {
            row.push_str("  [outline omitted by subtree read budget]\n");
        }
        if entry.file_type().is_dir() && entry.depth() == depth.saturating_add(1) {
            omitted = true;
        }
        output_chars += row.chars().count();
        output.push_str(&row);
    }
    limit_skeleton_output(output, max_chars, omitted)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};
    use std::fs;
    use tempfile::tempdir;

    fn invoke(workspace: &Path, path: &str, arguments: Value) -> Value {
        read_source_navigation_for_harness(workspace, path.to_owned(), &arguments).unwrap()
    }

    #[test]
    fn large_default_reads_return_navigation_and_explicit_reads_keep_source() {
        let directory = tempdir().unwrap();
        let workspace = directory.path();
        let content = format!(
            "export function select() {{ return 'exact🙂'; }}\r\n{}",
            "// filler\r\n".repeat(800)
        );
        fs::write(workspace.join("large.ts"), &content).unwrap();
        let outline = invoke(
            workspace,
            "large.ts",
            json!({"autoOutline": true, "maxChars": 2000}),
        );
        assert_eq!(outline["kind"], "navigation");
        assert_eq!(outline["reason"], "large_file");
        assert_eq!(outline["totalLines"], 801);
        assert_eq!(outline["symbols"][0]["name"], "select");
        assert!(outline.get("window").is_none());

        let exact = invoke(
            workspace,
            "large.ts",
            json!({"autoOutline": true, "startLine": 1, "endLine": 1}),
        );
        assert_eq!(exact["kind"], "source");
        assert_eq!(
            exact["window"]["content"],
            content.split_inclusive('\n').next().unwrap()
        );
        assert_eq!(exact["window"]["contentVersion"], outline["contentVersion"]);

        let exact = invoke(
            workspace,
            "large.ts",
            json!({"expectedVersion": outline["contentVersion"], "maxLines": 1}),
        );
        assert_eq!(exact["window"]["startLine"], 1);
        assert_eq!(exact["window"]["endLine"], 1);

        fs::write(workspace.join("large.txt"), &content).unwrap();
        let unsupported = invoke(workspace, "large.txt", json!({"autoOutline": true}));
        assert_eq!(unsupported["kind"], "source");

        fs::write(workspace.join("small.py"), "def pick():\n    return 1\n").unwrap();
        assert_eq!(
            invoke(workspace, "small.py", json!({"autoOutline": true}))["kind"],
            "source"
        );
        let small_outline = invoke(
            workspace,
            "small.py",
            json!({"outlineOnly": true, "symbol": "pick"}),
        );
        assert_eq!(small_outline["reason"], "file_outline");
        assert_eq!(small_outline["symbols"].as_array().unwrap().len(), 1);
        assert_eq!(small_outline["symbols"][0]["endLine"], 2);
    }

    #[test]
    fn symbol_selection_uses_the_same_snapshot_and_rejects_stale_versions() {
        let directory = tempdir().unwrap();
        let workspace = directory.path();
        let path = workspace.join("code.cpp");
        let source = "namespace example {\r\nint choose(int count) { return count; }\r\nint choose(double count) { return 2; }\r\n}\r\n";
        fs::write(&path, source).unwrap();
        let ambiguous = invoke(workspace, "code.cpp", json!({"symbol": "example::choose"}));
        assert_eq!(ambiguous["reason"], "ambiguous_symbol");
        assert_eq!(ambiguous["symbols"].as_array().unwrap().len(), 2);

        let args = json!({"symbol": ambiguous["symbols"][1]["selector"], "expectedVersion": ambiguous["contentVersion"]});
        let exact = invoke(workspace, "code.cpp", args.clone());
        assert_eq!(exact["kind"], "source");
        assert_eq!(
            exact["window"]["content"],
            "int choose(double count) { return 2; }\r\n"
        );
        assert_eq!(exact["window"]["startLine"], 3);
        assert!(exact["window"]["nextStartLine"].is_null());

        fs::write(&path, source.replace("return 2", "return 3")).unwrap();
        let error = read_source_navigation_for_harness(workspace, "code.cpp".to_owned(), &args)
            .err()
            .unwrap();
        assert!(error.starts_with("SOURCE_VERSION_MISMATCH:"), "{error}");
    }

    #[test]
    fn added_languages_and_markdown_return_reliable_source_ranges() {
        let directory = tempdir().unwrap();
        let workspace = directory.path();
        for (file, source, query, first, last) in [
            ("code.c", "int value(void) {\n    return 1;\n}\n", "value", 1, 3),
            ("script.gd", "extends Node\n\nfunc hello() -> String:\n\treturn \"hey\"\n", "hello", 3, 4),
            ("notes.md", "# Overview\n\n```md\n## Fake\n```\n\n## Usage\nRead me\n\n### Example\nHi\n## Ending\nDone\n", "Overview.Usage", 7, 11),
        ] {
            fs::write(workspace.join(file), source).unwrap();
            let exact = invoke(workspace, file, json!({"symbol": query}));
            assert_eq!(exact["kind"], "source", "{file}: {exact}");
            assert_eq!(exact["window"]["startLine"], first, "{file}");
            assert_eq!(exact["window"]["endLine"], last, "{file}");
        }
        let fake = invoke(workspace, "notes.md", json!({"symbol": "Fake"}));
        assert_eq!(fake["reason"], "symbol_not_found");
        assert_eq!(fake["symbols"].as_array().unwrap().len(), 0);
        let unsupported = invoke(
            workspace,
            "notes.md",
            json!({"outlineOnly": true, "maxChars": 1}),
        );
        assert_eq!(unsupported["truncated"], true);
    }

    #[test]
    fn symbol_not_found_returns_approximate_candidates_and_nested_cpp_prototypes() {
        let directory = tempdir().unwrap();
        let workspace = directory.path();

        fs::write(
            workspace.join("handlers.ts"),
            [
                "export function get_project_skeleton() { return 1; }",
                "export function onSubmit() { return 2; }",
                "export function handleFormSubmit() { return 3; }",
                "export function unrelatedHelper() { return 4; }",
            ]
            .join("\n")
                + "\n",
        )
        .unwrap();

        let camel = invoke(
            workspace,
            "handlers.ts",
            json!({"symbol": "getProjectSkeleton"}),
        );
        assert_eq!(camel["kind"], "navigation");
        assert_eq!(camel["reason"], "symbol_not_found");
        assert_eq!(camel["symbols"][0]["name"], "get_project_skeleton");

        let tokens = invoke(workspace, "handlers.ts", json!({"symbol": "handleSubmit"}));
        assert_eq!(tokens["reason"], "symbol_not_found");
        let token_names: Vec<&str> = tokens["symbols"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["name"].as_str().unwrap())
            .collect();
        assert_eq!(token_names, vec!["handleFormSubmit", "onSubmit"]);

        let typo = invoke(
            workspace,
            "handlers.ts",
            json!({"symbol": "get_projcet_skeleton"}),
        );
        assert_eq!(typo["reason"], "symbol_not_found");
        assert_eq!(typo["symbols"][0]["name"], "get_project_skeleton");

        fs::write(
            workspace.join("code.cpp"),
            "namespace example {\nint choose(int count) { return count; }\nint choose(double count) { return 2; }\n}\n",
        )
        .unwrap();
        let stale_selector = invoke(
            workspace,
            "code.cpp",
            json!({"symbol": "example.choose@99:1"}),
        );
        assert_eq!(stale_selector["reason"], "symbol_not_found");
        let selectors: Vec<&str> = stale_selector["symbols"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["selector"].as_str().unwrap())
            .collect();
        assert!(selectors.len() >= 2);
        assert_eq!(
            &selectors[..2],
            &["example.choose@2:1", "example.choose@3:1"]
        );

        fs::write(
            workspace.join("proto.h"),
            [
                "char **alloc_grid(int rows, int cols);",
                "const char ***triple_table(void);",
                "int &current_slot(void);",
            ]
            .join("\n")
                + "\n",
        )
        .unwrap();
        let header_outline = invoke(workspace, "proto.h", json!({"outlineOnly": true}));
        let header_names: Vec<&str> = header_outline["symbols"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["name"].as_str().unwrap())
            .collect();
        assert_eq!(
            header_names,
            vec!["alloc_grid", "triple_table", "current_slot"]
        );
        let sliced = invoke(workspace, "proto.h", json!({"symbol": "triple_table"}));
        assert_eq!(sliced["kind"], "source");
        assert_eq!(
            sliced["window"]["content"],
            "const char ***triple_table(void);\n"
        );
    }

    #[test]
    fn skeleton_reports_workspace_relative_signatures_and_caps_symbol_work() {
        let directory = tempdir().unwrap();
        let workspace = directory.path();
        fs::create_dir(workspace.join("module")).unwrap();
        fs::write(workspace.join("outside.gd"), "func ignored():\n\tpass\n").unwrap();
        for index in 0..26 {
            let file = workspace.join(format!("module/代码{index:02}.ts"));
            fs::write(
                file,
                format!("export function one{index}() {{\n    return 'body';\n}}\n"),
            )
            .unwrap();
        }
        let skeleton = crate::project_skeleton_in_workspace(
            workspace,
            Some("module"),
            Some("symbols"),
            Some(json!(1)),
            Some(32_000),
        )
        .unwrap();
        assert!(skeleton.contains("module/代码00.ts (3 lines, sha256-"));
        assert!(skeleton.contains("L1-3 one0@1:1"));
        assert!(skeleton.contains("module/代码25.ts"));
        assert_eq!(
            skeleton.matches("(3 lines, sha256-").count(),
            MAX_SKELETON_FILES
        );
        assert!(skeleton.contains("outline omitted by subtree read budget"));
        assert!(!skeleton.contains("outside.gd"));
        assert!(!skeleton.contains("return 'body'"));

        let short = crate::project_skeleton_in_workspace(
            workspace,
            Some("module"),
            Some("symbols"),
            None,
            Some(130),
        )
        .unwrap();
        assert!(short.chars().count() <= 130);
        assert!(short.contains("more entries omitted"));
    }

    #[cfg(unix)]
    #[test]
    fn source_and_skeleton_reject_workspace_escapes() {
        use std::os::unix::fs::symlink;

        let directory = tempdir().unwrap();
        let other = tempdir().unwrap();
        let workspace = directory.path();
        fs::write(
            other.path().join("foreign.ts"),
            "export function foreign() {}\n",
        )
        .unwrap();
        symlink(other.path(), workspace.join("escape")).unwrap();
        assert!(read_source_navigation_for_harness(
            workspace,
            "escape/foreign.ts".to_owned(),
            &json!({"symbol": "foreign"})
        )
        .is_err());
        assert!(crate::project_skeleton_in_workspace(
            workspace,
            Some("escape"),
            Some("symbols"),
            None,
            None
        )
        .is_err());
        let skeleton =
            crate::project_skeleton_in_workspace(workspace, Some("."), Some("symbols"), None, None)
                .unwrap();
        assert!(!skeleton.contains("foreign.ts"));
    }
}
