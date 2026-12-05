/**
 * Android transport for the JSON API.
 *
 * Why this exists — Capacitor's `CapacitorHttp` toggle patches `window.fetch`,
 * and for a cross-origin GET that patch hands the request to
 * `WebViewLocalServer.handleCapacitorHttpRequest`, which builds an
 * `HttpURLConnection` **without** a connect or read timeout. Only the plugin's
 * own `request()` call forwards `connectTimeout` / `readTimeout`; the
 * interceptor path never does, and it drops `AbortSignal` as well.
 *
 * On a phone that is the difference between "slow" and "dead". A route that
 * silently drops packets — a stale NAT entry after a handover, a captive
 * portal mid-handshake, an IPv6 address with no route — leaves that socket
 * waiting for the kernel, which is minutes. Our `timeoutMs` cannot fire
 * because the promise never rejects, so no failover, no offline banner, no
 * retry: just a spinner. Worse, the Java thread Chromium called
 * `shouldInterceptRequest` on stays blocked for the whole time, and they pile
 * up across a session.
 *
 * Going through `CapacitorHttp.request()` directly is the only way to give the
 * socket a deadline (the plugin reads both timeouts off the call and applies
 * them). It also keeps CORS out of the picture, so the app does not start
 * depending on a third party's preflight policy.
 *
 * On iOS, Windows and the browser this is a thin passthrough.
 */

interface NativeHttpResult {
  status?: number;
  headers?: Record<string, string>;
  data?: unknown;
}

interface HttpPlugin {
  request?: (options: Record<string, unknown>) => Promise<NativeHttpResult>;
}

interface CapacitorGlobal {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  Plugins?: Record<string, unknown>;
}

const scope = window as unknown as { Capacitor?: CapacitorGlobal };

/**
 * Socket-level limits, handed to the native request.
 *
 * Deliberately shorter than the client's 8-second attempt timeout: the JS-side
 * deadline should normally win, because it produces a typed timeout that the
 * line failover reacts to. These are the backstop for when JS is suspended or
 * the deadline somehow does not run.
 */
const CONNECT_TIMEOUT_MS = 6_000;
const READ_TIMEOUT_MS = 9_000;

let resolved: HttpPlugin | null | undefined;

/**
 * Resolved lazily and once: the plugin object does not exist until Capacitor's
 * bridge has run, and looking it up per request would build a new proxy each
 * time. `getPlatform` has to be checked — the desktop shell installs a
 * `Capacitor` shim of its own that reports `windows`.
 */
function httpPlugin(): HttpPlugin | null {
  if (resolved !== undefined) return resolved;
  const capacitor = scope.Capacitor;
  const onAndroid = capacitor?.isNativePlatform?.() === true && capacitor.getPlatform?.() === 'android';
  const plugin = onAndroid ? (capacitor?.Plugins?.['CapacitorHttp'] as HttpPlugin | undefined) : undefined;
  resolved = typeof plugin?.request === 'function' ? plugin : null;
  return resolved;
}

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
 * Flatten a request body into the single string the bridge can carry.
 *
 * The client sends `FormData` for POSTs (that is what the stock app does), so
 * the body has to keep its multipart framing *and* the boundary has to travel
 * in the content-type header — hand the body to `Request`, which produces
 * exactly what a real fetch would have written.
 */
async function encodeBody(
  body: BodyInit | null | undefined,
  headers: Record<string, string>,
): Promise<string | null> {
  if (body === null || body === undefined) return null;
  if (typeof body === 'string') return body;
  try {
    const probe = new Request('http://127.0.0.1/', { method: 'POST', body });
    const type = probe.headers.get('content-type');
    if (type && !headers['content-type'] && !headers['Content-Type']) headers['Content-Type'] = type;
    /* Multipart is ASCII framing around UTF-8 values, so a text round trip is
       lossless here and the native side writes it back out as UTF-8. */
    return new TextDecoder().decode(await probe.arrayBuffer());
  } catch (error) {
    console.warn('[android-fetch] could not serialise request body', error);
    return null;
  }
}

export const androidFetch: typeof fetch = async (input, init) => {
  const plugin = httpPlugin();
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;

  /* No plugin, or not a network URL (assets, blob:, the dev server): keep the
     browser transport. `window.fetch` is whatever is installed — the patched
     one on Android, the Tauri bridge on the desktop. */
  if (!plugin?.request || !/^https?:\/\//i.test(url)) return window.fetch(input, init);

  const request = input instanceof Request ? input : null;
  const method = (init?.method ?? request?.method ?? 'GET').toUpperCase();
  const headers = headerObject(init?.headers ?? request?.headers);
  const body = await encodeBody(init?.body ?? undefined, headers);

  let result: NativeHttpResult;
  try {
    result = await plugin.request({
      url,
      method,
      headers,
      ...(body === null ? {} : { data: body }),
      connectTimeout: CONNECT_TIMEOUT_MS,
      readTimeout: READ_TIMEOUT_MS,
    });
  } catch (error) {
    /* A rejected bridge call is a failed request. Re-running it through the
       transport that has no timeout would undo the whole point of this file,
       so the error is converted instead of retried. */
    throw new TypeError(String((error as Error)?.message ?? error));
  }

  const status = Number(result?.status ?? 0);
  if (!status) throw new TypeError('android-fetch: native request returned no status');

  /* 204/205/304 must not carry a body; the Response constructor throws on it. */
  const empty = status === 204 || status === 205 || status === 304;
  const payload =
    typeof result.data === 'string'
      ? result.data
      : result.data === undefined || result.data === null
        ? ''
        : JSON.stringify(result.data);

  return new Response(empty ? null : payload, {
    status,
    headers: result.headers ?? {},
  });
};
