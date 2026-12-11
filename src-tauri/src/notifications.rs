use crate::ipc_guard::ensure_wallet_webview;
use crate::tray::update_tray_badge;
use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicUsize, Ordering};
use tauri::{Emitter, Manager};

const FALLBACK_ROUTE: &str = "/alerts";
const MAX_ROUTE_LEN: usize = 512;
const MAX_TITLE_CHARS: usize = 120;
const MAX_BODY_CHARS: usize = 240;
const MAX_ACTIVE_NOTIFICATION_WAITERS: usize = 16;

static ACTIVE_WAITERS: AtomicUsize = AtomicUsize::new(0);

struct WaiterGuard;

impl WaiterGuard {
    fn try_acquire() -> Option<Self> {
        let mut current = ACTIVE_WAITERS.load(Ordering::Relaxed);
        while current < MAX_ACTIVE_NOTIFICATION_WAITERS {
            match ACTIVE_WAITERS.compare_exchange_weak(
                current,
                current + 1,
                Ordering::AcqRel,
                Ordering::Relaxed,
            ) {
                Ok(_) => return Some(Self),
                Err(actual) => current = actual,
            }
        }
        None
    }
}

impl Drop for WaiterGuard {
    fn drop(&mut self) {
        ACTIVE_WAITERS.fetch_sub(1, Ordering::AcqRel);
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopNotificationPayload {
    pub notification_id: Option<u32>,
    pub title: String,
    pub body: String,
    pub route: Option<String>,
    pub primary_route: Option<String>,
    pub primary_label: Option<String>,
    pub alert_id: Option<String>,
    pub rule_id: Option<String>,
    pub category: Option<String>,
    pub severity: Option<String>,
    pub silent: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopNavigateEvent {
    pub route: String,
    pub alert_id: Option<String>,
    pub rule_id: Option<String>,
    pub category: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopSnoozeEvent {
    pub alert_id: Option<String>,
    pub rule_id: Option<String>,
    pub category: Option<String>,
}

pub fn truncate_utf8(input: &str, max_chars: usize) -> String {
    let trimmed = input.trim();
    if trimmed.chars().count() <= max_chars {
        return trimmed.to_string();
    }
    if max_chars <= 1 {
        return trimmed.chars().take(max_chars).collect();
    }
    let mut out: String = trimmed.chars().take(max_chars - 1).collect();
    out.push('…');
    out
}

fn is_safe_segment(seg: &str, max_len: usize, allow_dot: bool, allow_colon: bool) -> bool {
    !seg.is_empty()
        && seg.len() <= max_len
        && seg.chars().all(|c| {
            c.is_ascii_alphanumeric()
                || c == '-'
                || c == '_'
                || (allow_dot && c == '.')
                || (allow_colon && c == ':')
        })
}

fn is_allowed_path(path: &str) -> bool {
    match path {
        "/me"
        | "/receive"
        | "/settings"
        | "/settings/notifications"
        | "/markets"
        | "/markets/spot"
        | "/markets/perps"
        | "/markets/predictions"
        | "/alerts"
        | "/history"
        | "/swap"
        | "/perps"
        | "/predictions" => true,
        _ => {
            if let Some(seg) = path.strip_prefix("/receive/near-intents/") {
                is_safe_segment(seg, 80, true, false)
            } else if let Some(seg) = path.strip_prefix("/history-details/") {
                is_safe_segment(seg, 96, true, true)
            } else if let Some(seg) = path.strip_prefix("/token-detail/") {
                is_safe_segment(seg, 80, true, false)
            } else if let Some(seg) = path.strip_prefix("/perps/market/") {
                is_safe_segment(seg, 32, false, false)
            } else if let Some(seg) = path.strip_prefix("/perps/position/") {
                is_safe_segment(seg, 32, false, false)
            } else if let Some(seg) = path.strip_prefix("/predictions/event/") {
                is_prediction_id(seg)
            } else if let Some(seg) = path.strip_prefix("/predictions/position/") {
                is_prediction_id(seg)
            } else {
                false
            }
        }
    }
}

fn is_prediction_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 10
        && value.bytes().all(|byte| byte.is_ascii_digit())
        && (value == "0" || !value.starts_with('0'))
}

fn is_allowed_query_param(path: &str, key: &str, value: &str) -> bool {
    let alert_id = is_safe_segment(value, 80, false, false);
    if path == "/alerts" {
        return (key == "tab" && matches!(value, "inbox" | "rules" | "settings"))
            || (key == "filter" && matches!(value, "all" | "urgent" | "prices" | "perps" | "predictions" | "wallet"));
    }
    if path == "/history" {
        return (key == "filter" && value == "pending") || (key == "view" && value == "list") || (key == "alertId" && alert_id);
    }
    if path.starts_with("/token-detail/") {
        return (key == "action" && value == "trade") || (key == "alertId" && alert_id);
    }
    if path == "/swap" {
        return (key == "to" && is_safe_segment(value, 80, true, false)) || (key == "alertId" && alert_id);
    }
    if path.starts_with("/perps/market/") {
        return (key == "action" && value == "trade") || (key == "side" && matches!(value, "long" | "short")) || (key == "alertId" && alert_id);
    }
    if path.starts_with("/perps/position/") {
        return (key == "action" && matches!(value, "add-margin" | "close" | "tpsl")) || (key == "alertId" && alert_id);
    }
    if path.starts_with("/predictions/event/") {
        return (key == "action" && value == "trade") || (key == "side" && matches!(value, "0" | "1")) || (key == "alertId" && alert_id);
    }
    path.starts_with("/predictions/position/") && key == "alertId" && alert_id
}

pub fn sanitize_desktop_route(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_ROUTE_LEN
        || !trimmed.starts_with('/')
        || trimmed.starts_with("//")
        || trimmed.contains('\\')
        || trimmed.contains("..")
        || trimmed.contains('%')
        || trimmed.contains('#')
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return FALLBACK_ROUTE.to_string();
    }

    let (path, query) = match trimmed.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (trimmed, None),
    };

    if !is_allowed_path(path) {
        return FALLBACK_ROUTE.to_string();
    }

    let Some(query_str) = query.filter(|q| !q.is_empty()) else {
        return path.to_string();
    };

    let mut seen = std::collections::HashSet::new();
    let safe_params: Vec<String> = query_str
        .split('&')
        .filter_map(|pair| {
            let (k, v) = pair.split_once('=')?;
            if v.is_empty() || seen.contains(k) || !is_allowed_query_param(path, k, v) {
                return None;
            }
            seen.insert(k);
            Some(format!("{k}={v}"))
        })
        .collect();

    if safe_params.is_empty() {
        path.to_string()
    } else {
        format!("{path}?{}", safe_params.join("&"))
    }
}

pub fn reveal_main_window(app: &tauri::AppHandle) -> Result<(), String> {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        Ok(())
    } else {
        Err("Main window not found".to_string())
    }
}

fn handle_notification_action(
    app: &tauri::AppHandle,
    action: &str,
    default_route: String,
    primary_route: String,
    primary_label: &str,
    alert_id: Option<String>,
    rule_id: Option<String>,
    category: Option<String>,
) {
    if action == "__closed" {
        return;
    }
    if action == "snooze24h" || action == "Snooze 24h" {
        let _ = app.emit_to(
            "main",
            "alerts:snooze",
            DesktopSnoozeEvent {
                alert_id,
                rule_id,
                category,
            },
        );
        return;
    }
    let route = if action == "open" || action == primary_label {
        primary_route
    } else {
        default_route
    };
    let _ = reveal_main_window(app);
    let _ = app.emit_to(
        "main",
        "alerts:navigate",
        DesktopNavigateEvent {
            route,
            alert_id,
            rule_id,
            category,
        },
    );
}

#[cfg(target_os = "macos")]
fn ensure_macos_app_id() {
    use std::sync::OnceLock;
    static MACOS_APP_INIT: OnceLock<()> = OnceLock::new();
    MACOS_APP_INIT.get_or_init(|| {
        let _ = notify_rust::set_application("com.miden.wallet");
    });
}

#[cfg(target_os = "windows")]
fn windows_notification(
    title: &str,
    body: &str,
    primary_label: Option<&str>,
) -> notify_rust::Notification {
    let mut notification = notify_rust::Notification::new();
    notification.appname("Bread").summary(title).body(body);
    if let Some(label) = primary_label {
        notification
            .action("open", label)
            .action("snooze24h", "Snooze 24h");
    }
    notification
}

#[cfg(target_os = "windows")]
fn windows_alert_action(response: &notify_rust::NotificationResponse) -> Option<&str> {
    use notify_rust::NotificationResponse;
    match response {
        NotificationResponse::Default => Some("default"),
        NotificationResponse::Action(action) => Some(action),
        NotificationResponse::Closed(_) | NotificationResponse::Reply(_) => None,
    }
}

#[tauri::command]
pub fn alerts_show_notification(
    webview: tauri::Webview,
    app: tauri::AppHandle,
    payload: DesktopNotificationPayload,
) -> Result<(), String> {
    ensure_wallet_webview(&webview)?;
    if payload.silent.unwrap_or(false) {
        return Ok(());
    }

    let title = truncate_utf8(&payload.title, MAX_TITLE_CHARS);
    let body = truncate_utf8(&payload.body, MAX_BODY_CHARS);
    let default_route = sanitize_desktop_route(payload.route.as_deref().unwrap_or(FALLBACK_ROUTE));
    let primary_route = payload
        .primary_route
        .as_deref()
        .map(sanitize_desktop_route)
        .unwrap_or_else(|| default_route.clone());
    let primary_label = truncate_utf8(
        payload.primary_label.as_deref().unwrap_or("Open"),
        32,
    );
    let alert_id = payload.alert_id;
    let rule_id = payload.rule_id;
    let category = payload.category;
    let _notification_id = payload.notification_id;
    let _severity = payload.severity;

    #[cfg(target_os = "macos")]
    {
        ensure_macos_app_id();
        let app_handle = app.clone();
        if let Some(guard) = WaiterGuard::try_acquire() {
            std::thread::spawn(move || {
                let _guard = guard;
                let mut notification = notify_rust::Notification::new();
                notification
                    .summary(&title)
                    .body(&body)
                    .action("open", &primary_label)
                    .action("snooze24h", "Snooze 24h");
                if let Ok(handle) = notification.show() {
                    handle.wait_for_action(|action| {
                        handle_notification_action(
                            &app_handle,
                            action,
                            default_route,
                            primary_route,
                            &primary_label,
                            alert_id,
                            rule_id,
                            category,
                        );
                    });
                }
            });
        } else {
            let mut notification = notify_rust::Notification::new();
            notification.summary(&title).body(&body);
            let _ = notification.show();
        }
        return Ok(());
    }

    #[cfg(all(unix, not(any(target_os = "macos", target_os = "android", target_os = "ios"))))]
    {
        let app_handle = app.clone();
        let severity = _severity.clone();
        let notification_id = _notification_id;
        if let Some(guard) = WaiterGuard::try_acquire() {
            tauri::async_runtime::spawn_blocking(move || {
                let _guard = guard;
                let mut notification = notify_rust::Notification::new();
                notification
                    .appname("Bread")
                    .summary(&title)
                    .body(&body)
                    .timeout(notify_rust::Timeout::Milliseconds(300_000))
                    .action("default", &primary_label)
                    .action("open", &primary_label)
                    .action("snooze24h", "Snooze 24h");
                if let Some(id) = notification_id {
                    notification.id(id);
                }
                if severity.as_deref() == Some("urgent") {
                    notification.urgency(notify_rust::Urgency::Critical);
                } else {
                    notification.urgency(notify_rust::Urgency::Normal);
                }
                if let Ok(handle) = notification.show() {
                    handle.wait_for_action(|action| {
                        handle_notification_action(
                            &app_handle,
                            action,
                            default_route,
                            primary_route,
                            &primary_label,
                            alert_id,
                            rule_id,
                            category,
                        );
                    });
                }
            });
        } else {
            let mut notification = notify_rust::Notification::new();
            notification.appname("Bread").summary(&title).body(&body);
            let _ = notification.show();
        }
        return Ok(());
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(guard) = WaiterGuard::try_acquire() {
            tauri::async_runtime::spawn_blocking(move || {
                let _guard = guard;
                let result = windows_notification(&title, &body, Some(&primary_label))
                    .show()
                    .and_then(|handle| {
                        handle.wait_for_response(|response: &notify_rust::NotificationResponse| {
                            if let Some(action) = windows_alert_action(response) {
                                handle_notification_action(
                                    &app,
                                    action,
                                    default_route,
                                    primary_route,
                                    "", // Windows reports registered identifiers.
                                    alert_id,
                                    rule_id,
                                    category,
                                );
                            }
                        })
                    });
                if let Err(err) = result {
                    log::warn!("Windows notification dispatch failed: {}", err);
                }
            });
        } else if let Err(err) = windows_notification(&title, &body, None).show() {
            log::warn!("Windows notification dispatch failed: {}", err);
        }
        return Ok(());
    }

    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = (&app, &title, &body, &default_route, &primary_route, &primary_label, &alert_id, &rule_id, &category);
        Ok(())
    }
}

#[tauri::command]
pub fn alerts_set_badge(
    webview: tauri::Webview,
    app: tauri::AppHandle,
    count: u32,
) -> Result<(), String> {
    ensure_wallet_webview(&webview)?;
    update_tray_badge(&app, count);
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    if let Some(window) = app.get_webview_window("main") {
        let badge = if count == 0 { None } else { Some(i64::from(count.min(999))) };
        let _ = window.set_badge_count(badge);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::{sanitize_desktop_route, truncate_utf8};

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_notifications_offer_open_and_snooze_when_a_waiter_is_available() {
        let notification = super::windows_notification("Margin alert", "Review your position", Some("Add Margin"));
        assert_eq!(
            notification.actions,
            ["open", "Add Margin", "snooze24h", "Snooze 24h"]
        );
        let fallback = super::windows_notification("Margin alert", "Review your position", None);
        assert!(fallback.actions.is_empty());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_alert_responses_keep_body_and_button_actions_distinct() {
        use notify_rust::{CloseReason, NotificationResponse};

        for (response, expected) in [
            (NotificationResponse::Default, Some("default")),
            (NotificationResponse::Action("open".into()), Some("open")),
            (NotificationResponse::Action("snooze24h".into()), Some("snooze24h")),
            (NotificationResponse::Closed(CloseReason::Dismissed), None),
        ] {
            assert_eq!(super::windows_alert_action(&response), expected);
        }
    }

    #[test]
    fn sanitize_desktop_route_permits_valid_routes_and_rejects_unsafe() {
        assert_eq!(sanitize_desktop_route("/alerts"), "/alerts");
        assert_eq!(sanitize_desktop_route("/markets"), "/markets");
        assert_eq!(sanitize_desktop_route("/settings"), "/settings");
        assert_eq!(
            sanitize_desktop_route("/alerts?tab=inbox&filter=prices"),
            "/alerts?tab=inbox&filter=prices"
        );
        assert_eq!(
            sanitize_desktop_route("/alerts?tab=inbox&filter=wallet"),
            "/alerts?tab=inbox&filter=wallet"
        );
        assert_eq!(
            sanitize_desktop_route("/token-detail/MIDEN?action=trade&alertId=a_1"),
            "/token-detail/MIDEN?action=trade&alertId=a_1"
        );
        assert_eq!(
            sanitize_desktop_route("/perps/position/BTC?action=add-margin&alertId=r4"),
            "/perps/position/BTC?action=add-margin&alertId=r4"
        );
        assert_eq!(
            sanitize_desktop_route("/predictions/event/42?action=trade&side=1"),
            "/predictions/event/42?action=trade&side=1"
        );
        assert_eq!(
            sanitize_desktop_route("/perps/position/ETH?action=close&evil=https://bad.test"),
            "/perps/position/ETH?action=close"
        );
        assert_eq!(
            sanitize_desktop_route("/perps/market/kPEPE?action=trade&side=long"),
            "/perps/market/kPEPE?action=trade&side=long"
        );
        assert_eq!(sanitize_desktop_route("/alerts?filter=unread"), "/alerts");
        assert_eq!(sanitize_desktop_route("/predictions/event/42?side=long"), "/predictions/event/42");
        assert_eq!(
            sanitize_desktop_route("/swap?to=0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd_extra"),
            "/swap?to=0x0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcd_extra"
        );
        assert_eq!(sanitize_desktop_route("/alerts?tab=inbox&tab=rules"), "/alerts?tab=inbox");

        for invalid in [
            "",
            "/",
            "/alerts foo",
            "https://evil.example",
            "//evil.example/perps",
            "/perps/position/../send",
            "/perps/position/%2e%2e",
            "/send?amount=100",
            "/reset-wallet",
            "/predictions/event/bad",
            "/predictions/position/bad",
            "/alerts#fragment",
            "/alerts\nnewline",
        ] {
            assert_eq!(sanitize_desktop_route(invalid), "/alerts", "for {invalid}");
        }
    }

    #[test]
    fn format_badge_text_caps_at_99_plus() {
        assert_eq!(crate::tray::format_tray_badge(0), "");
        assert_eq!(crate::tray::format_tray_badge(1), "1");
        assert_eq!(crate::tray::format_tray_badge(99), "99");
        assert_eq!(crate::tray::format_tray_badge(100), "99+");
    }

    #[test]
    fn truncate_utf8_respects_unicode_boundaries() {
        assert_eq!(truncate_utf8("  BTC Alert  ", 20), "BTC Alert");
        assert_eq!(truncate_utf8("🚀🔔🚀🔔", 3), "🚀🔔…");
        assert_eq!(truncate_utf8("abcdef", 4), "abc…");
    }

    fn handler_entries(source: &str) -> Vec<String> {
        let (_, rest) = source
            .split_once(".invoke_handler(tauri::generate_handler![")
            .expect("active Tauri handler registration");
        let (handlers, _) = rest
            .split_once("])")
            .expect("end of Tauri handler registration");
        let mut input = handlers.chars().peekable();
        let mut active = String::new();
        let mut block_depth = 0;
        while let Some(ch) = input.next() {
            match (ch, input.peek().copied(), block_depth) {
                ('/', Some('/'), 0) => {
                    for next in input.by_ref() {
                        if next == '\n' {
                            break;
                        }
                    }
                    active.push(' ');
                }
                ('/', Some('*'), _) => {
                    input.next();
                    block_depth += 1;
                    active.push(' ');
                }
                ('*', Some('/'), depth) if depth > 0 => {
                    input.next();
                    block_depth -= 1;
                }
                (_, _, 0) => active.push(ch),
                _ => {}
            }
        }
        active
            .split(',')
            .map(|entry| entry.split_whitespace().collect())
            .collect()
    }

    #[test]
    fn alerts_commands_are_wired_in_lib_and_acl_manifest() {
        let handlers = handler_entries(include_str!("lib.rs"));
        let generated_acl = include_str!(concat!(env!("OUT_DIR"), "/acl-manifests.json"));
        let acl: serde_json::Value =
            serde_json::from_str(generated_acl).expect("generated Tauri ACL");
        let commands =
            &acl["__app-acl__"]["permissions"]["allow-wallet-window-commands"]["commands"];
        let allowed = commands["allow"]
            .as_array()
            .expect("wallet-window command allow list");
        let denied = commands["deny"]
            .as_array()
            .expect("wallet-window command deny list");

        for cmd in ["alerts_show_notification", "alerts_set_badge"] {
            assert!(
                handlers.contains(&format!("notifications::{cmd}")),
                "{cmd} missing from active generate_handler! entries"
            );
            assert!(
                allowed.iter().any(|value| value == cmd),
                "{cmd} missing from wallet-window allow list"
            );
            assert!(
                !denied.iter().any(|value| value == cmd),
                "{cmd} is denied for the wallet window"
            );
        }
        for removed in ["alerts_get_permission", "alerts_request_permission"] {
            assert!(
                !handlers
                    .iter()
                    .any(|entry| entry.rsplit("::").next() == Some(removed)),
                "{removed} must not be wired in generate_handler!"
            );
            assert!(
                !allowed.iter().any(|value| value == removed),
                "{removed} must not be allowed"
            );
        }
    }
}
