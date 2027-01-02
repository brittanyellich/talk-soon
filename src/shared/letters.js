import {
  ENVELOPE,
  LETTER,
  MAX_LETTER_BYTES,
  POLICY,
  SPACE_KEY,
  SPACE_TYPE,
} from "./names.js";
import { dateProblem, isDate, isTimeZone, localDate, opensAt, pastDateProblem } from "./dates.js";

const TID = "234567abcdefghijklmnopqrstuvwxyz";
let lastTid = 0;
export function newKey(now) {
  // Microseconds, always rising, then a random clock id.
  lastTid = Math.max(now * 1000, lastTid + 1);
  let value = (BigInt(lastTid) << 10n) | BigInt(Math.floor(Math.random() * 1024));
  let out = "";
  for (let i = 0; i < 13; i++) {
    out = TID[Number(value & 31n)] + out;
    value >>= 5n;
  }
  return out;
}

// When a letter was made, going by its key, or null if that doesn't say: it may be
// one of the long ones below, or a time that hasn't come yet.
export function keyTime(key, now) {
  if (!/^[2-7a-j][2-7a-z]{12}$/.test(key)) return null;
  let value = 0n;
  for (const letter of key) value = (value << 5n) | BigInt(TID.indexOf(letter));
  const at = Number(value >> 10n) / 1000;
  return at <= now ? at : null;
}

// The same id always gives the same key, so a retry finds the first letter.
// Never sort by these: they say nothing about when a letter was written.
export async function keyFromId(did, id) {
  const bytes = new TextEncoder().encode(["talk-soon letter", did, id].join("\n"));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  let value = 0n;
  for (const byte of digest.subarray(0, 17)) value = (value << 8n) | BigInt(byte);
  value >>= 6n; // 130 bits, which is 26 characters.
  let out = "";
  for (let i = 0; i < 26; i++) {
    out = TID[Number(value & 31n)] + out;
    value >>= 5n;
  }
  return out;
}

// Other apps can change these records too. A date we can't read is left out, so
// one odd letter can't hide the rest. The saved record isn't touched.
const isTime = (value) =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value) && !Number.isNaN(Date.parse(value));
export function readable(envelope) {
  const letter = { ...envelope };
  for (const name of ["writtenAt", "openedAt", "importedAt"]) if (!isTime(letter[name])) delete letter[name];
  for (const name of ["writtenOn", "opensOn"]) if (!isDate(letter[name])) delete letter[name];
  // A day only starts somewhere. Without the place, we can't tell when it opens.
  // UTC is just for showing the other dates.
  if (!isTimeZone(letter.timeZone)) {
    letter.timeZone = "UTC";
    delete letter.opensOn;
  }
  return letter;
}

const dayOf = (time, letter) => localDate(Date.parse(time), letter.timeZone);

// Added by hand after it had already been delivered. If it was still to come
// when it was added, it stays sealed like any other letter.
export const isImported = (letter) =>
  !!letter.importedAt && !!letter.opensOn && letter.opensOn <= dayOf(letter.importedAt, letter);
export const isOpened = (letter) => !!letter.openedAt || isImported(letter);

// Whether to show the words now, or the page that asks first. `early` means the
// person said yes to opening this letter before its day. Without a date it
// stays sealed until they choose to open it.
export const isReady = (letter, now) => !!letter.opensOn && now >= opensAt(letter);
export const canShow = (letter, { now, early = false }) =>
  early || isOpened(letter) || isReady(letter, now);
// Letters without a date come last.
export const byOpeningDay = (a, b) => (a.opensOn ?? "9999-99").localeCompare(b.opensOn ?? "9999-99");

// Opened letters only, most recent first. Imported ones only have a day.
const pastDay = (letter) =>
  letter.openedAt ? dayOf(letter.openedAt, letter) : letter.opensOn;
export const pastLetters = (list) =>
  list
    .filter(isOpened)
    .sort(
      (a, b) =>
        pastDay(b).localeCompare(pastDay(a)) ||
        Date.parse(b.openedAt ?? 0) - Date.parse(a.openedAt ?? 0) ||
        b.key.localeCompare(a.key),
    );

export class LetterError extends Error {}
const noSpaces = () => Object.assign(new LetterError(
  "Your account host doesn't support private Spaces yet, so letters can't be kept there. No letter was saved."), { code: "NoSpaces" });

// 501 means the host doesn't have it, even without the usual code. Something in
// between that's having a bad moment (502 to 504) can't tell us that.
const missing = ({ status, code }) => ![502, 503, 504].includes(status) && (status === 501 || code === "MethodNotImplemented");

// Asks our server for a letter's reminder. It can't see the letter, so if it
// knows of another change it refuses, and gives that change's number. Then we
// read the letter again, and only ask with that number if it's still there. The
// number comes first, so a change after we've read it is refused too.
//
// `ask` makes the request and `read` reads the letter. Gives the letter as it was
// saved there, or null if it's gone or has no date we can read.
export async function askForReminder(letter, { ask, read }) {
  const say = ({ opensOn, timeZone }, version) => ask({ opensOn, timeZone, ...(version && { version }) });
  try {
    await say(letter);
    return letter;
  } catch (error) {
    if (error.code !== "LetterChanged") throw error;
    let newest;
    try {
      newest = await read();
    } catch (problem) {
      if (problem.code === "RecordNotFound") return null;
      throw problem;
    }
    if (!newest.opensOn) return null;
    await say(newest, error.version);
    return newest;
  }
}

// Everything the app does with a person's letters. `call(method, name, input)`
// makes one request to their account host, signed in as them.
export function createLetters({ did, call: send, mayCreateSpace = true }) {
  const call = async (...request) => {
    try {
      return await send(...request);
    } catch (error) {
      throw missing(error) ? noSpaces() : error;
    }
  };
  let space;

  const uri = `at:space/${did}/${SPACE_TYPE}/${SPACE_KEY}`;
  // Asks for the exact Space: listing Spaces needs a wider permission than ours.
  async function find() {
    try {
      const { policy } = await call("GET", "com.atproto.space.getSpace", { space: uri });
      if (policy?.$type !== POLICY)
        throw new LetterError(
          "Your letters Space can be read by other people, so the app won't use it.",
        );
      return true;
    } catch (error) {
      if (error instanceof LetterError || error.code === "PersonChanged") throw error;
      if (error.code === "SpaceNotFound") return false;
      throw new LetterError("We couldn't check your account host. Try again in a moment.");
    }
  }

  async function ready() {
    if (space) return space;
    if (!(await find())) {
      if (!mayCreateSpace)
        throw new LetterError("The person needs to open Talk Soon in their browser and write a letter there first.");
      try {
        await call("POST", "com.atproto.space.createSpace", {
          spaceType: SPACE_TYPE,
          skey: SPACE_KEY,
          policy: { $type: POLICY },
        });
      } catch (error) {
        // Another tab may have made it first.
        if (error.code !== "SpaceAlreadyExists" || !(await find())) throw error;
      }
    }
    space = uri;
    return space;
  }

  const write = async (writes) =>
    call("POST", "com.atproto.space.applyWrites", {
      space: await ready(),
      repo: did,
      writes,
    });
  const checkText = (text) => {
    if (!text.trim()) throw new LetterError("Write something first.");
    if (new TextEncoder().encode(text).length > MAX_LETTER_BYTES)
      throw new LetterError("This letter is too long to save. Try trimming it.");
  };
  const op = (kind, collection, rkey, value) => ({
    $type: `com.atproto.space.applyWrites#${kind}`,
    collection,
    rkey,
    ...(value && { value: { $type: collection, ...value } }),
  });
  const read = async (collection, rkey) =>
    (
      await call("GET", "com.atproto.space.getRecord", {
        space: await ready(),
        repo: did,
        collection,
        rkey,
      })
    ).value;

  // Always names the collection: leaving it out would return letter text.
  async function all(collection, extra) {
    const out = [];
    let cursor;
    do {
      const page = await call("GET", "com.atproto.space.listRecords", {
        space: await ready(),
        repo: did,
        collection,
        limit: 100,
        ...extra,
        ...(cursor && { cursor }),
      });
      out.push(...page.records);
      if (page.cursor === cursor) break;
      cursor = page.cursor;
    } while (cursor);
    return out;
  }

  return {
    // Safe to repeat with the same id.
    async sealOnce({ id, ...input }) {
      const key = await keyFromId(did, id);
      const saved = async () => {
        try {
          const envelope = await read(ENVELOPE, key);
          const { text } = await read(LETTER, key);
          if (envelope.importedAt || text !== input.text ||
              envelope.opensOn !== input.opensOn || envelope.timeZone !== input.timeZone)
            throw new LetterError("That id was already used for a letter with different words or a different date. Nothing was changed.");
          return { letter: { key, ...envelope }, isNew: false };
        } catch (error) {
          if (error.code === "RecordNotFound") return null;
          throw error;
        }
      };
      const before = await saved();
      if (before) return before;
      try {
        return { letter: await this.seal({ ...input, key }), isNew: true };
      } catch (error) {
        // Another try with this id got there first.
        const other = error.code === "RecordAlreadyExists" && (await saved());
        if (other) return other;
        throw error;
      }
    },

    async seal({ text, opensOn, timeZone, now, key = newKey(now) }) {
      checkText(text);
      const problem = dateProblem(opensOn, timeZone, now);
      if (problem) throw new LetterError(problem);
      const envelope = {
        writtenAt: new Date(now).toISOString(),
        opensOn,
        timeZone,
      };
      await write([
        op("create", LETTER, key, { text }),
        op("create", ENVELOPE, key, envelope),
      ]);
      return { key, ...envelope };
    },

    // Adds a letter that already arrived somewhere else.
    async addPast({ text, deliveredOn, writtenOn, timeZone, now }) {
      if (!text.trim()) throw new LetterError("Paste the letter first.");
      checkText(text);
      const problem = pastDateProblem({ deliveredOn, writtenOn, timeZone, now });
      if (problem) throw new LetterError(problem);
      const key = newKey(now);
      await write([
        op("create", LETTER, key, { text }),
        op("create", ENVELOPE, key, {
          ...(writtenOn && { writtenOn }),
          opensOn: deliveredOn,
          timeZone,
          importedAt: new Date(now).toISOString(),
        }),
      ]);
      return { key };
    },

    // For checking deliveries. The record looks like any other letter; only the
    // reminder server knows it's a test and exactly when it should arrive.
    async sealTest({ text, arrivesAt, timeZone, now }) {
      const key = newKey(now);
      await write([
        op("create", LETTER, key, { text }),
        op("create", ENVELOPE, key, {
          writtenAt: new Date(now).toISOString(),
          opensOn: localDate(arrivesAt, timeZone),
          timeZone,
        }),
      ]);
      return { key };
    },

    list: async () =>
      (await all(ENVELOPE)).map(({ rkey, value }) => ({ ...readable(value), key: rkey })),

    envelope: async (key) => ({ ...readable(await read(ENVELOPE, key)), key }),

    // `early` must be set by the person's own choice, after the warning.
    async open(key, { now, early = false }) {
      const { $type, ...saved } = await read(ENVELOPE, key);
      const envelope = readable(saved);
      if (!canShow(envelope, { now, early }))
        throw new LetterError("This letter is still sealed.");
      const { text } = await read(LETTER, key);
      if (!isOpened(envelope)) {
        envelope.openedAt = new Date(now).toISOString();
        await write([op("update", ENVELOPE, key, { ...saved, openedAt: envelope.openedAt })]);
      }
      return { ...envelope, key, text };
    },

    async changeDate(key, { opensOn, timeZone, now }) {
      const { $type, ...saved } = await read(ENVELOPE, key);
      const envelope = readable(saved);
      if (isOpened(envelope) || isReady(envelope, now))
        throw new LetterError("This letter has already arrived.");
      const problem = dateProblem(opensOn, timeZone, now);
      if (problem) throw new LetterError(problem);
      await write([op("update", ENVELOPE, key, { ...saved, opensOn, timeZone })]);
      return { ...envelope, opensOn, timeZone, key };
    },

    remove: (key) =>
      write([op("delete", LETTER, key), op("delete", ENVELOPE, key)]),

    // Deletes every letter it can, without reading any. Returns how many are left.
    async removeAll() {
      const found = new Map();
      for (const collection of [LETTER, ENVELOPE])
        for (const { rkey } of await all(collection, { excludeValues: true }))
          found.set(rkey, [...(found.get(rkey) ?? []), op("delete", collection, rkey)]);
      let left = 0;
      for (const writes of found.values())
        await write(writes).catch((error) => {
          if (error.code === "PersonChanged") throw error;
          left++;
        });
      return left;
    },

    async download() {
      const texts = new Map(
        (await all(LETTER)).map(({ rkey, value }) => [rkey, value.text]),
      );
      return (await all(ENVELOPE)).map(({ rkey, value }) => ({
        writtenAt: value.writtenAt,
        writtenOn: value.writtenOn,
        opensOn: value.opensOn,
        timeZone: value.timeZone,
        openedAt: value.openedAt,
        importedAt: value.importedAt,
        text: texts.get(rkey) ?? null,
      }));
    },
  };
}
