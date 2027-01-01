import { checkHealth } from "./health.js";

// Answers /health, and passes everything else on. This runs in front of the
// office, so it has an answer even if the office doesn't.
const MINUTE = 60_000;
const ANSWER_WITHIN = 5000;

// `health` asks the office how things are going. `host` is the site's address.
export function createSiteHealth({ host, health, office, now = Date.now }) {
  let kept = { until: 0 };
  // Only the short answer. The reasons stay inside.
  async function howItIs() {
    let timer;
    try {
      const { status, text } = await Promise.race([
        health(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("No answer")), ANSWER_WITHIN); }),
      ]);
      return { status, text };
    } catch {
      const { status, text } = checkHealth({ now: now() });
      return { status, text };
    } finally {
      clearTimeout(timer);
    }
  }
  return async (request) => {
    const isHealth = ["GET", "HEAD"].includes(request.method) && new URL(request.url).pathname === "/health" && request.headers.get("host") === host;
    if (!isHealth) return office(request);
    // Kept for a minute, so many requests can't keep the office busy.
    if (now() >= kept.until) kept = { ...(await howItIs()), until: now() + MINUTE };
    return new Response(request.method === "HEAD" ? null : kept.text, {
      status: kept.status,
      headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" },
    });
  };
}
