/** Output formats, in server preference order for ties and for Accept: *\/*. */
export const OUTPUTS = [
  { key: "html", type: "text/html", ext: "html", label: "HTML" },
  { key: "turtle", type: "text/turtle", ext: "ttl", label: "Turtle" },
  { key: "jsonld", type: "application/ld+json", ext: "jsonld", label: "JSON-LD" },
  { key: "rdfxml", type: "application/rdf+xml", ext: "rdf", label: "RDF/XML" },
  { key: "ntriples", type: "application/n-triples", ext: "nt", label: "N-Triples" },
] as const;

export type Output = (typeof OUTPUTS)[number];
export type OutputKey = Output["key"];

export const outputByKey = (key: OutputKey): Output => OUTPUTS.find((o) => o.key === key)!;

/** Pick the best output for an Accept header (RFC 9110 q-values). */
export function negotiate(accept: string | null, allowed: readonly Output[] = OUTPUTS): Output | null {
  if (!accept || !accept.trim()) return allowed[0] ?? null;
  const ranges = accept.split(",").map((part) => {
    const [range, ...params] = part.trim().toLowerCase().split(";").map((s) => s.trim());
    const qParam = params.find((p) => p.startsWith("q="));
    const q = qParam ? Number(qParam.slice(2)) : 1;
    return { range, q: Number.isFinite(q) ? q : 0 };
  });
  const specificity = (range: string) => (range === "*/*" ? 0 : range.endsWith("/*") ? 1 : 2);
  let best: { output: Output; q: number } | null = null;
  for (const output of allowed) {
    // The most specific matching range decides this type's q
    const match = ranges
      .filter(
        ({ range }) =>
          range === output.type ||
          range === "*/*" ||
          (range.endsWith("/*") && output.type.startsWith(range.slice(0, -1))),
      )
      .sort((a, b) => specificity(b.range) - specificity(a.range))[0];
    if (match && match.q > 0 && (!best || match.q > best.q)) best = { output, q: match.q };
  }
  return best?.output ?? null;
}
