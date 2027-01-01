import { answering } from "./handler.js";

// Tells browsers to only use https for this site, for a day after each visit.
// It doesn't cover other names under ours.
const ONLY_HTTPS = "max-age=86400";

// What every request meets first, before the part that has the database, so
// someone asking over and over can't keep that busy. `app` answers the rest.
export function createFront({ limits, app }) {
  const answer = answering(async (request, hosts) => {
    await limits.request(request);
    return app(request, hosts);
  });
  return async (request, hosts) => {
    const response = await answer(request, hosts);
    // Over http the header means nothing, and the local site only has http.
    if (new URL(request.url).protocol !== "https:") return response;
    // A copy, because one that came from the office can't be changed.
    const copy = new Response(response.body, response);
    copy.headers.set("strict-transport-security", ONLY_HTTPS);
    return copy;
  };
}
