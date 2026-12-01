// Applies the viewer's saved colour theme before the page is painted, so a
// dark page does not flash light first. It is a separate file because the
// page's security policy allows no inline script. dashboard.js has the
// switch that saves the choice.
(function () {
  try {
    var theme = localStorage.getItem('theme');
    if (theme === 'light' || theme === 'dark') {
      document.documentElement.setAttribute('data-theme', theme);
    }
  } catch (e) { /* storage blocked: follow the device */ }
})();
