/**
 * One image, several hosts: failover list and host health.
 *
 * A source can declare `imageMirrors` — hosts that serve a byte-identical copy
 * of the same image tree. The app turns one image address into a candidate
 * list over those hosts, and remembers which hosts actually deliver.
 *
 * Why this is worth the bookkeeping (measured against the live CDN):
 *
 *  - **Failover.** A single host name intermittently refuses the TLS handshake
 *    inside the WebView while a sibling loads the same file. With one address
 *    that is a missing cover or a "加载失败" page; with the list it is a hop.
 *  - **A second line.** A mirror can accept the request and then never send
 *    the bytes — the page is judged stalled after a few seconds and a spare
 *    connection on another host is opened beside it (the reader owns that
 *    timing; this module only decides *which* host is next).
 *  - **Spread.** Each mirror is its own edge, and one connection to one of
 *    them tops out at roughly 60-90 KB/s. Rotating the leading host by page
 *    index opens several connections for a chapter; a fixed lead puts every
 *    page behind one socket.
 *  - **Health.** A mirror that failed recently goes to the back for a cooldown
 *    instead of being handed every Nth page to time out again.
 *
 * The rotation by index is stable for a given page, so the leading host does
 * not change between launches and the HTTP cache (long max-age on those
 * files) keeps hitting.
 */

/** Hosts per rotation of the leading position. */
const SPREAD = 5;

/** How long a failed mirror sits out of the rotation; grows with fail count. */
const COOLDOWN_MS = 45_000;

/** Assumed latency for a host that has not answered yet. */
const UNTESTED_MS = 900;

/** Successful loads remembered per host; how many before the median is used. */
const SAMPLE_WINDOW = 12;
const MIN_SAMPLES = 3;

/** Below this a timing is a cache hit, not a measurement; above, a failure. */
const SAMPLE_MIN_MS = 150;
const SAMPLE_MAX_MS = 30_000;

/** Used to weight a stall against a hard failure without equating them. */
const STALL_WEIGHT = 0.5;

interface HostStat {
  ok: number;
  fail: number;
  slow: number;
  /** Wall-clock loads of pages from this host, oldest first. */
  samples: number[];
  /** The first couple of loads (cold DNS/TLS); kept out of `samples`. */
  cold: number[];
  cooldownUntil: number;
  latencyMs: number | null;
}

const stats = new Map<string, HostStat>();

/** Last host that delivered something; leads when no slot rotates. */
let lastGood = '';

function hostOf(url: string): string {
  const match = /^https?:\/\/([^/]+)/i.exec(url);
  return match ? match[1].toLowerCase() : '';
}

function statOf(host: string): HostStat {
  let stat = stats.get(host);
  if (!stat) {
    stat = { ok: 0, fail: 0, slow: 0, samples: [], cold: [], cooldownUntil: 0, latencyMs: null };
    stats.set(host, stat);
  }
  return stat;
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1] + sorted[middle]) / 2 : sorted[middle];
}

function hostMedian(host: string): number | null {
  const stat = stats.get(host);
  if (!stat) return null;
  if (stat.samples.length >= MIN_SAMPLES) return median(stat.samples);
  if (stat.cold.length >= 2) return median(stat.cold);
  return stat.latencyMs;
}

function noteSample(stat: HostStat, ms: number): void {
  if (ms < SAMPLE_MIN_MS || ms > SAMPLE_MAX_MS) return;
  const cold = stat.samples.length === 0 && stat.cold.length < 2;
  const list = cold ? stat.cold : stat.samples;
  list.push(Math.round(ms));
  const cap = cold ? 2 : SAMPLE_WINDOW;
  if (list.length > cap) list.splice(0, list.length - cap);
}

/** An image from `url` arrived after `ms` milliseconds. */
export function noteImageOk(url: string, ms?: number): void {
  const host = hostOf(url);
  if (!host) return;
  const stat = statOf(host);
  stat.ok += 1;
  stat.cooldownUntil = 0;
  /* One delivery buys back one earlier hesitation. */
  stat.slow = Math.max(0, stat.slow - 1);
  if (typeof ms === 'number' && Number.isFinite(ms)) {
    stat.latencyMs = stat.latencyMs === null ? ms : stat.latencyMs * 0.7 + ms * 0.3;
    noteSample(stat, ms);
  }
  lastGood = host;
}

/** An image from `url` failed outright (refused, reset, 4xx/5xx, decode). */
export function noteImageFail(url: string): void {
  const host = hostOf(url);
  if (!host) return;
  const stat = statOf(host);
  stat.fail += 1;
  stat.cooldownUntil = Date.now() + COOLDOWN_MS * Math.min(stat.fail, 4);
}

/**
 * An image from `url` arrived too late to keep waiting for.
 *
 * Weaker than a failure on purpose: the bytes did come, so it demotes the host
 * in the ranking without removing it from the rotation — shrinking the
 * rotation under load is the opposite of what a stalled read needs.
 */
export function noteImageSlow(url: string): void {
  const host = hostOf(url);
  if (!host) return;
  statOf(host).slow += 1;
}

/** Lower is better; mirrors without a record sit at the untested baseline. */
function rankHosts(mirrors: readonly string[]): string[] {
  const now = Date.now();
  const score = (host: string): number => {
    const stat = stats.get(host);
    if (!stat) return UNTESTED_MS;
    if (stat.cooldownUntil > now) return 1e6;
    const total = stat.ok + stat.fail + stat.slow * STALL_WEIGHT;
    /* Laplace smoothing: one lucky success must not outrank an untried host. */
    const reliability = (stat.ok + 0.75) / (total + 1);
    const latency = hostMedian(host) ?? UNTESTED_MS;
    return (1 - reliability) * 4000 + latency;
  };
  return [...mirrors].sort((a, b) => score(a) - score(b));
}

function alive(mirrors: readonly string[]): string[] {
  const now = Date.now();
  return mirrors.filter((host) => {
    const stat = stats.get(host);
    return !stat || stat.cooldownUntil <= now;
  });
}

/**
 * Candidate URLs for one image, best first.
 *
 * `mirrors` is the source's declared mirror list (bare hostnames); `slot` is a
 * stable per-item number (page index, album id) that rotates which host leads
 * so a grid or a chapter spreads across connections. Without mirrors — or for
 * an address that is not plain `http(s)`, like a `blob:` from disk — the list
 * is just the one URL.
 */
export function imageCandidates(
  url: string,
  mirrors: readonly string[] | undefined,
  slot?: number,
): string[] {
  if (!url) return [];
  if (!mirrors || mirrors.length === 0) return [url];
  const match = /^(https?:\/\/)([^/]+)(\/.*)?$/i.exec(url);
  if (!match) return [url];
  const [, scheme, ownHost, rest = ''] = match;
  const own = ownHost.toLowerCase();

  /* Ranked mirrors, then the URL's own host as the last resort: a source's
     own address is never dropped, even when it is not in the mirror list. */
  const ranked = rankHosts(mirrors.map((host) => host.toLowerCase()));
  const hosts = [...ranked, own].filter((host, i, all) => all.indexOf(host) === i);
  if (hosts.length < 2) return [`${scheme}${own}${rest}`];

  let lead: string | undefined;
  if (typeof slot === 'number' && Number.isFinite(slot)) {
    const usable = alive(hosts.filter((host) => ranked.includes(host)));
    const spin = usable.length > 0 ? usable : ranked;
    const width = Math.min(spin.length, SPREAD);
    lead = spin[((Math.trunc(slot) % width) + width) % width];
  } else if (lastGood && hosts.includes(lastGood)) {
    lead = lastGood;
  }
  if (lead) {
    hosts.splice(hosts.indexOf(lead), 1);
    hosts.unshift(lead);
  }
  return hosts.map((host) => `${scheme}${host}${rest}`);
}

/** Forget every host record; tests use it. */
export function resetImageMirrors(): void {
  stats.clear();
  lastGood = '';
}
