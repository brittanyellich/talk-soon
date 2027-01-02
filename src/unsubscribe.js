import { createHash } from "node:crypto";

// The page an email's unsubscribe link opens, and the answer when someone uses
// it. Mail apps can also send the same request themselves (RFC 8058). The link
// is the proof, so nothing here reads a cookie or a sign-in, or says whose link
// it is. Never log the address of these requests: it has the token in it.
export const UNSUBSCRIBE = "/unsubscribe";
const FIELD = "List-Unsubscribe";
const VALUE = "One-Click";
const MAX_BODY = 10_000;

// Inside the page, so that nothing else has to load. The colors match style.css.
const STYLE = `
:root { color-scheme: light dark; }
body { margin: 0 auto; padding: 2rem 0; width: min(34rem, 90%); background: light-dark(#f8f4eb, #1d1b18); color: light-dark(#302920, #f0e9dc); font: 1rem/1.55 system-ui, sans-serif; }
h1, .name { font-family: Georgia, "Iowan Old Style", serif; font-weight: 600; }
.name { color: light-dark(#99372a, #f0998c); font-size: 1.5rem; }
h1 { font-size: 1.5rem; line-height: 1.25; margin: 2rem 0 0.75rem; overflow-wrap: anywhere; }
button { min-height: 2.75rem; padding: 0.55rem 1.1rem; border: 1px solid light-dark(#99372a, #f0998c); border-radius: 0.5rem; background: light-dark(#99372a, #f0998c); color: light-dark(#ffffff, #2a100c); font: inherit; cursor: pointer; }
:focus-visible { outline: 3px solid light-dark(#99372a, #f0998c); outline-offset: 2px; }
`;
const HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "cache-control": "no-store",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "content-security-policy": `default-src 'none'; style-src 'sha256-${createHash("sha256").update(STYLE).digest("base64")}'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`,
};
// With no address of its own, the form goes back to the link it came from. So
// the page is the same for every link, and can't show whether one still works.
const FORM = `<form method="post"><input type="hidden" name="${FIELD}" value="${VALUE}"><button>Unsubscribe</button></form>`;
const page = (status, title, text, { form = false, headers } = {}) =>
  new Response(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Talk Soon</title>
<style>${STYLE}</style>
</head>
<body>
<div class="name">Talk Soon</div>
<main>
<h1>${title}</h1>
<p>${text}</p>
${form ? FORM : ""}
</main>
</body>
</html>
`, { status, headers: { ...HEADERS, ...headers } });

// Whether the request really asks to unsubscribe. Mail apps may send either
// kind of form.
async function asks(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.length;
    if (size > MAX_BODY) return false;
    chunks.push(chunk);
  }
  try {
    // Refuses anything but those two kinds.
    const form = await new Response(new Blob(chunks), { headers: { "content-type": request.headers.get("content-type") ?? "" } }).formData();
    return form.get(FIELD) === VALUE;
  } catch {
    return false;
  }
}

// `unsubscribe(token)` gives false if the link isn't in use. It throws if it
// can't be sure the address is gone.
export async function answerUnsubscribe(request, { unsubscribe, log = () => {} }) {
  // Opening the link changes nothing: mail scanners open links too.
  if (request.method === "GET")
    return page(200, "Unsubscribe", "We'll stop emailing letter reminders to this address and delete it from Talk Soon. Your letters stay in your account.", { form: true });
  if (request.method !== "POST")
    return page(405, "That didn't work", "Open the link in your email again.", { headers: { allow: "GET, POST" } });
  if (!(await asks(request)))
    return page(400, "That didn't work", "Use the button to unsubscribe.", { form: true });
  let done;
  try {
    done = await unsubscribe(new URL(request.url).searchParams.get("t"));
  } catch (error) {
    log(`unsubscribe failed: ${error?.name}`);
    return page(503, "That didn't work just now", "We may still email this address. Try again in a minute.", { form: true, headers: { "retry-after": "60" } });
  }
  return done
    ? page(200, "You're unsubscribed", "We've deleted this address and won't email it any more letter reminders. One that's already on its way may still arrive. Your letters are still in your account.")
    : page(410, "This link isn't in use any more", "Sign in to see where your reminders go.");
}
