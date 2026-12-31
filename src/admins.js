// Reads ADMIN_DIDS: a comma-separated list of DIDs. Not handles, because a
// handle can move to someone else. Blank means there are no admins.
export function readAdmins(value = "") {
  if (!value.trim()) return new Set();
  const list = value.split(",").map((entry) => entry.trim());
  for (const did of list)
    if (!/^did:[a-z]+:[A-Za-z0-9._:%-]*[A-Za-z0-9._-]$/.test(did))
      throw new Error("ADMIN_DIDS has an entry that isn't a DID.");
  return new Set(list);
}
