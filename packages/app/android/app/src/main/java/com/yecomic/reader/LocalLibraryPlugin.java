package com.yecomic.reader;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.webkit.WebResourceResponse;
import androidx.activity.result.ActivityResult;
import androidx.documentfile.provider.DocumentFile;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayInputStream;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;

/**
 * The Android half of the local comic shelf.
 *
 * The desktop shell scans a real directory and serves bytes from a loopback
 * server. Android has no path to hand out: the Storage Access Framework gives
 * a persisted tree URI instead, every child is a separate `content://` URI, and
 * the WebView cannot load those directly. So this plugin owns both halves:
 *
 *  - `pickFolder()` asks SAF for a folder and keeps the read grant across
 *    restarts; `scan()` walks it with DocumentFile and returns the same
 *    `LocalBook` shape the Rust command returns (relative ids, sorted pages);
 *  - page bytes are served through the WebView's own request interception at
 *    `https://localhost/__yecomic/local/<token>/<relative path>`. That is the
 *    app origin, so images stay same-origin with the page — no mixed content
 *    flag, no extra port, and only paths recorded by the last scan are
 *    readable (plus a per-process token).
 *
 * `MainActivity` installs `LocalWebViewClient` so that path reaches `serve()`;
 * everything else still goes to Capacitor's own local server.
 */
@CapacitorPlugin(name = "LocalLibrary")
public class LocalLibraryPlugin extends Plugin {

    private static final String PREFS = "yecomic_local";
    private static final String KEY_ROOT = "root";
    private static final String LOCAL_PREFIX = "/__yecomic/local/";
    private static final Set<String> IMAGE_EXTS = new HashSet<>(
        Arrays.asList("jpg", "jpeg", "png", "webp", "avif", "gif", "bmp", "jxl", "heic")
    );

    private static final Comparator<DocumentFile> BY_NAME = (a, b) -> {
        String na = a.getName() == null ? "" : a.getName();
        String nb = b.getName() == null ? "" : b.getName();
        int cmp = na.compareToIgnoreCase(nb);
        return cmp != 0 ? cmp : na.compareTo(nb);
    };

    private final String token = UUID.randomUUID().toString().replace("-", "");
    /** Relative path inside the picked tree -> content URI, rebuilt by each scan. */
    private volatile Map<String, String> pages = Collections.emptyMap();

    private static final class Entry {
        final DocumentFile file;
        final String rel;

        Entry(DocumentFile file, String rel) {
            this.file = file;
            this.rel = rel;
        }
    }

    private SharedPreferences prefs() {
        return getContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }

    @PluginMethod
    public void pickFolder(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        startActivityForResult(call, intent, "folderPicked");
    }

    @ActivityCallback
    private void folderPicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK) {
            call.resolve();
            return;
        }
        Intent data = result.getData();
        Uri treeUri = data != null ? data.getData() : null;
        if (treeUri == null) {
            call.resolve();
            return;
        }
        ContentResolver resolver = getContext().getContentResolver();
        try {
            resolver.takePersistableUriPermission(treeUri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
        } catch (SecurityException error) {
            // Without a persistable grant the folder would vanish on the next
            // launch; saying so now beats an empty shelf tomorrow.
            call.reject("这个位置不支持长期授权，请换一个文件夹");
            return;
        }
        String previous = prefs().getString(KEY_ROOT, null);
        if (previous != null && !previous.equals(treeUri.toString())) {
            try {
                resolver.releasePersistableUriPermission(Uri.parse(previous), Intent.FLAG_GRANT_READ_URI_PERMISSION);
            } catch (Exception ignored) {}
        }
        prefs().edit().putString(KEY_ROOT, treeUri.toString()).apply();
        JSObject ret = new JSObject();
        ret.put("path", treeUri.toString());
        call.resolve(ret);
    }

    @PluginMethod
    public void clearFolder(PluginCall call) {
        String root = prefs().getString(KEY_ROOT, null);
        if (root != null) {
            try {
                getContext()
                    .getContentResolver()
                    .releasePersistableUriPermission(Uri.parse(root), Intent.FLAG_GRANT_READ_URI_PERMISSION);
            } catch (Exception ignored) {}
            prefs().edit().remove(KEY_ROOT).apply();
        }
        pages = Collections.emptyMap();
        call.resolve();
    }

    @PluginMethod
    public void scan(PluginCall call) {
        String root = call.getString("root");
        execute(() -> {
            if (root == null || root.isEmpty()) {
                call.reject("还没有选择漫画文件夹");
                return;
            }
            DocumentFile base;
            try {
                base = DocumentFile.fromTreeUri(getContext(), Uri.parse(root));
            } catch (Exception error) {
                base = null;
            }
            if (base == null || !base.exists() || !base.isDirectory()) {
                call.reject("这个文件夹已经打不开了，请重新选择");
                return;
            }
            try {
                Map<String, String> index = new HashMap<>();
                List<JSObject> books = new ArrayList<>();
                for (DocumentFile entry : sorted(base.listFiles())) {
                    String name = entry.getName();
                    if (name == null || name.startsWith(".")) continue;
                    if (!entry.isDirectory()) continue;

                    List<JSObject> chapters = chaptersOf(entry, name, name, index);
                    if (chapters.isEmpty()) continue;
                    JSObject book = new JSObject();
                    book.put("id", name);
                    book.put("title", name);
                    book.put("path", name);
                    book.put("kind", "dir");
                    book.put("chapters", new JSArray(chapters));
                    book.put("bytes", 0);
                    book.put("mtime", entry.lastModified());
                    books.add(book);
                }
                books.sort((a, b) -> a.optString("title").compareToIgnoreCase(b.optString("title")));
                pages = index;

                String server = getBridge().getServerUrl();
                if (server == null || server.isEmpty()) server = "https://localhost";
                while (server.endsWith("/")) server = server.substring(0, server.length() - 1);
                JSObject result = new JSObject();
                result.put("base", server + LOCAL_PREFIX + token);
                result.put("books", new JSArray(books));
                call.resolve(result);
            } catch (Exception error) {
                call.reject("扫描文件夹失败：" + error.getMessage());
            }
        });
    }

    /**
     * Answer a WebView request under our local prefix, or return null so the
     * request falls through to Capacitor's normal asset/proxy handling.
     */
    public WebResourceResponse serve(Uri uri) {
        if (uri == null) return null;
        String encodedPath = uri.getEncodedPath();
        String prefix = LOCAL_PREFIX + token + "/";
        if (encodedPath == null || !encodedPath.startsWith(prefix)) return null;
        String rel = Uri.decode(encodedPath.substring(prefix.length()));
        String target = pages.get(rel);
        if (target == null) return notFound();
        try {
            InputStream stream = getContext().getContentResolver().openInputStream(Uri.parse(target));
            if (stream == null) return notFound();
            Map<String, String> headers = new HashMap<>();
            headers.put("Cache-Control", "no-cache");
            return new WebResourceResponse(mimeOf(rel), null, 200, "OK", headers, stream);
        } catch (Exception error) {
            return notFound();
        }
    }

    private WebResourceResponse notFound() {
        Map<String, String> headers = new HashMap<>();
        return new WebResourceResponse(
            "text/plain",
            "utf-8",
            404,
            "Not Found",
            headers,
            new ByteArrayInputStream(new byte[0])
        );
    }

    private static String mimeOf(String path) {
        int dot = path.lastIndexOf('.');
        String ext = dot < 0 ? "" : path.substring(dot + 1).toLowerCase(Locale.ROOT);
        switch (ext) {
            case "jpg":
            case "jpeg":
                return "image/jpeg";
            case "png":
                return "image/png";
            case "webp":
                return "image/webp";
            case "avif":
                return "image/avif";
            case "gif":
                return "image/gif";
            case "bmp":
                return "image/bmp";
            case "jxl":
                return "image/jxl";
            case "heic":
                return "image/heic";
            default:
                return "application/octet-stream";
        }
    }

    private List<DocumentFile> sorted(DocumentFile[] files) {
        List<DocumentFile> out = new ArrayList<>();
        if (files != null) {
            for (DocumentFile file : files) {
                if (file != null) out.add(file);
            }
        }
        out.sort(BY_NAME);
        return out;
    }

    private static boolean isImage(DocumentFile file) {
        String name = file.getName();
        if (name == null) return false;
        int dot = name.lastIndexOf('.');
        if (dot < 0) return false;
        return IMAGE_EXTS.contains(name.substring(dot + 1).toLowerCase(Locale.ROOT));
    }

    /** Images sitting directly in `dir`, sorted, with full relative paths. */
    private List<Entry> imagesHere(DocumentFile dir, String rel) {
        List<Entry> out = new ArrayList<>();
        for (DocumentFile child : sorted(dir.listFiles())) {
            String name = child.getName();
            if (name == null || !child.isFile() || !isImage(child)) continue;
            out.add(new Entry(child, rel + "/" + name));
        }
        return out;
    }

    /** Non-hidden subfolders, sorted, with full relative paths. */
    private List<Entry> subfolders(DocumentFile dir, String rel) {
        List<Entry> out = new ArrayList<>();
        for (DocumentFile child : sorted(dir.listFiles())) {
            String name = child.getName();
            if (name == null || name.startsWith(".") || !child.isDirectory()) continue;
            out.add(new Entry(child, rel + "/" + name));
        }
        return out;
    }

    /**
     * Every image under `dir`, parents before subfolders, like the Rust walk.
     * Depth stops at three so a weird tree cannot turn one scan into minutes.
     */
    private void collectImages(DocumentFile dir, String rel, int depth, List<Entry> out) {
        if (depth > 3) return;
        List<Entry> here = new ArrayList<>();
        List<Entry> folders = new ArrayList<>();
        for (DocumentFile child : sorted(dir.listFiles())) {
            String name = child.getName();
            if (name == null) continue;
            if (child.isDirectory()) {
                folders.add(new Entry(child, rel + "/" + name));
            } else if (child.isFile() && isImage(child)) {
                here.add(new Entry(child, rel + "/" + name));
            }
        }
        out.addAll(here);
        for (Entry folder : folders) {
            collectImages(folder.file, folder.rel, depth + 1, out);
        }
    }

    private List<JSObject> chaptersOf(
        DocumentFile book,
        String bookRel,
        String title,
        Map<String, String> index
    ) {
        List<Entry> direct = imagesHere(book, bookRel);
        List<JSObject> chapters = new ArrayList<>();
        if (!direct.isEmpty()) {
            JSObject chapter = new JSObject();
            chapter.put("id", bookRel);
            chapter.put("name", title);
            chapter.put("images", new JSArray(register(direct, index)));
            chapters.add(chapter);
            return chapters;
        }
        for (Entry folder : subfolders(book, bookRel)) {
            String folderName = folder.file.getName();
            if (folderName == null) continue;
            List<Entry> pages = new ArrayList<>();
            collectImages(folder.file, folder.rel, 0, pages);
            if (pages.isEmpty()) continue;
            JSObject chapter = new JSObject();
            chapter.put("id", folder.rel);
            chapter.put("name", folderName);
            chapter.put("images", new JSArray(register(pages, index)));
            chapters.add(chapter);
        }
        return chapters;
    }

    private List<String> register(List<Entry> entries, Map<String, String> index) {
        List<String> paths = new ArrayList<>();
        for (Entry entry : entries) {
            index.put(entry.rel, entry.file.getUri().toString());
            paths.add(entry.rel);
        }
        return paths;
    }
}
