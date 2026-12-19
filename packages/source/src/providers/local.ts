/**
 * The source that reads comics off this machine.
 *
 * It is the default one, which makes it the first thing a new install shows —
 * so it has to be honest about the only state it can actually be in: a folder
 * that has not been chosen yet. `latest()` answers with nothing in that case
 * and the home screen explains what to do, rather than drawing an error the
 * reader cannot act on.
 *
 * The filesystem itself is not this package's business. A `LocalLibrary` hands
 * over a shelf (books and chapters) and turns an absolute path into something
 * an `<img>` can load; desktop implements that over the shell's loopback
 * bridge, and a test implements it from a plain array. Nothing here knows
 * whether the bytes come from a file, a zip or a mock.
 */

import type { ComicSummary, ReadPage } from '@yohaku/site';
import type {
  AlbumPage,
  ChapterPages,
  LocalChapter,
  LocalBook,
  PageRequest,
  Source,
  SourceCaps,
  SourcedChapter,
  SourcedDetail,
} from '../types.js';

/** One shelf's worth of books. Also the unit the settings screen shows. */
export const LOCAL_SOURCE_ID = 'local';

/**
 * How many books one page of the shelf holds.
 *
 * Same order of magnitude as the site's own pages: enough that scrolling feels
 * continuous on a 4-column grid, small enough that a thousand-book folder does
 * not turn the first paint into a layout of a thousand cards.
 */
const PAGE_SIZE = 60;

const CAPS: SourceCaps = {
  search: true,
  latest: true,
  popular: false,
  categories: false,
  weekly: false,
  schedule: false,
  random: false,
  promote: false,
  hotTags: false,
  account: false,
  favoriteFolders: false,
  history: false,
  follows: false,
  lines: false,
};

/**
 * What the shell must provide for a folder to become a source.
 *
 * `pageUrl` is separate from `scan` on purpose: only the shell knows how a
 * local path becomes a URL the webview will load, and only a test knows how to
 * fake it. Everything above this line is ordinary, testable logic.
 */
export interface LocalLibrary {
  /** The folder the user picked, or null before they pick one. */
  root(): string | null;
  scan(root: string): Promise<LocalBook[]>;
  /** Absolute page path → a URL the webview can load. */
  pageUrl(path: string): string;
}

function summary(book: LocalBook): SourcedSummaryShape {
  const pages = book.chapters.reduce((total, chapter) => total + chapter.images.length, 0);
  return {
    id: book.id,
    name: book.title,
    author: '',
    image: '',
    total_photos: pages || undefined,
    update_at: book.mtime ? Math.floor(book.mtime / 1000) : undefined,
    source: LOCAL_SOURCE_ID,
    /* Extra fields the reader uses for the card's meta line. */
    kind: book.kind,
    chapters: book.chapters.length,
  };
}

type SourcedSummaryShape = ComicSummary & { source: string };

export class LocalSource implements Source {
  readonly id = LOCAL_SOURCE_ID;
  readonly kind = 'builtin' as const;
  readonly name = '本地漫画';
  readonly caps = CAPS;

  private books: LocalBook[] = [];
  private scanAt = 0;
  private inflight: Promise<LocalBook[]> | null = null;
  /** Called once per book when the shelf arrives, so covers can appear late. */
  private coverListeners: Array<(id: string) => void> = [];

  constructor(private readonly library: LocalLibrary) {}

  /** Register a listener for "this book's cover can be drawn now". */
  onCover(listener: (id: string) => void): void {
    this.coverListeners.push(listener);
  }

  /** The shelf as last scanned. Synchronous so `cover()` can answer. */
  get shelf(): LocalBook[] {
    return this.books;
  }

  /** Whether a folder has been picked at all — the settings screen asks. */
  get configured(): boolean {
    return Boolean(this.library.root());
  }

  /**
   * Scan, unless a scan is already running or a fresh one is not needed.
   *
   * `force` is what the settings screen's「重新扫描」button passes. Without it,
   * the shelf is reused until something explicitly invalidates it, because
   * every page of the shelf and every cover would otherwise re-read the disk.
   */
  async load(force = false): Promise<LocalBook[]> {
    const root = this.library.root();
    if (!root) {
      this.books = [];
      this.scanAt = 0;
      return this.books;
    }
    if (!force && this.scanAt > 0) return this.books;
    if (!this.inflight) {
      this.inflight = this.library
        .scan(root)
        .then((books) => {
          this.books = books;
          this.scanAt = Date.now();
          for (const book of books) {
            for (const listener of this.coverListeners) listener(book.id);
          }
          return books;
        })
        .finally(() => {
          this.inflight = null;
        });
    }
    return this.inflight;
  }

  /** Forget the shelf: the folder changed, or its contents did. */
  invalidate(): void {
    this.books = [];
    this.scanAt = 0;
  }

  private book(id: string): LocalBook | undefined {
    return this.books.find((entry) => entry.id === id);
  }

  private chapter(id: string): { book: LocalBook; chapter: LocalChapter } | undefined {
    for (const book of this.books) {
      const chapter = book.chapters.find((entry) => entry.id === id);
      if (chapter) return { book, chapter };
    }
    return undefined;
  }

  async latest(req: PageRequest): Promise<AlbumPage> {
    const books = await this.load();
    const page = Math.max(1, Math.trunc(req.index) || 1);
    const start = (page - 1) * PAGE_SIZE;
    const items = books.slice(start, start + PAGE_SIZE).map(summary);
    const end = start + items.length;
    return {
      items,
      total: books.length,
      next: end < books.length ? String(page + 1) : undefined,
    };
  }

  async search(query: string, req: PageRequest): Promise<AlbumPage> {
    const needle = query.trim().toLowerCase();
    const books = await this.load();
    if (!needle) return this.latest(req);
    /* One shelf is small enough to filter in memory; a folder of ten thousand
       books is not, and this is the point where that would need an index. */
    const hits = books.filter((book) => book.title.toLowerCase().includes(needle));
    const page = Math.max(1, Math.trunc(req.index) || 1);
    const start = (page - 1) * PAGE_SIZE;
    const items = hits.slice(start, start + PAGE_SIZE).map(summary);
    const end = start + items.length;
    return {
      items,
      total: hits.length,
      next: end < hits.length ? String(page + 1) : undefined,
    };
  }

  async popular(req: PageRequest): Promise<AlbumPage> {
    return this.latest(req);
  }

  async album(id: string): Promise<SourcedDetail> {
    await this.load();
    const book = this.book(id);
    if (!book) throw new Error(`本地没有这本书: ${id}`);
    const pages = book.chapters.reduce((total, chapter) => total + chapter.images.length, 0);
    return {
      ...summary(book),
      source: this.id,
      description:
        book.kind === 'archive'
          ? `本地压缩包 · ${book.chapters.length} 章`
          : `本地文件夹 · ${book.chapters.length} 章 · ${pages} 页`,
      series: book.chapters.map((chapter) => ({
        id: chapter.id,
        name: chapter.name,
        sort: String(book.chapters.indexOf(chapter) + 1),
      })),
    };
  }

  async albumOrNull(id: string): Promise<SourcedDetail | null> {
    try {
      return await this.album(id);
    } catch {
      return null;
    }
  }

  async chapters(albumId: string): Promise<SourcedChapter[]> {
    await this.load();
    const book = this.book(albumId);
    if (!book) return [];
    return book.chapters.map((chapter, index) => ({
      id: chapter.id,
      name: chapter.name || `第 ${index + 1} 话`,
      total_photos: chapter.images.length,
      source: this.id,
    }));
  }

  async pages(chapterId: string): Promise<ChapterPages> {
    await this.load();
    const found = this.chapter(chapterId);
    if (!found) throw new Error(`本地没有这一章: ${chapterId}`);
    const images: ReadPage[] = found.chapter.images.map((path, index) => ({
      page: index + 1,
      image: this.library.pageUrl(path),
    }));
    return {
      payload: {
        id: chapterId,
        name: found.chapter.name,
        scramble_id: 0,
        total_page: images.length,
        images,
        series_id: found.book.id,
      },
    };
  }

  cover(item: ComicSummary, _slot?: number): string[] {
    const book = this.book(String(item.id));
    const first = book?.chapters.find((chapter) => chapter.images.length > 0)?.images[0];
    if (!first) return [];
    return [this.library.pageUrl(first)];
  }
}
