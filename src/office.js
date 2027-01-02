import { createHmac } from "node:crypto";
import { JoseKey } from "@atproto/jwk-jose";
import { onlyPlain } from "./addresses.js";
import { isAdminDay } from "./admin-day.js";
import { readAdmins } from "./admins.js";
import { createDmAccount } from "./dm-account.js";
import { createDmSender } from "./dm-sender.js";
import { createEmailSender } from "./email-sender.js";
import { SENDING_DOMAIN } from "./emails.js";
import { createApp } from "./handler.js";
import { checkHealth } from "./health.js";
import { createOpening } from "./opening.js";
import { createRealSignIn } from "./real-sign-in.js";
import { createReminders } from "./reminders.js";
import { prepareSchema } from "./schema.js";
import { createSessions } from "./sessions.js";

// The online site, apart from what's only on Cloudflare: that's in worker.js.
// It has the main database, answers requests, and wakes itself up to send.
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const DAY = 24 * 60 * MINUTE;
// How long to rest after a problem, and when the ledger won't let us in.
const REST = MINUTE;
const CLOSED_REST = 10 * MINUTE;

const need = (env, name) => {
  if (typeof env[name] !== "string" || !env[name].trim()) throw new Error(`${name} is missing.`);
  return env[name];
};

// A limit that made no sense would mean no limit at all.
const needNumber = (env, name) => {
  const value = need(env, name);
  if (!/^[1-9]\d{0,8}$/.test(value)) throw new Error(`${name} has to be a whole number, 1 or more.`);
  return Number(value);
};

// The errors from reading a key can quote it, so none of them gets out.
async function readClientKey(text) {
  try {
    const key = JSON.parse(text);
    const both = await JoseKey.fromJWK(key);
    // Signs something, to see that both halves are there and belong together.
    await both.verifyJwt(await both.createJwt({ alg: "ES256" }, {}));
    if (typeof key.kid === "string" && key.kid) return key;
  } catch {}
  throw new Error("DM_CLIENT_KEY can't be read.");
}

// `env` has the settings and keys. Without one it needs, the site doesn't open,
// and a closed site sends nothing. Four can be missing:
//   ALLOWED_EMAILS   then no email goes out
//   ADMIN_OPEN_ON    then Admin is closed
//   FORCE_OFF        then nothing is forced off
//   OPEN_TO_EVERYONE then only the invite list counts: see opening.js
// The last three are read each time, not only when it opens.
//
// `alarms` has `get()` and `set(time)`. There's only ever one alarm, and while
// it's running `get()` gives null. `mail` is Cloudflare's way to send email.
export async function createOffice({ env, db, now, ledger, mail, identity, alarms, limits, read, fetch, log = console.error }) {
  const origin = need(env, "ORIGIN");
  // Who a sign-in token has to be made out to: our name, then which part of us.
  const service = `${need(env, "SERVICE_DID")}#talksoon`;
  const invited = readAdmins(need(env, "INVITED_DIDS"), "INVITED_DIDS");
  const admins = readAdmins(need(env, "ADMIN_DIDS"));
  const did = need(env, "DM_ACCOUNT_DID");
  const key = need(env, "LEDGER_KEY");
  const keyedWith = (key) => (label, value) => createHmac("sha256", key).update(JSON.stringify(["limits", label, value])).digest("base64url");
  const clientKey = await readClientKey(need(env, "DM_CLIENT_KEY"));

  const keys = {
    keyed: keyedWith(key),
    // While the ledger's key is being replaced, what the old one made still counts.
    keyedBefore: env.LEDGER_KEY_OLD ? keyedWith(env.LEDGER_KEY_OLD) : undefined,
  };
  prepareSchema(db);
  const opening = createOpening({ db, now, people: invited, emails: env.ALLOWED_EMAILS, setting: () => env.OPEN_TO_EVERYONE, ...keys });
  const { canReach } = opening;
  const sessions = createSessions({ db, now, service, identity });
  let reminders;
  const dmAccount = await createDmAccount({
    db, did, origin, clientKey, sessionKey: need(env, "DM_SESSION_KEY"), identity, now, fetch,
    isOn: async () => reminders.isOn("dm"),
  });
  reminders = createReminders({
    db, now, ledger, appUrl: origin, log, canReach, sendingDomain: SENDING_DOMAIN,
    forceOff: () => env.FORCE_OFF,
    emailsPerDay: needNumber(env, "EMAILS_PER_DAY"),
    ...keys,
    leaves: opening.leaves,
    deleted: (did) => {
      opening.leave(did);
      sessions.closeAll(did);
    },
    senders: {
      dm: createDmSender({ did, prepare: dmAccount.prepare, now }),
      email: createEmailSender({ binding: mail, allowed: (to, did) => canReach("email", to, did) }),
    },
  });
  const app = createApp({
    reminders, admins, dmAccount, limits, read, log,
    allows: onlyPlain,
    adminOpen: () => isAdminDay(env.ADMIN_OPEN_ON, now()),
    signIn: createRealSignIn({ origin, service, identity, sessions, opening, signedIn: reminders.signedIn,
      finishLeaving: (did) => reminders.finishLeaving(did, true) }),
    opening: opening.state,
    clock: { now },
  });
  const hosts = [new URL(origin).host];

  // Saved, because Cloudflare can start the office again at any time.
  const timeOf = (name) => db.get("SELECT at FROM times WHERE name = ?", name)?.at ?? 0;
  const keep = (name, at) =>
    db.run("INSERT INTO times (name, at) VALUES (?, ?) ON CONFLICT (name) DO UPDATE SET at = excluded.at", name, at);

  // When sending was paused for everyone, or null if it's on. Looked at after
  // every request and every run, so a new pause is saved straight away.
  const pausedAt = () => {
    if (reminders.isOn("email")) db.run("DELETE FROM times WHERE name = 'paused'");
    else if (!timeOf("paused")) keep("paused", now());
    return timeOf("paused") || null;
  };

  let running = 0;
  // The daily job is due a day after it last finished, and at once on a new site.
  // If it fails, it waits ten minutes before trying again.
  const nextDaily = () => Math.max(timeOf("tidied") + DAY, timeOf("tried") + 10 * MINUTE);
  // Makes sure the alarm is set for the next thing to do. One that's set for
  // sooner is left alone, unless it should have rung by now: then it's set again,
  // in case it was lost. After a problem, it's never sooner than the rest we need.
  async function setAlarm() {
    pausedAt();
    const next = () => Math.max(Math.min(reminders.nextDue() ?? Infinity, nextDaily()), timeOf("rest"), now());
    const set = await alarms.get();
    const at = next(); // After waiting, so it knows about anything newer.
    // During a run there's nothing to do: it's set again at the end.
    if (running || (set !== null && set >= timeOf("rest") && set <= at && set > now() - MINUTE)) return;
    keep("alarm", at);
    await alarms.set(at);
  }

  // Each part runs even if another fails. It only counts once all have worked.
  let daily;
  const runDaily = () => (daily ??= (async () => {
    keep("tried", now());
    let problem;
    for (const part of [reminders.settleChanges, reminders.tick, sessions.tidy])
      try {
        await part();
      } catch (error) {
        problem ??= error;
      }
    if (problem) throw problem;
    keep("tidied", now());
  })().finally(() => (daily = undefined)));

  // Never throws for a problem of ours. Cloudflare gives up on an alarm after a
  // few failures, and then nothing would be sent until the daily job.
  async function run(what, work) {
    running++;
    let rest = SECOND;
    try {
      await work();
    } catch (error) {
      rest = error?.closed ? CLOSED_REST : REST;
      log(`${what} failed: ${error?.name}`);
    } finally {
      running--;
    }
    keep("rest", Math.max(timeOf("rest"), now() + rest));
    await setAlarm();
    return rest === SECOND;
  }

  const trySetAlarm = async () => {
    try {
      await setAlarm();
    } catch (error) {
      log(`setting the alarm failed: ${error?.name}`);
    }
  };

  return {
    async answer(request) {
      const response = await app(request, hosts);
      // Whatever it changed may be due sooner than the alarm: a letter's date, a
      // switch, or the account our DMs come from. A new site starts here too.
      await trySetAlarm();
      return response;
    },
    // What Cloudflare says later about an email. True once it's dealt with.
    // False means it has to be given to us again.
    async emailEvent(event) {
      let done = false;
      try {
        await reminders.emailEvent(event);
        done = true;
      } catch (error) {
        log(`email event failed: ${error?.name}`);
      }
      await trySetAlarm();
      return done;
    },
    // One that was set before a problem can ring too soon. Then it's set again.
    alarm: () => (now() < timeOf("rest") ? setAlarm() : run("alarm", () => (now() >= nextDaily() ? runDaily() : reminders.tick()))),
    // Cloudflare runs this once a day, in case the alarm was ever lost.
    daily: () => run("daily job", runDaily),
    async health() {
      const started = now();
      let restoring;
      let took;
      try {
        restoring = await reminders.isRestoring();
        took = now() - started;
      } catch {}
      return checkHealth({
        now: now(), office: 0, ledger: took, restoring,
        alarm: (await alarms.get()) ?? (running ? timeOf("alarm") : null),
        tidied: timeOf("tidied") || null, oldestWaiting: reminders.oldestWaiting(), paused: pausedAt(),
      });
    },
  };
}
