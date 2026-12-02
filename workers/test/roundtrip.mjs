// End-to-end check against a running Worker (default: `npm run dev` on :8787).
//
//   ADMIN_TOKEN=change-me BASE_URL=http://localhost:8787 npm test
//
// Imports the fixture, then checks that every output format parses back to
// exactly the same set of triples, and that the HTML carries the expected
// RDFa / microformats markup.
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { Parser } from "n3";
import { RdfXmlParser } from "rdfxml-streaming-parser";
import jsonld from "jsonld";
import { RdfaParser } from "rdfa-streaming-parser";
import { mf2 } from "microformats-parser";

const BASE = process.env.BASE_URL ?? "http://localhost:8787";
const TOKEN = process.env.ADMIN_TOKEN ?? "change-me";
const auth = { Authorization: `Bearer ${TOKEN}` };
const fixture = await readFile(new URL("./fixtures/sample-foaf.rdf", import.meta.url), "utf8");

let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`ok   ${name}`);
  } catch (err) {
    failures++;
    console.log(`FAIL ${name}\n     ${err.message.split("\n").join("\n     ")}`);
  }
}

// Canonical form of a triple set, with blank nodes reduced to a marker so
// different labels in different serializations still compare equal.
const canon = (quads) =>
  quads
    .map((q) =>
      [q.subject, q.predicate, q.object]
        .map((t) =>
          t.termType === "BlankNode"
            ? "_"
            : t.termType === "Literal"
              ? JSON.stringify(t.value) + "@" + (t.language || "") + "^" + (t.language ? "" : t.datatype.value)
              : `<${t.value}>`,
        )
        .join(" "),
    )
    .sort();

const parseRdfXml = (text, baseIRI) =>
  new Promise((resolve, reject) => {
    const out = [];
    const p = new RdfXmlParser({ baseIRI });
    p.on("data", (q) => out.push(q)).on("error", reject).on("end", () => resolve(out));
    p.write(text);
    p.end();
  });

const get = async (path, accept) => {
  const res = await fetch(BASE + path, accept ? { headers: { Accept: accept } } : {});
  return { res, body: await res.text() };
};

// --- auth ---------------------------------------------------------------
await check("admin rejects a missing or wrong token", async () => {
  assert.equal((await fetch(`${BASE}/admin/imports`)).status, 401);
  assert.equal((await fetch(`${BASE}/admin/imports`, { headers: { Authorization: "Bearer nope" } })).status, 401);
});

// --- import -------------------------------------------------------------
const docUri = "https://www.sergeychernyshev.com/sergey.rdf";
const expected = canon(await parseRdfXml(fixture, docUri));

await check("import RDF/XML (replace)", async () => {
  const res = await fetch(`${BASE}/admin/import?replace=1&base=${encodeURIComponent(docUri)}`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/rdf+xml" },
    body: fixture,
  });
  const out = await res.json();
  assert.equal(res.status, 200, JSON.stringify(out));
  assert.equal(out.total, expected.length, "stored count should match parsed count");
});

// --- every output parses back to the same triples ------------------------
await check("Turtle round-trips", async () => {
  const { res, body } = await get("/profile.ttl");
  assert.match(res.headers.get("content-type"), /^text\/turtle/);
  assert.match(body, /@prefix foaf: <http:\/\/xmlns.com\/foaf\/0.1\/>/);
  assert.deepEqual(canon(new Parser().parse(body)), expected);
});

await check("N-Triples round-trips", async () => {
  const { body } = await get("/profile.nt");
  assert.deepEqual(canon(new Parser({ format: "N-Triples" }).parse(body)), expected);
});

await check("RDF/XML round-trips (and the legacy /sergey.rdf path serves it)", async () => {
  const a = await get("/profile.rdf");
  const b = await get("/sergey.rdf");
  assert.equal(a.body, b.body);
  assert.match(a.res.headers.get("content-type"), /^application\/rdf\+xml/);
  assert.deepEqual(canon(await parseRdfXml(a.body, BASE + "/")), expected);
});

await check("JSON-LD round-trips (via jsonld.js toRDF)", async () => {
  const { body } = await get("/profile.jsonld");
  const nquads = await jsonld.toRDF(JSON.parse(body), { format: "application/n-quads" });
  assert.deepEqual(canon(new Parser({ format: "N-Quads" }).parse(nquads)), expected);
});

// --- content negotiation -------------------------------------------------
await check("conneg picks the right format and sets Vary", async () => {
  const cases = [
    ["text/turtle", "text/turtle"],
    ["application/ld+json", "application/ld+json"],
    ["application/rdf+xml;q=0.9, text/turtle;q=0.5", "application/rdf+xml"],
    ["text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "text/html"],
    ["*/*", "text/html"],
    [undefined, "text/html"],
  ];
  for (const [accept, type] of cases) {
    const { res } = await get("/", accept);
    assert.ok(res.headers.get("content-type").startsWith(type), `Accept ${accept} -> ${res.headers.get("content-type")}`);
    assert.equal(res.headers.get("vary"), "Accept");
  }
  assert.equal((await get("/", "image/png")).res.status, 406);
});

// --- HTML ---------------------------------------------------------------
await check("HTML has h-card, rel=me and RDFa for the person", async () => {
  const { body } = await get("/profile.html");
  assert.match(body, /<article class="h-card" about="https:\/\/www\.sergeychernyshev\.com\/sergey" typeof="foaf:Person">/);
  assert.match(body, /<span class="p-name" property="foaf:name" lang="en">Sergey Chernyshev<\/span>/);
  assert.match(body, /lang="ru">Сергей Чернышев</);
  assert.match(body, /rel="me foaf:accountProfilePage" href="https:\/\/bsky\.app\/profile\/sergeyche\.dev"/);
  assert.match(body, /<a class="u-url" rel="me" href="https:\/\/www\.sergeychernyshev\.com\/">/);
  assert.match(body, /rel="foaf:knows" resource="http:\/\/danbri\.org\/foaf\.rdf#danbri" typeof="foaf:Person"/);
  assert.match(body, /class="p-latitude" property="geo:lat" lang="" datatype="xsd:decimal">40\.7128</);
  assert.match(body, /<link rel="alternate" type="text\/turtle" href="\/profile\.ttl"/);
});

await check("RDFa in the HTML yields only triples that are in the store", async () => {
  const { body } = await get("/profile.html");
  const rdfa = await new Promise((resolve, reject) => {
    const out = [];
    const p = new RdfaParser({ baseIRI: `${BASE}/profile.html`, contentType: "text/html" });
    p.on("data", (q) => out.push(q)).on("error", reject).on("end", () => resolve(out));
    p.write(body);
    p.end();
  });
  const fromPage = canon(rdfa);
  const missing = fromPage.filter((t) => !expected.includes(t));
  assert.deepEqual(missing, [], "RDFa produced triples that are not in the store");
  // Everything about the person (and what the page describes) should be there
  assert.ok(fromPage.length >= 30, `only ${fromPage.length} triples extracted`);
});

await check("microformats: h-card with name, photo, geo, rel=me and nested contacts", async () => {
  const { body } = await get("/profile.html");
  const mf = mf2(body, { baseUrl: `${BASE}/profile.html` });
  const card = mf.items.find((i) => i.type.includes("h-card"));
  assert.deepEqual(card.properties.name, ["Sergey Chernyshev"]);
  assert.equal(card.properties.photo.length, 1);
  assert.deepEqual(card.properties.geo[0].properties.latitude, ["40.7128"]);
  assert.deepEqual(
    card.children.map((c) => c.properties.name[0]),
    ["Dan Brickley", "Yaron Koren"],
  );
  assert.ok(mf.rels.me.includes("https://bsky.app/profile/sergeyche.dev"));
  assert.ok(mf.rels.me.includes("https://github.com/sergeychernyshev"));
});

// --- blank-node scoping ---------------------------------------------------
await check("a second import does not merge blank nodes with the first", async () => {
  const ttl = `_:shared <http://www.w3.org/2000/01/rdf-schema#label> "second import's blank node" .`;
  const res = await fetch(`${BASE}/admin/import`, {
    method: "POST",
    headers: { ...auth, "Content-Type": "text/turtle" },
    body: ttl,
  });
  const out = await res.json();
  assert.equal(out.added, 1);
  const quads = new Parser().parse((await get("/profile.ttl")).body);
  const labels = quads.filter((q) => q.object.value.endsWith("blank node"));
  assert.equal(labels.length, 2);
  assert.notEqual(labels[0].subject.value, labels[1].subject.value);
});

await check("import history is recorded", async () => {
  const res = await fetch(`${BASE}/admin/imports`, { headers: auth });
  const list = await res.json();
  assert.ok(list.length >= 2);
  assert.equal(list[0].format, "text/turtle");
});

console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
