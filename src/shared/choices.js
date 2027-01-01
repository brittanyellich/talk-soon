// Saves how someone wants to be reminded. Turning something off goes first and
// never waits for anything else, because turning DMs on asks Bluesky, and that
// can fail. Each part is tried even if another one fails.
//
// `want` is what they chose. Its `email` is an address, "" if they left it blank, or
// false. `now` is the last thing the server told us, and `can` is what this site can
// send. What they chose before is kept for a way that's missing for now. `resend`
// sends an unconfirmed address a new link. `instead` says what they can do when
// something they asked for can't be turned on. It's given the ways that failed ("dm",
// "email" or both), whether they asked for another way too, and the address we still
// have if they were changing it. Without it, they're told to try again later if it's
// paused.
// Gives what the server has now, what to tell them if anything failed, and `unsent`:
// an address we saved that may not have been sent its link.
export async function saveChoices({ api, can, want, now, resend = false, instead }) {
  const done = [];
  const failed = [];
  const paused = new Set(); // So it's only said once, if it's about both.
  const notOn = new Set();
  let heard = false;
  let unsent = null;
  const part = async (request, didIt, couldNot, turnsOn) => {
    try {
      const before = now;
      now = await api(...request);
      heard = true;
      if (before.dm !== now.dm || before.email !== now.email) done.push(didIt);
    } catch (error) {
      if (turnsOn) notOn.add(turnsOn);
      if (error.code === "Paused") paused.add(error.message);
      else failed.push(`${couldNot} ${error.message}`);
    }
  };
  const removeEmail = () => part(["DELETE", "/api/email"], "Your email address is removed.", "We couldn't remove your email address.");

  if (can.dm && !want.dm) await part(["PUT", "/api/dm", { on: false }], "DMs are off.", "We couldn't turn DMs off.");
  // Blank means they want email, so the address they have stays.
  const noEmail = can.email && want.email === false;
  const hadEmail = !!now.email;
  if (noEmail && hadEmail) await removeEmail();
  // Another tab may have changed something since this page opened.
  if (!heard)
    try {
      now = await api("GET", "/api/settings");
      heard = true;
    } catch {}
  // If we can't tell whether there's an address, it's removed to be sure.
  if (noEmail && !hadEmail && (now.email || !heard)) await removeEmail();
  if (can.email && want.email === "") failed.push("Add an email address, or turn email off.");
  if (can.email && want.email && (resend || want.email !== now.email))
    try {
      const before = now.email;
      now = await api("PUT", "/api/email", { email: want.email });
      heard = true;
      if (before !== now.email) done.push("Your email address is saved.");
    } catch (error) {
      // The address is saved before its link is sent, so it may be there anyway.
      let known = true;
      if (error.status !== 400)
        try {
          now = await api("GET", "/api/settings");
          heard = true;
        } catch {
          known = false;
        }
      const saved = known && now.email === want.email;
      // Confirmed is all they wanted, whatever went wrong on the way.
      if (!saved || !now.emailConfirmed) {
        if (saved) unsent = want.email;
        // A typo is for them to fix.
        if (error.status !== 400) notOn.add("email");
        if (saved) done.push("Your email address is saved, but it isn't confirmed yet.");
        if (error.code === "Paused") paused.add(error.message);
        else failed.push(saved ? error.message
          : `${known ? "We couldn't save your email address." : "We're not sure we saved your email address."} ${error.message}`);
      }
    }
  // Only when it's a change, because this is the one that asks Bluesky.
  if (can.dm && want.dm && !(heard && now.chosen && now.dm))
    await part(["PUT", "/api/dm", { on: true }], "DMs are on.", "We couldn't turn DMs on.", "dm");
  failed.push(...paused);
  if (instead && notOn.size) {
    const ways = ["dm", "email"].filter((way) => notOn.has(way));
    failed.push(instead(ways, ["dm", "email"].some((way) => want[way] && !notOn.has(way)),
      notOn.has("email") && now.email !== want.email ? now.email : null));
  } else if (paused.size) failed.push("Try again later.");
  return { settings: now, unsent, problem: failed.length ? [...done, ...failed].join(" ") : null };
}

// For sealing a letter. It isn't sealed without a reminder they asked for, so this
// says how to seal it anyway. Turning email off is for every letter and removes the
// address they have, so if they were only changing it, they can put it back.
export function sealWithout(refused, another, address) {
  if (address) return `To seal this letter, ${refused.includes("dm") ? "untick Bluesky DM and " : ""}change your email address back to ${address}.`;
  const names = { dm: "Bluesky DM", email: "Email" };
  const without = !another ? "a reminder" : refused.includes("dm") ? "a DM" : "an email";
  return `Untick ${refused.map((way) => names[way]).join(" and ")} to seal this letter without ${without}.`;
}
