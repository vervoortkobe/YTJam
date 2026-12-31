// Tiny client-side router: "/" → home, "/jam/<code>" → jam room.

import { renderHome } from "./js/home.js";
import { mountJam } from "./js/jam.js";
import { icon, logoSvg } from "./js/icons.js";
import { esc } from "./js/util.js";

const root = document.getElementById("app");
let cleanup = null;

function renderNotFound(code) {
  document.body.classList.remove("jam-page");
  document.title = "Page not found - YTJam";
  root.innerHTML = `
    <div class="state-screen">
      <div class="state-card">
        <div class="state-icon">${icon("music")}</div>
        <h1>Lost the beat</h1>
        <p>${code ? `We couldn't find a page at that address.` : `That page doesn't exist.`}</p>
        <div class="state-actions">
          <a class="btn btn-primary" href="/" data-link>Back to home</a>
        </div>
      </div>
    </div>
  `;
}

function route() {
  if (typeof cleanup === "function") {
    try {
      cleanup();
    } catch (err) {
      console.error("cleanup failed", err);
    }
    cleanup = null;
  }
  if (window.location.hash.startsWith("#/")) {
    history.replaceState({}, "", window.location.hash.slice(1));
  }
  const path = window.location.pathname.replace(/\/+$/, "") || "/";
  document.body.classList.remove("jam-page");
  window.scrollTo(0, 0);

  if (path === "/") {
    renderHome(root);
    return;
  }
  const match = path.match(/^\/jam\/([a-zA-Z0-9]{3,32})$/);
  if (match) {
    cleanup = mountJam(root, match[1].toLowerCase());
    return;
  }
  renderNotFound(path);
}

window.addEventListener("popstate", route);

// Internal links with [data-link] navigate without a full reload.
document.addEventListener("click", (e) => {
  const link = e.target.closest && e.target.closest("a[data-link]");
  if (!link) return;
  if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0)
    return;
  e.preventDefault();
  history.pushState({}, "", link.getAttribute("href"));
  route();
});

route();
