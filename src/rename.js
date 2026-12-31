import { PREFIX } from "./shared/names.js";

// Prototype only: carries made-up letters saved under the first placeholder
// name over to the current one. Remove it before launch.
const OLD = "com.example.futureletters";

export function renameSaved(spaces) {
  const swap = (name) =>
    typeof name === "string" && name.startsWith(OLD + ".")
      ? PREFIX + name.slice(OLD.length)
      : name;
  for (const [uri, space] of Object.entries(spaces)) {
    // at:space/<did>/<space type>/<key>
    const next = uri.split("/").map(swap).join("/");
    if (next === uri) continue;
    const records = {};
    for (const [id, value] of Object.entries(space.records)) {
      const [collection, key] = id.split("/");
      records[`${swap(collection)}/${key}`] = { ...value, $type: swap(value.$type) };
    }
    // If the new Space was already started, keep what's in both.
    spaces[next] = spaces[next]
      ? { ...spaces[next], records: { ...records, ...spaces[next].records } }
      : { ...space, records };
    delete spaces[uri];
  }
  return spaces;
}
