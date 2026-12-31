// Writes one page showing every email with made-up details. Sends nothing.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { addressChanged, confirmEmail, letterReady } from "./emails.js";

const APP = "http://localhost:4310";
const unsubscribeUrl = `${APP}/#/unsubscribe/made-up`;
const openUrl = `${APP}/#/letter/3kmadeupkey22`;
const EMAILS = {
  "Your letter is ready": letterReady({ openUrl, unsubscribeUrl, writtenOn: "2021-03-04" }),
  "Your letter is ready, date unknown": letterReady({ openUrl, unsubscribeUrl }),
  "Confirm your email": confirmEmail({ confirmUrl: `${APP}/#/confirm/made-up-Zk3vQ8sWm1xT5yRb7nLc2dHf9gJa4pUe6` }),
  "Address changed, sent to the old address": addressChanged({ settingsUrl: `${APP}/#/settings/reminders` }),
};
const VIEWS = [
  ["Computer", 640, {}],
  ["Computer, dark", 640, { dark: true }],
  ["Phone", 375, {}],
  ["Phone, dark", 375, { dark: true }],
  ["Pictures off", 375, { pictures: false }],
  ["Pictures off, dark", 375, { pictures: false, dark: true }],
];

const escape = (text) => text.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
function render({ html, images }, { dark = false, pictures = true }) {
  for (const { cid, type, file } of images)
    html = html.replaceAll(`cid:${cid}`, pictures ? `data:${type};base64,${readFileSync(file, "base64")}` : "data:,");
  return html
    .replace("(prefers-color-scheme: dark)", dark ? "all" : "not all")
    .replace("color-scheme: light dark;", `color-scheme: ${dark ? "dark" : "light"};`);
}

const page = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Talk Soon emails</title>
<style>
body { margin: 2rem; font: 1rem/1.5 system-ui, sans-serif; background: #ddd; color: #222; }
h2 { margin: 3rem 0 0; }
.views { display: flex; flex-wrap: wrap; gap: 1.5rem; align-items: flex-start; }
figure { margin: 0; max-width: 100%; }
iframe { display: block; max-width: 100%; border: 0; border-radius: 8px; background: #fff; }
pre { max-width: 40rem; padding: 1rem; border-radius: 8px; background: #fff; white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
<h1>Talk Soon emails</h1>
<p>Everything here is made up, nothing was sent, and the links don't go anywhere yet.</p>
${Object.entries(EMAILS).map(([name, email]) => `<h2>${escape(name)}</h2>
<p>From: ${escape(email.from)}<br>Subject: ${escape(email.subject)}</p>
<div class="views">
${VIEWS.map(([view, width, options]) => `<figure><figcaption>${view}</figcaption><iframe title="${escape(`${name}: ${view}`)}" width="${width}" height="700" srcdoc="${escape(render(email, options))}"></iframe></figure>`).join("\n")}
<figure><figcaption>Plain text</figcaption><pre>${escape(email.text)}</pre></figure>
</div>`).join("\n")}
<script>
for (const frame of document.querySelectorAll("iframe")) {
  const fit = () => { frame.height = 0; frame.height = frame.contentDocument.documentElement.scrollHeight; };
  frame.addEventListener("load", fit);
  fit();
}
</script>
</html>
`;
const folder = new URL("../data/", import.meta.url);
mkdirSync(folder, { recursive: true, mode: 0o700 });
const file = new URL("emails.html", folder);
writeFileSync(file, page);
console.log(`Open this in a browser: ${fileURLToPath(file)}`);
