use reqwest::blocking::Client;
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Emitter, Manager, State};
use uuid::Uuid;

const DEFAULT_BASE_URL: &str = "https://kv-service.wuyuan.dev";
const DEFAULT_APP_ID: &str = "homeworkattention";
const DEFAULT_KEY: &str = "homeworkattention-board";
// Temporary fork hosting until GitHub Pages is enabled on the upstream repo.
const DEFAULT_VIEWER_URL: &str = "https://leo-hry.github.io/HomeworkAttention/cloud-view.html";
const SNAPSHOT_SCHEMA: &str = "homeworkattention-board/1";
const CONFIG_FILE_NAME: &str = "CloudView.json";
const MAX_SNAPSHOT_BYTES: usize = 100_000;
const WORKER_POLL_INTERVAL: Duration = Duration::from_millis(350);
const RETRY_MIN: Duration = Duration::from_secs(4);
const RETRY_MAX: Duration = Duration::from_secs(30);
const RUNNING_MESSAGE: &str =
    "云端快照查看已开启，可在手机或电脑浏览器中打开以下固定地址（链接即凭证，请勿公开转发）。";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CloudShareStatus {
    enabled: bool,
    phase: String,
    public_url: String,
    message: String,
}

impl CloudShareStatus {
    fn from_state(state: &CloudShareState) -> Self {
        Self {
            enabled: state.enabled,
            phase: state.phase.clone(),
            public_url: state.public_url.clone(),
            message: state.message.clone(),
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct CloudDeviceConfig {
    #[serde(default = "default_base_url")]
    base_url: String,
    device_uuid: String,
    namespace: String,
    #[serde(default = "default_app_id")]
    app_id: String,
    #[serde(default = "default_key")]
    key: String,
}

fn default_base_url() -> String {
    DEFAULT_BASE_URL.to_string()
}

fn default_app_id() -> String {
    DEFAULT_APP_ID.to_string()
}

fn default_key() -> String {
    DEFAULT_KEY.to_string()
}

impl CloudDeviceConfig {
    fn is_valid(&self) -> bool {
        !self.base_url.trim().is_empty()
            && !self.device_uuid.trim().is_empty()
            && !self.namespace.trim().is_empty()
            && !self.app_id.trim().is_empty()
            && !self.key.trim().is_empty()
            && (self.base_url.starts_with("https://") || self.base_url.starts_with("http://"))
    }
}

#[derive(Clone)]
struct CloudSnapshot {
    svg: String,
    title: String,
}

pub struct CloudShareState {
    enabled: bool,
    phase: String,
    message: String,
    public_url: String,
    snapshot: Option<CloudSnapshot>,
    revision: u64,
    generation: u64,
    #[allow(dead_code)]
    worker: Option<thread::JoinHandle<()>>,
    publish_gate: Arc<Mutex<()>>,
}

impl Default for CloudShareState {
    fn default() -> Self {
        Self {
            enabled: false,
            phase: "stopped".to_string(),
            message: String::new(),
            public_url: String::new(),
            snapshot: None,
            revision: 0,
            generation: 0,
            worker: None,
            publish_gate: Arc::new(Mutex::new(())),
        }
    }
}

pub type SharedCloudShareState = Arc<Mutex<CloudShareState>>;

pub fn new_state() -> SharedCloudShareState {
    Arc::new(Mutex::new(CloudShareState::default()))
}

fn lock_cloud(shared: &SharedCloudShareState) -> MutexGuard<'_, CloudShareState> {
    shared.lock().unwrap_or_else(|error| error.into_inner())
}

fn lock_mutex<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

fn emit_status(app: &AppHandle, status: &CloudShareStatus) {
    let _ = app.emit("cloud-share-status", status.clone());
}

fn is_cancelled(shared: &SharedCloudShareState, generation: u64) -> bool {
    let state = lock_cloud(shared);
    state.generation != generation || !state.enabled
}

fn now_unix_millis() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis())
        .unwrap_or(0)
}

fn endpoint(base_url: &str, path: &str) -> String {
    format!(
        "{}/{}",
        base_url.trim().trim_end_matches('/'),
        path.trim_start_matches('/')
    )
}

fn encode_component(value: &str) -> String {
    let mut encoded = String::with_capacity(value.len());
    for byte in value.as_bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(*byte as char);
        } else {
            encoded.push_str(&format!("%{byte:02X}"));
        }
    }
    encoded
}

fn viewer_base_url() -> String {
    std::env::var("HOMEWORKATTENTION_CLOUD_VIEWER_URL")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| {
            value.starts_with("https://")
                || value.starts_with("http://127.0.0.1")
                || value.starts_with("http://localhost")
        })
        .unwrap_or_else(|| DEFAULT_VIEWER_URL.to_string())
}

fn build_public_url_with_base(viewer_base: &str, config: &CloudDeviceConfig) -> String {
    let base = viewer_base.trim().trim_end_matches('#');
    format!(
        "{base}#ns={}&app={}&key={}",
        encode_component(config.namespace.trim()),
        encode_component(config.app_id.trim()),
        encode_component(config.key.trim())
    )
}

fn build_public_url(config: &CloudDeviceConfig) -> String {
    build_public_url_with_base(&viewer_base_url(), config)
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let directory = app
        .path()
        .app_config_dir()
        .map_err(|error| format!("无法定位云端快照配置目录：{error}"))?;
    fs::create_dir_all(&directory).map_err(|error| format!("无法创建云端快照配置目录：{error}"))?;
    Ok(directory.join(CONFIG_FILE_NAME))
}

fn load_config_file(path: &Path) -> Option<CloudDeviceConfig> {
    let content = fs::read_to_string(path).ok()?;
    let config: CloudDeviceConfig = serde_json::from_str(&content).ok()?;
    config.is_valid().then_some(config)
}

fn save_config_file(path: &Path, config: &CloudDeviceConfig) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| format!("无法创建云端快照配置目录：{error}"))?;
    }
    let content = serde_json::to_string_pretty(config)
        .map_err(|error| format!("无法保存云端快照配置：{error}"))?;
    fs::write(path, content).map_err(|error| format!("无法保存云端快照配置：{error}"))
}

fn cleanup_marker_path(path: &Path) -> PathBuf {
    path.with_extension("cleanup")
}

fn mark_cleanup_pending(path: &Path) {
    let _ = fs::write(cleanup_marker_path(path), b"pending");
}

fn has_cleanup_pending(path: &Path) -> bool {
    cleanup_marker_path(path).exists()
}

fn clear_cleanup_pending(path: &Path) {
    let _ = fs::remove_file(cleanup_marker_path(path));
}

fn build_client_with_timeout(timeout: Duration) -> Result<Client, String> {
    Client::builder()
        .connect_timeout(timeout.min(Duration::from_secs(10)))
        .timeout(timeout)
        .user_agent(concat!("HomeworkAttention/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|error| format!("无法初始化 Classworks KV 网络客户端：{error}"))
}

fn build_client() -> Result<Client, String> {
    build_client_with_timeout(Duration::from_secs(20))
}

fn request_error(error: reqwest::Error) -> String {
    if error.is_timeout() {
        "连接 Classworks KV 超时，请检查网络后重试".to_string()
    } else if error.is_connect() {
        "无法连接 Classworks KV，请检查网络后重试".to_string()
    } else {
        format!("Classworks KV 请求失败：{error}")
    }
}

fn response_error(response: reqwest::blocking::Response) -> String {
    let status = response.status();
    let text = response.text().unwrap_or_default();
    let message = serde_json::from_str::<serde_json::Value>(&text)
        .ok()
        .and_then(|value| {
            value
                .get("message")
                .and_then(|message| message.as_str())
                .map(str::trim)
                .filter(|message| !message.is_empty())
                .map(str::to_string)
        })
        .unwrap_or_else(|| text.trim().chars().take(120).collect());
    if status.as_u16() == 413 {
        "作业内容超过 Classworks KV 的大小限制（约 100 KB）".to_string()
    } else if message.is_empty() {
        format!("Classworks KV 请求失败（HTTP {}）", status.as_u16())
    } else if status.is_server_error() {
        format!(
            "Classworks KV 服务暂时不可用（HTTP {}）：{message}",
            status.as_u16()
        )
    } else {
        format!("{message}（HTTP {}）", status.as_u16())
    }
}

#[derive(Debug)]
enum KvRequestError {
    Unauthorized(String),
    Other(String),
}

impl KvRequestError {
    fn message(self) -> String {
        match self {
            Self::Unauthorized(message) | Self::Other(message) => message,
        }
    }
}

fn generate_identity() -> (String, String, String) {
    let device_uuid = Uuid::new_v4().to_string();
    let suffix: String = device_uuid
        .chars()
        .filter(|character| *character != '-')
        .take(12)
        .collect();
    let namespace = format!("ha-{suffix}");
    let short = suffix.chars().take(6).collect::<String>();
    let device_name = format!("HomeworkAttention Snapshot {short}");
    (device_uuid, namespace, device_name)
}

fn register_device(client: &Client, base_url: &str) -> Result<CloudDeviceConfig, String> {
    let mut last_error = String::new();
    for _ in 0..3 {
        let (device_uuid, namespace, device_name) = generate_identity();
        let response = client
            .post(endpoint(base_url, "/devices"))
            .json(&serde_json::json!({
                "uuid": device_uuid,
                "deviceName": device_name,
                "namespace": namespace,
            }))
            .send()
            .map_err(request_error)?;
        if response.status().is_success() {
            return Ok(CloudDeviceConfig {
                base_url: base_url.trim().trim_end_matches('/').to_string(),
                device_uuid,
                namespace,
                app_id: DEFAULT_APP_ID.to_string(),
                key: DEFAULT_KEY.to_string(),
            });
        }
        let status = response.status().as_u16();
        last_error = response_error(response);
        if status != 409 {
            break;
        }
    }
    Err(format!("无法在 Classworks KV 创建设备：{last_error}"))
}

fn request_token(client: &Client, config: &CloudDeviceConfig) -> Result<String, String> {
    let response = client
        .post(endpoint(&config.base_url, "/apps/auth/token"))
        .json(&serde_json::json!({
            "namespace": config.namespace,
            "appId": config.app_id,
        }))
        .send()
        .map_err(request_error)?;
    if !response.status().is_success() {
        return Err(response_error(response));
    }
    let value: serde_json::Value = response
        .json()
        .map_err(|error| format!("解析 Classworks KV 登录响应失败：{error}"))?;
    if value.get("isReadOnly").and_then(|value| value.as_bool()) == Some(true) {
        return Err("Classworks KV 当前设备只提供只读令牌，无法同步云端快照".to_string());
    }
    value
        .get("token")
        .and_then(|value| value.as_str())
        .filter(|token| !token.is_empty())
        .map(str::to_string)
        .ok_or_else(|| "Classworks KV 未返回有效令牌".to_string())
}

fn snapshot_payload(snapshot: &CloudSnapshot) -> Result<Vec<u8>, String> {
    let payload = serde_json::json!({
        "schema": SNAPSHOT_SCHEMA,
        "updatedAt": now_unix_millis(),
        "title": snapshot.title,
        "svg": snapshot.svg,
    });
    let bytes =
        serde_json::to_vec(&payload).map_err(|error| format!("无法编码云端快照：{error}"))?;
    if bytes.len() > MAX_SNAPSHOT_BYTES {
        let kilobytes = bytes.len().div_ceil(1024);
        return Err(format!(
            "作业内容过大（约 {kilobytes} KB），超过 Classworks KV 约 100 KB 的限制，请减少作业文字后重试"
        ));
    }
    Ok(bytes)
}

fn publish_snapshot(
    client: &Client,
    config: &CloudDeviceConfig,
    token: &str,
    snapshot: &CloudSnapshot,
) -> Result<(), KvRequestError> {
    let body = snapshot_payload(snapshot).map_err(KvRequestError::Other)?;
    let response = client
        .post(endpoint(
            &config.base_url,
            &format!("/kv/{}", encode_component(config.key.trim())),
        ))
        .header("Authorization", format!("Bearer {token}"))
        .header("Content-Type", "application/json; charset=utf-8")
        .body(body)
        .send()
        .map_err(|error| KvRequestError::Other(request_error(error)))?;
    if response.status().is_success() {
        return Ok(());
    }
    let status = response.status().as_u16();
    let message = response_error(response);
    if status == 401 || status == 403 {
        Err(KvRequestError::Unauthorized(message))
    } else {
        Err(KvRequestError::Other(message))
    }
}

fn delete_snapshot(
    client: &Client,
    config: &CloudDeviceConfig,
    token: &str,
) -> Result<(), KvRequestError> {
    let response = client
        .delete(endpoint(
            &config.base_url,
            &format!("/kv/{}", encode_component(config.key.trim())),
        ))
        .header("Authorization", format!("Bearer {token}"))
        .send()
        .map_err(|error| KvRequestError::Other(request_error(error)))?;
    let status = response.status().as_u16();
    if response.status().is_success() || status == 404 {
        return Ok(());
    }
    let message = response_error(response);
    if status == 401 || status == 403 {
        Err(KvRequestError::Unauthorized(message))
    } else {
        Err(KvRequestError::Other(message))
    }
}

fn resolve_config(
    app: &AppHandle,
    shared: &SharedCloudShareState,
    generation: u64,
    client: &Client,
) -> Result<CloudDeviceConfig, String> {
    let path = config_path(app)?;
    if let Some(config) = load_config_file(&path) {
        return Ok(config);
    }
    if is_cancelled(shared, generation) {
        return Err("已停止".to_string());
    }
    let config = register_device(client, DEFAULT_BASE_URL)?;
    save_config_file(&path, &config)?;
    Ok(config)
}

fn update_status(
    app: &AppHandle,
    shared: &SharedCloudShareState,
    generation: u64,
    phase: &str,
    message: &str,
    public_url: Option<String>,
) -> bool {
    let status = {
        let mut state = lock_cloud(shared);
        if state.generation != generation || !state.enabled {
            return false;
        }
        let url_changed = public_url
            .as_ref()
            .is_some_and(|url| state.public_url != *url);
        if state.phase == phase && state.message == message && !url_changed {
            return true;
        }
        state.phase = phase.to_string();
        state.message = message.to_string();
        if let Some(url) = public_url {
            state.public_url = url;
        }
        CloudShareStatus::from_state(&state)
    };
    emit_status(app, &status);
    true
}

fn fail_cloud(app: &AppHandle, shared: &SharedCloudShareState, generation: u64, message: String) {
    update_status(
        app,
        shared,
        generation,
        "error",
        &message,
        Some(String::new()),
    );
}

fn run_cloud_worker(app: AppHandle, shared: SharedCloudShareState, generation: u64) {
    let client = match build_client() {
        Ok(client) => client,
        Err(message) => {
            fail_cloud(&app, &shared, generation, message);
            return;
        }
    };
    let publish_gate = {
        let state = lock_cloud(&shared);
        if state.generation != generation || !state.enabled {
            return;
        }
        Arc::clone(&state.publish_gate)
    };
    let mut config: Option<CloudDeviceConfig> = None;
    let mut token: Option<String> = None;
    let mut last_published_revision: Option<u64> = None;
    let mut retry_delay = Duration::ZERO;
    let mut next_attempt = Instant::now();

    loop {
        if is_cancelled(&shared, generation) {
            return;
        }
        let now = Instant::now();
        if now < next_attempt {
            thread::sleep(WORKER_POLL_INTERVAL.min(next_attempt - now));
            continue;
        }

        let (revision, snapshot, is_running) = {
            let state = lock_cloud(&shared);
            if state.generation != generation || !state.enabled {
                return;
            }
            (
                state.revision,
                state.snapshot.clone(),
                state.phase == "running",
            )
        };
        let needs_initial_publish = last_published_revision.is_none();
        let needs_update = snapshot.is_some() && last_published_revision != Some(revision);
        if !needs_initial_publish && !needs_update {
            thread::sleep(WORKER_POLL_INTERVAL);
            continue;
        }
        let Some(snapshot) = snapshot else {
            thread::sleep(WORKER_POLL_INTERVAL);
            continue;
        };

        // Serialize network mutations with stop-time cleanup so a new publish
        // can never race with deletion of the previous snapshot.
        let _gate = lock_mutex(&publish_gate);
        if is_cancelled(&shared, generation) {
            return;
        }

        let result: Result<(), String> = (|| {
            if !is_running
                && !update_status(
                    &app,
                    &shared,
                    generation,
                    "starting",
                    "正在连接 Classworks KV…",
                    None,
                )
            {
                return Err("已停止".to_string());
            }
            if config.is_none() {
                config = Some(resolve_config(&app, &shared, generation, &client)?);
            }
            let config_ref = config.as_ref().expect("cloud config initialized");
            if token.is_none() {
                token = Some(request_token(&client, config_ref)?);
            }
            let published = match publish_snapshot(
                &client,
                config_ref,
                token.as_deref().unwrap_or_default(),
                &snapshot,
            ) {
                Ok(()) => Ok(()),
                Err(KvRequestError::Unauthorized(message)) => {
                    token = None;
                    let refreshed = request_token(&client, config_ref).map_err(|_| message)?;
                    let result = publish_snapshot(&client, config_ref, &refreshed, &snapshot);
                    token = Some(refreshed);
                    result.map_err(KvRequestError::message)
                }
                Err(error) => Err(error.message()),
            };
            published?;
            let url = build_public_url(config_ref);
            last_published_revision = Some(revision);
            if !update_status(
                &app,
                &shared,
                generation,
                "running",
                RUNNING_MESSAGE,
                Some(url),
            ) {
                return Err("已停止".to_string());
            }
            Ok(())
        })();

        match result {
            Ok(()) => {
                retry_delay = Duration::ZERO;
            }
            Err(message) => {
                if message == "已停止" || is_cancelled(&shared, generation) {
                    return;
                }
                fail_cloud(&app, &shared, generation, message);
                retry_delay = if retry_delay.is_zero() {
                    RETRY_MIN
                } else {
                    (retry_delay * 2).min(RETRY_MAX)
                };
                next_attempt = Instant::now() + retry_delay;
            }
        }
    }
}

fn cleanup_cancelled(shared: &SharedCloudShareState, generation: u64) -> bool {
    let state = lock_cloud(shared);
    state.generation != generation || state.enabled
}

fn cleanup_remote_snapshot(
    path: &Path,
    shared: Option<&SharedCloudShareState>,
    generation: u64,
    attempts: usize,
    timeout: Duration,
    check_cancel: bool,
) -> bool {
    let Some(config) = load_config_file(path) else {
        // A config that cannot be read can never be used for cleanup.
        clear_cleanup_pending(path);
        return false;
    };
    let Ok(client) = build_client_with_timeout(timeout) else {
        return false;
    };
    let Ok(mut token) = request_token(&client, &config) else {
        return false;
    };
    if check_cancel {
        if let Some(shared) = shared {
            if cleanup_cancelled(shared, generation) {
                return false;
            }
        }
    }
    for attempt in 0..attempts.max(1) {
        if check_cancel {
            if let Some(shared) = shared {
                if cleanup_cancelled(shared, generation) {
                    return false;
                }
            }
        }
        match delete_snapshot(&client, &config, &token) {
            Ok(()) => {
                clear_cleanup_pending(path);
                return true;
            }
            Err(KvRequestError::Unauthorized(_)) => match request_token(&client, &config) {
                Ok(refreshed) => token = refreshed,
                Err(_) => return false,
            },
            Err(KvRequestError::Other(_)) => {}
        }
        if attempt + 1 < attempts {
            for _ in 0..4 {
                thread::sleep(Duration::from_millis(250));
                if check_cancel {
                    if let Some(shared) = shared {
                        if cleanup_cancelled(shared, generation) {
                            return false;
                        }
                    }
                }
            }
        }
    }
    false
}

fn stop_internal(app: Option<&AppHandle>, shared: &SharedCloudShareState) -> CloudShareStatus {
    let (status, cleanup) = {
        let mut state = lock_cloud(shared);
        let was_enabled = state.enabled;
        state.enabled = false;
        state.generation = state.generation.wrapping_add(1);
        state.phase = "stopped".to_string();
        state.message = String::new();
        state.public_url.clear();
        state.worker = None;
        let generation = state.generation;
        let gate = Arc::clone(&state.publish_gate);
        (
            CloudShareStatus::from_state(&state),
            app.map(|app| (app.clone(), gate, generation, was_enabled)),
        )
    };
    if let Some((app, gate, generation, was_enabled)) = cleanup {
        if !was_enabled {
            let Ok(path) = config_path(&app) else {
                return status;
            };
            if !has_cleanup_pending(&path) {
                return status;
            }
        }
        if let Ok(path) = config_path(&app) {
            if was_enabled {
                mark_cleanup_pending(&path);
            }
            let shared = Arc::clone(shared);
            thread::spawn(move || {
                let _guard = lock_mutex(&gate);
                if cleanup_cancelled(&shared, generation) {
                    return;
                }
                let Ok(path) = config_path(&app) else {
                    return;
                };
                if !has_cleanup_pending(&path) {
                    return;
                }
                cleanup_remote_snapshot(
                    &path,
                    Some(&shared),
                    generation,
                    3,
                    Duration::from_secs(20),
                    true,
                );
            });
        }
    }
    status
}

#[tauri::command]
pub fn start_cloud_share(
    app: AppHandle,
    state: State<'_, SharedCloudShareState>,
    svg: String,
    title: String,
    force: Option<bool>,
) -> CloudShareStatus {
    let shared = state.inner().clone();
    let title = title.trim();
    let title = if title.is_empty() { "作业" } else { title }.to_string();
    let svg = svg.trim().to_string();
    if !svg.starts_with("<svg") {
        let status = {
            let mut state = lock_cloud(&shared);
            state.enabled = true;
            state.phase = "error".to_string();
            state.message = "无法生成作业网页内容。".to_string();
            state.public_url.clear();
            CloudShareStatus::from_state(&state)
        };
        emit_status(&app, &status);
        return status;
    }

    let should_reuse = {
        let mut state = lock_cloud(&shared);
        state.snapshot = Some(CloudSnapshot { svg, title });
        state.revision = state.revision.wrapping_add(1);
        state.enabled
            && state
                .worker
                .as_ref()
                .is_some_and(|worker| !worker.is_finished())
            && force != Some(true)
    };
    if should_reuse {
        let state = lock_cloud(&shared);
        return CloudShareStatus::from_state(&state);
    }

    let status = {
        let mut state = lock_cloud(&shared);
        state.enabled = true;
        state.generation = state.generation.wrapping_add(1);
        let generation = state.generation;
        state.phase = "starting".to_string();
        state.message = "正在连接 Classworks KV…".to_string();
        state.public_url.clear();
        let shared_clone = Arc::clone(&shared);
        let app_clone = app.clone();
        state.worker = Some(thread::spawn(move || {
            run_cloud_worker(app_clone, shared_clone, generation);
        }));
        CloudShareStatus::from_state(&state)
    };
    emit_status(&app, &status);
    status
}

#[tauri::command]
pub fn update_cloud_share_snapshot(
    state: State<'_, SharedCloudShareState>,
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
    let mut state = lock_cloud(&shared);
    state.snapshot = Some(CloudSnapshot { svg, title });
    state.revision = state.revision.wrapping_add(1);
    Ok(())
}

#[tauri::command]
pub fn stop_cloud_share(
    app: AppHandle,
    state: State<'_, SharedCloudShareState>,
) -> CloudShareStatus {
    let shared = state.inner().clone();
    let status = stop_internal(Some(&app), &shared);
    emit_status(&app, &status);
    status
}

#[tauri::command]
pub fn get_cloud_share_status(state: State<'_, SharedCloudShareState>) -> CloudShareStatus {
    let shared = state.inner().clone();
    let state = lock_cloud(&shared);
    CloudShareStatus::from_state(&state)
}

pub fn shutdown(app: &AppHandle, shared: &SharedCloudShareState) {
    let was_enabled = {
        let state = lock_cloud(shared);
        state.enabled
    };
    let _ = stop_internal(None, shared);
    let Ok(path) = config_path(app) else {
        return;
    };
    if !was_enabled && !has_cleanup_pending(&path) {
        return;
    }
    if was_enabled {
        mark_cleanup_pending(&path);
    }
    let gate = {
        let state = lock_cloud(shared);
        Arc::clone(&state.publish_gate)
    };
    let deadline = Instant::now() + Duration::from_secs(2);
    let guard = loop {
        match gate.try_lock() {
            Ok(guard) => break Some(guard),
            Err(std::sync::TryLockError::Poisoned(error)) => break Some(error.into_inner()),
            Err(std::sync::TryLockError::WouldBlock) => {
                if Instant::now() >= deadline {
                    break None;
                }
                thread::sleep(Duration::from_millis(50));
            }
        }
    };
    let Some(_guard) = guard else {
        return;
    };
    let generation = lock_cloud(shared).generation;
    cleanup_remote_snapshot(
        &path,
        Some(shared),
        generation,
        1,
        Duration::from_secs(4),
        true,
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        net::TcpListener,
    };

    fn sample_config(base_url: &str) -> CloudDeviceConfig {
        CloudDeviceConfig {
            base_url: base_url.to_string(),
            device_uuid: "11111111-2222-4333-8444-555555555555".to_string(),
            namespace: "ha-test123".to_string(),
            app_id: "homeworkattention".to_string(),
            key: "homeworkattention-board".to_string(),
        }
    }

    fn sample_snapshot() -> CloudSnapshot {
        CloudSnapshot {
            svg: "<svg xmlns=\"http://www.w3.org/2000/svg\"><text>数学 作业</text></svg>"
                .to_string(),
            title: "高三八班".to_string(),
        }
    }

    fn http_response(status: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    fn spawn_mock_server(responses: Vec<String>) -> (String, thread::JoinHandle<Vec<String>>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let handle = thread::spawn(move || {
            let mut requests = Vec::new();
            for response in responses {
                let (mut stream, _) = listener.accept().unwrap();
                let mut request = Vec::new();
                let mut buffer = [0u8; 4096];
                let mut header_end = None;
                let mut content_length = 0usize;
                loop {
                    let read = stream.read(&mut buffer).unwrap_or(0);
                    if read == 0 {
                        break;
                    }
                    request.extend_from_slice(&buffer[..read]);
                    if header_end.is_none() {
                        if let Some(index) =
                            request.windows(4).position(|window| window == b"\r\n\r\n")
                        {
                            header_end = Some(index + 4);
                            let headers =
                                String::from_utf8_lossy(&request[..index]).to_ascii_lowercase();
                            content_length = headers
                                .lines()
                                .find_map(|line| {
                                    line.strip_prefix("content-length:")
                                        .and_then(|value| value.trim().parse::<usize>().ok())
                                })
                                .unwrap_or(0);
                        }
                    }
                    if let Some(index) = header_end {
                        if request.len() >= index + content_length {
                            break;
                        }
                    }
                }
                stream.write_all(response.as_bytes()).unwrap();
                stream.flush().unwrap();
                requests.push(String::from_utf8_lossy(&request).into_owned());
            }
            requests
        });
        (format!("http://127.0.0.1:{port}"), handle)
    }

    #[test]
    fn builds_public_url_with_encoded_parameters() {
        let mut config = sample_config(DEFAULT_BASE_URL);
        config.namespace = "ha test/1".to_string();
        let url = build_public_url_with_base("https://example.com/viewer.html", &config);
        assert_eq!(
            url,
            "https://example.com/viewer.html#ns=ha%20test%2F1&app=homeworkattention&key=homeworkattention-board"
        );
    }

    #[test]
    fn snapshot_payload_contains_schema_and_rejects_oversized_content() {
        let payload = snapshot_payload(&sample_snapshot()).unwrap();
        let value: serde_json::Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(value["schema"], SNAPSHOT_SCHEMA);
        assert_eq!(value["title"], "高三八班");
        assert!(value["svg"].as_str().unwrap().contains("数学 作业"));
        assert!(value["updatedAt"].as_u64().unwrap() > 0);

        let oversized = CloudSnapshot {
            svg: format!("<svg>{}</svg>", "x".repeat(MAX_SNAPSHOT_BYTES)),
            title: "作业".to_string(),
        };
        assert!(snapshot_payload(&oversized).unwrap_err().contains("100 KB"));
    }

    #[test]
    fn registers_device_and_requests_writer_token() {
        let (base_url, server) = spawn_mock_server(vec![
            http_response("201 Created", "{\"ok\":true}"),
            http_response(
                "201 Created",
                "{\"success\":true,\"token\":\"abc123\",\"isReadOnly\":false}",
            ),
        ]);
        let client = build_client().unwrap();
        let config = register_device(&client, &base_url).unwrap();
        assert!(config.namespace.starts_with("ha-"));
        assert_eq!(config.device_uuid.len(), 36);
        let token = request_token(&client, &config).unwrap();
        assert_eq!(token, "abc123");

        let requests = server.join().unwrap();
        assert!(requests[0].starts_with("POST /devices "));
        assert!(requests[0].contains("\"deviceName\":\"HomeworkAttention Snapshot "));
        assert!(requests[1].starts_with("POST /apps/auth/token "));
        assert!(requests[1].contains("\"namespace\":\""));
        assert!(requests[1].contains("\"appId\":\"homeworkattention\""));
    }

    #[test]
    fn rejects_read_only_token_and_publishes_and_deletes_snapshot() {
        let (base_url, server) = spawn_mock_server(vec![
            http_response(
                "201 Created",
                "{\"success\":true,\"token\":\"read-token\",\"isReadOnly\":true}",
            ),
            http_response(
                "200 OK",
                "{\"deviceId\":1,\"key\":\"homeworkattention-board\",\"created\":true}",
            ),
            "HTTP/1.1 204 No Content\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string(),
        ]);
        let client = build_client().unwrap();
        let config = sample_config(&base_url);

        let error = request_token(&client, &config).unwrap_err();
        assert!(error.contains("只读令牌"));
        publish_snapshot(&client, &config, "writer-token", &sample_snapshot()).unwrap();
        delete_snapshot(&client, &config, "writer-token").unwrap();

        let requests = server.join().unwrap();
        let publish_headers = requests[1].to_ascii_lowercase();
        let delete_headers = requests[2].to_ascii_lowercase();
        assert!(requests[1].starts_with("POST /kv/homeworkattention-board "));
        assert!(publish_headers.contains("authorization: bearer writer-token"));
        assert!(requests[1].contains("数学 作业"));
        assert!(requests[2].starts_with("DELETE /kv/homeworkattention-board "));
        assert!(delete_headers.contains("authorization: bearer writer-token"));
    }

    #[test]
    fn config_file_round_trip_and_invalid_files_are_ignored() {
        let directory =
            std::env::temp_dir().join(format!("ha-cloud-share-test-{}", Uuid::new_v4()));
        fs::create_dir_all(&directory).unwrap();
        let path = directory.join("CloudView.json");
        let config = sample_config(DEFAULT_BASE_URL);
        save_config_file(&path, &config).unwrap();
        let loaded = load_config_file(&path).unwrap();
        assert_eq!(loaded.namespace, config.namespace);
        assert_eq!(loaded.device_uuid, config.device_uuid);
        fs::write(&path, "{broken").unwrap();
        assert!(load_config_file(&path).is_none());
        let _ = fs::remove_dir_all(&directory);
    }
}
