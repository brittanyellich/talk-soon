// Stands in for node:test, so the same test files run inside Cloudflare's runtime.
export const tests = [];
export default function test(name, work) {
  tests.push({ name, work });
}
