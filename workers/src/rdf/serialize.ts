import { Writer } from "n3";
import { NS, compactIri, fromStored, usedPrefixes, type StoredQuad } from "./terms";

export function toTurtle(rows: StoredQuad[]): Promise<string> {
  return writeWithN3(rows, "text/turtle", usedPrefixes(rows));
}

export function toNTriples(rows: StoredQuad[]): Promise<string> {
  return writeWithN3(rows, "application/n-triples", {});
}

function writeWithN3(rows: StoredQuad[], format: string, prefixes: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const writer = new Writer({ format, prefixes });
    writer.addQuads(rows.map(fromStored));
    writer.end((err, result) => (err ? reject(err) : resolve(result ?? "")));
  });
}

/* ------------------------------------------------------------------ */
/* RDF/XML                                                             */
/* ------------------------------------------------------------------ */

const xmlEscape = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** RDF/XML node IDs must be XML NCNames. */
const nodeId = (label: string) => {
  const safe = label.replace(/[^\w.-]/g, "_");
  return /^[A-Za-z_]/.test(safe) ? safe : `b${safe}`;
};

/**
 * Plain "striped" RDF/XML: one rdf:Description per subject. Predicates in a
 * namespace we don't know get generated ns0, ns1… prefixes.
 */
export function toRdfXml(rows: StoredQuad[]): string {
  const namespaces = new Map<string, string>(); // ns -> prefix
  for (const [prefix, ns] of Object.entries(NS)) namespaces.set(ns, prefix);
  const declared = new Set<string>(["rdf"]);
  let generated = 0;

  const qname = (iri: string): string => {
    const m = iri.match(/^(.*?)([A-Za-z_][\w.-]*)$/);
    if (!m || m[2].endsWith(".") || !m[1]) {
      throw new Error(`Cannot write predicate as RDF/XML element: ${iri}`);
    }
    const [, ns, local] = m;
    let prefix = namespaces.get(ns);
    if (!prefix) {
      prefix = `ns${generated++}`;
      namespaces.set(ns, prefix);
    }
    declared.add(prefix);
    return `${prefix}:${local}`;
  };

  const bySubject = new Map<string, StoredQuad[]>();
  for (const r of rows) {
    const key = `${r.sType}\u0000${r.s}`;
    let list = bySubject.get(key);
    if (!list) bySubject.set(key, (list = []));
    list.push(r);
  }

  const body: string[] = [];
  for (const list of bySubject.values()) {
    const { s, sType } = list[0];
    const subjectAttr = sType === "iri" ? `rdf:about="${xmlEscape(s)}"` : `rdf:nodeID="${nodeId(s)}"`;
    body.push(`  <rdf:Description ${subjectAttr}>`);
    for (const r of list) {
      const el = qname(r.p);
      if (r.oType === "iri") body.push(`    <${el} rdf:resource="${xmlEscape(r.o)}"/>`);
      else if (r.oType === "bnode") body.push(`    <${el} rdf:nodeID="${nodeId(r.o)}"/>`);
      else {
        const attr = r.lang
          ? ` xml:lang="${xmlEscape(r.lang)}"`
          : r.dt
            ? ` rdf:datatype="${xmlEscape(r.dt)}"`
            : "";
        body.push(`    <${el}${attr}>${xmlEscape(r.o)}</${el}>`);
      }
    }
    body.push("  </rdf:Description>");
  }

  const xmlns = [...namespaces.entries()]
    .filter(([, prefix]) => declared.has(prefix))
    .map(([ns, prefix]) => `\n    xmlns:${prefix}="${xmlEscape(ns)}"`)
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<rdf:RDF${xmlns}>\n${body.join("\n")}\n</rdf:RDF>\n`;
}

/* ------------------------------------------------------------------ */
/* JSON-LD                                                             */
/* ------------------------------------------------------------------ */

type JsonLdValue = { "@id": string } | { "@value": string; "@language"?: string; "@type"?: string };
type JsonLdNode = { "@id": string; "@type"?: string[] } & Record<string, unknown>;

/**
 * Flattened JSON-LD (an @graph of node objects) with a prefix-only context,
 * so it reads like the Turtle and still expands to exactly the same triples.
 */
export function toJsonLd(rows: StoredQuad[]): string {
  const id = (value: string, type: "iri" | "bnode") => (type === "bnode" ? `_:${value}` : compactIri(value));
  const nodes = new Map<string, JsonLdNode>();

  for (const r of rows) {
    const key = id(r.s, r.sType);
    let node = nodes.get(key);
    if (!node) nodes.set(key, (node = { "@id": key }));

    if (r.p === NS.rdf + "type" && r.oType === "iri") {
      (node["@type"] ??= []).push(compactIri(r.o));
      continue;
    }

    let value: JsonLdValue;
    if (r.oType === "literal") {
      value = { "@value": r.o };
      if (r.lang) value["@language"] = r.lang;
      else if (r.dt) value["@type"] = compactIri(r.dt);
    } else {
      value = { "@id": id(r.o, r.oType) };
    }
    const prop = compactIri(r.p);
    const values = (node[prop] as JsonLdValue[] | undefined) ?? [];
    values.push(value);
    node[prop] = values;
  }

  const doc = { "@context": usedPrefixes(rows), "@graph": [...nodes.values()] };
  return JSON.stringify(doc, null, 2) + "\n";
}
