//! Temporary work is never persisted. Keep only a live count for the native
//! window-close and app-quit paths. A background/tray hide is not an exit.
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

#[derive(Default)]
pub struct TemporaryDrafts(Mutex<Notice>);

#[derive(Default)]
struct Notice {
    count: u32,
    english: bool,
    showing: bool,
    confirmed: Option<u64>,
    revision: u64,
}

impl Notice {
    fn begin(&mut self) -> Option<(u64, u32, bool)> {
        if self.count == 0 || self.confirmed == Some(self.revision) {
            return None;
        }
        if self.showing {
            return Some((self.revision, 0, self.english));
        }
        self.showing = true;
        Some((self.revision, self.count, self.english))
    }

    fn settle(&mut self, revision: u64, yes: bool) -> bool {
        self.showing = false;
        if yes && (revision == self.revision || self.count == 0) {
            self.confirmed = Some(self.revision);
            return true;
        }
        false
    }
}

#[tauri::command]
pub fn set_temporary_collaboration_drafts(
    state: State<'_, TemporaryDrafts>,
    count: u32,
    english: bool,
) {
    if let Ok(mut pending) = state.0.lock() {
        pending.count = count;
        pending.english = english;
        pending.revision += 1;
        pending.confirmed = None;
    }
}

pub fn intercept(app: &AppHandle, quitting: &Arc<AtomicBool>, code: Option<i32>) -> bool {
    let state = app.state::<TemporaryDrafts>();
    let Some((revision, count, english)) = state.0.lock().ok().and_then(|mut n| n.begin()) else {
        return false;
    };
    if count == 0 {
        return true;
    }
    let (title, body, quit, stay) = if english {
        ("Quit MAIN?", format!("Temporary collaboration has {count} unapplied draft(s). Quitting discards these drafts. Changes already written to the project will remain."), "Discard and quit", "Cancel")
    } else {
        ("退出 MAIN？", format!("临时协作中还有 {count} 份草稿未写入项目。退出后这些草稿将无法找回，已写入项目的修改会保留。"), "放弃草稿并退出", "取消")
    };
    let handle = app.clone();
    let quitting = Arc::clone(quitting);
    app.dialog()
        .message(body)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            quit.into(),
            stay.into(),
        ))
        .show(move |yes| {
            let state = handle.state::<TemporaryDrafts>();
            let confirmed = state.0.lock().is_ok_and(|mut n| n.settle(revision, yes));
            quitting.store(confirmed, Ordering::SeqCst);
            if confirmed {
                handle.exit(code.unwrap_or(0));
            } else {
                super::remote_tray::restore(&handle);
            }
        });
    true
}

#[cfg(test)]
mod tests {
    use super::Notice;
    #[test]
    fn exit_requires_a_current_review_and_does_not_stack_dialogs() {
        let mut n = Notice::default();
        assert!(n.begin().is_none());
        n.count = 1;
        assert_eq!(n.begin(), Some((0, 1, false)));
        assert_eq!(n.begin(), Some((0, 0, false)));
        assert!(!n.settle(0, false));
        n.begin();
        n.count = 2;
        n.revision = 1;
        assert!(!n.settle(0, true));
        assert_eq!(n.begin(), Some((1, 2, false)));
        assert!(n.settle(1, true));
        assert!(n.begin().is_none());
    }
}
