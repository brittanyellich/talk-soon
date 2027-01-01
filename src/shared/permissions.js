import { ENVELOPE, LETTER, PREFIX, SPACE_KEY, SPACE_TYPE } from "./names.js";

// What the browser asks a person's account host for, and nothing more.
// Our server's own name, which every sign-in token must be made out to.
export const SERVICE = "did:web:talksoon.at#talksoon";
export const SIGN_IN_METHOD = `${PREFIX}.signIn`;
const NEEDS = [
  { type: SPACE_TYPE, skey: SPACE_KEY, collection: ENVELOPE, action: ["read_self", "create", "update", "delete"], manage: ["create"] },
  // No "update": Talk Soon never changes a letter's words.
  { type: SPACE_TYPE, skey: SPACE_KEY, collection: LETTER, action: ["create", "delete"], manage: [] },
];
export const scopeFor = (service) =>
  [
    "atproto",
    ...NEEDS.map(({ type, skey, collection, action, manage }) =>
      `space:${type}?skey=${skey}&collection=${collection}&${[
        ...action.map((a) => `action=${a}`), ...manage.map((m) => `manage=${m}`)].join("&")}`),
    `rpc:${SIGN_IN_METHOD}?aud=${service.replace("#", "%23")}`,
  ].join(" ");

const read = (scope) => {
  const [head, query = ""] = scope.split("?");
  const at = head.indexOf(":");
  return { kind: head.slice(0, at), name: head.slice(at + 1), params: new URLSearchParams(query) };
};
// Whether the host granted everything we asked for. The same permission can be
// written several ways, so this reads each one instead of comparing the text.
export function grantedAll(granted, { did, service }) {
  const all = granted.split(" ").map(read);
  const spaces = all.filter((s) => s.kind === "space" && [null, "self", did].includes(s.params.get("authority")));
  const allows = (space, need, name, value) =>
    space.name === need.type && [need.skey, "*", null].includes(space.params.get("skey")) &&
    space.params.getAll(name).includes(value);
  return NEEDS.every((need) =>
    need.action.every((action) => spaces.some((s) => allows(s, need, "action", action) &&
      (action === "read_self" || s.params.getAll("collection").includes(need.collection)))) &&
    need.manage.every((manage) => spaces.some((s) => allows(s, need, "manage", manage)))) &&
    all.some((s) => s.kind === "rpc" && s.name === SIGN_IN_METHOD && s.params.get("aud") === service);
}

// A host that doesn't know a permission leaves it out and carries on. So if it
// gave nothing at all for Spaces, it most likely doesn't have them.
export const grantedNoSpaces = (granted) => !granted.split(" ").some((scope) => /^space[:?]/.test(scope));

// Changes that need a new proof of sign-in, not just an open session. Turning
// reminders off never does.
export const needsProof = (method, path, input) =>
  (method === "PUT" && path === "/api/email") ||
  (method === "PUT" && path === "/api/delivery" && input?.on !== false) ||
  (method === "DELETE" && path === "/api/me") ||
  (method === "POST" && path.startsWith("/api/admin/dm-account/"));
