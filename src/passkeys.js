import { createHash, randomBytes, verify } from "node:crypto";
import { readBytes, readPasskeys } from "./passkey-setting.js";

const MINUTE = 60_000;
export const UNLOCKED_FOR = 60 * MINUTE;
export const CHALLENGE_LASTS = 5 * MINUTE;
// How many unused challenges one sign-in can have. A new one replaces the oldest.
export const MOST_CHALLENGES = 5;

// Sessions and challenges are only kept as hashes. A session's is the same one
// that `sessions` has.
export const PASSKEY_TABLES = `
  CREATE TABLE passkey_challenges (
    id TEXT PRIMARY KEY, session TEXT NOT NULL, did TEXT NOT NULL, ends INTEGER NOT NULL) STRICT;
  CREATE INDEX passkey_challenges_session ON passkey_challenges (session);
  -- Which sign-ins Admin is open for, and a hash of the passkey that opened it.
  CREATE TABLE passkey_unlocks (
    session TEXT PRIMARY KEY, did TEXT NOT NULL, passkey TEXT NOT NULL, ends INTEGER NOT NULL) STRICT;`;

const sha256 = (value) => createHash("sha256").update(value).digest();
const hash = (value) => sha256(value).toString("hex");
// Always the same, so it never says which check failed.
const refuse = () => Object.assign(new Error("That passkey didn't work. Try again."), { status: 403, code: "PasskeyRefused" });

// Proof that an admin is really there, on top of signing in, being on the list
// and the day. `setting` gives ADMIN_PASSKEYS as it is now: it's read each time.
// Nothing here knows about sending.
export function createPasskeys({ db, now, origin, setting }) {
  const site = sha256(new URL(origin).hostname);
  const passkeysOf = (did) => readPasskeys(setting()).passkeys.filter((p) => p.did === did);
  // Signing out, signing in again and deleting the account all remove the
  // session, so everything here ends with it.
  const signedIn = (cookie, did) => typeof cookie === "string" && !!cookie && typeof did === "string" &&
    !!db.get("SELECT 1 FROM sessions WHERE id = ? AND did = ? AND ends > ?", hash(cookie), did, now());

  const tidy = () => {
    for (const table of ["passkey_challenges", "passkey_unlocks"])
      db.run(`DELETE FROM ${table} WHERE ends <= ? OR session NOT IN (SELECT id FROM sessions)`, now());
  };

  // The passkey that made this answer, or an error. The challenge has been
  // checked and used up by now.
  function check(did, said, clientData, { id, authenticatorData, signature, userHandle }) {
    const need = (fine) => {
      if (!fine) throw new Error("Refused");
    };
    need(said.type === "webauthn.get");
    need(said.origin === origin);
    need(said.crossOrigin === undefined || said.crossOrigin === false);
    // The site's hash, a byte of flags, then a counter. Passkeys that sync
    // between devices usually leave the counter at 0, so it's not checked.
    const data = readBytes(authenticatorData, 1024);
    need(data.length >= 37);
    need(data.subarray(0, 32).equals(site));
    need(data[32] & 0x01); // Someone was there,
    need(data[32] & 0x04); // and it checked who: a fingerprint, a face or a PIN.
    const passkey = passkeysOf(did).find((p) => p.id === id);
    need(passkey);
    // Starts with a hash of the account. The page adds something random.
    if (userHandle !== undefined && userHandle !== null) need(readBytes(userHandle, 64).subarray(0, 32).equals(sha256(did)));
    const signed = Buffer.concat([data, sha256(clientData)]);
    need(verify("sha256", signed, passkey.key, readBytes(signature, 72)) === true);
    return passkey;
  }

  return {
    tidy,
    // For the page: "broken" means the setting can't be read, and "none" that
    // this account has no passkey in it yet.
    state(did) {
      if (readPasskeys(setting()).broken) return "broken";
      return passkeysOf(did).length ? "ready" : "none";
    },
    start(cookie, did) {
      if (!signedIn(cookie, did)) throw refuse();
      tidy();
      const challenge = randomBytes(32).toString("base64url");
      const session = hash(cookie);
      db.run("INSERT INTO passkey_challenges (id, session, did, ends) VALUES (?, ?, ?, ?)", hash(challenge), session, did, now() + CHALLENGE_LASTS);
      db.run(`DELETE FROM passkey_challenges WHERE session = ? AND id NOT IN (
        SELECT id FROM passkey_challenges WHERE session = ? ORDER BY rowid DESC LIMIT ?)`, session, session, MOST_CHALLENGES);
      return { challenge };
    },
    // Opens Admin for this one sign-in, or refuses.
    unlock(cookie, did, answer) {
      if (!signedIn(cookie, did)) throw refuse();
      let clientData, said, challenge;
      try {
        clientData = readBytes(answer.clientData, 4096);
        said = JSON.parse(clientData.toString("utf8"));
        challenge = hash(said.challenge);
      } catch {
        throw refuse();
      }
      // Checked and used up in one go, before anything else. So a failed try
      // can't be repeated, and two at once can't both use it.
      const first = db.get("DELETE FROM passkey_challenges WHERE id = ? AND session = ? AND did = ? AND ends > ? RETURNING 1", challenge, hash(cookie), did, now());
      if (!first) throw refuse();
      let passkey;
      try {
        passkey = check(did, said, clientData, answer);
      } catch {
        throw refuse();
      }
      db.run(`INSERT INTO passkey_unlocks (session, did, passkey, ends) VALUES (?, ?, ?, ?)
        ON CONFLICT (session) DO UPDATE SET did = excluded.did, passkey = excluded.passkey, ends = excluded.ends`,
        hash(cookie), did, hash(passkey.text), now() + UNLOCKED_FOR);
    },
    // True or false, straight away, with nothing remembered from the last time.
    // Ask on every Admin request, and again after anything that waits. Asking
    // never makes the hour longer.
    isUnlocked(cookie, did) {
      if (!signedIn(cookie, did)) return false;
      const unlock = db.get("SELECT passkey FROM passkey_unlocks WHERE session = ? AND did = ? AND ends > ?", hash(cookie), did, now());
      return !!unlock && passkeysOf(did).some((p) => hash(p.text) === unlock.passkey);
    },
    // When an account is deleted.
    forget(did) {
      for (const table of ["passkey_challenges", "passkey_unlocks"]) db.run(`DELETE FROM ${table} WHERE did = ?`, did);
    },
  };
}
