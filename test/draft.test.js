import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { FILES } from "../src/handler.js";
import { PAST, createDrafts, isAboutDraft, newDraft } from "../src/shared/draft.js";

const [robin, sam] = ["did:plc:robin", "did:plc:sam"];
const DAY = 24 * 60 * 60_000;
function browser() {
  const kept = new Map();
  const b = {
    now: Date.parse("2027-01-02T20:00:00Z"), kept, full: false, blocked: false,
    storage: {
      getItem: (key) => kept.get(key) ?? null,
      setItem(key, value) {
        if (b.full) throw new Error("Full");
        kept.set(key, value);
      },
      removeItem: (key) => kept.delete(key),
    },
    tab: (ahead = 0) => createDrafts({ now: () => b.now + ahead, storage: () => {
      if (b.blocked) throw new Error("Blocked");
      return b.storage;
    } }),
    saved: () => JSON.parse(kept.get("talksoon.draft") ?? "null"),
  };
  return b;
}
const write = (text, more) => ({ ...newDraft(), text, ...more });

test("a letter comes back with its date after a reload", () => {
  const b = browser();
  const draft = write("Dear me", { choice: "custom", custom: "2028-03-04" });
  b.tab().save(robin, { ...draft, email: "robin@example.com", dm: true });
  const again = b.tab();
  assert.deepEqual(again.find(robin), draft);
  assert.ok(again.isSaved(robin, draft));
  // Only what we say we keep.
  assert.deepEqual(Object.keys(b.saved()).sort(), ["at", "choice", "custom", "did", "id", "text"]);
});

test("someone else signing in never sees it, and it's gone", () => {
  const b = browser();
  b.tab().save(robin, write("Dear me"));
  const tab = b.tab();
  assert.equal(tab.has(sam), false);
  assert.equal(tab.find(sam), null);
  assert.equal(b.kept.size, 0);
  assert.equal(tab.find(robin), null);
});

test("it's deleted after 7 days without changes, or if it can't be trusted", () => {
  const b = browser();
  const draft = write("Dear me");
  b.tab().save(robin, draft);
  b.now += 7 * DAY;
  b.tab().tidy();
  assert.ok(b.saved());
  b.now += 1;
  const tab = b.tab();
  tab.tidy();
  assert.equal(b.kept.size, 0);
  // A change starts the week again, even in a tab that stayed open.
  tab.save(robin, draft);
  b.now += 6 * DAY;
  tab.save(robin, { ...draft, text: "Dear me, again" });
  b.now += 6 * DAY;
  assert.equal(b.tab().find(robin).text, "Dear me, again");
  b.now += 2 * DAY;
  tab.save(robin, draft);
  assert.ok(tab.isSaved(robin, draft));

  const good = b.saved();
  for (const bad of ["not JSON", "null", "[]", ...[{ at: b.now + DAY + 1 }, { at: "soon" }, { at: null }, { text: 5 }, { text: " " }, { id: null }, { did: null }, { choice: null }, { custom: null }].map((wrong) => JSON.stringify({ ...good, ...wrong }))]) {
    b.kept.set("talksoon.draft", bad);
    b.tab().tidy();
    assert.equal(b.kept.size, 0, bad);
  }
});

test("two tabs with different letters don't touch each other's", () => {
  const b = browser();
  const [one, two] = [b.tab(), b.tab()];
  const [first, second] = [write("First letter"), write("Second letter")];
  one.save(robin, first);
  two.save(robin, second);
  assert.ok(one.isSaved(robin, first));
  assert.equal(two.isSaved(robin, second), false, "and the second one says so");
  two.removeLetter(second.id); // Sealed or cleared.
  assert.ok(one.isSaved(robin, first));
  // Once the first is sealed, there's room for another.
  const third = write("Third letter");
  one.removeLetter(first.id);
  two.save(robin, third);
  assert.ok(two.isSaved(robin, third));
});

test("once a letter is sealed or cleared, or they sign out, another tab can't bring it back", () => {
  for (const [what, end] of [["sealed or cleared", (tab, id) => tab.removeLetter(id)], ["signed out", (tab) => tab.remove()]]) {
    const b = browser();
    const [one, two] = [b.tab(), b.tab()];
    const draft = write("Dear me");
    one.save(robin, draft);
    const other = two.find(robin);
    other.text += ", and more";
    two.save(robin, other);
    assert.equal(one.isSaved(robin, draft), false);
    end(two, draft.id);
    assert.equal(b.kept.size, 0, what);
    assert.equal(two.isSaved(robin, other), false);
    for (const tab of [one, two]) {
      tab.save(robin, { ...other, text: "Typing more" });
      assert.equal(b.kept.size, 0, what);
    }
    // Nor over a letter started since.
    const next = write("Next letter");
    one.save(robin, next);
    two.save(robin, other);
    assert.ok(one.isSaved(robin, next));
  }
});

test("sealing an old copy leaves newer words, and signing out still deletes them", () => {
  const b = browser();
  const [old, newer] = [b.tab(), b.tab()];
  const draft = write("Hello");
  old.save(robin, draft);
  const more = { ...newer.find(robin), text: "Hello, and an hour more" };
  newer.save(robin, more);
  old.removeLetter(draft.id);
  assert.ok(newer.isSaved(robin, more));
  // The other tab can carry on, or if it's closed, they're there next time.
  const still = { ...more, text: "Hello, and more still" };
  newer.save(robin, still);
  assert.ok(newer.isSaved(robin, still));
  assert.equal(old.find(robin).text, still.text);
  b.tab().remove();
  assert.equal(b.kept.size, 0);
});

test("an old tab can't replace or clear newer words in the same letter", () => {
  const b = browser();
  const [old, newer] = [b.tab(), b.tab()];
  const draft = write("Hello");
  old.save(robin, draft);
  const more = { ...newer.find(robin), text: "Hello, and an hour more" };
  newer.save(robin, more);
  for (const change of [{ text: "Hello!" }, { choice: "5y" }]) {
    old.save(robin, { ...draft, ...change });
    assert.equal(b.saved().text, more.text);
    assert.equal(old.isSaved(robin, { ...draft, ...change }), false);
  }
  old.removeLetter(draft.id);
  assert.equal(b.saved().text, more.text);
  // The newer tab carries on, and a reload catches the old one up.
  newer.save(robin, { ...more, text: "Hello, and more still" });
  const reloaded = b.tab();
  const caughtUp = reloaded.find(robin);
  assert.equal(caughtUp.text, "Hello, and more still");
  reloaded.save(robin, { ...caughtUp, text: "From the old tab" });
  assert.equal(b.saved().text, "From the old tab");
  reloaded.removeLetter(draft.id);
  assert.equal(b.kept.size, 0);
  // If both end up with the same words, either can carry on.
  const [one, two] = [b.tab(), b.tab()];
  const shared = write("Same");
  one.save(robin, shared);
  two.find(robin);
  b.now += 5;
  two.save(robin, shared);
  assert.ok(one.isSaved(robin, shared));
  one.save(robin, { ...shared, text: "Same, and more" });
  assert.equal(b.saved().text, "Same, and more");
});

test("newer words saved by another tab during a read aren't taken for this tab's", () => {
  const ways = [["find", (tab) => tab.find(robin)], ["isSaved", (tab, draft) => assert.ok(tab.isSaved(robin, draft))]];
  for (const [what, look] of ways) for (const then of ["save", "removeLetter"]) {
    const b = browser();
    const [old, newer] = [b.tab(), b.tab()];
    const draft = write("Hello");
    old.save(robin, draft);
    const more = { ...newer.find(robin), text: "Hello, and an hour more" };
    const { getItem } = b.storage;
    b.storage.getItem = (key) => {
      const before = getItem(key);
      b.storage.getItem = getItem;
      newer.save(robin, more);
      return before;
    };
    look(old, draft);
    assert.equal(b.saved().text, more.text);
    if (then === "save") old.save(robin, { ...draft, text: "Hello!" });
    else old.removeLetter(draft.id);
    assert.equal(b.saved()?.text, more.text, `${what}, then ${then}`);
  }
});

test("a clock that's a little behind doesn't delete it", () => {
  const b = browser();
  const [one, two] = [b.tab(), b.tab()];
  const draft = write("Dear me");
  one.save(robin, draft);
  for (const back of [1, 2000, DAY - 2001]) {
    b.now -= back;
    two.tidy();
    assert.ok(one.isSaved(robin, draft), String(back));
  }
  one.save(robin, { ...draft, text: "Still writing" });
  assert.equal(b.tab().find(robin).text, "Still writing");

  // Two tabs that disagree, whichever is ahead.
  for (const [first, second] of [[0, 1], [1, 0], [0, 100], [100, 0]]) {
    const b = browser();
    const [one, two] = [b.tab(first), b.tab(second)];
    const draft = write("Hello");
    one.save(robin, draft);
    const before = b.kept.get("talksoon.draft");
    const more = two.find(robin);
    assert.equal(b.kept.get("talksoon.draft"), before, "reading never rewrites it");
    more.text += ", and more";
    two.save(robin, more);
    assert.equal(one.isSaved(robin, draft), false);
    assert.ok(two.isSaved(robin, more), `${first} and ${second}`);
  }
});

test("a letter sealed before it could be saved isn't saved by typing more", () => {
  const b = browser();
  const tab = b.tab();
  const draft = write("Dear me");
  b.full = true;
  tab.save(robin, draft);
  tab.removeLetter(draft.id);
  b.full = false;
  tab.save(robin, draft);
  assert.equal(b.kept.size, 0);
});

test("full or blocked storage never stops the page, or says it's saved", () => {
  const b = browser();
  const tab = b.tab();
  const draft = write("Dear me");
  tab.save(robin, draft);
  b.full = true;
  const longer = { ...draft, text: "Dear me, and more" };
  tab.save(robin, longer);
  assert.equal(tab.isSaved(robin, longer), false);
  b.full = false;
  tab.save(robin, longer);
  assert.ok(tab.isSaved(robin, longer));
  b.blocked = true;
  const fresh = b.tab();
  fresh.tidy();
  fresh.save(robin, draft);
  fresh.removeLetter(draft.id);
  fresh.remove();
  assert.equal(fresh.find(robin), null);
  assert.equal(fresh.has(robin), false);
  assert.equal(fresh.isSaved(robin, draft), false);
});

test("a letter that can't be read for a moment isn't deleted", () => {
  const b = browser();
  const tab = b.tab();
  const draft = write("Dear me");
  tab.save(robin, draft);
  const { getItem } = b.storage;
  b.storage.getItem = () => { throw new Error("Busy"); };
  tab.tidy();
  assert.equal(tab.find(robin), null);
  assert.equal(tab.isSaved(robin, draft), false);
  b.storage.getItem = getItem;
  assert.equal(b.tab().find(robin).text, "Dear me");
  tab.save(robin, { ...draft, text: "Dear me, and more" });
  assert.equal(b.saved().text, "Dear me, and more");
});

test("a tab that can't look never saves over what may be there", () => {
  for (const kind of [undefined, PAST]) {
    const b = browser();
    const open = () => createDrafts({ now: () => b.now, storage: () => b.storage, kind });
    const [one, two] = [open(), open()];
    const first = { ...newDraft(kind), text: "original" };
    const second = { ...newDraft(kind), text: "replacement" };
    one.save(robin, first);
    const { getItem, setItem } = b.storage;
    let writes = 0;
    b.storage.getItem = () => { throw new Error("Busy"); };
    b.storage.setItem = (...args) => { writes++; setItem(...args); };
    two.save(robin, second);
    assert.equal(two.isSaved(robin, second), false);
    assert.equal(writes, 0);
    b.storage.getItem = getItem;
    assert.equal(two.isSaved(robin, second), false);
    assert.equal(open().find(robin).text, "original");
    // With nothing there, the next thing they type is saved.
    one.removeLetter(first.id);
    two.save(robin, second);
    assert.ok(two.isSaved(robin, second));
  }
});

test("any part that isn't saved counts", () => {
  const b = browser();
  const tab = b.tab();
  const draft = write("Dear me", { choice: "custom", custom: "2028-03-04" });
  tab.save(robin, draft);
  for (const change of [{ text: "Dear" }, { choice: "5y" }, { custom: "2029-01-01" }, { id: "other" }])
    assert.equal(tab.isSaved(robin, { ...draft, ...change }), false, JSON.stringify(change));
  assert.equal(tab.isSaved(sam, draft), false);
  assert.deepEqual(["talksoon.draft", "talksoon.past", null, "talksoon.theme"].map((key) => isAboutDraft({ key })), [true, true, true, false]);
});

test("a past letter is kept separately, with its own dates", () => {
  const b = browser();
  const open = () => [b.tab(), createDrafts({ now: () => b.now, storage: () => b.storage, kind: PAST })];
  const [letters, past] = open();
  const letter = write("Dear me");
  const old = { ...newDraft(PAST), text: "Dear past me", delivered: "2025-01-02", wrote: "2024-01-02" };
  letters.save(robin, letter);
  past.save(robin, old);
  const [lettersAgain, pastAgain] = open();
  assert.deepEqual(lettersAgain.find(robin), letter);
  assert.deepEqual(pastAgain.find(robin), old);
  assert.deepEqual(Object.keys(JSON.parse(b.kept.get("talksoon.past"))).sort(), ["at", "delivered", "did", "id", "text", "wrote"]);
  for (const change of [{ text: "Dear" }, { delivered: "" }, { wrote: "" }])
    assert.equal(pastAgain.isSaved(robin, { ...old, ...change }), false, JSON.stringify(change));
  pastAgain.removeLetter(old.id);
  assert.ok(letters.isSaved(robin, letter), "finishing one leaves the other");
  assert.equal(b.kept.has("talksoon.past"), false);
  // The same rules: someone else never sees it, and it goes after a week.
  const [, another] = open();
  another.save(robin, { ...old, id: "another" });
  assert.equal(open()[1].find(sam), null);
  assert.equal(b.kept.has("talksoon.past"), false);
  open()[1].save(robin, { ...old, id: "last" });
  b.now += 7 * DAY + 1;
  open()[1].tidy();
  assert.equal(b.kept.has("talksoon.past"), false);
});

test("the page deletes it at the right moment", () => {
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  const part = (from, to) => app.slice(app.indexOf(from), app.indexOf(to, app.indexOf(from)));
  const inOrder = (code, ...parts) => parts.reduce((at, next) => {
    const found = code.indexOf(next, at);
    assert.ok(found >= 0, `${next} is missing or too early`);
    return found + next.length;
  }, 0);
  // Before anything is sent, so a failed request can't leave it behind.
  inOrder(part("async function leave(", "\n}"), "drafts.remove();", "session.signOut();", "drafts.remove();", "await");
  inOrder(part("async function leave(", "\n}"), "pastDrafts.remove();", "session.signOut();", "pastDrafts.remove();", "await");
  // Only once the letter is in their account, and before asking for a reminder.
  const write = part("async function writePage(", "\n}\n");
  const seal = part("  const seal = async", "\n  };\n");
  inOrder(seal, "[text.value, date.value()]", "lock(true);", "await how.save(", "await letters.seal({ text: words, opensOn,", "drafts.removeLetter(draft.id);", "person.draft = newDraft();", "return", "catch", "lock(false);", "throw error;");
  const until = seal.slice(0, seal.indexOf("await letters.seal("));
  assert.doesNotMatch(until, /drafts\./, "a letter that couldn't be sealed stays");
  assert.doesNotMatch(seal.slice(seal.indexOf("catch")), /drafts\./);
  assert.match(write, /lock = \(on\) => \(text\.readOnly = date\.node\.disabled = on\);/);
  inOrder(write, "const sealing = seal();", "person.sealing = sealing.catch(", "await sealing;", "askForReminder(");
  // Coming back to Write while it's being sealed waits to hear how that went.
  inOrder(write, "await person.sealing;", "drafts.find(", 'await api("GET", "/api/settings");', "await person.sealing;", "const draft = person.draft;");
  inOrder(part("function deletePage(", "\n}\n"), 'await api("DELETE", "/api/me")', "person.draft = newDraft();", "person.pastDraft = newDraft(PAST);", "drafts.remove();", "pastDrafts.remove();", "await");
  // A past letter goes once it's in their account, and stays if it couldn't be added.
  const addPast = part("  const add = async", "\n  };\n");
  inOrder(addPast, "lock(true);", "await letters.addPast(words);", "pastDrafts.removeLetter(draft.id);", "newDraft(PAST)", "catch", "lock(false);", "throw error;");
  assert.doesNotMatch(addPast.slice(0, addPast.indexOf("await letters.addPast(")), /pastDrafts\./);
  inOrder(part("async function addPage(", "\n}\n"), "await person.adding;", "pastDrafts.find(", "await person.adding;", "let draft = person.pastDraft;");
  // On every page, before finding out who's signed in.
  inOrder(app, "drafts.tidy();", "pastDrafts.tidy();", "session = await createSession(");
  assert.equal(app.match(/drafts\.save\(/gi).length, app.match(/mayKeep\(\)\) (drafts|pastDrafts)\.save\(/g).length, "never saved for someone who's signed out");
});

test("our server has every file the page asks for", () => {
  const app = readFileSync(new URL("../public/app.js", import.meta.url), "utf8");
  for (const [, path] of app.matchAll(/ from "(\/shared\/[^"]+)"/g)) assert.ok(FILES.has(path), path);
});
