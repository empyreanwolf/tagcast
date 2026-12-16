"use strict";

// "Missing" on the Downloads page (fork v16+): New releases of the artists you follow,
// albums in your library that are only partly there, and the wishlist of things no source had.
// "Get the missing" sends each artist's albums through Galaxy → Bandcamp → Soulseek.
const missingView = {complete: null, completeQuery: "", completeOpen: new Map(), wishlist: null, wishKind: "album", search: {q: "", data: null, busy: false}, settingsOpen: false, sub: "wishlist", releases: null, picked: new Set(), jobs: [], timer: null, jobTimer: null, links: null, linksAt: 0, linkTimer: null, pendingLinks: ""};
const missingSubs = [["releases", "New releases"], ["complete", "Complete my albums"], ["wishlist", "Wishlist"]];

function missingHtml() {
  const view = missingView;
  return `<div class="missing-search" id="missing-search-box"><div class="search"><span aria-hidden="true">⌕</span>
      <input id="missing-search" maxlength="20000" placeholder="Search what you have, or paste links to download: YouTube, Spotify, SoundCloud, Audiomack, Bandcamp, any page" aria-label="Search your library, download history and Music folder" value="${escapeHtml(view.search.q)}" autocomplete="off">
      ${view.search.q ? '<button type="button" class="text-action" data-missing-search-clear aria-label="Clear the search">✕</button>' : ""}</div>
      <div id="missing-search-results" class="missing-search-results">${missingSearchHtml()}</div>
      <div id="missing-links" class="missing-links">${missingLinksHtml()}</div></div>
    <div class="missing-subs" role="tablist" aria-label="Missing music">${missingSubs.map(([key, label]) =>
      `<button type="button" role="tab" aria-selected="${view.sub === key}" data-missing-sub="${key}">${label}${key === "releases" && view.releases?.unseen ? ` <b class="dl-count">${view.releases.unseen}</b>` : ""}</button>`).join("")}</div>
    ${missingJobsHtml()}
    <div id="missing-body">${missingBodyHtml()}</div>`;
}

// fork v157: one line per pasted link, so you know whether it arrived before you remove its wish.
const missingLinkStates = {reading: ["new", "Reading"], downloading: ["new", "Downloading"], done: ["have", "Downloaded"],
  decide: ["partly", "Needs your decision"], failed: ["failed", "Failed"], skipped: ["downloaded", "Skipped"], note: ["downloaded", "Done"]};

function missingLinksHtml() {
  // Coming back to the tab: a decision made elsewhere has to show, so a stale list is read again.
  if (Date.now() - missingView.linksAt > 3000) missingLinksLoad();
  const phone = (missingView.phone || []).map(p => `<li><span class="dl-badge partly">From your phone</span>
      <div><b>${escapeHtml(p.artist)}</b> <span class="muted">· pick the albums to download</span></div>
      <button type="button" class="button small wish-remove-one" data-missing-phone-open="${escapeHtml(p.artist)}" data-missing-phone-id="${escapeHtml(p.id)}">Open discography</button></li>`).join("");
  const phoneHtml = phone ? `<h4>Artists you queued on your phone</h4><ul class="dl-list dl-nofold missing-search-list">${phone}</ul>` : "";
  if (!missingView.links?.length) return phoneHtml;
  const rows = missingView.links.map(l => {
    const [badge, label] = missingLinkStates[l.state] || missingLinkStates.note;
    const count = l.total > 1 || (l.total && l.state === "downloading") ? `${l.done} of ${l.total}` : "";
    const via = l.total && l.source ? `via ${downloadsSourceLabels[l.source] || l.source}` : "";
    // fork v158: when no source has a Spotify song, spodown is the last resort - you pass its bot check yourself.
    const spodown = l.state === "failed" && l.url.includes("open.spotify.com/")
      ? `<a class="button small wish-remove-one" href="https://spodown.com/en/" target="_blank" rel="noopener" data-missing-spodown="${escapeHtml(l.url)}" title="Copies the Spotify link, then opens spodown.com: paste it there">Open in spodown</a>` : "";
    const detail = [count, via, l.failed && l.state !== "failed" ? `${l.failed} failed` : "", ["failed", "note"].includes(l.state) ? l.note : ""].filter(Boolean).join(" · ");
    return `<li><span class="dl-badge ${badge}">${label}</span>
      <div>${l.title ? `<b>${escapeHtml(l.title)}</b> ` : ""}<span class="muted">${escapeHtml(detail)}${detail ? " · " : ""}${escapeHtml(l.url)}</span></div>
      ${spodown}${(l.wishes || []).map(w => `<button type="button" class="button small wish-remove-one" data-missing-link-remove="${escapeHtml(w.id)}" title="Remove “${escapeHtml(w.title)} · ${escapeHtml(w.artist)}” from the wishlist">Remove from Missing</button>`).join("")}</li>`;
  }).join("");
  return `${phoneHtml}<h4>Your pasted links <button type="button" class="text-action" data-missing-links-clear>Clear</button></h4>
    <ul class="dl-list dl-nofold missing-search-list">${rows}</ul>`;
}

async function missingLinksLoad() {
  clearTimeout(missingView.linkTimer);
  if (missingView.linksLoading) return;
  missingView.linksLoading = true;
  try { missingView.links = (await api("/api/links/status"))?.lines || []; } catch { missingView.links = missingView.links || []; }
  try { missingView.phone = (await api("/api/phone/status"))?.pending_artists || []; } catch { missingView.phone = missingView.phone || []; }
  missingView.linksLoading = false;
  missingView.linksAt = Date.now();
  if ($("#missing-links")) $("#missing-links").innerHTML = missingLinksHtml();
  const busy = missingView.links.some(l => l.state === "reading" || l.state === "downloading");
  if (busy && state.screen === "downloads" && downloadsView.tab === "missing") missingView.linkTimer = setTimeout(missingLinksLoad, 2000);
}

function missingBodyHtml() {
  const body = {releases: releasesHtml, complete: completeHtml, wishlist: wishlistHtml};
  return (body[missingView.sub] || (() => ""))();
}

function missingRefresh() {
  if (downloadsView.tab === "missing" && $("#missing-body")) $("#missing-body").innerHTML = missingBodyHtml();
}

// fork v110: the search box that stays at the top while you scroll: what you already have (iBroadcast, download history,
// Music folder) and which wishes match, each wish with a one-click remove.
function missingSearchHtml() {
  const q = missingView.search.q.trim(), d = missingView.search.data;
  if (q.length < 2) return "";
  if (!d) return '<p class="muted" role="status">Searching…</p>';
  if (d.error) return `<p class="error-text">${escapeHtml(d.error)}</p>`;
  const wish = ws => (ws || []).map(w => `<button type="button" class="button small wish-remove-one" data-missing-search-remove="${escapeHtml(w.id)}" title="Remove this from the wishlist">On wishlist${w.release ? ` (${escapeHtml(missingReleaseLabels[w.release] || w.release)})` : ""} · Remove</button>`).join(" ");
  const section = (title, key, rows, line) => rows.length ? `<h4>${title} <span class="muted">${rows.length}${d.counts && d.counts[key] > rows.length ? ` of ${d.counts[key]}` : ""}</span></h4>
    <ul class="dl-list dl-nofold missing-search-list">${rows.map(r => `<li>${line(r)}</li>`).join("")}</ul>` : "";
  const wished = d.wished || [];
  const body = [
    wished.length ? `<h4>On your wishlist <span class="muted">${wished.length}</span></h4><ul class="dl-list dl-nofold missing-search-list">${wished.map(w => `<li><span class="dl-badge new">${escapeHtml(wishlistReleaseLabel(w))}</span>
      <div><b>${escapeHtml(w.title)}</b> <span class="muted">· ${escapeHtml(w.artist)}${w.owned ? " · flagged as in your library" : ""}</span></div>
      <button type="button" class="button small wish-remove-one" data-missing-search-remove="${escapeHtml(w.id)}">Remove</button></li>`).join("")}</ul>` : "",
    section("Songs in your library", "songs", d.songs, r => `<span class="dl-badge have">Song</span><div><b>${escapeHtml(r.title)}</b> <span class="muted">· ${escapeHtml(r.artist)} · <i>${escapeHtml(r.album)}</i></span> ${wish(r.wishes)}</div>`),
    section("Albums in your library", "albums", d.albums, r => `<span class="dl-badge have">Album</span><div><b>${escapeHtml(r.title)}</b> <span class="muted">· ${escapeHtml(r.artist)} · ${r.tracks} ${r.tracks === 1 ? "song" : "songs"}</span> ${wish(r.wishes)}</div>`),
    section("History: downloaded", "history", d.history, r => `<span class="dl-badge downloaded">Downloaded</span><div><b>${escapeHtml(r.title)}</b> <span class="muted">· ${escapeHtml(r.artist)}${r.album ? ` · <i>${escapeHtml(r.album)}</i>` : ""}${r.pc ? ` · ${escapeHtml(r.pc)}` : ""}</span> ${wish(r.wishes)}</div>`),
    section("Files in your Music folder", "files", d.files, r => `<span class="dl-badge folder">File</span><div class="muted">${escapeHtml(r)}</div>`),
  ].join("");
  return body || `<p class="muted" role="status">Nothing matches “${escapeHtml(q)}” in your library, history or Music folder.</p>`;
}

// fork v120: links pasted or typed into the search box download at once, each through its own source.
const missingLinkRe = /https?:\/\//i;

async function missingPasteLinks(text) {
  const box = $("#missing-search");
  if (box) box.value = "";
  missingView.search.q = ""; missingView.search.data = null;
  if ($("#missing-search-results")) $("#missing-search-results").innerHTML = '<p class="muted" role="status">Sending the links…</p>';
  try {
    await api("/api/links/any", {lines: text});
    if ($("#missing-search-results")) $("#missing-search-results").innerHTML = "";
    await missingLinksLoad();
  } catch (error) {
    if ($("#missing-search-results")) $("#missing-search-results").innerHTML = `<p class="error-text">${escapeHtml(error.message)}</p>`;
  }
}

// fork v168: music links go at once; any other page (Facebook, a blog) asks first, with one button, so a wrong
// clipboard never starts a search you didn't see.
const missingMusicHostRe = /^(?:[\w-]+\.)*(?:youtube\.com|youtu\.be|spotify\.com|spotify\.link|soundcloud\.com|audiomack\.com|bandcamp\.com|tidal\.com|deezer\.com|deezer\.page\.link|link\.deezer\.com|qobuz\.com|song\.link|album\.link|odesli\.co|music\.apple\.com|itunes\.apple\.com|music\.amazon\.[a-z.]+)$/i;

function missingOtherLinks(text) {
  return (String(text).match(/https?:\/\/[^\s<>"]+/gi) || []).filter(url => {
    try { return !missingMusicHostRe.test(new URL(url).hostname); } catch { return true; }
  });
}

function missingSendLinks(text) {
  const others = missingOtherLinks(text);
  if (!others.length) { missingPasteLinks(text); return; }
  missingView.pendingLinks = text;
  const box = $("#missing-search");
  if (box) box.value = "";
  const shown = others.slice(0, 3).map(u => `<code>${escapeHtml(u.length > 90 ? u.slice(0, 90) + "…" : u)}</code>`).join("<br>");
  if ($("#missing-search-results")) $("#missing-search-results").innerHTML = `<div class="warn-box" role="status">
    <p>${others.length === 1 ? "This isn't a music link" : `${others.length} of these aren't music links`}:<br>${shown}${others.length > 3 ? "<br>…" : ""}</p>
    <p class="muted">Tagcast can read the page for song and album names and look for them.</p>
    <button type="button" class="button small primary" data-missing-read-page>Read ${others.length === 1 ? "this page" : "these pages"}</button>
    <button type="button" class="button small" data-missing-read-cancel>Cancel</button></div>`;
}

document.addEventListener("click", event => {
  if (event.target.closest("[data-missing-read-page]") && missingView.pendingLinks) {
    const text = missingView.pendingLinks; missingView.pendingLinks = "";
    missingPasteLinks(text);
  } else if (event.target.closest("[data-missing-read-cancel]")) {
    missingView.pendingLinks = "";
    if ($("#missing-search-results")) $("#missing-search-results").innerHTML = '<p class="muted" role="status">Nothing was sent.</p>';
  }
});

document.addEventListener("paste", event => {
  if (event.target.id !== "missing-search") return;
  const text = event.clipboardData?.getData("text") || "";
  if (!missingLinkRe.test(text)) return;
  event.preventDefault();   // a one-line box would glue the lines together; the clipboard keeps them apart
  missingSendLinks(text);
});

document.addEventListener("keydown", event => {
  if (event.target.id === "missing-search" && event.key === "Enter" && missingLinkRe.test(event.target.value)) {
    event.preventDefault();
    missingSendLinks(event.target.value);
  }
});

async function missingSearchRun() {
  const s = missingView.search, q = s.q.trim();
  if (missingLinkRe.test(q)) { if ($("#missing-search-results")) $("#missing-search-results").innerHTML = '<p class="muted">Press Enter to download these links.</p>'; return; }
  if (q.length < 2) { s.data = null; if ($("#missing-search-results")) $("#missing-search-results").innerHTML = ""; return; }
  s.data = null;
  if ($("#missing-search-results")) $("#missing-search-results").innerHTML = missingSearchHtml();
  try { s.data = await api(`/api/wishlist/search?q=${encodeURIComponent(q)}`); } catch (error) { s.data = {error: error.message}; }
  if (s.q.trim() === q && $("#missing-search-results")) $("#missing-search-results").innerHTML = missingSearchHtml();
}

const missingReleaseLabels = {album: "Album", ep: "EP", single: "Single", song: "Song"};

// fork v110: a wish says what it is: Album, EP, Single or Song ("Release" while the type is not known yet).
function wishlistReleaseLabel(i) {
  return missingReleaseLabels[i.release] || (i.kind === "song" ? "Song" : "Release");
}

// v72: copy a row's title, artist, album or all three ("Artist - Title (Album)") with one click.
function missingCopyHtml(title, artist, album = "") {
  const t = String(title || ""), a = String(artist || ""), b = String(album || "");
  const all = `${a ? `${a} - ` : ""}${t}${b && b !== t ? ` (${b})` : ""}`;
  const button = (label, value, what) => value ? `<button type="button" class="text-action" data-dl-copy="${escapeHtml(value)}" title="Copy the ${what}" aria-label="Copy the ${what}: ${escapeHtml(value)}">${label}</button>` : "";
  // v105: a direct web search, opened in your own browser, instead of having to copy-then-paste.
  const search = all ? `<a class="text-action" href="https://www.google.com/search?q=${encodeURIComponent(all)}" target="_blank" rel="noopener" title="Search the web for this" aria-label="Search the web for ${escapeHtml(all)}">⌕ Search</a>` : "";
  return `<span class="missing-copy" aria-label="Copy">⧉ ${[button("Title", t, "title"), button("Artist", a, "artist"), button("Album", b, "album"), button("All", all, "artist, title and album")].filter(Boolean).join(" · ")}${search ? ` · ${search}` : ""}</span>`;
}

function missingDate(seconds) {
  return seconds ? new Date(seconds * 1000).toLocaleString("en-GB", {day: "numeric", month: "short", hour: "2-digit", minute: "2-digit"}) : "never";
}

// -- new releases ----------------------------------------------------------------------------

async function releasesLoad() {
  try {
    missingView.releases = await api("/api/releases");
    if (missingView.releases.unseen && downloadsView.tab === "missing" && missingView.sub === "releases") api("/api/releases/seen", {}).catch(() => {});
  } catch (error) { missingView.releases = {error: error.message}; }
  missingRefresh();
  clearTimeout(missingView.timer);
  if (missingView.releases?.progress && state.screen === "downloads" && downloadsView.tab === "missing") missingView.timer = setTimeout(releasesLoad, 1500);
}

function releasesHtml() {
  const r = missingView.releases;
  if (!r) { releasesLoad(); return '<p class="muted">Loading…</p>'; }
  if (r.error) return `<p class="error-text">${escapeHtml(r.error)}</p>`;
  const picked = r.results.filter(x => missingView.picked.has(x.id)).length;
  const p = r.progress;
  return `<div class="dl-actions">
      <button type="button" class="button primary" data-releases="check" ${p ? "disabled" : ""}>Check now</button>
      <span class="muted" role="status">${p ? `Checking ${p.done} of ${p.total}${p.artist ? `: ${escapeHtml(p.artist)}` : ""}…`
        : `Last check: ${missingDate(r.last_check)}${r.next_check ? ` · next: ${missingDate(r.next_check)} (while Tagcast is open)` : ""}`}</span></div>
    <details class="dl-card releases-settings" ${missingView.settingsOpen ? "open" : ""}><summary>Which artists (${r.artists.length} picked${r.auto ? ` + every artist with 3+ albums in ${(r.genres || []).length ? (r.genres || []).join(", ") : "your library"}` : ""}) · every ${r.every_days} days</summary>
      <label class="checkline"><input type="checkbox" data-releases-auto ${r.auto ? "checked" : ""}> Also check every album artist with 3 or more albums in the genres below</label>
      <fieldset class="releases-genres"><legend>Genres to check (hip-hop by default)</legend>
        ${(r.available_genres || r.genres || []).map(g => `<label class="checkline"><input type="checkbox" data-releases-genre="${escapeHtml(g)}" ${(r.genres || []).includes(g) ? "checked" : ""}> ${escapeHtml(g)}</label>`).join("")}
        ${(r.genres || []).length ? "" : '<p class="muted">No genre ticked: every genre counts.</p>'}</fieldset>
      <label>Check every <input id="releases-days" type="number" min="1" max="30" value="${r.every_days}" class="releases-days"> days</label>
      <div class="dl-actions"><input id="releases-add" class="dl-path" maxlength="200" placeholder="Add an artist to follow" aria-label="Artist to follow">
        <button type="button" class="button" data-releases="add">Follow</button></div>
      <div class="releases-artists">${r.artists.map(a => `<span class="pill">${escapeHtml(a)} <button type="button" class="text-action" data-releases-remove="${escapeHtml(a)}" aria-label="Stop following ${escapeHtml(a)}">✕</button></span>`).join(" ") || '<span class="muted">No artists picked.</span>'}</div></details>
    ${r.results.length ? `<div class="dl-actions">
        <label><input type="checkbox" data-releases-all ${r.results.every(x => missingView.picked.has(x.id)) ? "checked" : ""}> Select all (${r.results.length})</label>
        <button type="button" class="button primary" data-releases="get" ${picked ? "" : "disabled"}>⬇ Get the missing (${picked})</button>
        <button type="button" class="button" data-releases="dismiss" ${picked ? "" : "disabled"}>Hide selected</button>
        <span class="muted">Order: YouTube → Galaxy → Bandcamp → Soulseek.</span></div>
      <ul class="discography-list">${r.results.map(x => `<li>
        <input type="checkbox" data-releases-pick="${x.id}" aria-label="Select ${escapeHtml(x.title)}" ${missingView.picked.has(x.id) ? "checked" : ""}>
        ${bandcampThumb(x.cover, "galaxy-album-art")}
        <div><b>${escapeHtml(x.title)}</b> <span class="muted">· ${escapeHtml(x.artist)}</span>
          <div class="muted">${escapeHtml([x.date, ({album: "Album", ep: "EP", single: "Single", compile: "Compilation"})[x.type], x.tracks ? `${x.tracks} tracks` : ""].filter(Boolean).join(" · "))}</div>
          ${missingCopyHtml(x.title, x.artist, x.title)}</div>
        <div>${discographyBadge(x.status)}</div></li>`).join("")}</ul>`
      : `<p class="muted">${r.last_check ? "Nothing new that you don't have yet." : "Not checked yet. Check now, or wait for the weekly check."}</p>`}`;
}

// -- complete my albums -------------------------------------------------------------------------

async function completeLoad() {
  try { missingView.complete = await api("/api/complete"); } catch (error) { missingView.complete = {error: error.message}; }
  missingRefresh();
  clearTimeout(missingView.timer);
  if (missingView.complete?.progress && state.screen === "downloads" && downloadsView.tab === "missing") missingView.timer = setTimeout(completeLoad, 2000);
}

function completeRows() {
  const q = missingView.completeQuery.trim().toLowerCase(), c = missingView.complete;
  return (c?.albums || []).filter(a => !q || `${a.artist} ${a.title}`.toLowerCase().includes(q));
}

function completeHtml() {
  const c = missingView.complete;
  if (!c) { completeLoad(); return '<p class="muted">Loading…</p>'; }
  if (c.error) return `<p class="error-text">${escapeHtml(c.error)}</p>`;
  const p = c.progress, rows = completeRows(), picked = rows.filter(a => missingView.picked.has(a.key)).length;
  const head = `<p class="muted">Albums in your library that are only partly there: gaps in the track numbers, or fewer songs than Deezer lists. Discs of one set count together.</p>
    <div class="dl-actions"><button type="button" class="button primary" data-complete="scan" ${p ? "disabled" : ""}>${c.scanned ? "Scan again" : "Scan my library"}</button>
      <span class="muted" role="status">${p ? `Checking ${p.done} of ${p.total}: ${escapeHtml(p.title || "")}…` : c.scanned ? `Last scan: ${missingDate(c.scanned)} · ${c.total.toLocaleString("en")} albums checked` : "Not scanned yet. It asks Deezer about each album (about 7 per second)."}</span></div>`;
  if (!c.albums.length) return head + (c.scanned ? '<p class="muted">Every album looks complete.</p>' : "");
  return `${head}
    <div class="dl-actions"><div class="search"><span aria-hidden="true">⌕</span><input id="complete-search" maxlength="200" placeholder="Filter artists or albums" aria-label="Filter the report" value="${escapeHtml(missingView.completeQuery)}"></div>
      <label><input type="checkbox" data-complete-all ${rows.length && rows.every(a => missingView.picked.has(a.key)) ? "checked" : ""}> Select all (${rows.length})</label>
      <button type="button" class="button primary" data-complete="get" ${picked ? "" : "disabled"}>⬇ Get the missing (${picked})</button>
      <span class="muted">Order: YouTube → Galaxy → Bandcamp (whole albums from Soulseek would bring back what you have).</span></div>
    <ul class="discography-list">${rows.map(a => {
      const open = missingView.completeOpen.get(a.key);
      const holes = Object.entries(a.gaps || {}).map(([disc, n]) => `${Object.keys(a.gaps).length > 1 ? `disc ${disc}: ` : ""}#${n.join(", #")}`).join("; ");
      return `<li><input type="checkbox" data-complete-pick="${escapeHtml(a.key)}" aria-label="Select ${escapeHtml(a.title)}" ${missingView.picked.has(a.key) ? "checked" : ""}>
        ${bandcampThumb(a.cover, "galaxy-album-art")}
        <div><b>${escapeHtml(a.title)}</b> <span class="muted">· ${escapeHtml(a.artist)}</span>
          <div class="muted">You have ${a.have} of ${a.expected} (${escapeHtml(a.basis)})${holes ? ` · missing numbers ${escapeHtml(holes)}` : ""}</div>
          <button type="button" class="text-action" data-complete-open="${escapeHtml(a.key)}" aria-expanded="${Boolean(open)}">${open ? "Hide songs" : "Which songs?"}</button>
          ${missingCopyHtml(a.title, a.artist, a.title)}
          ${open === "loading" ? '<div class="muted">Asking Deezer…</div>' : open?.error ? `<div class="error-text">${escapeHtml(open.error)}</div>`
            : open ? `${open.note ? `<div class="muted">${escapeHtml(open.note)}</div>` : ""}<ol class="complete-tracks">${open.tracks.map(t => `<li class="${t.have ? "have" : "missing"}">${escapeHtml(t.title)} ${t.have ? '<span class="muted">✓</span>' : '<span class="dl-badge new">Missing</span>'} ${t.have ? "" : missingCopyHtml(t.title, a.artist, a.title)}</li>`).join("")}</ol>` : ""}</div>
        <div>${discographyBadge("partly")}</div></li>`;
    }).join("")}</ul>`;
}

// -- wishlist ---------------------------------------------------------------------------------

async function wishlistLoad() {
  try { missingView.wishlist = await api("/api/wishlist"); } catch (error) { missingView.wishlist = {error: error.message}; }
  missingRefresh();
  clearTimeout(missingView.timer);
  if (missingView.wishlist?.progress && state.screen === "downloads" && downloadsView.tab === "missing") missingView.timer = setTimeout(wishlistLoad, 1500);
  else if (missingView.wishlist && !missingView.wishlist.progress && missingView.wishlistWasRunning) { missingView.wishlistWasRunning = false; loadDownloads(); }
  if (missingView.wishlist?.progress) missingView.wishlistWasRunning = true;
}

// Fork v91: "Search as..." tries one wish under another artist / title right now (an alias, a different credit).
function wishlistSearchAsHtml(i) {
  const busy = missingView.wishlist?.progress ? "disabled" : "";
  const open = missingView.searchAs === i.id;
  return `<div class="dl-actions wish-searchas">
    ${i.suggest ? `<button type="button" class="button primary" data-wishlist="suggest" data-wish-id="${escapeHtml(i.id)}" data-wish-artist="${escapeHtml(i.suggest)}" data-wish-title="${escapeHtml(i.search_title || i.title)}" ${busy}>Search as “${escapeHtml(i.suggest)}”</button>` : ""}
    <button type="button" class="button" data-wishlist="searchas-open" data-wish-id="${escapeHtml(i.id)}">Search as…</button>
    ${open ? `<input id="wish-sa-artist" class="dl-path" maxlength="200" value="${escapeHtml(i.search_artist || i.suggest || i.artist)}" aria-label="Search as artist">
      <input id="wish-sa-title" class="dl-path" maxlength="200" value="${escapeHtml(i.search_title || i.title)}" aria-label="Search as title">
      <button type="button" class="button primary" data-wishlist="searchas" data-wish-id="${escapeHtml(i.id)}" ${busy}>Search now</button>` : ""}</div>`;
}

// Fork v95: wishes the library check found. Sure matches start ticked, maybes do not; nothing leaves without a click.
function wishlistOwnTicked(i) {
  const own = missingView.ownTicked || (missingView.ownTicked = new Map());
  return own.has(i.id) ? own.get(i.id) : !!i.owned?.sure;
}

function wishlistOwnedHtml(w) {
  const rows = (w.items || []).filter(i => i.owned);
  const checked = w.checked ? `<p class="muted" role="status">Checked ${w.checked.total} ${w.checked.total === 1 ? "wish" : "wishes"} against your library: ${w.checked.found ? `${w.checked.found} found.` : "none found."}${w.checked.decide ? ` ${w.checked.decide} you have as a song moved to Needs your decision.` : ""}</p>` : "";
  if (!rows.length) return checked;
  const ticked = rows.filter(wishlistOwnTicked).length;
  return `${checked}<div class="wishlist-owned"><h3>Found in your library (${rows.length})</h3>
    <ul class="dl-list">${rows.map(i => {
      const have = (i.owned.you_have || []).map(h => `${escapeHtml(h.title || "")} · ${escapeHtml(h.artist || "")}${h.album ? ` · ${escapeHtml(h.album)}` : ""}${h.tracks ? ` (${h.tracks} songs)` : ""}${h.downloaded ? " · downloaded, not uploaded yet" : ""}`).join("; ");
      return `<li><input type="checkbox" data-wishlist-own="${escapeHtml(i.id)}" aria-label="Remove ${escapeHtml(i.title)}" ${wishlistOwnTicked(i) ? "checked" : ""}>
        <span class="dl-badge ${i.owned.sure ? "have" : "partly"}">${i.owned.sure ? "Sure" : "Maybe"}</span> <span class="dl-badge new">${escapeHtml(wishlistReleaseLabel(i))}</span>
        <div><b>${escapeHtml(i.title)}</b> <span class="muted">· ${escapeHtml(i.artist)}${i.owned.all_songs ? " · you have every song of it" : ""}</span>
          <div class="muted">You have: ${have}</div></div></li>`;
    }).join("")}</ul>
    <div class="dl-actions"><button type="button" class="button primary" data-wishlist="own-remove" ${ticked ? "" : "disabled"}>Remove ticked (${ticked})</button>
      <button type="button" class="button" data-wishlist="own-keep" ${rows.length > ticked ? "" : "disabled"} title="Keep the unticked ones on the wishlist; the check leaves them alone">Not the same, keep (${rows.length - ticked})</button></div></div>`;
}

function wishlistHtml() {
  const w = missingView.wishlist;
  if (!w) { wishlistLoad(); return '<p class="muted">Loading…</p>'; }
  if (w.error) return `<p class="error-text">${escapeHtml(w.error)}</p>`;
  const picked = w.items.filter(i => missingView.picked.has(i.id)).length, p = w.progress;
  return `<p class="muted">Albums and songs that Bandcamp, Galaxy and Soulseek didn't have. Tagcast tries them again every
      <input id="wishlist-days" type="number" min="1" max="30" value="${w.every_days}" class="releases-days" aria-label="Days between tries"> days while it is open.</p>
    <div class="dl-actions"><input id="wishlist-line" class="dl-path" maxlength="300" placeholder="${missingView.wishKind !== "song" ? "Artist - Album" : "Artist - Title"}" aria-label="Add a wish">
      <select id="wishlist-kind" aria-label="Album, EP, single or song">${[["album", "Album"], ["ep", "EP"], ["single", "Single"], ["song", "Song"]].map(([v, l]) => `<option value="${v}" ${missingView.wishKind === v ? "selected" : ""}>${l}</option>`).join("")}</select>
      <button type="button" class="button" data-wishlist="add">Add to wishlist</button></div>
    ${p ? `<p class="muted" role="status">Trying ${p.done + 1 > p.total ? p.total : p.done + 1} of ${p.total}: ${escapeHtml(p.title || "")}…</p>` : ""}
    ${w.items.length ? `<div class="dl-actions">
        <label><input type="checkbox" data-wishlist-all ${w.items.every(i => missingView.picked.has(i.id)) ? "checked" : ""}> Select all (${w.items.length})</label>
        <button type="button" class="button primary" data-wishlist="retry" ${picked && !p ? "" : "disabled"}>Try selected now (${picked})</button>
        <button type="button" class="button" data-wishlist="remove" ${picked ? "" : "disabled"}>Remove</button>
        <button type="button" class="button" data-wishlist="check-library" ${p ? "disabled" : ""} title="Compare the wishlist with your iBroadcast library">Check my library</button></div>
      ${wishlistOwnedHtml(w)}
      <ul class="dl-list">${w.items.map(i => `<li><input type="checkbox" data-wishlist-pick="${i.id}" aria-label="Select ${escapeHtml(i.title)}" ${missingView.picked.has(i.id) ? "checked" : ""}>
        <span class="dl-badge new">${escapeHtml(wishlistReleaseLabel(i))}</span>${i.owned ? ' <span class="dl-badge have">In your library?</span>' : ""}${i.partial ? ` <span class="dl-badge partly">Have ${i.partial.have.length} of ${i.partial.total}</span>` : ""}
        <div><b>${escapeHtml(i.title)}</b> <span class="muted">· ${escapeHtml(i.artist)}${i.featured ? ` · featured: ${escapeHtml(i.featured)}` : ""}${i.album ? ` · ${escapeHtml(i.album)}` : ""}</span>
          <div class="muted">${i.tries} ${i.tries === 1 ? "try" : "tries"} · ${escapeHtml(i.note || "")} · next try ${missingDate(i.next_try)}</div>
          ${i.partial ? `<div class="muted">You have: ${i.partial.have.map(h => escapeHtml(h.title) + (h.album ? ` (<i>${escapeHtml(h.album)}</i>)` : "")).join("; ")} · Missing: ${i.partial.missing.map(escapeHtml).join("; ") || "nothing"}</div>
            ${i.partial.missing.length ? `<div class="dl-actions"><button type="button" class="button primary" data-wishlist="split" data-wish-id="${escapeHtml(i.id)}" ${p ? "disabled" : ""}>Keep only the missing songs (${i.partial.missing.length})</button></div>` : ""}` : ""}
          ${wishlistSearchAsHtml(i)}
          ${missingCopyHtml(i.title, i.artist, i.kind === "album" ? i.title : i.album)}</div>
        <button type="button" class="button wish-remove-one" data-wishlist="remove-one" data-wish-id="${escapeHtml(i.id)}" ${p ? "disabled" : ""} aria-label="Remove ${escapeHtml(i.title)} from the wishlist">Remove</button></li>`).join("")}</ul>`
      : '<p class="muted">Your wishlist is empty.</p>'}
    ${w.found.length ? `<h3>Found lately</h3><ul class="dl-list">${w.found.slice(0, 20).map(f => `<li><span class="dl-badge have">${escapeHtml(f.source)}</span>
      <div><b>${escapeHtml(f.title)}</b> <span class="muted">· ${escapeHtml(f.artist)} · ${escapeHtml(f.note || "")} · ${missingDate(f.when)}</span> ${missingCopyHtml(f.title, f.artist)}</div></li>`).join("")}</ul>` : ""}`;
}

// -- get the missing, grouped by artist ----------------------------------------------------

async function missingGet(groups) {
  for (const [name, albums] of groups) {
    const job = await api("/api/discography/get", {name, albums, songs: []});
    missingView.jobs.push(job);
  }
  missingJobsRefresh();
  clearTimeout(missingView.jobTimer);
  const poll = async () => {
    const running = missingView.jobs.filter(j => j.state !== "done");
    for (const job of running) {
      try { Object.assign(job, await api(`/api/discography/get-status?id=${encodeURIComponent(job.id)}`)); } catch { job.state = "done"; }
    }
    missingJobsRefresh();
    if (missingView.jobs.some(j => j.state !== "done")) missingView.jobTimer = setTimeout(poll, 1500);
    else {
      if (missingView.jobs.some(j => j.log.some(e => !e.source))) artistCleanupAlarm();
      loadDownloads();
      if (missingView.sub === "releases") releasesLoad(); else if (missingView.sub === "wishlist") wishlistLoad(); else completeLoad();
    }
  };
  missingView.jobTimer = setTimeout(poll, 1000);
}

function missingJobsHtml() {
  // v104: no panel here any more - "Get the missing" still runs, still polls, still sounds the
  // alarm on a failure and refreshes the page when done (see missingGet() above); it just no
  // longer shows its own progress log or an "Open the queue" link on the Missing page itself.
  return '<div id="missing-jobs"></div>';
}

function missingJobsRefresh() {
  if (downloadsView.tab === "missing" && $("#missing-jobs")) $("#missing-jobs").outerHTML = missingJobsHtml();
}

function missingGroups(rows) {
  const groups = new Map();
  for (const x of rows) {
    if (!groups.has(x.artist)) groups.set(x.artist, []);
    groups.get(x.artist).push({title: x.title, status: x.status, deezer_id: x.deezer_id || null, tracks: x.tracks || null});
  }
  return [...groups];
}

// -- events ------------------------------------------------------------------------------------

document.addEventListener("click", event => {
  const target = event.target;
  if (!target.closest?.("#downloads-page") || downloadsView.tab !== "missing") return;
  const view = missingView;
  const sub = target.closest("[data-missing-sub]");
  if (sub) { view.sub = sub.dataset.missingSub; view.picked.clear(); renderDownloads(); return; }
  if (target.closest('[data-missing="close-jobs"]')) { view.jobs = []; missingJobsRefresh(); return; }
  const remove = target.closest("[data-releases-remove]");
  if (remove) { downloadsRun(async () => { view.releases = await api("/api/releases/settings", {remove: remove.dataset.releasesRemove}); missingRefresh(); }); return; }
  const comp = target.closest("[data-complete]");
  if (comp) {
    const action = comp.dataset.complete;
    if (action === "scan") downloadsRun(async () => { view.complete = await api("/api/complete/scan", {}); missingRefresh(); completeLoad(); });
    else if (action === "get") {
      const rows = completeRows().filter(a => view.picked.has(a.key)).map(a => ({...a, status: "partly", tracks: a.expected}));
      downloadsRun(() => missingGet(missingGroups(rows)));
    }
    return;
  }
  const openSongs = target.closest("[data-complete-open]");
  if (openSongs) {
    const key = openSongs.dataset.completeOpen;
    if (view.completeOpen.has(key)) { view.completeOpen.delete(key); missingRefresh(); return; }
    view.completeOpen.set(key, "loading"); missingRefresh();
    api("/api/complete/tracks", {key}).then(r => view.completeOpen.set(key, r)).catch(e => view.completeOpen.set(key, {error: e.message})).finally(missingRefresh);
    return;
  }
  const wish = target.closest("[data-wishlist]");
  if (wish) {
    const action = wish.dataset.wishlist;
    if (action === "add") {
      const line = $("#wishlist-line").value.trim(), at = line.indexOf(" - ");
      if (at <= 0) { toast("Type Artist - Title."); return; }
      const kind = $("#wishlist-kind").value, artist = line.slice(0, at), title = line.slice(at + 3);
      downloadsRun(async () => { await api("/api/wishlist/add", {kind, artist, title}); await wishlistLoad(); });
    } else if (action === "retry") {
      downloadsRun(async () => { view.wishlist = await api("/api/wishlist/retry", {ids: [...view.picked]}); view.picked.clear(); missingRefresh(); wishlistLoad(); });
    } else if (action === "remove") {
      downloadsRun(async () => { view.wishlist = await api("/api/wishlist/remove", {ids: [...view.picked]}); view.picked.clear(); missingRefresh(); });
    } else if (action === "remove-one") {
      const id = wish.dataset.wishId;
      downloadsRun(async () => { view.wishlist = await api("/api/wishlist/remove", {ids: [id]}); view.picked.delete(id); missingRefresh(); });
    } else if (action === "check-library") {
      downloadsRun(async () => { view.wishlist = await api("/api/wishlist/check-library", {}); view.ownTicked = new Map(); missingRefresh(); });
    } else if (action === "own-remove" || action === "own-keep") {
      const rows = (view.wishlist?.items || []).filter(i => i.owned);
      const ids = rows.filter(i => wishlistOwnTicked(i) === (action === "own-remove")).map(i => i.id);
      if (!ids.length) return;
      downloadsRun(async () => { view.wishlist = await api(action === "own-remove" ? "/api/wishlist/remove" : "/api/wishlist/keep", {ids}); ids.forEach(id => { view.ownTicked?.delete(id); view.picked.delete(id); }); missingRefresh(); });
    } else if (action === "split") {
      const id = wish.dataset.wishId;
      downloadsRun(async () => { view.wishlist = await api("/api/wishlist/split", {ids: [id]}); view.picked.delete(id); missingRefresh(); });
    } else if (action === "searchas-open") {
      view.searchAs = view.searchAs === wish.dataset.wishId ? null : wish.dataset.wishId; missingRefresh();
    } else if (action === "suggest" || action === "searchas") {
      const id = wish.dataset.wishId;
      const artist = action === "suggest" ? wish.dataset.wishArtist : $("#wish-sa-artist")?.value.trim();
      const title = action === "suggest" ? wish.dataset.wishTitle : $("#wish-sa-title")?.value.trim();
      if (!artist || !title) { toast("Type an artist and a title."); return; }
      view.searchAs = null;
      downloadsRun(async () => { view.wishlist = await api("/api/wishlist/search-as", {id, artist, title}); missingRefresh(); wishlistLoad(); });
    }
    return;
  }
  const spodownLink = target.closest("[data-missing-spodown]");
  if (spodownLink) {  // the link itself opens the site
    navigator.clipboard?.writeText(spodownLink.dataset.missingSpodown).then(() => toast("Spotify link copied. Paste it into spodown."), () => {});
    return;
  }
  const linkRemove = target.closest("[data-missing-link-remove]");
  if (linkRemove) {
    const id = linkRemove.dataset.missingLinkRemove;
    downloadsRun(async () => { view.wishlist = await api("/api/wishlist/remove", {ids: [id]}); view.picked.delete(id); missingRefresh(); await missingLinksLoad(); });
    return;
  }
  const phoneOpen = target.closest("[data-missing-phone-open]");
  if (phoneOpen) {  // fork v162: an artist queued on the phone: open its discography, and take it off this list
    const name = phoneOpen.dataset.missingPhoneOpen, id = phoneOpen.dataset.missingPhoneId;
    downloadsRun(async () => { await api("/api/phone/done", {id}); showDiscography(name); });
    return;
  }
  if (target.closest("[data-missing-links-clear]")) {
    downloadsRun(async () => { await api("/api/links/clear", {}); await missingLinksLoad(); });
    return;
  }
  const searchRemove = target.closest("[data-missing-search-remove]");
  if (searchRemove) {
    const id = searchRemove.dataset.missingSearchRemove;
    downloadsRun(async () => { view.wishlist = await api("/api/wishlist/remove", {ids: [id]}); view.picked.delete(id); missingRefresh(); await missingSearchRun(); });
    return;
  }
  if (target.closest("[data-missing-search-clear]")) {
    view.search.q = ""; view.search.data = null;
    const box = $("#missing-search"); if (box) { box.value = ""; box.focus(); }
    $("#missing-search-results").innerHTML = "";
    target.closest("[data-missing-search-clear]").remove();
    return;
  }
  const button = target.closest("[data-releases]");
  if (!button) return;
  const action = button.dataset.releases, r = view.releases;
  if (action === "check") downloadsRun(async () => { view.releases = await api("/api/releases/check", {}); missingRefresh(); releasesLoad(); });
  else if (action === "add") {
    const name = $("#releases-add").value.trim();
    if (name) downloadsRun(async () => { view.releases = await api("/api/releases/settings", {add: name}); missingRefresh(); });
  } else if (action === "dismiss") {
    downloadsRun(async () => { view.releases = await api("/api/releases/dismiss", {ids: [...view.picked]}); view.picked.clear(); missingRefresh(); });
  } else if (action === "get") {
    downloadsRun(() => missingGet(missingGroups(r.results.filter(x => view.picked.has(x.id)))));
  }
});

document.addEventListener("change", event => {
  const target = event.target, view = missingView;
  if (!target.closest?.("#downloads-page") || downloadsView.tab !== "missing") return;
  if (target.matches("[data-releases-pick]")) { view.picked[target.checked ? "add" : "delete"](target.dataset.releasesPick); missingRefresh(); }
  else if (target.matches("[data-releases-all]")) { view.picked = new Set(target.checked ? view.releases.results.map(x => x.id) : []); missingRefresh(); }
  else if (target.matches("[data-releases-genre]")) {
    const genres = [...document.querySelectorAll("[data-releases-genre]")].filter(box => box.checked).map(box => box.dataset.releasesGenre);
    downloadsRun(async () => { view.releases = await api("/api/releases/settings", {genres}); missingRefresh(); });
  }
  else if (target.matches("[data-releases-auto]")) downloadsRun(async () => { view.releases = await api("/api/releases/settings", {auto: target.checked}); missingRefresh(); });
  else if (target.matches("[data-complete-pick]")) { view.picked[target.checked ? "add" : "delete"](target.dataset.completePick); missingRefresh(); }
  else if (target.matches("[data-complete-all]")) { view.picked = new Set(target.checked ? completeRows().map(a => a.key) : []); missingRefresh(); }
  else if (target.matches("[data-wishlist-pick]")) { view.picked[target.checked ? "add" : "delete"](target.dataset.wishlistPick); missingRefresh(); }
  else if (target.matches("[data-wishlist-own]")) { (view.ownTicked || (view.ownTicked = new Map())).set(target.dataset.wishlistOwn, target.checked); missingRefresh(); }
  else if (target.matches("[data-wishlist-all]")) { view.picked = new Set(target.checked ? view.wishlist.items.map(i => i.id) : []); missingRefresh(); }
  else if (target.id === "wishlist-kind") { view.wishKind = target.value; }
  else if (target.id === "wishlist-days") downloadsRun(async () => { view.wishlist = await api("/api/wishlist/settings", {every_days: target.value}); missingRefresh(); });
  else if (target.id === "releases-days") downloadsRun(async () => { view.releases = await api("/api/releases/settings", {every_days: target.value}); missingRefresh(); });
});

document.addEventListener("toggle", event => {
  if (event.target.classList?.contains("releases-settings")) missingView.settingsOpen = event.target.open;
}, true);

document.addEventListener("input", event => {
  if (event.target.id === "missing-search") {
    missingView.search.q = event.target.value;
    clearTimeout(missingView.searchRunTimer);
    missingView.searchRunTimer = setTimeout(missingSearchRun, 350);
    return;
  }
  if (event.target.id !== "complete-search") return;
  missingView.completeQuery = event.target.value;
  clearTimeout(missingView.searchTimer);
  missingView.searchTimer = setTimeout(() => {
    missingRefresh();
    const input = $("#complete-search");
    if (input) { input.focus(); input.setSelectionRange(input.value.length, input.value.length); }
  }, 250);
});

document.addEventListener("keydown", event => {
  if (event.key === "Enter" && event.target.id === "releases-add") { event.preventDefault(); $('[data-releases="add"]').click(); }
});

// After Tagcast starts: say so when the weekly check found new releases.
window.addEventListener("DOMContentLoaded", () => {
  let tries = 0;
  const look = async () => {
    if (!live()) { if (++tries < 40) setTimeout(look, 3000); return; }
    try {
      const {unseen} = await api("/api/releases/summary");
      if (!unseen) return;
      const text = `${unseen} new ${unseen === 1 ? "release" : "releases"} from artists you follow. See Downloads → Missing.`;
      toast(text);
      if ("Notification" in window && Notification.permission === "granted") {
        const note = new Notification("Tagcast · New releases", {body: text, tag: "tagcast-new-releases"});
        note.onclick = () => { window.focus(); missingView.sub = "releases"; showDownloads("missing"); note.close(); };
      }
    } catch { /* not important enough to interrupt */ }
  };
  setTimeout(look, 4000);
});
