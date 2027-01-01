# The site can only reach the stand-in. Start it from the repo's folder,
# because its database goes in dist/tests.
using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  sockets = [(name = "http", address = "127.0.0.1:4490", http = (), service = "main")],
  services = [
    (name = "main", worker = .site),
    (name = "outside", external = (address = "127.0.0.1:4491", http = ())),
    (name = "databases", disk = (path = "dist/tests/databases", writable = true)),
  ],
);
const site :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "../../dist/tests/shared-tests.js")],
  compatibilityDate = "2026-12-31",
  compatibilityFlags = ["global_fetch_strictly_public"],
  globalOutbound = "outside",
  durableObjectNamespaces = [
    (className = "Tests", uniqueKey = "tests", enableSql = true),
    (className = "TestLedger", uniqueKey = "ledgers", enableSql = true)],
  durableObjectStorage = (localDisk = "databases"),
  bindings = [(name = "TESTS", durableObjectNamespace = "Tests"), (name = "LEDGERS", durableObjectNamespace = "TestLedger")],
);
