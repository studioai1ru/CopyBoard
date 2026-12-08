use arboard::{Clipboard, ImageData};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine};
use chrono::Utc;
use clipboard_rs::{
    Clipboard as FileClipboard, ClipboardContext, ClipboardHandler, ClipboardWatcher,
    ClipboardWatcherContext, WatcherShutdown,
};
use image::{DynamicImage, ImageFormat, RgbaImage};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    borrow::Cow,
    collections::{hash_map::DefaultHasher, HashMap, HashSet},
    fs,
    hash::{Hash, Hasher},
    io::Cursor,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::Duration,
};
use tauri::{
    menu::{MenuBuilder, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Position, Runtime, Size, State,
    WebviewWindow, WindowEvent,
};
use tauri_plugin_autostart::ManagerExt as AutostartExt;
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};

mod window_geometry;
use window_geometry::{should_hide_on_tray_click, WindowGeometry};

#[cfg(test)]
mod image_edit_tests {
    use super::*;

    #[test]
    fn image_edit_original_survives_repeated_saves_and_disk_reload() {
        let root = std::env::temp_dir().join(format!("copyboard-image-edit-{}-{}", std::process::id(), Utc::now().timestamp_nanos_opt().unwrap()));
        let original = image_to_data_url(&ImageData { width: 2, height: 1, bytes: Cow::Owned(vec![255, 0, 0, 255, 0, 0, 255, 255]) }).unwrap();
        let edited = image_to_data_url(&ImageData { width: 1, height: 1, bytes: Cow::Owned(vec![0, 255, 0, 255]) }).unwrap();
        let mut item = json!({ "id": "image-edit-test", "type": "image", "content": original, "preview": "" });
        replace_history_image_content(&mut item, edited.clone()).unwrap();
        let serialized = serialize_history_item(&item, &root);
        assert_eq!(serialized["content"], "");
        let disk = root.join("history.json");
        save_json(&disk, &serialized).unwrap();
        let mut reloaded = load_json(&disk, json!({}));
        hydrate_history_item(&mut reloaded, &root);
        assert_eq!(reloaded["content"], edited);
        assert_eq!(reloaded["originalContent"], original);
        replace_history_image_content(&mut reloaded, original.clone()).unwrap();
        let serialized = serialize_history_item(&reloaded, &root);
        save_json(&disk, &serialized).unwrap();
        let mut restored = load_json(&disk, json!({}));
        hydrate_history_item(&mut restored, &root);
        assert_eq!(restored["content"], original);
        assert_eq!(restored["originalContent"], original);
        assert_eq!(data_url_to_image(restored["content"].as_str().unwrap()).unwrap().1, 2);
        fs::remove_file(root.join("image-edit-test.txt")).unwrap();
        fs::remove_file(disk).unwrap();
        fs::remove_dir(root).unwrap();
    }

    #[test]
    fn image_edit_rejects_non_images_without_changing_them() {
        let mut item = json!({ "id": "text", "type": "text", "content": "Keep this" });
        let before = item.clone();
        assert!(replace_history_image_content(&mut item, "data:image/png;base64,new".into()).is_err());
        assert_eq!(item, before);
        assert!(data_url_to_image("data:image/png;base64,broken").is_err());
    }

    #[test]
    fn history_limit_counts_distinct_entries_even_with_legacy_image_files() {
        let root = std::env::temp_dir().join(format!(
            "copyboard-history-limit-{}-{}",
            std::process::id(),
            Utc::now().timestamp_nanos_opt().unwrap()
        ));
        fs::create_dir(&root).unwrap();
        let image = "data:image/png;base64,fixture";
        fs::write(root.join("legacy-first.txt"), image).unwrap();
        fs::write(root.join("legacy-second.txt"), image).unwrap();
        let first = json!({ "id": "first", "type": "image", "content": "", "imageFile": "legacy-first" });
        let second = json!({ "id": "second", "type": "image", "content": "", "imageFile": "legacy-second" });
        let text = json!({ "id": "text", "type": "text", "content": "Keep the older distinct record" });
        let mut rows = vec![first, second, text.clone()];
        limit_unique_history(&mut rows, 2, &root);
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0]["id"], "first");
        assert_eq!(rows[0]["content"], "");
        assert_eq!(rows[0]["imageContentSha256"], history_content_digest(image.as_bytes()));
        assert_eq!(rows[1], text);

        fs::remove_file(root.join("legacy-first.txt")).unwrap();
        fs::remove_file(root.join("legacy-second.txt")).unwrap();
        let new = json!({ "id": "new", "type": "image", "content": image });
        rows.insert(0, new.clone());
        limit_unique_history(&mut rows, 2, &root);
        assert_eq!(rows, vec![new, text]);
        fs::remove_dir(root).unwrap();
    }
}

const APP_NAME: &str = "CopyBoard";
const HISTORY_FILE: &str = "clipboard-history.json";
const IMAGES_DIR: &str = "clipboard-images";
const SETTINGS_FILE: &str = "settings.json";
const FAVORITES_FILE: &str = "frequent-items.json";
const MAX_TEXT_CHARS: usize = 750_000;
const MAX_IMAGE_CHARS: usize = 40_000_000;
const MAIN_WINDOW_LABEL: &str = "main";
const QUICK_ACCESS_LABEL: &str = "quick-access";
const QUICK_ACCESS_EDITOR_LABEL: &str = "quick-access-editor";
const QUICK_ACCESS_DEFAULT_WIDTH: u64 = 278;
const QUICK_ACCESS_DEFAULT_HEIGHT: u64 = 64;
const QUICK_ACCESS_HIT_AREA_HEIGHT: f64 = 20.0;
const QUICK_ACCESS_POSITION_SCALE: u64 = 1_000_000;
const QUICK_ACCESS_CURSOR_OFFSET: f64 = 12.0;
const DEFAULT_DRAWER_HOTKEY: &str = "Ctrl+Backquote";

struct ClipboardRuntime {
    last_capture_key: Arc<Mutex<String>>,
    watcher_shutdown: Mutex<Option<WatcherShutdown>>,
}

impl Default for ClipboardRuntime {
    fn default() -> Self {
        Self {
            last_capture_key: Arc::new(Mutex::new(String::new())),
            watcher_shutdown: Mutex::new(None),
        }
    }
}

struct RuntimeState {
    data_dir: PathBuf,
    settings: Mutex<Value>,
    history_io: Mutex<()>,
    favorites_io: Mutex<()>,
    clipboard: ClipboardRuntime,
    quitting: AtomicBool,
    initial_hidden: AtomicBool,
    main_window_geometry: Mutex<WindowGeometry>,
    quick_access_animation: Arc<AtomicU64>,
    quick_access_width: AtomicU64,
    quick_access_height: AtomicU64,
    quick_access_position: AtomicU64,
    quick_access_open: AtomicBool,
    quick_access_ready: AtomicBool,
    quick_access_enabled: AtomicBool,
    quick_access_edge_visible: AtomicBool,
    quick_access_at_cursor: AtomicBool,
    quick_access_cursor_x: AtomicI64,
    quick_access_cursor_y: AtomicI64,
    quick_access_editor_item: Mutex<Option<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HotkeysInput {
    quick_access: Option<String>,
    drawer: Option<String>,
    clear_all: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct HotkeysSnapshot {
    quick_access: String,
    drawer: String,
    clear_all: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct AutoStartSnapshot {
    open_at_login: bool,
    open_as_hidden: bool,
    was_opened_at_login: bool,
    was_opened_as_hidden: bool,
}

#[derive(Clone, Serialize)]
struct ClipboardCapture {
    #[serde(rename = "type")]
    kind: String,
    content: String,
    timestamp: String,
}

fn defaults() -> Value {
    json!({
        "language": "ru",
        "startMinimized": false,
        "closeBehavior": "minimize",
        "autoStart": true,
        "showTrayNotifications": true,
        "quickAccessEnabled": true,
        "showQuickAccessEdge": true,
        "quickAccessPosition": 0.5,
        "quickAccessHotkey": "Ctrl+Shift+V",
        "drawerHotkey": DEFAULT_DRAWER_HOTKEY,
        "clearAllHotkey": "Ctrl+Shift+Delete",
        "viewMode": "grid",
        "theme": "system",
        "maxItems": 100,
        "autoDelete": "never"
    })
}

fn merge_settings(base: &mut Value, partial: Value) {
    let Some(target) = base.as_object_mut() else {
        *base = defaults();
        return merge_settings(base, partial);
    };
    if let Some(update) = partial.as_object() {
        for (key, value) in update {
            if key != "monitorClipboard" && key != "saveOnClose" {
                target.insert(key.clone(), value.clone());
            }
        }
    }
    target.remove("monitorClipboard");
    target.remove("saveOnClose");
}

fn load_json(path: &Path, fallback: Value) -> Value {
    fs::read_to_string(path)
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or(fallback)
}

fn save_json(path: &Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let raw = serde_json::to_string_pretty(value).map_err(|error| error.to_string())?;
    fs::write(path, raw).map_err(|error| error.to_string())
}

fn settings_path(state: &RuntimeState) -> PathBuf {
    state.data_dir.join(SETTINGS_FILE)
}

fn history_path(state: &RuntimeState) -> PathBuf {
    state.data_dir.join(HISTORY_FILE)
}

fn images_dir(state: &RuntimeState) -> PathBuf {
    state.data_dir.join(IMAGES_DIR)
}

fn favorites_path(state: &RuntimeState) -> PathBuf {
    state.data_dir.join(FAVORITES_FILE)
}

fn setting_string(settings: &Value, key: &str, fallback: &str) -> String {
    settings
        .get(key)
        .and_then(Value::as_str)
        .unwrap_or(fallback)
        .to_string()
}

fn setting_bool(settings: &Value, key: &str, fallback: bool) -> bool {
    settings
        .get(key)
        .and_then(Value::as_bool)
        .unwrap_or(fallback)
}

fn setting_f64(settings: &Value, key: &str, fallback: f64) -> f64 {
    settings
        .get(key)
        .and_then(Value::as_f64)
        .unwrap_or(fallback)
}

fn quick_access_position_value(state: &RuntimeState) -> f64 {
    state.quick_access_position.load(Ordering::SeqCst) as f64 / QUICK_ACCESS_POSITION_SCALE as f64
}

fn store_quick_access_position(state: &RuntimeState, position: f64) {
    state.quick_access_position.store(
        (position.clamp(0.0, 1.0) * QUICK_ACCESS_POSITION_SCALE as f64).round() as u64,
        Ordering::SeqCst,
    );
}

fn store_quick_access_cursor(state: &RuntimeState, x: f64, y: f64) {
    state
        .quick_access_cursor_x
        .store(x.round() as i64, Ordering::SeqCst);
    state
        .quick_access_cursor_y
        .store(y.round() as i64, Ordering::SeqCst);
}

fn quick_access_cursor_anchor(state: &RuntimeState) -> (f64, f64) {
    (
        state.quick_access_cursor_x.load(Ordering::SeqCst) as f64,
        state.quick_access_cursor_y.load(Ordering::SeqCst) as f64,
    )
}

fn reset_quick_access_cursor_mode(state: &RuntimeState) {
    state.quick_access_at_cursor.store(false, Ordering::SeqCst);
}

fn restore_quick_access_edge_position<R: Runtime>(
    app: &AppHandle<R>,
    state: &RuntimeState,
) {
    reset_quick_access_cursor_mode(state);
    let Some(window) = app.get_webview_window(QUICK_ACCESS_LABEL) else {
        return;
    };
    if let Ok((x, _, closed_y, width, height)) = quick_access_geometry(&window, state) {
        let _ = window.set_size(Size::Physical(PhysicalSize::new(width, height)));
        let _ = window.set_position(Position::Physical(PhysicalPosition::new(x, closed_y)));
    }
}

fn load_settings_file(data_dir: &Path) -> Value {
    let mut settings = defaults();
    let stored = load_json(&data_dir.join(SETTINGS_FILE), json!({}));
    merge_settings(&mut settings, stored);
    settings
}

fn safe_image_name(raw: &str) -> String {
    if !raw.is_empty()
        && raw.len() <= 128
        && raw
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '-' | '_'))
    {
        return raw.to_string();
    }
    let mut hasher = DefaultHasher::new();
    raw.hash(&mut hasher);
    format!("image-{:x}", hasher.finish())
}

fn hydrate_history_item(item: &mut Value, image_root: &Path) {
    let Some(object) = item.as_object_mut() else {
        return;
    };
    if object.get("type").and_then(Value::as_str) != Some("image") {
        return;
    }
    if object
        .get("content")
        .and_then(Value::as_str)
        .is_some_and(|content| !content.is_empty())
    {
        return;
    }
    let Some(image_file) = object.get("imageFile").and_then(Value::as_str) else {
        return;
    };
    let image_path = image_root.join(format!("{}.txt", safe_image_name(image_file)));
    if let Ok(content) = fs::read_to_string(image_path) {
        object.insert("content".into(), Value::String(content));
    }
}

fn serialize_history_item(item: &Value, image_root: &Path) -> Value {
    let mut serialized = item.clone();
    let Some(object) = serialized.as_object_mut() else {
        return serialized;
    };
    let is_image = object.get("type").and_then(Value::as_str) == Some("image");
    let content = object
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .to_string();
    if !is_image || !content.starts_with("data:image/") {
        return serialized;
    }
    let id = object
        .get("id")
        .and_then(Value::as_str)
        .map(safe_image_name)
        .unwrap_or_else(|| safe_image_name(&content[..content.len().min(256)]));
    let _ = fs::create_dir_all(image_root);
    if fs::write(image_root.join(format!("{id}.txt")), &content).is_ok() {
        object.insert("content".into(), Value::String(String::new()));
        object.insert("imageFile".into(), Value::String(id));
        object.insert(
            "imageContentSha256".into(),
            Value::String(history_content_digest(content.as_bytes())),
        );
    }
    serialized
}

fn history_content_digest(content: &[u8]) -> String {
    format!("{:x}", Sha256::digest(content))
}

fn history_content_key(item: &mut Value, image_root: &Path) -> Option<String> {
    let content = item.get("content")?.as_str()?;
    if !content.is_empty() || item.get("type").and_then(Value::as_str) != Some("image") {
        return Some(history_content_digest(content.as_bytes()));
    }
    if let Some(digest) = item.get("imageContentSha256").and_then(Value::as_str) {
        return Some(digest.to_owned());
    }
    let file = item.get("imageFile")?.as_str()?;
    let content = fs::read(image_root.join(format!("{}.txt", safe_image_name(file)))).ok()?;
    let digest = history_content_digest(&content);
    item["imageContentSha256"] = Value::String(digest.clone());
    Some(digest)
}

fn limit_unique_history(items: &mut Vec<Value>, max_items: usize, image_root: &Path) {
    let mut seen = HashSet::new();
    let mut kept = 0;
    items.retain_mut(|item| {
        if kept == max_items {
            return false;
        }
        if history_content_key(item, image_root).is_some_and(|key| !seen.insert(key)) {
            return false;
        }
        kept += 1;
        true
    });
}

fn history_items_from_disk(state: &RuntimeState) -> Vec<Value> {
    match load_json(&history_path(state), json!([])) {
        Value::Array(items) => items,
        _ => Vec::new(),
    }
}

fn history_save_unlocked(state: &RuntimeState, items: &[Value]) -> Result<(), String> {
    let image_root = images_dir(state);
    let serialized = items
        .iter()
        .map(|item| serialize_history_item(item, &image_root))
        .collect::<Vec<_>>();
    save_json(&history_path(state), &Value::Array(serialized))
}

fn retention_window_ms(mode: &str) -> i64 {
    match mode {
        "5min" => 5 * 60 * 1_000,
        "15min" => 15 * 60 * 1_000,
        "30min" => 30 * 60 * 1_000,
        "1hour" => 60 * 60 * 1_000,
        "2hours" => 2 * 60 * 60 * 1_000,
        "6hours" => 6 * 60 * 60 * 1_000,
        "12hours" => 12 * 60 * 60 * 1_000,
        "1day" => 24 * 60 * 60 * 1_000,
        "3days" => 3 * 24 * 60 * 60 * 1_000,
        "7days" => 7 * 24 * 60 * 60 * 1_000,
        "30days" => 30 * 24 * 60 * 60 * 1_000,
        _ => 0,
    }
}

fn contains_word(haystack: &str, needle: &str) -> bool {
    haystack
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .any(|word| word == needle)
}

fn classify_text_payload(body: &str) -> &'static str {
    let sample: String = body.chars().take(4000).collect();
    let mut score = 0;

    if sample.contains("```") && sample.matches("```").count() >= 2 {
        score += 4;
    }

    let trimmed = sample.trim();
    if (trimmed.starts_with('{') || trimmed.starts_with('['))
        && (trimmed.ends_with('}') || trimmed.ends_with(']'))
    {
        score += 3;
    }

    if sample.contains("</") || sample.contains("<div") || sample.contains("<span") {
        score += 3;
    }

    if contains_word(&sample, "def")
        || contains_word(&sample, "fn")
        || contains_word(&sample, "func")
        || contains_word(&sample, "function")
        || contains_word(&sample, "class")
        || contains_word(&sample, "interface")
        || contains_word(&sample, "struct")
        || contains_word(&sample, "enum")
    {
        score += 2;
    }

    if contains_word(&sample, "import")
        || contains_word(&sample, "export")
        || sample.contains("require(")
        || contains_word(&sample, "include")
        || contains_word(&sample, "using")
        || contains_word(&sample, "package")
    {
        score += 2;
    }

    if contains_word(&sample, "const")
        || contains_word(&sample, "let")
        || contains_word(&sample, "var")
        || contains_word(&sample, "return")
        || contains_word(&sample, "async")
        || contains_word(&sample, "await")
    {
        score += 1;
    }

    if sample.contains("#include") || sample.contains("#define") {
        score += 2;
    }

    if sample.contains("=>") || sample.contains("::") || sample.contains("->") || sample.contains("...") {
        score += 1;
    }

    let brace_semi_count = sample
        .chars()
        .filter(|ch| matches!(ch, '{' | '}' | ';'))
        .count();
    if brace_semi_count >= 3
        && sample.lines().any(|line| {
            let line = line.trim_end();
            line.ends_with('{') || line.ends_with('}') || line.ends_with(';')
        })
    {
        score += 2;
    }

    if sample.lines().count() >= 3
        && sample
            .lines()
            .any(|line| line.starts_with("  ") || line.starts_with('\t'))
    {
        score += 1;
    }

    if sample.contains("console.")
        || sample.contains("print(")
        || sample.contains("printf(")
        || sample.contains("System.out")
        || sample.contains("fmt.")
    {
        score += 1;
    }

    let punct_count = sample
        .chars()
        .filter(|ch| matches!(ch, '{' | '}' | '(' | ')' | '[' | ']' | ';' | '=' | '<' | '>'))
        .count();
    let density = punct_count as f64 / sample.len().max(1) as f64;
    if density > 0.08 && sample.len() > 40 {
        score += 2;
    }

    if score >= 4 {
        "code"
    } else {
        "text"
    }
}

fn capture_preview(kind: &str, content: &str) -> String {
    if kind == "image" {
        return String::new();
    }

    let mut preview = content.chars().take(120).collect::<String>();
    if content.chars().count() > 120 {
        preview.push('…');
    }
    preview
}

fn persist_clipboard_capture<R: Runtime>(
    app: &AppHandle<R>,
    capture: &ClipboardCapture,
) -> Result<(), String> {
    let state = app.state::<RuntimeState>();
    let (max_items, retention_ms) = state
        .settings
        .lock()
        .map(|settings| {
            let max_items = settings
                .get("maxItems")
                .and_then(Value::as_u64)
                .unwrap_or(100)
                .clamp(1, 10_000) as usize;
            let auto_delete = setting_string(&settings, "autoDelete", "never");
            (max_items, retention_window_ms(&auto_delete))
        })
        .unwrap_or((100, 0));

    let cutoff = Utc::now().timestamp_millis() - retention_ms;
    let _history_guard = state.history_io.lock().ok();
    let mut items = history_items_from_disk(&state);
    items.retain(|item| {
        if retention_ms == 0 {
            return true;
        }
        item.get("timestamp")
            .and_then(Value::as_str)
            .and_then(|stamp| chrono::DateTime::parse_from_rfc3339(stamp).ok())
            .is_some_and(|stamp| stamp.timestamp_millis() >= cutoff)
    });

    let mut hasher = DefaultHasher::new();
    capture.kind.hash(&mut hasher);
    capture.content.hash(&mut hasher);
    capture.timestamp.hash(&mut hasher);
    let entry = json!({
        "id": format!("capture-{}-{:x}", Utc::now().timestamp_millis(), hasher.finish()),
        "type": capture.kind,
        "content": capture.content,
        "preview": capture_preview(&capture.kind, &capture.content),
        "timestamp": capture.timestamp,
    });
    items.insert(0, entry);
    limit_unique_history(&mut items, max_items, &images_dir(&state));
    history_save_unlocked(&state, &items)
}

fn record_and_emit_capture<R: Runtime>(
    app: &AppHandle<R>,
    kind: &str,
    content: String,
    force: bool,
) {
    let capture = ClipboardCapture {
        kind: kind.into(),
        content,
        timestamp: Utc::now().to_rfc3339(),
    };
    if let Err(error) = persist_clipboard_capture(app, &capture) {
        eprintln!("Failed to persist clipboard capture: {error}");
        return;
    }

    notify_history_changed(app, force);
}

fn notify_history_changed<R: Runtime>(app: &AppHandle<R>, force: bool) {
    // Wake the main WebView after the disk write. It requests any entries it
    // doesn't have yet and the current order, without polling or large scripts.
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let script = format!(
            "window.dispatchEvent(new CustomEvent('copyboard:history.changed.native', {{ detail: {{ force: {} }} }}));",
            if force { "true" } else { "false" }
        );
        if let Err(error) = window.eval(&script) {
            eprintln!("Failed to notify the history WebView: {error}");
        }
    }
}

fn notify_quick_access_edge_visible<R: Runtime>(app: &AppHandle<R>, visible: bool) {
    if let Some(window) = app.get_webview_window(QUICK_ACCESS_LABEL) {
        let script = format!(
            "window.dispatchEvent(new CustomEvent('copyboard:quickAccess.edgeVisible.native', {{ detail: {} }}));",
            if visible { "true" } else { "false" }
        );
        if let Err(error) = window.eval(&script) {
            eprintln!("Failed to notify the quick access WebView: {error}");
        }
    }
}

fn notify_quick_access_open_requested<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(QUICK_ACCESS_LABEL) {
        let script =
            "window.dispatchEvent(new CustomEvent('copyboard:quickAccess.openRequested.native'));";
        if let Err(error) = window.eval(script) {
            eprintln!("Failed to notify the quick access WebView: {error}");
        }
    }
}

fn notify_quick_access_editor_item<R: Runtime>(app: &AppHandle<R>, item: &Value) {
    let Ok(payload) = serde_json::to_string(item) else {
        return;
    };
    if let Some(window) = app.get_webview_window(QUICK_ACCESS_EDITOR_LABEL) {
        let script = format!(
            "window.dispatchEvent(new CustomEvent('copyboard:quickAccess.editorItem.native', {{ detail: {payload} }}));"
        );
        if let Err(error) = window.eval(&script) {
            eprintln!("Failed to notify the quick access editor WebView: {error}");
        }
    }
}

fn resolved_theme_name(theme: &tauri::Theme) -> &'static str {
    if matches!(theme, tauri::Theme::Dark) {
        "dark"
    } else {
        "light"
    }
}

fn synchronize_window_themes<R: Runtime>(
    app: &AppHandle<R>,
    theme: &tauri::Theme,
    notify_renderers: bool,
) {
    let resolved = resolved_theme_name(theme);
    for label in [QUICK_ACCESS_LABEL, QUICK_ACCESS_EDITOR_LABEL] {
        let Some(window) = app.get_webview_window(label) else {
            continue;
        };
        #[cfg(target_os = "windows")]
        {
            let native_theme = if resolved == "dark" {
                tauri::Theme::Dark
            } else {
                tauri::Theme::Light
            };
            let _ = window.set_theme(Some(native_theme));
        }
        if notify_renderers {
            let script = format!(
                "window.dispatchEvent(new CustomEvent('copyboard:appearance.resolved.native', {{ detail: '{resolved}' }}));"
            );
            let _ = window.eval(&script);
        }
    }

    if notify_renderers {
        if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
            let script = format!(
                "window.dispatchEvent(new CustomEvent('copyboard:appearance.resolved.native', {{ detail: '{resolved}' }}));"
            );
            let _ = window.eval(&script);
        }
    }
}

fn image_fingerprint(image: &ImageData<'_>) -> String {
    let bytes = image.bytes.as_ref();
    let mut hasher = DefaultHasher::new();
    image.width.hash(&mut hasher);
    image.height.hash(&mut hasher);
    bytes.len().hash(&mut hasher);
    let chunk = bytes.len().min(16_384);
    bytes[..chunk].hash(&mut hasher);
    if bytes.len() > chunk {
        let middle = bytes.len() / 2;
        let start = middle.saturating_sub(chunk / 2);
        bytes[start..(start + chunk).min(bytes.len())].hash(&mut hasher);
        bytes[bytes.len() - chunk..].hash(&mut hasher);
    }
    format!("{}x{}:{:x}", image.width, image.height, hasher.finish())
}

fn image_to_data_url(image: &ImageData<'_>) -> Result<String, String> {
    let rgba = RgbaImage::from_raw(
        image.width as u32,
        image.height as u32,
        image.bytes.as_ref().to_vec(),
    )
    .ok_or_else(|| "Clipboard image dimensions do not match the pixel buffer".to_string())?;
    let mut png = Cursor::new(Vec::new());
    DynamicImage::ImageRgba8(rgba)
        .write_to(&mut png, ImageFormat::Png)
        .map_err(|error| error.to_string())?;
    Ok(format!(
        "data:image/png;base64,{}",
        BASE64.encode(png.into_inner())
    ))
}

fn data_url_to_image(data_url: &str) -> Result<(Vec<u8>, usize, usize), String> {
    let (_, encoded) = data_url
        .split_once(',')
        .ok_or_else(|| "Invalid image data URL".to_string())?;
    let bytes = BASE64.decode(encoded).map_err(|error| error.to_string())?;
    let image = image::load_from_memory(&bytes)
        .map_err(|error| error.to_string())?
        .into_rgba8();
    let (width, height) = image.dimensions();
    Ok((image.into_raw(), width as usize, height as usize))
}

fn is_file_reference(value: &str) -> bool {
    value.starts_with("file://") || Path::new(value).is_absolute()
}

fn read_clipboard_file_references() -> Option<(Vec<String>, String)> {
    let clipboard = ClipboardContext::new().ok()?;
    let files = clipboard
        .get_files()
        .ok()?
        .into_iter()
        .map(|value| value.trim().to_string())
        .filter(|value| is_file_reference(value))
        .collect::<Vec<_>>();
    if files.is_empty() {
        return None;
    }
    let payload = serde_json::to_string(&files).ok()?;
    Some((files, payload))
}

fn set_last_capture_key(runtime: &ClipboardRuntime, key: String) {
    if let Ok(mut last) = runtime.last_capture_key.lock() {
        *last = key;
    }
}

fn capture_changed(last_capture_key: &Arc<Mutex<String>>, key: &str) -> bool {
    last_capture_key
        .lock()
        .map(|mut last| {
            if key == *last {
                false
            } else {
                *last = key.to_string();
                true
            }
        })
        .unwrap_or(false)
}

fn capture_clipboard_change(app: &AppHandle) {
    let state = app.state::<RuntimeState>();
    let last_capture_key = &state.clipboard.last_capture_key;

    if let Some((_, payload)) = read_clipboard_file_references() {
        let key = format!("file::{payload}");
        if capture_changed(last_capture_key, &key) {
            record_and_emit_capture(app, "file", payload, false);
        }
        return;
    }

    if let Ok(mut clipboard) = Clipboard::new() {
        if let Ok(image) = clipboard.get_image() {
            let key = format!("image::{}", image_fingerprint(&image));
            if capture_changed(last_capture_key, &key) {
                if let Ok(data_url) = image_to_data_url(&image) {
                    if data_url.len() > 120 && data_url.len() <= MAX_IMAGE_CHARS {
                        record_and_emit_capture(app, "image", data_url, false);
                    }
                }
            }
            return;
        }

        if let Ok(text) = clipboard.get_text() {
            if !text.trim().is_empty() {
                let key = format!("text::{text}");
                if capture_changed(last_capture_key, &key) && text.chars().count() <= MAX_TEXT_CHARS
                {
                    let kind = classify_text_payload(&text);
                    record_and_emit_capture(app, kind, text, false);
                }
                return;
            }
        }
    }

    let _ = capture_changed(last_capture_key, "");
}

struct AppClipboardHandler {
    tx: mpsc::Sender<()>,
}

impl ClipboardHandler for AppClipboardHandler {
    fn on_clipboard_change(&mut self) {
        let _ = self.tx.send(());
    }
}

fn start_clipboard_watcher(app: AppHandle, runtime: &ClipboardRuntime) -> Result<(), String> {
    let mut shutdown_slot = runtime
        .watcher_shutdown
        .lock()
        .map_err(|error| error.to_string())?;
    if shutdown_slot.is_some() {
        return Ok(());
    }

    let (tx, rx) = mpsc::channel();
    let worker_app = app.clone();
    thread::Builder::new()
        .name("clipboard-capture".into())
        .spawn(move || {
            while rx.recv().is_ok() {
                capture_clipboard_change(&worker_app);
            }
        })
        .map_err(|error| error.to_string())?;

    let mut watcher = ClipboardWatcherContext::new().map_err(|error| error.to_string())?;
    let shutdown = watcher
        .add_handler(AppClipboardHandler { tx })
        .get_shutdown_channel();
    thread::Builder::new()
        .name("clipboard-watcher".into())
        .spawn(move || watcher.start_watch())
        .map_err(|error| error.to_string())?;
    *shutdown_slot = Some(shutdown);
    Ok(())
}

fn stop_clipboard_watcher(runtime: &ClipboardRuntime) {
    if let Ok(mut shutdown_slot) = runtime.watcher_shutdown.lock() {
        if let Some(shutdown) = shutdown_slot.take() {
            shutdown.stop();
        }
    }
}

fn write_clipboard_text(runtime: &ClipboardRuntime, text: String) -> Result<bool, String> {
    let mut clipboard = Clipboard::new().map_err(|error| error.to_string())?;
    set_last_capture_key(runtime, format!("text::{text}"));
    if let Err(error) = clipboard.set_text(text) {
        set_last_capture_key(runtime, String::new());
        return Err(error.to_string());
    }
    Ok(true)
}

fn write_clipboard_image(runtime: &ClipboardRuntime, data_url: String) -> Result<bool, String> {
    let (pixels, width, height) = data_url_to_image(&data_url)?;
    let mut clipboard = Clipboard::new().map_err(|error| error.to_string())?;
    let image = ImageData {
        width,
        height,
        bytes: Cow::Owned(pixels),
    };
    let key = image_fingerprint(&image);
    set_last_capture_key(runtime, format!("image::{key}"));
    if let Err(error) = clipboard.set_image(image) {
        set_last_capture_key(runtime, String::new());
        return Err(error.to_string());
    }
    Ok(true)
}

fn write_clipboard_files(runtime: &ClipboardRuntime, files: Vec<String>) -> Result<bool, String> {
    let files = files
        .into_iter()
        .map(|value| value.trim().to_string())
        .filter(|value| is_file_reference(value))
        .collect::<Vec<_>>();
    if files.is_empty() {
        return Ok(false);
    }

    let payload = serde_json::to_string(&files).map_err(|error| error.to_string())?;
    let clipboard = ClipboardContext::new().map_err(|error| error.to_string())?;
    set_last_capture_key(runtime, format!("file::{payload}"));
    if let Err(error) = clipboard.set_files(files) {
        set_last_capture_key(runtime, String::new());
        return Err(error.to_string());
    }
    Ok(true)
}

fn emit_forced_capture<R: Runtime>(app: &AppHandle<R>, content: &str, kind: &str) {
    record_and_emit_capture(app, kind, content.to_string(), true);
}

fn main_window_recovery_size<R: Runtime>(app: &AppHandle<R>) -> Option<(f64, f64)> {
    let window = app.get_webview_window(MAIN_WINDOW_LABEL)?;
    let state = app.try_state::<RuntimeState>()?;
    let minimized = window.is_minimized().ok()?;
    let maximized = window.is_maximized().ok()?;
    let size = window.inner_size().ok()?;
    let scale = window.scale_factor().ok()?;
    let mut geometry = state.main_window_geometry.lock().ok()?;
    geometry.observe(size.width, size.height, scale, minimized, maximized)
}

fn repair_main_window_size<R: Runtime>(app: &AppHandle<R>) {
    let Some((width, height)) = main_window_recovery_size(app) else {
        return;
    };
    if let Some(window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
        let _ = window.set_size(Size::Logical(tauri::LogicalSize::new(width, height)));
        let _ = window.center();
    }
}

enum MainWindowReveal {
    Regular,
    NearCursor,
    TrayClick,
}

fn reveal_main_window<R: Runtime>(app: &AppHandle<R>, mode: MainWindowReveal) {
    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let Some(window) = handle.get_webview_window(MAIN_WINDOW_LABEL) else {
            return;
        };
        let minimized = window.is_minimized().unwrap_or(false);
        let from_tray = matches!(mode, MainWindowReveal::TrayClick);
        if from_tray
            && should_hide_on_tray_click(
                window.is_visible().unwrap_or(false),
                minimized,
                main_window_recovery_size(&handle).is_none(),
                window.is_focused().unwrap_or(false),
            )
        {
            let _ = window.hide();
            return;
        }
        // Restore before reading or moving the window: Windows reports iconic
        // bounds while minimized, which must not become its restored geometry.
        let _ = window.show();
        if minimized {
            let _ = window.unminimize();
        }
        repair_main_window_size(&handle);
        let near_cursor = matches!(mode, MainWindowReveal::NearCursor);
        if near_cursor
            && !window.is_minimized().unwrap_or(true)
            && !window.is_maximized().unwrap_or(false)
        {
            position_main_window_near_cursor(&handle, &window);
        }
        if from_tray {
            // Raise even when the OS declines to give the window keyboard focus.
            let _ = window.set_always_on_top(true);
        }
        let _ = window.set_focus();
        if from_tray {
            let _ = window.set_always_on_top(false);
        }
        if near_cursor {
            let _ = handle.emit("copyboard:ui.focusSearch", ());
        }
    });
}

fn reveal_window<R: Runtime>(app: &AppHandle<R>) {
    reveal_main_window(app, MainWindowReveal::Regular);
}

fn reveal_drawer_near_cursor<R: Runtime>(app: &AppHandle<R>) {
    let state = app.state::<RuntimeState>();
    if !state.quick_access_enabled.load(Ordering::SeqCst) {
        return;
    }
    if let Ok(cursor) = app.cursor_position() {
        store_quick_access_cursor(&state, cursor.x, cursor.y);
        state.quick_access_at_cursor.store(true, Ordering::SeqCst);
    } else if !state.quick_access_at_cursor.load(Ordering::SeqCst) {
        return;
    }
    notify_quick_access_open_requested(app);
    let _ = animate_quick_access(app, &state, true, None);
}

fn reveal_near_cursor<R: Runtime>(app: &AppHandle<R>) {
    reveal_main_window(app, MainWindowReveal::NearCursor);
}

fn position_main_window_near_cursor<R: Runtime>(app: &AppHandle<R>, window: &WebviewWindow<R>) {
    if let (Ok(cursor), Ok(size)) = (app.cursor_position(), window.outer_size()) {
        if let Ok(Some(monitor)) = app.monitor_from_point(cursor.x, cursor.y) {
            let monitor_position = monitor.position();
            let monitor_size = monitor.size();
            let min_x = monitor_position.x as f64;
            let min_y = monitor_position.y as f64;
            let max_x = min_x + monitor_size.width as f64 - size.width as f64;
            let max_y = min_y + monitor_size.height as f64 - size.height as f64;
            let x = (cursor.x - size.width as f64 / 2.0).clamp(min_x, max_x.max(min_x));
            let y = (cursor.y - size.height as f64 / 2.0).clamp(min_y, max_y.max(min_y));
            let _ = window.set_position(Position::Physical(PhysicalPosition::new(
                x.round() as i32,
                y.round() as i32,
            )));
        }
    }
}

fn close_application<R: Runtime>(app: &AppHandle<R>, state: &RuntimeState) {
    state.quitting.store(true, Ordering::SeqCst);
    stop_clipboard_watcher(&state.clipboard);
    app.exit(0);
}

fn shorten(value: &str, max: usize) -> String {
    let normalized = value.split_whitespace().collect::<Vec<_>>().join(" ");
    let mut characters = normalized.chars();
    let result = characters
        .by_ref()
        .take(max.saturating_sub(1))
        .collect::<String>();
    if characters.next().is_some() {
        format!("{result}…")
    } else {
        normalized
    }
}

fn favorite_title(item: &Value, language: &str) -> String {
    if let Some(label) = item.get("label").and_then(Value::as_str) {
        if !label.trim().is_empty() {
            return shorten(label, 42);
        }
    }
    let content = item
        .get("content")
        .and_then(Value::as_str)
        .unwrap_or_default();
    if content.starts_with("data:image/") {
        return if language == "en" {
            "Image"
        } else {
            "Изображение"
        }
        .into();
    }
    let first_line = content.lines().next().unwrap_or_default().trim();
    if first_line.is_empty() {
        if language == "en" {
            "Empty favorite"
        } else {
            "Без названия"
        }
        .into()
    } else {
        shorten(first_line, 42)
    }
}

fn rebuild_tray<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
    let state = app.state::<RuntimeState>();
    let settings = state
        .settings
        .lock()
        .map_err(|error| error.to_string())?
        .clone();
    let language = setting_string(&settings, "language", "ru");
    let favorites = load_json(&favorites_path(&state), json!([]))
        .as_array()
        .cloned()
        .unwrap_or_default();

    let mut menu = MenuBuilder::new(app);
    if favorites.is_empty() {
        let text = if language == "en" {
            "No favorites"
        } else {
            "Нет избранного"
        };
        let empty = MenuItem::with_id(app, "favorites-empty", text, false, None::<&str>)
            .map_err(|error| error.to_string())?;
        menu = menu.item(&empty);
    } else {
        for (index, favorite) in favorites.iter().enumerate() {
            menu = menu.text(
                format!("favorite:{index}"),
                favorite_title(favorite, &language),
            );
        }
    }
    let (open, settings_label, quit, tooltip) = if language == "en" {
        ("Open", "Settings", "Quit", "CopyBoard — Clipboard Manager")
    } else {
        (
            "Открыть",
            "Настройки",
            "Выход",
            "CopyBoard — менеджер буфера",
        )
    };
    let menu = menu
        .separator()
        .text("open", open)
        .text("settings", settings_label)
        .separator()
        .text("quit", quit)
        .build()
        .map_err(|error| error.to_string())?;

    if let Some(tray) = app.tray_by_id("main") {
        tray.set_menu(Some(menu))
            .map_err(|error| error.to_string())?;
        tray.set_tooltip(Some(tooltip))
            .map_err(|error| error.to_string())?;
        return Ok(());
    }

    let icon = app
        .default_window_icon()
        .cloned()
        .ok_or_else(|| "Application icon is unavailable".to_string())?;
    TrayIconBuilder::with_id("main")
        .icon(icon)
        .tooltip(tooltip)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            let id = event.id().as_ref();
            match id {
                "open" => reveal_window(app),
                "settings" => {
                    reveal_window(app);
                    let _ = app.emit("copyboard:ui.openSettings", ());
                }
                "quit" => {
                    let state = app.state::<RuntimeState>();
                    close_application(app, &state);
                }
                _ if id.starts_with("favorite:") => {
                    let index = id.trim_start_matches("favorite:").parse::<usize>().ok();
                    let state = app.state::<RuntimeState>();
                    let favorites = load_json(&favorites_path(&state), json!([]));
                    let favorite = index.and_then(|index| favorites.as_array()?.get(index));
                    if let Some(content) = favorite
                        .and_then(|item| item.get("content"))
                        .and_then(Value::as_str)
                    {
                        let file_references = serde_json::from_str::<Vec<String>>(content)
                            .ok()
                            .filter(|files| {
                                !files.is_empty()
                                    && files.iter().all(|value| is_file_reference(value))
                            });
                        let (copied, kind) = if let Some(files) = file_references {
                            (
                                write_clipboard_files(&state.clipboard, files).unwrap_or(false),
                                "file",
                            )
                        } else if content.starts_with("data:image/") {
                            (
                                write_clipboard_image(&state.clipboard, content.to_string())
                                    .unwrap_or(false),
                                "image",
                            )
                        } else {
                            let kind = classify_text_payload(content);
                            (
                                write_clipboard_text(&state.clipboard, content.to_string())
                                    .unwrap_or(false),
                                kind,
                            )
                        };
                        if copied {
                            emit_forced_capture(app, content, kind);
                        }
                    }
                }
                _ => {}
            }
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
                reveal_main_window(tray.app_handle(), MainWindowReveal::TrayClick);
            }
        })
        .build(app)
        .map_err(|error| error.to_string())?;
    Ok(())
}

fn platform_shortcut(shortcut: &str) -> String {
    #[cfg(target_os = "macos")]
    return shortcut.replace("Ctrl", "Cmd");
    #[cfg(not(target_os = "macos"))]
    shortcut.to_string()
}

fn register_shortcuts<R: Runtime>(app: &AppHandle<R>, settings: &Value) -> bool {
    let manager = app.global_shortcut();
    let _ = manager.unregister_all();
    let reveal = platform_shortcut(&setting_string(
        settings,
        "quickAccessHotkey",
        "Ctrl+Shift+V",
    ));
    let wipe = platform_shortcut(&setting_string(
        settings,
        "clearAllHotkey",
        "Ctrl+Shift+Delete",
    ));
    let drawer = setting_string(
        settings,
        "drawerHotkey",
        DEFAULT_DRAWER_HOTKEY,
    );

    let mut ok = true;
    if !reveal.is_empty() {
        ok &= manager
            .on_shortcut(reveal.as_str(), |app, _shortcut, event| {
                if event.state() == ShortcutState::Pressed {
                    reveal_near_cursor(app);
                }
            })
            .is_ok();
    }
    if !drawer.is_empty() {
        ok &= manager
            .on_shortcut(drawer.as_str(), |app, _shortcut, event| {
                if event.state() == ShortcutState::Pressed {
                    reveal_drawer_near_cursor(app);
                }
            })
            .is_ok();
    }
    if !wipe.is_empty() {
        ok &= manager
            .on_shortcut(wipe.as_str(), |app, _shortcut, event| {
                if event.state() == ShortcutState::Pressed {
                    let _ = app.emit("copyboard:history.wipeShortcut", ());
                }
            })
            .is_ok();
    }
    ok
}

fn sync_autostart<R: Runtime>(app: &AppHandle<R>, enabled: bool) -> bool {
    if cfg!(debug_assertions) {
        return false;
    }
    let result = if enabled {
        app.autolaunch().enable()
    } else {
        app.autolaunch().disable()
    };
    result.is_ok()
}

#[tauri::command]
fn runtime_ready(_state: State<'_, RuntimeState>) -> bool {
    true
}

#[tauri::command]
fn window_ready(window: WebviewWindow, state: State<'_, RuntimeState>) -> bool {
    if state.initial_hidden.swap(false, Ordering::SeqCst) {
        return false;
    }
    let _ = window.show();
    let _ = window.set_focus();
    true
}

#[tauri::command]
fn window_minimize(window: WebviewWindow) -> Result<(), String> {
    window.minimize().map_err(|error| error.to_string())
}

#[tauri::command]
fn window_toggle_maximize(window: WebviewWindow) -> Result<(), String> {
    if window.is_maximized().map_err(|error| error.to_string())? {
        window.unmaximize().map_err(|error| error.to_string())?;
        let _ = window
            .app_handle()
            .emit("copyboard:window.maximized", false);
    } else {
        window.maximize().map_err(|error| error.to_string())?;
        let _ = window.app_handle().emit("copyboard:window.maximized", true);
    }
    Ok(())
}

#[tauri::command]
fn window_close(app: AppHandle, window: WebviewWindow, state: State<'_, RuntimeState>) {
    let close_mode = state
        .settings
        .lock()
        .map(|settings| setting_string(&settings, "closeBehavior", "minimize"))
        .unwrap_or_else(|_| "minimize".into());
    if close_mode == "minimize" {
        let _ = window.hide();
    } else {
        close_application(&app, &state);
    }
}

#[tauri::command]
fn window_is_maximized(window: WebviewWindow) -> Result<bool, String> {
    window.is_maximized().map_err(|error| error.to_string())
}

#[tauri::command]
fn window_show(app: AppHandle) -> bool {
    reveal_window(&app);
    true
}

#[tauri::command]
fn window_hide(window: WebviewWindow) -> Result<(), String> {
    window.hide().map_err(|error| error.to_string())
}

fn quick_access_cursor_geometry<R: Runtime>(
    app: &AppHandle<R>,
    state: &RuntimeState,
) -> Result<(i32, i32, i32, u32, u32), String> {
    let (cursor_x, cursor_y) = quick_access_cursor_anchor(state);
    let monitor = app
        .monitor_from_point(cursor_x, cursor_y)
        .map_err(|error| error.to_string())?
        .ok_or_else(|| "Cursor monitor is unavailable".to_string())?;
    let scale = monitor.scale_factor();
    let logical_width = state.quick_access_width.load(Ordering::SeqCst) as f64;
    let logical_height = state.quick_access_height.load(Ordering::SeqCst) as f64;
    let width = (logical_width * scale).round().max(1.0) as u32;
    let height = (logical_height * scale).round().max(1.0) as u32;
    let offset = (QUICK_ACCESS_CURSOR_OFFSET * scale).round() as i32;
    let slide = (8.0 * scale).round() as i32;
    let monitor_position = monitor.position();
    let monitor_size = monitor.size();
    let min_x = monitor_position.x;
    let min_y = monitor_position.y;
    let max_x = min_x + monitor_size.width.saturating_sub(width) as i32;
    let max_y = min_y + monitor_size.height.saturating_sub(height) as i32;
    let x = (cursor_x - width as f64 / 2.0)
        .round()
        .clamp(min_x as f64, max_x.max(min_x) as f64) as i32;
    let below_y = cursor_y.round() as i32 + offset;
    let above_y = cursor_y.round() as i32 - height as i32 - offset;
    let open_y = if below_y <= max_y {
        below_y.clamp(min_y, max_y)
    } else {
        above_y.clamp(min_y, max_y)
    };
    let closed_y = (open_y - slide).max(min_y);
    Ok((x, open_y, closed_y, width, height))
}

fn quick_access_geometry<R: Runtime>(
    window: &WebviewWindow<R>,
    state: &RuntimeState,
) -> Result<(i32, i32, i32, u32, u32), String> {
    if state.quick_access_at_cursor.load(Ordering::SeqCst) {
        return quick_access_cursor_geometry(window.app_handle(), state);
    }
    let monitor = match window
        .primary_monitor()
        .map_err(|error| error.to_string())?
    {
        Some(monitor) => monitor,
        None => window
            .current_monitor()
            .map_err(|error| error.to_string())?
            .ok_or_else(|| "Primary monitor is unavailable".to_string())?,
    };
    let scale = monitor.scale_factor();
    let logical_width = state.quick_access_width.load(Ordering::SeqCst) as f64;
    let logical_height = state.quick_access_height.load(Ordering::SeqCst) as f64;
    let width = (logical_width * scale).round().max(1.0) as u32;
    let height = (logical_height * scale).round().max(1.0) as u32;
    let edge_height = (QUICK_ACCESS_HIT_AREA_HEIGHT * scale).round().max(1.0) as i32;
    let position = monitor.position();
    let size = monitor.size();
    let available_width = size.width.saturating_sub(width);
    let x =
        position.x + (available_width as f64 * quick_access_position_value(state)).round() as i32;
    let open_y = position.y;
    let closed_y = open_y - height as i32 + edge_height;
    Ok((x, open_y, closed_y, width, height))
}

fn set_quick_access_size(state: &RuntimeState, _width: f64, height: f64) {
    state
        .quick_access_width
        .store(QUICK_ACCESS_DEFAULT_WIDTH, Ordering::SeqCst);
    state
        .quick_access_height
        .store(height.round().clamp(44.0, 420.0) as u64, Ordering::SeqCst);
}

fn position_quick_access<R: Runtime>(
    window: &WebviewWindow<R>,
    state: &RuntimeState,
    open: bool,
) -> Result<(), String> {
    let (x, open_y, closed_y, width, height, ..) = quick_access_geometry(window, state)?;
    window
        .set_size(Size::Physical(PhysicalSize::new(width, height)))
        .map_err(|error| error.to_string())?;
    window
        .set_position(Position::Physical(PhysicalPosition::new(
            x,
            if open { open_y } else { closed_y },
        )))
        .map_err(|error| error.to_string())
}

fn apply_quick_access_state(app: &AppHandle, state: &RuntimeState) {
    let Some(window) = app.get_webview_window(QUICK_ACCESS_LABEL) else {
        return;
    };
    let enabled = state.quick_access_enabled.load(Ordering::SeqCst);
    if !enabled {
        state.quick_access_open.store(false, Ordering::SeqCst);
        state.quick_access_animation.fetch_add(1, Ordering::SeqCst);
        reset_quick_access_cursor_mode(state);
        let _ = window.hide();
        return;
    }

    if !state.quick_access_ready.load(Ordering::SeqCst) {
        return;
    }

    state.quick_access_animation.fetch_add(1, Ordering::SeqCst);
    let open = state.quick_access_open.load(Ordering::SeqCst);
    if !open && state.quick_access_at_cursor.load(Ordering::SeqCst) {
        reset_quick_access_cursor_mode(state);
    }
    let _ = position_quick_access(&window, state, open);
    let _ = window.set_focusable(false);
    let _ = window.set_always_on_top(true);
    let _ = window.show();
}

#[tauri::command]
fn quick_access_ready(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    width: f64,
    height: f64,
) -> Result<bool, String> {
    app.get_webview_window(QUICK_ACCESS_LABEL)
        .ok_or_else(|| "Quick access window is unavailable".to_string())?;
    set_quick_access_size(&state, width, height);
    state.quick_access_open.store(false, Ordering::SeqCst);
    state.quick_access_ready.store(true, Ordering::SeqCst);
    apply_quick_access_state(&app, &state);
    Ok(true)
}

#[tauri::command]
fn quick_access_configure(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    width: f64,
    height: f64,
) -> Result<bool, String> {
    set_quick_access_size(&state, width, height);
    if !state.quick_access_enabled.load(Ordering::SeqCst) {
        return Ok(true);
    }
    let window = app
        .get_webview_window(QUICK_ACCESS_LABEL)
        .ok_or_else(|| "Quick access window is unavailable".to_string())?;
    state.quick_access_animation.fetch_add(1, Ordering::SeqCst);
    let open = state.quick_access_open.load(Ordering::SeqCst);
    position_quick_access(&window, &state, open)?;
    Ok(true)
}

#[tauri::command]
fn quick_access_use_edge_anchor(state: State<'_, RuntimeState>) -> bool {
    reset_quick_access_cursor_mode(&state);
    true
}

#[tauri::command]
fn quick_access_set_edge_visible(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    visible: bool,
) -> Result<bool, String> {
    save_setting(&state, "showQuickAccessEdge", Value::Bool(visible))?;
    state
        .quick_access_edge_visible
        .store(visible, Ordering::SeqCst);
    if !visible {
        state.quick_access_open.store(false, Ordering::SeqCst);
    }
    apply_quick_access_state(&app, &state);
    notify_quick_access_edge_visible(&app, visible);
    Ok(true)
}

#[tauri::command]
fn quick_access_get_edge_visible(state: State<'_, RuntimeState>) -> bool {
    state.quick_access_edge_visible.load(Ordering::SeqCst)
}

#[tauri::command]
fn quick_access_set_enabled(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    enabled: bool,
) -> Result<bool, String> {
    save_setting(&state, "quickAccessEnabled", Value::Bool(enabled))?;
    state.quick_access_enabled.store(enabled, Ordering::SeqCst);
    apply_quick_access_state(&app, &state);
    Ok(true)
}

fn quick_access_editor_item(state: &RuntimeState) -> Option<Value> {
    let id = state.quick_access_editor_item.lock().ok()?.clone()?;
    let _guard = state.favorites_io.lock().ok()?;
    load_json(&favorites_path(state), json!([]))
        .as_array()?
        .iter()
        .find(|item| item.get("id").and_then(Value::as_str) == Some(id.as_str()))
        .cloned()
}

#[tauri::command]
fn quick_access_open_editor(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    id: String,
) -> Result<bool, String> {
    {
        let mut current = state
            .quick_access_editor_item
            .lock()
            .map_err(|error| error.to_string())?;
        *current = Some(id);
    }
    let item = quick_access_editor_item(&state)
        .ok_or_else(|| "Favorite was not found".to_string())?;
    let window = app
        .get_webview_window(QUICK_ACCESS_EDITOR_LABEL)
        .ok_or_else(|| "Quick access editor window is unavailable".to_string())?;
    let _ = window.set_focusable(true);
    notify_quick_access_editor_item(&app, &item);
    window.show().map_err(|error| error.to_string())?;
    let _ = window.unminimize();
    let _ = window.center();
    let _ = window.set_always_on_top(true);
    let _ = window.set_focus();
    Ok(true)
}

#[tauri::command]
fn quick_access_get_editor_item(state: State<'_, RuntimeState>) -> Option<Value> {
    quick_access_editor_item(&state)
}

#[tauri::command]
fn quick_access_close_editor(
    app: AppHandle,
    state: State<'_, RuntimeState>,
) -> Result<bool, String> {
    if let Ok(mut current) = state.quick_access_editor_item.lock() {
        *current = None;
    }
    let window = app
        .get_webview_window(QUICK_ACCESS_EDITOR_LABEL)
        .ok_or_else(|| "Quick access editor window is unavailable".to_string())?;
    window.hide().map_err(|error| error.to_string())?;
    Ok(true)
}

#[tauri::command]
fn quick_access_move_horizontal(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    delta_x: f64,
) -> Result<bool, String> {
    if !delta_x.is_finite() {
        return Ok(false);
    }
    let at_cursor = state.quick_access_at_cursor.load(Ordering::SeqCst);
    let window = app
        .get_webview_window(QUICK_ACCESS_LABEL)
        .ok_or_else(|| "Quick access window is unavailable".to_string())?;
    let monitor = window
        .current_monitor()
        .map_err(|error| error.to_string())?
        .or(window
            .primary_monitor()
            .map_err(|error| error.to_string())?)
        .ok_or_else(|| "Quick access monitor is unavailable".to_string())?;
    let scale = monitor.scale_factor();
    let monitor_position = monitor.position();
    let monitor_size = monitor.size();
    let window_size = window.outer_size().map_err(|error| error.to_string())?;
    let current = window.outer_position().map_err(|error| error.to_string())?;
    let min_x = monitor_position.x;
    let max_x = min_x + monitor_size.width.saturating_sub(window_size.width) as i32;
    let next_x = (current.x as f64 + delta_x * scale)
        .round()
        .clamp(min_x as f64, max_x as f64) as i32;
    window
        .set_position(Position::Physical(PhysicalPosition::new(next_x, current.y)))
        .map_err(|error| error.to_string())?;

    if at_cursor {
        return Ok(true);
    }

    let available_width = monitor_size.width.saturating_sub(window_size.width);
    let position = if available_width == 0 {
        0.5
    } else {
        (next_x - min_x) as f64 / available_width as f64
    };
    store_quick_access_position(&state, position);
    Ok(true)
}

#[tauri::command]
fn quick_access_commit_position(state: State<'_, RuntimeState>) -> Result<bool, String> {
    if state.quick_access_at_cursor.load(Ordering::SeqCst) {
        return Ok(true);
    }
    save_setting(
        &state,
        "quickAccessPosition",
        json!(quick_access_position_value(&state)),
    )?;
    Ok(true)
}

fn animate_quick_access<R: Runtime>(
    app: &AppHandle<R>,
    state: &RuntimeState,
    open: bool,
    reduce_motion: Option<bool>,
) -> Result<bool, String> {
    if !state.quick_access_enabled.load(Ordering::SeqCst) {
        return Ok(true);
    }
    let window = app
        .get_webview_window(QUICK_ACCESS_LABEL)
        .ok_or_else(|| "Quick access window is unavailable".to_string())?;
    let _ = window.set_always_on_top(true);
    let _ = window.show();
    state.quick_access_open.store(open, Ordering::SeqCst);
    let (x, open_y, closed_y, width, height, ..) = quick_access_geometry(&window, state)?;
    window
        .set_size(Size::Physical(PhysicalSize::new(width, height)))
        .map_err(|error| error.to_string())?;

    let target_y = if open { open_y } else { closed_y };
    let generation = state.quick_access_animation.fetch_add(1, Ordering::SeqCst) + 1;
    let animation = Arc::clone(&state.quick_access_animation);
    let at_cursor = state.quick_access_at_cursor.load(Ordering::SeqCst);
    let should_restore_edge = !open && at_cursor;

    if reduce_motion.unwrap_or(false) {
        window
            .set_position(Position::Physical(PhysicalPosition::new(x, target_y)))
            .map_err(|error| error.to_string())?;
        if should_restore_edge {
            restore_quick_access_edge_position(app, state);
        }
        return Ok(true);
    }

    // Opening at the cursor must start from the nearby closed slot, not from
    // the parked top-edge window, otherwise the panel flies across the screen
    // or stays invisible until something else repositions it.
    let start_y = if open && at_cursor {
        window
            .set_position(Position::Physical(PhysicalPosition::new(x, closed_y)))
            .map_err(|error| error.to_string())?;
        closed_y
    } else {
        window
            .outer_position()
            .map(|position| position.y)
            .unwrap_or(if open { closed_y } else { open_y })
    };
    let steps = if open { 24 } else { 21 };
    let frame_ms = 16;
    let restore_app = app.clone();
    thread::spawn(move || {
        for step in 1..=steps {
            if animation.load(Ordering::SeqCst) != generation {
                return;
            }
            let progress = step as f64 / steps as f64;
            let eased = if open {
                1.0 - (1.0 - progress).powi(3)
            } else {
                progress * progress * (3.0 - 2.0 * progress)
            };
            let y = start_y as f64 + (target_y - start_y) as f64 * eased;
            if window
                .set_position(Position::Physical(PhysicalPosition::new(
                    x,
                    y.round() as i32,
                )))
                .is_err()
            {
                return;
            }
            thread::sleep(Duration::from_millis(frame_ms));
        }
        if should_restore_edge {
            let state = restore_app.state::<RuntimeState>();
            restore_quick_access_edge_position(&restore_app, &state);
        }
    });

    Ok(true)
}

#[tauri::command]
fn quick_access_set_open(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    open: bool,
    reduce_motion: Option<bool>,
) -> Result<bool, String> {
    animate_quick_access(&app, &state, open, reduce_motion)
}

#[tauri::command]
fn clip_read_text() -> String {
    Clipboard::new()
        .and_then(|mut clipboard| clipboard.get_text())
        .unwrap_or_default()
}

#[tauri::command]
fn clip_read_image() -> Option<String> {
    Clipboard::new()
        .and_then(|mut clipboard| clipboard.get_image())
        .ok()
        .and_then(|image| image_to_data_url(&image).ok())
}

#[tauri::command]
fn clip_write_text(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    text: String,
    record_history: Option<bool>,
) -> Result<bool, String> {
    let copied = write_clipboard_text(&state.clipboard, text.clone())?;
    if copied && record_history.unwrap_or(false) {
        emit_forced_capture(&app, &text, classify_text_payload(&text));
    }
    Ok(copied)
}

#[tauri::command]
fn clip_write_image(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    data_url: String,
    record_history: Option<bool>,
) -> Result<bool, String> {
    let copied = write_clipboard_image(&state.clipboard, data_url.clone())?;
    if copied && record_history.unwrap_or(false) {
        emit_forced_capture(&app, &data_url, "image");
    }
    Ok(copied)
}

#[tauri::command]
fn clip_write_files(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    files: Vec<String>,
    record_history: Option<bool>,
) -> Result<bool, String> {
    let payload = serde_json::to_string(&files).map_err(|error| error.to_string())?;
    let copied = write_clipboard_files(&state.clipboard, files)?;
    if copied && record_history.unwrap_or(false) {
        emit_forced_capture(&app, &payload, "file");
    }
    Ok(copied)
}

#[tauri::command]
fn settings_get(state: State<'_, RuntimeState>) -> Result<Value, String> {
    state
        .settings
        .lock()
        .map(|settings| settings.clone())
        .map_err(|error| error.to_string())
}

#[tauri::command]
fn settings_save(state: State<'_, RuntimeState>, partial: Value) -> Result<Value, String> {
    let mut settings = state.settings.lock().map_err(|error| error.to_string())?;
    merge_settings(&mut settings, partial);
    save_json(&settings_path(&state), &settings)?;
    Ok(settings.clone())
}

fn save_setting(state: &RuntimeState, key: &str, value: Value) -> Result<(), String> {
    let mut partial = Map::new();
    partial.insert(key.into(), value);
    let mut settings = state.settings.lock().map_err(|error| error.to_string())?;
    merge_settings(&mut settings, Value::Object(partial));
    save_json(&settings_path(state), &settings)
}

#[tauri::command]
fn settings_set_close_mode(state: State<'_, RuntimeState>, mode: String) -> Result<bool, String> {
    save_setting(&state, "closeBehavior", Value::String(mode))?;
    Ok(true)
}

#[tauri::command]
fn settings_get_close_mode(state: State<'_, RuntimeState>) -> String {
    state
        .settings
        .lock()
        .map(|settings| setting_string(&settings, "closeBehavior", "minimize"))
        .unwrap_or_else(|_| "minimize".into())
}

#[tauri::command]
fn settings_set_launch_hidden(
    state: State<'_, RuntimeState>,
    hidden: bool,
) -> Result<bool, String> {
    save_setting(&state, "startMinimized", Value::Bool(hidden))?;
    Ok(true)
}

#[tauri::command]
fn settings_get_launch_hidden(state: State<'_, RuntimeState>) -> bool {
    state
        .settings
        .lock()
        .map(|settings| setting_bool(&settings, "startMinimized", false))
        .unwrap_or(false)
}

#[tauri::command]
fn settings_get_language(state: State<'_, RuntimeState>) -> String {
    state
        .settings
        .lock()
        .map(|settings| setting_string(&settings, "language", "ru"))
        .unwrap_or_else(|_| "ru".into())
}

#[tauri::command]
fn settings_get_resolved_theme(app: AppHandle) -> String {
    let theme = app
        .get_webview_window(MAIN_WINDOW_LABEL)
        .and_then(|window| window.theme().ok())
        .unwrap_or(tauri::Theme::Light);
    synchronize_window_themes(&app, &theme, true);
    resolved_theme_name(&theme).to_string()
}

#[tauri::command]
fn settings_set_language(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    language: String,
) -> Result<bool, String> {
    save_setting(&state, "language", Value::String(language))?;
    rebuild_tray(&app)?;
    Ok(true)
}

#[tauri::command]
fn settings_set_auto_start(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    enabled: bool,
) -> Result<bool, String> {
    if !sync_autostart(&app, enabled) {
        return Ok(false);
    }
    save_setting(&state, "autoStart", Value::Bool(enabled))?;
    Ok(true)
}

#[tauri::command]
fn settings_get_auto_start(app: AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
fn settings_get_auto_start_status(
    app: AppHandle,
    state: State<'_, RuntimeState>,
) -> AutoStartSnapshot {
    let open_at_login = app.autolaunch().is_enabled().unwrap_or(false);
    let hidden = state
        .settings
        .lock()
        .map(|settings| setting_bool(&settings, "startMinimized", false))
        .unwrap_or(false);
    AutoStartSnapshot {
        open_at_login,
        open_as_hidden: open_at_login && hidden,
        was_opened_at_login: false,
        was_opened_as_hidden: false,
    }
}

#[tauri::command]
fn settings_set_hotkeys(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    hotkeys: HotkeysInput,
) -> Result<bool, String> {
    let mut partial = Map::new();
    if let Some(shortcut) = hotkeys.quick_access {
        partial.insert("quickAccessHotkey".into(), Value::String(shortcut));
    }
    if let Some(shortcut) = hotkeys.drawer {
        partial.insert("drawerHotkey".into(), Value::String(shortcut));
    }
    if let Some(shortcut) = hotkeys.clear_all {
        partial.insert("clearAllHotkey".into(), Value::String(shortcut));
    }
    let settings = settings_save(state, Value::Object(partial))?;
    Ok(register_shortcuts(&app, &settings))
}

#[tauri::command]
fn settings_get_hotkeys(state: State<'_, RuntimeState>) -> HotkeysSnapshot {
    let settings = state.settings.lock().ok();
    HotkeysSnapshot {
        quick_access: settings
            .as_deref()
            .map(|value| setting_string(value, "quickAccessHotkey", "Ctrl+Shift+V"))
            .unwrap_or_else(|| "Ctrl+Shift+V".into()),
        drawer: settings
            .as_deref()
            .map(|value| setting_string(value, "drawerHotkey", DEFAULT_DRAWER_HOTKEY))
            .unwrap_or_else(|| DEFAULT_DRAWER_HOTKEY.into()),
        clear_all: settings
            .as_deref()
            .map(|value| setting_string(value, "clearAllHotkey", "Ctrl+Shift+Delete"))
            .unwrap_or_else(|| "Ctrl+Shift+Delete".into()),
    }
}

#[derive(Serialize)]
struct HistoryChanges {
    order: Vec<String>,
    entries: Vec<Value>,
}

#[tauri::command]
fn history_sync(
    state: State<'_, RuntimeState>,
    known: HashMap<String, u64>,
) -> Result<HistoryChanges, String> {
    let _guard = state.history_io.lock().map_err(|error| error.to_string())?;
    let root = images_dir(&state);
    let mut changes = HistoryChanges {
        order: Vec::new(),
        entries: Vec::new(),
    };
    for mut item in history_items_from_disk(&state) {
        let Some(id) = item.get("id").and_then(Value::as_str) else {
            continue;
        };
        let revision = item.get("contentRevision").and_then(Value::as_u64).unwrap_or(0);
        let needs_content = known.get(id) != Some(&revision);
        changes.order.push(id.to_owned());
        if needs_content {
            hydrate_history_item(&mut item, &root);
            changes.entries.push(item);
        }
    }
    Ok(changes)
}

#[tauri::command]
fn history_remove(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    ids: HashSet<String>,
) -> Result<bool, String> {
    let _guard = state.history_io.lock().map_err(|error| error.to_string())?;
    let mut items = history_items_from_disk(&state);
    let previous_len = items.len();
    items.retain(|item| {
        !item.get("id")
            .and_then(Value::as_str)
            .is_some_and(|id| ids.contains(id))
    });
    if items.len() == previous_len {
        return Ok(false);
    }
    history_save_unlocked(&state, &items)?;
    notify_history_changed(&app, false);
    Ok(true)
}

fn update_history_entry(
    state: &RuntimeState,
    id: &str,
    update: impl FnOnce(&mut Value) -> Result<(), String>,
) -> Result<(), String> {
    let _guard = state.history_io.lock().map_err(|error| error.to_string())?;
    let mut items = history_items_from_disk(state);
    let item = items
        .iter_mut()
        .find(|row| row.get("id").and_then(Value::as_str) == Some(id))
        .ok_or_else(|| "Entry was not found".to_string())?;
    let revision = item.get("contentRevision").and_then(Value::as_u64).unwrap_or(0);
    update(item)?;
    item["contentRevision"] = json!(revision + 1);
    history_save_unlocked(state, &items)
}

#[tauri::command]
fn history_update_text(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    id: String,
    content: String,
    kind: String,
    preview: String,
) -> Result<bool, String> {
    update_history_entry(&state, &id, |item| {
        item["content"] = Value::String(content);
        item["type"] = Value::String(kind);
        item["preview"] = Value::String(preview);
        Ok(())
    })?;
    notify_history_changed(&app, false);
    Ok(true)
}

fn replace_history_image_content(item: &mut Value, content: String) -> Result<(), String> {
    if item.get("type").and_then(Value::as_str) != Some("image") {
        return Err("Entry is not an image".to_string());
    }
    if item
        .get("originalContent")
        .and_then(Value::as_str)
        .filter(|value| !value.is_empty())
        .is_none()
    {
        item["originalContent"] = item["content"].clone();
    }
    item["content"] = Value::String(content);
    item["preview"] = Value::String(String::new());
    Ok(())
}

#[tauri::command]
fn history_update_image(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    id: String,
    content: String,
) -> Result<bool, String> {
    data_url_to_image(&content)?;
    update_history_entry(&state, &id, |item| {
        hydrate_history_item(item, &images_dir(&state));
        replace_history_image_content(item, content)
    })?;
    notify_history_changed(&app, false);
    Ok(true)
}

#[tauri::command]
fn history_clear(app: AppHandle, state: State<'_, RuntimeState>) -> Result<bool, String> {
    let _guard = state.history_io.lock().ok();
    let path = history_path(&state);
    if path.exists() {
        fs::remove_file(path).map_err(|error| error.to_string())?;
    }
    let image_root = images_dir(&state);
    if image_root.is_dir() {
        for entry in fs::read_dir(image_root).map_err(|error| error.to_string())? {
            let path = entry.map_err(|error| error.to_string())?.path();
            if path.is_file() {
                fs::remove_file(path).map_err(|error| error.to_string())?;
            }
        }
    }
    notify_history_changed(&app, false);
    Ok(true)
}

#[tauri::command]
fn favorites_load(state: State<'_, RuntimeState>) -> Vec<Value> {
    let _guard = state.favorites_io.lock().ok();
    load_json(&favorites_path(&state), json!([]))
        .as_array()
        .cloned()
        .unwrap_or_default()
}

#[tauri::command]
fn favorites_add(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    item: Value,
) -> Result<Vec<Value>, String> {
    let content = item
        .get("content")
        .and_then(Value::as_str)
        .filter(|content| !content.is_empty())
        .ok_or_else(|| "Favorite content is required".to_string())?;
    let _guard = state
        .favorites_io
        .lock()
        .map_err(|error| error.to_string())?;
    let mut items = load_json(&favorites_path(&state), json!([]))
        .as_array()
        .cloned()
        .unwrap_or_default();
    if !items
        .iter()
        .any(|row| row.get("content").and_then(Value::as_str) == Some(content))
    {
        items.insert(0, item);
        save_json(&favorites_path(&state), &Value::Array(items.clone()))?;
        rebuild_tray(&app)?;
        let _ = app.emit("copyboard:favorites.changed", items.clone());
    }
    Ok(items)
}

#[tauri::command]
fn favorites_save(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    items: Vec<Value>,
) -> Result<Vec<Value>, String> {
    let _guard = state
        .favorites_io
        .lock()
        .map_err(|error| error.to_string())?;
    save_json(&favorites_path(&state), &Value::Array(items.clone()))?;
    rebuild_tray(&app)?;
    let _ = app.emit("copyboard:favorites.changed", items.clone());
    Ok(items)
}

#[tauri::command]
fn favorites_update(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    item: Value,
) -> Result<Vec<Value>, String> {
    let id = item
        .get("id")
        .and_then(Value::as_str)
        .filter(|id| !id.is_empty())
        .ok_or_else(|| "Favorite id is required".to_string())?;
    let _guard = state
        .favorites_io
        .lock()
        .map_err(|error| error.to_string())?;
    let mut items = load_json(&favorites_path(&state), json!([]))
        .as_array()
        .cloned()
        .unwrap_or_default();
    let position = items
        .iter()
        .position(|row| row.get("id").and_then(Value::as_str) == Some(id))
        .ok_or_else(|| "Favorite was not found".to_string())?;
    items[position] = item;
    save_json(&favorites_path(&state), &Value::Array(items.clone()))?;
    rebuild_tray(&app)?;
    let _ = app.emit("copyboard:favorites.changed", items.clone());
    Ok(items)
}

#[tauri::command]
fn favorites_delete(
    app: AppHandle,
    state: State<'_, RuntimeState>,
    id: String,
) -> Result<Vec<Value>, String> {
    let _guard = state
        .favorites_io
        .lock()
        .map_err(|error| error.to_string())?;
    let mut items = load_json(&favorites_path(&state), json!([]))
        .as_array()
        .cloned()
        .unwrap_or_default();
    items.retain(|row| row.get("id").and_then(Value::as_str) != Some(id.as_str()));
    save_json(&favorites_path(&state), &Value::Array(items.clone()))?;
    rebuild_tray(&app)?;
    let _ = app.emit("copyboard:favorites.changed", items.clone());
    Ok(items)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, args, _cwd| {
            if !args.iter().any(|argument| argument == "--hidden") {
                reveal_window(app);
            }
        }))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(
            tauri_plugin_autostart::Builder::new()
                .app_name(APP_NAME)
                .build(),
        )
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            let main_window_config = app
                .config()
                .app
                .windows
                .iter()
                .find(|window| window.label == MAIN_WINDOW_LABEL)
                .expect("Main window configuration is missing");
            let main_window_geometry = WindowGeometry::new(
                (main_window_config.width, main_window_config.height),
                (
                    main_window_config.min_width.unwrap_or(0.0),
                    main_window_config.min_height.unwrap_or(0.0),
                ),
            );
            let settings = load_settings_file(&data_dir);
            let launch_hidden = !cfg!(debug_assertions)
                && (std::env::args().any(|argument| argument == "--hidden")
                    || setting_bool(&settings, "startMinimized", false));
            let auto_start = setting_bool(&settings, "autoStart", true);
            let state = RuntimeState {
                data_dir,
                settings: Mutex::new(settings.clone()),
                history_io: Mutex::new(()),
                favorites_io: Mutex::new(()),
                clipboard: ClipboardRuntime::default(),
                quitting: AtomicBool::new(false),
                initial_hidden: AtomicBool::new(launch_hidden),
                main_window_geometry: Mutex::new(main_window_geometry),
                quick_access_animation: Arc::new(AtomicU64::new(0)),
                quick_access_width: AtomicU64::new(QUICK_ACCESS_DEFAULT_WIDTH),
                quick_access_height: AtomicU64::new(QUICK_ACCESS_DEFAULT_HEIGHT),
                quick_access_position: AtomicU64::new(
                    (setting_f64(&settings, "quickAccessPosition", 0.5).clamp(0.0, 1.0)
                        * QUICK_ACCESS_POSITION_SCALE as f64)
                        .round() as u64,
                ),
                quick_access_open: AtomicBool::new(false),
                quick_access_ready: AtomicBool::new(false),
                quick_access_enabled: AtomicBool::new(setting_bool(
                    &settings,
                    "quickAccessEnabled",
                    true,
                )),
                quick_access_edge_visible: AtomicBool::new(setting_bool(
                    &settings,
                    "showQuickAccessEdge",
                    true,
                )),
                quick_access_at_cursor: AtomicBool::new(false),
                quick_access_cursor_x: AtomicI64::new(0),
                quick_access_cursor_y: AtomicI64::new(0),
                quick_access_editor_item: Mutex::new(None),
            };
            app.manage(state);
            if let Some(main_window) = app.get_webview_window(MAIN_WINDOW_LABEL) {
                if let Ok(theme) = main_window.theme() {
                    synchronize_window_themes(app.handle(), &theme, false);
                }
            }
            let runtime = app.state::<RuntimeState>();
            start_clipboard_watcher(app.handle().clone(), &runtime.clipboard)
                .map_err(std::io::Error::other)?;
            if !cfg!(debug_assertions) {
                let _ = sync_autostart(app.handle(), auto_start);
            }
            let _ = register_shortcuts(app.handle(), &settings);
            rebuild_tray(app.handle()).map_err(std::io::Error::other)?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            runtime_ready,
            window_ready,
            window_minimize,
            window_toggle_maximize,
            window_close,
            window_is_maximized,
            window_show,
            window_hide,
            quick_access_ready,
            quick_access_configure,
            quick_access_use_edge_anchor,
            quick_access_set_edge_visible,
            quick_access_get_edge_visible,
            quick_access_set_enabled,
            quick_access_open_editor,
            quick_access_get_editor_item,
            quick_access_close_editor,
            quick_access_move_horizontal,
            quick_access_commit_position,
            quick_access_set_open,
            clip_read_text,
            clip_read_image,
            clip_write_text,
            clip_write_image,
            clip_write_files,
            settings_get,
            settings_save,
            settings_set_close_mode,
            settings_get_close_mode,
            settings_set_launch_hidden,
            settings_get_launch_hidden,
            settings_get_language,
            settings_get_resolved_theme,
            settings_set_language,
            settings_set_auto_start,
            settings_get_auto_start,
            settings_get_auto_start_status,
            settings_set_hotkeys,
            settings_get_hotkeys,
            history_sync,
            history_remove,
            history_update_text,
            history_update_image,
            history_clear,
            favorites_load,
            favorites_add,
            favorites_save,
            favorites_update,
            favorites_delete
        ])
        .on_window_event(|window, event| {
            if window.label() == QUICK_ACCESS_LABEL {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                }
                return;
            }

            if window.label() == QUICK_ACCESS_EDITOR_LABEL {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let state = window.state::<RuntimeState>();
                    if let Ok(mut current) = state.quick_access_editor_item.lock() {
                        *current = None;
                    }
                    let _ = window.hide();
                }
                return;
            }

            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let app = window.app_handle();
                    let state = app.state::<RuntimeState>();
                    if state.quitting.load(Ordering::SeqCst) {
                        app.exit(0);
                        return;
                    }
                    let close_mode = state
                        .settings
                        .lock()
                        .map(|settings| setting_string(&settings, "closeBehavior", "minimize"))
                        .unwrap_or_else(|_| "minimize".into());
                    if close_mode == "minimize" {
                        let _ = window.hide();
                    } else {
                        close_application(app, &state);
                    }
                }
                WindowEvent::Resized(_) => {
                    // Remember normal sizes, but never save minimized/maximized
                    // geometry or force a deliberately minimized window open.
                    let _ = main_window_recovery_size(window.app_handle());
                    if let Ok(maximized) = window.is_maximized() {
                        let _ = window
                            .app_handle()
                            .emit("copyboard:window.maximized", maximized);
                    }
                }
                WindowEvent::Focused(true) => {
                    // Also recover when restored from the taskbar rather than the tray.
                    let app = window.app_handle().clone();
                    let handle = app.clone();
                    let _ = app.run_on_main_thread(move || repair_main_window_size(&handle));
                }
                WindowEvent::ThemeChanged(theme) => {
                    synchronize_window_themes(window.app_handle(), theme, true);
                }
                _ => {}
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building CopyBoard");

    app.run(|app, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            if let Some(state) = app.try_state::<RuntimeState>() {
                stop_clipboard_watcher(&state.clipboard);
            }
            let _ = app.global_shortcut().unregister_all();
        }
    });
}
