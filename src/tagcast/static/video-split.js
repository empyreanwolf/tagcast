"use strict";

// Split a long video by its real tracklist (fork v131). Paste the video link and the album's tracklist
// (from Discogs or anywhere); Tagcast scales the track lengths to the video, snaps each cut to a quiet gap,
// and shows the cut times for you to check before anything is downloaded and split.
const vsplitView = {url: "", tracklist: "", other: "", method: "", id: "", plan: null, busy: false, error: "", timer: null, album: "", artist: "", year: ""};

function splitTime(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function splitParseTime(text) {
  const parts = String(text).trim().split(":").map(Number);
  if (!parts.length || parts.some(n => !Number.isFinite(n) || n < 0)) return null;
  return parts.reduce((total, n) => total * 60 + n, 0);
}

function videoSplitHtml() {
  const v = vsplitView, plan = v.plan;
  const method = v.method || (youtubeView.status?.split_timing === "youtube" ? "youtube" : "tracklist");
  const badge = {anchor: ["have", "video time"], gap: ["have", "found a quiet gap"], guess: ["partly", "guessed"]};
  let body = "";
  if (plan?.state === "ready") {
    const on = plan.cuts.filter(c => c.on).length;
    body = `<table class="dl-table"><thead><tr><th></th><th>Track</th><th>Starts</th><th>How</th></tr></thead><tbody>${plan.cuts.map((c, i) => {
      const [cls, label] = badge[c.source] || badge.guess;
      const note = c.hint ? ` <span class="muted">other video: ${escapeHtml(splitTime(c.hint))}</span>` : "";
      return `<tr><td><input type="checkbox" data-vsplit-on="${i}" ${c.on ? "checked" : ""} aria-label="Include ${escapeHtml(c.title)}"></td>
        <td>${escapeHtml(c.title)}${note}</td>
        <td><input class="dl-path" size="6" data-vsplit-start="${i}" value="${splitTime(c.start)}" aria-label="Start of ${escapeHtml(c.title)}"></td>
        <td><span class="dl-badge ${cls}">${label}</span></td></tr>`;
    }).join("")}</tbody></table>
      <p class="muted">${plan.gaps ? `${plan.gaps} quiet gaps found in the audio.` : ""} Untick a skit or interview to leave it out. Fix any start time that looks wrong.</p>
      <div class="dl-actions"><label>Album <input class="dl-path" data-vsplit-field="album" value="${escapeHtml(v.album || plan.album)}"></label>
        <label>Artist <input class="dl-path" data-vsplit-field="artist" value="${escapeHtml(v.artist || plan.album_artist)}"></label>
        <label>Year <input class="dl-path" size="4" maxlength="4" data-vsplit-field="year" value="${escapeHtml(v.year)}"></label>
        <button type="button" class="button primary" data-vsplit-go ${v.busy || on < 2 ? "disabled" : ""}>⬇ Split into ${on} tracks</button>
        <button type="button" class="button" data-vsplit-cancel>Cancel</button></div>`;
  } else if (plan?.state === "running") {
    body = `<p class="muted" role="status">${escapeHtml(plan.note || "Working…")} <button type="button" class="button" data-vsplit-cancel>Cancel</button></p>`;
  }
  return `<details class="dl-fold" ${plan || v.error ? "open" : ""}><summary>Split a long video by its tracklist</summary>
    <p class="muted">For a whole album or mixtape in one video. Paste the tracklist with lengths (a Discogs page copies fine). Tagcast finds each track's start by listening for the quiet gaps, then you check the times before it splits.</p>
    <div class="dl-actions"><input class="dl-search" data-vsplit-field="url" value="${escapeHtml(v.url)}" placeholder="YouTube video link" aria-label="Video link">
      <input class="dl-search" data-vsplit-field="other" value="${escapeHtml(v.other)}" placeholder="Optional: another upload of the same album, to compare" aria-label="Other video link"></div>
    <textarea class="dl-lines" rows="6" data-vsplit-field="tracklist" placeholder="Intro 1:38&#10;Work It Out 3:37&#10;…" aria-label="Tracklist">${escapeHtml(v.tracklist)}</textarea>
    <div class="dl-actions"><label>Timing <select data-vsplit-field="method"><option value="tracklist" ${method === "tracklist" ? "selected" : ""}>Tracklist + quiet gaps</option><option value="youtube" ${method === "youtube" ? "selected" : ""}>YouTube's own times</option></select></label>
      <button type="button" class="button primary" data-vsplit-find ${v.busy || plan?.state === "running" ? "disabled" : ""}>Find the cuts</button></div>
    ${v.error ? `<p class="dl-have" role="alert">${escapeHtml(v.error)}</p>` : ""}${body}${yourLinksHtml("split")}</details>`;
}

// fork v149: drop the preview (or stop waiting for the video to be read); the link and tracklist stay for another try.
function splitCancel() {
  const v = vsplitView;
  clearTimeout(v.timer);
  v.id = ""; v.plan = null; v.error = ""; v.busy = false;
  if (state.screen === "downloads") renderDownloads();
}

async function splitFind() {
  const v = vsplitView;
  v.error = ""; v.busy = true;
  try {
    const method = v.method || (youtubeView.status?.split_timing === "youtube" ? "youtube" : "tracklist");
    const job = await api("/api/more/split/plan", {url: v.url, tracklist: v.tracklist, other: v.other, method});
    v.id = job.id; v.plan = {state: "running", note: "Reading the video…"};
  } catch (error) { v.error = error.message || String(error); }
  v.busy = false;
  renderDownloads();
  yourLinksRefresh("split");  // fork v171
  if (v.id && v.plan?.state === "running") splitPoll();
}

async function splitPoll() {
  const v = vsplitView;
  clearTimeout(v.timer);
  if (!v.id) return;
  try {
    const plan = await api(`/api/more/split/plan?id=${encodeURIComponent(v.id)}`);
    if (plan.state === "failed") { v.error = plan.note; v.plan = null; v.id = ""; }
    else v.plan = plan;
  } catch (error) { v.error = error.message || String(error); v.plan = null; v.id = ""; }
  if (state.screen === "downloads") renderDownloads();
  if (v.plan?.state === "running") v.timer = setTimeout(splitPoll, 2000);
  else yourLinksRefresh("split");  // fork v171: ready or failed, the line says so
}

async function splitConfirm() {
  const v = vsplitView, plan = v.plan;
  if (plan?.state !== "ready") return;
  v.error = ""; v.busy = true; renderDownloads();
  try {
    const result = await api("/api/more/split/confirm", {id: plan.id, cuts: plan.cuts.map(c => ({title: c.title, start: c.start, on: c.on})),
      album: v.album || plan.album, album_artist: v.artist || plan.album_artist, year: v.year});
    setActionStatus("#downloads-status", `${result.tracks} tracks queued${result.held ? `, ${result.held} waiting in Needs your decision` : ""}.`);
    v.plan = null; v.id = ""; v.album = v.artist = v.year = "";
  } catch (error) { v.error = error.message || String(error); }
  v.busy = false;
  renderDownloads();
  yourLinksRefresh("split");  // fork v171
}

document.addEventListener("click", event => {
  if (event.target.closest?.("[data-vsplit-find]")) splitFind();
  else if (event.target.closest?.("[data-vsplit-go]")) splitConfirm();
  else if (event.target.closest?.("[data-vsplit-cancel]")) splitCancel();
});

document.addEventListener("input", event => {  // typing never re-renders, so the box keeps focus
  const field = event.target.matches?.("[data-vsplit-field]") ? event.target : null;
  if (field && field.dataset.vsplitField !== "method") vsplitView[field.dataset.vsplitField] = field.value;
});

document.addEventListener("change", event => {
  const t = event.target;
  if (t.matches?.("[data-vsplit-field]") && t.dataset.vsplitField === "method") { vsplitView.method = t.value; return; }
  if (t.matches?.("[data-vsplit-field]")) { vsplitView[t.dataset.vsplitField] = t.value; return; }
  if (t.matches?.("[data-vsplit-on]") && vsplitView.plan?.cuts) { vsplitView.plan.cuts[Number(t.dataset.vsplitOn)].on = t.checked; renderDownloads(); return; }
  if (t.matches?.("[data-vsplit-start]") && vsplitView.plan?.cuts) {
    const seconds = splitParseTime(t.value);
    if (seconds !== null) vsplitView.plan.cuts[Number(t.dataset.vsplitStart)].start = seconds;
    renderDownloads();
  }
});
