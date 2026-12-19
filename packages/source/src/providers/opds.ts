/**
 * OPDS source: a self-hosted library (Komga, Kavita, Calibre-Web) as a source.
 *
 * OPDS 1.2 is Atom XML over HTTP. Two feed flavours matter:
 *
 *  - **Navigation** — the catalogue's folders. A `feed` whose entries link to
 *    other feeds instead of files. Used for "browse by collection".
 *  - **Acquisition** — the books. Each entry carries one or more
 *    `rel="http://opds-spec.org/acquisition"` links; self-hosted libraries
 *    almost always ship a single CBZ (`application/zip` / `vnd.comicbook+zip`).
 *
 * Reading needs the CBZ unpacked: a browser cannot show a zip, and the reader
 * wants one image per page. The unpacker here is deliberately small — central
 * directory, stored + deflate only — because that is all a comic archive uses
 * and a full zip library would be the package's first runtime dependency.
 */

import type { ComicSummary, ReadPage, ReadPayload } from '@yohaku/site';
import type {
  AlbumPage,
  ChapterPages,
  PageRequest,
  Source,
  SourceCaps,
  SourcedDetail,
  SourcedSummary,
} from '../types.js';
import { naturalCompare, ownBuffer, readZipDirectory, readZipEntry } from '../zip.js';

export interface OpdsConfig {
  /** Url-safe source id, e.g. `opds_komga`. */
  id: string;
  name: string;
  /** Catalogue root, e.g. `http://nas:25600/opds/v1.2/catalog`. */
  url: string;
  /** HTTP basic auth, when the library asks for it. */
  user?: string;
  password?: string;
}

const CAPS: SourceCaps = {
  /* OPDS 1.2 search needs an OpenSearch description that most libraries do
     not publish; catalogue browsing is what actually works. */
  search: false,
  latest: true,
  /**
   * Browsing by category needs two things: a tree (`categories`) and a way to
   * list the albums inside one (`popular`). The tree exists in an OPDS
   * catalogue, but `popular` is not implemented yet, so advertising either
   * would put a tab in the app that cannot answer. Both stay off until the nav
   * feed can be followed to an album list.
   */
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

/* ------------------------------------------------------------------ */
/* Atom parsing                                                        */
/* ------------------------------------------------------------------ */

interface AtomLink {
  rel: string;
  href: string;
  type?: string;
  title?: string;
}

interface AtomEntry {
  id: string;
  title: string;
  author?: string;
  summary?: string;
  updated?: string;
  links: AtomLink[];
}

interface AtomFeed {
  title: string;
  entries: AtomEntry[];
  next?: string;
  /** True when the entries link to feeds instead of files. */
  navigation: boolean;
}

/** Decode the five entities an OPDS feed actually uses, plus numeric ones. */
function unescapeXml(value: string): string {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number(dec)))
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function tagText(block: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, 'i').exec(block);
  if (!match) return undefined;
  const raw = match[1].replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1');
  return unescapeXml(raw.trim());
}

function parseAttrs(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const pattern = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*("([^"]*)"|'([^']*)')/g;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(raw))) attrs[m[1].toLowerCase()] = unescapeXml(m[3] ?? m[4] ?? '');
  return attrs;
}

function parseLinks(block: string): AtomLink[] {
  const links: AtomLink[] = [];
  const pattern = /<link\b([^>]*?)\/?>/gi;
  let m: RegExpExecArray | null;
  while ((m = pattern.exec(block))) {
    const attrs = parseAttrs(m[1]);
    if (!attrs.href) continue;
    links.push({
      rel: attrs.rel ?? '',
      href: attrs.href,
      type: attrs.type,
      title: attrs.title,
    });
  }
  return links;
}

/** Resolve a possibly-relative href against the feed URL. */
export function resolveHref(base: string, href: string): string {
  try {
    return new URL(href, base).toString();
  } catch {
    return href;
  }
}

function isAcquisition(link: AtomLink): boolean {
  return link.rel.includes('opds-spec.org/acquisition');
}

export function parseAtom(xml: string, baseUrl: string): AtomFeed {
  const feedTitle = tagText(xml, 'title') ?? '';
  const entryBlocks = xml.match(/<entry\b[\s\S]*?<\/entry>/gi) ?? [];
  const entries: AtomEntry[] = entryBlocks.map((block) => {
    const links = parseLinks(block).map((link) => ({ ...link, href: resolveHref(baseUrl, link.href) }));
    return {
      id: tagText(block, 'id') ?? links.find((l) => isAcquisition(l))?.href ?? '',
      title: tagText(block, 'title') ?? '',
      author: tagText(block, 'name'),
      summary: tagText(block, 'summary') ?? tagText(block, 'content'),
      updated: tagText(block, 'updated'),
      links,
    };
  });

  /* Feed-level links live outside every `<entry>`; searching the whole
     document would pick up an entry's "next volume" link instead. */
  const head = xml.split(/<entry\b/i)[0] ?? '';
  const feedLinks = parseLinks(head);
  const nextLink = feedLinks.find((link) => link.rel === 'next');
  const navigation = entries.length > 0 && !entries.some((entry) => entry.links.some(isAcquisition));

  return {
    title: feedTitle,
    entries,
    next: nextLink ? resolveHref(baseUrl, nextLink.href) : undefined,
    navigation,
  };
}

/* ------------------------------------------------------------------ */
/* CBZ unpacking                                                       */
/* ------------------------------------------------------------------ */

/**
 * Unpack a CBZ into image blobs, in reading order.
 *
 * Images are decoded lazily by the reader from blob URLs, so this only pays
 * the inflate cost; a 200-page archive still allocates its decompressed bytes,
 * which is why the caller keeps the object URLs alive only for the session.
 */
export async function unpackCbz(buffer: ArrayBuffer): Promise<string[]> {
  const entries = readZipDirectory(buffer)
    .filter((entry) => IMAGE_EXT.test(entry.name) && !entry.name.startsWith('__MACOSX/'))
    .sort((a, b) => naturalCompare(a.name, b.name));

  if (entries.length === 0) throw new Error('这本 CBZ 里没有图片');

  const urls: string[] = [];
  for (const entry of entries) {
    const bytes = await readZipEntry(buffer, entry);
    const type = /\.png$/i.test(entry.name)
      ? 'image/png'
      : /\.webp$/i.test(entry.name)
        ? 'image/webp'
        : /\.gif$/i.test(entry.name)
          ? 'image/gif'
          : 'image/jpeg';
    urls.push(URL.createObjectURL(new Blob([ownBuffer(bytes)], { type })));
  }
  return urls;
}

/* ------------------------------------------------------------------ */
/* Image extensions                                                    */
/* ------------------------------------------------------------------ */

const IMAGE_EXT = /\.(jpe?g|png|webp|gif|bmp|avif)$/i;

/* ------------------------------------------------------------------ */
/* Source                                                              */
/* ------------------------------------------------------------------ */

export class OpdsSource implements Source {
  readonly kind = 'opds' as const;
  readonly caps = CAPS;

  readonly id: string;
  readonly name: string;

  /** Entries seen in the last feed, so `album()` can answer without a request. */
  private readonly seen = new Map<string, AtomEntry>();

  constructor(private readonly config: OpdsConfig) {
    this.id = config.id;
    this.name = config.name;
  }

  private headers(): Record<string, string> {
    const { user, password } = this.config;
    if (!user) return {};
    /* btoa is fine here: credentials are typed by the user, and the header is
       basic auth, which is ASCII-only by spec (RFC 7617). */
    return { Authorization: `Basic ${btoa(`${user}:${password ?? ''}`)}` };
  }

  private async fetchText(url: string): Promise<string> {
    const response = await fetch(url, { headers: { ...this.headers(), Accept: 'application/atom+xml' } });
    if (!response.ok) throw new Error(`书库返回 ${response.status}`);
    return response.text();
  }

  private async fetchFeed(url: string): Promise<AtomFeed> {
    const feed = parseAtom(await this.fetchText(url), url);
    for (const entry of feed.entries) this.seen.set(entry.id, entry);
    return feed;
  }

  /**
   * A catalogue entry as an album card.
   *
   * The cover is whichever image link the feed offers; `image/thumbnail` is
   * preferred because a grid asks for a hundred of them at once.
   */
  private toSummary(entry: AtomEntry): SourcedSummary {
    const image =
      entry.links.find((link) => link.rel.includes('opds-spec.org/image/thumbnail'))?.href ??
      entry.links.find((link) => link.rel.includes('opds-spec.org/image'))?.href ??
      entry.links.find((link) => link.type?.startsWith('image/'))?.href;
    return {
      id: entry.id,
      name: entry.title,
      author: entry.author,
      image,
      description: entry.summary,
      source: this.id,
    };
  }

  async latest(req: PageRequest): Promise<AlbumPage> {
    /* A cursor is the next feed's absolute URL: OPDS paginates by link, and
       turning that into an index would need the server to agree on a page
       size it never published. */
    const url = req.cursor || this.config.url;
    const feed = await this.fetchFeed(url);
    return { items: feed.entries.map((entry) => this.toSummary(entry)), next: feed.next };
  }

  async search(): Promise<AlbumPage> {
    return { items: [], next: undefined };
  }

  async popular(req: PageRequest): Promise<AlbumPage> {
    return this.latest(req);
  }

  async album(id: string): Promise<SourcedDetail> {
    const entry = this.seen.get(id);
    if (!entry) {
      /* The row was painted by a feed we no longer hold (a reload, or a deep
         link). A minimal shell keeps the page from blanking; the reader still
         works because it asks for pages by id, not by entry. */
      return { id, name: '', source: this.id };
    }
    return { ...this.toSummary(entry), source: this.id } as SourcedDetail;
  }

  /**
   * A CBZ is one book, not a series of chapters.
   *
   * The detail page treats an empty list as a single volume and offers the
   * read button directly, which is exactly the right shape here.
   */
  async chapters(): Promise<SourcedSummary[]> {
    return [];
  }

  async pages(chapterId: string): Promise<ChapterPages> {
    const entry = this.seen.get(chapterId);
    const acquisition =
      entry?.links.find((link) => isAcquisition(link) && /(zip|cbz|comicbook)/i.test(link.type ?? '')) ??
      entry?.links.find((link) => isAcquisition(link));
    if (!acquisition) throw new Error('这个条目没有可下载的文件');

    const response = await fetch(acquisition.href, { headers: this.headers() });
    if (!response.ok) throw new Error(`下载失败 ${response.status}`);

    /* An acquisition link can point at the archive itself or at a page of
       images (some servers stream per page). Only the archive needs unpacking. */
    const type = response.headers.get('content-type') ?? acquisition.type ?? '';
    if (/^image\//i.test(type)) {
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      return {
        payload: {
          id: chapterId,
          name: entry?.title ?? '',
          scramble_id: 0,
          total_page: 1,
          images: [{ page: 1, image: url }],
        } satisfies ReadPayload,
      };
    }

    const urls = await unpackCbz(await response.arrayBuffer());
    const images: ReadPage[] = urls.map((url, index) => ({ page: index + 1, image: url }));
    return {
      payload: {
        id: chapterId,
        name: entry?.title ?? '',
        scramble_id: 0,
        total_page: images.length,
        images,
      } satisfies ReadPayload,
    };
  }

  cover(item: ComicSummary): string[] {
    return typeof item.image === 'string' && item.image ? [item.image] : [];
  }

  async categories(): Promise<never[]> {
    return [];
  }
}

export function createOpdsSource(config: OpdsConfig): OpdsSource {
  return new OpdsSource(config);
}
