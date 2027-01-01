// The home page's welcome letter, and the link to one of its answers.
const welcome = document.getElementById("welcome");
for (const button of document.querySelectorAll('[data-opens="welcome"]'))
  button.addEventListener("click", () => welcome.showModal());
welcome.addEventListener("click", (event) => {
  if (event.target.closest(".close, a")) welcome.close();
});

// Set by our server if this site can't send every kind of reminder.
const { reminders } = document.documentElement.dataset;
if (reminders != null) {
  document.getElementById("how-we-remind").textContent = reminders
    ? "When it's ready, we'll send you a reminder, if you'd like one. Reminders never include what you wrote."
    : "We can't send reminders yet, so come back on the day to open your letter.";
  document.getElementById("when-it-comes").textContent = reminders
    ? "When the day comes, we'll send you a reminder. Want it to be a surprise? Turn reminders off in Settings, and your letter will wait here until you wander back."
    : "We can't send reminders yet, so your letter will wait here until you wander back.";
}

const answer = document.getElementById("who-can-read");
const showAnswer = () => {
  answer.open = true;
  answer.scrollIntoView({ block: "center" });
  answer.querySelector("summary").focus({ preventScroll: true });
};
document.getElementById("who-link").addEventListener("click", (event) => {
  // Leave "open in a new tab" alone. It works from the address, below.
  if (event.metaKey || event.ctrlKey || event.shiftKey) return;
  event.preventDefault();
  showAnswer();
});
if (location.hash === "#who-can-read") showAnswer();
