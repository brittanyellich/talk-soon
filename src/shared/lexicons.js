import { ENVELOPE, LETTER, MAX_LETTER_BYTES, SPACE_TYPE } from "./names.js";

// These are published from the talksoon.at account, and people have letters that
// use them. Only new optional fields can be added. Required fields, types, names,
// keys and lengths stay as they are. A change here isn't published by itself.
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
          `The outside of a letter. Says nothing about what's inside. The ${LETTER} record has the same record key. The key says nothing about when it was written. It counts as opened if it has openedAt, or if it has importedAt and opensOn is no later than the importedAt day in timeZone. When you update one, keep any fields you don't recognize.`,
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
              description: "Calendar date, YYYY-MM-DD, in timeZone. The letter opens when that day starts.",
            },
            timeZone: {
              type: "string",
              maxLength: 64,
              description: "IANA time zone name.",
            },
            openedAt: {
              type: "string",
              format: "datetime",
              description: "When the person first opened it. Set it once and don't change it.",
            },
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
        description: `The words of a letter. The ${ENVELOPE} record has the same record key. Read it only when the person opens it.`,
        record: {
          type: "object",
          required: ["text"],
          properties: {
            text: {
              type: "string",
              maxLength: MAX_LETTER_BYTES,
              description: "Plain text. Keep the line breaks. Show it as written, not as Markdown or HTML.",
            },
          },
        },
      },
    },
  },
];
