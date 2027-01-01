import { createLedger } from "./ledger.js";
import { openDatabase } from "./node-database.js";

// The ledger for running on this computer, where everything is made up. So its
// key can be too.
export function openLocalLedger({ file, now }) {
  const db = openDatabase(file);
  const ledger = createLedger({ db, now, key: "only for made-up data on this computer" });
  // One from before offices had IDs belongs to whoever asks first. Never online.
  const { meet } = ledger;
  ledger.meet = (office, about) => {
    db.run("UPDATE state SET office = ? WHERE office IS NULL", office);
    return meet(office, about);
  };
  return {
    ledger,
    clear: () => db.exec("DELETE FROM entries; DELETE FROM sends; DELETE FROM closed;"),
  };
}
