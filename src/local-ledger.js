import { createLedger, SWITCHES } from "./ledger.js";
import { openDatabase } from "./node-database.js";

// The ledger for running on this computer, where everything is made up. So its
// key can be too, and sending starts on: it only goes to a pretend outbox.
export function openLocalLedger({ file, now }) {
  const db = openDatabase(file);
  const ledger = createLedger({ db, now, key: "only for made-up data on this computer" });
  for (const name of SWITCHES) ledger.setSwitch(name, true);
  return {
    ledger,
    clear: () => db.exec("DELETE FROM entries; DELETE FROM sends; DELETE FROM closed;"),
  };
}
