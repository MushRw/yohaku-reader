/**
 * The HTTP layer of the JM protocol.
 *
 * Contract: `client.get('/album', { id })` resolves with the *decrypted*
 * payload, or rejects with a `SiteError` whose `kind` tells the UI what to do.
 * Nothing here touches the DOM, so it is fully unit/integration testable.
 */

import { aesEcbDecrypt, md5 } from './crypto.js';
import {
  AD_PATHS,
  BOOTSTRAP_SALT,
  BOOTSTRAP_URLS,
  CLIENT_VERSION,
  CONTENT_SALTS,
  DEFAULT_TIMEOUT_MS,
  PATHS,
  TOKEN_SALT,
} from './constants.js';
import { SiteError, isAbort } from './errors.js';
import { LineManager } from './line-manager.js';
import { SITE } from './site.js';
import { isSiteConfigured } from './site-profile.js';
import { createDefaultStorage, type SiteStorage } from './storage.js';
import type { AppSetting, BootstrapDocument, Envelope, LineInfo, LineState } from './types.js';

/**
 * Mirror host names for the media CDN.
 *
 * They all serve a byte-identical tree (verified: the same page path returns
 * the same 170 KB from every one of them). Two independent reasons to pin the
 * order here instead of trusting the host inside the URL:
 *
 *  1. `/comic_read` hands out a *different* host on every call
 *     (the site hands out a different alias on every call), and a changing
 *     hostname is a changing cache key: the WebView re-downloads the same
 *     200 KB page on every visit even though the CDN sends
 *     `max-age=315360000`.
 *  2. Several of those aliases do not resolve at all from some networks, which
 *     cost a failed request before the fallback could kick in.
 *
 * So the fixed list is tried in order and the URL's own host is kept only as
 * the last resort.
 */
const IMAGE_MIRRORS: readonly string[] = SITE.imageMirrors;

/** Remembers which mirror actually served an image last time. */
const PREFERRED_HOST_KEY = 'yohaku.imgHost';

/**
 * Per-mirror health, used to keep dead mirrors out of the rotation.
 *
 * Measured against the live CDN: one TCP connection tops out around 60-90 KB/s
 * regardless of which mirror answers, while six parallel connections add up to
 * roughly 500 KB/s. These mirrors are separate Cloudflare zones on different
 * edges, so they do not share a connection pool — spreading pages across them
 * is the only lever the browser gives us over per-connection throttling.
 */
interface ImageHostStat {
  ok: number;
  fail: number;
  /**
   * Answers that arrived, but too late to be worth waiting for.
   *
   * Kept apart from `fail` on purpose: a mirror that is merely slow still
   * delivers the page, so sending it to the cooldown corner would shrink the
   * rotation every time the network hiccups — and a shorter rotation is how a
   * slow chapter becomes a stuck one.
   */
  slow: number;
  latencyMs: number | null;
  cooldownUntil: number;
  /**
   * Wall-clock times of recent page loads, oldest first, in ms.
   *
   * An EMA of every answer was not enough to decide when a page is *late*:
   * one 12 s stall moves the average for the rest of the session, so either
   * the ceiling stays inflated or the only alternative is a hardcoded guess.
   * The median of the last dozen loads answers "how long does this mirror
   * normally take" directly, which is the question the stall timer asks.
   */
  samples: number[];
  /**
   * The first two page loads on this mirror.
   *
   * They pay for DNS and a TLS handshake that never happens again, so folding
   * them into `samples` would push the median up by several hundred ms. Kept
   * only as a fallback for the first pages of a cold session.
   */
  coldSamples: number[];
  /**
   * Races this mirror has been in: it delivered, but another line did first.
   *
   * Purely a ranking hint. A loss is not a failure — the image arrived — so
   * it must never start a cooldown, but a host that keeps losing is measurably
   * the slower of two working mirrors and should stop leading.
   */
  hedgeWon: number;
  hedgeLost: number;
}

/** Latency assumed for a mirror that has not answered yet. */
const UNTESTED_IMAGE_MS = 900;

/** How many page timings per mirror feed the median. */
const IMAGE_SAMPLE_WINDOW = 12;

/** Timings this short are an HTTP-cache hit, not a measurement. */
const IMAGE_SAMPLE_MIN_MS = 150;

/** Beyond this the request failed rather than arrived; `onerror` owns it. */
const IMAGE_SAMPLE_MAX_MS = 30_000;

/** Enough samples to trust a median. */
const IMAGE_MIN_SAMPLES = 3;

/**
 * Wall-clock assumed when no mirror has been measured yet.
 *
 * This is the deadline for the *first* pages of a session, before any mirror
 * has a median — and those are precisely the pages a cold start cannot afford
 * to duplicate. Measured against the live site, four seconds was not enough:
 * the first page of a chapter was still in flight when the timer fired, so a
 * second line was opened for a page that arrived on its own, and 189 KB came
 * down the link twice for one screen. Six is past the point where a healthy
 * cold request has answered and still well short of the eight-second ceiling a
 * measured mirror gets, so a genuinely dead host is abandoned only two seconds
 * later than before — at the cost of no duplicate bytes on the pages that do
 * work.
 */
const DEFAULT_IMAGE_STALL_MS = 6_000;

/**
 * Multiple of the median that counts as "this page is late".
 *
 * The median is by definition the point half the pages beat, so 1.8× would
 * call a near-majority of *normal* pages stalled and turn every chapter into a
 * chain of redundant downloads. At 2.5× roughly one page in seven trips it,
 * which is the shape of an actual hiccup rather than of the link itself.
 */
const IMAGE_STALL_FACTOR = 2.5;

/** Never wait less than this, however fast the mirror has been. */
const IMAGE_STALL_MIN_MS = 2_500;

/**
 * Never wait longer than this, however slow the mirror has been.
 *
 * A weak-signal phone measures 3-4 s even when the mirror is doing its best,
 * so 2.5× lands near 10 s. Clamping that to 5 s would declare every page on a
 * slow-but-working link stalled, and a second line re-queues from zero — worse
 * than waiting for the first one.
 */
const IMAGE_STALL_MAX_MS = 8_000;

/**
 * What a timing is allowed to teach us.
 *
 * `page` is a comic page requested while it was on screen: the only sample
 * that describes what the reader actually waits for. Covers are three orders
 * of magnitude smaller, and a preloaded page shares bandwidth with the pages
 * ahead of it, so folding either into the median makes it describe the
 * preloader instead of the link.
 */
export type ImageSampleKind = 'page' | 'other';

/** Median of a timing list, or null when there is nothing to take one of. */
function medianOf(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1
    ? sorted[mid]
    : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

/**
 * Wall-clock ceiling on one logical request, retries and backoff included.
 *
 * `timeoutMs` bounds a single attempt, so with three attempts a dead line can
 * hold the UI for the sum of them plus backoff. On a phone that reads as "the
 * app is stuck", and every screen behind it waits. This is the number the user
 * actually experiences, so it is capped independently of the attempt count.
 */
const DEFAULT_BUDGET_MS = 20_000;

/** Never start an attempt with less time than this left in the budget. */
const MIN_ATTEMPT_MS = 1_500;

/**
 * `/setting` only supplies `img_host` for covers, and on a cold start it runs
 * *in front of* whatever the page actually asked for. Giving it the normal
 * leash means a dead line delays the content by two request budgets; six
 * seconds is plenty for a document this small.
 */
const SETTING_TIMEOUT_MS = 6_000;

/**
 * How long to leave `/setting` alone after it fails.
 *
 * Without this every following request queues the same doomed call again and
 * the app never gets past the first screen: the failure has to be remembered
 * somewhere, and a stale `img_host` is worth less than a page that renders.
 */
const SETTING_RETRY_MS = 30_000;

/** Cooldown after a mirror fails to serve an image, multiplied by failure count. */
const IMAGE_COOLDOWN_MS = 45_000;

/**
 * How many mirrors take part in the round-robin.
 *
 * Wider than this and a chapter opening fires too many handshakes at once,
 * which is what used to make the WebView reset connections in the first place.
 */
const IMAGE_SPREAD = 5;

export interface SiteClientOptions {
  /** Sent as the second half of `Tokenparam`. */
  version?: string;
  /** Per-attempt timeout in milliseconds. */
  timeoutMs?: number;
  /** Total attempts per logical request, including the first one. */
  maxAttempts?: number;
  /**
   * Ceiling on one logical request across all attempts, in milliseconds.
   *
   * `timeoutMs` is not honoured by every transport — the Android WebView
   * bridge drops `AbortSignal` — so the client stops waiting on its own clock
   * as well. This is the outer bound; `timeoutMs` divides it into attempts.
   */
  budgetMs?: number;
  /** Content language, appended to every GET like the stock client does. */
  lang?: string;
  /** Injected for tests / non-browser runtimes. */
  fetchImpl?: typeof fetch;
  storage?: SiteStorage;
  /** Clock override, in milliseconds. */
  now?: () => number;
  /** Called when the server rejects the stored credentials. */
  onUnauthorized?: () => void;
  /**
   * Called when a request fails for network reasons (no route to the host,
   * DNS failure, TLS reset). The browser's `navigator.onLine` only knows
   * whether a link exists, so an app that wants to warn about a dead network
   * needs to hear about it from the requests themselves.
   */
  onNetworkError?: (error: SiteError) => void;
  /**
   * Called after a request succeeds. The counterpart of `onNetworkError`: the
   * app uses it to take the offline notice down again as soon as the network
   * is back, instead of waiting for the next health probe.
   */
  onNetworkOk?: () => void;
  onLinesChange?: (lines: LineState[]) => void;
}

export interface RequestOptions {
  signal?: AbortSignal;
  /** Skip the retry loop (used for speculative calls like speed tests). */
  noRetry?: boolean;
  timeoutMs?: number;
  /** Override the client's whole-request ceiling for this call. */
  budgetMs?: number;
  /** Internal: do not pre-fetch `/setting` (prevents a request cycle). */
  skipSetting?: boolean;
  /**
   * Bypass the HTTP cache.
   *
   * The health probe needs this: a cached response would answer "yes, the
   * server is reachable" while the network is in fact dead, and the offline
   * banner would flip back on immediately.
   */
  noCache?: boolean;
  /**
   * Keep the stored credentials when the server answers 401.
   *
   * `/login` rejects a wrong password with 401; without this flag that would
   * look like an expired session and wipe the tokens of the account that is
   * already signed in.
   */
  preserveAuth?: boolean;
  /**
   * Send no `Authorization` / `AVS` and no cookies.
   *
   * Used by `/login`: when the request carries a live session the server
   * answers 200 with the *current* member instead of rejecting the new
   * credentials, so switching accounts silently did nothing.
   */
  anonymous?: boolean;
}

export interface AuthState {
  /** JWT for the `Authorization: Bearer` header. */
  jwt?: string | null;
  /** Session value for the `AVS` cookie. */
  avs?: string | null;
}

const STORAGE_KEYS = {
  apiUrl: 'yohaku.apiUrl',
  lines: 'yohaku.lines',
  /** Per-line success/failure counts, so a cold start knows who worked. */
  lineHealth: 'yohaku.lineHealth',
  jwt: 'yohaku.jwt',
  avs: 'yohaku.avs',
  setting: 'yohaku.setting',
} as const;

/**
 * How long line-health writes may coalesce.
 *
 * `onChange` fires on every answered request, and `localStorage.setItem` is
 * synchronous; one write per request is not free on a phone. A second's worth
 * of loss is acceptable — the next launch would just re-learn it.
 */
const LINE_HEALTH_WRITE_MS = 1_000;

function encodeParams(params: Record<string, unknown>): string {
  const sp = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null || v === '') continue;
    sp.append(k, String(v));
  }
  return sp.toString();
}

function normalizeHost(host: string): string {
  const trimmed = host.trim().replace(/\/+$/, '');
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
}

/** `https://host/` → `host`, which is the form `LineManager` keys on. */
function bareHost(url: string | null | undefined): string | null {
  if (!url) return null;
  const host = url.trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '').replace(/\/+$/, '');
  return host || null;
}

export class SiteClient {
  readonly lines: LineManager;

  private readonly version: string;
  private readonly timeoutMs: number;
  private readonly maxAttempts: number;
  private readonly budgetMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly storage: SiteStorage;
  private readonly now: () => number;
  private readonly onUnauthorized?: () => void;
  private readonly onNetworkError?: (error: SiteError) => void;
  private readonly onNetworkOk?: () => void;

  private lang: string;
  private apiUrl: string | null = null;
  private setting: AppSetting | null = null;
  private bootstrapped: Promise<BootstrapDocument> | null = null;
  /** Last media host that served an image; kept across launches. */
  private imageHost: string | null;
  /** Rolling health per mirror, so a broken one drops out of the rotation. */
  private imageStats = new Map<string, ImageHostStat>();
  /** Whether this session has already read the saved line health. */
  private healthRestored = false;
  /** Coalesced write of the last snapshot passed to `persistLineHealth`. */
  private pendingLineHealth: string | null = null;
  /** What the storage already holds, so identical snapshots are not rewritten. */
  private storedLineHealth = '';
  private lineHealthTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: SiteClientOptions = {}) {
    this.version = options.version ?? CLIENT_VERSION;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.budgetMs = options.budgetMs ?? DEFAULT_BUDGET_MS;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.storage = options.storage ?? createDefaultStorage();
    this.now = options.now ?? (() => Date.now());
    this.onUnauthorized = options.onUnauthorized;
    this.onNetworkError = options.onNetworkError;
    this.onNetworkOk = options.onNetworkOk;
    this.lang = options.lang ?? this.storage.get('yohaku.lang') ?? 'TW';
    this.imageHost = this.storage.get(PREFERRED_HOST_KEY);

    this.lines = new LineManager({
      now: this.now,
      onChange: (snapshot) => {
        this.persistLineHealth(snapshot);
        options.onLinesChange?.(snapshot);
      },
    });

    // Restore a previously persisted line set so a warm start can fire the
    // first request immediately instead of waiting on the bootstrap file.
    const cachedLines = this.storage.get(STORAGE_KEYS.lines);
    const cachedUrl = this.storage.get(STORAGE_KEYS.apiUrl);
    if (cachedLines) {
      try {
        const parsed = JSON.parse(cachedLines) as LineInfo[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          this.applyLines(parsed);
          this.apiUrl = cachedUrl;
        }
      } catch {
        /* corrupted cache: ignore and re-bootstrap */
      }
    }

    const cachedSetting = this.storage.get(STORAGE_KEYS.setting);
    if (cachedSetting) {
      try {
        this.setting = JSON.parse(cachedSetting) as AppSetting;
      } catch {
        /* ignore */
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* auth                                                              */
  /* ---------------------------------------------------------------- */

  getAuth(): AuthState {
    return {
      jwt: this.storage.get(STORAGE_KEYS.jwt),
      avs: this.storage.get(STORAGE_KEYS.avs),
    };
  }

  setAuth(auth: AuthState): void {
    if (auth.jwt) this.storage.set(STORAGE_KEYS.jwt, auth.jwt);
    else this.storage.remove(STORAGE_KEYS.jwt);
    if (auth.avs) this.storage.set(STORAGE_KEYS.avs, auth.avs);
    else this.storage.remove(STORAGE_KEYS.avs);
  }

  clearAuth(): void {
    this.storage.remove(STORAGE_KEYS.jwt);
    this.storage.remove(STORAGE_KEYS.avs);
  }

  get isAuthenticated(): boolean {
    return Boolean(this.storage.get(STORAGE_KEYS.jwt));
  }

  setLang(lang: string): void {
    this.lang = lang;
    this.storage.set('yohaku.lang', lang);
  }

  getLang(): string {
    return this.lang;
  }

  /* ---------------------------------------------------------------- */
  /* bootstrap                                                         */
  /* ---------------------------------------------------------------- */

  /**
   * Load and decrypt the line list. Concurrent callers share one in-flight
   * request; a failure clears it so the next call can retry.
   */
  bootstrap(force = false): Promise<BootstrapDocument> {
    if (!force && this.bootstrapped) return this.bootstrapped;

    /* The committed profile is a stub. Say so once, clearly, instead of
       letting every request fail as a DNS error the UI reports as "offline". */
    if (!isSiteConfigured(SITE)) {
      throw new SiteError({
        kind: 'bootstrap',
        message: 'no site profile: copy site.example.ts to site.ts and fill it in',
      });
    }

    const run = async (): Promise<BootstrapDocument> => {
      const doc = await this.fetchBootstrapDocument();
      const lines: LineInfo[] = (doc.jm3_Server ?? [])
        .filter((pair): pair is [string, string] => Array.isArray(pair) && typeof pair[0] === 'string')
        .map(([host, label]) => ({ host, label }));

      // `Server` is the authoritative pool; `jm3_Server` adds friendly labels.
      const fallback: LineInfo[] = (doc.Server ?? []).map((host) => ({ host, label: host }));
      const merged = lines.length > 0 ? lines : fallback;
      if (merged.length === 0) {
        throw new SiteError({ kind: 'bootstrap', message: 'bootstrap returned no lines' });
      }

      this.applyLines(merged);
      this.storage.set(STORAGE_KEYS.lines, JSON.stringify(merged));

      // Keep the current line if it survived; otherwise take the best one.
      const currentHost = bareHost(this.apiUrl);
      if (!currentHost || !merged.some((l) => l.host === currentHost)) {
        const best = this.lines.pick(undefined, currentHost);
        if (best) this.setApiHost(best.host);
      }

      return doc;
    };

    this.bootstrapped = run().catch((e) => {
      this.bootstrapped = null;
      throw e;
    });
    return this.bootstrapped;
  }

  private async fetchBootstrapDocument(): Promise<BootstrapDocument> {
    const attempts = BOOTSTRAP_URLS.map((url) => this.fetchBootstrapFrom(url));
    const errors: unknown[] = [];

    // First success wins; the other requests are left to settle on their own
    // (they are tiny and already in flight).
    return new Promise<BootstrapDocument>((resolve, reject) => {
      let settled = false;
      let remaining = attempts.length;

      for (const attempt of attempts) {
        attempt.then(
          (doc) => {
            if (settled) return;
            settled = true;
            resolve(doc);
          },
          (err) => {
            errors.push(err);
            if (--remaining === 0 && !settled) {
              settled = true;
              reject(
                new SiteError({
                  kind: 'bootstrap',
                  message: 'all bootstrap endpoints failed',
                  cause: errors,
                }),
              );
            }
          },
        );
      }
    });
  }

  private async fetchBootstrapFrom(url: string): Promise<BootstrapDocument> {
    const controller = new AbortController();
    /* Bounded by the same clock as everything else: this is the very first
       request a cold install makes, and a transport that ignores the abort
       would otherwise leave the app on its splash screen indefinitely. */
    const res = await this.withDeadline(
      this.fetchImpl(url, { signal: controller.signal, cache: 'no-store' }),
      this.timeoutMs,
      () => controller.abort(),
    );
    if (!res.ok) throw new SiteError({ kind: 'http', status: res.status, path: 'bootstrap' });
    const text = (await res.text()).trim();
    const json = aesEcbDecrypt(text, md5(BOOTSTRAP_SALT));
    const doc = JSON.parse(json) as BootstrapDocument;
    if (!Array.isArray(doc.Server)) throw new Error('malformed bootstrap document');
    return doc;
  }

  /* ---------------------------------------------------------------- */
  /* host                                                              */
  /* ---------------------------------------------------------------- */

  setApiHost(host: string): void {
    const url = normalizeHost(host);
    this.apiUrl = url;
    this.storage.set(STORAGE_KEYS.apiUrl, url);
  }

  /**
   * Install a line set and, the first time this session, bring back what the
   * last one learned about those lines.
   *
   * The counters live outside `LineManager` (storage is the client's job) but
   * they are useless without the host list, which arrives here — from the
   * cached copy on a warm start, from the bootstrap document on a cold one.
   */
  private applyLines(lines: LineInfo[]): void {
    this.lines.setLines(lines);
    if (this.healthRestored) return;
    this.healthRestored = true;
    this.restoreLineHealth();
  }

  private restoreLineHealth(): void {
    const raw = this.storage.get(STORAGE_KEYS.lineHealth);
    this.storedLineHealth = raw ?? '';
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Record<string, [number, number, number]>;
      const records = Object.entries(parsed).map(([host, tuple]) => ({
        host,
        success: Number(tuple?.[0]) || 0,
        failure: Number(tuple?.[1]) || 0,
        latencyMs: typeof tuple?.[2] === 'number' && tuple[2] > 0 ? tuple[2] : null,
      }));
      this.lines.hydrate(records);
    } catch {
      /* unreadable: start the session with no history */
    }
  }

  /**
   * Remember which lines answered and how fast.
   *
   * Only hosts that have been used are written, as `[success, failure,
   * latencyMs]` — the label and the cooldown are session state, not history.
   * Writes coalesce over `LINE_HEALTH_WRITE_MS`; see that constant.
   */
  private persistLineHealth(snapshot: LineState[]): void {
    if (!this.healthRestored) return;

    const record: Record<string, [number, number, number]> = {};
    for (const s of snapshot) {
      if (s.success === 0 && s.failure === 0) continue;
      record[s.host] = [s.success, s.failure, Math.round(s.latencyMs ?? 0)];
    }
    this.pendingLineHealth = JSON.stringify(record);

    if (this.lineHealthTimer !== null) return;
    this.lineHealthTimer = setTimeout(() => {
      this.lineHealthTimer = null;
      const json = this.pendingLineHealth;
      this.pendingLineHealth = null;
      if (json === null || json === this.storedLineHealth) return;
      this.storedLineHealth = json;
      if (json === '{}') this.storage.remove(STORAGE_KEYS.lineHealth);
      else this.storage.set(STORAGE_KEYS.lineHealth, json);
    }, LINE_HEALTH_WRITE_MS);
    /* A pending timer holds a Node process open; a browser has no such worry. */
    (this.lineHealthTimer as unknown as { unref?: () => void }).unref?.();
  }

  /** Force a specific line by label or host, e.g. from a settings screen. */
  useLine(host: string): void {
    this.setApiHost(host);
  }

  get currentApiUrl(): string | null {
    return this.apiUrl;
  }

  private settingPromise: Promise<AppSetting> | null = null;
  /** When `/setting` last failed; `0` means it has not failed since it worked. */
  private settingFailedAt = 0;

  /**
   * Make the client ready to serve data: a line is selected and `/setting`
   * (which carries `img_host`) has been loaded. Covers, reader pages and the
   * speed probe all depend on that host, so resolving it up front avoids a
   * first paint full of broken images.
   */
  async ensureReady(skipSetting = false): Promise<void> {
    if (!this.apiUrl || this.lines.size === 0) {
      await this.bootstrap();
      if (!this.apiUrl) {
        const best = this.lines.pick();
        if (!best) throw new SiteError({ kind: 'bootstrap', message: 'no line available' });
        this.setApiHost(best.host);
      }
    }

    if (skipSetting || this.setting || this.settingPromise) return;

    /* A failure has to stick for a moment. Otherwise every page that opens
       afterwards queues the same doomed call again, one after another, and
       the first screen never renders at all. */
    if (this.settingFailedAt !== 0 && this.now() - this.settingFailedAt < SETTING_RETRY_MS) return;

    // Guard against re-entry: `getSetting` issues a request, which calls back
    // into `ensureReady` with `skipSetting`.
    this.settingPromise = this.getSetting()
      .then((setting) => {
        this.settingFailedAt = 0;
        return setting;
      })
      .catch(() => {
        this.settingFailedAt = this.now();
        return null as unknown as AppSetting;
      })
      .finally(() => {
        this.settingPromise = null;
      }) as Promise<AppSetting>;

    await this.settingPromise;
  }

  /* ---------------------------------------------------------------- */
  /* signing                                                           */
  /* ---------------------------------------------------------------- */

  /**
   * Headers for one request. The timestamp is computed per call — the stock
   * app freezes it at module load, which makes long sessions fail once the
   * server-side window rolls over.
   */
  private sign(withAuth = true): { time: number; headers: Record<string, string> } {
    const time = Math.floor(this.now() / 1000);
    const { jwt, avs } = withAuth ? this.getAuth() : { jwt: null, avs: null };

    const headers: Record<string, string> = {
      Tokenparam: `${time},${this.version}`,
      Token: md5(String(time) + TOKEN_SALT),
    };
    if (jwt) headers.Authorization = `Bearer ${jwt}`;
    if (avs) headers.Cookie = `AVS=${avs}`;
    return { time, headers };
  }

  /** Decrypt the `data` field of an envelope produced with `time`. */
  private unwrap(envelope: Envelope, time: number, path: string): unknown {
    const code = typeof envelope.code === 'number' ? envelope.code : 200;

    if (code === 401) {
      throw new SiteError({ kind: 'unauthorized', message: 'unauthorized', path });
    }

    const data = envelope.data;
    if (data === undefined || data === null) {
      if (code !== 200 && code !== 0) {
        throw new SiteError({
          kind: 'business',
          message: String(envelope.errorMsg ?? envelope.msg ?? `code ${code}`),
          path,
        });
      }
      return null;
    }

    // Some endpoints answer with plain objects instead of a cipher string.
    if (typeof data !== 'string') {
      if (code !== 200 && code !== 0) {
        throw new SiteError({
          kind: 'business',
          message: String(envelope.errorMsg ?? envelope.msg ?? `code ${code}`),
          path,
        });
      }
      return data;
    }

    const isAd = AD_PATHS.has(path);
    for (const salt of CONTENT_SALTS) {
      const key = isAd ? md5(salt) : md5(String(time) + salt);
      try {
        return JSON.parse(aesEcbDecrypt(data, key));
      } catch {
        /* try the next salt */
      }
    }

    throw new SiteError({ kind: 'decrypt', message: 'could not decrypt payload', path });
  }

  /* ---------------------------------------------------------------- */
  /* requests                                                          */
  /* ---------------------------------------------------------------- */

  async get<T = unknown>(path: string, params: Record<string, unknown> = {}, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>(path, 'GET', params, opts);
  }

  async post<T = unknown>(path: string, params: Record<string, unknown> = {}, opts: RequestOptions = {}): Promise<T> {
    return this.request<T>(path, 'POST', params, opts);
  }

  private async request<T>(
    path: string,
    method: 'GET' | 'POST',
    params: Record<string, unknown>,
    opts: RequestOptions,
  ): Promise<T> {
    await this.ensureReady(opts.skipSetting);

    const maxAttempts = opts.noRetry ? 1 : this.maxAttempts;
    const tried = new Set<string>();
    let lastError: unknown = null;
    /* Everything below shares one clock. A dead line is worth one short
       attempt and a failover, not three full timeouts in a row. */
    const budgetEnd = this.now() + (opts.budgetMs ?? this.budgetMs);

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const remaining = budgetEnd - this.now();
      if (attempt > 0 && remaining < MIN_ATTEMPT_MS) break;

      /* The line that last answered leads. On a cold start every line scores
         the same, and picking the first one in the list cost 1.5 s against a
         host answering 503 before the failover found a live one. */
      const line = this.lines.pick(tried, bareHost(this.apiUrl));
      if (!line) break;
      tried.add(line.host);

      const startedAt = this.now();
      try {
        const result = await this.attempt<T>(line.host, path, method, params, {
          ...opts,
          timeoutMs: Math.min(opts.timeoutMs ?? this.timeoutMs, remaining),
        });
        this.lines.reportSuccess(line.host, this.now() - startedAt);
        this.setApiHost(line.host);
        /* The server answered — whatever was broken about the network is
           working again. */
        this.onNetworkOk?.();
        return result;
      } catch (e) {
        lastError = e;

        if (isAbort(e) || opts.signal?.aborted) {
          throw new SiteError({ kind: 'aborted', path, host: line.host, cause: e });
        }

        const siteErr = e instanceof SiteError ? e : null;

        // A rejected credential is not a line problem: surface it immediately.
        if (siteErr?.kind === 'unauthorized') {
          /* Only a request that actually carried credentials can conclude that
             those credentials are dead. Anonymous calls (image lists, hot tags,
             the health probe) can be refused for reasons that have nothing to
             do with the session — one mirror answers `/hot_tags` with
             "Not legal request." — and wiping the tokens there logs the user
             out over someone else's 401. */
          if (!opts.anonymous && !opts.preserveAuth) {
            this.clearAuth();
            this.onUnauthorized?.();
          }
          throw siteErr;
        }
        // A decrypt failure means a bad payload, not a dead line; don't burn
        // attempts cycling hosts over it. The exception is the error marked
        // retryable above — a body that was never JSON — which is the server
        // dropping a response rather than a key mismatch.
        if (siteErr?.kind === 'decrypt' && !siteErr.retryable) throw siteErr;
        if (siteErr && !siteErr.retryable) throw siteErr;

        this.lines.reportFailure(line.host, siteErr?.label ?? String((e as Error)?.message ?? e));

        if (attempt < maxAttempts - 1) {
          // Small, bounded backoff; the host change does most of the work.
          await this.sleep(Math.min(250 * 2 ** attempt, 1_500), opts.signal);
        }
      }
    }

    if (lastError instanceof SiteError) {
      /* A timeout is just as much a "cannot reach the server" signal as a
         refused connection, so both count as the network being down. */
      if (lastError.kind === 'network' || lastError.kind === 'timeout') {
        this.onNetworkError?.(lastError);
      }
      throw lastError;
    }
    const networkError = new SiteError({
      kind: 'network',
      message: lastError ? String((lastError as Error)?.message ?? lastError) : 'no line available',
      path,
      cause: lastError,
    });
    this.onNetworkError?.(networkError);
    throw networkError;
  }

  private async attempt<T>(
    host: string,
    path: string,
    method: 'GET' | 'POST',
    params: Record<string, unknown>,
    opts: RequestOptions,
  ): Promise<T> {
    const base = normalizeHost(host);
    const { time, headers } = this.sign(!opts.anonymous);

    let url = `${base}/${path}`;
    let body: BodyInit | undefined;

    if (method === 'GET') {
      const merged: Record<string, unknown> = { ...params };
      // The stock client always sends a language; the server uses it to pick
      // display strings, so requests without it look inconsistent.
      if (!('lang' in merged)) merged.lang = this.lang;
      const qs = encodeParams(merged);
      if (qs) url += `?${qs}`;
    } else {
      const form = new FormData();
      for (const [k, v] of Object.entries(params)) {
        if (v === undefined || v === null) continue;
        form.append(k, String(v));
      }
      body = form;
    }

    const controller = new AbortController();
    /* Positive on purpose: the budget has already refused to start an attempt
       with too little time left, so anything left here is worth trying. */
    const timeoutMs = Math.max(1, opts.timeoutMs ?? this.timeoutMs);
    let timedOut = false;

    const onExternalAbort = () => controller.abort();
    opts.signal?.addEventListener('abort', onExternalAbort, { once: true });

    try {
      const res = await this.withDeadline(
        this.fetchImpl(url, {
          method,
          headers,
          body,
          signal: controller.signal,
          credentials: opts.anonymous ? 'omit' : 'include',
          referrerPolicy: 'no-referrer',
          ...(opts.noCache ? { cache: 'no-store' as RequestCache } : {}),
        }),
        timeoutMs,
        () => {
          timedOut = true;
          controller.abort();
        },
      );

      if (res.status === 401) {
        /*
         * A 401 is not always "the session died" — `login` answers a wrong
         * password with 401 plus a readable `errorMsg` ("无效的用户名和/或密码!").
         * The body has to be read here, before the generic unauthorized path
         * replaces that message with a useless constant.
         */
        let message = 'unauthorized';
        try {
          const body = (await res.json()) as Envelope;
          message = String(body?.errorMsg ?? body?.msg ?? message);
        } catch {
          /* no body to read: keep the generic message */
        }
        throw new SiteError({ kind: 'unauthorized', status: 401, message, path, host });
      }

      // 400 carries a business rejection body worth reading; everything else
      // non-2xx is a transport-level problem.
      if (!res.ok && res.status !== 400) {
        throw new SiteError({
          kind: 'http',
          status: res.status,
          path,
          host,
          retryable: res.status >= 500 || res.status === 429 || res.status === 408,
        });
      }

      let envelope: Envelope;
      try {
        envelope = (await res.json()) as Envelope;
      } catch {
        /* A body that is not JSON is not the same failure as a payload that
           will not decrypt. The live server answers the busier endpoints
           (`categories/filter` among them) with an empty or truncated body
           every so often; measured 1 in 5 on a cold morning, and the very
           next attempt succeeds. Marked retryable so the host rotation picks
           it up instead of showing the user an error page for a one-off. */
        throw new SiteError({ kind: 'decrypt', message: 'response was not JSON', path, host, retryable: true });
      }

      if (res.status === 400) {
        throw new SiteError({
          kind: 'business',
          status: 400,
          message: String(envelope.errorMsg ?? envelope.msg ?? 'bad request'),
          path,
          host,
          retryable: false,
        });
      }

      return this.unwrap(envelope, time, path) as T;
    } catch (e) {
      if (timedOut) {
        throw new SiteError({ kind: 'timeout', path, host, message: `timeout after ${timeoutMs}ms` });
      }
      if (isAbort(e)) throw e;
      if (e instanceof SiteError) throw e;
      throw new SiteError({
        kind: 'network',
        message: String((e as Error)?.message ?? e),
        path,
        host,
        cause: e,
        retryable: true,
      });
    } finally {
      opts.signal?.removeEventListener('abort', onExternalAbort);
    }
  }

  /**
   * Reject after `ms` no matter what the transport does.
   *
   * `AbortSignal` is not honoured everywhere: the Android WebView bridge in
   * Capacitor forwards neither the signal nor a socket timeout to its native
   * request, so a request to a silently dropped route stays pending for
   * minutes. Racing it against a timer is the only way to guarantee that the
   * caller gets control back — and control is what the line failover, the
   * offline banner and the retry-on-reconnect all hang off.
   */
  private withDeadline<T>(work: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
    if (!(ms > 0)) return work;
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        onTimeout();
        reject(new Error('yohaku:deadline'));
      }, ms);
      const settle = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        fn();
      };
      /* Both handlers are attached, so an abandoned request that fails later
         cannot surface as an unhandled rejection. */
      work.then(
        (value) => settle(() => resolve(value)),
        (error) => settle(() => reject(error)),
      );
    });
  }

  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new SiteError({ kind: 'aborted' }));
        return;
      }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new SiteError({ kind: 'aborted' }));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /* ---------------------------------------------------------------- */
  /* settings / images                                                 */
  /* ---------------------------------------------------------------- */

  /** Fetch and cache `/setting`; callers get `img_host` from here. */
  async getSetting(force = false): Promise<AppSetting> {
    if (this.setting && !force) return this.setting;
    const setting = await this.get<AppSetting>(
      PATHS.setting,
      {},
      {
        skipSetting: true,
        /* Short leash, and no third attempt: this call sits in front of page
           content and only decides which host covers come from. */
        timeoutMs: SETTING_TIMEOUT_MS,
        budgetMs: SETTING_TIMEOUT_MS * 1.5,
      },
    );
    this.setting = setting ?? null;
    if (setting) this.storage.set(STORAGE_KEYS.setting, JSON.stringify(setting));
    return setting;
  }

  get cachedSetting(): AppSetting | null {
    return this.setting;
  }

  /**
   * Round-trip time to a specific host, measured without disturbing the line
   * pool. Used by the settings screen to show live latency per line.
   */
  async probeHost(host: string, timeoutMs = 8_000): Promise<number | null> {
    const { headers } = this.sign();
    const controller = new AbortController();
    const started = this.now();

    try {
      const res = await this.withDeadline(
        this.fetchImpl(`${normalizeHost(host)}/${PATHS.setting}?lang=${encodeURIComponent(this.lang)}`, {
          headers,
          signal: controller.signal,
          cache: 'no-store',
          credentials: 'include',
          referrerPolicy: 'no-referrer',
        }),
        timeoutMs,
        () => controller.abort(),
      );
      if (!res.ok) return null;
      await res.arrayBuffer();
      return this.now() - started;
    } catch {
      return null;
    }
  }

  /**
   * Absolute image URL for a host-relative path returned by the API.
   *
   * The server mixes three forms: full URLs, protocol-relative URLs
   * (`//cdn-msp.example/...`, which already carry their own host), and plain
   * paths that must be joined onto `img_host`. Joining blindly produces
   * `https://img_host//cdn-other/...`, which silently 404s.
   */
  resolveImage(path: string | undefined | null): string {
    if (!path) return '';
    if (/^https?:\/\//i.test(path) || path.startsWith('data:')) return path;
    if (path.startsWith('//')) return `https:${path}`;

    const host = this.setting?.img_host ?? this.apiUrl ?? '';
    if (!host) return path;
    const base = normalizeHost(String(host));
    return `${base}${path.startsWith('/') ? path : `/${path}`}`;
  }

  /**
   * Every URL worth trying for one image, best first.
   *
   * The media CDN is replicated across several host names that serve a
   * byte-identical tree. Two things matter here:
   *
   *  - Failover: the WebView intermittently resets the TLS handshake for one
   *    name while a sibling loads the same file, so callers walk this list on
   *    error instead of declaring the page dead.
   *  - Spread: every mirror is its own Cloudflare zone, and a single
   *    connection to one of them is capped at 60-90 KB/s. If every page starts
   *    on the same mirror, every page shares one TCP connection and the whole
   *    chapter crawls. Passing `slot` (the page index) rotates which healthy
   *    mirror leads, so five pages open five connections and the chapter
   *    arrives several times faster.
   *
   * `slot` is stable per page, so the leading host for a given page does not
   * change between launches — which keeps the HTTP cache (max-age 10 years on
   * these files) effective.
   */
  /**
   * Host names a page image can come from: the fixed mirrors, plus whichever
   * `img_host` the settings point at.
   *
   * Exists for connection warm-up. A cold start pays DNS, TCP and TLS on the
   * first image host before its bytes even start moving — measured at 102 +
   * 1158 + 595 ms, all of it landing on the one page being looked at.
   */
  imageHosts(): string[] {
    const hosts = [...IMAGE_MIRRORS];
    const configured = bareHost(this.setting?.img_host ? normalizeHost(String(this.setting.img_host)) : null);
    if (configured && !hosts.includes(configured)) hosts.push(configured);
    return hosts;
  }

  imageSources(path: string | undefined | null, slot?: number): string[] {
    const url = this.resolveImage(path);
    if (!url) return [];
    if (url.startsWith('data:')) return [url];

    const match = /^(https?:\/\/)([^/]+)(\/.*)?$/i.exec(url);
    if (!match) return [url];

    const [, scheme, host, rest = ''] = match;

    /* Mirrors, healthiest first, then whatever host the API happened to name.
       That name is the last resort because it rotates on every call, and a
       rotating hostname is a rotating cache key. */
    const ranked = this.rankImageMirrors();
    const hosts = [...ranked, host].filter((h, i, all) => all.indexOf(h) === i);

    let lead: string | undefined;
    if (slot !== undefined && hosts.length > 1) {
      const alive = this.liveImageMirrors();
      const spin = alive.length > 1 ? alive : ranked;
      const width = Math.min(spin.length, IMAGE_SPREAD);
      lead = spin[((Math.trunc(slot) % width) + width) % width];
    } else if (this.imageHost && hosts.includes(this.imageHost)) {
      lead = this.imageHost;
    }

    if (lead) {
      hosts.splice(hosts.indexOf(lead), 1);
      hosts.unshift(lead);
    }

    return hosts.map((h) => `${scheme}${h}${rest}`);
  }

  /**
   * Record a successful image load.
   *
   * The latency feeds the ranking that decides which mirrors stay in the
   * rotation; it is not used to funnel every page onto one winner, because
   * that is exactly the behaviour that made chapters slow.
   *
   * `kind` decides whether the timing also becomes a sample. Only `page`
   * timings are kept — see `ImageSampleKind`.
   */
  noteImageHost(url: string, latencyMs?: number, kind: ImageSampleKind = 'other'): void {
    const host = /^https?:\/\/([^/]+)/i.exec(url)?.[1];
    if (!host || !IMAGE_MIRRORS.includes(host)) return;

    const s = this.imageStat(host);
    s.ok += 1;
    s.cooldownUntil = 0;
    /* One delivery buys back one earlier hesitation, so a mirror that was slow
       during a bad minute is not ranked last for the rest of the session. */
    s.slow = Math.max(0, s.slow - 1);
    if (typeof latencyMs === 'number' && Number.isFinite(latencyMs)) {
      s.latencyMs = s.latencyMs === null ? latencyMs : s.latencyMs * 0.7 + latencyMs * 0.3;
      this.recordImageSample(s, latencyMs, kind);
    }

    if (host !== this.imageHost) {
      this.imageHost = host;
      this.storage.set(PREFERRED_HOST_KEY, host);
    }
  }

  /**
   * Record the outcome of a race between two lines for the same page.
   *
   * Neither outcome is a failure: both requests were in flight and exactly one
   * of them won. What a loss means is "this mirror is slower than the one that
   * beat it", which is a ranking hint, not a reason to stop using it.
   */
  noteImageHedge(url: string, result: 'won' | 'lost'): void {
    const host = /^https?:\/\/([^/]+)/i.exec(url)?.[1];
    if (!host || !IMAGE_MIRRORS.includes(host)) return;

    const s = this.imageStat(host);
    if (result === 'won') s.hedgeWon += 1;
    else s.hedgeLost += 1;
  }

  /**
   * How long this mirror gets before a second line is worth opening.
   *
   * Derived from the mirror's own median page time, falling back to every
   * mirror's samples and finally to a fixed ceiling. Kept here rather than in
   * the reader so the decision and the samples that justify it live together.
   */
  imageStallMs(url?: string | null): number {
    const host = url ? /^https?:\/\/([^/]+)/i.exec(url)?.[1] : null;
    const own = host ? this.imageStats.get(host) : undefined;
    const p50 = (own ? this.hostP50(own) : null) ?? this.globalP50();
    if (p50 === null) return DEFAULT_IMAGE_STALL_MS;
    return Math.min(IMAGE_STALL_MAX_MS, Math.max(IMAGE_STALL_MIN_MS, Math.round(p50 * IMAGE_STALL_FACTOR)));
  }

  /**
   * Record a failed image load so the mirror drops out of the rotation.
   *
   * Without this a dead mirror keeps receiving every fifth page and each of
   * those pages pays a full TLS timeout before the fallback runs.
   */
  noteImageFail(url: string): void {
    const host = /^https?:\/\/([^/]+)/i.exec(url)?.[1];
    if (!host || !IMAGE_MIRRORS.includes(host)) return;

    const s = this.imageStat(host);
    s.fail += 1;
    s.cooldownUntil = this.now() + IMAGE_COOLDOWN_MS * Math.min(s.fail, 4);
  }

  /**
   * Record a mirror that answered too slowly to keep waiting on.
   *
   * Deliberately weaker than `noteImageFail`: it lowers the ranking, it does
   * not start a cooldown. The page did arrive — counting it as a failure makes
   * the mirror rotation shrink under load, which is the opposite of what a
   * stalled read needs.
   */
  noteImageSlow(url: string): void {
    const host = /^https?:\/\/([^/]+)/i.exec(url)?.[1];
    if (!host || !IMAGE_MIRRORS.includes(host)) return;

    this.imageStat(host).slow += 1;
  }

  /** Refuse to send image traffic to a mirror that keeps failing. */
  private liveImageMirrors(): string[] {
    const now = this.now();
    return IMAGE_MIRRORS.filter((h) => {
      const s = this.imageStats.get(h);
      return !s || s.cooldownUntil <= now;
    });
  }

  /**
   * Mirrors by health. Order only decides the fallback chain and which names
   * join the rotation first; see `imageSources`.
   */
  private rankImageMirrors(): string[] {
    const now = this.now();
    const score = (host: string): number => {
      const s = this.imageStats.get(host);
      if (!s) return UNTESTED_IMAGE_MS;
      if (s.cooldownUntil > now) return 1e6;
      /* Half weight: a stall means the page came late, not that it failed, so
         it should tip a close call without outranking a real error. */
      const total = s.ok + s.fail + s.slow * 0.5;
      // Laplace smoothing, same shape as LineManager: one lucky success should
      // not outrank an untried mirror.
      const reliability = (s.ok + 0.75) / (total + 1);
      /* Losses are worth a fraction of a stall and capped: a mirror that keeps
         losing races is the slower of two working lines, which should decide
         which one leads, not banish the loser. */
      const lost = Math.min(s.hedgeLost, 6) * 250;
      /* Median rather than the EMA when there is one: the EMA carries a single
         bad page for the rest of the session, and this number decides which
         mirror every later page tries first. */
      const latency = this.hostP50(s) ?? s.latencyMs ?? UNTESTED_IMAGE_MS;
      return (1 - reliability) * 4000 + latency + lost;
    };
    return [...IMAGE_MIRRORS].sort((a, b) => score(a) - score(b));
  }

  /** Timings that describe this mirror's normal page, if there are enough. */
  private hostP50(s: ImageHostStat): number | null {
    const warm = s.samples.length >= IMAGE_MIN_SAMPLES ? s.samples : null;
    if (warm) return medianOf(warm);
    if (s.coldSamples.length >= 2) return medianOf(s.coldSamples);
    return null;
  }

  /** The same median across every mirror, for a host that has never answered. */
  private globalP50(): number | null {
    const pooled: number[] = [];
    for (const s of this.imageStats.values()) {
      /* Cold samples included: this is the fallback for a host with no data at
         all, and a slightly inflated number beats the fixed constant. */
      pooled.push(...s.coldSamples, ...s.samples);
    }
    return pooled.length >= IMAGE_MIN_SAMPLES ? medianOf(pooled) : null;
  }

  private recordImageSample(s: ImageHostStat, ms: number, kind: ImageSampleKind): void {
    if (kind !== 'page') return;
    if (ms < IMAGE_SAMPLE_MIN_MS || ms > IMAGE_SAMPLE_MAX_MS) return;

    const cold = s.samples.length === 0 && s.coldSamples.length < 2;
    const list = cold ? s.coldSamples : s.samples;
    list.push(Math.round(ms));
    const cap = cold ? 2 : IMAGE_SAMPLE_WINDOW;
    if (list.length > cap) list.splice(0, list.length - cap);
  }

  private imageStat(host: string): ImageHostStat {
    let s = this.imageStats.get(host);
    if (!s) {
      s = {
        ok: 0,
        fail: 0,
        slow: 0,
        latencyMs: null,
        cooldownUntil: 0,
        samples: [],
        coldSamples: [],
        hedgeWon: 0,
        hedgeLost: 0,
      };
      this.imageStats.set(host, s);
    }
    return s;
  }
}
