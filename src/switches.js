import { forcedOff, SWITCHES } from "./ledger.js";

// The switches that stop DMs or everything, for everyone. The ledger has them
// too, and nothing goes out unless both say so. This is the office's own copy,
// so a pause counts straight away, before the ledger has even heard of it.
//
// Every change gets a higher number, and the ledger ignores anything older. So
// an "on" that arrives late can't undo a newer pause. Only the office changes
// them. If the two ever disagree, it's paused until an admin turns it on again.
// `forceOff` gives the FORCE_OFF setting, which can only turn things off.
// `startOn` is for made-up data on one computer. Anywhere else, a new office
// has everything off.
const MINUTE = 60_000;

export function createSwitches({ db, now, ask, forceOff = () => undefined, startOn = false }) {
  const get = (name) => db.get("SELECT * FROM switches WHERE name = ?", name);
  const save = (name, on, number, tellAt) =>
    db.run(`INSERT INTO switches (name, is_on, number, tell_at) VALUES (?, ?, ?, ?)
      ON CONFLICT (name) DO UPDATE SET is_on = excluded.is_on, number = excluded.number, tell_at = excluded.tell_at`,
    name, on ? 1 : 0, number, tellAt);
  // `tell_at` is when to tell the ledger, or null once it knows.
  const pause = (name, number = (get(name)?.number ?? 0) + 1) => save(name, false, number, now());
  const isForced = (name) => forcedOff(forceOff()).includes(name);
  const neededFor = (channel) => ["sending", ...(channel === "dm" ? ["dms"] : [])];

  // Turning on, and still waiting for the ledger's answer.
  const turningOn = new Map();
  const isTurningOn = (name) => turningOn.has(name) && turningOn.get(name) === get(name).number;

  // FORCE_OFF is saved as an ordinary pause, so taking it away again doesn't turn
  // anything on. This is done as soon as the office exists, before it asks the
  // ledger anything, because the ledger may not answer while it's set. It's also
  // done every time we look at a switch. One that's being turned on gets a newer
  // pause too, so the answer it's waiting for does nothing.
  const keepForced = () => {
    for (const name of SWITCHES) if (isForced(name) && (get(name)?.is_on === 1 || isTurningOn(name))) pause(name);
  };
  keepForced();
  const isOn = (name) => {
    keepForced();
    return get(name)?.is_on === 1;
  };

  // Makes sure the ledger has the newest pause. False if it may not.
  async function tell(name) {
    for (let i = 0; i < 3; i++) {
      // It's newer than any pause, and settles this itself.
      if (isTurningOn(name)) return false;
      const { is_on, number, tell_at } = get(name);
      if (is_on || tell_at === null) return true;
      save(name, false, number, now() + MINUTE); // When to try again, if this fails.
      let answer;
      try {
        answer = await ask("setSwitch", name, false, number);
      } catch {
        return false;
      }
      if (get(name).number !== number) continue; // There's a newer one.
      if (answer.number === number && answer.on === false) {
        save(name, false, number, null);
        return true;
      }
      // It has this number for something else, or a higher one.
      pause(name, Math.max(number, answer.number) + 1);
    }
    return false;
  }

  // Compares each switch with the ledger's. Gives what the ledger said.
  async function check() {
    keepForced();
    const mine = Object.fromEntries(SWITCHES.map((name) => [name, get(name)]));
    const theirs = await ask("switches");
    for (const name of SWITCHES) {
      const before = mine[name] ?? { is_on: 0, number: -1 };
      // Changed while we were asking, so this answer is too old to go by.
      if ((get(name)?.number ?? -1) !== before.number) continue;
      const { on, number } = theirs[name];
      // One it hasn't heard about yet is settled by telling it.
      if (number > before.number || (before.tell_at === null && on !== !!before.is_on)) pause(name, Math.max(number, before.number) + 1);
    }
    return theirs;
  }

  // Tells the ledger about any pause it may not have.
  async function settle() {
    for (const { name } of db.all("SELECT name FROM switches WHERE tell_at <= ?", now())) await tell(name);
  }

  // Once it's done, nothing newer has happened and the ledger agreed.
  // Its number is taken first, before waiting for anything, so a pause that
  // comes later always has a higher one. `ready` is what to wait for.
  async function turnOn(name, ready = async () => {}) {
    const number = (get(name)?.number ?? 0) + 1;
    pause(name, number);
    turningOn.set(name, number);
    let answer;
    try {
      await ready();
      if (get(name).number !== number) return; // So this does nothing.
      answer = await ask("setSwitch", name, true, number).catch(() => {
        // It may have been turned on there. The newer pause below settles it.
      });
    } finally {
      if (turningOn.get(name) === number) turningOn.delete(name);
    }
    if (get(name).number !== number) return; // There's a newer change.
    if (answer?.on === true && answer.number === number && !isForced(name)) save(name, true, number, null);
    else pause(name, Math.max(number, answer?.number ?? 0) + 1);
  }

  return {
    // When the office opens, and after any restart.
    async open() {
      const isNew = SWITCHES.filter((name) => !get(name));
      await check();
      if (startOn) for (const name of isNew) await turnOn(name);
    },
    check,

    // Something to note when an attempt starts, or null if it's paused. If it's
    // different at the end, something was paused meanwhile, even if it's on again.
    mark: (channel) => {
      const names = neededFor(channel);
      return names.every(isOn) ? names.map((name) => get(name).number).join() : null;
    },

    // Gives whether it's on now, and if the ledger has that too. A pause works
    // even if the ledger can't be asked. Turning on has to hear back from it.
    async set(name, on, ready) {
      if (on) await turnOn(name, ready);
      else pause(name);
      const saved = await tell(name);
      return { on: isOn(name), saved };
    },

    settle,

    // Goes up with every change, so it says if anything changed since.
    number: (name) => get(name)?.number ?? 0,

    // For Admin. `saved` is true only if both databases have saved what this
    // says. While FORCE_OFF is set, that means both have their own pause too, so
    // it's safe to take FORCE_OFF away.
    async all() {
      const agrees = (name, other) => other.number === get(name)?.number && other.on === isOn(name);
      let theirs = await check().then(settle).then(check).catch(() => null);
      // Something changed while we were asking, so that answer is already old.
      for (let i = 0; i < 2 && theirs && !SWITCHES.every((name) => agrees(name, theirs[name])); i++) theirs = await check().catch(() => null);
      return Object.fromEntries(SWITCHES.map((name) => {
        const other = theirs?.[name];
        return [name, {
          on: isOn(name),
          number: get(name)?.number ?? 0,
          saved: !!other && agrees(name, other) && get(name).tell_at === null,
          changed: other?.changed ?? null,
          forced: other?.forced || isForced(name),
          // For a day after a lost office was replaced, it can't be turned on.
          until: other?.until ?? null,
        }];
      }));
    },
  };
}
