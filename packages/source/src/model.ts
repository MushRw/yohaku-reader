/**
 * The data shapes a source hands to the reader.
 *
 * A source's wire format is its own business; what crosses the `Source`
 * boundary is this vocabulary: album cards, details, read payloads, categories
 * and sort orders. Extra keys are always allowed so a source can carry data
 * the reader does not know about yet without losing it on the way through.
 */

export type SiteId = string;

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
   * Sources disagree on the shape (an array vs a space-joined string), so the
   * type admits both — the app normalises through `authorNames()`.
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

/** A home-page section (`promote` returns an array of these). */
export interface PromoteSection {
  id: string;
  title: string;
  type?: string;
  filter_val?: string;
  content: ComicSummary[];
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

/** One page inside a read payload. `image` is a path or a full URL. */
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

/** One edition of a weekly chart, as listed by the source's `weekly()`. */
export interface WeekIssue {
  id: string | number;
  title?: string;
  /** Human-readable range. */
  time?: string;
  [key: string]: unknown;
}

/**
 * Sort order for search.
 *
 * Newest / most viewed / most favourited — the three the reader's search
 * screen offers.
 */
export type SearchOrder = 'mr' | 'mv' | 'tf';

/**
 * Sort order for the category browser.
 *
 * A different set from `SearchOrder`: `tf` and `mv` are ignored by category
 * lists while `mp` (most favourited) is a real order there.
 */
export type CategoryOrder = 'mr' | 'mv' | 'mp';
