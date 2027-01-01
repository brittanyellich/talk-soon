// How many requests we answer. This runs on Cloudflare too, so nothing here is
// only for Node.
//
// A counter has one function, `limit({ key })`, and gives `{ success }`. That's
// the same as Cloudflare's, whose counts are approximate and separate in each
// of its locations. We never save or log an internet address.
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// How many a minute. On Cloudflare, the wrangler files have the same numbers.
export const LIMITS = {
  SIGN_IN_STARTS: 10,
  SIGN_IN_FINISHES: 20,
  ACCOUNT_REQUESTS: 300,
  ALL_REQUESTS: 600,
};
const SIGN_INS = {
  "POST /api/sign-in": "SIGN_IN_STARTS",
  "POST /api/session": "SIGN_IN_FINISHES",
};
const SWITCHES = ["/api/delivery", "/api/dm", "/api/reminder/on", "/api/admin/switch"];

// `retryAfter` is in seconds.
const tooMany = (message, retryAfter) =>
  Object.assign(new Error(message), { status: 429, code: "TooManyTries", retryAfter });

// What to count a visitor by, or nothing if we can't tell. Only Cloudflare can
// set this header. Visitors can write anything they like in x-forwarded-for.
export function visitor(request) {
  const address = request.headers.get("cf-connecting-ip") ?? "";
  if (/^\d+\.\d+\.\d+\.\d+$/.test(address)) return URL.parse(`http://${address}`)?.hostname === address ? address : null;
  if (!/^[0-9a-f:.]+$/i.test(address) || !address.includes(":")) return null;
  // The URL parser checks it and writes it one way, such as [2001:db8::1].
  const host = URL.parse(`http://[${address}]`)?.hostname;
  if (!host) return null;
  const [start, end] = host.slice(1, -1).split("::").map((half) => (half ? half.split(":") : []));
  const parts = end ? [...start, ...Array(8 - start.length - end.length).fill("0"), ...end] : start;
  // An IPv4 address written as IPv6.
  if (parts.slice(0, 5).every((part) => part === "0") && parts[5] === "ffff")
    return parts.slice(6).flatMap((part) => [parseInt(part, 16) >> 8, parseInt(part, 16) & 255]).join(".");
  // One home can have every address that starts with the same half.
  return `${parts.slice(0, 4).join(":")}::/64`;
}

export function createLimits({ counters, log = console.error }) {
  // True or false, or nothing if the counter is missing or doesn't work.
  const allowed = async (name, key) => {
    try {
      const { success } = await counters[name].limit({ key });
      if (typeof success === "boolean") return success;
    } catch {
      // The error could hold the key, so it isn't logged.
    }
    log(`limit not working: ${name}`);
  };
  const refuse = () => tooMany("Too many tries. Wait a minute and try again.", 60);

  return {
    // For every request, before anything else, so a refusal says nothing about
    // who's invited.
    async request(request) {
      const who = visitor(request);
      if (who && (await allowed("ALL_REQUESTS", who)) === false) throw refuse();
      const signIn = `${request.method} ${new URL(request.url).pathname}`;
      if (!Object.hasOwn(SIGN_INS, signIn)) return;
      const fine = who ? await allowed(SIGN_INS[signIn], who) : undefined;
      if (fine === false) throw refuse();
      if (!fine)
        throw Object.assign(new Error("Signing in isn't working right now. Try again in a few minutes."), { status: 503, code: "TryLater" });
    },

    // For someone signed in, once we know what they're asking for. Turning
    // things off, deleting and signing out always get through.
    async account(did, method, path, input) {
      if (method === "DELETE" || (method === "PUT" && SWITCHES.includes(path) && input?.on === false)) return;
      if ((await allowed("ACCOUNT_REQUESTS", did)) === false) throw refuse();
      if (method !== "PUT" || path !== "/api/dm") return;
      // Turning DMs on asks Bluesky about their chat settings, so it has a
      // smaller limit: 10 a minute for each person. An account's DID never
      // looks like an internet address, so it can share that counter.
      const fine = await allowed("SIGN_IN_STARTS", did);
      if (fine === false) throw refuse();
      if (!fine)
        throw Object.assign(new Error("We can't check your Bluesky chat settings right now. Try again later."), { status: 503, code: "TryLater" });
    },
  };
}

// The same counters in memory, for running on this computer. They start again
// every minute.
export const memoryCounters = (now = Date.now) =>
  Object.fromEntries(Object.entries(LIMITS).map(([name, most]) => {
    const counts = new Map();
    let minute;
    return [name, {
      async limit({ key }) {
        const current = Math.floor(now() / MINUTE);
        if (current !== minute) counts.clear();
        minute = current;
        const count = counts.get(key) ?? 0;
        if (count >= most) return { success: false };
        counts.set(key, count + 1);
        return { success: true };
      },
    }];
  }));

// Confirmation emails go to an address nobody has confirmed yet, so these
// limits are exact. Each row in `confirmation_emails` has the time, and keyed
// hashes of the account and the address.
const CONFIRMATIONS = [
  { column: "person", most: 3, within: HOUR },
  { column: "person", most: 5, within: DAY },
  { column: "address", most: 3, within: DAY },
];
// For the whole site. Never more than half of what the email service sends in a
// day, so there's always room for reminders.
const EVERYONE = 100;

// Counts one confirmation email, or refuses it. Call it inside `db.together`,
// before the ledger hears about the new address: after that, a refusal would
// lose the old one. `hash(label, value)` can't be async, because `together`
// can't wait. `emailsPerDay` is the email service's limit. If that's missing or
// makes no sense, the limit for the whole site is still 100.
export function countConfirmation(db, { did, email, now, hash, emailsPerDay, dms = false }) {
  const half = Number.isSafeInteger(emailsPerDay) && emailsPerDay > 0 ? Math.max(1, Math.floor(emailsPerDay / 2)) : EVERYONE;
  const limits = [...CONFIRMATIONS, { most: Math.min(EVERYONE, half), within: DAY }];
  const row = {
    person: hash("confirmation-email/person", did),
    address: hash("confirmation-email/address", email.trim().toLowerCase()),
  };
  if (!Object.values(row).every((value) => typeof value === "string" && value)) throw new Error("No hash");
  // The oldest one that still fills each limit. There's room again when it's
  // too old to count.
  const free = limits.map(({ column, most, within }) => {
    const filling = db.get(
      `SELECT sent FROM confirmation_emails WHERE sent > ? ${column ? `AND ${column} = ?` : ""}
       ORDER BY sent DESC LIMIT 1 OFFSET ${most - 1}`,
      now - within, ...(column ? [row[column]] : []));
    return filling ? filling.sent + within : 0;
  });
  const wait = Math.max(...free) - now;
  if (wait > 0) {
    const minutes = Math.ceil(wait / MINUTE);
    const when = minutes === 1 ? "a minute" : minutes < 60 ? `${minutes} minutes` : minutes === 60 ? "an hour" : `${Math.ceil(minutes / 60)} hours`;
    if (free.at(-1) > now)
      throw tooMany(`We've sent all the confirmation emails we can for now. Try again in ${when}.${dms ? " Bluesky DMs still work." : ""}`, Math.ceil(wait / 1000));
    // Doesn't say which limit: it could be about someone else's tries.
    throw tooMany(`Too many confirmation emails. Try again in ${when}.`, Math.ceil(wait / 1000));
  }
  db.run("INSERT INTO confirmation_emails (person, address, sent) VALUES (?, ?, ?)", row.person, row.address, now);
}

// For the daily tidy. Deleting an account leaves these alone, or deleting and
// signing up again would reset the limits.
export const tidyConfirmations = (db, now) => db.run("DELETE FROM confirmation_emails WHERE sent <= ?", now - DAY);
