import * as art from "./email-art.js";
import { isDate } from "./shared/dates.js";

// The words and design of each email. Nothing here sends one: email-sender.js does.
// No email may include or hint at what a letter says.
export const SENDING_DOMAIN = "talksoon.at";
export const FROM = `Talk Soon <hello@${SENDING_DOMAIN}>`;

// Sent inside the email, so opening it never contacts a server.
const image = (name, content) => ({
  cid: `${name}@talksoon.at`,
  name: `${name}.png`,
  type: "image/png",
  content,
});
const LOGO = image("logo", art.LOGO);
const ERNEST = image("ernest", art.ERNEST);

const escape = (text) =>
  text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
// Throws unless it's https, or this computer.
export function link(url) {
  const { protocol, hostname, href } = new URL(url);
  if (protocol !== "https:" && !(protocol === "http:" && ["localhost", "127.0.0.1"].includes(hostname)))
    throw new Error("Email links must use https");
  return href;
}
const longDate = (date) =>
  new Intl.DateTimeFormat("en-US", { dateStyle: "long", timeZone: "UTC" })
    .format(new Date(`${date}T00:00:00Z`));

const SERIF = "Georgia, 'Times New Roman', serif";
const SANS = "-apple-system, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

// Styles are repeated on each element because some mail apps drop <style>.
// The classes are only for dark mode and phones.
function build({ subject, preview, title, picture, paragraphs, button, showLink, why, stop }) {
  const [label, url] = button;
  const small = `margin: 0 0 10px; font: 14px/1.6 ${SANS}; color: #685f50;`;
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escape(subject)}</title>
<style>
:root { color-scheme: light dark; }
@media (max-width: 480px) {
  .card { padding: 28px 22px !important; }
  .title { font-size: 24px !important; }
}
@media (prefers-color-scheme: dark) {
  .page { background: #1d1b18 !important; }
  .card { background: #292622 !important; border-color: #4a443a !important; }
  .ink { color: #f0e9dc !important; }
  .soft { color: #b9ae9b !important; }
  .link { color: #f0998c !important; }
  .button { background: #f0998c !important; }
  .button a { color: #2a100c !important; }
}
</style>
</head>
<body class="page" style="margin: 0; padding: 0; background: #f7f3ea;">
<div style="display: none; max-height: 0; overflow: hidden;">${escape(preview)}</div>
<table role="presentation" class="page" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#f7f3ea" style="background: #f7f3ea;">
<tr><td align="center" style="padding: 24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width: 560px;">
<tr><td class="card" align="center" bgcolor="#fffdf7" style="padding: 36px 40px; background: #fffdf7; border: 1px solid #d9cfbb; border-radius: 12px;">
<img class="link" src="cid:${LOGO.cid}" width="210" height="44" alt="Talk Soon" style="display: block; margin: 0 auto 28px; border: 0; font: bold 26px/44px ${SERIF}; color: #9c3328;">
${picture ? `<img class="soft" src="cid:${ERNEST.cid}" width="260" alt="Ernest the snail has a letter for you." style="display: block; margin: 0 auto 28px; border: 0; font: italic 16px/1.5 ${SERIF}; color: #685f50;">\n` : ""}<h1 class="ink title" style="margin: 0 0 16px; font: bold 30px/1.2 ${SERIF}; color: #2d2820;">${escape(title)}</h1>
${paragraphs.map((text) => `<p class="ink" style="margin: 0 0 16px; font: 17px/1.6 ${SERIF}; color: #2d2820;">${escape(text)}</p>`).join("\n")}
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin: 12px auto 0;">
<tr><td class="button" align="center" bgcolor="#9c3328" style="background: #9c3328; border-radius: 8px;"><a href="${escape(url)}" style="display: inline-block; padding: 14px 28px; font: bold 17px/1.3 ${SANS}; color: #ffffff; text-decoration: none;">${escape(label)}</a></td></tr>
</table>
${showLink ? `<p class="soft" style="margin: 24px 0 0; font: 14px/1.6 ${SANS}; color: #685f50; word-break: break-all;">Or paste this into your browser:<br><a class="link" href="${escape(url)}" style="color: #9c3328;">${escape(url)}</a></p>\n` : ""}</td></tr>
<tr><td align="center" style="padding: 24px 16px 0;">
${why.map((text) => `<p class="soft" style="${small}">${escape(text)}</p>`).join("\n")}
${stop ? `<p class="soft" style="${small}"><a class="link" href="${escape(stop)}" style="color: #9c3328;">Unsubscribe from these emails</a></p>\n` : ""}</td></tr>
</table>
</td></tr>
</table>
</body>
</html>
`;
  const text = [
    title,
    ...paragraphs,
    `${label}:\n${url}`,
    "--",
    ...why,
    stop && `Unsubscribe from these emails:\n${stop}`,
  ].filter(Boolean).join("\n\n") + "\n";
  return { from: FROM, subject, html, text, images: picture ? [LOGO, ERNEST] : [LOGO] };
}

const WHO = "Talk Soon keeps letters people write to their future selves.";

// Leave writtenOn out when the date isn't known.
export function letterReady({ openUrl, unsubscribeUrl, writtenOn, test = false }) {
  if (writtenOn != null && !isDate(writtenOn)) throw new Error("writtenOn must be YYYY-MM-DD");
  const stop = link(unsubscribeUrl);
  const email = build({
    subject: `${test ? "[Test] " : ""}Told you we'd talk soon.`,
    preview: "A letter from your past self is ready to open.",
    title: "Told you we'd talk soon.",
    picture: true,
    paragraphs: [
      writtenOn
        ? `You wrote yourself a letter on ${longDate(writtenOn)}. It's ready to open.`
        : "A letter from your past self is ready to open.",
    ],
    button: ["Open your letter", link(openUrl)],
    why: [
      `${WHO} You asked us to email this address when yours was ready, which may have been a while ago.`,
      "Your letter is in your own account. This email doesn't include any of it.",
    ],
    stop,
  });
  // For the mail app's own unsubscribe button. It only works with https.
  return stop.startsWith("https:")
    ? { ...email, headers: { "List-Unsubscribe": `<${stop}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" } }
    : email;
}

export function confirmEmail({ confirmUrl }) {
  return build({
    subject: "Confirm your email for Talk Soon",
    preview: "Then we can tell you when your letters are ready.",
    title: "Confirm your email",
    paragraphs: ["Confirm this address and we'll email you when a letter from your past self is ready to open."],
    button: ["Confirm your email", link(confirmUrl)],
    showLink: true,
    why: [
      "This link works for 24 hours.",
      `${WHO} Someone entered this address to get reminders. If it wasn't you, ignore this email. We'll delete the address after 24 hours.`,
    ],
  });
}

// Goes to the old address. Never include the new one.
export function addressChanged({ settingsUrl }) {
  return build({
    subject: "Your Talk Soon email address was changed",
    preview: "We won't send letter reminders to this address anymore.",
    title: "Your email address was changed",
    paragraphs: [
      "We won't send letter reminders to this address anymore. If you made this change, you're all set.",
      "If you didn't, someone else may be able to use your account. Change the password for the account you use with Talk Soon, then check your reminders.",
    ],
    button: ["Check your reminders", link(settingsUrl)],
    why: [`${WHO} You're getting this because reminders used to come to this address. This is the last email we'll send here unless it's added again.`],
  });
}
