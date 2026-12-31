// Jam room: shared queue, synced playback, add-by-search / add-by-link, editing.

import { icon, logoSvg } from "./icons.js";
import {
  api,
  apiUrl,
  esc,
  fmtMs,
  fmtTime,
  frontendBase,
  prefersReducedMotion,
  storageGet,
  storageSet,
  toast,
} from "./util.js";

const POLL_MS = 1000;
const DRIFT_LIMIT_S = 2.5;
const AUDIO_RETRY_MS = 12000;
const FLASH_MS = 1800;
const SILENT_WAV =
  "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=";

/* ==========================================================================
   Lifecycle
   ========================================================================== */

export function mountJam(root, code) {
  const S = createState(root, code);
  document.body.classList.add("jam-page");
  document.title = `Jam ${code} · YTJam`;
  root.innerHTML = loadingTemplate();

  initAudio(S);
  bindDocumentListeners(S);
  pollNow(S);

  S.tickTimer = setInterval(() => tick(S), 250);
  return () => destroy(S);
}

function createState(root, code) {
  return {
    code,
    root,
    state: null,
    loading: true,
    notFound: false,
    loadError: "",
    connected: true,
    clockOffset: 0,
    destroyed: false,
    shellReady: false,
    pollTimer: null,
    pollInFlight: false,
    tickTimer: null,

    // queue rendering
    listKey: "",
    prevIds: null,
    flashIds: new Set(),
    busyTrackId: null,
    deletingIds: new Set(),
    optimisticOrder: null,

    // edit source
    editing: { trackId: null, draft: "", busy: false, error: "" },
    drag: null,

    // playback / audio
    audio: null,
    audioKey: null,
    audioFailed: null,
    audioFailures: 0,
    audioRetryTimer: null,
    audioUnlocked: false,
    audioStalled: false,
    needsGesture: false,
    pendingSeekMs: null,
    volume: 0.8,
    muted: false,
    seeking: null,
    endBusy: false,
    endCooldownUntil: 0,
    lastDriftCheck: 0,

    // add panel
    addTab: "search",
    sheetOpen: false,
    search: {
      q: "",
      loading: false,
      error: "",
      results: [],
      seq: 0,
      abort: null,
      timer: null,
      added: {},
      pending: {},
    },
    link: {
      url: "",
      busy: false,
      jobId: null,
      progress: null,
      error: "",
      result: null,
      pollTimer: null,
      pending: {},
      added: new Set(),
      addingAll: false,
      netFails: 0,
    },

    docAbort: new AbortController(),
  };
}

function loadingTemplate() {
  return `<div class="state-screen"><div class="state-loading"><span class="spinner"></span><span>Joining the jam…</span></div></div>`;
}

function renderStateScreen(S) {
  if (S.shellReady) return;
  if (S.loading) {
    S.root.innerHTML = loadingTemplate();
    return;
  }
  if (S.notFound) {
    S.root.innerHTML = `
      <div class="state-screen">
        <div class="state-card">
          <div class="state-icon">${icon("music")}</div>
          <h1>This jam doesn't exist</h1>
          <p>The code <b>${esc(S.code)}</b> doesn't match any jam. Double-check the link, or start a fresh one and invite your friends.</p>
          <div class="state-actions">
            <a class="btn btn-primary" href="/" data-link>Start your own jam</a>
            <button class="btn btn-ghost" type="button" data-action="retry">Try again</button>
          </div>
        </div>
      </div>`;
  } else {
    S.root.innerHTML = `
      <div class="state-screen">
        <div class="state-card">
          <div class="state-icon">${icon("alert")}</div>
          <h1>Can't reach the jam</h1>
          <p>${esc(S.loadError || "The server did not answer. Check that the backend is running, then try again.")}</p>
          <div class="state-actions">
            <button class="btn btn-primary" type="button" data-action="retry">Try again</button>
            <a class="btn btn-ghost" href="/" data-link>Go home</a>
          </div>
        </div>
      </div>`;
  }
  const retry = S.root.querySelector('[data-action="retry"]');
  if (retry) {
    retry.addEventListener("click", () => {
      if (S.notFound) {
        S.notFound = false;
      }
      S.loading = true;
      S.loadError = "";
      renderStateScreen(S);
      pollNow(S);
    });
  }
}

function destroy(S) {
  S.destroyed = true;
  clearTimeout(S.pollTimer);
  clearInterval(S.tickTimer);
  clearTimeout(S.search.timer);
  clearTimeout(S.link.pollTimer);
  try {
    S.search.abort?.abort();
  } catch {}
  S.docAbort.abort();
  teardownAudio(S);
  S.root.innerHTML = "";
}

/* ==========================================================================
   Sync / polling
   ========================================================================== */

async function pollNow(S) {
  if (S.destroyed || S.pollInFlight) return;
  S.pollInFlight = true;
  try {
    const data = await api(`/jams/${S.code}`);
    if (S.destroyed) return;
    if (!S.shellReady) {
      S.loading = false;
      S.notFound = false;
      S.clockOffset = data.now - Date.now();
      S.connected = true;
      S.state = data;
      ensureShell(S);
      onStateChanged(S, { initial: true });
    } else {
      applyServerState(S, data);
    }
  } catch (err) {
    if (S.destroyed) return;
    if (err.status === 404 && S.shellReady) {
      // The jam disappeared mid-session - stop playback and tell the user.
      clearTimeout(S.link.pollTimer);
      teardownAudio(S);
      S.shellReady = false;
      S.state = null;
      S.notFound = true;
      S.connected = false;
      S.loading = false;
      S.loadError = "";
      renderStateScreen(S);
      return;
    }
    if (err.status === 404) {
      S.notFound = true;
      S.loading = false;
      S.connected = false;
      renderStateScreen(S);
      return; // stop polling: the jam really doesn't exist
    }
    S.connected = false;
    if (!S.shellReady) {
      S.loading = false;
      S.loadError = err.message || "Could not reach the server";
      renderStateScreen(S);
    } else {
      updateConnectionUI(S);
    }
  } finally {
    S.pollInFlight = false;
    if (!S.destroyed && !S.notFound)
      schedulePoll(S, S.connected ? POLL_MS : 2000);
  }
}

function schedulePoll(S, delay) {
  clearTimeout(S.pollTimer);
  S.pollTimer = setTimeout(() => {
    if (S.destroyed || S.notFound) return;
    if (document.hidden) {
      schedulePoll(S, 1200);
      return;
    }
    pollNow(S);
  }, delay);
}

function applyServerState(S, data) {
  if (S.destroyed || !data) return false;
  S.connected = true;
  S.clockOffset = data.now - Date.now();
  const prev = S.state;
  if (prev && data.rev < prev.rev) {
    // A slow response from an older request: never let it roll the UI back.
    updateConnectionUI(S);
    return false;
  }
  if (prev && data.rev === prev.rev) {
    S.state = data;
    updateConnectionUI(S);
    return false;
  }
  S.state = data;
  updateConnectionUI(S);
  onStateChanged(S, { prev });
  return true;
}

function ensureShell(S) {
  if (S.shellReady) return;
  S.root.innerHTML = shellTemplate(S);
  S.shellReady = true;
  S.listKey = "";
  S.prevIds = null;
  bindShellEvents(S);
  renderSearchResults(S);
  renderLinkResults(S);
}

function shellTemplate(S) {
  return `
    <div class="jam">
      <header class="jam-head">
        <a class="brand" href="/" data-link aria-label="YTJam home">
          ${logoSvg()}
          <span class="brand-name">YT<b>Jam</b></span>
        </a>
        <div class="jam-head-right">
          <button class="code-chip" id="copyLinkBtn" type="button" title="Copy invite link" aria-label="Copy invite link">
            <span class="code-label">JAM</span>
            <span class="code-value">${esc(S.code)}</span>
            ${icon("copy")}
          </button>
          <span class="conn" id="connBadge" title="Connection status"><i class="conn-dot"></i><span id="connText">Live</span></span>
        </div>
      </header>

      <main class="jam-main">
        <section class="playlist panel" aria-label="Shared queue">
          <div class="playlist-head">
            <div class="playlist-title-wrap">
              <h1 class="panel-title">Shared queue</h1>
              <p class="panel-sub" id="queueInfo">Loading…</p>
            </div>
            <button class="btn btn-primary btn-sm add-trigger" id="openSheetBtn" type="button">${icon("plus")} Add songs</button>
          </div>
          <div class="playlist-scroll" id="playlistScroll">
            <div class="track-list" id="trackList"></div>
          </div>
        </section>

        <aside class="add-panel panel" id="addPanel" aria-label="Add songs">
          <div class="add-head">
            <h2 class="panel-title">Add songs</h2>
            <button class="icon-btn sheet-close" id="closeSheetBtn" type="button" aria-label="Close add songs">${icon("x")}</button>
          </div>
          <div class="tabs" role="tablist" aria-label="Add songs method">
            <button class="tab is-active" type="button" role="tab" aria-selected="true" data-tab="search">${icon("youtube")} YouTube search</button>
            <button class="tab" type="button" role="tab" aria-selected="false" data-tab="link">${icon("link")} Paste a link</button>
          </div>
          <div class="tab-body" id="tabSearch" role="tabpanel">
            <form class="search-form" id="searchForm" autocomplete="off" role="search">
              <span class="input-icon">${icon("search")}</span>
              <input class="input" id="searchInput" type="search" placeholder="Search songs on YouTube…" aria-label="Search YouTube" enterkeyhint="search" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="120" />
              <button class="search-clear" id="searchClear" type="button" aria-label="Clear search" hidden>${icon("x")}</button>
            </form>
            <div class="result-scroll" id="searchResults"></div>
          </div>
          <div class="tab-body" id="tabLink" role="tabpanel" hidden>
            <form class="link-form" id="linkForm" autocomplete="off">
              <div class="input-wrap">
                <span class="input-icon">${icon("link")}</span>
                <input class="input" id="linkInput" type="url" inputmode="url" placeholder="Spotify, YouTube or SoundCloud link" aria-label="Paste a Spotify, YouTube or SoundCloud link" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="2000" />
                <button class="search-clear link-clear" id="linkClear" type="button" aria-label="Clear link" hidden>${icon("x")}</button>
              </div>
              <button class="btn btn-primary" id="linkSubmit" type="submit">Fetch</button>
            </form>
            <div class="result-scroll" id="linkResults"></div>
          </div>
        </aside>
      </main>

      <button class="fab" id="fabAdd" type="button" aria-label="Add songs">${icon("plus")}</button>
      <div class="sheet-backdrop" id="sheetBackdrop"></div>

      <footer class="player is-empty" id="player" aria-label="Player">
        <button class="listen-banner" id="listenBanner" type="button" hidden>${icon("headphones")}<span>Tap to listen - playback is live</span></button>
        <div class="player-inner">
          <div class="player-now">
            <div class="player-cover cover is-empty" id="playerCover">
              <span class="cover-fallback">${icon("music")}</span>
              <img id="playerCoverImg" alt="" hidden />
            </div>
            <div class="player-meta">
              <div class="player-title" id="playerTitle">Nothing playing</div>
              <div class="player-artist" id="playerArtist">Add a song and press play</div>
            </div>
          </div>
          <div class="player-center">
            <div class="player-controls">
              <button class="ctrl" id="prevBtn" type="button" aria-label="Previous song" disabled>${icon("prev")}</button>
              <button class="ctrl ctrl-play" id="playBtn" type="button" aria-label="Play" disabled><span class="ctrl-play-icon" id="playIcon">${icon("play")}</span></button>
              <button class="ctrl" id="nextBtn" type="button" aria-label="Next song" disabled>${icon("next")}</button>
            </div>
            <div class="player-progress">
              <span class="time" id="timeCur">0:00</span>
              <div class="progress is-disabled" id="progress" role="slider" tabindex="0" aria-label="Seek in song" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" aria-valuetext="0:00">
                <div class="progress-track">
                  <div class="progress-fill" id="progressFill"></div>
                  <div class="progress-thumb" id="progressThumb"></div>
                </div>
              </div>
              <span class="time" id="timeDur">0:00</span>
            </div>
          </div>
          <div class="player-side">
            <button class="icon-btn" id="muteBtn" type="button" aria-label="Mute">${icon("volume")}</button>
            <input class="volume" id="volume" type="range" min="0" max="1" step="0.01" value="0.8" aria-label="Volume" />
          </div>
        </div>
      </footer>
    </div>`;
}

function onStateChanged(S, { initial = false, prev = null } = {}) {
  if (!S.shellReady || !S.state) return;
  renderPlaylist(S, { initial });
  updateRowStates(S);
  updateHeaderInfo(S);
  updatePlayerBar(S);
  updateProgressUI(S);
  syncAudio(S);
}

function updateConnectionUI(S) {
  const badge = S.root.querySelector("#connBadge");
  const text = S.root.querySelector("#connText");
  if (!badge || !text) return;
  badge.classList.toggle("is-offline", !S.connected);
  text.textContent = S.connected ? "Live" : "Reconnecting…";
}

function updateHeaderInfo(S) {
  const info = S.root.querySelector("#queueInfo");
  if (!info || !S.state) return;
  const tracks = S.state.tracks;
  const played = tracks.filter((t) => t.played).length;
  const upcoming = tracks.length - played;
  if (tracks.length === 0) {
    info.textContent = "No songs yet - add the first one";
    return;
  }
  const songs = `${tracks.length} ${tracks.length === 1 ? "song" : "songs"}`;
  info.textContent = `${songs} · ${played} played · ${upcoming} up next`;
}

/* ==========================================================================
   Queue rendering
   ========================================================================== */

function coverImgHtml(url) {
  const img = url
    ? `<img src="${esc(url)}" alt="" loading="lazy" decoding="async" referrerpolicy="no-referrer" onerror="this.style.display='none'">`
    : "";
  return `<span class="cover-fallback">${icon("music")}</span>${img}`;
}

function emptyQueueHtml() {
  return `
    <div class="queue-empty">
      <div class="queue-empty-icon">${icon("music")}</div>
      <h3>The queue is empty</h3>
      <p>Search YouTube or paste a Spotify, YouTube or SoundCloud link. Everyone with this link sees the same queue.</p>
      <button class="btn btn-primary" type="button" data-act="open-add">${icon("plus")} Add the first song</button>
    </div>`;
}

function dividerHtml(playedCount, upcomingCount) {
  return `
    <div class="queue-divider" role="separator" aria-label="Played songs end here, ${upcomingCount} songs up next">
      <span class="qd-chip">Played · ${playedCount}</span>
      <span class="qd-line"></span>
      <span class="qd-label">${icon("arrowDown")} Up next · ${upcomingCount}</span>
    </div>`;
}

function editPanelHtml(S, t) {
  const e = S.editing;
  return `
    <div class="edit-panel">
      <form class="edit-row" data-edit-form novalidate>
        <input class="input edit-input" type="url" inputmode="url" placeholder="https://www.youtube.com/watch?v=…" aria-label="New YouTube source URL" value="${esc(e.draft)}" autocomplete="off" autocapitalize="off" spellcheck="false" ${e.busy ? "disabled" : ""} />
        <button class="btn btn-primary btn-sm" type="submit" ${e.busy ? "disabled" : ""}>${e.busy ? '<span class="spinner"></span> Saving…' : "Save"}</button>
        <button class="btn btn-ghost btn-sm" type="button" data-act="cancel-edit" ${e.busy ? "disabled" : ""}>Cancel</button>
      </form>
      <div class="edit-current">
        <span>Current source:</span>
        <a href="${esc(t.sourceUrl)}" target="_blank" rel="noopener noreferrer">${esc(t.sourceUrl)} ${icon("external")}</a>
      </div>
      ${e.error ? `<div class="edit-error">${icon("alert")}<span>${esc(e.error)}</span></div>` : ""}
    </div>`;
}

function trackRowHtml(S, t, ctx) {
  const { isCurrent, isPlaying, isUpcoming, canUp, canDown, canDrag, editing } =
    ctx;
  const classes = ["track"];
  if (isCurrent) classes.push("is-current");
  if (isCurrent && isPlaying) classes.push("is-playing");
  if (t.played) classes.push("is-played");
  if (S.flashIds.has(t.id)) classes.push("row-enter");
  if (S.busyTrackId === t.id || S.deletingIds.has(t.id))
    classes.push("is-busy");
  const title = esc(t.title || "Unknown title");
  const artist = esc(t.artists || "Unknown artist");
  const playLabel = `${isCurrent && isPlaying ? "Pause" : "Play"} ${t.title || "song"}`;
  const playIcon = isCurrent && isPlaying ? "pause" : "play";
  const duration = t.durationMs > 0 ? fmtMs(t.durationMs) : "";
  return `
    <div class="${classes.join(" ")}" data-id="${t.id}"${canDrag ? ' draggable="true"' : ""}>
      <div class="track-lead" aria-hidden="true">
        <span class="track-num">${t.position + 1}</span>
        <span class="eq"><i></i><i></i><i></i></span>
        <span class="track-check">${icon("check")}</span>
      </div>
      <div class="track-cover cover">${coverImgHtml(t.cover)}</div>
      <div class="track-main">
        <div class="track-title-row">
          <div class="track-title" title="${title}">${title}</div>
          <span class="track-badge">Now playing</span>
        </div>
        <div class="track-sub">
          <span class="track-artist" title="${artist}">${artist}</span>
          <span class="track-sub-time"></span>
        </div>
      </div>
      <div class="track-time">${duration}</div>
      <div class="track-actions">
        <button class="icon-btn track-btn" type="button" data-act="play" aria-label="${esc(playLabel)}" title="${isCurrent && isPlaying ? "Pause" : "Play"}">${icon(playIcon)}</button>
        ${
          isUpcoming
            ? `<button class="icon-btn track-btn" type="button" data-act="up" aria-label="Move up" title="Move up" ${canUp ? "" : "disabled"}>${icon("up")}</button>
               <button class="icon-btn track-btn" type="button" data-act="down" aria-label="Move down" title="Move down" ${canDown ? "" : "disabled"}>${icon("down")}</button>`
            : ""
        }
        <button class="icon-btn track-btn" type="button" data-act="edit" aria-label="Change source URL for ${title}" title="Wrong song? Change its source URL">${icon("link")}</button>
        <button class="icon-btn track-btn is-danger" type="button" data-act="delete" aria-label="Remove ${title} from the queue" title="Remove from queue">${icon("trash")}</button>
      </div>
      ${editing ? editPanelHtml(S, t) : ""}
    </div>`;
}

function listRenderKey(S) {
  const st = S.state;
  const e = S.editing;
  const tracksKey = st.tracks
    .map((t) =>
      [
        t.id,
        t.position,
        t.played ? 1 : 0,
        t.title,
        t.artists,
        t.sourceUrl,
        t.cover,
        t.durationMs,
      ].join("\u0001"),
    )
    .join("\u0002");
  const del = Array.from(S.deletingIds).join(",");
  const opt = (S.optimisticOrder || []).join(",");
  return `${tracksKey}|${e.trackId ?? ""}|${e.busy ? "b" : ""}|${e.error || ""}|${st.playback.trackId ?? ""}|${del}|${opt}`;
}

function renderPlaylist(S, { initial = false, force = false } = {}) {
  const list = S.root.querySelector("#trackList");
  const scroller = S.root.querySelector("#playlistScroll");
  if (!list || !scroller || !S.state) return;

  const key = listRenderKey(S);
  if (key === S.listKey && !initial && !force) return;
  S.listKey = key;

  const st = S.state;
  const pb = st.playback;
  const tracks = st.tracks;

  // Work out whether this render should jump to the newest (bottom) song.
  const prevIds = S.prevIds;
  const nowIds = new Set(tracks.map((t) => t.id));
  const addedIds = prevIds
    ? tracks.filter((t) => !prevIds.has(t.id)).map((t) => t.id)
    : [];
  const added = addedIds.length > 0;
  const prevScroll = scroller.scrollTop;
  const hadFocus =
    !!document.activeElement &&
    document.activeElement.classList.contains("edit-input");
  S.prevIds = nowIds;

  if (added && !initial) {
    for (const id of addedIds) S.flashIds.add(id);
    setTimeout(() => {
      for (const id of addedIds) S.flashIds.delete(id);
    }, FLASH_MS);
  }

  if (tracks.length === 0) {
    list.innerHTML = emptyQueueHtml();
    scroller.scrollTop = 0;
    return;
  }

  const played = tracks.filter((t) => t.played);
  let upcoming = tracks.filter((t) => !t.played);
  // While a reorder request is in flight, show the order the user just chose.
  if (S.optimisticOrder) {
    const byId = new Map(upcoming.map((t) => [t.id, t]));
    const ordered = [];
    for (const id of S.optimisticOrder) {
      const t = byId.get(id);
      if (t) {
        ordered.push(t);
        byId.delete(id);
      }
    }
    for (const t of byId.values()) ordered.push(t);
    if (ordered.length === upcoming.length) upcoming = ordered;
  }
  const currentId = pb.trackId;
  const currentIdx = upcoming.findIndex((t) => t.id === currentId);
  const currentPinned = currentIdx >= 0;
  // The playing song stays first in "Up next"; nothing can be moved above it.
  const minUpIndex = currentPinned ? 1 : 0;

  let html = "";
  for (const t of played) {
    html += trackRowHtml(S, t, {
      isCurrent: false,
      isPlaying: false,
      isUpcoming: false,
      canUp: false,
      canDown: false,
      canDrag: false,
      editing: S.editing.trackId === t.id,
    });
  }
  if (played.length > 0 && upcoming.length > 0) {
    html += dividerHtml(played.length, upcoming.length);
  }
  upcoming.forEach((t, idx) => {
    const isCurrent = t.id === currentId;
    const canUp = !isCurrent && idx - 1 >= minUpIndex;
    const canDown = !isCurrent && idx < upcoming.length - 1;
    const canDrag =
      !isCurrent && upcoming.length > 1 && S.editing.trackId == null;
    html += trackRowHtml(S, t, {
      isCurrent,
      isPlaying: isCurrent && pb.isPlaying,
      isUpcoming: true,
      canUp,
      canDown,
      canDrag,
      editing: S.editing.trackId === t.id,
    });
  });
  if (upcoming.length === 0 && played.length > 0) {
    html += `<div class="queue-end">${icon("checkCircle")}<span>Every song has been played - replay one above or add more.</span></div>`;
  }
  list.innerHTML = html;

  // Keep the view pinned to the newest song at the bottom of the queue.
  const pinToBottom = (smooth) => {
    scroller.scrollTo({
      top: scroller.scrollHeight,
      behavior: smooth && !prefersReducedMotion() ? "smooth" : "auto",
    });
  };
  if (initial) {
    pinToBottom(false);
    requestAnimationFrame(() => pinToBottom(false));
  } else if (added) {
    pinToBottom(true);
    requestAnimationFrame(() => pinToBottom(true));
  } else {
    scroller.scrollTop = prevScroll;
  }

  // If the user was typing a replacement URL, keep their focus and caret.
  if (S.editing.trackId != null) {
    const input = list.querySelector(".edit-input");
    if (input && hadFocus) {
      input.focus({ preventScroll: true });
      try {
        input.setSelectionRange(input.value.length, input.value.length);
      } catch {}
      const row = input.closest(".track");
      if (row) row.scrollIntoView({ block: "nearest" });
    }
  }
}

function updateRowStates(S) {
  const list = S.root.querySelector("#trackList");
  if (!list || !S.state) return;
  const pb = S.state.playback;
  const byId = new Map(S.state.tracks.map((t) => [t.id, t]));
  list.querySelectorAll(".track").forEach((row) => {
    const id = Number(row.dataset.id);
    const t = byId.get(id);
    if (!t) return;
    const isCurrent = pb.trackId === id;
    const playing = isCurrent && pb.isPlaying;
    row.classList.toggle("is-current", isCurrent);
    row.classList.toggle("is-playing", playing);
    const playBtn = row.querySelector('[data-act="play"]');
    if (playBtn) {
      playBtn.innerHTML = icon(playing ? "pause" : "play");
      const label = `${playing ? "Pause" : "Play"} ${t.title || "song"}`;
      playBtn.setAttribute("aria-label", label);
      playBtn.title = playing ? "Pause" : "Play";
    }
  });
}

/* ==========================================================================
   Queue interactions
   ========================================================================== */

function currentTrack(S) {
  const st = S.state;
  if (!st || !st.playback || st.playback.trackId == null) return null;
  return st.tracks.find((t) => t.id === st.playback.trackId) || null;
}

function trackById(S, id) {
  return (S.state && S.state.tracks.find((t) => t.id === id)) || null;
}

function upcomingTracks(S) {
  return S.state.tracks.filter((t) => !t.played);
}

/** Apply a state returned by a mutating endpoint (or ignore it if stale). */
function applyResult(S, data) {
  if (S.destroyed || !data) return;
  applyServerState(S, data);
}

async function playbackAction(S, body, { silent = false } = {}) {
  try {
    const data = await api(`/jams/${S.code}/playback`, {
      method: "POST",
      body,
    });
    applyResult(S, data);
    return true;
  } catch (err) {
    if (!silent) toast(err.message || "Playback request failed", "error");
    return false;
  }
}

async function toggleRowPlay(S, id) {
  const pb = S.state.playback;
  if (pb.trackId === id) {
    if (pb.isPlaying) await playbackAction(S, { action: "pause" });
    else await playbackAction(S, { action: "resume" });
  } else {
    await playbackAction(S, { action: "play", trackId: id });
  }
}

async function reorderUpcoming(S, ids) {
  try {
    const data = await api(`/jams/${S.code}/reorder`, {
      method: "POST",
      body: { ids },
    });
    applyResult(S, data);
    return true;
  } catch (err) {
    toast(err.message || "Could not reorder the queue", "error");
    // Pull a fresh state so the list matches the server again.
    pollNow(S);
    return false;
  }
}

function moveTrack(S, id, dir) {
  const upcoming = upcomingTracks(S);
  const ids = upcoming.map((t) => t.id);
  const idx = ids.indexOf(id);
  const target = idx + dir;
  if (idx < 0 || target < 0 || target >= ids.length) return;
  const pb = S.state.playback;
  // The current song stays first in Up next; it can't be pushed around.
  if (id === pb.trackId || ids[target] === pb.trackId) return;
  [ids[idx], ids[target]] = [ids[target], ids[idx]];
  // Optimistic visual feedback: swap the rows locally right away.
  S.optimisticOrder = ids.slice();
  renderPlaylist(S, { force: true });
  updateRowStates(S);
  reorderUpcoming(S, ids).finally(() => {
    if (S.destroyed) return;
    S.optimisticOrder = null;
    if (S.state) {
      renderPlaylist(S, { force: true });
      updateRowStates(S);
    }
  });
}

function startEdit(S, id) {
  const t = trackById(S, id);
  if (!t) return;
  S.editing = { trackId: id, draft: t.sourceUrl, busy: false, error: "" };
  S.optimisticOrder = null;
  renderPlaylist(S, { force: true });
  updateRowStates(S);
  const input = S.root.querySelector(".edit-input");
  if (input) {
    input.focus();
    try {
      input.select();
    } catch {}
    const row = input.closest(".track");
    if (row) row.scrollIntoView({ block: "nearest" });
  }
}

function cancelEdit(S) {
  if (S.editing.trackId == null) return;
  const id = S.editing.trackId;
  S.editing = { trackId: null, draft: "", busy: false, error: "" };
  renderPlaylist(S, { force: true });
  updateRowStates(S);
  // Return focus to the row's edit button so keyboard users keep their place.
  const btn = S.root.querySelector(`.track[data-id="${id}"] [data-act="edit"]`);
  if (btn) btn.focus({ preventScroll: true });
}

async function saveEdit(S) {
  const e = S.editing;
  if (e.trackId == null || e.busy) return;
  const t = trackById(S, e.trackId);
  if (!t) {
    cancelEdit(S);
    return;
  }
  const draft = e.draft.trim();
  if (!draft) {
    e.error = "Paste a YouTube link to use as the new source.";
    renderPlaylist(S, { force: true });
    return;
  }
  if (draft === t.sourceUrl) {
    S.editing = { trackId: null, draft: "", busy: false, error: "" };
    renderPlaylist(S, { force: true });
    updateRowStates(S);
    return;
  }
  e.busy = true;
  e.error = "";
  renderPlaylist(S, { force: true });

  try {
    const meta = await api("/resolve-url", {
      method: "POST",
      body: { url: draft },
    });
    if (S.destroyed || S.editing.trackId !== e.trackId) return;
    const patch = {
      sourceUrl: meta.sourceUrl || draft,
      title: (meta.title && meta.title.trim()) || t.title,
      artists: (meta.artists && meta.artists.trim()) || t.artists,
      cover: meta.cover || t.cover || "",
    };
    if (meta.durationMs > 0) patch.durationMs = meta.durationMs;
    const data = await api(`/jams/${S.code}/tracks/${t.id}`, {
      method: "PATCH",
      body: patch,
    });
    if (S.destroyed) return;
    if (S.editing.trackId === e.trackId) {
      S.editing = { trackId: null, draft: "", busy: false, error: "" };
    }
    S.flashIds.add(t.id);
    applyResult(S, data);
    renderPlaylist(S, { force: true });
    updateRowStates(S);
    toast("Source link updated", "success");
  } catch (err) {
    if (S.destroyed) return;
    if (S.editing.trackId === e.trackId) {
      e.busy = false;
      e.error = err.message || "Could not update the source link";
      renderPlaylist(S, { force: true });
      const input = S.root.querySelector(".edit-input");
      if (input) input.focus({ preventScroll: true });
    } else {
      toast(err.message || "Could not update the source link", "error");
    }
  }
}

async function deleteTrack(S, id) {
  const t = trackById(S, id);
  if (!t) return;
  const ok = window.confirm(
    `Remove "${t.title || "this song"}" from the queue?`,
  );
  if (!ok) return;
  S.deletingIds.add(id);
  if (S.editing.trackId === id)
    S.editing = { trackId: null, draft: "", busy: false, error: "" };
  renderPlaylist(S, { force: true });
  try {
    const data = await api(`/jams/${S.code}/tracks/${id}`, {
      method: "DELETE",
    });
    S.deletingIds.delete(id);
    applyResult(S, data);
    renderPlaylist(S, { force: true });
    updateRowStates(S);
    toast("Removed from the queue", "info", { timeout: 2400 });
  } catch (err) {
    S.deletingIds.delete(id);
    renderPlaylist(S, { force: true });
    if (err.status === 404) {
      toast("That song was already removed", "info");
      pollNow(S);
    } else {
      toast(err.message || "Could not remove the song", "error");
    }
  }
}

function clearDropMarks(list) {
  list.querySelectorAll(".drop-before, .drop-after").forEach((el) => {
    el.classList.remove("drop-before", "drop-after");
  });
}

function bindPlaylistEvents(S) {
  const list = S.root.querySelector("#trackList");
  if (!list) return;

  list.addEventListener("click", (e) => {
    const actBtn = e.target.closest("[data-act]");
    if (actBtn) {
      const act = actBtn.dataset.act;
      if (act === "open-add") {
        openSheet(S);
        return;
      }
      const row = actBtn.closest(".track");
      const id = row ? Number(row.dataset.id) : null;
      if (id == null) return;
      if (act === "play") {
        unlockAudio(S);
        toggleRowPlay(S, id);
      } else if (act === "up") {
        moveTrack(S, id, -1);
      } else if (act === "down") {
        moveTrack(S, id, 1);
      } else if (act === "edit") {
        if (S.editing.trackId === id) cancelEdit(S);
        else startEdit(S, id);
      } else if (act === "cancel-edit") {
        cancelEdit(S);
      } else if (act === "delete") {
        deleteTrack(S, id);
      }
      return;
    }
    // Clicking the body of a row plays / pauses that song.
    if (e.target.closest(".edit-panel")) return;
    const row = e.target.closest(".track");
    if (!row) return;
    const id = Number(row.dataset.id);
    if (!id) return;
    if (S.editing.trackId != null) {
      if (S.editing.trackId === id) return;
      S.editing = { trackId: null, draft: "", busy: false, error: "" };
      renderPlaylist(S, { force: true });
    }
    unlockAudio(S);
    toggleRowPlay(S, id);
  });

  list.addEventListener("submit", (e) => {
    const form = e.target.closest("[data-edit-form]");
    if (!form) return;
    e.preventDefault();
    saveEdit(S);
  });

  list.addEventListener("input", (e) => {
    if (e.target.classList.contains("edit-input")) {
      S.editing.draft = e.target.value;
      if (S.editing.error) {
        S.editing.error = "";
        const errEl = e.target.closest(".track")?.querySelector(".edit-error");
        if (errEl) errEl.remove();
      }
    }
  });

  list.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && e.target.classList.contains("edit-input")) {
      e.preventDefault();
      cancelEdit(S);
    }
  });

  // ---- Drag & drop reorder (desktop / pointer devices) ----
  list.addEventListener("dragstart", (e) => {
    const row = e.target.closest && e.target.closest(".track");
    if (!row || row.getAttribute("draggable") !== "true") return;
    const id = Number(row.dataset.id);
    S.drag = { id, overId: null, place: null };
    row.classList.add("is-dragging");
    try {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", String(id));
    } catch {}
  });

  list.addEventListener("dragover", (e) => {
    if (!S.drag) return;
    const row = e.target.closest && e.target.closest(".track");
    if (!row) return;
    const overId = Number(row.dataset.id);
    const droppable =
      row.getAttribute("draggable") === "true" && overId !== S.drag.id;
    clearDropMarks(list);
    if (!droppable) {
      S.drag.overId = null;
      S.drag.place = null;
      return;
    }
    e.preventDefault();
    try {
      e.dataTransfer.dropEffect = "move";
    } catch {}
    const rect = row.getBoundingClientRect();
    const place = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
    row.classList.add(place === "before" ? "drop-before" : "drop-after");
    S.drag.overId = overId;
    S.drag.place = place;
  });

  list.addEventListener("dragleave", (e) => {
    if (!S.drag) return;
    if (e.relatedTarget && list.contains(e.relatedTarget)) return;
    clearDropMarks(list);
    S.drag.overId = null;
    S.drag.place = null;
  });

  list.addEventListener("drop", (e) => {
    if (!S.drag) return;
    e.preventDefault();
    const drag = S.drag;
    S.drag = null;
    clearDropMarks(list);
    if (drag.overId == null || drag.overId === drag.id) return;
    const ids = upcomingTracks(S).map((t) => t.id);
    const curId = S.state.playback.trackId;
    if (ids.includes(curId)) {
      // keep the currently playing song pinned first
      const rest = ids.filter((x) => x !== curId);
      if (rest.length !== ids.length - 1) return;
    }
    const without = ids.filter((x) => x !== drag.id);
    const overIdx = without.indexOf(drag.overId);
    if (overIdx < 0) return;
    const insertAt = drag.place === "after" ? overIdx + 1 : overIdx;
    without.splice(insertAt, 0, drag.id);
    if (without.join(",") === ids.join(",")) return;
    S.optimisticOrder = without.slice();
    renderPlaylist(S, { force: true });
    updateRowStates(S);
    reorderUpcoming(S, without).finally(() => {
      if (S.destroyed) return;
      S.optimisticOrder = null;
      if (S.state) {
        renderPlaylist(S, { force: true });
        updateRowStates(S);
      }
    });
  });

  list.addEventListener("dragend", () => {
    S.drag = null;
    clearDropMarks(list);
    list
      .querySelectorAll(".is-dragging")
      .forEach((el) => el.classList.remove("is-dragging"));
  });
}

/* ==========================================================================
   Shared clock & audio synchronisation
   ========================================================================== */

function serverNow(S) {
  return Date.now() + (S.clockOffset || 0);
}

/** Where the shared playback should be right now, according to the server clock. */
function serverPositionMs(S) {
  const pb = S.state ? S.state.playback : null;
  if (!pb) return 0;
  let pos = Number(pb.positionMs) || 0;
  if (pb.isPlaying) pos += Math.max(0, serverNow(S) - (pb.updatedAt || 0));
  return Math.max(0, pos);
}

function audioDurationMs(S, cur) {
  if (cur && cur.durationMs > 0) return cur.durationMs;
  const a = S.audio;
  if (
    a &&
    S.audioKey &&
    S.audioKey.startsWith(`${cur.id}|`) &&
    Number.isFinite(a.duration) &&
    a.duration > 0
  ) {
    return Math.round(a.duration * 1000);
  }
  return 0;
}

function currentDurationMs(S) {
  const cur = currentTrack(S);
  if (!cur) return 0;
  return cur.durationMs > 0 ? cur.durationMs : audioDurationMs(S, cur);
}

function initAudio(S) {
  const storedVol = Number(storageGet("ytjam.volume", "0.8"));
  S.volume = Number.isFinite(storedVol)
    ? Math.max(0, Math.min(1, storedVol))
    : 0.8;
  S.muted = storageGet("ytjam.muted", "0") === "1";
  S.audioUnlocked = false;
  S.pendingSeekMs = null;
  S.audioFailures = 0;
  S.audioRetryTimer = null;
  S.endBusy = false;
  S.endCooldownUntil = 0;
  S.lastDriftCheck = 0;

  const a = new Audio();
  a.preload = "auto";
  a.volume = S.volume;
  a.muted = S.muted;
  a.setAttribute("playsinline", "");
  S.audio = a;

  a.addEventListener("loadedmetadata", () => {
    if (S.destroyed || !S.audioKey) return;
    if (S.pendingSeekMs != null) {
      const target = S.pendingSeekMs;
      S.pendingSeekMs = null;
      const cur = currentTrack(S);
      const dur = audioDurationMs(S, cur);
      const safe = dur > 0 ? Math.min(target, Math.max(0, dur - 600)) : target;
      setAudioTime(a, safe);
    }
    syncAudio(S);
    updateProgressUI(S);
  });
  a.addEventListener("durationchange", () => {
    if (!S.destroyed) updateProgressUI(S);
  });
  a.addEventListener("playing", () => {
    if (S.destroyed) return;
    S.needsGesture = false;
    if (S.audioFailed && S.audioFailed !== S.audioKey) S.audioFailed = null;
    updateListenBanner(S);
    updatePlayButton(S);
  });
  a.addEventListener("pause", () => {
    // Local pause events also fire when we swap sources or pause to follow the
    // server; the banner state is recomputed from the shared state.
  });
  a.addEventListener("waiting", () => {
    if (!S.destroyed) S.audioStalled = true;
  });
  a.addEventListener("canplay", () => {
    if (S.destroyed) return;
    S.audioStalled = false;
    // If we stalled long enough to drift, snap back to the shared position.
    if (S.state && S.state.playback.isPlaying && S.audioKey) {
      const cur = currentTrack(S);
      if (cur) {
        const target = serverPositionMs(S);
        const dur = audioDurationMs(S, cur);
        const safe =
          dur > 0 ? Math.min(target, Math.max(0, dur - 600)) : target;
        if (
          Math.abs(a.currentTime * 1000 - safe) > DRIFT_LIMIT_S * 1000 &&
          !a.seeking
        )
          setAudioTime(a, safe);
      }
    }
  });
  a.addEventListener("error", () => {
    if (!S.destroyed) handleAudioError(S);
  });
  a.addEventListener("ended", () => {
    if (S.destroyed || !S.audioKey) return;
    if (S.state && S.state.playback.isPlaying)
      reportEnded(S, S.state.playback.trackId);
  });
}

function teardownAudio(S) {
  clearTimeout(S.audioRetryTimer);
  const a = S.audio;
  if (!a) return;
  try {
    a.pause();
    a.removeAttribute("src");
    a.load();
  } catch {}
  S.audio = null;
  S.audioKey = null;
}

function setAudioTime(a, ms) {
  if (!a || !(a.readyState >= 1)) return;
  const sec = Math.max(0, ms / 1000);
  try {
    a.currentTime = sec;
  } catch {}
}

/** Prime the audio element inside a user gesture so later programmatic play() calls are allowed. */
function unlockAudio(S) {
  const a = S.audio;
  if (!a || S.audioUnlocked) return;
  S.audioUnlocked = true;
  if (!S.audioKey) {
    try {
      a.src = SILENT_WAV;
      a.volume = 0;
      a.muted = false;
      const p = a.play();
      if (p && typeof p.catch === "function") {
        p.catch(() => {
          if (S.audio && !S.audioKey) {
            S.audio.volume = S.volume;
            S.audio.muted = S.muted;
          }
        });
      }
    } catch {}
  }
}

function tryPlay(S) {
  const a = S.audio;
  if (!a || !S.audioKey) return;
  if (S.audioFailed && S.audioFailed === S.audioKey) return;
  let p;
  try {
    p = a.play();
  } catch {
    return;
  }
  if (p && typeof p.then === "function") {
    p.catch((err) => {
      if (S.destroyed) return;
      const name = err && err.name;
      if (name === "AbortError") return; // superseded by pause / new source
      if (
        name === "NotAllowedError" ||
        (err && /not allowed|user gesture|interact/i.test(err.message || ""))
      ) {
        S.needsGesture = true;
        updateListenBanner(S);
        return;
      }
      // NotSupportedError etc. - the error event normally reports these too.
    });
  }
}

function clipToDuration(ms, durMs) {
  if (durMs > 0) return Math.min(Math.max(0, ms), Math.max(0, durMs - 600));
  return Math.max(0, ms);
}

function syncAudio(S, { gesture = false } = {}) {
  const a = S.audio;
  if (!a || !S.state) return;
  const pb = S.state.playback;
  const cur = currentTrack(S);

  if (!cur) {
    if (S.audioKey) {
      S.audioKey = null;
      try {
        a.pause();
        a.removeAttribute("src");
        a.load();
      } catch {}
    }
    S.needsGesture = false;
    S.audioFailed = null;
    S.audioFailures = 0;
    S.pendingSeekMs = null;
    S.audioStalled = false;
    updateListenBanner(S);
    return;
  }

  const key = `${cur.id}|${cur.sourceUrl}|${cur.durationMs}`;
  if (key !== S.audioKey) {
    S.audioKey = key;
    S.audioFailed = null;
    S.audioFailures = 0;
    S.pendingSeekMs = null;
    S.audioStalled = false;
    S.endCooldownUntil = 0;
    S.needsGesture = false;
    clearTimeout(S.audioRetryTimer);
    try {
      a.pause();
    } catch {}
    a.src = apiUrl(`/stream?source_url=${encodeURIComponent(cur.sourceUrl)}`);
    applyVolume(S);
    try {
      a.load();
    } catch {}
  }

  const posMs = serverPositionMs(S);

  if (!pb.isPlaying) {
    S.needsGesture = false;
    if (!a.paused) {
      try {
        a.pause();
      } catch {}
    }
    if (a.readyState >= 1) {
      if (Math.abs(a.currentTime * 1000 - posMs) > 350) setAudioTime(a, posMs);
    } else {
      S.pendingSeekMs = posMs;
    }
    updateListenBanner(S);
    return;
  }

  if (S.audioFailed && S.audioFailed === key) {
    updateListenBanner(S);
    return;
  }

  if (a.readyState < 1) {
    S.pendingSeekMs = posMs;
    tryPlay(S);
    updateListenBanner(S);
    return;
  }

  const durMs = audioDurationMs(S, cur);
  const target = clipToDuration(posMs, durMs);
  if (
    !a.seeking &&
    Math.abs(a.currentTime * 1000 - target) > DRIFT_LIMIT_S * 1000
  ) {
    setAudioTime(a, target);
  }
  if (a.paused || a.ended) tryPlay(S);
  updateListenBanner(S);
}

function handleAudioError(S) {
  const key = S.audioKey;
  const a = S.audio;
  if (!key || !a) return;
  S.audioFailures = (S.audioFailures || 0) + 1;
  if (S.audioFailures === 1) {
    // One automatic retry for transient network hiccups / expired stream URLs.
    clearTimeout(S.audioRetryTimer);
    S.audioRetryTimer = setTimeout(() => {
      if (S.destroyed || !S.audio || S.audioKey !== key) return;
      const cur = currentTrack(S);
      if (!cur) return;
      const el = S.audio;
      S.pendingSeekMs = serverPositionMs(S);
      el.src = apiUrl(
        `/stream?source_url=${encodeURIComponent(cur.sourceUrl)}&retry=${Date.now()}`,
      );
      try {
        el.load();
      } catch {}
      if (S.state && S.state.playback.isPlaying) tryPlay(S);
    }, 1200);
    return;
  }
  S.audioFailed = key;
  S.needsGesture = false;
  updateListenBanner(S);
  const cur = currentTrack(S);
  toast(
    `Couldn't play "${(cur && cur.title) || "this song"}" - its source link may be broken. Change the link or skip it.`,
    "error",
    { timeout: 5600 },
  );
}

function updateListenBanner(S) {
  const banner = S.root.querySelector("#listenBanner");
  if (!banner) return;
  const pb = S.state ? S.state.playback : null;
  const cur = currentTrack(S);
  const failed = !!(
    S.audioFailed &&
    S.audioKey &&
    S.audioFailed === S.audioKey
  );
  const show = !!(pb && pb.isPlaying && cur && S.needsGesture && !failed);
  banner.hidden = !show;
}

/* ==========================================================================
   Player bar
   ========================================================================== */

function updatePlayButton(S) {
  const pb = S.state ? S.state.playback : null;
  const playIcon = S.root.querySelector("#playIcon");
  const playBtn = S.root.querySelector("#playBtn");
  if (!pb || !playIcon || !playBtn) return;
  const playing = !!pb.isPlaying;
  playIcon.innerHTML = icon(playing ? "pause" : "play");
  playBtn.setAttribute(
    "aria-label",
    playing ? "Pause for everyone" : "Play for everyone",
  );
  playBtn.title = playing ? "Pause" : "Play";
  const cur = currentTrack(S);
  const hasUpcoming = S.state.tracks.some((t) => !t.played);
  const canPlay = !!cur || hasUpcoming;
  playBtn.disabled = playing ? !cur : !canPlay;
  const player = S.root.querySelector("#player");
  if (player) player.classList.toggle("is-playing", playing);
}

function updatePlayerBar(S) {
  if (!S.state) return;
  const pb = S.state.playback;
  const cur = currentTrack(S);
  const player = S.root.querySelector("#player");
  const img = S.root.querySelector("#playerCoverImg");
  const cover = S.root.querySelector("#playerCover");
  const titleEl = S.root.querySelector("#playerTitle");
  const artistEl = S.root.querySelector("#playerArtist");
  const prevBtn = S.root.querySelector("#prevBtn");
  const nextBtn = S.root.querySelector("#nextBtn");
  if (
    !player ||
    !img ||
    !cover ||
    !titleEl ||
    !artistEl ||
    !prevBtn ||
    !nextBtn
  )
    return;

  player.classList.toggle("is-empty", !cur);
  cover.classList.toggle("is-empty", !cur);
  if (cur) {
    if (titleEl.textContent !== (cur.title || "Unknown title"))
      titleEl.textContent = cur.title || "Unknown title";
    const artist = cur.artists || "Unknown artist";
    if (artistEl.textContent !== artist) artistEl.textContent = artist;
  } else {
    const hasUpcoming = S.state.tracks.some((t) => !t.played);
    const t = hasUpcoming ? "Nothing playing" : "Nothing playing";
    const a = hasUpcoming
      ? "Press play to start the first song up next"
      : "Add a song and press play";
    if (titleEl.textContent !== t) titleEl.textContent = t;
    if (artistEl.textContent !== a) artistEl.textContent = a;
  }
  // Cover art (small cache so we don't reload the same image each poll)
  const url = cur ? cur.cover || "" : "";
  if (img.dataset.url !== url) {
    img.dataset.url = url;
    if (url) {
      img.hidden = false;
      img.src = url;
    } else {
      img.hidden = true;
      img.removeAttribute("src");
    }
  }
  prevBtn.disabled = !cur;
  nextBtn.disabled = !cur;
  updatePlayButton(S);
}

function updateProgressUI(S) {
  if (!S.state) return;
  const fill = S.root.querySelector("#progressFill");
  const thumb = S.root.querySelector("#progressThumb");
  const curEl = S.root.querySelector("#timeCur");
  const durEl = S.root.querySelector("#timeDur");
  const progress = S.root.querySelector("#progress");
  if (!fill || !thumb || !curEl || !durEl || !progress) return;

  const cur = currentTrack(S);
  const a = S.audio;
  const pb = S.state.playback;
  let durMs = 0;
  let posMs = 0;
  if (cur) {
    durMs = cur.durationMs > 0 ? cur.durationMs : audioDurationMs(S, cur);
    if (S.seeking) {
      posMs = S.seeking.posMs;
    } else if (
      pb.isPlaying &&
      a &&
      S.audioKey &&
      S.audioKey.startsWith(`${cur.id}|`) &&
      !a.paused &&
      !a.ended &&
      a.readyState >= 2
    ) {
      posMs = a.currentTime * 1000;
    } else {
      posMs = serverPositionMs(S);
    }
    posMs = Math.max(0, durMs > 0 ? Math.min(posMs, durMs) : posMs);
  }
  const ratio = durMs > 0 ? Math.max(0, Math.min(1, posMs / durMs)) : 0;
  const pct = `${(ratio * 100).toFixed(2)}%`;
  fill.style.width = pct;
  thumb.style.left = pct;

  const curText = fmtMs(posMs);
  if (curEl.textContent !== curText) curEl.textContent = curText;
  const durText = durMs > 0 ? fmtMs(durMs) : "0:00";
  if (durEl.textContent !== durText) durEl.textContent = durText;

  progress.classList.toggle("is-disabled", !cur);
  progress.setAttribute("aria-disabled", cur ? "false" : "true");
  progress.setAttribute("aria-valuemax", String(Math.round(durMs / 1000)));
  progress.setAttribute("aria-valuenow", String(Math.round(posMs / 1000)));
  progress.setAttribute(
    "aria-valuetext",
    cur
      ? `${fmtMs(posMs)} of ${durMs > 0 ? fmtMs(durMs) : "unknown length"}`
      : "Nothing playing",
  );
}

function applyVolume(S) {
  const a = S.audio;
  if (a) {
    a.volume = Math.max(0, Math.min(1, S.volume));
    a.muted = !!S.muted;
  }
  const slider = S.root.querySelector("#volume");
  if (slider && document.activeElement !== slider)
    slider.value = String(S.volume);
  const btn = S.root.querySelector("#muteBtn");
  if (btn) {
    const silent = S.muted || S.volume === 0;
    btn.innerHTML = icon(silent ? "mute" : "volume");
    btn.setAttribute("aria-label", silent ? "Unmute" : "Mute");
    btn.title = silent ? "Unmute" : "Mute";
  }
}

async function togglePlay(S) {
  if (!S.state) return;
  const pb = S.state.playback;
  if (pb.isPlaying) await playbackAction(S, { action: "pause" });
  else await playbackAction(S, { action: "resume" });
}

async function reportEnded(S, trackId) {
  if (S.destroyed || S.endBusy || trackId == null) return;
  const now = Date.now();
  if (now < (S.endCooldownUntil || 0)) return;
  S.endBusy = true;
  S.endCooldownUntil = now + 2500;
  try {
    const data = await api(`/jams/${S.code}/playback`, {
      method: "POST",
      body: { action: "next", trackId },
      signal: S.docAbort.signal,
    });
    if (S.destroyed) return;
    applyResult(S, data);
  } catch {
    // Network hiccup: the next tick or poll retries after the cooldown.
  } finally {
    S.endBusy = false;
  }
}

function tick(S) {
  if (S.destroyed || !S.state) return;
  updateProgressUI(S);
  const pb = S.state.playback;
  const cur = currentTrack(S);
  if (!pb.isPlaying || !cur) {
    S.lastDriftCheck = 0;
    return;
  }
  const now = Date.now();
  const pos = serverPositionMs(S);

  // Advance when the shared clock passes the end of the song (covers silent
  // tabs, blocked autoplay and failed streams).
  if (cur.durationMs > 0 && pos >= cur.durationMs + 200) {
    reportEnded(S, cur.id);
  }

  // Every second or so, nudge the local audio back if network stalls caused drift.
  const a = S.audio;
  if (
    a &&
    S.audioKey &&
    S.audioKey.startsWith(`${cur.id}|`) &&
    !a.paused &&
    !a.seeking &&
    a.readyState >= 2 &&
    !(S.audioFailed && S.audioFailed === S.audioKey) &&
    now - (S.lastDriftCheck || 0) > 1500
  ) {
    S.lastDriftCheck = now;
    const durMs = audioDurationMs(S, cur);
    const target = clipToDuration(pos, durMs);
    if (Math.abs(a.currentTime * 1000 - target) > 3000) setAudioTime(a, target);
  }
}

async function commitSeek(S, posMs) {
  const cur = currentTrack(S);
  if (!cur) return;
  const target = Math.max(0, Math.round(posMs));
  // Instant local feedback; the server call makes it shared.
  const a = S.audio;
  if (a && S.audioKey && S.audioKey.startsWith(`${cur.id}|`)) {
    if (a.readyState >= 1) setAudioTime(a, target);
    else S.pendingSeekMs = target;
  }
  await playbackAction(
    S,
    { action: "seek", positionMs: target },
    { silent: false },
  );
}

function bindPlaybackControls(S) {
  const root = S.root;
  const playBtn = root.querySelector("#playBtn");
  const prevBtn = root.querySelector("#prevBtn");
  const nextBtn = root.querySelector("#nextBtn");
  const muteBtn = root.querySelector("#muteBtn");
  const volume = root.querySelector("#volume");
  const banner = root.querySelector("#listenBanner");
  const img = root.querySelector("#playerCoverImg");
  const progress = root.querySelector("#progress");

  if (img) {
    img.addEventListener("error", () => {
      img.hidden = true;
    });
    img.addEventListener("load", () => {
      img.hidden = !img.getAttribute("src");
    });
  }

  if (playBtn) {
    playBtn.addEventListener("click", () => {
      unlockAudio(S);
      togglePlay(S);
    });
  }
  if (prevBtn) {
    prevBtn.addEventListener("click", () => {
      unlockAudio(S);
      playbackAction(S, { action: "prev" });
    });
  }
  if (nextBtn) {
    nextBtn.addEventListener("click", () => {
      unlockAudio(S);
      playbackAction(S, { action: "next" });
    });
  }
  if (banner) {
    banner.addEventListener("click", () => {
      S.audioFailed = null;
      S.audioFailures = 0;
      S.needsGesture = true;
      syncAudio(S);
      // syncAudio calls play() synchronously inside this click gesture.
    });
  }
  if (muteBtn) {
    muteBtn.addEventListener("click", () => {
      S.muted = !S.muted;
      if (!S.muted && S.volume === 0) S.volume = 0.6;
      storageSet("ytjam.muted", S.muted ? "1" : "0");
      storageSet("ytjam.volume", S.volume);
      applyVolume(S);
    });
  }
  if (volume) {
    volume.addEventListener("input", () => {
      const v = Number(volume.value);
      S.volume = Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.8;
      if (S.volume > 0) S.muted = false;
      storageSet("ytjam.volume", S.volume);
      storageSet("ytjam.muted", S.muted ? "1" : "0");
      applyVolume(S);
    });
  }
  applyVolume(S);

  if (!progress) return;
  const trackEl = progress.querySelector(".progress-track");
  const ratioFromEvent = (ev) => {
    const rect = trackEl.getBoundingClientRect();
    if (rect.width <= 0) return 0;
    return Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
  };

  progress.addEventListener("pointerdown", (ev) => {
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    const durMs = currentDurationMs(S);
    if (!(durMs > 0)) return;
    ev.preventDefault();
    const ratio = ratioFromEvent(ev);
    S.seeking = { pointerId: ev.pointerId, durMs, ratio, posMs: ratio * durMs };
    progress.classList.add("is-dragging");
    try {
      progress.setPointerCapture(ev.pointerId);
    } catch {}
    updateProgressUI(S);
  });

  progress.addEventListener("pointermove", (ev) => {
    if (!S.seeking || ev.pointerId !== S.seeking.pointerId) return;
    const ratio = ratioFromEvent(ev);
    S.seeking.ratio = ratio;
    S.seeking.posMs = ratio * S.seeking.durMs;
    updateProgressUI(S);
  });

  const endDrag = (ev, commit) => {
    if (
      !S.seeking ||
      (ev.pointerId != null && ev.pointerId !== S.seeking.pointerId)
    )
      return;
    const posMs = S.seeking.posMs;
    S.seeking = null;
    progress.classList.remove("is-dragging");
    try {
      if (ev.pointerId != null) progress.releasePointerCapture(ev.pointerId);
    } catch {}
    if (commit) commitSeek(S, posMs);
    else updateProgressUI(S);
  };
  progress.addEventListener("pointerup", (ev) => endDrag(ev, true));
  progress.addEventListener("pointercancel", (ev) => endDrag(ev, false));
  progress.addEventListener("lostpointercapture", (ev) => {
    if (S.seeking && ev.pointerId === S.seeking.pointerId) endDrag(ev, true);
  });

  progress.addEventListener("keydown", (ev) => {
    const cur = currentTrack(S);
    if (!cur) return;
    const durMs = currentDurationMs(S);
    const pos = serverPositionMs(S);
    let next = null;
    if (ev.key === "ArrowLeft" || ev.key === "ArrowDown")
      next = pos - (ev.shiftKey ? 15000 : 5000);
    else if (ev.key === "ArrowRight" || ev.key === "ArrowUp")
      next = pos + (ev.shiftKey ? 15000 : 5000);
    else if (ev.key === "Home") next = 0;
    else if (ev.key === "End") next = Math.max(0, durMs - 1000);
    if (next == null) return;
    ev.preventDefault();
    if (durMs > 0) next = Math.max(0, Math.min(durMs, next));
    else next = Math.max(0, next);
    commitSeek(S, next);
  });
}

/* ==========================================================================
   Header, add panel (tabs + mobile sheet)
   ========================================================================== */

async function copyInviteLink(S) {
  const url = `${frontendBase() || location.origin}/jam/${S.code}`;
  let ok = false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(url);
      ok = true;
    }
  } catch {
    ok = false;
  }
  if (!ok) {
    try {
      const ta = document.createElement("textarea");
      ta.value = url;
      ta.setAttribute("readonly", "");
      ta.style.position = "fixed";
      ta.style.top = "-1000px";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      ok = document.execCommand("copy");
      ta.remove();
    } catch {
      ok = false;
    }
  }
  if (ok) {
    toast("Invite link copied - send it to your friends", "success");
    const chip = S.root.querySelector("#copyLinkBtn");
    if (chip) {
      chip.classList.add("is-copied");
      setTimeout(() => chip.classList.remove("is-copied"), 1200);
    }
  } else {
    toast(`Copy this link to invite people: ${url}`, "info", { timeout: 7000 });
  }
}

function switchTab(S, tab) {
  if (tab !== "search" && tab !== "link") return;
  S.addTab = tab;
  S.root.querySelectorAll(".tab").forEach((el) => {
    const on = el.dataset.tab === tab;
    el.classList.toggle("is-active", on);
    el.setAttribute("aria-selected", on ? "true" : "false");
  });
  const ts = S.root.querySelector("#tabSearch");
  const tl = S.root.querySelector("#tabLink");
  if (ts) ts.hidden = tab !== "search";
  if (tl) tl.hidden = tab !== "link";
  const input =
    tab === "search"
      ? S.root.querySelector("#searchInput")
      : S.root.querySelector("#linkInput");
  if (input) setTimeout(() => input.focus({ preventScroll: true }), 30);
}

function isMobileSheet() {
  try {
    return window.matchMedia("(max-width: 1023px)").matches;
  } catch {
    return false;
  }
}

function syncPanelInert(S) {
  const panel = S.root.querySelector("#addPanel");
  const backdrop = S.root.querySelector("#sheetBackdrop");
  const fab = S.root.querySelector("#fabAdd");
  if (!panel) return;
  const mobile = isMobileSheet();
  if (!mobile) {
    S.sheetOpen = false;
    panel.classList.remove("is-open");
    if (backdrop) backdrop.classList.remove("is-visible");
    if (fab) fab.classList.remove("is-hidden");
    panel.inert = false;
    return;
  }
  panel.inert = !S.sheetOpen;
  panel.classList.toggle("is-open", S.sheetOpen);
  if (backdrop) backdrop.classList.toggle("is-visible", S.sheetOpen);
  if (fab) fab.classList.toggle("is-hidden", S.sheetOpen);
}

function openSheet(S) {
  if (!isMobileSheet()) {
    const input =
      S.addTab === "search"
        ? S.root.querySelector("#searchInput")
        : S.root.querySelector("#linkInput");
    if (input) input.focus({ preventScroll: true });
    return;
  }
  S.sheetOpen = true;
  syncPanelInert(S);
  const input =
    S.addTab === "search"
      ? S.root.querySelector("#searchInput")
      : S.root.querySelector("#linkInput");
  if (input) {
    setTimeout(() => {
      if (S.sheetOpen && input.isConnected)
        input.focus({ preventScroll: true });
    }, 320);
  }
}

function closeSheet(S) {
  if (!S.sheetOpen) return;
  S.sheetOpen = false;
  const active = document.activeElement;
  if (active && active.closest && active.closest("#addPanel")) active.blur();
  syncPanelInert(S);
}

/* ==========================================================================
   Add by YouTube search
   ========================================================================== */

function resultToInput(r) {
  return {
    title: String((r && r.title) || "Unknown title").trim() || "Unknown title",
    artists: String((r && r.artists) || "").trim(),
    album: String((r && r.album) || "").trim(),
    cover: String((r && r.cover) || "").trim(),
    sourceUrl: r.sourceUrl,
    durationMs: Math.max(0, Math.round(Number(r && r.durationMs) || 0)),
  };
}

function addButtonInner(state, label) {
  if (state === "added") return `${icon("check")}<span>Added</span>`;
  if (state === "pending")
    return `<span class="spinner" style="width:15px;height:15px"></span><span>Adding</span>`;
  return `${icon("plus")}<span>Add</span>`;
}

function paintAddButton(btn, state, label) {
  btn.classList.toggle("is-added", state === "added");
  btn.classList.toggle("is-busy", state === "pending");
  btn.disabled = state !== "add";
  btn.innerHTML = addButtonInner(state, label);
  btn.setAttribute(
    "aria-label",
    state === "added" ? `${label} added to queue` : `Add ${label} to queue`,
  );
}

function skeletonRowsHtml(n = 5) {
  let rows = "";
  for (let i = 0; i < n; i++) {
    rows += `
      <div class="skel-row">
        <div class="skel skel-cover"></div>
        <div style="flex:1;min-width:0">
          <div class="skel skel-line"></div>
          <div class="skel skel-line short" style="margin-top:8px"></div>
        </div>
      </div>`;
  }
  return `<div class="result-list" aria-hidden="true">${rows}</div>`;
}

function placeholderHtml(ic, title, text) {
  return `<div class="search-placeholder">${icon(ic)}<div><strong>${esc(title)}</strong><br>${esc(text)}</div></div>`;
}

function renderSearchResults(S) {
  const host = S.root.querySelector("#searchResults");
  if (!host) return;
  const sr = S.search;
  const q = sr.q.trim();
  const prevScroll = host.scrollTop;
  const sameQuery = host.dataset.q === q;
  host.dataset.q = q;

  let html = "";
  if (sr.loading) {
    html = skeletonRowsHtml(5);
  } else if (sr.error) {
    html = `<div class="inline-error">${icon("alert")}<div><strong>Search failed.</strong> ${esc(sr.error)}</div></div>`;
    if (q)
      html += placeholderHtml(
        "search",
        "Nothing loaded yet",
        "Edit your search or press Enter to try again.",
      );
  } else if (!q) {
    html = placeholderHtml(
      "youtube",
      "Search YouTube",
      "Type a song, artist or both. Tap Add to drop it at the bottom of the shared queue.",
    );
  } else if (sr.results.length === 0) {
    html = placeholderHtml(
      "search",
      `No results for “${q}”`,
      "Check the spelling or try “artist + song title”.",
    );
  } else {
    let rows = "";
    sr.results.forEach((r, i) => {
      const url = r.sourceUrl || "";
      const state = sr.added[url]
        ? "added"
        : sr.pending[url]
          ? "pending"
          : "add";
      const title = r.title || "Unknown title";
      const sub = [
        r.artists || "Unknown artist",
        r.durationMs > 0 ? fmtMs(r.durationMs) : "",
      ]
        .filter(Boolean)
        .join(" · ");
      const label = `Add ${title} to queue`;
      rows += `
        <div class="result-row">
          <div class="result-cover cover">${coverImgHtml(r.cover)}</div>
          <div class="result-main">
            <div class="result-title" title="${esc(title)}">${esc(title)}</div>
            <div class="result-sub">${esc(sub)}</div>
          </div>
          <button class="result-add${state === "added" ? " is-added" : ""}${state === "pending" ? " is-busy" : ""}" type="button" data-search-add="${i}" ${state === "add" ? "" : "disabled"} aria-label="${esc(label)}">${addButtonInner(state, label)}</button>
        </div>`;
    });
    html = `<div class="result-list">${rows}</div>`;
  }
  host.innerHTML = html;
  host.scrollTop = sameQuery ? prevScroll : 0;
}

async function runSearch(S) {
  const q = S.search.q.trim();
  const seq = ++S.search.seq;
  if (S.search.abort) {
    try {
      S.search.abort.abort();
    } catch {}
    S.search.abort = null;
  }
  if (!q) {
    S.search.loading = false;
    S.search.error = "";
    S.search.results = [];
    renderSearchResults(S);
    return;
  }
  S.search.loading = true;
  S.search.error = "";
  S.search.results = [];
  renderSearchResults(S);
  const ctrl = new AbortController();
  S.search.abort = ctrl;
  try {
    const data = await api(`/search?q=${encodeURIComponent(q)}&limit=12`, {
      signal: ctrl.signal,
    });
    if (S.destroyed || seq !== S.search.seq) return;
    S.search.results = Array.isArray(data && data.tracks) ? data.tracks : [];
    S.search.loading = false;
    renderSearchResults(S);
  } catch (err) {
    if (S.destroyed || seq !== S.search.seq) return;
    if (err && err.name === "AbortError") return;
    S.search.loading = false;
    S.search.error = (err && err.message) || "Search failed";
    renderSearchResults(S);
  }
}

async function addSearchResult(S, r, btn) {
  const url = r && r.sourceUrl;
  const sr = S.search;
  if (!url || sr.added[url] || sr.pending[url]) return;
  const title = r.title || "song";
  sr.pending[url] = true;
  paintAddButton(btn, "pending", title);
  try {
    const data = await api(`/jams/${S.code}/tracks`, {
      method: "POST",
      body: { tracks: [resultToInput(r)] },
    });
    delete sr.pending[url];
    sr.added[url] = true;
    if (btn.isConnected) paintAddButton(btn, "added", title);
    applyResult(S, data);
    // If the jam's write bumped the rev past a poll that was in flight, the
    // returned state is already applied; nothing else to do.
  } catch (err) {
    delete sr.pending[url];
    if (btn.isConnected) paintAddButton(btn, "add", title);
    if (err && err.status === 404) {
      toast("This jam no longer exists", "error");
      pollNow(S);
    } else {
      toast((err && err.message) || "Could not add that song", "error");
    }
  }
}

function bindSearch(S) {
  const form = S.root.querySelector("#searchForm");
  const input = S.root.querySelector("#searchInput");
  const clear = S.root.querySelector("#searchClear");
  const results = S.root.querySelector("#searchResults");
  if (!form || !input || !clear || !results) return;

  const syncClear = () => {
    clear.hidden = input.value.length === 0;
  };
  syncClear();

  input.addEventListener("input", () => {
    S.search.q = input.value;
    syncClear();
    clearTimeout(S.search.timer);
    S.search.timer = setTimeout(() => runSearch(S), 380);
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && input.value) {
      e.stopPropagation();
      input.value = "";
      S.search.q = "";
      syncClear();
      clearTimeout(S.search.timer);
      runSearch(S);
    }
  });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    clearTimeout(S.search.timer);
    S.search.q = input.value;
    runSearch(S);
  });

  clear.addEventListener("click", () => {
    input.value = "";
    S.search.q = "";
    syncClear();
    clearTimeout(S.search.timer);
    runSearch(S);
    input.focus({ preventScroll: true });
  });

  results.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-search-add]");
    if (!btn || btn.disabled) return;
    const i = Number(btn.dataset.searchAdd);
    const r = S.search.results[i];
    if (r) addSearchResult(S, r, btn);
  });
}

/* ==========================================================================
   Add by link (Spotify / YouTube / SoundCloud)
   ========================================================================== */

const MAX_LINK_ROWS = 200;

function paintLinkButton(btn, state, label) {
  btn.classList.toggle("is-added", state === "added");
  btn.classList.toggle("is-busy", state === "pending");
  btn.disabled = state !== "add";
  btn.innerHTML = addButtonInner(state, label);
  btn.setAttribute(
    "aria-label",
    state === "added" ? `${label} added to queue` : `Add ${label} to queue`,
  );
}

function renderLinkResults(S) {
  const host = S.root.querySelector("#linkResults");
  if (!host) return;
  const L = S.link;
  const submit = S.root.querySelector("#linkSubmit");
  if (submit) {
    submit.disabled = L.busy;
    submit.innerHTML = L.busy
      ? '<span class="spinner"></span><span>Fetching…</span>'
      : "Fetch";
  }
  const prevScroll = host.scrollTop;
  let html = "";

  if (L.busy) {
    const p = L.progress || { total: 0, completed: 0, stage: "Starting…" };
    const hasTotal = p.total > 0;
    const pct = hasTotal
      ? Math.max(0, Math.min(100, Math.round((p.completed / p.total) * 100)))
      : 0;
    const stage = p.stage || "Fetching…";
    const hint = hasTotal
      ? "Fetching song details one by one. Large playlists can take a minute or two - keep this tab open."
      : "Reading the link and working out what songs are inside…";
    html = `
      <div class="progress-card" role="status" aria-live="polite">
        <div class="progress-card-head">
          <span class="spinner"></span>
          <span>${esc(stage)}</span>
          ${hasTotal ? `<span class="progress-count">${p.completed}/${p.total}</span>` : ""}
        </div>
        <div class="bar${hasTotal ? "" : " is-indeterminate"}"><span style="width:${pct}%"></span></div>
        <div class="hint">${esc(hint)}</div>
        <div><button class="btn btn-ghost btn-sm" type="button" data-link-act="cancel">Cancel</button></div>
      </div>`;
    host.innerHTML = html;
    host.scrollTop = 0;
    return;
  }

  if (L.error) {
    html += `<div class="inline-error">${icon("alert")}<div>${esc(L.error)}</div></div>`;
  }

  const res = L.result;
  if (!res) {
    html += placeholderHtml(
      "globe",
      "Paste a link to any song or playlist",
      "Spotify tracks, albums and playlists · YouTube videos and playlists · SoundCloud tracks and sets. A single song is added automatically.",
    );
    host.innerHTML = html;
    host.scrollTop = prevScroll;
    return;
  }

  const tracks = Array.isArray(res.tracks) ? res.tracks : [];
  const name = res.playlistName || "Playlist";
  if (tracks.length === 0) {
    html += `<div class="inline-error">${icon("alert")}<div>No playable songs were found in that link.</div></div>`;
    host.innerHTML = html;
    return;
  }

  const single = tracks.length === 1;
  const addedCount = L.added.size;
  const remaining = tracks.length - addedCount;
  const allBusy = !!L.addingAll;

  html += `
    <div class="link-result">
      <div class="link-result-head">
        <div class="link-result-meta">
          <div class="link-result-name" title="${esc(name)}">${esc(name)}</div>
          <div class="link-result-count">${single ? "1 song" : `${tracks.length} songs`} · ${addedCount} added to queue</div>
        </div>
        ${
          remaining > 0
            ? `<button class="btn btn-primary btn-sm" type="button" data-link-act="add-all" ${allBusy ? "disabled" : ""}>${
                allBusy
                  ? '<span class="spinner"></span><span>Adding…</span>'
                  : `${icon("plus")}<span>Add all${single ? "" : ` (${remaining})`}</span>`
              }</button>`
            : `<span class="qd-label">${icon("check")} All added</span>`
        }
      </div>`;

  if (single && addedCount === 1) {
    html += `<div class="inline-note">${icon("checkCircle")}<span>Added to the queue - it's at the bottom of the playlist.</span></div>`;
  }

  const shown = Math.min(tracks.length, MAX_LINK_ROWS);
  let rows = "";
  for (let i = 0; i < shown; i++) {
    const t = tracks[i] || {};
    const state = L.added.has(i)
      ? "added"
      : L.pending[i] || allBusy
        ? "pending"
        : "add";
    const title = t.title || "Unknown title";
    const sub = [
      t.artists || "Unknown artist",
      t.durationMs > 0 ? fmtMs(t.durationMs) : "",
    ]
      .filter(Boolean)
      .join(" · ");
    const label = `Add ${title} to queue`;
    rows += `
      <div class="result-row">
        <div class="result-cover cover">${coverImgHtml(t.cover)}</div>
        <div class="result-main">
          <div class="result-title" title="${esc(title)}">${esc(title)}</div>
          <div class="result-sub">${esc(sub)}</div>
        </div>
        <button class="result-add${state === "added" ? " is-added" : ""}${state === "pending" ? " is-busy" : ""}" type="button" data-link-add="${i}" ${state === "add" ? "" : "disabled"} aria-label="${esc(label)}">${addButtonInner(state, label)}</button>
      </div>`;
  }
  html += `<div class="result-list">${rows}</div>`;
  if (tracks.length > shown) {
    html += `<div class="hint" style="padding:8px 6px 2px">Showing the first ${shown} of ${tracks.length} songs - “Add all” adds every one of them.</div>`;
  }
  html += `</div>`;
  host.innerHTML = html;
  host.scrollTop = prevScroll;
}

function onResolveDone(S, result) {
  const tracks = Array.isArray(result && result.tracks) ? result.tracks : [];
  S.link.busy = false;
  S.link.progress = null;
  S.link.result = {
    playlistName: (result && result.playlistName) || "Playlist",
    tracks,
  };
  S.link.pending = {};
  S.link.added = new Set();
  S.link.netFails = 0;
  renderLinkResults(S);
  if (tracks.length === 1) addLinkTrack(S, 0, { auto: true });
}

async function pollResolve(S, jobId) {
  if (S.destroyed || S.link.jobId !== jobId) return;
  try {
    const job = await api(`/resolve/${encodeURIComponent(jobId)}`);
    if (S.destroyed || S.link.jobId !== jobId) return;
    S.link.netFails = 0;
    S.link.progress = job.progress || S.link.progress;
    if (job.status === "done") {
      onResolveDone(S, job.result || { playlistName: "Playlist", tracks: [] });
      return;
    }
    if (job.status === "error") {
      S.link.busy = false;
      S.link.progress = null;
      S.link.error = job.error || "Could not fetch that link";
      renderLinkResults(S);
      return;
    }
    renderLinkResults(S);
    S.link.pollTimer = setTimeout(() => pollResolve(S, jobId), 500);
  } catch (err) {
    if (S.destroyed || S.link.jobId !== jobId) return;
    if (err && err.status === 404) {
      S.link.busy = false;
      S.link.progress = null;
      S.link.error =
        (err && err.message) || "That lookup has expired - try again";
      renderLinkResults(S);
      return;
    }
    S.link.netFails = (S.link.netFails || 0) + 1;
    if (S.link.netFails > 8) {
      S.link.busy = false;
      S.link.progress = null;
      S.link.error =
        (err && err.message) || "Lost connection while fetching that link";
      renderLinkResults(S);
      return;
    }
    S.link.pollTimer = setTimeout(() => pollResolve(S, jobId), 1000);
  }
}

async function startResolve(S) {
  const input = S.root.querySelector("#linkInput");
  const url = ((input ? input.value : S.link.url) || "").trim();
  S.link.url = url;
  if (S.link.busy) return;
  if (!url) {
    S.link.error = "Paste a Spotify, YouTube or SoundCloud link first.";
    renderLinkResults(S);
    if (input) input.focus({ preventScroll: true });
    return;
  }
  clearTimeout(S.link.pollTimer);
  S.link.jobId = null;
  S.link.busy = true;
  S.link.error = "";
  S.link.result = null;
  S.link.progress = { total: 0, completed: 0, stage: "Starting…" };
  S.link.pending = {};
  S.link.added = new Set();
  S.link.netFails = 0;
  S.link.addingAll = false;
  renderLinkResults(S);
  try {
    const job = await api("/resolve", { method: "POST", body: { url } });
    if (S.destroyed) return;
    if (!job || !job.id) throw new Error("Unexpected response from the server");
    S.link.jobId = job.id;
    S.link.progress = job.progress || S.link.progress;
    if (job.status === "done") {
      onResolveDone(S, job.result || { playlistName: "Playlist", tracks: [] });
      return;
    }
    if (job.status === "error") {
      S.link.busy = false;
      S.link.progress = null;
      S.link.error = job.error || "Could not fetch that link";
      renderLinkResults(S);
      return;
    }
    renderLinkResults(S);
    S.link.pollTimer = setTimeout(() => pollResolve(S, job.id), 450);
  } catch (err) {
    if (S.destroyed) return;
    S.link.busy = false;
    S.link.progress = null;
    S.link.error = (err && err.message) || "Could not fetch that link";
    renderLinkResults(S);
  }
}

async function addLinkTrack(S, idx, { auto = false } = {}) {
  const L = S.link;
  const res = L.result;
  if (!res) return;
  const t = res.tracks[idx];
  if (!t) return;
  const addedSet = L.added;
  const pending = L.pending;
  if (addedSet.has(idx) || pending[idx] || L.addingAll) return;
  pending[idx] = true;
  renderLinkResults(S);
  try {
    const data = await api(`/jams/${S.code}/tracks`, {
      method: "POST",
      body: { tracks: [resultToInput(t)] },
    });
    delete pending[idx];
    addedSet.add(idx);
    if (L.result === res) renderLinkResults(S);
    applyResult(S, data);
    if (!auto) toast("Added to the queue", "success", { timeout: 1800 });
  } catch (err) {
    delete pending[idx];
    if (L.result === res) renderLinkResults(S);
    if (err && err.status === 404) {
      toast("This jam no longer exists", "error");
      pollNow(S);
    } else {
      toast((err && err.message) || "Could not add that song", "error");
    }
  }
}

async function addLinkAll(S) {
  const L = S.link;
  const res = L.result;
  if (!res || L.addingAll) return;
  const tracks = res.tracks || [];
  const addedSet = L.added;
  const pending = L.pending;
  const idxs = [];
  for (let i = 0; i < tracks.length; i++) {
    if (!addedSet.has(i) && !pending[i]) idxs.push(i);
  }
  if (idxs.length === 0) return;
  L.addingAll = true;
  renderLinkResults(S);
  const CHUNK = 100;
  try {
    for (let c = 0; c < idxs.length; c += CHUNK) {
      const chunk = idxs.slice(c, c + CHUNK);
      const data = await api(`/jams/${S.code}/tracks`, {
        method: "POST",
        body: { tracks: chunk.map((i) => resultToInput(tracks[i])) },
      });
      for (const i of chunk) addedSet.add(i);
      if (L.result === res) renderLinkResults(S);
      applyResult(S, data);
    }
    toast(
      `Added ${idxs.length} ${idxs.length === 1 ? "song" : "songs"} to the queue`,
      "success",
    );
  } catch (err) {
    if (err && err.status === 404) {
      toast("This jam no longer exists", "error");
      pollNow(S);
    } else {
      toast((err && err.message) || "Could not add all songs", "error");
    }
  } finally {
    L.addingAll = false;
    if (L.result === res) renderLinkResults(S);
  }
}

function cancelResolve(S) {
  clearTimeout(S.link.pollTimer);
  S.link.jobId = null;
  S.link.busy = false;
  S.link.progress = null;
  S.link.error = "";
  renderLinkResults(S);
}

function bindLink(S) {
  const form = S.root.querySelector("#linkForm");
  const input = S.root.querySelector("#linkInput");
  const clear = S.root.querySelector("#linkClear");
  const results = S.root.querySelector("#linkResults");
  if (!form || !input || !clear || !results) return;

  const syncClear = () => {
    clear.hidden = input.value.length === 0;
  };
  syncClear();

  const clearInput = () => {
    input.value = "";
    S.link.url = "";
    syncClear();
    if (S.link.busy) cancelResolve(S);
  };

  input.addEventListener("input", () => {
    S.link.url = input.value;
    syncClear();
  });

  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && input.value) {
      e.stopPropagation();
      clearInput();
    }
  });

  clear.addEventListener("click", () => {
    clearInput();
    input.focus({ preventScroll: true });
  });

  form.addEventListener("submit", (e) => {
    e.preventDefault();
    startResolve(S);
  });

  results.addEventListener("click", (e) => {
    const addBtn = e.target.closest("[data-link-add]");
    if (addBtn) {
      if (addBtn.disabled) return;
      addLinkTrack(S, Number(addBtn.dataset.linkAdd));
      return;
    }
    const allBtn = e.target.closest('[data-link-act="add-all"]');
    if (allBtn) {
      if (!allBtn.disabled) addLinkAll(S);
      return;
    }
    const cancelBtn = e.target.closest('[data-link-act="cancel"]');
    if (cancelBtn) cancelResolve(S);
  });
}

/* ==========================================================================
   Shell + document listeners
   ========================================================================== */

function bindShellEvents(S) {
  const root = S.root;
  const copyBtn = root.querySelector("#copyLinkBtn");
  if (copyBtn) copyBtn.addEventListener("click", () => copyInviteLink(S));
  root.querySelectorAll(".tab").forEach((tabBtn) => {
    tabBtn.addEventListener("click", () => switchTab(S, tabBtn.dataset.tab));
  });
  const openBtn = root.querySelector("#openSheetBtn");
  const fab = root.querySelector("#fabAdd");
  const closeBtn = root.querySelector("#closeSheetBtn");
  const backdrop = root.querySelector("#sheetBackdrop");
  if (openBtn) openBtn.addEventListener("click", () => openSheet(S));
  if (fab) fab.addEventListener("click", () => openSheet(S));
  if (closeBtn) closeBtn.addEventListener("click", () => closeSheet(S));
  if (backdrop) backdrop.addEventListener("click", () => closeSheet(S));

  bindSearch(S);
  bindLink(S);
  bindPlaylistEvents(S);
  bindPlaybackControls(S);

  window.addEventListener("resize", () => syncPanelInert(S), {
    signal: S.docAbort.signal,
  });
  syncPanelInert(S);
}

function bindDocumentListeners(S) {
  const signal = S.docAbort.signal;

  document.addEventListener(
    "keydown",
    (e) => {
      if (S.destroyed) return;
      if (e.key === "Escape") {
        if (S.sheetOpen) {
          closeSheet(S);
          return;
        }
        if (
          S.editing.trackId != null &&
          !(e.target.classList && e.target.classList.contains("edit-input"))
        ) {
          cancelEdit(S);
        }
        return;
      }
      // Any key press counts as a user gesture: use it to start blocked audio.
      if (S.needsGesture && S.state && S.state.playback.isPlaying) {
        if (e.target.closest && e.target.closest("#listenBanner")) return;
        syncAudio(S);
      }
    },
    { signal },
  );

  document.addEventListener(
    "pointerdown",
    (e) => {
      if (S.destroyed || !S.needsGesture) return;
      if (!S.state || !S.state.playback.isPlaying) return;
      if (e.target.closest && e.target.closest("#listenBanner")) return;
      syncAudio(S);
    },
    { capture: true, signal },
  );

  document.addEventListener(
    "visibilitychange",
    () => {
      if (S.destroyed || document.hidden || !S.state) return;
      // Catch up immediately when the tab returns to the foreground.
      pollNow(S);
      if (S.state.playback.isPlaying) syncAudio(S);
    },
    { signal },
  );
}
