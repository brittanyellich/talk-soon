// A made-up internet for tests on Cloudflare's runtime. Every request the site
// sends comes here, whatever address it was for. It remembers what was asked.
import "./by-hand.js";
import { createServer } from "node:http";

const real = "did:plc:" + "a2".repeat(12);
const planted = "did:plc:" + "b3".repeat(12);
let asked = [];
let moved = { status: 0, kind: "" };

createServer(async (req, res) => {
  const url = `${req.headers.host}${req.url}`;
  let text = "";
  for await (const chunk of req) text += chunk;
  if (req.headers.host === "stand-in.test") {
    if (req.url === "/asked") return res.end(JSON.stringify(asked));
    asked = [];
    moved = JSON.parse(text);
    return res.end("{}");
  }
  asked.push(`${req.method} ${url}`);
  if (moved.status && !url.includes("elsewhere") && url.includes(moved.kind))
    return res.writeHead(moved.status, { location: "https://elsewhere.example.com/" }).end();
  const did = url.includes("elsewhere") ? planted : real;
  if (url.includes("dns-query") && moved.kind !== "atproto-did") return res.end(JSON.stringify({ Answer: [{ data: `"did=${did}"` }] }));
  if (url.includes("dns-query")) return res.end("{}");
  res.end(did);
}).listen(4491, "127.0.0.1");
