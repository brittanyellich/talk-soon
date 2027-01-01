import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { createApp, createHost } from "./handler.js";

const read = (file) => readFile(new URL(`../${file}`, import.meta.url));

// Runs one of those on Node, on this computer only.
const listen = (handle, port) =>
  new Promise((resolve, reject) => {
    const server = createServer(async (req, res) => {
      let request;
      try {
        const body = !["GET", "HEAD"].includes(req.method) && { body: Readable.toWeb(req), duplex: "half" };
        request = new Request(new URL(req.url, "http://localhost"), { method: req.method, headers: req.headers, ...body });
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

export const startApp = ({ port, ...options }) => listen(createApp({ ...options, read }), port);
export const startHost = ({ port, ...options }) => listen(createHost(options), port);
