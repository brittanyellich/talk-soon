// Everything made up, for trying the app: people, sign-in, account host, clock
// and outbox. app.js asks this file who's signed in and how to reach things, so
// a real sign-in can take its place.
import { addDays, addMonths, localDate, momentOf, nudgeAt } from "/shared/dates.js";
import { tieTo } from "/shared/person.js";

export async function createSession({ el, act, ask, errorLine, go, render, letters, changed }) {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  let test; // The pretend time, people and outbox.
  let clockGap = 0;
  let me = null;
  const now = () => Date.now() + clockGap;

  async function request(url, method, input, did) {
    const res = await fetch(url, {
      method,
      headers: {
        ...(did && { authorization: `Pretend ${did}` }),
        ...(input && { "content-type": "application/json" }),
      },
      body: input && JSON.stringify(input),
    });
    const value = await res.json();
    if (!res.ok) throw Object.assign(new Error(value.message), { status: res.status, code: value.error, version: value.version });
    return value;
  }

  function be(did) {
    const found = test.people.find((p) => p.did === did);
    // A new object each time, so signing out and back in counts as a change.
    me = found ? { ...found } : null;
    if (me) sessionStorage.setItem("person", did);
    else sessionStorage.removeItem("person");
    changed();
  }

  const panel = el("div", { id: "controls" });
  document.querySelector("footer").before(
    el("details", { id: "test" }, el("summary", {}, "Test controls"), panel));

  function show(state) {
    test = state;
    clockGap = state.now - Date.now();
    const error = errorLine();
    const run = (path, input) => act(error, async () => {
      show(await request(path, "POST", typeof input === "function" ? await input() : input));
      await render();
    });
    const button = (label, path, input) =>
      el("button", { class: "quiet", type: "button", onclick: run(path, input) }, label);
    const later = (change) => () => ({ now: momentOf(change(localDate(now(), zone)), "12:00", zone) });
    panel.replaceChildren(
      el("label", { for: "person" }, "Signed in as"),
      el("select", { id: "person", onchange: (e) => {
        be(e.target.value);
        go(me ? "#/letters" : "#/");
      } }, el("option", { value: "", selected: !me }, "Signed out"), state.people.map((p) =>
        el("option", { value: p.did, selected: p.did === me?.did }, `${p.name} (${p.note})`))),
      el("p", {}, el("br"), "Pretend time: ", el("strong", { id: "clock" },
        new Date(state.now).toLocaleString("en-US", { dateStyle: "long", timeStyle: "short" })),
        state.changed ? "" : " (real time)"),
      el("div", { class: "actions" },
        button("Next letter's day", "/test/clock", async () => {
          if (!me) throw new Error("Sign in first.");
          const waiting = (await letters().list()).map(nudgeAt).filter((at) => at > now());
          if (!waiting.length) throw new Error("No sealed letters are waiting.");
          return { now: Math.min(...waiting) };
        }),
        button("+5 minutes", "/test/clock", () => ({ now: now() + 5 * 60_000 })),
        button("+1 day", "/test/clock", later((d) => addDays(d, 1))),
        button("+1 month", "/test/clock", later((d) => addMonths(d, 1))),
        button("+1 year", "/test/clock", later((d) => addMonths(d, 12))),
        button("Real time", "/test/real-time", {})),
      el("label", { class: "check" },
        el("input", { type: "checkbox", id: "asleep", checked: state.asleep, onchange: async (e) => {
          show(await request("/test/asleep", "POST", { asleep: e.target.checked }));
        } }),
        "Reminder server is down"),
      el("p", {}, el("strong", {}, "Pretend outbox"), " (nothing is really sent)"),
      state.outbox.length
        ? el("ol", { class: "outbox", id: "outbox" }, state.outbox.map((m) => {
            const [text, link] = m.text.split(/ (?=http)/);
            return el("li", {}, `${m.channel === "dm" ? "DM" : "Email"} to ${m.to}: ${text} `,
              el("a", { href: `/${new URL(link).hash}` }, "Open link"));
          }))
        : el("p", { class: "soft" }, "Empty."),
      el("div", { class: "actions" }, el("button", { class: "quiet", type: "button", onclick: act(error, async () => {
        if (!(await ask({ title: "Start over?", text: "This clears all the made-up letters, reminders and messages.", yes: "Start over", no: "Cancel" }))) return;
        show(await request("/test/start-over", "POST", {}));
        go("#/");
      }) }, "Start over")),
      error,
    );
  }
  const refresh = async () => show(await request("/test/state", "GET"));

  await refresh();
  be(sessionStorage.getItem("person"));
  show(test);

  return {
    now,
    // Whoever is signed in now, or nobody (no `did`), and calls that only ever
    // go out as them.
    connect() {
      const person = me;
      const did = person?.did ?? null;
      const { check, call } = tieTo(() => me === person);
      return {
        did,
        name: person?.name,
        check,
        mayKeep: () => !!person && me === person,
        // Our own server.
        api: call((method, path, input) => request(path, method, input, did)),
        // Straight to the person's account host. Our own server isn't involved.
        host: call((method, name, input) =>
          method === "GET"
            ? request(`${test.hostUrl}/xrpc/${name}?${new URLSearchParams(input)}`, method, undefined, did)
            : request(`${test.hostUrl}/xrpc/${name}`, method, input, did)),
      };
    },
    // After something that may have sent a message.
    refresh,
    clockNote: (at) => test.changed ? `It's ${at(now())} on the pretend clock.` : "",
    // Gives what went wrong, if anything.
    async signOut() {
      be(null);
      show(test);
      return "";
    },
    // The fields on the sign-in page, and what its button does.
    signInForm() {
      const person = el("select", { id: "who" }, test.people.map((p) => el("option", { value: p.did }, `${p.name} (${p.note})`)));
      return {
        fields: [
          el("label", { for: "who" }, "Made-up person"), person,
          el("p", { class: "soft" }, "The prototype doesn't use real accounts. The real version will ask for your handle."),
        ],
        async submit() {
          be(person.value);
          show(test);
        },
      };
    },
  };
}
