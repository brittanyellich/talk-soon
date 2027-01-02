// Writes the settings for running the whole site on Cloudflare's runtime. The
// keys and accounts are made up, and it can only reach the stand-in.
//
//   node test/cloudflare/site-config.js <folder> [FORCE_OFF]
//
// The folder has dist/ in it, already built. The keys stay the same from one run
// to the next, so the site can be started again with the same databases.
import "./by-hand.js";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { JoseKey } from "@atproto/jwk-jose";
import { ROBIN, US } from "../made-up/internet.js";

const [folder, forceOff] = process.argv.slice(2);
const tests = resolve(folder, "dist/tests");
const keysFile = join(tests, "site-keys.json");
if (!existsSync(keysFile))
  writeFileSync(keysFile, JSON.stringify({
    LEDGER_KEY: randomBytes(32).toString("base64url"), DM_SESSION_KEY: randomBytes(32).toString("base64url"),
    DM_CLIENT_KEY: JSON.stringify((await JoseKey.generate(["ES256"], "made-up")).privateJwk),
  }));
const settings = {
  ...JSON.parse(readFileSync(keysFile, "utf8")),
  ORIGIN: "https://talksoon.at", SERVICE_DID: "did:web:talksoon.at", ADMIN_DIDS: ROBIN, DM_ACCOUNT_DID: US, EMAILS_PER_DAY: "200",
  // Left over from before. They do nothing.
  INVITED_DIDS: US, ALLOWED_EMAILS: "nobody@example.com", OPEN_TO_EVERYONE: "no new people", ADMIN_OPEN_ON: "2026-01-01",
  ...(forceOff !== undefined && { FORCE_OFF: forceOff }),
};
const live = JSON.parse(readFileSync(new URL("../../wrangler.live.jsonc", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, ""));
const text = JSON.stringify;
const service = (name, entrypoint) => `(name = ${text(name)}, service = (name = "services", entrypoint = "${entrypoint}"))`;
writeFileSync(join(tests, "site.capnp"), `using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  sockets = [(name = "http", address = "127.0.0.1:4490", http = (), service = "main")],
  services = [
    (name = "main", worker = .site),
    (name = "services", worker = .services),
    (name = "outside", external = (address = "127.0.0.1:4491", http = ())),
    (name = "databases", disk = (path = ${text(join(tests, "databases"))}, writable = true)),
  ],
);
const site :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "../worker.js")],
  compatibilityDate = ${text(live.compatibility_date)},
  compatibilityFlags = ${text(live.compatibility_flags)},
  globalOutbound = "outside",
  durableObjectNamespaces = [
    (className = "Office", uniqueKey = "office", enableSql = true),
    (className = "Ledger", uniqueKey = "ledger", enableSql = true)],
  durableObjectStorage = (localDisk = "databases"),
  bindings = [
    (name = "OFFICE", durableObjectNamespace = "Office"),
    (name = "LEDGER", durableObjectNamespace = "Ledger"),
    ${service("EMAIL", "Email")},
    ${service("SIGN_IN_STARTS", "Thirty")}, ${service("SIGN_IN_FINISHES", "Sixty")}, ${service("DM_CHECKS", "Ten")},
    ${["ACCOUNT_REQUESTS", "ALL_REQUESTS"].map((name) => service(name, "Many")).join(", ")},
    ${Object.entries(settings).map(([name, value]) => `(name = ${text(name)}, text = ${text(value)})`).join(",\n    ")},
  ],
);
const services :Workerd.Worker = (
  modules = [(name = "site-services.js", esModule = embed "site-services.js")],
  compatibilityDate = ${text(live.compatibility_date)},
  globalOutbound = "outside",
);
`);
