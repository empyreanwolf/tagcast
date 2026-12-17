// fork v171: "Your links" under every box that takes a link (More sources, Bandcamp, Split a long video, From a
// page; Missing has its own list built on the same rows). Each link stays with what happened to it: reading,
// queued, downloading, downloaded, skipped, waiting for your decision, failed (with why), updated live, kept
// across restarts. A list or album link opens to show each song.

const yourLinks = {};  // box -> {lines, at, loading, timer, open: Set(url)}
const yourLinkStates = {reading: ["new", "Reading…"], downloading: ["new", "Downloading"], done: ["have", "Downloaded"],
  decide: ["partly", "Needs your decision"], failed: ["failed", "Failed"], skipped: ["downloaded", "Skipped"],
  note: ["downloaded", "Done"], choose: ["partly", "Choose"]};
const yourSongStates = {busy: ["new", "Downloading"], done: ["have", "Downloaded"], decide: ["partly", "Needs your decision"],
  failed: ["failed", "Failed"], skipped: ["downloaded", "Skipped"]};
const yourLinkRetry = new Set(["missing", "more"]);

function yourLinksBox(box) {
  if (!yourLinks[box]) yourLinks[box] = {lines: null, at: 0, loading: false, timer: null, open: new Set()};
  return yourLinks[box];
}

// What happened, in a few words: "12 of 14 downloaded · 1 skipped · 1 failed · via YouTube".
function yourLinkDetail(l) {
  const parts = [];
  if (l.total > 1 || (l.total && l.state === "downloading")) parts.push(`${l.done} of ${l.total} downloaded`);
  if (l.total > 1 && l.skipped) parts.push(`${l.skipped} skipped`);
  if (l.total > 1 && l.waiting) parts.push(`${l.waiting} waiting for you`);
  if (l.failed && (l.state !== "failed" || l.total > 1)) parts.push(`${l.failed} failed`);
  if (l.total && l.source) parts.push(`via ${(typeof downloadsSourceLabels !== "undefined" && downloadsSourceLabels[l.source]) || l.source}`);
  if (l.note && (["failed", "note", "choose", "reading"].includes(l.state) || !l.total)) parts.push(l.note);
  return parts.join(" · ");
}

// One link's row. ``extra``: buttons a box adds (Missing: Remove from Missing, Open in spodown).
function yourLinkRow(l, box, extra = "") {
  const [badge, label] = yourLinkStates[l.state] || yourLinkStates.note;
  const open = yourLinksBox(box).open.has(l.url);
  const detail = yourLinkDetail(l);
  const songs = open && l.songs?.length ? `<ul class="your-link-songs">${l.songs.map(s => {
    const [b, t] = yourSongStates[s.state] || yourSongStates.busy;
    return `<li><span class="dl-badge ${b}">${t}</span> ${escapeHtml(s.title)}${s.artist ? ` <span class="muted">· ${escapeHtml(s.artist)}</span>` : ""}${s.note ? ` <span class="muted">· ${escapeHtml(s.note)}</span>` : ""}</li>`;
  }).join("")}${l.total > l.songs.length ? `<li class="muted">… and ${l.total - l.songs.length} more</li>` : ""}</ul>` : "";
  const url = escapeHtml(l.url), b = escapeHtml(box);
  const toggle = l.total > 1 ? `<button type="button" class="text-action" data-your-link-open="${url}" data-your-link-box="${b}" aria-expanded="${open}">${open ? "Hide songs" : `Show ${l.total} songs`}</button>` : "";
  const retry = l.state === "failed" && yourLinkRetry.has(box) ? `<button type="button" class="button small" data-your-link-retry="${url}" data-your-link-box="${b}">Retry</button>` : "";
  return `<li class="your-link"><span class="dl-badge ${badge}">${label}</span>
    <div>${l.title ? `<b>${escapeHtml(l.title)}</b> ` : ""}<span class="muted">${escapeHtml(detail)}${detail ? " · " : ""}<a href="${url}" target="_blank" rel="noopener noreferrer">${escapeHtml(l.url.length > 90 ? l.url.slice(0, 90) + "…" : l.url)}</a></span>${songs}</div>
    <span class="dl-row-actions">${toggle}${retry}${extra}<button type="button" class="text-action" data-your-link-forget="${url}" data-your-link-box="${b}" title="Take this link off the list" aria-label="Remove from the list">✕</button></span></li>`;
}

function yourLinksListHtml(box) {
  const v = yourLinksBox(box);
  if (!v.lines?.length) return "";
  return `<h4>Your links <span class="muted">· ${v.lines.length}</span> <button type="button" class="text-action" data-your-links-clear="${escapeHtml(box)}">Clear</button></h4>
    <ul class="dl-list dl-nofold missing-search-list your-links-list">${v.lines.map(l => yourLinkRow(l, box)).join("")}</ul>`;
}

// The list's container for a tab; it fills itself and keeps itself up to date while links are busy.
function yourLinksHtml(box) {
  const v = yourLinksBox(box);
  if (Date.now() - v.at > 3000) setTimeout(() => yourLinksLoad(box), 0);
  return `<div id="your-links-${escapeHtml(box)}" class="your-links">${yourLinksListHtml(box)}</div>`;
}

async function yourLinksLoad(box) {
  const v = yourLinksBox(box);
  clearTimeout(v.timer);
  if (v.loading) return;
  v.loading = true;
  try { v.lines = (await api(`/api/links/status?box=${encodeURIComponent(box)}`))?.lines || []; } catch { v.lines = v.lines || []; }
  v.loading = false;
  v.at = Date.now();
  const holder = document.getElementById(`your-links-${box}`);
  if (holder) holder.innerHTML = yourLinksListHtml(box);
  const busy = v.lines.some(l => l.state === "reading" || l.state === "downloading");
  if (busy && holder && state.screen === "downloads") v.timer = setTimeout(() => yourLinksLoad(box), 2000);
}

// After a box sends links: show them at once, then follow them.
function yourLinksRefresh(box) {
  yourLinksBox(box).at = 0;
  return yourLinksLoad(box);
}

document.addEventListener("click", event => {
  const target = event.target;
  const toggle = target.closest?.("[data-your-link-open]");
  if (toggle) {
    const v = yourLinksBox(toggle.dataset.yourLinkBox), url = toggle.dataset.yourLinkOpen;
    v.open.has(url) ? v.open.delete(url) : v.open.add(url);
    const holder = document.getElementById(`your-links-${toggle.dataset.yourLinkBox}`);
    if (holder) holder.innerHTML = yourLinksListHtml(toggle.dataset.yourLinkBox);
    else if (toggle.dataset.yourLinkBox === "missing" && $("#missing-links") && typeof missingLinksHtml === "function") $("#missing-links").innerHTML = missingLinksHtml();
    return;
  }
  const retry = target.closest?.("[data-your-link-retry]");
  if (retry) {
    const box = retry.dataset.yourLinkBox;
    api("/api/links/retry", {url: retry.dataset.yourLinkRetry})
      .then(() => box === "missing" && typeof missingLinksLoad === "function" ? missingLinksLoad() : yourLinksRefresh(box))
      .catch(error => toast(error.message || String(error)));
    return;
  }
  const forget = target.closest?.("[data-your-link-forget]");
  if (forget) {
    const box = forget.dataset.yourLinkBox;
    api("/api/links/forget", {url: forget.dataset.yourLinkForget})
      .then(() => box === "missing" && typeof missingLinksLoad === "function" ? missingLinksLoad() : yourLinksRefresh(box))
      .catch(error => toast(error.message || String(error)));
    return;
  }
  const clear = target.closest?.("[data-your-links-clear]");
  if (clear) {
    const box = clear.dataset.yourLinksClear;
    api("/api/links/clear", {box}).then(() => yourLinksRefresh(box)).catch(error => toast(error.message || String(error)));
  }
});
