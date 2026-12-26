#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod ai;
mod capture;
mod ocr;
mod ollama;
mod platform;
mod sync;

use anyhow::{anyhow, ensure, Context, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use capture::ClipboardState;
use clip_core::{
    boards::{Board, Edit},
    Content, Item, Kind, Store,
};
use fs2::FileExt;
use image::{DynamicImage, ImageFormat, RgbaImage};
use serde::{Deserialize, Serialize};
use std::{
    fs::{self, File, OpenOptions},
    io::{Cursor, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    time::Duration,
};
use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, RunEvent, State, WebviewWindow, WebviewWindowBuilder, WindowEvent,
    Wry,
};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use zeroize::Zeroizing;

/// Passed when ClipSync is started at login.
const HIDDEN: &str = "--hidden";
const MAX_CLIP_BYTES: usize = 64 * 1024 * 1024;
type Command<T> = std::result::Result<T, String>;

#[derive(Clone, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Settings {
    text: bool,
    images: bool,
    files: bool,
    paused: bool,
    max_bytes: usize,
    ollama_url: String,
    model: String,
    /// "ollama" | "deepseek" | "openai" | "openrouter" | "groq" | "custom"
    provider: String,
    /// Only used by the "custom" provider (any OpenAI-compatible base URL).
    api_base: String,
    /// Model name for API providers, e.g. deepseek-chat or deepseek-reasoner.
    api_model: String,
    start_at_login: bool,
    /// Closing the window leaves a taskbar button instead of only the tray icon.
    keep_in_taskbar: bool,
    /// Program names whose copies are never saved, e.g. "KeePass.exe".
    blocked_apps: Vec<String>,
}

impl Settings {
    fn blocks(&self, source: &str) -> bool {
        let stem = |name: &str| {
            let name = name.trim().to_lowercase();
            name.strip_suffix(".exe").map(str::to_owned).unwrap_or(name)
        };
        self.blocked_apps
            .iter()
            .any(|app| stem(app) == stem(source))
    }
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            text: true,
            images: true,
            files: true,
            paused: false,
            max_bytes: 10 * 1024 * 1024,
            ollama_url: "http://localhost:11434".into(),
            model: String::new(),
            provider: "ollama".into(),
            api_base: String::new(),
            api_model: "deepseek-chat".into(),
            start_at_login: true,
            keep_in_taskbar: true,
            blocked_apps: [
                "KeePass.exe",
                "KeePassXC.exe",
                "1Password.exe",
                "Bitwarden.exe",
            ]
            .map(String::from)
            .to_vec(),
        }
    }
}

struct Desktop {
    directory: PathBuf,
    store: Mutex<Option<Store>>,
    settings: Mutex<Settings>,
    clipboard: Mutex<ClipboardState>,
    open_error: Mutex<Option<String>>,
    capture_status: Mutex<Option<String>>,
    ocr_error: Mutex<Option<String>>,
    paste_target: Mutex<isize>,
    sync: sync::SyncState,
    _lock: File,
}

fn result<T>(value: Result<T>) -> Command<T> {
    value.map_err(|error| format!("{error:#}"))
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file =
        tempfile::NamedTempFile::new_in(path.parent().context("Missing file directory")?)?;
    file.write_all(bytes)?;
    file.as_file().sync_all()?;
    file.persist(path)?;
    Ok(())
}

/// Development builds are left out so they never register themselves to start.
fn set_start_at_login(app: &AppHandle, enabled: bool) -> Result<()> {
    if cfg!(debug_assertions) {
        return Ok(());
    }
    let launcher = app.autolaunch();
    if enabled {
        launcher.enable()
    } else if launcher.is_enabled()? {
        launcher.disable()
    } else {
        Ok(())
    }
    .context("Could not change whether ClipSync starts at login")
}

fn show_main(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Close the main window to a taskbar button, or to the tray alone if the user prefers.
fn put_away(window: &tauri::Window) {
    let taskbar = window
        .state::<Desktop>()
        .settings
        .lock()
        .unwrap()
        .keep_in_taskbar;
    if taskbar && window.label() == "main" {
        let _ = window.minimize();
        let _ = window.show();
        let _ = window.minimize();
    } else {
        let _ = window.hide();
    }
}

fn keychain() -> Result<keyring::Entry> {
    Ok(keyring::Entry::new("com.clipsync.desktop", "vault-key")?)
}

fn read_key() -> Result<Option<clip_crypto::Key>> {
    match keychain()?.get_password() {
        Ok(secret) => {
            let secret = Zeroizing::new(secret);
            let mut key = Zeroizing::new([0; 32]);
            hex::decode_to_slice(secret.as_bytes(), key.as_mut())
                .context("Invalid ClipSync key in the OS keychain")?;
            Ok(Some(key))
        }
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(error) => Err(error).context("Could not read the OS keychain"),
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    ready: bool,
    error: Option<String>,
    capture_error: Option<String>,
    ocr_error: Option<String>,
    settings: Settings,
}

#[tauri::command]
fn status(state: State<'_, Desktop>) -> Status {
    Status {
        ready: state.store.lock().unwrap().is_some(),
        error: state.open_error.lock().unwrap().clone(),
        capture_error: state.capture_status.lock().unwrap().clone(),
        ocr_error: state.ocr_error.lock().unwrap().clone(),
        settings: state.settings.lock().unwrap().clone(),
    }
}

#[tauri::command]
async fn initialize(app: AppHandle, passphrase: String) -> Command<()> {
    tauri::async_runtime::spawn_blocking(move || {
        let passphrase = Zeroizing::new(passphrase);
        let state = app.state::<Desktop>();
        let mut store = state.store.lock().unwrap();
        if store.is_some() {
            return Ok(());
        }
        result((|| {
            let path = state.directory.join("clips.sqlite");
            let key = match read_key() {
                Ok(Some(key)) => key,
                other => {
                    other?;
                    ensure!(
                        !path.exists(),
                        "Restore the ClipSync key in the OS keychain to open this vault"
                    );
                    if passphrase.is_empty() {
                        *state.open_error.lock().unwrap() = None;
                        let _ = app.emit("vault-ready", ());
                        return Ok(());
                    }
                    ensure!(
                        passphrase.chars().count() >= 12,
                        "Use a passphrase of at least 12 characters"
                    );
                    let salt = clip_crypto::random::<16>()?;
                    let key = clip_crypto::derive(passphrase.as_bytes(), &salt)?;
                    write_atomic(&state.directory.join("salt"), &salt)?;
                    let encoded = Zeroizing::new(hex::encode(key.as_ref()));
                    keychain()?
                        .set_password(&encoded)
                        .context("Could not save the key in the OS keychain")?;
                    // Only on first setup, so a later choice in Windows is respected.
                    let start = state.settings.lock().unwrap().start_at_login;
                    if let Err(error) = set_start_at_login(&app, start) {
                        eprintln!("{error:#}");
                    }
                    key
                }
            };
            *store = Some(Store::open(&path, key)?);
            *state.open_error.lock().unwrap() = None;
            let _ = app.emit("vault-ready", ());
            Ok(())
        })())
    })
    .await
    .map_err(|error| error.to_string())?
}

fn with_store<T>(state: &Desktop, f: impl FnOnce(&mut Store) -> Result<T>) -> Result<T> {
    let mut lock = state.store.lock().unwrap();
    f(lock.as_mut().context("Create the ClipSync vault first")?)
}

#[tauri::command]
fn search(state: State<'_, Desktop>, query: String, pinned: bool) -> Command<Vec<Item>> {
    result(with_store(&state, |store| {
        if pinned {
            store.list_pinned(&query, 150)
        } else {
            store.list(&query, 150)
        }
    }))
}

#[derive(Serialize)]
#[serde(tag = "kind", content = "value", rename_all = "lowercase")]
enum Preview {
    Text(String),
    Image(String),
    File(Vec<String>),
    Secret,
}

#[tauri::command]
async fn preview(app: AppHandle, id: String) -> Command<Preview> {
    tauri::async_runtime::spawn_blocking(move || {
        result((|| {
            let state = app.state::<Desktop>();
            let clip = with_store(&state, |store| store.get(&id))?;
            if clip.item.is_secret {
                return Ok(Preview::Secret);
            }
            Ok(match clip.content {
                Content::Text(text) => Preview::Text(text.chars().take(24_000).collect()),
                Content::Files(files) => {
                    Preview::File(files.into_iter().map(|(name, _)| name).collect())
                }
                Content::Image {
                    width,
                    height,
                    rgba,
                } => {
                    let image = RgbaImage::from_raw(width as u32, height as u32, rgba)
                        .context("Invalid image")?;
                    let mut bytes = Cursor::new(Vec::new());
                    DynamicImage::ImageRgba8(image)
                        .thumbnail(740, 740)
                        .write_to(&mut bytes, ImageFormat::Png)?;
                    Preview::Image(format!(
                        "data:image/png;base64,{}",
                        STANDARD.encode(bytes.into_inner())
                    ))
                }
            })
        })())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn keep(app: AppHandle, id: String, kept: bool) -> Command<()> {
    result(with_store(&app.state::<Desktop>(), |store| {
        store.set_kept(&id, kept)
    }))?;
    let _ = app.emit("clips-changed", ());
    Ok(())
}

#[tauri::command]
fn remove(app: AppHandle, id: String) -> Command<()> {
    result(with_store(&app.state::<Desktop>(), |store| {
        store.delete(&id)
    }))?;
    let _ = app.emit("clips-changed", ());
    Ok(())
}

#[tauri::command]
fn tags(state: State<'_, Desktop>) -> Command<Vec<(String, u32)>> {
    result(with_store(&state, |store| store.tags()))
}

#[tauri::command]
fn set_clip_note(app: AppHandle, id: String, note: String) -> Command<()> {
    result((|| {
        ensure!(note.chars().count() <= 20_000, "Note is too long");
        with_store(&app.state::<Desktop>(), |store| store.set_note(&id, note))
    })())?;
    let _ = app.emit("clips-changed", ());
    Ok(())
}

#[tauri::command]
fn boards(state: State<'_, Desktop>) -> Command<Vec<Board>> {
    result(with_store(&state, |store| store.boards()))
}

#[tauri::command]
fn board_clips(state: State<'_, Desktop>, id: String) -> Command<Vec<Item>> {
    result(with_store(&state, |store| store.board_items(&id)))
}

#[tauri::command]
fn edit_boards(app: AppHandle, edit: Edit) -> Command<Vec<Board>> {
    let boards = result(with_store(&app.state::<Desktop>(), |store| {
        store.edit_boards(edit)?;
        store.boards()
    }))?;
    let _ = app.emit("clips-changed", ());
    Ok(boards)
}

/// Words found in a picture. None while it is still waiting to be read.
#[tauri::command]
fn image_text(state: State<'_, Desktop>, id: String) -> Command<Option<String>> {
    result(with_store(&state, |store| store.image_text(&id)))
}

#[tauri::command]
fn copy_image_text(state: State<'_, Desktop>, id: String) -> Command<()> {
    result((|| {
        let text = with_store(&state, |store| store.image_text(&id))?
            .filter(|text| !text.is_empty())
            .context("No text was found in this picture")?;
        let mut clipboard = state.clipboard.lock().unwrap();
        clipboard.set_for_paste(Content::Text(text), false)
    })())
}

fn save_new(directory: &Path, name: &str, bytes: &[u8]) -> Result<()> {
    let name = Path::new(name)
        .file_name()
        .context("Invalid file name")?
        .to_string_lossy()
        .into_owned();
    let (stem, extension) = match name.rsplit_once('.') {
        Some((stem, extension)) if !stem.is_empty() => (stem, format!(".{extension}")),
        _ => (name.as_str(), String::new()),
    };
    for number in 1..1000 {
        let name = match number {
            1 => format!("{stem}{extension}"),
            _ => format!("{stem} ({number}){extension}"),
        };
        match OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(directory.join(name))
        {
            Ok(mut file) => return Ok(file.write_all(bytes)?),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error.into()),
        }
    }
    Err(anyhow!("Too many files with that name"))
}

/// Write a clip to Downloads/ClipSync without ever replacing a file.
#[tauri::command]
async fn save_out(app: AppHandle, id: String) -> Command<String> {
    tauri::async_runtime::spawn_blocking(move || {
        result((|| {
            let clip = with_store(&app.state::<Desktop>(), |store| store.get(&id))?;
            ensure!(!clip.item.is_secret, "Secret clips are not saved to disk");
            let directory = app.path().download_dir()?.join("ClipSync");
            fs::create_dir_all(&directory)?;
            match clip.content {
                Content::Text(text) => save_new(&directory, "clip.txt", text.as_bytes())?,
                Content::Files(files) => {
                    for (name, bytes) in files {
                        save_new(&directory, &name, &bytes)?;
                    }
                }
                Content::Image {
                    width,
                    height,
                    rgba,
                } => {
                    let image = RgbaImage::from_raw(width as u32, height as u32, rgba)
                        .context("Invalid image")?;
                    let mut bytes = Cursor::new(Vec::new());
                    image.write_to(&mut bytes, ImageFormat::Png)?;
                    save_new(&directory, "image.png", &bytes.into_inner())?;
                }
            }
            Ok(directory.display().to_string())
        })())
    })
    .await
    .map_err(|error| error.to_string())?
}

#[derive(Serialize)]
struct ClipboardItem {
    #[serde(flatten)]
    item: Item,
    text: Option<String>,
}

const CLIPBOARD_TEXT_CHARS: usize = 20_000;

fn valid_tags(tags: &[String]) -> Result<()> {
    ensure!(tags.len() <= 64, "Too many tags");
    ensure!(
        tags.iter()
            .all(|t| !t.trim().is_empty() && t.chars().count() <= 100),
        "Tags must be 1-100 characters"
    );
    Ok(())
}

/// Recent clips with their text, for the Clipboard v3 window. Secret clips come back without text.
#[tauri::command]
async fn clipboard_items(app: AppHandle, limit: u32) -> Command<Vec<ClipboardItem>> {
    tauri::async_runtime::spawn_blocking(move || {
        result(with_store(&app.state::<Desktop>(), |store| {
            let items = store.list_pinned_first(limit.clamp(1, 2000))?;
            items
                .into_iter()
                .map(|item| {
                    let text = if item.is_secret || item.kind != Kind::Text {
                        None
                    } else {
                        match store.get(&item.id)?.content {
                            Content::Text(text) => {
                                Some(text.chars().take(CLIPBOARD_TEXT_CHARS).collect())
                            }
                            _ => None,
                        }
                    };
                    Ok(ClipboardItem { item, text })
                })
                .collect()
        }))
    })
    .await
    .map_err(|error| error.to_string())?
}

#[tauri::command]
fn add_text(app: AppHandle, text: String, tags: Vec<String>, kept: bool) -> Command<Item> {
    let item = result((|| {
        ensure!(!text.trim().is_empty(), "Nothing to save");
        ensure!(text.len() <= MAX_CLIP_BYTES, "Clip is too large");
        valid_tags(&tags)?;
        with_store(&app.state::<Desktop>(), |store| {
            let item = store.add(Content::Text(text), Some("ClipSync".into()), false)?;
            if !tags.is_empty() {
                store.set_tags(&item.id, tags)?;
            }
            if kept {
                store.set_kept(&item.id, true)?;
            }
            Ok(store.get(&item.id)?.item)
        })
    })())?;
    let _ = app.emit("clips-changed", ());
    Ok(item)
}

#[tauri::command]
fn set_clip_tags(app: AppHandle, id: String, tags: Vec<String>) -> Command<()> {
    result((|| {
        valid_tags(&tags)?;
        with_store(&app.state::<Desktop>(), |store| store.set_tags(&id, tags))
    })())?;
    let _ = app.emit("clips-changed", ());
    Ok(())
}

fn show_clipboard(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("clipboard") {
        if window.is_visible().unwrap_or(false) && window.is_focused().unwrap_or(false) {
            let _ = window.hide();
        } else {
            let _ = window.show();
            let _ = window.set_focus();
        }
    }
}

#[tauri::command]
async fn copy(window: WebviewWindow, id: String, paste: bool) -> Command<()> {
    tauri::async_runtime::spawn_blocking(move || {
        result((|| {
            ensure!(
                !paste || window.label() == "popup",
                "Quick paste is available from the popup"
            );
            let state = window.state::<Desktop>();
            let clip = with_store(&state, |store| store.get(&id))?;
            state
                .clipboard
                .lock()
                .unwrap()
                .set_for_paste(clip.content, clip.item.is_secret)?;
            if paste {
                window.hide()?;
                std::thread::sleep(Duration::from_millis(80));
                let target = *state.paste_target.lock().unwrap();
                if let Err(error) = platform::restore(target).and_then(|()| capture::send_paste()) {
                    let _ = window.show();
                    let _ = window.set_focus();
                    return Err(error).context("Could not send paste to the previous app");
                }
            }
            Ok(())
        })())
    })
    .await
    .map_err(|error| error.to_string())?
}

/// Put several text clips on the clipboard as one block, in the order given.
#[tauri::command]
fn copy_combined(state: State<'_, Desktop>, ids: Vec<String>, separator: String) -> Command<()> {
    result((|| {
        ensure!((1..=500).contains(&ids.len()), "Select some clips first");
        let parts = with_store(&state, |store| {
            ids.iter()
                .map(|id| match store.get(id)? {
                    clip if clip.item.is_secret => Err(anyhow!("Secret clips can't be combined")),
                    clip => match clip.content {
                        Content::Text(text) => Ok(text),
                        _ => Err(anyhow!("Only text clips can be combined")),
                    },
                })
                .collect::<Result<Vec<_>>>()
        })?;
        let text = Content::Text(parts.join(&separator));
        // Harmless pieces can still add up to something that looks like a secret.
        let secret = text.is_secret();
        state.clipboard.lock().unwrap().set_for_paste(text, secret)
    })())
}

struct PauseItem(CheckMenuItem<Wry>);

#[tauri::command]
fn save_settings(app: AppHandle, settings: Settings) -> Command<()> {
    result((|| {
        ensure!(
            (1..=MAX_CLIP_BYTES).contains(&settings.max_bytes),
            "Maximum clip size must be between 1 byte and 64 MiB"
        );
        ollama::endpoint(&settings.ollama_url)?;
        ensure!(settings.model.len() <= 256, "Model name is too long");
        ai::validate(&settings)?;
        ensure!(
            settings.blocked_apps.len() <= 200
                && settings.blocked_apps.iter().all(|app| app.len() <= 260),
            "Too many blocked apps"
        );
        let paused = settings.paused;
        let state = app.state::<Desktop>();
        let mut current = state.settings.lock().unwrap();
        if settings.start_at_login != current.start_at_login {
            set_start_at_login(&app, settings.start_at_login)?;
        }
        write_atomic(
            &state.directory.join("settings.json"),
            &serde_json::to_vec_pretty(&settings)?,
        )?;
        *current = settings;
        drop(current);
        if let Some(item) = app.try_state::<PauseItem>() {
            item.0.set_checked(paused)?;
        }
        Ok(())
    })())?;
    let _ = app.emit("settings-changed", ());
    Ok(())
}

#[tauri::command]
async fn run_ai(app: AppHandle, id: String, action: ollama::Action) -> Command<()> {
    result(ollama::run(&app, &id, action).await)?;
    let _ = app.emit("clips-changed", ());
    Ok(())
}

#[tauri::command]
async fn ai_chat(
    app: AppHandle,
    request: String,
    messages: Vec<ai::Message>,
    include_clips: usize,
) -> Command<String> {
    result(ai::chat(&app, request, messages, include_clips).await)
}

#[tauri::command]
fn set_ai_key(provider: String, key: String) -> Command<()> {
    result(ai::set_key(&provider, &key))
}

#[tauri::command]
fn ai_key_status() -> std::collections::HashMap<String, bool> {
    ai::PROVIDERS
        .iter()
        .filter(|provider| **provider != "ollama")
        .map(|provider| (provider.to_string(), ai::has_key(provider)))
        .collect()
}

/// Keep the newest clip for good, whatever app is in front.
fn keep_newest(app: &AppHandle) -> Result<()> {
    with_store(&app.state::<Desktop>(), |store| {
        match store.list("", 1)?.first() {
            Some(item) => store.set_kept(&item.id, true),
            None => Ok(()),
        }
    })?;
    let _ = app.emit("clips-changed", ());
    Ok(())
}

fn show_assistant(app: &AppHandle) {
    show_main(app);
    let _ = app.emit("open-assistant", ());
}

#[tauri::command]
fn dismiss(window: WebviewWindow) -> Command<()> {
    window.hide().map_err(|error| error.to_string())
}

fn setup(app: &mut tauri::App) -> Result<()> {
    let directory = app.path().app_local_data_dir()?;
    fs::create_dir_all(&directory)?;
    let lock = OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(directory.join("instance.lock"))?;
    FileExt::try_lock_exclusive(&lock).context("ClipSync is already running")?;
    let settings = match fs::read(directory.join("settings.json")) {
        Ok(bytes) => serde_json::from_slice(&bytes).context("Invalid ClipSync settings")?,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Settings::default(),
        Err(error) => return Err(error.into()),
    };
    let path = directory.join("clips.sqlite");
    let (store, error) = match read_key().and_then(|key| match key {
        Some(key) => Store::open(&path, key).map(Some),
        None if path.exists() => Err(anyhow!(
            "Restore the ClipSync key in the OS keychain to open this vault"
        )),
        None => Ok(None),
    }) {
        Ok(store) => (store, None),
        Err(error) => (None, Some(format!("{error:#}"))),
    };
    let sync = sync::SyncState::load(&directory);
    app.manage(Desktop {
        directory,
        store: Mutex::new(store),
        settings: Mutex::new(settings),
        clipboard: ClipboardState::new()?,
        open_error: Mutex::new(error),
        capture_status: Mutex::new(None),
        ocr_error: Mutex::new(None),
        paste_target: Mutex::new(0),
        sync,
        _lock: lock,
    });

    // Tauri would create these before this function runs, and a page could then ask for
    // state that does not exist yet and never recover.
    for config in &app.config().app.windows {
        WebviewWindowBuilder::from_config(app.handle(), config)?.build()?;
    }

    let open = MenuItem::with_id(app, "open", "Open ClipSync", true, None::<&str>)?;
    let ask = MenuItem::with_id(app, "ask", "Ask AI  (Ctrl+Shift+Space)", true, None::<&str>)?;
    let board = MenuItem::with_id(
        app,
        "clipboard",
        "Clipboard  (Ctrl+Alt+V)",
        true,
        None::<&str>,
    )?;
    let paused = app.state::<Desktop>().settings.lock().unwrap().paused;
    let pause = CheckMenuItem::with_id(app, "pause", "Pause saving", true, paused, None::<&str>)?;
    app.manage(PauseItem(pause.clone()));
    let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &board, &ask, &pause, &quit])?;
    let raw_icon = image::load_from_memory(include_bytes!("../icons/icon.png"))?.into_rgba8();
    let (width, height) = raw_icon.dimensions();
    TrayIconBuilder::new()
        .icon(tauri::image::Image::new_owned(
            raw_icon.into_raw(),
            width,
            height,
        ))
        .tooltip("ClipSync")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main(tray.app_handle());
            }
        })
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => show_main(app),
            "ask" => show_assistant(app),
            "clipboard" => show_clipboard(app),
            "pause" => {
                let mut settings = app.state::<Desktop>().settings.lock().unwrap().clone();
                settings.paused = !settings.paused;
                if let Err(error) = save_settings(app.clone(), settings) {
                    eprintln!("{error}");
                }
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .build(app)?;

    if let Err(error) = app
        .global_shortcut()
        .on_shortcut("Ctrl+Shift+V", |app, _, event| {
            if event.state != ShortcutState::Pressed {
                return;
            }
            if let Some(popup) = app.get_webview_window("popup") {
                if popup.is_visible().unwrap_or(false) {
                    let _ = popup.hide();
                    return;
                }
                *app.state::<Desktop>().paste_target.lock().unwrap() = platform::foreground();
                let _ = popup.emit("popup-opened", ());
                let _ = popup.show();
                let _ = popup.set_focus();
            }
        })
    {
        *app.state::<Desktop>().capture_status.lock().unwrap() =
            Some(format!("Could not register Ctrl+Shift+V: {error}"));
    }
    if let Err(error) = app
        .global_shortcut()
        .on_shortcut("Ctrl+Shift+Space", |app, _, event| {
            if event.state == ShortcutState::Pressed {
                show_assistant(app);
            }
        })
    {
        eprintln!("Could not register Ctrl+Shift+Space: {error}");
    }
    if let Err(error) = app
        .global_shortcut()
        .on_shortcut("Ctrl+Alt+V", |app, _, event| {
            if event.state == ShortcutState::Pressed {
                show_clipboard(app);
            }
        })
    {
        eprintln!("Could not register Ctrl+Alt+V: {error}");
    }
    if let Err(error) = app
        .global_shortcut()
        .on_shortcut("Ctrl+Alt+K", |app, _, event| {
            if event.state == ShortcutState::Pressed {
                if let Err(error) = keep_newest(app) {
                    eprintln!("{error:#}");
                }
            }
        })
    {
        eprintln!("Could not register Ctrl+Alt+K: {error}");
    }
    if let Err(error) = capture::start(app.handle()) {
        *app.state::<Desktop>().capture_status.lock().unwrap() = Some(error.to_string());
    }
    ocr::start(app.handle());
    sync::start(app.handle());

    // Starting at login stays out of the way, unless the vault needs attention.
    let ready = app.state::<Desktop>().store.lock().unwrap().is_some();
    if !ready || !std::env::args().any(|argument| argument == HIDDEN) {
        show_main(app.handle());
    } else if let Some(window) = app.get_webview_window("main") {
        put_away(&window.as_ref().window());
    }
    Ok(())
}

fn main() {
    tauri::Builder::default()
        // Must be registered first. Opening ClipSync again shows the running one.
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            show_main(app)
        }))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec![HIDDEN]),
        ))
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .setup(|app| Ok(setup(app)?))
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                put_away(window);
            }
        })
        .invoke_handler(tauri::generate_handler![
            status,
            initialize,
            search,
            preview,
            keep,
            remove,
            copy,
            save_settings,
            run_ai,
            ai_chat,
            clipboard_items,
            add_text,
            set_clip_tags,
            set_clip_note,
            tags,
            save_out,
            boards,
            board_clips,
            edit_boards,
            image_text,
            copy_image_text,
            copy_combined,
            set_ai_key,
            ai_key_status,
            dismiss,
            sync::sync_status,
            sync::configure_sync,
            sync::pause_sync
        ])
        .build(tauri::generate_context!())
        .expect("Could not build ClipSync")
        .run(|app, event| {
            if let RunEvent::Exit = event {
                app.state::<Desktop>().clipboard.lock().unwrap().cleanup();
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocked_apps_match_with_or_without_exe() {
        let settings = Settings {
            blocked_apps: vec!["keepass".into(), "Vault.exe ".into()],
            ..Default::default()
        };
        assert!(settings.blocks("KeePass.exe"));
        assert!(settings.blocks("vault"));
        assert!(!settings.blocks("KeePassXC.exe"));
    }

    #[test]
    fn saving_never_replaces_a_file_or_leaves_the_folder() -> Result<()> {
        let folder = tempfile::tempdir()?;
        for text in ["one", "two"] {
            save_new(folder.path(), "../notes.md", text.as_bytes())?;
        }
        assert_eq!(fs::read(folder.path().join("notes.md"))?, b"one");
        assert_eq!(fs::read(folder.path().join("notes (2).md"))?, b"two");
        Ok(())
    }
}
