import { Parser } from "n3";
import type * as RDF from "@rdfjs/types";
import { RdfXmlParser } from "rdfxml-streaming-parser";
import { RdfaParser } from "rdfa-streaming-parser";

/** Input formats the parser understands, keyed by media type. */
export const INPUT_FORMATS = {
  "application/rdf+xml": "rdfxml",
  "text/turtle": "Turtle",
  "application/n-triples": "N-Triples",
  "application/n-quads": "N-Quads",
  "application/trig": "TriG",
  "text/n3": "N3",
  // RDFa embedded in web pages
  "text/html": "rdfa-html",
  "application/xhtml+xml": "rdfa-xhtml",
} as const;

export type InputMediaType = keyof typeof INPUT_FORMATS;

/** Media types that are RDF documents in their own right (not web pages). */
export const RDF_DOCUMENT_TYPES = Object.keys(INPUT_FORMATS).filter(
  (t) => t !== "text/html" && t !== "application/xhtml+xml",
) as InputMediaType[];

/** Short aliases accepted as a format override, and file extensions. */
const ALIASES: Record<string, InputMediaType> = {
  rdf: "application/rdf+xml",
  rdfxml: "application/rdf+xml",
  owl: "application/rdf+xml",
  ttl: "text/turtle",
  turtle: "text/turtle",
  nt: "application/n-triples",
  ntriples: "application/n-triples",
  nq: "application/n-quads",
  trig: "application/trig",
  n3: "text/n3",
  html: "text/html",
  htm: "text/html",
  rdfa: "text/html",
  xhtml: "application/xhtml+xml",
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
  const ext = url?.match(/\.([a-z0-9]+)(?:[?#]|$)/i)?.[1]?.toLowerCase();
  if (ext && ext in ALIASES) return ALIASES[ext];
  // Old servers often send RDF/XML as plain XML
  if (mime === "application/xml" || mime === "text/xml") return "application/rdf+xml";
  return null;
}

export async function parseRdf(text: string, mediaType: InputMediaType, baseIRI: string): Promise<RDF.Quad[]> {
  switch (mediaType) {
    case "application/rdf+xml":
      return parseStreaming(new RdfXmlParser({ baseIRI }), text);
    case "text/html":
    case "application/xhtml+xml":
      return parseStreaming(new RdfaParser({ baseIRI, contentType: mediaType }), text);
    default:
      return new Parser({ baseIRI, format: INPUT_FORMATS[mediaType] }).parse(text);
  }
}

/**
 * The RDF/XML and RDFa parsers are streams. They use their own
 * rdf-data-factory: N3's factory doesn't understand the RDF 1.2
 * { language, direction } literal form they emit.
 */
function parseStreaming(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  parser: { on(e: string, f: (...args: any[]) => void): unknown; write(t: string): unknown; end(): unknown },
  text: string,
): Promise<RDF.Quad[]> {
  return new Promise((resolve, reject) => {
    const quads: RDF.Quad[] = [];
    parser.on("data", (q: RDF.Quad) => quads.push(q));
    parser.on("error", reject);
    parser.on("end", () => resolve(quads));
    parser.write(text);
    parser.end();
  });
}
