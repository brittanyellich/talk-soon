import { AGENT_ACCESS, AGENT_PRIVACY } from "/shared/agent-words.js";
import { saveChoices, sealWithout } from "/shared/choices.js";
import { PRESETS, addDays, addMonths, localDate, nudgeAt } from "/shared/dates.js";
import { PAST, createDrafts, isAboutDraft, newDraft } from "/shared/draft.js";
import { askForReminder, byOpeningDay, canShow, createLetters, isImported, isOpened, pastLetters, isReady as isReadyAt } from "/shared/letters.js";
import { createSession } from "/session.js";

const $ = (id) => document.getElementById(id);
const main = $("main");
// How this site can send reminders. Our server says so if it can't do both.
const ways = document.documentElement.dataset.reminders?.split(" ") ?? ["dm", "email"];
const can = { dm: ways.includes("dm"), email: ways.includes("email") };
const canRemind = can.dm || can.email;
// Admin has an address of its own, because the server can't close
// one with a "#". From there, the menu leads back to the rest of the app.
const onAdmin = location.pathname === "/admin";
if (onAdmin) for (const link of document.querySelectorAll(':is(header, footer) a[href^="#"]')) link.href = `/${link.hash}`;
// Coming back from connecting the account our DMs come from. What its host sent is
// good for one use, so it leaves the address bar straight away.
const back = new URLSearchParams(onAdmin ? location.search : "");
let connecting = back.has("state") ? Object.fromEntries(back) : null;
if (connecting) history.replaceState(null, "", "/admin");
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;

// el("p", { class: "soft" }, "text", child). Text is always text, never HTML.
function el(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (name.startsWith("on")) node.addEventListener(name.slice(2), value);
    else if (typeof value === "boolean") node[name] = value;
    else if (value != null) node.setAttribute(name, value);
  }
  node.append(...children.flat().filter((c) => c != null && c !== false));
  return node;
}

// Grows with its text. Browsers without field-sizing need the height set.
function letterBox(value, onchange, props = {}) {
  const box = el("textarea", { ...props, id: "text", oninput: () => { onchange(box.value); fitLetter(box); } });
  box.value = value;
  return box;
}
function fitLetter(box = $("text")) {
  if (!box || CSS.supports("field-sizing", "content")) return;
  const top = scrollY;
  box.style.height = "auto";
  box.style.height = `${box.scrollHeight + box.offsetHeight - box.clientHeight}px`;
  scrollTo({ top, behavior: "instant" });
}
addEventListener("resize", () => fitLetter());

let turn = 0; // Goes up with each page asked for, so an older one can tell it's late.
let session; // Who's signed in, and how to reach our server and their account.
const now = () => session.now();
const drafts = createDrafts({ storage: () => localStorage, now: Date.now });
const pastDrafts = createDrafts({ storage: () => localStorage, now: Date.now, kind: PAST });
drafts.tidy(); // On every page, signed in or not.
pastDrafts.tidy();

// Everything the page holds about whoever is signed in, or about nobody (no
// `did`). Each page and button keeps the one it started with. Once that person
// is gone, all of these refuse, so a job they started stops where it is.
let current;
function newPerson() {
  const { did, name, api, host, check, mayKeep } = session.connect();
  const only = (work) => (...args) => {
    check();
    return work(...args);
  };
  return {
    did, name, api, check, mayKeep,
    letters: did && createLetters({ did, call: host }),
    go: only(go),
    show: only(show),
    say: only(say),
    render: async () => {
      check();
      await render();
      check();
    },
    isAdmin: false,
    agentPage: false,
    draft: newDraft(),
    sealing: null, // Done once the letter being sealed is saved, or couldn't be.
    adding: null, // The same, for a past letter.
    pastDraft: newDraft(PAST),
    // Addresses whose confirmation link may not have been sent. See saveChoices.
    unsent: new Set(),
    // The letter to show right away, because they just chose to open it. A link
    // from a reminder doesn't set this, so it asks first.
    // `early` is true only if they said yes to opening it before its day.
    openNow: null,
    // The list of future letters is closed on every visit, so nobody sees what's
    // coming by accident. Stays open only after deleting a letter from it.
    keepFuture: false,
    nextNote: "",
    ended: false, // Their account host ended the sign-in.
  };
}

// Letters and Settings are only in the menu while someone is signed in.
// Admin's link is added later, once we know they can use it.
function showMenu(signedIn) {
  for (const link of $("nav").querySelectorAll('[href$="#/letters"], [href$="#/settings"]')) link.hidden = !signedIn;
  $("sign-in").hidden = signedIn;
  $("admin-link").hidden = true;
}

// Someone signed in or out. Nothing of the last person's stays behind, unless
// it's still them, signed in again from another tab.
function changePerson(note = "") {
  if (!session) return;
  turn++; // Drops any page still being made for them.
  const last = current;
  current = newPerson();
  current.nextNote = note;
  if (last?.did && last.did === current.did)
    Object.assign(current, { draft: last.draft, pastDraft: last.pastDraft, unsent: last.unsent });
  else if (current.did) {
    current.draft = drafts.find(current.did) ?? newDraft();
    current.pastDraft = pastDrafts.find(current.did) ?? newDraft(PAST);
  }
  if ($("dialog").open) $("dialog").close("");
  main.replaceChildren();
  say("");
  showMenu(!!current.did);
  $("how-to-sign-in").hidden = !!current.did;
}

async function signOut(person) {
  if ((person.draft.text.trim() || person.pastDraft.text.trim() || drafts.has(person.did) || pastDrafts.has(person.did)) && !(await ask({
    title: "Sign out and lose your letter?",
    text: "You've started a letter that isn't finished yet. Signing out deletes it.",
    yes: "Sign out",
    no: "Stay signed in",
  }))) return;
  person.check();
  await leave("You're signed out.");
}
// They're signed out here before anything is sent, so a slow or missing answer
// only changes what this says. Nobody is signed in now, so it's the plain `go`.
async function leave(note) {
  // Before anything is sent, then again in case another tab was still saving.
  drafts.remove();
  pastDrafts.remove();
  const ending = session.signOut();
  drafts.remove();
  pastDrafts.remove();
  const nobody = current;
  go("#/", note);
  $("home").focus();
  const problem = await ending;
  // Someone may have signed in while we waited. This isn't about them.
  if (problem && current === nobody) say(`${note} ${problem}`);
}

const draftIsSaved = (person) => drafts.isSaved(person.did, person.draft);
const pastIsSaved = (person) => pastDrafts.isSaved(person.did, person.pastDraft);
const writing = () => ["write", "add"].includes(location.hash.split("/")[1]) && !!$("text")?.value.trim();
// Their account host ended the sign-in. Only a letter they're still writing
// stays. False if there wasn't one. From here this tab saves nothing more,
// because they may have signed out in another.
function keepWriting() {
  if (!writing()) return false;
  turn++;
  current.ended = true;
  if ($("dialog").open) $("dialog").close("");
  say((location.hash.startsWith("#/write") ? draftIsSaved : pastIsSaved)(current)
    ? "Your sign-in has ended. What you've written so far is saved in this browser for up to a week, but anything you add now isn't. To carry on, sign in again."
    : "Your sign-in has ended, so this letter can't be saved yet. To keep it, sign in again in another tab and come back here, or copy it somewhere safe. Leaving this page clears it.");
  showMenu(false);
  return true;
}

// Left in this browser while letters are being deleted, so that if it stops
// partway, we can say so the next time they sign in.
const DELETING = "talksoon.deleting";
const deleting = (did) => {
  try {
    if (did) localStorage.setItem(DELETING, did);
    else localStorage.removeItem(DELETING);
  } catch {
    // Storage is blocked. The delete still goes ahead.
  }
};
// Not while another tab is still at it.
const stoppedDeleting = async (did) => {
  try {
    return localStorage.getItem(DELETING) === did &&
      await navigator.locks.request(DELETING, { ifAvailable: true }, (free) => !!free);
  } catch {
    return false;
  }
};

// Test letters are kept out of the usual lists. Only the admin has any.
const testKeys = async ({ isAdmin, api }) =>
  new Set(isAdmin ? (await api("GET", "/api/reminders")).reminders.filter((r) => r.test).map((r) => r.letter) : []);

const showDate = (date, dateStyle = "long") =>
  new Date(date + "T00:00:00Z").toLocaleDateString("en-US", {
    dateStyle,
    timeZone: "UTC",
  });
// Blank when nobody knows. The app never makes a date up.
const written = (letter) => {
  const date = letter.writtenAt
    ? localDate(Date.parse(letter.writtenAt), letter.timeZone)
    : letter.writtenOn;
  return date ? `Written ${showDate(date)}` : "";
};
const isReady = (letter) => isReadyAt(letter, now());
const say = (text) => ($("notice").textContent = text);

function ask({ title, text, yes, no }) {
  $("dialog-title").textContent = title;
  $("dialog-text").textContent = text;
  $("dialog-yes").textContent = yes;
  $("dialog-no").textContent = no;
  const dialog = $("dialog");
  dialog.returnValue = "";
  dialog.showModal();
  $("dialog-no").focus();
  return new Promise((resolve) =>
    dialog.addEventListener("close", () => resolve(dialog.returnValue === "yes"), { once: true }),
  );
}
$("dialog-yes").onclick = () => $("dialog").close("yes");
$("dialog-no").onclick = () => $("dialog").close("");

// Runs a button's work once at a time and shows any problem next to it.
const act = (error, work) => async (event) => {
  event.preventDefault();
  const button = event.submitter ?? event.currentTarget;
  button.disabled = true;
  error.textContent = "";
  try {
    await work(event);
  } catch (problem) {
    error.textContent = problem.message;
  } finally {
    button.disabled = false;
    // Disabling it, or closing a dialog, dropped keyboard focus. Give it back.
    const at = document.activeElement;
    if (button.isConnected && (at === document.body || at.closest("dialog:not([open])")))
      button.focus();
  }
};
const errorLine = () => el("p", { class: "error", role: "alert" });

const envelope = (letter, tag = "a") => {
  const state = isOpened(letter) ? "opened" : isReady(letter) ? "ready" : "sealed";
  return el(
    tag,
    { class: `envelope ${state}`, href: tag === "a" ? `#/letter/${letter.key}` : null },
    el("strong", {}, {
      opened: letter.openedAt
        ? `Opened ${showDate(localDate(Date.parse(letter.openedAt), letter.timeZone))}`
        : `Delivered ${showDate(letter.opensOn)}`,
      ready: "Ready to open",
      sealed: letter.opensOn ? `Sealed until ${showDate(letter.opensOn)}` : "Sealed, but we can't read its date",
    }[state]),
    el("span", { class: "soft" }, [written(letter), isImported(letter) && "Added by you"].filter(Boolean).join(" · ")),
  );
};

// Fixes reminders that don't match the envelopes, for example after a change
// in another app or a failed request. A letter that isn't here keeps its
// reminder: it may have been left behind by a host move. One whose date we can't
// read doesn't, because the date we'd use may be wrong.
async function matchReminders({ api, letters }, list) {
  const { reminders, reachable, room } = await api("GET", "/api/reminders");
  let left = room;
  const byKey = new Map(reminders.map((r) => [r.letter, r]));
  // With no way to nudge someone, our server doesn't need their dates.
  // There's a most we can keep, so the soonest letters get a reminder first. The
  // rest get theirs on a later visit, once there's room.
  for (const letter of reachable ? [...list].sort(byOpeningDay) : []) {
    const r = byKey.get(letter.key);
    if (isReady(letter) || r?.done) continue;
    if (!letter.opensOn) {
      if (r && !r.test)
        await api("DELETE", "/api/reminder/waiting", { letter: letter.key, opensOn: r.opensOn, timeZone: r.timeZone });
      continue;
    }
    if (r?.opensOn === letter.opensOn && r.timeZone === letter.timeZone) continue;
    if (!r && left-- <= 0) continue;
    try {
      await askForReminder(letter, {
        ask: (when) => api("PUT", "/api/reminder", { letter: letter.key, ...when }),
        read: () => letters.envelope(letter.key),
      });
    } catch (error) {
      if (error.code === "LetterChanged") continue; // Just now. The next visit fixes it.
      if (error.code !== "TooManyReminders") throw error;
      left = 0; // Another tab took the last one.
    }
  }
  const here = new Set(list.map((l) => l.key));
  return {
    missing: reminders.filter((r) => !here.has(r.letter) && !r.test),
    unsent: reminders.filter((r) => here.has(r.letter) && !r.test &&
      r.deliveries.some((d) => ["failed", "unsure"].includes(d.status))),
  };
}

const ernest = () => el("img", {
  class: "ernest", src: "/ernest.webp", width: 1200, height: 800, alt: "Ernest the snail postmaster carrying a sealed letter",
});

// Nothing about agents shows until they can connect online.
const agentPrivacy = ({ agentPage }) => agentPage ? [
  el("h2", { id: "agents", tabindex: "-1" }, "If you use an agent"),
  ...AGENT_PRIVACY.map((text) => el("p", {}, text)),
  el("p", {}, el("a", { href: "/agents" }, "How to use Talk Soon with your agent")),
] : [];

async function agentSettings({ agentPage, api, render, say }) {
  if (!agentPage) return [];
  const { agents } = await api("GET", "/api/agents");
  const error = errorLine();
  const name = el("input", { type: "text", id: "agent-name", maxlength: "60", autocomplete: "off" });
  const connected = el("div", { role: "status", class: "connected" });
  const listError = errorLine();
  const list = el("div", {});
  const showAgents = (items) => list.replaceChildren(items.length
    ? el("ul", { class: "tests" }, items.map((a) => el("li", {},
        el("strong", {}, a.name),
        el("p", {}, `Connected ${showDate(localDate(a.added, zone))}`),
        el("button", { class: "quiet", type: "button", "aria-label": `Disconnect ${a.name}`, onclick: act(listError, async () => {
          await api("DELETE", "/api/agents", { id: a.id });
          await render();
          say(`${a.name} is disconnected.`);
          main.focus();
        }) }, "Disconnect"))))
    : el("p", { class: "soft" }, "None yet."));
  showAgents(agents);
  return [
    el("h2", { id: "agents", tabindex: "-1" }, "Connected agents"),
    el("p", {}, "Connect an AI agent to write letters with you, see what's coming, and open letters that have arrived."),
    el("p", {}, AGENT_ACCESS),
    el("form", { noValidate: true, onsubmit: act(error, async () => {
      const { token } = await api("POST", "/api/agents", { name: name.value });
      const command = `claude mcp add --transport http talk-soon ${location.origin}/mcp --header "Authorization: Bearer ${token}"`;
      const code = el("code", { tabindex: "0" }, command);
      name.value = "";
      showAgents((await api("GET", "/api/agents")).agents);
      connected.replaceChildren(
        el("p", {}, "Connected. To try it with Claude Code, run this. We won't show it again."),
        el("pre", {}, code));
    }) },
      el("label", { for: "agent-name" }, "Agent's name"), name,
      el("p", { class: "soft" }, "The prototype gives you a code to paste. The real version will use a sign-in page instead."),
      error,
      el("div", { class: "actions" }, el("button", {}, "Connect an agent"))),
    connected,
    el("h3", {}, "Your agents"),
    list,
    listError,
    el("p", {}, el("a", { href: "#/about/agents" }, "Who can see your letters when you use an agent")),
  ];
}

const aboutPage = (person) => [
  el("h1", {}, "About Talk Soon"),
  el("p", {}, "Talk Soon is for writing letters to your future self. Write one, pick a date, and seal it. When the day comes, you can open it"
    + (canRemind ? ", and we'll send you a reminder if you'd like one." : " here. We can't send reminders yet.")),
  el("p", {}, "It's a way to hear from the person you were. Your letters are kept in ",
    el("a", { href: "https://atproto.com" }, "your own account"),
    ", not ours, so they stay with you even if this app goes away."),
  el("h2", { id: "privacy", tabindex: "-1" }, "Who can read your letters"),
  el("p", {}, "Private, but not end-to-end encrypted. Whoever runs your account host could technically read your letters."),
  ...agentPrivacy(person),
  el("h2", {}, "About Ernest"),
  ernest(),
  el("p", {}, "Ernest enjoys long walks, damp mornings, and a very organized filing system."),
  el("p", {}, "He would like you to know that five years is actually quite a reasonable amount of time to get somewhere."),
  el("a", { class: "button", href: "#/write" }, "Write a letter"),
];

// Its words are in index.html.
const privacyPage = () => [...$("privacy").content.cloneNode(true).children];

async function addPage(person) {
  const { api, letters, go, say } = person;
  // They left while one was being added. Find out how that went first.
  await person.adding;
  // It may have been saved in another tab since this one opened.
  if (!person.pastDraft.text.trim() && person.mayKeep()) person.pastDraft = pastDrafts.find(person.did) ?? person.pastDraft;
  await letters.list();
  await person.adding; // Again, in case they added it from the last page since.
  let draft = person.pastDraft;
  const today = localDate(now(), zone);
  const saved = el("p", { class: "soft", id: "saved", role: "status" });
  const keep = () => {
    if (person.pastDraft !== draft) {
      // It's added, and this page is about to go.
    } else if (!draft.text.trim()) {
      pastDrafts.removeLetter(draft.id);
      draft.id = newDraft(PAST).id; // What they write next is another letter.
    } else if (person.mayKeep()) pastDrafts.save(person.did, draft);
    showSaved();
  };
  const text = letterBox(draft.text, (value) => { draft.text = value; keep(); }, { "aria-describedby": "saved" });
  const dateBox = (name) => {
    const box = el("input", { type: "date", id: name, max: today, oninput: () => { draft[name] = box.value; keep(); } });
    box.value = draft[name];
    return box;
  };
  const delivered = dateBox("delivered");
  const wrote = dateBox("wrote");
  showSaved(saved, "add");
  const error = errorLine();
  // As on Write, nothing can change until it's added or couldn't be.
  const lock = (on) => (text.readOnly = delivered.disabled = wrote.disabled = on);
  const add = async () => {
    const words = {
      text: text.value,
      deliveredOn: delivered.value,
      // A half-typed date reads as blank, so catch it instead of dropping it.
      writtenOn: wrote.validity.badInput ? "incomplete" : wrote.value,
      timeZone: zone,
      now: now(),
    };
    lock(true);
    try {
      await letters.addPast(words);
      pastDrafts.removeLetter(draft.id);
      draft = person.pastDraft = newDraft(PAST);
      showSaved();
    } catch (error) {
      lock(false);
      throw error;
    }
  };
  return [
    el("h1", {}, "Add a past letter"),
    el("p", {}, "Paste a letter your past self already sent you. It goes straight from your browser to your account. We never receive the words."),
    el("form", { noValidate: true, onsubmit: act(error, async (event) => {
      const another = event.submitter?.value === "another";
      const adding = add();
      person.adding = adding.catch(() => {}); // `act` says what went wrong.
      await adding;
      api("POST", "/api/imported").catch(() => {});
      if (!another) return go("#/letters", "Added to your past letters.");
      text.value = delivered.value = wrote.value = "";
      lock(false);
      fitLetter(text);
      say("Added. Ready for the next one.");
      text.focus();
    }) },
      el("label", { for: "text" }, "Letter"), text, saved,
      el("div", { class: "pair" },
        el("div", {}, el("label", { for: "delivered" }, "Date delivered"), delivered),
        el("div", {}, el("label", { for: "wrote" }, "Date written (if you know it)"), wrote)),
      error,
      el("div", { class: "actions" },
        el("button", {}, "Save"),
        el("button", { class: "quiet", value: "another" }, "Save and add another"))),
  ];
}

const opens = (person, key) => (event) => {
  if (!event.metaKey && !event.ctrlKey && !event.shiftKey) person.openNow = { key, early: false };
};

const mayOpenEarly = (letter) => ask({
  title: "Open it early?",
  text: letter.opensOn
    ? `You asked for this letter to wait until ${showDate(letter.opensOn)}. Opening it now will spoil the surprise.`
    : "We can't read the date this letter was waiting for, so opening it now may spoil the surprise.",
  yes: "Open it anyway",
  no: "Keep it sealed",
});

// Gives what to tell them, or nothing if they kept it.
async function deleteLetter({ api, letters }, key) {
  const sure = await ask({
    title: "Delete this letter?",
    text: `It will be removed from your account${canRemind ? ", along with its reminder" : ""}. You can't undo this.`,
    yes: "Delete letter",
    no: "Keep it",
  });
  if (!sure) return null;
  await letters.remove(key);
  try {
    await api("DELETE", "/api/reminder", { letter: key });
  } catch {
    if (canRemind) return "Letter deleted. Its reminder is still set. You can remove it below.";
  }
  return "Letter deleted.";
}

const art = (kind) => el("span", { class: `art ${kind}`, "aria-hidden": "true" });

function arrivals(person, ready) {
  const [first] = ready;
  const arrived = first.opensOn === localDate(now(), first.timeZone) ? "today" : showDate(first.opensOn);
  const link = (letter, text) => el("a", { class: "link", href: `#/letter/${letter.key}`, onclick: opens(person, letter.key) },
    text, el("span", { "aria-hidden": "true" }, " →"));
  return el("section", { class: "mail arrived", "aria-labelledby": "arrived" },
    art("ready"),
    el("div", {},
      el("p", { class: "label" }, ready.length === 1 ? `New · Arrived ${arrived}` : `New · ${ready.length} letters arrived`),
      el("h2", { id: "arrived" }, "Told you we'd talk soon."),
      ready.length === 1
        ? [el("p", {}, written(first)), link(first, "Open your letter")]
        : el("ul", {}, ready.map((letter) => el("li", {},
            link(letter, written(letter) || `Arrived ${showDate(letter.opensOn)}`))))),
    el("img", { src: "/ernest-wave.webp", width: 800, height: 533, alt: "Ernest the snail waving hello" }));
}

const pastCard = (person, letter) => el("li", {}, el("a", { href: `#/letter/${letter.key}`, onclick: opens(person, letter.key) },
  art("opened"),
  el("strong", {}, showDate(letter.openedAt ? localDate(Date.parse(letter.openedAt), letter.timeZone) : letter.opensOn)),
  el("span", {}, [written(letter), isImported(letter) && "Added by you"].filter(Boolean).join(" · "))));

function futureLetters(person, sealed) {
  const list = el("ul", { class: "future", id: "later", hidden: !person.keepFuture });
  const toggle = el("button", { type: "button", id: "future", "aria-expanded": String(person.keepFuture), "aria-controls": "later",
    "aria-describedby": "spoilers", onclick: () => {
      list.hidden = !list.hidden;
      toggle.setAttribute("aria-expanded", String(!list.hidden));
    } }, "Future letters");
  person.keepFuture = false;
  list.append(...(sealed.length ? sealed.map((letter) => {
    const error = errorLine();
    const which = letter.opensOn ? `that opens ${showDate(letter.opensOn)}` : "with a date we can't read";
    return el("li", {}, art("sealed"),
      el("div", {}, el("strong", {}, letter.opensOn ? `Opens ${showDate(letter.opensOn)}` : "We can't read its date"), el("span", {}, written(letter))),
      el("div", { class: "choices-row" },
        el("a", { class: "link", href: `#/letter/${letter.key}`, "aria-label": `Change the date of the letter ${which}` }, "Change date"),
        el("button", { class: "link", type: "button", "aria-label": `Open early: the letter ${which}`, onclick: act(error, async () => {
          if (!(await mayOpenEarly(letter))) return;
          person.openNow = { key: letter.key, early: true };
          person.go(`#/letter/${letter.key}`);
        }) }, "Open early"),
        el("button", { class: "link", type: "button", "aria-label": `Delete the letter ${which}`, onclick: act(error, async () => {
          const note = await deleteLetter(person, letter.key);
          if (!note) return;
          person.keepFuture = true;
          person.nextNote = note;
          await person.render();
          $("future")?.focus();
        }) }, "Delete letter")),
      error);
  }) : [el("li", {}, "No future letters.")]));
  return [
    el("section", { class: "spoilers" },
      el("img", { src: "/ernest-smile.webp", width: 480, height: 320, alt: "Ernest with his eyes closed" }),
      el("div", {},
        el("h2", {}, toggle),
        el("p", { id: "spoilers" }, "Only open this if you want to be spoiled for future letters."))),
    list,
  ];
}

async function lettersPage(person) {
  const { api, letters, render } = person;
  const tests = await testKeys(person).catch(() => new Set());
  const list = (await letters.list()).filter((letter) => !tests.has(letter.key));
  const waiting = list.filter((l) => !isOpened(l)).sort(byOpeningDay);
  const ready = waiting.filter(isReady);
  const past = pastLetters(list);
  let missing = [];
  let unsent = [];
  let trouble;
  try {
    ({ missing, unsent } = await matchReminders(person, list));
  } catch {
    if (canRemind) trouble = "Your letters are safe, but we couldn't check your reminders. Reload to try again.";
  }
  const error = errorLine();
  const addPast = el("a", { class: "link", href: "#/add" }, "Add a past letter");
  return [
    el("div", { class: "top wide" }, el("h1", {}, "Letters"), el("a", { class: "button", href: "#/write" }, "Write a letter")),
    trouble && el("p", { class: "error" }, trouble),
    unsent.length > 0 && el("p", { class: "error" },
      `We couldn't confirm every reminder for ${unsent.length === 1 ? "one letter" : unsent.length + " letters"}. Your letters are here either way.`),
    missing.map((r) => el("p", {},
      `${r.opensOn ? `A letter due ${showDate(r.opensOn)}` : "A letter you wrote"} isn't in your account. It may have been deleted, or left behind when you moved hosts. `,
      el("button", { class: "quiet", type: "button", onclick: act(error, async () => {
        await api("DELETE", "/api/reminder", { letter: r.letter });
        await render();
      }) }, "Remove its reminder"))),
    ready.length > 0 && arrivals(person, ready),
    !list.length ? el("div", { class: "empty" }, ernest(),
      el("p", {}, "No letters yet. Write one, and Ernest will take it from there."),
      el("p", {}, "Got a letter from yourself somewhere else? ", addPast))
    : [
      el("div", { class: "top" }, el("h2", {}, "Past letters"), addPast),
      past.length ? el("ul", { class: "past" }, past.map((letter) => pastCard(person, letter)))
        : el("p", {}, "Once you open a letter, Ernest will file it here for you."),
      futureLetters(person, waiting.filter((l) => !isReady(l))),
      el("div", { class: "actions" }, el("a", { class: "link", href: "#/settings/download" }, "Download my letters")),
    ],
    error,
  ].flat(2);
}

async function download({ letters }) {
  const sure = await ask({
    title: "Download every letter?",
    text: "The file includes the full text of letters that are still sealed.",
    yes: "Download",
    no: "Cancel",
  });
  if (!sure) return;
  const file = new Blob([JSON.stringify(await letters.download(), null, 2)], {
    type: "application/json",
  });
  const url = URL.createObjectURL(file);
  el("a", { href: url, download: "talk-soon-letters.json" }).click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

// Date choices, shared by writing and changing a date.
function datePicker({ choice, custom, onchange }) {
  const today = localDate(now(), zone);
  const tomorrow = addDays(today, 1);
  const picked = { choice, custom: custom || tomorrow };
  const summary = el("p", { class: "soft", "aria-live": "polite" });
  const input = el("input", { type: "date", id: "custom", min: tomorrow, value: picked.custom });
  const customBox = el("div", {}, el("label", { for: "custom" }, "Open on"), input);
  const value = () => {
    const preset = PRESETS.find((p) => p.id === picked.choice);
    return preset ? addMonths(localDate(now(), zone), preset.months) : picked.custom;
  };
  const update = () => {
    customBox.hidden = picked.choice !== "custom";
    summary.textContent = value()
      ? `Opens ${showDate(value())} (${zone.replaceAll("_", " ")} time).`
      : "";
    onchange?.(picked);
  };
  input.addEventListener("input", () => {
    picked.custom = input.value;
    update();
  });
  const options = [...PRESETS, { id: "custom", label: "Pick a date" }].map(({ id, label }) =>
    el("label", {},
      el("input", { type: "radio", name: "when", value: id, checked: id === choice, onchange: () => {
        picked.choice = id;
        update();
      } }),
      el("span", {}, label)));
  update();
  return {
    node: el("fieldset", {}, el("legend", {}, "When should it open?"),
      el("div", { class: "choices" }, options), summary, customBox),
    value,
  };
}

function reminderChoices({ api, unsent }, settings) {
  if (!canRemind)
    return {
      node: el("p", { class: "soft" }, "We can't send reminders yet, so come back on the day to open your letter."),
      save: async () => settings,
    };
  if (!settings.delivery)
    return {
      node: el("p", { class: "soft" }, "Delivery is off, so we won't send a reminder. Your letter will wait for you here. ",
        el("a", { href: "#/settings/reminders" }, "Change this in Settings"), "."),
      save: async () => settings,
    };
  const dm = el("input", { type: "checkbox", id: "dm" });
  const email = el("input", { type: "checkbox", id: "by-email" });
  const address = el("input", { type: "email", id: "email", autocomplete: "email", "aria-describedby": "email-hint" });
  const hint = el("p", { class: "soft", id: "email-hint" });
  const box = el("div", { class: "under" }, el("label", { for: "email" }, "Email address"), address, hint);
  const neither = el("p", { role: "status" });
  const update = () => {
    box.hidden = !email.checked;
    neither.textContent = dm.checked || email.checked ? "" : "No reminders, then. Your letters will still be waiting here.";
  };
  // Said before they choose, because we can't turn on what's paused.
  const pausedNote = (way, on) => settings.paused?.[way] &&
    el("p", { class: "soft" }, `${settings.paused[way]} ${on ? "Yours will wait until they're back." : "You can turn this on later."}`);
  const allPaused = can.email && !!settings.paused?.email;
  // What's shown comes from the server's last answer.
  let now = settings;
  const showHint = () => (hint.textContent = now.emailConfirmed && address.value.trim() === now.email ? "Confirmed" : "We'll send a link to confirm it. No reminders go there until you do.");
  const fill = () => {
    dm.checked = can.dm && (now.chosen ? now.dm : !!now.suggestDm && !settings.paused?.dm);
    email.checked = can.email && !!now.email;
    address.value = now.email ?? "";
    showHint();
    update();
  };
  dm.addEventListener("change", update);
  email.addEventListener("change", update);
  address.addEventListener("input", showHint);
  fill();
  return {
    node: el("fieldset", { class: "ways" }, el("legend", {}, "How should we tell you?"),
      allPaused && pausedNote("email", settings.dm || settings.email),
      can.dm && el("div", {}, el("label", { class: "check" }, dm, "Bluesky DM"),
        !allPaused && settings.paused?.dm && el("div", { class: "under" }, pausedNote("dm", settings.dm))),
      can.email && el("div", {}, el("label", { class: "check" }, email, "Email"), box),
      neither),
    // `resend` sends an unconfirmed address a new link.
    async save({ resend = false, instead } = {}) {
      const on = { dm: dm.checked, email: email.checked };
      const to = address.value.trim();
      const saved = await saveChoices({ api, can, now, resend, unsent, instead, want: { dm: on.dm, email: on.email && to } });
      now = saved.settings;
      showHint();
      // Their ticks stay as they are, so they can try again.
      if (saved.problem) throw new Error(saved.problem);
      fill();
      return now;
    },
  };
}

function signInPage() {
  const { fields, submit } = session.signInForm();
  const error = errorLine();
  return [
    el("h1", {}, "Sign in"),
    el("p", {}, "Sign in with Bluesky or another Atmosphere account. ",
      el("a", { href: "https://atproto.com" }, "Learn about what the Atmosphere is here.")),
    el("p", {}, el("a", { href: "#/privacy" }, "What we keep, and how to reach us")),
    el("form", { onsubmit: act(error, async () => {
      await submit();
      // The address never changed, so this is the page they asked for.
      await render();
      main.focus();
      scrollTo(0, 0);
    }) },
      fields,
      error,
      el("div", { class: "actions" }, el("button", {}, "Sign in"))),
  ];
}

// Only says it's saved if it's there right now.
function showSaved(line = $("saved"), page = location.hash.split("/")[1]) {
  if (!line) return;
  const [draft, isSaved, yes, no] = page === "add"
    ? [current.pastDraft, pastIsSaved, "Kept in this browser until you save it, for up to a week.", "Not saved yet."]
    : [current.draft, draftIsSaved, "Saved in this browser until you seal it, for up to a week.", "Not saved until you seal it."];
  const words = !draft.text.trim() ? "" : isSaved(current) ? yes : no;
  if (line.textContent !== words) line.textContent = words;
}
addEventListener("storage", (event) => isAboutDraft(event) && current && showSaved());

async function writePage(person, choice) {
  const { api, letters, go } = person;
  // They left while it was being sealed. Find out how that went first, so they
  // can't change a letter that's on its way.
  await person.sealing;
  // It may have been saved in another tab since this one opened.
  if (!person.draft.text.trim() && person.mayKeep()) person.draft = drafts.find(person.did) ?? person.draft;
  // A stamp picked on the home page. It's in the address so it lasts through
  // signing in, then taken out so it can't undo a later choice.
  if (choice === "custom" || PRESETS.some((p) => p.id === choice)) {
    // Not if another tab has saved newer words.
    const same = draftIsSaved(person);
    person.draft.choice = choice;
    if (same && person.mayKeep()) drafts.save(person.did, person.draft);
    history.replaceState(null, "", "#/write");
  }
  // Finds out now, not after writing, if Spaces won't work.
  const already = await letters.list();
  const settings = await api("GET", "/api/settings");
  await person.sealing; // Again, in case they sealed it from the last page since.
  const draft = person.draft;
  const saved = el("p", { class: "soft", id: "saved", role: "status" });
  const keep = () => {
    if (person.draft !== draft) {
      // It's sealed, and this page is about to go.
    } else if (!draft.text.trim()) {
      drafts.removeLetter(draft.id);
      draft.id = newDraft().id; // What they write next is another letter.
    } else if (person.mayKeep()) drafts.save(person.did, draft);
    showSaved();
  };
  const text = letterBox(draft.text, (value) => { draft.text = value; keep(); }, { placeholder: "Dear future me…", "aria-describedby": "saved" });
  let ready = false; // The picker calls this once by itself, before they've picked.
  const date = datePicker({ ...draft, onchange: (picked) => { Object.assign(draft, picked); if (ready) keep(); } });
  ready = true;
  showSaved(saved);
  // Suggest a DM for a first letter. Someone coming back after deleting their
  // account has letters but no choices, so theirs stay off until they choose.
  const how = reminderChoices(person, { ...settings, suggestDm: !already.length });
  const error = errorLine();
  // Nothing can change from the click until it's sealed, so what's sealed is what
  // they saw, and nothing they add can be deleted with it. If it fails, they can
  // carry on writing.
  const lock = (on) => (text.readOnly = date.node.disabled = on);
  const seal = async () => {
    const [words, opensOn] = [text.value, date.value()];
    lock(true);
    try {
      const reminders = await how.save({ instead: sealWithout });
      const letter = await letters.seal({ text: words, opensOn, timeZone: zone, now: now() });
      drafts.removeLetter(draft.id);
      person.draft = newDraft();
      showSaved();
      return { letter, reminders };
    } catch (error) {
      lock(false);
      throw error;
    }
  };
  return [
    el("h1", {}, "Dear future me"),
    el("form", { noValidate: true, onsubmit: act(error, async () => {
      if (!text.value.trim()) throw new Error("Write something first.");
      const sealing = seal();
      person.sealing = sealing.catch(() => {}); // `act` says what went wrong.
      const { letter, reminders } = await sealing;
      // Adds one to a total. Never says which letter.
      api("POST", "/api/sealed").catch(() => {});
      let note = `Sealed. Talk soon! It opens ${showDate(letter.opensOn)}.`;
      if (!canRemind) note += " We can't send reminders yet, so come back then to open it.";
      try {
        await askForReminder(letter, {
          ask: (when) => api("PUT", "/api/reminder", { letter: letter.key, ...when }),
          read: () => letters.envelope(letter.key),
        });
      } catch (error) {
        if (error.code === "TooManyReminders") note += ` ${error.message} We'll add one for this letter on a later visit, once there's room.`;
        else if (canRemind) note += " We couldn't set the reminder yet. We'll try again next time you visit.";
      }
      if (can.email && reminders.email && !reminders.emailConfirmed) note += " Check your email to confirm your address.";
      await session.refresh();
      go("#/letters", note);
    }) },
      el("div", { class: "beside" },
        el("label", { for: "text" }, "Your letter"),
        // What they've written so far is still here when they come back.
        el("a", { href: "#/about/privacy" }, "Who can read my letters?")),
      text, saved,
      date.node, how.node,
      canRemind && settings.delivery && el("p", { class: "soft" }, "This applies to all your letters. Reminders never include what you wrote."),
      error,
      el("div", { class: "actions" }, el("button", { class: "seal" }, "Seal letter"))),
  ];
}

const notHere = ({ name }) => [
  el("h1", {}, "This letter isn't here"),
  el("p", {}, `You're signed in as ${name}. The letter may belong to another account, or it may have been deleted or left behind when you moved hosts.`),
  el("a", { href: "#/letters" }, "See your letters"),
];

async function letterPage(person, key, chosen) {
  const { api, letters, go, show } = person;
  let letter;
  try {
    letter = await letters.envelope(key);
  } catch (error) {
    if (error.code === "RecordNotFound") return notHere(person);
    throw error;
  }
  const error = errorLine();
  const ready = isReady(letter);
  // A letter gets its nudge, even if it was opened early, unless it's turned off here.
  const stillRemind = async () => {
    if (ready || !letter.opensOn) return null;
    const { reminders, reachable } = await api("GET", "/api/reminders");
    if (!reachable) return null;
    const box = el("input", {
      type: "checkbox",
      checked: reminders.some((r) => r.letter === key && !r.done),
      onchange: act(error, async () => {
        try {
          const newest = await askForReminder(letter, {
            ask: (when) => api("PUT", "/api/reminder/on", { letter: key, on: box.checked, ...when }),
            read: () => letters.envelope(key),
          });
          if (!newest) throw new Error("This letter isn't in your account any more, or its date can't be read.");
          // It was moved somewhere else, so this page shows the wrong day.
          if (newest.opensOn !== letter.opensOn || newest.timeZone !== letter.timeZone) await render();
        } catch (problem) {
          box.checked = !box.checked;
          throw problem;
        }
      }),
    });
    return el("label", { class: "check" }, box, `Still remind me on ${showDate(letter.opensOn)}`);
  };
  const opened = async (early) => {
    const { text, ...inside } = await letters.open(key, { now: now(), early });
    // Already read on the day, so there's nothing left to remind them about.
    if (ready) await api("PUT", "/api/reminder/read", { letter: key }).catch(() => {});
    return [
      el("h1", {}, "Dear future me"),
      el("p", { class: "soft" }, [written(inside), isImported(inside) && `Delivered ${showDate(inside.opensOn)}`].filter(Boolean).join(" · ")),
      el("article", { class: "paper" }, text),
      await stillRemind().catch(() => null),
      actions(),
    ];
  };
  const open = async (early) => {
    show(await opened(early));
    main.focus();
  };
  const actions = () => el("div", { class: "actions" },
    el("a", { class: "button", href: "#/letters" }, "Back to letters"),
    el("button", { class: "quiet", type: "button", onclick: act(error, remove) }, "Delete letter"),
    error);
  const remove = async () => {
    const note = await deleteLetter(person, key);
    if (note) go("#/letters", note);
  };

  // The date may have moved since they chose it, in another tab or app. Then
  // this shows the sealed page, which asks.
  if (chosen && canShow(letter, { now: now(), early: chosen.early }))
    return opened(chosen.early);
  if (isOpened(letter) || ready)
    return [
      el("h1", {}, isImported(letter) ? "A letter you added" : letter.openedAt ? "You've opened this letter" : "Told you we'd talk soon."),
      el("div", { class: "big" }, envelope(letter, "div")),
      await stillRemind().catch(() => null),
      el("div", { class: "actions" },
        el("button", { type: "button", onclick: act(error, () => open(false)) },
          isImported(letter) ? "Read it" : letter.openedAt ? "Read it again" : "Open your letter"),
        el("button", { class: "quiet", type: "button", onclick: act(error, remove) }, "Delete letter")),
      error,
    ];

  const date = datePicker({ choice: "custom", custom: letter.opensOn });
  // Added when our server answers, so the page doesn't wait for it.
  const reminder = el("div");
  stillRemind().then((box) => box && reminder.append(box)).catch(() => {});
  return [
    el("h1", {}, "Still sealed"),
    el("div", { class: "big" }, envelope(letter, "div")),
    el("details", {},
      el("summary", {}, "Change the date"),
      el("form", { noValidate: true, onsubmit: act(error, async () => {
        const next = await letters.changeDate(key, { opensOn: date.value(), timeZone: zone, now: now() });
        let note = `Date changed. It opens ${showDate(next.opensOn)}.`;
        try {
          await askForReminder(next, {
            ask: (when) => api("PUT", "/api/reminder", { letter: key, ...when }),
            read: () => letters.envelope(key),
          });
        } catch {
          if (canRemind) note += " We couldn't update the reminder yet. We'll try again next time you visit.";
        }
        go("#/letters", note);
      }) }, date.node, el("div", { class: "actions" }, el("button", {}, "Save date")))),
    reminder,
    error,
    el("div", { class: "actions" },
      el("button", { class: "quiet", type: "button", onclick: act(error, async () => {
        if (await mayOpenEarly(letter)) await open(true);
      }) }, "Open early"),
      el("button", { class: "quiet", type: "button", onclick: act(error, remove) }, "Delete letter")),
  ];
}

// Kept only in this browser. start.js applies it on the next visit.
const THEMES = { device: "Match my device", light: "Light", dark: "Dark" };
function setTheme(theme) {
  if (theme === "device") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  try {
    if (theme === "device") localStorage.removeItem("talksoon.theme");
    else localStorage.setItem("talksoon.theme", theme);
  } catch {
    // Storage is blocked, so it lasts until the page closes.
  }
}

// Has to match what the server really keeps, and the privacy page.
const whatWeKeep = ({ agentPage, reminders }) => [
  ...(reminders ? [
    ["Your account ID and reminder choices", "Until you delete your Talk Soon account. If something goes wrong on our side, your account details stay until the deletion is finished."],
    ["Your email address", "Until you remove it, unsubscribe, or delete your Talk Soon account. One you don't confirm is deleted after a day. We also remove it if our email service clearly tells us its mailbox doesn't exist, or if you mark our email as spam. With it, we keep when you gave it to us and a random code for the unsubscribe link."],
    ["The date each waiting letter opens, and your time zone", "Until that day, or until you turn its reminder off. After that we keep only which letter it was, when its reminder or date last changed, and whether each reminder was sent. If you change a letter's date or turn its reminder back on, we keep a separate copy of the date and time zone for about a month after that, or longer if something goes wrong."],
    ["When a DM failed", "A day, in case the problem was ours and we can try again."],
    ["The random ID of a letter you deleted, or whose date we can't read", "About two months, if it had a reminder, or until you delete your Talk Soon account. It has none of the words."],
    ["A separate record of your choices", "About two months, or longer if something goes wrong. It has scrambled codes instead of your account ID and letter IDs. It's how we respect your choices even if we have to restore our data."],
    ["Scrambled records of the messages we sent", "A day, even if you delete your account, so we don't send too many. They say when each one went out, not what it said."],
  ] : [
    ["Your account ID, and your email address", "We can't send reminders yet, so we don't keep your email address or the dates of your letters. If you turn delivery off, we keep that with your account ID."],
  ]),
  ...(session.kept ?? []),
  ...(agentPage ? [["Each agent you connect", "Its name and when you connected it, until you disconnect it."]] : []),
  ["A note that an account was deleted, and when", "About two months. It has a scrambled code instead of the account ID, and stops old data from coming back."],
  [`Counts of letters sealed${reminders ? " and reminders sent" : ""}`, "These are totals. They don't say who."],
];

async function settingsPage(person) {
  const signOutError = errorLine();
  const top = [
    el("h1", {}, "Settings"),
    el("div", { class: "row who", id: "account", tabindex: "-1" },
      el("p", { class: "soft" }, `Signed in as ${person.name}`),
      el("button", { class: "quiet", type: "button", onclick: act(signOutError, () => signOut(person)) }, "Sign out")),
    signOutError,
  ];
  try {
    return [...top, ...await allSettings(person)];
  } catch (error) {
    // This is the only place to sign out, so it's here whatever else is wrong.
    return [...top,
      el("p", { class: "error", role: "alert" }, `We couldn't get your settings. ${error.message}`),
      el("div", { class: "actions" }, el("button", { type: "button", onclick: person.render }, "Try again"))];
  }
}

async function allSettings(person) {
  const { agentPage, api, letters, go, render, say } = person;
  const settings = await api("GET", "/api/settings");
  const how = reminderChoices(person, settings);
  const error = errorLine();
  const switchError = errorLine();
  const dataError = errorLine();
  const { delivery } = settings;
  const flip = async () => {
    if (delivery && !(await ask({
      title: "Turn off delivery?",
      text: "Talk Soon won't send you any DMs or emails, including ones already waiting. Your letters stay in your account, and you can still open them here.",
      yes: "Turn off delivery",
      no: "Keep it on",
    }))) return;
    await api("PUT", "/api/delivery", { on: !delivery });
    if (!delivery) await matchReminders(person, await letters.list());
    go("#/settings/reminders", delivery ? "Delivery is off." : "Delivery is on for letters that haven't arrived yet.");
  };
  // Chosen before, when this site could still send them. They can always be removed.
  const keptError = errorLine();
  const kept = (text, button, remove, note) => el("p", {}, text, " ",
    el("button", { class: "quiet", type: "button", onclick: act(keptError, async () => {
      await remove();
      await render();
      say(note);
      $("reminders").focus();
    }) }, button));
  const keptChoices = [
    !can.dm && settings.dm && kept("You chose Bluesky DMs before. We can't send them right now, but we've kept your choice.",
      "Turn off DMs", () => api("PUT", "/api/dm", { on: false }), "DMs are off."),
    !can.email && settings.email && kept(`You gave us ${settings.email} before. We can't send emails right now, but we've kept it.`,
      "Remove email address", () => api("DELETE", "/api/email"), "Your email address is removed."),
  ].filter(Boolean);
  const status = el("span", { class: "soft", role: "status" });
  const row = (id, title, text, button) => el("div", { class: "row" },
    el("div", {}, el("h3", { id, tabindex: "-1" }, title), el("p", { class: "soft" }, text)), button);
  return [
    el("h2", { id: "reminders", tabindex: "-1" }, "Reminders"),
    el("p", {}, !canRemind ? "We can't send reminders yet, so come back on the day to open your letter."
      : delivery ? "We'll tell you on the day a letter opens. Reminders never include what you wrote."
      : "Delivery is off. We won't send you any DMs or emails. Your letters still open here on their day."),
    keptChoices,
    keptError,
    canRemind && delivery && el("form", {
      noValidate: true,
      oninput: () => (status.textContent = "Not saved yet"),
      onsubmit: act(error, async () => {
        status.textContent = "";
        try {
          const saved = await how.save({ resend: true });
          status.textContent = can.email && saved.email && !saved.emailConfirmed
            ? "Saved. Check your email to confirm your address."
            : "Saved";
        } catch (problem) {
          status.textContent = ""; // The error says what was saved and what wasn't.
          throw problem;
        }
        await session.refresh();
        // Letters sealed while reminders were off can have one now.
        await matchReminders(person, await letters.list());
      }),
    }, how.node, error, el("div", { class: "actions" }, el("button", {}, "Save reminders"), status)),
    canRemind && el("details", { class: "more", open: !delivery },
      el("summary", {}, "Moving to another letter app?"),
      el("p", {}, delivery
        ? "Turn off delivery here so you don't get two reminders for the same letter."
        : "Delivery is off here, so you won't get two reminders for the same letter. Turning it back on won't send reminders for letters that arrived while it was off."),
      el("button", { class: "quiet", type: "button", onclick: act(switchError, flip) },
        delivery ? "Turn off delivery" : "Turn on delivery"),
      switchError),
    el("h2", { id: "appearance", tabindex: "-1" }, "Appearance"),
    el("fieldset", { class: "themes", "aria-labelledby": "appearance" }, Object.entries(THEMES).map(([theme, label]) =>
      el("label", { class: "check" }, el("input", { type: "radio", name: "theme",
        checked: theme === (document.documentElement.dataset.theme ?? "device"), onchange: () => setTheme(theme) }), label))),
    el("h2", { id: "data", tabindex: "-1" }, "Your data"),
    el("p", {}, "A letter you write here goes straight from your browser to your account. We never receive the words.",
      agentPage && [" Letters you write with an agent pass through our server. ", el("a", { href: "#/about/agents" }, "How agents work")]),
    el("details", { class: "more" },
      el("summary", { id: "kept" }, "What we keep, and for how long"),
      el("dl", {}, whatWeKeep({ agentPage, reminders: canRemind || keptChoices.length > 0 }).map(([what, long]) =>
        el("div", {}, el("dt", {}, what), el("dd", {}, long))))),
    row("download", "Download your letters", "Every letter in one file.",
      el("button", { class: "quiet", type: "button", onclick: act(dataError, () => download(person)) }, "Download")),
    dataError,
    row("delete", "Delete your Talk Soon account", "Deletes most of what we keep about you. You choose whether to delete your letters too.",
      el("a", { class: "button danger", href: "#/delete" }, "Delete account")),
    ...await agentSettings(person),
  ].flat();
}

function deletePage(person) {
  const { agentPage, api, letters, go, show } = person;
  const error = errorLine();
  const too = el("input", { type: "checkbox", id: "letters-too" });
  const deleteLetters = async () => {
    const left = await navigator.locks.request(DELETING, async () => {
      deleting(person.did);
      const count = await letters.removeAll();
      deleting(null);
      return count;
    });
    // Signing out is for whoever is here now, so make sure it's still them.
    person.check();
    if (!left) return leave("Your Talk Soon account and your letters are deleted.");
    show([
      el("h1", {}, "Some letters are still there"),
      el("p", {}, `Your Talk Soon account is deleted, but we couldn't delete ${left === 1 ? "1 letter" : `${left} letters`} from your own account.`),
      el("div", { class: "actions" },
        el("button", { type: "button", onclick: act(error, deleteLetters) }, "Try again"),
        el("a", { class: "button", href: "#/letters" }, "Keep them")),
      error,
    ]);
    main.focus();
  };
  return [
    el("h1", {}, "Delete your Talk Soon account"),
    el("p", {}, `This deletes most of what our server keeps about you: your reminder choices, email address, waiting reminders${agentPage ? ", delivery history and connected agents" : " and delivery history"}.${canRemind ? " We won't send you anything else." : ""} Some of it takes longer to go. `, el("a", { href: "#/settings/kept" }, "See what we keep")),
    el("p", {}, "Your letters stay in your own account, so they'll be here if you come back."
      + (canRemind ? " Reminders will stay off until you turn them on." : "")),
    el("button", { class: "quiet", type: "button", onclick: act(error, () => download(person)) }, "Download my letters"),
    el("form", { onsubmit: act(error, async () => {
      if (!(await ask({
        title: too.checked ? "Delete your account and every letter?" : "Delete your Talk Soon account?",
        text: too.checked
          ? "This includes letters that are still sealed. You can't undo this."
          : "Your letters stay in your own account. You can't undo this.",
        yes: too.checked ? "Delete account and letters" : "Delete account",
        no: "Cancel",
      }))) return;
      // Ours first, so nothing is sent about a letter that's being deleted.
      await api("DELETE", "/api/me").catch((problem) => {
        if (problem.code === "Leaving" && too.checked) problem.message += " We haven't deleted your letters yet. To delete them, try again in a few minutes.";
        throw problem;
      });
      person.draft = newDraft();
      person.pastDraft = newDraft(PAST);
      drafts.remove();
      pastDrafts.remove();
      if (!too.checked)
        return leave("Your Talk Soon account is deleted. Your letters are still in your own account.");
      await deleteLetters();
    }) },
      el("label", { class: "check" }, too, "Also delete all my letters from my own account"),
      error,
      el("div", { class: "actions" }, el("button", {}, "Delete account"))),
  ];
}

const TEST_TEXT = "This is a test letter. If a reminder brought you here, delivery works.";
const STATUS = {
  pending: "waiting to try again",
  sending: "sending",
  stopping: "sending when delivery was turned off",
  sent: "sent",
  failed: "couldn't send",
  unsure: "not sure it was sent",
  off: "not sent, delivery was turned off",
};
const CHANNEL = { dm: "DM", email: "Email", pretend: "Pretend reminder" };

const clockTime = (at) => new Date(at).toLocaleTimeString("en-US", { timeStyle: "short" });
const moment = (at) => new Date(at).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
const arrivesIn = (at) => {
  const ms = at - now();
  const minutes = Math.round(ms / 60_000);
  const left = ms <= 0 ? "Arriving now." : minutes > 1 ? `Arrives in ${minutes} minutes.` : "Arrives in about a minute.";
  return `${left} ${session.clockNote(clockTime)}`.trim();
};

// The switches for everyone. Turning one off always works. `saved` is false
// while the second database may not have heard about it.
const SWITCH = {
  sending: ["All sending", "No DMs or emails go out. Reminders wait until it's on again.", "Reminders go out on their day."],
  dms: ["Bluesky DMs", "No DMs go out. Emails aren't affected.", "DMs go out whenever all sending is on."],
};
function switchList({ api, switches }) {
  const error = errorLine();
  const list = el("ul", { class: "tests" });
  const flip = (name, on, number) => act(error, async () => {
    const problem = await api("PUT", "/api/admin/switch", { name, on, number }).then(() => null, (error) => error);
    // Asked for again, in case something else changed it meanwhile, or the
    // change worked and only its answer got lost.
    let switches;
    try {
      ({ switches } = await api("GET", "/api/admin"));
    } catch (error) {
      list.replaceChildren(el("li", {}, "We don't know if sending is on or off right now. Load this page again to check."));
      throw error;
    }
    show(switches);
    document.getElementById(`switch-${name}`)?.focus();
    const isOn = switches[name].on;
    if (problem && isOn !== on) throw problem;
    if (on && !isOn) error.textContent = "It didn't turn on, so it's still off. Try again in a moment.";
    else say(`${SWITCH[name][0]}: ${isOn ? "on" : "off"}.`);
  });
  const row = ([name, { on, number, saved, forced }]) => el("li", {},
    el("strong", {}, `${SWITCH[name][0]}: ${on ? "on" : "off"}`),
    el("p", {}, SWITCH[name][on ? 2 : 1]),
    !on && !saved && el("p", {}, "It's off here, but not fully saved yet. We'll keep trying."),
    on && !saved && el("p", {}, "It's on here, but we couldn't check that with the second database. Nothing goes out until they agree."),
    forced && el("p", {}, `FORCE_OFF is set in Cloudflare, so it can't be turned on here. ${saved
      ? "The pause is saved. Sending stays off after you remove FORCE_OFF."
      : "Don't remove FORCE_OFF until this page says the pause is saved."}`),
    forced
      ? null
      : el("button", { id: `switch-${name}`, class: "quiet", type: "button", "aria-label": `Turn ${on ? "off" : "on"}: ${SWITCH[name][0]}`, onclick: flip(name, !on, number) }, on ? "Turn off" : "Turn on"));
  const show = (items) => list.replaceChildren(...Object.entries(items).map(row));
  show(switches);
  return [
    el("h2", {}, "Sending"),
    list,
    el("p", { class: "soft" }, "Turning one off can't call back a message that's already with Bluesky or the email service."),
    error,
  ];
}

// Why DMs or emails are waiting, for everyone.
const WAITING = {
  SwitchedOff: "they're switched off",
  NotConnected: "the account isn't connected",
  CantOpen: "the account's saved sign-in can't be opened. Connect it again",
  NoAnswer: "the account's host didn't answer",
  SlowDown: "we were asked to slow down",
  OurDailyLimit: "we've sent as many as we allow in a day",
  E_RATE_LIMIT_EXCEEDED: "Cloudflare asked us to slow down",
  E_DAILY_LIMIT_EXCEEDED: "we've reached Cloudflare's daily limit",
  SeveralRefused: "Bluesky refused DMs to three people in a row, so something may be wrong with our account",
};
// The rest of Cloudflare's codes are about our account or domain.
const whyWaiting = (reason) => WAITING[reason] ??
  (reason.startsWith("E_") ? `Cloudflare says our account or domain isn't ready to send (${reason})` : reason);
// The Bluesky account our DMs come from.
function dmAccountPart({ api, account }) {
  const error = errorLine();
  const { did, connected, renewed } = account;
  return [
    el("h2", { id: "dm-account", tabindex: "-1" }, "Bluesky account"),
    el("p", {}, connected ? "Connected. " : "Not connected, so no DMs go out. ",
      el("a", { href: `https://bsky.app/profile/${did}`, target: "_blank", rel: "noreferrer" }, "See the account"),
      connected && `. Sign-in last renewed ${moment(renewed)}.`),
    el("p", { class: "soft" }, "Talk Soon can only use its chats. It can't post or change its profile."),
    el("div", { class: "actions" },
      el("button", { type: "button", class: connected ? "quiet" : null, onclick: act(error, async () => {
        const { url } = await api("POST", "/api/admin/dm-account/connect", {});
        location.assign(url);
      }) }, connected ? "Connect again" : "Connect")),
    error,
  ];
}

// Who can use the site now. See src/opening.js.
const OPENING = {
  yes: "Talk Soon is open to everyone.",
  "no new people": "No new people can join. Anyone who has already signed in still can.",
  missing: "Talk Soon isn't open yet. Only people on the invite list can sign in.",
  unknown: "We don't recognise the opening setting, so only people on the invite list can sign in.",
};
const count = (n, one, many) => n === 1 ? `1 ${one} is unfinished.` : `${n || "No"} ${many} are unfinished.`;
const unfinishedWork = ({ unfinished, leaving }) => `${count(unfinished, "send", "sends")} ${count(leaving, "account deletion", "account deletions")}`;

async function adminPage({ api, letters, render, say }) {
  const mine = turn;
  const answer = connecting;
  connecting = null;
  if (answer) {
    const problem = await api("POST", "/api/admin/dm-account/finish", answer).then(() => null, (failed) => failed);
    say(problem ? problem.message : "The Bluesky account is connected.");
  }
  const { totals, tests, pretend, switches, waits, dmAccount, opening, unfinished, leaving } = await api("GET", "/api/admin");
  const error = errorLine();
  const number = (label, value) => el("tr", {}, el("td", {}, label), el("td", {}, value));
  const list = el("ul", { class: "tests" });
  const showTests = (items) => list.replaceChildren(...items.map((t) => el("li", {},
    el("strong", {}, `Test letter for ${clockTime(t.sendAt)}`),
    el("p", {}, t.deliveries.length
      ? t.deliveries.map((d) => `${CHANNEL[d.channel]}: ${d.channel === "pretend" && d.status === "sent" ? "would have been sent" : STATUS[d.status]}${d.reason ? ` (${d.reason})` : ""}`).join(". ")
      : t.done ? "Not sent. Delivery was off." : arrivesIn(t.sendAt)),
    el("button", { class: "quiet", type: "button", onclick: act(error, async () => {
      await letters.remove(t.letter).catch((problem) => {
        if (problem.code !== "RecordNotFound") throw problem;
      });
      await api("DELETE", "/api/admin/test", { letter: t.letter });
      await render();
    }) }, "Delete test letter"))));
  showTests(tests);
  const sends = el("p", {}, unfinishedWork({ unfinished, leaving }));
  const watch = setInterval(async () => {
    if (mine !== turn) return clearInterval(watch);
    // Leave the list alone while a keyboard user is in it.
    if (list.contains(document.activeElement)) return;
    const next = await api("GET", "/api/admin").catch(() => null);
    if (!next || mine !== turn) return;
    showTests(next.tests);
    sends.textContent = unfinishedWork(next);
  }, 5000);
  return [
    el("h1", {}, "Admin"),
    opening && el("p", {}, OPENING[opening]),
    ...switchList({ api, switches }),
    sends,
    waits.length > 0 && el("ul", {}, waits.map(({ channel, until, reason }) =>
      el("li", {}, `${CHANNEL[channel]}s are waiting until ${moment(until)}: ${whyWaiting(reason)}.`))),
    ...(dmAccount ? dmAccountPart({ api, account: dmAccount }) : []),
    el("h2", {}, "Totals"),
    el("table", {}, el("tbody", {},
      number("People with saved choices", totals.people),
      number("Letters sealed in the browser", totals.sealed_browser),
      number("Letters sealed by agents", totals.sealed_agent),
      number("Past letters added", totals.imported),
      number("Waiting letters with a reminder", totals.waiting),
      number("DMs sent", totals.sent_dm),
      number("Emails sent", totals.sent_email),
      number("Couldn't send", totals.failed),
      number("Not sure if sent", totals.unsure))),
    el("p", { class: "soft" }, "Totals only. Browser counts are estimates, and letters from people with reminders off are counted when sealed but not as waiting. Test letters aren't included."),
    totals.weeks.length > 0 && el("h2", {}, "By week"),
    totals.weeks.length > 0 && el("div", { class: "scroll" }, el("table", {},
      el("thead", {}, el("tr", {}, ["Week of", "Browser", "Agents", "DMs", "Emails"].map((t) => el("th", { scope: "col" }, t)))),
      el("tbody", {}, totals.weeks.map((w) => el("tr", {}, el("td", {}, showDate(w.week, "medium")),
        ["sealed_browser", "sealed_agent", "sent_dm", "sent_email"].map((n) => el("td", {}, w[n] ?? 0))))))),
    el("h2", {}, "Test letters"),
    el("p", {}, pretend
      ? "Adds a test letter that arrives in 5 minutes. This site can't send DMs or emails, so its reminder is only pretend."
      : "Sends a test letter to you in 5 minutes, the same way real letters are delivered."),
    el("button", { type: "button", onclick: act(error, async () => {
      const at = now() + 5 * 60_000;
      const { key } = await letters.sealTest({ text: TEST_TEXT, arrivesAt: at, timeZone: zone, now: now() });
      try {
        await api("POST", "/api/admin/test", { letter: key, timeZone: zone });
      } catch (problem) {
        await letters.remove(key);
        throw problem;
      }
      await render();
    }) }, "Add a test letter"),
    error,
    list,
  ];
}

function confirmPage(person, token) {
  if (!can.email) return [
    el("h1", {}, "We can't send emails yet"),
    el("p", {}, "So there's no address to confirm right now."),
    el("a", { class: "button", href: "#/" }, "Go to Talk Soon"),
  ];
  const { did, api, letters, go } = person;
  const error = errorLine();
  return [
    el("h1", {}, "Confirm your email"),
    el("p", {}, "We'll use it only to tell you when a letter is ready to open."),
    el("button", { type: "button", onclick: act(error, async () => {
      await api("POST", "/api/confirm", { token });
      // We don't keep dates until there's an address to use. Add them now. If
      // this fails, or the link was for another account, the next visit does it.
      if (did) await letters.list().then((list) => matchReminders(person, list)).catch(() => {});
      go("#/settings/reminders", "Email confirmed.");
    }) }, "Confirm email"),
    error,
  ];
}

const show = (nodes) => {
  main.replaceChildren(...nodes.filter(Boolean));
  fitLetter();
};
function go(hash, note = "") {
  current.nextNote = note;
  if (location.hash === hash) render();
  else location.hash = hash;
}

$("to-top").addEventListener("click", () => {
  scrollTo(0, 0);
  document.querySelector(".brand").focus({ preventScroll: true });
});

// The menu button only shows on narrow screens.
const menu = $("menu");
const openMenu = (open) => menu.setAttribute("aria-expanded", open);
const menuIsOpen = () => menu.getAttribute("aria-expanded") === "true";
menu.addEventListener("click", () => openMenu(!menuIsOpen()));
$("nav").addEventListener("click", (event) => {
  const link = event.target.closest("a, button");
  if (!link || !menuIsOpen()) return;
  openMenu(false);
  // Choosing the page they're on changes nothing else, so move focus here.
  if (link.hash === (location.hash || "#/")) main.focus();
});
document.addEventListener("pointerdown", (event) => {
  if (!event.target.closest("#menu, #nav")) openMenu(false);
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || !menuIsOpen()) return;
  openMenu(false);
  menu.focus();
});
$("nav").addEventListener("focusout", ({ relatedTarget }) => {
  if (relatedTarget && !relatedTarget.closest("#menu, #nav")) openMenu(false);
});
const markPage = (page) => {
  const under = { add: "letters", ernest: "about", delete: "settings" }[page] ?? page;
  for (const link of $("nav").querySelectorAll("a"))
    if (onAdmin ? link === $("admin-link") : link.hash === `#/${under}`) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
};

// Addresses that have changed. Old links and bookmarks still work.
const MOVED = { "#/past": "#/letters", "#/reminders": "#/settings", "#/agents": "#/settings/agents" };

const noSpaces = () => [
  el("h1", {}, "Your account host can't keep letters yet"),
  el("p", { role: "alert" }, "Talk Soon keeps your letters in a private Space in your own account. Your account host doesn't support those yet. No letter was saved, and nothing was sent."),
  el("p", {}, "You can ask whoever runs your host if they plan to support private Spaces, or sign out and use an account on another host."),
];

async function render() {
  if (!current) return; // Still starting. The first page is drawn right after.
  if (current.ended) session.drop();
  const mine = ++turn;
  const person = current;
  const chosen = person.openNow;
  person.openNow = null;
  if (MOVED[location.hash]) history.replaceState(null, "", MOVED[location.hash]);
  // Straight to their letters, after signing in or when they visit again. The
  // logo is how to see the home page.
  if (!onAdmin && person.did && ["", "#/sign-in"].includes(location.hash)) history.replaceState(null, "", "#/letters");
  const stopped = person.did && await stoppedDeleting(person.did);
  if (mine !== turn) return;
  if (stopped) {
    deleting(null);
    person.nextNote ||= "Deleting your letters stopped partway last time, so some may still be here. You can finish from Settings.";
  }
  say(person.nextNote);
  $("notice").classList.toggle("receipt", person.nextNote.startsWith("Sealed."));
  person.nextNote = "";
  const [, page = "", value] = onAdmin ? ["", "admin"] : location.hash.split("/");
  // Signed out, anything private asks them to sign in on the way.
  const home = !page;
  const signInFirst = !person.did && page && !["about", "ernest", "privacy", "confirm"].includes(page);
  let nodes;
  try {
    // Letters come from the person's own account, so they still open when our
    // server is down.
    const mySettings = person.did && await person.api("GET", "/api/settings").catch(() => null);
    // They went somewhere else, or someone else signed in, while we waited.
    if (mine !== turn) return;
    person.isAdmin = !!mySettings?.admin;
    person.agentPage = !!mySettings?.agentPage;
    $("admin-link").hidden = !person.isAdmin;
    nodes = home ? [] : signInFirst ? signInPage() : await ({
      add: addPage,
      about: aboutPage,
      ernest: aboutPage, // The page's old address.
      privacy: privacyPage,
      write: () => writePage(person, value),
      letter: () => letterPage(person, value, chosen?.key === value ? chosen : null),
      settings: settingsPage,
      delete: deletePage,
      ...(onAdmin && { admin: adminPage }),
      confirm: () => confirmPage(person, value),
    }[page] ?? lettersPage)(person);
  } catch (error) {
    // It has to stay where they can copy it.
    const unsaved = { write: person.draft.text, add: person.pastDraft.text }[page] ?? "";
    nodes = [
      ...(error.code === "NoSpaces" ? noSpaces() : [
        el("h1", {}, "That didn't work"),
        el("p", { class: "error", role: "alert" }, error.message),
      ]),
      ...(unsaved.trim() ? [
        el("label", { for: "text" }, (page === "write" ? draftIsSaved : pastIsSaved)(person)
          ? `Your letter isn't ${page === "write" ? "sealed" : "added"} yet. It's saved in this browser for up to a week.`
          : "Your letter isn't saved. Copy it somewhere safe before you close this page."),
        letterBox(unsaved, () => {}, { readOnly: true }),
      ] : []),
      // Loading Admin again also shows if it has closed.
      el("div", { class: "actions" },
        el("button", { type: "button", onclick: onAdmin ? () => location.reload() : render }, "Try again")),
    ];
  }
  if (mine !== turn) return;
  document.documentElement.classList.toggle("in-app", !home);
  markPage(home ? "home" : page);
  show(nodes);
}

addEventListener("beforeunload", (event) => {
  if ((current?.draft.text.trim() && !draftIsSaved(current)) || (current?.pastDraft.text.trim() && !pastIsSaved(current))) event.preventDefault();
});
// Links such as #/settings/data and #/about/privacy go to one part of a page.
function focusSection() {
  const [, page, part] = location.hash.split("/");
  const section = ["about", "settings"].includes(page) && part && $(part);
  if (!section || !main.contains(section)) return false;
  const closed = section.closest("details");
  if (closed) closed.open = true;
  section.focus();
  return true;
}

addEventListener("hashchange", async () => {
  await render();
  if (focusSection()) return;
  (main.checkVisibility() ? main : $("home")).focus();
  scrollTo(0, 0);
});

session = await createSession({
  el, act, ask, errorLine, go, render, letters: () => current.letters, changed: changePerson, keepWriting,
});
changePerson(session.note);
await render();
focusSection();
