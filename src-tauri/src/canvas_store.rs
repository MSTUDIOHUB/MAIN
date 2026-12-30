use crate::{
    canonicalize_workspace_dir, encode_base64, image_attachment_mime,
    is_supported_image_attachment_path, open_regular_workspace_file, run_file_read_io,
};
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{HashMap, HashSet},
    fs,
    io::Read,
    path::{Path, PathBuf},
    time::Duration,
};
use tauri::{AppHandle, Manager};

const GLOBAL_SCOPE: &str = "__MAIN_GLOBAL_CHAT__";
const MIN_BOARD_SCHEMA_VERSION: u32 = 1;
const BOARD_SCHEMA_VERSION: u32 = 5;
const MAX_NODE_DIMENSION: f64 = 20_000.0;
const MAX_TABLE_COLUMNS: usize = 64;
const MAX_TABLE_ROWS: usize = 2000;
const MAX_BOARD_BYTES: usize = 8 * 1024 * 1024;
const MAX_IMAGE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_JS_REVISION: i64 = (1 << 53) - 1;
const DEFAULT_BOARD: &str = "default";

/// A draft owns one reply block. Named boards may contain copies of that
/// block, but opening a reply must never resolve to one of those boards.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct CanvasBoardMeta {
    id: String,
    name: String,
    origin: Option<String>,
}

impl CanvasBoardMeta {
    fn validate(&self) -> Result<(), String> {
        validate_board_id(&self.id)?;
        if self.name.chars().count() > 120
            || (!valid_identity(&self.name) && !(self.id == DEFAULT_BOARD && self.name.is_empty()))
            || self.origin.as_deref().is_some_and(|origin| {
                self.id == DEFAULT_BOARD || origin.len() > 16_384 || !valid_identity(origin)
            })
        {
            return Err(invalid_board("Invalid canvas name or draft origin."));
        }
        Ok(())
    }
}

fn validate_board_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 128
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(invalid_board("Invalid canvas id."));
    }
    Ok(())
}

#[derive(Serialize)]
pub(crate) struct StoredCanvasBoard {
    #[serde(flatten)]
    meta: CanvasBoardMeta,
    revision: i64,
    board: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Board {
    schema_version: u32,
    nodes: Vec<Node>,
    edges: Vec<Edge>,
    #[serde(default)]
    visual_edges: Vec<VisualEdge>,
    viewport: Viewport,
}

#[derive(Deserialize)]
struct Viewport {
    x: f64,
    y: f64,
    zoom: f64,
}

#[derive(Deserialize)]
struct Node {
    id: String,
    x: f64,
    y: f64,
    #[serde(default)]
    width: Option<f64>,
    #[serde(default)]
    height: Option<f64>,
    #[serde(rename = "title")]
    _title: String,
    source: Option<NoteSource>,
    unit: Option<String>,
    #[serde(flatten)]
    content: NodeContent,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum NodeContent {
    Model3d(crate::canvas_model::ModelNode),
    Parameter {
        value: f64,
        min: f64,
        max: f64,
        step: f64,
    },
    Constant {
        value: f64,
    },
    Calculate {
        op: String,
    },
    Check {
        op: String,
        threshold: f64,
    },
    Display {},
    Structure {
        path: String,
        #[serde(default)]
        domain: Option<crate::canvas_structure::StructureDomain>,
        symbol: Option<String>,
        #[serde(rename = "includeExtras")]
        _include_extras: bool,
        relation: String,
        focus: Option<usize>,
        method: Option<String>,
        #[serde(default)]
        trail: Vec<usize>,
        folder: Option<String>,
        selected: Option<usize>,
        snapshot: Option<crate::canvas_structure::StructureSnapshot>,
        #[serde(default, rename = "review")]
        _review: bool,
        metric: Option<String>,
        baseline: Option<crate::canvas_structure::StructureSnapshot>,
        report: Option<crate::unity_editor::canvas_editmode::EditModeReport>,
    },
    Impact {
        path: String,
        direction: String,
        depth: u8,
        #[serde(rename = "includeTypes")]
        _include_types: bool,
        #[serde(rename = "focusPath")]
        focus_path: Option<String>,
        snapshot: Option<crate::canvas_impact::ImpactSnapshot>,
    },
    Note {
        #[serde(rename = "markdown")]
        _markdown: String,
        #[serde(default, rename = "visualizeState")]
        visualize_state: HashMap<String, String>,
        #[serde(default, rename = "prompt")]
        _prompt: Option<String>,
        #[serde(default, rename = "modelRef")]
        _model_ref: Option<String>,
        #[serde(default)]
        binding: Option<NoteBinding>,
        #[serde(default, rename = "lastInputHash")]
        last_input_hash: Option<String>,
    },
    File {
        path: String,
        #[serde(default, rename = "referenceLine")]
        reference_line: Option<u32>,
        #[serde(default)]
        range: Option<FileRange>,
    },
    Table {
        columns: Vec<TableColumn>,
        rows: Vec<TableRow>,
        #[serde(default, rename = "prompt")]
        _prompt: Option<String>,
        #[serde(default, rename = "modelRef")]
        _model_ref: Option<String>,
        #[serde(default)]
        binding: Option<TableBinding>,
        #[serde(default, rename = "editMode")]
        edit_mode: Option<String>,
        #[serde(default, rename = "lastInputHash")]
        last_input_hash: Option<String>,
    },
    Asset {
        #[serde(rename = "assetId")]
        asset_id: String,
        #[serde(rename = "fileName")]
        file_name: String,
        #[serde(rename = "mime")]
        _mime: String,
        #[serde(rename = "assetKind")]
        asset_kind: String,
        #[serde(rename = "sizeBytes")]
        _size_bytes: u64,
    },
    Web {
        url: String,
        #[serde(default, rename = "fetchedTitle")]
        _fetched_title: Option<String>,
        #[serde(default, rename = "markdown")]
        _markdown: String,
    },
    #[serde(rename = "tool")]
    Tool {
        #[serde(default, rename = "serverName")]
        _server_name: String,
        #[serde(default, rename = "toolName")]
        _tool_name: Option<String>,
        #[serde(default)]
        arguments: Option<String>,
        #[serde(default, rename = "prompt")]
        _prompt: Option<String>,
        #[serde(default, rename = "modelRef")]
        _model_ref: Option<String>,
        #[serde(default, rename = "outputDir")]
        output_dir: Option<String>,
        #[serde(default, rename = "lastOutput")]
        _last_output: Option<String>,
        #[serde(default, rename = "lastInputHash")]
        last_input_hash: Option<String>,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FileRange {
    start_line: u32,
    end_line: u32,
    #[serde(default)]
    symbol: Option<String>,
}

#[derive(Deserialize)]
struct NoteBinding {
    path: String,
}

#[derive(Deserialize)]
struct TableColumn {
    id: String,
    #[serde(rename = "name")]
    _name: String,
}

#[derive(Deserialize)]
struct TableRow {
    id: String,
    #[serde(rename = "cells")]
    _cells: HashMap<String, String>,
}

#[derive(Deserialize)]
struct TableBinding {
    path: String,
    format: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NoteSource {
    session_key: String,
    turn_id: Option<String>,
    message_id: String,
    block_id: Option<String>,
}

#[derive(Deserialize)]
struct VisualEdge {
    #[serde(flatten)]
    edge: Edge,
    label: Option<String>,
}

#[derive(Deserialize)]
struct Edge {
    id: String,
    source: String,
    target: String,
    #[serde(default, rename = "targetHandle")]
    port: Option<String>,
}

struct CanvasStore(Connection);

impl CanvasStore {
    fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| format!("CANVAS_STORAGE: {error}"))?;
        }
        let mut connection = Connection::open(path).map_err(database_error)?;
        connection
            .busy_timeout(Duration::from_secs(5))
            .map_err(database_error)?;
        // Recheck inside the write transaction: two windows may open a legacy
        // database together. Never parse, rewrite, or split existing graph JSON.
        if !has_document_ids(&connection)? {
            let transaction = connection
                .transaction_with_behavior(TransactionBehavior::Immediate)
                .map_err(database_error)?;
            if !has_document_ids(&transaction)? {
                let legacy: bool = transaction.query_row(
                    "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='canvas_boards')",
                    [], |row| row.get(0),
                ).map_err(database_error)?;
                if legacy {
                    transaction
                        .execute_batch("ALTER TABLE canvas_boards RENAME TO canvas_boards_legacy;")
                        .map_err(database_error)?;
                }
                transaction
                    .execute_batch(
                        "CREATE TABLE canvas_boards (
                        scope TEXT NOT NULL,
                        board_id TEXT NOT NULL,
                        name TEXT NOT NULL,
                        origin TEXT,
                        revision INTEGER NOT NULL CHECK (revision > 0),
                        updated_at_ms INTEGER NOT NULL,
                        document TEXT NOT NULL,
                        PRIMARY KEY (scope, board_id),
                        UNIQUE (scope, origin)
                    );",
                    )
                    .map_err(database_error)?;
                if legacy {
                    transaction.execute_batch(
                        "INSERT INTO canvas_boards (scope, board_id, name, revision, updated_at_ms, document)
                         SELECT scope, 'default', '', revision, 0, document FROM canvas_boards_legacy;
                         DROP TABLE canvas_boards_legacy;"
                    ).map_err(database_error)?;
                }
            }
            transaction.commit().map_err(database_error)?;
        }
        Ok(Self(connection))
    }

    fn list(&self, scope: &str) -> Result<Vec<CanvasBoardMeta>, String> {
        validate_scope(scope)?;
        let mut statement = self
            .0
            .prepare(
                "SELECT board_id, name, origin FROM canvas_boards WHERE scope = ?1
             ORDER BY updated_at_ms DESC, board_id",
            )
            .map_err(database_error)?;
        let rows = statement
            .query_map([scope], |row| {
                Ok(CanvasBoardMeta {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    origin: row.get(2)?,
                })
            })
            .map_err(database_error)?;
        rows.collect::<Result<Vec<_>, _>>().map_err(database_error)
    }

    fn load_document(&self, scope: &str, id: &str) -> Result<Option<StoredCanvasBoard>, String> {
        validate_scope(scope)?;
        validate_board_id(id)?;
        let row = self
            .0
            .query_row(
                "SELECT revision, document, name, origin FROM canvas_boards WHERE scope = ?1 AND board_id = ?2",
                params![scope, id],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?, CanvasBoardMeta {
                    id: id.to_owned(), name: row.get(2)?, origin: row.get(3)?,
                })),
            )
            .optional()
            .map_err(database_error)?;
        let Some((revision, json, meta)) = row else {
            return Ok(None);
        };
        if !(1..=MAX_JS_REVISION).contains(&revision) || json.len() > MAX_BOARD_BYTES {
            return Err("CANVAS_INVALID_BOARD: Invalid stored revision or document size.".into());
        }
        let board = serde_json::from_str(&json)
            .map_err(|error| format!("CANVAS_INVALID_BOARD: {error}"))?;
        validate_board(scope, &board)?;
        Ok(Some(StoredCanvasBoard {
            meta,
            revision,
            board,
        }))
    }

    fn save_document(
        &mut self,
        scope: &str,
        meta: &CanvasBoardMeta,
        expected_revision: i64,
        board: Value,
    ) -> Result<i64, String> {
        validate_scope(scope)?;
        meta.validate()?;
        let revision = expected_revision
            .checked_add(1)
            .filter(|revision| (1..=MAX_JS_REVISION).contains(revision))
            .ok_or("CANVAS_INVALID_BOARD: Revision cannot be incremented.")?;
        let document = serde_json::to_string(&board)
            .map_err(|error| format!("CANVAS_INVALID_BOARD: {error}"))?;
        if document.len() > MAX_BOARD_BYTES {
            return Err("CANVAS_INVALID_BOARD: Board exceeds 8 MiB.".into());
        }
        validate_board(scope, &board)?;

        let transaction = self
            .0
            .transaction_with_behavior(TransactionBehavior::Immediate)
            .map_err(database_error)?;
        let current = transaction
            .query_row(
                "SELECT revision, origin FROM canvas_boards WHERE scope = ?1 AND board_id = ?2",
                params![scope, meta.id],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, Option<String>>(1)?)),
            )
            .optional()
            .map_err(database_error)?;
        if current.as_ref().map_or(0, |row| row.0) != expected_revision
            || current.is_some_and(|row| row.1 != meta.origin)
        {
            return Err("CANVAS_REVISION_CONFLICT: The canvas changed or was deleted.".into());
        }
        if let Some(origin) = &meta.origin {
            let duplicate: bool = transaction.query_row(
                "SELECT EXISTS(SELECT 1 FROM canvas_boards WHERE scope = ?1 AND origin = ?2 AND board_id <> ?3)",
                params![scope, origin, meta.id], |row| row.get(0),
            ).map_err(database_error)?;
            if duplicate {
                return Err("CANVAS_REVISION_CONFLICT: The answer already has a draft.".into());
            }
        }
        transaction
            .execute(
                "INSERT INTO canvas_boards (scope, board_id, name, origin, revision, updated_at_ms, document)
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
                 ON CONFLICT (scope, board_id) DO UPDATE SET name = excluded.name,
                 revision = excluded.revision, updated_at_ms = excluded.updated_at_ms, document = excluded.document",
                params![scope, meta.id, meta.name, meta.origin, revision, i64::try_from(crate::now_millis()).unwrap_or(i64::MAX), document],
            )
            .map_err(database_error)?;
        transaction.commit().map_err(database_error)?;
        Ok(revision)
    }

    fn delete(&self, scope: &str, id: &str, expected_revision: i64) -> Result<(), String> {
        validate_scope(scope)?;
        validate_board_id(id)?;
        let rows = self
            .0
            .execute(
                "DELETE FROM canvas_boards WHERE scope = ?1 AND board_id = ?2 AND revision = ?3",
                params![scope, id, expected_revision],
            )
            .map_err(database_error)?;
        if rows != 1 {
            return Err("CANVAS_REVISION_CONFLICT: The canvas changed or was deleted.".into());
        }
        Ok(())
    }
}

fn has_document_ids(connection: &Connection) -> Result<bool, String> {
    connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM pragma_table_info('canvas_boards') WHERE name = 'board_id')",
        [], |row| row.get(0),
    ).map_err(database_error)
}

fn database_error(error: rusqlite::Error) -> String {
    format!("CANVAS_STORAGE: {error}")
}

fn validate_scope(scope: &str) -> Result<(), String> {
    if scope == GLOBAL_SCOPE || Path::new(scope).is_absolute() && !scope.contains('\0') {
        return Ok(());
    }
    Err("CANVAS_INVALID_SCOPE: A project root or the global scope is required.".into())
}

pub(crate) fn validate_file_path(path: &str) -> Result<(), String> {
    let has_drive_prefix = path.as_bytes().get(1) == Some(&b':');
    if path.trim().is_empty()
        || path.starts_with(['/', '\\'])
        || has_drive_prefix
        || path.chars().any(char::is_control)
        || path
            .split(['/', '\\'])
            .any(|part| matches!(part, "" | "." | ".."))
        || cfg!(windows) && path.contains(':')
    {
        return Err("CANVAS_INVALID_PATH: A project-relative file path is required.".into());
    }
    Ok(())
}

fn valid_identity(value: &str) -> bool {
    !value.trim().is_empty() && !value.chars().any(char::is_control)
}

// Match boundedVisualState in src/lib/visualize.ts, including JavaScript string lengths.
fn valid_visualize_state(state: &HashMap<String, String>) -> bool {
    state.len() <= 48
        && state.iter().all(|(key, value)| {
            key.len() <= 64
                && key.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
                && key
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-'))
                && value.encode_utf16().count() <= 256
        })
}

fn validate_dimension(value: Option<f64>) -> bool {
    value.is_none_or(|value| value.is_finite() && value > 0.0 && value <= MAX_NODE_DIMENSION)
}

fn invalid_board(message: &str) -> String {
    format!("CANVAS_INVALID_BOARD: {message}")
}

fn is_local(node: &NodeContent) -> bool {
    matches!(
        node,
        NodeContent::Parameter { .. }
            | NodeContent::Model3d(_)
            | NodeContent::Constant { .. }
            | NodeContent::Calculate { .. }
            | NodeContent::Check { .. }
            | NodeContent::Display { .. }
            | NodeContent::Impact { .. }
            | NodeContent::Structure { .. }
    )
}

fn valid_input(source: &NodeContent, target: &NodeContent, port: Option<&str>) -> bool {
    use NodeContent::*;
    let number = matches!(
        source,
        Parameter { .. } | Constant { .. } | Calculate { .. } | Impact { .. } | Structure { .. }
    );
    match target {
        Model3d(node) => port.is_some_and(|key| match source {
            Model3d(_) => node.accepts(key, true),
            Asset { asset_kind, .. } => asset_kind == "image" && node.accepts_image(key),
            File { path, .. } => image_attachment_mime(Path::new(path)).starts_with("image/") && node.accepts_image(key),
            Parameter { .. } | Constant { .. } | Calculate { .. } => node.accepts(key, false),
            _ => false,
        }),
        Parameter { .. } | Constant { .. } => false,
        Calculate { .. } => number && matches!(port, Some("left" | "right")),
        Check { .. } => number && port == Some("value"),
        Display { .. } => (number || matches!(source, Check { .. })) && port == Some("value"),
        Impact { .. } | Structure { .. } => false,
        Note { .. } | Table { .. } | Tool { .. } => port.is_none(),
        _ => !is_local(source) && port.is_none(),
    }
}

fn validate_node_content(scope: &str, content: &NodeContent) -> Result<(), String> {
    match content {
        NodeContent::Model3d(node) => {
            if !node.valid() {
                return Err(invalid_board("Invalid modeling operation or parameters."));
            }
        }
        NodeContent::Parameter {
            value,
            min,
            max,
            step,
        } => {
            if min.abs() > 1e9
                || max.abs() > 1e9
                || min >= max
                || value < min
                || value > max
                || !(1e-6..=1e9).contains(step)
                || *step > max - min + 1e-12
                || (max - min) / step > 2000.0 + 1e-8
                || ((value - min) - ((value - min) / step).round() * step).abs()
                    > 1e-8 + value.abs() * f64::EPSILON
            {
                return Err(invalid_board("Invalid parameter range or step."));
            }
        }
        NodeContent::Constant { value } => {
            if value.abs() > 1e9 {
                return Err(invalid_board("Invalid constant."));
            }
        }
        NodeContent::Calculate { op } => {
            if !matches!(
                op.as_str(),
                "add" | "subtract" | "multiply" | "divide" | "min" | "max"
            ) {
                return Err(invalid_board("Invalid arithmetic operation."));
            }
        }
        NodeContent::Check { op, threshold } => {
            if threshold.abs() > 1e9 || !matches!(op.as_str(), "gte" | "lte" | "gt" | "lt" | "eq") {
                return Err(invalid_board("Invalid comparison."));
            }
        }
        NodeContent::Display {} => {}
        NodeContent::Structure {
            path,
            domain,
            symbol,
            relation,
            focus,
            method,
            trail,
            folder,
            selected,
            snapshot,
            baseline,
            metric,
            report,
            ..
        } => {
            let effective_domain = snapshot
                .as_ref()
                .map(|s| s.domain)
                .or(*domain)
                .unwrap_or_default();
            let is_markdown = effective_domain == crate::canvas_structure::StructureDomain::Markdown;
            let no_batch_runner = is_markdown
                || (effective_domain == crate::canvas_structure::StructureDomain::Gdscript
                    && !snapshot.as_ref().is_some_and(|s| {
                        crate::canvas_godot_tests::is_runnable_godot_editor(s.editor.as_deref())
                    }));
            let relation_ok_for_method = if is_markdown {
                matches!(relation.as_str(), "all" | "calls" | "uses")
            } else {
                relation == "calls"
            };
            if scope == GLOBAL_SCOPE
                || metric.as_deref().is_some_and(|m| m != "failures")
                || (no_batch_runner && (metric.is_some() || report.is_some()))
                || !crate::canvas_structure::valid_entry(path)
                || !matches!(relation.as_str(), "all" | "contracts" | "calls" | "uses")
                || (is_markdown && relation == "contracts")
                || symbol
                    .as_deref()
                    .is_some_and(|s| !valid_identity(s) || s.len() > 384)
                || (focus.is_some() && folder.is_some())
                || (method.is_some() && (focus.is_none() || !relation_ok_for_method))
                || (!trail.is_empty() && focus.is_none())
            {
                return Err(invalid_board("Invalid project structure query."));
            }
            if let Some(data) = snapshot {
                if domain.is_some_and(|expected| expected != data.domain) {
                    return Err(invalid_board("Mismatched structure domain."));
                }
                data.validate(path)?;
                data.validate_trail(trail, *focus, method.as_deref())?;
                if let Some(base) = baseline {
                    base.validate(path)?;
                    if base.domain != data.domain
                        || base.scope != data.scope
                        || base.revision.is_empty()
                        || data.revision.is_empty()
                    {
                        return Err(invalid_board("Invalid code review baseline."));
                    }
                }
                if report
                    .as_ref()
                    .is_some_and(|r| data.revision.is_empty() || !r.valid(data))
                {
                    return Err(invalid_board("Invalid EditMode history."));
                }
                if focus.is_some_and(|i| i >= data.types.len())
                    || method.as_ref().is_some_and(|name| {
                        !focus
                            .and_then(|id| data.types.get(id))
                            .is_some_and(|t| t.methods.iter().any(|(m, _)| m == name))
                    })
                    || folder.as_ref().is_some_and(|dir| {
                        !data
                            .files
                            .iter()
                            .any(|f| f.path.rsplit_once('/').map_or("", |p| p.0) == dir)
                    })
                    || selected.is_some_and(|i| {
                        !data
                            .links
                            .get(i)
                            .is_some_and(|(a, b, ..)| *focus == Some(*a) || *focus == Some(*b))
                    })
                {
                    return Err(invalid_board("Unknown structure selection."));
                }
            } else if focus.is_some()
                || folder.is_some()
                || selected.is_some()
                || baseline.is_some()
                || report.is_some()
            {
                return Err(invalid_board("A structure selection requires a snapshot."));
            }
        }
        NodeContent::Impact {
            path,
            direction,
            depth,
            snapshot,
            focus_path,
            ..
        } => {
            if scope == GLOBAL_SCOPE
                || !matches!(direction.as_str(), "dependents" | "dependencies")
                || *depth > 3
                || !crate::canvas_impact::supported(path)
            {
                return Err(invalid_board("Invalid project dependency query."));
            }
            validate_file_path(path)?;
            if let Some(data) = snapshot {
                data.validate(path)?;
            }
            if focus_path.as_ref().is_some_and(|focus| {
                !snapshot
                    .as_ref()
                    .is_some_and(|graph| graph.paths.contains(focus))
            }) {
                return Err(invalid_board("Unknown selected dependency."));
            }
        }
        NodeContent::File {
            path,
            reference_line,
            range,
        } => {
            if reference_line.is_some_and(|line| !(1..=1_048_577).contains(&line)) {
                return Err(invalid_board("Invalid import line."));
            }
            if let Some(r) = range {
                if !(1..=1_048_577).contains(&r.start_line)
                    || r.end_line < r.start_line
                    || r.end_line > 1_048_577
                    || r.symbol.as_deref().is_some_and(|s| {
                        s.chars().count() > 160 || s.chars().any(|c| c.is_control())
                    })
                {
                    return Err(invalid_board("Invalid file line range."));
                }
            }
            if scope == GLOBAL_SCOPE {
                return Err(invalid_board("A global board cannot contain project files."));
            }
            validate_file_path(path)?;
        }
        NodeContent::Note {
            binding,
            last_input_hash,
            visualize_state,
            ..
        } => {
            if !valid_visualize_state(visualize_state) {
                return Err(invalid_board("Invalid Visualize control state."));
            }
            if let Some(b) = binding {
                if scope == GLOBAL_SCOPE {
                    return Err(invalid_board(
                        "A global board cannot bind notes to project files.",
                    ));
                }
                validate_file_path(&b.path)?;
                let lower = b.path.to_ascii_lowercase();
                if !lower.ends_with(".md") && !lower.ends_with(".markdown") {
                    return Err(invalid_board(
                        "Note bindings must target a .md or .markdown file.",
                    ));
                }
            }
            if last_input_hash
                .as_deref()
                .is_some_and(|h| h.len() > 64 || h.chars().any(|c| c.is_control()))
            {
                return Err(invalid_board("Invalid input hash."));
            }
        }
        NodeContent::Table {
            columns,
            rows,
            binding,
            edit_mode,
            last_input_hash,
            ..
        } => {
            if edit_mode.as_deref().is_some_and(|m| {
                !matches!(m, "replace" | "append-rows" | "fill-empty" | "add-column")
            }) {
                return Err(invalid_board("Invalid table edit mode."));
            }
            if last_input_hash
                .as_deref()
                .is_some_and(|h| h.len() > 64 || h.chars().any(|c| c.is_control()))
            {
                return Err(invalid_board("Invalid input hash."));
            }
            if columns.is_empty() || columns.len() > MAX_TABLE_COLUMNS || rows.len() > MAX_TABLE_ROWS
            {
                return Err(invalid_board("Invalid table dimensions."));
            }
            let mut column_ids = HashSet::new();
            if columns
                .iter()
                .any(|column| !valid_identity(&column.id) || !column_ids.insert(column.id.as_str()))
            {
                return Err(invalid_board("Invalid or duplicate table column."));
            }
            let mut row_ids = HashSet::new();
            if rows
                .iter()
                .any(|row| !valid_identity(&row.id) || !row_ids.insert(row.id.as_str()))
            {
                return Err(invalid_board("Invalid or duplicate table row."));
            }
            if let Some(binding) = binding {
                if scope == GLOBAL_SCOPE {
                    return Err(invalid_board(
                        "A global board cannot bind tables to project files.",
                    ));
                }
                validate_file_path(&binding.path)?;
                if !matches!(binding.format.as_str(), "json" | "csv") {
                    return Err(invalid_board("Invalid table binding format."));
                }
            }
        }
        NodeContent::Asset {
            asset_id,
            file_name,
            asset_kind,
            ..
        } => {
            if !crate::canvas_assets::is_valid_asset_id(asset_id)
                || !valid_identity(file_name)
                || !matches!(
                    asset_kind.as_str(),
                    "image" | "text" | "tabular" | "document"
                )
            {
                return Err(invalid_board("Invalid asset reference."));
            }
        }
        NodeContent::Web { url, .. } => {
            let valid = url::Url::parse(url)
                .is_ok_and(|parsed| matches!(parsed.scheme(), "http" | "https"));
            if !valid {
                return Err(invalid_board("Web nodes require an http or https URL."));
            }
        }
        NodeContent::Tool {
            arguments,
            output_dir,
            last_input_hash,
            ..
        } => {
            if last_input_hash
                .as_deref()
                .is_some_and(|h| h.len() > 64 || h.chars().any(|c| c.is_control()))
            {
                return Err(invalid_board("Invalid input hash."));
            }
            if let Some(dir) = output_dir.as_deref().filter(|dir| !dir.trim().is_empty()) {
                if scope == GLOBAL_SCOPE {
                    return Err(invalid_board(
                        "A global board cannot target project output directories.",
                    ));
                }
                validate_file_path(dir)?;
            }
            if let Some(raw) = arguments.as_deref().filter(|raw| !raw.trim().is_empty()) {
                let parsed: Value = serde_json::from_str(raw)
                    .map_err(|_| invalid_board("Tool arguments must be a valid JSON object."))?;
                if !parsed.is_object() {
                    return Err(invalid_board(
                        "Tool arguments must be a valid JSON object.",
                    ));
                }
            }
        }
    }
    Ok(())
}

fn validate_board(scope: &str, value: &Value) -> Result<(), String> {
    let board: Board =
        Board::deserialize(value).map_err(|error| format!("CANVAS_INVALID_BOARD: {error}"))?;
    if !(MIN_BOARD_SCHEMA_VERSION..=BOARD_SCHEMA_VERSION).contains(&board.schema_version) {
        return Err(invalid_board("Unsupported board schema version."));
    }
    if !board.viewport.x.is_finite()
        || !board.viewport.y.is_finite()
        || !(0.1..=5.0).contains(&board.viewport.zoom)
    {
        return Err(invalid_board("Invalid viewport."));
    }
    let mut node_ids = HashSet::new();
    let mut contents = HashMap::new();
    for node in &board.nodes {
        if !valid_identity(&node.id)
            || !node.x.is_finite()
            || !node.y.is_finite()
            || !validate_dimension(node.width)
            || !validate_dimension(node.height)
        {
            return Err(invalid_board("Invalid node identity, position or size."));
        }
        if !node_ids.insert(node.id.as_str()) {
            return Err(invalid_board("Duplicate node identity."));
        }
        if node.source.as_ref().is_some_and(|source| {
            !valid_identity(&source.session_key)
                || !valid_identity(&source.message_id)
                || source
                    .block_id
                    .as_deref()
                    .is_some_and(|id| !valid_identity(id))
                || source
                    .turn_id
                    .as_deref()
                    .is_some_and(|id| !valid_identity(id))
        }) {
            return Err(invalid_board("Invalid reply source."));
        }
        if is_local(&node.content)
            && (board.schema_version < 3
                || (board.schema_version < 5 && matches!(node.content, NodeContent::Model3d(_)))
                || (board.schema_version < 4
                    && matches!(node.content, NodeContent::Structure { .. }))
                || node
                    .unit
                    .as_deref()
                    .is_some_and(|s| !valid_identity(s) || s.chars().count() > 24))
        {
            return Err(invalid_board("Invalid computation schema or unit."));
        }
        contents.insert(node.id.as_str(), &node.content);
        validate_node_content(scope, &node.content)?;
    }
    let mut edge_ids = HashSet::new();
    let mut pairs = HashSet::new();
    let mut occupied = HashSet::new();
    for edge in &board.edges {
        if !valid_identity(&edge.id)
            || !edge_ids.insert(edge.id.as_str())
            || !pairs.insert((
                edge.source.as_str(),
                edge.target.as_str(),
                edge.port.as_deref(),
            ))
            || edge.source == edge.target
            || !node_ids.contains(edge.source.as_str())
            || !node_ids.contains(edge.target.as_str())
        {
            return Err(invalid_board(
                "Edges must be unique, connect two distinct existing nodes.",
            ));
        }
        let port = edge.port.as_deref();
        if !valid_input(
            contents[edge.source.as_str()],
            contents[edge.target.as_str()],
            port,
        ) || port.is_some_and(|key| !occupied.insert((edge.target.as_str(), key)))
        {
            return Err(invalid_board("Invalid or occupied computation input."));
        }
    }
    // Illustrations can loop, but must never enter the execution adjacency list.
    for visual in &board.visual_edges {
        let edge = &visual.edge;
        if !valid_identity(&edge.id)
            || edge.port.is_some()
            || !edge_ids.insert(edge.id.as_str())
            || !node_ids.contains(edge.source.as_str())
            || !node_ids.contains(edge.target.as_str())
            || visual
                .label
                .as_deref()
                .is_some_and(|label| label.chars().count() > 100)
        {
            return Err(invalid_board("Invalid visual edge."));
        }
    }
    // Kahn's algorithm: every node must be removable, otherwise there is a cycle.
    let mut in_degree: HashMap<&str, usize> = node_ids.iter().map(|id| (*id, 0)).collect();
    let mut outgoing: HashMap<&str, Vec<&str>> = HashMap::new();
    for edge in &board.edges {
        *in_degree.entry(edge.target.as_str()).or_default() += 1;
        outgoing
            .entry(edge.source.as_str())
            .or_default()
            .push(edge.target.as_str());
    }
    let mut ready: Vec<&str> = in_degree
        .iter()
        .filter(|(_, degree)| **degree == 0)
        .map(|(id, _)| *id)
        .collect();
    let mut visited = 0;
    while let Some(id) = ready.pop() {
        visited += 1;
        for target in outgoing.get(id).into_iter().flatten() {
            let degree = in_degree.entry(target).or_default();
            *degree -= 1;
            if *degree == 0 {
                ready.push(target);
            }
        }
    }
    if visited != node_ids.len() {
        return Err(invalid_board("Graph edges cannot form a cycle."));
    }
    Ok(())
}

pub(crate) fn storage_path(app: &AppHandle) -> Result<PathBuf, String> {
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("CANVAS_STORAGE: {error}"))?;
    Ok(app_data.join("canvas").join("canvas-store.sqlite3"))
}

pub(crate) async fn run_storage_io<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|error| format!("CANVAS_STORAGE: {error}"))?
}

#[tauri::command]
pub(crate) async fn list_canvas_boards(
    app: AppHandle,
    scope: String,
) -> Result<Vec<CanvasBoardMeta>, String> {
    let path = storage_path(&app)?;
    run_storage_io(move || CanvasStore::open(&path)?.list(&scope)).await
}

#[tauri::command]
pub(crate) async fn load_canvas_board(
    app: AppHandle,
    scope: String,
    board_id: String,
) -> Result<Option<StoredCanvasBoard>, String> {
    let path = storage_path(&app)?;
    run_storage_io(move || CanvasStore::open(&path)?.load_document(&scope, &board_id)).await
}

#[tauri::command]
pub(crate) async fn save_canvas_board(
    app: AppHandle,
    scope: String,
    meta: CanvasBoardMeta,
    expected_revision: i64,
    board: Value,
) -> Result<i64, String> {
    let path = storage_path(&app)?;
    run_storage_io(move || {
        CanvasStore::open(&path)?.save_document(&scope, &meta, expected_revision, board)
    })
    .await
}

#[tauri::command]
pub(crate) async fn delete_canvas_board(
    app: AppHandle,
    scope: String,
    board_id: String,
    expected_revision: i64,
) -> Result<(), String> {
    let path = storage_path(&app)?;
    run_storage_io(move || CanvasStore::open(&path)?.delete(&scope, &board_id, expected_revision))
        .await
}

fn read_canvas_image_in_workspace(path: &str, workspace: &Path) -> Result<String, String> {
    validate_file_path(path)?;
    let image_path = Path::new(path);
    if !is_supported_image_attachment_path(image_path) {
        return Err("CANVAS_IMAGE_UNSUPPORTED: Only PNG and JPEG are supported.".into());
    }
    let mut bytes = Vec::new();
    open_regular_workspace_file(path, workspace)?
        .take(MAX_IMAGE_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| format!("CANVAS_IMAGE_READ: {error}"))?;
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err("CANVAS_IMAGE_READ: Image exceeds 16 MiB.".into());
    }
    let mime = image_attachment_mime(image_path);
    let signature: &[u8] = match mime {
        "image/png" => b"\x89PNG\r\n\x1a\n",
        _ => b"\xff\xd8\xff",
    };
    if !bytes.starts_with(signature) {
        return Err(
            "CANVAS_IMAGE_UNSUPPORTED: The image contents do not match its file type.".into(),
        );
    }
    Ok(format!("data:{mime};base64,{}", encode_base64(&bytes)))
}

#[tauri::command]
pub(crate) async fn read_canvas_image(scope: String, path: String) -> Result<String, String> {
    validate_scope(&scope)?;
    if scope == GLOBAL_SCOPE {
        return Err("CANVAS_INVALID_SCOPE: A project root is required to read an image.".into());
    }
    run_file_read_io(move || {
        let workspace = canonicalize_workspace_dir(&scope)?;
        read_canvas_image_in_workspace(&path, &workspace)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    impl CanvasStore {
        fn load(&self, scope: &str) -> Result<Option<StoredCanvasBoard>, String> {
            self.load_document(scope, DEFAULT_BOARD)
        }

        fn save(&mut self, scope: &str, expected_revision: i64, board: Value) -> Result<i64, String> {
            self.save_document(
                scope,
                &CanvasBoardMeta {
                    id: DEFAULT_BOARD.into(),
                    name: String::new(),
                    origin: None,
                },
                expected_revision,
                board,
            )
        }
    }

    fn note(id: &str) -> Value {
        json!({
            "id": id, "kind": "note", "title": "Draft", "x": 4.5, "y": -6,
            "markdown": "# Draft",
            "source": {"sessionKey": "session", "turnId": "turn", "messageId": "message"}
        })
    }

    fn file(id: &str, path: &str) -> Value {
        json!({"id": id, "kind": "file", "title": "Source", "x": 0, "y": 0, "path": path})
    }

    fn board(nodes: Vec<Value>, edges: Vec<Value>) -> Value {
        json!({
            "schemaVersion": 1,
            "nodes": nodes,
            "edges": edges,
            "viewport": {"x": 0, "y": 0, "zoom": 1}
        })
    }

    #[test]
    fn migrates_legacy_boards_once_and_keeps_all_revisions_and_raw_documents() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("old.sqlite3");
        let project = temp.path().to_str().unwrap();
        let original = board(vec![note("original")], vec![]);
        let raw = serde_json::to_string_pretty(&original).unwrap();
        {
            let db = Connection::open(&path).unwrap();
            db.execute_batch(
                "CREATE TABLE canvas_boards (scope TEXT PRIMARY KEY NOT NULL,
                 revision INTEGER NOT NULL CHECK (revision > 0), document TEXT NOT NULL);
                 CREATE TABLE other_data (id INTEGER PRIMARY KEY);
                 INSERT INTO other_data VALUES (18);",
            )
            .unwrap();
            for (scope, revision) in [(project, 123), (GLOBAL_SCOPE, 4)] {
                db.execute(
                    "INSERT INTO canvas_boards VALUES (?1, ?2, ?3)",
                    params![scope, revision, raw],
                )
                .unwrap();
            }
        }
        let mut store = CanvasStore::open(&path).unwrap();
        let default = store.load(project).unwrap().unwrap();
        assert_eq!(default.revision, 123);
        assert_eq!(default.board, original);
        assert_eq!(default.meta.id, DEFAULT_BOARD);
        assert!(default.meta.origin.is_none());
        let draft = CanvasBoardMeta {
            id: "answer".into(),
            name: "优先级路线图".into(),
            origin: Some("session:reply:table".into()),
        };
        let table = board_v2(vec![table("t")], vec![]);
        store
            .save_document(project, &draft, 0, table.clone())
            .unwrap();
        drop(store);

        let store = CanvasStore::open(&path).unwrap();
        assert_eq!(store.list(project).unwrap().len(), 2);
        assert_eq!(store.list(GLOBAL_SCOPE).unwrap().len(), 1);
        assert_eq!(store.load(GLOBAL_SCOPE).unwrap().unwrap().revision, 4);
        assert_eq!(
            store
                .load_document(project, "answer")
                .unwrap()
                .unwrap()
                .board,
            table
        );
        assert_eq!(
            store
                .0
                .query_row(
                    "SELECT document FROM canvas_boards WHERE scope = ?1 AND board_id = 'default'",
                    [project],
                    |row| row.get::<_, String>(0)
                )
                .unwrap(),
            raw
        );
        assert_eq!(
            store
                .0
                .query_row("SELECT id FROM other_data", [], |row| row.get::<_, i64>(0))
                .unwrap(),
            18
        );
        store.delete(project, "answer", 1).unwrap();
        assert_eq!(store.load(project).unwrap().unwrap().revision, 123);
        store.delete(project, DEFAULT_BOARD, 123).unwrap();
        assert!(CanvasStore::open(&path)
            .unwrap()
            .list(project)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn document_identity_scopes_drafts_and_rejects_stale_updates_and_deletes() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("canvas.sqlite3");
        let scope = temp.path().to_str().unwrap();
        let mut first = CanvasStore::open(&path).unwrap();
        let mut second = CanvasStore::open(&path).unwrap();
        let blank = board(vec![], vec![]);
        let mut meta = CanvasBoardMeta {
            id: "sheet-1".into(),
            name: "Architecture".into(),
            origin: None,
        };
        first.save_document(scope, &meta, 0, blank.clone()).unwrap();
        meta.name = "Initialization".into();
        second
            .save_document(scope, &meta, 1, blank.clone())
            .unwrap();
        assert!(first.delete(scope, &meta.id, 1).is_err());
        assert!(first.save_document(scope, &meta, 1, blank.clone()).is_err());
        assert_eq!(first.list(scope).unwrap()[0].name, "Initialization");
        let mut draft = CanvasBoardMeta {
            origin: Some("answer:1".into()),
            ..meta.clone()
        };
        assert!(first
            .save_document(scope, &draft, 2, blank.clone())
            .is_err());
        draft.id = "draft-1".into();
        first
            .save_document(scope, &draft, 0, blank.clone())
            .unwrap();
        first
            .save_document(GLOBAL_SCOPE, &draft, 0, blank.clone())
            .unwrap();
        draft.id = "draft-2".into();
        assert!(second
            .save_document(scope, &draft, 0, blank.clone())
            .unwrap_err()
            .starts_with("CANVAS_REVISION_CONFLICT:"));
        assert!(second.delete(GLOBAL_SCOPE, &meta.id, 2).is_err());
        assert!(first.load_document(scope, "../another").is_err());
        assert!(first.list("relative").is_err());
        second.delete(scope, &meta.id, 2).unwrap();
        assert!(first.save_document(scope, &meta, 2, blank.clone()).is_err());
        assert_eq!(first.list(scope).unwrap().len(), 1);
        assert_eq!(first.list(GLOBAL_SCOPE).unwrap().len(), 1);
        for name in ["", "\n", &"X".repeat(121)] {
            meta.name = name.into();
            assert!(first.save_document(scope, &meta, 0, blank.clone()).is_err());
        }
    }

    #[test]
    fn isolates_scopes_and_rejects_stale_writers_across_connections() {
        let temp = tempfile::tempdir().unwrap();
        let database = temp.path().join("canvas").join("state.sqlite3");
        let workspace = temp.path().join("project");
        let workspace_scope = workspace.to_str().unwrap();
        let sibling = temp.path().join("other");
        let mut first = CanvasStore::open(&database).unwrap();
        let mut second = CanvasStore::open(&database).unwrap();
        let global_board = board(vec![note("n1")], vec![]);
        let project_board = board(
            vec![file("f1", "src/config.ts"), note("n1")],
            vec![json!({"id": "e1", "source": "f1", "target": "n1"})],
        );

        assert!(first.load(workspace_scope).unwrap().is_none());
        assert_eq!(
            first.save(GLOBAL_SCOPE, 0, global_board.clone()).unwrap(),
            1
        );
        assert_eq!(
            first
                .save(workspace_scope, 0, project_board.clone())
                .unwrap(),
            1
        );
        let error = second
            .save(workspace_scope, 0, board(vec![], vec![]))
            .unwrap_err();
        assert!(error.starts_with("CANVAS_REVISION_CONFLICT:"));
        let saved = second.load(workspace_scope).unwrap().unwrap();
        assert_eq!(saved.revision, 1);
        assert_eq!(saved.board, project_board);
        assert_eq!(
            second
                .save(workspace_scope, 1, board(vec![], vec![]))
                .unwrap(),
            2
        );

        drop(first);
        drop(second);
        let reopened = CanvasStore::open(&database).unwrap();
        assert_eq!(reopened.load(workspace_scope).unwrap().unwrap().revision, 2);
        assert_eq!(
            reopened.load(GLOBAL_SCOPE).unwrap().unwrap().board,
            global_board
        );
        assert!(reopened.load(sibling.to_str().unwrap()).unwrap().is_none());
    }

    fn board_v2(nodes: Vec<Value>, edges: Vec<Value>) -> Value {
        let mut value = board(nodes, edges);
        value["schemaVersion"] = json!(2);
        value
    }

    fn edge(id: &str, source: &str, target: &str) -> Value {
        json!({"id": id, "source": source, "target": target})
    }

    fn table(id: &str) -> Value {
        json!({
            "id": id, "kind": "table", "title": "Table", "x": 0, "y": 0,
            "columns": [{"id": "c1", "name": "Name"}, {"id": "c2", "name": "Qty"}],
            "rows": [{"id": "r1", "cells": {"c1": "a", "c2": "1"}}],
            "prompt": "Summarize", "modelRef": "model-1"
        })
    }

    fn web(id: &str, url: &str) -> Value {
        json!({
            "id": id, "kind": "web", "title": "Page", "x": 0, "y": 0,
            "url": url, "fetchedTitle": "Example", "markdown": "# Example"
        })
    }

    fn asset(id: &str, asset_id: &str) -> Value {
        json!({
            "id": id, "kind": "asset", "title": "Image", "x": 0, "y": 0,
            "width": 320.5, "height": 240,
            "assetId": asset_id, "fileName": "shot.png", "mime": "image/png",
            "assetKind": "image", "sizeBytes": 1234
        })
    }

    #[test]
    fn expanded_import_lines_are_optional_and_one_based() {
        let temp = tempfile::tempdir().unwrap();
        let scope = temp.path().to_str().unwrap();
        let mut board = board_v2(vec![file("view", "src/View.tsx")], vec![]);
        assert!(validate_board(scope, &board).is_ok());
        board["nodes"][0]["referenceLine"] = json!(25);
        assert!(validate_board(scope, &board).is_ok());
        for invalid in [json!(-1), json!(0), json!(1.2), json!(1_048_578)] {
            board["nodes"][0]["referenceLine"] = invalid;
            assert!(validate_board(scope, &board).is_err());
        }
    }

    #[test]
    fn structure_query_survives_sqlite_and_checks_the_saved_focus_and_scope() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let scope = root.to_str().unwrap();
        fs::write(
            root.join("Sample.cs"),
            "interface IWorker {} class Worker : IWorker {}",
        )
        .unwrap();
        let snapshot = crate::canvas_structure::scan_canvas_structure(&root, "").unwrap();
        let mut value = board_v2(
            vec![
                json!({"id":"src","kind":"structure","x":0,"y":0,"title":"C#","path":"",
              "relation":"contracts","includeExtras":false,"snapshot":snapshot,"focus":0,"selected":0}),
                json!({"id":"n","kind":"display","x":1,"y":2,"title":"Output"}),
            ],
            vec![json!({"id":"edge","source":"src","target":"n","targetHandle":"value"})],
        );
        value["schemaVersion"] = json!(3);
        assert!(validate_board(scope, &value).is_err());
        value["schemaVersion"] = json!(4);
        assert!(validate_board(GLOBAL_SCOPE, &value).is_err());
        let database = root.join("canvas.sqlite3");
        CanvasStore::open(&database)
            .unwrap()
            .save(scope, 0, value.clone())
            .unwrap();
        let loaded = CanvasStore::open(&database)
            .unwrap()
            .load(scope)
            .unwrap()
            .unwrap();
        assert_eq!(loaded.board, value);
        for (key, bad) in [
            ("selected", json!(1)),
            ("trail", json!([0])),
            ("method", json!("NotAMethod")),
            ("folder", json!("unknown")),
            ("focus", json!(77)),
            ("relation", json!("run")),
            ("path", json!("../outside.cs")),
            ("snapshot", Value::Null),
        ] {
            let mut corrupt = value.clone();
            corrupt["nodes"][0][key] = bad;
            assert!(validate_board(scope, &corrupt).is_err(), "{key}");
        }
        value["nodes"][0]["snapshot"]["links"][0][1] = json!(1234);
        assert!(validate_board(scope, &value).is_err());
    }

    #[test]
    fn structure_reviews_store_one_baseline_and_matching_case_outcomes_without_logs() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let scope = root.to_str().unwrap();
        fs::create_dir(root.join("EditMode")).unwrap();
        fs::write(
            root.join("EditMode/Suite.cs"),
            "class Suite { [Test] void Run(){ new App().Init(); } }",
        )
        .unwrap();
        let app = root.join("App.cs");
        fs::write(&app, "class App { public int Init()=>0; }").unwrap();
        let before = crate::canvas_structure::scan_canvas_structure(&root, "").unwrap();
        fs::write(&app, "class App { public int Init()=>1; }").unwrap();
        let after = crate::canvas_structure::scan_canvas_structure(&root, "").unwrap();
        let mut board = board_v2(
            vec![json!({
                "id":"root", "kind":"structure", "x":0, "y":0, "title":"Code", "path":"",
                "relation":"calls", "includeExtras":false, "review":true, "metric":"failures",
                "snapshot":after, "baseline":before,
                "report":{"revision":after.revision,"finishedAt":after.captured_at,"cases":{"Suite.Run":["failed"]}}
            })],
            vec![],
        );
        board["schemaVersion"] = json!(4);
        let database = root.join("canvas.sqlite3");
        CanvasStore::open(&database)
            .unwrap()
            .save(scope, 0, board.clone())
            .unwrap();
        assert_eq!(
            CanvasStore::open(&database)
                .unwrap()
                .load(scope)
                .unwrap()
                .unwrap()
                .board,
            board
        );
        for (path, bad) in [
            ("/metric", json!("run")),
            ("/review", json!("yes")),
            ("/baseline/scope", json!("../other")),
            ("/snapshot/revision", json!("bad")),
            ("/snapshot/types/0/methodHashes", json!([])),
            ("/report/cases", json!({"Different.Other":["passed"]})),
            ("/report/cases", json!({"Suite.Run":["ok"]})),
            ("/report/finishedAt", json!(0)),
        ] {
            let mut node = board.clone();
            *node["nodes"][0].pointer_mut(path).unwrap() = bad;
            assert!(validate_board(scope, &node).is_err(), "{path}");
        }
        board["nodes"][0]["report"]["revision"] = json!(before.revision);
        assert!(validate_board(scope, &board).is_ok()); // Stale history is displayable.
        board["nodes"][0]["report"]["log"] = json!("do not store");
        assert!(validate_board(scope, &board).is_err());
    }

    #[test]
    fn markdown_structure_survives_sqlite_and_rejects_domain_mismatch_or_editmode_reports() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        let scope = root.to_str().unwrap();
        fs::create_dir_all(root.join("docs")).unwrap();
        fs::create_dir_all(root.join("src")).unwrap();
        fs::write(
            root.join("docs/guide.md"),
            "---\ntags: [arch]\n---\n# Guide\nSee [app](../src/app.ts) and [missing](./gone.md).\n",
        )
        .unwrap();
        let app = root.join("src/app.ts");
        fs::write(&app, "export const v = 1;\n").unwrap();
        let before = crate::canvas_structure::scan_canvas_structure_with_domain(
            &root,
            "docs",
            Some(crate::canvas_structure::StructureDomain::Markdown),
        )
        .unwrap();
        fs::write(&app, "export const v = 2;\n").unwrap();
        let after = crate::canvas_structure::scan_canvas_structure_with_domain(
            &root,
            "docs",
            Some(crate::canvas_structure::StructureDomain::Markdown),
        )
        .unwrap();
        let guide_idx = after.types.iter().position(|t| t.name == "Guide").unwrap();
        let mut board = board_v2(
            vec![json!({
                "id":"docs", "kind":"structure", "x":0, "y":0, "title":"Document map",
                "path":"docs", "domain":"markdown", "relation":"all", "includeExtras":false,
                "focus":guide_idx, "method":"Guide", "review":true,
                "snapshot":after, "baseline":before
            })],
            vec![],
        );
        board["schemaVersion"] = json!(4);
        assert!(validate_board(GLOBAL_SCOPE, &board).is_err());
        let database = root.join("canvas.sqlite3");
        CanvasStore::open(&database)
            .unwrap()
            .save(scope, 0, board.clone())
            .unwrap();
        let loaded = CanvasStore::open(&database)
            .unwrap()
            .load(scope)
            .unwrap()
            .unwrap();
        assert_eq!(loaded.board, board);

        let mut wrong_domain = board.clone();
        wrong_domain["nodes"][0]["domain"] = json!("csharp");
        assert!(validate_board(scope, &wrong_domain).is_err());

        let mut with_report = board.clone();
        with_report["nodes"][0]["report"] = json!({
            "revision": after.revision,
            "finishedAt": after.captured_at,
            "cases": {}
        });
        assert!(validate_board(scope, &with_report).is_err());

        let mut with_metric = board.clone();
        with_metric["nodes"][0]["metric"] = json!("failures");
        assert!(validate_board(scope, &with_metric).is_err());

        let mut with_contracts = board.clone();
        with_contracts["nodes"][0]["relation"] = json!("contracts");
        assert!(validate_board(scope, &with_contracts).is_err());
    }

    #[test]
    fn gdscript_and_typescript_structures_and_summaries_survive_sqlite_round_trip() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();

        // GDScript round-trip (rejects report & metric).
        let gd_root = root.join("godot_game");
        fs::create_dir_all(gd_root.join("scripts")).unwrap();
        fs::write(
            gd_root.join("project.godot"),
            "[application]\nconfig/features=PackedStringArray(\"4.3\")\n",
        )
        .unwrap();
        fs::write(
            gd_root.join("scripts/player.gd"),
            "class_name Player\nextends Node\nfunc jump() -> void:\n\tpass\n",
        )
        .unwrap();
        let gd_snap = crate::canvas_structure::scan_canvas_structure_with_domain(
            &gd_root,
            "",
            Some(crate::canvas_structure::StructureDomain::Gdscript),
        )
        .unwrap();
        let gd_scope = gd_root.to_str().unwrap();
        let mut gd_board = board_v2(
            vec![json!({
                "id":"gd", "kind":"structure", "x":0, "y":0, "title":"GDScript",
                "path":"", "domain":"gdscript", "relation":"calls", "includeExtras":false,
                "focus":0, "method":"jump", "snapshot":gd_snap
            })],
            vec![],
        );
        gd_board["schemaVersion"] = json!(4);
        assert!(validate_board(gd_scope, &gd_board).is_ok());
        let mut gd_with_metric = gd_board.clone();
        gd_with_metric["nodes"][0]["metric"] = json!("failures");
        assert!(validate_board(gd_scope, &gd_with_metric).is_err());

        // TypeScript round-trip with persisted failure summary.
        let ts_root = root.join("ts_app");
        fs::create_dir_all(&ts_root).unwrap();
        fs::write(ts_root.join("math.mjs"), "export const add = (a, b) => a + b;\n").unwrap();
        fs::write(
            ts_root.join("math.test.mjs"),
            "import test from 'node:test';\nimport { add } from './math.mjs';\ntest('bad', () => { add(1, 2); });\n",
        )
        .unwrap();
        let ts_snap = crate::canvas_structure::scan_canvas_structure_with_domain(
            &ts_root,
            "",
            Some(crate::canvas_structure::StructureDomain::Typescript),
        )
        .unwrap();
        let ts_scope = ts_root.to_str().unwrap();
        let mut ts_board = board_v2(
            vec![json!({
                "id":"ts", "kind":"structure", "x":0, "y":0, "title":"TS",
                "path":"", "domain":"typescript", "relation":"calls", "includeExtras":false,
                "review":true, "metric":"failures", "snapshot":ts_snap,
                "report":{
                    "revision": ts_snap.revision,
                    "finishedAt": ts_snap.captured_at,
                    "cases": { "math.test.mjs::bad": ["failed"] },
                    "summaries": { "math.test.mjs::bad": "AssertionError: 1 !== 2" }
                }
            })],
            vec![],
        );
        ts_board["schemaVersion"] = json!(4);
        let db = root.join("ts_gd.sqlite3");
        CanvasStore::open(&db)
            .unwrap()
            .save(ts_scope, 0, ts_board.clone())
            .unwrap();
        assert_eq!(
            CanvasStore::open(&db).unwrap().load(ts_scope).unwrap().unwrap().board,
            ts_board
        );

        let mut summary_on_pass = ts_board.clone();
        summary_on_pass["nodes"][0]["report"]["cases"]["math.test.mjs::bad"] = json!(["passed"]);
        assert!(validate_board(ts_scope, &summary_on_pass).is_err());

        let mut summary_too_long = ts_board.clone();
        summary_too_long["nodes"][0]["report"]["summaries"]["math.test.mjs::bad"] = json!("x".repeat(241));
        assert!(validate_board(ts_scope, &summary_too_long).is_err());

        let mut with_log = ts_board.clone();
        with_log["nodes"][0]["report"]["log"] = json!("forbidden");
        assert!(validate_board(ts_scope, &with_log).is_err());
    }

    #[test]
    fn typed_canvas_ports_and_dependency_snapshots_survive_a_real_sqlite_round_trip() {
        let temp = tempfile::tempdir().unwrap();
        let scope = temp.path().to_str().unwrap();
        let database = temp.path().join("state.sqlite3");
        let mut store = CanvasStore::open(&database).unwrap();
        let snapshot = json!({
            "kind":"modules","paths":["src/input.ts","src/ui.tsx"],"root":0,
            "links":[[1,0,46,true]],"unresolved":0,"skipped":0,"truncated":false,"capturedAt":4567
        });
        let nodes = vec![
            json!({"id":"src","kind":"impact","x":0,"y":0,"title":"Impact","path":"src/input.ts",
                "direction":"dependents","depth":0,"includeTypes":true,"snapshot":snapshot,"focusPath":"src/ui.tsx",
                "source":{"sessionKey":"s","messageId":"m","blockId":"block"}}),
            json!({"id":"p","kind":"parameter","x":1,"y":0,"title":"Time","min":1,"max":60,
                "step":1,"value":8,"unit":"min"}),
            json!({"id":"cost","kind":"calculate","x":2,"y":0,"title":"Estimate","op":"multiply","unit":"min"}),
            json!({"id":"budget","kind":"check","x":3,"y":0,"title":"Budget","op":"lte","threshold":120}),
            json!({"id":"pass","kind":"display","x":4,"y":0,"title":"Result"}),
            json!({"id":"base","kind":"constant","x":5,"y":0,"title":"Base","value":0}),
            note("prompt"),
        ];
        let wire = |id: &str, source: &str, target: &str, port: &str| json!({"id":id,"source":source,"target":target,"targetHandle":port});
        let mut value = board_v2(
            nodes,
            vec![
                wire("a", "src", "cost", "left"),
                wire("b", "p", "cost", "right"),
                wire("c", "cost", "budget", "value"),
                wire("d", "budget", "pass", "value"),
                edge("e", "pass", "prompt"),
            ],
        );
        value["schemaVersion"] = json!(3);
        store.save(scope, 0, value.clone()).unwrap();
        drop(store);
        let mut store = CanvasStore::open(&database).unwrap();
        assert_eq!(store.load(scope).unwrap().unwrap().board, value);
        assert!(store.save(GLOBAL_SCOPE, 0, value.clone()).is_err());

        // Disconnected inputs are editable, and both operands may use the same number.
        let mut general = value.clone();
        general["nodes"].as_array_mut().unwrap().remove(0);
        general["edges"][0]["source"] = json!("p");
        store.save(GLOBAL_SCOPE, 0, general.clone()).unwrap();
        general["edges"].as_array_mut().unwrap().remove(0);
        store.save(GLOBAL_SCOPE, 1, general).unwrap();

        for (pointer, bad) in [
            ("/schemaVersion", json!(2)),
            ("/nodes/0/direction", json!("commands")),
            ("/nodes/0/depth", json!(4)),
            ("/nodes/0/focusPath", json!("unrelated")),
            ("/nodes/0/snapshot/root", json!(1)),
            ("/nodes/0/snapshot/links", json!([[0, 5, 1, true]])),
            (
                "/nodes/0/snapshot/links",
                json!([[1, 0, 1, true], [1, 0, 2, false]]),
            ),
            ("/nodes/0/snapshot/paths/1", json!("../secret.ts")),
            ("/nodes/1/step", json!(0.0001)),
            ("/nodes/1/value", json!(8.5)),
            ("/nodes/1/value", json!(72)),
            ("/nodes/2/op", json!("eval")),
            ("/nodes/3/op", json!("execute")),
            ("/edges/0/targetHandle", json!("right")),
            ("/edges/1/targetHandle", json!("value")),
            ("/edges/2/source", json!("prompt")),
            ("/edges/3/source", json!("prompt")),
            ("/edges/4/target", json!("base")),
        ] {
            let mut invalid = value.clone();
            *invalid.pointer_mut(pointer).unwrap() = bad;
            assert!(store.save(scope, 1, invalid).is_err(), "{pointer}");
        }
        assert_eq!(store.load(scope).unwrap().unwrap().board, value);
    }

    #[test]
    fn preserves_visual_loops_without_permitting_execution_cycles() {
        let temp = tempfile::tempdir().unwrap();
        let mut store = CanvasStore::open(&temp.path().join("state.sqlite3")).unwrap();
        let mut value = board_v2(vec![note("a"), table("b")], vec![edge("exec", "a", "b")]);
        value["nodes"][1]["source"] = json!({"sessionKey":"s","messageId":"m","blockId":"diagram"});
        value["visualEdges"] = json!([edge("visual", "b", "a"), edge("loop", "a", "a")]);
        store.save(GLOBAL_SCOPE, 0, value.clone()).unwrap();
        assert_eq!(store.load(GLOBAL_SCOPE).unwrap().unwrap().board, value);
        for invalid in [edge("exec", "a", "b"), edge("other", "x", "a")] {
            let mut broken = value.clone();
            broken["visualEdges"][0] = invalid;
            assert!(validate_board(GLOBAL_SCOPE, &broken).is_err());
        }
        value["edges"] = json!([edge("exec", "a", "b"), edge("reverse", "b", "a")]);
        assert!(validate_board(GLOBAL_SCOPE, &value).is_err());
    }

    #[test]
    fn house_view_edges_and_alignment_are_typed_and_bounded() {
        let mut graph = board(
            vec![
                asset("a", &"ab".repeat(32)),
                asset("b", &"bc".repeat(32)),
                asset("c", &"cd".repeat(32)),
                json!({"kind":"model3d","id":"h","x":10,"y":0,"title":"多视图房屋","op":"elevations",
                    "params":{"buildingWidth":8600,"buildingDepth":5800,"wallHeight":3200,"wallThickness":180,
                        "entryWidth":1200,"doorHeight":2200,"entryCenter":30},"color":"#ded2bb",
                    "alignment":{"front":[0.1,0.1,0.9,0.12,1,1,0,1]}}),
            ],
            vec![
                json!({"id":"1","source":"a","target":"h","targetHandle":"front"}),
                json!({"id":"2","source":"b","target":"h","targetHandle":"back"}),
                json!({"id":"3","source":"c","target":"h","targetHandle":"right"}),
            ],
        );
        graph["schemaVersion"] = json!(5);
        assert!(validate_board(GLOBAL_SCOPE, &graph).is_ok());
        graph["edges"][2]["targetHandle"] = json!("left");
        assert!(validate_board(GLOBAL_SCOPE, &graph).is_ok());
        for (path, value) in [
            ("/edges/2/targetHandle", json!("front")),
            ("/edges/2/targetHandle", json!("image")),
            ("/nodes/3/alignment", json!({"url":[0,0,1,0,1,1,0,1]})),
            ("/nodes/3/alignment/front", json!([0,0,1,1,1,0,0,1])),
            ("/nodes/3/alignment/front", json!([0,0,1,0,1,1,0,1.01])),
            ("/nodes/3/alignment/front", json!([0,0,1,0])),
            ("/nodes/3/params/entryCenter", json!(105)),
        ] {
            let mut bad = graph.clone();
            *bad.pointer_mut(path).unwrap() = value;
            assert!(validate_board(GLOBAL_SCOPE, &bad).is_err(), "{path}");
        }
    }

    #[test]
    fn model_trace_requires_an_image_for_its_image_socket() {
        let temp = tempfile::tempdir().unwrap();
        let scope = temp.path().to_str().unwrap();
        let make = |input: Value| {
            let mut graph = board(
                vec![
                    input,
                    json!({"kind":"model3d","id":"t","x":10,"y":0,"title":"轮廓拉伸","op":"trace",
                        "params":{"traceWidth":80,"thickness":6,"polarity":0,"threshold":128,"simplify":0.8},"color":"#36a28d"}),
                ],
                vec![json!({"id":"a","source":"i","target":"t","targetHandle":"image"})],
            );
            graph["schemaVersion"] = json!(5);
            graph
        };
        let mut graph = make(asset("i", &"ab".repeat(32)));
        assert!(validate_board(GLOBAL_SCOPE, &graph).is_ok());
        assert!(validate_board(scope, &make(file("i", "a.JPG"))).is_ok());
        assert!(validate_board(scope, &make(file("i", "a.md"))).is_err());
        assert!(validate_board(scope, &make(note("i"))).is_err());
        graph["nodes"][1]["params"]["polarity"] = json!(1.1);
        assert!(validate_board(scope, &graph).is_err());
        graph["nodes"][1]["params"]["polarity"] = json!(2);
        graph["edges"][0]["targetHandle"] = json!("thickness");
        assert!(validate_board(scope, &graph).is_err());
    }

    #[test]
    fn model_graphs_preserve_recipes_and_enforce_typed_ports() {
        let dir = tempfile::tempdir().unwrap();
        let mut store = CanvasStore::open(&dir.path().join("state.sqlite3")).unwrap();
        let mut graph = board(
            vec![
                json!({"kind":"parameter","id":"p","x":0,"y":0,"title":"Radius","min":1,"max":40,"step":0.1,"value":6,"unit":"mm"}),
                json!({"kind":"model3d","id":"s","x":0,"y":0,"title":"Sphere","op":"sphere","params":{"radius":5,"segments":32}}),
                json!({"kind":"model3d","id":"v","x":1,"y":0,"title":"Surface","op":"material","params":{"metallic":0.2,"roughness":0.5},"color":"#ffcc88"}),
                json!({"kind":"model3d","id":"o","x":2,"y":0,"title":"View","op":"preview","params":{}}),
            ],
            vec![
                json!({"id":"a","source":"p","target":"s","targetHandle":"radius"}),
                json!({"id":"b","source":"s","target":"v","targetHandle":"shape"}),
                json!({"id":"c","source":"v","target":"o","targetHandle":"shape"}),
            ],
        );
        graph["schemaVersion"] = json!(5);
        store.save(GLOBAL_SCOPE, 0, graph.clone()).unwrap();
        for (pointer, invalid) in [
            ("/schemaVersion", json!(4)),
            ("/nodes/1/op", json!("load")),
            ("/nodes/1/params/radius", json!(-5)),
            ("/nodes/1/params/segments", json!(3.5)),
            ("/nodes/2/color", json!("#f1234z")),
            ("/nodes/2/params", json!({"metallic":1})),
            ("/edges/0/targetHandle", json!("shape")),
            ("/edges/0/targetHandle", json!("dx")),
            ("/edges/1/source", json!("p")),
            ("/edges/1/source", json!("o")),
            ("/edges/1/targetHandle", json!("metallic")),
        ] {
            let mut bad = graph.clone();
            *bad.pointer_mut(pointer).unwrap() = invalid;
            assert!(store.save(GLOBAL_SCOPE, 1, bad).is_err(), "{pointer}");
        }
        let mut bad = graph.clone();
        bad["nodes"][1]["script"] = json!("ignored?");
        assert!(store.save(GLOBAL_SCOPE, 1, bad).is_err());
        let mut bad = graph.clone();
        bad["edges"].as_array_mut().unwrap().push(
            json!({"id":"d","source":"s","target":"o","targetHandle":"shape"}),
        );
        assert!(store.save(GLOBAL_SCOPE, 1, bad).is_err());
        assert_eq!(store.load(GLOBAL_SCOPE).unwrap().unwrap().board, graph);
    }

    #[test]
    fn rejects_malformed_graphs_without_overwriting_current_board() {
        let temp = tempfile::tempdir().unwrap();
        let scope = temp.path().to_str().unwrap();
        let mut store = CanvasStore::open(&temp.path().join("state.sqlite3")).unwrap();
        let valid = board(vec![note("n1")], vec![]);
        assert_eq!(store.save(scope, 0, valid.clone()).unwrap(), 1);
        let duplicate_node = board(vec![note("n1"), note("n1")], vec![]);
        let missing_node = board(
            vec![file("f1", "docs/spec.md")],
            vec![edge("e1", "f1", "n1")],
        );
        let self_loop = board_v2(vec![note("n1")], vec![edge("e1", "n1", "n1")]);
        let cycle = board_v2(
            vec![note("n1"), note("n2"), note("n3")],
            vec![edge("e1", "n1", "n2"), edge("e2", "n2", "n3"), edge("e3", "n3", "n1")],
        );
        let two_cycle = board_v2(
            vec![note("n1"), file("f1", "a.md")],
            vec![edge("e1", "n1", "f1"), edge("e2", "f1", "n1")],
        );
        let duplicate_edge = board(
            vec![file("f1", "docs/spec.md"), note("n1")],
            vec![edge("e1", "f1", "n1"), edge("e2", "f1", "n1")],
        );
        let duplicate_edge_id = board(
            vec![file("f1", "docs/spec.md"), note("n1"), note("n2")],
            vec![edge("e1", "f1", "n1"), edge("e1", "f1", "n2")],
        );
        let invalid_path = board(vec![file("f1", "../spec.md")], vec![]);
        let mut table_bad_binding = table("t1");
        table_bad_binding["binding"] = json!({"path": "../data.csv", "format": "csv"});
        let mut table_bad_format = table("t1");
        table_bad_format["binding"] = json!({"path": "data.xml", "format": "xml"});
        let mut table_dup_column = table("t1");
        table_dup_column["columns"] = json!([{"id": "c1", "name": "A"}, {"id": "c1", "name": "B"}]);
        let mut table_no_columns = table("t1");
        table_no_columns["columns"] = json!([]);
        let mut table_dup_row = table("t1");
        table_dup_row["rows"] = json!([
            {"id": "r1", "cells": {}}, {"id": "r1", "cells": {}}
        ]);
        let mut bad_width = note("n1");
        bad_width["width"] = json!(0);
        let mut huge_height = note("n1");
        huge_height["height"] = json!(20_001);
        let bad_asset = board_v2(vec![asset("a1", &"A".repeat(64))], vec![]);
        let short_asset = board_v2(vec![asset("a1", "abc")], vec![]);
        let ftp_web = board_v2(vec![web("w1", "ftp://example.com/a")], vec![]);
        let junk_web = board_v2(vec![web("w1", "not a url")], vec![]);
        let mut unknown_version = valid.clone();
        unknown_version["schemaVersion"] = json!(BOARD_SCHEMA_VERSION + 1);
        let mut zero_version = valid.clone();
        zero_version["schemaVersion"] = json!(0);
        for bad_board in [
            duplicate_node,
            missing_node,
            self_loop,
            cycle,
            two_cycle,
            duplicate_edge,
            duplicate_edge_id,
            invalid_path,
            board_v2(vec![table_bad_binding], vec![]),
            board_v2(vec![table_bad_format], vec![]),
            board_v2(vec![table_dup_column], vec![]),
            board_v2(vec![table_no_columns], vec![]),
            board_v2(vec![table_dup_row], vec![]),
            board_v2(vec![bad_width], vec![]),
            board_v2(vec![huge_height], vec![]),
            bad_asset,
            short_asset,
            ftp_web,
            junk_web,
            unknown_version,
            zero_version,
        ] {
            assert!(store.save(scope, 1, bad_board.clone()).is_err(), "{bad_board}");
        }
        let error = store
            .save(
                scope,
                1,
                board_v2(
                    vec![note("n1"), note("n2")],
                    vec![edge("e1", "n1", "n2"), edge("e2", "n2", "n1")],
                ),
            )
            .unwrap_err();
        assert_eq!(
            error,
            "CANVAS_INVALID_BOARD: Graph edges cannot form a cycle."
        );
        // Global scope rejects project files and file-bound tables.
        assert!(store
            .save(GLOBAL_SCOPE, 0, board(vec![file("f1", "spec.md")], vec![]))
            .is_err());
        let mut bound = table("t1");
        bound["binding"] = json!({"path": "data.csv", "format": "csv"});
        assert!(store
            .save(GLOBAL_SCOPE, 0, board_v2(vec![bound], vec![]))
            .is_err());
        assert!(store.load("relative/project").is_err());
        let saved = store.load(scope).unwrap().unwrap();
        assert_eq!(saved.revision, 1);
        assert_eq!(saved.board, valid);
    }

    #[test]
    fn accepts_multi_hop_dag_and_v1_boards() {
        let temp = tempfile::tempdir().unwrap();
        let scope = temp.path().to_str().unwrap();
        let mut store = CanvasStore::open(&temp.path().join("state.sqlite3")).unwrap();
        let mut bound = table("t1");
        bound["binding"] = json!({"path": "data/items.csv", "format": "csv"});
        // web -> note -> table, plus a diamond via asset and file.
        let dag = board_v2(
            vec![
                web("w1", "https://example.com/page"),
                note("n1"),
                bound,
                asset("a1", &"0123456789abcdef".repeat(4)),
                file("f1", "src/main.ts"),
            ],
            vec![
                edge("e1", "w1", "n1"),
                edge("e2", "n1", "t1"),
                edge("e3", "a1", "n1"),
                edge("e4", "f1", "t1"),
                edge("e5", "w1", "t1"),
            ],
        );
        assert_eq!(store.save(scope, 0, dag.clone()).unwrap(), 1);
        assert_eq!(store.load(scope).unwrap().unwrap().board, dag);

        // v1 boards (file -> note) and a v2 board mixing old nodes still load and save.
        let v1 = board(
            vec![file("f1", "src/config.ts"), note("n1")],
            vec![edge("e1", "f1", "n1")],
        );
        assert_eq!(store.save(scope, 1, v1.clone()).unwrap(), 2);
        assert_eq!(store.load(scope).unwrap().unwrap().board, v1);
        // Note -> file is now a legal direction.
        let reversed = board_v2(
            vec![file("f1", "docs/spec.md"), note("n1")],
            vec![edge("e1", "n1", "f1")],
        );
        assert_eq!(store.save(scope, 2, reversed).unwrap(), 3);
    }

    #[test]
    fn global_scope_allows_asset_web_and_table_but_not_files() {
        let temp = tempfile::tempdir().unwrap();
        let mut store = CanvasStore::open(&temp.path().join("state.sqlite3")).unwrap();
        let global = board_v2(
            vec![
                asset("a1", &"ab".repeat(32)),
                web("w1", "http://localhost:3000/docs"),
                table("t1"),
                note("n1"),
            ],
            vec![edge("e1", "a1", "n1"), edge("e2", "w1", "n1"), edge("e3", "n1", "t1")],
        );
        assert_eq!(store.save(GLOBAL_SCOPE, 0, global.clone()).unwrap(), 1);
        assert_eq!(store.load(GLOBAL_SCOPE).unwrap().unwrap().board, global);
        let with_file = board_v2(vec![file("f1", "a.md")], vec![]);
        assert!(store.save(GLOBAL_SCOPE, 1, with_file).is_err());
    }

    #[test]
    fn reads_png_and_jpeg_and_rejects_invalid_image_references() {
        let project = tempfile::tempdir().unwrap();
        fs::write(project.path().join("image.png"), b"\x89PNG\r\n\x1a\n").unwrap();
        fs::write(project.path().join("image.JPG"), b"\xff\xd8\xff\xd9").unwrap();
        fs::write(project.path().join("plain.png"), b"plain text").unwrap();
        assert!(read_canvas_image_in_workspace("image.png", project.path())
            .unwrap()
            .starts_with("data:image/png;base64,"));
        assert!(read_canvas_image_in_workspace("image.JPG", project.path())
            .unwrap()
            .starts_with("data:image/jpeg;base64,"));
        assert!(read_canvas_image_in_workspace("plain.png", project.path()).is_err());
        assert!(read_canvas_image_in_workspace("missing.gif", project.path()).is_err());
        assert!(read_canvas_image_in_workspace("../image.png", project.path()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn rejects_image_symlinks_that_leave_the_workspace() {
        let project = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let outside_image = outside.path().join("outside.png");
        fs::write(&outside_image, b"\x89PNG\r\n\x1a\n").unwrap();
        std::os::unix::fs::symlink(outside_image, project.path().join("external.png")).unwrap();
        assert!(read_canvas_image_in_workspace("external.png", project.path()).is_err());
    }

    fn tool(id: &str) -> Value {
        json!({
            "id": id,
            "kind": "tool",
            "title": "Blender MCP",
            "x": 120,
            "y": 40,
            "width": 340,
            "height": 230,
            "serverName": "blender-mcp",
            "toolName": "export_glb",
            "arguments": "{\"format\":\"glb\"}",
            "prompt": "Export low-poly hero prop",
            "modelRef": "active",
            "outputDir": "assets/models",
            "lastOutput": "assets/models/hero.glb"
        })
    }

    #[test]
    fn validates_tool_nodes_in_project_and_global_boards() {
        let temp = tempfile::tempdir().unwrap();
        let scope = temp.path().to_str().unwrap();
        let mut store = CanvasStore::open(&temp.path().join("state.sqlite3")).unwrap();

        let asset_id = "0123456789abcdef".repeat(4);
        let mut project_tool = tool("tool1");
        project_tool["lastRunAt"] = json!(1_700_000_000_000i64);
        let project_board = board_v2(
            vec![asset("a1", &asset_id), project_tool, table("t1")],
            vec![edge("e1", "a1", "tool1"), edge("e2", "tool1", "t1")],
        );
        assert_eq!(store.save(scope, 0, project_board.clone()).unwrap(), 1);
        assert_eq!(store.load(scope).unwrap().unwrap().board, project_board);

        let mut global_tool = tool("tool1");
        global_tool["outputDir"] = json!("   ");
        global_tool["arguments"] = json!("   ");
        let global_board = board_v2(
            vec![asset("a1", &asset_id), global_tool, table("t1")],
            vec![edge("e1", "a1", "tool1"), edge("e2", "tool1", "t1")],
        );
        assert_eq!(store.save(GLOBAL_SCOPE, 0, global_board.clone()).unwrap(), 1);
        assert_eq!(
            store.load(GLOBAL_SCOPE).unwrap().unwrap().board,
            global_board
        );

        let minimal_tool = json!({
            "id": "tool2", "kind": "tool", "title": "External Tool", "x": 10, "y": 20
        });
        assert_eq!(
            store
                .save(GLOBAL_SCOPE, 1, board_v2(vec![minimal_tool], vec![]))
                .unwrap(),
            2
        );

        let global_with_output_dir = tool("tool3");
        assert!(store
            .save(
                GLOBAL_SCOPE,
                2,
                board_v2(vec![global_with_output_dir], vec![])
            )
            .is_err());

        let mut bad_rel_output = tool("tool4");
        bad_rel_output["outputDir"] = json!("../outside");
        assert!(store
            .save(scope, 1, board_v2(vec![bad_rel_output], vec![]))
            .is_err());

        let mut bad_abs_output = tool("tool5");
        bad_abs_output["outputDir"] = json!("/tmp/renders");
        assert!(store
            .save(scope, 1, board_v2(vec![bad_abs_output], vec![]))
            .is_err());

        for bad_args in ["{not-json", "[1, 2]", "\"text\"", "42", "null"] {
            let mut bad_tool = tool("tool6");
            bad_tool["arguments"] = json!(bad_args);
            assert!(
                store
                    .save(scope, 1, board_v2(vec![bad_tool], vec![]))
                    .is_err(),
                "expected rejection for arguments={bad_args}"
            );
        }
    }

    #[test]
    fn note_visualize_state_round_trips_with_legacy_notes_and_rejects_invalid_updates() {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("canvas.sqlite3");
        let mut store = CanvasStore::open(&path).unwrap();
        let mut state = json!({"A.a_1-b": "第一行\n第二行", "x": ""});
        state["k".repeat(64)] = json!("🌐".repeat(128));
        for i in 3..48 {
            state[format!("input{i}")] = json!("0");
        }
        let mut widget = note("widget");
        widget["visualizeState"] = state.clone();
        let mut empty = note("empty");
        empty["visualizeState"] = json!({});
        let valid = board_v2(vec![note("legacy"), empty, widget], vec![]);
        assert_eq!(store.save(GLOBAL_SCOPE, 0, valid.clone()).unwrap(), 1);
        drop(store);

        let mut store = CanvasStore::open(&path).unwrap();
        assert_eq!(store.load(GLOBAL_SCOPE).unwrap().unwrap().board, valid);
        state["extra"] = json!("49");
        for invalid in [
            state,
            Value::Null,
            json!([]),
            json!({"x": 0}),
            json!({"x": {"nested": "no"}}),
            json!({"": ""}),
            json!({"1x": ""}),
            json!({"_x": ""}),
            json!({"x中": ""}),
            json!({"x y": ""}),
            json!({("k".repeat(65)): ""}),
            json!({"x": format!("{}a", "🌐".repeat(128))}),
        ] {
            let mut candidate = note("widget");
            candidate["visualizeState"] = invalid;
            let error = store
                .save(GLOBAL_SCOPE, 1, board_v2(vec![candidate], vec![]))
                .unwrap_err();
            assert!(error.starts_with("CANVAS_INVALID_BOARD:"), "{error}");
        }
        let unchanged = store.load(GLOBAL_SCOPE).unwrap().unwrap();
        assert_eq!(unchanged.revision, 1);
        assert_eq!(unchanged.board, valid);
    }

    #[test]
    fn file_range_note_binding_and_input_hash_survive_sqlite_and_reject_invalid_values() {
        let temp = tempfile::tempdir().unwrap();
        let scope = temp.path().to_str().unwrap();
        let mut store = CanvasStore::open(&temp.path().join("state.sqlite3")).unwrap();

        let mut sliced_file = file("f1", "src/main.ts");
        sliced_file["range"] = json!({"startLine": 10, "endLine": 42, "symbol": "runApp"});
        let mut bound_note = note("n1");
        bound_note["binding"] = json!({"path": "docs/design.md", "lastSyncedAt": 1234});
        bound_note["lastInputHash"] = json!("0123456789abcdef");
        let mut hashed_table = table("t1");
        hashed_table["lastInputHash"] = json!("fedcba9876543210");
        let mut hashed_tool = tool("tool1");
        hashed_tool["lastInputHash"] = json!("aabbccddeeff0011");

        let valid = board_v2(
            vec![sliced_file, bound_note, hashed_table, hashed_tool],
            vec![edge("e1", "f1", "n1")],
        );
        assert_eq!(store.save(scope, 0, valid.clone()).unwrap(), 1);
        assert_eq!(store.load(scope).unwrap().unwrap().board, valid);

        // Invalid file ranges.
        for bad_range in [
            json!({"startLine": 0, "endLine": 10}),
            json!({"startLine": 20, "endLine": 10}),
            json!({"startLine": 1, "endLine": 5, "symbol": "bad\nname"}),
        ] {
            let mut f = file("f2", "src/main.ts");
            f["range"] = bad_range;
            assert!(store.save(scope, 1, board_v2(vec![f], vec![])).is_err());
        }

        // Invalid note bindings (global scope, non-markdown, traversal).
        let mut global_note = note("ng");
        global_note["binding"] = json!({"path": "docs/design.md"});
        assert!(store
            .save(GLOBAL_SCOPE, 0, board_v2(vec![global_note], vec![]))
            .is_err());
        for bad_path in ["src/main.ts", "../secret.md", "/abs/note.md"] {
            let mut n = note("nb");
            n["binding"] = json!({"path": bad_path});
            assert!(store.save(scope, 1, board_v2(vec![n], vec![])).is_err());
        }

        // Invalid input hash (control char / overlong).
        for bad_hash in ["abc\ndef", &"0".repeat(65)] {
            let mut n = note("nh");
            n["lastInputHash"] = json!(bad_hash);
            assert!(store.save(scope, 1, board_v2(vec![n], vec![])).is_err());
        }
    }

    #[test]
    fn gut_godot_report_and_table_edit_mode_round_trip_and_reject_invalid() {
        let temp = tempfile::tempdir().unwrap();
        let root = temp.path().canonicalize().unwrap();
        fs::create_dir_all(root.join("addons/gut")).unwrap();
        fs::create_dir_all(root.join("tests")).unwrap();
        fs::write(
            root.join("project.godot"),
            "[application]\nconfig/features=PackedStringArray(\"4.4\")\n",
        )
        .unwrap();
        fs::write(root.join("addons/gut/gut_cmdln.gd"), "extends SceneTree\n").unwrap();
        fs::write(
            root.join("tests/test_item.gd"),
            "extends GutTest\nfunc test_ok() -> void:\n\tpass\n",
        )
        .unwrap();
        let gd_snap = crate::canvas_structure::scan_canvas_structure_with_domain(
            &root,
            "",
            Some(crate::canvas_structure::StructureDomain::Gdscript),
        )
        .unwrap();
        assert_eq!(gd_snap.editor.as_deref(), Some("GUT · Godot 4.4"));
        let scope = root.to_str().unwrap();
        let mut t_ok = table("t_mode");
        t_ok["editMode"] = json!("fill-empty");
        let mut b = board_v2(
            vec![
                json!({
                    "id":"gd", "kind":"structure", "x":0, "y":0, "title":"Godot GUT",
                    "path":"", "domain":"gdscript", "relation":"calls", "includeExtras":false,
                    "review":true, "metric":"failures", "snapshot":gd_snap,
                    "report":{
                        "revision": gd_snap.revision,
                        "finishedAt": gd_snap.captured_at,
                        "cases": { "tests/test_item.gd::test_ok": ["failed"] },
                        "summaries": { "tests/test_item.gd::test_ok": "Expected ok" }
                    }
                }),
                t_ok,
            ],
            vec![],
        );
        b["schemaVersion"] = json!(4);
        let db = root.join("gut.sqlite3");
        CanvasStore::open(&db)
            .unwrap()
            .save(scope, 0, b.clone())
            .unwrap();
        assert_eq!(
            CanvasStore::open(&db).unwrap().load(scope).unwrap().unwrap().board,
            b
        );

        let mut bad_table = table("t_bad");
        bad_table["editMode"] = json!("drop-table");
        assert!(CanvasStore::open(&db)
            .unwrap()
            .save(scope, 1, board_v2(vec![bad_table], vec![]))
            .is_err());
    }
}
