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
  const sealed = async (name, id, { dpopKey, ...rest }) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const text = new TextEncoder().encode(JSON.stringify({ ...rest, id, dpopKey: dpopKey.privateJwk }));
    return `${base64url(iv)}.${base64url(new Uint8Array(await crypto.subtle.encrypt(seal(name, iv), box, text)))}`;
  };
  const save = (name, value) =>
    db.run(`INSERT INTO dm_account (name, value, saved) VALUES (?, ?, ?)
      ON CONFLICT (name) DO UPDATE SET value = excluded.value, saved = excluded.saved`, name, value, now());
  // `current` says whether this may still change what's saved.
  const store = (name, { ends, current = () => true }) => ({
    async set(id, session) {
      const value = await sealed(name, id, session);
      if (current()) save(name, value);
    },
    async get(id) {
      const row = db.get("SELECT value, saved FROM dm_account WHERE name = ?", name);
      if (!row || (ends && row.saved + ends <= now())) return undefined;
      const [iv, sealed] = row.value.split(".").map((part) => Buffer.from(part, "base64url"));
      const { id: saved, dpopKey, ...rest } = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt(seal(name, iv), box, sealed)));
      return saved === id ? { ...rest, dpopKey: await JoseKey.fromJWK(dpopKey) } : undefined;
    },
    async del() {
      if (current()) db.run("DELETE FROM dm_account WHERE name = ?", name);
    },
  });
  // A lost connection is a TypeError, and the library takes one of those to mean
  // that the saved sign-in is broken, and deletes it. So it gets another kind.
  const calmly = (...request) => send(...request).catch(() => { throw new Error("No answer"); });
  const nonces = new Map();

  const clientWith = (sessionStore) => new OAuthClient({
    clientMetadata,
    keyset: keys,
    responseMode: "query",
    allowHttp: local,
    fetch: calmly,
    safeFetch: calmly,
    stateStore: store("connecting", { ends: CONNECT_FOR }),
    sessionStore,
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

  // For the account that's connected now. After connecting again there's a new
  // one, and a renewal that was still on its way can't change what's saved.
  let connection = 0;
  const sessions = store("session", {});
  const clientFor = (mine) => clientWith(store("session", { current: () => mine === connection }));
  let client = clientFor(connection);

  const status = () => {
    const saved = db.get("SELECT saved FROM dm_account WHERE name = 'session'")?.saved;
    return { connected: saved !== undefined, renewed: saved ?? null };
  };

  return {
    did,
    metadata: () => clientMetadata,
    // Its host reads this to know who's asking.
    documents: local ? {} : { "/oauth/dm-client-metadata.json": clientMetadata },
    status,
    // Where to send the admin to say yes.
    async connect() {
      try {
        return (await client.authorize(did)).href;
      } catch {
        throw problem("We couldn't reach the account's host. Try again in a moment.", { status: 502, code: "Unreachable" });
      }
    },
    // With what the account's host sent back. The new sign-in is only kept in
    // memory until everything about it is right. So whatever goes wrong, the
    // connection we already had stays as it was. `allowed` is asked last.
    async finish({ state, iss, code, error }, allowed = () => true) {
      const params = Object.entries({ state, iss, code, error }).filter(([, value]) => typeof value === "string");
      const kept = new Map();
      const connecting = clientWith({ get: async (id) => kept.get(id), set: async (id, value) => void kept.set(id, value), del: async (id) => void kept.delete(id) });
      const { session } = await connecting.callback(new URLSearchParams(params)).catch((failure) => {
        throw failure.params?.get("error") === "access_denied"
          ? problem("The account didn't give permission, so nothing changed.", { status: 409, code: "Refused" })
          : problem("Connecting didn't finish, so nothing changed. Try again.", { status: 409, code: "NotFinished" });
      });
      const giveUp = async (failure) => {
        await connecting.revoke(did); // Doesn't fail if the host can't be reached.
        throw failure;
      };
      if (!grantedAll((await session.getTokenSet(false)).scope))
        await giveUp(problem("The account's host didn't give Talk Soon access to its chats, so nothing changed.", { status: 409, code: "NoChatAccess" }));
      const value = await sealed("session", did, kept.get(did));
      if (!allowed()) await giveUp(problem("Not found.", { status: 404, code: "NotFound" }));
      save("session", value);
      client = clientFor(++connection);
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
