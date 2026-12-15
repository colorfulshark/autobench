// Apply the saved preference before the stylesheet paints the first dialog.
(() => {
  const key = "autobench-theme";
  const system = window.matchMedia("(prefers-color-scheme: dark)");
  const root = document.documentElement;
  const chromeColor = document.querySelector('meta[name="theme-color"]');
  let preference;
  try {
    preference = localStorage.getItem(key);
  } catch {
    // Storage can be unavailable in restricted browsing contexts.
  }

  function applyTheme() {
    const dark = preference === "dark" || (preference !== "light" && system.matches);
    root.dataset.theme = dark ? "dark" : "light";
    chromeColor.content = dark ? "#181818" : "#eaf1fc";
    for (const toggle of document.querySelectorAll("[data-theme-toggle]")) {
      toggle.checked = dark;
    }
  }

  applyTheme();
  system.addEventListener("change", applyTheme);
  document.addEventListener("DOMContentLoaded", () => {
    applyTheme();
    for (const toggle of document.querySelectorAll("[data-theme-toggle]")) {
      toggle.addEventListener("change", () => {
        preference = toggle.checked ? "dark" : "light";
        applyTheme();
        try {
          localStorage.setItem(key, preference);
        } catch {
          // The preference still applies for this page visit.
        }
      });
    }
  });
})();
