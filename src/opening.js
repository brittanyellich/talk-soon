import { createRecipients } from "./recipients.js";

// Who can use this site, and who it can send to. `setting` gives OPEN_TO_EVERYONE,
// and it's read each time, so a change doesn't need anyone to sign in again:
//   "yes"             everyone
//   "no new people"   whoever has joined, and the invite list
//   anything else     only the invite list: `people` and `emails`
// It only ever says who. It can't turn sending on.
//
// Someone has joined once they've signed in, until they delete their account. All
// we save is a keyed hash of their account, with no date. `keyed` and `keyedBefore`
// are as in reminders.js.
export const OPEN = "yes";
export const NO_NEW_PEOPLE = "no new people";

export function createOpening({ db, now, people, emails, setting = () => undefined, keyed, keyedBefore }) {
  const listed = createRecipients({ people, emails });
  // For Admin, which says so if it's a word we don't know.
  const state = () => {
    const value = setting();
    if (value === OPEN || value === NO_NEW_PEOPLE) return value;
    return value === undefined || value === "" ? "missing" : "unknown";
  };
  const codeOf = (did, hash) => hash("joined", did);
  const hasCode = (code) => !!db.get("SELECT 1 FROM joined WHERE person = ?", code);
  const hasJoined = (did) => typeof did === "string" &&
    (hasCode(codeOf(did, keyed)) || (!!keyedBefore && hasCode(codeOf(did, keyedBefore))));
  const removeCode = (code) => db.run("DELETE FROM joined WHERE person = ?", code);
  // Always with the key we have now, so the one from before can go.
  const join = (did) => {
    db.run("INSERT INTO joined (person) VALUES (?) ON CONFLICT DO NOTHING", codeOf(did, keyed));
    if (keyedBefore) removeCode(codeOf(did, keyedBefore));
  };
  // Whether they aren't on the invite list, but can use the site anyway.
  const isLetIn = (did) => state() === OPEN || (state() === NO_NEW_PEOPLE && hasJoined(did));

  // Everyone we already keep something for has joined. This is done once, before
  // the site answers anyone. If it fails, nothing is saved and the site stays
  // closed. Once it's done it's never done again, or it could bring someone back.
  db.together(() => {
    if (db.get("SELECT 1 FROM times WHERE name = 'joined'")) return;
    for (const { did } of db.all(`SELECT did FROM people UNION SELECT did FROM reminders UNION SELECT did FROM deliveries
        UNION SELECT did FROM choices WHERE kind <> 'reread' UNION SELECT did FROM agents
        UNION SELECT did FROM sessions WHERE ends > ?`, now())) join(did);
    db.run("INSERT INTO times (name, at) VALUES ('joined', ?)", now());
  });

  const arriving = new Set();
  return {
    state,
    hasJoined,
    join,
    mayUse: (did) => people.has(did) || isLetIn(did),
    // `did` is whose message it is. Without it, only the lists count.
    canReach: (channel, to, did) =>
      listed(channel, to) || (["dm", "email"].includes(channel) && typeof to === "string" && isLetIn(did)),
    // Follows one sign-in while it waits. `gone` is set if that account is deleted
    // meanwhile, because then it mustn't be added back.
    async arrive(work) {
      const one = { did: null, gone: false };
      arriving.add(one);
      try {
        return await work(one);
      } finally {
        arriving.delete(one);
      }
    },
    leave(did) {
      for (const one of arriving) if (one.did === did) one.gone = true;
      removeCode(codeOf(did, keyed));
      if (keyedBefore) removeCode(codeOf(did, keyedBefore));
    },
  };
}
