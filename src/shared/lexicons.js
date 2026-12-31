import { ENVELOPE, LETTER, MAX_LETTER_BYTES, SPACE_TYPE } from "./names.js";

// Drafts for review. Nothing is published.
export const lexicons = [
  {
    lexicon: 1,
    id: SPACE_TYPE,
    defs: {
      main: {
        type: "space",
        key: "literal:self",
        title: "Talk Soon",
        description: "Letters a person has written to their future self.",
        collections: [ENVELOPE, LETTER],
      },
    },
  },
  {
    lexicon: 1,
    id: ENVELOPE,
    defs: {
      main: {
        type: "record",
        key: "any",
        description:
          "The outside of a letter. Says nothing about what's inside. The letter has the same record key. It counts as opened if it has openedAt, or if it has importedAt and opensOn is no later than the importedAt day in timeZone.",
        record: {
          type: "object",
          required: ["opensOn", "timeZone"],
          properties: {
            writtenAt: {
              type: "string",
              format: "datetime",
              description: "When it was written, if the exact time is known. Don't set writtenOn as well. If both are there, use this one. If neither is, the date is unknown.",
            },
            writtenOn: {
              type: "string",
              minLength: 10,
              maxLength: 10,
              description:
                "Calendar date it was written, YYYY-MM-DD, if only the day is known.",
            },
            opensOn: {
              type: "string",
              minLength: 10,
              maxLength: 10,
              description: "Calendar date, YYYY-MM-DD, in timeZone.",
            },
            timeZone: {
              type: "string",
              maxLength: 64,
              description: "IANA time zone name.",
            },
            openedAt: { type: "string", format: "datetime" },
            importedAt: {
              type: "string",
              format: "datetime",
              description:
                "When this letter was added by hand, after it had already been delivered. It never needs a reminder.",
            },
          },
        },
      },
    },
  },
  {
    lexicon: 1,
    id: LETTER,
    defs: {
      main: {
        type: "record",
        key: "any",
        description: "The letter's text. Read it only when the person opens it.",
        record: {
          type: "object",
          required: ["text"],
          properties: { text: { type: "string", maxLength: MAX_LETTER_BYTES } },
        },
      },
    },
  },
];
