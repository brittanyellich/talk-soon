// Runs before the page is drawn, so nothing flashes.
// Light or dark, if someone chose one. Otherwise the page follows their device.
try {
  const theme = localStorage.getItem("talksoon.theme");
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
} catch {
  // Storage is blocked. Follow the device.
}
// The home page is only for people who aren't signed in and asked for no other page.
try {
  if (sessionStorage.getItem("person") || /^#\/./.test(location.hash)) document.documentElement.classList.add("in-app");
} catch {
  // app.js decides once it loads.
}
