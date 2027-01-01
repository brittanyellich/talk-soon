// Who messages can go to, for a site that isn't open to everyone yet. Nothing
// else can be reached, whatever people save in their settings.
//
// `people` is the set of DIDs that can sign in, for DMs. `emails` is a setting: a
// comma-separated list of addresses. If it's missing, blank or has anything that
// isn't an address, no email goes out. This never says what's in it.
const NAME = /^[^\s@<>,;".]+(\.[^\s@<>,;".]+)*$/;
const DOMAIN = /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]*[a-z0-9])?$/;
export const isAddress = (text) => {
  const [name, domain, ...rest] = text.split("@");
  return !rest.length && NAME.test(name) && DOMAIN.test(domain ?? "");
};
export const plain = (address) => address.trim().toLowerCase();

export function createRecipients({ people, emails }) {
  if (!(people instanceof Set)) throw new Error("Say who can sign in");
  const list = typeof emails === "string" ? emails.split(",").map(plain) : [];
  const addresses = new Set(list.every(isAddress) ? list : []);
  return (channel, to) => {
    if (typeof to !== "string") return false;
    if (channel === "email") return addresses.has(plain(to));
    return channel === "dm" && people.has(to);
  };
}
