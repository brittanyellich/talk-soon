// Asks the running tests how they went, and prints it.
import "./by-hand.js";

const res = await fetch("http://127.0.0.1:4490/");
if (!res.ok) throw new Error(`The tests answered ${res.status}: ${(await res.text()).slice(0, 1500)}`);
const results = await res.json();
const skipped = results.filter((r) => r.skipped);
const failed = results.filter((r) => !r.pass);
for (const { name } of skipped) console.log("only on Node:", name);
for (const { name, detail } of failed) console.log("FAILED:", name, detail ?? "");
console.log(`${results.length - skipped.length - failed.length} passed, ${failed.length} failed, ${skipped.length} only on Node`);
process.exitCode = failed.length || !results.length ? 1 : 0;
