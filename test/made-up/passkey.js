// A made-up device that makes passkeys and answers with them, as a browser
// would. Every key is made for each run.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";

export const ORIGIN = "https://talksoon.at";
const sha256 = (value) => createHash("sha256").update(value).digest();
const text = (bytes) => Buffer.from(bytes).toString("base64url");

export function createPasskey(did) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const id = randomBytes(20);
  const key = publicKey.export({ format: "der", type: "spki" });
  const account = Buffer.concat([sha256(did), randomBytes(16)]);
  // The parts of an answer, as bytes. `said` changes what the browser says, and
  // the rest what the device does.
  const respond = (challenge, { said = {}, site = "talksoon.at", flags = 0x05, count = 0, extra = [], length } = {}) => {
    const clientData = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge, origin: ORIGIN, crossOrigin: false, ...said }));
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(count);
    const authenticatorData = Buffer.concat([sha256(site), Buffer.from([flags]), counter, Buffer.from(extra)]).subarray(0, length);
    return { clientData, authenticatorData, signature: sign("sha256", Buffer.concat([authenticatorData, sha256(clientData)]), privateKey) };
  };
  return {
    id, key, account, respond,
    line: `${did}/${text(id)}/${text(key)}`,
    // What the page sends to our server.
    answer: (challenge, change) => ({
      id: text(id), userHandle: text(account),
      ...Object.fromEntries(Object.entries(respond(challenge, change)).map(([name, value]) => [name, text(value)])),
    }),
  };
}
