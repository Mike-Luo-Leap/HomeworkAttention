use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
    net::{TcpListener, TcpStream},
    path::{Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, MutexGuard,
    },
    thread::{self, JoinHandle},
    time::Duration,
};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager, State};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

const CLOUDFLARED_SHA256: &str =
    "6957105acaf646bd45a85f651057bde93738a7124dc41d6324f8abfe530a7264";
// Pinned to the official 2026.12.2 release. The npm mirrors serve the same
// Cloudflare binary inside an npm tarball and are usually much faster to reach
// than GitHub releases; every download is verified against the official hash.
const CLOUDFLARED_SOURCES: &[(&str, bool, u64)] = &[
    (
        "https://registry.npmmirror.com/@camera.ui/cloudflared-win32-x64/-/cloudflared-win32-x64-2026.12.2.tgz",
        true,
        120,
    ),
    (
        "https://registry.npmjs.org/@camera.ui/cloudflared-win32-x64/-/cloudflared-win32-x64-2026.12.2.tgz",
        true,
        150,
    ),
    (
        "https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-windows-amd64.exe",
        false,
        300,
    ),
];
const CREATE_NO_WINDOW: u32 = 0x0800_0000;
const MAX_REQUEST_BYTES: usize = 8192;
const PRIMARY_RUNNING_MESSAGE: &str =
    "网页查看已开启，可在手机或电脑浏览器中打开以下地址（请勿公开转发）。";
const FALLBACK_RUNNING_MESSAGE: &str =
    "网页查看已开启（备用通道），可在手机或电脑浏览器中打开以下地址（请勿公开转发）。";

#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WebShareStatus {
    enabled: bool,
    phase: String,
    public_url: String,
    local_url: String,
    message: String,
}

impl WebShareStatus {
    fn from_state(state: &WebShareState) -> Self {
        Self {
            enabled: state.enabled,
            phase: state.phase.clone(),
            public_url: state.public_url.clone(),
            local_url: state.local_url.clone(),
            message: state.message.clone(),
        }
    }
}

struct ShareSnapshot {
    svg: String,
    title: String,
}

pub struct WebShareState {
    enabled: bool,
    phase: String,
    message: String,
    public_url: String,
    local_url: String,
    port: Option<u16>,
    snapshot: Arc<Mutex<Option<ShareSnapshot>>>,
    server_stop: Option<Arc<AtomicBool>>,
    server_thread: Option<JoinHandle<()>>,
    tunnel: Option<Child>,
    generation: u64,
}

impl Default for WebShareState {
    fn default() -> Self {
        Self {
            enabled: false,
            phase: "stopped".to_string(),
            message: String::new(),
            public_url: String::new(),
            local_url: String::new(),
            port: None,
            snapshot: Arc::new(Mutex::new(None)),
            server_stop: None,
            server_thread: None,
            tunnel: None,
            generation: 0,
        }
    }
}

pub type SharedWebShareState = Arc<Mutex<WebShareState>>;

pub fn new_state() -> SharedWebShareState {
    Arc::new(Mutex::new(WebShareState::default()))
}

fn lock_share(shared: &SharedWebShareState) -> MutexGuard<'_, WebShareState> {
    shared.lock().unwrap_or_else(|error| error.into_inner())
}

fn emit_status(app: &AppHandle, status: &WebShareStatus) {
    let _ = app.emit("web-share-status", status.clone());
}

fn command_no_window(program: &str) -> Command {
    let mut command = Command::new(program);
    #[cfg(target_os = "windows")]
    command.creation_flags(CREATE_NO_WINDOW);
    command
}

fn escape_html(value: &str) -> String {
    let mut result = String::with_capacity(value.len());
    for character in value.chars() {
        match character {
            '&' => result.push_str("&amp;"),
            '<' => result.push_str("&lt;"),
            '>' => result.push_str("&gt;"),
            '"' => result.push_str("&quot;"),
            '\'' => result.push_str("&#39;"),
            _ => result.push(character),
        }
    }
    result
}

fn render_share_page(title: &str) -> String {
    let safe_title = escape_html(title);
    format!(
        r#"<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light">
<title>{safe_title} - 今日作业</title>
<style>
*{{box-sizing:border-box}}
body{{margin:0;min-height:100vh;padding:22px 14px 34px;background:#edf4fc;color:#243544;font-family:"Segoe UI","Microsoft YaHei",sans-serif;display:flex;flex-direction:column;align-items:center}}
header{{width:min(100%,960px);display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:14px;padding:0 4px}}
h1{{margin:0;font-size:20px;font-weight:650}}
.hint{{color:#6d7d8d;font-size:12px;white-space:nowrap}}
main{{width:min(100%,960px);display:flex;justify-content:center}}
img{{display:block;width:auto;max-width:100%;height:auto;border-radius:8px;box-shadow:0 8px 28px rgb(23 64 101 / 12%)}}
footer{{margin-top:14px;color:#7d8b98;font-size:12px;text-align:center}}
@media (max-width:520px){{body{{padding:14px 10px 24px}}h1{{font-size:17px}}}}
</style>
</head>
<body>
<header><h1>{safe_title}</h1><span class="hint">今日作业 · 自动更新</span></header>
<main><img id="board" src="board.svg" alt="今日作业"></main>
<footer>页面每 30 秒自动获取最新作业内容</footer>
<script>setInterval(function(){{document.getElementById('board').src='board.svg?t='+Date.now();}},30000);</script>
</body>
</html>"#
    )
}

struct HttpResponse {
    status_line: &'static str,
    content_type: &'static str,
    extra_headers: String,
    body: Vec<u8>,
}

impl HttpResponse {
    fn text(status_line: &'static str, body: &str, extra_headers: &str) -> Self {
        Self {
            status_line,
            content_type: "text/plain; charset=utf-8",
            extra_headers: extra_headers.to_string(),
            body: body.as_bytes().to_vec(),
        }
    }

    fn html(status_line: &'static str, body: String) -> Self {
        Self {
            status_line,
            content_type: "text/html; charset=utf-8",
            extra_headers: String::new(),
            body: body.into_bytes(),
        }
    }

    fn svg(body: &str) -> Self {
        Self {
            status_line: "200 OK",
            content_type: "image/svg+xml; charset=utf-8",
            extra_headers: String::new(),
            body: body.as_bytes().to_vec(),
        }
    }

}

fn route_request(
    method: &str,
    target: &str,
    snapshot: &Arc<Mutex<Option<ShareSnapshot>>>,
) -> HttpResponse {
    if method != "GET" && method != "HEAD" {
        return HttpResponse::text("405 Method Not Allowed", "Method Not Allowed", "Allow: GET, HEAD\r\n");
    }
    let path = target.split('?').next().unwrap_or("");
    let is_page = path == "/";
    let is_svg = path == "/board.svg";
    if !is_page && !is_svg {
        return HttpResponse::text("404 Not Found", "Not Found", "");
    }
    let snapshot = snapshot
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .as_ref()
        .map(|snapshot| (snapshot.svg.clone(), snapshot.title.clone()));
    let Some((svg, title)) = snapshot else {
        return HttpResponse::text("503 Service Unavailable", "正在准备作业内容…", "Retry-After: 2\r\n");
    };
    if is_svg {
        HttpResponse::svg(&svg)
    } else {
        HttpResponse::html("200 OK", render_share_page(&title))
    }
}

fn handle_http_client(
    mut stream: TcpStream,
    snapshot: &Arc<Mutex<Option<ShareSnapshot>>>,
) -> std::io::Result<()> {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
    let _ = stream.set_write_timeout(Some(Duration::from_secs(5)));
    let mut request = Vec::new();
    let mut chunk = [0u8; 2048];
    loop {
        let read = stream.read(&mut chunk)?;
        if read == 0 {
            break;
        }
        request.extend_from_slice(&chunk[..read]);
        if request.windows(4).any(|window| window == b"\r\n\r\n")
            || request.len() >= MAX_REQUEST_BYTES
        {
            break;
        }
    }
    if request.is_empty() {
        return Ok(());
    }
    let request_text = String::from_utf8_lossy(&request);
    let request_line = request_text.lines().next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let target = parts.next().unwrap_or("");
    let response = route_request(method, target, snapshot);
    let is_head = method == "HEAD";
    let content_length = response.body.len();
    let header = format!(
        "HTTP/1.1 {}\r\nContent-Type: {}\r\nContent-Length: {content_length}\r\nCache-Control: no-store, no-cache, must-revalidate, max-age=0\r\nPragma: no-cache\r\nExpires: 0\r\nX-Content-Type-Options: nosniff\r\nReferrer-Policy: no-referrer\r\nContent-Security-Policy: default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'\r\n{}Connection: close\r\n\r\n",
        response.status_line, response.content_type, response.extra_headers
    );
    stream.write_all(header.as_bytes())?;
    if !is_head {
        stream.write_all(&response.body)?;
    }
    stream.flush()
}

fn spawn_http_server(
    snapshot: Arc<Mutex<Option<ShareSnapshot>>>,
    stop: Arc<AtomicBool>,
) -> Result<(u16, JoinHandle<()>), String> {
    let listener = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|error| format!("无法启动本地网页服务：{error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| format!("无法读取本地网页服务端口：{error}"))?
        .port();
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("无法配置本地网页服务：{error}"))?;
    let thread_handle = thread::spawn(move || {
        while !stop.load(Ordering::Relaxed) {
            match listener.accept() {
                Ok((stream, _)) => {
                    // On Windows, accepted sockets inherit the listener's non-blocking
                    // mode. A tunnel proxy may connect first and send the request only
                    // after the TCP handshake completes, so force blocking reads.
                    let _ = stream.set_nonblocking(false);
                    let request_snapshot = Arc::clone(&snapshot);
                    thread::spawn(move || {
                        let _ = handle_http_client(stream, &request_snapshot);
                    });
                }
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(35));
                }
                Err(_) => {
                    thread::sleep(Duration::from_millis(100));
                }
            }
        }
    });
    Ok((port, thread_handle))
}

fn find_cloudflared() -> Option<PathBuf> {
    let executable_name = if cfg!(target_os = "windows") {
        "cloudflared.exe"
    } else {
        "cloudflared"
    };
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(executable) = std::env::current_exe() {
        if let Some(directory) = executable.parent() {
            candidates.push(directory.join(executable_name));
        }
    }
    if let Some(found) = candidates.into_iter().find(|path| path.is_file()) {
        return Some(found);
    }
    let path_variable = std::env::var_os("PATH")?;
    std::env::split_paths(&path_variable)
        .map(|directory| directory.join(executable_name))
        .find(|path| path.is_file())
}

fn strip_ansi(value: &str) -> String {
    let mut output = String::with_capacity(value.len());
    let mut characters = value.chars().peekable();
    while let Some(character) = characters.next() {
        if character == '\u{1b}' && characters.peek() == Some(&'[') {
            characters.next();
            for next in characters.by_ref() {
                if ('@'..='~').contains(&next) {
                    break;
                }
            }
        } else {
            output.push(character);
        }
    }
    output
}

fn summarize_line(line: &str) -> String {
    strip_ansi(line).trim().chars().take(180).collect()
}

fn extract_tunnel_url(line: &str) -> Option<String> {
    let cleaned = strip_ansi(line);
    let mut search_from = 0;
    while let Some(relative) = cleaned[search_from..].find("https://") {
        let start = search_from + relative;
        let rest = &cleaned[start..];
        let end = rest
            .find(|character: char| {
                character.is_whitespace()
                    || matches!(character, '"' | '\'' | ')' | ']' | '>' | ',' | ';')
            })
            .unwrap_or(rest.len());
        let candidate = rest[..end].trim_end_matches('.');
        if let Some(authority) = candidate.strip_prefix("https://") {
            let host = authority
                .split('/')
                .next()
                .unwrap_or("")
                .to_ascii_lowercase();
            if let Some(subdomain) = host.strip_suffix(".trycloudflare.com") {
                if !subdomain.is_empty()
                    && !subdomain.contains('.')
                    && subdomain != "api"
                    && subdomain != "www"
                {
                    return Some(format!("https://{host}"));
                }
            }
        }
        search_from = start + "https://".len();
    }
    None
}

fn valid_lhr_host(value: &str) -> Option<String> {
    let trimmed = value.trim();
    let trimmed = trimmed.strip_prefix("https://").unwrap_or(trimmed);
    let trimmed = trimmed.trim_end_matches('/');
    let host = trimmed.split('/').next().unwrap_or("").to_ascii_lowercase();
    let subdomain = host.strip_suffix(".lhr.life")?;
    let labels_valid = subdomain.split('.').all(|label| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .chars()
                .all(|character| character.is_ascii_lowercase() || character.is_ascii_digit() || character == '-')
    });
    if !labels_valid || host.len() > 180 {
        return None;
    }
    Some(host)
}

fn extract_localhost_run_url(line: &str) -> Option<String> {
    let trimmed = line.trim();
    if trimmed.starts_with('{') {
        if let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) {
            let candidates = [
                value.pointer("/data/address").and_then(|value| value.as_str()),
                value.get("subject").and_then(|value| value.as_str()),
            ];
            for candidate in candidates.into_iter().flatten() {
                if let Some(host) = valid_lhr_host(candidate) {
                    return Some(format!("https://{host}"));
                }
            }
        }
    }
    let cleaned = strip_ansi(line);
    let mut search_from = 0;
    while let Some(relative) = cleaned[search_from..].find("https://") {
        let start = search_from + relative;
        let rest = &cleaned[start..];
        let end = rest
            .find(|character: char| {
                character.is_whitespace()
                    || matches!(character, '"' | '\'' | ')' | ']' | '>' | ',' | ';' | '\\')
            })
            .unwrap_or(rest.len());
        let candidate = rest[..end].trim_end_matches('.');
        if let Some(host) = valid_lhr_host(candidate) {
            return Some(format!("https://{host}"));
        }
        search_from = start + "https://".len();
    }
    None
}

fn build_share_url(base: &str) -> String {
    format!("{}/", base.trim_end_matches('/'))
}

fn tunnel_failure_message(last_line: &str) -> String {
    let lower = last_line.to_ascii_lowercase();
    if last_line.contains("429") || lower.contains("too many requests") {
        "Cloudflare 暂时限制了当前网络的快速隧道请求（429）".to_string()
    } else if last_line.is_empty() || last_line.contains("trycloudflare.com") {
        "Cloudflare Tunnel 已断开".to_string()
    } else {
        format!("Cloudflare Tunnel 已断开：{last_line}")
    }
}

fn find_ssh() -> Option<PathBuf> {
    let executable_name = if cfg!(target_os = "windows") {
        "ssh.exe"
    } else {
        "ssh"
    };
    if let Some(path_variable) = std::env::var_os("PATH") {
        if let Some(found) = std::env::split_paths(&path_variable)
            .map(|directory| directory.join(executable_name))
            .find(|path| path.is_file())
        {
            return Some(found);
        }
    }
    #[cfg(target_os = "windows")]
    {
        if let Some(system_root) = std::env::var_os("SystemRoot") {
            let candidate = PathBuf::from(system_root)
                .join("System32")
                .join("OpenSSH")
                .join("ssh.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn cloudflared_checksum_matches(path: &Path) -> bool {
    let Ok(mut file) = fs::File::open(path) else {
        return false;
    };
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; 64 * 1024];
    loop {
        match file.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => hasher.update(&buffer[..read]),
            Err(_) => return false,
        }
    }
    format!("{:x}", hasher.finalize()).eq_ignore_ascii_case(CLOUDFLARED_SHA256)
}

fn is_cancelled(shared: &SharedWebShareState, generation: u64) -> bool {
    let state = lock_share(shared);
    state.generation != generation || !state.enabled
}

fn run_download_command(
    shared: &SharedWebShareState,
    generation: u64,
    mut command: Command,
    label: &str,
) -> Result<(), String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|error| format!("无法启动下载 Cloudflare Tunnel 组件：{error}"))?;
    loop {
        if is_cancelled(shared, generation) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("已停止".to_string());
        }
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => thread::sleep(Duration::from_millis(80)),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("{label}：{error}"));
            }
        }
    }
    let output = child
        .wait_with_output()
        .map_err(|error| format!("{label}：{error}"))?;
    if output.status.success() {
        Ok(())
    } else {
        let detail = String::from_utf8_lossy(&output.stderr);
        let detail = detail.trim().chars().take(140).collect::<String>();
        Err(if detail.is_empty() {
            label.to_string()
        } else {
            format!("{label}（{detail}）")
        })
    }
}

fn cleanup_cloudflared_downloads(directory: &Path) {
    let _ = fs::remove_file(directory.join("cloudflared-package.tgz"));
    let _ = fs::remove_file(directory.join("cloudflared.download.tmp"));
    let _ = fs::remove_dir_all(directory.join("cloudflared-extract"));
}

fn ensure_cloudflared(
    app: &AppHandle,
    shared: &SharedWebShareState,
    generation: u64,
) -> Result<PathBuf, String> {
    if let Some(path) = find_cloudflared() {
        return Ok(path);
    }
    let directory = app
        .path()
        .app_config_dir()
        .map_err(|error| format!("无法定位应用数据目录：{error}"))?;
    fs::create_dir_all(&directory).map_err(|error| format!("无法创建应用数据目录：{error}"))?;
    let executable_name = if cfg!(target_os = "windows") {
        "cloudflared.exe"
    } else {
        "cloudflared"
    };
    let target = directory.join(executable_name);
    if target.is_file() {
        if cloudflared_checksum_matches(&target) {
            return Ok(target);
        }
        let _ = fs::remove_file(&target);
    }
    if !cfg!(target_os = "windows") {
        return Err(
            "未找到 Cloudflare Tunnel 组件（cloudflared），请先安装后重试。".to_string(),
        );
    }
    cleanup_cloudflared_downloads(&directory);
    let archive = directory.join("cloudflared-package.tgz");
    let temporary = directory.join("cloudflared.download.tmp");
    let extract_dir = directory.join("cloudflared-extract");

    {
        let mut state = lock_share(shared);
        if state.generation != generation || !state.enabled {
            return Err("已停止".to_string());
        }
        state.phase = "downloading".to_string();
        state.message = "首次使用，正在下载 Cloudflare Tunnel 组件…".to_string();
        let status = WebShareStatus::from_state(&state);
        drop(state);
        emit_status(app, &status);
    }

    let mut last_error = String::new();
    for (index, (url, is_archive, max_seconds)) in CLOUDFLARED_SOURCES.iter().enumerate() {
        if is_cancelled(shared, generation) {
            cleanup_cloudflared_downloads(&directory);
            return Err("已停止".to_string());
        }
        if index > 0 {
            let mut state = lock_share(shared);
            if state.generation != generation || !state.enabled {
                drop(state);
                cleanup_cloudflared_downloads(&directory);
                return Err("已停止".to_string());
            }
            state.message = format!(
                "默认下载源不可用，正在从备用地址下载 Cloudflare Tunnel 组件（{}/{}）…",
                index + 1,
                CLOUDFLARED_SOURCES.len()
            );
            let status = WebShareStatus::from_state(&state);
            drop(state);
            emit_status(app, &status);
        }
        cleanup_cloudflared_downloads(&directory);
        let destination = if *is_archive { &archive } else { &temporary };
        let max_time = max_seconds.to_string();
        let mut command = command_no_window("curl.exe");
        command.args([
            "-fL",
            "--retry",
            "1",
            "--connect-timeout",
            "15",
            "--max-time",
            &max_time,
            "-sS",
            "-o",
            &destination.to_string_lossy(),
            url,
        ]);
        if let Err(error) =
            run_download_command(shared, generation, command, "下载 Cloudflare Tunnel 组件失败")
        {
            cleanup_cloudflared_downloads(&directory);
            if error == "已停止" {
                return Err(error);
            }
            last_error = error;
            continue;
        }

        let candidate = if *is_archive {
            let _ = fs::remove_dir_all(&extract_dir);
            if let Err(error) = fs::create_dir_all(&extract_dir) {
                cleanup_cloudflared_downloads(&directory);
                last_error = format!("无法解压 Cloudflare Tunnel 组件：{error}");
                continue;
            }
            let mut tar_command = command_no_window("tar.exe");
            tar_command.args([
                "-xf",
                &archive.to_string_lossy(),
                "-C",
                &extract_dir.to_string_lossy(),
                "package/cloudflared.exe",
            ]);
            let extract_result = tar_command
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::piped())
                .output();
            let extracted = extract_dir.join("package").join("cloudflared.exe");
            let extract_ok = match extract_result {
                Ok(output) if output.status.success() => extracted.is_file(),
                Ok(output) => {
                    let detail = String::from_utf8_lossy(&output.stderr);
                    let detail = detail.trim().chars().take(140).collect::<String>();
                    last_error = if detail.is_empty() {
                        "无法解压 Cloudflare Tunnel 组件".to_string()
                    } else {
                        format!("无法解压 Cloudflare Tunnel 组件（{detail}）")
                    };
                    cleanup_cloudflared_downloads(&directory);
                    continue;
                }
                Err(error) => {
                    last_error = format!("无法解压 Cloudflare Tunnel 组件：{error}");
                    cleanup_cloudflared_downloads(&directory);
                    continue;
                }
            };
            if !extract_ok || !cloudflared_checksum_matches(&extracted) {
                cleanup_cloudflared_downloads(&directory);
                last_error = "下载到的 Cloudflare Tunnel 组件校验失败".to_string();
                continue;
            }
            if let Err(error) = fs::rename(&extracted, &temporary) {
                cleanup_cloudflared_downloads(&directory);
                last_error = format!("无法保存 Cloudflare Tunnel 组件：{error}");
                continue;
            }
            &temporary
        } else {
            if !cloudflared_checksum_matches(&temporary) {
                cleanup_cloudflared_downloads(&directory);
                last_error = "下载到的 Cloudflare Tunnel 组件校验失败".to_string();
                continue;
            }
            &temporary
        };

        if cloudflared_checksum_matches(candidate) {
            if let Err(error) = fs::rename(candidate, &target) {
                cleanup_cloudflared_downloads(&directory);
                last_error = format!("无法保存 Cloudflare Tunnel 组件：{error}");
                continue;
            }
            cleanup_cloudflared_downloads(&directory);
            let mut state = lock_share(shared);
            if state.generation != generation || !state.enabled {
                return Err("已停止".to_string());
            }
            state.phase = "starting".to_string();
            state.message = "正在启动 Cloudflare Tunnel…".to_string();
            let status = WebShareStatus::from_state(&state);
            drop(state);
            emit_status(app, &status);
            return Ok(target);
        }
        cleanup_cloudflared_downloads(&directory);
        last_error = "下载到的 Cloudflare Tunnel 组件校验失败".to_string();
    }

    cleanup_cloudflared_downloads(&directory);
    Err(if last_error.is_empty() {
        "自动下载 Cloudflare Tunnel 组件失败。请检查网络后重试，或手动下载 cloudflared-windows-amd64.exe 放到程序目录并重命名为 cloudflared.exe。".to_string()
    } else {
        format!("{last_error}。请检查网络后重试，或手动下载 cloudflared-windows-amd64.exe 放到程序目录并重命名为 cloudflared.exe。")
    })
}

fn fail_tunnel(
    app: &AppHandle,
    shared: &SharedWebShareState,
    generation: u64,
    message: String,
) {
    let status = {
        let mut state = lock_share(shared);
        if state.generation != generation || !state.enabled {
            return;
        }
        state.phase = "error".to_string();
        state.message = message;
        state.public_url.clear();
        WebShareStatus::from_state(&state)
    };
    emit_status(app, &status);
}

fn set_starting_status(
    app: &AppHandle,
    shared: &SharedWebShareState,
    generation: u64,
    message: &str,
) -> bool {
    let status = {
        let mut state = lock_share(shared);
        if state.generation != generation || !state.enabled {
            return false;
        }
        state.phase = "starting".to_string();
        state.public_url.clear();
        state.message = message.to_string();
        WebShareStatus::from_state(&state)
    };
    emit_status(app, &status);
    true
}

fn publish_tunnel_url(
    app: &AppHandle,
    shared: &SharedWebShareState,
    generation: u64,
    base_url: &str,
    message: &str,
) -> bool {
    let status = {
        let mut state = lock_share(shared);
        if state.generation != generation || !state.enabled {
            return false;
        }
        let public_url = build_share_url(base_url);
        if state.phase == "running" && state.public_url == public_url {
            return true;
        }
        state.public_url = public_url;
        state.phase = "running".to_string();
        state.message = message.to_string();
        WebShareStatus::from_state(&state)
    };
    emit_status(app, &status);
    true
}

fn take_attempt_child(
    shared: &SharedWebShareState,
    generation: u64,
) -> Option<Option<Child>> {
    let mut state = lock_share(shared);
    if state.generation != generation || !state.enabled {
        return None;
    }
    Some(state.tunnel.take())
}

enum TunnelAttempt {
    Cancelled,
    Exited { published: bool, message: String },
}

fn run_cloudflared_attempt(
    app: &AppHandle,
    shared: &SharedWebShareState,
    generation: u64,
    port: u16,
) -> TunnelAttempt {
    let cloudflared = match ensure_cloudflared(app, shared, generation) {
        Ok(path) => path,
        Err(message) => {
            return if message == "已停止" {
                TunnelAttempt::Cancelled
            } else {
                TunnelAttempt::Exited {
                    published: false,
                    message,
                }
            };
        }
    };

    {
        let state = lock_share(shared);
        if state.generation != generation || !state.enabled {
            return TunnelAttempt::Cancelled;
        }
    }

    let local_url = format!("http://127.0.0.1:{port}");
    let mut command = command_no_window(&cloudflared.to_string_lossy());
    command
        .args([
            "tunnel",
            "--no-autoupdate",
            "--protocol",
            "http2",
            "--url",
            &local_url,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return TunnelAttempt::Exited {
                published: false,
                message: format!("无法启动 Cloudflare Tunnel：{error}"),
            };
        }
    };
    let stderr = child.stderr.take();
    {
        let mut state = lock_share(shared);
        if state.generation != generation || !state.enabled {
            drop(state);
            let _ = child.kill();
            let _ = child.wait();
            return TunnelAttempt::Cancelled;
        }
        state.tunnel = Some(child);
    }

    let mut last_line = String::new();
    let mut published = false;
    if let Some(stderr) = stderr {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            let summary = summarize_line(&line);
            if !summary.is_empty() {
                last_line = summary;
            }
            if let Some(url) = extract_tunnel_url(&line) {
                if publish_tunnel_url(
                    app,
                    shared,
                    generation,
                    &url,
                    PRIMARY_RUNNING_MESSAGE,
                ) {
                    published = true;
                }
            }
        }
    }

    let message = tunnel_failure_message(&last_line);
    let Some(child) = take_attempt_child(shared, generation) else {
        return TunnelAttempt::Cancelled;
    };
    if let Some(mut child) = child {
        let _ = child.kill();
        let _ = child.wait();
    }
    TunnelAttempt::Exited {
        published,
        message,
    }
}

fn run_localhost_run_attempt(
    app: &AppHandle,
    shared: &SharedWebShareState,
    generation: u64,
    port: u16,
) -> TunnelAttempt {
    let Some(ssh) = find_ssh() else {
        return TunnelAttempt::Exited {
            published: false,
            message: "备用通道不可用：未找到系统自带的 SSH 客户端（ssh）".to_string(),
        };
    };
    let known_hosts = app
        .path()
        .app_config_dir()
        .map(|directory| {
            let _ = fs::create_dir_all(&directory);
            directory.join("localhost_run_known_hosts")
        })
        .unwrap_or_else(|_| {
            std::env::temp_dir().join("homework-attention-localhost-run-known-hosts")
        });
    let remote_forward = format!("80:127.0.0.1:{port}");
    let known_hosts_option = format!("UserKnownHostsFile={}", known_hosts.to_string_lossy());
    let mut command = command_no_window(&ssh.to_string_lossy());
    command
        .args([
            "-o",
            "BatchMode=yes",
            "-o",
            "StrictHostKeyChecking=accept-new",
            "-o",
            &known_hosts_option,
            "-o",
            "ConnectTimeout=10",
            "-o",
            "ServerAliveInterval=15",
            "-o",
            "ServerAliveCountMax=3",
            "-o",
            "ExitOnForwardFailure=yes",
            "-R",
            &remote_forward,
            "nokey@localhost.run",
            "--",
            "--output",
            "json",
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            return TunnelAttempt::Exited {
                published: false,
                message: format!("备用通道启动失败：{error}"),
            };
        }
    };
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    {
        let mut state = lock_share(shared);
        if state.generation != generation || !state.enabled {
            drop(state);
            let _ = child.kill();
            let _ = child.wait();
            return TunnelAttempt::Cancelled;
        }
        state.tunnel = Some(child);
    }

    let stderr_thread = stderr.map(|stderr| {
        thread::spawn(move || {
            let mut last_line = String::new();
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                let summary = summarize_line(&line);
                if !summary.is_empty()
                    && !summary.chars().all(|character| {
                        character == '=' || character.is_whitespace()
                    })
                {
                    last_line = summary;
                }
            }
            last_line
        })
    });

    let mut published = false;
    let mut last_line = String::new();
    if let Some(stdout) = stdout {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let summary = summarize_line(&line);
            if !summary.is_empty() && !summary.starts_with('{') {
                last_line = summary;
            }
            if let Some(url) = extract_localhost_run_url(&line) {
                if publish_tunnel_url(
                    app,
                    shared,
                    generation,
                    &url,
                    FALLBACK_RUNNING_MESSAGE,
                ) {
                    published = true;
                }
            }
        }
    }

    let Some(child) = take_attempt_child(shared, generation) else {
        if let Some(handle) = stderr_thread {
            let _ = handle.join();
        }
        return TunnelAttempt::Cancelled;
    };
    if let Some(mut child) = child {
        let _ = child.kill();
        let _ = child.wait();
    }
    let stderr_last = stderr_thread
        .and_then(|handle| handle.join().ok())
        .unwrap_or_default();
    let detail = if stderr_last.is_empty() {
        last_line
    } else {
        stderr_last
    };
    let message = if detail.is_empty() {
        "备用通道已断开，请点击重试或重新开启".to_string()
    } else {
        format!("备用通道连接失败：{detail}")
    };
    TunnelAttempt::Exited {
        published,
        message,
    }
}

fn run_tunnel_worker(app: AppHandle, shared: SharedWebShareState, generation: u64, port: u16) {
    let (primary_published, primary_message) =
        match run_cloudflared_attempt(&app, &shared, generation, port) {
            TunnelAttempt::Cancelled => return,
            TunnelAttempt::Exited {
                published,
                message,
            } => (published, message),
        };
    if is_cancelled(&shared, generation) {
        return;
    }

    let switching_message = if primary_message.contains("429") {
        "Cloudflare 通道暂时限流（429），正在自动切换到备用通道…"
    } else if primary_published {
        "Cloudflare 通道已断开，正在自动切换到备用通道…"
    } else {
        "Cloudflare 通道暂时不可用，正在自动切换到备用通道…"
    };
    if !set_starting_status(&app, &shared, generation, switching_message) {
        return;
    }

    let (fallback_published, fallback_message) =
        match run_localhost_run_attempt(&app, &shared, generation, port) {
            TunnelAttempt::Cancelled => return,
            TunnelAttempt::Exited {
                published,
                message,
            } => (published, message),
        };
    if is_cancelled(&shared, generation) {
        return;
    }

    let message = if fallback_published {
        fallback_message
    } else {
        let primary_message = primary_message.trim().trim_end_matches(['。', '；', ';']);
        format!("{primary_message}；{fallback_message}")
    };
    fail_tunnel(&app, &shared, generation, message);
}

fn stop_internal(shared: &SharedWebShareState) -> WebShareStatus {
    let (server_stop, server_thread, tunnel_child) = {
        let mut state = lock_share(shared);
        state.enabled = false;
        state.generation = state.generation.wrapping_add(1);
        state.phase = "stopped".to_string();
        state.message = String::new();
        state.public_url.clear();
        state.local_url.clear();
        state.port = None;
        let server_stop = state.server_stop.take();
        let server_thread = state.server_thread.take();
        let tunnel_child = state.tunnel.take();
        if let Some(stop) = &server_stop {
            stop.store(true, Ordering::Relaxed);
        }
        (server_stop, server_thread, tunnel_child)
    };
    drop(server_stop);
    if let Some(mut child) = tunnel_child {
        let _ = child.kill();
        let _ = child.wait();
    }
    if let Some(thread) = server_thread {
        let _ = thread.join();
    }
    let state = lock_share(shared);
    WebShareStatus::from_state(&state)
}

#[tauri::command]
pub fn start_web_share(
    app: AppHandle,
    state: State<'_, SharedWebShareState>,
    svg: String,
    title: String,
    force: Option<bool>,
) -> WebShareStatus {
    let shared = state.inner().clone();
    let title = title.trim();
    let title = if title.is_empty() { "作业" } else { title }.to_string();
    let svg = svg.trim().to_string();
    if !svg.starts_with("<svg") {
        let status = {
            let mut state = lock_share(&shared);
            state.enabled = true;
            state.phase = "error".to_string();
            state.message = "无法生成作业网页内容。".to_string();
            WebShareStatus::from_state(&state)
        };
        emit_status(&app, &status);
        return status;
    }

    {
        let state = lock_share(&shared);
        *state
            .snapshot
            .lock()
            .unwrap_or_else(|error| error.into_inner()) = Some(ShareSnapshot { svg, title });
    }

    let should_reuse = {
        let state = lock_share(&shared);
        state.enabled
            && state.server_thread.is_some()
            && (state.phase != "error" || force != Some(true))
    };
    if should_reuse {
        let state = lock_share(&shared);
        return WebShareStatus::from_state(&state);
    }

    let _ = stop_internal(&shared);

    let (generation, port, status) = {
        let mut state = lock_share(&shared);
        state.enabled = true;
        state.generation = state.generation.wrapping_add(1);
        let generation = state.generation;
        state.phase = "starting".to_string();
        state.message = "正在启动本地网页服务…".to_string();
        state.public_url.clear();
        state.local_url.clear();
        let stop = Arc::new(AtomicBool::new(false));
        match spawn_http_server(Arc::clone(&state.snapshot), Arc::clone(&stop)) {
            Ok((port, thread_handle)) => {
                state.port = Some(port);
                let local_url = build_share_url(&format!("http://127.0.0.1:{port}"));
                state.local_url = local_url;
                state.server_stop = Some(stop);
                state.server_thread = Some(thread_handle);
                let status = WebShareStatus::from_state(&state);
                (generation, port, status)
            }
            Err(message) => {
                state.phase = "error".to_string();
                state.message = message;
                let status = WebShareStatus::from_state(&state);
                drop(state);
                emit_status(&app, &status);
                return status;
            }
        }
    };
    emit_status(&app, &status);

    let app_clone = app.clone();
    let shared_clone = Arc::clone(&shared);
    thread::spawn(move || {
        run_tunnel_worker(app_clone, shared_clone, generation, port);
    });
    status
}

#[tauri::command]
pub fn update_web_share_snapshot(
    state: State<'_, SharedWebShareState>,
    svg: String,
    title: String,
) -> Result<(), String> {
    let svg = svg.trim().to_string();
    if !svg.starts_with("<svg") {
        return Err("无效的作业网页内容".to_string());
    }
    let title = title.trim();
    let title = if title.is_empty() { "作业" } else { title }.to_string();
    let shared = state.inner().clone();
    let state = lock_share(&shared);
    *state
        .snapshot
        .lock()
        .unwrap_or_else(|error| error.into_inner()) = Some(ShareSnapshot { svg, title });
    Ok(())
}

#[tauri::command]
pub fn stop_web_share(
    app: AppHandle,
    state: State<'_, SharedWebShareState>,
) -> WebShareStatus {
    let shared = state.inner().clone();
    let status = stop_internal(&shared);
    emit_status(&app, &status);
    status
}

#[tauri::command]
pub fn get_web_share_status(state: State<'_, SharedWebShareState>) -> WebShareStatus {
    let shared = state.inner().clone();
    let state = lock_share(&shared);
    WebShareStatus::from_state(&state)
}

pub fn shutdown(shared: &SharedWebShareState) {
    let _ = stop_internal(shared);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    #[test]
    fn extracts_quick_tunnel_url_from_log_line() {
        let line = "2026-12-28T10:00:00Z INF |  https://quiet-river-demo.trycloudflare.com  |";
        assert_eq!(
            extract_tunnel_url(line).as_deref(),
            Some("https://quiet-river-demo.trycloudflare.com")
        );
        assert_eq!(extract_tunnel_url("no url here"), None);
        let mixed = "api https://api.trycloudflare.com/tunnel then https://quiet-river-demo.trycloudflare.com/ready";
        assert_eq!(
            extract_tunnel_url(mixed).as_deref(),
            Some("https://quiet-river-demo.trycloudflare.com")
        );
        assert_eq!(
            build_share_url("https://quiet-river-demo.trycloudflare.com/"),
            "https://quiet-river-demo.trycloudflare.com/"
        );
        assert!(tunnel_failure_message("quick tunnel provisioning failed with status 429")
            .contains("429"));
    }

    #[test]
    fn extracts_localhost_run_address_from_json_and_plain_output() {
        let json_line = r#"{"specversion":"1.0","type":"run.localhost.tunnel.registered","subject":"2cfa3387859ca5.app.lhr.life","data":{"address":"2cfa3387859ca5.app.lhr.life","message":"https://2cfa3387859ca5.app.lhr.life\r\n"}}"#;
        assert_eq!(
            extract_localhost_run_url(json_line).as_deref(),
            Some("https://2cfa3387859ca5.app.lhr.life")
        );
        assert_eq!(
            extract_localhost_run_url("tunnel ready: https://abc-def.app.lhr.life/")
                .as_deref(),
            Some("https://abc-def.app.lhr.life")
        );
        assert_eq!(
            extract_localhost_run_url(r#"{"data":{"address":"abc.app.lhr.life"}}"#).as_deref(),
            Some("https://abc.app.lhr.life")
        );
        assert_eq!(extract_localhost_run_url("https://evil-lhr.life/"), None);
        assert_eq!(
            extract_localhost_run_url("https://app.lhr.life.evil.example/"),
            None
        );
        assert_eq!(extract_localhost_run_url("https://.lhr.life/"), None);
        assert_eq!(extract_localhost_run_url("https://-bad.lhr.life/"), None);
        assert_eq!(valid_lhr_host("bad_host.lhr.life"), None);
    }

    #[test]
    fn routes_root_and_board_svg_and_escapes_title() {
        let snapshot = Arc::new(Mutex::new(Some(ShareSnapshot {
            svg: "<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".to_string(),
            title: "作业 <&>".to_string(),
        })));
        let page = route_request("GET", "/", &snapshot);
        assert_eq!(page.status_line, "200 OK");
        let html = String::from_utf8(page.body).unwrap();
        assert!(html.contains("作业 &lt;&amp;&gt;"));
        assert!(html.contains("board.svg"));

        let svg = route_request("GET", "/board.svg?t=1", &snapshot);
        assert_eq!(svg.content_type, "image/svg+xml; charset=utf-8");
        assert!(String::from_utf8(svg.body).unwrap().starts_with("<svg"));

        let missing = route_request("GET", "/wrong/", &snapshot);
        assert_eq!(missing.status_line, "404 Not Found");
        let post = route_request("POST", "/", &snapshot);
        assert_eq!(post.status_line, "405 Method Not Allowed");
    }

    #[test]
    fn serves_http_and_supports_head() {
        let snapshot = Arc::new(Mutex::new(Some(ShareSnapshot {
            svg: "<svg></svg>".to_string(),
            title: "作业".to_string(),
        })));
        let stop = Arc::new(AtomicBool::new(false));
        let (port, thread_handle) =
            spawn_http_server(Arc::clone(&snapshot), Arc::clone(&stop)).unwrap();
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .write_all(b"GET /board.svg HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        assert!(response.starts_with("HTTP/1.1 200 OK"));
        assert!(response.contains("Cache-Control: no-store"));
        assert!(response.ends_with("<svg></svg>"));

        // Mimic a tunnel proxy that completes the TCP connection before sending
        // the HTTP request (accepted sockets must wait for the request bytes).
        let mut delayed = TcpStream::connect(("127.0.0.1", port)).unwrap();
        thread::sleep(Duration::from_millis(120));
        delayed
            .write_all(b"GET /board.svg HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .unwrap();
        let mut delayed_response = String::new();
        delayed.read_to_string(&mut delayed_response).unwrap();
        assert!(delayed_response.starts_with("HTTP/1.1 200 OK"));
        assert!(delayed_response.ends_with("<svg></svg>"));

        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .write_all(b"HEAD / HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        assert!(response.starts_with("HTTP/1.1 200 OK"));
        assert!(response.contains("Content-Type: text/html"));
        assert!(response.ends_with("\r\n\r\n"));

        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream
            .write_all(b"GET /missing HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        assert!(response.starts_with("HTTP/1.1 404 Not Found"));

        stop.store(true, Ordering::Relaxed);
        thread_handle.join().unwrap();
    }
}
