# My Semantic Profile — Cloudflare Workers port

A rewrite of the 2008 PHP tool (the parent folder, kept for reference) for
Cloudflare Workers. It's being shaped into a library that anyone can drop
into a project and point at an RDF file in their repo, in R2, or at any URL.

There's no database. The document is the source of truth. It's fetched and
parsed on demand, kept in memory for a short time, and served in whatever
format the client asks for.

| PHP version (2008–2016)                 | This port                                                             |
| --------------------------------------- | --------------------------------------------------------------------- |
| RAP (RDF API for PHP), patched from SVN | [N3.js], [rdfxml-streaming-parser], [rdfa-streaming-parser], plus small RDF/XML and JSON-LD writers |
| A writable `foaf.rdf` file              | Any **source**: a static asset, an R2 object, a URL, or a string      |
| XHTML+RDFa 1.0, hCard, XFN              | HTML5 + RDFa 1.1, microformats2 `h-card`, `rel="me"`                  |
| Content negotiation for RDF/XML         | Conneg for HTML, Turtle, JSON-LD, RDF/XML and N-Triples, with ETags   |
| OpenID + `.htaccess` admin              | (editor to come)                                                      |

[N3.js]: https://github.com/rdfjs/N3.js
[rdfxml-streaming-parser]: https://github.com/rdfjs/rdfxml-streaming-parser.js
[rdfa-streaming-parser]: https://github.com/rdfjs/rdfa-streaming-parser.js

## Usage

```ts
import { createProfileHandler, assetSource } from "my-semantic-profile";

const profile = createProfileHandler<Env>({
  source: (env) => assetSource(env.ASSETS, "/data/me.ttl"), // public/data/me.ttl
  baseIRI: "https://example.com/me.ttl", // for relative IRIs in the file
  path: "/profile",                       // /profile + /profile.{html,ttl,jsonld,rdf,nt}
  negotiatePaths: ["/"],                  // optional
  aliases: { "/foaf.rdf": "rdfxml" },     // optional: keep old URLs working
});

export default {
  async fetch(request, env) {
    // Returns null for paths it doesn't own, so it composes with anything
    return (await profile(request, env)) ?? env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
```

With static assets, set `"run_worker_first": true` (or a list of the
profile's paths) so the Worker sees `/` and `/profile*` first. See
`example/` and `wrangler.jsonc`.

### Sources

| Source                                    | Use it for                                                                 |
| ----------------------------------------- | -------------------------------------------------------------------------- |
| `assetSource(env.ASSETS, "/data/me.ttl")` | A file in your repo, served by Workers static assets                       |
| `r2Source(env.BUCKET, "me.ttl")`          | An object in R2 (its ETag flows through to HTTP caching)                   |
| `urlSource("https://…")`                  | Any URL: an RDF file, or a web page (see below). Read-only.                |
| `textSource(text, "text/turtle")`         | A string, e.g. `import me from "./me.ttl"` with a wrangler Text rule       |

A source is just `{ id, load() }`, so writing your own (GitHub, Solid, KV…)
takes a few lines.

### Reading web pages (RDFa and autodiscovery)

`urlSource` accepts whatever a `foaf:knows` or `rdfs:seeAlso` link points to:

1. **An RDF document** (Turtle, RDF/XML, N-Triples, N-Quads, TriG or N3) is parsed directly. It asks for these first via `Accept`.
2. **An HTML page that links to an RDF version** of itself, via `<link rel="alternate" type="text/turtle" href="…">` or the older FOAF autodiscovery `rel="meta"`: that link is followed, preferring Turtle. One hop only. A link that fails, or that turns out to be HTML, is ignored.
3. **Any other HTML page** is parsed for RDFa.

WebID fragments (`…/card#me`) are stripped before fetching. Fetches have a
timeout (10 s) and a size cap (2 MiB). Pass `followAlternates: false` to
always read the page itself.

### Lower-level API

`loadProfile(source)` returns the parsed triples, cached per isolate for
`cacheTtl` seconds. Use it to render a profile yourself, for example in an
Astro page. Also exported: `serialize`, `renderProfilePage`, `negotiate`,
`parseRdf`, `detectFormat`, `findRdfAlternate`, and the individual
serializers.

## Which person the HTML page shows

The person is `personUri` if you set it. Otherwise it is the
`foaf:primaryTopic` of the `foaf:PersonalProfileDocument`, or failing that
the first `foaf:Person`. The page shows names, pictures, links, accounts
(`foaf:account` and the older `foaf:holdsAccount`), locations, interests and
`foaf:knows`. Everything else about the person is listed under "Other
statements", and the whole document is in a collapsible table. Pass `html`
to replace the page with your own renderer.

## Develop

```sh
npm install
npm test                                        # typecheck + unit tests (plain Node)
npm run dev                                     # example Worker on :8787
BASE_URL=http://localhost:8787 npm run test:e2e # end-to-end against it
```

To try the R2 source locally:

```sh
npx wrangler r2 object put my-semantic-profile/sergey.rdf --local \
  --file example/public/data/sergey.rdf --content-type application/rdf+xml
npx wrangler dev --var PROFILE_SOURCE:r2
EXPECT_SOURCE=r2 BASE_URL=http://localhost:8787 npm run test:e2e
```

- **Unit tests** (`test/unit.mjs`) cover format detection, the alternate-link discovery rules, RDFa fallback, WebID fragments, size limits and errors. They run against a local HTTP server. One test checks that the library's own HTML page reads back through RDFa with every triple about the person intact.
- **End-to-end tests** (`test/e2e.mjs`) cover the following:
  - Every format parses back to exactly the source triples. JSON-LD is checked through jsonld.js.
  - Content negotiation picks the right format.
  - ETag and 304 responses, and HEAD requests.
  - Unhandled paths fall through to static assets.
  - The page's RDFa and microformats are correct.

## Next steps

- Package it for npm: exports map, a build, and type declarations.
- Editor: load any source, edit through forms that work without JavaScript (enhanced with web components), and save to writable sources such as R2 (conditional writes), GitHub (commits) and Solid (PUT/PATCH).
- More inputs: JSON-LD and microformats embedded in pages.
- Live editing: a Durable Object per document, with hibernatable WebSockets.
