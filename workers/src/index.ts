import { ProfileStore } from "./profile-store";
import { renderProfilePage } from "./html";
import { detectFormat, parseRdf, INPUT_FORMATS } from "./rdf/parse";
import { toJsonLd, toNTriples, toRdfXml, toTurtle } from "./rdf/serialize";
import { toStored, type StoredQuad } from "./rdf/terms";

export { ProfileStore };

export interface Env {
  PROFILE: DurableObjectNamespace<ProfileStore>;
  ADMIN_TOKEN?: string;
  PROFILE_NAME?: string;
  DOCUMENT_URI?: string;
  PERSON_URI?: string;
  LEGACY_RDF_PATH?: string;
}

/** Output formats, in server preference order for ties and for Accept: *\/*. */
const OUTPUTS = [
  { key: "html", type: "text/html", ext: "html", label: "HTML" },
  { key: "turtle", type: "text/turtle", ext: "ttl", label: "Turtle" },
  { key: "jsonld", type: "application/ld+json", ext: "jsonld", label: "JSON-LD" },
  { key: "rdfxml", type: "application/rdf+xml", ext: "rdf", label: "RDF/XML" },
  { key: "ntriples", type: "application/n-triples", ext: "nt", label: "N-Triples" },
] as const;

type Output = (typeof OUTPUTS)[number];

const PROFILE_PATH = "/profile";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname.replace(/\/+$/, "") || "/";
    const store = env.PROFILE.get(env.PROFILE.idFromName(env.PROFILE_NAME || "default"));

    try {
      if (path.startsWith("/admin/")) return await admin(request, env, store, path, url);

      if (request.method !== "GET" && request.method !== "HEAD") {
        return text("Method not allowed", 405, { Allow: "GET, HEAD" });
      }

      // Content-negotiated profile
      if (path === "/" || path === PROFILE_PATH) {
        const output = negotiate(request.headers.get("Accept"));
        if (!output) return text(`Not acceptable. Available: ${OUTPUTS.map((o) => o.type).join(", ")}`, 406);
        return render(output, await store.getQuads(), env, url, true);
      }

      // Fixed-format URLs: /profile.ttl, /profile.rdf, …
      const fixed = OUTPUTS.find((o) => path === `${PROFILE_PATH}.${o.ext}`);
      if (fixed) return render(fixed, await store.getQuads(), env, url, false);

      // Keep the old FOAF document URL working
      if (env.LEGACY_RDF_PATH && path === env.LEGACY_RDF_PATH) {
        return render(OUTPUTS.find((o) => o.key === "rdfxml")!, await store.getQuads(), env, url, false);
      }

      return text("Not found", 404);
    } catch (err) {
      console.error(err);
      return text(`Error: ${err instanceof Error ? err.message : String(err)}`, 500);
    }
  },
} satisfies ExportedHandler<Env>;

/* ------------------------------------------------------------------ */
/* Output                                                              */
/* ------------------------------------------------------------------ */

async function render(output: Output, rows: StoredQuad[], env: Env, url: URL, negotiated: boolean): Promise<Response> {
  const alternates = OUTPUTS.map((o) => ({ type: o.type, href: `${PROFILE_PATH}.${o.ext}`, label: o.label }));
  let body: string;
  switch (output.key) {
    case "html":
      body = renderProfilePage(rows, { personUri: env.PERSON_URI || undefined, alternates });
      break;
    case "turtle":
      body = await toTurtle(rows);
      break;
    case "ntriples":
      body = await toNTriples(rows);
      break;
    case "rdfxml":
      body = toRdfXml(rows);
      break;
    case "jsonld":
      body = toJsonLd(rows);
      break;
  }
  const headers: Record<string, string> = {
    "Content-Type": `${output.type}; charset=utf-8`,
    Link: alternates
      .filter((a) => a.type !== output.type)
      .map((a) => `<${new URL(a.href, url).href}>; rel="alternate"; type="${a.type}"`)
      .join(", "),
    "Access-Control-Allow-Origin": "*",
  };
  if (negotiated) {
    headers["Vary"] = "Accept";
    headers["Content-Location"] = `${PROFILE_PATH}.${output.ext}`;
  }
  return new Response(body, { headers });
}

/** Pick the best output for an Accept header (RFC 9110 q-values). */
export function negotiate(accept: string | null): Output | null {
  if (!accept || !accept.trim()) return OUTPUTS[0];
  const ranges = accept.split(",").map((part, order) => {
    const [range, ...params] = part.trim().toLowerCase().split(";").map((s) => s.trim());
    const qParam = params.find((p) => p.startsWith("q="));
    const q = qParam ? Number(qParam.slice(2)) : 1;
    return { range, q: Number.isFinite(q) ? q : 0, order };
  });
  const specificity = (range: string) => (range === "*/*" ? 0 : range.endsWith("/*") ? 1 : 2);
  let best: { output: Output; q: number } | null = null;
  for (const output of OUTPUTS) {
    // The most specific matching range decides this type's q
    const match = ranges
      .filter(({ range }) => range === output.type || range === "*/*" || (range.endsWith("/*") && output.type.startsWith(range.slice(0, -1))))
      .sort((a, b) => specificity(b.range) - specificity(a.range))[0];
    if (match && match.q > 0 && (!best || match.q > best.q)) best = { output, q: match.q };
  }
  return best?.output ?? null;
}

/* ------------------------------------------------------------------ */
/* Admin                                                               */
/* ------------------------------------------------------------------ */

async function admin(request: Request, env: Env, store: DurableObjectStub<ProfileStore>, path: string, url: URL): Promise<Response> {
  if (!env.ADMIN_TOKEN) return text("Admin is disabled: set the ADMIN_TOKEN secret.", 503);
  if (!(await authorized(request, env.ADMIN_TOKEN))) {
    return text("Unauthorized", 401, { "WWW-Authenticate": 'Bearer realm="my-semantic-profile"' });
  }

  if (path === "/admin/import" && request.method === "POST") {
    const source = url.searchParams.get("url");
    let body: string;
    let contentType: string | null;
    if (source) {
      const res = await fetch(source, {
        headers: { Accept: Object.keys(INPUT_FORMATS).join(", ") },
      });
      if (!res.ok) return text(`Fetching ${source} failed: ${res.status} ${res.statusText}`, 502);
      body = await res.text();
      contentType = res.headers.get("Content-Type");
    } else {
      body = await request.text();
      contentType = request.headers.get("Content-Type");
    }

    const format = detectFormat(url.searchParams.get("format"), contentType, source ?? undefined);
    if (!format) {
      return text(`Unknown RDF format (Content-Type: ${contentType}). Use ?format= with one of: ${Object.keys(INPUT_FORMATS).join(", ")}`, 415);
    }
    const base = url.searchParams.get("base") || source || env.DOCUMENT_URI || url.origin + "/";
    const quads = await parseRdf(body, format, base);
    const rows = quads.map(toStored);
    const replace = ["1", "true", "yes"].includes(url.searchParams.get("replace") ?? "");
    const result = await store.importQuads(rows, { source: source ?? "upload", base, format }, replace);
    return json({ ...result, format, base, replaced: replace });
  }

  if (path === "/admin/imports" && request.method === "GET") return json(await store.listImports());

  if (path === "/admin/quads" && request.method === "DELETE") return json(await store.clear());

  return text("Not found", 404);
}

async function authorized(request: Request, token: string): Promise<boolean> {
  const header = request.headers.get("Authorization") ?? "";
  const given = header.startsWith("Bearer ") ? header.slice(7) : "";
  const enc = new TextEncoder();
  // Hash both sides so the comparison is constant-time and length-independent
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(token)),
  ]);
  return crypto.subtle.timingSafeEqual(a, b) && given.length > 0;
}

const text = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body + "\n", { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } });

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data, null, 2) + "\n", {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
