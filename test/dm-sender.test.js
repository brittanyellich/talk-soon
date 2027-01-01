import assert from "node:assert/strict";
import test from "node:test";
import { createDmSender } from "../src/dm-sender.js";

// The DM sender against a made-up chat service.
const US = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const robin = "did:example:robin";
const LETTER = "3kabcdefghij2";
const text = `Told you we'd talk soon 💌 A letter is ready to open: https://example.com/#/letter/${LETTER}`;
const NOW = Date.parse("2027-06-30T16:00:00Z");
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ok = (body) => ({ status: 200, body });
const no = (status, error, headers) => ({ status, body: error && { error }, headers });
const NONCE = no(401, "use_dpop_nonce", { "www-authenticate": 'DPoP error="use_dpop_nonce"' });

// `answers` has what each method says: an answer, a list to go through, an
// error to throw, or a function.
function chat(answers = {}) {
  const s = { steps: [], sent: [], sender: null };
  const all = {
    getConvoAvailability: ok({ canChat: true, convo: { id: "c1" } }),
    getConvoForMembers: ok({ convo: { id: "c1" } }),
    getMessages: ok({ messages: [] }),
    sendMessage: ok({ id: "m1" }),
    ...answers,
  };
  s.sender = createDmSender({
    did: US, now: () => NOW,
    async prepare(method, name, input) {
      const short = name.replace("chat.bsky.convo.", "");
      s.steps.push(`prepare ${short}`);
      await null;
      return async (signal) => {
        assert.ok(signal instanceof AbortSignal);
        assert.equal(method, short === "sendMessage" ? "POST" : "GET");
        s.steps.push(short);
        if (short === "sendMessage") s.sent.push(input);
        let answer = all[short];
        if (Array.isArray(answer)) answer = answer.length > 1 ? answer.shift() : answer[0];
        if (typeof answer === "function") answer = answer(input);
        if (answer instanceof Error) throw answer;
        return { ...answer, headers: new Headers(answer.headers) };
      };
    },
  });
  s.send = (more = {}) => s.sender.send({
    key: `${robin}/${LETTER}/dm`, to: robin, text,
    askLedger: async () => void s.steps.push("ledger"),
    stillAllowed: () => { s.steps.push("allowed"); return true; },
    ...more,
  });
  return s;
}
const problemOf = async (work) => {
  try {
    await work;
  } catch ({ refused, final, stopped, wait, code, maybeUs }) {
    return JSON.parse(JSON.stringify({ refused, final, stopped, wait, code, maybeUs }));
  }
  return "fine";
};

test("everything that waits comes first, then the check, then the message", async () => {
  const s = chat();
  await s.send();
  assert.deepEqual(s.steps, ["prepare getConvoForMembers", "getConvoForMembers", "prepare sendMessage", "ledger", "allowed", "sendMessage"]);
  const [{ convoId, message }] = s.sent;
  assert.deepEqual([convoId, message.text], ["c1", text]);
  // The link covers exactly the address, counted in bytes.
  const [{ index, features }] = message.facets;
  const url = `https://example.com/#/letter/${LETTER}`;
  assert.equal(Buffer.from(text).subarray(index.byteStart, index.byteEnd).toString(), url);
  assert.deepEqual(features, [{ $type: "app.bsky.richtext.facet#link", uri: url }]);
});

test("nothing waits between the last check and the message", async () => {
  const s = chat();
  await s.send({ stillAllowed: () => { queueMicrotask(() => s.steps.push("later")); return true; } });
  assert.ok(s.steps.indexOf("sendMessage") < s.steps.indexOf("later"));
});

test("if it's no longer wanted, nothing is sent", async () => {
  const s = chat();
  assert.deepEqual(await problemOf(s.send({ stillAllowed: () => false })), { stopped: true });
  const no = new Error("no");
  await assert.rejects(s.send({ askLedger: async () => { throw no; } }), no);
  assert.equal(s.sent.length, 0);
});

test("what each answer to finding the conversation means", async () => {
  const final = ["BlockedActor", "BlockedSubject", "MessagesDisabled", "NotFollowedBySender", "RecipientNotFound"];
  const cases = [
    ...final.map((code) => [no(400, code), { final: true, code }]),
    [no(400, "SomethingNew"), { refused: true, code: "SomethingNew" }],
    // It may be theirs, so one person can't make everyone's DMs wait.
    [no(400, "AccountSuspended"), { refused: true, code: "AccountSuspended" }],
    [no(400, "has someone@example.com in it"), { refused: true, code: "Http400" }],
    [no(401, "AccountTakedown"), { refused: true, wait: HOUR, code: "AccountTakedown" }],
    [no(403), { refused: true, code: "Http403", maybeUs: true }],
    [no(403, "AccountTakedown"), { refused: true, code: "AccountTakedown", maybeUs: true }],
    [no(403, "BlockedActor"), { final: true, code: "BlockedActor" }],
    [no(429, "RateLimitExceeded"), { refused: true, wait: HOUR, code: "SlowDown" }],
    [no(429, null, { "retry-after": "90" }), { refused: true, wait: 90_000, code: "SlowDown" }],
    [no(429, null, { "ratelimit-reset": `${NOW / 1000 + 300}` }), { refused: true, wait: 300_000, code: "SlowDown" }],
    [no(429, null, { "ratelimit-reset": `${NOW / 1000 - 5}`, "retry-after": "soon" }), { refused: true, wait: HOUR, code: "SlowDown" }],
    [no(500, "InternalServerError"), { refused: true, code: "InternalServerError" }],
    [no(502, "UpstreamFailure"), { refused: true, wait: 10 * MINUTE, code: "UpstreamFailure" }],
    [new TypeError("fetch failed"), { refused: true, wait: 10 * MINUTE, code: "NoAnswer" }],
    [ok({}), { refused: true, code: "NoConversation" }],
    [NONCE, { refused: true, code: "NewNonce" }],
  ];
  for (const [answer, expected] of cases) {
    const s = chat({ getConvoForMembers: answer });
    assert.deepEqual(await problemOf(s.send()), expected, JSON.stringify(answer));
    assert.ok(!s.steps.includes("ledger"));
  }
  const s = chat({ getConvoForMembers: [NONCE, ok({ convo: { id: "c1" } })] });
  assert.equal(await problemOf(s.send()), "fine");
});

test("after the message itself, only a clear no means it wasn't sent", async () => {
  const unclear = {};
  const cases = [
    [new TypeError("fetch failed"), unclear], [no(500, "InternalServerError"), unclear], [no(502), unclear], [no(503), unclear], [no(504), unclear],
    [no(408), unclear], [no(302), unclear], [ok({}), unclear], [ok(null), unclear],
    [no(400, "ConvoLocked"), { final: true, code: "ConvoLocked" }],
    [no(400, "InvalidConvo"), { refused: true, code: "InvalidConvo" }],
    [no(403), { refused: true, code: "Http403", maybeUs: true }],
    [no(401, "InvalidToken"), { refused: true, wait: HOUR, code: "InvalidToken" }],
    [no(429, null, { "retry-after": "60" }), { refused: true, wait: MINUTE, code: "SlowDown" }],
    [NONCE, { refused: true, code: "NewNonce" }],
  ];
  for (const [answer, expected] of cases) {
    const s = chat({ sendMessage: answer });
    assert.deepEqual(await problemOf(s.send()), expected, JSON.stringify(answer));
    assert.equal(s.sent.length, 1, "never sent again by itself");
  }
});

test("looking for a message only counts ours, for exactly that letter", async () => {
  const look = (pages, letter = LETTER) => {
    const s = chat({ getMessages: ({ cursor }) => ok({ messages: pages[Number(cursor ?? 0)] ?? [], cursor: pages[Number(cursor ?? 0) + 1] && `${Number(cursor ?? 0) + 1}` }) });
    return s.sender.find(`${robin}/${letter}/dm`);
  };
  const ours = { sender: { did: US }, text };
  assert.equal(await look([[ours]]), true);
  assert.equal(await look([[], [{}, ours]]), true);
  assert.equal(await look([[]]), false);
  assert.equal(await look([[{ sender: { did: robin }, text }]]), false);
  assert.equal(await look([[{ ...ours, text: `${text}x` }, { ...ours, text: text.replace(LETTER, "3kabcdefghij3") }]]), false);
  assert.equal(await look([...Array(5).fill([]), [ours]]), false, "only looks so far back");

  const none = chat({ getConvoAvailability: ok({ canChat: true }) });
  assert.equal(await none.sender.find(`${robin}/${LETTER}/dm`), false);
  assert.ok(!none.steps.includes("getConvoForMembers"), "looking doesn't start a conversation");
  await assert.rejects(chat({ getMessages: no(500) }).sender.find(`${robin}/${LETTER}/dm`));
});

test("only a clear yes means someone can be messaged", async () => {
  assert.equal(await chat().sender.canSend(robin), true);
  for (const body of [{ canChat: false }, { canChat: "true" }, {}]) assert.equal(await chat({ getConvoAvailability: ok(body) }).sender.canSend(robin), false);
  await assert.rejects(chat({ getConvoAvailability: no(500) }).sender.canSend(robin));
});
