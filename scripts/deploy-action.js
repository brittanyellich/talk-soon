// Deploys the live site from .github/workflows/deploy.yml. It's the same as
// `deploy.js --again`, with the answers a person would type. Only for deploys
// after the first one, so it never makes or changes a key.
//
// Nobody is there to compare what's shown with what was approved, so this does.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { stop } from "./check-token.js";
import { createRun, deploy, settingsFor } from "./deploy.js";

// `commit` is what was approved. `build` is the fingerprint the checks got for it.
export async function deployFromAction({ commit, build, token, account, log, ...rest }) {
  if (!/^[0-9a-f]{40}$/.test(commit ?? "")) throw stop("Use the full 40-character commit. Nothing was uploaded.");
  if (!/^[0-9a-f]{64}$/.test(build ?? "")) throw stop("There's no build fingerprint from the checks. Nothing was uploaded.");
  if (!token || !account) throw stop("The Cloudflare token or account ID isn't set in GitHub. Nothing was uploaded.");
  const shown = [];
  const ask = async (question) => {
    if (question.startsWith("Cloudflare token")) return token;
    if (question.startsWith("Cloudflare account ID")) return account;
    if (!question.startsWith("Does this all match?")) throw stop("The deploy asked something this can't answer.");
    const summary = shown.at(-1);
    const says = (name) => new RegExp(`^  ${name}: +(\\S+)$`, "m").exec(summary)?.[1];
    if (says("Commit") !== commit) throw stop("This isn't the approved commit.");
    if (says("Build fingerprint") !== build) throw stop("This build isn't the one that was checked.");
    return "yes";
  };
  await deploy({ ...rest, ask, log: (text) => { shown.push(text); log(text); }, again: true });
}

if (import.meta.main) {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const home = mkdtempSync(join(tmpdir(), "talk-soon-deploy."));
  const { APPROVED_COMMIT: commit, CHECKED_BUILD: build, CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account, PATH } = process.env;
  try {
    await deployFromAction({ commit, build, token, account, root, run: createRun({ root }), log: console.log, settings: settingsFor(home, PATH) });
  } catch (error) {
    console.error(`\nSTOPPED. ${error.expected ? error.message : "Something went wrong."}`);
    process.exitCode = 1;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}
