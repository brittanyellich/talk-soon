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
        key: "tid",
        description:
          "The outside of a sealed letter. Says nothing about what's inside. The letter has the same record key.",
        record: {
          type: "object",
          required: ["writtenAt", "opensOn", "timeZone"],
          properties: {
            writtenAt: { type: "string", format: "datetime" },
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
        key: "tid",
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
