/**
 * Desktop (Tauri) bridge.
 *
 * Imported first by `main.tsx` so it is installed before any request goes out.
 * On Android/iOS the real Capacitor runtime is already present and this file
 * does nothing at all.
 *
 * Three jobs:
 *  1. `window.fetch` is routed out of the renderer. The image CDNs send no CORS
 *     headers and the page origin (`http://tauri.localhost`) is not theirs, so a
 *     plain renderer fetch fails for page bytes — the same wall Android hits.
 *  2. Two transports are tried in order: a loopback HTTP server the Rust side
 *     runs on 127.0.0.1 (`/__yecomic/fetch`), then Tauri IPC (`yecomic_http`). The loopback
 *     path is primary because it needs no injected global and no permission
 *     grant — an earlier build silently skipped the whole bridge when
 *     `window.__TAURI__` happened to be missing at bundle-eval time.
 *  3. A `Capacitor.Plugins.CapacitorHttp` shim is exposed for `lib/offline.ts`,
 *     which looks that up first. Same shape: `{ status, headers, data }` with
 *     `data` base64-encoded.
 *
 * Every bridged call is logged to `%LOCALAPPDATA%\com.yecomic.desktop\net.log`
 * so a failure can be diagnosed after the fact — a packaged build has no console
 * anyone can read.
 */

interface NativeHttpResult {
  status?: number;
  headers?: Record<string, string>;
  data?: string;
  error?: string;
}

type Call = (
  url: string,
  method: string,
  headers?: Record<string, string> | null,
  body?: string | null,
) => Promise<NativeHttpResult>;

type Invoke = (command: string, args?: Record<string, unknown>) => Promise<unknown>;

interface TauriGlobal {
  core?: { invoke?: Invoke };
}

const scope = window as unknown as {
  __TAURI__?: TauriGlobal;
  __TAURI_INTERNALS__?: { invoke?: Invoke };
  Capacitor?: { Plugins?: Record<string, unknown> };
  fetch: typeof fetch;
};

// Must be read before `scope.fetch` is replaced, otherwise logging would recurse
// through the bridge it is trying to report on.
const nativeFetch = scope.fetch.bind(window);

const KEY = 'yecomic-6f3a91c2';
const PORT_FIRST = 47653;
const PORT_TRIES = 8;
const TIMEOUT_MS = 800;

/** Shared secret and the port actually found, for other local-bridge callers. */
export const BRIDGE_KEY = KEY;

let loopbackBase: string | null = null;

/**
 * Base URL of the shell's loopback server, once it has answered a ping.
 *
 * Null in the browser and on Android. Callers that build a URL against this
 * (the local library does, for page bytes) must treat null as "no such file".
 */
export function bridgeBase(): string | null {
  return loopbackBase;
}

const short = (url: string) => (url.length > 120 ? `${url.slice(0, 117)}...` : url);

const base64ToBytes = (input: string): Uint8Array => {
  const binary = window.atob(input || '');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
};

/** Plain-fetch timeout helper; `AbortSignal.timeout` is not in every TS lib. */
const withTimeout = <T>(run: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T> => {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), ms);
  return run(controller.signal).finally(() => window.clearTimeout(timer));
};

interface Transport {
  mode: 'loopback' | 'ipc';
  call: Call;
  log: (line: string) => void;
}

async function probeLoopback(): Promise<Transport | null> {
  for (let index = 0; index < PORT_TRIES; index += 1) {
    const base = `http://127.0.0.1:${PORT_FIRST + index}`;
    try {
      // Simple GET: no custom headers, so no preflight.
      const response = await withTimeout(
        (signal) => nativeFetch(`${base}/__yecomic/ping?k=${KEY}`, { signal }),
        TIMEOUT_MS,
      );
      if (!response.ok) continue;
      const text = await response.text();
      if (!text.includes('"ok"')) continue;
      loopbackBase = base;
      return {
        mode: 'loopback',
        call: async (url, method, headers, body) => {
          const reply = await nativeFetch(`${base}/__yecomic/fetch?k=${KEY}`, {
            method: 'POST',
            // text/plain keeps this a "simple" request: no CORS preflight.
            headers: { 'content-type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({ url, method, headers: headers ?? null, body: body ?? null }),
          });
          if (!reply.ok) throw new Error(`bridge http ${reply.status}`);
          return (await reply.json()) as NativeHttpResult;
        },
        log: (line) => {
          void nativeFetch(`${base}/__yecomic/log?k=${KEY}&line=${encodeURIComponent(line)}`).catch(
            () => undefined,
          );
        },
      };
    } catch {
      /* port not ours; try the next one */
    }
  }
  return null;
}

function ipcTransport(): Transport | null {
  const invoke: Invoke | undefined =
    scope.__TAURI__?.core?.invoke ??
    (typeof scope.__TAURI_INTERNALS__?.invoke === 'function'
      ? scope.__TAURI_INTERNALS__.invoke.bind(scope.__TAURI_INTERNALS__)
      : undefined);
  if (!invoke) return null;
  return {
    mode: 'ipc',
    call: (url, method, headers, body) =>
      invoke('yecomic_http', {
        url,
        method,
        headers: headers ?? null,
        body: body ?? null,
      }) as Promise<NativeHttpResult>,
    log: (line) => {
      try {
        void Promise.resolve(invoke('yecomic_log', { line })).catch(() => undefined);
      } catch {
        /* logging must never throw into a request path */
      }
    },
  };
}

let transport: Promise<Transport | null> | null = null;

const resolveTransport = (): Promise<Transport | null> => {
  if (!transport) {
    transport = probeLoopback().then((found) => found ?? ipcTransport());
    void transport.then((resolved) => {
      const mode = resolved?.mode ?? 'none';
      resolved?.log?.(
        `boot mode=${mode} origin=${window.location.origin} host=${window.location.hostname} ` +
          `tauri=${Boolean(scope.__TAURI__)} internals=${Boolean(scope.__TAURI_INTERNALS__)} ` +
          `cap=${Boolean(scope.Capacitor)} scripts=${document.querySelectorAll('script').length}`,
      );
    });
  }
  return transport;
};

/**
 * Only take over inside the Tauri webview. `tauri.localhost` is the hostname
 * Tauri v2 always uses (Windows and Linux alike), and checking it does not
 * depend on any injected global — the thing that made the previous build
 * silently no-op.
 */
const inDesktopShell =
  scope.Capacitor?.Plugins?.['CapacitorHttp'] === undefined &&
  (window.location.hostname === 'tauri.localhost' ||
    Boolean(scope.__TAURI__) ||
    Boolean(scope.__TAURI_INTERNALS__));

/**
 * Exported because the check has to happen here, before the block below writes
 * a `Capacitor` shim onto `window`. Anything asking afterwards — the window
 * chrome does — would see the shim and conclude "Android".
 */
export const isDesktopShell = inDesktopShell;

/**
 * Call a Tauri command.
 *
 * Async and untyped on purpose: the only commands the app calls are the local
 * library ones, and a wrong argument name shows up as a rejected promise at
 * the one call site rather than as a broken global.
 */
export async function invokeCommand<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const invoke: Invoke | undefined =
    scope.__TAURI__?.core?.invoke ??
    (typeof scope.__TAURI_INTERNALS__?.invoke === 'function'
      ? scope.__TAURI_INTERNALS__.invoke.bind(scope.__TAURI_INTERNALS__)
      : undefined);
  if (!invoke) throw new Error('这台设备没有桌面桥');
  return (await invoke(command, args)) as T;
}

if (inDesktopShell) {
  const headerObject = (source: HeadersInit | undefined): Record<string, string> => {
    const out: Record<string, string> = {};
    if (!source) return out;
    if (typeof (source as Headers).forEach === 'function' && typeof (source as Headers).get === 'function') {
      (source as Headers).forEach((value, key) => {
        out[key] = value;
      });
      return out;
    }
    if (Array.isArray(source)) {
      for (const [key, value] of source) out[key] = String(value);
      return out;
    }
    for (const [key, value] of Object.entries(source as Record<string, string>)) out[key] = String(value);
    return out;
  };

  /**
   * Serialise a request body into the single string the bridge can carry.
   *
   * Only strings used to be forwarded, so every `POST` — `login`, favourites,
   * logout — went out with an empty body. `login` was the visible one: the
   * server received no credentials and answered "invalid username or password",
   * which reads as a typo rather than a broken transport, so it was never
   * reported as a networking bug.
   *
   * The client sends `FormData` (multipart with a boundary) because that is
   * what the stock app does. Rather than hand-rolling multipart, hand it to
   * `Request`, which produces exactly what a real fetch would have put on the
   * wire — including the boundary in the content-type, which has to travel
   * with the body or the server cannot parse it.
   */
  const encodeBody = async (
    body: BodyInit | null | undefined,
    headers: Record<string, string>,
  ): Promise<string | null> => {
    if (body === null || body === undefined) return null;
    if (typeof body === 'string') return body;
    try {
      const probe = new Request('http://127.0.0.1/', { method: 'POST', body });
      const type = probe.headers.get('content-type');
      if (type && !headers['content-type']) headers['content-type'] = type;
      /* Multipart is ASCII framing around UTF-8 values, so a text round trip
         is lossless here — and the Rust side hands the string straight to
         reqwest, which writes it back out as UTF-8. */
      return new TextDecoder().decode(await probe.arrayBuffer());
    } catch (error) {
      /* Blob/stream bodies have no honest text form; sending nothing beats
         sending a corrupted payload, but say so. */
      console.warn('[bridge] could not serialise request body', error);
      return null;
    }
  };

  const bridged: typeof fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!/^https?:\/\//i.test(url)) return nativeFetch(input, init);

    const active = await resolveTransport();
    // No transport at all: degrade to a normal fetch rather than killing every
    // request in the app.
    if (!active) return nativeFetch(input, init);

    const method = (init?.method || (input instanceof Request ? input.method : undefined) || 'GET').toUpperCase();
    const headers = headerObject(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    const body = await encodeBody(init?.body, headers);

    let result: NativeHttpResult;
    try {
      result = await active.call(url, method, headers, body);
    } catch (error) {
      // The transport itself failed to run (server gone, IPC denied).
      active.log(`invoke-failed ${method} ${short(url)} :: ${String((error as Error)?.message ?? error)}`);
      return nativeFetch(input, init);
    }

    if (!result || !result.status) {
      const reason = result?.error || 'network error';
      active.log(`fail ${method} ${short(url)} :: ${reason}`);
      // A real network-level failure, so the api client's offline detection and
      // retry behaviour match Android's.
      throw new TypeError(reason);
    }

    return new Response(base64ToBytes(result.data || '') as unknown as BodyInit, {
      status: result.status,
      headers: result.headers ?? {},
    });
  };

  scope.fetch = bridged;

  Object.assign(scope, {
    Capacitor: {
      isNativePlatform: () => true,
      getPlatform: () => 'windows',
      Plugins: {
        CapacitorHttp: {
          get: async (options?: { url?: string }) => {
            const active = await resolveTransport();
            if (!active) throw new Error('no transport');
            return active.call(String(options?.url ?? ''), 'GET');
          },
          request: async (options?: { url?: string; method?: string }) => {
            const active = await resolveTransport();
            if (!active) throw new Error('no transport');
            return active.call(String(options?.url ?? ''), options?.method ?? 'GET');
          },
        },
      },
    },
  });
}

export {};
