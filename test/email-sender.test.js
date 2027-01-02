import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createEmailSender } from "../src/email-sender.js";
import { addressChanged, confirmEmail, letterReady } from "../src/emails.js";
import { openLocalLedger } from "../src/local-ledger.js";
import { openDatabase } from "../src/node-database.js";
import { PEOPLE } from "../src/people.js";
import { createReminders } from "../src/reminders.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const [robin, sam] = PEOPLE.map((p) => p.did);
const ADDRESS = "robin@example.com";
const email = letterReady({ openUrl: "https://talksoon.at/#/letter/3kmadeupkey22", unsubscribeUrl: "https://talksoon.at/unsubscribe?t=made-up" });

// A made-up binding. `answer` can be changed for the next send.
function fakeBinding() {
  const sent = [];
  const binding = {
    sent,
    answer: () => ({ messageId: `made-up-${sent.length}` }),
    send(...input) {
      sent.push(input);
      return binding.answer(input[0]);
    },
  };
  return binding;
}
const refusal = (code) => Object.assign(new Error(`550 no mailbox for ${ADDRESS}`), { code });
const caught = (promise) => promise.then(() => assert.fail("It was sent"), (error) => error);
const flags = ({ refused, final, stopped, wait, code }) => ({ refused, final, stopped, wait, code });
const UNCLEAR = flags({});

function start({ allowed = () => true, timeout } = {}) {
  const binding = fakeBinding();
  const sender = createEmailSender({ binding, allowed, timeout });
  const steps = [];
  const send = (more) => sender.send({
    key: "made-up-key", to: ADDRESS, email,
    askLedger: async () => { steps.push("ledger"); },
    stillAllowed: () => { steps.push("allowed"); return true; },
    ...more,
  });
  return { binding, sender, steps, send };
}

test("an email goes to one person, with its pictures inside and nothing extra", async () => {
  const { binding, send } = start();
  await send({ email: { ...email, headers: { "X-Made-Up": "yes" } } });
  assert.equal(binding.sent.length, 1);
  assert.equal(binding.sent[0].length, 1);
  const [message] = binding.sent[0];
  assert.deepEqual(Object.keys(message).sort(), ["attachments", "from", "headers", "html", "subject", "text", "to"]);
  assert.equal(message.to, ADDRESS);
  assert.deepEqual(message.from, { email: "hello@talksoon.at", name: "Talk Soon" });
  assert.deepEqual([message.subject, message.html, message.text], [email.subject, email.html, email.text]);
  assert.deepEqual(message.headers, { "X-Made-Up": "yes" });
  assert.deepEqual(message.attachments.map(({ content, ...rest }) => rest), ["logo", "ernest"].map((name) =>
    ({ filename: `${name}.png`, type: "image/png", disposition: "inline", contentId: `${name}@talksoon.at` })));
  for (const { content, contentId } of message.attachments) {
    assert.equal(Buffer.from(content, "base64").toString("latin1", 1, 4), "PNG");
    assert.ok(message.html.includes(`src="cid:${contentId}"`));
  }
  assert.ok(!JSON.stringify(message).includes("made-up-key"));
  await send({ email: confirmEmail({ confirmUrl: "https://talksoon.at/#/confirm/made-up" }) });
  assert.ok(!("headers" in binding.sent[1][0]));
});

test("the ledger is asked last, and nothing waits between the final check and sending", async () => {
  const { binding, steps, send } = start();
  let changed = false;
  await send({
    stillAllowed() {
      steps.push("allowed");
      // This would run before the send if anything waited in between.
      queueMicrotask(() => { changed = true; });
      return true;
    },
    askLedger: async () => { assert.equal(binding.sent.length, 0); steps.push("ledger"); },
  });
  assert.deepEqual(steps, ["ledger", "allowed"]);
  assert.equal(changed, true);

  const { send: again, binding: other } = start();
  let waited = false;
  other.answer = () => { assert.equal(waited, false); return { messageId: "made-up" }; };
  await again({ stillAllowed: () => { queueMicrotask(() => { waited = true; }); return true; } });
});

test("nothing is sent if the ledger or the last check says no", async () => {
  const { binding, send } = start();
  for (const no of [Object.assign(new Error("made-up"), { stopped: true }), Object.assign(new Error("made-up"), { status: 503 })])
    assert.equal(await caught(send({ askLedger: async () => { throw no; } })), no);
  assert.deepEqual(flags(await caught(send({ stillAllowed: () => false }))), { ...UNCLEAR, stopped: true });
  assert.equal(binding.sent.length, 0);
});

test("any problem before the email is handed over means it wasn't sent", async () => {
  const broken = () => { throw new Error(`made-up ${ADDRESS}`); };
  const NOT_SENT = { ...UNCLEAR, refused: true, code: "NotReady" };
  for (const more of [{ email: undefined }, { email: { ...email, from: "nobody" } }, { email: { ...email, images: null } },
    { askLedger: async () => broken() }, { askLedger: async () => { throw undefined; } }, { stillAllowed: broken }]) {
    const { binding, send } = start();
    const error = await caught(send(more));
    assert.deepEqual(flags(error), NOT_SENT);
    assert.ok(!error.message.includes("@"));
    assert.equal(binding.sent.length, 0);
  }
  const { binding, send } = start({ allowed: broken });
  assert.deepEqual(flags(await caught(send())), NOT_SENT);
  assert.equal(binding.sent.length, 0);
  // Handed over, so this one may have gone out.
  const after = start();
  after.binding.answer = broken;
  assert.deepEqual(flags(await caught(after.send())), UNCLEAR);
});

test("a site that may only email one address sends nowhere else, and doesn't ask the ledger", async () => {
  for (const allowed of [() => false, () => undefined, async () => true]) {
    const { binding, steps, send } = start({ allowed });
    assert.deepEqual(flags(await caught(send())), { ...UNCLEAR, final: true, code: "NotAllowedHere" });
    assert.deepEqual([binding.sent, steps], [[], []]);
  }
  const only = start({ allowed: (to) => to === "me@example.com" });
  await caught(only.send());
  await only.send({ to: "me@example.com" });
  assert.deepEqual(only.binding.sent.map(([m]) => m.to), ["me@example.com"]);
});

test("without a binding, or a rule for who can be emailed, there's no sender", () => {
  for (const binding of [undefined, null, {}]) assert.throws(() => createEmailSender({ binding, allowed: () => true }));
  for (const allowed of [undefined, true, "me@example.com"]) assert.throws(() => createEmailSender({ binding: fakeBinding(), allowed }));
});

const WAITS = {
  E_RATE_LIMIT_EXCEEDED: 10 * MINUTE,
  E_DAILY_LIMIT_EXCEEDED: HOUR,
  E_SENDER_NOT_VERIFIED: HOUR,
  E_SENDER_DOMAIN_NOT_AVAILABLE: HOUR,
  E_SENDER_DOMAIN_NOT_CONFIGURED: HOUR,
  E_EMAIL_SENDING_NOT_READY: HOUR,
  E_ACCOUNT_SUSPENDED: HOUR,
  E_RECIPIENT_PLAN_RESTRICTED: HOUR,
};
const FINAL = ["E_RECIPIENT_SUPPRESSED", "E_RECIPIENT_NOT_ALLOWED", "E_DELIVERY_FAILED", "E_VALIDATION_ERROR", "E_FIELD_MISSING",
  "E_TOO_MANY_RECIPIENTS", "E_TOO_MANY_ATTACHMENTS", "E_CONTENT_TOO_LARGE", "E_HEADER_NOT_ALLOWED", "E_HEADER_USE_API_FIELD",
  "E_HEADER_VALUE_INVALID", "E_HEADER_VALUE_TOO_LONG", "E_HEADER_NAME_INVALID", "E_HEADERS_TOO_LARGE", "E_HEADERS_TOO_MANY"];

test("each refusal is sorted, and never repeats Cloudflare's message", async () => {
  const { binding, send } = start();
  const expected = [
    ...Object.entries(WAITS).map(([code, wait]) => [code, { ...UNCLEAR, refused: true, wait, code }]),
    ...FINAL.map((code) => [code, { ...UNCLEAR, final: true, code }]),
  ];
  for (const [code, result] of expected)
    for (const answer of [() => { throw refusal(code); }, async () => { throw refusal(code); }]) {
      binding.answer = answer;
      const error = await caught(send());
      assert.deepEqual(flags(error), result, code);
      assert.ok(!`${error.stack}${JSON.stringify(error)}${error.cause}`.includes(ADDRESS));
    }
});

test("anything else is unclear", async () => {
  const { binding, send } = start();
  const throws = [refusal("E_INTERNAL_SERVER_ERROR"), refusal("E_SOMETHING_NEW"), refusal("constructor"), refusal(550), refusal(),
    new TypeError(ADDRESS), undefined, null, "E_DELIVERY_FAILED",
    Object.assign(new Error("made-up"), { refused: true, final: true, stopped: true })];
  for (const answer of [...throws.map((error) => async () => { throw error; }),
    ...[undefined, null, {}, { messageId: "" }, { messageId: 1 }].map((value) => async () => value)]) {
    binding.answer = answer;
    const error = await caught(send());
    assert.deepEqual(flags(error), UNCLEAR);
    assert.ok(!error.stack.includes(ADDRESS));
  }
});

test("no answer in time is unclear, and a late one changes nothing", async () => {
  const { binding, sender, send } = start({ timeout: 5 });
  for (const late of ["resolve", "reject"]) {
    const answer = Promise.withResolvers();
    binding.answer = () => answer.promise;
    assert.deepEqual(flags(await caught(send())), UNCLEAR);
    answer[late](late === "resolve" ? { messageId: "late" } : refusal("E_DELIVERY_FAILED"));
    await new Promise(setImmediate);
  }
  assert.equal(await sender.find("made-up-key"), false);
});

test("the sender and the emails need nothing from Node", async () => {
  for (const file of ["email-sender.js", "emails.js", "email-art.js"]) {
    const code = await readFile(new URL(`../src/${file}`, import.meta.url), "utf8");
    assert.doesNotMatch(code, /node:|import\.meta|process\.|Buffer/, file);
  }
});

// From here on, the whole way from a choice to a made-up email.
const when = { opensOn: "2027-06-30", timeZone: "America/Los_Angeles" };
const NINE = Date.parse("2027-06-30T16:00:00Z");
const KEYS = ["3kabcdefghij2", "3kabcdefghij3", "3kabcdefghij4"];
const SETTINGS = "http://localhost:1/#/settings/reminders";

function app({ appUrl = "http://localhost:1" } = {}) {
  const time = { now: Date.parse("2026-12-31T20:00:00Z") };
  const now = () => time.now;
  const binding = fakeBinding();
  const db = openDatabase();
  const { ledger } = openLocalLedger({ now });
  const log = [];
  const reminders = createReminders({
    startOn: true,
    db, now, ledger, appUrl, canReach: () => true, keyed: (label, value) => `${label} ${value}`, log: (line) => log.push(line),
    senders: { email: createEmailSender({ binding, allowed: () => true, timeout: 5 }) },
  });
  const sent = () => binding.sent.map(([m]) => m);
  const confirm = async (did, address) => {
    await reminders.setEmail(did, address);
    reminders.confirmEmail(sent().at(-1).text.match(/#\/confirm\/(\S+)/)[1]);
  };
  const row = (letter, did = robin) => ({ ...db.get("SELECT status, reason, tries, next_try FROM deliveries WHERE did = ? AND letter = ?", did, letter) });
  const fail = (code) => { binding.answer = async () => { throw refusal(code); }; };
  const work = () => { binding.answer = () => ({ messageId: "made-up" }); };
  const restart = () => createReminders({
    startOn: true,
    db, now, ledger, appUrl, canReach: () => true, keyed: (label, value) => `${label} ${value}`, senders: { email: createEmailSender({ binding, allowed: () => true, timeout: 5 }) },
  });
  return { time, db, ledger, log, binding, reminders, sent, confirm, row, fail, work, restart };
}
const reminded = (s) => s.sent().filter((m) => m.subject.includes("Told you we'd talk soon."));

test("confirming and reminding use the designed emails", async () => {
  const s = app();
  await s.confirm(robin, ADDRESS);
  await s.reminders.set(robin, KEYS[0], when);
  await s.reminders.addTest(robin, KEYS[1], "America/Los_Angeles");
  s.time.now = NINE;
  await s.reminders.tick();
  assert.deepEqual(s.sent().map((m) => m.subject).sort(), ["Confirm your email for Talk Soon", "Told you we'd talk soon.", "[Test] Told you we'd talk soon."].sort());
  const letter = s.sent().find((m) => m.text.includes(KEYS[0]));
  assert.ok(letter.html.includes(`http://localhost:1/#/letter/${KEYS[0]}`));
  assert.match(letter.text, /A letter from your past self is ready to open\./);
  assert.equal(s.row(KEYS[0]).status, "sent");
});

test("a refused address fails once, and an unclear send is never repeated", async () => {
  for (const [code, status] of [["E_RECIPIENT_SUPPRESSED", "failed"], ["E_INTERNAL_SERVER_ERROR", "unsure"]]) {
    const s = app();
    await s.confirm(robin, ADDRESS);
    await s.reminders.set(robin, KEYS[0], when);
    s.time.now = NINE;
    s.fail(code);
    await s.reminders.tick();
    s.work();
    for (let i = 0; i < 20; i++) {
      s.time.now += HOUR;
      await s.reminders.tick();
    }
    assert.equal(reminded(s).length, 1);
    assert.equal(s.row(KEYS[0]).status, status);
  }
});

test("the old address is told about a change, without the new one", async () => {
  const s = app();
  await s.confirm(robin, ADDRESS);
  await s.reminders.setEmail(robin, "new@example.com");
  const [, notice, confirmation] = s.sent();
  assert.equal(s.sent().length, 3);
  assert.equal(notice.to, ADDRESS);
  assert.deepEqual([notice.subject, notice.text], [addressChanged({ settingsUrl: SETTINGS }).subject, addressChanged({ settingsUrl: SETTINGS }).text]);
  assert.ok(!JSON.stringify(notice).includes("new@example.com"));
  assert.equal(confirmation.to, "new@example.com");
  s.time.now += HOUR; // Past the limit on confirmation emails.
  // That one was never confirmed, so it isn't told anything.
  await s.reminders.setEmail(robin, "newer@example.com");
  assert.deepEqual(s.sent().slice(3).map((m) => m.to), ["newer@example.com"]);
  // Nor is an address that stays, or one that's removed.
  await s.confirm(robin, ADDRESS);
  const before = s.sent().length;
  await s.reminders.setEmail(robin, ADDRESS);
  await s.reminders.removeEmail(robin);
  assert.equal(s.sent().length, before);
});

test("a problem telling the old address doesn't stop the change", async () => {
  const s = app();
  await s.confirm(robin, ADDRESS);
  s.binding.answer = async ({ to }) => {
    if (to === ADDRESS) throw refusal("E_DELIVERY_FAILED");
    return { messageId: "made-up" };
  };
  assert.equal((await s.reminders.setEmail(robin, "new@example.com")).email, "new@example.com");
  assert.equal(s.sent().at(-1).to, "new@example.com");
  assert.ok(s.log.some((line) => line.includes("E_DELIVERY_FAILED")));
  assert.ok(!s.log.join().includes("@"));
});

test("someone is told what happened when a confirmation can't be sent", async () => {
  const s = app();
  const tries = [
    ["E_RECIPIENT_SUPPRESSED", 409, /couldn't send an email to that address/],
    ["E_DAILY_LIMIT_EXCEEDED", 503, /can't send emails right now/],
    ["E_INTERNAL_SERVER_ERROR", 503, /not sure your confirmation email was sent/],
  ];
  for (const [code, status, message] of tries) {
    s.fail(code);
    await assert.rejects(s.reminders.setEmail(robin, ADDRESS), { status, message });
    s.time.now += HOUR; // A limit makes email wait.
  }
  assert.equal(s.reminders.settings(robin).emailConfirmed, false);
  s.time.now += 24 * HOUR; // Past the limit on confirmation emails.
  const before = s.sent().length;
  await s.reminders.setSwitch("sending", false);
  s.work();
  await assert.rejects(s.reminders.setEmail(robin, ADDRESS), { status: 503, code: "Paused", message: "Reminders are paused right now." });
  assert.equal(s.sent().length, before);
  assert.ok(!s.log.join().includes("@"));
});

test("only the newest confirmation goes out, and none after the account is deleted", async () => {
  for (const meanwhile of [(r) => r.setEmail(robin, "second@example.com"), (r) => r.forget(robin)]) {
    const s = app();
    await s.reminders.ready(); // That asks about the switches too.
    const { switches } = s.ledger;
    let first = true;
    s.ledger.switches = async () => {
      if (first) {
        first = false;
        await meanwhile(s.reminders);
      }
      return switches();
    };
    await assert.rejects(s.reminders.setEmail(robin, ADDRESS), { status: 409, message: /changed while/ });
    assert.ok(s.sent().every((m) => m.to !== ADDRESS));
  }
});

// Does something while the ledger is being asked for the nth time.
function whileAsked(s, nth, meanwhile) {
  const { switches } = s.ledger;
  let asked = 0;
  s.ledger.switches = async () => {
    if (++asked === nth) await meanwhile(s.reminders);
    return switches();
  };
}
const offAndOn = async (r) => {
  await r.setDelivery(robin, false);
  await r.setDelivery(robin, true);
};
const deletedAndBack = async (r) => {
  await r.forget(robin);
  await r.setDelivery(robin, true);
};

test("turning delivery off or deleting the account ends an address change, even if it's undone", async () => {
  for (const meanwhile of [(r) => r.setDelivery(robin, false), offAndOn, (r) => r.forget(robin), deletedAndBack]) {
    // With no old address, while the confirmation waits.
    const s = app();
    await s.reminders.ready();
    whileAsked(s, 1, meanwhile);
    await assert.rejects(s.reminders.setEmail(robin, ADDRESS), { status: 409, message: /changed while/ });
    assert.equal(s.sent().length, 0);
    // With one, while the message to it waits, then while the confirmation does.
    for (const nth of [1, 2]) {
      const t = app();
      await t.confirm(robin, ADDRESS);
      const before = t.sent().length;
      whileAsked(t, nth, meanwhile);
      await assert.rejects(t.reminders.setEmail(robin, "new@example.com"), { status: 409 });
      assert.deepEqual(t.sent().slice(before).map((m) => m.to), nth === 1 ? [] : [ADDRESS]);
    }
  }
});

test("an address change that's stopped before it's saved leaves the old address alone", async () => {
  const s = app();
  await s.confirm(robin, ADDRESS);
  const before = s.sent().length;
  const changing = s.reminders.setEmail(robin, "new@example.com");
  const turning = offAndOn(s.reminders);
  await assert.rejects(changing, { status: 409 });
  await turning;
  assert.deepEqual([s.reminders.settings(robin).email, s.reminders.settings(robin).emailConfirmed], [ADDRESS, true]);
  assert.equal(s.sent().length, before);
});

test("removing the new address stops its confirmation, and the old one is still told", async () => {
  const s = app();
  await s.confirm(robin, ADDRESS);
  const before = s.sent().length;
  whileAsked(s, 1, (r) => r.removeEmail(robin));
  await assert.rejects(s.reminders.setEmail(robin, "new@example.com"), { status: 409 });
  assert.deepEqual(s.sent().slice(before).map((m) => m.to), [ADDRESS]);
});

test("an address change during a deletion is refused, and nobody is emailed", async () => {
  const s = app();
  await s.confirm(robin, ADDRESS);
  const before = s.sent().length;
  // The ledger has the deletion, but its answer comes back late.
  const { record } = s.ledger;
  let answer;
  const late = new Promise((resolve) => { answer = resolve; });
  s.ledger.record = async (input) => {
    const result = await record(input);
    if (input.kind === "account") await late;
    return result;
  };
  const deleting = s.reminders.forget(robin);
  await new Promise(setImmediate);
  await assert.rejects(s.reminders.setEmail(robin, "new@example.com"), { status: 409 });
  answer();
  await deleting;
  assert.equal(s.sent().length, before);
  assert.deepEqual(s.db.all("SELECT * FROM people"), []);
});

test("an \"off\" from before an address change, saved during it, stops its emails", async () => {
  const s = app();
  await s.confirm(robin, ADDRESS);
  const before = s.sent().length;
  const { record } = s.ledger;
  let answer;
  const late = new Promise((resolve) => { answer = resolve; });
  s.ledger.record = async (input) => {
    const result = await record(input);
    if (input.kind === "delivery") await late;
    return result;
  };
  const turning = s.reminders.setDelivery(robin, false);
  await new Promise(setImmediate);
  whileAsked(s, 1, async () => {
    answer();
    await turning;
  });
  await assert.rejects(s.reminders.setEmail(robin, "new@example.com"), { status: 409 });
  assert.equal(s.sent().length, before);
});

test("a deletion stops the emails as soon as it's asked for", async () => {
  const s = app();
  await s.confirm(robin, ADDRESS);
  const before = s.sent().length;
  const { record } = s.ledger;
  let answer;
  const late = new Promise((resolve) => { answer = resolve; });
  s.ledger.record = async (input) => {
    if (input.kind === "account") await late;
    return record(input);
  };
  let deleting;
  whileAsked(s, 1, (r) => { deleting = r.forget(robin); });
  await assert.rejects(s.reminders.setEmail(robin, "new@example.com"), { status: 409 });
  assert.equal(s.sent().length, before);
  answer();
  await deleting;
  assert.equal(s.reminders.settings(robin).chosen, false);
});

test("with email on, a wrong site address stops the app from starting", () => {
  for (const appUrl of ["http://wrong.example", "talksoon.at", "", undefined])
    assert.throws(() => createReminders({
    startOn: true,
      db: openDatabase(), now: () => NINE, ledger: openLocalLedger({ now: () => NINE }).ledger, appUrl, canReach: () => true, keyed: () => "made-up",
      senders: { email: createEmailSender({ binding: fakeBinding(), allowed: () => true }) },
    }), /https|Invalid URL/);
  for (const appUrl of ["https://talksoon.at", "http://localhost:1", "http://127.0.0.1:1"]) app({ appUrl });
});

test("an email that can't be put together counts as not sent, and goes out once it can", async () => {
  // The address is fine when the app starts, then breaks.
  let site = "http://localhost:1";
  const s = app({ appUrl: { toString: () => site } });
  await s.confirm(robin, ADDRESS);
  await s.reminders.set(robin, KEYS[0], when);
  const before = s.sent().length;
  s.time.now = NINE;
  site = "http://wrong.example";
  await s.reminders.tick();
  const { status, reason, tries } = s.row(KEYS[0]);
  assert.deepEqual([status, reason, tries], ["pending", "NotReady", 1]);
  await assert.rejects(s.reminders.setEmail(robin, "new@example.com"), { status: 503, message: /can't send emails right now/ });
  assert.equal(s.reminders.settings(robin).email, ADDRESS); // Nothing changed.
  assert.equal(s.sent().length, before);
  site = "http://localhost:1";
  for (let i = 0; i < 3; i++) {
    s.time.now += HOUR;
    await s.reminders.tick();
  }
  assert.equal(reminded(s).length, 1);
  assert.equal(s.row(KEYS[0]).status, "sent");
});

test("an address change that ends while the ledger saves it keeps the confirmed address, for good", async () => {
  const off = (r) => r.setDelivery(robin, false);
  for (const meanwhile of [off, offAndOn]) for (const first of [true, false]) {
    const s = app();
    await s.confirm(robin, ADDRESS);
    const before = s.sent().length;
    const { record } = s.ledger;
    s.ledger.record = async (input) => {
      if (input.kind !== "address") return record(input);
      s.ledger.record = record;
      if (first) await meanwhile(s.reminders);
      const result = await record(input);
      if (!first) await meanwhile(s.reminders);
      return result;
    };
    await assert.rejects(s.reminders.setEmail(robin, "new@example.com"), { status: 409, message: /changed while/ });
    assert.ok(!s.log.some((line) => String(line).includes("confirmation"))); // It didn't even try.
    const same = (reminders) => {
      const { email, emailConfirmed } = reminders.settings(robin);
      assert.deepEqual([email, emailConfirmed], [ADDRESS, true]);
    };
    same(s.reminders);
    // The daily job has nothing to undo, before or after a restart.
    s.time.now += HOUR;
    await s.reminders.settleChanges();
    same(s.reminders);
    const again = s.restart();
    await again.start();
    s.time.now += 24 * HOUR;
    await again.settleChanges();
    await again.tick();
    same(again);
    assert.equal(s.sent().length, before);
    // And it still gets reminders.
    await again.setDelivery(robin, true);
    await again.set(robin, KEYS[0], when);
    s.time.now = NINE;
    await again.tick();
    assert.deepEqual(reminded(s).map((m) => m.to), [ADDRESS]);
    assert.equal(s.row(KEYS[0]).status, "sent");
  }
});

test("someone new whose first address is stopped while the ledger saves it has none", async () => {
  const s = app();
  const { record } = s.ledger;
  s.ledger.record = async (input) => {
    if (input.kind === "address") {
      s.ledger.record = record;
      await offAndOn(s.reminders);
    }
    return record(input);
  };
  await assert.rejects(s.reminders.setEmail(robin, ADDRESS), { status: 409 });
  assert.equal(s.reminders.settings(robin).email, null);
  // Nothing is in the way of trying again.
  await s.confirm(robin, ADDRESS);
  assert.equal(s.reminders.settings(robin).emailConfirmed, true);
});

test("an \"off\" from before an address change, saved while the ledger saves the change, keeps the address", async () => {
  const s = app();
  await s.confirm(robin, ADDRESS);
  const before = s.sent().length;
  const { record } = s.ledger;
  let answer;
  const late = new Promise((resolve) => { answer = resolve; });
  let turning;
  s.ledger.record = async (input) => {
    const result = await record(input);
    if (input.kind === "delivery") await late;
    if (input.kind === "address") {
      answer();
      await turning;
    }
    return result;
  };
  turning = s.reminders.setDelivery(robin, false);
  await new Promise(setImmediate);
  await assert.rejects(s.reminders.setEmail(robin, "new@example.com"), { status: 409 });
  s.time.now += HOUR;
  await s.reminders.settleChanges();
  const { email, emailConfirmed, delivery } = s.reminders.settings(robin);
  assert.deepEqual([email, emailConfirmed, delivery], [ADDRESS, true, false]);
  assert.equal(s.sent().length, before);
});

test("an address change stopped early never reaches the ledger", async () => {
  const s = app();
  await s.confirm(robin, ADDRESS);
  const { record } = s.ledger;
  const kinds = [];
  s.ledger.record = (input) => {
    kinds.push(input.kind);
    return record(input);
  };
  const changing = assert.rejects(s.reminders.setEmail(robin, "new@example.com"), { status: 409 });
  await Promise.all([changing, s.reminders.setDelivery(robin, false)]);
  assert.deepEqual(kinds, ["delivery"]);
  assert.equal(s.reminders.settings(robin).email, ADDRESS);
});
