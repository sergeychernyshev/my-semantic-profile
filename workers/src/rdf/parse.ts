import { Parser } from "n3";
import type * as RDF from "@rdfjs/types";
import { RdfXmlParser } from "rdfxml-streaming-parser";

/** Input formats the importer understands, keyed by media type. */
export const INPUT_FORMATS = {
  "application/rdf+xml": "rdfxml",
  "text/turtle": "Turtle",
  "application/n-triples": "N-Triples",
  "application/n-quads": "N-Quads",
  "application/trig": "TriG",
  "text/n3": "N3",
} as const;

export type InputMediaType = keyof typeof INPUT_FORMATS;

/** Short aliases accepted in ?format= */
const ALIASES: Record<string, InputMediaType> = {
  rdf: "application/rdf+xml",
  rdfxml: "application/rdf+xml",
  xml: "application/rdf+xml",
  ttl: "text/turtle",
  turtle: "text/turtle",
  nt: "application/n-triples",
  ntriples: "application/n-triples",
  nq: "application/n-quads",
  trig: "application/trig",
  n3: "text/n3",
};

/**
 * Pick the input format from an explicit override, a Content-Type header,
 * or the document URL's extension, in that order.
 */
export function detectFormat(
  override: string | null,
  contentType: string | null,
  url?: string,
): InputMediaType | null {
  if (override) {
    const o = override.toLowerCase();
    if (o in ALIASES) return ALIASES[o];
    if (o in INPUT_FORMATS) return o as InputMediaType;
  }
  const mime = contentType?.split(";")[0].trim().toLowerCase();
  if (mime && mime in INPUT_FORMATS) return mime as InputMediaType;
  // Old servers often send RDF/XML as plain XML
  if (mime === "application/xml" || mime === "text/xml") return "application/rdf+xml";
  const ext = url?.match(/\.([a-z0-9]+)(?:[?#]|$)/i)?.[1]?.toLowerCase();
  if (ext && ext in ALIASES) return ALIASES[ext];
  return null;
}

export async function parseRdf(text: string, mediaType: InputMediaType, baseIRI: string): Promise<RDF.Quad[]> {
  if (mediaType === "application/rdf+xml") return parseRdfXml(text, baseIRI);
  const parser = new Parser({ baseIRI, format: INPUT_FORMATS[mediaType] });
  return parser.parse(text);
}

function parseRdfXml(text: string, baseIRI: string): Promise<RDF.Quad[]> {
  return new Promise((resolve, reject) => {
    const quads: RDF.Quad[] = [];
    // Uses its own rdf-data-factory: N3's factory doesn't understand the
    // RDF 1.2 { language, direction } literal form this parser emits.
    const parser = new RdfXmlParser({ baseIRI });
    parser.on("data", (q: RDF.Quad) => quads.push(q));
    parser.on("error", reject);
    parser.on("end", () => resolve(quads));
    parser.write(text);
    parser.end();
  });
}
