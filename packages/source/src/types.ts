/**
 * The source contract.
 *
 * A "source" is one place albums can be read from. The app never talks to a
 * site directly: it asks a `Source` for lists, details, chapters and pages.
 * That is what makes a second backend possible without touching the reader.
 *
 * Two design choices are load-bearing:
 *
 *  - **Cursors, not page numbers.** The app asks for "the next chunk" and the
 *    source answers with a `next` token. Sites paginated by number (this one)
 *    put the number in `cursor`; sites paginated by offset or by a cursor in
 *    the payload do whatever they do. Adding this later would have meant
 *    rewriting every source.
 *
 *  - **The payload, not a URL list.** `pages()` returns the same `ReadPayload`
 *    the reader already consumes, because the reader needs more than URLs: how
 *    many pages exist, which ones are scrambled, and — for offline — the exact
 *    object that seeded the download's page list. A source that has none of
 *    that fills the same shape with plain URLs and `scramble_id: 0`.
 */

import type {
  AlbumDetail,
  CategoriesPayload,
  Category,
  CategoryOrder,
  ComicSummary,
  PromoteSection,
  ReadPayload,
  SearchOrder,
  WeekIssue,
} from '@yohaku/site';

/** Where a source comes from. Used by the source list, not by callers. */
export type SourceKind = 'builtin' | 'opds' | 'script';

/**
 * What a source can do.
 *
 * Callers check capabilities instead of trying and catching: a settings screen
 * without search must not offer a search field that always fails. Every flag
 * here means "this method returns something useful", not "this method exists".
 */
export interface SourceCaps {
  /** Text search. */
  search: boolean;
  /** A newest-first feed with no query. */
  latest: boolean;
  /** Browse by category / tag. */
  popular: boolean;
  /** A category tree for the browser tab. */
  categories: boolean;
  /** A periodic chart. */
  weekly: boolean;
  /** "Give me something random". */
  random: boolean;
  /** Server-curated home sections. */
  promote: boolean;
  /** Trending keywords. */
  hotTags: boolean;
}

/**
 * One request for a chunk of a list.
 *
 * `cursor` is whatever the previous page returned as `next`; when absent the
 * source falls back to `index` (1-based), which is what the paged-list hook
 * already produces. Both are carried so switch-over is not a flag day.
 */
export interface PageRequest {
  index: number;
  cursor?: string;
}

/** One chunk of albums. `next` absent means "this is the end". */
export interface AlbumPage {
  items: SourcedSummary[];
  /** Server-reported count, clamped server-side on large lists. Display only. */
  total?: number;
  next?: string;
}

/** Options for `search`, mirroring what the search screen can vary. */
export interface SearchQuery {
  order?: SearchOrder;
  category?: string;
  mainTag?: string;
  subTag?: string;
}

/** Options for `popular`, mirroring what the category browser can vary. */
export interface PopularQuery {
  category?: string;
  order?: CategoryOrder;
}

/**
 * An album that knows where it came from.
 *
 * Ids are dense integers and two sources will hand out the same one, so every
 * row carries its origin: local history, downloads and the "open in another
 * source" action all need it, and a mixed grid cannot infer it from position.
 */
export type SourcedSummary = ComicSummary & { source: string };
export type SourcedDetail = AlbumDetail & { source: string };
/**
 * A chapter carries no shape of its own here: this site answers chapters as
 * album cards (`/chapter` returns `series: ComicSummary[]`), and the reader
 * has always rendered them that way. Sources that distinguish the two can put
 * whatever they need in the extra fields `ComicSummary` already admits.
 */
export type SourcedChapter = SourcedSummary;

/** Pages of one chapter, plus anything the image request needs on top. */
export interface ChapterPages {
  payload: ReadPayload;
  /**
   * Extra request headers for every page image (hot-link protection).
   *
   * Kept beside the payload rather than inside it because the payload is what
   * the offline store persists — headers describe a live request, not a file.
   */
  headers?: Record<string, string>;
}

/**
 * Everything the app is allowed to know about a backend.
 *
 * Methods that a source cannot implement are still present: they answer with
 * an empty list (or `UnsupportedSourceError`) rather than being absent, so
 * calling code does not need an existence check at every site. The `caps`
 * flags are what the UI uses to decide whether to show the entry point.
 */
export interface Source {
  /** Stable, url-safe: `[a-z0-9_-]+`. Part of every stored key. */
  readonly id: string;
  readonly name: string;
  readonly kind: SourceKind;
  readonly caps: SourceCaps;

  latest(req: PageRequest): Promise<AlbumPage>;
  search(query: string, req: PageRequest, opts?: SearchQuery): Promise<AlbumPage>;
  popular(req: PageRequest, opts?: PopularQuery): Promise<AlbumPage>;

  album(id: string): Promise<SourcedDetail>;
  /**
   * Same lookup with "no such album" folded into `null`.
   *
   * The id-destination shortcut needs to tell "this id does not exist" from
   * "the request failed"; a thrown business error is indistinguishable from a
   * dead line at that call site. Sources that cannot make the distinction
   * simply omit this and keep the throwing form.
   */
  albumOrNull?(id: string): Promise<SourcedDetail | null>;
  chapters(albumId: string): Promise<SourcedChapter[]>;
  pages(chapterId: string): Promise<ChapterPages>;

  /**
   * Candidate URLs for a cover, best first; the card walks the list on error.
   *
   * The source owns this because only it knows whether the path is relative to
   * a CDN, needs a mirror rotation, or is an absolute URL that must be used
   * verbatim. `slot` spreads a grid across mirrors; sources without mirrors
   * ignore it.
   */
  cover(item: ComicSummary, slot?: number): string[];

  categories?(): Promise<Category[]>;
  weekly?(): Promise<WeekIssue[]>;
  weeklyAlbums?(issueId: string): Promise<SourcedSummary[]>;
  random?(): Promise<SourcedSummary[]>;
  promote?(): Promise<PromoteSection[]>;
  promoteList?(id: string, page?: number): Promise<SourcedSummary[]>;
  hotTags?(): Promise<string[]>;

  /** Headers an image request needs; undefined when the source needs none. */
  imageHeaders?(url: string): Record<string, string> | undefined;
}

/** Normalised category payload, kept for symmetry with the API layer. */
export type SourceCategories = CategoriesPayload;

/** Thrown by a method the source advertises as unsupported. */
export class UnsupportedSourceError extends Error {
  readonly source: string;

  constructor(source: string, what: string) {
    super(`${source}: ${what} is not supported`);
    this.name = 'UnsupportedSourceError';
    this.source = source;
  }
}

/* ------------------------------------------------------------------ */
/* Local files                                                         */
/* ------------------------------------------------------------------ */

/**
 * One chapter of a book that lives on this machine.
 *
 * `images` are absolute paths, not URLs: only the shell knows how a path
 * becomes something the webview may load, so the translation happens at the
 * `LocalLibrary` boundary instead of here.
 */
export interface LocalChapter {
  /** Relative to the picked folder, `/`-separated. Stable across restarts. */
  id: string;
  name: string;
  images: string[];
}

/** One book: a folder of images, or an archive sitting in the shelf folder. */
export interface LocalBook {
  id: string;
  title: string;
  /** Absolute path of the folder or archive. */
  path: string;
  kind: 'dir' | 'archive';
  chapters: LocalChapter[];
  bytes: number;
  /** Last modification, in milliseconds. */
  mtime: number;
}
