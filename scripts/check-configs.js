// The rules for wrangler.live.jsonc and release-kind.
//
//   node scripts/check-configs.js                 what CI checks
//   node scripts/check-configs.js --deploy live   also refuses placeholders
//
// A setting that isn't listed here fails, so changing one means changing both
// the file and this one. Problems name a setting but never show its value.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { readAdmins } from "../src/admins.js";

const DAY = 24 * 60 * 60 * 1000;
const FILE = "wrangler.live.jsonc";
const RESTORE = ["RESTORE_TO", "RESTORE_ID"];

// Our server has to refuse redirects, which needs at least this date.
const OLDEST_DATE = "2026-12-22";

const limit = (name, id, limit) => ({ name, namespace_id: id, simple: { limit, period: 60 } });
const database = { type: "durable-object", storage: "sqlite" };
// Everything except compatibility_date and vars.
const SETTINGS = {
  name: "talk-soon",
  main: "dist/worker.js",
  compatibility_flags: ["global_fetch_strictly_public"],
  workers_dev: false,
  preview_urls: false,
  assets: { directory: "dist/public", binding: "ASSETS", run_worker_first: true, html_handling: "none" },
  durable_objects: {
    bindings: [
      { name: "OFFICE", class_name: "Office" },
      { name: "LEDGER", class_name: "Ledger" },
    ],
    code_update_strategy: { mode: "immediate" },
  },
  exports: { Office: database, Ledger: database },
  triggers: { crons: ["17 9 * * *"] },
  send_email: [{ name: "EMAIL", allowed_sender_addresses: ["hello@talksoon.at"] }],
  ratelimits: [
    limit("SIGN_IN_STARTS", "71930201", 10),
    limit("SIGN_IN_FINISHES", "71930202", 20),
    limit("ACCOUNT_REQUESTS", "71930203", 300),
    limit("ALL_REQUESTS", "71930204", 600),
  ],
  version_metadata: { binding: "VERSION" },
  logpush: false,
  observability: {
    redact_query_string: true,
    logs: { enabled: true, invocation_logs: false, persist: true },
    traces: { enabled: false },
  },
  secrets: { required: ["LEDGER_KEY", "DM_CLIENT_KEY", "DM_SESSION_KEY", "INVITED_DIDS", "ALLOWED_EMAILS"] },
};

const FIXED = {
  ORIGIN: "https://talksoon.at",
  SERVICE_DID: "did:web:talksoon.at",
};
// Set in Cloudflare's dashboard only. A deploy must never set either of them.
const DASHBOARD = ["FORCE_OFF", "ADMIN_OPEN_ON"];

const didCount = (value) => {
  try {
    return readAdmins(value).size;
  } catch {
    return 0;
  }
};
// The settings that start as placeholders, and what a real value looks like.
const IDS = {
  ADMIN_DIDS: (value) => didCount(value) === 1,
  DM_ACCOUNT_DID: (value) => didCount(value) === 1,
};
const isPlaceholder = (value) => /^<[^<>]+>$/.test(value);

// JSON with comments. Strings are matched first, so "https://" isn't a comment.
export const parse = (text) =>
  JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, string) => string ?? " "));

// `files` maps each file name to its text. Returns a list of problems.
export function checkConfigs(files, { deploy, main = false, now = Date.now() } = {}) {
  if (deploy !== undefined && deploy !== "live") return [`There's no site called "${deploy}".`];
  const problems = [];
  const problem = (text) => problems.push(`${FILE}: ${text}`);
  for (const name of Object.keys(files))
    if (/^wrangler\..*(json|jsonc|toml)$/.test(name) && name !== FILE) problems.push(`${name}: only ${FILE} is allowed`);

  let config;
  try {
    config = parse(files[FILE]);
  } catch {
    problem("missing, or not valid JSON");
    return problems;
  }
  const { compatibility_date: date, vars, ...rest } = config ?? {};
  for (const key of new Set([...Object.keys(SETTINGS), ...Object.keys(rest)]))
    if (!Object.hasOwn(SETTINGS, key)) problem(`"${key}" isn't an allowed setting`);
    else if (!isDeepStrictEqual(rest[key], SETTINGS[key])) problem(`"${key}" isn't what the rules expect`);

  if (!/^\d{4}-\d\d-\d\d$/.test(date) || date < OLDEST_DATE)
    problem(`"compatibility_date" has to be ${OLDEST_DATE} or later`);

  if (typeof vars !== "object" || vars === null) {
    problem(`"vars" is missing`);
    return problems;
  }
  for (const [key, value] of Object.entries(FIXED))
    if (vars[key] !== value) problem(`${key} isn't what the rules expect`);
  for (const [key, isReal] of Object.entries(IDS)) {
    const value = vars[key];
    if (typeof value !== "string") problem(`${key} is missing`);
    else if (isPlaceholder(value)) {
      if (deploy) problem(`${key} is still a placeholder`);
    } else if (!isReal(value)) problem(`${key} isn't in the right form`);
  }
  // Deploying a plain setting with the same name as a key deletes the key.
  for (const key of Object.keys(vars))
    if (SETTINGS.secrets.required.includes(key)) problem(`${key} is a key, so it can't be a plain setting`);
    else if (DASHBOARD.includes(key)) problem(`${key} is only set in the dashboard`);
    else if (![FIXED, IDS].some((known) => Object.hasOwn(known, key)) && !RESTORE.includes(key)) problem(`${key} isn't an allowed plain setting`);

  checkRelease(files["release-kind"], vars, { main, now }, problems);
  return problems;
}

function checkRelease(text, vars, { main, now }, problems) {
  const kind = text?.trim();
  if (kind === "normal") {
    if (RESTORE.some((key) => Object.hasOwn(vars, key))) problems.push("release-kind: a normal release can't have restore settings");
    return;
  }
  if (kind !== "restore") {
    problems.push(`release-kind: has to be "normal" or "restore"`);
    return;
  }
  if (main) problems.push("release-kind: main has to stay normal");
  const { RESTORE_TO: to, RESTORE_ID: id } = vars;
  const time = typeof to === "string" ? Date.parse(to) : NaN;
  // Comparing it with its own ISO form refuses dates like February 30.
  if (Number.isNaN(time) || new Date(time).toISOString().replace(".000Z", "Z") !== to)
    problems.push(`${FILE}: RESTORE_TO has to look like 2027-01-31T09:00:00Z`);
  else if (time >= now || time < now - 30 * DAY)
    problems.push(`${FILE}: RESTORE_TO has to be in the last 30 days`);
  if (typeof id !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(id))
    problems.push(`${FILE}: RESTORE_ID has to be 8 to 64 letters, numbers or hyphens`);
}

export function readFiles(folder) {
  const names = readdirSync(folder).filter((name) => name.startsWith("wrangler.") || name === "release-kind");
  return Object.fromEntries(names.map((name) => [name, readFileSync(join(folder, name), "utf8")]));
}

// True for main itself, and for a pull request into it.
export const isForMain = (env) => env.GITHUB_REF === "refs/heads/main" || env.GITHUB_BASE_REF === "main";

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length && !(args.length === 2 && args[0] === "--deploy")) {
    console.error("Usage: node scripts/check-configs.js [--deploy live]");
    process.exit(2);
  }
  const problems = checkConfigs(readFiles(fileURLToPath(new URL("..", import.meta.url))), {
    deploy: args[1],
    main: isForMain(process.env),
  });
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exit(1);
  console.log(args[1] ? `The config is ready to deploy.` : "The config follows the rules.");
}
