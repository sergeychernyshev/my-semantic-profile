// Example: a Worker that serves a FOAF file from its own repo (static assets)
// or from R2, with content negotiation and an RDFa + h-card HTML page.
// Everything not handled by the profile falls through to static assets.
import { assetSource, createProfileHandler, r2Source } from "../src/index";

interface Env {
  ASSETS: Fetcher;
  PROFILE_BUCKET?: R2Bucket;
  /** "asset" (default) or "r2" */
  PROFILE_SOURCE?: string;
}

const profile = createProfileHandler<Env>({
  source: (env) =>
    env.PROFILE_SOURCE === "r2" && env.PROFILE_BUCKET
      ? r2Source(env.PROFILE_BUCKET, "sergey.rdf")
      : assetSource(env.ASSETS, "/data/sergey.rdf"),
  // The document was written for this URL, so relative IRIs resolve against it
  baseIRI: "https://www.sergeychernyshev.com/sergey.rdf",
  path: "/profile",
  negotiatePaths: ["/"],
  aliases: { "/sergey.rdf": "rdfxml" },
});

export default {
  async fetch(request, env) {
    return (await profile(request, env)) ?? env.ASSETS.fetch(request);
  },
} satisfies ExportedHandler<Env>;
