// Stands in for the parts of Node that read files. Using one skips the test.
const no = () => {
  throw Object.assign(new Error("Needs files"), { nodeOnly: true });
};
export { no as existsSync, no as writeFileSync, no as mkdtempSync, no as readFileSync, no as rmSync, no as tmpdir, no as join };
export class DatabaseSync {
  constructor() {
    no();
  }
}
