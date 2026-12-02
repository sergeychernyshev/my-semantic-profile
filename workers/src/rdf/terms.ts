import { DataFactory } from "n3";
import type { Quad, Quad_Object, Quad_Subject } from "n3";
import type * as RDF from "@rdfjs/types";

const { namedNode, blankNode, literal, quad } = DataFactory;

/** Well-known namespaces, used for prefixes in every serialization. */
export const NS = {
  rdf: "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
  rdfs: "http://www.w3.org/2000/01/rdf-schema#",
  owl: "http://www.w3.org/2002/07/owl#",
  xsd: "http://www.w3.org/2001/XMLSchema#",
  foaf: "http://xmlns.com/foaf/0.1/",
  dc: "http://purl.org/dc/elements/1.1/",
  dcterms: "http://purl.org/dc/terms/",
  geo: "http://www.w3.org/2003/01/geo/wgs84_pos#",
  bio: "http://purl.org/vocab/bio/0.1/",
  vcard: "http://www.w3.org/2001/vcard-rdf/3.0#",
  contact: "http://www.w3.org/2000/10/swap/pim/contact#",
  iana: "http://www.iana.org/assignments/relation/",
  awol: "http://bblfish.net/work/atom-owl/2006-06-06/#",
} as const;

export type Prefix = keyof typeof NS;

export const XSD_STRING = NS.xsd + "string";
export const RDF_LANG_STRING = NS.rdf + "langString";

/**
 * A quad as it is kept in Durable Object SQLite. Plain strings only, so it
 * also travels over Workers RPC unchanged. Empty strings (not NULL) are used
 * for "no datatype" / "no language" so the composite primary key works.
 */
export interface StoredQuad {
  s: string;
  sType: "iri" | "bnode";
  p: string;
  o: string;
  oType: "iri" | "bnode" | "literal";
  /** Datatype IRI for non-plain literals, otherwise "". */
  dt: string;
  /** Language tag for language-tagged literals, otherwise "". */
  lang: string;
}

/** Accepts quads from any RDF/JS factory (N3.js, rdf-data-factory, …). */
export function toStored(q: RDF.Quad): StoredQuad {
  const s = q.subject;
  const o = q.object;
  if (s.termType !== "NamedNode" && s.termType !== "BlankNode") {
    throw new Error(`Unsupported subject term: ${s.termType}`);
  }
  const base = {
    s: s.value,
    sType: s.termType === "NamedNode" ? ("iri" as const) : ("bnode" as const),
    p: q.predicate.value,
  };
  switch (o.termType) {
    case "NamedNode":
      return { ...base, o: o.value, oType: "iri", dt: "", lang: "" };
    case "BlankNode":
      return { ...base, o: o.value, oType: "bnode", dt: "", lang: "" };
    case "Literal": {
      const lang = o.language || "";
      const datatype = o.datatype?.value ?? XSD_STRING;
      const dt = lang || datatype === XSD_STRING || datatype === RDF_LANG_STRING ? "" : datatype;
      return { ...base, o: o.value, oType: "literal", dt, lang };
    }
    default:
      throw new Error(`Unsupported object term: ${o.termType}`);
  }
}

export function fromStored(r: StoredQuad): Quad {
  const subject: Quad_Subject =
    r.sType === "iri" ? namedNode(r.s) : blankNode(r.s);
  let object: Quad_Object;
  if (r.oType === "iri") object = namedNode(r.o);
  else if (r.oType === "bnode") object = blankNode(r.o);
  else if (r.lang) object = literal(r.o, r.lang);
  else if (r.dt) object = literal(r.o, namedNode(r.dt));
  else object = literal(r.o);
  return quad(subject, namedNode(r.p), object);
}

/** Shorten an IRI to prefix:local when a known namespace matches. */
export function compactIri(iri: string): string {
  for (const [prefix, ns] of Object.entries(NS)) {
    if (iri.startsWith(ns) && iri.length > ns.length) {
      const local = iri.slice(ns.length);
      if (/^[A-Za-z_][\w.-]*$/.test(local) && !local.endsWith(".")) {
        return `${prefix}:${local}`;
      }
    }
  }
  return iri;
}

/** The prefixes whose namespaces actually appear in these quads. */
export function usedPrefixes(quads: StoredQuad[]): Partial<Record<Prefix, string>> {
  const used: Partial<Record<Prefix, string>> = {};
  const check = (iri: string) => {
    for (const [prefix, ns] of Object.entries(NS) as [Prefix, string][]) {
      if (iri.startsWith(ns)) used[prefix] = ns;
    }
  };
  for (const q of quads) {
    check(q.p);
    if (q.sType === "iri") check(q.s);
    if (q.oType === "iri") check(q.o);
    if (q.dt) check(q.dt);
  }
  return used;
}
