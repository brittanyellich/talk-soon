// The home page's welcome letter, and the link to one of its answers.
const welcome = document.getElementById("welcome");
for (const button of document.querySelectorAll('[data-opens="welcome"]'))
  button.addEventListener("click", () => welcome.showModal());
welcome.addEventListener("click", (event) => {
  if (event.target.closest(".close, a")) welcome.close();
});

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
