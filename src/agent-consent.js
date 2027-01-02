import { createHash } from "node:crypto";
import { AGENT_ACCESS, AGENT_PRIVACY } from "./shared/agent-words.js";
import { esc } from "./vendor/for-agents.js";

// The pages someone sees while connecting an agent. There's no script in any of them.
//
// Inside the page, so that nothing else has to load. The colors match style.css.
const STYLE = `
:root { color-scheme: light dark; }
body { margin: 0 auto; padding: 2rem 0; width: min(34rem, 90%); background: light-dark(#f8f4eb, #1d1b18); color: light-dark(#302920, #f0e9dc); font: 1rem/1.55 system-ui, sans-serif; overflow-wrap: anywhere; }
h1, .name { font-family: Georgia, "Iowan Old Style", serif; font-weight: 600; }
.name, a { color: light-dark(#99372a, #f0998c); }
.name { font-size: 1.5rem; }
h1 { font-size: 1.5rem; line-height: 1.25; margin: 2rem 0 0.75rem; }
label { display: block; font-weight: 600; }
input { box-sizing: border-box; width: 100%; min-height: 2.75rem; padding: 0.55rem 0.75rem; border: 1px solid light-dark(#857a6c, #93897b); border-radius: 0.5rem; background: light-dark(#ffffff, #282520); color: inherit; font: inherit; }
button { min-height: 2.75rem; margin: 1rem 0.5rem 0 0; padding: 0.55rem 1.1rem; border: 1px solid light-dark(#99372a, #f0998c); border-radius: 0.5rem; background: light-dark(#99372a, #f0998c); color: light-dark(#ffffff, #2a100c); font: inherit; cursor: pointer; }
button.quiet { background: none; color: light-dark(#99372a, #f0998c); }
:focus-visible { outline: 3px solid light-dark(#99372a, #f0998c); outline-offset: 2px; }
`;
const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  // Not "no-referrer": browsers would then send the form's origin as "null",
  // and we check it.
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "content-security-policy": `default-src 'none'; style-src 'sha256-${createHash("sha256").update(STYLE).digest("base64")}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
};
const page = (status, title, content, { head = "", headers } = {}) =>
  new Response(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${head}<title>${title} · Talk Soon</title>
<style>${STYLE}</style>
</head>
<body>
<div class="name">Talk Soon</div>
<main>
<h1>${title}</h1>
${content}
</main>
</body>
</html>
`, { status, headers: { ...HEADERS, ...headers } });

// Where the person goes at the end. The agent chose its own name, so this is the
// only part of who it is that we know.
export const onThisDevice = ({ hostname }) => ["localhost", "127.0.0.1", "[::1]"].includes(hostname);
const destination = (redirect) => {
  const url = new URL(redirect);
  return onThisDevice(url) ? "an app on this device" : `<strong>${esc(url.host)}</strong>`;
};

export const consentPage = ({ name, redirect, proof, who = "", problem, status = 200, headers }) =>
  page(status, "Connect an agent to your letters?", `<p>An agent that calls itself <strong>${esc(name)}</strong> wants to connect to Talk Soon. We haven't checked who it really is.</p>
<p>When you finish, you'll go to ${destination(redirect)}. If you didn't just ask to connect an agent, choose Cancel.</p>
<p>${esc(AGENT_ACCESS)}</p>
${AGENT_PRIVACY.map((text) => `<p>${esc(text)}</p>`).join("\n")}
<form method="post">
<input type="hidden" name="proof" value="${esc(proof)}">
<label for="who">Your handle</label>
${problem ? `<p id="problem" role="alert">${esc(problem)}</p>\n` : ""}<input id="who" name="who" value="${esc(who)}" autocomplete="username" autocapitalize="none" spellcheck="false"${problem ? ' aria-invalid="true" aria-describedby="problem"' : ""}>
<p>Next, your account host will ask you to approve this.</p>
<button name="choice" value="continue">Continue</button>
<button name="choice" value="cancel" class="quiet">Cancel</button>
</form>`, { headers });

// A page that moves on by itself. Browsers can apply form-action to a redirect
// that follows a form, so a plain redirect to another site could be blocked.
export const onwardPage = (url) =>
  page(200, "One moment", `<p><a href="${esc(url)}">Continue</a></p>`, { head: `<meta http-equiv="refresh" content="0; url=${esc(url)}">\n` });

export const problemPage = (status, text, headers) => page(status, "That didn't work", `<p>${esc(text)}</p>`, { headers });
