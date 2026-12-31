import { DatabaseSync } from "node:sqlite";

// The database this app runs on locally: one SQLite file. Anything with these
// same functions can take its place.
export function openDatabase(file = ":memory:") {
  const db = new DatabaseSync(file);
  // Together these leave no copy of a removed email address in the file.
  db.exec("PRAGMA journal_mode = DELETE; PRAGMA secure_delete = ON;");
  addMissingColumns(db);
  return {
    get: (sql, ...values) => db.prepare(sql).get(...values),
    all: (sql, ...values) => db.prepare(sql).all(...values),
    run: (sql, ...values) => {
      db.prepare(sql).run(...values);
    },
    // Several statements at once, without values.
    exec: (sql) => db.exec(sql),
    // Saves everything `work` does, or none of it. `work` can't wait for anything.
    together(work) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = work();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
    close: () => db.close(),
  };
}

// Files made before these columns existed, and before the schema had a number.
function addMissingColumns(db) {
  for (const [table, column, fallback] of [
    ["people", "delivery", 1],
    ["reminders", "test", 0],
    ["deliveries", "test", 0],
  ]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    if (columns.length && !columns.some((c) => c.name === column))
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} INTEGER NOT NULL DEFAULT ${fallback}`);
  }
}
