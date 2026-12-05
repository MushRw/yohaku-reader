/**
 * Tracks the health of every upstream line and decides which one to use next.
 *
 * The stock app defines backup hosts but never uses them, and a failed request
 * simply re-issues against the same dead host until the user gives up. Here a
 * failure demotes the line immediately (with a cooldown), so the next attempt
 * naturally lands on a healthy one.
 */

import type { LineInfo, LineState } from './types.js';

/** Cooldown ladder, indexed by consecutive failure count. */
const COOLDOWN_MS = [0, 15_000, 60_000, 300_000];

/** Latency weight when ranking; keeps fast-but-untested lines from dominating. */
const UNTESTED_LATENCY = 800;

/**
 * Score discount for the line the client is already configured with.
 *
 * Every fresh line scores the same (`UNTESTED_LATENCY`), so without a tiebreak
 * the pool falls back to declaration order and a cold start picks whichever
 * host happens to be listed first — measured on the live site, that was a line
 * answering 503, costing 1.5 s before the failover found a working one. The
 * line that served the last request is the best evidence available before any
 * measurement exists, so it gets a head start.
 *
 * Kept just under the value of one clean win (1 700 for a single success, and
 * ~3 700 for a failure): enough to break a tie between unmeasured lines, never
 * enough to overrule a line with a record — a bad line must not be pinned by
 * history alone.
 */
const PREFERRED_BONUS = 1_500;

/**
 * Ceiling for counters restored from the previous session.
 *
 * Carried over uncapped, a few good days would make one line unbeatable: the
 * score barely moves after a dozen successes, so the app would keep choosing a
 * line that has since gone bad for far longer than the evidence warrants. Four
 * wins still clearly beat "untested" (0.95 vs 0.75 reliability) while one
 * failure moves the ranking back.
 */
const RESTORE_CAP = 4;

/** Health of one line, as remembered across launches. */
export interface LineHealthRecord {
  host: string;
  success?: number;
  failure?: number;
  /** Measured round-trip, ms. */
  latencyMs?: number | null;
}

function capped(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.round(value), RESTORE_CAP);
}

export interface LineManagerOptions {
  /** Injected for testability. */
  now?: () => number;
  /** Called whenever the ranking changes, for UI that renders line status. */
  onChange?: (snapshot: LineState[]) => void;
}

export class LineManager {
  private states = new Map<string, LineState>();
  private now: () => number;
  private onChange?: (snapshot: LineState[]) => void;

  constructor(options: LineManagerOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.onChange = options.onChange;
  }

  setLines(lines: LineInfo[]): void {
    const next = new Map<string, LineState>();
    for (const line of lines) {
      const existing = this.states.get(line.host);
      next.set(line.host, existing ? { ...existing, label: line.label } : {
        host: line.host,
        label: line.label,
        success: 0,
        failure: 0,
        consecutiveFailures: 0,
        latencyMs: null,
        lastError: null,
        cooldownUntil: 0,
      });
    }
    this.states = next;
    this.emit();
  }

  get size(): number {
    return this.states.size;
  }

  /**
   * Take over health measured in an earlier session.
   *
   * Counters only, capped — and deliberately neither `consecutiveFailures` nor
   * `cooldownUntil`: a cooldown is a decision about *this* network, and the
   * last one may have been the wifi the phone left behind. Every line starts a
   * session eligible; the restored counts decide who leads.
   */
  hydrate(records: Iterable<LineHealthRecord>): void {
    let touched = false;
    for (const record of records) {
      const s = this.states.get(record.host);
      if (!s) continue;
      s.success = Math.max(s.success, capped(record.success));
      s.failure = Math.max(s.failure, capped(record.failure));
      const latency = record.latencyMs;
      if (typeof latency === 'number' && Number.isFinite(latency) && latency > 0) {
        s.latencyMs = latency;
      }
      touched = true;
    }
    if (touched) this.emit();
  }

  snapshot(): LineState[] {
    return [...this.states.values()].map((s) => ({ ...s }));
  }

  /**
   * Best line to use, ignoring anything in `exclude` (lines already tried for
   * this logical request). Falls back to the least-bad line when everything is
   * cooling down, so we never hard-fail just because of cooldowns.
   *
   * `preferred` is the bare host the client is currently pointed at; it wins
   * ties. See `PREFERRED_BONUS`.
   */
  pick(exclude?: Set<string>, preferred?: string | null): LineState | null {
    if (this.states.size === 0) return null;

    const now = this.now();
    const candidates = [...this.states.values()].filter((s) => !exclude?.has(s.host));
    if (candidates.length === 0) return null;

    const available = candidates.filter((s) => s.cooldownUntil <= now);
    const pool = available.length > 0 ? available : candidates;

    pool.sort((a, b) => this.score(a, now, preferred) - this.score(b, now, preferred));
    return { ...pool[0] };
  }

  private score(s: LineState, now: number, preferred?: string | null): number {
    const total = s.success + s.failure;
    // Laplace smoothing: 0.75 prior success so an untried line is not
    // penalised relative to a line with one lucky success.
    const reliability = (s.success + 0.75) / (total + 1);
    const latency = s.latencyMs ?? UNTESTED_LATENCY;
    let score = (1 - reliability) * 10_000 + latency;
    if (s.cooldownUntil > now) score += 1e6;
    else if (preferred && s.host === preferred) score -= PREFERRED_BONUS;
    return score;
  }

  reportSuccess(host: string, latencyMs?: number): void {
    const s = this.states.get(host);
    if (!s) return;
    s.success += 1;
    s.consecutiveFailures = 0;
    s.cooldownUntil = 0;
    s.lastError = null;
    if (typeof latencyMs === 'number' && Number.isFinite(latencyMs)) {
      s.latencyMs = s.latencyMs === null ? latencyMs : s.latencyMs * 0.7 + latencyMs * 0.3;
    }
    this.emit();
  }

  reportFailure(host: string, message: string): void {
    const s = this.states.get(host);
    if (!s) return;
    s.failure += 1;
    s.consecutiveFailures += 1;
    s.lastError = message;
    const idx = Math.min(s.consecutiveFailures, COOLDOWN_MS.length - 1);
    s.cooldownUntil = this.now() + COOLDOWN_MS[idx];
    this.emit();
  }

  reset(): void {
    for (const s of this.states.values()) {
      s.consecutiveFailures = 0;
      s.cooldownUntil = 0;
    }
    this.emit();
  }

  private emit(): void {
    this.onChange?.(this.snapshot());
  }
}
