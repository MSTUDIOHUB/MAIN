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
const BOARD_SCHEMA_VERSION: u32 = 1;
const MAX_BOARD_BYTES: usize = 8 * 1024 * 1024;
const MAX_IMAGE_BYTES: u64 = 16 * 1024 * 1024;
const MAX_JS_REVISION: i64 = (1 << 53) - 1;

#[derive(Serialize)]
pub(crate) struct StoredCanvasBoard {
    revision: i64,
    board: Value,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Board {
    schema_version: u32,
    nodes: Vec<Node>,
    edges: Vec<Edge>,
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
    #[serde(rename = "title")]
    _title: String,
    #[serde(flatten)]
    content: NodeContent,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum NodeContent {
    Note {
        #[serde(rename = "markdown")]
        _markdown: String,
        source: Option<NoteSource>,
    },
    File {
        path: String,
    },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NoteSource {
    session_key: String,
    turn_id: Option<String>,
    message_id: String,
}

#[derive(Deserialize)]
struct Edge {
    id: String,
    source: String,
    target: String,
}

struct CanvasStore(Connection);

impl CanvasStore {
    fn open(path: &Path) -> Result<Self, String> {
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent).map_err(|error| format!("CANVAS_STORAGE: {error}"))?;
        }
        let connection = Connection::open(path).map_err(database_error)?;
        connection
            .busy_timeout(Duration::from_secs(5))
            .map_err(database_error)?;
        connection
            .execute(
                "CREATE TABLE IF NOT EXISTS canvas_boards (
                    scope TEXT PRIMARY KEY NOT NULL,
                    revision INTEGER NOT NULL CHECK (revision > 0),
                    document TEXT NOT NULL
                )",
                [],
            )
            .map_err(database_error)?;
        Ok(Self(connection))
    }

    fn load(&self, scope: &str) -> Result<Option<StoredCanvasBoard>, String> {
        validate_scope(scope)?;
        let row = self
            .0
            .query_row(
                "SELECT revision, document FROM canvas_boards WHERE scope = ?1",
                [scope],
                |row| Ok((row.get::<_, i64>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(database_error)?;
        let Some((revision, json)) = row else {
            return Ok(None);
        };
        if !(1..=MAX_JS_REVISION).contains(&revision) || json.len() > MAX_BOARD_BYTES {
            return Err("CANVAS_INVALID_BOARD: Invalid stored revision or document size.".into());
        }
        let board = serde_json::from_str(&json)
            .map_err(|error| format!("CANVAS_INVALID_BOARD: {error}"))?;
        validate_board(scope, &board)?;
        Ok(Some(StoredCanvasBoard { revision, board }))
    }

    fn save(&mut self, scope: &str, expected_revision: i64, board: Value) -> Result<i64, String> {
        validate_scope(scope)?;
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
                "SELECT revision FROM canvas_boards WHERE scope = ?1",
                [scope],
                |row| row.get::<_, i64>(0),
            )
            .optional()
            .map_err(database_error)?
            .unwrap_or(0);
        if current != expected_revision {
            return Err(format!(
                "CANVAS_REVISION_CONFLICT: Expected revision {expected_revision}, found {current}."
            ));
        }
        transaction
            .execute(
                "INSERT INTO canvas_boards (scope, revision, document) VALUES (?1, ?2, ?3)
                 ON CONFLICT (scope) DO UPDATE
                 SET revision = excluded.revision, document = excluded.document",
                params![scope, revision, document],
            )
            .map_err(database_error)?;
        transaction.commit().map_err(database_error)?;
        Ok(revision)
    }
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

fn validate_file_path(path: &str) -> Result<(), String> {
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

fn validate_board(scope: &str, value: &Value) -> Result<(), String> {
    let board: Board =
        Board::deserialize(value).map_err(|error| format!("CANVAS_INVALID_BOARD: {error}"))?;
    if board.schema_version != BOARD_SCHEMA_VERSION {
        return Err("CANVAS_INVALID_BOARD: Unsupported board schema version.".into());
    }
    if !board.viewport.x.is_finite()
        || !board.viewport.y.is_finite()
        || !(0.1..=5.0).contains(&board.viewport.zoom)
    {
        return Err("CANVAS_INVALID_BOARD: Invalid viewport.".into());
    }
    let mut nodes = HashMap::new();
    for node in &board.nodes {
        if !valid_identity(&node.id) || !node.x.is_finite() || !node.y.is_finite() {
            return Err("CANVAS_INVALID_BOARD: Invalid node identity or position.".into());
        }
        if nodes.insert(node.id.as_str(), &node.content).is_some() {
            return Err("CANVAS_INVALID_BOARD: Duplicate node identity.".into());
        }
        match &node.content {
            NodeContent::File { path } => {
                if scope == GLOBAL_SCOPE {
                    return Err(
                        "CANVAS_INVALID_BOARD: A global board cannot contain project files.".into(),
                    );
                }
                validate_file_path(path)?;
            }
            NodeContent::Note {
                source: Some(source),
                ..
            } if !valid_identity(&source.session_key)
                || !valid_identity(&source.message_id)
                || source
                    .turn_id
                    .as_deref()
                    .is_some_and(|id| !valid_identity(id)) =>
            {
                return Err("CANVAS_INVALID_BOARD: Invalid note source.".into());
            }
            NodeContent::Note { .. } => {}
        }
    }
    let mut edge_ids = HashSet::new();
    let mut pairs = HashSet::new();
    for edge in &board.edges {
        if !valid_identity(&edge.id)
            || !edge_ids.insert(edge.id.as_str())
            || !pairs.insert((edge.source.as_str(), edge.target.as_str()))
            || !matches!(
                nodes.get(edge.source.as_str()),
                Some(NodeContent::File { .. })
            )
            || !matches!(
                nodes.get(edge.target.as_str()),
                Some(NodeContent::Note { .. })
            )
        {
            return Err(
                "CANVAS_INVALID_BOARD: Each edge must uniquely connect a file to a note.".into(),
            );
        }
    }
    Ok(())
}

fn storage_path(app: &AppHandle) -> Result<PathBuf, String> {
    let app_data = app
        .path()
        .app_data_dir()
        .map_err(|error| format!("CANVAS_STORAGE: {error}"))?;
    Ok(app_data.join("canvas").join("canvas-store.sqlite3"))
}

async fn run_storage_io<T: Send + 'static>(
    operation: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(operation)
        .await
        .map_err(|error| format!("CANVAS_STORAGE: {error}"))?
}

#[tauri::command]
pub(crate) async fn load_canvas_board(
    app: AppHandle,
    scope: String,
) -> Result<Option<StoredCanvasBoard>, String> {
    let path = storage_path(&app)?;
    run_storage_io(move || CanvasStore::open(&path)?.load(&scope)).await
}

#[tauri::command]
pub(crate) async fn save_canvas_board(
    app: AppHandle,
    scope: String,
    expected_revision: i64,
    board: Value,
) -> Result<i64, String> {
    let path = storage_path(&app)?;
    run_storage_io(move || CanvasStore::open(&path)?.save(&scope, expected_revision, board)).await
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

    #[test]
    fn rejects_malformed_graphs_without_overwriting_current_board() {
        let temp = tempfile::tempdir().unwrap();
        let scope = temp.path().to_str().unwrap();
        let mut store = CanvasStore::open(&temp.path().join("state.sqlite3")).unwrap();
        let valid = board(vec![note("n1")], vec![]);
        assert_eq!(store.save(scope, 0, valid.clone()).unwrap(), 1);
        let duplicate_node = board(vec![note("n1"), note("n1")], vec![]);
        let dangling_edge = board(
            vec![file("f1", "docs/spec.md")],
            vec![json!({"id": "e1", "source": "f1", "target": "n1"})],
        );
        let reverse_edge = board(
            vec![file("f1", "docs/spec.md"), note("n1")],
            vec![json!({"id": "e1", "source": "n1", "target": "f1"})],
        );
        let duplicate_edge = board(
            vec![file("f1", "docs/spec.md"), note("n1")],
            vec![
                json!({"id": "e1", "source": "f1", "target": "n1"}),
                json!({"id": "e2", "source": "f1", "target": "n1"}),
            ],
        );
        let invalid_path = board(vec![file("f1", "../spec.md")], vec![]);
        let mut unknown_version = valid.clone();
        unknown_version["schemaVersion"] = json!(2);
        for bad_board in [
            duplicate_node,
            dangling_edge,
            reverse_edge,
            duplicate_edge,
            invalid_path,
            unknown_version,
        ] {
            assert!(store.save(scope, 1, bad_board).is_err());
        }
        assert!(store
            .save(GLOBAL_SCOPE, 0, board(vec![file("f1", "spec.md")], vec![]))
            .is_err());
        assert!(store.load("relative/project").is_err());
        let saved = store.load(scope).unwrap().unwrap();
        assert_eq!(saved.revision, 1);
        assert_eq!(saved.board, valid);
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
}
