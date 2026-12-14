//! System tray functionality for Miden Wallet
//!
//! Provides a system tray icon with menu for quick access:
//! - Show/hide the main window
//! - Lock the wallet
//! - Quit the application

use log::info;
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    Manager,
};

pub const TRAY_ID: &str = "bread-tray";

pub fn format_tray_badge(unread_count: u32) -> String {
    if unread_count == 0 {
        String::new()
    } else if unread_count > 99 {
        "99+".to_string()
    } else {
        unread_count.to_string()
    }
}

pub fn update_tray_badge(app: &tauri::AppHandle, unread_count: u32) {
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let tooltip = if unread_count == 0 {
            "Bread".to_string()
        } else if unread_count == 1 {
            "Bread (1 unread alert)".to_string()
        } else {
            format!("Bread ({} unread alerts)", unread_count)
        };
        let _ = tray.set_tooltip(Some(&tooltip));
        #[cfg(target_os = "macos")]
        {
            let badge = format_tray_badge(unread_count);
            let title_opt = if badge.is_empty() {
                None
            } else {
                Some(badge.as_str())
            };
            let _ = tray.set_title(title_opt);
        }
    }
}

/// Setup the system tray icon and menu
pub fn setup_tray(app: &tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    info!("Setting up system tray");

    // Create menu items
    let show = MenuItem::with_id(app, "show", "Show Bread", true, None::<&str>)?;
    let hide = MenuItem::with_id(app, "hide", "Hide", true, None::<&str>)?;
    let separator = MenuItem::with_id(app, "sep1", "---", false, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Bread", true, None::<&str>)?;

    // Build the menu
    let menu = Menu::with_items(app, &[&show, &hide, &separator, &quit])?;

    // Build the tray icon
    let _tray = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .tooltip("Bread")
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            info!("Tray menu event: {:?}", event.id.as_ref());

            match event.id.as_ref() {
                "show" => {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.show();
                        let _ = window.unminimize();
                        let _ = window.set_focus();
                    }
                }
                "hide" => {
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = window.hide();
                    }
                }
                "quit" => {
                    info!("Quit requested from tray menu");
                    app.exit(0);
                }
                _ => {}
            }
        })
        .on_tray_icon_event(|tray, event| {
            // Double-click on tray icon shows the window
            if let tauri::tray::TrayIconEvent::DoubleClick { .. } = event {
                let app = tray.app_handle();
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
        })
        .build(app)?;

    info!("System tray setup complete");
    Ok(())
}
