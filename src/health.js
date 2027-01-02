// Whether reminders are going out on time. This runs on Cloudflare too, so
// nothing here is only for Node.
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;

const isTime = (value) => Number.isFinite(value) && value > 0;

// Everything here is a number of milliseconds or a time, except `restoring`:
//   office, ledger   how long each took to answer. Leave it out if it didn't
//   alarm            when the alarm is set for, or was set for if it's running
//                    now. null if there isn't one
//   tidied           when the daily tidy last finished. null if it never has
//   oldestWaiting    when the oldest reminder that hasn't been sent was due,
//                    whatever it's waiting for. null if none are waiting
//   restoring        true if a restore is unfinished
//   paused           when sending was paused for everyone. null if it's on
//
// `status` and `text` are for everyone. `reasons` are only for Admin. Anything
// left out counts as a problem, so a mistake can't look like good news.
export function checkHealth({ now, office, ledger, alarm, tidied, oldestWaiting, restoring, paused }) {
  const reasons = [];
  const answered = (took) => Number.isFinite(took) && took >= 0 && took <= 5 * SECOND;
  if (!answered(office)) reasons.push("The office didn't answer within 5 seconds.");
  if (!answered(ledger)) reasons.push("The ledger didn't answer within 5 seconds.");
  // If one of them didn't answer, that's why the rest is missing.
  const bothAnswered = reasons.length === 0;
  const unknown = (what) => bothAnswered && reasons.push(`We couldn't check ${what}.`);

  if (!isTime(now)) reasons.push("We couldn't check the time.");

  if (alarm === null) reasons.push("No alarm is set.");
  else if (!isTime(alarm)) unknown("the alarm");
  else if (now - alarm > 10 * MINUTE) reasons.push("The alarm is more than 10 minutes late.");

  if (tidied === null) reasons.push("The daily tidy has never finished.");
  else if (!isTime(tidied)) unknown("the daily tidy");
  else if (now - tidied > 26 * HOUR) reasons.push("The daily tidy hasn't finished in the last 26 hours.");

  if (oldestWaiting !== null) {
    if (!isTime(oldestWaiting)) unknown("for late reminders");
    // After a day, a pause may have been forgotten.
    else if (now - oldestWaiting > 30 * MINUTE && !(now - paused <= 24 * HOUR)) reasons.push("A reminder is more than 30 minutes late.");
  }

  if (restoring === true) reasons.push("A restore is unfinished.");
  else if (restoring !== false) unknown("for an unfinished restore");

  return reasons.length
    ? { status: 503, text: "running late", reasons }
    : { status: 200, text: isTime(paused) ? "OK, but sending is paused" : "OK", reasons };
}
