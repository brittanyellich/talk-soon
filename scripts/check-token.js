// Finds out whether a Cloudflare token can read the live Worker. Some tokens for
// one Worker are good, but Cloudflare still won't let them read it.
//
//   node scripts/check-token.js
//
// It only reads, and saves nothing. The token is only ever in memory. This needs
// nothing installed. The deploy does the same check, before it uploads.

export const stop = (message) => Object.assign(new Error(message), { expected: true });

// Everything Wrangler reads in a deploy like ours. It reads `worker` after the
// upload, so a refusal there would stop it partway.
const READS = {
  service: "/workers/services/talk-soon",
  worker: "/workers/workers/talk-soon",
  ...Object.fromEntries(["settings", "deployments", "secrets", "bindings", "subdomain", "schedules"].map((name) => [name, `/workers/scripts/talk-soon/${name}`])),
};

// Asks Cloudflare one thing, and changes nothing. Answers the status, and the
// numbers of any errors. For the settings, also the name and type of each one, if
// it says. Plain ones come with what they're set to, so nothing else is kept.
export async function look(path, token) {
  const res = await fetch(`https://api.cloudflare.com/client/v4${path}`, {
    headers: { authorization: `Bearer ${token}` }, redirect: "error", signal: AbortSignal.timeout(30_000),
  });
  const body = await res.json().catch(() => ({}));
  const list = path.endsWith("/settings") && res.status === 200 ? body?.result?.bindings : undefined;
  const isClear = Array.isArray(list) && list.every((one) => typeof one?.name === "string" && typeof one.type === "string");
  return { status: res.status, ...(isClear && { bindings: list.map(({ name, type }) => ({ name, type })) }), codes: (Array.isArray(body?.errors) ? body.errors : []).map((error) => error?.code).filter(Number.isInteger) };
}

// Checks the token by itself first, and goes no further if that fails. So a
// typing mistake doesn't look like a refusal.
export async function tryToken(get, token, account) {
  // What went wrong isn't kept, because it could hold the token.
  const ask = async (name, path) => ({ name, ...await get(`/accounts/${account}${path}`, token).catch(() => ({ status: "no answer", codes: [] })) });
  const answers = [await ask("token", "/tokens/verify")];
  if (answers[0].status === 200) for (const [name, path] of Object.entries(READS)) answers.push(await ask(name, path));
  return answers;
}
export const lineFor = ({ name, status, codes }) => `${name}: ${[status, ...codes].join(", ")}`;

const isSilent = ({ status }) => status === "no answer";
const isBusy = ({ status }) => status === 429 || status >= 500;
const isRefused = ({ status, codes }) => status === 401 || status === 403 || codes.includes(10000);
// Cloudflare's codes for a Worker that was never deployed. Wrangler allows these here too.
const isNew = ({ name, status, codes }) => name === "deployments" && status === 404 && codes.some((code) => code === 10007 || code === 10090);

// What to tell the person, or nothing if the token can read all of it.
export function problemWith(answers) {
  const wrong = answers.filter((answer) => answer.status !== 200 && !isNew(answer));
  if (!wrong.length) return undefined;
  const isToken = wrong[0].name === "token";
  if (!isToken && wrong.some(isRefused)) return "Cloudflare refused the token. It's a real token for this account, but it can't read talk-soon.";
  if (wrong.every(isSilent)) return "Cloudflare didn't answer. Check the internet connection.";
  if (wrong.every((answer) => isBusy(answer) || isSilent(answer))) return "Cloudflare is busy or having a problem. This isn't about the token.";
  if (isToken) return "Cloudflare doesn't know this token in this account. One of them may be mistyped, or the token has ended.";
  return "Cloudflare gave an answer we didn't expect.";
}

export async function askForToken(ask) {
  const token = await ask("Cloudflare token (hidden): ", { hide: true });
  if (!/^[\x21-\x7e]+$/.test(token)) throw stop("The token is empty, or has something in it that isn't part of a token.");
  const account = await ask("Cloudflare account ID: ");
  if (!/^[0-9a-f]{32}$/.test(account)) throw stop("An account ID is 32 characters, all of them 0 to 9 or a to f.");
  return { token, account };
}

// Asks questions in the terminal. It shows nothing by itself from start to end,
// so something pasted too early doesn't show either. It's thrown away.
export function createTerminal({ input, output }) {
  if (!input.isTTY) throw stop("Run this in a Terminal window, and answer the questions yourself.");
  const stopped = new AbortController();
  let asking;
  const end = (error, text) => {
    const { resolve, reject, hide } = asking;
    asking = undefined;
    output.write(hide && !error ? "Got it.\n" : "\n");
    if (error) reject(error);
    else resolve(text.trim());
  };
  const giveUp = () => {
    if (asking) end(stop("You stopped it."));
    stopped.abort(stop("You stopped it."));
  };
  const read = (chunk) => {
    const text = chunk.replace(/\x1b(\[[0-9;?]*[@-~]|.)?/g, ""); // Arrow keys and so on.
    for (let i = 0; i < text.length; i++) {
      const key = text[i];
      if (key === "\x03" || (key === "\x04" && asking)) return giveUp(); // Control-C and Control-D.
      if (!asking) continue;
      if (key === "\r" || key === "\n")
        return end(text.slice(i).trim() ? stop("That was more than one line. Paste one line at a time.") : undefined, asking.text);
      if (key === "\x7f" || key === "\b") {
        if (asking.text && !asking.hide) output.write("\b \b");
        asking.text = asking.text.slice(0, -1);
      } else if (key >= " ") {
        asking.text += key;
        if (!asking.hide) output.write(key);
      }
    }
  };
  input.setRawMode(true);
  input.setEncoding("utf8");
  input.on("data", read);
  input.on("end", giveUp);
  return {
    signal: stopped.signal,
    ask(question, { hide = false } = {}) {
      if (stopped.signal.aborted) return Promise.reject(stopped.signal.reason);
      output.write(question);
      return new Promise((resolve, reject) => { asking = { text: "", hide, resolve, reject }; });
    },
    close() {
      input.off("data", read);
      input.off("end", giveUp);
      input.setRawMode(false);
      input.pause();
    },
  };
}

if (import.meta.main) {
  let terminal;
  try {
    terminal = createTerminal({ input: process.stdin, output: process.stdout });
    const { token, account } = await askForToken(terminal.ask);
    console.log("Checking the token...");
    const answers = await tryToken(look, token, account);
    for (const answer of answers) console.log(lineFor(answer));
    console.log(`\n${problemWith(answers) ?? "The token can read talk-soon: OK"}`);
  } catch (error) {
    console.error(`\nSTOPPED. ${error.expected ? error.message : "Something went wrong."}`);
    process.exitCode = 1;
  } finally {
    terminal?.close();
  }
}
