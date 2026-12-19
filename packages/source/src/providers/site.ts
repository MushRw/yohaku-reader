/**
 * The built-in source: the site this app was originally written for.
 *
 * Nothing here re-implements protocol work — `SiteApi` already does the signing,
 * line failover and image mirror logic, and it took long enough to tune. This
 * adapter exists only to present that client under the `Source` contract:
 * page numbers become cursors, rows gain their origin, and chapter lists come
 * from the place the reader already reads them from (`/chapter` answers with
 * the whole series).
 */

import type { ChapterInfo, ComicSummary, SiteApi, PromoteSection, ReadPayload } from '@yohaku/site';
import type {
  AlbumPage,
  ChapterPages,
  PageRequest,
  PopularQuery,
  SearchQuery,
  Source,
  SourceCaps,
  SourcedChapter,
  SourcedDetail,
  SourcedSummary,
} from '../types.js';

export const SITE_SOURCE_ID = 'site';

const CAPS: SourceCaps = {
  search: true,
  latest: true,
  popular: true,
  categories: true,
  weekly: true,
  schedule: true,
  random: true,
  promote: true,
  hotTags: true,
  account: true,
  favoriteFolders: false,
  history: true,
  follows: false,
  lines: false,
};

export class SiteSource implements Source {
  readonly id = SITE_SOURCE_ID;
  readonly name = '内置站点';
  readonly kind = 'builtin' as const;
  readonly caps = CAPS;

  constructor(private readonly api: SiteApi) {}

  /*
   * Page numbers masquerade as cursors.
   *
   * The app asks for "next"; this site only understands `page=N`. Encoding the
   * number in the cursor keeps the caller source-agnostic while costing the
   * source one `Number()` — the alternative was a page-number field that every
   * future cursor-paginated source would have to ignore.
   */
  private pageOf(req: PageRequest): number {
    if (req.cursor) {
      const parsed = Number(req.cursor);
      if (Number.isFinite(parsed) && parsed >= 1) return parsed;
    }
    return Math.max(1, Math.trunc(req.index) || 1);
  }

  private page(items: ComicSummary[], page: number, total?: number): AlbumPage {
    const tagged = items.map((item) => ({ ...item, source: this.id }));
    /* `next` is set purely on "did this page come back full": the site does
       not say where the end is, and an empty page is the only stop signal. */
    return { items: tagged, total, next: items.length > 0 ? String(page + 1) : undefined };
  }

  async latest(req: PageRequest): Promise<AlbumPage> {
    const page = this.pageOf(req);
    return this.page(await this.api.latest(page), page);
  }

  async search(query: string, req: PageRequest, opts: SearchQuery = {}): Promise<AlbumPage> {
    const page = this.pageOf(req);
    const result = await this.api.search({
      query,
      page,
      order: opts.order,
      category: opts.category,
      mainTag: opts.mainTag,
      subTag: opts.subTag,
    });
    return this.page(result.items, page, result.total);
  }

  async popular(req: PageRequest, opts: PopularQuery = {}): Promise<AlbumPage> {
    const page = this.pageOf(req);
    const result = await this.api.categoryAlbums({
      page,
      category: opts.category,
      order: opts.order,
    });
    return this.page(result.items, page, result.total);
  }

  async album(id: string): Promise<SourcedDetail> {
    const detail = await this.api.album(id);
    return { ...detail, source: this.id };
  }

  async albumOrNull(id: string): Promise<SourcedDetail | null> {
    const detail = await this.api.albumOrNull(id);
    return detail ? { ...detail, source: this.id } : null;
  }

  /*
   * Chapters come from `/chapter`, not from the album: the album payload only
   * carries the series of a multi-chapter album inconsistently, while
   * `/chapter` answers with the complete ordered list (and with `series: []`
   * for a one-shot, where the album itself is the chapter).
   */
  async chapters(albumId: string): Promise<SourcedChapter[]> {
    const info: ChapterInfo = await this.api.chapter(albumId);
    const list = Array.isArray(info.series) ? info.series : [];
    return list.map((chapter) => ({ ...chapter, source: this.id }));
  }

  async pages(chapterId: string): Promise<ChapterPages> {
    const payload: ReadPayload = await this.api.read(chapterId);
    /* No extra headers: this site authenticates images with a token inside the
       URL, not with a Referer. */
    return { payload };
  }

  cover(item: ComicSummary, slot?: number): string[] {
    return this.api.imageSources(item.image, slot);
  }

  async categories() {
    const payload = await this.api.categories();
    return payload.categories;
  }

  async weekly() {
    const payload = await this.api.week();
    return payload.categories;
  }

  async weeklyAlbums(issueId: string): Promise<SourcedSummary[]> {
    const items = await this.api.weekAlbums(issueId);
    return items.map((item) => ({ ...item, source: this.id }));
  }

  async schedule(day: number, req: PageRequest): Promise<AlbumPage> {
    const page = this.pageOf(req);
    /* `type=0` and a numeric date: the live endpoint rejects an absent type
       and answers the same rows for every type value. 1..7 is Monday..Sunday,
       clamped because the caller may come from a stale route. */
    const date = Math.max(1, Math.min(7, Math.trunc(Number(day)) || 1));
    const items = await this.api.serialization({ type: '0', date, page });
    return this.page(items, page);
  }

  async random(): Promise<SourcedSummary[]> {
    const items = await this.api.randomAlbums();
    return items.map((item) => ({ ...item, source: this.id }));
  }

  promote(): Promise<PromoteSection[]> {
    return this.api.promote();
  }

  async promoteList(id: string, page = 1): Promise<SourcedSummary[]> {
    const items = await this.api.promoteList(id, page);
    return items.map((item) => ({ ...item, source: this.id }));
  }

  hotTags(): Promise<string[]> {
    return this.api.hotTags();
  }

  async history(req: PageRequest): Promise<AlbumPage> {
    const page = this.pageOf(req);
    return this.page(await this.api.history(page), page);
  }
}

export function createSiteSource(api: SiteApi): SiteSource {
  return new SiteSource(api);
}
