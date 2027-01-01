// The app's page as this site serves it. If the site can't send both DMs and
// emails, the page says what it can send, so it never offers or promises a
// reminder that won't come. The build uses this too, to know what to expect.
export function pageFor(html, canSend) {
  const ways = ["dm", "email"].filter((way) => canSend[way]);
  return ways.length === 2 ? html : html.replace("<html", `<html data-reminders="${ways.join(" ")}"`);
}
