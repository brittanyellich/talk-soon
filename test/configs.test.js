import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { checkConfigs, isForMain, parse, readFiles } from "../scripts/check-configs.js";

const FILE = "wrangler.live.jsonc";
const committed = readFiles(fileURLToPath(new URL("..", import.meta.url)));
const now = Date.parse("2027-02-01T12:00:00Z");

// The committed file with made-up IDs filled in, then changed by `edit`.
function problems(edit = () => {}, options = {}) {
  const config = parse(committed[FILE]);
  for (const key of ["RESTORE_TO", "RESTORE_ID"]) delete config.vars[key];
  Object.assign(config.vars, { ADMIN_DIDS: "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa", DM_ACCOUNT_DID: "did:plc:bbbbbbbbbbbbbbbbbbbbbbbb" });
  const files = { "release-kind": "normal\n" };
  edit(config, files);
  return checkConfigs({ [FILE]: JSON.stringify(config), ...files }, { now, ...options });
}
const refuses = (edit, pattern, options) => {
  const found = problems(edit, options);
  assert.ok(found.some((text) => pattern.test(text)), `expected ${pattern}, got ${JSON.stringify(found)}`);
};

test("the committed config follows the rules", () => {
  assert.deepEqual(checkConfigs(committed, { main: isForMain(process.env) }), []);
});

test("it can be deployed once it's filled in, and not before", () => {
  assert.deepEqual(problems(undefined, { deploy: "live" }), []);
  for (const key of ["ADMIN_DIDS", "DM_ACCOUNT_DID"]) {
    const unfilled = (c) => { c.vars[key] = "<later>"; };
    assert.deepEqual(problems(unfilled), []);
    refuses(unfilled, new RegExp(`${key} is still a placeholder`), { deploy: "live" });
  }
});

test("IDs have to be in the right form", () => {
  for (const [key, value] of [
    ["ADMIN_DIDS", "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa,did:plc:bbbbbbbbbbbbbbbbbbbbbbbb"], ["ADMIN_DIDS", ""], ["ADMIN_DIDS", "morgan.example.com"], ["ADMIN_DIDS", "did:plc:short"],
    ["DM_ACCOUNT_DID", "did:plc:aaaaaaaaaaaaaaaaaaaaaaaa,did:plc:bbbbbbbbbbbbbbbbbbbbbbbb"], ["DM_ACCOUNT_DID", "x <later>"],
  ])
    refuses((c) => { c.vars[key] = value; }, new RegExp(`${key} isn't in the right form`));
  for (const key of ["ADMIN_DIDS", "DM_ACCOUNT_DID"]) refuses((c) => { delete c.vars[key]; }, new RegExp(`${key} is missing`));
});

test("any other difference fails", () => {
  for (const [edit, pattern] of [
    [(c) => { c.name = "something-else"; }, /"name"/],
    [(c) => { c.workers_dev = true; }, /"workers_dev"/],
    [(c) => { delete c.preview_urls; }, /"preview_urls"/],
    [(c) => { c.compatibility_flags.pop(); }, /"compatibility_flags"/],
    [(c) => { c.durable_objects.code_update_strategy.mode = "gradual"; }, /"durable_objects"/],
    [(c) => { delete c.exports.Ledger; }, /"exports"/],
    [(c) => { delete c.triggers; }, /"triggers"/],
    [(c) => { delete c.send_email; }, /"send_email"/],
    [(c) => { c.send_email[0].allowed_sender_addresses.push("other@talksoon.at"); }, /"send_email"/],
    [(c) => { c.ratelimits.pop(); }, /"ratelimits"/],
    [(c) => { c.ratelimits[0].simple.limit = 11; }, /"ratelimits"/],
    [(c) => { c.ratelimits[1].namespace_id = c.ratelimits[0].namespace_id; }, /"ratelimits"/],
    [(c) => { c.observability.logs.invocation_logs = true; }, /"observability"/],
    [(c) => { c.observability.redact_query_string = false; }, /"observability"/],
    [(c) => { c.logpush = true; }, /"logpush"/],
    [(c) => { c.secrets.required.pop(); }, /"secrets"/],
    [(c) => { c.compatibility_date = "2026-12-21"; }, /"compatibility_date"/],
    [(c) => { c.vars.ORIGIN = "https://example.com"; }, /ORIGIN/],
    [(c) => { c.vars.SERVICE_DID = "did:web:example.com"; }, /SERVICE_DID/],
    [(c) => { delete c.vars.EMAILS_PER_DAY; }, /EMAILS_PER_DAY/],
    [(c) => { c.vars.EMAILS_PER_DAY = "2000"; }, /EMAILS_PER_DAY/],
    [(c) => { c.vars.EMAILS_PER_DAY = 200; }, /EMAILS_PER_DAY/],
    [(c) => { delete c.vars; }, /"vars" is missing/],
  ])
    refuses(edit, pattern);
});

test("settings that aren't on the list fail", () => {
  for (const [key, value] of [
    ["routes", ["talksoon.at/*"]], ["route", "talksoon.at/*"], ["env", { other: {} }],
    ["build", { command: "true" }], ["account_id", "abc"], ["keep_vars", true], ["assets", { directory: "public" }],
    ["queues", { consumers: [{ queue: "made-up" }] }],
  ])
    refuses((c) => { c[key] = value; }, new RegExp(`"${key}" isn't an allowed setting`));
  for (const key of ["EXTRA", "SITE", "OPEN_TO_EVERYONE", "LOGIN_TEAM", "ADMIN_LOGIN"])
    refuses((c) => { c.vars[key] = "x"; }, new RegExp(`${key} isn't an allowed plain setting`));
});

test("a deploy can't set what's only for the dashboard", () => {
  for (const key of ["FORCE_OFF", "ADMIN_OPEN_ON", "REOPEN_WITH_OFFICE"])
    for (const value of ["", "2027-02-01"]) refuses((c) => { c.vars[key] = value; }, new RegExp(`${key} is only set in the dashboard`));
});

test("a plain setting can't have the same name as a key", () => {
  for (const key of ["LEDGER_KEY", "DM_CLIENT_KEY", "DM_SESSION_KEY", "INVITED_DIDS", "ALLOWED_EMAILS"])
    refuses((c) => { c.vars[key] = "made-up-value"; }, new RegExp(`${key} is a key`));
  // And the value that was there by mistake isn't repeated.
  assert.ok(!problems((c) => { c.vars.LEDGER_KEY = "made-up-value"; }).join().includes("made-up-value"));
});

test("there's one file, and no default one", () => {
  for (const name of ["wrangler.jsonc", "wrangler.json", "wrangler.toml", "wrangler.other.jsonc"])
    refuses((c, files) => { files[name] = "{}"; }, /only wrangler\.live\.jsonc is allowed/);
  for (const text of [undefined, "not an object", "null"]) refuses((c, files) => { files[FILE] = text; }, /wrangler\.live\.jsonc/);
});

test("release-kind decides whether restore settings are allowed", () => {
  const restore = (changes = {}) => (c, files) => {
    files["release-kind"] = "restore\n";
    Object.assign(c.vars, { RESTORE_TO: "2027-01-20T09:00:00Z", RESTORE_ID: "made-up-id-1", ...changes });
  };
  assert.deepEqual(problems(restore()), []);
  assert.deepEqual(problems(restore(), { deploy: "live" }), []);
  refuses(restore(), /main has to stay normal/, { main: true });

  for (const key of ["RESTORE_TO", "RESTORE_ID"])
    refuses((c) => { c.vars[key] = "x"; }, /normal release can't have restore settings/);
  refuses((c, files) => { files["release-kind"] = "restore"; }, /RESTORE_TO/);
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
  assert.equal(run("--deploy", "live"), 0);
  assert.equal(run("--deploy", "other"), 1);
  assert.equal(run("--deploy", "toString"), 1);
});
