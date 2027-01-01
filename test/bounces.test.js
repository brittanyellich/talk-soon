import assert from "node:assert/strict";
import test from "node:test";
import { goneForGood } from "../src/bounces.js";
import { createEmailSender } from "../src/email-sender.js";
import { openLocalLedger } from "../src/local-ledger.js";
import { openDatabase } from "../src/node-database.js";
import { createReminders } from "../src/reminders.js";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const ADDRESS = "robin@example.com";
const DOMAIN = "talksoon.at";
const [robin, sam] = ["did:example:robin", "did:example:sam"];

// As in Cloudflare's docs.
const event = (kind, { to = ADDRESS, at = 0, code = "5.1.1", type = "hard", source } = {}) => ({
  type: `cf.email.sending.message.${kind}`,
  source: source ?? { type: "email.sending", zoneId: "made-up", domain: DOMAIN },
  payload: {
    eventId: "made-up", messageId: "made-up", sender: "hello@talksoon.at", recipient: to, terminal: true,
    delivery: { status: kind, smtpStatusCode: "550", smtpEnhancedStatusCode: code, smtpResponse: `550 ${code} made-up` },
    ...(["bounced", "deferred"].includes(kind) && { bounce: { type, classification: "made-up", reason: "made-up" } }),
    ...(kind === "complained" && { complaint: { type: "abuse" } }),
    ...(kind === "rejected" && { rejection: { reason: "suppressed", party: "recipient" } }),
  },
  metadata: { eventSchemaVersion: 1, eventTimestamp: new Date(at).toISOString() },
});

async function setup() {
  const s = { now: Date.parse("2027-01-04T20:00:00Z"), sent: [], log: [] };
  const now = () => s.now;
  s.db = openDatabase();
  s.ledger = openLocalLedger({ now }).ledger;
  const binding = { send: async (message) => { s.sent.push(message); return { messageId: "made-up" }; } };
  s.open = (sendingDomain = DOMAIN) => {
    s.reminders = createReminders({ startOn: true, db: s.db, now, ledger: s.ledger, appUrl: "http://localhost:1", sendingDomain, log: (line) => s.log.push(line),
      senders: { email: createEmailSender({ binding, allowed: () => true }) } });
  };
  s.open();
  s.confirm = async (did, address = ADDRESS) => {
    await s.reminders.setEmail(did, address);
    s.reminders.confirmEmail(s.sent.at(-1).text.match(/#\/confirm\/(\S+)/)[1]);
    s.now += MINUTE;
  };
  s.address = (did) => s.reminders.settings(did).email;
  s.get = (kind, more) => s.reminders.emailEvent(event(kind, { at: s.now, ...more }));
  await s.confirm(robin);
  return s;
}

test("an address goes when its mailbox doesn't exist, or the person reports spam", async () => {
  for (const [kind, more] of [...["5.1.1", "5.1.3", "5.1.6", "5.1.10"].map((code) => ["bounced", { code }]), ["complained"], ["complained", { to: "Robin@Example.COM" }]]) {
    const s = await setup();
    await s.confirm(sam, "sam@example.com");
    const before = s.reminders.settings(robin);
    await s.get(kind, more);
    assert.deepEqual(s.reminders.settings(robin), { ...before, email: null, emailConfirmed: false });
    assert.equal(s.address(sam), "sam@example.com");
    // The ledger agrees, so it stays gone.
    assert.equal((await s.ledger.look({ did: robin, kind: "address" })).value, "removed");
    assert.ok(!/@|did:/.test(s.log.join()));
  }
});

test("it still goes while sending is paused", async () => {
  const s = await setup();
  await s.reminders.setSwitch("sending", false);
  await s.get("complained");
  assert.equal(s.address(robin), null);
});

test("any other event changes nothing, and doesn't ask the ledger", async () => {
  const s = await setup();
  for (const name of ["record", "look", "state"]) s.ledger[name] = () => assert.fail(name);
  for (const kind of ["delivered", "deferred", "failed", "rejected", "opened"]) await s.get(kind);
  // Blocked, full, switched off, too much at once, or no reason.
  for (const code of ["5.7.1", "5.7.26", "5.2.2", "5.2.1", "5.1.8", "5.1.0", "5.0.0", "4.1.1", "", undefined, "5.1.11"]) await s.get("bounced", { code: code ?? null });
  await s.get("bounced", { type: "soft" });
  await s.get("complained", { to: "someone@example.com" }).catch(() => {});
  assert.equal(s.address(robin), ADDRESS);
});

test("something we can't read is ignored", () => {
  const without = (change) => {
    const made = event("complained");
    change(made);
    return made;
  };
  for (const bad of [undefined, null, 1, "text", [], {}, { type: "cf.email.sending.message.complained" }, { type: "cf.email.sending.message.bounced" },
    { ...event("complained"), type: "complained" }, { ...event("complained"), type: "cf.email.routing.message.complained" },
    without((e) => delete e.payload.recipient), without((e) => { e.payload.recipient = ["robin@example.com"]; }), without((e) => { e.payload.recipient = ""; }),
    without((e) => delete e.metadata), without((e) => { e.metadata.eventTimestamp = "yesterday"; }), without((e) => { e.metadata.eventTimestamp = 5; })])
    assert.equal(goneForGood(bad, DOMAIN), null);
  assert.deepEqual(goneForGood(event("complained", { at: 5000 }), DOMAIN), { address: ADDRESS, at: 5000 });
});

test("it goes from every account that uses it, confirmed or not", async () => {
  const s = await setup();
  await s.reminders.setEmail(sam, ADDRESS);
  s.now += MINUTE;
  // One of them can't be saved at first.
  const { record } = s.ledger;
  s.ledger.record = async (input) => {
    if (input.did === robin) throw new Error("made-up");
    return record(input);
  };
  await assert.rejects(s.get("bounced"), { status: 503 });
  assert.deepEqual([s.address(robin), s.address(sam)], [ADDRESS, null]);
  s.ledger.record = record;
  await s.get("bounced");
  assert.equal(s.address(robin), null);
});

test("getting it twice, or late, never removes an address that was added again", async () => {
  const s = await setup();
  const old = event("bounced", { at: s.now });
  await s.reminders.emailEvent(old);
  await s.reminders.emailEvent(old);
  assert.equal(s.address(robin), null);
  s.now += MINUTE;
  await s.confirm(robin);
  await s.reminders.emailEvent(old);
  assert.equal(s.address(robin), ADDRESS);
  // A new one counts.
  await s.get("bounced");
  assert.equal(s.address(robin), null);
  // For an address they've already changed.
  s.now += DAY;
  await s.confirm(robin, "new@example.com");
  await s.get("bounced");
  assert.equal(s.address(robin), "new@example.com");
  await Promise.all([s.get("complained", { to: "new@example.com" }), s.get("bounced", { to: "new@example.com" })]);
  assert.equal(s.address(robin), null);
});

test("an address change that didn't happen doesn't make an old address look new", async () => {
  const s = await setup();
  const old = event("complained", { at: s.now });
  const { record } = s.ledger;
  s.ledger.record = async (input) => {
    s.ledger.record = record;
    const answer = await record(input);
    s.now += MINUTE;
    await s.reminders.setDelivery(robin, false);
    await s.reminders.setDelivery(robin, true);
    return answer;
  };
  await assert.rejects(s.reminders.setEmail(robin, "new@example.com"), { status: 409 });
  assert.equal(s.address(robin), ADDRESS);
  await s.reminders.emailEvent(old);
  assert.equal(s.address(robin), null);
});

test("an address added again at the very same moment as an event stays", async () => {
  const s = await setup();
  const old = event("bounced", { at: s.now });
  await s.reminders.emailEvent(old);
  await s.confirm(robin); // The clock only moves after this.
  await s.reminders.emailEvent(old);
  assert.equal(s.address(robin), ADDRESS);
});

test("an address from before we kept the time can still go", async () => {
  const s = await setup();
  s.db.run("UPDATE people SET email_since = NULL");
  await s.get("bounced");
  assert.equal(s.address(robin), null);
});

test("it's tried again if they're changing their address, so the new one stays", async () => {
  const s = await setup();
  const { record } = s.ledger;
  s.ledger.record = async (input) => {
    s.ledger.record = record;
    await assert.rejects(s.get("bounced"), { status: 503 });
    return record(input);
  };
  await s.reminders.setEmail(robin, "new@example.com");
  await s.get("bounced");
  assert.equal(s.address(robin), "new@example.com");
});

test("one that's removed while another is being saved isn't removed again", async () => {
  const s = await setup();
  await s.confirm(sam);
  const { record } = s.ledger;
  const asked = [];
  s.ledger.record = async (input) => {
    asked.push(input.did);
    if (asked.length === 1) await s.reminders.removeEmail(input.did === robin ? sam : robin);
    return record(input);
  };
  await s.get("bounced");
  assert.deepEqual([s.address(robin), s.address(sam), asked.length], [null, null, 2]);
});

test("an address added while the ledger is saving it stays", async () => {
  for (const address of ["new@example.com", ADDRESS]) {
    const s = await setup();
    const { record } = s.ledger;
    s.ledger.record = async (input) => {
      s.ledger.record = record;
      const answer = await record(input);
      if (address === ADDRESS) await s.reminders.removeEmail(robin);
      s.now += MINUTE;
      await s.reminders.setEmail(robin, address);
      return answer;
    };
    await s.get("bounced");
    assert.equal(s.address(robin), address);
    // The ledger agrees with the newer one.
    s.now += 11 * MINUTE;
    await s.reminders.settleChanges();
    assert.equal(s.address(robin), address);
  }
});

test("it needs the ledger, and waits while the site is closed", async () => {
  const s = await setup();
  const { record, state } = s.ledger;
  s.ledger.record = async () => { throw new Error("made-up"); };
  await assert.rejects(s.get("bounced"), { status: 503 });
  assert.equal(s.address(robin), ADDRESS);
  // Something newer won, but the address is still here.
  s.ledger.record = async () => ({ saved: false });
  await assert.rejects(s.get("bounced"), { status: 503 });
  s.ledger.record = record;
  s.ledger.state = async () => ({ restore: 2, restoring: false });
  s.open();
  // Even for one we don't know: the restore may have lost it.
  for (const to of [ADDRESS, "someone@example.com"]) await assert.rejects(s.get("bounced", { to }), { status: 503 });
  s.ledger.state = state;
  await s.get("bounced");
  assert.equal(s.address(robin), null);
});

test("a reminder on its way to a dead address isn't tried again", async () => {
  const s = await setup();
  s.db.run(`INSERT INTO deliveries (did, letter, channel, status, next_try, attempt) VALUES (?, '3kabcdefghij2', 'email', 'sending', ?, 'made-up')`, robin, s.now + DAY);
  const { record } = s.ledger;
  s.ledger.record = async (input) => {
    assert.equal(s.db.get("SELECT status FROM deliveries").status, "stopping");
    return record(input);
  };
  await s.get("bounced");
  assert.equal(s.db.get("SELECT status FROM deliveries").status, "stopping");
});

test("only events about our own domain count", async () => {
  const s = await setup();
  for (const kind of ["bounced", "complained"])
    for (const source of [{ domain: "example.com" }, { domain: "mail.talksoon.at" }, { domain: "nottalksoon.at" }, { domain: "" }, { domain: null }, { domain: [DOMAIN] }, {}]) {
      await s.get(kind, { source });
      assert.equal(s.address(robin), ADDRESS, JSON.stringify(source));
    }
  const { source, ...none } = event("bounced", { at: s.now });
  await s.reminders.emailEvent(none);
  assert.equal(s.address(robin), ADDRESS);

  // Without the setting, nothing matches, not even an event with no domain.
  s.open("");
  for (const input of [none, event("bounced", { at: s.now }), event("bounced", { at: s.now, source: { domain: "" } })]) {
    assert.equal(goneForGood(input, undefined), null);
    await assert.rejects(s.reminders.emailEvent(input), /isn't set/);
  }
  assert.equal(s.address(robin), ADDRESS);
  s.open();
  await s.get("bounced");
  assert.equal(s.address(robin), null);
});
