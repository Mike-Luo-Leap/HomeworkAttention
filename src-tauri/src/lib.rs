mod cloud_share;
mod web_share;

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
    let min_width = (260.0 * monitor.scale_factor()).ceil() as u32;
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

fn fit_window_to_work_area(window: &WebviewWindow, horizontal_shift: i32) -> Result<(), String> {
    let monitor = match window.current_monitor() {
        Ok(Some(monitor)) => Some(monitor),
        _ => window.primary_monitor().map_err(|error| {
            format!("Unable to read the monitor that hosts the popup window: {error}")
        })?,
    };
    let Some(monitor) = monitor else {
        return Ok(());
    };
    let work_area = monitor.work_area();
    let size = window
        .inner_size()
        .map_err(|error| format!("Unable to read the popup window size: {error}"))?;
    let width = size.width.min(work_area.size.width);
    let height = size.height.min(work_area.size.height);
    window
        .set_size(PhysicalSize::new(width, height))
        .map_err(|error| format!("Unable to fit the popup window on screen: {error}"))?;
    let free_width = i32::try_from(work_area.size.width.saturating_sub(width)).unwrap_or(0);
    let free_height = i32::try_from(work_area.size.height.saturating_sub(height)).unwrap_or(0);
    let x = (work_area.position.x + free_width / 2 + horizontal_shift)
        .clamp(work_area.position.x, work_area.position.x + free_width);
    let y = work_area.position.y + free_height / 2;
    window
        .set_position(PhysicalPosition::new(x, y))
        .map_err(|error| format!("Unable to center the popup window: {error}"))?;
    Ok(())
}

#[repr(C)]
struct ComGuid {
    data1: u32,
    data2: u16,
    data3: u16,
    data4: [u8; 8],
}

/// Shows (or hides) the modern Windows 10/11 touch keyboard through the
/// undocumented `ITipInvocation` interface that the taskbar keyboard button uses.
fn toggle_windows_touch_keyboard(window_handle: isize) -> Result<(), String> {
    use std::ffi::c_void;
    use std::mem::transmute;

    #[link(name = "ole32")]
    extern "system" {
        fn CoInitializeEx(reserved: *const c_void, coinit: u32) -> i32;
        fn CoCreateInstance(
            class_id: *const ComGuid,
            outer: *const c_void,
            context: u32,
            interface_id: *const ComGuid,
            instance: *mut *mut c_void,
        ) -> i32;
    }

    // CLSID_UIHostNoLaunch and IID_ITipInvocation, as used by the Windows shell.
    const CLSID_UI_HOST_NO_LAUNCH: ComGuid = ComGuid {
        data1: 0x4ce5_76fa,
        data2: 0x83dc,
        data3: 0x4f88,
        data4: [0x95, 0x1c, 0x9d, 0x07, 0x82, 0xb4, 0xe3, 0x76],
    };
    const IID_ITIP_INVOCATION: ComGuid = ComGuid {
        data1: 0x37c9_94e7,
        data2: 0x432b,
        data3: 0x4834,
        data4: [0xa2, 0xf7, 0xdc, 0xe1, 0xf1, 0x3b, 0x83, 0x4b],
    };
    const COINIT_APARTMENTTHREADED: u32 = 0x2;
    const CLSCTX_INPROC_SERVER: u32 = 0x1;
    const RPC_E_CHANGED_MODE: i32 = -2147417850;

    unsafe {
        let init_result = CoInitializeEx(std::ptr::null(), COINIT_APARTMENTTHREADED);
        if init_result < 0 && init_result != RPC_E_CHANGED_MODE {
            return Err(format!("COM init failed (0x{:08X})", init_result as u32));
        }
        let mut instance: *mut c_void = std::ptr::null_mut();
        let create_result = CoCreateInstance(
            &CLSID_UI_HOST_NO_LAUNCH,
            std::ptr::null(),
            CLSCTX_INPROC_SERVER,
            &IID_ITIP_INVOCATION,
            &mut instance,
        );
        if create_result < 0 || instance.is_null() {
            return Err(format!(
                "touch keyboard COM object failed (0x{:08X})",
                create_result as u32
            ));
        }
        let vtable = *(instance as *mut *mut usize);
        let toggle: extern "system" fn(*mut c_void, isize) -> i32 = transmute(*vtable.add(3));
        let release: extern "system" fn(*mut c_void) -> u32 = transmute(*vtable.add(2));
        let toggle_result = toggle(instance, window_handle);
        release(instance);
        if toggle_result < 0 {
            return Err(format!(
                "touch keyboard toggle failed (0x{:08X})",
                toggle_result as u32
            ));
        }
    }
    Ok(())
}

fn launch_touch_keyboard_host() -> Result<(), String> {
    // Launching the touch keyboard host shows the modern keyboard without
    // toggling it off when it is already visible.
    let common_program_files = std::env::var("CommonProgramFiles")
        .map_err(|_| "CommonProgramFiles is not set".to_string())?;
    let touch_keyboard = PathBuf::from(common_program_files)
        .join("microsoft shared")
        .join("ink")
        .join("TabTip.exe");
    if !touch_keyboard.exists() {
        return Err(format!("{} is missing", touch_keyboard.display()));
    }
    tauri_plugin_opener::open_path(&touch_keyboard, None::<&str>)
        .map_err(|error| format!("TabTip.exe: {error}"))
}

fn launch_classic_keyboard(failures: &mut Vec<String>) -> Option<String> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(windir) = std::env::var("WINDIR") {
        candidates.push(PathBuf::from(windir).join("System32").join("osk.exe"));
    }
    candidates.push(PathBuf::from(r"C:\Windows\System32\osk.exe"));
    for candidate in candidates.iter().filter(|path| path.exists()) {
        match tauri_plugin_opener::open_path(candidate, None::<&str>) {
            Ok(()) => return Some("classic-keyboard".to_string()),
            Err(error) => failures.push(format!("osk.exe: {error}")),
        }
    }
    None
}

#[tauri::command]
fn open_onscreen_keyboard(window: WebviewWindow) -> Result<String, String> {
    let mut failures: Vec<String> = Vec::new();

    match window.hwnd() {
        Ok(handle) => match toggle_windows_touch_keyboard(handle.0 as isize) {
            Ok(()) => return Ok("touch-keyboard".to_string()),
            Err(error) => failures.push(error),
        },
        Err(error) => failures.push(format!("no window handle: {error}")),
    }

    if let Err(error) = launch_touch_keyboard_host() {
        failures.push(error);
    } else {
        return Ok("touch-keyboard-host".to_string());
    }

    if let Some(keyboard) = launch_classic_keyboard(&mut failures) {
        return Ok(keyboard);
    }

    Err(format!(
        "Unable to start the Windows on-screen keyboard: {}",
        failures.join("; ")
    ))
}

#[tauri::command]
fn set_window_rounded(window: WebviewWindow, rounded: bool) -> Result<(), String> {
    let handle = window
        .hwnd()
        .map_err(|error| format!("Unable to get window handle: {error}"))?;
    set_window_rounded_handle(handle.0 as isize, rounded)
}

#[cfg(target_os = "windows")]
fn set_window_rounded_handle(window_handle: isize, rounded: bool) -> Result<(), String> {
    use std::ffi::c_void;

    #[link(name = "dwmapi")]
    extern "system" {
        fn DwmSetWindowAttribute(
            hwnd: isize,
            attribute: u32,
            value: *const c_void,
            size: u32,
        ) -> i32;
    }

    const DWMWA_WINDOW_CORNER_PREFERENCE: u32 = 33;
    const DWMWCP_ROUND: u32 = 2;
    const DWMWCP_DONOTROUND: u32 = 1;
    let preference: u32 = if rounded {
        DWMWCP_ROUND
    } else {
        DWMWCP_DONOTROUND
    };
    let result = unsafe {
        DwmSetWindowAttribute(
            window_handle,
            DWMWA_WINDOW_CORNER_PREFERENCE,
            &preference as *const u32 as *const c_void,
            std::mem::size_of::<u32>() as u32,
        )
    };
    if result < 0 {
        return Err(format!(
            "DwmSetWindowAttribute failed (0x{:08X})",
            result as u32
        ));
    }
    Ok(())
}

#[cfg(not(target_os = "windows"))]
fn set_window_rounded_handle(_window_handle: isize, _rounded: bool) -> Result<(), String> {
    Ok(())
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
            700.0,
            520.0,
            520.0,
            420.0,
        ),
        "export" => (
            "export".to_string(),
            "导出作业图片",
            "index.html?view=export".to_string(),
            750.0,
            500.0,
            620.0,
            420.0,
        ),
        "editor" => {
            let subject_id = subject_id.ok_or_else(|| "Missing homework subject id".to_string())?;
            let expired_only = expired_only.unwrap_or(false);
            if expired_only {
                return Err("过期作业不可编辑".to_string());
            }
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
                720.0,
                500.0,
                520.0,
                460.0,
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
        .skip_taskbar(false)
        .build()
        .map_err(|error| format!("Unable to open the popup window: {error}"))
        .and_then(|window| {
            let horizontal_shift = if view == "editor" { -80 } else { 0 };
            fit_window_to_work_area(&window, horizontal_shift)
        })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            reveal_board(app);
            if let Some(window) = app.get_webview_window("main") {
                if let Err(error) = window.set_focus() {
                    eprintln!("Unable to focus the homework board: {error}");
                }
            }
        }))
        .plugin(tauri_plugin_autostart::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            app.manage(web_share::new_state());
            app.manage(cloud_share::new_state());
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
            open_onscreen_keyboard,
            open_popup_window,
            set_window_rounded,
            restore_window_position,
            save_window_position,
            web_share::start_web_share,
            web_share::update_web_share_snapshot,
            web_share::stop_web_share,
            web_share::get_web_share_status,
            cloud_share::start_cloud_share,
            cloud_share::update_cloud_share_snapshot,
            cloud_share::stop_cloud_share,
            cloud_share::get_cloud_share_status
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                let web_state = app_handle.state::<web_share::SharedWebShareState>();
                web_share::shutdown(web_state.inner());
                let cloud_state = app_handle.state::<cloud_share::SharedCloudShareState>();
                cloud_share::shutdown(app_handle, cloud_state.inner());
            }
        });
}
