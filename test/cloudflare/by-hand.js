// The files in this folder run a real copy of the site, so they only start by
// hand: see the README. `node --test` without file names would start every one of
// them. Import this first.
if (process.env.NODE_TEST_CONTEXT) {
  console.log("Not a test file. It only runs by hand.");
  process.exit(0);
}
