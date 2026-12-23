/* Futurebank theme initializer + accessible light/dark toggle.
   Loaded synchronously in <head> so the theme is applied before first paint. */
(function () {
  "use strict";

  var STORAGE_KEY = "fb-theme";
  var root = document.documentElement;
  var media = null;
  try {
    media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  } catch (e) {
    media = null;
  }

  function storedTheme() {
    try {
      var value = window.localStorage.getItem(STORAGE_KEY);
      return value === "light" || value === "dark" ? value : null;
    } catch (e) {
      return null;
    }
  }

  function systemTheme() {
    return media && media.matches ? "dark" : "light";
  }

  function themeColor(theme) {
    return theme === "dark" ? "#0A1017" : "#F8F6F0";
  }

  function apply(theme, persist) {
    root.setAttribute("data-theme", theme);
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", themeColor(theme));
    if (persist) {
      try {
        window.localStorage.setItem(STORAGE_KEY, theme);
      } catch (e) {
        /* storage can be unavailable in private mode */
      }
    }
    syncToggles(theme);
  }

  function currentTheme() {
    return root.getAttribute("data-theme") === "dark" ? "dark" : "light";
  }

  function syncToggles(theme) {
    var buttons = document.querySelectorAll(".fb-theme-toggle");
    for (var i = 0; i < buttons.length; i += 1) {
      var button = buttons[i];
      var label = theme === "dark" ? "Switch to light mode" : "Switch to dark mode";
      button.setAttribute("aria-label", label);
      button.setAttribute("title", label);
      button.setAttribute("aria-pressed", theme === "dark" ? "true" : "false");
    }
  }

  function svgIcon(kind) {
    var ns = "http://www.w3.org/2000/svg";
    var svg = document.createElementNS(ns, "svg");
    svg.setAttribute("class", "fb-theme-toggle__" + kind);
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    svg.setAttribute("focusable", "false");
    var paths = [];
    if (kind === "sun") {
      paths = [
        ["circle", { cx: "12", cy: "12", r: "4" }],
        ["path", { d: "M12 2.5v2.2M12 19.3v2.2M4.4 4.4l1.6 1.6M18 18l1.6 1.6M2.5 12h2.2M19.3 12h2.2M4.4 19.6 6 18M18 6l1.6-1.6" }],
      ];
    } else {
      paths = [
        ["path", { d: "M20.2 14.3A8.4 8.4 0 0 1 9.7 3.8 8.5 8.5 0 1 0 20.2 14.3Z" }],
      ];
    }
    for (var j = 0; j < paths.length; j += 1) {
      var el = document.createElementNS(ns, paths[j][0]);
      var attrs = paths[j][1];
      for (var key in attrs) {
        if (Object.prototype.hasOwnProperty.call(attrs, key)) el.setAttribute(key, attrs[key]);
      }
      svg.appendChild(el);
    }
    return svg;
  }

  function makeToggle() {
    var button = document.createElement("button");
    button.type = "button";
    button.className = "fb-theme-toggle";
    button.appendChild(svgIcon("moon"));
    button.appendChild(svgIcon("sun"));
    button.addEventListener("click", function () {
      var next = currentTheme() === "dark" ? "light" : "dark";
      apply(next, true);
    });
    syncToggles(currentTheme());
    return button;
  }

  function mountOne(host, beforeSelector) {
    if (!host || host.querySelector(".fb-theme-toggle")) return;
    var toggle = makeToggle();
    if (beforeSelector) {
      var target = host.querySelector(beforeSelector);
      if (target && target.parentNode === host) {
        host.insertBefore(toggle, target);
        return;
      }
    }
    host.appendChild(toggle);
  }

  function mountToggles() {
    mountOne(document.querySelector(".home-header__actions"));
    mountOne(document.querySelector(".auth-brand"));
    mountOne(document.querySelector(".top__actions"));
    mountOne(document.querySelector(".admin-top"), "#topAvatar");
    if (!document.querySelector(".fb-theme-toggle")) {
      mountOne(document.body);
    }
  }

  apply(storedTheme() || systemTheme(), false);

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountToggles);
  } else {
    mountToggles();
  }

  if (media) {
    var onSystemChange = function () {
      if (!storedTheme()) apply(systemTheme(), false);
    };
    if (media.addEventListener) media.addEventListener("change", onSystemChange);
    else if (media.addListener) media.addListener(onSystemChange);
  }

  window.addEventListener("storage", function (event) {
    if (event.key !== STORAGE_KEY) return;
    var value = event.newValue;
    if (value === "light" || value === "dark") apply(value, false);
    else apply(systemTheme(), false);
  });

  window.addEventListener("pageshow", function () {
    apply(storedTheme() || systemTheme(), false);
  });
})();
