// Unit tests for the library in plain Node: parsing, sources and discovery.
// Builds src/ with esbuild, then serves fixtures from a local HTTP server.
//
//   npm run test:unit
import { build } from "esbuild";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";

const out = new URL("../.test-build/index.mjs", import.meta.url).pathname;
await build({ entryPoints: ["src/index.ts"], bundle: true, packages: "external", platform: "node", format: "esm", outfile: out, logLevel: "error" });
const lib = await import(out);
const { urlSource, textSource, loadProfile, findRdfAlternate, detectFormat, renderProfilePage, SourceError, toTurtle } = lib;

const fixture = await readFile(new URL("../example/public/data/sergey.rdf", import.meta.url), "utf8");
const DOC = "https://www.sergeychernyshev.com/sergey.rdf";
const PERSON = "https://www.sergeychernyshev.com/sergey";
const FOAF = "http://xmlns.com/foaf/0.1/";

// Parse the fixture once, render it as Turtle and as an HTML page with no RDF links
const { quads: fixtureQuads } = await loadProfile(textSource(fixture, "application/rdf+xml", { baseIRI: DOC }), { cacheTtl: 0 });
const turtle = await toTurtle(fixtureQuads);
const rdfaPage = renderProfilePage(fixtureQuads, { alternates: [] });

let hits = {};
const routes = {
  "/doc.ttl": [200, "text/turtle", turtle],
  "/doc.rdf": [200, "application/rdf+xml", fixture],
  "/rdfa-only.html": [200, "text/html; charset=utf-8", rdfaPage],
  "/with-alternate.html": [200, "text/html", `<!doctype html><html><head><title>x</title>
    <link rel="stylesheet" href="/s.css">
    <link rel="alternate" type="application/rdf+xml" href="/doc.rdf">
    <link rel="alternate" type="text/turtle" href="/doc.ttl">
    </head><body><p>Turtle should win over RDF/XML</p></body></html>`],
  "/old/foaf-meta.html": [200, "text/html", `<html><head>
    <link rel="meta" type="application/rdf+xml" title="FOAF" href="../doc.rdf" />
    </head><body></body></html>`],
  "/broken-alternate.html": [200, "text/html", rdfaPage.replace("<head>", `<head><link rel="alternate" type="text/turtle" href="/missing.ttl">`)],
  "/alternate-is-html.html": [200, "text/html", rdfaPage.replace("<head>", `<head><link rel="alternate" type="text/turtle" href="/lying.ttl">`)],
  "/lying.ttl": [200, "text/html", "<html><body>not turtle</body></html>"],
  "/big.ttl": [200, "text/turtle", "# " + "x".repeat(3 * 1024 * 1024)],
};
const server = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  hits[path] = (hits[path] ?? 0) + 1;
  // A WebID document that content-negotiates
  if (path === "/card") {
    const wantsTurtle = (req.headers.accept ?? "").startsWith("text/turtle");
    res.writeHead(200, { "Content-Type": wantsTurtle ? "text/turtle" : "text/html", ETag: '"v1"' });
    return res.end(wantsTurtle ? `<#me> a <${FOAF}Person>; <${FOAF}name> "Card Person"@en .` : "<html></html>");
  }
  const route = routes[path];
  if (!route) return res.writeHead(404).end("not found");
  res.writeHead(route[0], { "Content-Type": route[1] });
  res.end(route[2]);
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const BASE = `http://127.0.0.1:${server.address().port}`;

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL ${name}\n     ${String(err.message).split("\n").join("\n     ")}`);
  }
}

const load = (url, opts = {}) => loadProfile(urlSource(url, opts), { cacheTtl: 0 });
const triplesAbout = (quads, s) => quads.filter((q) => q.s === s);

await check("detectFormat: Content-Type, then extension, then XML fallback", () => {
  assert.equal(detectFormat(null, "text/turtle; charset=utf-8"), "text/turtle");
  assert.equal(detectFormat(null, "text/html"), "text/html");
  assert.equal(detectFormat(null, "text/plain", "https://x/a.ttl"), "text/turtle");
  assert.equal(detectFormat(null, "application/xml", "https://x/page.xhtml"), "application/xhtml+xml");
  assert.equal(detectFormat(null, "text/xml", "https://x/foaf"), "application/rdf+xml");
  assert.equal(detectFormat("rdfa", "text/turtle"), "text/html");
  assert.equal(detectFormat(null, "application/octet-stream", "https://x/foaf"), null);
});

await check("findRdfAlternate: prefers Turtle, honours <base>, ignores non-RDF links", () => {
  const html = `<head><base href="https://ex.org/people/"><link rel="alternate" type="application/rss+xml" href="/feed">
    <link rel="Alternate meta" type="application/rdf+xml" href="me.rdf"><link href='me.ttl' type='text/turtle' rel='alternate'></head>`;
  assert.equal(findRdfAlternate(html, "https://other.org/"), "https://ex.org/people/me.ttl");
  assert.equal(findRdfAlternate("<head><link rel=stylesheet href=a.css></head>", "https://x/"), undefined);
  // Links in <body> don't count
  assert.equal(findRdfAlternate(`<head></head><body><link rel="alternate" type="text/turtle" href="x.ttl"></body>`, "https://x/"), undefined);
});

await check("an RDF file URL is parsed directly", async () => {
  const p = await load(`${BASE}/doc.ttl`);
  assert.equal(p.quads.length, fixtureQuads.length);
});

await check("an HTML page with an RDF alternate loads the alternate (Turtle preferred)", async () => {
  hits = {};
  const p = await load(`${BASE}/with-alternate.html`);
  assert.equal(p.quads.length, fixtureQuads.length);
  assert.equal(hits["/doc.ttl"], 1);
  assert.equal(hits["/doc.rdf"], undefined);
});

await check("FOAF autodiscovery: rel=\"meta\" with a relative href", async () => {
  const p = await load(`${BASE}/old/foaf-meta.html`);
  assert.equal(p.quads.length, fixtureQuads.length);
});

await check("an HTML page without RDF links falls back to its RDFa", async () => {
  const p = await load(`${BASE}/rdfa-only.html`);
  const about = triplesAbout(p.quads, PERSON);
  const names = about.filter((q) => q.p === FOAF + "name").map((q) => `${q.o}@${q.lang}`).sort();
  assert.deepEqual(names, ["Sergey Chernyshev@en", "SergeyChe@en", "Сергей Чернышев@ru"]);
  assert.ok(about.some((q) => q.p === FOAF + "knows" && q.o === "http://danbri.org/foaf.rdf#danbri"));
  // Everything the page shows round-trips; accounts keep their plain literals
  assert.ok(p.quads.some((q) => q.p === FOAF + "accountName" && q.o === "sergeyche.dev" && q.lang === "" && q.dt === ""));
});

await check("our own rendered page is a faithful RDFa source (every triple about the person survives)", async () => {
  const p = await load(`${BASE}/rdfa-only.html`);
  const key = (q) => `${q.p} ${q.oType === "bnode" ? "_" : q.o} ${q.lang} ${q.dt}`;
  const want = triplesAbout(fixtureQuads, PERSON).map(key).sort();
  const got = triplesAbout(p.quads, PERSON).map(key).sort();
  assert.deepEqual(got, want);
});

await check("a missing alternate falls back to the page's RDFa", async () => {
  const p = await load(`${BASE}/broken-alternate.html`);
  assert.ok(triplesAbout(p.quads, PERSON).length > 5);
});

await check("an 'alternate' that is really HTML is not followed", async () => {
  const p = await load(`${BASE}/alternate-is-html.html`);
  assert.ok(triplesAbout(p.quads, PERSON).length > 5);
});

await check("followAlternates: false reads the page itself", async () => {
  hits = {};
  await load(`${BASE}/with-alternate.html`, { followAlternates: false });
  assert.equal(hits["/doc.ttl"], undefined);
});

await check("a WebID with a fragment fetches the document, conneg picks Turtle", async () => {
  const p = await load(`${BASE}/card#me`);
  assert.equal(p.etag, '"v1"');
  assert.ok(p.quads.some((q) => q.s === `${BASE}/card#me` && q.o === "Card Person"));
});

await check("size limit is enforced", async () => {
  await assert.rejects(load(`${BASE}/big.ttl`), (e) => e instanceof SourceError && e.status === 413);
});

await check("non-http URLs are refused", () => {
  assert.throws(() => urlSource("file:///etc/passwd"), (e) => e instanceof SourceError && e.status === 400);
});

await check("HTTP errors become SourceErrors", async () => {
  await assert.rejects(load(`${BASE}/nope.ttl`), (e) => e instanceof SourceError && e.status === 502);
});

server.close();
console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
