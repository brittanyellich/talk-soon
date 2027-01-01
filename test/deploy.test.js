import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createTerminal, look } from "../scripts/check-token.js";
import { check, createRun, deploy, fingerprint, makeKeys, redact, settingsFor } from "../scripts/deploy.js";
import { createDmAccount } from "../src/dm-account.js";
import { createLedger } from "../src/ledger.js";
import { openDatabase } from "../src/node-database.js";
import { prepareSchema } from "../src/schema.js";

// Both kinds of deploy, with everything they talk to made up. Nothing here runs
// Wrangler or needs a terminal.
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const DID = "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa";
const TOKEN = "made-up-token-1234";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const EMAILS = "First@example.com, second@example.com";
const COMMIT = "c".repeat(40);
const VERSION = "01234567-89ab-cdef-0123-456789abcdef";
const KEYS = ["LEDGER_KEY", "DM_CLIENT_KEY", "DM_SESSION_KEY", "INVITED_DIDS", "ALLOWED_EMAILS"];
const listOf = (names) => JSON.stringify(names.map((name) => ({ name, type: "secret_text" })));
const HAS_KEYS = listOf(KEYS);
const good = (stdout = "") => ({ code: 0, stdout, stderr: "" });
const bad = (stderr = "It broke") => ({ code: 1, stdout: "", stderr });

// `says` changes what a command answers. `answers` are what the person types.
function setup(t, { says = {}, answers = {}, cloudflare = {}, config = (text) => text, again = false, bindings } = {}) {
  const root = mkdtempSync(join(tmpdir(), "talk-soon-test-"));
  t.after(() => rmSync(root, { recursive: true }));
  const committed = readFileSync(join(ROOT, "wrangler.live.jsonc"), "utf8")
    .replace(/"ADMIN_DIDS": "[^"]*"/, `"ADMIN_DIDS": "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa"`).replace(/"DM_ACCOUNT_DID": "[^"]*"/, `"DM_ACCOUNT_DID": "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb"`);
  writeFileSync(join(root, "wrangler.live.jsonc"), config(committed));
  writeFileSync(join(root, "release-kind"), "normal\n");
  const s = { root, ran: [], looked: [], shown: [], questions: [] };
  const replies = {
    commit: good(`${COMMIT}\n`), status: good(), build: good(), dry: good(), list: good(again ? HAS_KEYS : "[]"),
    upload: good(`Uploaded talk-soon\nCurrent Version ID: ${VERSION}\n`), ...says,
  };
  const typed = { token: TOKEN, account: ACCOUNT, did: DID, emails: EMAILS, yes: "yes", ...answers };
  s.run = async (command, args, { input, settings }) => {
    const name = command === "git" ? { "rev-parse": "commit", status: "status" }[args[0]]
      : args[0] === "scripts/build-site.js" ? "build" : args.includes("list") ? "list" : args.includes("--dry-run") ? "dry" : "upload";
    s.ran.push({ name, command, args, input, settings });
    if (name === "build") {
      mkdirSync(join(root, "dist/public"), { recursive: true });
      writeFileSync(join(root, "dist/worker.js"), "made up");
    }
    return typeof replies[name] === "function" ? replies[name](s) : replies[name];
  };
  const ask = async (question, { hide = false } = {}) => {
    const name = /token/.test(question) ? "token" : /account ID/.test(question) ? "account" : /DID/.test(question) ? "did" : /Email/.test(question) ? "emails" : "yes";
    s.questions.push(`${name}${hide ? " hidden" : ""}`);
    return typeof typed[name] === "function" ? typed[name](s) : typed[name];
  };
  const shared = { root, run: s.run, log: (text) => s.shown.push(text), settings: settingsFor("/made-up-home", "/made-up-path") };
  const get = async (path, token) => {
    s.looked.push([path, token]);
    const answer = cloudflare[path.split("/").filter((part) => part !== "talk-soon").at(-1)] ?? [200];
    if (answer instanceof Error) throw answer;
    return { status: answer[0], codes: answer.slice(1), ...(bindings && path.endsWith("/settings") && { bindings }) };
  };
  s.check = () => check(shared);
  s.deploy = () => deploy({ ...shared, ask, get, again, newKeys: async () => (s.keys = await makeKeys()) });
  s.names = () => s.ran.map(({ name }) => name);
  s.upload = () => s.ran.find(({ name }) => name === "upload");
  return s;
}
const ALL = ["commit", "status", "build", "dry", "list", "commit", "status", "upload"];
const secretsIn = (keys) => [TOKEN, keys.LEDGER_KEY, keys.DM_SESSION_KEY, keys.DM_CLIENT_KEY, JSON.parse(keys.DM_CLIENT_KEY).d, "first@example.com", "second@example.com"];
// Stops before the upload, and says so.
async function refuses(t, options, pattern) {
  const s = setup(t, options);
  const error = await s.deploy().then(() => assert.fail("it went on"), (error) => error);
  assert.match(error.message, pattern);
  assert.match(error.message, /Nothing was uploaded\.$/);
  assert.equal(s.upload(), undefined);
  return { ...s, text: [...s.shown, error.message].join("\n"), after: s.names() };
}

test("--check does every check and stops there", async (t) => {
  const s = setup(t);
  const { commit, build } = await s.check();
  assert.deepEqual(s.names(), ["commit", "status", "build", "dry"]);
  assert.deepEqual(s.shown, ["Settings: OK", `Commit: ${COMMIT}`, `Build fingerprint: ${build}`, "Dry run: OK"]);
  assert.equal(commit, COMMIT);
  assert.ok(!s.ran.some(({ settings }) => settings.CLOUDFLARE_API_TOKEN), "no token");
});

test("the first check that fails stops everything after it", async (t) => {
  for (const [says, pattern, last] of [
    [{ commit: bad() }, /isn't a download/, 1],
    [{ status: good("?? extra.js\n") }, /aren't the approved ones/, 2],
    [{ status: bad() }, /couldn't check/, 2],
    [{ build: bad() }, /build didn't work.*It broke/s, 3],
    [{ dry: bad() }, /dry run didn't work.*It broke/s, 4],
  ]) {
    const { after, questions } = await refuses(t, { says }, pattern);
    assert.deepEqual([after, questions], [ALL.slice(0, last), []]);
    await assert.rejects(setup(t, { says }).check(), pattern);
  }
  const unfilled = (text) => text.replace("did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", "<later>");
  assert.deepEqual((await refuses(t, { config: unfilled }, /ADMIN_DIDS is still a placeholder/)).after, []);
});

test("with real git, an extra or changed file stops it, and an ignored one doesn't", async (t) => {
  const s = setup(t);
  const home = mkdtempSync(join(tmpdir(), "talk-soon-test-home-"));
  t.after(() => rmSync(home, { recursive: true }));
  const settings = { ...settingsFor(home, process.env.PATH), GIT_CONFIG_NOSYSTEM: "1" };
  const real = createRun({ root: s.root });
  const git = async (...args) => assert.equal((await real("git", args, { settings })).code, 0, args[0]);
  const run = (command, args, options) => (command === "git" ? real : s.run)(command, args, options);
  const checked = () => check({ root: s.root, run, log: () => {}, settings });
  writeFileSync(join(s.root, ".gitignore"), "dist/\nignored.txt\n");
  await git("init", "--quiet");
  await git("add", "--all");
  await git("-c", "user.name=Made Up", "-c", "user.email=made-up@example.com", "commit", "--quiet", "--message", "Made up");
  writeFileSync(join(s.root, "ignored.txt"), "");
  assert.match((await checked()).commit, /^[0-9a-f]{40}$/);
  writeFileSync(join(s.root, "extra.js"), "");
  await assert.rejects(checked(), /aren't the approved ones/);
  rmSync(join(s.root, "extra.js"));
  mkdirSync(join(s.root, "more"));
  writeFileSync(join(s.root, "more/extra.js"), "");
  await assert.rejects(checked(), /aren't the approved ones/);
  rmSync(join(s.root, "more"), { recursive: true });
  await checked();
  writeFileSync(join(s.root, "release-kind"), "normal \n");
  await assert.rejects(checked(), /aren't the approved ones/);
});

test("the fingerprint changes with any file's name or contents, and nothing else", (t) => {
  const make = (files) => {
    const { root } = setup(t);
    mkdirSync(join(root, "dist/public"), { recursive: true });
    for (const [name, text] of files) writeFileSync(join(root, "dist", name), text);
    return fingerprint(root);
  };
  const first = make([["worker.js", "a"], ["public/b.js", "b"]]);
  assert.match(first, /^[0-9a-f]{64}$/);
  assert.equal(make([["public/b.js", "b"], ["worker.js", "a"]]), first);
  for (const other of [[["worker.js", "x"], ["public/b.js", "b"]], [["worker.js", "a"], ["public/c.js", "b"]], [["worker.js", "a"]]]) assert.notEqual(make(other), first);
});

test("it uploads the code and all five secrets at once", async (t) => {
  const s = setup(t);
  await s.deploy();
  assert.deepEqual(s.names(), ALL);
  assert.deepEqual(s.questions, ["token hidden", "account", "did", "emails hidden", "yes"]);
  const { args, input, settings } = s.upload();
  assert.deepEqual(args.slice(1), ["deploy", "--config", "wrangler.live.jsonc", "--no-autoconfig", "--secrets-file", "/dev/stdin"]);
  assert.deepEqual(JSON.parse(input), { ...s.keys, INVITED_DIDS: DID, ALLOWED_EMAILS: "first@example.com,second@example.com" });
  assert.deepEqual([settings.CLOUDFLARE_API_TOKEN, settings.CLOUDFLARE_ACCOUNT_ID], [TOKEN, ACCOUNT]);
  assert.match(s.shown.at(-1), new RegExp(`Version ID: ${VERSION}$`));
  const summary = s.shown.find((text) => text.includes("Ready to upload"));
  for (const part of [COMMIT, fingerprint(s.root), DID, /Email addresses: +2$/m]) assert.match(summary, new RegExp(part));
});

test("secrets only go to Wrangler, through the pipe", async (t) => {
  const s = setup(t);
  await s.deploy();
  const secrets = secretsIn(s.keys);
  const has = (value) => secrets.filter((secret) => JSON.stringify(value).toLowerCase().includes(JSON.stringify(secret).slice(1, -1).toLowerCase()));
  assert.deepEqual(has(s.shown), []);
  for (const { name, command, args, input, settings } of s.ran) {
    assert.deepEqual(has([command, args]), [], name);
    // Wrangler only takes the token this way.
    assert.deepEqual(has(settings), ["list", "upload"].includes(name) ? [TOKEN] : [], name);
    assert.equal(input === undefined, name !== "upload", name);
  }
});

test("programs only see the settings they need", () => {
  assert.deepEqual(settingsFor("/home", "/path"), {
    PATH: "/path", HOME: "/home", TMPDIR: "/home", CI: "1", NO_COLOR: "1",
    WRANGLER_SEND_METRICS: "false", WRANGLER_SEND_ERROR_REPORTS: "false", WRANGLER_WRITE_LOGS: "false",
    WRANGLER_LOG: "log", WRANGLER_LOG_SANITIZE: "true", WRANGLER_HIDE_BANNER: "true",
  });
});

test("the keys are in the forms the app reads, and new each time", async () => {
  const [keys, others] = [await makeKeys(), await makeKeys()];
  for (const name of Object.keys(keys)) assert.notEqual(keys[name], others[name]);
  createLedger({ db: openDatabase(), now: Date.now, key: keys.LEDGER_KEY });
  assert.equal(Buffer.from(keys.LEDGER_KEY, "base64url").length, 32);
  const db = openDatabase();
  prepareSchema(db);
  const account = await createDmAccount({
    db, did: DID, origin: "https://talk.example.com", clientKey: keys.DM_CLIENT_KEY, sessionKey: keys.DM_SESSION_KEY,
    identity: {}, isOn: async () => true, fetch: async () => assert.fail("nothing is sent"),
  });
  const [key] = account.metadata().jwks.keys;
  assert.equal(key.kid, JSON.parse(keys.DM_CLIENT_KEY).kid);
  assert.ok(key.kid && !("d" in key));
});

test("it refuses a Worker that isn't empty, or might not be", async (t) => {
  for (const name of ["LEDGER_KEY", "DM_CLIENT_KEY", "INVITED_DIDS", "SOMETHING_ELSE"]) {
    const { after, questions } = await refuses(t, { says: { list: good(JSON.stringify([{ name, type: "secret_text" }])) } }, /already has keys/);
    assert.deepEqual([after, questions], [ALL.slice(0, 5), ["token hidden", "account"]]);
  }
  for (const list of [bad(`Not allowed: ${TOKEN}`), { ...good("[]"), code: 1 }, { ...good("[]"), code: null }, ...["", "no", "{}", "null", "[{}]", "[null]", `{"success":false}`].map(good)]) {
    const { text } = await refuses(t, { says: { list } }, /didn't say which keys talk-soon has/);
    assert.ok(!text.includes(TOKEN));
  }
});

test("the token and the account ID have to look right", async (t) => {
  for (const token of ["", "two words", "made-up…"]) assert.ok(!(await refuses(t, { answers: { token } }, /token is empty, or/)).after.includes("list"));
  for (const account of ["", "short", ACCOUNT.toUpperCase(), `${ACCOUNT}0`]) assert.ok(!(await refuses(t, { answers: { account } }, /32 characters/)).after.includes("list"));
});

test("exactly one DID can sign in", async (t) => {
  for (const did of ["", `${DID},did:plc:dddddddddddddddddddddddd`, `${DID},${DID}`, `${DID},`, `${DID} ${DID}`, "morgan.example.com", "did:plc:short", "*"])
    await refuses(t, { answers: { did } }, /exactly one DID/);
  await refuses(t, { answers: { did: "did:plc:dddddddddddddddddddddddd" } }, /isn't the admin's DID/);
});

test("one mistake in the addresses stops it, without showing any of them", async (t) => {
  for (const emails of ["", " ", ",", "good@example.com,", "good@example.com,bad@example..com", "bad@example.com.,good@example.com", "good@example.com other@example.com", "good@example.com;other@example.com", "good@example.com,*"]) {
    const { text, keys } = await refuses(t, { answers: { emails } }, /addresses isn't right/);
    assert.ok(!/good|bad|other@/.test(text), text);
    assert.equal(keys, undefined, "no keys yet");
  }
  const { text } = await refuses(t, { answers: { emails: "twice@example.com, TWICE@example.com" } }, /there twice/);
  assert.ok(!/twice@/i.test(text));
});

test("anything but yes uploads nothing", async (t) => {
  for (const yes of ["no", "", "y", "yes please"]) await refuses(t, { answers: { yes } }, /chose to stop/);
  const s = setup(t, { answers: { yes: "YES" } });
  await s.deploy();
  assert.ok(s.upload());
});

test("if the upload doesn't finish, it says so, and hides what Wrangler repeats", async (t) => {
  const everything = (s) => secretsIn(s.keys).flatMap((secret) => [secret, secret.toUpperCase(), JSON.stringify(secret), encodeURIComponent(secret)]).join("\n");
  for (const upload of [
    (s) => bad(`A long warning\n\x1b[31m✘ \x1b[0m[ERROR] No: ${everything(s)}`),
    (s) => { throw new Error(everything(s)); },
    good("Uploaded, but it doesn't say which version"),
    { ...good(`Current Version ID: ${VERSION}`), code: 1 },
    good(`Current Version ID: null`),
  ]) {
    const s = setup(t, { says: { upload } });
    const error = await s.deploy().then(() => assert.fail("it went on"), (error) => error);
    assert.match(error.message, /may be partly uploaded\. Don't run this again/);
    assert.doesNotMatch(error.message, /Nothing was uploaded|A long warning|\x1b/);
    const text = [...s.shown, error.message].join("\n").toLowerCase();
    for (const secret of secretsIn(s.keys)) assert.ok(!text.includes(secret.toLowerCase()));
    assert.equal(s.names().filter((name) => name === "upload").length, 1, "only one try");
  }
});

test("--again uploads the code and leaves the keys and lists alone", async (t) => {
  const s = setup(t, { again: true });
  await s.deploy();
  assert.deepEqual(s.names(), ALL);
  assert.deepEqual(s.questions, ["token hidden", "account", "yes"]);
  assert.equal(s.keys, undefined, "no new keys");
  const { args, input, settings } = s.upload();
  assert.deepEqual(args.slice(1), ["deploy", "--config", "wrangler.live.jsonc", "--no-autoconfig"]);
  assert.equal(input, undefined);
  assert.equal(settings.CLOUDFLARE_API_TOKEN, TOKEN);
  const text = s.shown.join("\n");
  for (const part of [COMMIT, fingerprint(s.root), "they stay as they are", "Admin closes, because a deploy removes ADMIN_OPEN_ON"]) assert.ok(text.includes(part), part);
  assert.ok(!/Who can sign in|Email addresses|email addresses/.test(text));
  assert.ok(!text.includes(TOKEN));
  assert.match(s.shown.at(-1), new RegExp(`Version ID: ${VERSION}$`));
});

test("--again says what happens to FORCE_OFF", async (t) => {
  const withPause = setup(t, { again: true, says: { list: good(listOf([...KEYS, "FORCE_OFF"])) } });
  await withPause.deploy();
  assert.match(withPause.shown.join("\n"), /^FORCE_OFF is set\. It stays set\.$/m);
  assert.ok(!withPause.upload().args.some((arg) => /FORCE_OFF|keep/.test(arg)));
  const without = setup(t, { again: true });
  await without.deploy();
  assert.match(without.shown.join("\n"), /^FORCE_OFF isn't set as a secret\. If it's there as plain text, this deploy removes it\.$/m);
});

test("--again needs every key to be there already, and a clear answer", async (t) => {
  const refused = async (list, pattern) => assert.deepEqual((await refuses(t, { again: true, says: { list } }, pattern)).after, ALL.slice(0, 5));
  for (const name of KEYS) await refused(good(listOf(KEYS.filter((other) => other !== name))), new RegExp(`doesn't have ${name}\\.`));
  await refused(good("[]"), /doesn't have LEDGER_KEY, DM_CLIENT_KEY/);
  for (const list of [bad(), { ...good(HAS_KEYS), code: 1 }, ...["", "null", "[{}]"].map(good)]) await refused(list, /didn't say which keys/);
});

test("--again stops and fails like the first one", async (t) => {
  for (const yes of ["no", "", "y"]) await refuses(t, { again: true, answers: { yes } }, /chose to stop/);
  for (const [says, pattern] of [[{ status: good("?? extra.js") }, /approved/], [{ build: bad() }, /build/], [{ dry: bad() }, /dry run/]]) await refuses(t, { again: true, says }, pattern);
  for (const upload of [bad(`[ERROR] No: ${TOKEN}`), good("No version")]) {
    const error = await setup(t, { again: true, says: { upload } }).deploy().then(() => assert.fail("it went on"), (error) => error);
    assert.match(error.message, /didn't finish.*may be partly uploaded\. Don't run this again/s);
    assert.ok(!error.message.includes(TOKEN));
  }
});

test("hiding leaves everything else as it was", () => {
  assert.equal(redact("a.b and axb", ["a.b", ""]), "[hidden] and axb");
  assert.equal(redact("abc ab", ["ab", "abc"]), "[hidden] [hidden]");
});

// A made-up terminal. `type` is what someone types or pastes.
function terminal({ isTTY = true } = {}) {
  const input = Object.assign(new EventEmitter(), { isTTY, raw: false, setRawMode(on) { this.raw = on; }, setEncoding() {}, pause() {} });
  const s = { input, screen: "", type: (text) => input.emit("data", text) };
  s.terminal = createTerminal({ input, output: { write: (text) => { s.screen += text; } } });
  return s;
}

test("the terminal shows an answer, or hides it", async () => {
  const s = terminal();
  assert.equal(s.input.raw, true);
  s.type("pasted too early\r");
  const seen = s.terminal.ask("Name: ");
  s.type("ab\x7f\x1b[Dc ");
  s.type("\r");
  assert.equal(await seen, "ac");
  assert.equal(s.screen, "Name: ab\b \bc \n");
  s.screen = "";
  const hidden = s.terminal.ask("Secret: ", { hide: true });
  s.type("made-uq\x7fp\n");
  assert.equal(await hidden, "made-up");
  assert.equal(s.screen, "Secret: Got it.\n");
  s.terminal.close();
  assert.equal(s.input.raw, false);
});

test("several pasted lines are refused, not cut short", async () => {
  const s = terminal();
  const asked = s.terminal.ask("Secret: ", { hide: true });
  s.type("one@example.com\ntwo@example.com\n");
  await assert.rejects(asked, /more than one line/);
  assert.equal(s.screen, "Secret: \n");
});

test("Control-C stops it at a question or between them, and a closed terminal does too", async () => {
  for (const leave of [(s) => s.type("abc\x03"), (s) => s.type("\x04"), (s) => s.input.emit("end")]) {
    const s = terminal();
    const asked = s.terminal.ask("Secret: ", { hide: true });
    leave(s);
    await assert.rejects(asked, /You stopped it/);
    assert.ok(s.terminal.signal.aborted);
    assert.ok(!s.screen.includes("abc"));
    await assert.rejects(s.terminal.ask("Again: "), /You stopped it/);
  }
  const s = terminal();
  s.type("\x03");
  assert.ok(s.terminal.signal.aborted);
});

test("it needs a person at a terminal", () => {
  assert.throws(() => terminal({ isTTY: false }), /in a Terminal window/);
  const run = (...args) => spawnSync(process.execPath, ["scripts/deploy.js", ...args], { cwd: ROOT, input: "yes\n", encoding: "utf8" });
  for (const args of [[], ["--again"]]) {
    const piped = run(...args);
    assert.equal(piped.status, 1);
    assert.match(piped.stderr, /in a Terminal window.*Nothing was uploaded/s);
  }
  for (const args of [["--chekc"], ["--check", "--check"], ["live"], ["--again", "--check"]]) assert.equal(run(...args).status, 2);
});

test("a program gets its input and only our settings, and can be stopped", async () => {
  const controller = new AbortController();
  const run = createRun({ root: ROOT, signal: controller.signal });
  const script = `let text = ""; process.stdin.on("data", (d) => text += d).on("end", () => { console.log(text, process.env.ONLY, process.env.HOME); console.error("oh"); process.exitCode = 3; })`;
  assert.deepEqual(await run(process.execPath, ["-e", script], { input: "hello", settings: { ONLY: "this" } }), { code: 3, stdout: "hello this undefined\n", stderr: "oh\n" });
  await assert.rejects(run("/no/such/program", [], { settings: {} }), /ENOENT/);
  const long = run(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { settings: {} });
  controller.abort(new Error("You stopped it."));
  await assert.rejects(long, /You stopped it/);
  await assert.rejects(run(process.execPath, ["-e", ""], { settings: {} }), /You stopped it/);
});

test("a token that can't read everything stops it before anything is uploaded", async (t) => {
  const silence = new Error(`no answer for ${TOKEN}`);
  for (const again of [false, true]) {
    for (const [cloudflare, message, ...lines] of [
      [{ settings: [401, 10000], deployments: [401, 10000] }, "refused", "settings: 401, 10000", "deployments: 401, 10000"],
      [{ services: [403] }, "refused", "service: 403"],
      [{ workers: [401] }, "refused", "worker: 401"],
      [{ secrets: [403] }, "refused", "secrets: 403"],
      [{ bindings: [401] }, "refused", "bindings: 401"],
      [{ schedules: [401] }, "refused", "schedules: 401"],
      [{ subdomain: [400, 10000] }, "refused", "subdomain: 400, 10000"],
      [{ deployments: [401, 10007] }, "refused", "deployments: 401, 10007"],
      [{ settings: [500], secrets: [403, 9109] }, "refused", "settings: 500", "secrets: 403, 9109"],
      [{ settings: silence, secrets: [403] }, "refused", "settings: no answer", "secrets: 403"],
      [{ settings: [429] }, "busy", "settings: 429"],
      [{ secrets: [500, 10001], subdomain: [429] }, "busy", "secrets: 500, 10001", "subdomain: 429"],
      [{ deployments: [500, 10090] }, "busy", "deployments: 500, 10090"],
      [{ settings: silence, secrets: [500] }, "busy", "settings: no answer", "secrets: 500"],
      [{ settings: [500], secrets: [404] }, "unexpected", "settings: 500", "secrets: 404"],
      [{ settings: [404, 10007] }, "unexpected", "settings: 404, 10007"],
      [{ deployments: [404] }, "unexpected", "deployments: 404"],
      [{ subdomain: [204] }, "unexpected", "subdomain: 204"],
      [{ deployments: silence }, "silent", "deployments: no answer"],
      [{ verify: silence }, "silent", "token: no answer"],
      [{ verify: [401, 1000] }, "unknown", "token: 401, 1000"],
      [{ verify: [403, 10000] }, "unknown", "token: 403, 10000"],
      [{ verify: [404] }, "unknown", "token: 404"],
      [{ verify: [429] }, "busy", "token: 429"],
      [{ verify: [503] }, "busy", "token: 503"],
    ]) {
      const { after, text, looked, questions } = await refuses(t, { cloudflare, again }, {
        refused: /^Cloudflare refused the token\. It's a real token/, busy: /^Cloudflare is busy.*isn't about the token/, silent: /^Cloudflare didn't answer/,
        unknown: /^Cloudflare doesn't know this token.*mistyped/, unexpected: /^Cloudflare gave an answer we didn't expect/,
      }[message]);
      assert.deepEqual([after, questions], [["commit", "status", "build", "dry"], ["token hidden", "account"]]);
      assert.deepEqual(text.split("\n").filter((line) => /^[a-z]+: /.test(line) && !line.endsWith(": 200")), lines);
      assert.ok(!text.includes(TOKEN) && !text.includes("can read talk-soon: OK"));
      assert.equal(looked.length, cloudflare.verify ? 1 : 9);
      assert.ok(looked.every(([path, token]) => path.startsWith(`/accounts/${ACCOUNT}/`) && token === TOKEN));
    }
    // A Worker that was never deployed isn't a problem.
    for (const code of [10007, 10090]) {
      const s = setup(t, { cloudflare: { deployments: [404, code] }, again });
      await s.deploy();
      assert.ok(s.upload());
    }
  }
});

test("what's uploaded is what was checked, even if something changes during the questions", async (t) => {
  const write = (file, text) => (s) => writeFileSync(join(s.root, file), text);
  const settings = (s) => writeFileSync(join(s.root, "wrangler.live.jsonc"), readFileSync(join(s.root, "wrangler.live.jsonc"), "utf8").replace('"workers_dev": false', '"workers_dev": true'));
  // The second time it's asked, unlike the first.
  const later = (first, second) => (s) => (s.ran.filter(({ name }) => name === s.ran.at(-1).name).length > 1 ? second : first);
  const isChanged = /^Something in this folder changed after it was checked\. Don't try again yet\. Delete the token, keep this folder, and find out what changed first\.\n\nNothing was uploaded\.$/;
  for (const again of [false, true]) {
    const makesKeys = [];
    for (const change of [write("dist/worker.js", "rebuilt"), write("dist/extra.js", "x"), (s) => rmSync(join(s.root, "dist/worker.js")), settings, write("wrangler.jsonc", "{}"), write("release-kind", "restore\n")]) {
      const list = good(again ? HAS_KEYS : "[]");
      const early = await refuses(t, { again, says: { list: (s) => { change(s); return list; } } }, isChanged);
      const late = await refuses(t, { again, answers: { yes: (s) => { change(s); return "yes"; } } }, isChanged);
      makesKeys.push(early.keys, late.keys);
    }
    for (const says of [
      { commit: later(good(`${COMMIT}\n`), good(`${"d".repeat(40)}\n`)) }, { commit: later(good(`${COMMIT}\n`), bad()) },
      { status: later(good(), good("?? extra.js\n")) }, { status: later(good(), bad()) },
    ]) makesKeys.push((await refuses(t, { again, says }, isChanged)).keys);
    assert.ok(makesKeys.every((keys) => keys === undefined), "no keys were made");
  }
});

test("--again leaves OPEN_TO_EVERYONE alone, and says if it's set", async (t) => {
  const plain = { name: "ADMIN_OPEN_ON", type: "plain_text" };
  const secret = { name: "OPEN_TO_EVERYONE", type: "secret_text" };
  for (const [isSet, bindings, note] of [
    [true, [plain, secret], /^OPEN_TO_EVERYONE is set\. It stays set\./m],
    [true, undefined, /^OPEN_TO_EVERYONE is set\. It stays set\./m],
    [false, [plain], /^OPEN_TO_EVERYONE isn't set, so only people on the invite list can sign in\.$/m],
    [false, [], /^OPEN_TO_EVERYONE isn't set, so/m],
    [false, undefined, /^OPEN_TO_EVERYONE isn't set as a secret\. We couldn't check if it's there as plain text\./m],
  ]) {
    const s = setup(t, { again: true, bindings, says: { list: good(listOf(isSet ? [...KEYS, "OPEN_TO_EVERYONE"] : KEYS)) } });
    await s.deploy();
    assert.match(s.shown.find((text) => text.includes("Ready to upload")), note);
    assert.equal(s.shown.join("\n").match(/^.*OPEN_TO_EVERYONE/gm).length, 1);
    assert.ok(!s.upload().args.some((arg) => /OPEN|keep/.test(arg)) && s.upload().input === undefined);
  }
});

test("--again stops if OPEN_TO_EVERYONE would be removed", async (t) => {
  for (const type of ["plain_text", "json"]) {
    const { after, questions } = await refuses(t, { again: true, bindings: [{ name: "OPEN_TO_EVERYONE", type }] }, /^OPEN_TO_EVERYONE isn't saved as a Secret.*add it again as a Secret/);
    assert.deepEqual([after, questions], [ALL.slice(0, 5), ["token hidden", "account"]]);
  }
});

test("looking at the settings keeps only names and types, and only if they're clear", async (t) => {
  let result;
  t.mock.method(globalThis, "fetch", async () => Response.json({ success: true, errors: [], result }));
  const settings = () => look("/accounts/a/workers/scripts/talk-soon/settings", TOKEN);
  const list = [{ name: "OPEN_TO_EVERYONE", type: "plain_text", text: "made-up value" }, { name: "LEDGER_KEY", type: "secret_text" }];
  result = { bindings: list, other: "made-up value" };
  assert.deepEqual(await settings(), { status: 200, codes: [], bindings: [{ name: "OPEN_TO_EVERYONE", type: "plain_text" }, { name: "LEDGER_KEY", type: "secret_text" }] });
  assert.deepEqual(await look("/accounts/a/workers/scripts/talk-soon/bindings", TOKEN), { status: 200, codes: [] });
  for (const odd of [undefined, null, {}, [], { bindings: null }, { bindings: { a: 1 } }, { bindings: [null] }, { bindings: [...list, { name: "A" }] }, { bindings: [{ type: "plain_text" }] }, { bindings: "made-up value" }]) {
    result = odd;
    assert.deepEqual(await settings(), { status: 200, codes: [] }, JSON.stringify(odd));
  }
});

test("--again stops if a deploy wouldn't close Admin", async (t) => {
  for (const more of [["ADMIN_OPEN_ON"], ["FORCE_OFF", "ADMIN_OPEN_ON"]]) {
    const { after, text } = await refuses(t, { again: true, says: { list: good(listOf([...KEYS, ...more])) } }, /^ADMIN_OPEN_ON is saved as a secret.*Delete it in Cloudflare/);
    assert.deepEqual(after, ALL.slice(0, 5));
    assert.ok(!text.includes("Admin closes"));
  }
});

test("looking only reads, and doesn't follow a redirect", async (t) => {
  const asked = [];
  let answer = Response.json({ errors: [{ code: 10000, message: "Authentication error" }, null, { code: "x" }] }, { status: 401 });
  t.mock.method(globalThis, "fetch", async (url, options) => { asked.push([url, options]); return answer; });
  assert.deepEqual(await look("/accounts/a/tokens/verify", TOKEN), { status: 401, codes: [10000] });
  const [[url, { method, redirect, headers, signal }]] = asked;
  assert.deepEqual([url, method, redirect, headers], ["https://api.cloudflare.com/client/v4/accounts/a/tokens/verify", undefined, "error", { authorization: `Bearer ${TOKEN}` }]);
  assert.ok(signal instanceof AbortSignal);
  for (const body of ["not JSON", "null", '{"errors":"x"}']) {
    answer = new Response(body, { status: 200 });
    assert.deepEqual(await look("/x", TOKEN), { status: 200, codes: [] });
  }
});

test("checking a token needs a person, and nothing installed", () => {
  const source = readFileSync(join(ROOT, "scripts/check-token.js"), "utf8");
  assert.ok(!/^import /m.test(source) && !/\b(import|require)\(/.test(source) && !/process\.(env|getBuiltinModule)/.test(source));
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(ROOT, "scripts/check-token.js")], { input: `${TOKEN}\n`, encoding: "utf8" });
  assert.deepEqual([status, stdout], [1, ""]);
  assert.match(stderr, /^\nSTOPPED\. Run this in a Terminal window/);
});
