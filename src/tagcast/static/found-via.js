"use strict";

// fork v144: "Found via" -- which list (a chart, a page, recommendations, new releases) an artist or album came from.
// The rows ride on the library payload ([artist, title, kind, source]); the page below groups them per list and can
// make or update the "Found via: <list>" playlist. A setting turns the automatic playlists off.
const foundVia = {rows: [], playlists: true, busy: "", info: null, notes: {}};  // fork v159: info = each list's playlist and the choices

function applyFoundVia(rows) {
  foundVia.rows = Array.isArray(rows) ? rows.filter(r => Array.isArray(r) && r.length >= 4) : [];
  renderFoundViaLine();
  if (typeof applySidebarLayout === "function") applySidebarLayout();
  if (state.screen === "found-via") renderFoundViaPage();
}

function foundViaSources(artist) {
  const key = foldText(artist || "");
  return key ? [...new Set(foundVia.rows.filter(r => foldText(r[0]) === key).map(r => r[3]))] : [];
}

function foundViaLine(artist) {
  const list = foundViaSources(artist);
  if (!list.length) return "";
  return `Found via: ${list.map(s => `<button type="button" class="text-action" data-found-via="${escapeHtml(s)}">${escapeHtml(s)}</button>`).join(", ")}`;
}

function renderFoundViaLine() {
  const box = $("#artist-found-via");
  if (!box) return;
  const html = state.screen === "albums" && state.artist ? foundViaLine(state.artist) : "";
  box.innerHTML = html; box.hidden = !html;
}

function foundViaGroups() {
  const groups = new Map();
  for (const [artist, title, kind, source] of foundVia.rows) {
    if (!groups.has(source)) groups.set(source, []);
    groups.get(source).push({artist, title, kind});
  }
  return [...groups].reverse();  // the list you used last comes first
}

function foundViaPlaylistHtml(source) {
  const info = foundVia.info;
  if (!info) return "";
  const linked = info.sources.find(s => s.name === source)?.playlist || "";
  return `<div class="dl-actions"><label>Playlist <select data-found-via-playlist="${escapeHtml(source)}" ${foundVia.busy ? "disabled" : ""}><option value="">New playlist</option>${info.choices.map(c =>
    `<option value="${escapeHtml(c.id)}" ${c.id === linked ? "selected" : ""}>${escapeHtml(c.name)}</option>`).join("")}</select></label>
    ${linked ? `<button type="button" class="button small" data-found-via-open="${escapeHtml(linked)}">Open playlist</button>` : ""}</div>`;
}

async function loadFoundViaInfo() {
  try { const info = await api("/api/found-via"); if (Array.isArray(info?.sources)) { foundVia.info = info; if (state.screen === "found-via") renderFoundViaPage(); } }
  catch (error) { toast(error.message); }
}

function renderFoundViaPage() {
  const groups = foundViaGroups();
  $("#found-via-list").innerHTML = !groups.length
    ? '<div class="empty">Nothing yet. When you get albums or songs from a chart, a page, Recommendations or New releases, Tagcast remembers the list here.</div>'
    : groups.map(([source, items]) => `<div class="dl-card"><h2>${escapeHtml(source)} <span class="muted">${items.length}</span>
      <button type="button" class="button small" data-found-via-sync="${escapeHtml(source)}" ${foundVia.busy ? "disabled" : ""}>${foundVia.busy === source ? "Working…" : "Make / update playlist"}</button></h2>
      ${foundViaPlaylistHtml(source)}${foundVia.notes[source] ? `<p role="status">${escapeHtml(foundVia.notes[source])}</p>` : ""}
      <ul class="plain-list">${items.slice(0, 40).map(i => `<li><button type="button" class="text-action" data-artist="${escapeHtml(i.artist)}">${escapeHtml(i.artist)}</button> · ${escapeHtml(i.title)}${i.kind === "song" ? ' <span class="muted">song</span>' : ""}</li>`).join("")}${items.length > 40 ? `<li class="muted">and ${items.length - 40} more</li>` : ""}</ul></div>`).join("");
}

function showFoundVia() {
  showScreen("found-via"); renderFoundViaPage(); loadFoundViaInfo(); window.scrollTo?.({top: 0});
}

function foundViaNothingNew(row) {
  if (!row) return "Nothing from this list is in your library yet.";
  const missing = row.missing?.length ? ` Not found: ${row.missing.join("; ")}${row.total - row.found > row.missing.length ? "…" : ""}.` : "";
  return row.found
    ? `${row.found} of ${row.total} are in your library and already in ${row.playlist_name ? `“${row.playlist_name}”` : "the playlist"}.${missing}`
    : `None of the ${row.total} are in your library yet.${missing}`;
}

async function syncFoundVia(source) {
  if (foundVia.busy) return;
  foundVia.busy = source; renderFoundViaPage();
  try {
    const result = await api("/api/found-via/sync", {source});
    const made = (result.playlists || [])[0];
    const row = (result.summary || [])[0], name = row?.playlist_name || `Found via: ${source}`;
    const note = result.error ? `Playlist not saved yet: ${result.error}` : made ? `${made.created ? "Made" : "Updated"} “${name}” with ${made.added} songs.` : foundViaNothingNew(row);
    foundVia.notes[source] = note;
    toast(note);
  } catch (error) { toast(error.message); }
  finally { foundVia.busy = ""; renderFoundViaPage(); }
  await loadFoundViaInfo();
}

document.addEventListener("click", event => {
  const target = event.target;
  if (target.closest?.("#show-found-via") || target.closest?.("[data-found-via]")) { showFoundVia(); return; }
  const open = target.closest?.("[data-found-via-open]");
  if (open) { showCollections("playlists", open.dataset.foundViaOpen); return; }
  const sync = target.closest?.("[data-found-via-sync]");
  if (sync) syncFoundVia(sync.dataset.foundViaSync);
});

document.addEventListener("change", async event => {  // fork v159: choose where a list goes
  const pick = event.target.closest?.("[data-found-via-playlist]");
  if (!pick) return;
  const source = pick.dataset.foundViaPlaylist, playlist = pick.value;
  try {
    foundVia.info = await api("/api/found-via/link", {source, playlist});
    foundVia.notes[source] = `Now press Make / update playlist to add to ${playlist ? "the chosen playlist" : "a new playlist"}.`;
  } catch (error) { toast(error.message); }
  renderFoundViaPage();
});
