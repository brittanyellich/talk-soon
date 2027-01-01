// Signing in with a real account. `npm run build` puts this and the sign-in
// library in one file, served as /session.js in place of the made-up one.
import { BrowserOAuthClient, TokenInvalidError, TokenRefreshError, TokenRevokedError } from "@atproto/oauth-client-browser";
import { SIGN_IN_METHOD, grantedAll, grantedNoSpaces, needsProof } from "../src/shared/permissions.js";
import { tieTo } from "../src/shared/person.js";
import { refuseRedirects } from "../src/shared/requests.js";

const ENDED = "Your sign-in has ended, so that didn't go through. Sign in again to carry on.";
const BRIEF = "We couldn't reach your account host. Try again in a moment.";
const NO_SPACES = "Talk Soon didn't get the permissions it needs, so you're not signed in. Nothing was saved or sent. Your account host may not support private Spaces yet. You can ask whoever runs it, or use an account on another host.";
// Who was signed in, for the next visit: { did, name, id, client }. The id is new
// for each sign-in, so an old one can never be taken for a newer one. `client` is
// the address we signed them in with. The sign-in itself is kept by the library,
// where even this page can't read its key.
const WHO = "talksoon.person";
const remember = (person) =>
  person ? localStorage.setItem(WHO, JSON.stringify({ did: person.did, name: person.name, id: person.id, client: person.client })) : localStorage.removeItem(WHO);
const remembered = () => {
  try {
    return JSON.parse(localStorage.getItem(WHO));
  } catch {
    return null;
  }
};

const hasEnded = (error) => [TokenInvalidError, TokenRefreshError, TokenRevokedError].some((kind) => error instanceof kind);
const problem = (message, code) => Object.assign(new Error(message), { code });
async function answer(res) {
  const value = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(problem(value.message ?? "That didn't work. Try again.", value.error), { status: res.status, version: value.version });
  return value;
}
// One request to our own server.
const ask = async (method, path, input, headers = {}) =>
  answer(await fetch(path, {
    method,
    headers: { ...headers, ...(input && { "content-type": "application/json" }) },
    body: input && JSON.stringify(input),
  }));

export async function createSession({ el, render, changed, keepWriting }) {
  const config = await ask("GET", "/api/sign-in");
  const client = await BrowserOAuthClient.load({
    clientId: config.clientId,
    // Our server looks handles up before this is used, so it's only given DIDs.
    handleResolver: { resolve: async () => null },
    plcDirectoryUrl: config.plcUrl,
    allowHttp: config.local,
    fetch: refuseRedirects(fetch),
  });
  const tabs = new BroadcastChannel("talksoon.sign-in");
  let me = null; // { did, name, id, client, oauth, ended }
  let news = 0; // Goes up when someone signs in or out in another tab.

  // Their account host says the sign-in is over. Nothing more goes out for this
  // person, here or in another tab. Signing in again makes a new one.
  function end(person, tell = true) {
    if (person.ended) return;
    person.ended = true;
    // They'd already left, so there's nobody to tell.
    if (me !== person) return;
    if (tell) tabs.postMessage({ ended: person.id });
    if (remembered()?.id === person.id) remember(null);
    if (keepWriting()) return;
    me = null;
    changed("Your sign-in has ended. Sign in again.");
    render();
  }
  const refuseEnded = (person) => {
    if (person.ended) throw problem(ENDED, "SignInEnded");
  };

  // One request to their account host.
  async function toHost(person, method, name, input) {
    refuseEnded(person);
    const { oauth } = person;
    let res;
    try {
      res = await oauth.fetchHandler(`/xrpc/${name}${method === "GET" ? `?${new URLSearchParams(input)}` : ""}`, {
        method,
        ...(method !== "GET" && { headers: { "content-type": "application/json" }, body: JSON.stringify(input) }),
      });
      // Refused. Only the library knows if that's for good: then it has deleted
      // the sign-in, and this throws. Otherwise it may just be a bad moment.
      if (res.status === 401) await oauth.getTokenSet(false);
    } catch (error) {
      if (!hasEnded(error)) throw problem(BRIEF, "Unreachable");
      end(person);
      throw problem(ENDED, "SignInEnded");
    }
    if (res.status === 401) throw problem(BRIEF, "Unreachable");
    return answer(res);
  }
  // Their account host's word for who they are, good for one use within a minute.
  const proof = async (person) =>
    (await toHost(person, "GET", "com.atproto.server.getServiceAuth", { aud: config.service, lxm: SIGN_IN_METHOD })).token;
  const openSession = async (person, again) => ask("POST", "/api/session", { token: await proof(person), again });

  function be(person) {
    me = person;
    changed();
  }
  // Ends the sign-in at the account host. A host may say yes without doing it,
  // so this then tries to renew the sign-in: being refused is the proof. False
  // if it wasn't refused, or couldn't be asked.
  async function revoke(oauth) {
    try {
      const { refresh_token, access_token } = await oauth.getTokenSet(false);
      await oauth.server.revoke(refresh_token ?? access_token);
      await oauth.getTokenSet(true);
    } catch (error) {
      // The library has already deleted its copy.
      if (hasEnded(error)) return true;
    }
    await oauth.signOut().catch(() => {});
    return false;
  }

  // Coming back from the account host.
  async function arrive() {
    let back;
    try {
      const { session: oauth, state } = await client.initCallback();
      back = state;
      try {
        const { scope } = await oauth.getTokenInfo(false);
        if (grantedNoSpaces(scope)) throw problem(NO_SPACES);
        if (!grantedAll(scope, { did: oauth.did, service: config.service }))
          throw problem("Talk Soon needs all of those permissions to keep your letters, so you're not signed in.");
        const { did, handle } = await openSession({ oauth });
        me = { did, name: handle ?? did, id: crypto.randomUUID(), client: config.clientId, oauth };
      } catch (error) {
        await revoke(oauth);
        throw error;
      }
      // Someone else may have signed in from another tab meanwhile. Don't leave
      // their sign-in behind in this browser.
      const other = remembered()?.did;
      if (other && other !== me.did) client.revoke(other).catch(() => {});
      remember(me);
      tabs.postMessage("in");
      return "";
    } catch (error) {
      back ??= error.state;
      if (error.params?.get("error") === "access_denied") return "You didn't give Talk Soon permission, so you're not signed in.";
      if (error.params?.get("error") === "invalid_scope") return NO_SPACES;
      return error.params ? "Signing in didn't finish. Try again." : error.message;
    } finally {
      // Only ever one of our own pages.
      history.replaceState(null, "", /^#\/[\w/-]*$/.test(back ?? "") ? back : "#/letters");
    }
  }
  // Still signed in from last time? This can take a while, and someone may sign
  // in or out in another tab meanwhile. So it only counts if it's still about
  // whoever this browser remembers. Undefined if newer news has taken over.
  async function restore() {
    const mine = news;
    const ended = () => {
      remember(null);
      return "Your sign-in has ended. Sign in again.";
    };
    for (;;) {
      const who = remembered();
      if (!who) return "";
      // To their account host we were another app then, so it won't renew this one.
      // Hosts refuse in different ways, and some look like a bad moment. Don't ask.
      if (who.client !== config.clientId) return ended();
      let oauth, error;
      try {
        oauth = await client.restore(who.did, false);
      } catch (problem) {
        error = problem;
      }
      if (mine !== news) return;
      if (remembered()?.id !== who.id) continue;
      if (oauth) {
        me = { ...who, oauth };
        return "";
      }
      if (!hasEnded(error)) return "We couldn't reach your account host. Reload to try again.";
      return ended();
    }
  }
  // The page isn't showing anything yet, so news only means looking again.
  async function start() {
    const failed = client.readCallbackParams() ? await arrive() : "";
    if (me) return "";
    let found;
    do found = await restore(); while (found === undefined);
    // Their sign-in didn't work, but someone is signed in from another tab.
    if (failed && me) return `That sign-in didn't finish. You're signed in as ${me.name}.`;
    return failed && !remembered() ? failed : found;
  }

  tabs.onmessage = ({ data }) => {
    if (!data.ended) news++;
  };
  let note = await start();
  // Someone signed in or out in another tab. One browser is one person.
  tabs.onmessage = async ({ data }) => {
    if (data.ended) return me?.id === data.ended && end(me, false);
    const mine = ++news;
    note = "";
    // The same person again: the letter they're writing here carries over once
    // the new sign-in is ready. Anyone else: clear the page straight away.
    if (data === "in" && me && remembered()?.did === me.did) me.ended = true;
    else be(null);
    if (data === "in") {
      const found = await restore();
      if (mine !== news) return;
      // The new sign-in didn't work, and the old one is over. Nobody is signed
      // in here now. Only a letter they're writing stays.
      if (me?.ended) {
        if (keepWriting()) return;
        me = null;
      }
      note = found;
    }
    changed(note);
    await render();
  };

  return {
    note,
    now: Date.now,
    // For Settings: what our server keeps because of this kind of sign-in.
    kept: [
      ["A scrambled code for your account", "From when you first sign in until you delete your account. We use it to know you've joined."],
      ["Notes about emails that didn't arrive", "If an email to you bounces, or you mark it as spam, our email service sends us a note with your address and the email's subject. We delete it within a day."],
      ["A record that you're signed in", "It works for up to 12 hours, and we delete it within about a day after that. It has your account ID. Signing out in that browser deletes it straight away."],
      ["A scrambled copy of each one-time sign-in code", "About a day, so nobody can use a code twice."],
      ["Our recovery copies", "Up to 30 days. They can have things we've since deleted, in case we have to restore our data."],
    ],
    refresh: async () => {},
    clockNote: () => "",
    // Whoever is signed in now, or nobody (no `did`), and calls that only ever
    // go out as them.
    connect() {
      const person = me;
      const did = person?.did ?? null;
      const alive = () => person && refuseEnded(person);
      const { check, call } = tieTo(() => me === person);
      let deleted = false; // Don't quietly start again after deleting everything.
      const send = async (method, path, input) => {
        alive();
        const headers = did && {
          "x-person": did,
          ...(needsProof(method, path, input) && { "x-sign-in-proof": await proof(person) }),
        };
        // Again, in case anything changed while asking for the proof.
        check();
        alive();
        return ask(method, path, input, headers);
      };
      return {
        did,
        name: person?.name,
        check,
        // False once they've signed out in any tab, even before this one hears.
        mayKeep: () => !!person && me === person && !person.ended && remembered()?.id === person.id,
        api: call(async (method, path, input) => {
          try {
            const value = await send(method, path, input);
            deleted ||= method === "DELETE" && path === "/api/me";
            return value;
          } catch (error) {
            // Our own session is shorter than their sign-in. Open another, once.
            if (error.status !== 401 || !did || deleted) throw error;
            check();
            try {
              await openSession(person, true);
            } catch (refused) {
              // The account was deleted somewhere else, so this page can't go on.
              if (refused.code === "SignInEnded") {
                end(person);
                await revoke(person.oauth);
              }
              throw refused;
            }
            check();
            return send(method, path, input);
          }
        }),
        host: call((method, name, input) => toHost(person, method, name, input)),
      };
    },
    // They've left the letter they were writing when their sign-in ended.
    drop: () => be(null),
    // Everything of theirs goes from this browser first, before any waiting.
    // Then our server and their account host. Gives what went wrong, if anything.
    async signOut() {
      const { oauth } = me;
      remember(null);
      be(null);
      tabs.postMessage("out");
      const [ours, theirs] = await Promise.all([
        ask("DELETE", "/api/session").then(() => true, () => false),
        revoke(oauth),
      ]);
      if (!ours) return "We couldn't reach our server to finish, but it will end by itself within 12 hours.";
      if (!theirs) return "That's only in this browser: your account host didn't confirm it. You can check in your account's settings there.";
      return "";
    },
    signInForm() {
      const handle = el("input", { type: "text", id: "who", autocomplete: "username", autocapitalize: "none", spellcheck: "false", placeholder: "you.bsky.social", required: true });
      return {
        fields: [
          el("label", { for: "who" }, "Your handle"), handle,
          el("p", { class: "soft" }, "Your account host will ask for your password. We never see it."),
        ],
        // Leaves this page, and comes back to the same address.
        async submit() {
          if (!handle.value.trim()) throw new Error("Type your handle first.");
          const { did } = await ask("POST", "/api/sign-in", { who: handle.value });
          try {
            await client.signIn(did, { state: location.hash });
          } catch (error) {
            if (error.message === "User navigated back") throw new Error("Signing in didn't finish. Try again.");
            // Only this answer is about what we asked for. Anything else may
            // just be a bad moment.
            if (error.error === "invalid_scope") throw new Error(NO_SPACES);
            throw new Error("We couldn't start signing you in with your account host. Nothing was saved or sent. Try again in a moment.");
          }
        },
      };
    },
  };
}
