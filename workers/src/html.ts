import { NS, compactIri, usedPrefixes, type StoredQuad } from "./rdf/terms";

/*
 * Server-rendered profile page. The same markup carries:
 *  - RDFa 1.1 (so the page itself is a valid RDF source, as in the PHP version)
 *  - microformats2 h-card, plus rel="me" on links that point to the person's own pages
 * Everything the page doesn't show as a "profile" field is still listed under
 * "Other statements", so nothing in the store is hidden.
 */

type Ref = { value: string; type: "iri" | "bnode" };

const FOAF = (l: string) => NS.foaf + l;
const RDF_TYPE = NS.rdf + "type";
const PERSON_TYPE = FOAF("Person");
const DOC_TYPE = FOAF("PersonalProfileDocument");
const TITLE_PREDICATES = [NS.dc + "title", NS.dcterms + "title", NS.rdfs + "label", FOAF("name")];

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** Value for RDFa @resource / @about: an IRI, or a _: blank-node CURIE. */
const rdfaRef = (r: Ref) => esc(r.type === "bnode" ? `_:${r.value}` : r.value);

/** Value for RDFa @property / @rel / @typeof: a CURIE when a prefix fits. */
const term = (iri: string) => esc(compactIri(iri));

const isHttp = (iri: string) => /^https?:\/\//i.test(iri);

class Graph {
  private bySubject = new Map<string, StoredQuad[]>();
  constructor(readonly rows: StoredQuad[]) {
    for (const r of rows) {
      const k = Graph.key({ value: r.s, type: r.sType });
      const list = this.bySubject.get(k);
      if (list) list.push(r);
      else this.bySubject.set(k, [r]);
    }
  }
  static key(r: Ref) {
    return `${r.type}|${r.value}`;
  }
  out(s: Ref, p?: string): StoredQuad[] {
    const list = this.bySubject.get(Graph.key(s)) ?? [];
    return p ? list.filter((r) => r.p === p) : list;
  }
  objects(s: Ref, p: string): Ref[] {
    return this.out(s, p)
      .filter((r) => r.oType !== "literal")
      .map((r) => ({ value: r.o, type: r.oType as Ref["type"] }));
  }
  literals(s: Ref, p: string): StoredQuad[] {
    return this.out(s, p).filter((r) => r.oType === "literal");
  }
  subjectsOfType(type: string): Ref[] {
    return this.rows
      .filter((r) => r.p === RDF_TYPE && r.o === type)
      .map((r) => ({ value: r.s, type: r.sType }));
  }
}

/** Prefer the page language, then untagged, then whatever is there. */
function pick(literals: StoredQuad[], lang: string): StoredQuad | undefined {
  return (
    literals.find((l) => l.lang.toLowerCase() === lang) ??
    literals.find((l) => l.lang.toLowerCase().startsWith(lang + "-")) ??
    literals.find((l) => !l.lang) ??
    literals[0]
  );
}

function titleOf(g: Graph, r: Ref, lang: string): StoredQuad | undefined {
  for (const p of TITLE_PREDICATES) {
    const l = pick(g.literals(r, p), lang);
    if (l) return l;
  }
  return undefined;
}

/** A literal as an RDFa @property span that keeps its language/datatype exactly. */
function literalSpan(l: StoredQuad, extraClass = ""): string {
  const cls = extraClass ? ` class="${extraClass}"` : "";
  // Untagged literals must not inherit the page's lang: lang="" for HTML,
  // plus an explicit xsd:string datatype so RDFa yields a plain literal.
  const lang = ` lang="${esc(l.lang)}"`;
  const dt = l.dt ? ` datatype="${term(l.dt)}"` : l.lang ? "" : ` datatype="xsd:string"`;
  return `<span${cls} property="${term(l.p)}"${lang}${dt}>${esc(l.o)}</span>`;
}

/** Visible text for a resource: its title in the page language, or a shortened IRI. */
function titleSpan(g: Graph, r: Ref, lang: string): string {
  const t = titleOf(g, r, lang);
  if (t) return literalSpan(t);
  if (r.type === "bnode") return "(unnamed)";
  return esc(r.value.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, ""));
}

export function findPerson(rows: StoredQuad[], personUri?: string): Ref | undefined {
  if (personUri) return { value: personUri, type: "iri" };
  const g = new Graph(rows);
  for (const doc of g.subjectsOfType(DOC_TYPE)) {
    const topic = g.objects(doc, FOAF("primaryTopic"))[0];
    if (topic) return topic;
  }
  return g.subjectsOfType(PERSON_TYPE)[0];
}

export interface PageOptions {
  personUri?: string;
  lang?: string;
  /** Links to the same data in other formats, for <link rel="alternate">. */
  alternates: { type: string; href: string; label: string }[];
}

export function renderProfilePage(rows: StoredQuad[], opts: PageOptions): string {
  const lang = (opts.lang ?? "en").toLowerCase();
  const g = new Graph(rows);
  const person = findPerson(rows, opts.personUri);
  const handled = new Set<string>();
  const use = (p: string) => (handled.add(p), p);

  const prefixes = Object.entries({ ...usedPrefixes(rows), xsd: NS.xsd })
    .map(([p, ns]) => `${p}: ${ns}`)
    .join(" ");

  let name = "Semantic Profile";
  let article = `<p>No profile data yet. Import some with <code>POST /admin/import</code>.</p>`;

  if (person) {
    const names = g.literals(person, use(FOAF("name")));
    const primary = pick(names, lang);
    if (primary) name = primary.o;
    const types = g.objects(person, use(RDF_TYPE)).map((t) => compactIri(t.value));

    const sections: string[] = [];

    // Names
    const otherNames = names.filter((n) => n !== primary);
    const heading = primary ? literalSpan(primary, "p-name") : `<span class="p-name">${esc(person.value)}</span>`;
    const aka = otherNames.length
      ? `<p class="aka">Also known as ${otherNames.map((n) => literalSpan(n, "p-nickname")).join(", ")}</p>`
      : "";

    // Pictures
    const images = [...g.objects(person, use(FOAF("img"))), ...g.objects(person, use(FOAF("depiction")))];
    if (images.length) {
      const items = images.map((img, i) => {
        const p = g.out(person, FOAF("img")).some((r) => r.o === img.value) ? FOAF("img") : FOAF("depiction");
        const thumb = g.objects(img, FOAF("thumbnail"))[0];
        const title = titleOf(g, img, lang);
        const src = esc((thumb ?? img).value);
        const thumbRel = thumb ? ` rel="foaf:thumbnail"` : "";
        return `<li rel="${term(p)}" resource="${rdfaRef(img)}"><a${i === 0 ? ' class="u-photo"' : ""} href="${esc(img.value)}"><img${thumbRel} src="${src}" alt="${esc(title?.o ?? "")}" loading="lazy"></a>${title ? `<br>${literalSpan(title)}` : ""}</li>`;
      });
      sections.push(`<section><h2>Pictures</h2><ul class="pictures">${items.join("")}</ul></section>`);
    }

    // Links (own pages get rel="me")
    const linkRows: string[] = [];
    const linkGroup = (p: string, label: string, me: boolean, cls = "") => {
      for (const o of g.objects(person, use(p))) {
        if (o.type !== "iri") continue;
        // "me" is not an RDFa term, so RDFa processors ignore it; microformats parsers pick it up
        const rel = me ? ` rel="me"` : "";
        const c = cls ? ` class="${cls}"` : "";
        linkRows.push(
          `<li rel="${term(p)}" resource="${rdfaRef(o)}">${label}: <a${c}${rel} href="${esc(o.value)}">${titleSpan(g, o, lang)}</a></li>`,
        );
      }
    };
    linkGroup(FOAF("homepage"), "Home page", true, "u-url");
    linkGroup(FOAF("weblog"), "Weblog", true, "u-url");
    linkGroup(FOAF("workplaceHomepage"), "Workplace", false);
    linkGroup(FOAF("schoolHomepage"), "School", false);
    linkGroup(NS.owl + "sameAs", "Same as", false);
    linkGroup(NS.rdfs + "seeAlso", "See also", false);
    if (linkRows.length) sections.push(`<section><h2>Links</h2><ul>${linkRows.join("")}</ul></section>`);

    // Online accounts (foaf:account, and the older foaf:holdsAccount)
    const accountRows: string[] = [];
    for (const p of [FOAF("account"), FOAF("holdsAccount")]) {
      for (const acct of g.objects(person, use(p))) {
        const accountName = pick(g.literals(acct, FOAF("accountName")), lang);
        const service = g.objects(acct, FOAF("accountServiceHomepage"))[0];
        const page = g.objects(acct, FOAF("accountProfilePage"))[0];
        const title = titleOf(g, acct, lang);
        const parts = [
          title ? `<strong>${literalSpan(title)}</strong>` : "",
          accountName ? literalSpan(accountName) : "",
          service ? `on <a rel="foaf:accountServiceHomepage" href="${esc(service.value)}">${esc(service.value.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, ""))}</a>` : "",
          page ? `(<a class="u-url" rel="me foaf:accountProfilePage" href="${esc(page.value)}">profile</a>)` : "",
        ].filter(Boolean);
        if (parts.length) {
          accountRows.push(`<li rel="${term(p)}" resource="${rdfaRef(acct)}">${parts.join(" ")}</li>`);
        }
      }
    }
    if (accountRows.length) sections.push(`<section><h2>Accounts</h2><ul>${accountRows.join("")}</ul></section>`);

    // Locations
    const places = g.objects(person, use(FOAF("based_near")));
    const placeRows = places.map((place) => {
      const lat = pick(g.literals(place, NS.geo + "lat"), lang);
      const long = pick(g.literals(place, NS.geo + "long"), lang);
      const title = titleOf(g, place, lang);
      const coords =
        lat && long
          ? `<span class="p-geo h-geo">${literalSpan(lat, "p-latitude")}, ${literalSpan(long, "p-longitude")}</span> <a href="https://www.openstreetmap.org/?mlat=${encodeURIComponent(lat.o)}&amp;mlon=${encodeURIComponent(long.o)}#map=11/${encodeURIComponent(lat.o)}/${encodeURIComponent(long.o)}">map</a>`
          : "";
      const label = title ? literalSpan(title) : place.type === "iri" ? `<a href="${esc(place.value)}">${titleSpan(g, place, lang)}</a>` : "";
      return `<li rel="foaf:based_near" resource="${rdfaRef(place)}">${[label, coords].filter(Boolean).join(" ")}</li>`;
    });
    if (placeRows.length) sections.push(`<section><h2>Based near</h2><ul>${placeRows.join("")}</ul></section>`);

    // Interests
    const interests = g.objects(person, use(FOAF("interest")));
    if (interests.length) {
      const items = interests.map(
        (i) => `<li rel="foaf:interest" resource="${rdfaRef(i)}">${i.type === "iri" ? `<a href="${esc(i.value)}">${titleSpan(g, i, lang)}</a>` : titleSpan(g, i, lang)}</li>`,
      );
      sections.push(`<section><h2>Interests</h2><ul>${items.join("")}</ul></section>`);
    }

    // People
    const people = g.objects(person, use(FOAF("knows")));
    if (people.length) {
      const items = people.map((friend) => {
        const friendNames = g.literals(friend, FOAF("name"));
        const fname = pick(friendNames, lang);
        const others = friendNames.filter((n) => n !== fname);
        const homepage = g.objects(friend, FOAF("homepage"))[0];
        const seeAlso = g.objects(friend, NS.rdfs + "seeAlso")[0];
        const friendTypes = g.objects(friend, RDF_TYPE).map((t) => compactIri(t.value));
        const typeof_ = friendTypes.length ? ` typeof="${esc(friendTypes.join(" "))}"` : "";
        const label = fname
          ? literalSpan(fname, "p-name")
          : `<span class="p-name">${esc(friend.type === "iri" ? friend.value : "(unnamed)")}</span>`;
        const parts = [
          label,
          others.length ? `(${others.map((n) => literalSpan(n)).join(", ")})` : "",
          homepage ? `<a class="u-url" rel="foaf:homepage" href="${esc(homepage.value)}">home page</a>` : "",
          seeAlso ? `<a rel="rdfs:seeAlso" href="${esc(seeAlso.value)}">FOAF</a>` : "",
          friend.type === "iri" && isHttp(friend.value) ? `<a class="u-uid" href="${esc(friend.value)}">WebID</a>` : "",
        ].filter(Boolean);
        return `<li class="h-card" rel="foaf:knows" resource="${rdfaRef(friend)}"${typeof_}>${parts.join(" ")}</li>`;
      });
      sections.push(`<section><h2>People I know</h2><ul>${items.join("")}</ul></section>`);
    }

    // Hidden machine-only values
    const hidden = g
      .literals(person, use(FOAF("mbox_sha1sum")))
      .map((l) => `<meta property="foaf:mbox_sha1sum" datatype="xsd:string" content="${esc(l.o)}">`)
      .join("");

    // Anything else about the person
    const rest = g.out(person).filter((r) => !handled.has(r.p));
    if (rest.length) {
      const items = rest.map((r) => {
        const obj =
          r.oType === "literal"
            ? literalSpan(r)
            : r.oType === "iri" && isHttp(r.o)
              ? `<a rel="${term(r.p)}" href="${esc(r.o)}">${esc(compactIri(r.o))}</a>`
              : `<span rel="${term(r.p)}" resource="${rdfaRef({ value: r.o, type: r.oType as Ref["type"] })}">${esc(r.oType === "bnode" ? "_:" + r.o : compactIri(r.o))}</span>`;
        return `<li><code>${esc(compactIri(r.p))}</code> ${obj}</li>`;
      });
      sections.push(`<section><h2>Other statements</h2><ul>${items.join("")}</ul></section>`);
    }

    const typeAttr = types.length ? ` typeof="${esc(types.join(" "))}"` : "";
    const webId = person.type === "iri" ? `<p class="webid">WebID: <a class="u-uid" href="${esc(person.value)}">${esc(person.value)}</a></p>` : "";
    article = `<article class="h-card" about="${rdfaRef(person)}"${typeAttr}>
<header><h1>${heading}</h1>${aka}${webId}</header>
${hidden}
${sections.join("\n")}
</article>`;
  }

  const raw = rows
    .map((r) => {
      const s = r.sType === "bnode" ? `_:${r.s}` : compactIri(r.s);
      const o =
        r.oType === "literal"
          ? `"${r.o}"${r.lang ? "@" + r.lang : r.dt ? "^^" + compactIri(r.dt) : ""}`
          : r.oType === "bnode"
            ? `_:${r.o}`
            : compactIri(r.o);
      return `<tr><td>${esc(s)}</td><td>${esc(compactIri(r.p))}</td><td>${esc(o)}</td></tr>`;
    })
    .join("");

  const alternates = opts.alternates
    .map((a) => `<link rel="alternate" type="${esc(a.type)}" href="${esc(a.href)}" title="${esc(a.label)}">`)
    .join("\n");
  const formatLinks = opts.alternates.map((a) => `<a href="${esc(a.href)}">${esc(a.label)}</a>`).join(" · ");

  return `<!doctype html>
<html lang="${esc(lang)}" prefix="${esc(prefixes)}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(name)}</title>
${alternates}
<style>
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; line-height: 1.5; }
  body { max-width: 46rem; margin: 2rem auto; padding: 0 1rem; }
  h1 { margin-bottom: 0; }
  .aka, .webid { margin: .25rem 0; color: GrayText; }
  .webid { font-size: .875rem; word-break: break-all; }
  section { margin-top: 1.5rem; }
  h2 { font-size: 1.1rem; border-bottom: 1px solid color-mix(in srgb, currentColor 20%, transparent); }
  ul { padding-left: 1.25rem; }
  .pictures { list-style: none; padding: 0; display: flex; flex-wrap: wrap; gap: 1rem; }
  .pictures img { max-width: 10rem; height: auto; border-radius: .25rem; }
  details { margin-top: 2rem; }
  table { border-collapse: collapse; font-size: .8rem; width: 100%; }
  td { border-top: 1px solid color-mix(in srgb, currentColor 15%, transparent); padding: .25rem; vertical-align: top; word-break: break-all; }
  footer { margin-top: 2rem; font-size: .875rem; color: GrayText; }
</style>
</head>
<body>
<main>
${article}
<details>
<summary>All ${rows.length} statements</summary>
<table>${raw}</table>
</details>
</main>
<footer>This page is also available as ${formatLinks}.</footer>
</body>
</html>
`;
}
