import { createPublicKey } from "node:crypto";
import { readAdmins } from "./admins.js";

// How every P-256 public key starts, before its 64 bytes. It includes how long
// the key is.
const P256 = Buffer.from("3059301306072a8648ce3d020106082a8648ce3d03010703420004", "hex");
const MOST = 10_000;

// Bytes from base64url, or an error. `most` is how many there can be. There's
// only one right way to write them, so the same bytes can't look like two things.
export function readBytes(text, most) {
  if (typeof text !== "string" || !text || text.length > Math.ceil((most * 4) / 3)) throw new Error("Not the right size");
  const bytes = Buffer.from(text, "base64url");
  if (bytes.toString("base64url") !== text) throw new Error("Not base64url");
  return bytes;
}

function readEntry(text) {
  const [did, id, key, ...more] = text.split("/");
  const der = readBytes(key, 91);
  readBytes(id, 1023);
  if (more.length || !readAdmins(did).has(did) || !der.subarray(0, 27).equals(P256)) throw new Error("Not a passkey");
  return { did, id, key: createPublicKey({ key: der, format: "der", type: "spki" }), text };
}

// Reads ADMIN_PASSKEYS: who can open Admin, and with which passkeys. Each entry
// is `did/credential ID/public key`, with a space, comma or new line between
// entries. Nothing in it is private, but it decides who gets in.
//
// One bad entry makes all of it broken, and then no passkey counts. This never
// throws, so a typo can't close the site, and never says what the value was.
export function readPasskeys(value) {
  const broken = { broken: true, passkeys: [] };
  if (value === undefined || value === null) return { broken: false, passkeys: [] };
  try {
    if (value.length > MOST) return broken;
    const passkeys = value.split(/[\s,]+/).filter(Boolean).map(readEntry);
    const different = (part) => new Set(passkeys.map((p) => p.text.split("/")[part])).size === passkeys.length;
    return different(1) && different(2) ? { broken: false, passkeys } : broken;
  } catch {
    return broken;
  }
}
