import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { deployFromAction } from "../scripts/deploy-action.js";
import { fingerprint, settingsFor } from "../scripts/deploy.js";

// Everything it talks to is made up. Nothing here runs Wrangler.
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const WORKFLOW = readFileSync(join(ROOT, ".github/workflows/deploy.yml"), "utf8");
const COMMIT = "c".repeat(40);
const TOKEN = "made-up-token-1234";
const KEYS = ["LEDGER_KEY", "DM_CLIENT_KEY", "DM_SESSION_KEY", "INVITED_DIDS", "ALLOWED_EMAILS"];
const good = (stdout = "") => ({ code: 0, stdout, stderr: "" });

function setup(t, { keys = KEYS, ...input } = {}) {
  const root = mkdtempSync(join(tmpdir(), "talk-soon-test-"));
  t.after(() => rmSync(root, { recursive: true }));
  writeFileSync(join(root, "wrangler.live.jsonc"), readFileSync(join(ROOT, "wrangler.live.jsonc")));
  writeFileSync(join(root, "release-kind"), "normal\n");
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "dist/worker.js"), "made up");
  const s = { ran: [], shown: [] };
  const run = async (command, args, { input, settings }) => {
    const name = command === "git" ? args[0] : args.includes("list") ? "list" : args.includes("--dry-run") ? "dry" : args.includes("deploy") ? "upload" : "build";
    s.ran.push({ name, args, input, settings });
    return { "rev-parse": good(`${COMMIT}\n`), list: good(JSON.stringify(keys.map((name) => ({ name })))),
      upload: good("Current Version ID: 01234567-89ab-cdef-0123-456789abcdef\n") }[name] ?? good();
  };
  s.go = () => deployFromAction({ commit: COMMIT, build: fingerprint(root), token: TOKEN, account: "0".repeat(32), root, run,
    get: async () => ({ status: 200, codes: [] }), log: (text) => s.shown.push(text), settings: settingsFor("/made-up-home", "/made-up-path"), ...input });
  s.uploads = () => s.ran.filter(({ name }) => name === "upload");
  return s;
}

test("it uploads the checked build once, and leaves the keys alone", async (t) => {
  const s = setup(t);
  await s.go();
  assert.equal(s.uploads().length, 1);
  assert.equal(s.uploads()[0].input, undefined);
  assert.ok(!s.uploads()[0].args.includes("--secrets-file"));
  assert.ok(!s.shown.join("\n").includes(TOKEN));
  for (const { name, settings } of s.ran) assert.equal("CLOUDFLARE_API_TOKEN" in settings, ["list", "upload"].includes(name), name);
});

test("anything that isn't what was checked uploads nothing", async (t) => {
  for (const [options, pattern] of [
    [{ commit: "d".repeat(40) }, /isn't the commit that was checked/],
    [{ commit: "main" }, /full 40-character commit/],
    [{ build: "d".repeat(64) }, /isn't the one that was checked/],
    [{ build: "" }, /no build fingerprint/],
    [{ token: "" }, /isn't set in GitHub/],
    [{ account: undefined }, /isn't set in GitHub/],
    [{ keys: [] }, /doesn't have LEDGER_KEY/],
  ]) {
    const s = setup(t, options);
    await assert.rejects(s.go(), (error) => pattern.test(error.message) && /Nothing was uploaded\.$/.test(error.message));
    assert.deepEqual(s.uploads(), []);
  }
});

test("the workflow starts by hand, deploys the newest commit on main, and only its deploy step gets the token", () => {
  assert.match(WORKFLOW, /\non:\n  workflow_dispatch:\n/);
  assert.doesNotMatch(WORKFLOW, /^  (push|pull_request|pull_request_target|schedule|workflow_run|repository_dispatch|workflow_call):/m);
  assert.match(WORKFLOW, /\npermissions:\n  contents: read\n/);
  assert.equal(WORKFLOW.match(/permissions:/g).length, 1);
  const steps = WORKFLOW.split(/\n      - /).filter((step) => step.includes("secrets."));
  assert.equal(steps.length, 1);
  assert.match(steps[0], /run: node scripts\/deploy-action\.js$/);
  // Nobody types anything in, and nothing from GitHub goes straight into a command.
  assert.doesNotMatch(WORKFLOW, /inputs/);
  assert.match(WORKFLOW, /\n  COMMIT: \$\{\{ github\.sha \}\}\n/);
  for (const step of WORKFLOW.split(/\n      - /)) assert.doesNotMatch(step.split("run: ")[1] ?? "", /\$\{\{/);
  assert.equal(WORKFLOW.match(/uses: actions\/checkout@.*\n        with:\n          ref: \$\{\{ github\.sha \}\}\n/g).length, 2);
  for (const [, version] of WORKFLOW.matchAll(/uses: \S+@(\S+)/g)) assert.match(version, /^[0-9a-f]{40}$/);
  assert.equal(WORKFLOW.match(/"\$GITHUB_RUN_ATTEMPT" != "1"/g).length, 2);
  const [checks, deploys] = WORKFLOW.split("\n  deploy:\n");
  for (const rule of ['"$PRIVATE" != "false"', '"$GITHUB_REF" != "refs/heads/main"']) assert.ok(checks.includes(rule), rule);
  assert.doesNotMatch(checks, /secrets\.|environment:/);
  assert.match(deploys, /\n    needs: check\n/);
  assert.match(deploys, /\n    environment:\n      name: production\n/);
  assert.ok(deploys.indexOf('"$newest" != "$COMMIT"') < deploys.indexOf("uses:") && deploys.includes('"$newest" != "$COMMIT"'));
});
