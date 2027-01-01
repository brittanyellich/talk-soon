// Runs inside Cloudflare's runtime: no request our server makes follows a redirect.
import { createIdentity } from "../../src/identity.js";
import { refuseRedirects } from "../../src/shared/requests.js";

const real = "did:plc:" + "a2".repeat(12);
const standIn = (path, value) =>
  fetch(`http://stand-in.test/${path}`, value && { method: "POST", body: JSON.stringify(value) }).then((res) => res.json());

export async function redirects() {
  const results = [];
  const check = (name, pass, detail) => results.push({ name, pass, detail });
  const online = createIdentity({});
  const kinds = {
    "a handle's DNS record": ["dns-query", () => online.find("robin.example.com")],
    "a handle's own site": ["atproto-did", () => online.find("robin.example.com")],
    "an account in the directory": ["plc.directory", () => online.person(real)],
    "an account on its own site": ["did.json", () => online.person("did:web:robin.example.com")],
  };
  for (const status of [301, 302, 303, 307, 308]) {
    for (const method of ["GET", "POST"]) {
      const send = (fetcher) => fetcher("https://moved.example.com/start", { method, ...(method === "POST" && { body: "made up" }) });
      // Without our rule it does follow, so this test could fail.
      await standIn("set", { status, kind: "moved" });
      await send((...a) => fetch(...a)).then((res) => res.text());
      check(`${status} ${method}: followed without our rule`, (await standIn("asked")).some((a) => a.includes("elsewhere")));
      await standIn("set", { status, kind: "moved" });
      const answer = await send(refuseRedirects()).then((res) => `answered ${res.status}`, (error) => error.name);
      const asked = await standIn("asked");
      check(`${status} ${method}: refused with it`, answer === "TypeError" && asked.length === 1 && !asked[0].includes("elsewhere"), { answer, asked });
    }
    for (const [what, [kind, look]] of Object.entries(kinds)) {
      await standIn("set", { status, kind });
      const answer = await look().then((found) => found, (error) => error.name);
      const asked = await standIn("asked");
      check(`${status} ${what}`, asked.some((a) => a.includes(kind)) && !asked.some((a) => a.includes("elsewhere")) && !String(answer).includes("b3b3"), { answer, asked });
    }
  }
  return results;
}

export default { fetch: async () => Response.json(await redirects()) };
