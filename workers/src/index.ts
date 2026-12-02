// Public API. Runtime-agnostic: standard Request/Response, no Cloudflare imports.

export {
  createProfileHandler,
  loadProfile,
  clearProfileCache,
  serialize,
  type ProfileHandler,
  type ProfileHandlerOptions,
  type LoadOptions,
  type LoadedProfile,
  type RenderOptions,
  type Alternate,
} from "./handler";

export {
  assetSource,
  r2Source,
  urlSource,
  textSource,
  findRdfAlternate,
  SourceError,
  type Source,
  type LoadedDocument,
  type LoadContext,
  type FetcherLike,
  type R2BucketLike,
  type R2ObjectLike,
} from "./sources";

export { renderProfilePage, findPerson, type PageOptions } from "./html";
export { negotiate, OUTPUTS, type Output, type OutputKey } from "./negotiate";
export { parseRdf, detectFormat, INPUT_FORMATS, RDF_DOCUMENT_TYPES, type InputMediaType } from "./rdf/parse";
export { toTurtle, toNTriples, toRdfXml, toJsonLd } from "./rdf/serialize";
export { toStored, fromStored, compactIri, NS, type StoredQuad } from "./rdf/terms";
