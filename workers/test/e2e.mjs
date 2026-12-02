// End-to-end checks against the example Worker (`npm run dev`, port 8787).
//
//   BASE_URL=http://localhost:8787 npm run test:e2e
//   EXPECT_SOURCE=r2 …   when the Worker runs with PROFILE_SOURCE=r2
//
// Every output format must parse back to exactly the triples of the source
// file, and the HTML must carry correct RDFa and microformats.
import { readFile } from "node:fs/promises";
import assert from "node:assert/strict";
import { Parser } from "n3";
import { RdfXmlParser } from "rdfxml-streaming-parser";
import { RdfaParser } from "rdfa-streaming-parser";
import { mf2 } from "microformats-parser";
import jsonld from "jsonld";

const BASE = process.env.BASE_URL ?? "http://localhost:8787";
const source = await readFile(new URL("../example/public/data/sergey.rdf", import.meta.url), "utf8");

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

// Canonical triple strings; blank nodes reduced to "_" so labels don't matter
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

const streamParse = (parser, text) =>
  new Promise((resolve, reject) => {
    const out = [];
    parser.on("data", (q) => out.push(q)).on("error", reject).on("end", () => resolve(out));
    parser.write(text);
    parser.end();
  });

const get = async (path, headers = {}) => {
  const res = await fetch(BASE + path, { headers });
  return { res, body: await res.text() };
};

const expected = canon(await streamParse(new RdfXmlParser({ baseIRI: "https://www.sergeychernyshev.com/sergey.rdf" }), source));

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

await check("RDF/XML round-trips, and the legacy /sergey.rdf alias serves it", async () => {
  const a = await get("/profile.rdf");
  const b = await get("/sergey.rdf");
  assert.equal(a.body, b.body);
  assert.match(a.res.headers.get("content-type"), /^application\/rdf\+xml/);
  assert.deepEqual(canon(await streamParse(new RdfXmlParser({ baseIRI: BASE + "/" }), a.body)), expected);
});

await check("JSON-LD round-trips (via jsonld.js toRDF)", async () => {
  const { body } = await get("/profile.jsonld");
  const nquads = await jsonld.toRDF(JSON.parse(body), { format: "application/n-quads" });
  assert.deepEqual(canon(new Parser({ format: "N-Quads" }).parse(nquads)), expected);
});

await check("content negotiation on / and /profile", async () => {
  const cases = [
    ["text/turtle", "text/turtle"],
    ["application/ld+json", "application/ld+json"],
    ["application/rdf+xml;q=0.9, text/turtle;q=0.5", "application/rdf+xml"],
    ["text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8", "text/html"],
    ["*/*", "text/html"],
    [undefined, "text/html"],
  ];
  for (const path of ["/", "/profile"]) {
    for (const [accept, type] of cases) {
      const { res } = await get(path, accept ? { Accept: accept } : {});
      assert.ok(res.headers.get("content-type").startsWith(type), `${path} Accept ${accept} -> ${res.headers.get("content-type")}`);
      assert.equal(res.headers.get("vary"), "Accept");
    }
  }
  assert.equal((await get("/", { Accept: "image/png" })).res.status, 406);
});

await check("ETag + If-None-Match gives 304; HEAD has no body", async () => {
  const { res } = await get("/profile.ttl");
  const etag = res.headers.get("etag");
  assert.ok(etag, "ETag header missing");
  assert.equal((await get("/profile.ttl", { "If-None-Match": etag })).res.status, 304);
  // Different representations get different ETags
  assert.notEqual((await get("/profile.html")).res.headers.get("etag"), etag);
  const head = await fetch(BASE + "/profile.ttl", { method: "HEAD" });
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
});

await check("unhandled paths fall through to static assets", async () => {
  if (process.env.EXPECT_SOURCE !== "r2") {
    const { res, body } = await get("/data/sergey.rdf");
    assert.equal(res.status, 200);
    assert.equal(body, source);
  }
  assert.equal((await get("/no-such-page")).res.status, 404);
  assert.equal((await fetch(BASE + "/profile", { method: "POST" })).status, 405);
});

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

await check("RDFa in the HTML yields only triples that are in the source", async () => {
  const { body } = await get("/profile.html");
  const fromPage = canon(await streamParse(new RdfaParser({ baseIRI: `${BASE}/profile.html`, contentType: "text/html" }), body));
  assert.deepEqual(fromPage.filter((t) => !expected.includes(t)), [], "RDFa produced triples that are not in the source");
  assert.ok(fromPage.length >= 30, `only ${fromPage.length} triples extracted`);
});

await check("microformats: h-card with name, photo, geo, rel=me and nested contacts", async () => {
  const { body } = await get("/profile.html");
  const mf = mf2(body, { baseUrl: `${BASE}/profile.html` });
  const card = mf.items.find((i) => i.type.includes("h-card"));
  assert.deepEqual(card.properties.name, ["Sergey Chernyshev"]);
  assert.equal(card.properties.photo.length, 1);
  assert.deepEqual(card.properties.geo[0].properties.latitude, ["40.7128"]);
  assert.deepEqual(card.children.map((c) => c.properties.name[0]), ["Dan Brickley", "Yaron Koren"]);
  assert.ok(mf.rels.me.includes("https://bsky.app/profile/sergeyche.dev"));
  assert.ok(mf.rels.me.includes("https://github.com/sergeychernyshev"));
});

console.log(failures ? `\n${failures} check(s) failed` : "\nall checks passed");
process.exit(failures ? 1 : 0);
