// A redirect could carry a letter, or proof of who someone is, to an address
// nobody checked. With this, a request that's redirected fails instead. Every
// request our server sends goes through here, and a test checks that.
export const refuseRedirects = (fetch = globalThis.fetch) => (input, init) => fetch(input, { ...init, redirect: "error" });
