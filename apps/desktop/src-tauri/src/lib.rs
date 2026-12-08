//! HUSK menu-bar app: a tray icon, a window with the shared UI, and the
//! connection to a HUSK server. The web view calls the server through the
//! `api` command, which adds the API key, so the key never reaches it.

mod collector;
mod local;
mod settings;

use std::path::PathBuf;
use std::sync::Mutex;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use settings::{Mode, Stored};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};

struct AppState {
    home: PathBuf,
    stored: Mutex<Option<Stored>>,
    client: reqwest::Client,
}

#[derive(Serialize)]
struct SettingsView {
    configured: bool,
    mode: Option<Mode>,
    url: Option<String>,
}

impl SettingsView {
    fn of(stored: Option<&Stored>) -> Self {
        Self {
            configured: stored.is_some(),
            mode: stored.map(|s| s.mode),
            url: stored.map(|s| s.url.clone()),
        }
    }
}

#[derive(Serialize)]
struct ApiResponse {
    status: u16,
    body: String,
}

#[derive(Deserialize)]
struct KeyInfo {
    #[serde(default)]
    scopes: Vec<String>,
}

/// What the app needs a key to allow: reading for its own window, sending
/// for the collector it runs.
const REQUIRED_SCOPES: [(&str, &str); 2] =
    [("app", "Read your data"), ("ingest", "Send telemetry")];

fn lock(state: &AppState) -> std::sync::MutexGuard<'_, Option<Stored>> {
    state.stored.lock().unwrap_or_else(|e| e.into_inner())
}

#[tauri::command]
fn get_settings(state: State<'_, AppState>) -> SettingsView {
    SettingsView::of(lock(&state).as_ref())
}

#[tauri::command]
async fn connect(
    state: State<'_, AppState>,
    url: String,
    api_key: String,
) -> Result<SettingsView, String> {
    let url = url.trim().trim_end_matches('/').to_string();
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        return Err("The server URL must start with https:// or http://".into());
    }
    let res = state
        .client
        .get(format!("{url}/api/keys/me"))
        .bearer_auth(&api_key)
        .send()
        .await
        .map_err(|e| format!("Could not reach {url}: {e}"))?;
    if !res.status().is_success() {
        return Err(format!(
            "The server rejected the key ({}).",
            res.status().as_u16()
        ));
    }
    let info: KeyInfo = res
        .json()
        .await
        .map_err(|_| "The server's answer doesn't look like HUSK.".to_string())?;
    let missing: Vec<&str> = REQUIRED_SCOPES
        .iter()
        .filter(|(scope, _)| !info.scopes.iter().any(|s| s == scope))
        .map(|(_, label)| *label)
        .collect();
    if !missing.is_empty() {
        return Err(format!(
            "This key can't do everything the app needs. Create one that also allows: {}.",
            missing.join(", ")
        ));
    }

    let stored = Stored {
        mode: Mode::Remote,
        url,
        api_key,
    };
    settings::save(&state.home, &stored).map_err(|e| format!("Could not save settings: {e:#}"))?;
    let view = SettingsView::of(Some(&stored));
    *lock(&state) = Some(stored);
    Ok(view)
}

/// Install the server on this Mac, connect to it with a key it creates, and
/// start the collector. Sends "setup-progress" events while it works.
#[tauri::command]
async fn setup_local(app: AppHandle, state: State<'_, AppState>) -> Result<SettingsView, String> {
    let api_key = local::setup(&state.client, &state.home, |step| {
        let _ = app.emit("setup-progress", step);
    })
    .await
    .map_err(|e| format!("{e:#}"))?;
    let stored = Stored {
        mode: Mode::Local,
        url: local::url(),
        api_key,
    };
    settings::save(&state.home, &stored).map_err(|e| format!("Could not save settings: {e:#}"))?;
    let home = state.home.clone();
    blocking(move || collector::install(&home)).await?;
    let view = SettingsView::of(Some(&stored));
    *lock(&state) = Some(stored);
    Ok(view)
}

/// Forget the server and stop the collector, which would otherwise keep
/// shipping to it.
#[tauri::command]
fn disconnect(state: State<'_, AppState>) -> Result<SettingsView, String> {
    collector::uninstall().map_err(|e| format!("Could not stop the collector: {e:#}"))?;
    settings::forget(&state.home).map_err(|e| format!("{e:#}"))?;
    *lock(&state) = None;
    Ok(SettingsView::of(None))
}

/// A request to the connected server on behalf of the web view. Only paths on
/// that server are allowed, so the key can't be sent anywhere else.
#[tauri::command]
async fn api(
    state: State<'_, AppState>,
    method: String,
    path: String,
    body: Option<String>,
) -> Result<ApiResponse, String> {
    let Some(stored) = lock(&state).clone() else {
        return Err("Not connected to a server.".into());
    };
    if !path.starts_with('/') || path.starts_with("//") {
        return Err("API paths must start with a single /".into());
    }
    let method = match method.to_ascii_uppercase().as_str() {
        "GET" => reqwest::Method::GET,
        "POST" => reqwest::Method::POST,
        "PUT" => reqwest::Method::PUT,
        "PATCH" => reqwest::Method::PATCH,
        "DELETE" => reqwest::Method::DELETE,
        other => return Err(format!("Unsupported method {other}")),
    };
    let mut req = state
        .client
        .request(method, format!("{}{path}", stored.url))
        .bearer_auth(&stored.api_key);
    if let Some(body) = body {
        req = req.header("Content-Type", "application/json").body(body);
    }
    let res = req
        .send()
        .await
        .map_err(|e| format!("Request failed: {e}"))?;
    let status = res.status().as_u16();
    let body = res.text().await.unwrap_or_default();
    Ok(ApiResponse { status, body })
}

/// Run blocking work (file scans, launchctl) off the main thread.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> anyhow::Result<T> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| format!("{e:#}"))
}

#[tauri::command]
async fn collector_status(state: State<'_, AppState>) -> Result<collector::Status, String> {
    let home = state.home.clone();
    blocking(move || collector::status(&home)).await
}

#[tauri::command]
async fn collector_install(state: State<'_, AppState>) -> Result<collector::Status, String> {
    let home = state.home.clone();
    blocking(move || {
        collector::install(&home)?;
        collector::status(&home)
    })
    .await
}

#[tauri::command]
async fn collector_set_tool(
    state: State<'_, AppState>,
    name: String,
    enabled: bool,
) -> Result<collector::Status, String> {
    let home = state.home.clone();
    blocking(move || {
        collector::set_tool(&home, &name, enabled)?;
        collector::status(&home)
    })
    .await
}

#[derive(Serialize)]
struct ClaudeSettingsView {
    changes: Vec<String>,
    other_endpoint: Option<String>,
    short_retention: Option<i64>,
    path: PathBuf,
    backup: Option<PathBuf>,
}

/// The Claude Code settings changes for these answers; written when `apply`.
#[tauri::command]
async fn claude_settings(
    state: State<'_, AppState>,
    replace_endpoint: bool,
    keep_transcripts: bool,
    apply: bool,
) -> Result<ClaudeSettingsView, String> {
    let home = state.home.clone();
    blocking(move || {
        use husk_collector::claude_settings as cs;
        let choices = cs::Choices {
            replace_endpoint,
            keep_transcripts,
        };
        let plan = cs::plan_for_this_machine(&collector::installed_binary(&home), choices)?;
        let backup = if apply && !plan.changes.is_empty() {
            cs::apply(&plan)?
        } else {
            None
        };
        Ok(ClaudeSettingsView {
            changes: if apply { Vec::new() } else { plan.changes },
            other_endpoint: plan.other_endpoint,
            short_retention: plan.short_retention,
            path: plan.path,
            backup,
        })
    })
    .await
}

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.set_focus();
    }
}

pub fn run() {
    let home = settings::husk_home().expect("HOME is set");
    let stored = settings::load(&home).unwrap_or(None);
    let client = reqwest::Client::builder()
        .user_agent(concat!("husk-desktop/", env!("CARGO_PKG_VERSION")))
        .timeout(Duration::from_secs(30))
        .build()
        .expect("HTTP client");

    tauri::Builder::default()
        .manage(AppState {
            home,
            stored: Mutex::new(stored),
            client,
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            connect,
            disconnect,
            api,
            collector_status,
            collector_install,
            collector_set_tool,
            claude_settings,
            setup_local
        ])
        .setup(|app| {
            // A menu-bar app: no Dock icon; the window opens from the tray.
            #[cfg(target_os = "macos")]
            app.set_activation_policy(tauri::ActivationPolicy::Accessory);

            let open = MenuItem::with_id(app, "open", "Open HUSK", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "Quit HUSK", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            let mut tray = TrayIconBuilder::with_id("husk")
                .tooltip("HUSK")
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => show_main(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone()).icon_as_template(false);
            }
            tray.build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window keeps the app (and its tray icon) running.
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .run(tauri::generate_context!())
        .expect("running the HUSK app");
}
