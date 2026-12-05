/**
 * High-level API surface.
 *
 * `SiteClient` speaks HTTP; this layer speaks domain objects and absorbs the
 * fact that the server wraps lists three different ways depending on the
 * endpoint. UI code should only ever touch `SiteApi`.
 */

import { SiteClient, type ImageSampleKind, type SiteClientOptions } from './client.js';
import { PATHS } from './constants.js';
import { SiteError } from './errors.js';
import type {
  AlbumDetail,
  AppSetting,
  CategoriesPayload,
  CategoryPage,
  ChapterInfo,
  ComicSummary,
  MemberProfile,
  PromoteSection,
  ReadPayload,
  SearchResult,
  WeekPayload,
} from './types.js';

/** Unwrap `[...]` / `{content: []}` / `{list: []}` into a plain array. */
export function asList<T>(payload: unknown): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    for (const key of ['content', 'list', 'data', 'items']) {
      if (Array.isArray(record[key])) return record[key] as T[];
    }
  }
  return [];
}

export interface SearchOptions {
  query?: string;
  type?: string;
  page?: number;
  /**
   * Sort order, sent as `o`. The live API ignores `order` / `sort` (verified
   * against 2.1.12: identical ids either way) and accepts exactly these:
   * `mr` newest, `mv` most viewed, `tf` most favourited.
   */
  order?: SearchOrder;
  category?: string;
  /** Filter by main-category id, as used by the category browser. */
  mainTag?: string;
  /** Filter by sub-category slug. */
  subTag?: string;
}

export type SearchOrder = 'mr' | 'mv' | 'tf';

/**
 * Sort order for the category browser.
 *
 * A different set from `SearchOrder` on purpose: `tf` and `mv` return the same
 * rows on `/categories/filter`, while `mp` (most favourited) is a real order
 * there and is ignored by `/search`. Measured against the live 2.1.12 API —
 * three distinct first rows for `mr` / `mv` / `mp`.
 */
export type CategoryOrder = 'mr' | 'mv' | 'mp';

export class SiteApi {
  readonly client: SiteClient;

  constructor(options: SiteClientOptions | SiteClient = {}) {
    this.client = options instanceof SiteClient ? options : new SiteClient(options);
  }

  /* -------------------------------------------------------------- */
  /* discovery                                                      */
  /* -------------------------------------------------------------- */

  setting(force = false): Promise<AppSetting> {
    return this.client.getSetting(force);
  }

  /** Home page sections. */
  async promote(): Promise<PromoteSection[]> {
    const payload = await this.client.get<PromoteSection[]>(PATHS.promote);
    return asList<PromoteSection>(payload);
  }

  /** Newest releases, one page at a time. */
  async latest(page = 1): Promise<ComicSummary[]> {
    const payload = await this.client.get(PATHS.latest, { page });
    return asList<ComicSummary>(payload);
  }

  /** One home section expanded into a paged list. */
  async promoteList(id: string | number, page = 1): Promise<ComicSummary[]> {
    const payload = await this.client.get(PATHS.promoteList, { id, page });
    return asList<ComicSummary>(payload);
  }

  async serialization(params: { type?: string; date?: number; page?: number } = {}): Promise<ComicSummary[]> {
    const payload = await this.client.get(PATHS.serialization, params as Record<string, unknown>);
    return asList<ComicSummary>(payload);
  }

  async categories(): Promise<CategoriesPayload> {
    const payload = await this.client.get<CategoriesPayload>(PATHS.categories);
    return { categories: payload?.categories ?? [] };
  }

  /**
   * One page of a main category.
   *
   * `category` is the slug from `/categories` (`doujin`, `hanman`, `single`…),
   * never the numeric id: the live server ignores the number and quietly
   * answers with the unfiltered list, which looks like the filter "worked" on a
   * screen that happens to show a mix. Sub-categories are published in the
   * payload but the endpoint accepts no parameter for them, so the browser
   * offers the ten main ones and nothing finer.
   *
   * An empty slug means "everything", which is what `/categories` returns as
   * its first row (`最新A漫`, id 0, no slug).
   */
  async categoryAlbums(
    params: { page?: number; category?: string; order?: CategoryOrder } = {},
  ): Promise<{ total: number; items: ComicSummary[]; raw: CategoryPage }> {
    const raw = await this.client.get<CategoryPage>(PATHS.categoriesFilter, {
      page: params.page ?? 1,
      c: params.category ?? '',
      o: params.order ?? 'mr',
    });
    return {
      total: Number(raw?.total ?? 0),
      items: asList<ComicSummary>(raw?.content),
      raw: raw ?? {},
    };
  }

  /** The weekly chart's issue list (a couple of years of editions). */
  async week(): Promise<WeekPayload> {
    const payload = await this.client.get<WeekPayload>(PATHS.week);
    return { categories: Array.isArray(payload?.categories) ? payload.categories : [], type: payload?.type };
  }

  /**
   * One weekly chart.
   *
   * Every issue ships its own twenty rows and is not paged. `type` exists in
   * the endpoint's signature but the live server answers the same rows for
   * every value, so it is not passed.
   */
  async weekAlbums(id: string | number): Promise<ComicSummary[]> {
    const payload = await this.client.get<unknown>(PATHS.weekFilter, { id });
    return asList<ComicSummary>(payload);
  }

  /**
   * Thirty random albums.
   *
   * Not paged, and not stable: asking twice in a row returns a different set,
   * which is exactly what "give me something to read" wants.
   */
  async randomAlbums(): Promise<ComicSummary[]> {
    const payload = await this.client.get<unknown>(PATHS.randomRecommend);
    return asList<ComicSummary>(payload);
  }

  async hotTags(): Promise<string[]> {
    /* Anonymous on purpose: the list is the same for everyone, and sending
       credentials means a mirror that refuses the call can take the session
       down with it. */
    const payload = await this.client.get<unknown>(PATHS.hotTags, {}, { anonymous: true });
    return Array.isArray(payload) ? (payload as string[]) : [];
  }

  /**
   * Cheapest possible round trip, used to find out whether the server is
   * reachable again after a network failure.
   *
   * The request has to skip the HTTP cache: a cached answer would say
   * "reachable" while the network is dead, and the app would take the
   * offline banner down again right after putting it up.
   */
  async healthcheck(): Promise<boolean> {
    /* Four seconds: the probe runs every eight, so a slow one must finish (or
       give up) well inside the interval instead of stacking up behind it. */
    await this.client.get<unknown>(PATHS.categories, {}, { noCache: true, noRetry: true, timeoutMs: 4_000 });
    return true;
  }

  /* -------------------------------------------------------------- */
  /* search                                                         */
  /* -------------------------------------------------------------- */

  async search(options: SearchOptions = {}): Promise<{ total: number; items: ComicSummary[]; raw: SearchResult }> {
    const params: Record<string, unknown> = { page: options.page ?? 1 };
    if (options.query) params.search_query = options.query;
    if (options.type) params.type = options.type;
    if (options.order) params.o = options.order;
    if (options.category) params.category = options.category;
    if (options.mainTag) params.main_tag = options.mainTag;
    if (options.subTag) params.sub_tag = options.subTag;

    const raw = await this.client.get<SearchResult>(PATHS.search, params);
    return {
      total: Number(raw?.total ?? 0),
      items: asList<ComicSummary>(raw?.content),
      raw: raw ?? {},
    };
  }

  /* -------------------------------------------------------------- */
  /* comic                                                          */
  /* -------------------------------------------------------------- */

  album(id: string | number): Promise<AlbumDetail> {
    return this.client.get<AlbumDetail>(PATHS.album, { id });
  }

  /**
   * Album by id, with "no such album" folded into `null`.
   *
   * The server answers an unknown id with an empty object instead of an error
   * (verified against the live 2.1.12 API), so the presence of `id` — not the
   * request succeeding — decides whether the album exists. Transport failures
   * still throw so the caller can tell "not found" from "could not ask".
   */
  async albumOrNull(id: string | number): Promise<AlbumDetail | null> {
    try {
      const detail = await this.album(id);
      if (!detail || detail.id === undefined || detail.id === null || detail.id === '') return null;
      return detail;
    } catch (error) {
      if (error instanceof SiteError && error.kind === 'business') return null;
      throw error;
    }
  }

  chapter(id: string | number): Promise<ChapterInfo> {
    return this.client.get<ChapterInfo>(PATHS.chapter, { id });
  }

  /** Pages of an album, including the scramble threshold. */
  read(id: string | number): Promise<ReadPayload> {
    return this.client.get<ReadPayload>(PATHS.comicRead, { id });
  }

  /* -------------------------------------------------------------- */
  /* account (requires auth)                                        */
  /* -------------------------------------------------------------- */

  /**
   * Sign in and keep the session.
   *
   * The server replies with `{ code: 200, data: {...member, jwttoken, s} }`.
   * `jwttoken` becomes the `Authorization: Bearer` value and `s` becomes the
   * `AVS` cookie — both are required: the token authenticates, the cookie
   * carries the server-side session the API checks for write endpoints.
   *
   * A wrong password arrives as HTTP 401 with a readable `errorMsg`, which
   * `SiteClient` now surfaces as the `unauthorized` error's message.
   */
  async login(username: string, password: string): Promise<MemberProfile> {
    const account = username.trim();
    if (!account || !password) {
      throw new SiteError({ kind: 'business', path: PATHS.login, message: '请输入用户名和密码' });
    }

    const payload = await this.client.post<Record<string, unknown>>(
      PATHS.login,
      { username: account, password },
      /* A 401 here means "these credentials are wrong", not "the session
         expired" — losing the currently signed-in account over a typo would be
         the wrong reaction. And the request must go out *without* the current
         token: carrying a live session makes the server answer 200 with the
         member already signed in, so switching accounts had no effect. */
      { preserveAuth: true, anonymous: true },
    );
    const data = (payload ?? {}) as MemberProfile;

    const jwt = typeof data.jwttoken === 'string' ? data.jwttoken : '';
    if (!jwt) {
      throw new SiteError({ kind: 'business', path: PATHS.login, message: '登录响应里没有 token' });
    }

    this.client.setAuth({ jwt, avs: typeof data.s === 'string' ? data.s : null });
    return data;
  }

  /** Best-effort logout: a dead token must still clear the local session. */
  async logout(): Promise<void> {
    try {
      await this.client.post(PATHS.logout, {});
    } catch {
      /* the session may already be gone server-side */
    } finally {
      this.client.clearAuth();
    }
  }

  get signedIn(): boolean {
    return this.client.isAuthenticated;
  }

  /**
   * Favourites, newest first.
   *
   * `folder_id` empty means the default folder and `o=mr` is the order the
   * stock client uses; both are required by the endpoint even when defaulted.
   */
  async favorites(page = 1, folderId = '', order = 'mr'): Promise<ComicSummary[]> {
    if (!this.client.isAuthenticated) return [];
    const payload = await this.client.get(PATHS.favorite, { page, folder_id: folderId, o: order });
    return asList<ComicSummary>(payload);
  }

  async history(page = 1): Promise<ComicSummary[]> {
    if (!this.client.isAuthenticated) return [];
    const payload = await this.client.get(PATHS.watchList, { page });
    return asList<ComicSummary>(payload);
  }

  /**
   * Toggle one album in the favourites.
   *
   * The endpoint takes `aid` and decides add-vs-remove itself. The stock client
   * reads `data.type === 'add'`, but the live 2.1.12 answer does not always
   * carry `type` — only a human-readable `msg`. Flipping the button blindly in
   * that case made a *rejected* request look like it worked: the heart turned
   * on, the shelf stayed empty, and nothing was actually saved. The message is
   * parsed instead, so `added` is only `null` when the server said nothing
   * useful — and the caller can then avoid claiming success.
   */
  async toggleFavorite(id: string | number): Promise<{ added: boolean | null; message: string }> {
    const payload = await this.client.post<Record<string, unknown>>(PATHS.favorite, { aid: id });
    const data = (payload ?? {}) as Record<string, unknown>;
    const type = String(data.type ?? '');
    const text = String(data.msg ?? '').trim();
    const added =
      type === 'add'
        ? true
        : type === 'del'
          ? false
          : /取消/.test(text)
            ? false
            : /(加入|已收藏|收藏成功)/.test(text)
              ? true
              : null;
    return {
      added,
      message: text || (added === false ? '已取消收藏' : added === true ? '已加入收藏' : '操作已提交'),
    };
  }

  /* -------------------------------------------------------------- */
  /* images                                                         */
  /* -------------------------------------------------------------- */

  imageUrl(path: string | undefined | null): string {
    return this.client.resolveImage(path);
  }

  /** Candidate URLs for a page image, best first; walk on error. */
  imageSources(path: string | undefined | null, slot?: number): string[] {
    return this.client.imageSources(path, slot);
  }

  /** Hosts a page image may come from, for opening connections early. */
  imageHosts(): string[] {
    return this.client.imageHosts();
  }

  /** Tell the client which mirror actually answered and how long it took. */
  noteImageHost(url: string, latencyMs?: number, kind: ImageSampleKind = 'other'): void {
    this.client.noteImageHost(url, latencyMs, kind);
  }

  /** Record who won a race between two lines for the same page. */
  noteImageHedge(url: string, result: 'won' | 'lost'): void {
    this.client.noteImageHedge(url, result);
  }

  /**
   * How long this mirror gets before a second line is worth opening.
   *
   * Adapts to the mirror's own median page time, so a slow link is not
   * declared stalled every page and a fast one is not waited on for seconds.
   */
  imageStallMs(url?: string | null): number {
    return this.client.imageStallMs(url);
  }

  /** Tell the client a mirror dropped an image, so it leaves the rotation. */
  noteImageFail(url: string): void {
    this.client.noteImageFail(url);
  }

  /**
   * A mirror that answered, but too late.
   *
   * Separate from `noteImageFail` because a stall is not an error: it lowers
   * the ranking without taking the mirror out of the rotation.
   */
  noteImageSlow(url: string): void {
    this.client.noteImageSlow(url);
  }

  /**
   * Cover thumbnail for a list item.
   *
   * List endpoints return an empty `image` field; covers are served from a
   * deterministic path derived from the album id and a version. List rows
   * carry `update_at`, detail rows only carry `addtime`, so accept both.
   */
  coverUrl(item: {
    id: string | number;
    update_at?: number | string | null;
    addtime?: number | string | null;
  }): string {
    return this.coverSources(item)[0] ?? '';
  }

  /**
   * Candidate URLs for a cover, best first; walk on error.
   *
   * `slot` spreads neighbouring cards over different mirrors. A grid of twenty
   * covers all pointed at one host shared a single connection, so they arrived
   * one after another instead of together.
   */
  coverSources(
    item: {
      id: string | number;
      update_at?: number | string | null;
      addtime?: number | string | null;
    },
    slot?: number,
  ): string[] {
    const host = this.client.cachedSetting?.img_host;
    if (!host || item.id === undefined || item.id === null) return [];
    const base = String(host).replace(/\/+$/, '');
    const version = item.update_at ?? item.addtime ?? '';
    return this.client.imageSources(`${base}/media/albums/${item.id}_3x4.jpg?v=${version}`, slot);
  }
}

export function createApi(options: SiteClientOptions = {}): SiteApi {
  return new SiteApi(options);
}
