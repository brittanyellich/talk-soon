# Talk Soon: record and reminder design

This describes how Talk Soon works and why. Parts of it were written while it only ran on one computer, and "the prototype" means that local version. It still runs with `npm start`.

## Shape

```
browser app ──(sign-in, letters)──────────▶ the person's own account host
     │
     └──(who, when, how, which letter)────▶ reminder server ──▶ Bluesky DM / email
```

The browser talks to the account host directly. Letter text never passes through our server, so it can't end up in our database or logs. The server gets no access to the account. Agents work differently: see "Agents".

To prove who is calling, the browser sends the reminder server a short-lived service token from the account host. The prototype uses a made-up one. See "Real sign-in".

## Pages

| Address | What's there |
|---|---|
| `#/letters` | Letters: any that have arrived, then past letters, then future ones. Future letters start closed on every visit. |
| `#/letter/<key>` | One letter. Reminders link here, and it asks before opening. |
| `#/settings` | Who's signed in, appearance, reminders, data and, once agents can connect online, connected agents. Each has its own address, such as `#/settings/data`. |
| `#/about` | What this is, and who can read letters |
| `#/privacy` | Privacy and contact. The footer and the sign-in page link here. |

The older addresses `#/past`, `#/reminders` and `#/agents` still work.

The plain addresses `/privacy`, `/about`, `/letters`, `/settings`, `/write` and `/sign-in` go to those pages, for anyone who types one. Pages that carry something in the link don't have one.

## Look

Colors are CSS variables in `public/style.css`, each with a light and a dark value. `public/start.js` runs before the page is drawn and applies someone's own choice of light or dark, kept only in their browser. Shared pieces are `.mail` (the airmail banner), `.art` (a picture from `post.webp`), `.mark` (the postmark), `.label` and `.link`.

The home page is at `#/`, and the logo opens it. Someone who's signed in and visits with no page in the address goes to their letters instead. Its words are in `public/index.html`, so search engines and link previews can read them without running the app. `public/start.js` hides it before drawing if it isn't the page they'll see. The privacy page's words are there too. Only About, the privacy page and confirming an email work signed out. Any other address shows the sign-in page without changing the address, so signing in leads to the page they wanted. **Sign in** in the menu is `#/sign-in`, which leads to their letters. A stamp picked on the home page travels the same way, as `#/write/5y`.

## Records

The record prefix is `at.talksoon`, set only in `src/shared/names.js`. The domain is talksoon.at. `src/shared/lexicons.js` builds these from it, and they're published as records on the talksoon.at account. Its `_lexicon` DNS record says where to look. Every letter has an opening date. Only optional fields can be added. `test/records.test.js` keeps a copy of the format and fails if it changes.

| Name | Kind | Contents |
|---|---|---|
| `at.talksoon.space` | Space type, key `literal:self` | collections: envelope, letter |
| `at.talksoon.envelope` | record, any key | `opensOn` (calendar date), `timeZone`, optional `writtenAt` and `openedAt`; imported letters use `importedAt` and optional `writtenOn` |
| `at.talksoon.letter` | record, same key as its envelope | `text` (up to 100,000 bytes) |

- One Space per person, in their own account, using `com.atproto.personalspace.policy`.
- The app asks for the exact Space with `com.atproto.space.getSpace` and creates it on `SpaceNotFound`. It uses a Space only if it has the personal policy. If it shows anything else, the app stops and tells the person. It never changes the policy itself.
- Sealing creates both records in one `applyWrites`. Deleting removes both in one.
- The list always passes `collection=at.talksoon.envelope`. Letter text is fetched one record at a time, only after the person chooses to open it.
- The envelope has no title, preview or length.

### Date and time zone, but no stored opening time

The envelope keeps the local date and the time zone. The exact moment is worked out from those when needed. Time zone rules change, and a letter can wait years, so a saved moment could end up disagreeing with the date the person picked. The reminder server saves a "when to send" to search by, and works it out again from the date and time zone in the two days before sending.

- A letter opens at the start of the chosen day in that time zone. The nudge goes at 9:00 that morning, so nobody gets a DM at midnight.
- Month ends: use the last day of the month if the day doesn't exist. Aug 31 + 6 months is Feb 28, or Feb 29 in a leap year. Feb 29 + 1 year is Feb 28.

## Reminder server

It stores:

| Table | Contents |
|---|---|
| people | DID, delivery on or off, DM on or off, email address if given, whether it's confirmed. When the address was given. An address nobody confirms is deleted after 24 hours. |
| reminders | DID, letter key, whether it's finished. The date, time zone and when to send are kept only while it's waiting. |
| deliveries | DID, letter key, channel, status, tries, when it failed (for a day). For a DM also: how often it was refused in a way that may be about our own account, the order of its last try and last such refusal among everyone's, and whether it can still come back |
| dm_account | Talk Soon's own Bluesky sign-in, encrypted |
| waits | a channel whose service can't send for now, until when, and why |
| sent_reminders | for a day: a keyed hash of the account, the channel, when it went out, and which attempt it was |
| joined | a keyed hash of each account that has signed in and hasn't been deleted, and which key made it |
| leaving | DID of someone who has asked to delete their account, until it's done, and the change's number and time |
| agents | DID, the agent's name, when it was connected, a hash of its token |
| totals | week, what was counted, how many |

A reminder is finished once its letter is due, or when the person turns that letter's reminder off. The date is then deleted. The letter key stays so the reminder can't be set again by accident. Test letters also keep their send time, to show in the admin's list.

If someone has delivery off, or has no DM or confirmed email turned on, the server keeps no letter dates for them. When they confirm an address, the app adds their future letters. If they confirm in a browser where they aren't signed in, that happens the next time they open the app, so the confirmation page has to say so.

### Pausing for everyone

Two switches stop sending for everyone: one for everything, one only for DMs. A new site starts with both off.

- **Pausing** is saved in the office first. From then on nothing more is handed to Bluesky or the email provider, even something the ledger had already allowed. It works even if the ledger can't be asked, and the ledger is told once it can be. A message already handed over can't be called back.
- **Turning on** goes the other way: the office only does it once the ledger has answered. If anything goes wrong, it stays paused.
- Every change has a number that goes up, and the ledger ignores any that aren't newer. So turning on can't arrive late and undo a newer pause.
- A message notes the numbers when it starts. If they're different at the last check, it isn't sent, even if everything is on again. It goes out on a later try.
- If the office and the ledger ever disagree, it's paused until an admin turns it on again.
- `FORCE_OFF` is a setting that pauses everything from outside the app. The office saves it as an ordinary pause as soon as it starts, even if the ledger can't be asked, so sending stays off after it's removed. Before removing it, wait until Admin says the pause is saved.

While it's paused, reminders wait and don't use up a try. New email addresses can't be added, and DMs can't be turned on. The page says so beside the choice, and "Bluesky DM" doesn't start ticked for a first letter. If someone asks for a reminder anyway, the letter isn't sealed, and the page says what to untick.

### Who can use it

Everyone. Anyone can sign in, and get DMs at their own account and email at an address they've confirmed. No setting changes that, and being open never turns sending on.

The code can still close the site to new people, or to everyone but a list, but only tests use that. `INVITED_DIDS`, `ALLOWED_EMAILS`, `OPEN_TO_EVERYONE` and `ADMIN_OPEN_ON` were settings for it. If any are still in Cloudflare, they do nothing. The first two are needed to go back to an older version, so a deploy leaves them there.

To stop all messages in a hurry, set `FORCE_OFF`, or turn off sending in Admin.

**Who has joined.** Someone joins when they sign in, until they delete their account. We save only a keyed hash, with no date, and it never goes to Admin or the log. A refused or unfinished sign-in saves nothing, and the page ends that sign-in at the person's host. Deleting the account removes it in the same step, along with every session. So does finishing a deletion later. Tidying up after one that was already done never does, because they may have signed in again. A page that's still open somewhere else can't add it back: it's signed out, and only signing in again can.

The list was filled once, from everyone we already kept something for. A saved change of address isn't enough by itself, because one that was refused can be left after a deletion. If that fails, nothing is saved and the site stays closed until it works.

While the ledger's key is being replaced, hashes made with either key count. Each time the office starts, it makes them again with the new key for everyone here who has joined. Someone who had only signed in, and isn't signed in now, gets theirs the next time their page gets a new session. Once the old key goes, so do the hashes made with it. Anyone who hasn't come back by the time the old key goes has to sign in again. The same goes for everyone if the main database is lost, because the list goes with it.

### If a database is lost

There are two: the main one (the office), and a small one (the ledger) that remembers what was turned off, deleted or sent. Nothing goes out unless both agree.

They belong together. The office makes a random ID for itself, and the ledger keeps the first one it meets, for good. The ledger checks that ID every time it's asked anything.

- **A new, empty office** can't take over an existing ledger. It wouldn't know who had turned what off.
- **A new ledger** can't take in an office that had another one before, for the same reason.

In both cases the site stays closed: nobody can sign in or change anything, and nothing is sent. Letters are safe, because they're in people's own accounts. Nothing in the app can open it again. If both are new, it opens normally, with sending off.

This doesn't cover putting back an older copy of the same office.

### Running online

On Cloudflare there are three parts. The Worker meets every request first, counts it, and answers `/health`. The office has the main database, and answers everything else. The ledger has the second database, and the office can only meet it and ask it things.

- **Waking up:** the office has one alarm, set for the next thing to do. It's set again after every request and every run, so a switch, a new date or connecting the DM account counts straight away. A daily job puts it back if it was ever lost.
- **After a problem** it rests for a minute, or ten if the ledger won't let it in. The rest is saved, so neither a restart nor a visitor can cut it short. It only holds back the alarm. The daily job still runs at its own time, and sends what's due if the ledger lets it in.
- **A missing setting or key** keeps the whole site closed, and then nothing is sent. Only `FORCE_OFF` can be missing.
- **Only https:** every answer tells the browser to use only https for this address for the next day (`strict-transport-security`). It doesn't cover other names under ours. It can be made longer once it has worked for a while.
- **`/health`** says "OK", "OK, but sending is paused" or "running late", and never why. A reminder that's more than 30 minutes late counts. While sending is paused for everyone it says so, and late reminders don't count for the first 24 hours. After that they do, so a forgotten pause gets noticed. `HEAD` gets the same answer with no words.

### Turning delivery off

One switch stops every DM and email and keeps the person's choices. Everything queued is stopped, and the switch is checked again right before each send. A message already handed to Bluesky or an email provider can't be called back, but if that send fails it isn't tried again, even if delivery is back on by then. Turning it on again adds reminders for future letters only.

[Other apps can deliver the letters](records.md).

The newest choice wins. If a request to turn something on is still arriving when a newer one turns it off, the older one is refused. The same goes for an email address or a letter's reminder that was just removed. If delivery is turned off or the account is deleted while an email address is being changed, any message about the change that hasn't gone out yet is stopped too, even if the person turns delivery on or comes back a moment later.

### Deleting a Talk Soon account

This deletes everything the server holds about the person, apart from what the limits on sending and the ledger keep, and a note that the account was deleted. The note is kept for 62 days, under a keyed hash of who it was. Without it, a tab left open from before could add a deleted letter's reminder again if the person comes back. A request that was already in progress can't add them back. If it was changing their email address, the address is never kept, and the daily job removes the rest: the account ID and the change's number. Letters stay in their own account unless they also choose to delete those. If some can't be deleted, the app says how many are left. If the person comes back, their letters appear again and reminders stay off until they turn them on.

**Once someone asks, it's finished before anything else.** The office saves their account ID and the change's number before it asks the ledger. If the ledger doesn't answer, the person is told that it isn't finished and that we'll keep trying. There's no time limit, so their details stay until it's done. Until then:

- **Nothing is sent to them:** no reminders and no confirmation emails. This is checked again right before each one leaves.
- **Any change tries the deletion first.** If that works, they're signed out and the change isn't made. If it doesn't, the change is refused. They can still read their settings and sign out.
- **Signing in tries it first too,** and is refused if it can't be finished. Once it's done, signing in is a new start, and who can use the site is checked again. A page that only renews its session is signed out instead.
- **The daily job tries each one,** before its other work. One that fails doesn't hold up the others.

Every try sends the same number, so it doesn't matter if the ledger already had it. Only when the person asks again themselves is it a newer deletion. Only the deletion we're waiting for can remove anything here, so a late answer can't touch someone who has come back. Nothing older than a finished deletion is saved again. If the ledger was restored in between, nothing is sent or changed for that person until the restore is settled.

**Going back to the first release:** it doesn't know about unfinished deletions, and would send to those people and let them change things. So turn sending off with `FORCE_OFF` first. If Admin shows any unfinished deletions, don't go back: fix it in a new version. If it happened anyway, the next version finishes the deletion like this:

- If they turned something on or added something since, that stays, along with whatever they turned off since. Everything older goes.
- If they only turned things off, those are deleted too. The deletion gets a new number in the same step, so it's never forgotten in between.
- Something they turned off that only reached the ledger stays there, under a keyed hash, like its other entries.

Someone who deletes their account while the first release is back still counts as joined, because it doesn't know about that list, until they delete their account again.

**Putting back an older copy of the office** could bring back someone who was deleted after it was made. The code for doing that safely is in `restore.js`, but it isn't connected yet and has only been tried with made-up data. So nobody restores one until it has been. This is how it will work:

- **First the site closes,** and sending is turned off. The ledger refuses every change, apart from finishing deletions that people had already asked for. They would be lost with the office otherwise.
- **The ledger says what comes next,** because it isn't replaced. Each step is saved, so it can stop at any point and carry on. Anything unexpected leaves the site closed.
- **Nobody stays signed in,** and every agent and unconfirmed address is removed.
- **Then everyone's choices are put back.** We go through everyone in the copy and ask the ledger about each of them. The newest choice wins. A reminder that went out, or may have, is never sent again.
- **Sending stays off for a day,** and then until an admin turns it on.
- **A letter that someone had turned off stays off,** even if the copy doesn't know it. The ledger keeps that for up to a year after the restore. After that, a letter from before the restore that nobody knows about is added as off, until the person turns it on.

### Totals

One admin page shows how many letters were sealed (in the browser and by agents), how many are waiting, and how many reminders were sent or failed. It also says who can use the site now, how many sends are unfinished: ones we've started and don't know the end of yet. Ones that are only waiting aren't counted. It shows how many account deletions are unfinished too. It can't list people or letters. Admins are a comma-separated list of DIDs in `ADMIN_DIDS`. A blank list means no admins, and the server won't start if an entry isn't a DID. The page is at `/admin`, and everything that only an admin can do is under `/api/admin/`. The sign-in and the list are checked on every request, and again once the whole request has arrived. Anyone can load `/admin`, but it's the same page as the rest of the app, with nothing from Admin in it. Everything under `/api/admin/` answers the same "Not found" as an address that doesn't exist to anyone who isn't an admin. `FORCE_OFF` can pause sending at any time without Admin. The browser reports "a letter was sealed" and nothing about which one, so those counts are estimates.

### Test letters

The admin can send themselves a letter that arrives in 5 minutes. It uses the same queue and senders as every other letter. Removing one there can only ever remove that admin's own test letter. Only the server knows it's a test and its exact time, so the record format doesn't change. Test letters are labelled and left out of the totals.

### One nudge

An outside service can accept a message and then fail to tell us, so no design can promise exactly one in every case. This one gets close:

1. Each letter and channel has one delivery row, and the row is marked "sending" before anything is sent.
2. Right before a message leaves, the sender checks once more that the person still wants it.
3. If there's no clear answer, or the app stops partway, we look for the message: right away, 10 minutes later, and an hour after that. For a DM, we look in the app account's own conversation. Cloudflare has no way to look up an email, so those go straight to "not sure" once the looks are used up.
4. If we find it, it's marked sent. If we don't, it's marked "not sure" and never sent again, because not finding a message doesn't prove it wasn't sent. So a crash at the wrong moment can lose a nudge, but not repeat one. The letter still shows as arrived in the app.
5. Only a clear refusal is tried again. Each attempt has its own ID, so a late answer can't change a newer one.
6. If a service can't send anything for now, such as at its daily limit, everything on that channel waits for as long as the sender says: at least a minute, at most a day. It doesn't use up a try, the reason is saved, and the other channel carries on.
7. After downtime, everything due goes out once, late.

### Bluesky DM

DMs come from Talk Soon's own account. `src/dm-account.js` keeps it connected, and `src/dm-sender.js` sends. The tests use made-up accounts and a stand-in for Bluesky.

- **Connecting it:** an admin signs in to the account at its own host and says yes. We ask for four chat methods and nothing else, so this can't post, follow anyone or change the profile. It can read the account's conversations, because that's how we check if a message went out. This is done from Admin, which shows whether the account is connected and why DMs are waiting, if they are. Connecting needs a new proof of the admin's own sign-in. Only the one account in `DM_ACCOUNT_DID` can be connected. If a try is cancelled, abandoned or goes wrong, the connection that was already there stays. To stop DMs, pause them in Admin. To take the access away for good, remove it at the account's own host.
- **Keeping it:** the sign-in is saved encrypted, with a key that isn't in the database. It's renewed when it's about to end. If a renewal's answer gets lost, that sign-in is used up, and an admin has to connect the account again.
- **Can we message them?** `getConvoAvailability` says so, without starting a conversation. The app checks when someone turns DMs on, and tells them if not.
- **Sending:** find the conversation, renew and sign everything, ask the ledger, check that it's still wanted, then send, with no waiting in between.
- **Did it go out?** We look in our conversation with them for our own message with that letter's link.
- **If DMs are switched off,** nothing is asked of Bluesky, not even to renew.

| Answer | What happens |
|---|---|
| Accepted, with a message ID | Sent |
| This person blocked us, doesn't allow it or can't be found | Failed, and not tried again |
| Slow down, our sign-in isn't accepted, or Bluesky can't be reached before the message is handed over | Not sent. All DMs wait |
| A 403, which may be about this person or about our account | Not sent, and tried again later. If three different people in a row get one, all DMs wait |
| Any other clear no | Not sent, and tried again later |
| A server error or no answer after the message is handed over | "Not sure": we look for it, and never send it again |

**Three people refused in a row:** if three different people get a 403 and no DM goes out in between, it's probably about our own account. All DMs wait for an hour, and Admin says why. One person's refusals count once, and checking someone's chat settings never counts.

- **Tries:** those reminders get back the tries that those refusals used. One that had just used its last can come back for up to a day. It doesn't if the letter was read, deleted or moved, its reminder, DMs or delivery were turned off, even if they're on again, or its email went out or may have. A message with no clear answer never comes back. To do this we keep nothing about the letter's date, only when the DM failed, for a day, and the order in which DMs were tried.
- **Order:** the reminder that could have gone first always goes first. So those go after what was already due, and before what comes due later. Neither can keep the other waiting for good.
- **If someone else's DM goes out** after the wait, the refusals were about those people. From then on those reminders use up tries as usual, and can't make everyone wait again. If we only find out later that it went out, anyone refused since then still counts. That ends with the reminder, or once a DM to that person goes out. Their later letters count again.
- **If nothing goes out,** this repeats every hour, with at most three tries each time, and no reminder is lost. That's on purpose, even if it's really about those three people: we can't tell until someone else's DM goes out. The exception is one we'd already decided was about the person: if our account is blocked after that, it can use up its tries and fail.
- **A pause still wins.** The end of the wait never turns anything on.

Not known yet: sending limits for a new account, and how often its DMs land in "requests". Needs a live test with approval.

### Email

Off unless the person adds an address and confirms it from a link. Opening the link only shows a button, because mail scanners open links. Removing the address deletes it.

There are three emails: a letter is ready, confirm your address, and your address was changed (sent to the old one). Their words and design are in `src/emails.js`. `src/email-sender.js` sends them through Cloudflare. So far it has only been tested with a made-up version of Cloudflare, and nothing uses it yet.

- **Pictures travel inside the email** as attachments shown in place. Loading them from our server would tell us when someone opened it, and possibly their IP address. Many mail apps also block pictures from outside. This adds about 70 KB to the letter email and 6 KB to the others.
- **No tracking.** Each email loads nothing and links only to Talk Soon. The provider's open and click tracking must be off.
- **No letter text**, and nothing that hints at it. The letter link holds the letter's key, which only works for someone signed in to that account. The confirmation and unsubscribe links are private to one person.
- **The new address is never shown** in the email to the old one.

- **The old address hears about a change first,** and gets one try. We don't keep it, so we can't try again later.
- **No date.** The server doesn't store when a letter was written, so the email leaves it out.

What we do with each answer from Cloudflare:

| Answer | What happens |
|---|---|
| Accepted, with a message ID | Sent |
| A rate or daily limit, or our account or domain isn't ready | Not sent. The error says how long to wait |
| The address is blocked or refused, or the email isn't valid | Failed, and not tried again |
| We couldn't put the email together, so nothing was handed over | Not sent, and tried again later |
| Anything else, or no answer in 30 seconds | "Not sure", and never sent again |

- Cloudflare's "Drop suppressed recipients" setting must stay off. With it on, an email to a blocked address might look like it was sent.
- A site that isn't the live one has to say which address it may email. The sender refuses every other one.
- With email on, the app won't start unless its own address is https, or this computer.

### Unsubscribing

Every reminder email has a link that works without signing in, and the same link for the mail app's own unsubscribe button. Opening it only shows a button, because mail scanners open links. Using it deletes the address, like removing it in Settings. Nothing else changes.

- **The link holds 32 random bytes** and nothing about the person. It's made for the first reminder to an address and stays the same, so old emails work too. It's deleted whenever the address is, so it can't remove a newer one.
- **We only say it worked** once the address is gone from our database and the ledger has agreed. Otherwise the page says to try again. That includes when the site is closed after a restore, even if we don't know the link.
- **A link that isn't in use** always gets the same answer, whether or not it ever worked.
- **The page** has no script and loads nothing else. It doesn't read cookies, or say whose link it is.
- **Mail apps send the request from their own servers,** so this is the one address that doesn't check which site a request comes from.
- **The link must never be logged,** so request logs stay off.

### Addresses that stop working

Cloudflare tells us later if an email couldn't be delivered. We delete the address, like removing it in Settings, when:

- **the mailbox doesn't exist,** or
- **the person marked one of our emails as spam.**

Only events about our own sending domain count, the one in the address we send from. Other apps in the same Cloudflare account can send email too. An event from anywhere else is ignored, and the log says so without saying more.

If several accounts use the address, it's removed from all of them. Any other refusal changes nothing, because it may be about us or a full mailbox. An event from before the address was added again, or from the very same moment, changes nothing either.

If the ledger doesn't answer, or the person is changing their settings at that moment, the event is given to us again later. We never log the address.

The events come through a Cloudflare queue, which is set up in the dashboard:

- **It only gets two kinds of event:** bounces and spam complaints for our sending domain. Each one holds the address and the email's subject.
- **We try again 3 times,** after a minute, an hour and 12 hours. Three is Cloudflare's default.
- **After that the event is deleted,** and so is any that's a day old. There's no second queue for the ones that failed, because it would keep addresses for longer. The address stays until the next email to it bounces or is reported.
- **A deploy never changes the queue,** so the deploy token needs no access to queues.

### Limits on confirmation emails

They go to addresses nobody has confirmed, so there are limits: 3 an hour and 5 a day for each account, 3 a day for each address, and three quarters of the email service's daily limit for the whole site, or 100 a day if we haven't set what that is. If that limit is too small for a confirmation and a note to the old address, the address can't be changed. A try counts even if the email doesn't go out. A note to an old address only goes out with a confirmation that was counted, and takes a place of its own in the count for the whole site.

We keep the time, and keyed hashes of the account and the address, for a day. Deleting an account doesn't remove them, or deleting and coming back would reset the limits.

### Limits on reminders

"A day" here is always the last 24 hours, so there's no rush at midnight.

- **Each person:** 20 a day, DMs and emails together. The rest of theirs waits until there's room, without using up a try or a place in the run, so nobody else waits for them. Waiting for this limit doesn't count as late on `/health`, but waiting for one of the site's limits below does. Confirmation emails and the note to an old address have their own limits, above.
- **The whole site:** 300 DMs a day, or whatever `dmsPerDay` says. If that's missing or makes no sense, it's 300. At the limit, every DM waits, the same as when Bluesky says it can't send.
- **All email together:** reminders, confirmations and notes to old addresses never go over the email service's daily limit in any 24 hours, if we've set it as `emailsPerDay`. At the limit, every email waits. Online it's the `EMAILS_PER_DAY` setting, 200 for now, so confirmations and notes can use at most 150 of those. Cloudflare's limit is for the whole account, so if another app there sends email too, ours has to be lower.
- **Waiting letters:** 500 for each account. The next one is saved in the person's own account as usual, but gets no reminder. The app gives reminders to the soonest letters first, and adds the rest on a later visit, once there's room. A letter whose day has come keeps its place until its reminder has gone out or ended. One that's moving to a new day keeps its place until the ledger has settled it, so it can't be one too many.

A reminder is counted before we ask the ledger, so one that may have gone out counts, even after a crash. Its day starts when it's handed over, which can be a few seconds later. Confirmation emails and notes work the same way. A reminder that was clearly refused doesn't count. Deleting an account doesn't remove these counts, or deleting and coming back would reset the limits.

## Agents

`POST /mcp` offers four tools: `create_letter`, `list_future_letters`, `list_past_letters` and `get_letter`. There's no tool to delete a letter, change a date or change settings.

- **Lists** give dates and keys, never the words.
- **Sealed letters:** `get_letter` gives the date instead of the words. Opening one early needs `open_early: true`. That's a request to the agent, not a lock. Opening marks the letter as opened, the same as in the app.
- **Retries:** the agent makes a random ID for each letter, and the record key is worked out from it. Trying again with the same ID finds the first letter. If the words or date differ, nothing changes. A retry after the person has deleted the letter would save it again.
- **The person's choice:** the tool asks the agent to show the words and date first. We can't check that it did.
- **Reminders** follow the person's existing settings, including delivery being off. If the person turns off or deletes this reminder, or deletes their Talk Soon account, while the letter is being saved, that newer choice wins.
- An agent can't create the Space, so the person needs to have written a letter in the browser first.

Letter text does pass through our server here. It's never saved, logged, counted or put in an error. Tests seal a marker phrase, make each step fail with that phrase in the error, and look for it everywhere else.

**What agents are told** comes from one file, `src/agent-guide.js`. It writes the instructions sent when an agent connects, `/llms.txt`, the page people can share at `/agents`, the sign-in details, and the reply to an agent that isn't signed in. The wording and format come from agent-app-kit, copied into `src/vendor`.

Until agents can connect online, the server refuses them: `/mcp` and `/api/agents` answer as if they don't exist, even with a token made earlier. The app doesn't mention agents, `/agents` and the sign-in details don't exist, and `/llms.txt` describes only the website. The kit's code won't start without real session lengths.

**What's pretend:** connecting gives the person a token to paste. The real version needs its own sign-in and consent page for agents, and a separate permission from the person's account host, stored so that our database alone can't use it. The app's wording describes that real version. None of it is built.

## Real sign-in

`npm run real` runs the app with real sign-in in place of the pretend one, and without the test controls. Only people listed in `INVITED` can sign in. Reminders still go to a pretend outbox.

**What we ask for.** Collections are listed so each one gets only the actions it needs. Nothing can change a letter's words once it's sealed.

```
atproto
space:at.talksoon.space?skey=self&collection=at.talksoon.envelope&action=read_self&action=create&action=update&action=delete&manage=create
space:at.talksoon.space?skey=self&collection=at.talksoon.letter&action=create&action=delete
rpc:at.talksoon.signIn?aud=did:web:talksoon.at%23talksoon
```

If any of it isn't granted, the sign-in is ended and the person is told why.

**Signing in**
1. Our server looks up the handle. See [Who can use it](#who-can-use-it).
2. The browser goes to their account host and comes back. The browser holds the sign-in, and our server never sees it. A page to return to is only followed if it's one of ours.
3. The browser asks the host for a token made out to our server, and swaps it for a cookie that lasts 12 hours. When that runs out, the browser does this again by itself.

**Our name at their host.** A host knows the app by the address of a file that describes it: `/oauth-client-metadata.json`. Only at exactly that path does the host show "talksoon.at" instead of the whole address. At any other address we'd be another app to the host, so if the file moves, everyone has to sign in and agree again. The browser remembers which address it signed in with. If that isn't the one we use now, it asks the person to sign in without asking the host first: hosts refuse in different ways, and some look like a bad moment. Letters aren't tied to the address. The account our DMs come from has its own file, at `/oauth/dm-client-metadata.json`.

**Checking the token.** The signature must match the account's current key, looked up each time. It has to name our service and our one method exactly, last a minute at most, and work only once. The DID comes only from the token. Every refusal gets the same answer.

**The cookie** is random, and we keep only its hash. Other sites can't send it, page code can't read it, and changes must come from our own page. Each request also says who the page thinks is signed in. If that isn't who the cookie belongs to, it's refused.

**A new token is needed**, not just the cookie, to change an email address, turn delivery on or delete the account. Turning things off never needs one.

**Looking up accounts** means asking addresses that someone else chose. Only public names are asked, answers are kept small and it gives up after 5 seconds. It still trusts DNS, so a public name that points somewhere private isn't caught here.

**Redirects are never followed.** Every request our server sends goes through `src/shared/requests.js`, which makes a redirected request fail. A test fails if any other server file sends one itself.

**Signing out** clears the page first, then ends our session and the sign-in at the host. A host may say yes without doing it, so the browser checks that the old sign-in is refused, and says so if it isn't.

**When the host ends a sign-in,** nothing more is sent for that person. An opened letter is cleared. A letter they're still writing stays, because it isn't saved anywhere else. If they sign in again in another tab, it carries over. Being offline or a host having a bad moment doesn't count.

**Several tabs** always show the same person. Work that one person started never carries on as another.

**A letter that isn't sealed yet** is kept in `localStorage`, with its date choice, the writer's account ID, a random ID for the letter and when it last changed. There's one for the whole browser, and never the email address or reminder choices. It's deleted when they seal the letter, clear the box, sign out or delete their account, when someone else signs in, and on the first visit after a week without changes. If their sign-in ends by itself, it stays for when they're back, but that tab saves nothing more. Only typing or picking a date saves it, and only the same letter can replace it, from a tab that has seen the newest words, so a second tab can't lose any. That tab says "Not saved" instead. Sealing or clearing the letter in that tab leaves the newer words too, so they may find a longer version of a letter they've sealed. The letter's ID also stops a tab left open from saving a letter that was sealed in another. The line under the box checks what's really there before it says "Saved". The rules are in `src/shared/draft.js`. While a letter is being sealed, its words and date can't be changed, and opening Write again waits to hear how it went. "Add a past letter" works the same way, with its own saved copy of the words and the two dates.

**If deleting every letter is interrupted,** they're told the next time they use the app in that browser.

## When things change

| Change | What happens |
|---|---|
| New handle | Nothing breaks. Everything is keyed on the DID. |
| Date changed in the app | The envelope and the reminder are both updated. |
| Letter opened early | The nudge still goes out on the day, because rereading it then is still nice. The person can turn it off for that letter. |
| Letter opened on the day before 9 AM | The nudge is cancelled. |
| Letter deleted in the app | Both records and the reminder are removed. |
| Changed in another app | The server can't see it. The next visit compares envelopes with reminders and fixes dates and missing reminders. |
| A tab left open, after the letter was deleted or moved somewhere else | It can't bring back the reminder or the old date. See below. |
| Letter missing at the account host | The reminder is kept and the app says the letter is missing. It might have been deleted, or a host move might have left it behind, so the person decides. |
| Moved hosts | May leave Spaces behind. "Download my letters" gives a copy. |

**Changing a reminder we already have.** The server can't see letters, so it can't tell whether a request is out of date. Every change has a number. To change a letter's date, turn its reminder on, or bring back one that was deleted, a request has to send the number of the newest change. Without it, or with an older one, the answer is 409 `LetterChanged` with the newest number, and nothing changes. Deleting the account counts as a change to every letter in it. The app then reads the letter from the person's account. If it's still there, the app asks again with that number and the date it just read. The number comes before the reading, so anything that changes in between is refused too. Asking for the date we already have changes nothing and needs no number, unless the letter is moving to another day, or was and we never heard back. Then it's a change like any other, so the other move can't win. A move while the reminder is off is noted too, because a tab may be turning it on with the old date. Turning off and deleting never need a number. When a letter's date can't be read any more, its waiting reminder is taken away. That isn't the person's choice, so it's added again once the date can be read. Until then, we keep the letter's key and that change's number, for up to 62 days, so a tab with an old list has to read the letter first. Agents' tools do the same. A tab still running older code is refused, and told to reload.

This doesn't close the last moment: a letter that's deleted just after it was read, while its reminder's deletion hasn't reached us yet. The deletion then arrives later and wins. If it never arrives, the letters page says the letter isn't in the account.

## Which hosts support private Spaces (checked 2026-12-31)

| Host | Status | Basis |
|---|---|---|
| Bluesky | Yes | [Launch post](https://atproto.com/blog/the-spaces-public-beta-is-now-live); 4 hosts sampled, about 99% of accounts moved over on each |
| Eurosky, Northsky, Self Hosted Social | Yes or nearly done | Launch post; status pages |
| Blacksky | Unconfirmed | Named in the launch post, not on its status page |
| pds.crate.social | Yes | Answers Space calls |
| Other self-hosted | Depends | Reference server 0.6.0 or later; vlpds with `--spaces` |

Nobody has signed in or created a Space to test this. A host can show it has no Spaces in three ways: it gives a sign-in with no `space:` permission at all (the reference server before Spaces leaves out permissions it doesn't know), it refuses the sign-in with `invalid_scope`, or it answers a letter request with 501 or `MethodNotImplemented`. The first two could have other causes, so the app only says the host may not support Spaces. Either way it says that nothing was saved, and what the person can do. 502, 503 and 504 never count, whatever else they say. Anything else means the app couldn't check or couldn't connect, and it says that instead.

## Privacy wording

"Private, but not end-to-end encrypted. The company or person who runs your account host could technically read your letters."

## If we ever shut down

Letters can wait years, so the plan is to tell everyone with a waiting letter first, through the reminders they chose and in the app, with time to download their letters. The letters stay in their own accounts either way. People who chose no reminders would only see it in the app, so the app says this when both are off.
