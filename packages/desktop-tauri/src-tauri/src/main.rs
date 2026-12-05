#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::Duration;

use base64::Engine as _;
use serde::Serialize;
use tiny_http::{Header, Response, Server};

/// Real-browser user agent. Some endpoints are picky about obviously non-browser
/// agents, and this keeps the desktop build looking the same as Android's WebView.
/// The platform token follows the OS we were compiled for: claiming to be Windows
/// while running on Linux is the kind of mismatch a WAF can flag.
#[cfg(target_os = "windows")]
const USER_AGENT: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 \
     (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
#[cfg(target_os = "linux")]
const USER_AGENT: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 \
     (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
#[cfg(target_os = "macos")]
const USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 \
     (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

/// Shared secret for the loopback bridge. It is *not* a security boundary — the
/// socket is bound to 127.0.0.1 and only reachable from this machine. It exists
/// so a stray local page cannot drive the proxy by guessing a well-known path.
const BRIDGE_KEY: &str = "yohaku-6f3a91c2";
const BRIDGE_PORT_FIRST: u16 = 47653;
const BRIDGE_PORT_TRIES: u16 = 8;

#[derive(Serialize, Clone)]
struct HttpResult {
    status: u16,
    headers: HashMap<String, String>,
    data: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

impl HttpResult {
    fn failure(error: impl ToString) -> Self {
        Self {
            status: 0,
            headers: HashMap::new(),
            data: String::new(),
            error: Some(error.to_string()),
        }
    }
}

/// Where `net.log` goes. Windows has LOCALAPPDATA; everywhere else follows the
/// XDG base directory spec, so the log sits beside the rest of the app's state
/// instead of in the home directory root.
fn log_path() -> Option<PathBuf> {
    if let Some(base) = std::env::var_os("LOCALAPPDATA") {
        return Some(PathBuf::from(base).join("com.yohaku.desktop").join("net.log"));
    }
    if let Some(base) = std::env::var_os("XDG_STATE_HOME") {
        return Some(PathBuf::from(base).join("com.yohaku.desktop").join("net.log"));
    }
    let home = std::env::var_os("HOME")?;
    Some(PathBuf::from(home).join(".local/state/com.yohaku.desktop/net.log"))
}

fn log_line(message: &str) {
    let Some(path) = log_path() else { return };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    // Keep the file from growing without bound across long sessions.
    if let Ok(meta) = std::fs::metadata(&path) {
        if meta.len() > 2 * 1024 * 1024 {
            let _ = std::fs::remove_file(&path);
        }
    }
    if let Ok(mut file) = std::fs::OpenOptions::new().create(true).append(true).open(&path) {
        let _ = writeln!(file, "{message}");
    }
}

/// Performs one HTTP request from the Rust side of the process.
///
/// This is the only place the app talks to the network. The webview cannot do it
/// itself: the image CDNs send no CORS headers and the page origin is not theirs,
/// so a renderer-side fetch of page bytes is doomed — the same wall Android hits.
/// The one HTTP client for the whole process.
///
/// `reqwest::Client` owns the connection pool; building one per request meant
/// every page image paid a fresh DNS lookup and TLS handshake — on Windows
/// through schannel that is 150-400 ms per image, and a 300-page chapter paid
/// it 300 times. Reusing one client keeps the CDN connections warm, which is
/// the difference between a chapter that streams and one that stutters.
///
/// The idle pool is raised because the reader asks for several pages at once
/// and each mirror is a separate host.
fn http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .timeout(Duration::from_secs(45))
            .connect_timeout(Duration::from_secs(15))
            .pool_max_idle_per_host(16)
            .pool_idle_timeout(Duration::from_secs(90))
            .user_agent(USER_AGENT)
            .build()
            .unwrap_or_else(|error| {
                log_line(&format!("CLIENT_BUILD_FAIL err={error}"));
                reqwest::Client::new()
            })
    })
}

async fn send(
    url: &str,
    method: &str,
    headers: Option<HashMap<String, String>>,
    body: Option<String>,
) -> HttpResult {
    let client = http_client();

    let verb = method.to_uppercase();
    let parsed = reqwest::Method::from_bytes(verb.as_bytes()).unwrap_or(reqwest::Method::GET);
    let mut request = client.request(parsed, url);

    if let Some(pairs) = headers {
        for (name, value) in pairs {
            if let (Ok(name), Ok(value)) = (
                reqwest::header::HeaderName::from_bytes(name.as_bytes()),
                reqwest::header::HeaderValue::from_str(&value),
            ) {
                request = request.header(name, value);
            } else {
                log_line(&format!("SKIP_HEADER name={name}"));
            }
        }
    }
    if let Some(payload) = body {
        request = request.body(payload);
    }

    let started = std::time::Instant::now();
    let response = match request.send().await {
        Ok(response) => response,
        Err(error) => {
            // Walk the source chain: reqwest's top-level message is often just
            // "error sending request" and says nothing useful.
            let mut detail = error.to_string();
            let mut source = std::error::Error::source(&error);
            while let Some(inner) = source {
                detail.push_str(" <- ");
                detail.push_str(&inner.to_string());
                source = inner.source();
            }
            log_line(&format!(
                "SEND_FAIL url={url} after={}ms err={detail}",
                started.elapsed().as_millis()
            ));
            return HttpResult::failure(error);
        }
    };

    let status = response.status().as_u16();
    let mut collected = HashMap::new();
    for (name, value) in response.headers().iter() {
        if let Ok(text) = value.to_str() {
            collected.insert(name.as_str().to_string(), text.to_string());
        }
    }

    match response.bytes().await {
        Ok(bytes) => {
            log_line(&format!(
                "OK url={url} status={status} bytes={} in={}ms",
                bytes.len(),
                started.elapsed().as_millis()
            ));
            HttpResult {
                status,
                headers: collected,
                data: base64::engine::general_purpose::STANDARD.encode(&bytes),
                error: None,
            }
        }
        Err(error) => {
            log_line(&format!("READ_FAIL url={url} status={status} err={error}"));
            HttpResult {
                status,
                headers: collected,
                data: String::new(),
                error: Some(error.to_string()),
            }
        }
    }
}

/// Same as [`send`], exposed over Tauri IPC. Kept as a fallback for the webview
/// side: the loopback bridge below is the primary transport because it does not
/// depend on any injected global or permission grant.
#[tauri::command]
async fn yohaku_http(
    url: String,
    method: Option<String>,
    headers: Option<HashMap<String, String>>,
    body: Option<String>,
) -> HttpResult {
    if !(url.starts_with("https://") || url.starts_with("http://")) {
        log_line(&format!("BAD_SCHEME url={url}"));
        return HttpResult::failure("unsupported url scheme");
    }
    send(&url, &method.unwrap_or_else(|| "GET".to_string()), headers, body).await
}

/// Lets the frontend write into the same `net.log`.
#[tauri::command]
fn yohaku_log(line: String) {
    log_line(&format!("js {line}"));
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while index < bytes.len() {
        match bytes[index] {
            b'%' if index + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok();
                match hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                    Some(value) => {
                        out.push(value);
                        index += 3;
                    }
                    None => {
                        out.push(bytes[index]);
                        index += 1;
                    }
                }
            }
            b'+' => {
                out.push(b' ');
                index += 1;
            }
            byte => {
                out.push(byte);
                index += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).to_string()
}

fn query_param(url: &str, name: &str) -> Option<String> {
    let query = url.split_once('?')?.1;
    for pair in query.split('&') {
        let (key, value) = pair.split_once('=').unwrap_or((pair, ""));
        if key == name {
            return Some(percent_decode(value));
        }
    }
    None
}

fn reply(request: tiny_http::Request, status: u16, body: String) {
    let mut response = Response::from_string(body).with_status_code(status);
    // The page lives on `http://tauri.localhost`, so every call here is
    // cross-origin. Requests are kept "simple" (no custom headers, text/plain
    // body) to avoid a preflight round trip, but the headers are set anyway so a
    // preflight would succeed if one ever happened.
    for (name, value) in [
        ("Access-Control-Allow-Origin", "*"),
        ("Access-Control-Allow-Headers", "*"),
        ("Access-Control-Allow-Methods", "GET, POST, OPTIONS"),
        ("Cache-Control", "no-store"),
        ("Content-Type", "application/json"),
    ] {
        if let Ok(header) = Header::from_bytes(name.as_bytes(), value.as_bytes()) {
            let _ = response.add_header(header);
        }
    }
    let _ = request.respond(response);
}

#[derive(serde::Deserialize, Default)]
struct FetchRequest {
    url: String,
    method: Option<String>,
    headers: Option<HashMap<String, String>>,
    body: Option<String>,
}

fn handle_request(mut request: tiny_http::Request) {
    let url = request.url().to_string();
    let path = url.split('?').next().unwrap_or("").to_string();

    if request.method() == &tiny_http::Method::Options {
        return reply(request, 204, String::new());
    }
    if query_param(&url, "k").as_deref() != Some(BRIDGE_KEY) {
        log_line(&format!("bridge reject path={path}"));
        return reply(request, 403, "{\"error\":\"forbidden\"}".to_string());
    }

    match path.as_str() {
        "/__yohaku/ping" => reply(request, 200, "{\"ok\":true}".to_string()),
        "/__yohaku/log" => {
            let line = query_param(&url, "line").unwrap_or_default();
            log_line(&format!("js {line}"));
            reply(request, 200, "{\"ok\":true}".to_string())
        }
        "/__yohaku/fetch" => {
            let mut body = String::new();
            let _ = request
                .as_reader()
                .take(8 * 1024 * 1024)
                .read_to_string(&mut body);
            let payload: FetchRequest = serde_json::from_str(&body).unwrap_or_default();
            if !(payload.url.starts_with("https://") || payload.url.starts_with("http://")) {
                log_line(&format!("bridge bad url={}", payload.url));
                return reply(request, 400, "{\"status\":0,\"error\":\"bad url\"}".to_string());
            }
            let result = tauri::async_runtime::block_on(send(
                &payload.url,
                payload.method.as_deref().unwrap_or("GET"),
                payload.headers,
                payload.body,
            ));
            let text = serde_json::to_string(&result)
                .unwrap_or_else(|_| "{\"status\":0,\"error\":\"encode\"}".to_string());
            reply(request, 200, text)
        }
        _ => reply(request, 404, "{\"error\":\"not found\"}".to_string()),
    }
}

/// Starts the loopback HTTP bridge on the first free port in the range.
///
/// A fixed port keeps the base URL stable across restarts, and the fallback range
/// covers the case where a second instance of the app already owns the first one.
fn start_bridge() {
    std::thread::spawn(|| {
        for offset in 0..BRIDGE_PORT_TRIES {
            let port = BRIDGE_PORT_FIRST + offset;
            match Server::http(("127.0.0.1", port)) {
                Ok(server) => {
                    log_line(&format!("bridge listening port={port}"));
                    let server = std::sync::Arc::new(server);
                    for request in server.incoming_requests() {
                        // One thread per request: page bytes are fetched in
                        // parallel by the renderer and a serial proxy would
                        // serialise every image on the page.
                        std::thread::spawn(move || handle_request(request));
                    }
                    return;
                }
                Err(error) => log_line(&format!("bridge bind fail port={port} err={error}")),
            }
        }
        log_line("bridge bind failed on every port");
    });
}

/// Runs once at startup so `net.log` always has a known-good baseline, even if
/// the frontend never issues a request.
async fn startup_probe() {
    log_line("---- startup ----");
    for key in ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY"] {
        if let Ok(value) = std::env::var(key) {
            log_line(&format!("env {key}={value}"));
        }
    }
    let probe = "https://example.com/";
    let result = send(probe, "GET", None, None).await;
    log_line(&format!(
        "probe status={} bytes={} error={:?}",
        result.status,
        result.data.len(),
        result.error
    ));
}

fn main() {
    log_line(&format!("app start version={}", env!("CARGO_PKG_VERSION")));
    start_bridge();

    tauri::Builder::default()
        .setup(|_app| {
            tauri::async_runtime::spawn(startup_probe());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![yohaku_http, yohaku_log])
        .run(tauri::generate_context!())
        .expect("failed to start Yohaku");
}
