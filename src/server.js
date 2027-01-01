import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { createFront } from "./front.js";
import { createApp, createHost } from "./handler.js";
import { createLimits, memoryCounters } from "./limits.js";

const read = (file) => readFile(new URL(`../${file}`, import.meta.url));

// Starts reading only when asked to. Node then throws away the body of a request
// we refuse, so the next one on the same connection still gets its answer.
const bodyOf = (req) => ReadableStream.from((async function* () { yield* req; })());

// Runs one of those on Node, on this computer only.
const listen = (handle, port) =>
  new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      let request;
      try {
        const body = !["GET", "HEAD"].includes(req.method) && { body: bodyOf(req), duplex: "half" };
        request = new Request(new URL(req.url, "http://localhost"), { method: req.method, headers: req.headers, ...body });
        // Online, Cloudflare sets this. Here, replace whatever was sent.
        request.headers.set("cf-connecting-ip", "127.0.0.1");
      } catch {
        // An address or method that can't be right.
        res.writeHead(400);
        return res.end();
      }
      const actual = server.address().port;
      const response = await handle(request, [`127.0.0.1:${actual}`, `localhost:${actual}`]);
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });

// Only this computer can reach it, so Admin is always open.
export function startApp({ port, limits = createLimits({ counters: memoryCounters() }), ...options }) {
  return listen(createFront({ limits, app: createApp({ adminOpen: () => true, ...options, limits, read }) }), port);
}
export const startHost = ({ port, ...options }) => listen(createHost(options), port);
