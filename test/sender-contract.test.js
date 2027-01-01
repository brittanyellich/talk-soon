import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createLedger } from "../src/ledger.js";
import { openDatabase } from "../src/node-database.js";
import { createReminders } from "../src/reminders.js";

const did = "did:example:robin";
const due = Date.parse("2027-06-30T09:00:00Z");
const when = { opensOn: "2027-06-30", timeZone: "UTC" };
const minute = 60_000;
const item = (i) => "3kabcdefghij" + "abcdefghijklmnopqrstuvwxyz234567"[i % 32];
// Two batches use different prefixes.
const letter = (i) => (i < 32 ? item(i) : "4" + item(i).slice(1));
const stopped = () => Object.assign(new Error("Stopped"), { stopped: true });

// Reference adapter until each provider's transport is wired in. These checks
// observe the service boundary independently of what the office reports.
function reference(service) {
  return {
    canSend: async () => true,
    async send(message) {
      await service.prepare();
      await message.askLedger();
      if (!message.stillAllowed()) throw stopped();
      return service.handoff(message);
    },
    find: (key) => service.find(key),
  };
}

function open(dir, channel, s, sender) {
  const now = () => s.time;
  const db = openDatabase(join(dir, "ledger.db"));
  const ledger = createLedger({ db, now, key: "fictional-sender-test-".repeat(2) });
  const office = createReminders({
    db: openDatabase(join(dir, "office.db")), now, appUrl: "https://example.invalid", keyed: (label, value) => `${label} ${value}`,
    senders: { ...s.extra, [channel]: sender },
    ledger: {
      ...ledger,
      finish(input) {
        if (s.dropFinish) throw new Error("Ledger unavailable");
        return ledger.finish(input);
      },
      async claim(input) {
        s.claims.push(input.attempt);
        const answer = ledger.claim(input);
        await s.duringClaim?.();
        return answer;
      },
    },
  });
  return { ledger, office, close() { office.close(); db.close(); } };
}

async function setup(t, channel, make, count = 1) {
  const dir = mkdtempSync(join(tmpdir(), "sender-contract-"));
  const journal = join(dir, "accepted");
  writeFileSync(journal, "");
  const s = { dir, time: due - minute, claims: [], attempts: [], checks: [], violations: [] };
  s.accepted = () => readFileSync(journal, "utf8").split("\n").filter(Boolean);
  const service = {
    prepare: async () => s.prepare?.(),
    handoff(message) {
      if (!s.allowed || s.allowed !== message.key) s.violations.push(message.key);
      s.allowed = null;
      if (message.key.startsWith("confirm/")) {
        if (s.confirmation) return s.confirmation();
        s.confirm = message.text.split("/#/confirm/")[1];
        return;
      }
      s.attempts.push(message.key);
      const accept = () => appendFileSync(journal, message.key + "\n");
      return s.respond ? s.respond(accept) : accept();
    },
    async find(key) {
      s.checks.push(s.time);
      return s.lookup ? s.lookup(key) : s.accepted().includes(key);
    },
  };
  s.restart = async () => {
    s.close?.();
    const sender = make(service);
    const send = sender.send.bind(sender);
    sender.send = (message) => send({
      ...message,
      async askLedger() {
        await message.askLedger();
        await s.afterClaim?.();
      },
      stillAllowed() {
        const ok = message.stillAllowed();
        if (ok) {
          s.allowed = message.key;
          queueMicrotask(() => { s.allowed = null; });
        }
        return ok;
      },
    });
    Object.assign(s, open(dir, channel, s, sender));
    await s.office.ready();
  };
  t.after(() => {
    s.close?.();
    rmSync(dir, { recursive: true, force: true });
    assert.deepEqual(s.violations, [], "handoff must immediately follow a successful final check");
  });
  s.tick = async (minutes) => {
    s.time = due + minutes * minute;
    await s.office.tick();
  };
  s.status = () => s.office.list(did)[0]?.deliveries[0]?.status;
  await s.restart();
  s.ledger.setSwitch("sending", true);
  s.ledger.setSwitch("dms", true);
  // No more than 20 each, which is the most one person gets in a day.
  for (let i = 0; i < count; i++) {
    const who = i < 20 ? did : did + Math.floor(i / 20);
    if (i % 20 === 0) {
      if (channel === "dm") await s.office.setDm(who, true);
      else {
        await s.office.setEmail(who, `robin${i}@example.invalid`);
        s.office.confirmEmail(s.confirm);
        delete s.confirm;
      }
    }
    await s.office.set(who, letter(i), when);
  }
  return s;
}

function contract(channel, make) {
  const check = (name, fn) => test(channel + ": " + name, fn);
  for (const phase of ["prepare", "duringClaim", "afterClaim"]) {
    check("off then on at " + phase + " cancels the old handoff", async (t) => {
      const s = await setup(t, channel, make);
      let reached = 0;
      s[phase] = async () => {
        reached++;
        await s.office.setDelivery(did, false);
        await s.office.setDelivery(did, true);
      };
      await s.tick(0);
      await s.restart();
      await s.tick(1440);
      assert.equal(reached, 1);
      assert.deepEqual(s.attempts, []);
      assert.equal(s.status(), "off");
    });
  }

  check("preparation fails before permission, then recovers without losing either reminder", async (t) => {
    const s = await setup(t, channel, make, 2);
    s.prepare = () => { throw Object.assign(new Error("Not ready"), { refused: true }); };
    await s.tick(0);
    assert.deepEqual(s.claims, []);
    assert.deepEqual(s.attempts, []);
    assert.equal(s.office.nextDue(), due + minute);
    delete s.prepare;
    await s.restart();
    await s.tick(1);
    assert.equal(s.accepted().length, 2);
    assert.equal(new Set(s.accepted()).size, 2);
    assert.equal(s.claims.length, 2);
  });

  check("a switch turned off during preparation blocks the first service call", async (t) => {
    const s = await setup(t, channel, make);
    const name = channel === "dm" ? "dms" : "sending";
    s.prepare = () => s.ledger.setSwitch(name, false);
    await s.tick(0);
    assert.equal(s.attempts.length, 0);
    assert.equal(s.status(), "pending");
    delete s.prepare;
    s.ledger.setSwitch(name, true);
    await s.tick(10);
    assert.equal(s.accepted().length, 1);
  });

  for (const permanent of [false, true]) {
    check(permanent ? "permanent refusal ends delivery" : "temporary refusal permits one fresh attempt", async (t) => {
      const s = await setup(t, channel, make);
      s.respond = () => {
        delete s.respond;
        throw Object.assign(new Error("Refused"), permanent ? { final: true } : { refused: true });
      };
      await s.tick(0);
      assert.equal(s.status(), permanent ? "failed" : "pending");
      await s.restart();
      await s.tick(1);
      await s.tick(1440);
      assert.equal(s.status(), permanent ? "failed" : "sent");
      assert.equal(s.accepted().length, permanent ? 0 : 1);
      assert.equal(new Set(s.claims).size, permanent ? 1 : 2);
    });
  }

  for (const answer of ["found", "missing", "timeout", "late"]) {
    check("accepted but reply lost, lookup " + answer, async (t) => {
      const s = await setup(t, channel, make);
      const late = Promise.withResolvers();
      s.respond = (accept) => {
        accept();
        return Promise.race([late.promise, Promise.reject(new Error("No answer"))]);
      };
      s.lookup = () => {
        if (answer === "timeout") throw new Error("Lookup timed out");
        return answer === "found" || (answer === "late" && s.checks.length === 3);
      };
      await s.tick(0);
      late.resolve();
      await s.restart();
      for (const m of [9, 10, 69, 70, 1440]) await s.tick(m);
      assert.deepEqual(s.checks.map((time) => (time - due) / minute), answer === "found" ? [0] : [0, 10, 70]);
      assert.equal(s.status(), ["found", "late"].includes(answer) ? "sent" : "unsure");
      assert.equal(s.attempts.length, 1);
      assert.equal(s.accepted().length, 1);
    });
  }

  check("a switch stops the next handoff without undoing an accepted one", async (t) => {
    const s = await setup(t, channel, make, 2);
    const name = channel === "dm" ? "dms" : "sending";
    s.respond = (accept) => {
      accept();
      s.ledger.setSwitch(name, false);
      delete s.respond;
    };
    await s.tick(0);
    await s.restart();
    await s.tick(10);
    assert.equal(s.accepted().length, 1);
    s.ledger.setSwitch(name, true);
    await s.tick(20);
    assert.equal(s.accepted().length, 2);
    assert.equal(new Set(s.accepted()).size, 2);
  });

  check("a slow lookup and overlapping alarms cannot repeat a handoff", async (t) => {
    const s = await setup(t, channel, make);
    const started = Promise.withResolvers();
    const lookup = Promise.withResolvers();
    s.respond = (accept) => { accept(); throw new Error("No receipt"); };
    s.lookup = () => { started.resolve(); return lookup.promise; };
    const first = s.tick(0);
    await started.promise;
    const next = s.office.tick();
    lookup.resolve(true);
    await Promise.all([first, next]);
    assert.equal(s.attempts.length, 1);
    assert.equal(s.status(), "sent");
  });

  check("a busy service and a full batch leave every reminder accounted for", async (t) => {
    const s = await setup(t, channel, make, 43);
    s.respond = () => { throw Object.assign(new Error("Slow down"), { refused: true }); };
    await s.tick(0);
    assert.equal(s.attempts.length, 40);
    assert.equal(s.accepted().length, 0);
    await s.tick(0);
    assert.equal(s.attempts.length, 43);
    assert.equal(s.office.nextDue(), due + minute);
    delete s.respond;
    await s.restart();
    await s.tick(1);
    await s.tick(1);
    assert.equal(s.accepted().length, 43);
    assert.equal(new Set(s.accepted()).size, 43);
    assert.equal(s.office.nextDue(), null);
  });

  for (const accepted of [false, true]) {
    check("process stops immediately " + (accepted ? "after" : "before") + " service acceptance", async (t) => {
      const s = await setup(t, channel, make);
      s.close();
      s.close = null;
      // A separate process stops without closing either database. No return
      // from send(), no exception handler, and no office result write.
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
        import { appendFileSync } from "node:fs";
        import { join } from "node:path";
        import { createLedger } from "${new URL("../src/ledger.js", import.meta.url)}";
        import { openDatabase } from "${new URL("../src/node-database.js", import.meta.url)}";
        import { createReminders } from "${new URL("../src/reminders.js", import.meta.url)}";
        const open = ${open.toString()};
        const { office } = open(".", "${channel}", { time: ${due}, claims: [] }, {
          async send(message) {
            await message.askLedger();
            if (!message.stillAllowed()) throw new Error("Unexpected denial");
            if (${accepted}) appendFileSync("accepted", message.key + "\\n");
            process.exit(23);
          },
        });
        await office.tick();
      `], { cwd: s.dir, encoding: "utf8" });
      assert.equal(child.status, 23, child.stderr);
      await s.restart();
      assert.equal(s.ledger.result({ did, item: letter(0), channel }).status, "trying");
      for (const m of [0, 10, 70, 1440]) await s.tick(m);
      assert.equal(s.status(), accepted ? "sent" : "unsure");
      assert.equal(s.accepted().length, accepted ? 1 : 0);
      assert.equal(s.attempts.length, 0);
    });
  }
}

for (const channel of ["dm", "email"]) contract(channel, reference);

// A provider-wide refusal pauses the channel, not just this one letter.
// Exercise both databases without needing a provider account or a wall clock.
const slowDown = (wait) => Object.assign(new Error("Busy"), { refused: true, wait, code: "Busy" });
for (const channel of ["dm", "email"]) {
  const delay = channel === "dm" ? 10 : 60;
  test(channel + ": a saved wait blocks other people but leaves the other channel running", async (t) => {
    const s = await setup(t, channel, reference);
    const other = "did:example:sam";
    const otherChannel = channel === "dm" ? "email" : "dm";
    const delivered = [];
    s.extra = {
      [otherChannel]: reference({
        prepare: async () => {},
        handoff(message) {
          if (message.key.startsWith("confirm/")) s.confirm = message.text.split("/#/confirm/")[1];
          else delivered.push(message.key);
        },
        find: async (key) => delivered.includes(key),
      }),
    };
    await s.restart();
    const email = async (person, address) => {
      await s.office.setEmail(person, address);
      s.office.confirmEmail(s.confirm);
      delete s.confirm;
    };
    if (channel === "dm") {
      await s.office.setDm(other, true);
      await email(did, "robin@example.invalid");
    } else {
      await email(other, "sam@example.invalid");
      await s.office.setDm(did, true);
    }
    await s.office.set(other, letter(1), when);
    s.respond = () => { throw slowDown(delay * minute); };
    await s.tick(0);
    assert.equal(s.attempts.length, 1);
    assert.equal(delivered.length, 1);
    assert.equal(s.office.nextDue(), due + delay * minute);
    await s.restart();
    await s.tick(delay - 1);
    assert.equal(s.attempts.length, 1);
    assert.equal(s.office.nextDue(), due + delay * minute);
    await s.tick(delay);
    assert.equal(s.attempts.length, 2, "only one probe when the provider refuses again");
    delete s.respond;
    await s.tick(2 * delay);
    await s.tick(2 * delay);
    assert.equal(s.accepted().length, 2);
    assert.equal(new Set(s.accepted()).size, 2);
    assert.equal(delivered.length, 1);
  });

  test(channel + ": repeated waits close each attempt without using up retries", async (t) => {
    const s = await setup(t, channel, reference);
    s.respond = () => { throw slowDown(delay * minute); };
    for (let i = 0; i < 6; i++) {
      await s.tick(i * delay);
      await s.restart();
      const result = s.ledger.result({ did, item: letter(0), channel });
      assert.equal(result.status, "not sent");
      assert.equal(result.attempt, s.claims[i]);
      assert.equal(s.status(), "pending");
      assert.equal(s.office.nextDue(), due + (i + 1) * delay * minute);
    }
    delete s.respond;
    await s.tick(6 * delay);
    assert.equal(s.status(), "sent");
    assert.equal(s.accepted().length, 1);
    assert.equal(new Set(s.claims).size, 7);
  });

  test(channel + ": the channel stays paused while the refusal awaits ledger closure", async (t) => {
    const s = await setup(t, channel, reference, 2);
    s.dropFinish = true;
    s.respond = () => { throw slowDown(60 * minute); };
    await s.tick(0);
    assert.equal(s.attempts.length, 1);
    assert.equal(s.office.list(did).some((r) => r.deliveries[0]?.status === "reporting"), true);
    await s.restart();
    delete s.respond;
    s.dropFinish = false;
    await s.tick(10);
    await s.tick(59);
    assert.equal(s.attempts.length, 1);
    await s.tick(60);
    await s.tick(60);
    assert.equal(s.accepted().length, 2);
    assert.equal(new Set(s.accepted()).size, 2);
  });

  for (const minutes of [1, 1440]) {
    test(channel + ": a " + minutes + " minute wait retains its reason until the exact deadline", async (t) => {
      const s = await setup(t, channel, reference);
      const wait = minutes * minute;
      const reason = "DailyLimit";
      s.respond = () => { throw Object.assign(slowDown(wait), { code: reason }); };
      await s.tick(0);
      await s.restart();
      const until = due + wait;
      s.time = until - 1;
      assert.deepEqual(s.office.waits().map((row) => ({ ...row })), [{ channel, until, reason }]);
      const [row] = s.office.list(did)[0].deliveries;
      assert.deepEqual([row.channel, row.status, row.reason], [channel, "pending", reason]);
      assert.equal(s.office.nextDue(), until);
      await s.office.tick();
      assert.equal(s.attempts.length, 1);
      s.time = until;
      assert.deepEqual(s.office.waits(), []);
      delete s.respond;
      await s.office.tick();
      assert.equal(s.accepted().length, 1);
      assert.equal(s.status(), "sent");
    });
  }

  test(channel + ": invalid waits follow ordinary refusal backoff", async (t) => {
    for (const wait of [0, -1, NaN, Infinity, "600000", null]) {
      const s = await setup(t, channel, reference);
      s.respond = () => { throw slowDown(wait); };
      for (const m of [0, 1, 11, 71, 431]) await s.tick(m);
      assert.equal(s.attempts.length, 5, String(wait));
      assert.equal(s.status(), "failed", String(wait));
      assert.equal(s.accepted().length, 0);
    }
  });

  test(channel + ": a wait without a definite refusal cannot authorize a retry", async (t) => {
    const s = await setup(t, channel, reference);
    s.respond = (accept) => {
      accept();
      throw Object.assign(new Error("Lost receipt"), { wait: delay * minute });
    };
    s.lookup = () => false;
    await s.tick(0);
    await s.restart();
    for (const m of [10, 70, 1440]) await s.tick(m);
    assert.equal(s.status(), "unsure");
    assert.equal(s.attempts.length, 1);
    assert.equal(s.accepted().length, 1);
  });
}

test("a daily email refusal also pauses confirmation mail after restart", async (t) => {
  const s = await setup(t, "email", reference);
  s.respond = () => { throw Object.assign(slowDown(60 * minute), { code: "E_DAILY_LIMIT_EXCEEDED" }); };
  await s.tick(0);
  await s.restart();
  s.time = due + 59 * minute;
  const confirm = () => s.office.setEmail("did:example:sam", "sam@example.invalid");
  await assert.rejects(confirm);
  assert.equal(s.confirm, undefined);
  delete s.respond;
  s.time = due + 60 * minute;
  await confirm();
  assert.ok(s.confirm);
});

test("a late shorter refusal cannot shorten a longer email pause", async (t) => {
  const s = await setup(t, "email", reference, 0);
  const arrived = Promise.withResolvers();
  const held = Promise.withResolvers();
  s.confirmation = () => {
    arrived.resolve();
    return held.promise;
  };
  const first = assert.rejects(s.office.setEmail("did:example:sam", "sam@example.invalid"));
  await arrived.promise;
  s.confirmation = () => { throw Object.assign(slowDown(60 * minute), { code: "DailyLimit" }); };
  await assert.rejects(s.office.setEmail("did:example:alex", "alex@example.invalid"));
  const until = s.time + 60 * minute;
  held.reject(slowDown(10 * minute));
  await first;
  await s.restart();
  assert.deepEqual(s.office.waits().map((row) => ({ ...row })), [{ channel: "email", until, reason: "DailyLimit" }]);
});
