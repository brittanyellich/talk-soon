# Talk Soon

Write a letter to your future self, seal it, and get a nudge when it's time to open it.

**Use it at [talksoon.at](https://talksoon.at).** You sign in with Bluesky or another atproto account. Your account host (whoever keeps your account) needs to support private Spaces. Sign-in has worked with real accounts on more than one kind of host. If it isn't open to your account yet, or your host doesn't work with it, the site tells you.

Your letters go straight from your browser to your own account. Our server never receives the words. It keeps things like your account ID, your reminder choices, your email address if you add one, and the dates of letters waiting for a reminder. Your account host could technically read your letters, since that's where they're saved.

## Try it on your computer

The local copy uses made-up people. It sends no real DMs or emails and connects to no real accounts. **Don't put a real letter in the local copy:** it saves letters as plain text in `data/`.

You need Node 24 or later. There's nothing to install to try it.

```
npm start
```

Open http://localhost:4310. You start signed out, on the home page. **Test controls** at the bottom of the page let you:

- jump to a letter's opening day
- switch between made-up people, or sign out
- turn the reminder server off and on
- read the pretend DMs and emails

`npm run reset` clears the made-up letters and reminders; stop the app first.

Sign in as Morgan to see the admin page, at http://localhost:4310/admin: totals, and test letters that arrive in 5 minutes.

To see the app as it looks when a site can't send reminders, run `npm start -- --cannot-send`.

Agents can't connect to the live site. To try the agent tools with made-up letters, run `npm start -- --preview-agents`. Write one letter in the browser, then open **Settings**, connect an agent, and run the command it shows. The page about agents is at http://localhost:4310/agents.

## How it fits together

The live site runs on Cloudflare. The local copy runs on Node, with stand-ins for everything outside it.

**The app and letters**

- `public/index.html`, `public/app.js` and `public/style.css`: the app's page
- `src/shared/`: code the browser and server can share. `letters.js` seals, lists, opens, changes and deletes. `names.js` and `lexicons.js` have the record names and types, and `permissions.js` what the app asks an account host for
- `docs/records.md`: the record format, for other apps

**Requests and sign-in**

- `src/handler.js`: every request our server answers, using only web standards. `src/server.js` connects it to Node
- `src/addresses.js`, `src/limits.js` and `src/front.js`: which requests get an answer, and how many
- `public/real-session.js`, `src/real-sign-in.js`, `src/sessions.js` and `src/identity.js`: real sign-in
- `src/admins.js` and `src/admin-day.js`: who can use Admin. Online, it's closed except on one day

**Reminders**

- `src/reminders.js`: who to nudge, when and how. `src/recipients.js` can limit who messages go to
- `src/ledger.js`: a second database that remembers what was turned off, deleted or sent, so restoring the main one can't undo it. Nothing is sent unless it agrees
- `src/choices.js`: saves each change in both databases in the right order, and settles what was interrupted. `src/switches.js` pauses sending for everyone
- `src/dm-account.js` and `src/dm-sender.js`: the account our DMs come from, and sending them
- `src/emails.js` and `src/email-sender.js`: the words and design of each email, and sending them. `npm run emails` makes a page showing them all
- `src/unsubscribe.js` and `src/bounces.js`: remove an address when someone unsubscribes or it stops working
- `src/schema.js` and `src/ledger-schema.js`: the tables in each database

**Online and local**

- `src/office.js`: the whole site as it runs online, and the alarm that wakes it up to send. `src/worker.js` and `src/cloudflare-database.js` have what only Cloudflare needs
- `src/health.js` and `src/site-health.js`: decide whether reminders are running late, and answer `/health`
- `src/main.js`: what `npm start` runs. `src/node-database.js` and `src/local-ledger.js` keep its databases in SQLite files
- `src/people.js`, `src/pretend.js`, `public/pretend.js`, `src/fake-host.js` and `src/senders.js`: the made-up people, sign-in, test controls, account host and messages

**Agents**

- `src/agent-tools.js` and `src/mcp.js`: the four agent tools
- `src/agent-guide.js`: everything agents are told, in one place

## Tests

Run `npm ci --ignore-scripts` once, then `npm test`. `.github/workflows/test.yml` runs the builds and tests on every pull request and on `main`.

`npm run real` runs real sign-in on your computer, at http://127.0.0.1:4362. List the DIDs that can sign in, separated by commas, in `INVITED`. Reminders still go to a pretend outbox.

### On Cloudflare's runtime

Some tests also run on Cloudflare's runtime, `workerd`, with made-up data and no internet: every request goes to a stand-in. Run `node scripts/build-cloudflare-tests.js`, then start these in two windows:

```
node test/cloudflare/stand-in.js
npx workerd serve --experimental test/cloudflare/redirects.capnp
```

`node test/cloudflare/ask.js` prints the results. `redirects` checks that nothing we send follows a redirect, so run it again whenever the compatibility date or `workerd` changes. `shared-tests.capnp` runs the database, ledger, DM and reminder tests, with the ledger in a Durable Object of its own.

`node test/cloudflare/start-site.js` starts the whole site after the two builds in step 1 below, and checks that it answers, and it runs for every pull request.

`test/cloudflare/site-steps.js` uses the whole site, and starts the runtime again between its four steps to see that a pause survives:

1. Run `npm run build:site`, then `node scripts/build-cloudflare-tests.js`.
2. Copy `test/cloudflare/site-services.js` into `dist/tests`, and run `node test/cloudflare/site-config.js .` for the settings.
3. Start `node dist/tests/site-stand-in.mjs` and `npx workerd serve --experimental dist/tests/site.capnp`.
4. Run `node test/cloudflare/site-steps.js first`. It takes more than five minutes.
5. Do the same for `paused`, `forced` and `after`. Before each one, stop both, write the settings again and start both. `forced` needs `node test/cloudflare/site-config.js . sending`.

## Deploying

- `wrangler.live.jsonc`: settings for Cloudflare. `npm run build:site` builds what's uploaded. `scripts/check-configs.js` has the rules for it and for `release-kind`
- `scripts/deploy.js`: how a person deploys the live site. `--check` tries everything except the upload, and `--again` is for every deploy after the first
- `scripts/deploy-action.js`: the same deploy, run by `.github/workflows/deploy.yml`. Choosing Run workflow in GitHub deploys the newest commit on `main`. Only for deploys after the first
- `scripts/check-token.js`: finds out whether a Cloudflare token can read the live Worker. It only reads

## Artwork and design

`design/` has the full-size artwork. The app uses the smaller copies in `public/`. The logo and Ernest's signature are drawn from the font [Leckerli One](licenses/leckerli-one-OFL.txt), under the SIL Open Font License.

See [the design](docs/design.md) for the reasons behind it all. Parts of it were written before the site went live.

## License

The code and the artwork are under the [MIT License](LICENSE).
