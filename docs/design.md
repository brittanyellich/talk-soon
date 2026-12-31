# Talk Soon: record and reminder design

This describes the local prototype and what a real version needs. Nothing here is published or deployed.

## Shape

```
browser app ──(sign-in, letters)──────────▶ the person's own account host
     │
     └──(who, when, how, which letter)────▶ reminder server ──▶ Bluesky DM / email
```

The browser talks to the account host directly. Letter text never passes through our server, so it can't end up in our database or logs. The server gets no access to the account.

To prove who is calling, the browser would send the reminder server a short-lived service token. The prototype uses a made-up one. See "Sign-in for the real version".

## Records

The record prefix is `at.talksoon`, set only in `src/shared/names.js`. The domain is talksoon.at. Nothing is published under it and its DNS isn't set up. `src/shared/lexicons.js` builds these from it.

| Name | Kind | Contents |
|---|---|---|
| `at.talksoon.space` | Space type, key `literal:self` | collections: envelope, letter |
| `at.talksoon.envelope` | record, key `tid` | `writtenAt`, `opensOn` (calendar date), `timeZone`, optional `openedAt` |
| `at.talksoon.letter` | record, same key as its envelope | `text` (up to 100,000 bytes) |

- One Space per person, in their own account, using `com.atproto.personalspace.policy`.
- `SpaceAlreadyExists` counts as success only after `com.atproto.space.getSpace` shows the personal policy. If it shows anything else, the app stops and tells the person. It never changes the policy itself.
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
| people | DID, DM on or off, email address if given, whether it's confirmed |
| reminders | DID, letter key, date, time zone, when to send |
| deliveries | DID, letter key, channel, status, tries |

### One nudge

An outside service can accept a message and then fail to tell us, so no design can promise exactly one in every case. This one gets close:

1. Each letter and channel has one delivery row, and the row is marked "sending" before anything is sent.
2. After a crash, a row stuck on "sending" is checked with the service first: for a DM, look in the app account's own conversation; for email, ask the provider using the same key.
3. If it was sent, mark it sent. If it wasn't, send it. If we can't tell, don't send again. The letter still shows as arrived in the app.
4. After downtime, everything due goes out once, late.

### Bluesky DM

- It needs an app account signed in with chat access. That's a credential on the server, so it needs a separate decision.
- `getConvoAvailability` says whether the app account can message the person. The app checks when they turn DMs on, and says so if not. The person's chat setting can be everyone, people they follow, or no one.
- `getConvoForMembers` then `sendMessage`. `MessagesDisabled`, `NotFollowedBySender` and `BlockedActor` are final: don't retry, show it in the app.
- Not known yet: sending limits for a new app account, and how often its DMs land in "requests". Needs a live test with approval.

### Email

Off unless the person adds an address and confirms it from a link. Opening the link only shows a button, because mail scanners open links. Removing the address deletes it.

## Sign-in for the real version (not built or tested)

Permission request, with collections listed because the Space type isn't published:

```
atproto
space:at.talksoon.space?skey=self&collection=at.talksoon.envelope&collection=at.talksoon.letter&manage=create
rpc:at.talksoon.setReminder?aud=did:web:talksoon.at%23<service>
rpc:at.talksoon.deleteReminder?aud=did:web:talksoon.at%23<service>
```

Each other server method, such as DM and email settings, needs its own `rpc` line. The server needs a `did:web`, so this waits until talksoon.at is set up.

On each call the server checks the token's signature against the DID's current `#atproto` key (refreshing once if it fails), matches `aud` and `lxm` exactly, checks it hasn't expired (60 seconds), refuses a reused `jti`, and takes the DID only from the token.

Two things to get right:
- The token doesn't cover the request body, so HTTPS and the `jti` check matter.
- Looking up a `did:web` makes our server fetch an address the caller chose. It must not reach internal addresses.

## When things change

| Change | What happens |
|---|---|
| New handle | Nothing breaks. Everything is keyed on the DID. |
| Date changed in the app | The envelope and the reminder are both updated. |
| Letter opened early | The nudge still goes out on the day, because rereading it then is still nice. The person can turn it off for that letter. |
| Letter opened on the day before 9 AM | The nudge is cancelled. |
| Letter deleted in the app | Both records and the reminder are removed. |
| Changed in another app | The server can't see it. The next visit compares envelopes with reminders and fixes dates and missing reminders. |
| Letter missing at the account host | The reminder is kept and the app says the letter is missing. It might have been deleted, or a host move might have left it behind, so the person decides. |
| Moved hosts | May leave Spaces behind. "Download my letters" gives a copy. |

## Which hosts support private Spaces (checked 2026-12-31)

| Host | Status | Basis |
|---|---|---|
| Bluesky | Yes | [Launch post](https://atproto.com/blog/the-spaces-public-beta-is-now-live); 4 hosts sampled, about 99% of accounts moved over on each |
| Eurosky, Northsky, Self Hosted Social | Yes or nearly done | Launch post; status pages |
| Blacksky | Unconfirmed | Named in the launch post, not on its status page |
| pds.crate.social | Yes | Answers Space calls |
| Other self-hosted | Depends | Reference server 0.6.0 or later; vlpds with `--spaces` |

Nobody has signed in or created a Space to test this. The app checks after sign-in with `com.atproto.space.listSpaces`: `MethodNotImplemented` means unsupported.

## Privacy wording

"Private, but not end-to-end encrypted. The company or person who runs your account host could technically read your letters."

## Before anything goes online

- [x] Buy talksoon.at (2026-12-31)
- [ ] Set up its DNS

Still needed: publishing the record types, reviewing sign-in and the service token, the DM account, an email provider, limits on confirmation emails, an unsubscribe link in each email, and deleting a person's data when they leave.

A shutdown plan, because letters can wait years: tell everyone with a waiting letter first, through the reminders they chose and in the app, with time to download their letters. The letters stay in their own accounts either way. People who chose no reminders would only see it in the app, so the app says this when both are off.
