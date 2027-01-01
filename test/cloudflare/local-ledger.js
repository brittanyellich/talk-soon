// Stands in for local-ledger.js: the ledger is in a Durable Object of its own,
// and every question crosses over to it, as it does online.
import { DurableObject } from "cloudflare:workers";
import { createLedger, SWITCHES } from "../../src/ledger.js";
import { openDatabase } from "./database.js";

let objects;
export const useLedgers = (value) => (objects = value);

// The test's clock comes with each question.
export class TestLedger extends DurableObject {
  open(time) {
    this.time = time;
    this.ledger = createLedger({ db: openDatabase(undefined, this.ctx.storage), now: () => this.time, key: "only for made-up data in these tests" });
    for (const name of SWITCHES) this.ledger.setSwitch(name, true);
  }
  ask(time, name, input) {
    this.time = time;
    return this.ledger[name](...input);
  }
}

export function openLocalLedger({ file, now }) {
  if (file) openDatabase(file);
  const object = objects.getByName("ledger");
  const opened = object.open(now());
  return {
    ledger: new Proxy({}, { get: (_, name) => async (...input) => {
      await opened;
      return object.ask(now(), name, input);
    } }),
  };
}
