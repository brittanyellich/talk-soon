import { existsSync, readFileSync, writeFileSync } from "node:fs";

// Fakes. They keep and print what would be sent. Nothing leaves this computer.
export function createFakeSenders({ file, people, now, print = () => {} }) {
  let outbox = file && existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
  const save = () => file && writeFileSync(file, JSON.stringify(outbox), { mode: 0o600 });
  const canDm = (did) => people.find((p) => p.did === did)?.dms === "all";
  const deliver = (channel, { key, to, text }) => {
    outbox.push({ channel, key, to, text, at: now() });
    save();
    print(`[pretend ${channel === "dm" ? "Bluesky DM" : "email"} to ${to}] ${text}`);
  };
  const find = async (key) => outbox.some((m) => m.key === key);
  return {
    outbox: () => outbox,
    clear() {
      outbox = [];
      save();
    },
    dm: {
      canSend: async (did) => canDm(did),
      async send(message) {
        if (!canDm(message.to))
          throw Object.assign(new Error("MessagesDisabled"), {
            code: "MessagesDisabled",
            final: true,
          });
        deliver("dm", message);
      },
      find,
    },
    email: { send: async (message) => deliver("email", message), find },
  };
}
