// The made-up internet for the whole site on Cloudflare's runtime, as a server.
// What was sent is kept in a file, so it can be compared after a restart.
import "./by-hand.js";
import { appendFileSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createInternet } from "../made-up/internet.js";

const SENT = new URL("./sent.txt", import.meta.url); // Next to the built file.
const internet = await createInternet();
let hold = false;
internet.says = (name) => {
  if (name !== "sendMessage") return;
  appendFileSync(SENT, "dm\n");
  return hold && new Promise(() => {});
};
const own = {
  "/proof": () => internet.proof(),
  "/yes": () => JSON.stringify(internet.yes()),
  "/sent": () => { try { return readFileSync(SENT, "utf8"); } catch { return ""; } },
  "/hold": () => { hold = true; return ""; },
};
let lastEmail = "";

createServer(async (req, res) => {
  const body = Buffer.concat(await req.toArray());
  const { host } = req.headers;
  if (host === "127.0.0.1:4491") return res.end(req.url === "/email" ? lastEmail : String(await own[req.url]()));
  if (host === "mail.example.com") {
    lastEmail = body.toString();
    appendFileSync(SENT, "email\n");
    return res.end();
  }
  const answer = await internet.fetch(`https://${host}${req.url}`, { method: req.method, headers: req.headers, ...(body.length && { body }) });
  res.writeHead(answer.status, Object.fromEntries(answer.headers));
  res.end(Buffer.from(await answer.arrayBuffer()));
}).listen(4491, "127.0.0.1");
