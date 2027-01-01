// Runs before the page is drawn, so nothing flashes.
// Light or dark, if someone chose one. Otherwise the page follows their device.
try {
  const theme = localStorage.getItem("talksoon.theme");
  if (theme === "light" || theme === "dark") document.documentElement.dataset.theme = theme;
} catch {
  // Storage is blocked. Follow the device.
}
// The home page is at "#/". A visit with no page in the address shows it too,
// unless they're signed in: then app.js goes to their letters.
try {
  if (location.pathname === "/admin" || /^#\/./.test(location.hash) || (!location.hash && (sessionStorage.getItem("person") || localStorage.getItem("talksoon.person")))) document.documentElement.classList.add("in-app");
} catch {
  // app.js decides once it loads.
}
