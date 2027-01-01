/**
 * The one hole in the sandbox: HTTP, performed by the app.
 *
 * A script asks `yecomic.http(url, init)` and gets bytes back. It never holds a
 * socket: the request is made here, with the same transport the rest of the
 * app uses (native sockets on Android, so no CORS and a real timeout), and the
 * manifest's host allowlist has already been enforced upstream by
 * `ScriptSource` before this is called.
 *
 * `yecomic.log` lands in a small ring buffer per source instead of the console: the
 * Android WebView drops `console.log`, and "why is this source empty" is a
 * question a reader should be able to answer from the settings screen.
 */

import type { ScriptHost, ScriptRequest, ScriptStore } from '@yecomic/source';
import { androidFetch } from './android-fetch';

const REQUEST_TIMEOUT_MS = 20_000;
const LOG_LIMIT = 100;

const logs = new Map<string, string[]>();

/**
 * A source's private key-value box, kept in the app's storage under its own id.
 *
 * One JSON object per source keeps the key count flat — a source that writes
 * fifty small values must not become fifty localStorage entries — and the id in
 * the key is what stops two sources from reading each other's session.
 */
function storeFor(sourceId: string): ScriptStore {
  const key = `yecomic.source.${sourceId}.store`;
  const read = (): Record<string, string> => {
    try {
      const raw = localStorage.getItem(key);
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const record: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === 'string') record[k] = v;
      }
      return record;
    } catch {
      return {};
    }
  };
  const write = (record: Record<string, string>): void => {
    try {
      localStorage.setItem(key, JSON.stringify(record));
    } catch {
      /* Storage full or unavailable: the script sees a write that did not
         stick, which is the same as a session that expires — not a crash. */
    }
  };
  return {
    get: (name) => read()[name] ?? null,
    set: (name, value) => {
      const record = read();
      record[name] = value;
      write(record);
    },
    remove: (name) => {
      const record = read();
      delete record[name];
      write(record);
    },
  };
}

/** Append one diagnostic line, keeping the last `LOG_LIMIT`. */
export function scriptLog(sourceId: string, message: string): void {
  const lines = logs.get(sourceId) ?? [];
  lines.push(message);
  if (lines.length > LOG_LIMIT) lines.splice(0, lines.length - LOG_LIMIT);
  logs.set(sourceId, lines);
}

/** The buffered lines for one source, newest last. */
export function readScriptLog(sourceId: string): string[] {
  return [...(logs.get(sourceId) ?? [])];
}

export function clearScriptLog(sourceId: string): void {
  logs.delete(sourceId);
}

/** Headers, lower-cased, from a `Headers` instance. */
function headerRecord(headers: Headers): Record<string, string> {
  const record: Record<string, string> = {};
  headers.forEach((value, key) => {
    record[key.toLowerCase()] = value;
  });
  return record;
}

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function base64FromBytes(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : -1;
    const c = i + 2 < bytes.length ? bytes[i + 2] : -1;
    out += B64[a >> 2];
    out += B64[((a & 3) << 4) | (b >= 0 ? b >> 4 : 0)];
    out += b >= 0 ? B64[((b & 15) << 2) | (c >= 0 ? c >> 6 : 0)] : '=';
    out += c >= 0 ? B64[c & 63] : '=';
  }
  return out;
}

/**
 * Build the host for one source.
 *
 * `sourceId` is only used for the log buffer; nothing about the request depends
 * on which source is asking, which is deliberate — a per-source transport
 * would be a place for site-specific behaviour to creep back into the app.
 */
export function createScriptHost(sourceId: string): ScriptHost {
  return {
    async request(request: ScriptRequest) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
      try {
        /* A form becomes `FormData` here rather than in the script: the
           boundary, the field ordering and the content type are the same
           problem for every source, and getting them wrong looks exactly like
           a rejected password. `body` is left alone for sources that need to
           send something else. */
        let payload: BodyInit | undefined;
        if (request.form) {
          const form = new FormData();
          for (const [name, value] of Object.entries(request.form)) form.append(name, value);
          payload = form;
        } else if (request.method !== 'GET' && request.method !== 'HEAD') {
          payload = request.body;
        }

        const response = await androidFetch(request.url, {
          method: request.method,
          headers: request.headers,
          body: payload,
          signal: controller.signal,
        });

        const headers = headerRecord(response.headers);
        const body = request.binary
          ? base64FromBytes(new Uint8Array(await response.arrayBuffer()))
          : await response.text();

        if (!response.ok) {
          scriptLog(sourceId, `${request.method} ${request.url} → ${response.status}`);
        }
        /* The source reached something: whatever was wrong about the network
           is over. `store.tsx` turns this into the offline banner. A `silent`
           request (a line probe) says nothing either way — the source expected
           some of them to fail. */
        if (!request.silent) window.dispatchEvent(new Event('yecomic:online'));
        return { status: response.status, headers, body };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        scriptLog(sourceId, `${request.method} ${request.url} failed: ${message}`);
        if (!request.silent) window.dispatchEvent(new Event('yecomic:offline'));
        throw error;
      } finally {
        clearTimeout(timer);
      }
    },
    log(message) {
      scriptLog(sourceId, message);
    },
    store: storeFor(sourceId),
  };
}
