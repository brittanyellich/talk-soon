// Runs the same test files as Node does, inside a Durable Object.
import { DurableObject } from "cloudflare:workers";
import { use } from "./database.js";
import { TestLedger, useLedgers } from "./local-ledger.js";
import { tests } from "./node-test.js";
import "../database.test.js";
import "../dm-account.test.js";
import "../dm-sender.test.js";
import "../ledger.test.js";
import "../reminders.test.js";

export { TestLedger };

export class Tests extends DurableObject {
  async run() {
    use(this.ctx.storage);
    useLedgers(this.env.LEDGERS);
    const results = [];
    for (const { name, work } of tests)
      try {
        await work({ after() {} });
        results.push({ name, pass: true });
      } catch (error) {
        results.push(error?.nodeOnly ? { name, pass: true, skipped: true } : { name, pass: false, detail: `${error?.stack ?? error}`.slice(0, 600) });
      }
    return results;
  }
}

export default { fetch: async (_, env) => Response.json(await env.TESTS.getByName("tests").run()) };
