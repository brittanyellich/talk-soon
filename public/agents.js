// The Copy button on the page about agents. The address is there without it.
const button = document.getElementById("copy");
const copied = document.getElementById("copied");
if (navigator.clipboard) button.hidden = false;
button.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(document.getElementById("address").textContent);
    copied.textContent = "Copied.";
  } catch {
    copied.textContent = "Select the address and copy it.";
  }
});
