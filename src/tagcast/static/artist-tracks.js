"use strict";

// Album artist page: Albums | Tracks | Featured on (fork v33, v142). Like iBroadcast's own artist page, the
// Tracks tab lists every song on this artist's albums in one table, so nothing needs
// opening album by album. Its tracks come from the same album details the album page uses.

const artistTracks = {tab: storedArtistTab(), artist: null, details: null, rows: [], loading: false, error: "",
  request: 0, sort: "album", query: ""};

function storedArtistTab() {
  try { return localStorage.getItem("tagcast-artist-tab") === "tracks" ? "tracks" : "albums"; } catch { return "albums"; }
}

const artistTrackSorts = {
  album: (a, b) => foldText(a.album.name).localeCompare(foldText(b.album.name)) || (a.album.disc || 0) - (b.album.disc || 0)
    || (a.track.track || 9999) - (b.track.track || 9999) || foldText(a.track.title).localeCompare(foldText(b.track.title)),
  title: (a, b) => foldText(a.track.title).localeCompare(foldText(b.track.title)) || artistTrackSorts.album(a, b),
  newest: (a, b) => (Number(b.track.year || b.album.year) || 0) - (Number(a.track.year || a.album.year) || 0) || artistTrackSorts.album(a, b),
  oldest: (a, b) => (Number(a.track.year || a.album.year) || 9999) - (Number(b.track.year || b.album.year) || 9999) || artistTrackSorts.album(a, b),
};


// fork v142: one profile for the whole artist. "Featured on" = albums that are not this artist's own but hold at least one
// song they perform. Live libraries ask the same /api/browse the Track artists page used (exact name match), local ones read the
// loaded album details.
const artistFeatured = {artist: null, details: null, ids: new Set(), loading: false, error: "", request: 0, showAll: false};
const FEATURED_INLINE = 24;

const trackIsBy = (track, name) => (track.performers || []).some(p => p.name === name) || track.artist === name;

async function featuredAlbumIds(name) {
  if (!live()) {
    return [...state.details.values()].filter(a => (a.tracks || []).some(t => trackIsBy(t, name))).map(a => String(a.id));
  }
  const want = foldText(name), found = await api(`/api/browse?${new URLSearchParams({kind: "track-artists", q: name, offset: "0", limit: "50", sort: "az"})}`);
  const keys = (found.groups || []).filter(g => foldText(g.label) === want).map(g => g.key);
  const ids = new Set();
  for (const key of keys) {
    const data = await api(`/api/browse?${new URLSearchParams({kind: "track-artists", key})}`);
    for (const id of data.album_ids || []) ids.add(String(id));
  }
  return [...ids];
}

function featuredAlbums() {
  if (!artistFeatured.ids.size || artistFeatured.artist !== state.artist) return [];
  return albumShelf().filter(a => !albumHasArtist(a, state.artist) && itemIds(a).some(id => artistFeatured.ids.has(String(id))))
    .sort((a, b) => foldText(a.name).localeCompare(foldText(b.name)));
}

const artistFeaturedLoaded = () => artistFeatured.artist === state.artist && artistFeatured.details === state.details && !artistFeatured.loading && !artistFeatured.error;

// Loaded on demand (the Featured on tab, the button under the albums, or the Tracks tab): opening an artist stays free of extra reads.
async function loadArtistFeatured() {
  const request = ++artistFeatured.request, details = state.details, artist = state.artist;
  Object.assign(artistFeatured, {artist, details, ids: new Set(), loading: true, error: "", showAll: false});
  renderArtistFeatured();
  try {
    const ids = await featuredAlbumIds(artist);
    if (request !== artistFeatured.request) return;
    artistFeatured.ids = new Set(ids);
  } catch (error) {
    if (request === artistFeatured.request) artistFeatured.error = error.message;
  } finally {
    if (request === artistFeatured.request) { artistFeatured.loading = false; renderArtistFeatured(); }
  }
}

function renderArtistFeatured() {
  const albums = featuredAlbums(), onArtist = Boolean(state.artist) && (!state.screen || state.screen === "albums");
  const tabButton = $("#artist-tabs")?.querySelector?.('[data-artist-tab="featured"]');
  if (tabButton) tabButton.textContent = artistFeatured.loading || !albums.length ? "Featured on" : `Featured on (${albums.length.toLocaleString("en")})`;
  const tab = artistTracks.tab === "featured", inline = $("#artist-featured-inline"), full = $("#artist-featured");
  const cards = list => `<div class="album-grid">${list.map(browseAlbumCard).join("")}</div>`;
  const note = artistFeatured.loading ? '<div class="empty"><span class="spinner"></span>Finding albums this artist is featured on…</div>'
    : artistFeatured.error ? `<p class="error-box" role="alert">${escapeHtml(artistFeatured.error)}</p>` : "";
  const loaded = artistFeaturedLoaded();
  inline.hidden = !onArtist || tab || (loaded && !albums.length);
  full.hidden = !onArtist || !tab;
  if (!inline.hidden && !loaded && !artistFeatured.loading) {
    inline.innerHTML = '<h2 class="featured-heading">Featured on</h2><p><button type="button" class="button" data-artist-featured-load>Show albums this artist is featured on</button></p>';
  } else if (!inline.hidden && artistFeatured.loading) {
    inline.innerHTML = '<h2 class="featured-heading">Featured on</h2>' + note;
  } else if (!inline.hidden) {
    const shown = artistFeatured.showAll ? albums : albums.slice(0, FEATURED_INLINE);
    inline.innerHTML = `<h2 class="featured-heading">Featured on <span class="muted">${albums.length.toLocaleString("en")} ${albums.length === 1 ? "album" : "albums"}</span></h2>${cards(shown)}`
      + (albums.length > shown.length ? `<p><button type="button" class="button" data-artist-featured-all>Show all ${albums.length.toLocaleString("en")}</button></p>` : "");
  }
  if (!full.hidden) {
    full.innerHTML = note || (albums.length ? `<p class="muted" role="status">${albums.length.toLocaleString("en")} ${albums.length === 1 ? "album" : "albums"} where this artist appears on a song but is not the album artist.</p>${cards(albums)}`
      : '<div class="empty">No other albums feature this artist.</div>');
  }
}

// The albums the artist page shows, before its filters: every disc of each.
function artistTrackAlbumIds() {
  return albumShelf().filter(a => albumHasArtist(a, state.artist)).flatMap(itemIds);
}

async function loadArtistTracks() {
  const request = ++artistTracks.request, details = state.details, artist = state.artist;
  if (artistTracks.artist !== artist) artistTracks.query = "";  // a new artist starts unfiltered
  Object.assign(artistTracks, {artist, details, rows: [], loading: true, error: ""});
  renderArtistTracks();
  try {
    if (!artistFeaturedLoaded() && !artistFeatured.loading) await loadArtistFeatured();
    else while (artistFeatured.loading) await new Promise(r => setTimeout(r, 25));
    if (request !== artistTracks.request) return;
    const own = new Set(artistTrackAlbumIds().map(String));
    const guest = featuredAlbums().flatMap(itemIds).map(String).filter(id => !own.has(id));  // fork v142: songs they guest on
    const albums = await albumDetails([...own, ...guest]);
    if (request !== artistTracks.request) return;
    const seen = new Set();
    artistTracks.rows = albums.flatMap(album => (album.tracks || [])
      .filter(t => (own.has(String(album.id)) || trackIsBy(t, artist)) && !seen.has(String(t.id)) && seen.add(String(t.id)))
      .map(track => ({album, track})));
  } catch (error) {
    if (request === artistTracks.request) artistTracks.error = error.message;
  } finally {
    if (request === artistTracks.request) { artistTracks.loading = false; renderArtistTracks(); }
  }
}

function visibleArtistTracks() {
  const words = foldText(artistTracks.query).split(" ").filter(Boolean);
  return artistTracks.rows.filter(({album, track}) => words.every(w => foldText([track.title, track.artist, album.name].join(" ")).includes(w)))
    .sort(artistTrackSorts[artistTracks.sort] || artistTrackSorts.album);
}

// Tabs show on an album artist's page only; Tracks hides the album grid and its controls.
function renderArtistTabs() {
  const tabs = $("#artist-tabs"), onArtist = Boolean(state.artist) && (!state.screen || state.screen === "albums");
  const mode = artistTracks.tab === "tracks" ? "tracks" : artistTracks.tab === "featured" ? "featured" : "albums";
  const tracks = onArtist && mode === "tracks", featured = onArtist && mode === "featured";
  tabs.hidden = !onArtist;
  for (const button of tabs.querySelectorAll?.("[data-artist-tab]") || []) {
    const selected = button.dataset.artistTab === (tracks ? "tracks" : featured ? "featured" : "albums");
    button.setAttribute("aria-selected", String(selected)); button.setAttribute("aria-pressed", String(selected));
  }
  for (const id of ["#albums-toolbar", "#release-kinds", "#albums-results-line", "#albums", "#pagination"]) { const el = $(id); if (el) el.hidden = tracks || featured; }
  $("#artist-tracks").hidden = !tracks;
  if (featured && !artistFeaturedLoaded() && !artistFeatured.loading && !artistFeatured.error) loadArtistFeatured();
  else renderArtistFeatured();
  if (!tracks) return;
  if (artistTracks.artist !== state.artist || artistTracks.details !== state.details) loadArtistTracks();
  else renderArtistTracks();
}

function renderArtistTracks() {
  const box = $("#artist-tracks");
  if (box.hidden) return;
  const rows = visibleArtistTracks(), all = artistTracks.rows.length;
  const total = rows.reduce((sum, r) => sum + (Number(r.track.length) || 0), 0);
  const canPlay = live() && rows.length > 0;
  const head = `<div class="toolbar artist-tracks-toolbar"><div class="search"><span aria-hidden="true">⌕</span><input id="artist-tracks-search" maxlength="200" placeholder="Search this artist's tracks" aria-label="Search this artist's tracks" value="${escapeHtml(artistTracks.query)}"></div>
    <select id="artist-tracks-sort" aria-label="Sort tracks">${[["album", "Album · A–Z"], ["title", "Title · A–Z"], ["newest", "Release year · newest first"], ["oldest", "Release year · oldest first"]]
      .map(([value, label]) => `<option value="${value}" ${artistTracks.sort === value ? "selected" : ""}>${label}</option>`).join("")}</select>
    <button type="button" class="button primary" data-artist-tracks-play ${canPlay ? "" : "disabled"}>▶ Play all</button>
    <button type="button" class="button" data-artist-tracks-shuffle ${canPlay ? "" : "disabled"}>Shuffle</button></div>`;
  const line = artistTracks.loading ? "" : `<p class="muted" role="status">${rows.length.toLocaleString("en")}${rows.length !== all ? ` of ${all.toLocaleString("en")}` : ""} ${all === 1 ? "track" : "tracks"}${total ? ` · ${trackDuration(total)}` : ""}</p>`;
  const body = artistTracks.loading ? '<div class="empty"><span class="spinner"></span>Loading this artist\'s tracks…</div>'
    : artistTracks.error ? `<p class="error-box" role="alert">${escapeHtml(artistTracks.error)}</p>`
    : !rows.length ? `<div class="empty">${all ? "No tracks match this search." : "No tracks on this artist's albums."}</div>`
    : `<table class="album-tracks album-tracklist track-results artist-track-table"><thead><tr><th class="track-number"><span class="track-number-label">#</span></th><th>Title / Artist</th><th>Album</th><th class="track-time">Time</th><th aria-label="Queue"></th></tr></thead><tbody>${rows.map(({album, track}) => `<tr data-row="${escapeHtml(track.id)}">
      <td class="track-number">${trackNumberControl(track, track.track || "–", `data-artist-track-play="${escapeHtml(track.id)}"`, live())}</td>
      <td><strong>${escapeHtml(track.title)}</strong><small class="role-artist">${escapeHtml(track.artist || "")}</small></td>
      <td><button class="text-action role-album" data-album="${escapeHtml(album.id)}">${escapeHtml(album.name)}</button>${album.year ? ` <small class="muted">${escapeHtml(album.year)}</small>` : ""}</td>
      <td class="track-time">${trackDuration(track.length)}${trackFormatLabel(track)}</td>
      <td>${quickAddButton(album.id, track)}${queueButton(album.id, track)}</td></tr>`).join("")}</tbody></table>`;
  const focused = document.activeElement?.id === "artist-tracks-search";
  box.innerHTML = head + line + body;
  if (focused) { const input = $("#artist-tracks-search"); input.focus?.(); input.setSelectionRange?.(input.value.length, input.value.length); }
}

// One queue across albums, in the order shown, starting at the clicked track.
function playArtistTracks(startId = null, shuffle = false) {
  if (!live() || artistTracks.loading) return;
  if (typeof localPlaybackAllowed === "function" && !localPlaybackAllowed()) { toast("Use Devices to control the connected queue."); return; }
  const queue = visibleArtistTracks().map(({album, track}) => queueTracks(album, [track])[0]);
  if (!queue.length) return;
  cancelRandomPlay();
  player.epoch += 1;
  player.shuffle = shuffle;
  if (shuffle) for (let i = queue.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [queue[i], queue[j]] = [queue[j], queue[i]];
  }
  player.queue = queue;
  if (typeof gaplessAlbumQueue === "function") gaplessAlbumQueue(player.queue, false);
  player.index = startId === null ? 0 : Math.max(0, queue.findIndex(t => t.id === String(startId)));
  playCurrent();
}

document.addEventListener("click", event => {
  const tab = event.target.closest("[data-artist-tab]");
  if (tab) {
    artistTracks.tab = ["tracks", "featured"].includes(tab.dataset.artistTab) ? tab.dataset.artistTab : "albums";
    if (artistTracks.error) artistTracks.details = null;  // a failed load is tried again
    if (artistFeatured.error) artistFeatured.details = null;
    try { localStorage.setItem("tagcast-artist-tab", artistTracks.tab === "tracks" ? "tracks" : "albums"); } catch { /* private window */ }
    renderArtistTabs();
    return;
  }
  if (event.target.closest("[data-artist-featured-load]")) { loadArtistFeatured(); return; }
  if (event.target.closest("[data-artist-featured-all]")) { artistFeatured.showAll = true; renderArtistFeatured(); return; }
  const play = event.target.closest("[data-artist-track-play]");
  if (play) { playArtistTracks(play.dataset.artistTrackPlay); return; }
  if (event.target.closest("[data-artist-tracks-play]")) { playArtistTracks(); return; }
  if (event.target.closest("[data-artist-tracks-shuffle]")) { playArtistTracks(null, true); return; }
});

document.addEventListener("input", event => {
  if (event.target.id !== "artist-tracks-search") return;
  artistTracks.query = event.target.value;
  renderArtistTracks();
});

document.addEventListener("change", event => {
  if (event.target.id !== "artist-tracks-sort") return;
  artistTracks.sort = event.target.value in artistTrackSorts ? event.target.value : "album";
  renderArtistTracks();
});

// fork v142: a track artist who is also an album artist opens the one artist profile; others keep the Track artists page.
function openTrackArtist(key, name) {
  if (name && state.albums.some(a => albumHasArtist(a, name))) { setArtist(name); window.scrollTo?.({top: 0}); return; }
  showBrowse("track-artists", key, name ? {label: name} : undefined);
}
