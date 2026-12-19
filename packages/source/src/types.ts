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
  /**
   * A release schedule by weekday: `schedule(day, req)` lists what updates on
   * that day (1 = Monday … 7 = Sunday).
   */
  schedule: boolean;
  /** "Give me something random". */
  random: boolean;
  /** Server-curated home sections. */
  promote: boolean;
  /** Trending keywords. */
  hotTags: boolean;
  /**
   * Interchangeable API hosts, with latency and a way to pick one.
   *
   * A site that answers on several domains — and gets blocked on some of them
   * — is the case this exists for. The lines belong to the *source*: the app
   * has no idea which hosts a backend can be reached on, and a source with one
   * address simply leaves this off.
   */
  lines: boolean;
  /**
   * A signed-in account: `account`, `signIn`, `signOut` and `favorites`.
   *
   * Only a site with member accounts can answer these, and only that site
   * wants them: a folder on this machine has no one to sign in as. The
   * settings screen renders the account block from this flag, so a source
   * that does not set it simply has no account anywhere in the UI.
   */
  account: boolean;
  /**
   * The account's favourites are split into named folders.
   *
   * A source that keeps one flat list leaves this off; the favourites screen
   * then draws the list straight away with no folder row. With it on,
   * `favoriteFolders()` names the folders and `favorites({ folder })` narrows
   * the list to one of them.
   */
  favoriteFolders: boolean;
  /**
   * The signed-in account keeps a reading history on the server, so another
   * device sees what this one has opened: `history(req)` pages through it.
   * Only meaningful together with `account`.
   */
  history: boolean;
  /**
   * 追更跟着账号走：账号的收藏夹里有一个专门的「追更」夹，`follows(req)`
   * 列出它，`follow(albumId)` / `unfollow(albumId)` 改写它。
   *
   * The folder is the account's, not this device's, so another device signed
   * in to the same account sees the same shelf. Requires `account`; a source
   * that only has local follows (or no accounts at all) leaves this off and
   * the app keeps its device-local follow list.
   */
  follows: boolean;
}

/**
 * Who is signed in, as the source describes them.
 *
 * Deliberately not `MemberProfile`: the app has no business knowing the shape
 * of one site's member object, only that there is a name to show and something
 * to put underneath it.
 */
export interface SourceAccount {
  /** Display name; shown verbatim in the settings row. */
  name: string;
  /** Optional second line (uid, email, membership level). */
  detail?: string;
}

/**
 * One of a source's interchangeable hosts.
 *
 * `host` is the bare hostname (no scheme) because that is what the source
 * switches on and what the settings row prints underneath the label.
 */
export interface SourceLine {
  host: string;
  /** What the source calls it ("線路1"); the host is shown if this is absent. */
  label?: string;
  /** Whether requests are going here right now. */
  current: boolean;
}

/**
 * What one line answered.
 *
 * `ms` is the round trip of a real, cheap request to that host; `null` means
 * it did not answer at all. `note` carries the reason when the host answered
 * but with something unhappy ("HTTP 500") — a line that says 500 in 80 ms is
 * not the same as a line that is unreachable, and the settings row should not
 * paint them the same colour.
 */
export interface SourceLineProbe {
  /** The line this measures; matches `SourceLine.host`. */
  host: string;
  /** Round trip in ms; `null` when nothing came back at all. */
  ms: number | null;
  /** Why the line is unhappy even though it answered ("HTTP 500"). */
  note?: string;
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
  /**
   * Narrow the list to one folder/bucket when the source has them.
   *
   * Only `favorites()` reads it today: a source with `caps.favoriteFolders`
   * accepts an id from `favoriteFolders()` here. Absent means "everything".
   */
  folder?: string;
}

/** One chunk of albums. `next` absent means "this is the end". */
export interface AlbumPage {
  items: SourcedSummary[];
  /** Server-reported count, clamped server-side on large lists. Display only. */
  total?: number;
  next?: string;
}

/** One folder in an account's favourites. */
export interface FavoriteFolder {
  /** Opaque id the source accepts as `PageRequest.folder`. */
  id: string;
  /** What the source calls the folder; shown verbatim on its chip. */
  name: string;
  /** Server-reported count, when it reports one. */
  count?: number;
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
  /** Package version for script sources; built-ins and OPDS have none. */
  readonly version?: string;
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

  /**
   * Hosts that serve the same image files as one another, best first.
   *
   * Optional and declarative: with it the app can turn any one of this
   * source's image addresses into a failover list (next host on error, a
   * spare connection when one stalls) and steer around hosts that keep
   * failing. Without it every image has exactly its own URL.
   */
  readonly imageMirrors?: readonly string[];

  categories?(): Promise<Category[]>;
  weekly?(): Promise<WeekIssue[]>;
  weeklyAlbums?(issueId: string): Promise<SourcedSummary[]>;
  /**
   * One weekday of the release schedule. `day` is 1 (Monday) through 7
   * (Sunday); the app labels the chips and never invents a day the source did
   * not recognise.
   */
  schedule?(day: number, req: PageRequest): Promise<AlbumPage>;
  random?(): Promise<SourcedSummary[]>;
  promote?(): Promise<PromoteSection[]>;
  promoteList?(id: string, page?: number): Promise<SourcedSummary[]>;
  hotTags?(): Promise<string[]>;

  /* ---- lines ------------------------------------------------------ */

  /** The hosts this source can answer on, and which one it is using. */
  lines?(): Promise<SourceLine[]>;
  /**
   * Measure every line at once.
   *
   * One call rather than one per host: the source decides whether that is
   * concurrent (a script can fire all of them and await together) or serial,
   * and a dead line then costs one timeout in the whole pass, not one per row.
   */
  probeLines?(): Promise<SourceLineProbe[]>;
  /** Send requests to `host` from now on, and remember the choice. */
  useLine?(host: string): Promise<void>;

  /* ---- account ---------------------------------------------------- */

  /** Who is signed in, or null. Cheap: called whenever settings opens. */
  account?(): Promise<SourceAccount | null>;
  /**
   * Sign in and remember the session.
   *
   * Persistence is the source's problem: it holds the token in its own store,
   * because the app must not be able to read one source's credentials — that
   * is the whole point of the sandbox. A failure throws with a message worth
   * showing the reader ("密码错误" beats "请求失败").
   */
  signIn?(username: string, password: string): Promise<SourceAccount>;
  signOut?(): Promise<void>;
  /** The signed-in reader's favourites, newest first. */
  favorites?(req: PageRequest): Promise<AlbumPage>;
  /**
   * The account's favourite folders, in the source's own order.
   *
   * Only meaningful with `caps.favoriteFolders`. The app draws "all" itself
   * (an empty `folder`), so returning only the named folders is right.
   */
  favoriteFolders?(): Promise<FavoriteFolder[]>;
  /**
   * The signed-in account's reading history, newest first.
   *
   * Only meaningful with `caps.history`: the app only shows the section when
   * the source says it keeps one and someone is signed in. A signed-out
   * caller gets an empty page rather than an error.
   */
  history?(req: PageRequest): Promise<AlbumPage>;
  /**
   * Add or remove one album, as the server decides.
   *
   * `added: null` means the server answered without saying which way it went;
   * the caller must not claim success then.
   */
  toggleFavorite?(id: string): Promise<{ added: boolean | null; message: string }>;

  /* ---- follows ---------------------------------------------------- */

  /**
   * The albums in the account's dedicated follow folder ("追更").
   *
   * Only meaningful with `caps.follows`. A signed-out caller gets an empty
   * page; a folder that does not exist yet also reads as empty — it is created
   * by the first `follow()`.
   */
  follows?(req: PageRequest): Promise<AlbumPage>;
  /**
   * Put an album in the account's follow folder.
   *
   * Idempotent: an album already in the folder is left alone. The source
   * creates the folder when it is missing and favourites the album when it was
   * not already favourited, so the caller does not have to know the site's
   * ordering rules. Signed out, it throws (there is no account folder yet).
   */
  follow?(albumId: string): Promise<void>;
  /**
   * Take an album out of the account's follow folder.
   *
   * A no-op when the album is not in the folder (already unfollowed on another
   * device), so a retried call never flips an unrelated favourite back on.
   */
  unfollow?(albumId: string): Promise<void>;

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
