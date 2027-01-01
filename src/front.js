import { answering } from "./handler.js";

// What every request meets first, before the part that has the database, so
// someone asking over and over can't keep that busy. `app` answers the rest.
export const createFront = ({ limits, app }) =>
  answering(async (request, hosts) => {
    await limits.request(request);
    return app(request, hosts);
  });
