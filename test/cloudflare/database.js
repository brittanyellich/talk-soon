// Stands in for node-database.js: each new database is this object's own
// storage, emptied. A test that needs a file, or two at once, only runs on Node.
import { cloudflareDatabase } from "../../src/cloudflare-database.js";

let own;
export const use = (value) => (own = value);
export function openDatabase(file, storage = own) {
  if (file) throw Object.assign(new Error("Needs a file"), { nodeOnly: true });
  for (const { name } of storage.sql.exec("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite%'").toArray())
    storage.sql.exec(`DROP TABLE "${name}"`);
  return cloudflareDatabase(storage);
}
