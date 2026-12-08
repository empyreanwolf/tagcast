"use strict";

// Tracks: search every track by title, artist, album or composer. A connected library is
// searched by the server, which already holds all of it; the demo searches its own albums.
// A result plays its album from that track, or opens the album with the track marked.

const trackSearch = {query: "", results: [], total: 0, page: 0, request: 0, loading: false, waiting: false,
  error: "", details: null, sort: "album", playing: "", pageSize: storedPageSize("tagcast-tracks-per-page") || DEFAULT_PAGE_SIZE};
let trackSearchTimer;

// As on the server: case, accents and spacing don't count ("bjork" finds "Björk").
const foldText = value => String(value || "").normalize("NFKD").replace(/\p{M}/gu, "").toLocaleLowerCase().split(/\s+/).filter(Boolean).join(" ");

// The demo's search, in the server's order: album artist, album, disc, track number.
function localTracks(query) {
  const words = foldText(query).split(" "), found = [];
  const albums = [...state.details.values()].sort((a, b) => foldText(a.artist).localeCompare(foldText(b.artist))
    || foldText(a.name).localeCompare(foldText(b.name)) || (a.disc || 0) - (b.disc || 0));
  for (const album of albums) {
    for (const t of [...album.tracks].sort((a, b) => (a.track || 9999) - (b.track || 9999))) {
      const text = foldText([t.title, t.artist, ...(t.performers || []).map(p => p.name), album.name, album.artist, ...(t.composers || [])].join(" "));
      if (words.every(word => text.includes(word))) found.push({id: String(t.id), album_id: String(album.id), title: t.title,
        artist: t.artist, performers: t.performers || [], composers: t.composers || [], album: album.name, disc: album.disc, track: t.track,
        year: t.year || album.year, length: t.length || 0, format: t.format || "", rating: t.rating || 0});
    }
  }
  return {tracks: found, total: found.length};
}

async function runTrackSearch() {
  const query = $("#tracks-search").value.trim(), request = ++trackSearch.request;
  if (query !== trackSearch.query) trackSearch.page = 0;
  Object.assign(trackSearch, {query, details: state.details, error: "", waiting: state.loading, loading: false});
  const dated = trackSearch.sort !== "album";  // fork v143: by date added, an empty search lists every track
  if ((query.length < 2 && !dated) || state.loading) {
    trackSearch.results = []; trackSearch.total = 0;
  } else if (!live()) {
    const found = localTracks(query);
    trackSearch.results = found.tracks; trackSearch.total = found.total;
  } else {
    trackSearch.loading = true;
    renderTrackSearch();
    try {
      const data = await api(`/api/tracks?q=${encodeURIComponent(query)}${dated ? `&sort=${trackSearch.sort}` : ""}`);
      if (request !== trackSearch.request) return;
      trackSearch.results = data.tracks || []; trackSearch.total = data.total || 0;
    } catch (error) {
      if (request !== trackSearch.request) return;
      if (error.status === 401) { state.connection.connected = false; updateChrome(); }
      trackSearch.results = []; trackSearch.total = 0;
      // A page newer than the running server: the server only learns /api/tracks after a restart.
      trackSearch.error = error.status === 404 ? "Restart Tagcast to search tracks: the Tagcast that is running is older than this page." : error.message;
    }
    trackSearch.loading = false;
  }
  renderTrackSearch();
}

function foundTrackRow(t) {
  const id = escapeHtml(t.id), album = escapeHtml(t.album_id), canPlay = live();
  const where = [shelfIds(t.album_id).length > 1 || t.disc > 1 ? `Disc ${t.disc || "?"}` : "", t.track ? `Track ${t.track}` : ""].filter(Boolean).join(" · ");
  return `<tr data-row="${id}"><td class="track-number"><button class="album-track-play" data-track-play="${id}" data-track-album="${album}" aria-label="Play ${escapeHtml(t.title)}" ${canPlay ? "" : "disabled"}>▶</button></td>
    <td><button class="track-open" data-track-open="${id}" data-track-album="${album}"><strong>${escapeHtml(t.title)}</strong></button><small><span class="role-artist">${performerLinks(t)}</span>${t.composers?.length ? ` · ${escapeHtml(t.composers.join(", "))}` : ""}</small></td>
    <td><button class="track-open role-album" data-track-open="${id}" data-track-album="${album}">${escapeHtml(t.album)}</button>${where ? `<small>${where}</small>` : ""}</td>
    <td class="track-year">${t.year || "–"}</td><td class="track-time">${trackDuration(t.length)}${trackFormatLabel(t)}</td><td class="track-heart">${quickAddButton(t.album_id, t)}${queueButton(t.album_id, t)}${heartButton(t)}</td></tr>`;
}

function updateTrackSearchScrollFocus() {
  const list = $("#tracks-list");
  // Keep existing focus during resize, but only join the Tab order when scrolling is needed.
  list.setAttribute("tabindex", list.clientWidth > 0 && list.scrollWidth > list.clientWidth ? "0" : "-1");
}

function renderTrackSearch() {
  if (state.screen !== "tracks") return;
  // A library that loaded or changed since the last search is searched again.
  const dated = trackSearch.sort !== "album", enough = $("#tracks-search").value.trim().length >= 2 || dated;
  if (enough && !state.loading && !trackSearch.loading
      && (trackSearch.waiting || trackSearch.details !== state.details)) { runTrackSearch(); return; }
  const query = trackSearch.query, rows = trackSearch.results, size = trackSearch.pageSize, maxPage = Math.max(0, Math.ceil(rows.length / size) - 1);
  trackSearch.page = Math.max(0, Math.min(trackSearch.page, maxPage));
  $("#tracks-per-page").value = String(size);
  const count = `${trackSearch.total.toLocaleString("en")} ${trackSearch.total === 1 ? "track" : "tracks"}`;
  $("#tracks-sort").value = trackSearch.sort;
  updateTrackPlayButtons();
  $("#tracks-results").textContent = !enough || trackSearch.error ? "" : trackSearch.loading ? "Searching…"
    : trackSearch.total > rows.length ? `${count} · showing the first ${rows.length.toLocaleString("en")}. Add a word to narrow it down.` : count;
  const page = rows.slice(trackSearch.page * size, (trackSearch.page + 1) * size);
  $("#tracks-list").innerHTML = state.loading ? '<div class="empty" role="status"><span class="spinner"></span>Loading your library…</div>'
    : !enough ? '<div class="empty">Type at least two letters to search your tracks by title, artist, album or composer.</div>'
    : trackSearch.error ? `<p class="error-box" role="alert">${escapeHtml(trackSearch.error)}</p>`
    : page.length ? `<table class="album-tracks track-results"><thead><tr><th class="track-number"></th><th>Title / Artist</th><th>Album</th><th class="track-year">Year</th><th class="track-time">Time</th><th class="track-heart" aria-label="Favourite"></th></tr></thead><tbody>${page.map(foundTrackRow).join("")}</tbody></table>`
    : trackSearch.loading ? '<div class="empty" role="status"><span class="spinner"></span>Searching your tracks…</div>'
    : `<div class="empty">No tracks match “${escapeHtml(query)}”.</div>`;
  $("#tracks-pagination").innerHTML = maxPage > 0 && !state.loading && enough ? `<button class="button small" data-track-page="-1" ${trackSearch.page === 0 ? "disabled" : ""}>← Previous</button><span>Page ${trackSearch.page + 1} of ${(maxPage + 1).toLocaleString("en")}</span><button class="button small" data-track-page="1" ${trackSearch.page === maxPage ? "disabled" : ""}>Next →</button>` : "";
  updateTrackSearchScrollFocus();
  markPlaying();
  if (typeof syncHistory === "function") syncHistory();
}

// Opening the page searches again: the library may have changed since the last visit.
function showTracks(page = trackSearch.page) {
  showScreen("tracks");
  trackSearch.query = $("#tracks-search").value.trim(); trackSearch.page = page;
  runTrackSearch();
  window.scrollTo?.({top: 0});
}

// A track plays with the rest of its album after it, as on the album page.
async function playFoundTrack(trackId, albumId) {
  if (!live()) return;
  if (player.queue[player.index]?.id === trackId) { if (audio.paused) audio.play(); else audio.pause(); return; }
  const details = state.details, epoch = player.epoch;
  try {
    await albumDetails(shelfIds(albumId));
    if (details !== state.details || epoch !== player.epoch || !live()) return;
    const album = playableAlbum(albumId);
    if (!album?.tracks.some(t => String(t.id) === trackId)) throw Error("This track is no longer on that album. Search again.");
    playTracks(album, trackId);
  } catch (error) {
    toast(`Could not play this track: ${error.message}`);
  }
}

async function openFoundTrack(trackId, albumId) {
  if (!state.albums.some(a => String(a.id) === albumId)) { toast("This album is no longer in your library. Search again."); return; }
  await openAlbum(albumId, trackId);
  $("#album-page").querySelector("tr.found")?.scrollIntoView?.({block: "center"});
}

$("#show-tracks").addEventListener("click", () => { showTracks(); $("#tracks-search").focus(); });
$("#tracks-search").addEventListener("input", () => {
  clearTimeout(trackSearchTimer);
  trackSearchTimer = setTimeout(runTrackSearch, 250);
});
$("#tracks-sort").addEventListener("change", event => {
  trackSearch.sort = ["newest", "oldest"].includes(event.target.value) ? event.target.value : "album";
  trackSearch.page = 0; runTrackSearch();
});

// Play / Shuffle play (fork v143): every track the list shows, across its pages, in one queue.
function updateTrackPlayButtons() {
  const off = !live() || state.loading || trackSearch.loading || trackSearch.playing || !trackSearch.results.length || Boolean(trackSearch.error);
  for (const id of ["#tracks-play", "#tracks-shuffle"]) $(id).disabled = off;
  $("#tracks-play").textContent = trackSearch.playing === "play" ? "Loading…" : "▶ Play";
  $("#tracks-shuffle").textContent = trackSearch.playing === "shuffle" ? "Shuffling…" : "🔀 Shuffle play";
}

async function playTrackResults(shuffle) {
  const rows = trackSearch.results.slice();
  if (!live() || state.loading || trackSearch.playing || !rows.length) return;
  if (typeof localPlaybackAllowed === "function" && !localPlaybackAllowed()) { toast("Use Devices to control the connected queue."); return; }
  cancelRandomPlay();
  const request = ++player.randomRequest, epoch = ++player.epoch, details = state.details;
  trackSearch.playing = shuffle ? "shuffle" : "play"; updateTrackPlayButtons();
  try {
    const discs = await albumDetails([...new Set(rows.map(r => String(r.album_id)))]);
    if (request !== player.randomRequest || epoch !== player.epoch || details !== state.details || !live()) return;
    const byAlbum = new Map(discs.map(d => [String(d.id), d]));
    const tracks = rows.flatMap(row => {
      const disc = byAlbum.get(String(row.album_id)), track = disc?.tracks.find(t => String(t.id) === String(row.id));
      return track ? queueTracks(disc, [track]) : [];
    });
    if (!tracks.length) throw Error("None of these tracks can be played.");
    if (shuffle) smartShuffle(tracks);
    player.shuffle = shuffle; player.queue = tracks;
    if (typeof gaplessAlbumQueue === "function") gaplessAlbumQueue(player.queue, false);
    player.index = 0;
    playCurrent();
    toast(`${shuffle ? "Shuffling" : "Playing"} ${tracks.length} ${tracks.length === 1 ? "song" : "songs"}`);
  } catch (error) {
    if (request === player.randomRequest) toast(`Could not play these tracks: ${error.message}`);
  } finally {
    trackSearch.playing = ""; updateTrackPlayButtons();
  }
}
$("#tracks-play").addEventListener("click", () => playTrackResults(false));
$("#tracks-shuffle").addEventListener("click", () => playTrackResults(true));

$("#tracks-per-page").addEventListener("change", event => {
  const size = Number(event.target.value);
  trackSearch.page = Math.floor(trackSearch.page * trackSearch.pageSize / size); trackSearch.pageSize = size;
  rememberPageSize("tagcast-tracks-per-page", size); renderTrackSearch();
});
$("#tracks-list").addEventListener("focusin", event => {
  const list = event.currentTarget, control = event.target.closest("button");
  if (control && list.scrollWidth > list.clientWidth) {
    control.scrollIntoView({block: "nearest", inline: "nearest"});
  }
});
if (typeof ResizeObserver !== "undefined") {
  new ResizeObserver(updateTrackSearchScrollFocus).observe($("#tracks-list"));
} else window.addEventListener("resize", updateTrackSearchScrollFocus);
document.addEventListener("click", event => {
  const play = event.target.closest("[data-track-play]");
  if (play) { playFoundTrack(play.dataset.trackPlay, play.dataset.trackAlbum); return; }
  const open = event.target.closest("[data-track-open]");
  if (open) { openFoundTrack(open.dataset.trackOpen, open.dataset.trackAlbum); return; }
  const page = event.target.closest("[data-track-page]");
  if (page) {
    trackSearch.page += Number(page.dataset.trackPage);
    renderTrackSearch();
    window.scrollTo?.({top: 0});
  }
});
