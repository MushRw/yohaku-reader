export function formatCount(value: string | number | undefined | null): string {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n < 1000) return String(n);
  if (n < 10000) return `${(n / 1000).toFixed(1)}k`;
  if (n < 100_000_000) return `${(n / 10_000).toFixed(1)}万`;
  return `${(n / 100_000_000).toFixed(1)}亿`;
}

/** Unix seconds → coarse relative time. */
export function timeAgo(unixSeconds: number | undefined | null): string {
  if (!unixSeconds) return '';
  const diff = Date.now() / 1000 - unixSeconds;
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)}天前`;
  if (diff < 86400 * 365) return `${Math.floor(diff / (86400 * 30))}个月前`;
  return `${Math.floor(diff / (86400 * 365))}年前`;
}

export function categoryName(item: {
  category?: { title: string | null } | null;
  category_sub?: { title: string | null } | null;
}): string {
  return item.category_sub?.title || item.category?.title || '';
}

/**
 * Author cleaning lives in `@yecomic/source` — it is a rule about the payload,
 * not a presentation choice, and the source package has tests for it.
 */
export { cleanAuthor } from '@yecomic/source';
