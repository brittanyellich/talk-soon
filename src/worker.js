// What's only on Cloudflare: two Durable Objects, each with its own database,
// and the Worker in front of them. The rest is in office.js and ledger.js.
import { DurableObject } from "cloudflare:workers";
import files from "site:files";
import { readEvents } from "./bounces.js";
import { cloudflareDatabase } from "./cloudflare-database.js";
import { createFront } from "./front.js";
import { createIdentity } from "./identity.js";
import { createLedger } from "./ledger.js";
import { createLimits } from "./limits.js";
import { createOffice } from "./office.js";
import { createSiteHealth } from "./site-health.js";

// Asked for each time: one that has failed can't be used again.
const officeOf = (env) => env.OFFICE.getByName("office");
const ledgerOf = (env) => env.LEDGER.getByName("ledger");

// The main database, and everything that reads or changes it.
export class Office extends DurableObject {
  #office;
  constructor(ctx, env) {
    super(ctx, env);
    // Nothing else reaches it until this is done.
    ctx.blockConcurrencyWhile(async () => {
      this.#office = await createOffice({
        env, db: cloudflareDatabase(ctx.storage), now: Date.now,
        ledger: { meet: (...input) => ledgerOf(env).meet(...input), ask: (...input) => ledgerOf(env).ask(...input) },
        mail: env.EMAIL,
        identity: createIdentity({}),
        alarms: { get: () => ctx.storage.getAlarm(), set: (at) => ctx.storage.setAlarm(at) },
        limits: createLimits({ counters: env }),
        read: async (file) => {
          if (!Object.hasOwn(files, file)) throw new Error("Missing file");
          return Uint8Array.fromBase64(files[file]);
        },
      });
    });
  }
  fetch(request) {
    return this.#office.answer(request);
  }
  alarm() {
    return this.#office.alarm();
  }
  daily() {
    return this.#office.daily();
  }
  emailEvent(event) {
    return this.#office.emailEvent(event);
  }
  health() {
    return this.#office.health();
  }
}

// The second database, kept apart so restoring the first can't change it. An
// office can only meet it, and then ask it things.
export class Ledger extends DurableObject {
  #ledger;
  constructor(ctx, env) {
    super(ctx, env);
    this.#ledger = createLedger({
      db: cloudflareDatabase(ctx.storage), now: Date.now,
      key: env.LEDGER_KEY, oldKey: env.LEDGER_KEY_OLD, forceOff: () => env.FORCE_OFF,
      reopenWith: () => env.REOPEN_WITH_OFFICE,
    });
  }
  // Cloudflare logs what's thrown, and the error could hold what was asked.
  #quietly(work) {
    try {
      return work(this.#ledger);
    } catch (error) {
      console.error(`ledger failed: ${error?.name}`);
      throw new Error("The ledger couldn't answer.");
    }
  }
  meet(office, about) {
    return this.#quietly((ledger) => ledger.meet(office, about));
  }
  ask(office, name, input) {
    return this.#quietly((ledger) => ledger.ask(office, name, input));
  }
}

let front;
export default {
  fetch(request, env) {
    const { host } = new URL(env.ORIGIN);
    front ??= createFront({
      limits: createLimits({ counters: env }),
      app: createSiteHealth({ host, health: () => officeOf(env).health(), office: (request) => officeOf(env).fetch(request) }),
    });
    return front(request);
  },
  async scheduled(_, env) {
    try {
      await officeOf(env).daily();
    } catch (error) {
      console.error(`daily job failed: ${error?.name}`);
    }
  },
  // Says how our emails went. Connected in the dashboard.
  async queue({ messages }, env) {
    await readEvents(messages, (event) => officeOf(env).emailEvent(event));
  },
};
