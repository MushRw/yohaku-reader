/**
 * Data shapes returned by the JM API.
 *
 * The server is loose about types (ids arrive as both string and number,
 * counters arrive as strings), so ids/counters are normalised at the edge and
 * typed as what they actually are after normalisation.
 */

export type SiteId = string;

export interface Envelope {
  code?: number;
  msg?: string;
  errorMsg?: string;
  status?: number;
  data?: unknown;
  [key: string]: unknown;
}

export interface CategoryRef {
  id: string | null;
  title: string | null;
}

/** A comic card as it appears in lists / grids. */
export interface ComicSummary {
  id: SiteId;
  name: string;
  /**
   * One name, or several.
   *
   * `/comic` answers with an array (`["金世蘭", "130", "層"]`), while paged
   * lists join the same names with spaces. Both shapes are live, so the type
   * admits both — the app normalises through `authorNames()`.
   */
  author?: string | string[];
  image?: string;
  category?: CategoryRef;
  category_sub?: CategoryRef;
  liked?: boolean;
  is_favorite?: boolean;
  update_at?: number;
  total_photos?: number;
  tags?: string[];
  description?: string;
  likes?: string | number;
  total_views?: string | number;
  comment_total?: string | number;
  series?: unknown[];
  series_id?: string;
  price?: string;
  purchased?: string;
  /** Present on some endpoints; not used for layout decisions. */
  type?: string;
  [key: string]: unknown;
}

/** A home-page section (`/promote` returns an array of these). */
export interface PromoteSection {
  id: string;
  title: string;
  type?: string;
  filter_val?: string;
  content: ComicSummary[];
  [key: string]: unknown;
}

/** Paged list payload used by `/latest`, `/promote_list`, `/serialization`. */
export interface PagedList<T = ComicSummary> {
  total?: number | string;
  content?: T[];
  list?: T[];
  /** Some endpoints return a bare array; the client normalises this. */
  [key: string]: unknown;
}

export interface AlbumDetail extends ComicSummary {
  description?: string;
  tags?: string[];
  works?: unknown[];
  actors?: unknown[];
  related_list?: ComicSummary[];
  series?: ComicSummary[];
  real_link?: string;
  addtime?: string;
  is_aids?: boolean;
}

export interface ChapterInfo {
  id: SiteId;
  name: string;
  images?: string[];
  series?: ComicSummary[];
  series_id?: string;
  addtime?: string;
  real_link?: string;
  is_favorite?: boolean;
  liked?: boolean;
  tags?: string;
  [key: string]: unknown;
}

/** One page inside `/comic_read`. `image` is a host-relative path. */
export interface ReadPage {
  page: number;
  image: string;
}

export interface ReadPayload {
  id: SiteId;
  name: string;
  /** Pages with an id at or below this value are not scrambled. */
  scramble_id?: string | number;
  total_page?: number;
  images?: ReadPage[];
  series_id?: string;
  real_link?: string;
  is_favorite?: boolean;
  liked?: boolean;
  addtime?: string;
  [key: string]: unknown;
}

export interface SearchResult {
  search_query?: string;
  search_type?: string;
  total?: number | string;
  content?: ComicSummary[];
  [key: string]: unknown;
}

export interface SubCategory {
  CID: string;
  name: string;
  slug?: string;
  [key: string]: unknown;
}

export interface Category {
  id: string | number;
  name: string;
  slug?: string;
  type?: string;
  total_albums?: string | number;
  sub_categories?: SubCategory[];
  [key: string]: unknown;
}

export interface CategoriesPayload {
  categories: Category[];
  [key: string]: unknown;
}

/**
 * One page of `/categories/filter`.
 *
 * Same rows as `/search` — the endpoint is the category browser's list, and it
 * reuses the search envelope. `total` is not a real count: the server clamps it
 * to 10 000 on the large categories (同人 has ~359 000 albums).
 */
export interface CategoryPage {
  search_query?: string;
  total?: number | string;
  content?: ComicSummary[];
  [key: string]: unknown;
}

/** One edition of the weekly chart, as listed by `/week`. */
export interface WeekIssue {
  id: string | number;
  title?: string;
  /** Human-readable range, e.g. `2026第267期11.27 - 11.20`. */
  time?: string;
  [key: string]: unknown;
}

/**
 * `/week` — the issue list plus a type table.
 *
 * `type` is accepted by the client but the live server answers the same twenty
 * rows for every value, so the UI only offers the issues.
 */
export interface WeekPayload {
  categories: WeekIssue[];
  type?: Array<{ id?: string | number; name?: string; [key: string]: unknown }>;
  [key: string]: unknown;
}

/** `/setting` — app-wide configuration, including the image CDN host. */
export interface AppSetting {
  version?: string;
  jm3_version?: string;
  jm3_version_info?: string;
  jm3_download_url?: string;
  img_host?: string;
  main_web_host?: string;
  base_url?: string;
  cn_base_url?: string;
  is_cn?: number;
  bundle_url?: string;
  ad_cache_version?: string;
  app_landing_page?: string;
  donate_url?: string;
  float_ad?: boolean;
  [key: string]: unknown;
}

export interface LineInfo {
  host: string;
  label: string;
}

export interface BootstrapDocument {
  Setting?: unknown;
  Server: string[];
  jm3_Server: Array<[string, string]>;
}

/** Health snapshot of a single upstream host. */
export interface LineState {
  host: string;
  label: string;
  success: number;
  failure: number;
  consecutiveFailures: number;
  /** Exponential moving average of latency, ms. */
  latencyMs: number | null;
  lastError: string | null;
  /** Epoch ms until which this host should not be used. */
  cooldownUntil: number;
}

/**
 * The member object returned by `/login`.
 *
 * The server answers with the JWT (`jwttoken`) and the session value (`s`,
 * sent back as the `AVS` cookie) mixed together with display fields, so this
 * stays deliberately loose — only `jwttoken` is load-bearing.
 */
export interface MemberProfile {
  uid?: string | number;
  username?: string;
  nickname?: string;
  email?: string;
  photo?: string;
  level?: string | number;
  exp?: string | number;
  coin?: string | number;
  /** e.g. "120/500" — used for the level progress bar. */
  charge?: string;
  jwttoken?: string;
  s?: string;
  [key: string]: unknown;
}
