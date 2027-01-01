import { formatDidKey, multibaseToBytes } from "@atproto/crypto";
import { refuseRedirects } from "./shared/requests.js";

// Looks up who a handle or DID belongs to. Every address here was chosen by
// someone else, so these requests are kept small, short and public-only.
const MAX = 64 * 1024;
const NOT_PUBLIC = /(^|\.)(localhost|local|internal|test|example|invalid|onion|alt|arpa)$/;
const isHost = (host) =>
  host.length <= 253 && /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9]$/.test(host) && !NOT_PUBLIC.test(host);

async function get(url, { send, headers }) {
  const res = await send(url, { headers, signal: AbortSignal.timeout(5000) });
  if (res.status !== 200) {
    await res.body?.cancel();
    throw new Error("Lookup failed");
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of res.body) {
    size += chunk.length;
    if (size > MAX) throw new Error("Lookup too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const isDid = (value) => typeof value === "string" && /^did:(plc:[a-z2-7]{24}|web:[a-z0-9.-]+)$/.test(value);

// Older documents name the kind of key in its type instead of in the key itself.
const OLDER = { EcdsaSecp256k1VerificationKey2019: "ES256K", EcdsaSecp256r1VerificationKey2019: "ES256" };
function didKey({ type, publicKeyMultibase }) {
  if (type === "Multikey") return `did:key:${publicKeyMultibase}`;
  if (!Object.hasOwn(OLDER, type)) throw new Error("Unknown kind of key");
  return formatDidKey(OLDER[type], multibaseToBytes(publicKeyMultibase));
}

// What someone typed or pasted, without spaces, the "@", or characters nobody can
// see. Some apps add those when a handle is copied.
export const tidyHandle = (typed) => String(typed ?? "").replace(/[\s\p{C}]/gu, "").replace(/^@/, "");

// `localHandles` is an account host on this computer that knows the made-up
// handles. Only for testing.
export function createIdentity({ plcUrl = "https://plc.directory", localHandles, fetch }) {
  const send = refuseRedirects(fetch);
  const document = async (did) => {
    if (!isDid(did)) throw new Error("Unknown kind of DID");
    const host = did.startsWith("did:web:") && did.slice(8);
    if (host && !isHost(host)) throw new Error("Not a public host");
    const doc = JSON.parse(await get(host ? `https://${host}/.well-known/did.json` : `${plcUrl}/${did}`, { send }));
    if (doc?.id !== did) throw new Error("Wrong DID");
    return doc;
  };
  const didOf = async (handle) => {
    if (localHandles)
      return JSON.parse(await get(`${localHandles}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`, { send })).did;
    if (!isHost(handle)) return null;
    const txt = await get(`https://cloudflare-dns.com/dns-query?type=TXT&name=_atproto.${handle}`, {
      send, headers: { accept: "application/dns-json" } }).then(JSON.parse).catch(() => null);
    const found = (txt?.Answer ?? []).map((a) => /^"?did=(did:[^"]+)"?$/.exec(a.data)?.[1]).filter(Boolean);
    if (found.length) return new Set(found).size === 1 ? found[0] : null;
    return (await get(`https://${handle}/.well-known/atproto-did`, { send })).trim();
  };
  return {
    document,
    // The DID for what someone typed, or null.
    async find(typed) {
      const who = tidyHandle(typed);
      if (isDid(who)) return who;
      const did = await didOf(who.toLowerCase()).catch(() => null);
      return isDid(did) ? did : null;
    },
    // The key that signs for this person, and their handle if it points back.
    // Asked for each time, so a replaced key stops working straight away.
    async person(did) {
      const doc = await document(did);
      const key = doc.verificationMethod?.find((m) => [`${did}#atproto`, "#atproto"].includes(m.id));
      if (key?.controller !== did || typeof key.publicKeyMultibase !== "string") throw new Error("No signing key");
      const handle = doc.alsoKnownAs?.find((a) => a.startsWith("at://"))?.slice(5).toLowerCase();
      const real = handle && (await didOf(handle).catch(() => null)) === did;
      return { key: didKey(key), handle: real ? handle : null };
    },
  };
}
