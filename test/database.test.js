import assert from "node:assert/strict";
import test from "node:test";
import { openDatabase } from "../src/node-database.js";
import { STEPS, prepareSchema } from "../src/schema.js";

const tables = (db) => db.all("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").map((t) => t.name);

test("each schema step runs once, in order", () => {
  const db = openDatabase();
  prepareSchema(db);
  prepareSchema(db);
  assert.equal(db.get("SELECT count(*) AS n FROM schema_steps").n, STEPS.length);
  // These would fail if they ran twice.
  const more = [...STEPS, "CREATE TABLE a (x TEXT)", "ALTER TABLE a ADD COLUMN y TEXT"];
  prepareSchema(db, more);
  prepareSchema(db, more);
  assert.equal(db.get("SELECT max(step) AS n FROM schema_steps").n, STEPS.length + 2);
  // The version before this one still opens it.
  prepareSchema(db);
  assert.ok(tables(db).includes("a"));
});

test("a schema step that fails leaves nothing behind, and can run again", () => {
  const db = openDatabase();
  assert.throws(() => prepareSchema(db, [...STEPS, "CREATE TABLE a (x TEXT); CREATE TABLE a (x TEXT);"]));
  assert.ok(!tables(db).includes("a"));
  prepareSchema(db, [...STEPS, "CREATE TABLE a (x TEXT)"]);
  assert.ok(tables(db).includes("a"));
});

test("changes made together are all saved, or none are", () => {
  const db = openDatabase();
  db.exec("CREATE TABLE a (x INTEGER PRIMARY KEY)");
  assert.equal(db.together(() => { db.run("INSERT INTO a VALUES (?)", 1); return "done"; }), "done");
  assert.throws(() => db.together(() => { db.run("INSERT INTO a VALUES (?)", 2); throw new Error("stop"); }), /stop/);
  assert.deepEqual(db.all("SELECT x FROM a").map((r) => r.x), [1]);
});
