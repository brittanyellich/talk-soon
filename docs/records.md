# Talk Soon records

Letters live in the person's own account, so any app they allow can deliver them. The format is settled and published.

## Where they are

One private Space per person: `at:space/<their DID>/at.talksoon.space/self`, using `com.atproto.personalspace.policy`.

Each letter is two records with the same key. Don't sort by key: letters written with an agent have keys that say nothing about when they were written.

| Record | Fields |
|---|---|
| `at.talksoon.envelope` | `opensOn` (YYYY-MM-DD), `timeZone` (IANA name), and optional `writtenAt`, `openedAt`, `writtenOn`, `importedAt` |
| `at.talksoon.letter` | `text`, up to 100,000 bytes of plain text |

Every letter needs `opensOn` and `timeZone`. Show `text` as written, not as Markdown or HTML.

A letter counts as opened if it has `openedAt`, or if it has `importedAt` and `opensOn` is no later than the `importedAt` day in `timeZone`.

`importedAt` is when the person added a letter by hand after it had already been delivered somewhere else. Its `opensOn` is the day it was delivered, and `timeZone` is the person's own when they added it. Don't add `openedAt` to it, and never send a reminder for it. If `opensOn` is later than the day it was added, treat it as sealed.

Use `writtenAt` when the exact time is known and `writtenOn` when only the day is. Never write both. If a letter has both, use `writtenAt`. If it has neither, the date is unknown, so don't show one.

The full definitions are in [lexicons.js](../src/shared/lexicons.js). They're also published as `com.atproto.lexicon.schema` records on the talksoon.at account, so apps can look them up by name.

## What can change

We only add optional fields. Names, required fields, types and length limits stay the same, so a letter saved today can still be read later. Ignore any field you don't recognize, and keep it when you update a record. Account hosts may not check these records, so be ready for a date or time zone you can't read.

## Delivering them from another app

1. Ask for permission to read the `at.talksoon.space` Space type. To deliver letters you only need envelopes, but permission covers the whole Space, so your app could read the letters too. Tell people that.
2. List with `collection=at.talksoon.envelope`. Leaving `collection` out also returns letter text.
3. A letter opens at the start of `opensOn` in `timeZone`. Work that out close to the day, because time zone rules change.
4. Don't send letter text in a notification.
5. Set `openedAt` the first time the person opens a letter, and leave it alone after that.

## Avoiding two deliveries

Records don't say which app delivers them. Before your app starts, ask the person to choose **Turn off delivery** under Reminders in Talk Soon. It stops every DM and email and keeps their letters where they are.
