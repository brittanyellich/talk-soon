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
const email = letterReady({ openUrl: "https://talksoon.at/#/letter/3kmadeupkey22", unsubscribeUrl: "https://talksoon.at/#/settings/reminders" });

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
  const no = new Error("made-up");
  assert.equal(await caught(send({ askLedger: async () => { throw no; } })), no);
  assert.deepEqual(flags(await caught(send({ stillAllowed: () => false }))), { ...UNCLEAR, stopped: true });
  assert.equal(binding.sent.length, 0);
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

function app() {
  const time = { now: Date.parse("2026-12-31T20:00:00Z") };
  const now = () => time.now;
  const binding = fakeBinding();
  const db = openDatabase();
  const { ledger } = openLocalLedger({ now });
  const log = [];
  const reminders = createReminders({
    db, now, ledger, appUrl: "http://localhost:1", log: (line) => log.push(line),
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
  return { time, db, ledger, log, binding, reminders, sent, confirm, row, fail, work };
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
  const before = s.sent().length;
  s.ledger.setSwitch("sending", false);
  s.work();
  await assert.rejects(s.reminders.setEmail(robin, ADDRESS), { status: 503, message: /can't send emails right now/ });
  assert.equal(s.sent().length, before);
  assert.ok(!s.log.join().includes("@"));
});

test("only the newest confirmation goes out, and none after the account is deleted", async () => {
  for (const meanwhile of [(r) => r.setEmail(robin, "second@example.com"), (r) => r.forget(robin)]) {
    const s = app();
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
