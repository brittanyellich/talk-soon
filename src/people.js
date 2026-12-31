export const ADMIN = "did:example:morgan";

// Made-up people, one for each case worth trying.
export const PEOPLE = [
  { did: "did:example:robin", name: "Robin", note: "accepts DMs", dms: "all" },
  { did: "did:example:sam", name: "Sam", note: "doesn't accept DMs", dms: "none" },
  {
    did: "did:example:alex",
    name: "Alex",
    note: "account host without Spaces",
    dms: "all",
    noSpaces: true,
  },
  { did: "did:example:morgan", name: "Morgan", note: "runs the app", dms: "all" },
];
