# The site can only reach the stand-in, whatever address it asks for.
using Workerd = import "/workerd/workerd.capnp";
const config :Workerd.Config = (
  sockets = [(name = "http", address = "127.0.0.1:4490", http = (), service = "main")],
  services = [
    (name = "main", worker = .site),
    (name = "outside", external = (address = "127.0.0.1:4491", http = ())),
  ],
);
const site :Workerd.Worker = (
  modules = [(name = "worker.js", esModule = embed "../../dist/tests/redirects.js")],
  compatibilityDate = "2026-12-31",
  compatibilityFlags = ["nodejs_compat", "global_fetch_strictly_public"],
  globalOutbound = "outside",
);
