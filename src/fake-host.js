import { renameSaved } from "./rename.js";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

// Stands in for a person's account host. Answers only the Space calls the app
// makes, for made-up people. `requests` records call names, never content.
export function createFakeHost({ file, people }) {
  const spaces =
    file && existsSync(file)
      ? renameSaved(JSON.parse(readFileSync(file, "utf8")))
      : {};
  const requests = [];
  const save = () => {
    if (!file) return;
    writeFileSync(file + ".tmp", JSON.stringify(spaces), { mode: 0o600 });
    renameSync(file + ".tmp", file);
  };
  const fail = (status, code) => {
    throw Object.assign(new Error(code), { status, code });
  };

  function mine(did, input) {
    const space = spaces[input.space];
    // Same answer for missing and not yours.
    if (!space || space.owner !== did) fail(404, "SpaceNotFound");
    if (input.repo && input.repo !== did) fail(404, "RepoNotFound");
    return space;
  }

  const methods = {
    "com.atproto.space.createSpace"(did, { spaceType, skey, policy }) {
      const uri = `at:space/${did}/${spaceType}/${skey}`;
      if (spaces[uri]) fail(409, "SpaceAlreadyExists");
      spaces[uri] = { owner: did, policy, records: {} };
      save();
      return { space: uri };
    },
    "com.atproto.space.getSpace": (did, input) => ({
      policy: mine(did, input).policy,
    }),
    "com.atproto.space.applyWrites"(did, input) {
      const space = mine(did, input);
      const next = structuredClone(space.records);
      for (const { $type, collection, rkey, value } of input.writes) {
        const id = `${collection}/${rkey}`;
        const kind = $type.split("#")[1];
        if (kind === "create" && next[id]) fail(409, "RecordAlreadyExists");
        if (kind !== "create" && !next[id]) fail(404, "RecordNotFound");
        if (kind === "delete") delete next[id];
        else next[id] = value;
      }
      space.records = next;
      save();
      return { results: [] };
    },
    "com.atproto.space.getRecord"(did, input) {
      const value = mine(did, input).records[`${input.collection}/${input.rkey}`];
      if (!value) fail(404, "RecordNotFound");
      return { value };
    },
    "com.atproto.space.listRecords"(did, input) {
      const { records } = mine(did, input);
      const limit = Number(input.limit ?? 50);
      const ids = Object.keys(records)
        .filter((id) => !input.collection || id.startsWith(input.collection + "/"))
        .filter((id) => !input.cursor || id > input.cursor)
        .sort();
      const page = ids.slice(0, limit);
      return {
        records: page.map((id) => {
          const [collection, rkey] = id.split("/");
          return input.excludeValues
            ? { collection, rkey }
            : { collection, rkey, value: records[id] };
        }),
        ...(ids.length > limit && { cursor: page.at(-1) }),
      };
    },
  };

  return {
    requests,
    call(did, name, input) {
      const person = people.find((p) => p.did === did);
      if (!person) fail(401, "AuthenticationRequired");
      requests.push({ name, collection: input.collection });
      if (requests.length > 500) requests.shift();
      if (!methods[name] || person.noSpaces) fail(501, "MethodNotImplemented");
      return methods[name](did, input);
    },
    clear() {
      for (const uri of Object.keys(spaces)) delete spaces[uri];
      save();
    },
  };
}
