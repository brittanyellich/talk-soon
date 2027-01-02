// The database's tables, as numbered steps. Each runs once, in order.
//
// Never change a step that has been released: add another. The version before
// must still work after a new step, so we can go back to it. That means adding
// first, and removing only in a later release.
export const STEPS = [
  `CREATE TABLE IF NOT EXISTS people (
     did TEXT PRIMARY KEY, dm INTEGER NOT NULL DEFAULT 0,
     email TEXT, confirmed INTEGER NOT NULL DEFAULT 0,
     token TEXT, token_ends INTEGER,
     delivery INTEGER NOT NULL DEFAULT 1) STRICT;
   CREATE TABLE IF NOT EXISTS reminders (
     did TEXT NOT NULL, letter TEXT NOT NULL,
     opens_on TEXT NOT NULL, time_zone TEXT NOT NULL,
     send_at INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0,
     test INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (did, letter)) STRICT;
   CREATE TABLE IF NOT EXISTS deliveries (
     did TEXT NOT NULL, letter TEXT NOT NULL, channel TEXT NOT NULL,
     status TEXT NOT NULL, tries INTEGER NOT NULL DEFAULT 0,
     next_try INTEGER NOT NULL, reason TEXT,
     test INTEGER NOT NULL DEFAULT 0,
     PRIMARY KEY (did, letter, channel)) STRICT;
   -- Agents a person has connected. Only a hash of the token is kept.
   CREATE TABLE IF NOT EXISTS agents (
     id TEXT PRIMARY KEY, did TEXT NOT NULL, name TEXT NOT NULL,
     token TEXT NOT NULL UNIQUE, added INTEGER NOT NULL) STRICT;
   -- Totals by week. Never says who, or which letter.
   CREATE TABLE IF NOT EXISTS totals (
     week TEXT NOT NULL, name TEXT NOT NULL, count INTEGER NOT NULL,
     PRIMARY KEY (week, name)) STRICT;`,
  `-- Who's signed in, as a hash of their cookie.
   CREATE TABLE sessions (id TEXT PRIMARY KEY, did TEXT NOT NULL, ends INTEGER NOT NULL) STRICT;
   CREATE INDEX sessions_did ON sessions (did);
   -- Sign-in tokens that were used, until they would have ended anyway.
   CREATE TABLE used_tokens (id TEXT PRIMARY KEY, ends INTEGER NOT NULL) STRICT;`,
  `-- Which attempt a delivery is on, and how often we've looked for its message.
   ALTER TABLE deliveries ADD COLUMN attempt TEXT;
   ALTER TABLE deliveries ADD COLUMN checks INTEGER NOT NULL DEFAULT 0;
   CREATE INDEX deliveries_next ON deliveries (status, next_try);
   CREATE INDEX reminders_next ON reminders (done, send_at);`,
  `-- This database's side of the ledger. Versions are a restore number, then a
   -- count. 0 means it hasn't met the ledger yet.
   CREATE TABLE office (
     one INTEGER PRIMARY KEY CHECK (one = 1), restore INTEGER NOT NULL,
     count INTEGER NOT NULL) STRICT;
   INSERT INTO office (one, restore, count) VALUES (1, 0, 0);
   -- The version of each choice. \`noted\` means the ledger has had this one.
   -- \`value\` is on, off, deleted and so on. It's blank for a date.
   CREATE TABLE choices (
     did TEXT NOT NULL, item TEXT NOT NULL, kind TEXT NOT NULL,
     restore INTEGER NOT NULL, count INTEGER NOT NULL, value TEXT NOT NULL,
     noted INTEGER NOT NULL, saved INTEGER NOT NULL,
     PRIMARY KEY (did, item, kind)) STRICT;
   CREATE INDEX choices_noted ON choices (noted, saved);
   -- What the ledger still has to be told is safely saved here.
   CREATE TABLE to_confirm (
     id INTEGER PRIMARY KEY, name TEXT NOT NULL, input TEXT NOT NULL) STRICT;
   -- The version of the reminder itself, from when it was added.
   ALTER TABLE reminders ADD COLUMN made_restore INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE reminders ADD COLUMN made_count INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE agents ADD COLUMN made_restore INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE agents ADD COLUMN made_count INTEGER NOT NULL DEFAULT 0;
   -- How an attempt went, until the ledger has it too.
   ALTER TABLE deliveries ADD COLUMN outcome TEXT;
   ALTER TABLE deliveries ADD COLUMN retry_at INTEGER;`,
  `-- What's in the unsubscribe link of every email to this address. It goes when
   -- the address does.
   ALTER TABLE people ADD COLUMN unsubscribe TEXT;
   CREATE UNIQUE INDEX people_unsubscribe ON people (unsubscribe);
   -- When a confirmation email was sent, for the limits on them. Only keyed
   -- hashes of the account and the address, and only for a day.
   CREATE TABLE confirmation_emails (
     person TEXT NOT NULL, address TEXT NOT NULL, sent INTEGER NOT NULL) STRICT;
   CREATE INDEX confirmation_emails_person ON confirmation_emails (person, sent);
   CREATE INDEX confirmation_emails_address ON confirmation_emails (address, sent);
   CREATE INDEX confirmation_emails_sent ON confirmation_emails (sent);`,
  `-- A way of sending whose service can't send anything for now, and why.
   CREATE TABLE waits (
     channel TEXT PRIMARY KEY, until INTEGER NOT NULL, reason TEXT NOT NULL) STRICT;`,
  `-- Talk Soon's own Bluesky sign-in, encrypted. Nobody else's is ever here.
   CREATE TABLE dm_account (
     name TEXT PRIMARY KEY, value TEXT NOT NULL, saved INTEGER NOT NULL) STRICT;`,
  `-- A random ID for this database, and whether the ledger has accepted it.
   ALTER TABLE office ADD COLUMN id TEXT;
   ALTER TABLE office ADD COLUMN accepted INTEGER NOT NULL DEFAULT 0;`,
  `-- The office's own copy of each switch. number goes up with every change,
   -- and tell_at is when to tell the ledger about a pause it may not have.
   CREATE TABLE switches (
     name TEXT PRIMARY KEY, is_on INTEGER NOT NULL, number INTEGER NOT NULL,
     tell_at INTEGER) STRICT;`,
  `-- What the online site's alarm was last set for, when the daily job last ran
   -- and last finished, and when it can next run after a problem.
   CREATE TABLE times (name TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT;
   -- When a reminder that's on its way was due. Cleared once it's finished.
   ALTER TABLE deliveries ADD COLUMN due INTEGER;`,
  `-- When this address was given. Not when it was confirmed, or last in the ledger.
   ALTER TABLE people ADD COLUMN email_since INTEGER;`,
  `-- Every reminder that went out or may have, for the daily limits. Only a keyed
   -- hash of the account, and only for a day.
   CREATE TABLE sent_reminders (
     attempt TEXT PRIMARY KEY, person TEXT NOT NULL, channel TEXT NOT NULL,
     sent INTEGER NOT NULL) STRICT;
   CREATE INDEX sent_reminders_person ON sent_reminders (person, sent);
   CREATE INDEX sent_reminders_channel ON sent_reminders (channel, sent);
   -- Set while the ledger is saving a new date, so the letter keeps its place.
   ALTER TABLE reminders ADD COLUMN moving INTEGER;`,
  `-- refused: how many times this DM was refused in a way that may be about our own
   -- account, since a DM last went out. excused: 1 if it got those tries back, and
   -- 2 if a DM has gone out since, so the refusals were about this person.
   -- turn: each try gets a higher number than any before it, so we know their order.
   -- refused_turn: the number of the last refused one. over: 1 if it was turned off
   -- after its last try, so it can't come back.
   ALTER TABLE deliveries ADD COLUMN refused INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE deliveries ADD COLUMN excused INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE deliveries ADD COLUMN turn INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE deliveries ADD COLUMN refused_turn INTEGER NOT NULL DEFAULT 0;
   ALTER TABLE deliveries ADD COLUMN over INTEGER NOT NULL DEFAULT 0;
   CREATE INDEX deliveries_turn ON deliveries (turn);`,
  `-- Who has signed in and hasn't deleted their account, for when no new people can
   -- join. Only a keyed hash of each account, and which key made it.
   CREATE TABLE joined (person TEXT PRIMARY KEY, made_with TEXT NOT NULL) STRICT;
   -- Who has asked to delete their account, until that's done. Someone who only
   -- signed in has nothing else here to look for. The steps are:
   --   asked      we don't know if the ledger has it. The daily job looks for a week
   --   happened   it does. What they turned off since then still has to go
   --   finishing  a second deletion covers that, and this is its version
   CREATE TABLE leaving (did TEXT PRIMARY KEY, restore INTEGER NOT NULL, count INTEGER NOT NULL, saved INTEGER NOT NULL,
     step TEXT NOT NULL DEFAULT 'asked') STRICT;`,
];

// A newer number than ours is fine: it means we've gone back a version.
export function prepareSchema(db, steps = STEPS) {
  db.exec("CREATE TABLE IF NOT EXISTS schema_steps (step INTEGER PRIMARY KEY) STRICT;");
  const done = db.get("SELECT coalesce(max(step), 0) AS step FROM schema_steps").step;
  steps.slice(done).forEach((sql, i) =>
    db.together(() => {
      db.exec(sql);
      db.run("INSERT INTO schema_steps (step) VALUES (?)", done + i + 1);
    }));
}
