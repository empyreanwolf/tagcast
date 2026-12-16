"use strict";

// Downloads (fork v9): check songs/albums against iBroadcast and the download history,
// decide about possible duplicates, see the queue and the history, import the old
// Galaxy/Telegram histories and choose the download folder. Duplicates are never
// queued automatically, and nothing is uploaded to iBroadcast.
const downloadsView = {
  tab: "galaxy", lines: "", galaxy: null, poll: null, info: null, queue: null, held: null, results: null, checkKind: "song",
  history: {query: "", source: "", offset: 0, data: null}, picked: new Set(), busy: false, timer: null,
  persistError: "", stalled: [],
};
const downloadsTabs = [["youtube", "YouTube"], ["galaxy", "Galaxy"], ["bandcamp", "Bandcamp"], ["soulseek", "Soulseek"], ["more", "More sources"], ["discography", "Discography"], ["labels", "Labels"], ["missing", "Missing"], ["tagclean", "Clean up"], ["upload", "Upload"], ["check", "Check"], ["pagelist", "From a page"], ["decide", "Needs your decision"], ["queue", "Queue & history"], ["settings", "Settings"]];
const downloadsStatusLabels = {have: "In iBroadcast", partly: "Partly (other edition)", downloaded: "Downloaded before", folder: "In your download folder", new: "New"};
const downloadsSourceLabels = {youtube: "YouTube", galaxy: "Galaxy", telegram: "Telegram", bandcamp: "Bandcamp", soulseek: "Soulseek", more: "YouTube/SoundCloud/Audiomack", search: "Search", manual: "Added here"};

function downloadsDate(seconds) {
  if (!seconds) return "";
  return new Date(seconds * 1000).toLocaleDateString("en-GB", {day: "numeric", month: "short", year: "numeric"});
}

// Every failure shows its message with the fork version and plays the alert sound.
function downloadsError(error) {
  setActionStatus("#downloads-status", `${error.message || error} (${artistCleanupVersion})`);
  artistCleanupAlarm();
}

function downloadsNote(message) {
  setActionStatus("#downloads-status", "");
  if (message) toast(message);
}

function showDownloads(tab) {
  if (tab) downloadsView.tab = tab;
  else if (["queue", "upload"].includes(downloadsView.tab) && downloadsView.lastTab) downloadsView.tab = downloadsView.lastTab;  // v70: the menu has its own Queue & history
  showScreen("downloads");
  $("#downloads-version").textContent = artistCleanupVersion;
  renderDownloads();
  loadDownloads();
}

async function loadDownloads() {
  try {
    const [info, queue, galaxy, finding, moreLinks] = await Promise.all([api("/api/downloads"), api("/api/downloads/queue"), api("/api/galaxy/status"), api("/api/discography/active"), api("/api/more/links/active")]);
    downloadsView.finding = finding.jobs; downloadsView.search = finding.search || null;
    downloadsView.info = info; downloadsView.queue = queue.queue; downloadsView.held = queue.held; downloadsView.galaxy = galaxy;
    downloadsView.persistError = queue.persist_error || ""; downloadsView.stalled = queue.stalled || [];
    for (const id of [...downloadsView.picked]) if (!queue.held.some(h => h.id === id)) downloadsView.picked.delete(id);
    if (downloadsView.tab === "queue") await loadDownloadsHistory();
    moreLinksPoll(moreLinks.jobs);
    renderDownloads();
    downloadsPoll();
  } catch (error) { downloadsError(error); }
}

// While songs download, refresh only the queue box and the Galaxy status line (never the
// fields you are typing in), every 1.5 s, and only while the Downloads page is open.
// v107: also keeps polling while a pasted/picked link is still being read in the background.
function downloadsBusy() {
  return (downloadsView.queue || []).some(i => i.state === "active" || (i.state === "queued" && i.payload))
    || (downloadsView.finding || []).some(f => f.state === "running")
    || Object.keys(moreView.linkJobs).length > 0;
}

function downloadsPoll() {
  clearTimeout(downloadsView.poll);
  if (state.screen !== "downloads" || !downloadsBusy()) return;
  downloadsView.poll = setTimeout(async () => {
    if (state.screen !== "downloads") return;
    try {
      const before = downloadsView.held?.length || 0;
      const [queue, galaxy, finding, info, moreLinks] = await Promise.all([api("/api/downloads/queue"), api("/api/galaxy/status"), api("/api/discography/active"), api("/api/downloads"), api("/api/more/links/active")]);
      const waitingBefore = downloadsView.info?.genre_waiting || 0;
      if (info && downloadsView.info) downloadsView.info.genre_waiting = info.genre_waiting || 0;
      // fork v110: a finished download adds a row to the history; reload the table while you are looking at it (not while you type in its search).
      if (info && downloadsView.info && info.history !== downloadsView.info.history) {
        downloadsView.info.history = info.history;
        if (info.history_sources) downloadsView.info.history_sources = info.history_sources;
        if (downloadsView.tab === "queue" && document.activeElement?.id !== "downloads-history-search") { await loadDownloadsHistory(); renderDownloads(); }
      }
      downloadsView.finding = finding.jobs; downloadsView.search = finding.search || null;
      const failed = (downloadsView.queue || []).filter(i => i.state === "failed").length;
      downloadsView.queue = queue.queue; downloadsView.held = queue.held; downloadsView.galaxy = galaxy;
      downloadsView.persistError = queue.persist_error || ""; downloadsView.stalled = queue.stalled || [];
      if (queue.queue.filter(i => i.state === "failed").length > failed) artistCleanupAlarm();
      moreLinksPoll(moreLinks.jobs);
      downloadsManagerRender();
      if ($("#galaxy-status")) $("#galaxy-status").innerHTML = galaxyStatusHtml();
      if (before !== queue.held.length || waitingBefore !== (downloadsView.info?.genre_waiting || 0)) $("#downloads-tabs").innerHTML = downloadsTabsHtml();
    } catch { /* the next full load shows the error */ }
    downloadsPoll();
  }, 1500);
}

function downloadsTabsHtml() {
  const view = downloadsView, held = view.held?.length || 0, waiting = view.info?.genre_waiting || 0;
  const banner = waiting && view.tab !== "tagclean" ? `<p class="dl-genre-banner" role="status"><b>${waiting}</b> downloaded ${waiting === 1 ? "song needs" : "songs need"} a genre from you (Tagcast was not sure).
    <button type="button" class="button small primary" data-downloads-tab="tagclean">Choose genres</button></p>` : "";
  return banner + downloadsTabs.map(([key, label]) => `<button type="button" role="tab" data-downloads-tab="${key}"
    aria-selected="${view.tab === key}" tabindex="${view.tab === key ? 0 : -1}">${label}${key === "tagclean" && view.info?.genre_waiting ? ` <b class="dl-count">${view.info.genre_waiting}</b>` : ""}${key === "decide" && held ? ` <b class="dl-count">${held}</b>` : ""}${key === "missing" && typeof missingView !== "undefined" && missingView.releases?.unseen ? ` <b class="dl-count">${missingView.releases.unseen}</b>` : ""}</button>`).join("");
}


// v58: every table and list on the Downloads page can be folded away. Each one sits under a heading line
// (the heading before it, or the tab name); open or closed is remembered per section in this browser.
const DL_COLLAPSE_KEY = "tagcast-downloads-collapsed", dlDefaultClosed = new Set(["Finding sources"]);

function dlCollapsedState() {
  try { return JSON.parse(localStorage.getItem(DL_COLLAPSE_KEY) || "{}") || {}; } catch { return {}; }
}

function dlSectionOpen(label) {
  const saved = dlCollapsedState()[label];
  return typeof saved === "boolean" ? saved : !dlDefaultClosed.has(label);
}

function downloadsCollapsify(html, fallback) {
  const used = new Map();
  let out = "", at = 0;
  const open = /<(table|ul)\b([^>]*)>/g;
  for (let m; (m = open.exec(html));) {
    if (m[1] === "ul" && (!/class="[^"]*\bdl-list\b/.test(m[2]) || /\bdl-nofold\b/.test(m[2]))) continue;
    let depth = 1, i = open.lastIndex;
    const tag = new RegExp(`<(/?)${m[1]}\\b[^>]*>`, "g");
    tag.lastIndex = i;
    for (let t; depth && (t = tag.exec(html));) { depth += t[1] ? -1 : 1; i = tag.lastIndex; }
    if (depth) continue;
    const block = html.slice(m.index, i);
    const heads = [...html.slice(at, m.index).matchAll(/<h[23][^>]*>([\s\S]*?)<\/h[23]>/g)];
    let label = (heads.length ? heads[heads.length - 1][1] : fallback).replace(/<span[\s\S]*?<\/span>/g, "").replace(/<[^>]*>/g, "").split(" · ")[0].trim() || fallback;
    const n = (used.get(label) || 0) + 1; used.set(label, n);
    if (n > 1) label += ` ${n}`;
    const rows = (block.match(m[1] === "table" ? /<tr\b/g : /<li\b/g) || []).length - (m[1] === "table" ? 1 : 0);
    out += html.slice(at, m.index) + `<details class="dl-fold" data-dl-fold="${escapeHtml(label)}" ${dlSectionOpen(label) ? "open" : ""}>
      <summary data-dl-fold-toggle="${escapeHtml(label)}">${escapeHtml(label)} <span class="muted">${Math.max(0, rows)}</span></summary>${block}</details>`;
    at = i; open.lastIndex = i;
  }
  return out + html.slice(at);
}

// v105: these tabs have their own full-page list (Clean up's genre queue, Upload's batch, Check's
// results, From a page's reader, Needs your decision, Missing's own sub-tabs) - the global queue
// banner on top of all of that was just noise, not something to decide anything from.
const DOWNLOADS_QUEUE_BANNER_HIDDEN = new Set(["missing", "tagclean", "upload", "check", "pagelist", "decide"]);

function downloadsManagerRender() {
  const box = $("#dl-queue-box");
  if (!box) return;
  box.innerHTML = DOWNLOADS_QUEUE_BANNER_HIDDEN.has(downloadsView.tab) ? "" : downloadsCollapsify(downloadsQueueBoxHtml(), "Queue");
}

async function loadDownloadsHistory() {
  const h = downloadsView.history;
  const params = new URLSearchParams({q: h.query, source: h.source, offset: String(h.offset)});
  h.data = await api(`/api/downloads/history?${params}`);
}

// v65: on tabs with a search box, the search and its results come first and the queue follows.
const DOWNLOADS_SEARCH_TABS = new Set(["youtube", "galaxy", "bandcamp", "soulseek", "more", "discography", "labels", "pagelist", "check"]);

// v70: "Queue & history" has its own entry in the left menu; it lights up instead of Downloads on that tab.
function syncDownloadsNav() {
  const view = downloadsView, onPage = state.screen === "downloads";
  if (view.tab !== "queue" && view.tab !== "upload") view.lastTab = view.tab;
  $("#show-downloads")?.classList.toggle("active", onPage && view.tab !== "queue" && view.tab !== "upload");
  $("#show-upload")?.classList.toggle("active", onPage && view.tab === "upload");
  $("#show-dl-queue")?.classList.toggle("active", onPage && view.tab === "queue");
  const count = $("#dl-queue-count");
  if (count) {
    const waiting = (view.queue || []).filter(i => ["queued", "running", "active"].includes(i.state)).length;
    count.textContent = waiting ? String(waiting) : ""; count.hidden = !waiting;
  }
}

function renderDownloads() {
  const view = downloadsView;
  syncDownloadsNav();
  $("#downloads-page")?.classList.toggle("dl-queue-last", DOWNLOADS_SEARCH_TABS.has(view.tab));
  $("#downloads-tabs").innerHTML = downloadsTabsHtml();
  // fork v169: each tab's script loads on its own (defer); a click before one has loaded showed a blank page and a
  // ReferenceError. The tab now says it is loading and draws itself again a moment later.
  const tabs = {youtube: "youtubeHtml", galaxy: "galaxyHtml", bandcamp: "bandcampHtml", soulseek: "soulseekHtml", more: "moreHtml", discography: "discographyHtml", labels: "labelsHtml", missing: "missingHtml", tagclean: "tagcleanHtml", upload: "uploaderHtml", check: "downloadsCheckHtml", pagelist: "pagelistHtml", decide: "downloadsDecideHtml", queue: "downloadsQueueHtml", settings: "downloadsSettingsHtml"};
  const draw = globalThis[tabs[view.tab]];
  if (typeof draw !== "function") setTimeout(() => { if (state.screen === "downloads") renderDownloads(); }, 300);
  const body = typeof draw === "function" ? draw() : '<p class="muted" role="status">Loading…</p>';
  $("#downloads-content").innerHTML = downloadsCollapsify(body, downloadsTabs.find(([k]) => k === view.tab)?.[1] || "List");
  // The download manager always sits at the top of the page (v54), whichever tab is open.
  downloadsManagerRender();
}

function downloadsYouHave(rows) {
  return (rows || []).map(r => r.where === "folder" ? `<span>In your download folder: ${escapeHtml(r.path || r.title)}</span>` : r.where === "ibroadcast"
    ? `<span>iBroadcast: ${escapeHtml(r.title)} · ${escapeHtml(r.artist)}${r.album ? ` · <i>${escapeHtml(r.album)}</i>` : ""}${r.tracks ? ` · ${r.tracks} ${r.tracks === 1 ? "track" : "tracks"}` : ""}${r.edition ? " · other edition" : ""}</span>`
    : `<span>Downloaded ${escapeHtml(downloadsDate(r.when) || "before")} via ${escapeHtml(downloadsSourceLabels[r.source] || r.source || "?")}${r.pc ? ` at <b>${escapeHtml(r.pc)}</b>` : ""}, not uploaded yet: ${escapeHtml(r.title)}${r.artist ? ` · ${escapeHtml(r.artist)}` : ""}${r.songs ? ` (${r.songs <= 3 ? "Single" : r.songs <= 6 ? "EP" : "Album"}, ${r.songs} songs)` : r.album ? ` · <i>${escapeHtml(r.album)}</i>` : ""}</span>`).join("");
}

// fork v110: Album, EP, Single or Song - from the release type when it is known, else from the song count.
function downloadsReleaseName(item) {
  if (item.kind !== "album") return "Song";
  if (item.release_search && !item.release) return "Release";
  const type = item.release || (item.tracks ? (item.tracks <= 3 ? "single" : item.tracks <= 6 ? "ep" : "album") : "album");
  return {album: "Album", ep: "EP", single: "Single"}[type] || "Album";
}

function downloadsItemLabel(item) {
  const tracks = item.kind === "album" && item.tracks ? ` · ${item.tracks} ${item.tracks === 1 ? "song" : "songs"}` : "";
  const album = item.kind !== "album" && item.album ? ` · <i>${escapeHtml(item.album)}</i>` : "";
  return `<span class="dl-type">${downloadsReleaseName(item)}</span> <b>${escapeHtml(item.title)}</b>${item.artist ? ` · ${escapeHtml(item.artist)}` : ""}${album}${tracks}`;
}

function downloadsCheckHtml() {
  const view = downloadsView, results = view.results;
  const counts = results ? Object.keys(downloadsStatusLabels).map(s => [s, results.filter(r => r.status === s).length]).filter(([, n]) => n) : [];
  return `<p class="muted">One per line: <code>Artist - Title</code>. Albums may end with <code>| 12</code> for the number of tracks; another track count counts as a partly owned edition.</p>
    <div class="dl-kind" role="radiogroup" aria-label="What you check">
      <label><input type="radio" name="dl-kind" value="song" ${view.checkKind === "song" ? "checked" : ""}> Songs</label>
      <label><input type="radio" name="dl-kind" value="album" ${view.checkKind === "album" ? "checked" : ""}> Albums</label></div>
    <textarea id="downloads-lines" class="dl-lines" rows="6" maxlength="100000" placeholder="${view.checkKind === "album" ? "Company Flow - Funcrusher Plus | 15" : "Coldplay - Yellow"}" aria-label="Songs or albums to check">${escapeHtml(view.lines)}</textarea>
    <div class="dl-actions"><button type="button" class="button primary" data-downloads-check ${view.busy ? "disabled" : ""}>Check</button>
      ${results?.length ? `<button type="button" class="button" data-downloads-add>Add to queue…</button><span class="muted">New items are queued; everything you may have goes to Needs your decision.</span>` : ""}</div>
    ${results ? `<p class="dl-summary" role="status">${counts.map(([s, n]) => `<span class="dl-badge ${s}">${n} ${downloadsStatusLabels[s]}</span>`).join(" ") || "Nothing to check."}</p>
    <ul class="dl-list">${results.map(r => `<li><span class="dl-badge ${r.status}">${downloadsStatusLabels[r.status]}</span>
      <div><div>${downloadsItemLabel(r)}</div><div class="dl-have">${downloadsYouHave(r.you_have)}</div></div></li>`).join("")}</ul>` : ""}
    <p class="muted">Items added here wait in the queue until a source can fetch them; Galaxy searches and downloads on its own tab. Bandcamp, Soulseek, Telegram and artist discographies arrive in later versions.</p>`;
}

function downloadsDecideHtml() {
  const held = downloadsView.held;
  if (!held) return '<p class="muted">Loading…</p>';
  if (!held.length) return '<p class="muted">Nothing is waiting. Possible duplicates from any source appear here, and are never downloaded until you choose Download anyway.</p>';
  const all = held.every(h => downloadsView.picked.has(h.id)), picked = downloadsView.picked.size;
  return `<p class="muted">You may already have these. Choose for each one, or tick several and decide in bulk.</p>
    <div class="dl-actions"><label><input type="checkbox" data-downloads-pick-all ${all ? "checked" : ""}> Select all (${held.length})</label>
      <button type="button" class="button" data-downloads-decide="skip" ${picked ? "" : "disabled"}>Skip ${picked || ""}</button>
      <button type="button" class="button primary" data-downloads-decide="download" ${picked ? "" : "disabled"}>Download anyway ${picked || ""}</button></div>
    <ul class="dl-list dl-decide">${held.map(h => `<li>
      <input type="checkbox" data-downloads-pick="${escapeHtml(h.id)}" aria-label="Select ${escapeHtml(h.title)}" ${downloadsView.picked.has(h.id) ? "checked" : ""}>
      <div class="dl-compare"><div><span class="eyebrow">THIS ONE · ${escapeHtml(downloadsSourceLabels[h.source] || h.source)}</span>${downloadsItemLabel(h)}</div>
        <div><span class="eyebrow">YOU HAVE · ${escapeHtml(downloadsStatusLabels[h.status] || h.status)}</span><div class="dl-have">${downloadsYouHave(h.you_have)}</div></div></div>
      <div class="dl-row-actions"><button type="button" class="button small" data-downloads-one="skip" data-id="${escapeHtml(h.id)}">Skip</button>
        <button type="button" class="button small" data-downloads-one="download" data-id="${escapeHtml(h.id)}">Download anyway</button></div></li>`).join("")}</ul>`;
}

const downloadsSteps = ["Got link", "Downloading", "MusicBrainz lookup", "Tagging", "Saved"];

// fork v114: "45% · 1.20 MB/s · 2 min 10 s left" on every row that is transferring, for every source.
function downloadsSpeedHtml(i) {
  const parts = [];
  if (i.progress) parts.push(`${Math.round(i.progress)}%`);
  if (i.speed > 0) parts.push(`${Number(i.speed).toFixed(2)} MB/s`);
  if (i.eta) parts.push(`${downloadsSeconds(i.eta)} left`);
  if (i.idle >= 60) parts.push(`<span class="dl-idle">no data for ${downloadsSeconds(i.idle)}</span>`);
  if (i.resets) parts.push(`reset ${i.resets}×`);
  return parts.length ? ` · ${parts.join(" · ")}` : "";
}

function downloadsSeconds(s) {
  s = Math.round(s || 0);
  return s >= 60 ? `${Math.floor(s / 60)} min ${s % 60} s` : `${s} s`;
}

// Albums being looked up on Galaxy → Bandcamp → Soulseek (v46), from Discography, Missing, From a page...
// Once a source has them they move into the queue below.
function downloadsFindingHtml() {
  const jobs = downloadsView.finding || [], search = downloadsView.search || {};
  const skipped = search.skipped || [];
  if (!jobs.length && !skipped.length) return "";
  const running = jobs.some(j => j.state === "running");
  const sources = {galaxy: "Galaxy", bandcamp: "Bandcamp", soulseek: "Soulseek", youtube: "YouTube", soundcloud: "SoundCloud", spotify: "Spotify"};
  // fork v114: pause or stop the search for sources, and switch a source off (saved, so a block you worked around stays).
  const controls = `<div class="dl-actions dl-search-controls">
      ${running ? `<button type="button" class="button small" data-search-control="${search.paused ? "resume" : "pause"}">${search.paused ? "▶ Resume search" : "⏸ Pause search"}</button>
      <button type="button" class="button small" data-search-control="stop">${search.restored ? "⏹ Stop and clear saved search" : "⏹ Stop search"}</button>` : ""}
      <span class="muted">Search these:</span>
      ${(search.sources || Object.keys(sources)).map(k => `<label class="dl-source-switch"><input type="checkbox" data-search-source="${escapeHtml(k)}" ${skipped.includes(k) ? "" : "checked"}> ${escapeHtml(sources[k] || k)}</label>`).join(" ")}</div>`;
  const restored = search.restored ? `<p class="dl-warn" role="status">Restored ${search.restored} ${search.restored === 1 ? "search" : "searches"} from before Tagcast closed. They are paused: press Resume search to carry on, or Stop search to drop them.</p>` : "";
  return `<div class="dl-card" role="status"><h3>Finding sources ${running ? (search.paused ? "· paused" : "") : "· done"}</h3>
    ${restored}${controls}
    <ul class="dl-list">${jobs.map(j => `${j.log.map(e => `<li><span class="dl-badge ${e.source ? "have" : "partly"}">${escapeHtml(e.source || "Not found")}</span>
      <div><b>${escapeHtml(e.title)}</b> · ${escapeHtml(j.name)}<div class="dl-have">${escapeHtml(e.note || "")}</div></div></li>`).join("")}
      ${j.state === "running" ? `<li><span class="dl-badge downloaded">${search.paused ? "Paused" : "Looking…"}</span><div>${escapeHtml(j.current || j.name)}<div class="muted">${escapeHtml(j.name)} · ${j.done} of ${j.total} done</div></div></li>` : ""}`).join("")}</ul>
    ${running ? "" : `<button type="button" class="button small" data-downloads-finding-dismiss>Clear</button>`}</div>`;
}

// v63: the real site (YouTube, SoundCloud, Audiomack) for "more" downloads, and the search or link each came from.
function downloadsSourceName(i) {
  return i.payload?.site || i.site || downloadsSourceLabels[i.source] || i.source || "";
}

function downloadsOriginHtml(i) {
  const short = value => value.length > 60 ? `${value.slice(0, 57)}…` : value;
  const one = (label, value) => ` · <span title="${escapeHtml(value)}">${label}: ${escapeHtml(short(value.replace(/^https?:\/\/(www\.)?/, "")))}</span> <button type="button" class="text-action" data-dl-copy="${escapeHtml(value)}" title="Copy">⧉</button>`;
  return i.query ? one("query", i.query) : i.link ? one("from", i.link) : "";
}

function downloadsQueueBoxHtml() {
  const queue = downloadsView.queue || [], g = downloadsView.galaxy;
  const count = st => queue.filter(i => i.state === st).length;
  const order = {failed: 0, active: 1, queued: 2, done: 3, skipped: 4};  // v104: failed first - needs your attention
  const rows = [...queue].map((item, index) => ({item, index})).sort((a, b) => (order[a.item.state] ?? 5) - (order[b.item.state] ?? 5)
    || (["done", "skipped"].includes(a.item.state) ? b.index - a.index : a.index - b.index)).map(r => r.item);
  const failedRows = rows.filter(i => i.state === "failed"), otherRows = rows.filter(i => i.state !== "failed");
  const shown = downloadsView.queueShown || 50;  // fork v110: 50 at first, then 50 more at a time
  const queuedTotal = count("queued") + count("active"), doneTotal = count("done");
  const overall = queuedTotal + doneTotal ? Math.round(doneTotal / (queuedTotal + doneTotal) * 100) : 0;
  const label = i => i.state === "active" ? `Step ${Math.max(1, (i.step ?? 0) + 1)}/5 · ${downloadsSteps[i.step] || "Starting"}`
    : i.state === "queued" ? (i.payload ? (i.allow_duplicate ? "Waiting (you chose Download anyway)" : "Waiting") : "Waits for a source")
    : {done: "Saved", failed: "Failed", skipped: "Skipped"}[i.state] || i.state;
  const badge = i => ({active: "downloaded", queued: "new", done: "have", failed: "partly", skipped: "partly"}[i.state] || "new");
  return `${downloadsFindingHtml()}<div class="dl-actions dl-queue-controls">
      <button type="button" class="button small" data-galaxy-control="${g?.paused ? "resume" : "pause"}">${g?.paused ? "▶ Resume" : "⏸ Pause"}</button>
      <button type="button" class="button small" data-galaxy-control="cancel" ${g?.active ? "" : "disabled"}>⏹ Cancel current</button>
      <button type="button" class="button small" data-galaxy-control="retry" ${count("failed") ? "" : "disabled"}>Retry failed (${count("failed")})</button>
      <button type="button" class="button small" data-galaxy-control="clear_waiting" ${count("queued") ? "" : "disabled"}>Clear waiting</button>
      <button type="button" class="button small" data-galaxy-control="clear_failed" ${count("failed") ? "" : "disabled"}>Clear failed</button>
      <button type="button" class="button small" data-activity-open data-activity-cat="downloads" title="Every queue step, with why it failed">Activity log</button></div>
    <p class="muted" role="status">${galaxyStatusHtml()}</p>
    ${queuedTotal + doneTotal ? `<div class="dl-overall"><span>Overall: ${doneTotal} of ${queuedTotal + doneTotal} saved</span><progress max="100" value="${overall}" aria-label="Overall progress"></progress></div>` : ""}
    ${failedRows.length ? `<h3>Failed <span class="muted">${failedRows.length}</span></h3>
      <ul class="dl-list dl-failed">${failedRows.map(downloadsFailedRowHtml).join("")}</ul>` : ""}
    ${otherRows.length ? `<h3>Queue <span class="muted">${otherRows.length}</span></h3>
      <ul class="dl-list dl-compact">${otherRows.slice(0, shown).map(i => downloadsCompactCellHtml(i, label, badge)).join("")}</ul>
      ${otherRows.length > 50 ? `<div class="dl-more"><span class="muted">Showing ${Math.min(shown, otherRows.length)} of ${otherRows.length}</span>
        ${shown < otherRows.length ? `<button type="button" class="button small" data-dl-queue-more>Show next 50</button><button type="button" class="button small" data-dl-queue-all>Show all ${otherRows.length}</button>` : ""}
        ${shown > 50 ? `<button type="button" class="button small" data-dl-queue-fewer>Show fewer</button>` : ""}</div>` : ""}`
      : failedRows.length ? "" : '<p class="muted">The queue is empty. Search on the Galaxy tab and press Download.</p>'}`;
}

// fork v110: a failed item has its own list, with the same helpers as the wishlist: copy title / artist / album / all, a web search,
// Try YouTube, Retry and Remove.
function downloadsFailedRowHtml(i) {
  const copy = typeof missingCopyHtml === "function" ? missingCopyHtml(i.title, i.artist, i.kind === "album" ? i.title : i.album) : "";
  return `<li class="dl-job failed"><span class="dl-badge partly">Failed</span>
    <div>${downloadsItemLabel(i)}
      <div class="muted">${escapeHtml(downloadsSourceName(i))}${downloadsOriginHtml(i)}${i.note ? ` · ${escapeHtml(i.note)}` : ""}</div>
      <div class="dl-row-actions dl-failed-actions">
        <button type="button" class="button small" data-galaxy-control="retry" data-id="${escapeHtml(i.id)}">Retry</button>
        ${i.kind !== "album" && i.source !== "youtube" ? `<button type="button" class="button small" data-dl-try-youtube="${escapeHtml(i.id)}" title="Look this song up on YouTube instead">⬇ Try YouTube</button>` : ""}
        ${i.youtube_near?.id ? `<button type="button" class="button small" data-dl-use-near="${escapeHtml(i.id)}" title="${escapeHtml(i.youtube_near.title)}">⬇ Use this one</button>` : ""}
        ${i.short_seconds ? `<button type="button" class="button small" data-galaxy-control="allow_short" data-id="${escapeHtml(i.id)}" title="It is a real ${escapeHtml(String(i.short_seconds))}-second track (an intro or skit): download it again and keep it">Keep it (short track)</button>` : ""}
        ${copy}</div></div>
    <div class="dl-row-actions"><button type="button" class="button small wish-remove-one" ${i.payload ? `data-galaxy-control="remove" data-id="${escapeHtml(i.id)}"` : `data-downloads-remove="${escapeHtml(i.id)}"`} aria-label="Remove ${escapeHtml(i.title)}">Remove</button></div></li>`;
}

// fork v110: one waiting / active / saved item in the compact grid: title and artist on one line, the album very small
// underneath (bigger on hover), the source as a small tag, move-to-top and remove as small icons.
function downloadsCompactCellHtml(i, label, badge) {
  const sameLink = i.link ? (downloadsView.queue || []).filter(q => q.state === "queued" && q.link === i.link).length : 0;
  const name = `${escapeHtml(i.title)}${i.artist ? ` <span class="muted">· ${escapeHtml(i.artist)}</span>` : ""}`;
  const album = i.kind === "album" ? `${downloadsReleaseName(i)}${i.tracks ? `, ${i.tracks} songs` : ""}` : i.album || "";
  return `<li class="dl-job dl-cell ${escapeHtml(i.state)}" title="${escapeHtml(label(i))}">
    <span class="dl-dot ${badge(i)}" aria-hidden="true"></span>
    <div class="dl-cell-body"><div class="dl-cell-name"><span class="dl-type">${downloadsReleaseName(i)}</span> ${name}</div>
      ${album ? `<div class="dl-cell-album">${escapeHtml(album)}</div>` : ""}
      ${i.state === "active" ? `<div class="dl-progress"><progress max="100" value="${i.progress || 0}" aria-label="Download progress"></progress> <span class="muted">${escapeHtml(label(i))}${downloadsSpeedHtml(i)}</span>
        <button type="button" class="dl-icon" data-galaxy-control="reset" data-id="${escapeHtml(i.id)}" title="Stuck? Stop this song and start it again in the same place" aria-label="Reset ${escapeHtml(i.title)}">↻</button></div>` : ""}
      ${i.state === "done" && i.note && i.note !== "Saved" ? `<div class="dl-cell-album">${escapeHtml(i.note)}</div>` : ""}
      ${downloadsOriginHtml(i) ? `<div class="dl-cell-origin">${downloadsOriginHtml(i).replace(/^ · /, "")}</div>` : ""}</div>
    <span class="dl-cell-src">${escapeHtml(downloadsSourceName(i))}</span>
    ${i.state === "queued" && i.link && sameLink > 1 ? `<button type="button" class="dl-icon" data-dl-cancel-link="${escapeHtml(i.link)}" title="Remove every waiting song from this link">✕ all (${sameLink})</button>` : ""}
    ${i.state === "queued" && i.payload ? `<button type="button" class="dl-icon" data-galaxy-control="top" data-id="${escapeHtml(i.id)}" title="Move to top" aria-label="Move ${escapeHtml(i.title)} to the top">⤒</button>` : ""}
    <button type="button" class="dl-icon" ${i.payload ? `data-galaxy-control="remove" data-id="${escapeHtml(i.id)}"` : `data-downloads-remove="${escapeHtml(i.id)}"`}
      aria-label="${i.state === "active" ? "Cancel" : "Remove"} ${escapeHtml(i.title)}" title="${i.state === "active" ? "Cancel" : "Remove"}">${i.state === "active" ? "⏹" : "✕"}</button></li>`;
}

function downloadsQueueHtml() {
  const h = downloadsView.history, data = h.data;
  const sources = Object.entries(downloadsView.info?.history_sources || {});
  const pages = data ? Math.ceil(data.total / 50) : 0, page = Math.floor(h.offset / 50);
  return `<h3>History <span class="muted">${downloadsView.info ? `${downloadsView.info.history.toLocaleString("en")} songs` : ""}</span></h3>
    <div class="toolbar dl-history-tools"><div class="search"><span aria-hidden="true">⌕</span><input id="downloads-history-search" maxlength="200" placeholder="Search the history" aria-label="Search the download history" value="${escapeHtml(h.query)}"></div>
      <select id="downloads-history-source" aria-label="Source"><option value="">All sources</option>${sources.map(([s, n]) => `<option value="${escapeHtml(s)}" ${h.source === s ? "selected" : ""}>${escapeHtml(downloadsSourceLabels[s] || s)} (${n})</option>`).join("")}</select></div>
    ${!data ? '<p class="muted">Loading…</p>' : !data.total ? '<p class="muted">No songs yet. Downloads from Galaxy appear here; you can also import old histories under Settings.</p>'
      : `<table class="dl-table"><thead><tr><th>Song</th><th>Artist</th><th>Album</th><th>Source</th><th>PC</th><th>Date</th></tr></thead><tbody>${data.entries.map(e => `<tr>
        <td>${escapeHtml(e.title)}</td><td>${escapeHtml((e.artists || []).join(", ") || "—")}</td><td>${escapeHtml(e.album || "—")}</td>
        <td>${escapeHtml(downloadsSourceName(e))}${e.query || e.link ? `<div class="muted" title="${escapeHtml(e.query || e.link)}">${escapeHtml((e.query ? "query: " + e.query : "from: " + e.link).slice(0, 60))}</div>` : ""}</td><td>${escapeHtml(e.pc || "—")}</td><td>${escapeHtml(downloadsDate(e.when))}</td></tr>`).join("")}</tbody></table>
      <div class="pagination">${pages > 1 ? `<button type="button" class="button small" data-downloads-page="${page - 1}" ${page ? "" : "disabled"}>← Previous</button>
        <span>Page ${page + 1} of ${pages} · ${data.total.toLocaleString("en")} songs</span>
        <button type="button" class="button small" data-downloads-page="${page + 1}" ${page + 1 < pages ? "" : "disabled"}>Next →</button>` : ""}</div>`}`;
}

function downloadsSettingsHtml() {
  const info = downloadsView.info, imports = info?.imports || {};
  const done = kind => imports[kind] ? `<p class="muted">Last import ${escapeHtml(downloadsDate(imports[kind].when))}: ${imports[kind].added} new of ${imports[kind].found} (${escapeHtml(imports[kind].path)}).</p>` : "";
  const gs = downloadsView.galaxy?.settings || {track_delay: 1, api_delay: 1.5, api_quota: 45};
  return `<section class="dl-card"><h3>Galaxy</h3>
      <p class="muted">GD Studio allows 50 API calls per 5 minutes; a download uses 2–3. Year, genre and track numbers come from MusicBrainz for every download.</p>
      <div class="dl-settings">
        <label>Pause between songs <span><input id="galaxy-track-delay" type="number" min="0" max="600" step="0.5" value="${gs.track_delay}"> s</span></label>
        <label>Pause between API calls <span><input id="galaxy-api-delay" type="number" min="0" max="60" step="0.1" value="${gs.api_delay}"> s</span></label>
        <label>API quota <span><input id="galaxy-api-quota" type="number" min="5" max="50" step="1" value="${gs.api_quota}"> calls per 5 min</span></label>
        <label class="checkline"><input id="galaxy-gd-lyrics" type="checkbox" ${gs.gd_lyrics === false ? "" : "checked"}> Also ask GD Studio for lyrics when LRCLIB has none (uses API calls; skipped when the limit is busy)</label></div>
      <div class="dl-actions"><button type="button" class="button primary" data-galaxy-settings>Save Galaxy settings</button></div></section>
    <section class="dl-card"><h3>YouTube (yt-dlp)</h3><div id="youtube-settings">${youtubeSettingsHtml()}</div></section>
    <section class="dl-card"><h3>Soulseek</h3><div id="soulseek-settings">${soulseekSettingsHtml()}</div></section>
    <section class="dl-card"><h3>Download folder</h3>
      <p class="muted">Every source saves here (as <code>Album Artist\\Album\\## - Title</code>). Tagcast creates the folder if needed.</p>
      <div class="dl-actions"><input id="downloads-folder" class="dl-path" maxlength="400" value="${escapeHtml(info?.folder || "")}" aria-label="Download folder">
      <button type="button" class="button primary" data-downloads-folder>Save folder</button></div>
      ${info && !info.folder_set ? '<p class="muted">Not saved yet: this is the default.</p>' : ""}</section>
    <section class="dl-card"><h3>This PC and the other PC</h3>
      <p class="muted">Every download is recorded with the name of the PC that made it, so a song fetched at the office shows “downloaded at Office, not uploaded yet” at home. To share this between your PCs, pick the same shared folder on both (OneDrive, Dropbox or a network folder); each PC writes its own small file there.</p>
      <div class="dl-settings"><label>Name of this PC <span><input id="downloads-pc" class="dl-path" maxlength="40" value="${escapeHtml(info?.pc || "")}"></span></label>
        <label>Shared folder (optional) <span><input id="downloads-sync" class="dl-path" maxlength="400" value="${escapeHtml(info?.sync_folder || "")}" placeholder="C:\\Users\\you\\OneDrive\\Tagcast"></span></label></div>
      <div class="dl-actions"><button type="button" class="button primary" data-downloads-pc>Save</button></div>
      ${info?.sync_error ? `<p class="error-text">${escapeHtml(info.sync_error)}</p>` : ""}
      ${info?.other_pcs?.length ? `<p class="muted">Also seen here: ${info.other_pcs.map(escapeHtml).join(", ")}.</p>` : info?.sync_folder ? '<p class="muted">No other PC has written to this folder yet.</p>' : ""}</section>
    ${typeof syncCardHtml === "function" ? syncCardHtml() : ""}
    ${typeof backupCardHtml === "function" ? backupCardHtml() : ""}
    ${typeof settingsFileCardHtml === "function" ? settingsFileCardHtml() : ""}
    ${typeof fingerprintCardHtml === "function" ? fingerprintCardHtml() : ""}
    <section class="dl-card"><h3>Import the Galaxy history</h3>
      <p class="muted">The Galaxy app keeps <code>history.json</code> in its own folder, next to <code>app.py</code> and <code>run.bat</code>.</p>
      <div class="dl-actions"><input id="downloads-galaxy-path" class="dl-path" maxlength="400" placeholder="C:\\Users\\you\\Documents\\gd-music-downloader\\history.json" aria-label="Galaxy history.json">
      <button type="button" class="button" data-downloads-find>Find it</button><button type="button" class="button primary" data-downloads-import="galaxy">Import</button></div>
      <div id="downloads-galaxy-found"></div>${done("galaxy")}</section>
    <section class="dl-card"><h3>Import the Telegram history</h3>
      <p class="muted">Reads <code>state.json</code> and <code>download_history.csv</code>. Importing again adds only what is new.</p>
      <div class="dl-actions"><input id="downloads-telegram-path" class="dl-path" maxlength="400" value="${escapeHtml(info?.telegram_folder || "")}" aria-label="Telegram downloader folder">
      <button type="button" class="button primary" data-downloads-import="telegram">Import</button></div>${done("telegram")}</section>`;
}

async function downloadsRun(work) {
  if (downloadsView.busy) return;
  downloadsView.busy = true;
  try { await work(); } catch (error) { downloadsError(error); } finally { downloadsView.busy = false; }
}

document.addEventListener("click", event => {
  const target = event.target;
  if (target.closest("#show-downloads")) { showDownloads(); return; }
  if (target.closest("#show-dl-queue")) { showDownloads("queue"); return; }
  if (target.closest("#show-upload")) { showDownloads("upload"); return; }
  if (!target.closest("#downloads-page")) return;
  const tab = target.closest("[data-downloads-tab]");
  if (tab) {
    downloadsView.tab = tab.dataset.downloadsTab; setActionStatus("#downloads-status", "");
    renderDownloads(); loadDownloads();
    $(`[data-downloads-tab="${downloadsView.tab}"]`)?.focus();
    return;
  }
  if (target.closest("[data-downloads-finding-dismiss]")) {
    api("/api/discography/dismiss", {}).then(data => { downloadsView.finding = data.jobs; downloadsView.search = data.search || null; downloadsManagerRender(); });
    return;
  }
  if (target.closest("[data-downloads-check]")) {
    downloadsRun(async () => {
      const lines = downloadsView.lines = $("#downloads-lines").value;
      if (!lines.trim()) { toast("Type at least one line to check."); return; }
      const data = await api("/api/downloads/check", {lines, kind: downloadsView.checkKind});
      downloadsView.results = data.results; renderDownloads(); downloadsNote("");
    });
    return;
  }
  if (target.closest("[data-downloads-add]")) {
    downloadsRun(async () => {
      const items = downloadsView.results.map(({kind, title, artist, tracks}) => ({kind, title, artist, tracks}));
      const data = await api("/api/downloads/submit", {items});
      downloadsView.results = null;
      downloadsNote(`${data.queued} queued, ${data.held} waiting for your decision${data.skipped ? `, ${data.skipped} already listed` : ""}.`);
      downloadsView.tab = data.held ? "decide" : "queue";
      await loadDownloads();
    });
    return;
  }
  const decide = target.closest("[data-downloads-decide], [data-downloads-one]");
  if (decide) {
    const one = decide.dataset.downloadsOne, action = one || decide.dataset.downloadsDecide;
    const ids = one ? [decide.dataset.id] : [...downloadsView.picked];
    downloadsRun(async () => {
      const data = await api("/api/downloads/decide", {ids, action});
      for (const id of ids) downloadsView.picked.delete(id);
      downloadsNote(`${data.decided} ${action === "skip" ? "skipped" : "added to the queue"}.`);
      await loadDownloads();
    });
    return;
  }
  if (target.closest("[data-dl-queue-more], [data-dl-queue-all], [data-dl-queue-fewer]")) {
    downloadsView.queueShown = target.closest("[data-dl-queue-all]") ? Infinity : target.closest("[data-dl-queue-fewer]") ? 50 : (downloadsView.queueShown || 50) + 50;
    downloadsManagerRender();
    return;
  }
  const fold = target.closest("[data-dl-fold-toggle]");
  if (fold) {
    event.preventDefault();
    const label = fold.dataset.dlFoldToggle, details = fold.closest("details"), now = !details.open;
    details.open = now;
    try { localStorage.setItem(DL_COLLAPSE_KEY, JSON.stringify({...dlCollapsedState(), [label]: now})); } catch { /* private window */ }
    return;
  }
  const copy = target.closest("[data-dl-copy]");
  if (copy) {
    const value = copy.dataset.dlCopy;
    Promise.resolve(navigator.clipboard?.writeText?.(value)).then(() => toast(`Copied: ${value}`), () => toast("Could not copy. Select the text instead."));
    return;
  }
  const searchControl = target.closest("[data-search-control]");
  if (searchControl) {   // fork v114
    api("/api/discography/search-control", {action: searchControl.dataset.searchControl}).then(data => {
      downloadsView.finding = data.jobs; downloadsView.search = data.search || null; downloadsManagerRender();
    }).catch(error => toast(error.message));
    return;
  }
  const control = target.closest("[data-galaxy-control]");
  if (control) {
    const action = control.dataset.galaxyControl, id = control.dataset.id;
    if (action.startsWith("clear_") && !confirm(`${control.textContent.trim()}? This only changes the list; downloaded files stay.`)) return;
    downloadsRun(async () => {
      downloadsView.galaxy = await api("/api/galaxy/control", {action, ids: id ? [id] : []});
      await loadDownloads();
    });
    return;
  }
  const remove = target.closest("[data-downloads-remove]");
  if (remove) { downloadsRun(async () => { await api("/api/downloads/remove", {ids: [remove.dataset.downloadsRemove]}); await loadDownloads(); }); return; }
  const page = target.closest("[data-downloads-page]");
  if (page) {
    downloadsView.history.offset = Math.max(0, Number(page.dataset.downloadsPage)) * 50;
    downloadsRun(async () => { await loadDownloadsHistory(); renderDownloads(); });
    return;
  }
  if (target.closest("[data-galaxy-settings]")) {
    downloadsRun(async () => {
      downloadsView.galaxy = await api("/api/galaxy/settings", {track_delay: $("#galaxy-track-delay").value,
        api_delay: $("#galaxy-api-delay").value, api_quota: $("#galaxy-api-quota").value, gd_lyrics: $("#galaxy-gd-lyrics").checked});
      renderDownloads(); downloadsNote("Galaxy settings saved.");
    });
    return;
  }
  if (target.closest("[data-downloads-folder]")) {
    downloadsRun(async () => {
      downloadsView.info = await api("/api/downloads/folder", {folder: $("#downloads-folder").value});
      renderDownloads(); downloadsNote(`Downloads go to ${downloadsView.info.folder}.`);
    });
    return;
  }
  if (target.closest("[data-downloads-pc]")) {
    downloadsRun(async () => {
      downloadsView.info = await api("/api/downloads/pc", {pc: $("#downloads-pc").value, sync_folder: $("#downloads-sync").value});
      renderDownloads(); downloadsNote(`This PC is called ${downloadsView.info.pc}.`);
    });
    return;
  }
  if (target.closest("[data-downloads-find]")) {
    downloadsRun(async () => {
      const {paths} = await api("/api/downloads/find-galaxy");
      if (paths.length) $("#downloads-galaxy-path").value = paths[0];
      $("#downloads-galaxy-found").innerHTML = paths.length > 1
        ? `<p class="muted">Also found: ${paths.slice(1).map(p => `<button type="button" class="text-action" data-downloads-use="${escapeHtml(p)}">${escapeHtml(p)}</button>`).join(", ")}</p>`
        : paths.length ? "" : '<p class="muted">Not found in Desktop, Documents, Downloads, Music or OneDrive. Paste the path of the Galaxy app folder\'s history.json.</p>';
    });
    return;
  }
  const use = target.closest("[data-downloads-use]");
  if (use) { $("#downloads-galaxy-path").value = use.dataset.downloadsUse; return; }
  const importButton = target.closest("[data-downloads-import]");
  if (importButton) {
    const kind = importButton.dataset.downloadsImport;
    downloadsRun(async () => {
      const data = await api("/api/downloads/import", {kind, path: $(`#downloads-${kind}-path`).value});
      downloadsNote(`${kind === "galaxy" ? "Galaxy" : "Telegram"}: ${data.added} songs added, ${data.already} already in the history (${data.history} in total).`);
      await loadDownloads();
    });
  }
});

document.addEventListener("change", event => {
  const target = event.target;
  if (!target.closest?.("#downloads-page")) return;
  if (target.matches?.("[data-search-source]")) {   // fork v114: switch a source off or on for searching
    api("/api/discography/search-control", {action: "skip", source: target.dataset.searchSource, off: !target.checked}).then(data => {
      downloadsView.finding = data.jobs; downloadsView.search = data.search || null; downloadsManagerRender();
    }).catch(error => { toast(error.message); target.checked = !target.checked; });
    return;
  }
  if (target.name === "dl-kind") {
    downloadsView.checkKind = target.value; downloadsView.results = null; renderDownloads();
  } else if (target.matches("[data-downloads-pick]")) {
    downloadsView.picked[target.checked ? "add" : "delete"](target.dataset.downloadsPick); renderDownloads();
  } else if (target.matches("[data-downloads-pick-all]")) {
    downloadsView.picked = new Set(target.checked ? downloadsView.held.map(h => h.id) : []); renderDownloads();
  } else if (target.id === "downloads-history-source") {
    Object.assign(downloadsView.history, {source: target.value, offset: 0});
    downloadsRun(async () => { await loadDownloadsHistory(); renderDownloads(); });
  }
});

document.addEventListener("input", event => {
  if (event.target.id === "downloads-lines") { downloadsView.lines = event.target.value; return; }
  if (event.target.id !== "downloads-history-search") return;
  clearTimeout(downloadsView.timer);
  downloadsView.timer = setTimeout(() => {
    Object.assign(downloadsView.history, {query: event.target.value, offset: 0});
    downloadsRun(async () => {
      await loadDownloadsHistory(); renderDownloads();
      const input = $("#downloads-history-search");
      input.focus(); input.setSelectionRange(input.value.length, input.value.length);
    });
  }, 300);
});

document.addEventListener("keydown", event => {
  const tab = event.target.closest?.("[data-downloads-tab]");
  if (!tab || !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
  event.preventDefault();
  const keys = downloadsTabs.map(([key]) => key), index = keys.indexOf(tab.dataset.downloadsTab);
  const next = event.key === "Home" ? 0 : event.key === "End" ? keys.length - 1 : (index + (event.key === "ArrowRight" ? 1 : -1) + keys.length) % keys.length;
  $(`[data-downloads-tab="${keys[next]}"]`).click();
});

// v63: "All from link" removes every waiting song that came from the same pasted link.
document.addEventListener("click", async event => {
  const button = event.target.closest?.("[data-dl-cancel-link]");
  if (!button) return;
  const link = button.dataset.dlCancelLink;
  const ids = (downloadsView.queue || []).filter(q => q.state === "queued" && q.link === link).map(q => q.id);
  if (!ids.length) return;
  button.disabled = true;
  try {
    await api("/api/downloads/control", {action: "remove", ids});
    downloadsView.queue = (await api("/api/downloads/queue")).queue;
    toast(`Removed ${ids.length} waiting ${ids.length === 1 ? "song" : "songs"} from this link.`);
  } catch (error) { toast(error.message || String(error)); }
  renderDownloads();
});

// v70: "⬇ Use this one": the nearest YouTube result Try YouTube found.
document.addEventListener("click", async event => {
  const button = event.target.closest?.("[data-dl-use-near]");
  if (!button) return;
  button.disabled = true;
  try { await api("/api/youtube/use-near", {id: button.dataset.dlUseNear}); toast("Queued from YouTube."); }
  catch (error) { toast(error.message || String(error)); }
  downloadsView.queue = (await api("/api/downloads/queue")).queue;
  renderDownloads();
});

// v65: "⬇ Try YouTube" on a failed song.
document.addEventListener("click", async event => {
  const button = event.target.closest?.("[data-dl-try-youtube]");
  if (!button) return;
  button.disabled = true; button.textContent = "Searching…";
  try {
    await api("/api/youtube/try", {id: button.dataset.dlTryYoutube});
    toast("Found on YouTube and queued.");
  } catch (error) { toast(error.message || String(error)); }
  downloadsView.queue = (await api("/api/downloads/queue")).queue;
  renderDownloads();
});

// v72: lines (or links) that were queued leave the paste box; the ones that failed or still wait for a choice stay.
function dropQueuedLines(text, results) {
  const done = (results || []).filter(r => r && r.ok && r.line).map(r => String(r.line).trim());
  if (!done.length) return text;
  return String(text || "").split("\n").filter(line => !done.some(d => line.trim() === d || (d.startsWith("http") && line.includes(d)))).join("\n");
}
