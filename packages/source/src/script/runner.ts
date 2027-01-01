/**
 * The sandbox a source script runs in.
 *
 * Three properties matter more than speed here, in this order:
 *
 *  1. **No ambient authority.** The script sees no DOM, no storage, no
 *     `fetch`, no `require`. `typeof window === 'undefined'` inside the VM is
 *     not a cosmetic detail — it is why an imported source cannot read the
 *     reader's tokens or rewrite the library.
 *  2. **It can be stopped.** A `while (true)` is not a hypothetical: an
 *     imported source is code somebody else wrote, and a loop on a parse edge
 *     case would otherwise freeze the app. The interrupt handler turns that
 *     into a rejected call.
 *  3. **It cannot exhaust the device.** The heap is capped, so a runaway
 *     `push` fails the call instead of the process.
 *
 * I/O is the one thing that leaves the VM, and it leaves through two host
 * functions with no others: `http` (host fetch, allowlisted hosts) and `sleep`
 * (host timer). Everything else — md5, AES, base64 — is a pure computation the
 * host performs on the script's behalf, because QuickJS ships no WebCrypto and
 * rewriting those in every source would be a tax on authors, not a safety win.
 *
 * Nothing here is specific to a site. The protocol lives in the script.
 */

import { aesEcbDecrypt, md5 } from '../crypto.js';
import type {
  QuickJSContext,
  QuickJSHandle,
  QuickJSRuntime,
  QuickJSWASMModule,
} from 'quickjs-emscripten-core';

/** One outbound request, as the script asked for it. */
export interface ScriptRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
  /**
   * Form fields, sent as `multipart/form-data` by the host.
   *
   * A separate option rather than "build the body yourself" because a form is
   * what the sites that have accounts actually accept, and hand-rolling a
   * multipart body in every source — with the right boundary — is the kind of
   * detail that fails once and then looks like a rejected password.
   */
  form?: Record<string, string>;
  /** Response body should come back base64-encoded instead of as text. */
  binary: boolean;
  /**
   * Do not count this request as evidence about the connection.
   *
   * A source that measures its own lines fires requests it expects to fail; if
   * those fed the app's online/offline signal, checking a dead line would put
   * "you are offline" over a working library.
   */
  silent?: boolean;
}

export interface ScriptResponse {
  status: number;
  headers: Record<string, string>;
  /** Text, or base64 when the request asked for `binary`. */
  body: string;
}

/**
 * A source's own storage: strings, scoped by the app to one source.
 *
 * This is where a session token lives. The script cannot be given the app's
 * `localStorage` — a `.ysrc` is somebody else's code, and the reader's library
 * is not its to read — so it gets a private key-value box instead, persisted
 * by the host.
 */
export interface ScriptStore {
  get(key: string): string | null;
  set(key: string, value: string): void;
  remove(key: string): void;
}

export interface ScriptHost {
  /**
   * Perform one request. The host — not the sandbox — decides how (native
   * sockets on Android, `fetch` elsewhere) and enforces the host allowlist.
   */
  request(request: ScriptRequest): Promise<ScriptResponse>;
  /** Diagnostics from the script. Optional; without it `yecomic.log` is a no-op. */
  log?(message: string): void;
  /** Per-source storage. Optional; without it the store behaves as empty and drops writes. */
  store?: ScriptStore;
}

export interface SandboxOptions {
  host: ScriptHost;
  /** Wall clock for one call, network included. */
  callTimeoutMs?: number;
  /** How long the script may compute without yielding before it is killed. */
  cpuMs?: number;
  memoryMb?: number;
}

export class ScriptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ScriptError';
  }
}

/* ------------------------------------------------------------------ */
/* Module loading                                                      */
/* ------------------------------------------------------------------ */

/**
 * The interpreter is loaded once per session, lazily.
 *
 * Deliberately the *singlefile* build: the wasm sits inside the JS chunk as
 * base64 instead of being fetched at run time. The wasmfile build works in a
 * browser served over http, and fails in the desktop shell, where the bundle
 * comes from a custom protocol and the fetch is aborted — the reader reports
 * "both async and sync fetching of the wasm failed", which is emscripten's
 * way of saying it never got the bytes. Nothing about that is fixable from
 * here: prompts, CSP and MIME headers are all on the other side of a protocol
 * we do not control. Inlining removes the request instead of negotiating it.
 *
 * The cost is ~800 KB of base64 in a chunk that a reader without script
 * sources never downloads, so the lazy import still earns its keep.
 */
let modulePromise: Promise<QuickJSWASMModule> | null = null;

async function loadQuickJS(): Promise<QuickJSWASMModule> {
  if (!modulePromise) {
    modulePromise = (async () => {
      const core = await import('quickjs-emscripten-core');
      const variant = (await import('@jitl/quickjs-singlefile-browser-release-sync')).default;
      return core.newQuickJSWASMModuleFromVariant(variant);
    })().catch((error: unknown) => {
      /* A failed load must not be cached: a bad chunk would otherwise make
         script sources permanently unavailable for the session. */
      modulePromise = null;
      throw error;
    });
  }
  return modulePromise;
}

/* ------------------------------------------------------------------ */
/* Guest prelude                                                       */
/* ------------------------------------------------------------------ */

/**
 * The API surface, installed before the script runs.
 *
 * Written as ES5 on purpose: it is the one piece of code whose error messages
 * a source author will actually read, and it must behave identically whatever
 * the wasm build's language level is.
 */
const PRELUDE = `
(function () {
  'use strict';
  var http = __host_http, md5 = __host_md5, aes = __host_aes;
  var b64d = __host_b64d, b64e = __host_b64e;
  var now = __host_now, sleep = __host_sleep, log = __host_log;
  var sGet = __host_store_get, sSet = __host_store_set, sDel = __host_store_del;

  globalThis.yecomic = {
    http: function (url, init) {
      /* The host answers with JSON text (it crosses the boundary as a string);
         scripts get the object, which is the whole point of an API here. */
      return http(String(url), JSON.stringify(init === undefined ? null : init)).then(JSON.parse);
    },
    store: {
      get: function (key) {
        var value = sGet(String(key));
        return value === null || value === undefined ? null : value;
      },
      set: function (key, value) { sSet(String(key), String(value)); },
      delete: function (key) { sDel(String(key)); }
    },
    crypto: {
      md5: function (s) { return md5(String(s)); },
      aesEcbDecrypt: function (data, key) { return aes(String(data), String(key)); },
      base64Decode: function (s) { return b64d(String(s)); },
      base64Encode: function (s) { return b64e(String(s)); }
    },
    now: function () { return now(); },
    sleep: function (ms) { return sleep(Number(ms) || 0); },
    log: function () {
      var parts = [];
      for (var i = 0; i < arguments.length; i += 1) {
        var value = arguments[i];
        parts.push(typeof value === 'string' ? value : JSON.stringify(value));
      }
      log(parts.join(' '));
    }
  };

  /* Packages built before the rename still say \`yohaku.*\`. The same object
     under the old name keeps every shipped .ysrc working; new code should use
     \`yecomic.*\`. */
  globalThis.yohaku = globalThis.yecomic;

  /* The host calls one function per source method. Both the argument and the
     result cross the boundary as JSON, so the bridge never has to reason about
     object identity, proxies or getters — only about strings. */
  globalThis.__call = function (name, argsJson) {
    function fail(error) {
      var message = error && error.message ? String(error.message) : String(error);
      return JSON.stringify({ error: message });
    }
    try {
      var fn = globalThis.__source[name];
      if (typeof fn !== 'function') {
        return Promise.resolve(JSON.stringify({ error: '没有实现 ' + name }));
      }
      var args = JSON.parse(argsJson);
      return Promise.resolve(fn.apply(globalThis.__source, args)).then(
        function (value) {
          try {
            return JSON.stringify({ ok: value === undefined ? null : value });
          } catch (error) {
            return fail(error);
          }
        },
        fail
      );
    } catch (error) {
      return Promise.resolve(fail(error));
    }
  };
})();
`;

/* ------------------------------------------------------------------ */
/* Sandbox                                                             */
/* ------------------------------------------------------------------ */

/**
 * Run right after the prelude: the natives exist only so the prelude can
 * close over them; a source should see `yecomic` and nothing else.
 */
const DELETE_NATIVES = `
(function () {
  var names = ['__host_http', '__host_md5', '__host_aes', '__host_b64d',
               '__host_b64e', '__host_now', '__host_sleep', '__host_log',
               '__host_store_get', '__host_store_set', '__host_store_del'];
  for (var i = 0; i < names.length; i += 1) delete globalThis[names[i]];
})();
`;

export class ScriptSandbox {
  private readonly runtime: QuickJSRuntime;
  private readonly ctx: QuickJSContext;
  private readonly options: Required<Pick<SandboxOptions, 'callTimeoutMs' | 'cpuMs'>>;
  private readonly host: ScriptHost;

  /**
   * Set once the runtime has been interrupted or has run out of memory.
   *
   * Such a runtime cannot be disposed: freeing a QuickJS heap with a frame
   * still on the stack aborts the wasm module (`list_empty(&rt->gc_obj_list)`,
   * reproduced offline). It is abandoned instead. Each abandoned instance
   * costs roughly 200 KB — measured over 20 of them — which is a rounding
   * error next to keeping the app alive, and the module itself stays usable.
   */
  private broken = false;
  private disposed = false;

  private inflight = 0;
  private waiter: (() => void) | null = null;

  /** Method names the script defined. Filled at boot. */
  private methods: ReadonlySet<string> = new Set();

  /** Interrupt fires when the script has computed past this instant. */
  private cpuDeadline = 0;

  private constructor(
    runtime: QuickJSRuntime,
    ctx: QuickJSContext,
    host: ScriptHost,
    options: SandboxOptions,
  ) {
    this.runtime = runtime;
    this.ctx = ctx;
    this.host = host;
    this.options = {
      callTimeoutMs: options.callTimeoutMs ?? 30_000,
      cpuMs: options.cpuMs ?? 4_000,
    };
  }

  /**
   * Boot a script: install the bridge, run the prelude, evaluate the source.
   *
   * The script's last expression must be the source object. That convention
   * keeps a package free of module syntax: QuickJS would need a module loader
   * and an import resolver for ES modules, both of which are attack surface
   * for a file whose only job is to return an object.
   */
  static async open(code: string, options: SandboxOptions): Promise<ScriptSandbox> {
    const QuickJS = await loadQuickJS();
    const runtime = QuickJS.newRuntime();
    runtime.setMemoryLimit((options.memoryMb ?? 32) * 1024 * 1024);
    runtime.setMaxStackSize(1024 * 1024);

    const sandbox = new ScriptSandbox(runtime, runtime.newContext(), options.host, options);
    sandbox.cpuDeadline = Date.now() + sandbox.options.cpuMs;
    sandbox.installBridge();
    sandbox.runtime.setInterruptHandler(() => sandbox.broken || Date.now() > sandbox.cpuDeadline);
    sandbox.evaluate(PRELUDE, 'prelude.js');
    /* The prelude closed over the natives; the script's global scope keeps
       only the documented surface. */
    sandbox.evaluate(DELETE_NATIVES, 'prelude.js');

    const handle = sandbox.evaluate(code, 'main.js');
    if (!handle) {
      sandbox.abandon();
      throw new ScriptError('main.js 没有返回任何东西：最后一行必须是源对象');
    }
    sandbox.ctx.setProp(sandbox.ctx.global, '__source', handle);
    handle.dispose();

    /* Which methods the script actually implements. Answered once, from the
       VM's own view of the object, so the adapter never calls into a missing
       function to find out it is missing. */
    const listed = sandbox.evaluate(
      `JSON.stringify(Object.keys(__source).filter(function (k) {
         return typeof __source[k] === 'function';
       }))`,
      'main.js',
    );
    if (listed) {
      sandbox.methods = new Set(JSON.parse(sandbox.ctx.getString(listed)) as string[]);
      listed.dispose();
    }
    return sandbox;
  }

  /** Evaluate a snippet and hand back its completion value, or throw. */
  private evaluate(code: string, filename: string): QuickJSHandle | null {
    const result = this.ctx.evalCode(code, filename);
    if (result.error) {
      const message = this.describe(result.error);
      result.error.dispose();
      throw new ScriptError(message);
    }
    /* A completion value of `undefined` (a script ending in `;`) still arrives
       as a handle, which dumps to the string "undefined". */
    const value = result.value;
    if (this.ctx.dump(value) === 'undefined') {
      value.dispose();
      return null;
    }
    return value;
  }

  private describe(handle: QuickJSHandle): string {
    let dumped: unknown;
    try {
      dumped = this.ctx.dump(handle);
    } catch {
      return '脚本出错（无法读取错误信息）';
    }
    if (typeof dumped === 'string') return dumped;
    if (dumped && typeof dumped === 'object') {
      const record = dumped as { message?: unknown; name?: unknown };
      if (typeof record.message === 'string' && record.message) return record.message;
      if (typeof record.name === 'string') return record.name;
    }
    return String(dumped);
  }

  /* ---------------------------------------------------------------- */
  /* Bridge                                                            */
  /* ---------------------------------------------------------------- */

  private installBridge(): void {
    const ctx = this.ctx;

    /* Native functions are installed, used by the prelude to build `yecomic`, then
       removed from the global scope: the script's world should contain the
       documented API and nothing else. The prelude keeps its own references,
       so deleting the properties does not break them. */
    const natives: Array<[string, (args: QuickJSHandle[]) => QuickJSHandle | void]> = [
      [
        '__host_http',
        (args) => {
          const url = ctx.getString(args[0]);
          const init = this.parseInit(args[1]);
          return this.defer(async () => {
            const response = await this.host.request({
              url,
              method: init.method ?? 'GET',
              headers: init.headers ?? {},
              body: init.body,
              form: init.form,
              binary: init.binary === true,
              silent: init.silent === true,
            });
            return JSON.stringify(response);
          });
        },
      ],
      ['__host_md5', (args) => ctx.newString(md5(ctx.getString(args[0])))],
      [
        '__host_aes',
        (args) => ctx.newString(aesEcbDecrypt(ctx.getString(args[0]), ctx.getString(args[1]))),
      ],
      ['__host_b64d', (args) => ctx.newString(base64Decode(ctx.getString(args[0])))],
      ['__host_b64e', (args) => ctx.newString(base64Encode(ctx.getString(args[0])))],
      ['__host_now', () => ctx.newNumber(Date.now())],
      [
        '__host_sleep',
        (args) => {
          const ms = Math.min(Math.max(Number(ctx.getNumber(args[0])) || 0, 0), 60_000);
          return this.defer(
            () =>
              new Promise((resolve) => {
                setTimeout(() => resolve(null), ms);
              }),
          );
        },
      ],
      [
        '__host_log',
        (args) => {
          const message = ctx.getString(args[0]);
          this.host.log?.(message);
          return ctx.undefined;
        },
      ],
      /* Synchronous on purpose: a script reading a token back should not have
         to await it, and the host's storage is synchronous anyway. */
      [
        '__host_store_get',
        (args) => {
          const value = this.host.store?.get(ctx.getString(args[0])) ?? null;
          return value === null ? ctx.null : ctx.newString(value);
        },
      ],
      [
        '__host_store_set',
        (args) => {
          this.host.store?.set(ctx.getString(args[0]), ctx.getString(args[1]));
          return ctx.undefined;
        },
      ],
      [
        '__host_store_del',
        (args) => {
          this.host.store?.remove(ctx.getString(args[0]));
          return ctx.undefined;
        },
      ],
    ];

    for (const [name, impl] of natives) {
      const fn = ctx.newFunction(name, (...args) => impl(args));
      ctx.setProp(ctx.global, name, fn);
      fn.dispose();
    }

  }

  private parseInit(handle: QuickJSHandle | undefined): {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    form?: Record<string, string>;
    binary?: boolean;
    silent?: boolean;
  } {
    if (!handle) return {};
    const text = this.ctx.getString(handle);
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      const record = parsed as Record<string, unknown>;
      const headers: Record<string, string> = {};
      if (record.headers && typeof record.headers === 'object') {
        for (const [key, value] of Object.entries(record.headers as Record<string, unknown>)) {
          if (typeof value === 'string') headers[key] = value;
        }
      }
      /* `form` is scoped the same way `headers` is: strings only, no nesting.
         A source that needs a nested body can send `body` instead. */
      const form: Record<string, string> = {};
      if (record.form && typeof record.form === 'object' && !Array.isArray(record.form)) {
        for (const [key, value] of Object.entries(record.form as Record<string, unknown>)) {
          if (value === undefined || value === null) continue;
          if (typeof value === 'string' || typeof value === 'number') form[key] = String(value);
        }
      }
      return {
        method: typeof record.method === 'string' ? record.method.toUpperCase() : undefined,
        headers,
        body: typeof record.body === 'string' ? record.body : undefined,
        form: Object.keys(form).length > 0 ? form : undefined,
        binary: record.binary === true,
        silent: record.silent === true,
      };
    } catch {
      return {};
    }
  }

  /**
   * Turn one host operation into a promise the script can await.
   *
   * `run` is started immediately and its result resolved on the deferred. The
   * sandbox's job pump keeps running the VM's microtask queue meanwhile, which
   * is what makes `await yecomic.http(...)` work without Asyncify.
   */
  private defer(run: () => Promise<unknown>): QuickJSHandle {
    const deferred = this.ctx.newPromise();
    this.inflight += 1;
    void (async () => {
      try {
        const value = await run();
        if (this.broken || this.disposed) return;
        const handle =
          typeof value === 'number'
            ? this.ctx.newNumber(value)
            : value === null || value === undefined
              ? this.ctx.null
              : this.ctx.newString(String(value));
        deferred.resolve(handle);
        handle.dispose();
      } catch (error) {
        if (this.broken || this.disposed) return;
        const message = error instanceof Error ? error.message : String(error);
        const handle = this.ctx.newString(message);
        deferred.reject(handle);
        handle.dispose();
      } finally {
        this.inflight -= 1;
        /* The script resumed: give it a fresh compute budget. */
        this.cpuDeadline = Date.now() + this.options.cpuMs;
        this.wake();
      }
    })();
    return deferred.handle;
  }

  private wake(): void {
    const waiter = this.waiter;
    this.waiter = null;
    waiter?.();
  }

  private waitForWork(): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this.inflight === 0) {
        resolve();
        return;
      }
      this.waiter = resolve;
    });
  }

  private drainJobs(): void {
    while (this.runtime.hasPendingJob()) {
      const job = this.runtime.executePendingJobs();
      if (job.error) {
        /* A throw inside a `.then` is either the script's own bug or the
           interrupt landing in an async frame. Both end the call; only the
           second leaves the runtime un-freeable. */
        const message = this.describe(job.error);
        job.error.dispose();
        if (message === 'interrupted') {
          this.abandon();
          throw new ScriptError('图源计算超时，已被中止');
        }
        throw new ScriptError(message);
      }
    }
  }

  /* ---------------------------------------------------------------- */
  /* Calls                                                             */
  /* ---------------------------------------------------------------- */

  /**
   * Call one source method and return its JSON-decoded result.
   *
   * One call at a time: a QuickJS runtime is a single-threaded VM, and two
   * concurrent calls would interleave their microtasks — a chapter fetch could
   * end up resolving a cover request's promise. The source adapter serialises
   * on top of this.
   */
  async call(name: string, args: unknown[]): Promise<unknown> {
    if (this.disposed) throw new ScriptError('这个图源已经关闭');
    if (this.broken) throw new ScriptError('这个图源上次运行时被中止，需要重新加载');

    const ctx = this.ctx;
    this.cpuDeadline = Date.now() + this.options.cpuMs;
    const wallDeadline = Date.now() + this.options.callTimeoutMs;

    const callFn = ctx.getProp(ctx.global, '__call');
    const nameHandle = ctx.newString(name);
    const argsJson = ctx.newString(JSON.stringify(args));
    const invoked = ctx.callFunction(callFn, ctx.undefined, nameHandle, argsJson);
    nameHandle.dispose();
    argsJson.dispose();
    callFn.dispose();

    if (invoked.error) {
      /* An `async` function runs synchronously until its first `await`, so a
         hot loop in one is killed here, not in the job pump. */
      const message = this.describe(invoked.error);
      invoked.error.dispose();
      if (message === 'interrupted') {
        this.abandon();
        throw new ScriptError(`图源计算超时，已被中止（${name}）`);
      }
      throw new ScriptError(message);
    }
    const promise = invoked.value;

    try {
      for (;;) {
        this.drainJobs();

        let state: ReturnType<QuickJSContext['getPromiseState']>;
        try {
          state = ctx.getPromiseState(promise);
        } catch {
          throw new ScriptError(`${name} 没有返回 Promise`);
        }
        if (state.type === 'fulfilled') {
          const text = ctx.getString(state.value);
          state.value.dispose();
          return this.decode(name, text);
        }
        if (state.type === 'rejected') {
          const message = this.describe(state.error);
          state.error.dispose();
          if (message === 'interrupted') {
            this.abandon();
            throw new ScriptError(`图源运行超时（${name}）`);
          }
          throw new ScriptError(message);
        }

        if (Date.now() > wallDeadline) {
          this.abandon();
          throw new ScriptError(`图源请求超时（${name}）`);
        }
        if (this.inflight === 0) {
          /* Pending, no host work queued, no microtasks left: the script is
             awaiting a promise nothing will ever settle. */
          throw new ScriptError(`图源卡住了（${name}）：等待一个不会完成的 Promise`);
        }
        /* Bound the wait, not just the loop: a script awaiting a 5 s host
           timer must not outlive a 2 s call budget just because nothing
           checked the clock in between. */
        const remaining = wallDeadline - Date.now();
        const woke = await Promise.race([
          this.waitForWork().then(() => true),
          new Promise<boolean>((resolve) => setTimeout(() => resolve(false), Math.max(remaining, 0))),
        ]);
        if (!woke) {
          this.abandon();
          throw new ScriptError(`图源请求超时（${name}）`);
        }
      }
    } finally {
      if (!this.broken) promise.dispose();
      this.cpuDeadline = 0;
    }
  }

  private decode(name: string, text: string): unknown {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ScriptError(`${name} 返回的不是 JSON`);
    }
    if (!parsed || typeof parsed !== 'object') throw new ScriptError(`${name} 返回值无效`);
    const record = parsed as { ok?: unknown; error?: unknown };
    if (typeof record.error === 'string') {
      /* The prelude catches everything the script throws — including the
         interrupt — and reports it as an ordinary error string. It is not one:
         the runtime that produced it is un-freeable and must be dropped. */
      if (record.error === 'interrupted') {
        this.abandon();
        throw new ScriptError(`${name} 计算超时，已被中止`);
      }
      throw new ScriptError(record.error);
    }
    return record.ok;
  }

  /** Give up on this runtime without touching its heap. */
  private abandon(): void {
    this.broken = true;
    this.waiter = null;
  }

  /** Does the script implement this method? */
  has(method: string): boolean {
    return this.methods.has(method);
  }

  /** True once the sandbox has been abandoned; the caller should drop it. */
  get unusable(): boolean {
    return this.broken || this.disposed;
  }

  dispose(): void {
    if (this.disposed || this.broken) {
      /* Abandoned runtimes are never freed — see the `broken` note above. */
      this.disposed = true;
      return;
    }
    this.disposed = true;
    try {
      this.ctx.dispose();
      this.runtime.dispose();
    } catch {
      /* Teardown is best-effort: a runtime that refuses to free is a leak, not
         a reason to surface an error to the reader. */
    }
  }
}

/* ------------------------------------------------------------------ */
/* Pure helpers the bridge hands to the script                         */
/* ------------------------------------------------------------------ */

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Base64 → a binary string (one char per byte), which is what a script wants. */
function base64Decode(input: string): string {
  const clean = input.replace(/[^A-Za-z0-9+/]/g, '');
  let out = '';
  for (let i = 0; i + 1 < clean.length; i += 4) {
    const a = B64.indexOf(clean[i]);
    const b = B64.indexOf(clean[i + 1]);
    const c = i + 2 < clean.length ? B64.indexOf(clean[i + 2]) : -1;
    const d = i + 3 < clean.length ? B64.indexOf(clean[i + 3]) : -1;
    if (a < 0 || b < 0) break;
    out += String.fromCharCode((a << 2) | (b >> 4));
    if (c >= 0) out += String.fromCharCode(((b & 15) << 4) | (c >> 2));
    if (d >= 0) out += String.fromCharCode(((c & 3) << 6) | d);
  }
  return out;
}

function base64Encode(input: string): string {
  let out = '';
  for (let i = 0; i < input.length; i += 3) {
    const a = input.charCodeAt(i) & 0xff;
    const b = i + 1 < input.length ? input.charCodeAt(i + 1) & 0xff : -1;
    const c = i + 2 < input.length ? input.charCodeAt(i + 2) & 0xff : -1;
    out += B64[a >> 2];
    out += B64[((a & 3) << 4) | (b >= 0 ? b >> 4 : 0)];
    out += b >= 0 ? B64[((b & 15) << 2) | (c >= 0 ? c >> 6 : 0)] : '=';
    out += c >= 0 ? B64[c & 63] : '=';
  }
  return out;
}
