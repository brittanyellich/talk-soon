// Talk Soon with real sign-in. For now it only runs on this computer, and
// reminders still go to a pretend outbox. Settings come from the environment.
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readAdmins } from "./admins.js";
import { createIdentity } from "./identity.js";
import { openDatabase } from "./node-database.js";
import { createOpening } from "./opening.js";
import { createRealSignIn } from "./real-sign-in.js";
import { openLocalLedger } from "./local-ledger.js";
import { createReminders } from "./reminders.js";
import { prepareSchema } from "./schema.js";
import { createFakeSenders } from "./senders.js";
import { startApp } from "./server.js";
import { createSessions } from "./sessions.js";
import { SERVICE } from "./shared/permissions.js";

const { ORIGIN: origin = "http://127.0.0.1:4362", PLC_URL: plcUrl, LOCAL_HANDLES: localHandles } = process.env;
const DATA = process.env.DATA_DIR ?? fileURLToPath(new URL("../data/real", import.meta.url));
// Only these people can sign in.
const invited = readAdmins(process.env.INVITED);
mkdirSync(DATA, { recursive: true, mode: 0o700 });

const now = Date.now;
const db = openDatabase(`${DATA}/reminders.db`);
prepareSchema(db); // The opening reads it before reminders do.
const senders = createFakeSenders({
  file: `${DATA}/outbox.json`, people: [...invited].map((did) => ({ did, dms: "all" })), now });
const identity = createIdentity({ plcUrl, localHandles });
const sessions = createSessions({ db, now, service: SERVICE, identity });
// Only on this computer, where the same database has their DIDs anyway.
const opening = createOpening({ db, now, people: invited, keyed: (label, did) => `${label} ${did}` });
const reminders = createReminders({
  startOn: true, db, now, ledger: openLocalLedger({ file: `${DATA}/ledger.db`, now }).ledger, senders, appUrl: origin,
  leaves: opening.leaves,
  deleted: (did) => {
    opening.leave(did);
    sessions.closeAll(did);
  },
});
await startApp({
  reminders,
  signIn: createRealSignIn({
    origin, service: SERVICE, identity, plcUrl, sessions,
    opening, finishLeaving: (did) => reminders.finishLeaving(did, true),
    connect: process.env.CONNECT,
  }),
  admins: readAdmins(process.env.ADMIN_DIDS),
  clock: { now },
  port: Number(new URL(origin).port),
});
setInterval(() => {
  try {
    sessions.tidy();
  } catch (error) {
    console.error(`tidy failed: ${error.name}`);
  }
}, 60_000);
setInterval(() => reminders.tick().catch((error) => console.error(`tick failed: ${error.name}`)), 30_000);
console.log(`Talk Soon is running at ${origin}. ${invited.size} people can sign in.`);
