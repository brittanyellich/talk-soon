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
