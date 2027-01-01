// Cloudflare tells us afterwards how an email went. This picks out the two
// things that mean an address shouldn't be emailed again.
const PREFIX = "cf.email.sending.message.";
// The mailbox doesn't exist, the address isn't valid, it has moved, or it takes
// no email. Any other refusal can be about us, or a full mailbox. If our own
// domain were blocked, going by those would remove everyone's address.
const NO_MAILBOX = ["5.1.1", "5.1.3", "5.1.6", "5.1.10"];

// Gives `{ address, at }` if the address is gone for good, or the person marked
// an email as spam. Otherwise null, also for anything we can't read, and for
// emails from any domain but ours. Other apps can share the account.
export function goneForGood(event, sendingDomain) {
  const { type, source, payload, metadata } = event ?? {};
  if (!sendingDomain || source?.domain !== sendingDomain) return null;
  const missing = type === `${PREFIX}bounced` && payload?.bounce?.type === "hard" &&
    NO_MAILBOX.includes(payload.delivery?.smtpEnhancedStatusCode);
  if (!missing && type !== `${PREFIX}complained`) return null;
  const address = payload?.recipient;
  const at = typeof metadata?.eventTimestamp === "string" ? Date.parse(metadata.eventTimestamp) : NaN;
  return typeof address === "string" && address && Number.isFinite(at) ? { address, at } : null;
}

// How long to wait before each new try, in seconds. Cloudflare tries an event
// again 3 times and then deletes it, so together these cover half a day.
const WAITS = [60, 60 * 60, 12 * 60 * 60];

// Goes through the events Cloudflare's queue gives us. `tell(event)` gives true
// once that one is dealt with. Nothing is thrown, because Cloudflare logs that
// and would give us the whole batch again. An error's message may have an
// address in it, so only its name is logged.
export async function readEvents(messages, tell, log = console.error) {
  for (const message of messages) {
    let done = false;
    try {
      done = (await tell(message.body)) === true;
    } catch (error) {
      log(`email event failed: ${error?.name}`);
    }
    if (done) message.ack();
    else message.retry({ delaySeconds: WAITS[message.attempts - 1] ?? WAITS.at(-1) });
  }
}
