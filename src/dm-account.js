import { JoseKey } from "@atproto/jwk-jose";
import { OAuthClient } from "@atproto/oauth-client";
import { refuseRedirects } from "./shared/requests.js";

// Talk Soon's own Bluesky account, which the DMs come from. An admin connects
// it, and we keep that sign-in here, encrypted. It can only use the four chat
// methods below: it can't post, follow anyone or change the profile.
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const CHAT = "did:web:api.bsky.chat#bsky_chat";
const METHODS = ["getConvoAvailability", "getConvoForMembers", "getMessages", "sendMessage"].map((name) => `chat.bsky.convo.${name}`);
export const DM_SCOPE = `atproto rpc?${[...METHODS.map((name) => `lxm=${name}`), `aud=${encodeURIComponent(CHAT)}`].join("&")}`;
const CONNECT_FOR = 10 * MINUTE;

const problem = (message, details) => Object.assign(new Error(message), details);
const wait = (code, time) => problem("DMs have to wait", { refused: true, wait: time, code });
const base64url = (bytes) => Buffer.from(bytes).toString("base64url");

// Whether the host gave us all four methods. It can list them in any order, or
// each on its own.
function grantedAll(scope) {
  const given = new Set();
  for (const part of String(scope ?? "").split(" ")) {
    const [, one, query = ""] = /^rpc(?::([^?]*))?(?:\?(.*))?$/.exec(part) ?? [];
    const params = new URLSearchParams(query);
    if (params.get("aud") === CHAT) for (const name of [one, ...params.getAll("lxm")]) given.add(name);
  }
  return METHODS.every((name) => given.has(name));
}

// `clientKey` is a private key (a JWK with a `kid`) that proves these requests
// come from Talk Soon,
// and `sessionKey` encrypts what's saved. `isOn` says whether DMs are switched on.
export async function createDmAccount({ db, did, origin, clientKey, sessionKey, identity, isOn, now = Date.now, fetch }) {
  const send = refuseRedirects(fetch);
  const local = new URL(origin).protocol === "http:"; // Only on this computer, for testing.
  const redirect = `${origin}/admin`;
  const keys = local ? undefined : [await JoseKey.fromJWK(clientKey)];
  const clientMetadata = {
    client_id: local ? `http://localhost?${new URLSearchParams({ redirect_uri: redirect, scope: DM_SCOPE })}` : `${origin}/oauth/dm-client-metadata.json`,
    client_name: "Talk Soon reminders",
    client_uri: origin,
    redirect_uris: [redirect],
    scope: DM_SCOPE,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    application_type: "web",
    dpop_bound_access_tokens: true,
    ...(local ? { token_endpoint_auth_method: "none" } : {
      token_endpoint_auth_method: "private_key_jwt",
      token_endpoint_auth_signing_alg: "ES256",
      jwks: { keys: keys.map((key) => key.publicJwk) },
    }),
  };

  const secret = Buffer.from(sessionKey, "base64url");
  if (secret.length !== 32) throw new Error("DM_SESSION_KEY must be 32 bytes");
  const box = await crypto.subtle.importKey("raw", secret, "AES-GCM", false, ["encrypt", "decrypt"]);
  // The name is part of what's sealed, so one row can't stand in for another.
  const seal = (name, iv) => ({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(`${did} ${name}`) });
  const store = (name, { ends }) => ({
    async set(id, { dpopKey, ...rest }) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const text = new TextEncoder().encode(JSON.stringify({ ...rest, id, dpopKey: dpopKey.privateJwk }));
      const sealed = new Uint8Array(await crypto.subtle.encrypt(seal(name, iv), box, text));
      db.run(`INSERT INTO dm_account (name, value, saved) VALUES (?, ?, ?)
        ON CONFLICT (name) DO UPDATE SET value = excluded.value, saved = excluded.saved`,
      name, `${base64url(iv)}.${base64url(sealed)}`, now());
    },
    async get(id) {
      const row = db.get("SELECT value, saved FROM dm_account WHERE name = ?", name);
      if (!row || (ends && row.saved + ends <= now())) return undefined;
      const [iv, sealed] = row.value.split(".").map((part) => Buffer.from(part, "base64url"));
      const { id: saved, dpopKey, ...rest } = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt(seal(name, iv), box, sealed)));
      return saved === id ? { ...rest, dpopKey: await JoseKey.fromJWK(dpopKey) } : undefined;
    },
    async del() {
      db.run("DELETE FROM dm_account WHERE name = ?", name);
    },
  });
  const sessions = store("session", {});
  // A lost connection is a TypeError, and the library takes one of those to mean
  // that the saved sign-in is broken, and deletes it. So it gets another kind.
  const calmly = (...request) => send(...request).catch(() => { throw new Error("No answer"); });
  const nonces = new Map();

  const client = new OAuthClient({
    clientMetadata,
    keyset: keys,
    responseMode: "query",
    allowHttp: local,
    fetch: calmly,
    safeFetch: calmly,
    stateStore: store("connecting", { ends: CONNECT_FOR }),
    sessionStore: sessions,
    dpopNonceCache: { get: (key) => nonces.get(key), set: (key, value) => void nonces.set(key, value), del: (key) => void nonces.delete(key) },
    // We only ever look up our own account, so a sign-in as anyone else fails.
    identityResolver: {
      async resolve(who) {
        if (who !== did) throw new Error("Not Talk Soon's account");
        return { did, didDoc: await identity.document(did), handle: "handle.invalid" };
      },
    },
    runtimeImplementation: {
      createKey: () => JoseKey.generate(["ES256"]),
      getRandomValues: (length) => crypto.getRandomValues(new Uint8Array(length)),
      digest: async (bytes, { name }) => new Uint8Array(await crypto.subtle.digest(name.replace("sha", "SHA-"), bytes)),
    },
  });

  const status = () => {
    const saved = db.get("SELECT saved FROM dm_account WHERE name = 'session'")?.saved;
    return { connected: saved !== undefined, renewed: saved ?? null };
  };

  return {
    metadata: () => clientMetadata,
    status,
    // Where to send the admin to say yes.
    connect: async () => (await client.authorize(did)).href,
    // With what the account's host sent back.
    async finish(params) {
      const { session } = await client.callback(new URLSearchParams(params));
      if (grantedAll((await session.getTokenSet(false)).scope)) return;
      await client.revoke(did);
      throw problem("The account's host didn't give Talk Soon access to its chats", { status: 409, code: "NoChatAccess" });
    },
    // Forgets it here even if the host doesn't answer.
    disconnect: async () => {
      await client.revoke(did).catch(() => {});
      await sessions.del();
    },

    // Does everything that takes time, then gives back a function that makes the
    // request straight away, once. It answers with whatever came back, even an
    // error, and throws if there was no clear answer.
    async prepare(method, name, input) {
      if (!METHODS.includes(name)) throw new Error("Not one of ours");
      if ((await isOn()) !== true) throw wait("SwitchedOff", 10 * MINUTE);
      if (!status().connected) throw wait("NotConnected", HOUR);
      await sessions.get(did).catch(() => { throw wait("CantOpen", HOUR); }); // The wrong key, say.
      try {
        await client.restore(did); // Renews it if it's about to end.
      } catch {
        throw status().connected ? wait("NoAnswer", 10 * MINUTE) : wait("NotConnected", HOUR);
      }
      const saved = await sessions.get(did);
      if (!saved) throw wait("NotConnected", HOUR);
      const { dpopKey, tokenSet } = saved;
      const url = new URL(`/xrpc/${name}`, tokenSet.aud);
      const htu = url.href;
      if (method === "GET") for (const [key, value] of Object.entries(input)) for (const one of [value].flat()) url.searchParams.append(key, one);
      const proof = await dpopKey.createJwt({ alg: "ES256", typ: "dpop+jwt", jwk: dpopKey.bareJwk }, {
        iat: Math.floor(Date.now() / 1000), jti: base64url(crypto.getRandomValues(new Uint8Array(16))), htm: method, htu,
        nonce: nonces.get(url.origin),
        ath: base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(tokenSet.access_token)))),
      });
      const request = {
        method,
        headers: {
          authorization: `DPoP ${tokenSet.access_token}`, dpop: proof, "atproto-proxy": CHAT,
          ...(method === "POST" && { "content-type": "application/json" }),
        },
        ...(method === "POST" && { body: JSON.stringify(input) }),
      };
      let used = false;
      return async (signal) => {
        if (used) throw new Error("Already sent");
        used = true;
        const res = await send(url, { ...request, signal });
        const nonce = res.headers.get("dpop-nonce");
        if (nonce) nonces.set(url.origin, nonce);
        const text = await res.text();
        let body = null;
        try {
          body = JSON.parse(text);
        } catch {}
        return { status: res.status, headers: res.headers, body };
      };
    },
  };
}
