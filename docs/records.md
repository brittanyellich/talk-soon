# Talk Soon records

Letters live in the person's own account, so any app they allow can deliver them. This is a draft; nothing is published yet.

## Where they are

One private Space per person: `at:space/<their DID>/at.talksoon.space/self`, using `com.atproto.personalspace.policy`.

Each letter is two records with the same key:

| Record | Fields |
|---|---|
| `at.talksoon.envelope` | `writtenAt`, `opensOn` (YYYY-MM-DD), `timeZone` (IANA name), optional `openedAt` |
| `at.talksoon.letter` | `text` |

The full definitions are in [lexicons.js](../src/shared/lexicons.js).

## Delivering them from another app

1. Ask for permission to read the `at.talksoon.space` Space type. To deliver letters you only need envelopes.
2. List with `collection=at.talksoon.envelope`. Leaving `collection` out also returns letter text.
3. A letter opens at the start of `opensOn` in `timeZone`. Work that out close to the day, because time zone rules change.
4. Don't send letter text in a notification.
5. Set `openedAt` the first time the person opens a letter, and leave it alone after that.

## Avoiding two deliveries

Records don't say which app delivers them. Before your app starts, ask the person to choose **Turn off delivery** under Reminders in Talk Soon. It stops every DM and email and keeps their letters where they are.
