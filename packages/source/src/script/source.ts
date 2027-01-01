/**
 * A script, wearing the `Source` interface.
 *
 * The rest of the app cannot tell this apart from the built-in source or an
 * OPDS catalogue, which is the point: a source lives in a file, but the reader
 * still asks for `latest`, `chapters` and `pages`.
 *
 * Two things this layer owns, because the sandbox must not:
 *
 *  - **Serialisation.** One QuickJS runtime is one VM. Two calls interleaved
 *    (a cover fetched while a chapter list is still parsing) would resolve each
 *    other's promises. Every method goes through one queue.
 *
 *  - **Trust boundaries on the way out.** The script can return any URL it
 *    likes for a cover or a page. The manifest's host list is what decides
 *    whether the app will fetch it, and this is where that check happens —
 *    after the script has spoken, before the request is made.
 */

import type {
  Category,
  ComicSummary,
  PromoteSection,
  ReadPayload,
  ReadPage,
  WeekIssue,
} from '../model.js';
import type {
  AlbumPage,
  ChapterPages,
  FavoriteFolder,
  PageRequest,
  PopularQuery,
  SearchQuery,
  Source,
  SourceAccount,
  SourceCaps,
  SourceLine,
  SourceLineProbe,
  SourcedChapter,
  SourcedDetail,
  SourcedSummary,
} from '../types.js';
import { UnsupportedSourceError } from '../types.js';
import { hostAllowed, type SourceManifest } from './manifest.js';
import { ScriptError, ScriptSandbox, type ScriptHost } from './runner.js';

export interface ScriptSourceOptions {
  manifest: SourceManifest;
  code: string;
  host: ScriptHost;
  callTimeoutMs?: number;
}

export class ScriptSource implements Source {
  readonly kind = 'script' as const;
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly caps: SourceCaps;
  /* 镜像表随清单走：应用拿它把一条图片地址展开成候选（出错换下一条、卡住
     开第二条线），所以它必须能同步读到，不能是又一次沙箱调用。 */
  readonly imageMirrors: readonly string[];

  private readonly manifest: SourceManifest;
  private readonly code: string;
  private readonly host: ScriptHost;
  private readonly callTimeoutMs?: number;
  private readonly imageHosts: readonly string[];

  private sandbox: ScriptSandbox | null = null;
  private booting: Promise<ScriptSandbox> | null = null;
  /** Tail of the serialised call queue. */
  private chain: Promise<unknown> = Promise.resolve();

  constructor(options: ScriptSourceOptions) {
    this.manifest = options.manifest;
    this.code = options.code;
    this.host = options.host;
    this.callTimeoutMs = options.callTimeoutMs;
    this.id = options.manifest.id;
    this.name = options.manifest.name;
    this.version = options.manifest.version;
    this.caps = options.manifest.caps;
    this.imageMirrors = options.manifest.imageMirrors ?? [];
    this.imageHosts = options.manifest.imageHosts ?? options.manifest.hosts;
  }

  /* ---------------------------------------------------------------- */
  /* Plumbing                                                          */
  /* ---------------------------------------------------------------- */

  /**
   * The host the sandbox actually gets: the caller's transport, with the
   * manifest's host list in front of it.
   *
   * This is the enforcement point. A script can ask for any URL it can
   * construct; the request is refused here, before it leaves the app, and the
   * refusal arrives as a rejected `yecomic.http` the script has to handle.
   */
  private guardedHost(): ScriptHost {
    return {
      request: (request) => {
        if (!hostAllowed(request.url, this.manifest.hosts)) {
          let host = request.url;
          try {
            host = new URL(request.url).hostname;
          } catch {
            /* keep the raw string in the message */
          }
          throw new Error(`这个图源没有访问 ${host} 的权限`);
        }
        return this.host.request(request);
      },
      log: (message) => this.host.log?.(message),
      /* The store is already the source's own box — the host was built with
         this source's id — so it passes through unchanged. */
      store: this.host.store,
    };
  }

  private async boot(): Promise<ScriptSandbox> {
    if (this.sandbox && !this.sandbox.unusable) return this.sandbox;
    if (this.sandbox) {
      /* Previously abandoned (timeout / runaway). Its heap cannot be freed,
         but it can be dropped — see `ScriptSandbox`. */
      this.sandbox = null;
    }
    if (!this.booting) {
      this.booting = ScriptSandbox.open(this.code, {
        host: this.guardedHost(),
        callTimeoutMs: this.callTimeoutMs,
      })
        .then((sandbox) => {
          this.sandbox = sandbox;
          return sandbox;
        })
        .finally(() => {
          this.booting = null;
        });
    }
    return this.booting;
  }

  /** One call at a time, in arrival order. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const started = this.chain.then(work, work);
    this.chain = started.catch(() => undefined);
    return started;
  }

  private invoke<T>(method: string, args: unknown[]): Promise<T> {
    return this.serial(async () => {
      const sandbox = await this.boot();
      return (await sandbox.call(method, args)) as T;
    });
  }

  private unsupported(what: string): never {
    /* The exported class is a type-only import here; constructing it through
       the module keeps the `instanceof` check working for callers. */
    throw new UnsupportedSourceError(this.id, what);
  }

  /* ---------------------------------------------------------------- */
  /* Lists                                                             */
  /* ---------------------------------------------------------------- */

  private pageOf(raw: unknown, what: string): AlbumPage {
    const record = raw as { items?: unknown; total?: unknown; next?: unknown } | null;
    if (!record || typeof record !== 'object' || !Array.isArray(record.items)) {
      throw new ScriptError(`${this.name} 的 ${what} 没有返回 { items: [...] }`);
    }
    const items: SourcedSummary[] = [];
    for (const entry of record.items as unknown[]) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as ComicSummary;
      if (item.id === undefined || item.id === null) continue;
      items.push({ ...item, source: this.id });
    }
    const total = typeof record.total === 'number' ? record.total : undefined;
    const next = typeof record.next === 'string' ? record.next : undefined;
    return { items, total, next };
  }

  latest(req: PageRequest): Promise<AlbumPage> {
    if (!this.caps.latest) this.unsupported('latest');
    return this.invoke<unknown>('latest', [req]).then((raw) => this.pageOf(raw, '最新'));
  }

  search(query: string, req: PageRequest, opts?: SearchQuery): Promise<AlbumPage> {
    if (!this.caps.search) this.unsupported('search');
    return this.invoke<unknown>('search', [query, req, opts ?? {}]).then((raw) =>
      this.pageOf(raw, '搜索'),
    );
  }

  popular(req: PageRequest, opts?: PopularQuery): Promise<AlbumPage> {
    if (!this.caps.popular) this.unsupported('popular');
    return this.invoke<unknown>('popular', [req, opts ?? {}]).then((raw) =>
      this.pageOf(raw, '分类'),
    );
  }

  /* ---------------------------------------------------------------- */
  /* One album                                                         */
  /* ---------------------------------------------------------------- */

  private detailOf(raw: unknown): SourcedDetail {
    const record = raw as Record<string, unknown> | null;
    if (!record || typeof record !== 'object' || record.id === undefined) {
      throw new ScriptError(`${this.name} 没有返回有效的作品信息`);
    }
    return { ...(record as unknown as SourcedDetail), source: this.id };
  }

  album(id: string): Promise<SourcedDetail> {
    return this.invoke<unknown>('album', [id]).then((raw) => this.detailOf(raw));
  }

  albumOrNull(id: string): Promise<SourcedDetail | null> {
    return this.serial(async () => {
      const sandbox = await this.boot();
      if (!sandbox.has('albumOrNull')) return null;
      const raw = await sandbox.call('albumOrNull', [id]);
      return raw === null ? null : this.detailOf(raw);
    });
  }

  chapters(albumId: string): Promise<SourcedChapter[]> {
    return this.invoke<unknown>('chapters', [albumId]).then((raw) => {
      if (!Array.isArray(raw)) throw new ScriptError(`${this.name} 的章节列表不是数组`);
      const rows: SourcedChapter[] = [];
      for (const entry of raw) {
        if (!entry || typeof entry !== 'object') continue;
        const item = entry as ComicSummary;
        if (item.id === undefined || item.id === null) continue;
        rows.push({ ...item, source: this.id });
      }
      return rows;
    });
  }

  /* ---------------------------------------------------------------- */
  /* Pages                                                             */
  /* ---------------------------------------------------------------- */

  pages(chapterId: string): Promise<ChapterPages> {
    return this.invoke<unknown>('pages', [chapterId]).then((raw) => this.pagesOf(raw));
  }

  private pagesOf(raw: unknown): ChapterPages {
    const record = raw as { payload?: unknown; headers?: unknown } | null;
    if (!record || typeof record !== 'object') {
      throw new ScriptError(`${this.name} 没有返回 { payload }`);
    }
    /* A script may answer with the payload directly; accept both shapes so a
       simple source does not have to know about the envelope. */
    const payloadRaw = record.payload && typeof record.payload === 'object' ? record.payload : record;
    const payload = payloadRaw as ReadPayload;
    if (!Array.isArray(payload.images) || payload.images.length === 0) {
      throw new ScriptError(`${this.name} 返回的章节没有图片`);
    }

    const images: ReadPage[] = payload.images.map((page, index) => {
      const image = String(page?.image ?? '');
      if (!hostAllowed(image, this.imageHosts)) {
        throw new ScriptError(`${this.name} 的图片地址不在允许的主机里: ${image.slice(0, 80)}`);
      }
      return { ...page, page: Number(page?.page ?? index + 1), image };
    });

    const headers: Record<string, string> = {};
    if (record.headers && typeof record.headers === 'object') {
      for (const [key, value] of Object.entries(record.headers as Record<string, unknown>)) {
        if (typeof value === 'string') headers[key] = value;
      }
    }

    return {
      payload: { ...payload, images },
      headers: Object.keys(headers).length > 0 ? headers : undefined,
    };
  }

  cover(item: ComicSummary, slot?: number): string[] {
    /* `cover` is synchronous in the contract but the script runs on the other
       side of a VM boundary, which can only be crossed asynchronously. The
       card walks its candidate list and drops the promise; an empty list here
       makes it fall back to its placeholder for one paint, which is what a
       source without a cover does anyway. */
    const cached = this.covers.get(String(item.id));
    if (cached) return cached;

    /* 绝对地址本身就是答案：源在给列表时就说清楚了文件在哪。为了它再
       过一趟 VM，代价是每张卡一次排队调用——一屏八十张，封面就会一张一张
       慢慢浮出来，看起来像坏了。 */
    const given = typeof item.image === 'string' ? item.image.trim() : '';
    if (/^https?:\/\//i.test(given) && hostAllowed(given, this.imageHosts)) {
      const list = [given];
      this.covers.set(String(item.id), list);
      return list;
    }

    void this.serial(async () => {
      const sandbox = await this.boot();
      const raw = (await sandbox.call('cover', [item, slot ?? 0])) as unknown;
      const list = (Array.isArray(raw) ? raw : [raw])
        .map((value) => (typeof value === 'string' ? value : ''))
        .filter((url) => url && hostAllowed(url, this.imageHosts));
      this.covers.set(String(item.id), list);
      this.coverListeners.forEach((listener) => listener(String(item.id)));
    }).catch((error: unknown) => {
      /* Swallowing this made 「封面永远是占位」 impossible to diagnose: the
         only symptom was a card with one character on it. */
      console.warn(`[yecomic] ${this.id} 的封面失败（${item.id}）`, error);
      this.covers.set(String(item.id), []);
    });

    return [];
  }

  private readonly covers = new Map<string, string[]>();
  private readonly coverListeners = new Set<(id: string) => void>();

  /**
   * Tells the UI that one cover URL has arrived.
   *
   * Cover resolution is asynchronous here but synchronous in the contract, so
   * the first call answers with an empty list and the card draws its
   * placeholder. This is what turns that placeholder into the image: the id is
   * passed through so a grid of thirty cards re-renders one card, not thirty.
   */
  onCover(fn: (id: string) => void): () => void {
    this.coverListeners.add(fn);
    return () => this.coverListeners.delete(fn);
  }

  /* ---------------------------------------------------------------- */
  /* Optional capabilities                                             */
  /* ---------------------------------------------------------------- */

  categories(): Promise<Category[]> {
    if (!this.caps.categories) this.unsupported('categories');
    return this.invoke('categories', []);
  }

  weekly(): Promise<WeekIssue[]> {
    if (!this.caps.weekly) this.unsupported('weekly');
    return this.invoke('weekly', []);
  }

  weeklyAlbums(issueId: string): Promise<SourcedSummary[]> {
    if (!this.caps.weekly) this.unsupported('weeklyAlbums');
    return this.invoke<unknown>('weeklyAlbums', [issueId]).then((raw) =>
      this.listOf(raw, '周刊'),
    );
  }

  schedule(day: number, req: PageRequest): Promise<AlbumPage> {
    if (!this.caps.schedule) this.unsupported('schedule');
    return this.invoke<unknown>('schedule', [day, req]).then((raw) => this.pageOf(raw, '排期'));
  }

  random(): Promise<SourcedSummary[]> {
    if (!this.caps.random) this.unsupported('random');
    return this.invoke<unknown>('random', []).then((raw) => this.listOf(raw, '随机'));
  }

  promote(): Promise<PromoteSection[]> {
    if (!this.caps.promote) this.unsupported('promote');
    return this.invoke('promote', []);
  }

  promoteList(id: string, page?: number): Promise<SourcedSummary[]> {
    if (!this.caps.promote) this.unsupported('promoteList');
    return this.invoke<unknown>('promoteList', [id, page ?? 1]).then((raw) =>
      this.listOf(raw, '推荐'),
    );
  }

  hotTags(): Promise<string[]> {
    if (!this.caps.hotTags) this.unsupported('hotTags');
    return this.invoke('hotTags', []);
  }

  /* ---------------------------------------------------------------- */
  /* Lines                                                            */
  /* ---------------------------------------------------------------- */

  /**
   * The hosts the script says it can use.
   *
   * A script that advertises `lines` but has not exported `lines()` answers
   * with an empty list rather than throwing: the settings screen then says
   * "this source reports no lines" instead of failing to open.
   */
  async lines(): Promise<SourceLine[]> {
    if (!this.caps.lines) return [];
    if (!(await this.hasMethod('lines'))) return [];
    const raw = await this.invoke<unknown>('lines', []);
    if (!Array.isArray(raw)) return [];
    const out: SourceLine[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as { host?: unknown; label?: unknown; current?: unknown };
      const host = typeof record.host === 'string' ? record.host.trim() : '';
      if (!host) continue;
      out.push({
        host,
        label: typeof record.label === 'string' && record.label.trim() ? record.label.trim() : undefined,
        current: record.current === true,
      });
    }
    return out;
  }

  /**
   * Time every line in one go.
   *
   * The probe failing is an answer, not an error: the row needs to say "timed
   * out", and a rejected promise here would make the whole pass give up on the
   * first dead line.
   */
  async probeLines(): Promise<SourceLineProbe[]> {
    if (!this.caps.lines || !(await this.hasMethod('probeLines'))) return [];
    let raw: unknown;
    try {
      raw = await this.invoke<unknown>('probeLines', []);
    } catch (error) {
      const message = error instanceof Error ? error.message : '测速失败';
      /* Attribute the failure to the lines we know about, so the screen can
         still draw rows with a reason instead of an empty section. */
      const lines = await this.lines();
      return lines.map((line) => ({ host: line.host, ms: null, note: message }));
    }
    if (!Array.isArray(raw)) return [];
    const out: SourceLineProbe[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as { host?: unknown; ms?: unknown; note?: unknown };
      const host = typeof record.host === 'string' ? record.host.trim() : '';
      if (!host) continue;
      const ms = typeof record.ms === 'number' && Number.isFinite(record.ms) ? record.ms : null;
      const note = typeof record.note === 'string' && record.note.trim() ? record.note.trim() : undefined;
      out.push({ host, ms, note });
    }
    return out;
  }

  async useLine(host: string): Promise<void> {
    if (!this.caps.lines) this.unsupported('useLine');
    if (!(await this.hasMethod('useLine'))) return;
    await this.invoke('useLine', [host]);
  }

  /* ---------------------------------------------------------------- */
  /* Account                                                           */
  /* ---------------------------------------------------------------- */

  /**
   * Script sources answer `account()` with `null` or `{ name, detail? }`.
   *
   * A source that advertises the capability but has not implemented the
   * method would otherwise make the settings screen spin forever; the `null`
   * here is "no account", which is also what a signed-out source says.
   */
  async account(): Promise<SourceAccount | null> {
    if (!this.caps.account) return null;
    if (!(await this.hasMethod('account'))) return null;
    const raw = await this.invoke<unknown>('account', []);
    const record = raw as Partial<SourceAccount> | null;
    if (!record || typeof record !== 'object') return null;
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    if (!name) return null;
    return { name, detail: typeof record.detail === 'string' ? record.detail : undefined };
  }

  async signIn(username: string, password: string): Promise<SourceAccount> {
    if (!this.caps.account) this.unsupported('signIn');
    const raw = await this.invoke<unknown>('signIn', [username, password]);
    const record = (raw ?? {}) as Partial<SourceAccount>;
    const name = typeof record.name === 'string' ? record.name.trim() : '';
    if (!name) throw new ScriptError(`${this.name} 登录后没有回报账号名`);
    return { name, detail: typeof record.detail === 'string' ? record.detail : undefined };
  }

  async signOut(): Promise<void> {
    if (!this.caps.account) return;
    if (!(await this.hasMethod('signOut'))) return;
    await this.invoke('signOut', []);
  }

  favorites(req: PageRequest): Promise<AlbumPage> {
    if (!this.caps.account) this.unsupported('favorites');
    return this.invoke<unknown>('favorites', [req]).then((raw) => this.pageOf(raw, '收藏'));
  }

  /**
   * Named favourite folders, when the source has them.
   *
   * A source that advertises `caps.favoriteFolders` but has not implemented
   * the method answers with no folders rather than failing the favourites
   * screen: the list itself still loads flat.
   */
  async favoriteFolders(): Promise<FavoriteFolder[]> {
    if (!this.caps.favoriteFolders) return [];
    if (!(await this.hasMethod('favoriteFolders'))) return [];
    const raw = await this.invoke<unknown>('favoriteFolders', []);
    if (!Array.isArray(raw)) return [];
    const out: FavoriteFolder[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const record = entry as { id?: unknown; name?: unknown; count?: unknown };
      const id =
        typeof record.id === 'string'
          ? record.id.trim()
          : typeof record.id === 'number' && Number.isFinite(record.id)
            ? String(record.id)
            : '';
      const name = typeof record.name === 'string' ? record.name.trim() : '';
      /* An empty id is the "everything" bucket the app draws itself; a folder
         without a name has nothing to put on a chip. */
      if (!id || !name) continue;
      const count =
        typeof record.count === 'number' && Number.isFinite(record.count) ? record.count : undefined;
      out.push({ id, name, ...(count !== undefined ? { count } : {}) });
    }
    return out;
  }

  history(req: PageRequest): Promise<AlbumPage> {
    if (!this.caps.history) this.unsupported('history');
    return this.invoke<unknown>('history', [req]).then((raw) => this.pageOf(raw, '阅读记录'));
  }

  follows(req: PageRequest): Promise<AlbumPage> {
    if (!this.caps.follows) this.unsupported('follows');
    return this.invoke<unknown>('follows', [req]).then((raw) => this.pageOf(raw, '追更'));
  }

  async follow(albumId: string): Promise<void> {
    if (!this.caps.follows) this.unsupported('follow');
    await this.invoke('follow', [albumId]);
  }

  async unfollow(albumId: string): Promise<void> {
    if (!this.caps.follows) this.unsupported('unfollow');
    await this.invoke('unfollow', [albumId]);
  }

  async toggleFavorite(id: string): Promise<{ added: boolean | null; message: string }> {
    if (!this.caps.account) this.unsupported('toggleFavorite');
    const raw = (await this.invoke<unknown>('toggleFavorite', [id])) as
      | { added?: unknown; message?: unknown }
      | null;
    const added = typeof raw?.added === 'boolean' ? raw.added : null;
    const message = typeof raw?.message === 'string' ? raw.message : '';
    return { added, message };
  }

  /** Question the VM once per method name; booting is idempotent. */
  private async hasMethod(name: string): Promise<boolean> {
    return this.serial(async () => {
      const sandbox = await this.boot();
      return sandbox.has(name);
    });
  }

  private listOf(raw: unknown, what: string): SourcedSummary[] {
    if (!Array.isArray(raw)) throw new ScriptError(`${this.name} 的${what}列表不是数组`);
    const rows: SourcedSummary[] = [];
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as ComicSummary;
      if (item.id === undefined || item.id === null) continue;
      rows.push({ ...item, source: this.id });
    }
    return rows;
  }

  /** Release the VM. The source object should not be used afterwards. */
  dispose(): void {
    this.sandbox?.dispose();
    this.sandbox = null;
    this.covers.clear();
    this.coverListeners.clear();
  }
}

/** Narrowing helper for callers that catch a source method's failure. */
export function isUnsupported(error: unknown): error is UnsupportedSourceError {
  return error instanceof UnsupportedSourceError;
}
