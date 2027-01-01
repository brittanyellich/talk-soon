// A made-up internet for the whole site: the account directory, an account host
// that can connect our own account, and Bluesky's chats. The same one is used on
// Node and on Cloudflare's runtime. Every key and account here is made up.
import { createHash, randomBytes } from "node:crypto";
import { P256Keypair } from "@atproto/crypto";

export const ROBIN = `did:plc:${"a2".repeat(12)}`;
export const SAM = `did:plc:${"b3".repeat(12)}`;
export const US = `did:plc:${"c4".repeat(12)}`;
const HOST = "https://host.example.com";
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

export async function createInternet({ now = Date.now } = {}) {
  const keys = { [ROBIN]: await P256Keypair.create(), [SAM]: await P256Keypair.create(), [US]: await P256Keypair.create() };
  // `says` can answer a chat request instead. `dms` is every message we got.
  const s = { dms: [], tries: 0, asked: [], says: null, par: null, n: 0 };
  const chats = {
    getConvoAvailability: (query) => json({ canChat: true, convo: { id: query.getAll("members")[0] } }),
    getConvoForMembers: (query) => json({ convo: { id: query.getAll("members")[0] } }),
    getMessages: (query) => json({ messages: s.dms.filter((m) => m.to === query.get("convoId")).map(({ text }) => ({ sender: { did: US }, text })) }),
    sendMessage: (_, { convoId, message }) => { s.dms.push({ to: convoId, text: message.text }); return json({ id: `m${s.dms.length}` }); },
  };
  const host = {
    "/.well-known/oauth-protected-resource": () => json({ resource: HOST, authorization_servers: [HOST] }),
    "/.well-known/oauth-authorization-server": () => json({
      issuer: HOST, authorization_endpoint: `${HOST}/authorize`, token_endpoint: `${HOST}/token`, revocation_endpoint: `${HOST}/revoke`,
      pushed_authorization_request_endpoint: `${HOST}/par`, require_pushed_authorization_requests: true,
      response_types_supported: ["code"], grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none", "private_key_jwt"], token_endpoint_auth_signing_alg_values_supported: ["ES256"],
      scopes_supported: ["atproto"], dpop_signing_alg_values_supported: ["ES256"], authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true,
    }),
    "/par": (form) => { s.par = form; return json({ request_uri: "urn:made-up", expires_in: 60 }, 201); },
    "/token": (form) => {
      const fine = form.get("grant_type") === "refresh_token" ||
        (form.get("code") === "yes" && createHash("sha256").update(form.get("code_verifier")).digest("base64url") === s.par.get("code_challenge"));
      if (!fine) return json({ error: "invalid_grant" }, 400);
      s.n++;
      return json({ access_token: `access-${s.n}`, refresh_token: `refresh-${s.n}`, token_type: "DPoP", scope: s.par.get("scope"), sub: US, expires_in: 3600 });
    },
    "/revoke": () => json({}),
  };

  return Object.assign(s, {
    async fetch(input, init) {
      const request = new Request(input, init);
      const url = new URL(request.url);
      s.asked.push(url.href);
      const did = url.host === "plc.directory" && url.pathname.slice(1);
      if (did && Object.hasOwn(keys, did))
        return json({
          id: did, alsoKnownAs: [], service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: HOST }],
          verificationMethod: [{ id: `${did}#atproto`, type: "Multikey", controller: did, publicKeyMultibase: keys[did].did().slice("did:key:".length) }],
        });
      if (url.host !== "host.example.com") return new Response("Nobody is here", { status: 404 });
      if (host[url.pathname]) return host[url.pathname](new URLSearchParams(await request.text()));
      const name = url.pathname.split(".").at(-1);
      if (!Object.hasOwn(chats, name)) return json({ error: "NotFound" }, 404);
      if (name === "sendMessage") s.tries++;
      const sent = request.method === "POST" ? await request.json() : null;
      return (await s.says?.(name)) || chats[name](url.searchParams, sent);
    },
    // What a person's account host gives the browser, to prove who they are.
    async proof(did = ROBIN) {
      const at = Math.floor(now() / 1000);
      const text = `${part({ alg: "ES256", typ: "JWT" })}.${part({
        iss: did, aud: "did:web:talksoon.at#talksoon", lxm: "at.talksoon.signIn", iat: at, exp: at + 60, jti: randomBytes(16).toString("hex") })}`;
      return `${text}.${Buffer.from(await keys[did].sign(new TextEncoder().encode(text))).toString("base64url")}`;
    },
    // What the host sends back when the account says yes.
    yes: () => ({ state: s.par.get("state"), iss: HOST, code: "yes" }),
  });
}
