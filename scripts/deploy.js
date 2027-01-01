// Deploys the live site. A person runs it.
//
//   node scripts/deploy.js --check   does every check, and uploads nothing
//   node scripts/deploy.js           the first deploy: also makes the keys
//   node scripts/deploy.js --again   every deploy after that: leaves the keys alone
//
// New keys would make everything that's already saved unreadable. So the first
// one refuses a Worker that has any, and --again refuses one that doesn't have
// them all.
//
// The keys, the token and the email addresses are only ever in memory. They're
// never in a file, in a command's arguments or on the screen.
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, stripVTControlCharacters } from "node:util";
import { JoseKey } from "@atproto/jwk-jose";
import { readAdmins } from "../src/admins.js";
import { isAddress, plain } from "../src/recipients.js";
import { checkConfigs, parse, readFiles } from "./check-configs.js";
import { askForToken, createTerminal, lineFor, look, problemWith, stop, tryToken } from "./check-token.js";

const CONFIG = "wrangler.live.jsonc";
// Not its usual launcher, which would keep going if this had to stop it.
const WRANGLER = "node_modules/wrangler/wrangler-dist/cli.js";
// Without --no-autoconfig, Wrangler can change the project to suit itself. We
// don't use --strict: it refuses any Worker that was made in the dashboard, as
// ours was. We check which keys it has instead. And we never use --keep-vars: a
// deploy has to close Admin, and the settings should be what was approved.
const UPLOAD = ["deploy", "--config", CONFIG, "--no-autoconfig"];
const NOTHING = "Nothing was uploaded.";
const UNSURE = `It may be partly uploaded. Don't run this again. Do the "Close up" steps, then ask for help.`;

// All that our commands get to see of this computer's settings.
export const settingsFor = (home, path) => ({
  PATH: path, HOME: home, TMPDIR: home, CI: "1", NO_COLOR: "1",
  WRANGLER_SEND_METRICS: "false", WRANGLER_SEND_ERROR_REPORTS: "false",
  WRANGLER_WRITE_LOGS: "false", // Or it keeps a log file.
  WRANGLER_LOG: "log", WRANGLER_LOG_SANITIZE: "true",
  WRANGLER_HIDE_BANNER: "true", // Also stops it looking for updates.
});

// One fingerprint for everything that was built: the hash of a list of each
// file's hash and name.
export function fingerprint(root) {
  const files = readdirSync(join(root, "dist"), { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile()).map((file) => relative(root, join(file.parentPath, file.name))).sort();
  const sha256 = (data) => createHash("sha256").update(data).digest("hex");
  return sha256(files.map((file) => `${sha256(readFileSync(join(root, file)))}  ${file}\n`).join(""));
}

// In the forms that dm-account.js and ledger.js read.
export async function makeKeys() {
  const key = await JoseKey.generate(["ES256"], randomBytes(8).toString("hex"));
  return {
    LEDGER_KEY: randomBytes(32).toString("base64url"),
    DM_CLIENT_KEY: JSON.stringify(key.privateJwk),
    DM_SESSION_KEY: randomBytes(32).toString("base64url"),
  };
}

// Takes hidden values out of something before it's shown.
export function redact(text, values) {
  const forms = values.filter(Boolean).flatMap((value) => [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)]);
  for (const form of forms.sort((a, b) => b.length - a.length))
    text = text.replace(new RegExp(RegExp.escape(form), "gi"), "[hidden]");
  return text;
}

function readDid(text, admin) {
  let fine = false;
  try {
    fine = !text.includes(",") && readAdmins(text).size === 1;
  } catch {}
  if (!fine) throw stop("That has to be exactly one DID, like did:plc: and then 24 letters and numbers.");
  // The admin has to be able to sign in, and until we open, nobody else can.
  if (text !== admin) throw stop("That isn't the admin's DID in the approved settings.");
  return text;
}

// Never says which address is wrong, because that would show it.
function readEmails(text) {
  const list = text.split(",").map(plain);
  if (!list.every(isAddress)) throw stop("At least one of the email addresses isn't right, or there aren't any. Put a comma between them.");
  if (new Set(list).size !== list.length) throw stop("One of the email addresses is there twice.");
  return list;
}

// `run` starts a program and answers { code, stdout, stderr }. `settings` are
// what it gets to see.
export async function check({ root, run, log, settings }) {
  const must = async (what, command, args) => {
    const result = await run(command, args, { settings });
    if (result.code !== 0) throw stop(`${what}\n\n${stripVTControlCharacters(result.stderr)}`.trim());
    return result.stdout.trim();
  };
  const problems = checkConfigs(readFiles(root), { deploy: "live" });
  if (problems.length) throw stop(`The settings aren't ready:\n${problems.join("\n")}`);
  log("Settings: OK");

  const commit = await must("This folder isn't a download of the code.", "git", ["rev-parse", "HEAD"]);
  if (await must("Git couldn't check this folder.", "git", ["status", "--porcelain"]))
    throw stop("Some files here aren't the approved ones. Start again with a new download.");
  log(`Commit: ${commit}`);

  await must("The build didn't work.", process.execPath, ["scripts/build-site.js"]);
  const build = fingerprint(root);
  log(`Build fingerprint: ${build}`);

  await must("The dry run didn't work.", process.execPath, [WRANGLER, ...UPLOAD, "--dry-run"]);
  log("Dry run: OK");
  return { commit, build };
}

// Answering the questions takes a while, and Wrangler reads the files again. So
// this makes sure they're still the ones that were checked and shown.
async function checkAgain({ root, run, settings, files }, { commit, build }) {
  const git = async (...args) => {
    const { code, stdout } = await run("git", args, { settings });
    return code === 0 ? stdout.trim() : undefined;
  };
  const same = await git("rev-parse", "HEAD") === commit && await git("status", "--porcelain") === ""
    && isDeepStrictEqual(readFiles(root), files) && fingerprint(root) === build;
  if (!same) throw stop("Something in this folder changed after it was checked. Don't try again yet. Delete the token, keep this folder, and find out what changed first.");
}

// What the two kinds of deploy do differently. Each gets the names of the
// secrets that talk-soon has now, and stops if they aren't what it expects.
function expectEmpty(names) {
  if (names.length) throw stop("talk-soon already has keys, so it isn't empty. This command is only for the first deploy. New keys would make what's saved there unreadable.");
  return "talk-soon is empty: OK";
}
function expectKeys(names, required) {
  const missing = required.filter((name) => !names.includes(name));
  if (missing.length) throw stop(`talk-soon doesn't have ${missing.join(", ")}. This command is only for later deploys, when everything is there.`);
  // A deploy would keep it, and Admin would stay open on that day.
  if (names.includes("ADMIN_OPEN_ON")) throw stop("ADMIN_OPEN_ON is saved as a secret, so this deploy wouldn't close Admin. Delete it in Cloudflare, then run this again. It always has to be added as plain text.");
  return `All ${required.length} keys and lists are there: OK`;
}
// A deploy keeps secrets, and removes plain settings that were only made in the
// dashboard.
const pauseNote = (names) => names.includes("FORCE_OFF")
  ? "FORCE_OFF is set. It stays set."
  : "FORCE_OFF isn't set as a secret. If it's there as plain text, this deploy removes it.";
// `bindings` is every setting talk-soon has now, or undefined if we couldn't check.
function openingNote(names, bindings) {
  // Saved like that, this deploy would close the site to most people.
  if (bindings?.some(({ name, type }) => name === "OPEN_TO_EVERYONE" && type !== "secret_text"))
    throw stop("OPEN_TO_EVERYONE isn't saved as a Secret, so this deploy would remove it. Then only people on the invite list could sign in. Delete it in Cloudflare and add it again as a Secret, then run this again.");
  if (names.includes("OPEN_TO_EVERYONE")) return "OPEN_TO_EVERYONE is set. It stays set. Only Admin shows what it says.";
  return bindings
    ? "OPEN_TO_EVERYONE isn't set, so only people on the invite list can sign in."
    : "OPEN_TO_EVERYONE isn't set as a secret. We couldn't check if it's there as plain text. If it is, this deploy removes it, and then only people on the invite list can sign in.";
}

export async function deploy({ root, run, ask, log, settings, get = look, again = false, newKeys = makeKeys }) {
  const hidden = [];
  let uploading = false;
  try {
    const files = readFiles(root);
    const { commit, build } = await check({ root, run, log, settings });
    const { vars, secrets: { required } } = parse(files[CONFIG]);

    log(`\nNow a few questions. What you paste for the token${again ? "" : " and the email addresses"} stays hidden.\n`);
    const { token, account } = await askForToken(ask);
    hidden.push(token);

    // Wrangler reads the secrets from `input`, a pipe, so they never touch the disk.
    const wrangler = (args, input) =>
      run(process.execPath, [WRANGLER, ...args], { input, settings: { ...settings, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } });
    // Only the error itself. Before it, there can be a long list of differences.
    const said = ({ stderr }) => {
      const text = stripVTControlCharacters(stderr);
      return `What Wrangler said, for whoever helps you:\n${redact(text.slice(Math.max(text.search(/^.*\[ERROR\]/m), 0)).trim(), hidden)}`;
    };

    log("Checking the token...");
    const answers = await tryToken(get, token, account);
    const problem = problemWith(answers);
    if (problem) throw stop(`${problem}\n\nFor whoever helps you:\n${answers.map(lineFor).join("\n")}`);
    log("The token can read talk-soon: OK");

    log("Checking which keys talk-soon has...");
    const listed = await wrangler(["secret", "list", "--config", CONFIG, "--format", "json"]);
    let names;
    try {
      names = JSON.parse(listed.stdout).map(({ name }) => name);
    } catch {}
    if (listed.code !== 0 || !names?.every((name) => typeof name === "string"))
      throw stop(`Cloudflare didn't say which keys talk-soon has.\n\n${said(listed)}`);
    log(again ? expectKeys(names, required) : `${expectEmpty(names)}\n`);
    const opening = again && openingNote(names, answers.find(({ name }) => name === "settings")?.bindings);

    let did, emails;
    if (!again) {
      did = readDid(await ask("DID that can sign in: "), vars.ADMIN_DIDS);
      const answer = await ask("Email addresses for tests, with commas between them (hidden): ", { hide: true });
      hidden.push(answer, ...answer.split(",").map(plain));
      emails = readEmails(answer);
    }

    log(`
Ready to upload to talk-soon:
  Commit:              ${commit}
  Build fingerprint:   ${build}
${again ? `  Keys and lists:      they stay as they are

${pauseNote(names)}
${opening}
Admin closes, because a deploy removes ADMIN_OPEN_ON.` : `  Who can sign in:     ${did}
  Email addresses:     ${emails.length}`}
`);
    if ((await ask("Does this all match? Type yes to upload, or no to stop: ")).toLowerCase() !== "yes") throw stop("You chose to stop.");
    await checkAgain({ root, run, settings, files }, { commit, build });

    let args = UPLOAD;
    let input;
    if (!again) {
      const secrets = { ...await newKeys(), INVITED_DIDS: did, ALLOWED_EMAILS: emails.join(",") };
      hidden.push(secrets.LEDGER_KEY, secrets.DM_SESSION_KEY, secrets.DM_CLIENT_KEY, JSON.parse(secrets.DM_CLIENT_KEY).d, secrets.ALLOWED_EMAILS);
      // JSON, because Wrangler changes some characters in the other format.
      args = [...UPLOAD, "--secrets-file", "/dev/stdin"];
      input = JSON.stringify(secrets);
    }
    log("Uploading. This can take a minute...");
    uploading = true;
    const uploaded = await wrangler(args, input);
    const version = /^Current Version ID: +([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/m.exec(uploaded.stdout)?.[1];
    // It can fail after the upload, so this can't say that nothing happened.
    if (uploaded.code !== 0 || !version) throw stop(`The deploy didn't finish.\n\n${said(uploaded)}`);
    log(`\nDone. talk-soon is uploaded.\nVersion ID: ${version}`);
  } catch (error) {
    const what = error.expected ? error.message : `Something went wrong: ${redact(error.message, hidden)}`;
    throw stop(`${what}\n\n${uploading ? UNSURE : NOTHING}`);
  }
}

// Starts a program without a shell. What it says is kept, not shown.
export const createRun = ({ root, signal }) => (command, args, { input, settings }) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const child = spawn(command, args, { cwd: root, env: settings, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
    const said = { stdout: "", stderr: "" };
    for (const name of ["stdout", "stderr"]) child[name].setEncoding("utf8").on("data", (text) => { said[name] += text; });
    const kill = () => child.kill();
    signal?.addEventListener("abort", kill);
    child.on("error", reject);
    child.on("close", (code) => {
      signal?.removeEventListener("abort", kill);
      if (signal?.aborted) reject(signal.reason);
      else resolve({ code, ...said });
    });
    child.stdin?.on("error", () => {}); // It ended without reading. Its code says so.
    child.stdin?.end(input);
  });

if (import.meta.main) {
  const args = process.argv.slice(2);
  const [checking, again] = ["--check", "--again"].map((mode) => args.length === 1 && args[0] === mode);
  if (args.length && !checking && !again) {
    console.error("Usage: node scripts/deploy.js [--check | --again]");
    process.exit(2);
  }
  const root = fileURLToPath(new URL("..", import.meta.url));
  const home = mkdtempSync(join(tmpdir(), "talk-soon-deploy."));
  const settings = settingsFor(home, process.env.PATH);
  const log = (text) => console.log(text);
  let terminal;
  try {
    if (checking) {
      await check({ root, run: createRun({ root }), log, settings });
      log(`\nAll the checks passed. ${NOTHING}`);
    } else {
      terminal = createTerminal({ input: process.stdin, output: process.stdout });
      await deploy({ root, run: createRun({ root, signal: terminal.signal }), ask: terminal.ask, log, settings, again });
    }
  } catch (error) {
    console.error(`\nSTOPPED. ${error.message}${checking || !terminal ? `\n\n${NOTHING}` : ""}`);
    process.exitCode = 1;
  } finally {
    terminal?.close();
    rmSync(home, { recursive: true, force: true });
  }
}
