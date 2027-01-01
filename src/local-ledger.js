import { createLedger, SWITCHES } from "./ledger.js";
import { openDatabase } from "./node-database.js";

// The ledger for running on this computer, where everything is made up. So its
// key can be too, and sending starts on: it only goes to a pretend outbox.
export function openLocalLedger({ file, now }) {
  const db = openDatabase(file);
  const ledger = createLedger({ db, now, key: "only for made-up data on this computer" });
  for (const name of SWITCHES) ledger.setSwitch(name, true);
  // One from before offices had IDs belongs to whoever asks first. Never online.
  const { meet } = ledger;
  ledger.meet = (office) => {
    db.run("UPDATE state SET office = ? WHERE office IS NULL", office);
    return meet(office);
  };
  return {
    ledger,
    clear: () => db.exec("DELETE FROM entries; DELETE FROM sends; DELETE FROM closed;"),
  };
}
