import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readAdmins } from "./admins.js";
import { createAgentGuide } from "./agent-guide.js";
import { createFakeHost } from "./fake-host.js";
import { openDatabase } from "./node-database.js";
import { ADMIN, PEOPLE } from "./people.js";
import { createPretendSignIn, testRoutes } from "./pretend.js";
import { openLocalLedger } from "./local-ledger.js";
import { createReminders } from "./reminders.js";
import { createFakeSenders } from "./senders.js";
import { startApp, startHost } from "./server.js";

const DATA =
  process.env.DATA_DIR ?? fileURLToPath(new URL("../data", import.meta.url));
const admins = readAdmins(process.env.ADMIN_DIDS ?? ADMIN);
const PORT = Number(process.env.PORT ?? 4310);
const HOST_PORT = PORT + 1;
const appUrl = `http://localhost:${PORT}`;
const hostUrl = `http://localhost:${HOST_PORT}`;
const FILES = ["host.json", "outbox.json", "clock.json", "reminders.db", "reminders.db-journal", "ledger.db", "ledger.db-journal"];

if (process.argv.includes("--reset")) {
  for (const name of FILES) rmSync(`${DATA}/${name}`, { force: true });
  console.log("Cleared the made-up letters and reminders.");
  process.exit();
}

mkdirSync(DATA, { recursive: true, mode: 0o700 });
const clockFile = `${DATA}/clock.json`;
let offset = existsSync(clockFile) ? JSON.parse(readFileSync(clockFile, "utf8")).offset : 0;
const setOffset = (value) => {
  offset = value;
  writeFileSync(clockFile, JSON.stringify({ offset }));
};
const clock = {
  now: () => Date.now() + offset,
  set: (at) => setOffset(at - Date.now()),
  reset: () => setOffset(0),
};

const host = createFakeHost({ file: `${DATA}/host.json`, people: PEOPLE });
const senders = createFakeSenders({
  file: `${DATA}/outbox.json`,
  people: PEOPLE,
  now: clock.now,
  print: console.log,
});
// Shows the app as it is on a site with no way to send reminders.
const cannotSend = process.argv.includes("--cannot-send");
const { ledger, clear: clearLedger } = openLocalLedger({ file: `${DATA}/ledger.db`, now: clock.now });
const reminders = createReminders({
  startOn: true,
  ledger,
  db: openDatabase(`${DATA}/reminders.db`),
  now: clock.now,
  senders: cannotSend ? {} : senders,
  appUrl,
});

// Shows the page about agents before the online sign-in it describes exists.
const preview = process.argv.includes("--preview-agents");
const guide = createAgentGuide({ madeUp: true, ...(preview && {
  preview,
  connection: {
    origin: appUrl,
    authorizationServer: appUrl,
    registration: { dcr: true, endpoint: `${appUrl}/oauth/register` },
    accessTokenLifetime: "(not decided)",
    refresh: "(not decided)",
  },
}) });

let asleep = false;
const state = () => ({
  now: clock.now(),
  changed: offset !== 0,
  asleep,
  people: PEOPLE.map(({ did, name, note }) => ({ did, name, note })),
  outbox: senders.outbox(),
  hostUrl,
});
const wake = async () => {
  if (!asleep) await reminders.tick();
  return state();
};
const test = {
  state,
  wake,
  sleep(value) {
    asleep = value;
    return wake();
  },
  startOver() {
    host.clear();
    senders.clear();
    reminders.clear();
    clearLedger();
    clock.reset();
    asleep = false;
    return state();
  },
};

try {
  const signIn = createPretendSignIn(PEOPLE);
  await startHost({ host, signIn, port: HOST_PORT, origin: appUrl });
  await startApp({ reminders, signIn, admins, clock, testRoutes: testRoutes({ clock, test }), port: PORT, hostUrl, callHost: host.call, guide });
} catch (error) {
  if (error.code !== "EADDRINUSE") throw error;
  console.error(`Port ${error.port} is in use. Try: PORT=4320 npm start`);
  process.exit(1);
}
await reminders.start();
// Online this happens once a day. Here it also finishes what an older copy left.
await reminders.settleChanges();
setInterval(() => wake().catch((e) => console.error(`reminders: ${e.name}`)), 2000);
console.log(`Talk Soon is running at ${appUrl}
Everything here is made up. Nothing is sent. Press Ctrl+C to stop.`);
