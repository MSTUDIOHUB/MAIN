//! Keep the ordinary close path unless an enabled remote session requested
//! background operation and we have a registered way back to the window.
use super::*;
use std::sync::atomic::{AtomicBool, Ordering};

const TRAY_ID: &str = "main-tray";

pub(super) fn restore(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        if win.show().is_ok() && win.unminimize().is_ok() {
            let _ = win.set_focus();
            if let Some(tray) = app.tray_by_id(TRAY_ID) {
                let _ = tray.set_visible(false);
            }
        }
    }
}

fn prepare_tray(app: &AppHandle, quitting: &Arc<AtomicBool>) -> bool {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        return tray.set_visible(true).is_ok();
    }
    build_tray(app, Arc::clone(quitting)).is_ok() && app.tray_by_id(TRAY_ID).is_some()
}

fn build_tray(app: &AppHandle, quitting: Arc<AtomicBool>) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
    let show = MenuItem::with_id(app, "tray_show_main", "显示 MAIN", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "tray_quit_main", "退出 MAIN", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show, &quit])?;
    TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .icon(tauri::include_image!("./icons/32x32.png"))
        .tooltip("MAIN")
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "tray_show_main" => restore(app),
            "tray_quit_main" => {
                quitting.store(true, Ordering::SeqCst);
                if let Some(rc) = app.try_state::<remote_control::RemoteControlManager>() {
                    rc.shutdown();
                }
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            ) {
                restore(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

fn intercept_close(
    quitting: bool,
    requested: impl FnOnce() -> bool,
    prepare: impl FnOnce() -> bool,
    hide: impl FnOnce() -> bool,
) -> bool {
    !quitting && requested() && prepare() && hide()
}

pub(super) fn hide_on_close(window: &tauri::Window, quitting: &Arc<AtomicBool>) -> bool {
    let app = window.app_handle();
    intercept_close(
        quitting.load(Ordering::SeqCst),
        || {
            app.try_state::<remote_control::RemoteControlManager>()
                .is_some_and(|rc| rc.should_minimize_to_tray())
        },
        || prepare_tray(app, quitting),
        || {
            // Linux shells can register an indicator even without a visible
            // tray host. Keep their task switcher available as a fallback.
            #[cfg(target_os = "linux")]
            {
                window.minimize().is_ok()
            }
            #[cfg(not(target_os = "linux"))]
            {
                window.hide().is_ok()
            }
        },
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordinary_close_and_explicit_quit_do_not_create_a_tray() {
        assert!(!intercept_close(false, || false, || panic!(), || panic!()));
        assert!(!intercept_close(
            true,
            || panic!(),
            || panic!(),
            || panic!()
        ));
    }

    #[test]
    fn only_prevent_close_after_both_registration_and_hiding_succeed() {
        assert!(!intercept_close(false, || true, || false, || panic!()));
        assert!(!intercept_close(false, || true, || true, || false));
        assert!(intercept_close(false, || true, || true, || true));
    }
}
