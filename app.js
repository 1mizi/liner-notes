(() => {
  const appEl = document.getElementById("app");
  const ALL_VIDEOS = Array.isArray(window.__LINER_NOTES_DATA__) ? window.__LINER_NOTES_DATA__ : [];
  const VIDEO_MAP = new Map(ALL_VIDEOS.map((v) => [v.slug, v]));

  const savedSplit = Number(localStorage.getItem("ln_split_pct"));
  const initialSplit = savedSplit >= 38 && savedSplit <= 74 ? savedSplit : 60;
  document.documentElement.style.setProperty("--split-left", `${initialSplit}%`);

  const state = {
    view: "archive",
    langMode: localStorage.getItem("ln_lang") || "both",
    q: "",
    artist: "",
    channel: "",
    tag: "",
    currentVideo: null,
    playerOpen: false,
    userDetached: false,
    playbackRate: 1,
    ytPlayer: null,
    ytReady: false,
    ytVideoId: null,
    pendingSeek: null,
    syncTimer: null,
    activeLineSeq: null,
    seekGraceUntil: 0,
    lastSavedAt: 0,
  };

  const PROGRESS_PREFIX = "ln_share_prog_v1:";
  const SYNC_LAG_SEC = 0.45;

  function loadProgress(slug) {
    if (!slug) return 0;
    try {
      const raw = localStorage.getItem(PROGRESS_PREFIX + slug);
      if (!raw) return 0;
      const sec = Number(JSON.parse(raw)?.sec || 0);
      return Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0;
    } catch (_) {
      return 0;
    }
  }

  function saveProgress(slug, sec, dur = 0) {
    if (!slug || !Number.isFinite(sec)) return;
    let clean = Math.max(0, Math.floor(sec));
    if (dur > 10 && clean >= dur - 3) clean = 0;
    try {
      if (clean <= 1) localStorage.removeItem(PROGRESS_PREFIX + slug);
      else localStorage.setItem(PROGRESS_PREFIX + slug, JSON.stringify({ sec: clean, ts: Date.now() }));
    } catch (_) {}
    updatePlayToggleLabel();
  }

  function updatePlayToggleLabel() {
    const btn = document.getElementById("togglePlayerBtn");
    const video = state.currentVideo;
    if (!btn || !video) return;
    if (state.playerOpen) {
      btn.textContent = "❚❚ 收起分屏";
      return;
    }
    const saved = loadProgress(video.slug);
    btn.textContent = saved > 2 ? `▶ 继续播放 ${formatSec(saved)}` : "▶ 分屏播放";
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function highlight(text, q) {
    const safe = esc(text);
    const clean = (q || "").trim();
    if (!clean) return safe;
    const escapedQ = clean.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return safe.replace(new RegExp(`(${escapedQ})`, "gi"), "<mark>$1</mark>");
  }

  function formatSec(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
  }

  function formatDate(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function isDesktopSplit() {
    return state.playerOpen && window.innerWidth > 900;
  }

  function getScrollContainer() {
    return isDesktopSplit() ? document.getElementById("transcriptCol") : null;
  }

  function updateReturnPill() {
    const btn = document.getElementById("returnLiveBtn");
    if (!btn) return;
    btn.classList.toggle("visible", state.playerOpen && state.userDetached && state.activeLineSeq !== null);
  }

  function scrollLineToReadingSpot(el, instant = false) {
    if (!el) return;
    const behavior = instant ? "auto" : "smooth";
    const container = getScrollContainer();
    if (container) {
      const cRect = container.getBoundingClientRect();
      const eRect = el.getBoundingClientRect();
      const nextTop = container.scrollTop + (eRect.top - cRect.top) - cRect.height * 0.30;
      container.scrollTo({ top: Math.max(0, nextTop), behavior });
    } else {
      const eRect = el.getBoundingClientRect();
      window.scrollTo({ top: Math.max(0, window.scrollY + eRect.top - window.innerHeight * 0.42), behavior });
    }
  }

  function resumeAutoFollow(scrollNow = true) {
    state.userDetached = false;
    updateReturnPill();
    if (scrollNow && state.activeLineSeq !== null) {
      const el = document.getElementById(`line-${state.activeLineSeq}`);
      if (el) scrollLineToReadingSpot(el);
    }
  }

  function markUserDetached() {
    if (!state.playerOpen || state.activeLineSeq === null) return;
    if (!state.userDetached) {
      state.userDetached = true;
      updateReturnPill();
    }
  }

  /* ==================== YouTube IFrame API ==================== */
  let ytApiPromise = null;
  function loadYouTubeAPI() {
    if (window.YT && window.YT.Player) return Promise.resolve();
    if (ytApiPromise) return ytApiPromise;
    ytApiPromise = new Promise((resolve, reject) => {
      const prev = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        if (typeof prev === "function") prev();
        resolve();
      };
      const tag = document.createElement("script");
      tag.src = "https://www.youtube.com/iframe_api";
      tag.async = true;
      tag.onerror = () => reject(new Error("YouTube Player 加载失败"));
      document.head.appendChild(tag);
    });
    return ytApiPromise;
  }

  function stopSyncLoop() {
    if (state.syncTimer) {
      clearInterval(state.syncTimer);
      state.syncTimer = null;
    }
  }

  function persistCurrentPlayerTime() {
    if (!state.currentVideo || !state.ytPlayer || !state.ytReady) return;
    try {
      const t = state.ytPlayer.getCurrentTime();
      const d = state.ytPlayer.getDuration() || state.currentVideo.duration_sec || 0;
      if (Number.isFinite(t)) saveProgress(state.currentVideo.slug, t, d);
    } catch (_) {}
  }

  function destroyPlayer() {
    persistCurrentPlayerTime();
    stopSyncLoop();
    if (state.ytPlayer) {
      try { state.ytPlayer.destroy(); } catch (_) {}
      state.ytPlayer = null;
    }
    state.ytReady = false;
    state.ytVideoId = null;
    state.pendingSeek = null;
    state.activeLineSeq = null;
    state.seekGraceUntil = 0;
    state.playerOpen = false;
    state.userDetached = false;
    state.playbackRate = 1;
    document.body.classList.remove("player-open", "is-resizing");
  }

  function updatePlayingLine(t, { forceScroll = false, exact = false } = {}) {
    if (!exact && Date.now() < state.seekGraceUntil) return;
    const lineEls = [...document.querySelectorAll(".line[data-sec]")];
    const effectiveTime = exact ? t + 0.05 : t - SYNC_LAG_SEC;
    let current = null;
    for (const el of lineEls) {
      if (Number(el.dataset.sec) <= effectiveTime) current = el;
      else break;
    }
    const seq = current ? Number(current.dataset.seq) : null;
    if (seq !== state.activeLineSeq || forceScroll) {
      for (const el of lineEls) el.classList.remove("is-playing");
      if (current) {
        current.classList.add("is-playing");
        if (!state.userDetached || forceScroll) scrollLineToReadingSpot(current);
      }
      state.activeLineSeq = seq;
      updateReturnPill();
    }
  }

  function startSyncLoop() {
    stopSyncLoop();
    state.syncTimer = setInterval(() => {
      if (!state.ytPlayer || !state.ytReady || !state.playerOpen) return;
      let t = 0;
      let dur = state.currentVideo?.duration_sec || 0;
      try {
        t = state.ytPlayer.getCurrentTime();
        const d = state.ytPlayer.getDuration();
        if (d > 0) dur = d;
      } catch (_) {
        return;
      }
      const clockEl = document.getElementById("playerClock");
      if (clockEl) clockEl.textContent = dur ? `${formatSec(t)} / ${formatSec(dur)}` : formatSec(t);
      updatePlayingLine(t, { forceScroll: false, exact: false });
      const now = Date.now();
      if (state.currentVideo && now - state.lastSavedAt >= 1000) {
        state.lastSavedAt = now;
        saveProgress(state.currentVideo.slug, t, dur);
      }
    }, 200);
  }

  function applyPlaybackRate(rate) {
    state.playbackRate = rate;
    document.querySelectorAll(".speed-btn").forEach((b) => {
      b.setAttribute("aria-pressed", String(Number(b.dataset.rate) === rate));
    });
    if (state.ytPlayer && state.ytReady) {
      try { state.ytPlayer.setPlaybackRate(rate); } catch (_) {}
    }
  }

  async function ensurePlayerOpenAndSeek(seekSec = null) {
    const video = state.currentVideo;
    if (!video || !video.youtube_id) return;

    const wasClosed = !state.playerOpen;
    if (wasClosed) {
      state.playerOpen = true;
      state.userDetached = false;
      document.body.classList.add("player-open");
      const toggleBtn = document.getElementById("togglePlayerBtn");
      if (toggleBtn) toggleBtn.setAttribute("aria-pressed", "true");
      updatePlayToggleLabel();
    }

    if (seekSec !== null) {
      state.userDetached = false;
      updateReturnPill();
      saveProgress(video.slug, seekSec, video.duration_sec || 0);
    }

    if (state.ytPlayer && state.ytVideoId === video.youtube_id) {
      if (state.ytReady) {
        if (seekSec !== null) {
          state.seekGraceUntil = Date.now() + 900;
          state.ytPlayer.seekTo(seekSec, true);
          state.ytPlayer.playVideo();
          updatePlayingLine(seekSec, { forceScroll: true, exact: true });
        } else if (wasClosed) {
          state.ytPlayer.playVideo();
          try { updatePlayingLine(state.ytPlayer.getCurrentTime(), { forceScroll: true, exact: true }); } catch (_) {}
        }
      } else if (seekSec !== null) {
        state.pendingSeek = seekSec;
      }
      return;
    }

    const savedSec = loadProgress(video.slug);
    const initialTarget = seekSec !== null ? seekSec : (savedSec > 2 ? savedSec : 0);
    state.pendingSeek = initialTarget;

    const statusEl = document.getElementById("playerStatus");
    if (location.protocol === "file:") {
      if (statusEl) {
        statusEl.innerHTML = `提示：file:// 协议可能被 YouTube 限制内嵌，建议运行文件夹内 .bat 打开，或 <a href="${esc(video.source_url)}&t=${Math.floor(initialTarget)}s" target="_blank" rel="noopener">去 YouTube 观看 ↗</a>`;
      }
    } else if (statusEl) {
      statusEl.textContent = initialTarget > 2 && seekSec === null ? `正在恢复到 ${formatSec(initialTarget)}…` : "载入中（仅首次）…";
    }

    try {
      await loadYouTubeAPI();
    } catch (_) {
      if (statusEl) statusEl.innerHTML = `无法载入播放器，请 <a href="${esc(video.source_url)}" target="_blank" rel="noopener">在 YouTube 打开 ↗</a>`;
      return;
    }

    if (!state.currentVideo || state.currentVideo.youtube_id !== video.youtube_id) return;
    if (!document.getElementById("ytPlayerMount")) return;

    state.ytVideoId = video.youtube_id;
    state.ytReady = false;
    const startAt = state.pendingSeek !== null ? state.pendingSeek : 0;

    state.ytPlayer = new window.YT.Player("ytPlayerMount", {
      videoId: video.youtube_id,
      playerVars: { rel: 0, modestbranding: 1, playsinline: 1, start: Math.floor(startAt) },
      events: {
        onReady: (ev) => {
          state.ytReady = true;
          if (statusEl && location.protocol !== "file:") statusEl.textContent = "点时间 / 双击字幕跳播 · 空格暂停";
          if (state.playbackRate !== 1) {
            try { ev.target.setPlaybackRate(state.playbackRate); } catch (_) {}
          }
          const target = state.pendingSeek !== null ? state.pendingSeek : 0;
          state.pendingSeek = null;
          if (target > 0) {
            state.seekGraceUntil = Date.now() + 900;
            ev.target.seekTo(target, true);
            ev.target.playVideo();
            updatePlayingLine(target, { forceScroll: true, exact: true });
          } else {
            ev.target.playVideo();
          }
          startSyncLoop();
        },
        onStateChange: (ev) => {
          if (ev.data === window.YT.PlayerState.PAUSED || ev.data === window.YT.PlayerState.ENDED) persistCurrentPlayerTime();
        },
        onError: () => {
          if (statusEl) statusEl.innerHTML = `无法内嵌播放，请用目录内 .bat 打开或 <a href="${esc(video.source_url)}" target="_blank" rel="noopener">去 YouTube 看 ↗</a>`;
        },
      },
    });
  }

  function closePlayerPane() {
    persistCurrentPlayerTime();
    state.playerOpen = false;
    state.userDetached = false;
    document.body.classList.remove("player-open");
    const toggleBtn = document.getElementById("togglePlayerBtn");
    if (toggleBtn) toggleBtn.setAttribute("aria-pressed", "false");
    updatePlayToggleLabel();
    updateReturnPill();
    if (state.ytPlayer && state.ytReady) {
      try { state.ytPlayer.pauseVideo(); } catch (_) {}
    }
  }

  window.addEventListener("pagehide", persistCurrentPlayerTime);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") persistCurrentPlayerTime();
  });

  /* ==================== 中线拖拽调宽 ==================== */
  let isDraggingSplit = false;
  window.addEventListener("mousemove", (e) => {
    if (!isDraggingSplit) return;
    const pct = Math.min(74, Math.max(38, (e.clientX / window.innerWidth) * 100));
    const rounded = Math.round(pct * 10) / 10;
    document.documentElement.style.setProperty("--split-left", `${rounded}%`);
    localStorage.setItem("ln_split_pct", String(rounded));
  });
  window.addEventListener("mouseup", () => {
    if (!isDraggingSplit) return;
    isDraggingSplit = false;
    document.body.classList.remove("is-resizing");
  });
  window.addEventListener("wheel", () => {
    if (state.playerOpen && window.innerWidth <= 900) markUserDetached();
  }, { passive: true });

  function bindSplitResizer() {
    const resizer = document.getElementById("splitResizer");
    if (!resizer) return;
    resizer.addEventListener("mousedown", (e) => {
      if (window.innerWidth <= 900) return;
      e.preventDefault();
      isDraggingSplit = true;
      document.body.classList.add("is-resizing");
    });
    resizer.addEventListener("dblclick", () => {
      document.documentElement.style.setProperty("--split-left", "60%");
      localStorage.setItem("ln_split_pct", "60");
    });
  }

  /* ==================== Hash 路由（file:// 与静态服务器通用） ==================== */
  function goHash(hash) {
    location.hash = hash;
  }

  function renderRoute() {
    const raw = (location.hash || "#/").replace(/^#/, "");
    const [pathPart, queryPart] = raw.split("?");
    const m = pathPart.match(/^\/v\/([^/]+)$/);
    if (m) {
      const slug = decodeURIComponent(m[1]);
      const params = new URLSearchParams(queryPart || "");
      renderReader(slug, {
        jumpSec: params.has("t") ? Number(params.get("t")) : null,
        jumpSeq: params.has("line") ? Number(params.get("line")) : null,
      });
    } else {
      destroyPlayer();
      renderArchive();
    }
  }

  window.addEventListener("hashchange", renderRoute);

  /* ==================== 本地搜索与筛选 ==================== */
  function queryArchive() {
    const artists = [...new Set(ALL_VIDEOS.map((v) => v.artist).filter(Boolean))].sort();
    const channels = [...new Set(ALL_VIDEOS.map((v) => v.channel).filter(Boolean))].sort();
    const tags = [...new Set(ALL_VIDEOS.flatMap((v) => v.tags || []))].sort();

    let filtered = ALL_VIDEOS.slice();
    if (state.artist) filtered = filtered.filter((v) => (v.artist || "").toLowerCase() === state.artist.toLowerCase());
    if (state.channel) filtered = filtered.filter((v) => (v.channel || "").toLowerCase() === state.channel.toLowerCase());
    if (state.tag) filtered = filtered.filter((v) => (v.tags || []).some((t) => t.toLowerCase() === state.tag.toLowerCase()));

    const q = state.q.trim().toLowerCase();
    const line_hits = [];
    if (q) {
      const hitSlugs = new Set();
      for (const v of filtered) {
        for (const sec of v.sections || []) {
          for (const ln of sec.lines || []) {
            if ((ln.en || "").toLowerCase().includes(q) || (ln.zh || "").toLowerCase().includes(q)) {
              hitSlugs.add(v.slug);
              if (line_hits.length < 120) {
                line_hits.push({
                  seq: ln.seq,
                  start_sec: ln.start_sec,
                  time_label: ln.time_label,
                  en: ln.en,
                  zh: ln.zh,
                  slug: v.slug,
                  title: v.title,
                  artist: v.artist,
                  theme: v.theme,
                });
              }
            }
          }
        }
      }
      filtered = filtered.filter(
        (v) =>
          hitSlugs.has(v.slug) ||
          (v.title || "").toLowerCase().includes(q) ||
          (v.title_zh || "").toLowerCase().includes(q) ||
          (v.artist || "").toLowerCase().includes(q) ||
          (v.channel || "").toLowerCase().includes(q) ||
          (v.subtitle || "").toLowerCase().includes(q) ||
          (v.tags || []).some((t) => t.toLowerCase().includes(q))
      );
    }

    return { videos: filtered, line_hits, facets: { artists, channels, tags }, total: ALL_VIDEOS.length };
  }

  function renderArchive() {
    state.view = "archive";
    state.currentVideo = null;
    document.body.dataset.view = "archive";
    document.body.dataset.theme = "editorial";
    document.title = "译页 · Liner Notes";

    appEl.innerHTML = `
      <header class="archive-header">
        <div class="wrap">
          <div class="archive-top">
            <span>LINER NOTES · ARCHIVE</span>
            <span>共收录 ${ALL_VIDEOS.length} 篇</span>
          </div>
          <div class="archive-brand">
            <h1>Liner Notes<span>译页</span></h1>
          </div>
          <p class="archive-sub">YouTube 访谈与歌词拆解 · 双语逐句档案馆</p>
        </div>
      </header>
      <div class="archive-controls">
        <div class="wrap">
          <div class="search-row">
            <input type="search" id="archiveSearch" value="${esc(state.q)}" placeholder="搜索全库：标题、艺人、任意一句英文或中文…" autocomplete="off" />
            <button type="button" class="search-clear ${state.q ? "visible" : ""}" id="clearSearchBtn">清空</button>
          </div>
          <div class="facet-row" id="facetRow"></div>
        </div>
      </div>
      <main class="archive-main">
        <div class="wrap" id="archiveBody"></div>
      </main>
    `;

    const searchInput = document.getElementById("archiveSearch");
    const clearBtn = document.getElementById("clearSearchBtn");
    searchInput.addEventListener("input", () => {
      state.q = searchInput.value;
      clearBtn.classList.toggle("visible", !!state.q.trim());
      refreshArchiveView();
    });
    clearBtn.addEventListener("click", () => {
      state.q = "";
      searchInput.value = "";
      clearBtn.classList.remove("visible");
      searchInput.focus();
      refreshArchiveView();
    });

    refreshArchiveView();
  }

  function refreshArchiveView() {
    const data = queryArchive();
    const row = document.getElementById("facetRow");
    const hasFilter = !!(state.artist || state.channel || state.tag);
    const parts = [`<button type="button" class="chip ${!hasFilter ? "active" : ""}" data-reset="1">全部</button>`];
    if (data.facets.artists.length) {
      parts.push(`<span class="facet-label">艺人</span>`);
      for (const a of data.facets.artists) parts.push(`<button type="button" class="chip ${state.artist === a ? "active" : ""}" data-artist="${esc(a)}">${esc(a)}</button>`);
    }
    if (data.facets.channels.length) {
      parts.push(`<span class="facet-label">频道</span>`);
      for (const c of data.facets.channels) parts.push(`<button type="button" class="chip ${state.channel === c ? "active" : ""}" data-channel="${esc(c)}">${esc(c)}</button>`);
    }
    if (data.facets.tags.length) {
      parts.push(`<span class="facet-label">标签</span>`);
      for (const t of data.facets.tags) {
        if (data.facets.artists.includes(t) || data.facets.channels.includes(t)) continue;
        parts.push(`<button type="button" class="chip ${state.tag === t ? "active" : ""}" data-tag="${esc(t)}">${esc(t)}</button>`);
      }
    }
    row.innerHTML = parts.join("");
    row.querySelectorAll(".chip").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (btn.dataset.reset) { state.artist = ""; state.channel = ""; state.tag = ""; }
        else if (btn.dataset.artist) state.artist = state.artist === btn.dataset.artist ? "" : btn.dataset.artist;
        else if (btn.dataset.channel) state.channel = state.channel === btn.dataset.channel ? "" : btn.dataset.channel;
        else if (btn.dataset.tag) state.tag = state.tag === btn.dataset.tag ? "" : btn.dataset.tag;
        refreshArchiveView();
      });
    });

    const body = document.getElementById("archiveBody");
    const q = state.q.trim();
    if (!data.videos.length && !data.line_hits.length) {
      body.innerHTML = `<div class="empty-msg">没有找到包含「${esc(q)}」的内容。</div>`;
      return;
    }

    let html = `<div class="list-section-title"><span>收录篇目</span><span>${data.videos.length} / ${data.total} 篇</span></div>`;
    data.videos.forEach((v, idx) => {
      const num = String(idx + 1).padStart(2, "0");
      const savedSec = loadProgress(v.slug);
      const metaParts = [
        v.artist,
        v.channel,
        v.line_count ? `${v.line_count} 句` : "",
        savedSec > 2 ? `上次看到 ${formatSec(savedSec)}` : "",
        formatDate(v.created_at),
      ].filter(Boolean);
      html += `
        <a class="catalog-row" href="#/v/${encodeURIComponent(v.slug)}">
          <span class="swatch" data-t="${esc(v.theme)}">${num}</span>
          <div>
            <div class="catalog-title-line">
              <span class="catalog-title">${highlight(v.title, q)}</span>
              ${v.title_zh ? `<span class="catalog-title-zh">${highlight(v.title_zh, q)}</span>` : ""}
            </div>
            <div class="catalog-meta">${metaParts.map((m) => `<span>${highlight(m, q)}</span>`).join("")}</div>
          </div>
          <div class="catalog-right">${esc(v.duration_label || "")}</div>
        </a>
      `;
    });

    if (q && data.line_hits.length) {
      html += `<div class="list-section-title" style="margin-top:34px;"><span>跨篇句子命中</span><span>共 ${data.line_hits.length} 处</span></div>`;
      for (const h of data.line_hits) {
        const href = `#/v/${encodeURIComponent(h.slug)}?line=${h.seq}&t=${h.start_sec}`;
        html += `
          <a class="hit-row" href="${href}">
            <span class="hit-time">${esc(h.time_label)}</span>
            <div>
              <div class="hit-source">
                <span class="hit-dot swatch" data-t="${esc(h.theme)}"></span>
                <span>${esc(h.title)}${h.artist ? ` · ${esc(h.artist)}` : ""}</span>
              </div>
              <p class="hit-en">${highlight(h.en, q)}</p>
              <p class="hit-zh">${highlight(h.zh, q)}</p>
            </div>
          </a>
        `;
      }
    }
    body.innerHTML = html;
  }

  /* ==================== 单篇阅读页 ==================== */
  function renderReader(slug, opts = {}) {
    destroyPlayer();
    state.view = "reader";
    document.body.dataset.view = "reader";
    document.body.dataset.lang = state.langMode;

    const video = VIDEO_MAP.get(slug);
    if (!video) {
      appEl.innerHTML = `<main class="wrap" style="padding:64px 0;"><p>未找到该篇译稿。</p><p style="margin-top:16px;"><a class="top-link" href="#/">← 返回目录</a></p></main>`;
      return;
    }

    state.currentVideo = video;
    document.body.dataset.theme = video.theme || "editorial";
    document.title = `${video.title}${video.artist ? ` · ${video.artist}` : ""}｜译页`;

    const pianoMark = video.motif === "piano"
      ? `<span class="keys-mark" aria-hidden="true"><i class="b"></i><i class="b"></i><i></i><i class="b"></i><i class="b"></i><i class="b"></i><i></i></span>`
      : "";
    const topChannel = (video.channel || "LINER NOTES").toUpperCase();
    const subtitle = video.subtitle || [video.artist, "中英逐句对照"].filter(Boolean).join(" · ");
    const compactTitle = [video.title, video.artist].filter(Boolean).join(" · ");

    let sectionsHtml = "";
    for (const sec of video.sections || []) {
      const codeHtml = sec.code ? `<small>${esc(sec.code)}</small>` : "";
      sectionsHtml += `<h2>${codeHtml}${esc(sec.title)}</h2>`;
      for (const ln of sec.lines || []) {
        sectionsHtml += `
          <div class="line ${esc(ln.kind || "talk")}" data-seq="${ln.seq}" data-sec="${ln.start_sec}" id="line-${ln.seq}" title="双击跳到此处播放">
            <button type="button" class="time-btn" data-seek="${ln.start_sec}" title="定位到 ${esc(ln.time_label)}">${esc(ln.time_label)}</button>
            <div>
              <p lang="en">${esc(ln.en)}</p>
              <p lang="zh-CN">${esc(ln.zh)}</p>
            </div>
          </div>
        `;
      }
    }

    const notesHtml = (video.notes || []).map((n) => `<p>${esc(n)}</p>`).join("");
    const tagsHtml = (video.tags || []).map((t) => `<button type="button" class="chip" data-jump-tag="${esc(t)}">${esc(t)}</button>`).join("");

    appEl.innerHTML = `
      <header class="reader-header">
        <div class="wrap">
          <div class="top">
            <span>${esc(topChannel)}</span>
            <a href="${esc(video.source_url)}" target="_blank" rel="noopener">YouTube ↗${video.duration_label ? `　${esc(video.duration_label)}` : ""}</a>
          </div>
          <h1>${esc(video.title)}${video.title_zh ? `<span>${esc(video.title_zh)}</span>` : ""}</h1>
          <div class="sub"><p>${esc(subtitle)}</p>${pianoMark}</div>
        </div>
      </header>

      <nav class="reader-nav">
        <div class="wrap">
          <a href="#/" class="nav-btn">← 目录</a>
          <span class="nav-title-chip" title="${esc(compactTitle)}"><span class="nav-title-dot"></span><span>${esc(compactTitle)}</span></span>
          <span class="nav-sep"></span>
          <button type="button" class="nav-btn mode-btn" data-mode="both" aria-pressed="${state.langMode === "both"}">中英对照</button>
          <button type="button" class="nav-btn mode-btn" data-mode="en" aria-pressed="${state.langMode === "en"}">英文</button>
          <button type="button" class="nav-btn mode-btn" data-mode="zh" aria-pressed="${state.langMode === "zh"}">中文</button>
          <div class="nav-right">
            ${video.youtube_id ? `<button type="button" class="nav-btn player-toggle" id="togglePlayerBtn" aria-pressed="false">▶ 分屏播放</button>` : ""}
            <a href="${esc(video.source_url)}" target="_blank" rel="noopener" class="nav-btn" title="在 YouTube 打开">↗</a>
          </div>
        </div>
      </nav>

      <div class="reader-shell">
        <aside class="player-pane" aria-label="页内视频播放器">
          <div class="player-stage">
            <div class="player-frame-box"><div id="ytPlayerMount"></div></div>
          </div>
          <div class="player-bar">
            <div class="player-clock-group">
              <span class="player-clock" id="playerClock">00:00${video.duration_label ? ` / ${esc(video.duration_label)}` : ""}</span>
              <span class="player-status" id="playerStatus">点时间 / 双击字幕跳播 · 空格暂停</span>
            </div>
            <div class="player-bar-btns">
              <div class="speed-group" role="group" aria-label="播放倍速">
                <button type="button" class="speed-btn" data-rate="0.75" aria-pressed="false">0.75x</button>
                <button type="button" class="speed-btn" data-rate="1" aria-pressed="true">1x</button>
                <button type="button" class="speed-btn" data-rate="1.25" aria-pressed="false">1.25x</button>
              </div>
              <button type="button" class="mini-btn" id="replayLineBtn">重播本句</button>
              <button type="button" class="mini-btn" id="closePlayerBtn">收起</button>
            </div>
          </div>
        </aside>

        <div class="split-resizer" id="splitResizer" title="拖动调整视频与字幕宽度（双击还原 60/40）"></div>

        <div class="transcript-col" id="transcriptCol">
          <main>${sectionsHtml}</main>
          <footer class="reader-footer">
            ${notesHtml}
            ${tagsHtml ? `<div class="foot-tags">${tagsHtml}</div>` : ""}
            <a class="top-link" href="#top" id="backTopLink">回到开头 ↑</a>
          </footer>
        </div>
      </div>

      <button type="button" class="return-live-btn" id="returnLiveBtn">
        <span class="return-live-dot"></span><span>回到当前句</span>
      </button>
    `;

    document.getElementById("backTopLink").addEventListener("click", (e) => {
      e.preventDefault();
      const container = getScrollContainer();
      if (container) { markUserDetached(); container.scrollTo({ top: 0, behavior: "smooth" }); }
      else window.scrollTo({ top: 0, behavior: "smooth" });
    });

    document.querySelectorAll(".mode-btn").forEach((b) => b.addEventListener("click", () => setLangMode(b.dataset.mode)));

    const togglePlayerBtn = document.getElementById("togglePlayerBtn");
    if (togglePlayerBtn) {
      updatePlayToggleLabel();
      togglePlayerBtn.addEventListener("click", () => {
        if (state.playerOpen) closePlayerPane();
        else ensurePlayerOpenAndSeek(null);
      });
    }

    document.getElementById("closePlayerBtn")?.addEventListener("click", closePlayerPane);
    document.querySelectorAll(".speed-btn").forEach((b) => b.addEventListener("click", () => applyPlaybackRate(Number(b.dataset.rate))));
    document.getElementById("replayLineBtn")?.addEventListener("click", () => {
      if (state.activeLineSeq !== null) {
        const el = document.getElementById(`line-${state.activeLineSeq}`);
        if (el) ensurePlayerOpenAndSeek(Number(el.dataset.sec));
      }
    });
    document.getElementById("returnLiveBtn")?.addEventListener("click", () => resumeAutoFollow(true));

    const transcriptCol = document.getElementById("transcriptCol");
    transcriptCol.addEventListener("wheel", markUserDetached, { passive: true });
    transcriptCol.addEventListener("touchstart", markUserDetached, { passive: true });
    transcriptCol.addEventListener("mousedown", (e) => {
      if (e.offsetX > transcriptCol.clientWidth - 18) markUserDetached();
    });

    document.querySelectorAll(".time-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        const sec = Number(btn.dataset.seek || 0);
        if (video.youtube_id) ensurePlayerOpenAndSeek(sec);
        else if (video.source_url) window.open(video.source_url, "_blank", "noopener");
      });
    });

    document.querySelectorAll(".line[data-sec]").forEach((lineEl) => {
      lineEl.addEventListener("dblclick", () => {
        window.getSelection()?.removeAllRanges();
        if (video.youtube_id) ensurePlayerOpenAndSeek(Number(lineEl.dataset.sec || 0));
      });
    });

    bindSplitResizer();

    document.querySelectorAll("[data-jump-tag]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.q = ""; state.artist = ""; state.channel = ""; state.tag = btn.dataset.jumpTag;
        goHash("#/");
      });
    });

    if (opts.jumpSeq) {
      const targetEl = document.getElementById(`line-${opts.jumpSeq}`);
      if (targetEl) {
        setTimeout(() => {
          targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
          targetEl.classList.add("is-flash");
          setTimeout(() => targetEl.classList.remove("is-flash"), 1600);
        }, 60);
      }
    } else {
      window.scrollTo(0, 0);
    }
  }

  function setLangMode(mode) {
    const container = getScrollContainer();
    const lines = [...document.querySelectorAll(".line")];
    const topThreshold = container ? container.getBoundingClientRect().top + 12 : 68;
    const anchor = lines.find((x) => x.getBoundingClientRect().bottom > topThreshold);
    const beforeTop = anchor ? anchor.getBoundingClientRect().top : 0;

    state.langMode = mode;
    localStorage.setItem("ln_lang", mode);
    document.body.dataset.lang = mode;
    document.querySelectorAll(".mode-btn").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.mode === mode)));

    if (anchor && beforeTop < topThreshold + 120) {
      const delta = anchor.getBoundingClientRect().top - beforeTop;
      if (container) container.scrollTop += delta;
      else window.scrollBy(0, delta);
    }
  }

  window.addEventListener("keydown", (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const tag = (document.activeElement?.tagName || "").toLowerCase();
    if (tag === "input" || tag === "textarea" || tag === "select") return;
    if (state.view !== "reader") return;
    if (e.key === "1") setLangMode("both");
    else if (e.key === "2") setLangMode("en");
    else if (e.key === "3") setLangMode("zh");
    else if (e.code === "Space" && state.playerOpen && state.ytPlayer && state.ytReady) {
      e.preventDefault();
      const st = state.ytPlayer.getPlayerState();
      if (st === window.YT.PlayerState.PLAYING) state.ytPlayer.pauseVideo();
      else state.ytPlayer.playVideo();
    }
  });

  renderRoute();
})();
