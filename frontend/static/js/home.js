// Home page: create a jam or join one by code / invite link.

import { icon, logoSvg } from "./icons.js";
import { api, esc, navigate, parseJamCode, toast } from "./util.js";

export function renderHome(root) {
  document.body.classList.remove("jam-page");
  document.title = "YTJam - listen together";

  root.innerHTML = `
    <div class="home">
      <header class="home-nav">
        <a class="brand" href="/" data-link>
          ${logoSvg()}
          <span class="brand-name">YT<b>Jam</b></span>
        </a>
        <span class="home-nav-note"><i class="dot"></i>Shared queue · synced playback</span>
      </header>

      <main class="home-main">
        <section class="hero">
          <span class="hero-sticker" aria-hidden="true">no app · no sign-up<br /><b>just press play</b></span>
          <div class="hero-inner">
            <span class="hero-badge">${icon("headphones")} One link. Everyone adds. Everyone listens.</span>
            <h1>
              Never fight over<br />
              <em class="hero-mark">the aux<svg class="hero-squiggle" viewBox="0 0 300 22" preserveAspectRatio="none" aria-hidden="true"><path d="M5 15 C 40 5, 72 19, 108 11 S 172 3, 208 12 S 268 17, 295 8" fill="none" stroke="currentColor" stroke-width="7" stroke-linecap="round" /></svg></em>
              again.
            </h1>
            <p class="hero-sub">
              Create a jam, share the link, and let everyone drop songs from YouTube, Spotify and SoundCloud
              into one shared queue. Play, pause and skip stay in sync for the whole room.
            </p>

            <div class="hero-actions">
              <button id="createJamBtn" class="btn btn-primary btn-xl" type="button">
                ${icon("plus")} <span>Create a jam</span>
              </button>
            </div>

            <div class="join-row">
              <span class="join-or">or join with a code</span>
              <form id="joinForm" class="join-form" novalidate autocomplete="off">
                <input
                  id="joinInput"
                  class="input"
                  type="text"
                  placeholder="Invite link or code"
                  aria-label="Invite link or jam code"
                  autocapitalize="off"
                  spellcheck="false"
                  maxlength="120"
                />
                <button class="btn btn-ghost" type="submit">Join</button>
              </form>
            </div>

            <ul class="feature-chips">
              <li>YouTube search</li>
              <li>Spotify &amp; SoundCloud links</li>
              <li>Synced play / pause</li>
              <li>Reorder the queue</li>
              <li>Great on mobile</li>
            </ul>
          </div>
        </section>

        <section class="home-steps" aria-label="How it works">
          <div class="step">
            <span class="step-num">1</span>
            <h3>Create a jam</h3>
            <p>You get a private link like <code>/jam/k7f2qx9</code>. No account, no sign-up.</p>
          </div>
          <div class="step">
            <span class="step-num">2</span>
            <h3>Everyone adds songs</h3>
            <p>Search YouTube or paste Spotify, YouTube and SoundCloud links straight into the shared queue.</p>
          </div>
          <div class="step">
            <span class="step-num">3</span>
            <h3>Press play together</h3>
            <p>Play, pause and skip for everyone at once. Played songs stay above the line, up next below it.</p>
          </div>
        </section>
      </main>

      <footer class="home-foot">Hono + Bun · Go Fiber + SQLite · streams via spotify-downloader</footer>
    </div>
  `;

  const createBtn = root.querySelector("#createJamBtn");
  const joinForm = root.querySelector("#joinForm");
  const joinInput = root.querySelector("#joinInput");

  createBtn.addEventListener("click", async () => {
    if (createBtn.disabled) return;
    createBtn.disabled = true;
    const label = createBtn.querySelector("span");
    const original = label.textContent;
    label.textContent = "Creating your jam…";
    try {
      const data = await api("/jams", { method: "POST", body: {} });
      if (!data || !data.code)
        throw new Error("The server did not return a jam code");
      navigate(`/jam/${data.code}`);
    } catch (err) {
      toast(
        err.message || "Could not create a jam. Is the server running?",
        "error",
      );
      createBtn.disabled = false;
      label.textContent = original;
    }
  });

  joinForm.addEventListener("submit", (e) => {
    e.preventDefault();
    const code = parseJamCode(joinInput.value);
    if (!code || code.length < 4) {
      toast("Enter a jam code or paste an invite link", "error");
      joinInput.focus();
      return;
    }
    navigate(`/jam/${esc(code)}`);
  });
}
