/*
 * Where a profile document comes from. A source only knows how to fetch the
 * raw text. Parsing, caching and rendering are the same for all of them.
 *
 * The types are structural (FetcherLike, R2BucketLike), so this module has no
 * runtime dependency on Cloudflare and also works in Node, Deno and Bun with
 * anything shaped the same way.
 */

export interface LoadedDocument {
  text: string;
  /** Media type as reported by the source, if any (parameters allowed). */
  contentType: string | null;
  /** Opaque version tag, used for caching and HTTP ETags. */
  etag?: string;
  /** Default base IRI for relative IRIs in the document. */
  url?: string;
  /** Set when this RDF document was found through a link on an HTML page. */
  discoveredFrom?: string;
}

export interface LoadContext {
  /** The incoming request, so sources can resolve paths against its origin. */
  request?: Request;
}

export interface Source {
  /** Stable identifier, used as the cache key. */
  readonly id: string;
  load(ctx?: LoadContext): Promise<LoadedDocument>;
}

export class SourceError extends Error {
  constructor(
    message: string,
    readonly status = 502,
  ) {
    super(message);
    this.name = "SourceError";
  }
}

/* ------------------------------------------------------------------ */

export interface FetcherLike {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
}

/**
 * A file served by Workers static assets (the `ASSETS` binding), for example
 * `public/profile.ttl` in the project's repo.
 */
export function assetSource(assets: FetcherLike, path: string): Source {
  return {
    id: `asset:${path}`,
    async load(ctx) {
      const origin = ctx?.request ? new URL(ctx.request.url).origin : "https://assets.local";
      const url = new URL(path, origin).href;
      const res = await assets.fetch(new Request(url));
      if (!res.ok) throw new SourceError(`Asset ${path} not found (${res.status})`, res.status === 404 ? 404 : 502);
      return {
        text: await res.text(),
        contentType: res.headers.get("Content-Type"),
        etag: res.headers.get("ETag") ?? undefined,
        url,
      };
    },
  };
}

/* ------------------------------------------------------------------ */

export interface R2ObjectLike {
  text(): Promise<string>;
  httpEtag: string;
  httpMetadata?: { contentType?: string };
}

export interface R2BucketLike {
  get(key: string): Promise<R2ObjectLike | null>;
}

export interface R2SourceOptions {
  /** Base IRI for relative IRIs. Defaults to the request origin + "/" + key. */
  baseIRI?: string;
}

/** An object in an R2 bucket. */
export function r2Source(bucket: R2BucketLike, key: string, options: R2SourceOptions = {}): Source {
  return {
    id: `r2:${key}`,
    async load(ctx) {
      const obj = await bucket.get(key);
      if (!obj) throw new SourceError(`R2 object ${key} not found`, 404);
      const url =
        options.baseIRI ?? (ctx?.request ? new URL(`/${key.replace(/^\/+/, "")}`, ctx.request.url).href : undefined);
      return {
        text: await obj.text(),
        contentType: obj.httpMetadata?.contentType ?? null,
        etag: obj.httpEtag,
        url,
      };
    },
  };
}

/* ------------------------------------------------------------------ */

export interface UrlSourceOptions {
  /** Abort after this many milliseconds. Default 10 000. */
  timeoutMs?: number;
  /** Refuse documents larger than this many bytes. Default 2 MiB. */
  maxBytes?: number;
  /** Extra request headers. */
  headers?: Record<string, string>;
  /**
   * When the URL returns an HTML page that links to an RDF version of itself
   * (`<link rel="alternate" type="text/turtle" href="…">`, or the older
   * FOAF autodiscovery `rel="meta"`), load that instead. If there is no such
   * link, or it fails, the page's own RDFa is used. Default true.
   */
  followAlternates?: boolean;
}

/** RDF documents first; HTML (for RDFa) is accepted as a last resort. */
const URL_ACCEPT =
  "text/turtle, application/rdf+xml;q=0.9, application/n-triples;q=0.8, application/n-quads;q=0.7, application/trig;q=0.7, text/n3;q=0.6, application/xhtml+xml;q=0.5, text/html;q=0.5, application/xml;q=0.3, */*;q=0.1";

/** Preference order when a page offers several RDF alternates. */
const ALTERNATE_TYPES = [
  "text/turtle",
  "application/rdf+xml",
  "application/n-triples",
  "application/n-quads",
  "application/trig",
  "text/n3",
];

/**
 * Any http(s) URL: an RDF file, or a web page with RDFa or a link to its
 * RDF. Read-only. This is what lets the same code read other people's
 * profiles, for example the targets of foaf:knows.
 */
export function urlSource(url: string, options: UrlSourceOptions = {}): Source {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new SourceError(`Only http(s) URLs are supported: ${url}`, 400);
  }
  // A WebID like https://example.org/card#me names the document without the fragment
  parsed.hash = "";
  const { followAlternates = true } = options;
  return {
    id: `url:${parsed.href}`,
    async load() {
      const doc = await fetchDocument(parsed.href, options);
      if (!followAlternates || !isHtml(doc.contentType)) return doc;

      const alternate = findRdfAlternate(doc.text, doc.url!);
      if (!alternate || alternate === doc.url) return doc;
      try {
        const rdf = await fetchDocument(alternate, options);
        // Only accept it if it really is RDF, never a second HTML page
        if (!isHtml(rdf.contentType)) return { ...rdf, discoveredFrom: doc.url };
      } catch {
        // Fall back to the page's own RDFa
      }
      return doc;
    },
  };
}

const isHtml = (contentType: string | null) => /^\s*(text\/html|application\/xhtml\+xml)\b/i.test(contentType ?? "");

async function fetchDocument(url: string, options: UrlSourceOptions): Promise<LoadedDocument> {
  const { timeoutMs = 10_000, maxBytes = 2 * 1024 * 1024, headers = {} } = options;
  const res = await fetch(url, {
    headers: { Accept: URL_ACCEPT, ...headers },
    redirect: "follow",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new SourceError(`Fetching ${url} failed: ${res.status} ${res.statusText}`);
  const length = Number(res.headers.get("Content-Length") ?? 0);
  if (length > maxBytes) throw new SourceError(`${url} is larger than ${maxBytes} bytes`, 413);
  return {
    text: await readLimited(res, maxBytes, url),
    contentType: res.headers.get("Content-Type"),
    etag: res.headers.get("ETag") ?? undefined,
    // Relative IRIs resolve against the final URL after redirects
    url: res.url || url,
  };
}

/**
 * Find the best `<link rel="alternate|meta" type="<RDF type>" href>` in an
 * HTML page's markup, resolved to an absolute URL. Exported for reuse, e.g.
 * to show "this page also offers Turtle" in an editor.
 */
export function findRdfAlternate(html: string, pageUrl: string): string | undefined {
  // Links live in <head>; don't scan megabytes of body
  const head = html.slice(0, 256 * 1024).split(/<\/head\s*>/i)[0];
  const baseHref = head.match(/<base\s[^>]*href\s*=\s*["']?([^"'\s>]+)/i)?.[1];
  const base = baseHref ? new URL(baseHref, pageUrl).href : pageUrl;

  let best: { rank: number; href: string } | undefined;
  for (const tag of head.match(/<link\s[^>]*>/gi) ?? []) {
    const attrs = parseAttributes(tag);
    const rels = (attrs.rel ?? "").toLowerCase().split(/\s+/);
    if (!rels.includes("alternate") && !rels.includes("meta")) continue;
    const type = (attrs.type ?? "").split(";")[0].trim().toLowerCase();
    const rank = ALTERNATE_TYPES.indexOf(type);
    if (rank < 0 || !attrs.href) continue;
    let href: string;
    try {
      href = new URL(decodeEntities(attrs.href), base).href;
    } catch {
      continue;
    }
    if (!/^https?:/i.test(href)) continue;
    if (!best || rank < best.rank) best = { rank, href };
  }
  return best?.href;
}

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([^\s=/>"']+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/g;
  for (let m; (m = re.exec(tag)); ) attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? "";
  return attrs;
}

const decodeEntities = (s: string) =>
  s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">");

async function readLimited(res: Response, maxBytes: number, url: string): Promise<string> {
  if (!res.body) return "";
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    received += value.byteLength;
    if (received > maxBytes) {
      await reader.cancel();
      throw new SourceError(`${url} is larger than ${maxBytes} bytes`, 413);
    }
    text += decoder.decode(value, { stream: true });
  }
  return text + decoder.decode();
}

/* ------------------------------------------------------------------ */

/**
 * A document you already have as a string, for example one bundled with
 * `import profile from "./profile.ttl"` (a wrangler Text module rule).
 */
export function textSource(text: string, contentType: string, options: { baseIRI?: string; id?: string } = {}): Source {
  return {
    id: options.id ?? `text:${options.baseIRI ?? contentType}`,
    async load() {
      return { text, contentType, url: options.baseIRI };
    },
  };
}
