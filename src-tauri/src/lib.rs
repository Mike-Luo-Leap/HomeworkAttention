use std::{fs, io::Write, path::PathBuf};
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

fn window_position_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    let directory = app
        .path()
        .app_config_dir()
        .map_err(|error| format!("Unable to locate the application config directory: {error}"))?;
    fs::create_dir_all(&directory)
        .map_err(|error| format!("Unable to create the application config directory: {error}"))?;
    Ok(directory.join("WindowPosition.json"))
}

#[tauri::command]
fn restore_window_position(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    let path = window_position_file_path(&app)?;
    let content = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(format!("Unable to read the saved window position: {error}")),
    };
    let value: serde_json::Value = serde_json::from_str(&content)
        .map_err(|error| format!("Invalid saved window position: {error}"))?;
    let x = value
        .get("x")
        .and_then(serde_json::Value::as_i64)
        .and_then(|value| i32::try_from(value).ok())
        .ok_or_else(|| "Invalid saved window position x coordinate".to_string())?;
    let y = value
        .get("y")
        .and_then(serde_json::Value::as_i64)
        .and_then(|value| i32::try_from(value).ok())
        .ok_or_else(|| "Invalid saved window position y coordinate".to_string())?;
    let saved_width = value.get("width").and_then(serde_json::Value::as_u64);
    let saved_height = value.get("height").and_then(serde_json::Value::as_u64);
    if value.get("width").is_some() && saved_width.is_none()
        || value.get("height").is_some() && saved_height.is_none()
    {
        return Err("Invalid saved window size".to_string());
    }

    let monitors = window
        .available_monitors()
        .map_err(|error| format!("Unable to detect available monitors: {error}"))?;
    let primary_monitor = window
        .primary_monitor()
        .map_err(|error| format!("Unable to detect the primary monitor: {error}"))?;
    let monitor = monitors
        .iter()
        .find(|monitor| {
            let area = monitor.work_area();
            let x = i64::from(x);
            let y = i64::from(y);
            x >= i64::from(area.position.x)
                && y >= i64::from(area.position.y)
                && x < i64::from(area.position.x) + i64::from(area.size.width)
                && y < i64::from(area.position.y) + i64::from(area.size.height)
        })
        .or(primary_monitor.as_ref())
        .or_else(|| monitors.first());
    let Some(monitor) = monitor else {
        return Ok(());
    };

    let area = monitor.work_area();
    let current_size = window
        .inner_size()
        .map_err(|error| format!("Unable to determine the window size: {error}"))?;
    let min_width = (390.0 * monitor.scale_factor()).ceil() as u32;
    let min_height = (280.0 * monitor.scale_factor()).ceil() as u32;
    let width = saved_width
        .and_then(|size| u32::try_from(size).ok())
        .unwrap_or(current_size.width)
        .clamp(min_width.min(area.size.width), area.size.width);
    let height = saved_height
        .and_then(|size| u32::try_from(size).ok())
        .unwrap_or(current_size.height)
        .clamp(min_height.min(area.size.height), area.size.height);
    window
        .set_size(PhysicalSize::new(width, height))
        .map_err(|error| format!("Unable to restore the window size: {error}"))?;

    let min_x = i64::from(area.position.x);
    let min_y = i64::from(area.position.y);
    let max_x = (min_x + i64::from(area.size.width) - i64::from(width)).max(min_x);
    let max_y = (min_y + i64::from(area.size.height) - i64::from(height)).max(min_y);
    let position = PhysicalPosition::new(
        i64::from(x).clamp(min_x, max_x) as i32,
        i64::from(y).clamp(min_y, max_y) as i32,
    );
    window
        .set_position(position)
        .map_err(|error| format!("Unable to restore the window position: {error}"))
}

#[tauri::command]
fn save_window_position(
    app: AppHandle,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> Result<(), String> {
    let path = window_position_file_path(&app)?;
    let content = serde_json::to_string(&serde_json::json!({
        "x": x,
        "y": y,
        "width": width,
        "height": height
    }))
    .map_err(|error| format!("Unable to serialize the window position: {error}"))?;
    fs::write(path, content).map_err(|error| format!("Unable to save the window position: {error}"))
}

fn reveal_board(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        if let Err(error) = window.show() {
            eprintln!("Unable to show the homework board: {error}");
        }
        if let Err(error) = window.unminimize() {
            eprintln!("Unable to restore the homework board: {error}");
        }
        if let Err(error) = window.set_always_on_bottom(true) {
            eprintln!("Unable to pin the homework board to the desktop: {error}");
        }
    }
}

fn data_file_path(app: &AppHandle, name: &str) -> Result<PathBuf, String> {
    if !matches!(name, "Settings.json" | "Homework.json") {
        return Err("Unsupported data file".to_string());
    }

    let executable = std::env::current_exe()
        .map_err(|error| format!("Unable to locate the application folder: {error}"))?;
    let directory = executable
        .parent()
        .ok_or_else(|| "Unable to locate the application folder".to_string())?;
    let path = directory.join(name);

    if !path.exists() {
        let legacy_directory = app
            .path()
            .app_config_dir()
            .map_err(|error| format!("Unable to locate the legacy config directory: {error}"))?;
        let legacy_path = legacy_directory.join(name);
        if legacy_path.exists() {
            fs::copy(&legacy_path, &path).map_err(|error| {
                format!("Unable to migrate {name} to the application folder: {error}")
            })?;
        }
    }

    Ok(path)
}

#[tauri::command]
fn read_data_file(app: AppHandle, name: String) -> Result<Option<String>, String> {
    let path = data_file_path(&app, &name)?;
    match fs::read_to_string(path) {
        Ok(content) => Ok(Some(content)),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(format!("Unable to read {name}: {error}")),
    }
}

#[tauri::command]
fn write_data_file(app: AppHandle, name: String, content: String) -> Result<(), String> {
    let path = data_file_path(&app, &name)?;
    serde_json::from_str::<serde_json::Value>(&content)
        .map_err(|error| format!("Invalid JSON for {name}: {error}"))?;
    fs::write(path, content).map_err(|error| format!("Unable to write {name}: {error}"))
}

fn quick_export_directory(app: &AppHandle, configured_path: &str) -> Result<PathBuf, String> {
    let path = if configured_path.trim().is_empty() {
        app.path()
            .picture_dir()
            .map_err(|error| format!("Unable to locate the system Pictures directory: {error}"))?
    } else {
        PathBuf::from(configured_path.trim())
    };
    if !path.is_absolute() {
        return Err("快捷导出路径必须是绝对路径".to_string());
    }
    Ok(path)
}

#[tauri::command]
fn get_quick_export_path(app: AppHandle, configured_path: String) -> Result<String, String> {
    Ok(quick_export_directory(&app, &configured_path)?
        .to_string_lossy()
        .into_owned())
}

#[tauri::command]
fn save_export_image(
    app: AppHandle,
    image: Vec<u8>,
    configured_path: String,
    file_name: String,
    target_path: Option<String>,
) -> Result<String, String> {
    if !image.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Err("导出内容不是有效的 PNG 图片".to_string());
    }
    let file_name_path = PathBuf::from(&file_name);
    if file_name_path.file_name().and_then(|name| name.to_str()) != Some(file_name.as_str())
        || file_name_path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_none_or(|extension| !extension.eq_ignore_ascii_case("png"))
    {
        return Err("导出文件名必须是 PNG 文件名".to_string());
    }

    if let Some(target_path) = target_path {
        let mut path = PathBuf::from(target_path);
        if !path.is_absolute() {
            return Err("保存位置必须是绝对路径".to_string());
        }
        if path.extension().is_none() {
            path.set_extension("png");
        }
        if !path
            .extension()
            .and_then(|extension| extension.to_str())
            .is_some_and(|extension| extension.eq_ignore_ascii_case("png"))
        {
            return Err("保存的图片必须使用 PNG 格式".to_string());
        }
        fs::write(&path, image)
            .map_err(|error| format!("Unable to save the PNG image: {error}"))?;
        return Ok(path.to_string_lossy().into_owned());
    }

    let directory = quick_export_directory(&app, &configured_path)?;
    fs::create_dir_all(&directory)
        .map_err(|error| format!("Unable to create the quick export directory: {error}"))?;
    for suffix in 0..1000 {
        let filename = if suffix == 0 {
            file_name.clone()
        } else {
            format!("{}-{suffix}.png", file_name.trim_end_matches(".png"))
        };
        let path = directory.join(filename);
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(mut file) => {
                if let Err(error) = file.write_all(&image) {
                    let _ = fs::remove_file(&path);
                    return Err(format!("Unable to save the PNG image: {error}"));
                }
                return Ok(path.to_string_lossy().into_owned());
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("Unable to create the PNG image: {error}")),
        }
    }
    Err("Unable to create a unique PNG filename".to_string())
}

#[tauri::command]
fn exit_application(app: AppHandle) {
    app.exit(0);
}

#[tauri::command]
async fn open_popup_window(
    app: AppHandle,
    view: String,
    subject_id: Option<String>,
    expired_only: Option<bool>,
) -> Result<(), String> {
    let (label, title, url, width, height, min_width, min_height) = match view.as_str() {
        "settings" => (
            "settings".to_string(),
            "应用设置",
            "index.html?view=settings".to_string(),
            1000.0,
            720.0,
            520.0,
            420.0,
        ),
        "export" => (
            "export".to_string(),
            "导出作业图片",
            "index.html?view=export".to_string(),
            1000.0,
            720.0,
            820.0,
            560.0,
        ),
        "editor" => {
            let subject_id = subject_id.ok_or_else(|| "Missing homework subject id".to_string())?;
            let expired_only = expired_only.unwrap_or(false);
            if subject_id.len() != 36
                || !subject_id
                    .chars()
                    .all(|character| character.is_ascii_hexdigit() || character == '-')
            {
                return Err("Invalid homework subject id".to_string());
            }
            (
                if expired_only {
                    format!("editor-{subject_id}-expired")
                } else {
                    format!("editor-{subject_id}")
                },
                "布置作业",
                format!("index.html?view=editor&subjectId={subject_id}&expiredOnly={expired_only}"),
                900.0,
                620.0,
                520.0,
                420.0,
            )
        }
        _ => return Err("Unsupported popup window".to_string()),
    };

    if let Some(window) = app.get_webview_window(&label) {
        window
            .show()
            .map_err(|error| format!("Unable to show the popup window: {error}"))?;
        window
            .set_focus()
            .map_err(|error| format!("Unable to focus the popup window: {error}"))?;
        return Ok(());
    }

    WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(url.into()))
        .title(title)
        .inner_size(width, height)
        .min_inner_size(min_width, min_height)
        .resizable(true)
        .decorations(true)
        .skip_taskbar(true)
        .build()
        .map_err(|error| format!("Unable to open the popup window: {error}"))?;
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_autostart::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let open = MenuItem::with_id(app, "open", "显示作业板", true, None::<&str>)?;
            let quit = MenuItem::with_id(app, "quit", "退出应用", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            let icon = app.default_window_icon().cloned().ok_or_else(|| {
                std::io::Error::new(
                    std::io::ErrorKind::Other,
                    "The configured application icon is unavailable",
                )
            })?;

            TrayIconBuilder::new()
                .icon(icon)
                .tooltip("作业板")
                .menu(&menu)
                .show_menu_on_left_click(true)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => reveal_board(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .build(app)?;
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main" {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    if let Err(error) = window.hide() {
                        eprintln!("Unable to hide the homework board: {error}");
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            read_data_file,
            write_data_file,
            get_quick_export_path,
            save_export_image,
            exit_application,
            open_popup_window,
            restore_window_position,
            save_window_position
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
