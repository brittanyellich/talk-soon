import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkConfigs, isForMain, parse, readFiles } from "../scripts/check-configs.js";

const SITES = ["practice", "live", "staging"];
const file = (site) => `wrangler.${site}.jsonc`;
const committed = readFiles(fileURLToPath(new URL("..", import.meta.url)));
const now = Date.parse("2027-02-01T12:00:00Z");

// The committed files with made-up IDs filled in, then changed by `edit`.
function problems(edit = () => {}, options = {}) {
  const configs = Object.fromEntries(SITES.map((site) => [site, parse(committed[file(site)])]));
  SITES.forEach((site) => {
    const vars = configs[site].vars;
    for (const key of ["RESTORE_TO", "RESTORE_ID"]) delete vars[key];
    const own = site === "staging" ? "b" : "a";
    Object.assign(vars, {
      ADMIN_DIDS: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa",
      LOGIN_TEAM: "example-team",
      ADMIN_LOGIN: `${own}1`.repeat(32),
    });
    if (site !== "practice") vars.DM_ACCOUNT_DID = "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb";
    if (site !== "live") vars.SITE_LOGIN = `${own}2`.repeat(32);
  });
  const extra = { "release-kind": "normal\n" };
  edit(configs, extra);
  const files = { ...extra };
  for (const site of SITES) if (configs[site]) files[file(site)] = JSON.stringify(configs[site]);
  return checkConfigs(files, { now, ...options });
}
const refuses = (edit, pattern, options) => {
  const found = problems(edit, options);
  assert.ok(found.some((text) => pattern.test(text)), `expected ${pattern}, got ${JSON.stringify(found)}`);
};

test("the committed configs follow the rules", () => {
  assert.deepEqual(checkConfigs(committed, { main: isForMain(process.env) }), []);
});

test("filled-in configs can be deployed", () => {
  for (const deploy of SITES) assert.deepEqual(problems(undefined, { deploy }), []);
});

test("a placeholder stops a deploy of that file only", () => {
  const unfilled = (c) => { c.staging.vars.SITE_LOGIN = "<staging whole-site login ID>"; };
  assert.deepEqual(problems(unfilled), []);
  assert.deepEqual(problems(unfilled, { deploy: "practice" }), []);
  refuses(unfilled, /SITE_LOGIN is still a placeholder/, { deploy: "staging" });
  for (const key of ["ADMIN_DIDS", "DM_ACCOUNT_DID", "LOGIN_TEAM", "ADMIN_LOGIN"])
    refuses((c) => { for (const site of SITES) c[site].vars[key] = "<later>"; }, new RegExp(`${key} is still`), { deploy: "live" });
});

test("IDs have to be in the right form", () => {
  for (const [key, value] of [
    ["ADMIN_DIDS", "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa,did:plc:bbbbbbbbbbbbbbbbbbbbbbbb"], ["ADMIN_DIDS", ""], ["ADMIN_DIDS", "morgan.example.com"], ["ADMIN_DIDS", "did:plc:short"],
    ["DM_ACCOUNT_DID", "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa,did:plc:bbbbbbbbbbbbbbbbbbbbbbbb"],
    ["LOGIN_TEAM", "https://example-team.cloudflareaccess.com"], ["ADMIN_LOGIN", "abc"], ["ADMIN_LOGIN", "x <later>"],
  ])
    refuses((c) => { for (const site of SITES) c[site].vars[key] = value; }, new RegExp(`${key} isn't in the right form`));
  refuses((c) => { delete c.live.vars.ADMIN_DIDS; }, /ADMIN_DIDS is missing/);
});

test("any other difference fails, in each file", () => {
  for (const site of SITES) {
    for (const [edit, pattern] of [
      [(c) => { c.name = "something-else"; }, /"name"/],
      [(c) => { c.workers_dev = true; }, /"workers_dev"/],
      [(c) => { delete c.preview_urls; }, /"preview_urls"/],
      [(c) => { c.compatibility_flags.pop(); }, /"compatibility_flags"/],
      [(c) => { c.assets.run_worker_first = false; }, /"assets"/],
      [(c) => { c.durable_objects.code_update_strategy.mode = "gradual"; }, /"durable_objects"/],
      [(c) => { delete c.exports.Ledger; }, /"exports"/],
      [(c) => { delete c.triggers; }, /"triggers"/],
      [(c) => { c.observability.logs.invocation_logs = true; }, /"observability"/],
      [(c) => { c.observability.redact_query_string = false; }, /"observability"/],
      [(c) => { c.logpush = true; }, /"logpush"/],
      [(c) => { c.secrets.required.pop(); }, /"secrets"/],
      [(c) => { c.compatibility_date = "2026-12-21"; }, /"compatibility_date"/],
      [(c) => { c.compatibility_date = "2027-01-15"; }, /"compatibility_date" isn't the same/],
      [(c) => { c.vars.OPEN_TO_EVERYONE = "yes"; }, /OPEN_TO_EVERYONE/],
      [(c) => { c.vars.ORIGIN = "https://example.com"; }, /ORIGIN/],
      [(c) => { c.vars.SERVICE_DID = "did:web:example.com"; }, /SERVICE_DID/],
      [(c) => { c.vars.SITE = "other"; }, /SITE isn't/],
      [(c) => { c.vars.ADMIN_DIDS = "did:plc:cccccccccccccccccccccccc"; }, /ADMIN_DIDS isn't the same/],
      [(c) => { delete c.vars; }, /"vars" is missing/],
    ])
      refuses((c) => edit(c[site]), pattern);
  }
});

test("settings that aren't on the list fail, even in all three files", () => {
  for (const [key, value] of [
    ["routes", ["talksoon.at/*"]], ["route", "talksoon.at/*"], ["env", { other: {} }],
    ["build", { command: "true" }], ["account_id", "abc"], ["keep_vars", true],
  ])
    refuses((c) => { for (const site of SITES) c[site][key] = value; }, new RegExp(`"${key}" isn't an allowed setting`));
  for (const key of ["FORCE_OFF", "EXTRA"])
    refuses((c) => { for (const site of SITES) c[site].vars[key] = "x"; }, new RegExp(`${key} isn't an allowed plain setting`));
});

test("a plain setting can't have the same name as a key", () => {
  for (const key of ["LEDGER_KEY", "DM_CLIENT_KEY", "DM_SESSION_KEY", "INVITED_DIDS", "ONLY_SEND_TO_EMAIL"])
    refuses((c) => { c.practice.vars[key] = "made-up-value"; }, new RegExp(`${key} is a key`));
  // And the value that was there by mistake isn't repeated.
  assert.ok(!problems((c) => { c.practice.vars.LEDGER_KEY = "made-up-value"; }).join().includes("made-up-value"));
});

test("practice can't send anything", () => {
  const sender = [{ name: "EMAIL", allowed_sender_addresses: ["hello@talksoon.at"] }];
  refuses((c) => { c.practice.send_email = sender; }, /practice.*"send_email" isn't an allowed setting/);
  refuses((c) => { c.practice.vars.DM_ACCOUNT_DID = c.live.vars.DM_ACCOUNT_DID; }, /practice.*DM_ACCOUNT_DID isn't an allowed/);
  refuses((c) => { c.practice.vars.DM_ACCOUNT_DID = "<sending account DID>"; }, /practice.*DM_ACCOUNT_DID isn't an allowed/);
  for (const key of ["DM_CLIENT_KEY", "DM_SESSION_KEY", "ONLY_SEND_TO_EMAIL"])
    refuses((c) => { c.practice.secrets.required.push(key); }, /practice.*"secrets"/);
  assert.deepEqual(parse(committed[file("practice")]).secrets.required, ["LEDGER_KEY", "INVITED_DIDS"]);
});

test("live and staging have one sender and its keys", () => {
  for (const site of ["live", "staging"]) {
    refuses((c) => { delete c[site].send_email; }, new RegExp(`${site}.*"send_email"`));
    refuses((c) => { c[site].send_email[0].allowed_sender_addresses.push("other@talksoon.at"); }, new RegExp(`${site}.*"send_email"`));
    refuses((c) => { delete c[site].vars.DM_ACCOUNT_DID; }, new RegExp(`${site}.*DM_ACCOUNT_DID is missing`));
    for (const key of ["DM_CLIENT_KEY", "DM_SESSION_KEY"])
      refuses((c) => { c[site].secrets.required = c[site].secrets.required.filter((name) => name !== key); }, new RegExp(`${site}.*"secrets"`));
  }
  refuses((c) => { c.staging.vars.DM_ACCOUNT_DID = "did:plc:cccccccccccccccccccccccc"; }, /DM_ACCOUNT_DID isn't the same/);
});

test("only practice and staging have the whole-site login and the one address", () => {
  refuses((c) => { c.live.vars.SITE_LOGIN = "c3".repeat(32); }, /live.*SITE_LOGIN isn't an allowed/);
  refuses((c) => { c.live.secrets.required.push("ONLY_SEND_TO_EMAIL"); }, /live.*"secrets"/);
  refuses((c) => { delete c.practice.vars.SITE_LOGIN; }, /practice.*SITE_LOGIN is missing/);
});

test("login IDs are shared, or different, where they should be", () => {
  refuses((c) => { c.live.vars.ADMIN_LOGIN = "c3".repeat(32); }, /ADMIN_LOGIN isn't the same/);
  refuses((c) => { c.practice.vars.SITE_LOGIN = c.practice.vars.ADMIN_LOGIN; }, /two logins have the same ID/);
  refuses((c) => { c.staging.vars.SITE_LOGIN = c.practice.vars.SITE_LOGIN; }, /SITE_LOGIN has to be different/);
});

test("every limit is there, and each site counts separately", () => {
  refuses((c) => { c.live.ratelimits.pop(); }, /live.*"ratelimits"/);
  refuses((c) => { c.live.ratelimits[0].simple.limit = 11; }, /live.*"ratelimits"/);
  refuses((c) => { c.live.ratelimits = c.practice.ratelimits; }, /live.*"ratelimits"/);
  refuses((c) => { c.practice.ratelimits[1].namespace_id = c.practice.ratelimits[0].namespace_id; }, /practice.*"ratelimits"/);
  const ids = SITES.flatMap((site) => parse(committed[file(site)]).ratelimits.map((limit) => limit.namespace_id));
  assert.equal(new Set(ids).size, 12);
});

test("there are three files, and no default one", () => {
  for (const name of ["wrangler.jsonc", "wrangler.json", "wrangler.toml", "wrangler.other.jsonc"])
    refuses((c, files) => { files[name] = "{}"; }, /only the three known files/);
  refuses((c) => { delete c.staging; }, /staging.*missing/);
  refuses((c, files) => { files["release-kind"] = "normal"; c.live = "not an object"; }, /live/);
});

test("release-kind decides whether restore settings are allowed", () => {
  const restore = (changes = {}, site = "live") => (c, files) => {
    files["release-kind"] = "restore\n";
    Object.assign(c[site].vars, { RESTORE_TO: "2027-01-20T09:00:00Z", RESTORE_ID: "made-up-id-1", ...changes });
  };
  assert.deepEqual(problems(restore()), []);
  assert.deepEqual(problems(restore(), { deploy: "live" }), []);
  refuses(restore(), /main has to stay normal/, { main: true });
  refuses(restore(), /for a different site/, { deploy: "practice" });

  for (const key of ["RESTORE_TO", "RESTORE_ID"])
    refuses((c) => { c.live.vars[key] = "x"; }, /normal release can't have restore settings/);
  refuses((c, files) => { files["release-kind"] = "restore"; }, /exactly one file/);
  refuses((c, files) => { restore()(c, files); restore({}, "practice")(c, files); }, /exactly one file/);
  refuses(restore({ RESTORE_ID: undefined }), /RESTORE_ID/);
  refuses(restore({ RESTORE_ID: "short" }), /RESTORE_ID/);
  refuses(restore({ RESTORE_TO: undefined }), /RESTORE_TO/);
  for (const time of ["yesterday", "2027-01-20", "2027-01-20T09:00:00", "2027-02-30T09:00:00Z"])
    refuses(restore({ RESTORE_TO: time }), /RESTORE_TO has to look like/);
  for (const time of ["2027-02-01T12:00:00Z", "2027-02-02T00:00:00Z", "2027-01-02T11:59:59Z"])
    refuses(restore({ RESTORE_TO: time }), /last 30 days/);
  assert.deepEqual(problems(restore({ RESTORE_TO: "2027-01-02T12:00:00Z" })), []);

  for (const kind of [undefined, "", "Normal", "normal restore"])
    refuses((c, files) => { if (kind === undefined) delete files["release-kind"]; else files["release-kind"] = kind; }, /has to be "normal" or "restore"/);
});

test("CI knows when a change is for main", () => {
  assert.ok(isForMain({ GITHUB_REF: "refs/heads/main" }));
  assert.ok(isForMain({ GITHUB_REF: "refs/pull/1/merge", GITHUB_BASE_REF: "main" }));
  assert.ok(!isForMain({ GITHUB_REF: "refs/heads/restore", GITHUB_BASE_REF: "" }));
  assert.ok(!isForMain({}));
});

test("the command fails closed", () => {
  const run = (...args) => spawnSync(process.execPath, ["scripts/check-configs.js", ...args], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
  }).status;
  assert.equal(run(), 0);
  assert.equal(run("--deploy"), 2);
  assert.equal(run("--deploy=live"), 2);
  assert.equal(run("live"), 2);
  assert.equal(run("--deploy", "other"), 1);
  assert.equal(run("--deploy", "toString"), 1);
});
