// Sends Bluesky DMs from Talk Soon's own account. See "Bluesky DM" in
// docs/design.md. `prepare` comes from dm-account.js.
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const PAGES = 5; // How far back to look for a message: 100 on each.

// Not sent, and trying again won't help: it's about this person.
const FINAL = new Set(["BlockedActor", "BlockedSubject", "MessagesDisabled", "NotFollowedBySender", "RecipientNotFound", "ConvoLocked"]);

const problem = (message, details) => Object.assign(new Error(message), details);
const wait = (code, time) => problem("DMs have to wait", { refused: true, wait: time, code });

// How long Bluesky asks us to slow down for.
function slowDown(headers, now) {
  const after = Number(headers.get("retry-after") ?? NaN) * 1000;
  if (after > 0) return after;
  const reset = Number(headers.get("ratelimit-reset") ?? NaN) * 1000 - now;
  return reset > 0 ? reset : HOUR;
}

export function createDmSender({ did: us, prepare, now = Date.now, timeout = 30_000 }) {
  const wantsNonce = ({ status, headers }) => status === 401 && /error="use_dpop_nonce"/.test(headers.get("www-authenticate") ?? "");
  // What an answer that isn't a success means. `sending` is for the message
  // itself: after a server error, that one may have gone out.
  const explain = (answer, { sending = false } = {}) => {
    const { status, body, headers } = answer;
    const named = typeof body?.error === "string" && /^[A-Za-z]{1,60}$/.test(body.error) ? body.error : `Http${status}`;
    if (status === 429) return wait("SlowDown", slowDown(headers, now()));
    if (wantsNonce(answer)) return problem("Refused", { refused: true, code: "NewNonce" });
    // 401 is about our sign-in. 403 may be about the person, and then everyone
    // else's DMs mustn't wait.
    if (status === 401) return wait(named, HOUR);
    // `maybeUs` is so that reminders.js notices if several people get one.
    if (status >= 400 && status < 500 && status !== 408)
      return problem("Refused", FINAL.has(named) ? { final: true, code: named } : { refused: true, code: named, ...(status === 403 && { maybeUs: true }) });
    if (sending) return problem("No clear answer");
    return [502, 503, 504].includes(status) ? wait(named, 10 * MINUTE) : problem("Refused", { refused: true, code: named });
  };
  // Asking for something never sends a message, so these can be asked again.
  const ask = async (name, input, again = true) => {
    const go = await prepare("GET", `chat.bsky.convo.${name}`, input);
    let answer;
    try {
      answer = await go(AbortSignal.timeout(timeout));
    } catch {
      throw wait("NoAnswer", 10 * MINUTE);
    }
    if (answer.status === 200 && answer.body) return answer.body;
    if (again && wantsNonce(answer)) return ask(name, input, false);
    throw explain(answer);
  };
  // The address is at the end. Without this, it's only text in some apps.
  const linkIn = (text) => {
    const at = text.search(/https?:\/\/\S+$/);
    if (at < 0) return {};
    const bytes = (value) => new TextEncoder().encode(value).length;
    return { facets: [{
      index: { byteStart: bytes(text.slice(0, at)), byteEnd: bytes(text) },
      features: [{ $type: "app.bsky.richtext.facet#link", uri: text.slice(at) }],
    }] };
  };

  return {
    // Whether this person's settings let us message them.
    canSend: async (did) => (await ask("getConvoAvailability", { members: [did] })).canChat === true,

    async send({ to, text, askLedger, stillAllowed }) {
      const { convo } = await ask("getConvoForMembers", { members: [to] });
      if (typeof convo?.id !== "string") throw problem("Refused", { refused: true, code: "NoConversation" });
      // All the waiting happens before this line and in `askLedger`.
      const go = await prepare("POST", "chat.bsky.convo.sendMessage", { convoId: convo.id, message: { text, ...linkIn(text) } });
      await askLedger();
      if (!stillAllowed()) throw problem("Stopped", { stopped: true });
      let answer;
      try {
        answer = await go(AbortSignal.timeout(timeout));
      } catch {
        throw problem("No clear answer");
      }
      if (answer.status !== 200) throw explain(answer, { sending: true });
      if (typeof answer.body?.id !== "string") throw problem("No clear answer");
    },

    // True only if the message is in our conversation with them. Looking doesn't
    // start one.
    async find(key) {
      const [did, letter] = key.split("/");
      const { convo } = await ask("getConvoAvailability", { members: [did] });
      if (typeof convo?.id !== "string") return false;
      let cursor;
      for (let page = 0; page < PAGES; page++) {
        const found = await ask("getMessages", { convoId: convo.id, limit: 100, ...(cursor && { cursor }) });
        for (const { sender, text } of found.messages ?? [])
          if (sender?.did === us && typeof text === "string" && text.endsWith(`/#/letter/${letter}`)) return true;
        cursor = found.cursor;
        if (!cursor) break;
      }
      return false;
    },
  };
}
