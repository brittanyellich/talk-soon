// The rules for the three wrangler files and release-kind.
//
//   node scripts/check-configs.js                     what CI checks
//   node scripts/check-configs.js --deploy practice   also refuses placeholders
//
// A setting that isn't listed here fails, so changing one means changing both
// its file and this one. Problems name a setting but never show its value.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { readAdmins } from "../src/admins.js";

const DAY = 24 * 60 * 60 * 1000;
// `locked` sites have a login for the whole site, and email only one address.
// `sends` is whether a site can send emails and DMs at all.
const SITES = {
  practice: { name: "talk-soon-practice", host: "talksoon.at", counts: "719301", locked: true, sends: false },
  live: { name: "talk-soon", host: "talksoon.at", counts: "719302", locked: false, sends: true },
  staging: { name: "talk-soon-staging", host: "staging.talksoon.at", counts: "719303", locked: true, sends: true },
};
const fileFor = (site) => `wrangler.${site}.jsonc`;
const RESTORE = ["RESTORE_TO", "RESTORE_ID"];

// Our server has to refuse redirects, which needs at least this date.
const OLDEST_DATE = "2026-12-22";

// Everything except compatibility_date and vars.
function settings({ name, counts, locked, sends }) {
  const limit = (name, number, limit) => ({ name, namespace_id: counts + number, simple: { limit, period: 60 } });
  const database = { type: "durable-object", storage: "sqlite" };
  return {
    name,
    main: "dist/worker.js",
    compatibility_flags: ["nodejs_compat", "global_fetch_strictly_public"],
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
    ...(sends && { send_email: [{ name: "EMAIL", allowed_sender_addresses: ["hello@talksoon.at"] }] }),
    ratelimits: [
      limit("SIGN_IN_STARTS", "01", 10),
      limit("SIGN_IN_FINISHES", "02", 20),
      limit("ACCOUNT_REQUESTS", "03", 300),
      limit("ALL_REQUESTS", "04", 600),
    ],
    version_metadata: { binding: "VERSION" },
    logpush: false,
    observability: {
      redact_query_string: true,
      logs: { enabled: true, invocation_logs: false, persist: true },
      traces: { enabled: false },
    },
    secrets: {
      required: [
        "LEDGER_KEY",
        ...(sends ? ["DM_CLIENT_KEY", "DM_SESSION_KEY"] : []),
        "INVITED_DIDS",
        ...(sends && locked ? ["ONLY_SEND_TO_EMAIL"] : []),
      ],
    },
  };
}

const fixedVars = (site) => ({
  SITE: site,
  ORIGIN: `https://${SITES[site].host}`,
  SERVICE_DID: `did:web:${SITES[site].host}`,
  OPEN_TO_EVERYONE: "no",
});

const isLoginId = (value) => /^[0-9a-f]{64}$/.test(value);
const didCount = (value) => {
  try {
    return readAdmins(value).size;
  } catch {
    return 0;
  }
};
// The settings that start as placeholders, and what a real value looks like.
const IDS = {
  // Messages from staging go to everyone here, so it can only be one person.
  ADMIN_DIDS: (value) => didCount(value) === 1,
  DM_ACCOUNT_DID: (value) => didCount(value) === 1,
  LOGIN_TEAM: (value) => /^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(value),
  ADMIN_LOGIN: isLoginId,
  SITE_LOGIN: isLoginId,
};
const usesId = (site, key) =>
  key === "SITE_LOGIN" ? SITES[site].locked : key === "DM_ACCOUNT_DID" ? SITES[site].sends : Object.hasOwn(IDS, key);
// Every key any site has. None of them can be a plain setting, even where it isn't used.
const KEYS = new Set(Object.values(SITES).flatMap((site) => settings({ ...site, sends: true }).secrets.required));
const isPlaceholder = (value) => /^<[^<>]+>$/.test(value);

// JSON with comments. Strings are matched first, so "https://" isn't a comment.
export const parse = (text) =>
  JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, (_, string) => string ?? " "));

// `files` maps each file name to its text. Returns a list of problems.
export function checkConfigs(files, { deploy, main = false, now = Date.now() } = {}) {
  if (deploy !== undefined && !Object.hasOwn(SITES, deploy)) return [`There's no site called "${deploy}".`];
  const problems = [];
  const configs = {};

  for (const name of Object.keys(files))
    if (/^wrangler\..*(json|jsonc|toml)$/.test(name) && !Object.keys(SITES).some((site) => fileFor(site) === name))
      problems.push(`${name}: only the three known files are allowed`);

  for (const site of Object.keys(SITES)) {
    const file = fileFor(site);
    const problem = (text) => problems.push(`${file}: ${text}`);
    let config;
    try {
      config = parse(files[file]);
    } catch {
      problem("missing, or not valid JSON");
      continue;
    }
    const { compatibility_date: date, vars, ...rest } = config ?? {};
    const expected = settings(SITES[site]);
    for (const key of new Set([...Object.keys(expected), ...Object.keys(rest)]))
      if (!Object.hasOwn(expected, key)) problem(`"${key}" isn't an allowed setting`);
      else if (!isDeepStrictEqual(rest[key], expected[key])) problem(`"${key}" isn't what the rules expect`);

    if (!/^\d{4}-\d\d-\d\d$/.test(date) || date < OLDEST_DATE)
      problem(`"compatibility_date" has to be ${OLDEST_DATE} or later`);

    if (typeof vars !== "object" || vars === null) {
      problem(`"vars" is missing`);
      continue;
    }
    configs[site] = { date, vars };
    const fixed = fixedVars(site);
    for (const [key, value] of Object.entries(fixed))
      if (vars[key] !== value) problem(`${key} isn't what the rules expect`);
    for (const [key, isReal] of Object.entries(IDS)) {
      if (!usesId(site, key)) continue;
      const value = vars[key];
      if (typeof value !== "string") problem(`${key} is missing`);
      else if (isPlaceholder(value)) {
        if (site === deploy) problem(`${key} is still a placeholder`);
      } else if (!isReal(value)) problem(`${key} isn't in the right form`);
    }
    // Deploying a plain setting with the same name as a key deletes the key.
    for (const key of Object.keys(vars))
      if (KEYS.has(key)) problem(`${key} is a key, so it can't be a plain setting`);
      else if (!Object.hasOwn(fixed, key) && !RESTORE.includes(key) && !usesId(site, key))
        problem(`${key} isn't an allowed plain setting`);
    if (isLoginId(vars.SITE_LOGIN) && vars.SITE_LOGIN === vars.ADMIN_LOGIN)
      problem("the two logins have the same ID");
  }

  compareSites(configs, problems);
  checkRelease(files["release-kind"], configs, { deploy, main, now }, problems);
  return problems;
}

function compareSites(configs, problems) {
  const { practice, live, staging } = configs;
  const same = (a, b, key) => {
    if (configs[a] && configs[b] && usesId(a, key) && usesId(b, key) && configs[a].vars[key] !== configs[b].vars[key])
      problems.push(`${key} isn't the same in every file that shares it`);
  };
  for (const key of ["ADMIN_DIDS", "DM_ACCOUNT_DID", "LOGIN_TEAM"]) {
    same("practice", "live", key);
    same("live", "staging", key);
  }
  // One permanent login for one address.
  same("practice", "live", "ADMIN_LOGIN");
  for (const key of ["ADMIN_LOGIN", "SITE_LOGIN"])
    if (practice && staging && isLoginId(staging.vars[key]) && staging.vars[key] === practice.vars[key])
      problems.push(`${key} has to be different for staging`);
  if (new Set([practice, live, staging].filter(Boolean).map((site) => site.date)).size > 1)
    problems.push(`"compatibility_date" isn't the same in every file`);
}

function checkRelease(text, configs, { deploy, main, now }, problems) {
  const kind = text?.trim();
  const using = Object.keys(configs).filter((site) => RESTORE.some((key) => Object.hasOwn(configs[site].vars, key)));
  if (kind === "normal") {
    if (using.length) problems.push("release-kind: a normal release can't have restore settings");
    return;
  }
  if (kind !== "restore") {
    problems.push(`release-kind: has to be "normal" or "restore"`);
    return;
  }
  if (main) problems.push("release-kind: main has to stay normal");
  if (using.length !== 1) {
    problems.push("release-kind: a restore needs its settings in exactly one file");
    return;
  }
  const [site] = using;
  const { RESTORE_TO: to, RESTORE_ID: id } = configs[site].vars;
  if (deploy && deploy !== site) problems.push("release-kind: this restore is for a different site");
  const time = typeof to === "string" ? Date.parse(to) : NaN;
  // Comparing it with its own ISO form refuses dates like February 30.
  if (Number.isNaN(time) || new Date(time).toISOString().replace(".000Z", "Z") !== to)
    problems.push(`${fileFor(site)}: RESTORE_TO has to look like 2027-01-31T09:00:00Z`);
  else if (time >= now || time < now - 30 * DAY)
    problems.push(`${fileFor(site)}: RESTORE_TO has to be in the last 30 days`);
  if (typeof id !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(id))
    problems.push(`${fileFor(site)}: RESTORE_ID has to be 8 to 64 letters, numbers or hyphens`);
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
    console.error("Usage: node scripts/check-configs.js [--deploy practice|live|staging]");
    process.exit(2);
  }
  const problems = checkConfigs(readFiles(fileURLToPath(new URL("..", import.meta.url))), {
    deploy: args[1],
    main: isForMain(process.env),
  });
  for (const problem of problems) console.error(problem);
  if (problems.length) process.exit(1);
  console.log(args[1] ? `The ${args[1]} config is ready to deploy.` : "The configs follow the rules.");
}
