// A made-up internet for the whole site on Cloudflare's runtime: Cloudflare's
// login, the account directory, and one account. The keys are made for each run.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { P256Keypair } from "@atproto/crypto";

const ROBIN = "did:plc:" + "a2".repeat(12);
const LOGINS = { admin: "a1".repeat(32), site: "b2".repeat(32) };
const KIND = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" };
const login = await crypto.subtle.generateKey({ ...KIND, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) }, true, ["sign", "verify"]);
const jwk = { ...(await crypto.subtle.exportKey("jwk", login.publicKey)), kid: "one", use: "sig" };
const robin = await P256Keypair.create();
const part = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
const made = {
  // What Cloudflare's login adds to a request it lets in.
  async login(which) {
    const at = Math.floor(Date.now() / 1000);
    const text = `${part({ alg: "RS256", kid: "one", typ: "JWT" })}.${part({
      aud: [LOGINS[which]], iss: "https://made-up.cloudflareaccess.com", type: "app", sub: "made-up-person", iat: at, nbf: at, exp: at + 900 })}`;
    return `${text}.${Buffer.from(await crypto.subtle.sign(KIND, login.privateKey, new TextEncoder().encode(text))).toString("base64url")}`;
  },
  // What Robin's account host gives the browser.
  async proof() {
    const at = Math.floor(Date.now() / 1000);
    const text = `${part({ alg: "ES256", typ: "JWT" })}.${part({
      iss: ROBIN, aud: "did:web:talksoon.at#talksoon", lxm: "at.talksoon.signIn", iat: at, exp: at + 60, jti: randomBytes(16).toString("hex") })}`;
    return `${text}.${Buffer.from(await robin.sign(new TextEncoder().encode(text))).toString("base64url")}`;
  },
};

createServer(async (req, res) => {
  const url = `${req.headers.host}${decodeURIComponent(req.url)}`;
  const [, what, which] = /^127\.0\.0\.1:4491\/(login|proof)\/?(\w*)$/.exec(url) ?? [];
  if (what) return res.end(await made[what](which));
  if (url === "made-up.cloudflareaccess.com/cdn-cgi/access/certs") return res.end(JSON.stringify({ keys: [jwk] }));
  if (url === `plc.directory/${ROBIN}`)
    return res.end(JSON.stringify({ id: ROBIN, alsoKnownAs: [], verificationMethod: [
      { id: `${ROBIN}#atproto`, type: "Multikey", controller: ROBIN, publicKeyMultibase: robin.did().slice("did:key:".length) }] }));
  res.writeHead(404).end("Nobody is here");
}).listen(4491, "127.0.0.1");
