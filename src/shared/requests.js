// A redirect could carry a letter, or proof of who someone is, to an address
// nobody checked. With this, a request that's redirected fails instead.
export const refuseRedirects = (fetch) => (input, init) => fetch(input, { ...init, redirect: "error" });
