// Runs before the page is drawn, so nothing flashes.
// Light or dark, if someone chose one. Otherwise the page follows their device.
try {
  const theme = localStorage.getItem("talksoon.theme");
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
} catch {
  // Storage is blocked. Follow the device.
}
