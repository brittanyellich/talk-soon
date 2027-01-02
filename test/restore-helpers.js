// A made-up office and ledger on this computer, with a stand-in for Cloudflare's
// recovery: it keeps copies of the office's file, and swaps one in at a restart.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLedger } from "../src/ledger.js";
import { openDatabase } from "../src/node-database.js";
import { PASSKEY_TABLES } from "../src/passkeys.js";
import { createReminders } from "../src/reminders.js";
import { createRestore, howToOpen } from "../src/restore.js";

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const START = Date.parse("2027-02-01T12:00:00Z");
export const person = (name) => `did:plc:${name.padEnd(24, "a")}`;
export const [ana, ben, cat, dee, eli, fay] = ["ana", "ben", "cat", "dee", "eli", "fay"].map(person);
const KEY = "made-up key for restores ".repeat(2);

export class Crash extends Error {}

export function setup(t, { key = KEY } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "talk-soon-restore-"));
  const officeFile = join(dir, "office.db");
  const s = { now: START, sent: [], log: [], asked: [], copies: [], lose: () => null, keys: { key }, forceOff: undefined };
  const now = () => s.now;
  let running = null; // The office that's alive, with its database.
  let pending = null;
  let points = 0;

  s.openLedger = () => {
    s.ledgerDb?.close();
    s.ledgerDb = openDatabase(join(dir, "ledger.db"));
    s.ledger = createLedger({ db: s.ledgerDb, now, ...s.keys, forceOff: () => s.forceOff });
  };
  s.openLedger();

  // Ends the running office, like a crash or a restart. Whatever it was waiting for
  // can't change anything any more.
  s.stop = () => {
    if (!running) return;
    running.dead = true;
    running.db.close();
    running = null;
    if (!pending) return;
    copyFileSync(s.copies.find(({ point }) => point === pending).file, officeFile);
    pending = null;
  };
  const copy = () => {
    const point = `point-${String(++points).padStart(6, "0")}`;
    const file = join(dir, `${point}.db`);
    copyFileSync(officeFile, file);
    s.copies.push({ point, file, at: s.now });
    return point;
  };
  // Cloudflare can go back to any moment. Here, only to the ones we keep.
  s.keep = () => copy();

  const keyed = (label, value) => createHmac("sha256", KEY).update(`${label}\n${value}`).digest("hex");
  const sender = (channel) => ({
    canSend: async () => true,
    async send({ key, to, askLedger, stillAllowed }) {
      await askLedger();
      if (!stillAllowed()) throw Object.assign(new Error("Stopped"), { stopped: true });
      if (!key.startsWith("confirm/")) s.sent.push(`${channel} ${key}`);
      await s.afterSending?.();
    },
    find: async () => false,
  });
  s.start = async () => {
    s.stop();
    const db = openDatabase(officeFile);
    const office = { dead: false, db };
    running = office;
    const alive = () => { if (office.dead) throw new Crash("This office has stopped"); };
    const point = (name, when) => {
      alive();
      if (s.lose(name, when) !== true) return;
      s.stop();
      throw new Crash(`Stopped ${when} ${name}`);
    };
    const ledger = {
      meet: async (...input) => s.ledger.meet(...input),
      async ask(id, name, input) {
        s.asked.push(name);
        point(name, "before");
        const answer = s.ledger.ask(id, name, input);
        await s.held?.(name, input);
        point(name, "after");
        return answer;
      },
    };
    const open = () => createReminders({
      db, now, ledger, keyed, appUrl: "http://localhost:1", senders: { dm: sender("dm"), email: sender("email") },
      emailsPerDay: 200, dmsPerDay: 300, sendingDomain: "example.com", forceOff: () => s.forceOff, log: (text) => s.log.push(text),
    });
    s.office = office;
    office.how = await howToOpen({ db, ledger });
    if (office.dead) return office;
    if (office.how === "normal") {
      office.reminders = open();
      await office.reminders.ready().catch((error) => { office.closed = error; });
    } else {
      office.restore = createRestore({
        db, now, ledger, instance: randomBytes(8).toString("hex"), log: (text) => s.log.push(text), open: async () => open(),
        recovery: {
          async at(time) {
            point("at", "before");
            return s.copies.findLast((one) => one.at <= time)?.point;
          },
          async current() {
            point("current", "before");
            return copy();
          },
          async restore(wanted) {
            point("recovery", "before");
            pending = s.wrongCopy ?? wanted;
            point("recovery", "after");
            return "just-before";
          },
          restart() {
            if (s.keepsRunning) return;
            s.stop();
            throw new Crash("Starting again");
          },
        },
      });
    }
    return office;
  };
  // Carries a restore on, like the ledger's alarm would. Gives how the office opened.
  s.carryOn = async (most = 40) => {
    for (let i = 0; i < most; i++) {
      if (!running) await s.start();
      if (!running) continue; // It stopped again while it was opening.
      if (running.how === "normal") return "normal";
      await running.restore.carryOn();
      if (running?.how === "closed" && !s.ledger.state().restoring) s.stop();
      s.now += MINUTE;
    }
    return "closed";
  };
  s.restore = (to, id = `restore-${randomBytes(6).toString("hex")}`) => {
    s.ledger.beginRestore({ id, to });
    s.stop();
    return s.carryOn();
  };
  s.db = () => running.db;
  s.r = () => running.reminders;
  s.phase = () => s.ledger.restoreState()?.phase ?? null;
  s.turnOn = async () => { for (const name of ["sending", "dms"]) await s.r().setSwitch(name, true); };
  // What the app does: if a letter was changed somewhere else, it reads it again.
  s.sync = async (did, letter, when, how = "set") => {
    const call = (seen) => how === "set" ? s.r().set(did, letter, when, seen) : s.r().turn(did, letter, { on: how === "on", ...when }, seen);
    try {
      return await call(null);
    } catch (error) {
      if (error.code !== "LetterChanged") throw error;
      return call(error.version);
    }
  };
  // Someone's confirmed address.
  s.confirm = async (did, address) => {
    await s.r().setEmail(did, address);
    running.db.run("UPDATE people SET confirmed = 1, token = NULL, token_ends = NULL WHERE did = ?", did);
  };
  s.addSession = (did, cookie) => running.db.run("INSERT INTO sessions (id, did, ends) VALUES (?, ?, ?)", createHash("sha256").update(cookie).digest("hex"), did, s.now + 12 * HOUR);
  s.addPasskeyTables = () => running.db.exec(PASSKEY_TABLES);
  s.reminder = (did, letter) => running.db.get("SELECT opens_on AS day, done FROM reminders WHERE did = ? AND letter = ?", did, letter);
  s.statuses = (did, letter) => running.db.all("SELECT channel, status FROM deliveries WHERE did = ? AND letter = ? ORDER BY channel", did, letter).map(({ channel, status }) => `${channel} ${status}`);
  t.after(() => {
    pending = null;
    s.stop();
    s.ledgerDb.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return s;
}

// A letter's key, made at that time.
export function keyAt(time, n = 0) {
  let value = (BigInt(time) * 1000n + BigInt(n)) << 10n;
  let out = "";
  for (let i = 0; i < 13; i++, value >>= 5n) out = "234567abcdefghijklmnopqrstuvwxyz"[Number(value & 31n)] + out;
  return out;
}
