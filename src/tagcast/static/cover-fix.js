"use strict";

// Fix wrong album covers (fork v134). One button on an album (editor), one on an artist page, and one
// on the Overview for the whole library. It looks the cover up (Deezer, iTunes) and replaces it when
// it is sure; when it is not, it shows the choices and waits for you. Everything runs in the
// background; "Change cover" still has Undo for each replaced cover.

let coverFixLastMessage = "";
let coverFixTimer = null;
const coverFixView = {review: [], current: null};

function coverFixButtonHtml(kind, id = "") {
  if (kind === "album") return `<button type="button" class="button small" data-cover-fix-album="${escapeHtml(id)}" title="Look up the right cover and replace it. Runs in the background.">Fix cover</button>`;
  if (kind === "artist") return `<button type="button" class="button small" data-cover-fix-run="artist" data-cover-fix-artist="${escapeHtml(id)}" title="Fix the covers of this artist's albums that look wrong. Runs in the background.">Fix covers</button>`;
  return `<button type="button" class="button small" data-cover-fix-run="library" title="Look through the whole library for albums with no cover, or one picture on different albums, and fix them. Runs in the background.">Fix wrong covers in the library</button>`;
}

function coverFixSay(text) { coverFixLastMessage = text; toast(text); }

function coverFixCandidates(items, id) {
  return items.map(c => `<figure class="cover-fix-choice"><img src="${escapeHtml(c.url)}" alt="" loading="lazy" referrerpolicy="no-referrer" width="120" height="120">
    <figcaption>${escapeHtml(c.title)}<br><span class="muted">${escapeHtml(c.source)}${c.tracks ? ` · ${c.tracks} tracks` : ""}</span></figcaption>
    <button type="button" class="button small primary" data-cover-fix-pick="${escapeHtml(c.url)}" data-cover-fix-id="${escapeHtml(id)}">Use this</button></figure>`).join("");
}

function renderCoverFix() {
  const box = $("#cover-fix-content");
  const rows = coverFixView.review;
  if (!rows.length) { box.innerHTML = '<p>Nothing left to choose. Covers that were sure were already replaced.</p>'; return; }
  box.innerHTML = `<p class="muted" role="status">${rows.length} ${rows.length === 1 ? "album needs" : "albums need"} your choice. Nothing changes until you press Use this.</p>`
    + rows.map(r => `<section class="cover-fix-row"><div class="cover-fix-head">${r.current ? `<img src="${escapeHtml(r.current)}" alt="" width="48" height="48">` : ""}
      <div><strong>${escapeHtml(r.name)}</strong><br><span class="muted">${escapeHtml(r.artist)} · current cover</span></div>
      <button type="button" class="button small" data-cover-fix-skip="${escapeHtml(r.id)}">Skip</button></div>
      <div class="cover-fix-choices">${coverFixCandidates(r.candidates, r.id)}</div></section>`).join("");
}

function openCoverFix(review) {
  coverFixView.review = review;
  renderCoverFix();
  const dialog = $("#cover-fix");
  if (!dialog.open) dialog.showModal();
}

async function coverFixAlbum(id) {
  coverFixSay("Looking for the right cover… you can keep working.");
  try {
    const r = await api("/api/cover-fix/album", {id: String(id)});
    if (r.status === "fixed") coverFixSay(`Cover replaced from ${r.source}. “Change cover” has Undo.`);
    else if (r.status === "choose") {
      coverFixSay(`Not sure about “${r.album}”: choose a cover.`);
      coverFixView.current = String(id);
      openCoverFix([{id: String(id), name: r.album, artist: r.artist || "", current: "", candidates: r.candidates || []}]);
    } else coverFixSay(`No cover found for “${r.album}”. It was left as it is.`);
  } catch (error) { coverFixSay(`Fix cover failed: ${error.message}`); }
}

async function coverFixRun(scope, artistId) {
  try {
    const status = await api("/api/cover-fix/start", scope === "artist" ? {scope, artist_id: String(artistId)} : {scope});
    coverFixSay(scope === "artist" ? "Fixing this artist's covers in the background." : "Looking through the library for wrong covers in the background.");
    coverFixShowProgress(status);
    clearTimeout(coverFixTimer);
    coverFixTimer = setTimeout(coverFixPoll, 3000);
  } catch (error) { coverFixSay(`Could not start: ${error.message}`); }
}

function coverFixShowProgress(status) {
  for (const button of document.querySelectorAll("[data-cover-fix-run]")) {
    button.disabled = Boolean(status.running);
    if (status.running) button.textContent = `Fixing covers… ${status.checked || 0}/${status.total || "?"}`;
  }
}

async function coverFixPoll() {
  let status;
  try { status = await api("/api/cover-fix/status"); } catch { return; }
  coverFixShowProgress(status);
  if (status.running) { coverFixTimer = setTimeout(coverFixPoll, 3000); return; }
  for (const button of document.querySelectorAll("[data-cover-fix-run]")) {
    button.disabled = false;
    button.textContent = button.dataset.coverFixRun === "artist" ? "Fix covers" : "Fix wrong covers in the library";
  }
  const parts = [`${status.fixed || 0} fixed`, status.review?.length ? `${status.review.length} to choose` : "", status.none ? `${status.none} not found` : "", status.failed ? `${status.failed} failed` : ""].filter(Boolean);
  coverFixSay(`Covers: ${parts.join(", ")}.${status.note ? ` ${status.note}` : ""}`);
  if (status.review?.length) openCoverFix(status.review);
}

document.addEventListener("click", async event => {
  const target = event.target;
  const album = target.closest?.("[data-cover-fix-album]");
  if (album) { coverFixAlbum(album.dataset.coverFixAlbum); return; }
  const run = target.closest?.("[data-cover-fix-run]");
  if (run) { coverFixRun(run.dataset.coverFixRun, run.dataset.coverFixArtist); return; }
  const pick = target.closest?.("[data-cover-fix-pick]");
  if (pick) {
    const {coverFixPick: url, coverFixId: id} = pick.dataset;
    pick.disabled = true;
    try {
      await api("/api/cover-fix/apply", {id, url});
      coverFixView.review = coverFixView.review.filter(r => r.id !== id);
      coverFixSay("Cover replaced. “Change cover” has Undo.");
      renderCoverFix();
    } catch (error) { pick.disabled = false; coverFixSay(`Could not use that cover: ${error.message}`); }
    return;
  }
  const skip = target.closest?.("[data-cover-fix-skip]");
  if (skip) {
    const id = skip.dataset.coverFixSkip;
    coverFixView.review = coverFixView.review.filter(r => r.id !== id);
    renderCoverFix();
    try { await api("/api/cover-fix/skip", {id}); } catch { /* the list is only this page's */ }
  }
});
