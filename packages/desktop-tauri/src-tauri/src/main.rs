#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::collections::HashMap;
use std::fs::File;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use base64::Engine as _;
use serde::Serialize;
use tiny_http::{Header, Response, Server};
use zip::ZipArchive;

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
const BRIDGE_KEY: &str = "yecomic-6f3a91c2";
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
        return Some(PathBuf::from(base).join("com.yecomic.desktop").join("net.log"));
    }
    if let Some(base) = std::env::var_os("XDG_STATE_HOME") {
        return Some(PathBuf::from(base).join("com.yecomic.desktop").join("net.log"));
    }
    let home = std::env::var_os("HOME")?;
    Some(PathBuf::from(home).join(".local/state/com.yecomic.desktop/net.log"))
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
async fn yecomic_http(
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
fn yecomic_log(line: String) {
    log_line(&format!("js {line}"));
}

/* ------------------------------------------------------------------ */
/* Local library                                                       */
/* ------------------------------------------------------------------ */

/**
 * Folders the user has granted this app.
 *
 * The only thing standing between "the reader can show a comic" and "any web
 * page that can reach 127.0.0.1 reads C:\Users\..." is this list: every path
 * that reaches the disk — a scan, or one page image — has to canonicalise to
 * somewhere under one of these entries.
 */
static LOCAL_ROOTS: OnceLock<Mutex<Vec<PathBuf>>> = OnceLock::new();

fn local_roots() -> &'static Mutex<Vec<PathBuf>> {
    LOCAL_ROOTS.get_or_init(|| Mutex::new(Vec::new()))
}

fn grant_root(root: &str) -> Result<PathBuf, String> {
    let path = std::fs::canonicalize(root).map_err(|error| format!("目录打不开: {root} ({error})"))?;
    if !path.is_dir() {
        return Err(format!("不是文件夹: {root}"));
    }
    let mut roots = local_roots().lock().map_err(|_| "root lock poisoned".to_string())?;
    if !roots.iter().any(|known| path.starts_with(known)) {
        roots.push(path.clone());
    }
    Ok(path)
}

/** True when `path` resolves inside a folder the user picked in this session. */
fn under_granted_root(path: &Path) -> bool {
    let Ok(real) = std::fs::canonicalize(path) else {
        return false;
    };
    let Ok(roots) = local_roots().lock() else {
        return false;
    };
    roots.iter().any(|root| real.starts_with(root))
}

const IMAGE_EXTS: [&str; 9] = ["jpg", "jpeg", "png", "webp", "avif", "gif", "bmp", "jxl", "heic"];
const ARCHIVE_EXTS: [&str; 2] = ["cbz", "zip"];

fn extension_of(path: &Path) -> String {
    path.extension()
        .and_then(|value| value.to_str())
        .unwrap_or("")
        .to_ascii_lowercase()
}

fn is_image(path: &Path) -> bool {
    IMAGE_EXTS.contains(&extension_of(path).as_str())
}

fn is_archive(path: &Path) -> bool {
    ARCHIVE_EXTS.contains(&extension_of(path).as_str())
}

/**
 * Every image under `dir`, parents before subfolders.
 *
 * Three levels is enough for the layouts comics actually ship in
 * (`book/chapter/page.jpg`, or `book/vol1/chapter/page.jpg`) and stops a
 * symlink loop from walking forever.
 */
fn collect_images(dir: &Path, depth: u32, out: &mut Vec<PathBuf>) {
    if depth > 3 {
        return;
    }
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut here: Vec<PathBuf> = Vec::new();
    let mut folders: Vec<PathBuf> = Vec::new();
    for entry in entries.flatten() {
        let Ok(kind) = entry.file_type() else { continue };
        let path = entry.path();
        if kind.is_dir() {
            folders.push(path);
        } else if kind.is_file() && is_image(&path) {
            here.push(path);
        }
    }
    here.sort();
    out.extend(here);
    folders.sort();
    for folder in folders {
        collect_images(&folder, depth + 1, out);
    }
}

/** Only the images sitting directly in `dir`; subfolders are not entered. */
fn images_here(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut here: Vec<PathBuf> = entries
        .flatten()
        .filter(|entry| {
            entry.file_type().map(|kind| kind.is_file()).unwrap_or(false)
                && is_image(&entry.path())
        })
        .map(|entry| entry.path())
        .collect();
    here.sort();
    here
}

fn subfolders(dir: &Path) -> Vec<PathBuf> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut folders: Vec<PathBuf> = entries
        .flatten()
        .filter(|entry| {
            entry.file_type().map(|kind| kind.is_dir()).unwrap_or(false)
                && !entry.file_name().to_string_lossy().starts_with('.')
        })
        .map(|entry| entry.path())
        .collect();
    folders.sort();
    folders
}

fn strings(paths: &[PathBuf]) -> Vec<String> {
    paths
        .iter()
        .map(|path| path.to_string_lossy().to_string())
        .collect()
}

fn modified_ms(path: &Path) -> u64 {
    std::fs::metadata(path)
        .ok()
        .and_then(|meta| meta.modified().ok())
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|span| span.as_millis() as u64)
        .unwrap_or(0)
}

/** Path of `path` inside `base`, always with forward slashes. */
fn relative_id(base: &Path, path: &Path) -> String {
    path.strip_prefix(base)
        .unwrap_or(path)
        .components()
        .map(|part| part.as_os_str().to_string_lossy().to_string())
        .collect::<Vec<_>>()
        .join("/")
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct LocalChapter {
    id: String,
    name: String,
    /** Absolute page files, in reading order. */
    images: Vec<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct LocalBook {
    /** Relative to the root: survives the root folder being moved. */
    id: String,
    title: String,
    /** Absolute path of the folder or archive. */
    path: String,
    /** `"dir"` or `"archive"`. */
    kind: String,
    chapters: Vec<LocalChapter>,
    bytes: u64,
    mtime: u64,
}

/**
 * Chapters of one book folder.
 *
 * Two layouts are common and they mean different things, so they are told
 * apart rather than merged:
 *
 *   - images sitting directly in the folder → one book, one chapter;
 *   - no images in the folder itself, only subfolders → each subfolder with
 *     images is a chapter.
 *
 * The old "flatten everything recursively" rule quietly glued chapter 1 and
 * chapter 2 into one 300-page chapter, which is exactly the thing a reader
 * with a folder-per-chapter library would notice first.
 */
fn chapters_of(base: &Path, book: &Path, title: &str) -> Vec<LocalChapter> {
    let direct = images_here(book);
    if !direct.is_empty() {
        return vec![LocalChapter {
            id: relative_id(base, book),
            name: title.to_string(),
            images: strings(&direct),
        }];
    }

    let mut chapters = Vec::new();
    for folder in subfolders(book) {
        let mut pages = Vec::new();
        collect_images(&folder, 0, &mut pages);
        if pages.is_empty() {
            continue;
        }
        let name = folder
            .file_name()
            .and_then(|value| value.to_str())
            .unwrap_or("")
            .to_string();
        chapters.push(LocalChapter {
            id: relative_id(base, &folder),
            name,
            images: strings(&pages),
        });
    }
    chapters
}

/* ------------------------------------------------------------------ */
/* Archives (CBZ / zip)                                                */
/* ------------------------------------------------------------------ */

/**
 * `p10.jpg` after `p2.jpg`, the way a person numbers pages.
 *
 * Plain lexicographic order puts all the `1x` pages before `2`, which is the
 * bug every folder-per-page archive shows first. Digit runs are compared by
 * numeric value; everything else is compared lowercased.
 */
fn natural_tokens(value: &str) -> Vec<(bool, String)> {
    let lower = value.to_lowercase();
    let mut out: Vec<(bool, String)> = Vec::new();
    let mut is_digit: Option<bool> = None;
    let mut current = String::new();
    for ch in lower.chars() {
        let digit = ch.is_ascii_digit();
        if let Some(previous) = is_digit {
            if previous != digit {
                out.push((previous, std::mem::take(&mut current)));
            }
        }
        is_digit = Some(digit);
        current.push(ch);
    }
    if let Some(previous) = is_digit {
        out.push((previous, current));
    }
    out
}

fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let left = natural_tokens(a);
    let right = natural_tokens(b);
    for (x, y) in left.iter().zip(right.iter()) {
        if x.0 != y.0 {
            return x.1.cmp(&y.1);
        }
        let order = if x.0 {
            let xs = x.1.trim_start_matches('0');
            let ys = y.1.trim_start_matches('0');
            xs.len().cmp(&ys.len()).then_with(|| xs.cmp(ys))
        } else {
            x.1.cmp(&y.1)
        };
        if order != std::cmp::Ordering::Equal {
            return order;
        }
    }
    left.len().cmp(&right.len())
}

/** `entry` is the exact zip name; `normalized` is its `/` spelling for grouping. */
struct ArchiveImage {
    entry: String,
    normalized: String,
}

/** The page-like entries of an archive, in natural reading order. */
fn archive_images(path: &Path) -> Vec<ArchiveImage> {
    let Ok(file) = File::open(path) else {
        return Vec::new();
    };
    let Ok(mut archive) = ZipArchive::new(file) else {
        return Vec::new();
    };
    let mut images = Vec::new();
    for index in 0..archive.len() {
        let raw = match archive.by_index(index) {
            Ok(entry) => {
                if entry.is_dir() {
                    None
                } else {
                    Some(entry.name().to_string())
                }
            }
            Err(_) => None,
        };
        let Some(entry) = raw else { continue };
        let normalized = entry.replace('\\', "/");
        if normalized.starts_with("__MACOSX/") {
            continue;
        }
        if normalized.split('/').any(|part| part.is_empty() || part.starts_with('.')) {
            continue;
        }
        let ext = Path::new(&normalized)
            .extension()
            .and_then(|value| value.to_str())
            .map(|value| value.to_ascii_lowercase())
            .unwrap_or_default();
        if IMAGE_EXTS.contains(&ext.as_str()) {
            images.push(ArchiveImage { entry, normalized });
        }
    }
    images.sort_by(|a, b| natural_cmp(&a.normalized, &b.normalized));
    images
}

/** Virtual page path: archive path, unit separator, entry name. */
fn archive_page_path(archive: &Path, entry: &str) -> String {
    format!("{}\u{1f}{}", archive.to_string_lossy(), entry)
}

/**
 * Chapters of one archive.
 *
 * A flat CBZ (the normal case) is one book with one chapter. An archive whose
 * images live in subfolders is treated the same way a book folder is: each
 * folder holding images becomes a chapter, named after the folder; a root
 * folder with images becomes the titled chapter.
 */
fn chapters_of_archive(base: &Path, path: &Path, title: &str) -> Vec<LocalChapter> {
    let images = archive_images(path);
    if images.is_empty() {
        return Vec::new();
    }
    let mut groups: Vec<(String, Vec<ArchiveImage>)> = Vec::new();
    for image in images {
        let dir = match image.normalized.rsplit_once('/') {
            Some((dir, _)) => dir.to_string(),
            None => String::new(),
        };
        let mut target: Option<usize> = None;
        for (index, (name, _)) in groups.iter().enumerate() {
            if *name == dir {
                target = Some(index);
                break;
            }
        }
        match target {
            Some(index) => groups[index].1.push(image),
            None => groups.push((dir, vec![image])),
        }
    }
    groups.sort_by(|a, b| natural_cmp(&a.0, &b.0));

    let book_id = relative_id(base, path);
    if groups.len() == 1 && groups[0].0.is_empty() {
        let pages = groups[0]
            .1
            .iter()
            .map(|image| archive_page_path(path, &image.entry))
            .collect();
        return vec![LocalChapter {
            id: book_id,
            name: title.to_string(),
            images: pages,
        }];
    }

    let mut chapters = Vec::new();
    for (dir, list) in groups {
        let name = if dir.is_empty() {
            title.to_string()
        } else {
            dir.rsplit('/').next().unwrap_or(&dir).to_string()
        };
        let id = if dir.is_empty() {
            book_id.clone()
        } else {
            format!("{book_id}/{dir}")
        };
        let pages = list
            .iter()
            .map(|image| archive_page_path(path, &image.entry))
            .collect();
        chapters.push(LocalChapter { id, name, images: pages });
    }
    chapters
}

/**
 * One folder's worth of comics: every subfolder that holds images, plus every
 * `.cbz`/`.zip` sitting at the top level.
 *
 * Deliberately shallow: a folder is a shelf. Archiving an entire disk into one
 * screen would make the scan slow and the shelf useless.
 */
#[tauri::command]
fn yecomic_local_scan(root: String) -> Result<Vec<LocalBook>, String> {
    let base = grant_root(&root)?;
    let entries = std::fs::read_dir(&base).map_err(|error| format!("读不了 {root}: {error}"))?;
    let mut books: Vec<LocalBook> = Vec::new();

    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') {
            continue;
        }
        let Ok(kind) = entry.file_type() else { continue };
        let path = entry.path();

        if kind.is_dir() {
            let chapters = chapters_of(&base, &path, &name);
            if chapters.is_empty() {
                continue;
            }
            books.push(LocalBook {
                id: relative_id(&base, &path),
                title: name,
                path: path.to_string_lossy().to_string(),
                kind: "dir".to_string(),
                chapters,
                bytes: 0,
                mtime: modified_ms(&path),
            });
        } else if kind.is_file() && is_archive(&path) {
            let title = path
                .file_stem()
                .and_then(|value| value.to_str())
                .unwrap_or(&name)
                .to_string();
            let chapters = chapters_of_archive(&base, &path, &title);
            if chapters.is_empty() {
                continue;
            }
            books.push(LocalBook {
                id: relative_id(&base, &path),
                title,
                path: path.to_string_lossy().to_string(),
                kind: "archive".to_string(),
                chapters,
                bytes: std::fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0),
                mtime: modified_ms(&path),
            });
        }
    }

    books.sort_by(|a, b| a.title.to_lowercase().cmp(&b.title.to_lowercase()));
    log_line(&format!("local scan root={root} books={}", books.len()));
    Ok(books)
}

/** Which folders are currently reachable; the settings screen shows these. */
#[tauri::command]
fn yecomic_local_roots() -> Vec<String> {
    local_roots()
        .lock()
        .map(|roots| roots.iter().map(|root| root.to_string_lossy().to_string()).collect())
        .unwrap_or_default()
}

fn reply_bytes(request: tiny_http::Request, status: u16, body: Vec<u8>, content_type: &str) {
    let mut response = Response::from_data(body).with_status_code(status);
    for (name, value) in [
        ("Access-Control-Allow-Origin", "*"),
        ("Access-Control-Allow-Headers", "*"),
        ("Access-Control-Allow-Methods", "GET, POST, OPTIONS"),
        /* A chapter is read repeatedly while scrolling; letting the webview
           cache the bytes is the difference between one read and ten. */
        ("Cache-Control", "max-age=300"),
        ("Content-Type", content_type),
    ] {
        if let Ok(header) = Header::from_bytes(name.as_bytes(), value.as_bytes()) {
            let _ = response.add_header(header);
        }
    }
    let _ = request.respond(response);
}

fn content_type_of(path: &Path) -> &'static str {
    match extension_of(path).as_str() {
        "jpg" | "jpeg" => "image/jpeg",
        "png" => "image/png",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "gif" => "image/gif",
        "bmp" => "image/bmp",
        "jxl" => "image/jxl",
        "heic" => "image/heic",
        "zip" | "cbz" => "application/zip",
        _ => "application/octet-stream",
    }
}

/**
 * Serves one file from a granted folder.
 *
 * Bytes rather than a `file://` URL on purpose: the webview refuses `file://`
 * from an `http://` page, and the asset protocol would need its own scope
 * configuration. Going through the bridge keeps the grant list in one place.
 */
fn reply_file(request: tiny_http::Request, path: &Path) {
    if !under_granted_root(path) {
        log_line(&format!("file reject {}", path.to_string_lossy()));
        return reply_bytes(request, 403, b"{\"error\":\"outside\"}".to_vec(), "application/json");
    }
    match std::fs::read(path) {
        Ok(bytes) => reply_bytes(request, 200, bytes, content_type_of(path)),
        Err(error) => {
            log_line(&format!("file read fail {} err={error}", path.to_string_lossy()));
            reply_bytes(request, 404, b"{\"error\":\"not found\"}".to_vec(), "application/json")
        }
    }
}

/** One page from a CBZ/zip the user already granted as part of a shelf folder. */
fn reply_archive_entry(request: tiny_http::Request, archive_path: &Path, entry_name: &str) {
    if !under_granted_root(archive_path) || !is_archive(archive_path) {
        log_line(&format!("archive reject {}", archive_path.to_string_lossy()));
        return reply_bytes(request, 403, b"{\"error\":\"outside\"}".to_vec(), "application/json");
    }
    let Ok(file) = File::open(archive_path) else {
        log_line(&format!("archive open fail {}", archive_path.to_string_lossy()));
        return reply_bytes(request, 404, b"{\"error\":\"not found\"}".to_vec(), "application/json");
    };
    let Ok(mut archive) = ZipArchive::new(file) else {
        log_line(&format!("archive bad {}", archive_path.to_string_lossy()));
        return reply_bytes(request, 404, b"{\"error\":\"bad archive\"}".to_vec(), "application/json");
    };
    let Ok(mut entry) = archive.by_name(entry_name) else {
        log_line(&format!("archive entry missing {}", archive_path.to_string_lossy()));
        return reply_bytes(request, 404, b"{\"error\":\"no entry\"}".to_vec(), "application/json");
    };
    let mut bytes = Vec::new();
    if let Err(error) = entry.read_to_end(&mut bytes) {
        log_line(&format!("archive entry read fail err={error}"));
        return reply_bytes(request, 404, b"{\"error\":\"entry read\"}".to_vec(), "application/json");
    }
    reply_bytes(request, 200, bytes, content_type_of(Path::new(entry_name)));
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
        "/__yecomic/ping" => reply(request, 200, "{\"ok\":true}".to_string()),
        "/__yecomic/log" => {
            let line = query_param(&url, "line").unwrap_or_default();
            log_line(&format!("js {line}"));
            reply(request, 200, "{\"ok\":true}".to_string())
        }
        "/__yecomic/file" => {
            let path = query_param(&url, "path").unwrap_or_default();
            if path.is_empty() {
                return reply_bytes(request, 400, b"{\"error\":\"no path\"}".to_vec(), "application/json");
            }
            if let Some((archive, entry)) = path.split_once('\u{1f}') {
                reply_archive_entry(request, Path::new(archive), entry);
            } else {
                reply_file(request, Path::new(&path));
            }
        }
        "/__yecomic/fetch" => {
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
    // Neutral default: the repo must not name the real site. Override when a
    // real baseline is needed.
    let probe =
        std::env::var("YECOMIC_PROBE_URL").unwrap_or_else(|_| "https://example.com/".to_string());
    let result = send(&probe, "GET", None, None).await;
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
        .plugin(tauri_plugin_dialog::init())
        .setup(|_app| {
            tauri::async_runtime::spawn(startup_probe());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            yecomic_http,
            yecomic_log,
            yecomic_local_scan,
            yecomic_local_roots
        ])
        .run(tauri::generate_context!())
        .expect("failed to start YeComic");
}
