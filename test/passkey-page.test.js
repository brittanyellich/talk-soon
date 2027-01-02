import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { makePasskey, unlockAdmin } from "../public/passkey.js";
import { openDatabase } from "../src/node-database.js";
import { readPasskeys } from "../src/passkey-setting.js";
import { PASSKEY_TABLES, createPasskeys } from "../src/passkeys.js";
import { prepareSchema } from "../src/schema.js";
import { createSessions } from "../src/sessions.js";
import { ORIGIN, createPasskey } from "./made-up/passkey.js";

const ROBIN = `did:plc:${"a2".repeat(12)}`;
const buffer = (bytes) => Uint8Array.from(bytes).buffer; // Browsers give these.

// The page's side, run here with a made-up browser that has one passkey.
function browser(t, { passkey = createPasskey(ROBIN), algorithm = -7, key = passkey.key, refuses = false } = {}) {
  const b = { passkey, asked: [] };
  const answer = (kind, respond) => async (options) => {
    b.asked.push([kind, options]);
    if (refuses) throw new DOMException("The operation either timed out or was not allowed.", "NotAllowedError");
    return { type: "public-key", rawId: buffer(passkey.id), response: respond(options.publicKey) };
  };
  const before = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { credentials: {
    create: answer("create", ({ user }) => {
      b.account = user.id;
      return { getPublicKey: () => key && buffer(key), getPublicKeyAlgorithm: () => algorithm };
    }),
    get: answer("get", ({ challenge }) => {
      const { clientData, authenticatorData, signature } = passkey.respond(Buffer.from(challenge).toString("base64url"));
      return { clientDataJSON: buffer(clientData), authenticatorData: buffer(authenticatorData), signature: buffer(signature), userHandle: b.account ? buffer(b.account) : null };
    }),
  } } });
  t.after(() => Object.defineProperty(globalThis, "navigator", before));
  return b;
}

test("a passkey made in the browser opens Admin once its line is in the setting", async (t) => {
  const b = browser(t);
  const db = openDatabase();
  prepareSchema(db);
  db.exec(PASSKEY_TABLES);
  const sessions = createSessions({ db, now: Date.now });
  const cookie = sessions.open(ROBIN);
  let setting;
  const passkeys = createPasskeys({ db, now: Date.now, origin: ORIGIN, setting: () => setting });
  const api = async (method, path, input) => {
    const routes = { "POST /api/admin/passkey/start": () => passkeys.start(cookie, ROBIN), "POST /api/admin/passkey/unlock": () => passkeys.unlock(cookie, ROBIN, input) };
    return routes[`${method} ${path}`]();
  };

  const line = await makePasskey(ROBIN);
  assert.equal(line, b.passkey.line);
  assert.match(line, /^\S+$/);
  assert.equal(readPasskeys(line).passkeys[0].did, ROBIN);
  // Making one gives no access by itself.
  await assert.rejects(unlockAdmin(api), { code: "PasskeyRefused" });
  assert.equal(passkeys.isUnlocked(cookie, ROBIN), false);
  setting = line;
  assert.equal(await unlockAdmin(api), undefined);
  assert.equal(passkeys.isUnlocked(cookie, ROBIN), true);
});

test("it asks for the right kind of passkey, and a check of who's there", async (t) => {
  const b = browser(t);
  await makePasskey(ROBIN);
  await makePasskey(ROBIN);
  const [[, { publicKey: first }], [, { publicKey: second }]] = b.asked;
  assert.deepEqual(first.pubKeyCredParams, [{ type: "public-key", alg: -7 }]);
  assert.deepEqual(first.authenticatorSelection, { residentKey: "required", requireResidentKey: true, userVerification: "required" });
  assert.equal(first.attestation, "none");
  assert.deepEqual([first.rp, first.user.displayName], [{ name: "Talk Soon" }, "Talk Soon Admin"]);
  assert.match(first.user.name, /^Admin, .*\d/);
  assert.equal(first.challenge.length, 32);
  assert.notDeepEqual(first.challenge, second.challenge);
  // The same account, but a second one doesn't replace the first.
  assert.equal(first.user.id.length, 48);
  assert.deepEqual(first.user.id.slice(0, 32), second.user.id.slice(0, 32));
  assert.notDeepEqual(first.user.id, second.user.id);

  b.asked.length = 0;
  const sent = [];
  await unlockAdmin(async (...request) => (sent.push(request), { challenge: "-_-_".repeat(10) + "-_8" }));
  const [[kind, { publicKey }]] = b.asked;
  assert.deepEqual([kind, publicKey.userVerification], ["get", "required"]);
  assert.equal(Buffer.from(publicKey.challenge).toString("base64url"), "-_-_".repeat(10) + "-_8");
  assert.deepEqual(sent.map(([method, path]) => `${method} ${path}`), ["POST /api/admin/passkey/start", "POST /api/admin/passkey/unlock"]);
});

test("if the browser or the person says no, nothing is sent and the words are plain", async (t) => {
  browser(t, { refuses: true });
  await assert.rejects(makePasskey(ROBIN), { message: "No passkey was made. Try again." });
  const sent = [];
  await assert.rejects(unlockAdmin(async (method, path) => (sent.push(path), { challenge: "AAAA" })), { message: "No passkey was used, so Admin is still locked. Try again." });
  assert.deepEqual(sent, ["/api/admin/passkey/start"]);
});

test("a kind of passkey our server can't check gives no line", async (t) => {
  for (const options of [{ algorithm: -257 }, { key: null }]) {
    browser(t, options);
    await assert.rejects(makePasskey(ROBIN), { message: "Talk Soon can't use that kind of passkey. Try making it somewhere else." });
  }
});

test("if our server says no, the page says so too", async (t) => {
  browser(t);
  const refuse = (at) => async (method, path) => {
    if (path.endsWith(at)) throw new Error("No");
    return { challenge: "AAAA" };
  };
  for (const at of ["start", "unlock"]) await assert.rejects(unlockAdmin(refuse(at)), { message: "No" });
});

test("the page's file fits the site's rules for scripts", () => {
  const source = readFileSync(new URL("../public/passkey.js", import.meta.url), "utf8");
  assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML|document\.|eval|Function\(|\bimport\b/);
});
