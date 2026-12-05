/**
 * Wire-level constants of the protocol.
 *
 * Endpoint paths and timeouts live here because they are shape, not identity:
 * they say how a request is laid out, not who receives it. Anything that names
 * a host or a key is read from the deployment profile in `site.ts` and only
 * re-exported below, so the repository itself carries no site identity.
 *
 * They are deliberately kept in one place so a server-side rotation is a
 * one-line change rather than a hunt through the codebase.
 */

import { SITE } from './site.js';

/** Endpoint paths. Keys are semantic; values go after the host root. */
export const PATHS = {
  setting: 'setting',
  promote: 'promote',
  latest: 'latest',
  promoteList: 'promote_list',
  serialization: 'serialization',

  album: 'album',
  chapter: 'chapter',
  comicRead: 'comic_read',
  albumDownload: 'album_download_2',

  search: 'search',
  searchNovels: 'search_novels',
  hotTags: 'hot_tags',
  randomRecommend: 'random_recommend',

  categories: 'categories',
  categoriesFilter: 'categories/filter',
  week: 'week',
  weekFilter: 'week/filter',

  favorite: 'favorite',
  favoriteFolder: 'favorite_folder',
  watchList: 'watch_list',
  like: 'like',

  login: 'login',
  logout: 'logout',
  register: 'register',
  confirm: 'confirm',
  forgot: 'forgot',
  memberEdit: 'useredit',

  comment: 'comment',
  commentVote: 'comment_vote',
  commentDelete: 'comment_delete',
  forum: 'forum',

  novels: 'novels',
  novel: 'novel',
  novelChapters: 'novelchapters',
  novelFavorites: 'novel_favorites',

  videos: 'videos',
  video: 'video',
  latestHanime: 'latest_hanime',

  blogs: 'blogs',
  blog: 'blog',
  allGames: 'allgames',
  game: 'game',

  tasks: 'tasks',
  daily: 'daily',
  dailyCheck: 'daily_chk',
  notifications: 'notifications',
  notificationsUnread: 'notifications/unreadCount',

  creatorAuthor: 'creator_author',
  creatorWork: 'creator_work',
  creatorAuthorWork: 'creator_author_work',

  adContentAll: 'ad_content_all',
  advertiseAll: 'advertise_all',
  advertise: 'advertise',
  adContent: 'ad_content',
  adFree: 'ad_free',

  tagsFavorite: 'tags_favorite',
  tagBlock: 'tag_block',
  supportReport: 'support_report',
} as const;

export type PathKey = keyof typeof PATHS;

/** Request signing salt. `Token = md5(ts + TOKEN_SALT)`. */
export const TOKEN_SALT: string = SITE.tokenSalt;

/**
 * Response decryption salts, tried in order.
 * Key for a normal call is `md5(ts + salt)`; ad endpoints use `md5(salt)`.
 */
export const CONTENT_SALTS: readonly string[] = SITE.contentSalts;

/** Salt for the bootstrap file (`newsvr-*.txt`). */
export const BOOTSTRAP_SALT: string = SITE.bootstrapSalt;

/** Endpoints whose payload is encrypted with the timestamp-free key. */
export const AD_PATHS = new Set<string>(['ad_content_all', 'advertise_all']);

/**
 * Bootstrap endpoints, best first. They serve the same document, so racing
 * them is safe and cuts the cold-start tail on a flaky network.
 */
export const BOOTSTRAP_URLS: readonly string[] = SITE.bootstrapUrls;

/** Client build string sent inside `Tokenparam`. */
export const CLIENT_VERSION: string = SITE.clientVersion;

/** Default per-attempt timeout. */
export const DEFAULT_TIMEOUT_MS = 12_000;
