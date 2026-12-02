# My Semantic Profile — Cloudflare Workers port

A rewrite of the 2008 PHP tool (the parent folder, kept for reference) for
Cloudflare Workers. It is a TypeScript Worker plus one SQLite-backed Durable
Object per profile.

| PHP version (2008–2016)                    | This port                                                             |
| ------------------------------------------ | --------------------------------------------------------------------- |
| RAP (RDF API for PHP), patched from SVN    | [N3.js] + [rdfxml-streaming-parser], with small RDF/XML and JSON-LD writers |
| A writable `foaf.rdf` file                 | `quads` table in Durable Object SQLite                                |
| XHTML+RDFa 1.0, hCard, XFN                 | HTML5 + RDFa 1.1, microformats2 `h-card`, `rel="me"`                  |
| Content negotiation for RDF/XML            | Conneg for HTML, Turtle, JSON-LD, RDF/XML, N-Triples                  |
| OpenID + `.htaccess` admin                 | Bearer-token admin API for now (editing UI to come)                   |

[N3.js]: https://github.com/rdfjs/N3.js
[rdfxml-streaming-parser]: https://github.com/rdfjs/rdfxml-streaming-parser.js

## Routes

| Route                                    | What it does                                                                 |
| ---------------------------------------- | ---------------------------------------------------------------------------- |
| `GET /`, `GET /profile`                  | Content-negotiated profile (`Vary: Accept`, `Content-Location` set)          |
| `GET /profile.{html,ttl,jsonld,rdf,nt}`  | A fixed format                                                               |
| `GET /sergey.rdf`                        | RDF/XML at the legacy URL (`LEGACY_RDF_PATH`)                                |
| `POST /admin/import`                     | Import RDF from the request body or from `?url=`                             |
| `GET /admin/imports`                     | Import history                                                               |
| `DELETE /admin/quads`                    | Clear the store                                                              |

Every response carries `Link: <…>; rel="alternate"` headers for the other formats.

### Importing

```sh
# From a URL (format from Content-Type, falling back to the file extension)
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" \
  "https://<worker>/admin/import?replace=1&url=https://www.sergeychernyshev.com/sergey.rdf"

# From a file
curl -X POST -H "Authorization: Bearer $ADMIN_TOKEN" -H "Content-Type: text/turtle" \
  --data-binary @profile.ttl "https://<worker>/admin/import"
```

Query parameters:
- `replace=1` wipes the store first.
- `base=` sets the base IRI for relative IRIs. It defaults to `url`, then to `DOCUMENT_URI`.
- `format=` overrides format detection: `rdfxml`, `ttl`, `nt`, `nq`, `trig` or `n3`.

Blank nodes are scoped to their import (`_:i<importId>_<label>`). Two
documents that both use `_:b0` therefore never merge by accident.

## Which person the HTML page shows

The person is `PERSON_URI` if that is set. Otherwise it is the `foaf:primaryTopic` of
the `foaf:PersonalProfileDocument`, or failing that the first `foaf:Person`.
The page renders names, pictures, links, accounts (`foaf:account`
and the older `foaf:holdsAccount`), locations, interests and `foaf:knows`.
Everything else about the person appears under "Other statements", and the
complete store is in a collapsible table. The RDFa on the page parses back
only to triples that are in the store, and the test suite checks this.

## Develop

```sh
npm install
cp .dev.vars.example .dev.vars        # sets ADMIN_TOKEN for local dev
npm run dev                           # http://localhost:8787
ADMIN_TOKEN=change-me BASE_URL=http://localhost:8787 npm test
npm run typecheck
```

`npm test` runs end-to-end against the dev server. It imports
`test/fixtures/sample-foaf.rdf`, then checks the following:
- Turtle, N-Triples, RDF/XML and JSON-LD each parse back to the same triples. JSON-LD is checked through jsonld.js.
- Content negotiation picks the right format.
- The page's RDFa (via rdfa-streaming-parser) and microformats (via microformats-parser) are correct.
- Blank nodes stay scoped to their import.

## Deploy

```sh
npx wrangler secret put ADMIN_TOKEN
npm run deploy
```

## Next steps

- Editing UI: the old module split (basic, accounts, people, location,
  pictures, interests, raw triples) as server-rendered forms that work
  without JavaScript, enhanced with web components.
- Real authentication: passkeys, IndieAuth or atproto OAuth instead of a
  bearer token.
- SPARQL: load the quads into Oxigraph (WASM) inside the Durable Object
  when a query endpoint is needed.
- Import from HTML: RDFa, microformats and JSON-LD embedded in pages.
