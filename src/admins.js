// Reads ADMIN_DIDS: a comma-separated list of DIDs. Not handles, because a
// handle can move to someone else. Blank means there are no admins. Other lists
// of DIDs are read the same way: `name` is for the error.
export function readAdmins(value = "", name = "ADMIN_DIDS") {
  if (!value.trim()) return new Set();
  const list = value.split(",").map((entry) => entry.trim());
  for (const did of list)
    if (
      (did.startsWith("did:plc:") && !/^did:plc:[a-z2-7]{24}$/.test(did)) ||
      !/^did:[a-z]+:[A-Za-z0-9._:%-]*[A-Za-z0-9._-]$/.test(did)
    )
      throw new Error(`${name} has an entry that isn't a DID.`);
  return new Set(list);
}
