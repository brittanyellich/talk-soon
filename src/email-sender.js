// Sends email through Cloudflare. This runs there, so nothing here is only for
// Node. See "Sending" in docs/design.md.
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

// Not sent, and nothing is wrong with the message. All email waits this long.
const WAIT = {
  E_RATE_LIMIT_EXCEEDED: 10 * MINUTE,
  E_DAILY_LIMIT_EXCEEDED: HOUR,
  // Our account or domain isn't set up, or Cloudflare has paused it.
  E_SENDER_NOT_VERIFIED: HOUR,
  E_SENDER_DOMAIN_NOT_AVAILABLE: HOUR,
  E_SENDER_DOMAIN_NOT_CONFIGURED: HOUR,
  E_EMAIL_SENDING_NOT_READY: HOUR,
  E_ACCOUNT_SUSPENDED: HOUR,
  E_RECIPIENT_PLAN_RESTRICTED: HOUR,
};
// Not sent, and trying again won't help: the address, or the email itself.
const FINAL = new Set([
  "E_RECIPIENT_SUPPRESSED",
  "E_RECIPIENT_NOT_ALLOWED",
  "E_DELIVERY_FAILED",
  "E_VALIDATION_ERROR",
  "E_FIELD_MISSING",
  "E_TOO_MANY_RECIPIENTS",
  "E_TOO_MANY_ATTACHMENTS",
  "E_CONTENT_TOO_LARGE",
  "E_HEADER_NOT_ALLOWED",
  "E_HEADER_USE_API_FIELD",
  "E_HEADER_VALUE_INVALID",
  "E_HEADER_VALUE_TOO_LONG",
  "E_HEADER_NAME_INVALID",
  "E_HEADERS_TOO_LARGE",
  "E_HEADERS_TOO_MANY",
]);

const problem = (message, details) => Object.assign(new Error(message), details);
// Always a new error. Cloudflare's own message may have the address in it.
function explain(code) {
  if (typeof code === "string") {
    if (Object.hasOwn(WAIT, code)) return problem("Email has to wait", { refused: true, wait: WAIT[code], code });
    if (FINAL.has(code)) return problem("Email refused", { final: true, code });
  }
  // It may have gone out, so it's never sent again.
  return problem("No clear answer");
}

// For a problem before anything is handed over, so it clearly wasn't sent. One
// that already says what happened stays as it is.
const notSent = (error) =>
  error?.stopped || error?.refused || error?.final || error?.status
    ? error
    : problem("Nothing was sent", { refused: true, code: "NotReady" });

// `binding` is Cloudflare's. `allowed(address, did)` says whether this site may email
// an address at all: anywhere but the live site, that's only our own.
export function createEmailSender({ binding, allowed, timeout = 30_000 }) {
  if (typeof binding?.send !== "function") throw new Error("No way to send email");
  if (typeof allowed !== "function") throw new Error("Say who can be emailed");

  return {
    // `email` comes from emails.js.
    async send({ to, did, email, askLedger, stillAllowed }) {
      let message;
      try {
        if (allowed(to, did) !== true) throw problem("Not allowed here", { final: true, code: "NotAllowedHere" });
        const [, name, address] = email.from.match(/^(.+) <(.+)>$/);
        message = {
          to,
          from: { email: address, name },
          subject: email.subject,
          html: email.html,
          text: email.text,
          ...(email.headers && { headers: { ...email.headers } }),
          attachments: email.images.map(({ cid, name: filename, type, content }) =>
            ({ content, filename, type, disposition: "inline", contentId: cid })),
        };
        await askLedger();
        if (!stillAllowed()) throw problem("Stopped", { stopped: true });
      } catch (error) {
        throw notSent(error);
      }
      // From here on, only a clear answer counts as not sent.
      let timer;
      let result;
      try {
        result = await Promise.race([
          binding.send(message),
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("No answer")), timeout); }),
        ]);
      } catch (error) {
        throw explain(error?.code);
      } finally {
        clearTimeout(timer);
      }
      if (typeof result?.messageId !== "string" || !result.messageId) throw explain();
    },
    // Cloudflare has no way to look one up, so we can never prove it was sent.
    find: async () => false,
  };
}
