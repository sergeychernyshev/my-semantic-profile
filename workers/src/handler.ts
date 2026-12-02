import { renderProfilePage } from "./html";
import { OUTPUTS, negotiate, outputByKey, type Output, type OutputKey } from "./negotiate";
import { detectFormat, parseRdf } from "./rdf/parse";
import { toJsonLd, toNTriples, toRdfXml, toTurtle } from "./rdf/serialize";
import { toStored, type StoredQuad } from "./rdf/terms";
import { SourceError, type LoadContext, type Source } from "./sources";

/* ------------------------------------------------------------------ */
/* Loading + per-isolate cache                                          */
/* ------------------------------------------------------------------ */

export interface LoadOptions extends LoadContext {
  /** Base IRI for relative IRIs. Defaults to the source's own URL. */
  baseIRI?: string;
  /** Force a format instead of detecting it from Content-Type or extension. */
  format?: string;
  /** Reuse a parsed document for this many seconds. 0 disables. Default 60. */
  cacheTtl?: number;
}

export interface LoadedProfile {
  quads: StoredQuad[];
  /** Version of the source document, when the source reports one. */
  etag?: string;
  baseIRI: string;
}

const cache = new Map<string, { expires: number; value: LoadedProfile }>();

/**
 * Load and parse a profile document. Parsed results are kept in memory for
 * `cacheTtl` seconds, so a busy isolate doesn't re-fetch and re-parse on
 * every request.
 */
export async function loadProfile(source: Source, options: LoadOptions = {}): Promise<LoadedProfile> {
  const ttl = (options.cacheTtl ?? 60) * 1000;
  const key = `${source.id}|${options.baseIRI ?? ""}|${options.format ?? ""}`;
  const hit = cache.get(key);
  if (ttl > 0 && hit && hit.expires > Date.now()) return hit.value;

  const doc = await source.load({ request: options.request });
  const format = detectFormat(options.format ?? null, doc.contentType, doc.url ?? source.id);
  if (!format) {
    throw new SourceError(`Can't tell the RDF format of ${source.id} (Content-Type: ${doc.contentType ?? "none"})`, 415);
  }
  const baseIRI = options.baseIRI ?? doc.url ?? "urn:x-local:";
  const quads = (await parseRdf(doc.text, format, baseIRI)).map(toStored);
  const value: LoadedProfile = { quads, etag: doc.etag, baseIRI };
  if (ttl > 0) cache.set(key, { expires: Date.now() + ttl, value });
  return value;
}

/** Drop cached documents, e.g. after saving a new version. */
export function clearProfileCache(source?: Source): void {
  if (!source) return cache.clear();
  for (const key of cache.keys()) if (key.startsWith(source.id + "|")) cache.delete(key);
}

/* ------------------------------------------------------------------ */
/* Serialization                                                       */
/* ------------------------------------------------------------------ */

export interface RenderOptions {
  /** Which person the HTML page is about (see renderProfilePage). */
  personUri?: string;
  /** Preferred language for labels in HTML. Default "en". */
  lang?: string;
  /** URL path that fixed-format links are built from. Default "/profile". */
  path?: string;
  /** Replace the built-in HTML page. */
  html?: (quads: StoredQuad[], alternates: Alternate[]) => string | Promise<string>;
}

export interface Alternate {
  type: string;
  href: string;
  label: string;
}

export async function serialize(quads: StoredQuad[], key: OutputKey, options: RenderOptions = {}): Promise<string> {
  switch (key) {
    case "html": {
      const alternates = alternatesFor(options.path ?? "/profile", OUTPUTS);
      return options.html
        ? options.html(quads, alternates)
        : renderProfilePage(quads, { personUri: options.personUri, lang: options.lang, alternates });
    }
    case "turtle":
      return toTurtle(quads);
    case "ntriples":
      return toNTriples(quads);
    case "rdfxml":
      return toRdfXml(quads);
    case "jsonld":
      return toJsonLd(quads);
  }
}

const alternatesFor = (path: string, outputs: readonly Output[]): Alternate[] =>
  outputs.map((o) => ({ type: o.type, href: `${path}.${o.ext}`, label: o.label }));

/* ------------------------------------------------------------------ */
/* Request handler                                                     */
/* ------------------------------------------------------------------ */

export interface ProfileHandlerOptions<Env = unknown> extends RenderOptions {
  /** The document to serve, or a function that picks one per request. */
  source: Source | ((env: Env, request: Request) => Source);
  /**
   * Base path. Serves `${path}` with content negotiation and
   * `${path}.html|.ttl|.jsonld|.rdf|.nt` as fixed formats. Default "/profile".
   */
  path?: string;
  /** Extra paths that also content-negotiate, e.g. ["/"]. */
  negotiatePaths?: string[];
  /** Extra paths pinned to one format, e.g. { "/foaf.rdf": "rdfxml" }. */
  aliases?: Record<string, OutputKey>;
  /** Formats to offer. Default: all, HTML first. */
  formats?: OutputKey[];
  /** Base IRI for relative IRIs in the source document. */
  baseIRI?: string;
  /** Force the source format instead of detecting it. */
  format?: string;
  /** Seconds to keep a parsed document in memory. Default 60. */
  cacheTtl?: number;
  /** Cache-Control for responses. Default "public, max-age=300". */
  cacheControl?: string;
}

export type ProfileHandler<Env = unknown> = (request: Request, env?: Env) => Promise<Response | null>;

/**
 * Create a fetch-style handler. It returns `null` for requests it doesn't
 * own, so it composes with an existing Worker, Hono app or router:
 *
 *   const profile = createProfileHandler({ source: … });
 *   export default {
 *     fetch: async (req, env) => (await profile(req, env)) ?? env.ASSETS.fetch(req),
 *   };
 */
export function createProfileHandler<Env = unknown>(options: ProfileHandlerOptions<Env>): ProfileHandler<Env> {
  const path = (options.path ?? "/profile").replace(/\/+$/, "");
  const allowed = options.formats ? OUTPUTS.filter((o) => options.formats!.includes(o.key)) : OUTPUTS;
  const routes = new Map<string, Output | "negotiate">();
  routes.set(path, "negotiate");
  for (const p of options.negotiatePaths ?? []) routes.set(p, "negotiate");
  for (const o of allowed) routes.set(`${path}.${o.ext}`, o);
  for (const [p, key] of Object.entries(options.aliases ?? {})) routes.set(p, outputByKey(key));

  return async (request, env) => {
    const url = new URL(request.url);
    const route = routes.get(url.pathname) ?? routes.get(url.pathname.replace(/\/+$/, "") || "/");
    if (!route) return null;
    if (request.method !== "GET" && request.method !== "HEAD") {
      return plain("Method not allowed", 405, { Allow: "GET, HEAD" });
    }

    const negotiated = route === "negotiate";
    const output = negotiated ? negotiate(request.headers.get("Accept"), allowed) : route;
    if (!output) return plain(`Not acceptable. Available: ${allowed.map((o) => o.type).join(", ")}`, 406);

    try {
      const source = typeof options.source === "function" ? options.source(env as Env, request) : options.source;
      const profile = await loadProfile(source, {
        request,
        baseIRI: options.baseIRI,
        format: options.format,
        cacheTtl: options.cacheTtl,
      });

      const etag = profile.etag ? `"${output.key}-${profile.etag.replace(/^W\//, "").replace(/"/g, "")}"` : undefined;
      const headers: Record<string, string> = {
        "Content-Type": `${output.type}; charset=utf-8`,
        "Cache-Control": options.cacheControl ?? "public, max-age=300",
        "Access-Control-Allow-Origin": "*",
        Link: alternatesFor(path, allowed)
          .filter((a) => a.type !== output.type)
          .map((a) => `<${new URL(a.href, url).href}>; rel="alternate"; type="${a.type}"`)
          .join(", "),
      };
      if (etag) headers.ETag = etag;
      if (negotiated) {
        headers.Vary = "Accept";
        headers["Content-Location"] = `${path}.${output.ext}`;
      }
      if (etag && request.headers.get("If-None-Match")?.split(/\s*,\s*/).includes(etag)) {
        return new Response(null, { status: 304, headers });
      }

      const body = await serialize(profile.quads, output.key, { ...options, path });
      return new Response(request.method === "HEAD" ? null : body, { headers });
    } catch (err) {
      const status = err instanceof SourceError ? err.status : 500;
      console.error(err);
      return plain(err instanceof Error ? err.message : String(err), status);
    }
  };
}

const plain = (body: string, status: number, headers: Record<string, string> = {}) =>
  new Response(body + "\n", { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } });
