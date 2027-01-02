// The ledger's tables, as numbered steps. The same rules as schema.js.
export const LEDGER_STEPS = [
  `-- The latest choice about each thing. \`person\` and \`item\` are keyed hashes:
   -- item is a letter or an agent's connection, or blank if it's about the person.
   CREATE TABLE entries (
     person TEXT NOT NULL, item TEXT NOT NULL, kind TEXT NOT NULL,
     restore INTEGER NOT NULL, count INTEGER NOT NULL, value TEXT NOT NULL,
     key TEXT NOT NULL, saved INTEGER NOT NULL, confirmed INTEGER,
     PRIMARY KEY (person, item, kind)) STRICT;
   CREATE INDEX entries_confirmed ON entries (confirmed);
   CREATE INDEX entries_key ON entries (key);
   -- How the latest attempt at each reminder went. made_restore and made_count
   -- are the version of the reminder itself, from when it was added.
   CREATE TABLE sends (
     person TEXT NOT NULL, item TEXT NOT NULL, channel TEXT NOT NULL,
     attempt TEXT NOT NULL, restore INTEGER NOT NULL, status TEXT NOT NULL,
     made_restore INTEGER NOT NULL, made_count INTEGER NOT NULL,
     key TEXT NOT NULL, saved INTEGER NOT NULL, confirmed INTEGER,
     PRIMARY KEY (person, item, channel)) STRICT;
   CREATE INDEX sends_confirmed ON sends (confirmed);
   CREATE INDEX sends_key ON sends (key);
   -- Attempts that are over and never sent anything. They can't start late.
   CREATE TABLE closed (
     attempt TEXT PRIMARY KEY, saved INTEGER NOT NULL, confirmed INTEGER) STRICT;
   CREATE INDEX closed_confirmed ON closed (confirmed);
   CREATE TABLE switches (
     name TEXT PRIMARY KEY, is_on INTEGER NOT NULL, changed INTEGER NOT NULL) STRICT;
   -- Each key that has made an entry: when it was last put in use, and when the
   -- last entry it made went.
   CREATE TABLE keys (
     id TEXT PRIMARY KEY, since INTEGER NOT NULL, gone INTEGER) STRICT;
   -- One row: the restore number, whether a restore is unfinished, and the key
   -- in use.
   CREATE TABLE state (
     one INTEGER PRIMARY KEY CHECK (one = 1), restore INTEGER NOT NULL,
     restoring INTEGER NOT NULL, key TEXT) STRICT;
   INSERT INTO state (one, restore, restoring) VALUES (1, 1, 0);`,
  `-- The one office this ledger belongs to. Once it's there, it stays.
   ALTER TABLE state ADD COLUMN office TEXT;`,
  `-- Goes up with every change, so an older one that arrives late is ignored.
   ALTER TABLE switches ADD COLUMN number INTEGER NOT NULL DEFAULT 0;`,
  `-- One row for each restore of the office. Nothing here is about a person, apart
   -- from \`pending\`, which is emptied before the office is replaced.
   --   restore      the restore number it gives out
   --   id           the one-time ID it was started with
   --   back_to      the time to go back to, or blank to undo the one in \`undoes\`
   --   phase        how far it is. See restore.js
   --   target       the recovery point to go back to
   --   way_back     the one to go to if this has to be undone
   --   just_before  the one Cloudflare gives for the same thing, if we heard it
   --   asked_by     which running copy of the office is about to ask for it
   --   back_since   when the restored office was first seen
   --   done_to      the last person whose choices were put back or checked
   CREATE TABLE restores (
     restore INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, back_to INTEGER,
     undoes INTEGER, phase TEXT NOT NULL, started INTEGER NOT NULL,
     pending TEXT, target TEXT, way_back TEXT, way_back_since INTEGER,
     just_before TEXT, asked_by TEXT, back_since INTEGER, done_to TEXT,
     finished INTEGER) STRICT;
   -- For a letter that was turned off or deleted, when a restored office doesn't
   -- know that letter. It's kept until then, or until it's been put back.
   ALTER TABLE entries ADD COLUMN keep_until INTEGER;
   -- Nothing can be sent before this. It's a day after a restore.
   ALTER TABLE state ADD COLUMN sending_from INTEGER NOT NULL DEFAULT 0;`,
];
