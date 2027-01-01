import { createHash, randomBytes } from "node:crypto";
import { verifySignature } from "@atproto/crypto";
import { SIGN_IN_METHOD } from "./shared/permissions.js";

const HOURS = 60 * 60_000;
export const SESSION_LENGTH = 12 * HOURS;
const hash = (value) => createHash("sha256").update(value).digest("hex");
const refuse = () => Object.assign(new Error("Sign in again."), { status: 401, code: "SignInAgain" });

// Who's signed in to our server. Their account host vouches for them with a
// short-lived token, used once. After that a random cookie stands for them, and
// only its hash is kept.
export function createSessions({ db, now, service, identity }) {
  const tidy = () => {
    db.run("DELETE FROM sessions WHERE ends <= ?", now());
    db.run("DELETE FROM used_tokens WHERE ends <= ?", now());
  };

  // Gives the person's DID and handle, or refuses. Never says why. `expect` can
  // refuse whoever the token says it's from. That comes before looking them up,
  // so a stranger can't make us fetch an address they chose. `allow` can refuse them
  // once we know it's them, before anything is saved.
  async function check(token, expect = () => {}, allow = () => {}) {
    let head, body, parts;
    try {
      parts = token.split(".");
      [head, body] = parts.slice(0, 2).map((p) => JSON.parse(Buffer.from(p, "base64url").toString("utf8")));
    } catch {
      throw refuse();
    }
    const seconds = now() / 1000;
    const fine =
      parts.length === 3 && ["ES256", "ES256K"].includes(head?.alg) && (head.typ === undefined || head.typ === "JWT") &&
      body?.aud === service && body.lxm === SIGN_IN_METHOD &&
      Number.isFinite(body.exp) && Number.isFinite(body.iat) &&
      // A little slack, because the two clocks can differ.
      body.exp > seconds && body.exp <= seconds + 65 && body.iat <= seconds + 5 && body.exp - body.iat <= 60 &&
      typeof body.jti === "string" && body.jti.length >= 16 && body.jti.length <= 200 && typeof body.iss === "string";
    if (!fine) throw refuse();
    expect(body.iss);
    let person;
    try {
      person = await identity.person(body.iss);
      const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
      if (!(await verifySignature(person.key, signed, new Uint8Array(Buffer.from(parts[2], "base64url")), { jwtAlg: head.alg }))) throw refuse();
    } catch {
      throw refuse();
    }
    allow(body.iss);
    tidy();
    const first = db.get("INSERT INTO used_tokens (id, ends) VALUES (?, ?) ON CONFLICT DO NOTHING RETURNING 1",
      hash(`${body.iss}\n${body.jti}`), body.exp * 1000 + 60_000);
    if (!first) throw refuse();
    return { did: body.iss, handle: person.handle };
  }

  return {
    check,
    tidy,
    open(did) {
      const cookie = randomBytes(32).toString("base64url");
      db.run("INSERT INTO sessions (id, did, ends) VALUES (?, ?, ?)", hash(cookie), did, now() + SESSION_LENGTH);
      return cookie;
    },
    who: (cookie) => cookie && db.get("SELECT did FROM sessions WHERE id = ? AND ends > ?", hash(cookie), now())?.did,
    close: (cookie) => cookie && db.run("DELETE FROM sessions WHERE id = ?", hash(cookie)),
    closeAll: (did) => db.run("DELETE FROM sessions WHERE did = ?", did),
  };
}
