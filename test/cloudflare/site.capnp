# The whole site as it's built for Cloudflare, with practice's settings. The
# logins, keys and accounts are made up, and it can only reach the stand-in.
# Start it from the repo's folder, because its database goes in dist/tests.
using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  sockets = [(name = "http", address = "127.0.0.1:4490", http = (), service = "main")],
  services = [
    (name = "main", worker = .site),
    (name = "counter", worker = .counter),
    (name = "outside", external = (address = "127.0.0.1:4491", http = ())),
    (name = "assets", disk = (path = "dist/public")),
    (name = "databases", disk = (path = "dist/tests/databases", writable = true)),
  ],
);
const site :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "../../dist/worker.js")],
  compatibilityDate = "2026-12-31",
  compatibilityFlags = ["global_fetch_strictly_public"],
  globalOutbound = "outside",
  durableObjectNamespaces = [
    (className = "Office", uniqueKey = "office", enableSql = true),
    (className = "Ledger", uniqueKey = "ledger", enableSql = true)],
  durableObjectStorage = (localDisk = "databases"),
  bindings = [
    (name = "OFFICE", durableObjectNamespace = "Office"),
    (name = "LEDGER", durableObjectNamespace = "Ledger"),
    (name = "ASSETS", service = "assets"),
    (name = "SIGN_IN_STARTS", service = (name = "counter", entrypoint = "Few")),
    (name = "SIGN_IN_FINISHES", service = (name = "counter", entrypoint = "Few")),
    (name = "ACCOUNT_REQUESTS", service = (name = "counter", entrypoint = "Many")),
    (name = "ALL_REQUESTS", service = (name = "counter", entrypoint = "Many")),
    (name = "VERSION", json = "{\"id\": \"made-up-version\"}"),
    (name = "SITE", text = "practice"),
    (name = "ORIGIN", text = "https://talksoon.at"),
    (name = "SERVICE_DID", text = "did:web:talksoon.at"),
    (name = "OPEN_TO_EVERYONE", text = "no"),
    (name = "ADMIN_DIDS", text = "did:plc:a2a2a2a2a2a2a2a2a2a2a2a2"),
    (name = "INVITED_DIDS", text = "did:plc:a2a2a2a2a2a2a2a2a2a2a2a2"),
    (name = "LOGIN_TEAM", text = "made-up"),
    (name = "ADMIN_LOGIN", text = "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"),
    (name = "SITE_LOGIN", text = "b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2b2"),
    (name = "LEDGER_KEY", text = "only for made-up data in these tests"),
  ],
);
# Cloudflare's own counters aren't in the runtime, so these stand in for them.
const counter :Workerd.Worker = (
  modules = [(name = "counter.js", esModule = embed "counter.js")],
  compatibilityDate = "2026-12-31",
);
