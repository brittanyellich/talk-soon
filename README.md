# Talk Soon (prototype)

Write a letter to your future self, seal it, and get a nudge when it's time to open it.

This runs only on your computer with made-up people. `npm start` sends no real DMs or emails and connects to no real accounts. **Don't put a real letter in it:** letters are saved as plain text in `data/`.

## Try it

You need Node 24 or later. There's nothing to install to try it.

```
npm start
```

Open http://localhost:4310. You start signed out, on the home page. **Test controls** at the bottom of the page let you:

- jump to a letter's opening day
- switch between made-up people, or sign out
- turn the reminder server off and on
- read the pretend DMs and emails

Sign in as Morgan to see the admin page, at http://localhost:4310/admin: totals, and test letters that arrive in 5 minutes.

Agents are hidden and refused until they can connect online. To try the agent tools, run `npm start -- --preview-agents`. Write one letter in the browser, then open **Settings**, connect an agent, and run the command it shows. It works on made-up letters only. The page people can share is at http://localhost:4310/agents.

To see the app as it looks when a site can't send reminders, run `npm start -- --cannot-send`.

`npm test` runs the tests. Before the first time, run `npm ci --ignore-scripts`. `npm run reset` clears the made-up data; stop the app first.

### On Cloudflare's runtime

The app will run on Cloudflare. Some tests also run on its runtime, `workerd`, with made-up data and no internet: every request goes to a stand-in. Run `node scripts/build-cloudflare-tests.js`, then start these in two windows:

```
node test/cloudflare/stand-in.js
npx workerd serve --experimental test/cloudflare/redirects.capnp
```

`node test/cloudflare/ask.js` prints the results. `redirects` checks that nothing we send follows a redirect, so run it again whenever the compatibility date or `workerd` changes. `shared-tests.capnp` runs the database, ledger and reminder tests, with the ledger in a Durable Object of its own.

`test/cloudflare/site-steps.js` uses the whole site, and starts the runtime again between its four steps to see that a pause survives. Run `npm run build:site` and `node scripts/build-cloudflare-tests.js`, copy `test/cloudflare/site-services.js` into `dist/tests`, and run `node test/cloudflare/site-config.js .` for the settings. Then start `node dist/tests/site-stand-in.mjs` and `npx workerd serve --experimental dist/tests/site.capnp`, and run the first step: `node test/cloudflare/site-steps.js first`. It takes more than five minutes. Before each of the others, stop both, write the settings again and start both. `forced` needs `node test/cloudflare/site-config.js . sending`.

## How it fits together

- `src/shared/names.js`: the record name prefix, in one place
- `src/shared/lexicons.js`: the record types
- `src/shared/letters.js`: seal, list, open, change and delete
- `src/shared/person.js`: stops one person's unfinished work when someone else signs in
- `src/ledger.js`: a second database that remembers what was turned off, deleted or sent, so restoring the main one can't undo it. Nothing is sent unless it agrees
- `src/choices.js`: gives each change a version, saves it in both databases in the right order, and settles what was interrupted
- `src/local-ledger.js`: the ledger for running on this computer
- `src/handler.js`: every request our server answers, using only web standards. `src/server.js` connects it to Node
- `src/page.js`: marks the app's page when a site can't send every kind of reminder
- `src/addresses.js`: which requests get an answer at all
- `src/admin-day.js`: online, keeps Admin closed except on one day
- `src/agent-tools.js` and `src/mcp.js`: the four agent tools
- `src/agent-guide.js`: everything agents are told, in one place
- `docs/records.md`: the record format, for other apps
- `src/rename.js`: carries over letters saved under the first placeholder name
- `src/reminders.js`: who to nudge, when and how
- `src/recipients.js`: who messages can go to before the site is open to everyone
- `src/schema.js` and `src/node-database.js`: its tables, and the SQLite file they live in locally
- `src/cloudflare-database.js`: the same database on Cloudflare
- `src/emails.js`: the words and design of each email. `npm run emails` makes a page showing them all
- `src/email-sender.js`: sends them through Cloudflare
- `public/pretend.js` and `src/pretend.js`: the made-up sign-in and the test controls, kept apart from the app
- `public/real-session.js`, `src/real-sign-in.js`, `src/sessions.js` and `src/identity.js`: real sign-in. `npm run real` uses it in place of the made-up one. So far it has only been tested with made-up accounts
- `src/limits.js` and `src/front.js`: limits on requests, sign-ins and confirmation emails
- `src/shared/permissions.js`: what the app asks an account host for
- `src/health.js` and `src/site-health.js`: decide whether reminders are running late, and answer `/health`
- `src/office.js`: the whole site as it runs online, and the alarm that wakes it up to send. `src/worker.js` has what only Cloudflare needs, and `npm run build:site` builds it
- `src/fake-host.js` and `src/senders.js`: stand-ins for the account host, Bluesky DMs and email
- `wrangler.live.jsonc`: settings for Cloudflare. Nothing is deployed yet. `scripts/check-configs.js` has the rules for it
- `scripts/deploy.js`: how a person deploys the live site. `--check` tries everything except the upload, and `--again` is for every deploy after the first
- `scripts/deploy-action.js`: the same deploy, run by `.github/workflows/deploy.yml`. Only for deploys after the first
- `scripts/check-token.js`: finds out whether a Cloudflare token can read the live Worker. It only reads, and a deploy does the same check first

`design/` has the full-size artwork. The app uses the smaller copies in `public/`.

The logo and Ernest's signature are drawn from [Leckerli One](licenses/leckerli-one-OFL.txt), under the SIL Open Font License.

See [the design](docs/design.md) for the reasons and what's left before going online.
