import { AGENT_ACCESS, AGENT_PRIVACY } from "/shared/agent-words.js";
import {
  PRESETS,
  addDays,
  addMonths,
  localDate,
  momentOf,
  nudgeAt,
  opensAt,
} from "/shared/dates.js";
import { canShow, createLetters, isImported, isOpened, pastLetters } from "/shared/letters.js";

const $ = (id) => document.getElementById(id);
const main = $("main");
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

let test; // What the test controls know: the pretend time, people, outbox.
let clockGap = 0;
let me = sessionStorage.getItem("person");
let letters;
let isAdmin = false;
let agentPage = false;
let draft = { text: "", choice: "1y", custom: "" };
const now = () => Date.now() + clockGap;

async function request(url, method, token, input) {
  const res = await fetch(url, {
    method,
    headers: {
      ...(token && { authorization: `Pretend ${token}` }),
      ...(input && { "content-type": "application/json" }),
    },
    body: input && JSON.stringify(input),
  });
  const value = await res.json();
  if (!res.ok)
    throw Object.assign(new Error(value.message), { code: value.error });
  return value;
}
const api = (method, path, input) => request(path, method, me, input);
const signOut = () => {
  me = letters = null;
  pastDraft = "";
  sessionStorage.removeItem("person");
  draft = { text: "", choice: "1y", custom: "" };
};
const signIn = (did) => {
  me = did;
  pastDraft = "";
  sessionStorage.setItem("person", did);
  draft = { text: "", choice: "1y", custom: "" };
  letters = createLetters({
    did,
    // Straight to the account host. Our own server isn't involved.
    call: (method, name, input) =>
      method === "GET"
        ? request(`${test.hostUrl}/xrpc/${name}?${new URLSearchParams(input)}`, method, did)
        : request(`${test.hostUrl}/xrpc/${name}`, method, did, input),
  });
};

// Test letters are kept out of the usual lists. Only the admin has any.
const testKeys = async () =>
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
const isReady = (letter) => now() >= opensAt(letter);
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
      sealed: `Sealed until ${showDate(letter.opensOn)}`,
    }[state]),
    el("span", { class: "soft" }, [written(letter), isImported(letter) && "Added by you"].filter(Boolean).join(" · ")),
  );
};

// Fixes reminders that don't match the envelopes, for example after a change
// in another app or a failed request. Never removes one: a letter that isn't
// here may have been left behind by a host move.
async function matchReminders(list) {
  const { reminders, reachable } = await api("GET", "/api/reminders");
  const byKey = new Map(reminders.map((r) => [r.letter, r]));
  // With no way to nudge someone, our server doesn't need their dates.
  for (const letter of reachable ? list : []) {
    const r = byKey.get(letter.key);
    if (isReady(letter) || r?.done) continue;
    if (r?.opensOn === letter.opensOn && r.timeZone === letter.timeZone) continue;
    await api("PUT", "/api/reminder", {
      letter: letter.key,
      opensOn: letter.opensOn,
      timeZone: letter.timeZone,
    });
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
const agentPrivacy = () => agentPage ? [
  el("h2", { id: "agents", tabindex: "-1" }, "If you use an agent"),
  ...AGENT_PRIVACY.map((text) => el("p", {}, text)),
  el("p", {}, el("a", { href: "/agents" }, "How to use Talk Soon with your agent")),
] : [];

async function agentSettings() {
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

const aboutPage = () => [
  el("h1", {}, "About Talk Soon"),
  el("p", {}, "Talk Soon is for writing letters to your future self. Write one, pick a date, and seal it. When the day comes, you can open it, and we'll send you a reminder if you'd like one."),
  el("p", {}, "It's a way to hear from the person you were. Your letters are kept in ",
    el("a", { href: "https://atproto.com" }, "your own account"),
    ", not ours, so they stay with you even if this app goes away."),
  el("h2", { id: "privacy", tabindex: "-1" }, "Who can read your letters"),
  el("p", {}, "Private, but not end-to-end encrypted. Whoever runs your account host could technically read your letters."),
  ...agentPrivacy(),
  el("h2", {}, "About Ernest"),
  ernest(),
  el("p", {}, "Ernest enjoys long walks, damp mornings, and a very organized filing system."),
  el("p", {}, "He would like you to know that five years is actually quite a reasonable amount of time to get somewhere."),
  el("a", { class: "button", href: "#/write" }, "Write a letter"),
];

let pastDraft = "";
async function addPage() {
  await letters.list();
  const today = localDate(now(), zone);
  const text = letterBox(pastDraft, (value) => (pastDraft = value));
  const delivered = el("input", { type: "date", id: "delivered", max: today });
  const wrote = el("input", { type: "date", id: "wrote", max: today });
  const error = errorLine();
  return [
    el("h1", {}, "Add a past letter"),
    el("p", {}, "Paste a letter your past self already sent you. It goes straight from your browser to your account. We never receive the words."),
    el("form", { noValidate: true, onsubmit: act(error, async (event) => {
      const another = event.submitter?.value === "another";
      await letters.addPast({
        text: text.value,
        deliveredOn: delivered.value,
        // A half-typed date reads as blank, so catch it instead of dropping it.
        writtenOn: wrote.validity.badInput ? "incomplete" : wrote.value,
        timeZone: zone,
        now: now(),
      });
      pastDraft = "";
      api("POST", "/api/imported").catch(() => {});
      if (!another) return go("#/letters", "Added to your past letters.");
      text.value = delivered.value = wrote.value = "";
      fitLetter(text);
      say("Added. Ready for the next one.");
      text.focus();
    }) },
      el("label", { for: "text" }, "Letter"), text,
      el("div", { class: "pair" },
        el("div", {}, el("label", { for: "delivered" }, "Date delivered"), delivered),
        el("div", {}, el("label", { for: "wrote" }, "Date written (if you know it)"), wrote)),
      error,
      el("div", { class: "actions" },
        el("button", {}, "Save"),
        el("button", { class: "quiet", value: "another" }, "Save and add another"))),
  ];
}

// The letter to show right away, because someone just chose to open it. A link
// from a reminder doesn't set this, so it asks first.
// `early` is true only if they said yes to opening it before its day.
let openNow = null;
const opens = (key) => (event) => {
  if (!event.metaKey && !event.ctrlKey && !event.shiftKey) openNow = { key, early: false };
};

const mayOpenEarly = (letter) => ask({
  title: "Open it early?",
  text: `You asked for this letter to wait until ${showDate(letter.opensOn)}. Opening it now will spoil the surprise.`,
  yes: "Open it anyway",
  no: "Keep it sealed",
});

// Gives what to tell them, or nothing if they kept it.
async function deleteLetter(key) {
  const sure = await ask({
    title: "Delete this letter?",
    text: "It will be removed from your account, along with its reminder. You can't undo this.",
    yes: "Delete letter",
    no: "Keep it",
  });
  if (!sure) return null;
  await letters.remove(key);
  try {
    await api("DELETE", "/api/reminder", { letter: key });
  } catch {
    return "Letter deleted. Its reminder is still set. You can remove it below.";
  }
  return "Letter deleted.";
}

const art = (kind) => el("span", { class: `art ${kind}`, "aria-hidden": "true" });

function arrivals(ready) {
  const [first] = ready;
  const arrived = first.opensOn === localDate(now(), first.timeZone) ? "today" : showDate(first.opensOn);
  const link = (letter, text) => el("a", { class: "link", href: `#/letter/${letter.key}`, onclick: opens(letter.key) },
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

const pastCard = (letter) => el("li", {}, el("a", { href: `#/letter/${letter.key}`, onclick: opens(letter.key) },
  art("opened"),
  el("strong", {}, showDate(letter.openedAt ? localDate(Date.parse(letter.openedAt), letter.timeZone) : letter.opensOn)),
  el("span", {}, [written(letter), isImported(letter) && "Added by you"].filter(Boolean).join(" · "))));

// Closed on every visit, so nobody sees what's coming by accident. Stays open
// only after deleting a letter from it.
let keepFuture = false;

function futureLetters(sealed) {
  const list = el("ul", { class: "future", id: "later", hidden: !keepFuture });
  const toggle = el("button", { type: "button", id: "future", "aria-expanded": String(keepFuture), "aria-controls": "later",
    "aria-describedby": "spoilers", onclick: () => {
      list.hidden = !list.hidden;
      toggle.setAttribute("aria-expanded", String(!list.hidden));
    } }, "Future letters");
  keepFuture = false;
  list.append(...(sealed.length ? sealed.map((letter) => {
    const error = errorLine();
    const day = showDate(letter.opensOn);
    return el("li", {}, art("sealed"),
      el("div", {}, el("strong", {}, `Opens ${day}`), el("span", {}, written(letter))),
      el("div", { class: "choices-row" },
        el("a", { class: "link", href: `#/letter/${letter.key}`, "aria-label": `Change the date of the letter that opens ${day}` }, "Change date"),
        el("button", { class: "link", type: "button", "aria-label": `Open early: the letter that opens ${day}`, onclick: act(error, async () => {
          if (!(await mayOpenEarly(letter))) return;
          openNow = { key: letter.key, early: true };
          go(`#/letter/${letter.key}`);
        }) }, "Open early"),
        el("button", { class: "link", type: "button", "aria-label": `Delete letter that opens ${day}`, onclick: act(error, async () => {
          const note = await deleteLetter(letter.key);
          if (!note) return;
          keepFuture = true;
          nextNote = note;
          await render();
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

async function lettersPage() {
  const tests = await testKeys().catch(() => new Set());
  const list = (await letters.list()).filter((letter) => !tests.has(letter.key));
  const waiting = list.filter((l) => !isOpened(l)).sort((a, b) => a.opensOn.localeCompare(b.opensOn));
  const ready = waiting.filter(isReady);
  const past = pastLetters(list);
  let missing = [];
  let unsent = [];
  let trouble;
  try {
    ({ missing, unsent } = await matchReminders(list));
  } catch {
    trouble = "Your letters are safe, but we couldn't check your reminders. Reload to try again.";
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
    ready.length > 0 && arrivals(ready),
    !list.length ? el("div", { class: "empty" }, ernest(),
      el("p", {}, "No letters yet. Write one, and Ernest will take it from there."),
      el("p", {}, "Got a letter from yourself somewhere else? ", addPast))
    : [
      el("div", { class: "top" }, el("h2", {}, "Past letters"), addPast),
      past.length ? el("ul", { class: "past" }, past.map(pastCard))
        : el("p", {}, "Once you open a letter, Ernest will file it here for you."),
      futureLetters(waiting.filter((l) => !isReady(l))),
      el("div", { class: "actions" },
        el("button", { class: "quiet", type: "button", onclick: act(error, download) }, "Download my letters")),
    ],
    error,
  ].flat(2);
}

async function download() {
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

function reminderChoices(settings) {
  if (!settings.delivery)
    return {
      node: el("p", { class: "soft" }, "Delivery is off, so we won't send a reminder. Your letter will wait for you here. ",
        el("a", { href: "#/settings/reminders" }, "Change this in Settings"), "."),
      save: async () => settings,
    };
  const dm = el("input", { type: "checkbox", id: "dm", checked: settings.chosen ? settings.dm : !!settings.suggestDm });
  const email = el("input", { type: "checkbox", id: "by-email", checked: !!settings.email });
  const address = el("input", { type: "email", id: "email", autocomplete: "email", value: settings.email });
  const box = el("div", { hidden: !settings.email }, el("label", { for: "email" }, "Email address"), address,
    el("p", { class: "soft" }, settings.emailConfirmed ? "Confirmed." : "We'll send a link to confirm it. No reminders go there until you do."));
  const neither = el("p", { role: "status" });
  const update = () => {
    box.hidden = !email.checked;
    neither.textContent = dm.checked || email.checked ? ""
      : "With both off, you'll need to check here yourself. That's also the only place we could tell you if this app ever closes.";
  };
  dm.addEventListener("change", update);
  email.addEventListener("change", update);
  update();
  return {
    node: el("fieldset", {}, el("legend", {}, "How should we tell you?"),
      el("label", { class: "check" }, dm, "Bluesky DM"),
      el("label", { class: "check" }, email, "Email"),
      box,
      neither,
      el("p", { class: "soft" }, "Pick one, both or neither. This applies to all your letters, and reminders never include what you wrote.")),
    // `resend` sends an unconfirmed address a new link.
    async save({ resend = false } = {}) {
      if (email.checked && !address.value.trim())
        throw new Error("Add an email address, or turn email off.");
      const result = await api("PUT", "/api/dm", { on: dm.checked });
      if (email.checked)
        return resend || address.value.trim() !== result.email
          ? api("PUT", "/api/email", { email: address.value })
          : result;
      return result.email ? api("DELETE", "/api/email") : result;
    },
  };
}

function signInPage() {
  const person = el("select", { id: "who" }, test.people.map((p) => el("option", { value: p.did }, `${p.name} (${p.note})`)));
  const error = errorLine();
  return [
    el("h1", {}, "Sign in"),
    el("p", {}, "Sign in with Bluesky or another atproto account. Your account host needs to support private Spaces."),
    el("form", { onsubmit: act(error, async () => {
      signIn(person.value);
      $("person").value = me;
      // The address never changed, so this is the page they asked for.
      await render();
      main.focus();
      scrollTo(0, 0);
    }) },
      el("label", { for: "who" }, "Made-up person"), person,
      el("p", { class: "soft" }, "The prototype doesn't use real accounts. The real version will ask for your handle."),
      error,
      el("div", { class: "actions" }, el("button", {}, "Sign in"))),
  ];
}

async function writePage(choice) {
  // A stamp picked on the home page. It's in the address so it lasts through
  // signing in, then taken out so it can't undo a later choice.
  if (choice === "custom" || PRESETS.some((p) => p.id === choice)) {
    draft.choice = choice;
    history.replaceState(null, "", "#/write");
  }
  // Finds out now, not after writing, if Spaces won't work.
  const already = await letters.list();
  const settings = await api("GET", "/api/settings");
  const text = letterBox(draft.text, (value) => (draft.text = value), { placeholder: "Dear future me…" });
  const date = datePicker({ ...draft, onchange: (picked) => Object.assign(draft, picked) });
  // Suggest a DM for a first letter. Someone coming back after deleting their
  // account has letters but no choices, so theirs stay off until they choose.
  const how = reminderChoices({ ...settings, suggestDm: !already.length });
  const error = errorLine();
  return [
    el("h1", {}, "Dear future me"),
    el("form", { noValidate: true, onsubmit: act(error, async () => {
      if (!text.value.trim()) throw new Error("Write something first.");
      const saved = await how.save();
      const letter = await letters.seal({
        text: text.value,
        opensOn: date.value(),
        timeZone: zone,
        now: now(),
      });
      draft = { text: "", choice: "1y", custom: "" };
      // Adds one to a total. Never says which letter.
      api("POST", "/api/sealed").catch(() => {});
      let note = `Sealed. Talk soon! It opens ${showDate(letter.opensOn)}.`;
      try {
        await api("PUT", "/api/reminder", {
          letter: letter.key,
          opensOn: letter.opensOn,
          timeZone: letter.timeZone,
        });
      } catch {
        note += " We couldn't set the reminder yet. We'll try again next time you visit.";
      }
      if (saved.email && !saved.emailConfirmed) note += " Check your email to confirm your address.";
      await loadTest();
      go("#/letters", note);
    }) },
      el("div", { class: "beside" },
        el("label", { for: "text" }, "Your letter"),
        // What they've written so far is still here when they come back.
        el("a", { href: "#/about/privacy" }, "Who can read my letters?")),
      text,
      date.node, how.node, error,
      el("div", { class: "actions" }, el("button", { class: "seal" }, "Seal letter"))),
  ];
}

const notHere = () => [
  el("h1", {}, "This letter isn't here"),
  el("p", {}, `You're signed in as ${test.people.find((p) => p.did === me).name}. The letter may belong to another account, or it may have been deleted or left behind when you moved hosts.`),
  el("a", { href: "#/" }, "See your letters"),
];

async function letterPage(key, chosen) {
  let letter;
  try {
    letter = await letters.envelope(key);
  } catch (error) {
    if (error.code === "RecordNotFound") return notHere();
    throw error;
  }
  const error = errorLine();
  const ready = isReady(letter);
  // For a letter opened early: it still gets its nudge unless turned off here.
  const stillRemind = async () => {
    if (ready) return null;
    const { reminders, reachable } = await api("GET", "/api/reminders");
    if (!reachable) return null;
    const box = el("input", {
      type: "checkbox",
      checked: !reminders.find((r) => r.letter === key)?.done,
      onchange: async () => {
        error.textContent = "";
        try {
          await api("PUT", "/api/reminder/on", {
            letter: key, on: box.checked, opensOn: letter.opensOn, timeZone: letter.timeZone });
        } catch (problem) {
          box.checked = !box.checked;
          error.textContent = problem.message;
        }
      },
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
    const note = await deleteLetter(key);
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
  return [
    el("h1", {}, "Still sealed"),
    el("div", { class: "big" }, envelope(letter, "div")),
    el("details", {},
      el("summary", {}, "Change the date"),
      el("form", { noValidate: true, onsubmit: act(error, async () => {
        const next = await letters.changeDate(key, { opensOn: date.value(), timeZone: zone, now: now() });
        let note = `Date changed. It opens ${showDate(next.opensOn)}.`;
        try {
          await api("PUT", "/api/reminder", { letter: key, opensOn: next.opensOn, timeZone: next.timeZone });
        } catch {
          note += " We couldn't update the reminder yet. We'll try again next time you visit.";
        }
        go("#/letters", note);
      }) }, date.node, el("div", { class: "actions" }, el("button", {}, "Save date")))),
    error,
    el("div", { class: "actions" },
      el("button", { class: "quiet", type: "button", onclick: act(error, async () => {
        if (await mayOpenEarly(letter)) await open(true);
      }) }, "Open early"),
      el("button", { class: "quiet", type: "button", onclick: act(error, remove) }, "Delete letter")),
  ];
}

// Kept only in this browser. start.js applies it on the next visit.
const THEMES = { device: "Use device setting", light: "Light", dark: "Dark" };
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

async function settingsPage() {
  const settings = await api("GET", "/api/settings");
  const how = reminderChoices(settings);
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
    if (!delivery) await matchReminders(await letters.list());
    go("#/settings/reminders", delivery ? "Delivery is off." : "Delivery is on for letters that haven't arrived yet.");
  };
  return [
    el("h1", {}, "Settings"),
    el("h2", { id: "appearance", tabindex: "-1" }, "Appearance"),
    el("fieldset", { "aria-labelledby": "appearance" }, Object.entries(THEMES).map(([theme, label]) =>
      el("label", { class: "check" }, el("input", { type: "radio", name: "theme",
        checked: theme === (document.documentElement.dataset.theme ?? "device"), onchange: () => setTheme(theme) }), label))),
    el("h2", { id: "reminders", tabindex: "-1" }, "Reminders"),
    el("p", {}, delivery
      ? "We'll tell you at 9 AM on the day a letter opens. It'll be waiting here either way."
      : "Delivery is off. We won't send you any DMs or emails. Your letters still open here on their day."),
    delivery && el("form", { noValidate: true, onsubmit: act(error, async () => {
      const saved = await how.save({ resend: true });
      await loadTest();
      await render();
      say(saved.email && !saved.emailConfirmed
        ? "Saved. Check your email to confirm your address."
        : "Saved.");
      // Letters sealed while reminders were off can have one now.
      await matchReminders(await letters.list());
    }) }, how.node, error, el("div", { class: "actions" }, el("button", {}, "Save"))),
    el("h3", {}, "Delivery"),
    el("p", {}, delivery
      ? "Moving to another letter delivery app? Turn off delivery here so you don't get two reminders."
      : "Turning it back on won't send reminders for letters that arrived while it was off."),
    el("button", { class: "quiet", type: "button", onclick: act(switchError, flip) },
      delivery ? "Turn off delivery" : "Turn on delivery"),
    switchError,
    el("h2", { id: "data", tabindex: "-1" }, "Data"),
    el("h3", {}, "What we keep"),
    el("p", {}, agentPage
      ? "Letters you write in the browser go straight to your account. We never receive the words. Letters you write with an agent pass through our server. "
      : "Your letter goes straight from your browser to your account. We never receive the words.",
      agentPage && el("a", { href: "#/about/agents" }, "How agents work")),
    el("p", {}, "To send reminders, we keep your account ID, your choices above, and the date of each waiting letter. Once a letter's day comes, or you turn its reminder off, we delete the date and keep only which letter it was and whether each reminder was sent. An email address you don't confirm is deleted after a day."),
    agentPage && el("p", {}, "For each agent you connect, we keep its name and when you connected it."),
    el("p", {}, "We also count letters sealed and reminders sent, as totals that don't say who."),
    el("h3", {}, "Your letters"),
    el("p", {}, "Save a copy of every letter in one file."),
    el("button", { class: "quiet", type: "button", onclick: act(dataError, download) }, "Download my letters"),
    dataError,
    el("h3", {}, "Delete your account"),
    el("p", {}, "Delete what we keep about you. You choose whether to delete your letters too."),
    el("a", { href: "#/delete" }, "Delete my Talk Soon account"),
    ...await agentSettings(),
  ];
}

function deletePage() {
  const error = errorLine();
  const too = el("input", { type: "checkbox", id: "letters-too" });
  const deleteLetters = async () => {
    const left = await letters.removeAll();
    if (!left) return go("#/", "Your Talk Soon account and your letters are deleted.");
    show([
      el("h1", {}, "Some letters are still there"),
      el("p", {}, `Your Talk Soon account is deleted, but we couldn't delete ${left === 1 ? "1 letter" : `${left} letters`} from your own account.`),
      el("div", { class: "actions" },
        el("button", { type: "button", onclick: act(error, deleteLetters) }, "Try again"),
        el("a", { class: "button", href: "#/" }, "Keep them")),
      error,
    ]);
    main.focus();
  };
  return [
    el("h1", {}, "Delete your Talk Soon account"),
    el("p", {}, `This deletes everything our server keeps about you: your reminder choices, email address, waiting reminders${agentPage ? ", delivery history and connected agents" : " and delivery history"}. We won't send you anything else.`),
    el("p", {}, "Your letters stay in your own account, so they'll be here if you come back. Reminders will stay off until you turn them on."),
    el("button", { class: "quiet", type: "button", onclick: act(error, download) }, "Download my letters"),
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
      await api("DELETE", "/api/me");
      draft = { text: "", choice: "1y", custom: "" };
      if (!too.checked)
        return go("#/", "Your Talk Soon account is deleted. Your letters are still in your own account.");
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

const clockTime = (at) => new Date(at).toLocaleTimeString("en-US", { timeStyle: "short" });
const arrivesIn = (at) => {
  const ms = at - now();
  const minutes = Math.round(ms / 60_000);
  const left = ms <= 0 ? "Arriving now." : minutes > 1 ? `Arrives in ${minutes} minutes.` : "Arrives in about a minute.";
  return test.changed ? `${left} It's ${clockTime(now())} on the pretend clock.` : left;
};

async function adminPage() {
  const mine = turn;
  const { totals, tests } = await api("GET", "/api/admin");
  const error = errorLine();
  const number = (label, value) => el("tr", {}, el("td", {}, label), el("td", {}, value));
  const list = el("ul", { class: "tests" });
  const showTests = (items) => list.replaceChildren(...items.map((t) => el("li", {},
    el("strong", {}, `Test letter for ${clockTime(t.sendAt)}`),
    el("p", {}, t.deliveries.length
      ? t.deliveries.map((d) => `${d.channel === "dm" ? "DM" : "Email"}: ${STATUS[d.status]}${d.reason ? ` (${d.reason})` : ""}`).join(". ")
      : t.done ? "Not sent. Delivery was off." : arrivesIn(t.sendAt)),
    el("button", { class: "quiet", type: "button", onclick: act(error, async () => {
      await letters.remove(t.letter).catch((problem) => {
        if (problem.code !== "RecordNotFound") throw problem;
      });
      await api("DELETE", "/api/reminder", { letter: t.letter });
      await render();
    }) }, "Delete test letter"))));
  showTests(tests);
  const watch = setInterval(async () => {
    if (mine !== turn) return clearInterval(watch);
    // Leave the list alone while a keyboard user is in it.
    if (list.contains(document.activeElement)) return;
    const next = await api("GET", "/api/admin").catch(() => null);
    if (next && mine === turn) showTests(next.tests);
  }, 5000);
  return [
    el("h1", {}, "Admin"),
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
    el("p", {}, "Sends a test letter to you in 5 minutes, the same way real letters are delivered."),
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

function confirmPage(token) {
  const error = errorLine();
  return [
    el("h1", {}, "Confirm your email"),
    el("p", {}, "We'll use it only to tell you when a letter is ready to open."),
    el("button", { type: "button", onclick: act(error, async () => {
      await request("/api/confirm", "POST", null, { token });
      // We don't keep dates until there's an address to use. Add them now. If
      // this fails, or the link was for another account, the next visit does it.
      if (me) await letters.list().then(matchReminders).catch(() => {});
      go("#/settings/reminders", "Email confirmed.");
    }) }, "Confirm email"),
    error,
  ];
}

const show = (nodes) => {
  main.replaceChildren(...nodes.filter(Boolean));
  fitLetter();
};
let nextNote = "";
function go(hash, note = "") {
  nextNote = note;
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
  const link = event.target.closest("a");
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
  const under = { "": "letters", add: "letters", ernest: "about", delete: "settings" }[page] ?? page;
  for (const link of $("nav").querySelectorAll("a"))
    if (link.hash === `#/${under}`) link.setAttribute("aria-current", "page");
    else link.removeAttribute("aria-current");
};

// Addresses that have changed. Old links and bookmarks still work.
const MOVED = { "#/past": "#/letters", "#/reminders": "#/settings", "#/agents": "#/settings/agents" };

let turn = 0;
async function render() {
  const mine = ++turn;
  const chosen = openNow;
  openNow = null;
  if (MOVED[location.hash]) history.replaceState(null, "", MOVED[location.hash]);
  say(nextNote);
  $("notice").classList.toggle("receipt", nextNote.startsWith("Sealed."));
  nextNote = "";
  const [, page = "", value] = location.hash.split("/");
  // Signed out: the home page, or signing in on the way to anything private.
  const home = !me && !page;
  const signInFirst = !me && page && !["about", "ernest", "confirm"].includes(page);
  let nodes;
  try {
    // Letters come from the person's own account, so they still open when our
    // server is down.
    const mySettings = me && await api("GET", "/api/settings").catch(() => null);
    isAdmin = !!mySettings?.admin;
    agentPage = !!mySettings?.agentPage;
    $("admin-link").hidden = !isAdmin;
    nodes = home ? [] : signInFirst ? signInPage() : await ({
      add: addPage,
      about: aboutPage,
      ernest: aboutPage, // The page's old address.
      write: () => writePage(value),
      letter: () => letterPage(value, chosen?.key === value ? chosen : null),
      settings: settingsPage,
      delete: deletePage,
      ...(isAdmin && { admin: adminPage }),
      confirm: () => confirmPage(value),
    }[page] ?? lettersPage)();
  } catch (error) {
    nodes = [
      el("h1", {}, "That didn't work"),
      el("p", { class: "error", role: "alert" }, error.message),
      el("button", { type: "button", onclick: render }, "Try again"),
    ];
  }
  if (mine !== turn) return;
  document.documentElement.classList.toggle("in-app", !home);
  markPage(home ? "home" : page);
  show(nodes);
}

// Everything below is for trying the prototype, not part of the app.
function setTest(state) {
  test = state;
  clockGap = state.now - Date.now();
  const error = errorLine();
  const run = (path, input) => act(error, async () => {
    setTest(await request(path, "POST", null, typeof input === "function" ? await input() : input));
    await render();
  });
  const button = (label, path, input) =>
    el("button", { class: "quiet", type: "button", onclick: run(path, input) }, label);
  const later = (change) => () => {
    const [date, time] = [localDate(now(), zone), "12:00"];
    return { now: momentOf(change(date), time, zone) };
  };
  $("controls").replaceChildren(
    el("label", { for: "person" }, "Signed in as"),
    el("select", { id: "person", onchange: (e) => {
      if (e.target.value) signIn(e.target.value);
      else signOut();
      go("#/");
    } }, el("option", { value: "", selected: !me }, "Signed out"), state.people.map((p) =>
      el("option", { value: p.did, selected: p.did === me }, `${p.name} (${p.note})`))),
    el("p", {}, el("br"), "Pretend time: ", el("strong", { id: "clock" },
      new Date(state.now).toLocaleString("en-US", { dateStyle: "long", timeStyle: "short" })),
      state.changed ? "" : " (real time)"),
    el("div", { class: "actions" },
      button("Next letter's day", "/test/clock", async () => {
        if (!me) throw new Error("Sign in first.");
        const waiting = (await letters.list()).map(nudgeAt).filter((at) => at > now());
        if (!waiting.length) throw new Error("No sealed letters are waiting.");
        return { now: Math.min(...waiting) };
      }),
      button("+5 minutes", "/test/clock", () => ({ now: now() + 5 * 60_000 })),
      button("+1 day", "/test/clock", later((d) => addDays(d, 1))),
      button("+1 month", "/test/clock", later((d) => addMonths(d, 1))),
      button("+1 year", "/test/clock", later((d) => addMonths(d, 12))),
      button("Real time", "/test/real-time")),
    el("label", { class: "check" },
      el("input", { type: "checkbox", id: "asleep", checked: state.asleep, onchange: async (e) => {
        setTest(await request("/test/asleep", "POST", null, { asleep: e.target.checked }));
      } }),
      "Reminder server is down"),
    el("p", {}, el("strong", {}, "Pretend outbox"), " (nothing is really sent)"),
    state.outbox.length
      ? el("ol", { class: "outbox", id: "outbox" }, state.outbox.map((m) => {
          const [text, link] = m.text.split(/ (?=http)/);
          return el("li", {}, `${m.channel === "dm" ? "DM" : "Email"} to ${m.to}: ${text} `,
            el("a", { href: new URL(link).hash }, "Open link"));
        }))
      : el("p", { class: "soft" }, "Empty."),
    el("div", { class: "actions" }, el("button", { class: "quiet", type: "button", onclick: act(error, async () => {
      if (!(await ask({ title: "Start over?", text: "This clears all the made-up letters, reminders and messages.", yes: "Start over", no: "Cancel" }))) return;
      setTest(await request("/test/start-over", "POST", null, {}));
      go("#/");
    }) }, "Start over")),
    error,
  );
}
const loadTest = async () => setTest(await request("/test/state", "GET"));

addEventListener("beforeunload", (event) => {
  if (draft.text.trim() || pastDraft.trim()) event.preventDefault();
});
// Links such as #/settings/data and #/about/privacy go to one part of a page.
function focusSection() {
  const [, page, part] = location.hash.split("/");
  const section = ["about", "settings"].includes(page) && part && $(part);
  if (!section || !main.contains(section)) return false;
  section.focus();
  return true;
}

addEventListener("hashchange", async () => {
  await render();
  if (focusSection()) return;
  (main.checkVisibility() ? main : $("home")).focus();
  scrollTo(0, 0);
});

test = await request("/test/state", "GET");
if (test.people.some((p) => p.did === me)) signIn(me);
else signOut();
setTest(test);
await render();
focusSection();
