"use strict";

// Run the actual page scripts with a small DOM stand-in; no browser or network.
const assert = require("node:assert/strict");
const {readFileSync} = require("node:fs");
const path = require("node:path");
const {test} = require("node:test");
const vm = require("node:vm");
const root = path.join(__dirname, "..");
const staticDir = path.join(root, "src/tagcast/static");

// Paging tests were written for the sizes before fork v33 (24 albums/artists/groups, 50 tracks);
// they start from those unless a test asks for a fresh browser with freshPageSizes.
const LEGACY_PAGE_SIZES = {"tagcast-artists-per-page": "24", "tagcast-favourite-artists-per-page": "24",
  "tagcast-browse-per-page": "24", "tagcast-favourites-per-page": "50", "tagcast-tracks-per-page": "50",
  "tagcast-recently-played-per-page": "50", "tagcast-guide-per-page": "24"};
function page({hash = "", storage = {}, server = true, browserNavigator = {}, metadataClass, setupAudio, deferReady = false, freshPageSizes = false} = {}) {
  // Fork v85/v86: lyrics in the bar / Mini Player / header card look songs up while playing; upstream tests expect a quiet player.
  for (const key of ["tagcast-lyrics-bar", "tagcast-lyrics-mini", "tagcast-lyrics-card", "tagcast-lyrics-autosave", "tagcast-lyrics-autotranslate", "tagcast-lyrics-karaoke"]) if (!(key in storage)) storage[key] = "false";
  if (!("tagcast-look" in storage)) storage["tagcast-look"] = "classic";   // fork v76 tests turn Sonora on
  if (!("tagcast-gapless-v80" in storage)) storage["tagcast-gapless-v80"] = "done";   // fork v80 resets gapless once
  if (!("tagcast-heart-playlist" in storage)) storage["tagcast-heart-playlist"] = "off";   // fork v53 tests turn it on
  if (!("tagcast-preload" in storage)) storage["tagcast-preload"] = "off";   // fork v50 tests turn it on
  if (!("tagcast-singles-open" in storage)) storage["tagcast-singles-open"] = "1";   // fork v95 tests fold the singles
  if (!freshPageSizes && !("tagcast-page-size-v33" in storage)) {
    storage["tagcast-page-size-v33"] = "1";
    for (const [key, value] of Object.entries(LEGACY_PAGE_SIZES)) if (!(key in storage)) storage[key] = value;
    if (!("tagcast-per-page" in storage)) storage["tagcast-per-page"] = storage["tagcast-view"] === "list" ? "100" : "24";
  }
  const nodes = new Map(), requests = [], downloads = [], blobs = new Map();
  const documentEvents = new Map();
  const timers = new Map(), windowEvents = new Map();
  // A small stand-in for the browser's history: entries with a state and a hash.
  const location = {search: "", hash, pathname: "/"};
  const entries = [{state: null, hash}];
  let current = 0;
  const history = {
    get state() { return entries[current].state; },
    get length() { return entries.length; },
    pushState(state, _, hash) { entries.splice(current + 1, Infinity, {state: structuredClone(state), hash}); current += 1; location.hash = hash; },
    replaceState(state, _, hash) { entries[current] = {state: structuredClone(state), hash: hash ?? entries[current].hash}; location.hash = entries[current].hash; },
    go(delta) {
      if (!entries[current + delta]) return;
      current += delta; location.hash = entries[current].hash;
      for (const handler of windowEvents.get("popstate") || []) handler({state: structuredClone(entries[current].state)});
    },
    back() { this.go(-1); }, forward() { this.go(1); }};
  let nextTimer = 1;
  let respond = null;
  let respondStatus = null;
  let respondUpdates = null;
  let respondNotes = null;
  let respondAlbumNotes = null;
  let respondLyricsCache = null;
  let respondLyrics = null;
  let playbackClock = 0;
  function element() {
    const classes = new Set();
    const events = new Map(), attributes = new Map();
    return {value: "", checked: false, disabled: false, readOnly: false, dataset: {}, options: [], children: [], innerHTML: "", textContent: "",
      appendChild(node) { this.children = this.children.filter(child => child !== node); this.children.push(node); return node; },
      isConnected: true, style: {setProperty(name, value) { this[name] = value; }, removeProperty(name) { delete this[name]; }}, clientWidth: 1265, clientHeight: 710,
      getBoundingClientRect() { return {left: 1000, right: 1042, top: 300, bottom: 336, width: 220, height: 130}; },
      paused: true,
      classList: {add: c => classes.add(c), remove: c => classes.delete(c), contains: c => classes.has(c),
        toggle: (c, on) => on ? classes.add(c) : classes.delete(c)},
      addEventListener(type, handler) { const handlers = events.get(type) || []; handlers.push(handler); events.set(type, handlers); },
      emit(type, event = {}) { return Promise.all((events.get(type) || []).map(handler => handler(event))); },
      dispatchEvent(event) {
        const delivered = {type: event.type, target: this, bubbles: event.bubbles};
        for (const handler of events.get(event.type) || []) handler(delivered);
        if (event.bubbles) for (const handler of documentEvents.get(event.type) || []) handler(delivered);
        return true;
      },
      closest() { return null; },
      querySelector() { return null; }, querySelectorAll() { return []; },
      elements: {namedItem() { return null; }}, reportValidity() { return true; },
      showModal() { this.open = true; }, close() { this.open = false; }, focus() { document.activeElement = this; },
      play() { this.paused = false; this.emit("play"); return Promise.resolve(); },
      pause() { this.paused = true; this.emit("pause"); }, load() {},
      setAttribute(name, value) { attributes.set(name, value); },
      getAttribute(name) { return name === "src" ? this.src : attributes.get(name); },
      removeAttribute(name) { attributes.delete(name); if (name === "src") delete this.src; },
      toggleAttribute(name, on) { if (on) attributes.set(name, ""); else attributes.delete(name); return Boolean(on); }};
  }
  // Fork v36: saves wait in a background queue on the server. The queue's plumbing (/api/queue and
  // /api/tasks) is answered here; the request itself runs through the usual handlers and is recorded
  // as the direct request it stands for, so tests keep describing what is sent to iBroadcast.
  const queuedTasks = new Map();
  let nextQueuedTask = 1;
  async function queueFetch(url, options) {
    if (url === "/api/queue") {
      const body = JSON.parse(options.body);
      const id = `task-${nextQueuedTask++}`;
      const innerRequest = context.fetch(body.path, {...options, body: JSON.stringify(body.body)});  // starts at once, like a direct request
      queuedTasks.set(id, {label: body.label, done: false, promise: innerRequest.then(async response => {
        const data = await response.json();
        return response.ok ? {state: "done", result: data} : {state: "error", status: response.status, data};
      }, error => ({state: "error", status: 500, data: {error: error.message}})).then(state => { queuedTasks.get(id).done = true; return state; })});
      return {ok: true, json: async () => ({task: {id, label: body.label, state: "queued"}})};
    }
    if (url === "/api/tasks") {
      const tasks = [...queuedTasks].map(([id, t]) => ({id, label: t.label, state: t.done ? "done" : "running"}));
      return {ok: true, json: async () => ({active: tasks.filter(t => t.state === "running").length, waiting: 0, congested: false, message: "", tasks})};
    }
    const task = queuedTasks.get(decodeURIComponent(url.slice("/api/tasks/".length)));
    if (!task) return {ok: false, status: 400, json: async () => ({error: "This task is no longer available."})};
    const state = await task.promise;
    return {ok: true, json: async () => state};
  }
  let respondServiceStatus = null;
  const document = {body: element(), documentElement: element(),
    getElementById(id) { return this.querySelector(`#${id}`); },
    createElement(tag) { assert.equal(tag, "a"); return {click() { downloads.push({name: this.download, blob: blobs.get(this.href)}); }}; },
    addEventListener(type, handler) { const handlers = documentEvents.get(type) || []; handlers.push(handler); documentEvents.set(type, handlers); },
    querySelector(selector) {
      if (selector === "dialog[open]") return [...nodes.entries()].find(([name, node]) => ["#editor", "#review", "#artwork", "#history", "#connect", "#settings", "#updates", "#trash-review", "#cover-lightbox", "#help-dialog", "#tag-dialog", "#audio-output-dialog", "#playlist-import", "#playlist-order"].includes(name) && node.open)?.[1] || null;
      if (!nodes.has(selector)) nodes.set(selector, element());
      return nodes.get(selector);
    }, querySelectorAll() { return []; }};
  document.querySelector("#sort").value = "artist";
  document.querySelector("#now-playing-panel").hidden = true;
  const window = {scrollY: 0, scrollTo({top}) { this.scrollY = top; }, addEventListener(type, handler) { const handlers = windowEvents.get(type) || []; handlers.push(handler); windowEvents.set(type, handlers); }};
  if (setupAudio) setupAudio(document.querySelector("#audio"));
  const context = vm.createContext({document, window, location, history, navigator: browserNavigator, MediaMetadata: metadataClass, console, confirm: () => true,
    Event, AbortController, performance: {now: () => playbackClock},
    localStorage: {getItem(key) { return storage[key] ?? null; }, setItem(key, value) { storage[key] = String(value); }, removeItem(key) { delete storage[key]; }}, structuredClone,
    URL: class extends URL {
      static createObjectURL(blob) { const url = `blob:test-${blobs.size}`; blobs.set(url, blob); return url; }
      static revokeObjectURL(url) { blobs.delete(url); }
    }, URLSearchParams, Blob, TextDecoder, TextEncoder,
    setTimeout(callback, delay) { const id = nextTimer++; timers.set(id, {callback, delay}); return id; },
    clearTimeout(id) { timers.delete(id); }, setInterval() { return 1; }, clearInterval() {},
    fetch: async (url, options) => {
      if (url === "/api/queue" || url.startsWith("/api/tasks")) return queueFetch(url, options);
      requests.push({url, options});
      if (url === "/1001-album-notes.json") return respondNotes ? respondNotes(url, options)
        : {ok: true, json: async () => ({schema: 1, entries: []})};
      if (url.startsWith("/api/album-guide/album?")) return respondAlbumNotes ? respondAlbumNotes(url, options)
        : {ok:true,json:async()=>({entries:[]})};
      if (url.startsWith("/api/lyrics/cache?")) return respondLyricsCache ? respondLyricsCache(url, options)
        : {ok:true,json:async()=>({tracks:[]})};
      if (respondLyrics && (url === "/api/lyrics" || url.startsWith("/api/lyrics?"))) return respondLyrics(url, options);
      if (url === "/api/status" && respondStatus) return respondStatus(url, options);
      if (url === "/api/updates" || url === "/api/updates/check") return respondUpdates ? respondUpdates(url, options)
        : {ok: true, json: async () => ({current: "0.10.1", latest: "0.10.1", available: false, state: "current", auto_updates: true})};
      if (url.startsWith("/api/service-status")) return respondServiceStatus ? respondServiceStatus(url, options) : {ok:true,json:async()=>({overall:"unknown",services:[],stale:true})};
      if (respond && url !== "/api/status") return respond(url, options);
      assert.equal(url, "/api/status", "Only the initial status read is allowed in preview tests");
      if (!server) throw Error("No local server");
      return {ok: true, json: async () => ({connected: false, configured: false})};
    }});
  const pageHTML = readFileSync(path.join(staticDir, "index.html"), "utf8");
  for (const [, source] of pageHTML.matchAll(/<script>([\s\S]*?)<\/script>/g)) vm.runInContext(source, context);
  const scripts = [...pageHTML.matchAll(/<script src="([^"]+)"/g)];
  for (const [, file] of scripts) vm.runInContext(readFileSync(path.join(staticDir, file), "utf8"), context, {filename: file});
  if (!deferReady) for (const handler of documentEvents.get("DOMContentLoaded") || []) handler();
  return {run: source => vm.runInContext(source, context), context, nodes, requests, downloads, history, location,
    async emitWindow(type, event = {}) {
      const dispatched = {preventDefault() { this.prevented = true; }, ...event};
      await Promise.all((windowEvents.get(type) || []).map(handler => handler(dispatched)));
      return dispatched;
    },
    setPlaybackClock(value) { playbackClock = value; },
    setFetch(handler) { respond = handler; },
    setStatusFetch(handler) { respondStatus = handler; },
    setServiceStatusFetch(handler) { respondServiceStatus = handler; },
    setUpdateFetch(handler) { respondUpdates = handler; },
    setNotesFetch(handler) { respondNotes = handler; },
    setAlbumNotesFetch(handler) { respondAlbumNotes = handler; },
    setLyricsCacheFetch(handler) { respondLyricsCache = handler; },
    setLyricsFetch(handler) { respondLyrics = handler; },
    flushTimers(delay) {
      for (const [id, timer] of [...timers]) if (timer.delay === delay) { timers.delete(id); timer.callback(); }
    },
    async emitDocument(type, event = {}) {
      const dispatched = {target: {closest: () => null}, ...event};
      await Promise.all((documentEvents.get(type) || []).map(handler => handler(dispatched)));
    },
    async click(matches) {
      const event = {target: {closest: selector => matches[selector] || selector.split(',').map(s => matches[s.trim()]).find(Boolean) || null}};
      for (const handler of documentEvents.get("click") || []) await handler(event);
      await new Promise(resolve => setImmediate(resolve));
    },
    async change(target) {
      for (const handler of documentEvents.get("change") || []) await handler({target});
    },
    async keydown(key) {
      for (const handler of documentEvents.get("keydown") || []) await handler({key, target: {closest: () => null}});
    },
    json: source => JSON.parse(vm.runInContext(`JSON.stringify(${source})`, context))};
}

test('startup settings wait for all deferred feature scripts before applying preferences', async () => {
  const p=page({deferReady:true}); await settle();
  assert.equal(p.requests.length,0,'No live startup response can race later deferred scripts');
  p.setFetch(url=>{
    assert.equal(url,'/api/settings');
    return {ok:true,json:async()=>({sources:[],artist_biographies:true,album_information:true,
      album_guide:true,auto_updates:false})};
  });
  await p.emitDocument('DOMContentLoaded'); await settle();
  assert.equal(p.requests.filter(r=>r.url==='/api/settings').length,1);
  assert.equal(p.run('artistProfile.enabled'),true);
  assert.equal(p.run('albumInformation.enabled'),true);
  assert.equal(p.run('albumGuide.enabled'),true);
});

test("new installations sign in with a code without client ID setup", async () => {
  const p = page(); await settle();
  p.run('state.connection = {configured: true, connected: false, using_default_client: true}; openConnect()');
  const content = p.nodes.get('#connect-content');
  assert.match(content.innerHTML, /Tagcast is already registered/);
  assert.match(content.innerHTML, /id="device-start"/);
  assert.doesNotMatch(content.innerHTML, /id="client-id"|id="client-save"|id="client-change"|id="browser-start"|Developers|Your Apps/);
  p.setFetch(url => {
    assert.equal(url, '/api/auth/device');
    return {ok: true, json: async () => ({device: {state: 'pending', user_code: 'TEST-CODE', verification_uri: 'https://example.invalid/device'}})};
  });
  await p.click({'#device-start': {id: 'device-start'}});
  assert.match(content.innerHTML, /TEST-CODE/);
  assert.equal(p.requests.filter(r => r.url.startsWith('/api/config')).length, 0);
});

test("existing registrations stay connected and switching is explicit after disconnect", async () => {
  const p = page(); await settle();
  p.run('state.connection = {configured: true, connected: true, using_default_client: false}; openConnect()');
  assert.doesNotMatch(p.nodes.get('#connect-content').innerHTML, /id="client-default"/);
  assert.equal(p.requests.filter(r => r.options?.method === 'POST').length, 0);
  p.setFetch(url => ({ok: true, json: async () => url === '/api/config/default'
    ? {configured: true, connected: false, using_default_client: true} : {}}));
  await p.click({'#connect-logout': {id: 'connect-logout'}}); p.run('openConnect()');
  assert.match(p.nodes.get('#connect-content').innerHTML, /previously configured app registration/);
  assert.match(p.nodes.get('#connect-content').innerHTML, /id="browser-start"/);
  assert.match(p.nodes.get('#connect-content').innerHTML, /id="client-default"/);
  await p.click({'#client-default': {id: 'client-default'}});
  assert.equal(p.requests.filter(r => r.url === '/api/config/default').length, 1);
  assert.match(p.nodes.get('#connect-content').innerHTML, /Tagcast is already registered/);
  assert.doesNotMatch(p.nodes.get('#connect-content').innerHTML, /id="client-default"|id="browser-start"/);
  p.run('state.connection = {configured: true, connected: false, using_default_client: false, client_id_from_env: true}; openConnect()');
  assert.doesNotMatch(p.nodes.get('#connect-content').innerHTML, /id="client-default"/);
});

test("code reauthorization keeps waiting even while the previous session is connected", async () => {
  const p = page(); await settle();
  p.run('state.connection = {connected: true, configured: true, using_default_client: true, device: {state: "pending", user_code: "NEW-CODE", verification_uri: "https://example.invalid/device"}}; openConnect()');
  p.setStatusFetch(() => ({ok: true, json: async () => ({connected: true, using_default_client: true, device: {state: 'pending'}})}));
  p.flushTimers(2000); await settle();
  assert.equal(p.nodes.get('#connect').open, true);
  assert.match(p.nodes.get('#connect-content').innerHTML, /Waiting for you to approve/);
  assert.equal(p.requests.filter(r => r.url.startsWith('/api/library')).length, 0);
  p.setStatusFetch(() => ({ok: true, json: async () => ({connected: true, using_default_client: true, device: {state: 'error', error: 'Permission denied'}})}));
  p.flushTimers(2000); await settle();
  assert.match(p.nodes.get('#connect-content').innerHTML, /Permission denied/);
  assert.match(p.nodes.get('#connect-content').innerHTML, /id="device-start"/);
  assert.equal(p.nodes.get('#connect').open, true);
});

test("queue permissions use code sign-in for the public registration without changing playback", async () => {
  const p = livePage(); await settle();
  p.run('state.connection.using_default_client = true; lookup.queueSync = true; playTracks(state.details.get("1")); openSettings()');
  const queue = p.json('player.queue'), source = p.nodes.get('#audio').src;
  await p.click({'[data-queue-reconnect]': {}});
  assert.equal(p.run('state.screen'), 'settings');
  assert.equal(p.nodes.get('#connect').open, true);
  assert.match(p.nodes.get('#connect-content').innerHTML, /id="device-start"/);
  assert.equal(p.requests.filter(r => r.url === '/api/auth/browser').length, 0);
  assert.deepEqual(p.json('player.queue'), queue);
  assert.equal(p.nodes.get('#audio').src, source);
});

for (const field of ["genres", "composers"]) {
  test(`demo: reviewed ${field} arrays can be applied to the local preview`, async () => {
    const p = page();
    await p.run("openEditor([state.albums[0].id])");
    p.run(`editing.trackPatches[String(editing.originals[0].tracks[0].id)] = {${field}: ["New label", "Second label"]}; buildReview()`);
    assert.equal(p.run("pending.changes.length"), 1);
    p.run("applyDraft()");
    assert.deepEqual(p.json(`state.details.get(state.albums[0].id).tracks[0].${field}`), ["New label", "Second label"]);
    assert.equal(p.run("state.history[0].status"), "preview_only");
    assert.equal(p.run("pending"), null);
    assert.ok(p.requests.every(r => !r.options?.body), "Preview never sends writes");
  });
}

test("History exports the existing format and clears only after confirmation, including legacy storage", async () => {
  const entry = {created: "2026-10-10T10:00:00Z", source: "ibroadcast", status: "saved",
    selection: [{id: "1", name: "Wish You Were Here"}], changes: []};
  const storage = {"library-studio-history": JSON.stringify([entry])};
  const p = page({storage});
  await settle();
  const library = p.json("state.albums");
  await p.nodes.get("#show-history").emit("click");
  await p.nodes.get("#history-clear-confirm").emit("click");
  assert.equal(p.run("state.history.length"), 1, "Confirmation cannot be skipped");
  await p.nodes.get("#history-clear").emit("click");
  assert.equal(p.nodes.get("#history-clear-review").hidden, false);
  await p.nodes.get("#history-clear-cancel").emit("click");
  assert.equal(p.run("state.history.length"), 1);
  assert.equal(storage["tagcast-history"], undefined, "Cancel does not change persisted history");
  await p.nodes.get("#history-export").emit("click");
  const exported = JSON.parse(await p.downloads[0].blob.text());
  assert.equal(exported.format, "tagcast-history");
  assert.equal(exported.version, 2);
  assert.deepEqual(exported.entries, [entry]);
  assert.match(p.downloads[0].name, /^tagcast-history-\d{4}-\d{2}-\d{2}\.json$/);
  await p.nodes.get("#history-clear").emit("click");
  await p.nodes.get("#history-clear-confirm").emit("click");
  assert.equal(p.run("state.history.length"), 0);
  assert.equal(p.nodes.get("#history-count").textContent, 0);
  assert.equal(p.nodes.get("#history-clear").disabled, true);
  assert.equal(p.nodes.get("#history-export").disabled, true);
  assert.equal(storage["tagcast-history"], "[]");
  assert.deepEqual(p.json("state.albums"), library, "Clearing never changes the library");
  assert.ok(p.requests.every(r => !r.options?.body), "Clearing never sends writes");
  const reloaded = page({storage});
  await settle();
  assert.equal(reloaded.run("state.history.length"), 0, "Legacy entries cannot return on reload");
});

test("History cannot be cleared during read-back, even if confirmation was already open", async () => {
  const p = page();
  await settle();
  p.run(`state.history = [{status: "sent", source: "ibroadcast", selection: [{name: "Test album"}], changes: []}]; showHistory()`);
  await p.nodes.get("#history-clear").emit("click");
  p.setFetch(async () => ({ok: true, json: async () => ({state: "done", results: [], albums: p.json("state.albums")})}));
  const job = p.run('followJob("test-job", state.history[0])');
  assert.equal(p.nodes.get("#history-clear-confirm").disabled, true);
  await p.nodes.get("#history-clear-confirm").emit("click");
  assert.equal(p.run("state.history.length"), 1);
  p.flushTimers(2000); await job;
  assert.equal(p.nodes.get("#history-clear-confirm").disabled, false);
  await p.nodes.get("#history-clear-confirm").emit("click");
  assert.equal(p.run("state.history.length"), 0);
});

test("History clearing reports a storage failure without losing the entries", async () => {
  const p = page();
  await settle();
  p.run(`state.history = [{status: "saved", source: "ibroadcast", selection: [{name: "Test album"}], changes: []}]; showHistory();
    localStorage.setItem = () => { throw Error("Storage unavailable"); }`);
  await p.nodes.get("#history-clear").emit("click");
  await p.nodes.get("#history-clear-confirm").emit("click");
  assert.equal(p.run("state.history.length"), 1);
  assert.match(p.nodes.get("#history-status").textContent, /could not be cleared from browser storage/);
  assert.equal(p.nodes.get("#history-export").disabled, false, "An export is still possible");
});

test("History clearing waits for an artwork Undo request as well as its read-back", async () => {
  const p = livePage();
  await settle();
  p.run(`state.history = [artworkEntry({target: "artist", id: "42", label: "Pink Floyd", artist: "Pink Floyd"},
    {artwork_id: 77, previous: {artwork_id: 8}, results: []}, "after", "before")]; showHistory()`);
  let rejectUndo;
  p.setFetch(() => new Promise((_, reject) => { rejectUndo = reject; }));
  const undo = p.run("undoArtwork(state.history[0])");
  assert.equal(p.nodes.get("#history-clear").disabled, true);
  await p.nodes.get("#history-clear").emit("click");
  assert.equal(p.nodes.get("#history-clear-review").hidden, true);
  rejectUndo(Error("Test request failed")); await undo;
  assert.equal(p.nodes.get("#history-clear").disabled, false);
  assert.equal(p.run("state.history.length"), 1);
});

test("a real preview conflict rejects the whole draft, including earlier changes", async () => {
  const p = page();
  await p.run("openEditor([state.albums[0].id])");
  p.run(`editing.trackPatches[String(editing.originals[0].tracks[0].id)] = {genres: ["New genre"]};
    editing.trackPatches[String(editing.originals[0].tracks[1].id)] = {composers: ["New composer"]}; buildReview();
    state.details.get(state.albums[0].id).tracks[1].composers = ["Changed elsewhere"]; applyDraft()`);
  assert.equal(p.run("state.history.length"), 0);
  assert.deepEqual(p.json("state.details.get(state.albums[0].id).tracks[0].genres"), ["Progressive Rock"]);
  assert.match(p.nodes.get("#toast").textContent, /changed since this draft/);
});

test("changing genre order still counts as a conflict", async () => {
  const p = page();
  p.run('state.details.get(state.albums[0].id).tracks[0].genres = ["First", "Second"]');
  await p.run("openEditor([state.albums[0].id])");
  p.run(`editing.trackPatches[String(editing.originals[0].tracks[0].id)] = {genres: ["Replacement"]}; buildReview();
    state.details.get(state.albums[0].id).tracks[0].genres.reverse(); applyDraft()`);
  assert.equal(p.run("state.history.length"), 0);
  assert.match(p.nodes.get("#toast").textContent, /changed since this draft/);
});

function livePage(options) {
  const p = page(options);
  p.run(`const first = state.details.get(state.albums[0].id);
    Object.assign(first, {artist_id: 42, artist_image: "https://example.test/artist-150", artist_artwork_id: 8});
    const second = state.details.get(state.albums[2].id);
    Object.assign(second, {artist_id: 43, artist_image: "https://example.test/other-150", artist_artwork_id: 9});
    state.albums = [...state.details.values()].map(summarize); state.mode = "live"`);
  return p;
}

function playbackPage({outputs = false, choose, enumerate, unsupported = [], airplay = false} = {}) {
  const actions = new Map(), positions = [], sinks = [], events = new Map();
  const session = {setActionHandler(action, handler) {
    if (unsupported.includes(action)) throw new Error("Unsupported action");
    actions.set(action, handler);
  }, setPositionState(position) { positions.push(position && structuredClone(position)); }};
  const mediaDevices = {addEventListener: (name, handler) => events.set(name, handler)};
  if (outputs) mediaDevices.enumerateDevices = enumerate || (async () => [
    {kind: "audiooutput", deviceId: "default", label: "Default"},
    {kind: "audiooutput", deviceId: "dac", label: "USB DAC"},
    {kind: "audioinput", deviceId: "microphone", label: "Microphone"},
  ]);
  if (choose) mediaDevices.selectAudioOutput = choose;
  mediaDevices.getUserMedia = () => { throw new Error("Microphone access must never be requested"); };
  const p = livePage({browserNavigator: {mediaSession: session, mediaDevices},
    metadataClass: class { constructor(data) { Object.assign(this, data); } },
    setupAudio(audio) {
      Object.assign(audio, {duration: 120, currentTime: 15, playbackRate: 1, sinkId: "", volume: 1, muted: false});
      if (outputs) audio.setSinkId = async id => { sinks.push(id); audio.sinkId = id; };
      if (airplay) audio.webkitShowPlaybackTargetPicker = () => { sinks.push("AirPlay picker"); };
    }});
  return Object.assign(p, {actions, positions, sinks, session, deviceEvents: events});
}

test("player volume and mute work independently of browser output APIs without restarting audio", async () => {
  for (const options of [{}, {outputs: true}, {airplay: true}]) {
    const p = playbackPage(options); await settle();
    p.run('playTracks(state.details.get("1")); audio.pause(); audio.volume = 0.65; openPlaybackOutput()'); await settle();
    const source = p.nodes.get("#audio").src, queue = p.json("player.queue"), history = p.history.length;
    assert.equal(p.nodes.get("#audio-volume").value, "65", "Opening reads volume without resetting it");
    await p.nodes.get("#audio-volume").emit("input", {target: {value: "35"}});
    assert.equal(p.nodes.get("#audio").volume, 0.35);
    assert.equal(p.nodes.get("#audio-volume-value").textContent, "35%");
    await p.nodes.get("#audio-mute").emit("click");
    assert.equal(p.nodes.get("#audio").muted, true);
    assert.equal(p.nodes.get("#audio").volume, 0.35, "Muting keeps the volume available for unmuting");
    assert.equal(p.nodes.get("#audio-mute").textContent, "Unmute");
    await p.nodes.get("#audio-mute").emit("click");
    assert.equal(p.nodes.get("#audio").muted, false);
    p.run('audio.muted = true');
    await p.nodes.get("#audio-volume").emit("input", {target: {value: "50"}});
    assert.equal(p.nodes.get("#audio").muted, false, "Raising volume explicitly unmutes");
    assert.equal(p.nodes.get("#audio").paused, true);
    assert.equal(p.nodes.get("#audio").currentTime, 15);
    assert.equal(p.nodes.get("#audio").src, source);
    assert.deepEqual(p.json("player.queue"), queue);
    assert.equal(p.history.length, history);
  }
});

test("volume follows native changes, stays bounded, and displays refused changes honestly", async () => {
  const p = playbackPage(); await settle();
  p.run('playTracks(state.details.get("1")); openPlaybackOutput(); audio.volume = 0.22; audio.muted = true');
  await p.nodes.get("#audio").emit("volumechange");
  assert.equal(p.nodes.get("#audio-volume").value, "22");
  assert.match(p.nodes.get("#audio-volume").getAttribute("aria-valuetext"), /22%.*muted/);
  for (const [value, expected] of [["200", 1], ["-50", 0], ["invalid", 0]]) {
    await p.nodes.get("#audio-volume").emit("input", {target: {value}});
    assert.equal(p.nodes.get("#audio").volume, expected);
  }
  p.run('Object.defineProperty(audio, "volume", {get: () => 1, set: () => {}})');
  await p.nodes.get("#audio-volume").emit("input", {target: {value: "25"}});
  assert.equal(p.nodes.get("#audio-volume").value, "100", "The slider reflects an output that ignores volume changes");
  assert.match(p.nodes.get("#audio-volume-note").textContent, /system or device/);
});

test("stale volume and mute controls cannot affect a stopped player or queue controller", async () => {
  for (const reset of ['stopPlayer()', 'queueSync.active = true; queueSync.allowed = false']) {
    const p = playbackPage(); await settle();
    p.run('playTracks(state.details.get("1")); openPlaybackOutput()');
    p.run(reset);
    await p.nodes.get("#audio-volume").emit("input", {target: {value: "25"}});
    await p.nodes.get("#audio-mute").emit("click");
    assert.equal(p.nodes.get("#audio").volume, 1);
    assert.equal(p.nodes.get("#audio").muted, false);
  }
});

test("system media controls keep track metadata, progress and local playback in sync", async () => {
  const p = playbackPage({unsupported: ["seekbackward"]}); await settle();
  p.run('const album = state.details.get("1"); album.tracks[0].artist = "Track performer"; playTracks(album)');
  assert.equal(p.session.metadata.artist, "Track performer");
  assert.equal(p.session.metadata.album, p.run("player.album.name"));
  assert.equal(p.session.playbackState, "playing");
  assert.deepEqual(p.positions.at(-1), {duration: 120, position: 15, playbackRate: 1});
  assert.equal(typeof p.actions.get("nexttrack"), "function", "One unsupported action leaves other controls working");
  p.actions.get("pause")();
  assert.equal(p.nodes.get("#audio").paused, true);
  assert.equal(p.session.playbackState, "paused");
  p.actions.get("play")(); await settle();
  assert.equal(p.nodes.get("#audio").paused, false);
  p.actions.get("nexttrack")();
  assert.equal(p.run("player.index"), 1);
  assert.equal(p.session.metadata.title, p.run("player.queue[1].title"));
  p.actions.get("previoustrack")();
  assert.equal(p.run("player.index"), 0);
  p.actions.get("seekto")({seekTime: 999});
  assert.equal(p.nodes.get("#audio").currentTime, 120);
  p.actions.get("seekto")({seekTime: -8});
  assert.equal(p.nodes.get("#audio").currentTime, 0);
  p.actions.get("seekforward")({});
  assert.equal(p.nodes.get("#audio").currentTime, 10);
  p.actions.get("seekto")({seekTime: NaN});
  assert.equal(p.nodes.get("#audio").currentTime, 10);
  p.actions.get("stop")();
  assert.equal(p.session.metadata, null);
  assert.equal(p.session.playbackState, "none");
  assert.equal(p.run("player.queue.length"), 0);
  assert.equal(p.positions.at(-1), undefined);
  assert.ok([...p.actions.values()].every(handler => handler === null));
});

test("system timeline handles fast seek, unknown duration and throttled progress updates", async () => {
  const p = playbackPage(); await settle();
  p.run('playTracks(state.details.get("1")); audio.fastSeek = target => {audio.currentTime = target};');
  p.actions.get("seekto")({seekTime: 42, fastSeek: true});
  assert.equal(p.nodes.get("#audio").currentTime, 42);
  const count = p.positions.length;
  p.setPlaybackClock(500); await p.nodes.get("#audio").emit("timeupdate");
  assert.equal(p.positions.length, count);
  p.setPlaybackClock(1100); await p.nodes.get("#audio").emit("timeupdate");
  assert.equal(p.positions.length, count + 1);
  p.run('audio.duration = NaN'); await p.nodes.get("#audio").emit("durationchange");
  assert.equal(p.positions.at(-1), undefined);
  p.actions.get("seekforward")({seekOffset: 20});
  assert.equal(p.nodes.get("#audio").currentTime, 42, "Unknown duration cannot produce an invalid seek");
});

test("system handlers cannot play after library replacement or in queue controller mode", async () => {
  const p = playbackPage(); await settle();
  p.run('playTracks(state.details.get("1"))');
  const stalePlay = p.actions.get("play"), staleNext = p.actions.get("nexttrack");
  p.run('queueSync.enabled = true; queueSync.active = true; queueSync.allowed = true; state.connection.playback_session = "test-session";');
  p.setFetch(async () => ({ok: true, json: async () => ({session: "test-session", own: true, revision: 2,
    state: {role: "controller"}})}));
  await p.run('pollQueue()');
  assert.equal(p.session.metadata, null);
  assert.equal(p.actions.get("play"), null);
  stalePlay(); staleNext();
  assert.equal(p.nodes.get("#audio").paused, true);
  assert.equal(p.run("player.index"), 0);
  p.run('useLocal(demoLibrary(), "demo")');
  stalePlay(); staleNext();
  assert.equal(p.run("player.queue.length"), 0);
  assert.equal(p.session.playbackState, "none");
});

test("partial and missing media session implementations preserve ordinary playback", async () => {
  const p = livePage({browserNavigator: {mediaSession: {setActionHandler() { throw Error("Unsupported"); },
    setPositionState() { throw Error("Unsupported"); }, set metadata(_) { throw Error("Unsupported"); }}}});
  await settle();
  p.run('playTracks(state.details.get("1")); step(1); stopPlayer()');
  assert.equal(p.run("player.queue.length"), 0);
  const absent = livePage(); await settle();
  absent.run('playTracks(state.details.get("1")); step(1)');
  assert.equal(absent.run("player.index"), 1);
});

test("output discovery is explicit and switching leaves source, position, queue and pause unchanged", async () => {
  let reads = 0;
  const p = playbackPage({outputs: true, choose: async () => ({deviceId: "dac", label: "USB DAC"}), enumerate: async () => {
    reads++; return [{kind: "audiooutput", deviceId: "dac", label: "USB DAC"},
      {kind: "audioinput", deviceId: "mic", label: "Microphone"}];
  }});
  await settle();
  assert.equal(reads, 0);
  p.run('playTracks(state.details.get("1")); audio.pause(); $("#player-output").focus()');
  const queue = p.json("player.queue"), source = p.nodes.get("#audio").src, history = p.history.length;
  await p.nodes.get("#player-output").emit("click"); await settle();
  assert.equal(p.nodes.get("#audio-output-dialog").open, true);
  assert.equal(p.nodes.get("#audio-output-choose").hidden, false);
  assert.doesNotMatch(p.nodes.get("#audio-output-select").innerHTML, /Microphone/);
  await p.nodes.get("#audio-output-choose").emit("click");
  assert.deepEqual(p.sinks, ["dac"]);
  assert.equal(p.nodes.get("#audio").src, source);
  assert.equal(p.nodes.get("#audio").currentTime, 15);
  assert.equal(p.nodes.get("#audio").paused, true);
  assert.deepEqual(p.json("player.queue"), queue);
  assert.match(p.nodes.get("#audio-output-current").textContent, /USB DAC/);
  await p.nodes.get("#audio-output-select").emit("change", {target: {value: ""}});
  assert.deepEqual(p.sinks, ["dac", ""]);
  await p.nodes.get("#audio-output-dialog").emit("cancel", {preventDefault() {}});
  assert.equal(p.nodes.get("#audio-output-dialog").open, false);
  assert.equal(p.run('document.activeElement === $("#player-output")'), true);
  assert.equal(p.history.length, history);
});

test("cancelled and unavailable outputs keep the current output and can be retried explicitly", async () => {
  let errorName = "NotAllowedError", attempts = 0;
  const p = playbackPage({outputs: true, choose: async () => { attempts++; throw {name: errorName}; }});
  await settle(); p.run('playTracks(state.details.get("1")); openPlaybackOutput()'); await settle();
  await p.nodes.get("#audio-output-choose").emit("click");
  assert.match(p.nodes.get("#audio-output-error").textContent, /cancelled/);
  assert.equal(p.nodes.get("#audio").sinkId, "");
  errorName = "NotFoundError";
  await p.nodes.get("#audio-output-choose").emit("click");
  assert.match(p.nodes.get("#audio-output-error").textContent, /no longer available/);
  assert.equal(attempts, 2);
  assert.deepEqual(p.sinks, []);
});

test("late output picker results cannot switch after closing, stopping or replacing the queue", async () => {
  for (const change of ['closePlaybackOutput()', 'stopPlayer()', 'playTracks(state.details.get("2"))', 'useLocal(demoLibrary(), "demo")']) {
    let finish, attempts = 0;
    const p = playbackPage({outputs: true, choose: () => { attempts++; return new Promise(resolve => { finish = resolve; }); }});
    await settle(); p.run('playTracks(state.details.get("1")); openPlaybackOutput()'); await settle();
    const choosing = p.nodes.get("#audio-output-choose").emit("click");
    await p.nodes.get("#audio-output-choose").emit("click");
    assert.equal(attempts, 1, "Only one picker can be outstanding");
    p.run(change); finish({deviceId: "dac", label: "USB DAC"}); await choosing;
    assert.deepEqual(p.sinks, [], change);
  }
});

test("output device changes refresh only an open dialog and ignore an older discovery result", async () => {
  const resolves = [];
  const p = playbackPage({outputs: true, enumerate: () => new Promise(resolve => resolves.push(resolve))});
  await settle(); p.run('playTracks(state.details.get("1")); openPlaybackOutput()');
  p.run('closePlaybackOutput(); openPlaybackOutput()');
  resolves[0]([{kind: "audiooutput", deviceId: "old", label: "Old output"}]); await settle();
  assert.doesNotMatch(p.nodes.get("#audio-output-select").innerHTML, /Old output/);
  resolves[1]([{kind: "audiooutput", deviceId: "new", label: "New output"}]); await settle();
  assert.match(p.nodes.get("#audio-output-select").innerHTML, /New output/);
  p.run('closePlaybackOutput()'); p.deviceEvents.get("devicechange")();
  assert.equal(resolves.length, 2);
});

test("native AirPlay and system-settings fallback work without output device APIs", async () => {
  const p = playbackPage({airplay: true}); await settle();
  p.run('playTracks(state.details.get("1")); openVisualPlayer(); openPlaybackOutput()');
  assert.equal(p.nodes.get("#audio-output-airplay").hidden, false);
  assert.equal(p.nodes.get("#audio-output-choose").hidden, true);
  assert.equal(p.nodes.get("#audio-output-devices").hidden, true);
  assert.match(p.nodes.get("#audio-output-note").textContent, /system sound settings/);
  await p.nodes.get("#audio-output-airplay").emit("click");
  assert.deepEqual(p.sinks, ["AirPlay picker"]);
  p.run('audio.webkitCurrentPlaybackTargetIsWireless = true');
  await p.nodes.get("#audio").emit("webkitcurrentplaybacktargetiswirelesschanged");
  assert.match(p.nodes.get("#audio-output-current").textContent, /AirPlay/);
  await p.nodes.get("#audio").emit("webkitplaybacktargetavailabilitychanged", {availability: "not-available"});
  assert.equal(p.nodes.get("#audio-output-airplay").hidden, true);
  p.run('closePlaybackOutput()');
  assert.equal(p.run("visualPlayer.open"), true, "Closing output selection leaves fullscreen playback intact");
});

function tagFixture() {
  const rows = [{id:"10",name:"<Listen & later>",archived:false,tracks:2,total_tracks:2,before:"tag-ten"},
    {id:"20",name:"Week;end",archived:false,tracks:0,total_tracks:0,before:"tag-twenty"},
    {id:"30",name:"Hidden",archived:true,tracks:0,total_tracks:0,before:"tag-thirty"}];
  return {rows, selection:{target:{albums:["1"],track:null},label:"Wish You Were Here",tracks:5,before:"target-before",
    tags:[{...rows[0],selected:2}]}};
}

test("native tags open read-only, preserve partial assignments and review explicit changes across searches", async () => {
  const p = livePage(); await settle(); const fixture = tagFixture();
  p.run('state.screen="albums"; playTracks(state.details.get("3"))');
  const queue = p.json("player.queue"), audio = p.nodes.get("#audio").src, history = p.history.length;
  const posts = [];
  p.setFetch((url, options) => {
    if (url.startsWith("/api/tags/selection?")) return {ok:true,json:async()=>fixture.selection};
    if (url.startsWith("/api/tags?")) return {ok:true,json:async()=>({tags:fixture.rows,total:3,offset:0})};
    if (url === "/api/tags/save") { posts.push(JSON.parse(options.body)); return {ok:true,json:async()=>({job:"tags",error:"",sent:1})}; }
    if (url === "/api/jobs/tags") return {ok:true,json:async()=>({state:"done",results:[{id:"20",status:"saved"}]})};
    throw Error(url);
  });
  await p.run('openTrackTags("1")');
  assert.equal(posts.length, 0);
  assert.match(p.nodes.get("#tag-choices").innerHTML, /&lt;Listen &amp; later&gt;.*2 of 5 tracks/);
  assert.doesNotMatch(p.nodes.get("#tag-choices").innerHTML, /<Listen & later>/);
  assert.equal(p.nodes.get("#tag-review").disabled, true);
  await p.change({matches:s=>s==="[data-tag-change]",dataset:{tagChange:"20"},value:"add"});
  p.run('tagDraft.query="other page"'); await p.run("loadTagChoices()");
  assert.equal(p.run("tagDraft.changes.size"), 1);
  p.run("reviewTags()");
  assert.equal(posts.length, 0);
  assert.match(p.nodes.get("#tag-dialog-content").innerHTML, /Week;end.*5 tracks/);
  assert.deepEqual(p.json("tagDraft.body.changes"), [{id:"20",before:"tag-twenty",action:"add"}]);
  assert.equal(p.run('document.activeElement === $("#tag-back")'), true);
  await p.run("saveTags()");
  assert.equal(posts.length, 1); assert.equal(posts[0].approved, true);
  assert.deepEqual(posts[0].target, {albums:["1"],track:null});
  assert.match(p.nodes.get("#tag-dialog-content").innerHTML, /saved and confirmed/);
  assert.equal(p.run("state.details.size"), 0, "Tag changes invalidate loaded tag metadata");
  assert.deepEqual(p.json("player.queue"), queue); assert.equal(p.nodes.get("#audio").src, audio);
  assert.equal(p.history.length, history);
  assert.equal(p.run("state.history.length"), 0, "Tags do not create metadata Undo entries");
});

test("tag names remain literal, Keep editing retains drafts and deletion reviews the global scope", async () => {
  const p = livePage(); await settle(); const fixture = tagFixture();
  p.setFetch(()=>({ok:true,json:async()=>fixture.rows[0]}));
  await p.run('openTagAction("create")');
  p.nodes.get("#tag-name").value="A; B <new>"; p.run("reviewTags()");
  assert.equal(p.run("tagDraft.body.name"), "A; B <new>");
  assert.match(p.nodes.get("#tag-dialog-content").innerHTML, /A; B &lt;new&gt;/);
  await p.click({"#tag-back":{}});
  assert.match(p.nodes.get("#tag-dialog-content").innerHTML, /value="A; B &lt;new&gt;"/);
  await p.run('openTagAction("delete", "10")');
  assert.match(p.nodes.get("#tag-dialog-content").innerHTML, /including hidden or trashed tracks.*music is kept/);
  p.run("reviewTags()");
  assert.deepEqual(p.json("tagDraft.body"), {action:"delete",name:"",id:"10",before:"tag-ten"});
  assert.equal(p.requests.filter(r=>r.options?.method==="POST").length, 0);
});

test("late tag reads cannot cross library replacement and uncertain saves cannot be retried", async () => {
  const p = livePage(); await settle(); let resolve; const fixture = tagFixture();
  p.setFetch(()=>new Promise(done=>{resolve=done;}));
  const opening = p.run('openTrackTags("1", "101")'); await settle();
  assert.match(p.requests.at(-1).url, /track=101/);
  p.run('useLocal(demoLibrary(), "demo")');
  resolve({ok:true,json:async()=>fixture.selection}); await opening;
  assert.equal(p.nodes.get("#tag-dialog").open, false);
  assert.equal(p.run("tagDraft.selection"), null);
  p.run('state.mode="live"; state.screen="albums"');
  p.setFetch((url)=>({ok:true,json:async()=>url.startsWith("/api/tags/selection") ? fixture.selection : url.startsWith("/api/tags?")
    ? {tags:fixture.rows,total:3,offset:0} : url==="/api/tags/save" ? {job:"uncertain",error:"",sent:1}
      : {state:"done",results:[{id:"20",status:"unverified"}]}}));
  await p.run('openTrackTags("1")');
  await p.change({matches:s=>s==="[data-tag-change]",dataset:{tagChange:"20"},value:"add"});
  p.run("reviewTags()"); await p.run("saveTags()");
  assert.match(p.nodes.get("#tag-dialog-content").innerHTML, /could not be confirmed/);
  await p.run("saveTags()");
  assert.equal(p.requests.filter(r=>r.url==="/api/tags/save").length, 1);
});


function selectedTagFixture() {
  const fixture=tagFixture();
  fixture.selection={...fixture.selection,target:{albums:["1","3"],track:null,multiple:true},
    label:"2 selected albums",tracks:17,albums:[
      {ids:["1"],name:"Wish You Were Here",artist:"Pink Floyd",tracks:5},
      {ids:["3"],name:"Hounds <of> Love",artist:"Kate Bush",tracks:12}]};
  return fixture;
}

test("confirmed tag assignments deselect reviewed albums while preserving playback, paging and filters", async()=>{
  const p=livePage();await settle();const fixture=selectedTagFixture(),posts=[];let confirmSave;
  p.run('state.screen="albums";state.selected=new Set(["1","3"]);$("#search").value="Pink";playTracks(state.details.get("4"));render();$("#tag-selection").focus();window.scrollY=350');
  const queue=p.json('player.queue'),audio=p.nodes.get('#audio'),history=p.history.length;
  assert.equal(p.nodes.get('#tag-selection').hidden,false);
  assert.match(p.nodes.get('#selection-count').textContent,/outside current results/);
  p.setFetch((url,options)=>{
    if(url.startsWith('/api/tags/selection?')){assert.match(url,/albums=1%2C3.*multiple=1/);return {ok:true,json:async()=>fixture.selection};}
    if(url.startsWith('/api/tags?'))return {ok:true,json:async()=>({tags:fixture.rows,total:3,offset:0})};
    if(url==='/api/tags/save'){posts.push(JSON.parse(options.body));return {ok:true,json:async()=>({job:'selected-tags',sent:1,error:''})};}
    if(url==='/api/jobs/selected-tags')return new Promise(resolve=>{confirmSave=resolve;});
    return {ok:true,json:async()=>({state:'done',results:[]})};
  });
  await p.click({'#tag-selection':{}});
  assert.equal(posts.length,0);
  assert.match(p.nodes.get('#tag-dialog-content').innerHTML,/Pink Floyd.*Hounds &lt;of&gt; Love.*Kate Bush/);
  await p.change({matches:s=>s==='[data-tag-change]',dataset:{tagChange:'20'},value:'add'});
  p.run('reviewTags()');
  assert.match(p.nodes.get('#tag-dialog-content').innerHTML,/all 17 tracks of 2 selected albums/);
  assert.equal(posts.length,0);
  const pendingSave=p.run('saveTags()');await settle();
  assert.deepEqual(p.json('[...state.selected]'),['1','3']);
  assert.equal(p.nodes.get('#selection-bar').hidden,false);
  confirmSave({ok:true,json:async()=>({state:'done',results:[{id:'20',status:'saved'}]})});
  await pendingSave;
  assert.equal(posts.length,1);assert.deepEqual(posts[0].target,fixture.selection.target);
  assert.match(p.nodes.get('#tag-dialog-content').innerHTML,/saved and confirmed/);
  assert.deepEqual(p.json('[...state.selected]'),[]);assert.deepEqual(p.json('player.queue'),queue);
  assert.equal(p.nodes.get('#selection-bar').hidden,true);
  assert.doesNotMatch(p.nodes.get('#albums').innerHTML,/ checked/);
  assert.equal(p.nodes.get('#audio'),audio);assert.equal(p.history.length,history);
  assert.equal(p.nodes.get('#search').value,'Pink');assert.equal(p.run('state.history.length'),0);
  await p.nodes.get('#tag-dialog').emit('close');
  assert.equal(p.run('document.activeElement === $("#search")'),true);assert.equal(p.run('window.scrollY'),350);
});

test("new tag returns to the complete multi-album target and still requires assignment review",async()=>{
  const p=livePage();await settle();const fixture=selectedTagFixture(),posts=[];
  p.run('state.screen="albums";state.selected=new Set(["1","3"]);render()');
  const newTag={id:'40',name:'New; label',archived:false,tracks:0,total_tracks:0,before:'new-before'};
  p.setFetch((url,options)=>{
    if(url.startsWith('/api/tags/selection?'))return {ok:true,json:async()=>fixture.selection};
    if(url.startsWith('/api/tags?'))return {ok:true,json:async()=>({tags:[...fixture.rows,newTag],total:4,offset:0})};
    if(url==='/api/tags/save'){posts.push(JSON.parse(options.body));return {ok:true,json:async()=>({job:'create-tag',sent:1})};}
    return {ok:true,json:async()=>({state:'done',results:[{id:'40',status:'saved'}]})};
  });
  await p.run('openSelectedAlbumTags()');await p.click({'#tag-new':{}});
  p.nodes.get('#tag-name').value='New; label';p.run('reviewTags()');assert.equal(posts.length,0);
  await p.run('saveTags()');assert.equal(posts.length,1);assert.equal(posts[0].action,'create');
  assert.match(p.nodes.get('#tag-dialog-content').innerHTML,/new tag is empty.*Return to selected album tags/);
  assert.doesNotMatch(p.nodes.get('#tag-dialog-content').innerHTML,/\$\{view\.origin/);
  await p.click({'#tag-return':{}});
  assert.deepEqual(p.json('tagDraft.target'),fixture.selection.target);
  assert.equal(p.run('tagDraft.query'),'New; label');assert.equal(posts.length,1);
  await p.change({matches:s=>s==='[data-tag-change]',dataset:{tagChange:'40'},value:'add'});
  p.run('reviewTags()');assert.equal(posts.length,1);
  assert.match(p.nodes.get('#tag-dialog-content').innerHTML,/New; label.*all 17 tracks/);
  assert.deepEqual(p.json('[...state.selected]'),['1','3']);
  await p.run('saveTags()');assert.equal(posts.length,2);
  assert.deepEqual(p.json('[...state.selected]'),[]);assert.equal(p.nodes.get('#selection-bar').hidden,true);
});

test("multi-album tags require a live idle complete bounded selection before reading",async()=>{
  const p=livePage();await settle();let reads=0;
  p.setFetch(()=>{reads++;return {ok:true,json:async()=>selectedTagFixture().selection};});
  p.run('state.selected=new Set(["1"]);state.mode="demo";render()');
  assert.equal(p.nodes.get('#tag-selection').hidden,true);await p.run('openSelectedAlbumTags()');
  p.run('state.mode="live";saving=true;updateChrome()');assert.equal(p.nodes.get('#tag-selection').disabled,true);
  await p.run('openSelectedAlbumTags()');
  p.run('saving=false;checking=1;updateChrome()');assert.equal(p.nodes.get('#tag-selection').disabled,true);
  await p.run('openSelectedAlbumTags()');
  p.run('checking=0;state.selected.clear();render()');await p.run('openSelectedAlbumTags()');assert.equal(reads,0);
  p.run('useLocal(Array.from({length:21},(_,i)=>({id:String(i+1),name:"Album "+i,artist:"A",disc:1,tracks:[{id:String(i+100),title:"Song",track:1,artist:"A",genres:[]}]})),"demo");state.mode="live";state.selected=new Set(state.albums.map(a=>a.id))');
  await p.run('openSelectedAlbumTags()');assert.equal(reads,0);assert.match(p.nodes.get('#toast').textContent,/20 complete albums/);
});

test("multi-album tags retain every disc and work on an artist page in list layout",async()=>{
  const p=livePage();await settle();let selection;
  p.run('useLocal([{id:"11",name:"Set",artist:"A",year:2000,disc:1,tracks:[{id:"110",title:"One",artist:"A",track:1}]},{id:"12",name:"Set",artist:"A",year:2000,disc:2,tracks:[{id:"120",title:"Two",artist:"A",track:1}]},{id:"13",name:"Other",artist:"A",year:2000,disc:1,tracks:[{id:"130",title:"Three",artist:"A",track:1}]}],"demo");state.mode="live";state.artist="A";state.view="list";state.selected=new Set(["11","13"]);render()');
  const fixture=selectedTagFixture();p.setFetch((url)=>{selection=url;return {ok:true,json:async()=>url.startsWith('/api/tags/selection')?fixture.selection:{tags:[],total:0,offset:0}};});
  await p.run('openSelectedAlbumTags()');assert.equal(selection,undefined);assert.match(p.nodes.get('#toast').textContent,/complete albums/);
  p.run('state.selected.add("12");render()');await p.run('openSelectedAlbumTags()');
  assert.deepEqual(p.json('tagDraft.target'),{albums:['11','12','13'],track:null,multiple:true});
  assert.equal(p.nodes.get('#tag-selection').hidden,false);assert.equal(p.nodes.get('#edit-selection').hidden,false);
});

test("late multi-album tag reads and unconfirmed saves cannot change a newer library or retry",async()=>{
  const p=livePage();await settle();const fixture=selectedTagFixture();let resolve;
  p.run('state.selected=new Set(["1","3"])');p.setFetch(()=>new Promise(done=>{resolve=done;}));
  const opening=p.run('openSelectedAlbumTags()');await settle();p.run('useLocal(demoLibrary(),"demo")');
  resolve({ok:true,json:async()=>fixture.selection});await opening;
  assert.equal(p.nodes.get('#tag-dialog').open,false);assert.equal(p.run('tagDraft.selection'),null);
  p.run('state.mode="live";state.selected=new Set(["1","3"])');
  p.setFetch((url)=>({ok:true,json:async()=>url.startsWith('/api/tags/selection')?fixture.selection:url.startsWith('/api/tags?')?{tags:fixture.rows,total:3,offset:0}:url==='/api/tags/save'?{job:'uncertain-tags',sent:1}:{state:'done',results:[{id:'20',status:'unverified'}]}}));
  await p.run('openSelectedAlbumTags()');await p.change({matches:s=>s==='[data-tag-change]',dataset:{tagChange:'20'},value:'add'});
  p.run('reviewTags()');await p.run('saveTags()');await p.run('saveTags()');
  assert.match(p.nodes.get('#tag-dialog-content').innerHTML,/could not be confirmed/);
  assert.equal(p.requests.filter(r=>r.url==='/api/tags/save').length,1);
  assert.deepEqual(p.json('[...state.selected]'),['1','3']);
});

test("cancelling and failed or partial tag saves retain the album selection", async()=>{
  for(const outcome of ['cancel','request-error','partial']) {
    const p=livePage();await settle();const fixture=selectedTagFixture();
    p.run('state.screen="albums";state.selected=new Set(["1","3"]);render()');
    p.setFetch(url=>{
      if(url.startsWith('/api/tags/selection?'))return {ok:true,json:async()=>fixture.selection};
      if(url.startsWith('/api/tags?'))return {ok:true,json:async()=>({tags:fixture.rows,total:3,offset:0})};
      if(url==='/api/tags/save'){
        if(outcome==='request-error')throw Error('Lost reply');
        return {ok:true,json:async()=>({job:'partial',sent:1,error:'Later changes not sent'})};
      }
      return {ok:true,json:async()=>({state:'done',results:[{id:'20',status:'saved'},{id:'10',status:'not_sent'}]})};
    });
    await p.run('openSelectedAlbumTags()');
    await p.change({matches:s=>s==='[data-tag-change]',dataset:{tagChange:'20'},value:'add'});
    p.run('reviewTags()');
    if(outcome==='cancel') {p.nodes.get('#tag-dialog').close();await p.nodes.get('#tag-dialog').emit('close');}
    else await p.run('saveTags()');
    assert.deepEqual(p.json('[...state.selected]'),['1','3'],outcome);
    assert.equal(p.nodes.get('#selection-bar').hidden,false,outcome);
  }
});

test("single-album tag changes leave a separate album overview selection alone",async()=>{
  const p=livePage();await settle();const fixture=tagFixture();
  p.run('state.screen="albums";state.selected=new Set(["1","3"]);render()');
  p.setFetch(url=>({ok:true,json:async()=>url.startsWith('/api/tags/selection?')?fixture.selection:
    url.startsWith('/api/tags?')?{tags:fixture.rows,total:3,offset:0}:
    url==='/api/tags/save'?{job:'single',sent:1}:{state:'done',results:[{id:'20',status:'saved'}]}}));
  await p.run('openTrackTags("1")');
  await p.change({matches:s=>s==='[data-tag-change]',dataset:{tagChange:'20'},value:'add'});
  p.run('reviewTags()');await p.run('saveTags()');
  assert.deepEqual(p.json('[...state.selected]'),['1','3']);
  assert.equal(p.nodes.get('#selection-bar').hidden,false);
});

test("Tags has its own route and contextual help; album tag chips never change genres", async () => {
  const p = livePage(); await settle();
  p.setFetch((url)=>({ok:true,json:async()=>url.includes("key=10") ? {group:{key:"10",label:"Listen later"},album_ids:["1"]}
    : {groups:[{key:"10",label:"Listen later",image:"",tracks:2,albums:1},{key:"20",label:"Empty",image:"",tracks:0,albums:0}],total:2,offset:0}}));
  await p.run('showBrowse("tags")'); await settle();
  assert.equal(p.location.hash, "#/tags");
  assert.match(p.nodes.get("#browse-list").innerHTML, /Listen later.*Empty/);
  assert.equal(p.nodes.get("#browse-tag-actions").hidden, false);
  await p.run('showBrowse("tags", "10", {label:"Listen later"})'); await settle();
  assert.equal(p.location.hash, "#/tags/10");
  assert.equal(p.run("browseAlbums().length"), 1);
  assert.equal(p.nodes.get("#browse-tag-delete").hidden, false);
  assert.match(p.run('JSON.stringify(helpContentFor("browse"))'), /Tags.*labels/);
  assert.match(p.run('albumTagChips({id:"1",tracks:[{tags:[{id:"10",name:"Listen later"}]},{tags:[]}]})'), /data-browse-kind="tags".*1\/2 tracks.*data-album-tags="1"/);
  assert.match(p.run('albumTagChips({id:"1",tags_loaded:false,tracks:[{tags:[]}]})'), /Load and manage.*>\+ Tag/);
  await p.run('openAlbum("1")');
  assert.match(p.nodes.get("#album-page").innerHTML, /class="album-labels".*data-album-tags="1"/);
  assert.doesNotMatch(p.nodes.get("#album-page").innerHTML, /class="album-tags"|No tags assigned|album-tags-shortcut/);
  p.run('state.details.get("1").tracks[0].tags = [{id:"10",name:"Listen later",archived:true}]; renderAlbumView()');
  assert.match(p.nodes.get("#album-page").innerHTML, /class="album-labels".*Listen later.*archived.*data-album-tags="1"/);
  assert.equal(p.run('SIDEBAR_ITEMS.some(i=>i[0]==="show-tags" && !i[2])'), true);
});

test("bulk and single-album suggestions share the same reviewed contract", async () => {
  const p = livePage(); await settle();
  const cases = JSON.parse(readFileSync(path.join(__dirname, "fixtures/duplicate_suggestions.json"), "utf8"));
  for (const example of cases) {
    const tracks = example.tracks.map((t, i) => ({id: String(i + 1), album_id: "1", track: 1,
      title: "Song", artist: "Artist", length: 180, format: "FLAC", uploaded_at: "2022-01-01", ...t}));
    const result = p.json(`(() => {const s = trashSuggestion([{tracks: ${JSON.stringify(tracks)}}]); return {remove: s.remove, choices: [...s.choices.values()], manual: [...s.choices].filter(([, t]) => t.choice === "manual").map(([id]) => id)};})()`);
    assert.deepEqual(result.remove, example.remove, example.name);
    assert.deepEqual(result.manual, example.manual, example.name);
    assert.deepEqual(result.choices, example.choices, example.name);
  }
});

function duplicatePreview() {
  const tracks = [
    {id: "100", title: '<Song "edit">', artist: "Artist", length: 180, format: "FLAC", uploaded_at: "2022-01-01", choice: "trash", status: "pending", reason: "Older upload in this format. Titles differ; compare versions before confirming."},
    {id: "101", title: "Song (Edit)", artist: "Artist", length: 180, format: "FLAC", uploaded_at: "2026-01-01", choice: "keep", status: "retained", reason: "Newest upload in this format."},
  ];
  return {id: "draft", state: "preview", error: "", excluded: [], scanned: 573, tracks: 1, manual: 3,
    albums: 1, offset: 0, counts: {pending: 1}, batch_tracks: 200, batch_albums: 20,
    groups: [{id: "1", album: "Album", artist: "Artist", positions: [{disc: 1, number: 1, tracks}]}],
    selection: [{id: "100", group: "1"}]};
}

test("cleanup filters and a manual album selection hide random playback; card play stays explicit", async () => {
  const p = livePage(); await settle();
  for (const filter of ["genre", "year", "duplicates", "small", "combined", "cover", "edition"]) {
    p.nodes.get("#filter").value = filter; p.run("render()");
    assert.equal(p.nodes.get("#albums-random").hidden, true, filter);
  }
  p.nodes.get("#filter").value = "all"; p.run("render()");
  assert.equal(p.nodes.get("#albums-random").hidden, false);
  p.run('state.selected.add("1"); render()');
  assert.equal(p.nodes.get("#albums-random").hidden, true);
  const count = p.requests.length;
  await p.nodes.get("#albums-random").emit("click");
  assert.equal(p.requests.length, count);
  p.run('state.selected.clear(); render()');
  const source = p.location.hash, entries = p.history.length;
  await p.click({"[data-card-play]": {dataset: {cardPlay: "1"}}});
  assert.equal(p.run("String(player.album.id)"), "1");
  assert.equal(p.run("player.index"), 0);
  assert.equal(p.run("player.queue.length"), 5);
  assert.equal(p.location.hash, source); assert.equal(p.history.length, entries);
  assert.match(p.run('gridView(albumShelf())'), /album-card-actions.*data-card-play=/);
  assert.match(p.run('listView(albumShelf())'), /data-card-play=/);
  assert.match(p.run('browseAlbumCard(albumShelf()[0])'), /data-card-play=/);
});

test("direct album play loads only its discs and clearing the queue cancels a late response", async () => {
  const p = livePage(); await settle();
  const album = p.json('state.details.get("1")'); p.run('state.details.delete("1")');
  let resolve;
  const reads = [];
  p.setFetch((url) => { reads.push(url); return new Promise(done => { resolve = done; }); });
  const pending = p.run('playCardAlbum("1")'); await settle();
  assert.deepEqual(reads, ["/api/albums?ids=1"]);
  p.run("stopPlayer()"); resolve({ok:true, json:async()=>({albums:[album]})}); await pending;
  assert.equal(p.run("player.queue.length"), 0);
  assert.equal(p.nodes.get("#audio").src, undefined);
});

test("filtered album overview selects across artists and pages, reviewing only explicit selections", async () => {
  const p = livePage(); await settle();
  p.run(`useLocal(Array.from({length:26},(_,i)=>({id:String(i+1),name:"Album "+i,artist:"Artist "+i,year:1985+i,disc:1,
    tracks:Array.from({length:i===25?3:2},(_,n)=>({id:String(i*10+n+100),title:"Song "+n,artist:"Artist "+i,track:n+1,genres:["Rock"]}))})),"live");
    state.artist=null; state.selected.clear(); state.screen="albums"; $("#filter").value="small"; $("#sort").value="year"; render()`);
  assert.equal(p.run("filteredAlbums().length"), 25);
  assert.match(p.nodes.get("#albums").innerHTML, /data-select="1"/);
  assert.doesNotMatch(p.nodes.get("#albums").innerHTML, /data-select="25"|data-select="26"/);
  await p.change({matches:s=>s==="[data-select]",checked:true,dataset:{select:"1"}});
  p.run('state.page=1; render()');
  assert.match(p.nodes.get("#albums").innerHTML, /data-select="25"/);
  await p.change({matches:s=>s==="[data-select]",checked:true,dataset:{select:"25"}});
  assert.deepEqual(p.json("[...state.selected]"), ["1","25"]);
  assert.equal(p.nodes.get("#selection-count").textContent, "2 albums selected");
  assert.equal(p.nodes.get("#trash-selection").disabled, false);
  assert.equal(p.nodes.get("#edit-selection").hidden, true);
  assert.match(p.run("listView(filteredAlbums())"), /col-check.*data-select="1"/);
  const reads = p.requests.length;
  await p.run('openEditor([...state.selected])');
  assert.equal(p.nodes.get("#editor").open, undefined);
  assert.equal(p.requests.length, reads, "Mixed-artist metadata editing remains blocked");
  p.nodes.get("#filter").value="genre"; p.run("render()");
  assert.match(p.nodes.get("#selection-count").textContent, /2 outside current results/);
  await p.run("reviewSelectedAlbumTrash()");
  assert.deepEqual(p.json("selectedAlbumsTrash.groups.map(g=>g.id)"), ["1","25"]);
  assert.deepEqual(p.json("selectedAlbumsTrash.groups.map(g=>g.artist)"), ["Artist 0","Artist 24"]);
  assert.match(p.nodes.get("#trash-content").innerHTML, /2 albums · 4 tracks/);
  assert.equal(p.requests.length, reads, "Only the chosen cached albums are reviewed; nothing is sent");
  await p.nodes.get("#clear-selection").emit("click");
  assert.equal(p.run("state.selected.size"), 0);
  p.run('state.mode="demo"; render()');
  assert.doesNotMatch(p.run("gridView(albumShelf())"), /data-select=/);
  assert.doesNotMatch(p.run("listView(albumShelf())"), /col-check/);
  assert.equal(p.nodes.get("#trash-selection").hidden, true);
});

test("selected album trash reviews complete tracks, checks read-back and preserves unrelated playback", async () => {
  const p = livePage(); await settle();
  p.run('state.artist="Pink Floyd"; state.selected=new Set(["1","2"]); playTracks(state.details.get("3")); render()');
  const audio = p.nodes.get("#audio").src, queue = p.json("player.queue");
  const albumsAfter = p.json('state.albums.filter(a=>!["1","2"].includes(a.id))');
  const rows = p.json('[...state.details.get("1").tracks,...state.details.get("2").tracks].map(t=>({kind:"track",id:t.id,label:t.title,status:"saved",fields:["trash"]}))');
  const calls = [];
  p.setFetch(async (url, options) => {
    calls.push({url,body:options.body ? JSON.parse(options.body) : null});
    return {ok:true,json:async()=>url === "/api/trash/albums" ? {job:"trash-albums",results:rows.map(t=>({...t,status:"sent"}))}
      : {state:"done",results:rows,albums:albumsAfter}};
  });
  await p.run("reviewSelectedAlbumTrash()");
  assert.equal(p.run('document.activeElement === $("#selected-trash-cancel")'), true);
  assert.equal(calls.length, 0);
  assert.match(p.nodes.get("#trash-content").innerHTML, /2 albums · 15 tracks/);
  assert.match(p.nodes.get("#trash-content").innerHTML, /Wish You Were Here/);
  const pending = p.run("trashSelectedAlbums()"); await settle(); p.flushTimers(2000); await pending;
  assert.deepEqual(calls.map(c=>c.url), ["/api/trash/albums","/api/jobs/trash-albums"]);
  assert.equal(calls[0].body.approved, true);
  assert.equal(calls[0].body.albums.flatMap(a=>a.tracks).length, 15);
  assert.equal(p.run("state.selected.size"), 0);
  assert.equal(p.run("state.history[0].status"), "saved");
  assert.equal(p.run("state.history[0].trash"), true);
  assert.match(p.nodes.get("#selected-trash-status").textContent, /All selected albums confirmed/);
  assert.equal(p.nodes.get("#audio").src, audio); assert.deepEqual(p.json("player.queue"), queue);
});

test("selected album batches bound complete sets without splitting a reviewed album", async () => {
  const p = livePage(); await settle();
  const sizes = p.json('selectedAlbumTrashBatches(Array.from({length:21},(_,i)=>({id:i,discs:[{tracks:Array(30).fill({id:i})}]}))).map(batch=>batch.length)');
  assert.deepEqual(sizes, [16,5]);
  const albums = p.json('selectedAlbumTrashBatches(Array.from({length:21},(_,i)=>({id:i,discs:[{tracks:[{id:i}]}]}))).map(batch=>batch.length)');
  assert.deepEqual(albums, [20,1]);
  assert.throws(()=>p.run('selectedAlbumTrashBatches([{discs:[{tracks:Array(501).fill({id:1})}]}])'), /more than 500 tracks/);
});

test("selected album trash stops after unconfirmed results and rejects late replies after library replacement", async () => {
  const p = livePage(); await settle();
  p.run('useLocal(Array.from({length:21},(_,i)=>({id:String(i+1),name:"Album "+i,artist:"A",year:1985,disc:1,tracks:[{id:String(i+100),title:"Song",artist:"A",track:1,genres:["Rock"]}]})),"demo"); state.mode="live"; state.artist="A"; state.selected=new Set(state.albums.map(a=>a.id))');
  p.run("const selectedTrashFixture = [...state.details.values()].map(d=>structuredClone(d))");
  await p.run("reviewSelectedAlbumTrash()");
  const calls = [];
  p.setFetch(async (url, options) => {
    calls.push(url);
    return {ok:true,json:async()=> options.body ? {job:"partial",results:[]}
      : {state:"done",albums:p.json("state.albums"),results:p.json('selectedAlbumsTrash.groups.slice(0,20).flatMap(g=>g.discs.flatMap(d=>d.tracks.map(t=>({kind:"track",id:t.id,label:t.title,fields:["trash"],status:"unverified"}))))')}};
  });
  const pending = p.run("trashSelectedAlbums()"); await settle(); p.flushTimers(2000); await pending;
  assert.deepEqual(calls, ["/api/trash/albums","/api/jobs/partial"]);
  assert.match(p.nodes.get("#selected-trash-status").textContent, /could not be fully confirmed/);
  assert.equal(p.run("state.selected.size"), 21);
  p.run('$("#trash-review").close(); $("#results").close(); state.details = new Map(selectedTrashFixture.map(d=>[String(d.id),d]))');
  await p.run("reviewSelectedAlbumTrash()");
  let resolve;
  p.setFetch(()=>new Promise(done=>{resolve=done;}));
  const late = p.run("trashSelectedAlbums()"); await settle();
  p.run('useLocal(demoLibrary(), "demo")');
  resolve({ok:true,json:async()=>({job:"old",results:[]})}); await late;
  assert.equal(p.run("selectedAlbumsTrash.groups"), null);
  assert.equal(p.run("saving"), false);
  assert.equal(p.nodes.get("#trash-review").open, false);
});

test("bulk duplicate cleanup opens read-only, analyses explicitly and requires adjustable review", async () => {
  const p = livePage(); await settle();
  p.run('playTracks(state.details.get("1")); $("#filter").value = "duplicates"; render()');
  assert.equal(p.nodes.get("#duplicate-cleanup-open").hidden, false);
  const source = p.nodes.get("#audio").src, queue = p.json("player.queue"), entries = p.history.length;
  const data = duplicatePreview(), calls = [];
  p.setFetch(async (url, options) => {
    calls.push({url, body: options.body ? JSON.parse(options.body) : null});
    return {ok: true, json: async () => url === "/api/duplicate-cleanup/preview" ? data
      : url === "/api/duplicate-cleanup/start" ? {...data, state: "running"} : {state: "empty"}};
  });
  await p.nodes.get("#duplicate-cleanup-open").emit("click");
  assert.deepEqual(calls.map(c => c.url), ["/api/duplicate-cleanup?offset=0&limit=10"]);
  await p.run('duplicateCleanupAction("preview")');
  assert.match(p.nodes.get("#duplicate-cleanup-content").innerHTML, /573 duplicate albums/);
  assert.match(p.nodes.get("#duplicate-cleanup-content").innerHTML, /&lt;Song &quot;edit&quot;&gt;/);
  assert.match(p.nodes.get("#duplicate-cleanup-content").innerHTML, /Titles differ/);
  assert.equal(p.nodes.get("#duplicate-cleanup-start").disabled, true);
  await p.run('duplicateCleanupAction("start")');
  assert.equal(calls.length, 2);
  await p.nodes.get("#duplicate-cleanup").emit("change", {target: {dataset: {duplicateCopy: "100"}, checked: false}});
  assert.deepEqual(p.json("[...duplicateCleanupView.excluded]"), ["100"]);
  assert.match(p.nodes.get("#duplicate-cleanup-selected").textContent, /0 copies/);
  await p.nodes.get("#duplicate-cleanup").emit("change", {target: {dataset: {duplicateAlbum: "1"}, checked: true}});
  await p.nodes.get("#duplicate-cleanup").emit("change", {target: {id: "duplicate-cleanup-approved", checked: true}});
  assert.equal(p.nodes.get("#duplicate-cleanup-start").disabled, false);
  await p.run('duplicateCleanupAction("start")');
  assert.deepEqual(calls.at(-1), {url: "/api/duplicate-cleanup/start", body: {id: "draft", excluded: [], approved: true}});
  assert.equal(p.nodes.get("#audio").src, source);
  assert.deepEqual(p.json("player.queue"), queue);
  assert.equal(p.history.length, entries);
  assert.equal(p.run('currentHelpContext()'), "duplicate-cleanup");
  p.run('$("#filter").value = "all"; render()');
  assert.equal(p.nodes.get("#duplicate-cleanup-open").hidden, true);
});

test("bulk selection changes revoke approval and late results cannot cross library replacements", async () => {
  const p = livePage(); await settle();
  const data = duplicatePreview();
  p.run(`duplicateCleanupView.data = ${JSON.stringify(data)}; duplicateCleanupView.approved = true; renderDuplicateCleanup()`);
  await p.nodes.get("#duplicate-cleanup").emit("change", {target: {dataset: {duplicateCopy: "100"}, checked: false}});
  assert.equal(p.run("duplicateCleanupView.approved"), false);
  assert.equal(p.nodes.get("#duplicate-cleanup-start").disabled, true);
  let resolve;
  p.setFetch(() => new Promise(done => { resolve = done; }));
  const pending = p.run("fetchDuplicateCleanup()"); await settle();
  p.run('useLocal(demoLibrary(), "demo")');
  resolve({ok: true, json: async () => data}); await pending;
  assert.equal(p.run("duplicateCleanupView.data"), null);
  assert.equal(p.run("duplicateCleanupView.busy"), false);
  assert.equal(p.run('$("#duplicate-cleanup").open'), undefined);
});

test('Help starts only on request; completing every topic preserves playback and history', async () => {
  const p = livePage(); await settle();
  p.run('playTracks(state.details.get("1"))');
  const queue = p.json('player.queue'), audio = p.nodes.get('#audio');
  const source = audio.src, hash = p.location.hash, entries = p.history.length;
  const requests = p.requests.length;
  assert.equal(!!p.nodes.get('#help-dialog')?.open, false);
  p.run('$("#help-button").focus()');
  await p.click({'#help-button': {}});
  assert.equal(p.nodes.get('#help-dialog').open, true);
  assert.equal(p.run('helpTour.topic'), 'artists');
  assert.doesNotMatch(p.json('helpTour.content').steps.flat().join(' '), /1001|playlist|Analyse/);
  await p.click({'#help-close': {}});
  for (const topic of p.json('Object.keys(HELP_TOPICS)')) {
    p.run(`openHelp(${JSON.stringify(topic)})`);
    assert.equal(p.nodes.get('#help-dialog').open, true);
    for (let i = 0; i < p.run(`HELP_TOPICS[${JSON.stringify(topic)}].steps.length`); i++) {
      assert.equal(p.run('helpTour.index'), i);
      await p.click({'#help-next': {}});
    }
    assert.equal(p.nodes.get('#help-dialog').open, false);
  }
  assert.equal(audio.src, source);
  assert.equal(audio.paused, false);
  assert.deepEqual(p.json('player.queue'), queue);
  assert.equal(p.location.hash, hash);
  assert.equal(p.history.length, entries);
  assert.equal(p.requests.length, requests, 'Tours do not fetch, analyse, change settings or write');
});

test('Help above an editor preserves the draft and returns focus on Escape', async () => {
  const p = page(); await settle();
  await p.run('openEditor([state.albums[0].id])');
  p.run('editing.trackPatches[String(editing.originals[0].tracks[0].id)] = {title: "My unsaved title"}; $("#review-button").focus(); openHelp("editing")');
  const draft = p.json('editing'), requests = p.requests.length;
  await p.click({'#help-next': {}});
  assert.match(p.nodes.get('#help-hint').textContent, /album editor/);
  await p.click({'#help-prev': {}});
  assert.equal(p.run('helpTour.index'), 0);
  await p.emitDocument('keydown', {key: 'Escape', preventDefault() { this.defaultPrevented = true; }, stopImmediatePropagation() {}});
  assert.equal(p.nodes.get('#help-dialog').open, false);
  assert.equal(p.nodes.get('#editor').open, true);
  assert.equal(p.run('document.activeElement === $("#review-button")'), true);
  assert.deepEqual(p.json('editing'), draft);
  assert.equal(p.requests.length, requests);
});

test('Help closes on navigation and library replacement without enabling optional features', async () => {
  const p = page(); await settle();
  p.run('openHelp("guide"); showScreen("albums")');
  assert.equal(p.nodes.get('#help-dialog').open, false);
  assert.equal(p.run('albumGuide.enabled'), false);
  p.run('openHelp("artists"); useLocal([...state.details.values()], "demo")');
  assert.equal(p.nodes.get('#help-dialog').open, false);
  assert.equal(p.run('albumGuide.enabled'), false);
  assert.equal(p.requests.filter(r => r.options?.method === 'POST').length, 0);
});

test('the question mark selects only the current page or dialog help', async () => {
  const p = page(); await settle();
  const requests = p.requests.length;
  for (const [screen, context] of [['artists', 'artists'], ['albums', 'albums'], ['album', 'album'],
    ['tracks', 'tracks'], ['favourites', 'favourites'], ['album-favourites', 'album-favourites'], ['artist-favourites', 'artist-favourites'],
    ['playlists', 'playlists'], ['recently-played', 'recently-played'], ['overview', 'overview'],
    ['album-guide', 'guide'], ['browse', 'browse']]) {
    p.run(`state.screen = ${JSON.stringify(screen)}`);
    await p.click({'#help-button': {}});
    assert.equal(p.run('helpTour.topic'), context);
    if (screen !== 'album-guide') assert.doesNotMatch(p.json('helpTour.content').steps.flat().join(' '), /1001/);
    await p.click({'#help-close': {}});
  }
  p.run('state.screen = "playlists"; collectionsView.playlist = "25"; openHelp()');
  assert.equal(p.run('helpTour.topic'), 'playlist');
  p.run('closeHelp(); collectionsView.data={is_folder:true}; openHelp()');
  assert.equal(p.run('helpTour.topic'), 'playlist-folder');
  p.run('closeHelp(); $("#playlist-dialog").showModal(); openHelp()');
  assert.equal(p.run('helpTour.topic'), 'playlist-review');
  p.run('closeHelp(); $("#playlist-dialog").close(); art.target={target:"playlist"}; $("#artwork").showModal(); openHelp()');
  assert.equal(p.run('helpTour.topic'), 'playlist-cover');
  p.run('closeHelp(); $("#artwork").close(); $("#editor").showModal(); openHelp()');
  assert.equal(p.run('helpTour.topic'), 'editing');
  p.run('closeHelp(); $("#review").showModal(); openHelp()');
  assert.equal(p.run('helpTour.topic'), 'review');
  p.run('closeHelp(); $("#review").close(); openSettings(); openHelp()');
  assert.equal(p.run('helpTour.topic'), 'settings');
  p.run('closeHelp(); closeSettings(); $("#editor").close(); $("#guide-link-dialog").showModal(); openHelp()');
  assert.equal(p.run('helpTour.topic'), 'guide-link');
  assert.equal(p.requests.length, requests);
  const html = readFileSync(path.join(staticDir, 'index.html'), 'utf8');
  assert.match(html, /id="help-button"[^>]*aria-label="Help for this page"[^>]*>\?<\/button>/);
  assert.doesNotMatch(html, /help-topics|help-topic-list|help-all|>\? Help</);
});

test('Help positioning keeps the card inside small and large viewports', () => {
  const p = page();
  for (const [width, height] of [[390, 700], [1265, 900]]) {
    const card = {width: Math.min(410, width - 24), height: 330};
    for (const rect of [null, {left: 10, right: width - 10, top: 10, bottom: 55},
      {left: 10, right: 220, top: height - 70, bottom: height - 10}]) {
      const pos = p.json(`helpCardPosition(${JSON.stringify(rect)}, ${JSON.stringify(card)}, ${width}, ${height})`);
      assert.ok(pos.left >= 12 && pos.top >= 12);
      assert.ok(pos.left + card.width <= width - 12);
      assert.ok(pos.top + card.height <= height - 12);
    }
  }
});

test('Help keeps forward and reverse Tab focus inside its visible controls', async () => {
  const p = page(); await settle();
  p.run(`openHelp("artists");
    const helpControls = [$("#help-close"), $("#help-next")];
    for (const node of helpControls) node.getClientRects = () => [{}];
    document.querySelectorAll = selector => selector === "#help-card button:not([disabled])" ? helpControls : [];
    $("#help-next").focus()`);
  let prevented = false;
  const event = {key: 'Tab', preventDefault() { prevented = true; }};
  await p.emitDocument('keydown', event);
  assert.equal(prevented, true);
  assert.equal(p.run('document.activeElement === $("#help-close")'), true);
  await p.emitDocument('keydown', {...event, shiftKey: true});
  assert.equal(p.run('document.activeElement === $("#help-next")'), true);
});

function guideReport(p) {
  return {enabled: true, state: 'ready', revision: 'reference-v1', lastmodified: 'library-v1',
    total: 1001, counts: {found: 1, possible: 1, missing: 999},
    entries: [
      {id: 1, album: 'Reference title', artist: 'Reference artist', year: 1980, status: 'found', album_ids: [p.run('state.albums[0].id')]},
      {id: 2, album: 'Maybe <script>', artist: 'Another artist', year: 1990, status: 'possible', album_ids: [p.run('state.albums[1].id')]},
      {id: 3, album: 'Missing album', artist: 'Absent artist', year: 2000, status: 'missing', album_ids: []},
    ]};
}

test('1001 Albums is off by default; enabling only shows navigation, analysis is explicit', async () => {
  const p = livePage(); await settle();
  assert.equal(p.nodes.get('#show-album-guide').hidden, true);
  p.run('lookup.sources = [{name:"musicbrainz",label:"MusicBrainz",enabled:true}]; openSettings()');
  assert.match(p.nodes.get('#settings-content').innerHTML, /name="album_guide" > Enable 1001 Albums/);
  p.setFetch((url, options) => {
    if (url === '/api/settings') {
      assert.equal(JSON.parse(options.body).album_guide, true);
      return {ok: true, json: async () => ({sources: [], album_guide: true, auto_lookup: false})};
    }
    assert.equal(url, '/api/album-guide');
    assert.equal(options?.method || 'GET', 'GET');
    return {ok: true, json: async () => ({enabled: true, state: 'empty'})};
  });
  await p.run('saveSettings({elements:{auto_lookup:{checked:false},auto_updates:{checked:false},album_guide:{checked:true}},querySelectorAll:()=>[]})');
  assert.equal(p.nodes.get('#show-album-guide').hidden, false);
  assert.equal(p.requests.filter(r => r.url.startsWith('/api/album-guide')).length, 0);
  p.run('showAlbumGuide()'); await settle();
  assert.equal(p.location.hash, '#/album-guide');
  assert.match(p.nodes.get('#guide-note').textContent, /only when you press/);
  assert.equal(p.requests.filter(r => r.url.endsWith('/analyse')).length, 0);
  const report = guideReport(p);
  p.setFetch((url, options) => {
    assert.equal(url, '/api/album-guide/analyse');
    assert.equal(options.method, 'POST');
    return {ok: true, json: async () => report};
  });
  await p.nodes.get('#guide-analyse').emit('click'); await settle();
  assert.match(p.nodes.get('#guide-results').textContent, /1 of 1,001 albums found/);
  assert.match(p.nodes.get('#guide-list').innerHTML, /Reference title/);
  assert.doesNotMatch(p.nodes.get('#guide-list').innerHTML, /Missing album|Maybe/);
});

test('guide results filter locally, escape text and preserve search on Back without disturbing audio', async () => {
  const p = livePage(); await settle();
  const report = guideReport(p);
  p.setFetch(url => { assert.equal(url, '/api/album-guide'); return {ok: true, json: async () => report}; });
  p.run('applyAlbumGuideSettings({album_guide:true}); playTracks(state.details.get(state.albums[0].id)); showAlbumGuide()'); await settle();
  const queue = p.json('player.queue'), src = p.nodes.get('#audio').src;
  p.nodes.get('#guide-filter').value = 'possible'; await p.nodes.get('#guide-filter').emit('change');
  assert.match(p.nodes.get('#guide-list').innerHTML, /Possible match|Maybe &lt;script&gt;/);
  assert.doesNotMatch(p.nodes.get('#guide-list').innerHTML, /<script>|data-queue-album/);
  p.nodes.get('#guide-search').value = 'Maybe'; await p.nodes.get('#guide-search').emit('input');
  const before = p.requests.length;
  p.run('showScreen("albums"); render()');
  p.history.back(); await settle();
  assert.equal(p.location.hash, '#/album-guide');
  assert.equal(p.nodes.get('#guide-search').value, 'Maybe');
  assert.equal(p.nodes.get('#guide-filter').value, 'possible');
  assert.equal(p.requests.length, before);
  assert.deepEqual(p.json('player.queue'), queue);
  assert.equal(p.nodes.get('#audio').src, src);
  p.run('applyAlbumGuideSettings({album_guide:false})');
  assert.equal(p.nodes.get('#show-album-guide').hidden, true);
  assert.equal(p.run('state.screen'), 'artists');
  assert.equal(p.run('albumGuide.data'), null);
});

test('album background uses bundled French notes for visited-album matches with discovery disabled, escapes text and keeps playback', async () => {
  const p = livePage(); await settle();
  const report = guideReport(p), ref = report.entries[0];
  p.setAlbumNotesFetch(() => ({ok:true,json:async()=>({entries:[ref]})}));
  p.run('playTracks(state.details.get("1"))');
  const queue = p.json('player.queue'), source = p.nodes.get('#audio').src;
  p.setNotesFetch(() => ({ok: true, json: async () => ({schema: 1, entries: [
    {id: ref.id, album: ref.album, artist: ref.artist, text: '<script>alert(1)</script> & an album.',
      context: '<b>Reviewed title variant</b>',
      source_url: 'https://fr.wikipedia.org/wiki/An_Album'},
    {id: 50, album: 'Bad link', artist: 'Other', text: 'Unsafe', source_url: 'javascript:alert(1)'}]})}));
  await p.run('openAlbum("1")'); await settle();
  const panel = p.nodes.get('#album-guide-notes');
  assert.match(panel.innerHTML, /About this album|&lt;script&gt;alert/);
  assert.match(panel.innerHTML, /Wikipedia contributors|CC BY-SA/);
  assert.match(panel.innerHTML, /https:\/\/fr\.wikipedia\.org\/wiki\/An_Album/);
  assert.doesNotMatch(panel.innerHTML, /<script>|javascript:/);
  assert.match(panel.innerHTML, /&lt;b&gt;Reviewed title variant&lt;\/b&gt;/);
  assert.equal(panel.hidden, false);
  assert.deepEqual(p.json('player.queue'), queue);
  assert.equal(p.nodes.get('#audio').src, source);
  assert.equal(p.requests.filter(r => r.url === '/1001-album-notes.json').length, 1);
  assert.ok(p.requests.every(r => !/^https?:/.test(r.url)), 'Reading notes makes no external request');
  p.run('guideNoteAlbumEntry().entries = []; renderGuideAlbumNotes()');
  assert.equal(panel.hidden, true, 'Unconfirmed candidates never receive album text');
  p.run(`guideNoteAlbumEntry().entries = [${JSON.stringify(ref)}]; renderGuideAlbumNotes()`);
  assert.equal(panel.hidden, false);
  p.run('applyAlbumGuideSettings({album_guide:false})');
  assert.equal(panel.hidden, false, "Disabling discovery preserves album background text");
});

test('album note sources allow English and French Wikipedia without accepting lookalikes or credentials', async () => {
  const p = page(); await settle();
  const sources = ['https://en.wikipedia.org/wiki/Album', 'https://fr.wikipedia.org/wiki/Lam_Toro',
    'https://fr.wikipedia.org.evil.test/wiki/Album', 'https://user@fr.wikipedia.org/wiki/Album',
    'https://fr.wikipedia.org:8080/wiki/Album', 'http://fr.wikipedia.org/wiki/Album',
    'https://fr.wikipedia.org/wiki/Album#Other', 'https://fr.wikipedia.org/wiki/Album?other=1',
    'https://de.wikipedia.org/wiki/Album'];
  const data = {schema: 1, entries: sources.map((source_url, i) => ({id: i + 1, album: 'Album',
    artist: 'Artist', text: 'Reviewed adaptation.', source_url}))};
  assert.deepEqual(p.json(`Array.from(readGuideNotes(${JSON.stringify(data)}).keys())`), [1, 2]);
});

test('late album notes never repaint another page and opening an album never analyses the guide', async () => {
  const p = livePage(); await settle();
  const report = guideReport(p), ref = report.entries[0];
  p.setAlbumNotesFetch(() => ({ok:true,json:async()=>({entries:[ref]})}));
  let release;
  p.setNotesFetch(() => new Promise(resolve => { release = () => resolve({ok: true, json: async () => ({schema: 1,
    entries: [{...ref, text: 'Local background', source_url: 'https://en.wikipedia.org/wiki/Album'}]})}); }));
  p.run('applyAlbumGuideSettings({album_guide:true})');
  await p.run('openAlbum("1")'); await settle();
  assert.equal(p.requests.filter(r => r.url.startsWith('/api/album-guide/album?')).length, 1);
  assert.equal(p.requests.filter(r => r.url === '/api/album-guide').length, 0);
  assert.equal(typeof release, 'function');
  p.run('showScreen("albums"); $("#album-guide-notes").innerHTML = "unchanged"');
  release(); await settle();
  assert.equal(p.nodes.get('#album-guide-notes').innerHTML, 'unchanged');
  assert.equal(p.requests.filter(r => r.url.endsWith('/analyse') || r.options?.method === 'POST').length, 0);
});

test('guide matching display is remembered across browsers without changing links, filters or playback', async () => {
  const storage = {}, p = page({storage}); await settle();
  const report = guideReport(p);
  Object.assign(report.entries[0], {manual: true, manual_ids: ['1']});
  p.setFetch((url, options) => {
    if (url === '/api/settings') return {ok: true, json: async () => JSON.parse(options.body)};
    assert.equal(url, '/api/album-guide'); return {ok: true, json: async () => report};
  });
  p.run('state.mode = "live"; applyAlbumGuideSettings({album_guide:true}); playTracks(state.details.get("1")); showAlbumGuide()');
  await settle();
  const data = p.json('albumGuide.data'), queue = p.json('player.queue'), source = p.nodes.get('#audio').src;
  const count = p.requests.length;
  p.nodes.get('#guide-show-matching').checked = false;
  await p.nodes.get('#guide-show-matching').emit('change');
  assert.equal(p.nodes.get('#album-guide-page').classList.contains('guide-hide-matching'), true);
  assert.equal(storage['tagcast-guide-matching-details'], 'hidden');
  assert.deepEqual(p.json('albumGuide.data'), data);
  assert.equal(p.run('albumGuide.filter'), 'found');
  assert.deepEqual(p.json('player.queue'), queue);
  assert.equal(p.nodes.get('#audio').src, source);
  assert.equal(p.requests.length, count + 1);
  assert.deepEqual(JSON.parse(p.requests.at(-1).options.body), {guide_matching_details: false});
  const restored = page({storage}); await settle();
  assert.equal(restored.run('guideDisplay.matching'), false);
  const newPort = page(); await settle(); // A new origin has no localStorage preference.
  newPort.run('applyAlbumGuideSettings({album_guide:true, guide_matching_details:false})');
  assert.equal(newPort.nodes.get('#guide-show-matching').checked, false);
  assert.equal(newPort.nodes.get('#album-guide-page').classList.contains('guide-hide-matching'), true);
  p.nodes.get('#guide-show-matching').checked = true;
  await p.nodes.get('#guide-show-matching').emit('change');
  assert.equal(p.nodes.get('#album-guide-page').classList.contains('guide-hide-matching'), false);
  assert.match(p.nodes.get('#guide-list').innerHTML, /Linked by you|data-guide-unlink/);
  assert.equal(p.requests.length, count + 2);
  assert.deepEqual(JSON.parse(p.requests.at(-1).options.body), {guide_matching_details: true});
  assert.equal(p.requests.filter(r => r.url.includes('/analyse') || r.url.includes('/link')).length, 0);
});

test('rapid matching-detail choices save in order and late settings cannot undo the final choice', async () => {
  const p = page(); await settle();
  const saves = []; let release;
  p.setFetch((url, options) => {
    assert.equal(url, '/api/settings');
    const value = JSON.parse(options.body).guide_matching_details;
    saves.push(value);
    return new Promise(resolve => { release = () => resolve({ok: true, json: async () => ({guide_matching_details: value})}); });
  });
  p.nodes.get('#guide-show-matching').checked = false;
  const first = p.nodes.get('#guide-show-matching').emit('change'); await settle();
  p.nodes.get('#guide-show-matching').checked = true;
  const last = p.nodes.get('#guide-show-matching').emit('change'); await settle();
  assert.deepEqual(saves, [false]);
  p.run('applyAlbumGuideSettings({album_guide:true, guide_matching_details:false})');
  assert.equal(p.nodes.get('#guide-show-matching').checked, true);
  release(); await first; await settle();
  assert.deepEqual(saves, [false, true]);
  release(); await last;
  assert.equal(p.run('guideDisplay.matching'), true);
  p.setFetch(() => { throw Error('Server unavailable'); });
  p.nodes.get('#guide-show-matching').checked = false;
  await p.nodes.get('#guide-show-matching').emit('change');
  assert.equal(p.nodes.get('#guide-show-matching').checked, false);
  assert.match(p.nodes.get('#toast').textContent, /could not remember.*Server unavailable/);
});

test('guide suppresses disabled or replaced-library responses and explains stale results without rescanning', async () => {
  const p = livePage(); await settle();
  p.run('applyAlbumGuideSettings({album_guide:true})');
  p.setFetch(() => ({ok: true, json: async () => ({enabled: true, state: 'stale', total: 1001})}));
  p.run('showAlbumGuide()'); await settle();
  assert.match(p.nodes.get('#guide-note').textContent, /changed.*Analyse again/);
  assert.equal(p.requests.filter(r => r.url.endsWith('/analyse')).length, 0);
  let release;
  const report = guideReport(p);
  p.setFetch(() => new Promise(resolve => { release = () => resolve({ok: true, json: async () => report}); }));
  const pending = p.run('loadAlbumGuide(true)');
  p.run('applyAlbumGuideSettings({album_guide:false})'); release(); await pending;
  assert.equal(p.run('albumGuide.data'), null);
  assert.equal(p.nodes.get('#show-album-guide').hidden, true);
  p.run('applyAlbumGuideSettings({album_guide:true}); albumGuide.details = state.details');
  const next = p.run('loadAlbumGuide(true)');
  p.run('useLocal(demoLibrary(), "demo")'); release(); await next;
  assert.equal(p.run('albumGuide.data'), null);
  assert.equal(p.run('albumGuide.loading'), false);
  assert.equal(p.requests.filter(r => r.url.startsWith('/api/albums')).length, 0);
});

test('guide merges matching discs into one edition and paginates list entries rather than editions', async () => {
  const p = livePage(); await settle();
  p.run(`const one = state.albums[0]; state.albums = [
    {...one, id:"1", disc:1, year:1980, upload_dates:["2020-01-01"]},
    {...one, id:"2", disc:2, year:1980, upload_dates:["2020-01-01"]},
    {...one, id:"3", disc:1, year:2020, upload_dates:["2021-01-01"]}];
    applyAlbumGuideSettings({album_guide:true})`);
  const report = {enabled:true, state:'ready', total:25, counts:{found:25,possible:0,missing:0},
    entries: Array.from({length:25}, (_,i) => ({id:i+1, album:'Reference '+i, artist:'Artist', year:1980, status:'found', album_ids:['1','2','3']}))};
  p.setFetch(() => ({ok: true, json: async () => report}));
  p.run('showAlbumGuide()'); await settle();
  assert.equal((p.nodes.get('#guide-list').innerHTML.match(/class="album-card guide-card"/g)||[]).length,24);
  assert.match(p.nodes.get('#guide-list').innerHTML, /Edition 2 \(2020\)/);
  assert.doesNotMatch(p.nodes.get('#guide-list').innerHTML, /Edition 3/);
  assert.match(p.nodes.get('#guide-pagination').innerHTML, /Page 1 of 2/);
});

test('guide confirms candidates, searches summaries locally, and undoes links without changing playback', async () => {
  const p = livePage(); await settle();
  const report = guideReport(p);
  p.setFetch((url, options) => {
    if (url === '/api/album-guide') return {ok: true, json: async () => report};
    assert.equal(url, '/api/album-guide/link');
    const body = JSON.parse(options.body), entry = report.entries.find(e => e.id === body.entry_id);
    assert.deepEqual(body.before, entry.manual_ids || []);
    assert.equal(body.revision, 'reference-v1'); assert.equal(body.lastmodified, 'library-v1');
    entry.manual = body.album_ids.length > 0; entry.manual_ids = body.album_ids;
    entry.album_ids = body.album_ids.length ? body.album_ids : [p.run('state.albums[1].id')];
    entry.status = body.album_ids.length ? 'found' : 'possible';
    report.counts = {found: entry.manual ? 2 : 1, possible: entry.manual ? 0 : 1, missing: 999};
    return {ok: true, json: async () => report};
  });
  p.run('applyAlbumGuideSettings({album_guide:true}); playTracks(state.details.get(state.albums[0].id)); showAlbumGuide()'); await settle();
  const queue = p.json('player.queue'), src = p.nodes.get('#audio').src, history = p.history.length;
  p.nodes.get('#guide-filter').value = 'possible'; await p.nodes.get('#guide-filter').emit('change');
  assert.match(p.nodes.get('#guide-list').innerHTML, /Confirm match…/);
  await p.click({'[data-guide-link]': {dataset: {guideLink: '2'}}});
  assert.equal(p.nodes.get('#guide-link-dialog').open, true);
  assert.equal(p.nodes.get('#guide-link-reference').textContent, 'Another artist · Maybe <script> (1990)');
  assert.match(p.nodes.get('#guide-link-choices').innerHTML, /Use this album/);
  const requests = p.requests.length;
  p.nodes.get('#guide-link-search').value = p.run('state.albums[2].name');
  await p.nodes.get('#guide-link-search').emit('input');
  assert.match(p.nodes.get('#guide-link-choices').innerHTML, /data-guide-pick/);
  assert.equal(p.requests.length, requests, 'Search only uses loaded album summaries');
  await p.click({'[data-guide-pick]': {dataset: {guidePick: p.run('String(state.albums[2].id)')}}}); await settle();
  assert.equal(p.nodes.get('#guide-link-dialog').open, false);
  assert.match(p.nodes.get('#guide-results').textContent, /2 of 1,001/);
  p.nodes.get('#guide-filter').value = 'found'; await p.nodes.get('#guide-filter').emit('change');
  assert.match(p.nodes.get('#guide-list').innerHTML, /Linked by you|Undo link/);
  await p.click({'[data-guide-unlink]': {dataset: {guideUnlink: '2'}}}); await settle();
  assert.match(p.nodes.get('#guide-results').textContent, /1 of 1,001/);
  p.run('openGuideLink(3)');
  assert.match(p.nodes.get('#guide-link-choices').innerHTML, /Search your library/);
  p.run('guideLink.focus = null');
  p.nodes.get('#guide-link-dialog').close(); await p.nodes.get('#guide-link-dialog').emit('close');
  assert.equal(p.run('guideLink.entry'), null);
  assert.equal(p.run('document.activeElement === $("#guide-analyse")'), true);
  assert.equal(p.history.length, history);
  assert.deepEqual(p.json('player.queue'), queue); assert.equal(p.nodes.get('#audio').src, src);
  assert.equal(p.requests.filter(r => r.url.startsWith('/api/albums')).length, 0);
});

test('guide ignores late manual-link results after disabling or replacing the library', async () => {
  const p = livePage(); await settle();
  const report = guideReport(p);
  p.setFetch(() => ({ok: true, json: async () => report}));
  p.run('applyAlbumGuideSettings({album_guide:true}); showAlbumGuide()'); await settle();
  let release;
  p.setFetch(() => new Promise(resolve => { release = () => resolve({ok: true, json: async () => report}); }));
  p.run('openGuideLink(2)');
  const pending = p.run('saveGuideLink(2, [String(state.albums[1].id)])');
  assert.equal(p.nodes.get('#guide-analyse').disabled, true);
  p.run('applyAlbumGuideSettings({album_guide:false})'); release(); await pending;
  assert.equal(p.run('albumGuide.data'), null); assert.equal(p.run('guideLink.entry'), null);
  assert.equal(p.nodes.get('#guide-link-dialog').open, false);
  p.setFetch(() => ({ok: true, json: async () => report}));
  p.run('applyAlbumGuideSettings({album_guide:true}); showAlbumGuide()'); await settle();
  p.setFetch(() => new Promise(resolve => { release = () => resolve({ok: true, json: async () => report}); }));
  const second = p.run('saveGuideLink(3, [String(state.albums[0].id)])');
  p.run('useLocal(demoLibrary(), "demo")'); release(); await second;
  assert.equal(p.run('albumGuide.data'), null); assert.equal(p.run('guideLink.busy'), false);
});

test('guide combines compact decade chips with reference-year sorting before paging and restores them on Back', async () => {
  const p = livePage(); await settle();
  const report = guideReport(p);
  report.entries = Array.from({length: 30}, (_, i) => ({...report.entries[0], id:i+1,
    album:`Book album ${i+1}`, year:1980 + i % 10}));
  report.entries.push({...report.entries[0], id:31, album:'Nineties album', year:1991});
  p.setFetch(url => { assert.equal(url, '/api/album-guide'); return {ok:true, json:async () => report}; });
  p.run('applyAlbumGuideSettings({album_guide:true}); playTracks(state.details.get(state.albums[0].id)); showAlbumGuide()'); await settle();
  const count = p.requests.length, queue = p.json('player.queue'), src = p.nodes.get('#audio').src;
  assert.match(p.nodes.get('#guide-decades').innerHTML, /All decades.*1980s.*1990s/);
  await p.click({'[data-guide-decade]': {dataset:{guideDecade:'1980'}}});
  p.nodes.get('#guide-sort').value = 'year-desc'; await p.nodes.get('#guide-sort').emit('change');
  const html = p.nodes.get('#guide-list').innerHTML;
  assert.match(html, /Book album 10/); assert.doesNotMatch(html, /Nineties album/);
  assert.ok(html.indexOf('Book album 10</span>') < html.indexOf('Book album 9</span>'));
  assert.match(p.nodes.get('#guide-pagination').innerHTML, /Page 1 of 2/);
  p.run('showScreen("albums"); render()'); p.history.back(); await settle();
  assert.equal(p.run('albumGuide.decade'), '1980'); assert.equal(p.run('albumGuide.sort'), 'year-desc');
  assert.equal(p.nodes.get('#guide-sort').value, 'year-desc');
  assert.match(p.nodes.get('#guide-decades').innerHTML, /data-guide-decade="1980" aria-pressed="true"/);
  p.nodes.get('#guide-sort').value = 'year-asc'; await p.nodes.get('#guide-sort').emit('change');
  assert.ok(p.nodes.get('#guide-list').innerHTML.indexOf('Book album 1</span>') < p.nodes.get('#guide-list').innerHTML.indexOf('Book album 2</span>'));
  await p.click({'[data-guide-decade]': {dataset:{guideDecade:'all'}}});
  p.nodes.get('#guide-sort').value = 'year-desc'; await p.nodes.get('#guide-sort').emit('change');
  assert.match(p.nodes.get('#guide-list').innerHTML, /Nineties album/);
  assert.equal(p.requests.length, count); assert.deepEqual(p.json('player.queue'), queue);
  assert.equal(p.nodes.get('#audio').src, src);
});

test('an older running server explains that manual linking needs a restart and keeps the chooser open', async () => {
  const p = livePage(); await settle(); const report = guideReport(p);
  p.setFetch(() => ({ok:true, json:async () => report}));
  p.run('applyAlbumGuideSettings({album_guide:true}); showAlbumGuide()'); await settle();
  p.setFetch(() => ({ok:false,status:404,json:async () => ({error:'Unknown endpoint.'})}));
  p.run('openGuideLink(2)'); await p.run('saveGuideLink(2, [String(state.albums[0].id)])');
  assert.equal(p.nodes.get('#guide-link-dialog').open, true);
  assert.match(p.nodes.get('#guide-link-error').textContent, /Restart Tagcast.*reload this page/);
  assert.equal(p.run('albumGuide.data.entries[1].status'), 'possible');
  assert.equal(p.run('guideLink.busy'), false);
});

test("favourites are native ratings, require confirmation for existing lower ratings, and wait for read-back", async () => {
  const p = livePage(); await settle();
  p.run(`const favAlbum = state.details.get(state.albums[0].id); const favTrack = favAlbum.tracks[0];
    favTrack.rating = 3; playTracks(favAlbum, String(favTrack.id)); confirm = () => false`);
  await p.run('toggleFavourite(String(favTrack.id), 3, favTrack.title)');
  assert.ok(p.requests.every(r => !r.options?.body), "Cancel never writes a rating");
  const id = p.run("String(favTrack.id)");
  p.run("confirm = () => true");
  p.setFetch(async (url, options) => {
    if (url === "/api/favourite") {
      assert.deepEqual(JSON.parse(options.body), {track_id: id, before: 3, rating: 5});
      return {ok: true, json: async () => ({job: "like-1", status: "sent", rating: 5})};
    }
    if (url === "/api/jobs/like-1") return {ok: true, json: async () => ({state: "done", results: [{id, rating: 5, status: "saved"}]})};
    assert.match(url, /^\/api\/favourites\?/);
    return {ok: true, json: async () => ({tracks: [], count: 1, total: 0, offset: 0})};
  });
  const write = p.run('toggleFavourite(String(favTrack.id), 3, favTrack.title)');
  await settle();
  assert.equal(p.run("favTrack.rating"), 3, "An accepted write is not yet confirmed");
  assert.equal(p.nodes.get("#player-favourite").disabled, true);
  assert.equal(p.nodes.get("#player-favourite").getAttribute("aria-pressed"), "true", "The requested heart is visible while checking");
  assert.equal(p.nodes.get("#player-favourite").getAttribute("aria-busy"), "true");
  p.flushTimers(2000); await write;
  assert.equal(p.run("favTrack.rating"), 5);
  assert.equal(p.run("player.queue[0].rating"), 5);
  assert.equal(p.nodes.get("#player-favourite").getAttribute("aria-pressed"), "true");
  assert.equal(p.nodes.get("#player-favourite").getAttribute("aria-busy"), "false");
  assert.equal(p.nodes.get("#favourites-count").textContent, "1");
  assert.equal(p.run("saving"), false);
  assert.equal(p.run("favourites.busy"), false);
  assert.equal(p.nodes.get("#audio").paused, false, "Changing a favourite does not stop playback");
});

test("favourite failures do not claim a successful change, and stale writes cannot alter another library", async () => {
  const p = livePage(); await settle();
  p.run(`const oldTrack = state.details.get(state.albums[0].id).tracks[0]; oldTrack.rating = 0`);
  p.setFetch(async () => ({ok: false, status: 409, json: async () => ({error: "Rating changed elsewhere"})}));
  await p.run('toggleFavourite(String(oldTrack.id), 0, oldTrack.title)');
  assert.equal(p.run("oldTrack.rating"), 0);
  assert.match(p.nodes.get("#toast").textContent, /Could not change track rating: Rating changed elsewhere/);
  let resolve;
  p.setFetch(() => new Promise(r => { resolve = r; }));
  const write = p.run('toggleFavourite(String(oldTrack.id), 0, oldTrack.title)');
  await settle();
  p.run('useLocal(demoLibrary(), "demo")');
  resolve({ok: true, json: async () => ({track_id: p.run("String(oldTrack.id)"), rating: 5, status: "saved"})});
  await write;
  assert.equal(p.run("oldTrack.rating"), 0);
  assert.ok(p.json("[...state.details.values()].flatMap(a => a.tracks).map(t => t.rating || 0)").every(n => n === 0));
  assert.equal(p.run("saving"), false);
});

test("Favourites paginates on the server and keeps its search and page on Back without disturbing playback", async () => {
  const p = livePage(); await settle();
  p.setFetch(async url => {
    assert.match(url, /^\/api\/favourites\?/);
    return {ok: true, json: async () => ({tracks: [{id: "100", album_id: "1", title: "Liked <song>",
      artist: "Artist & friends", album: "Wish You Were Here", rating: 5, track: 1, year: 1975, length: 90}],
      count: 120, total: 120, offset: Number(new URL(url, "http://test").searchParams.get("offset"))})};
  });
  p.run('$("#favourites-search").value = "wish"; showFavourites(1)'); await settle();
  assert.equal(p.location.hash, "#/favourites");
  assert.match(p.requests.at(-1).url, /q=wish&offset=50&limit=50/);
  assert.match(p.nodes.get("#favourites-list").innerHTML, /Liked &lt;song&gt;/);
  assert.match(p.nodes.get("#favourites-list").innerHTML, /data-favourite="100"/);
  assert.match(p.nodes.get("#favourites-pagination").innerHTML, /Page 2 of 3/);
  p.run('playTracks(state.details.get("1"), "100")');
  await p.run('openFoundTrack("100", "1")');
  p.history.back(); await settle();
  assert.equal(p.location.hash, "#/favourites");
  assert.equal(p.run("favourites.page"), 1);
  assert.equal(p.nodes.get("#favourites-search").value, "wish");
  assert.equal(p.nodes.get("#audio").paused, false);
  assert.equal(p.nodes.get("#player-favourite").disabled, false);
  assert.equal(p.nodes.get("#player-favourite").getAttribute("aria-pressed"), "true", "Fresh favourite ratings update cached album playback");
  p.nodes.get("#favourites-search").value = "new query";
  await p.nodes.get("#favourites-search").emit("input");
  await p.run('openFoundTrack("100", "1")');
  p.history.back(); await settle();
  assert.equal(p.nodes.get("#favourites-search").value, "new query", "Back preserves input before the search debounce runs");
});

test("preview favourites cannot write, including player hearts, and explain that a connection is needed", async () => {
  const p = page({hash: "#/favourites"}); await settle();
  assert.equal(p.location.hash, "#/favourites");
  assert.match(p.nodes.get("#favourites-list").innerHTML, /Connect iBroadcast/);
  await p.run('toggleFavourite("100", 0, "Demo track")');
  assert.ok(p.requests.every(r => !r.options?.body));
  assert.match(p.run('heartButton({id: "100", title: "Demo", rating: 0})'), /disabled/);
});

test("reloading the library refreshes the current player's rating without restarting its audio", async () => {
  const p = livePage(); await settle();
  p.run('playTracks(state.details.get("1"), "100")');
  const albums = p.json("state.albums"), details = p.json('[...state.details.values()]');
  details[0].tracks[0].rating = 5;
  const before = p.nodes.get("#audio").src;
  p.setFetch(async url => {
    const data = url.startsWith("/api/library") ? {albums, artists: [], favourites_count: 1}
      : {albums: details.filter(a => new URL(url, "http://test").searchParams.get("ids").split(",").includes(String(a.id)))};
    return {ok: true, json: async () => data};
  });
  await p.run("loadLive()"); await settle();
  assert.equal(p.run("player.queue[0].rating"), 5);
  assert.equal(p.nodes.get("#player-favourite").getAttribute("aria-pressed"), "true");
  assert.equal(p.nodes.get("#audio").src, before);
  assert.equal(p.nodes.get("#audio").paused, false);
});

test('library loading has a global indeterminate indicator independent of the dismissible notice and playback', async () => {
  const p=livePage(); await settle();
  const albums=p.json('state.albums'), details=p.json('[...state.details.values()]');
  p.run('playTracks(state.details.get("1")); setLibraryNotice(false)');
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src})');
  let release;
  p.setFetch(url=>url.startsWith('/api/library')?new Promise(resolve=>{release=resolve;}):{ok:true,json:async()=>url.startsWith('/api/playlists')?{playlists:[],total:0}:{albums:details}});
  const pending=p.run('loadLive()'); await settle();
  assert.equal(p.nodes.get('#library-loading').hidden,false);
  assert.equal(p.nodes.get('#library-notice').hidden,true);
  assert.match(p.nodes.get('#library-loading-detail').textContent,/Large libraries can take a little while/);
  assert.equal(p.nodes.get('#audio').paused,false);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src})'),before);
  p.run('showScreen("albums")');
  assert.equal(p.nodes.get('#library-loading').hidden,false);
  p.run('showCollections("playlists")');
  assert.match(p.nodes.get('#collections-page').innerHTML,/Loading your iBroadcast library/);
  assert.doesNotMatch(p.nodes.get('#collections-page').innerHTML,/Connect iBroadcast/);
  release({ok:true,json:async()=>({albums,artists:[]})}); await pending; await settle();
  assert.equal(p.nodes.get('#library-loading').hidden,true);
  assert.equal(p.run('state.loading'),false);
  assert.equal(p.nodes.get('#audio').paused,false);
  assert.equal(p.requests.filter(r=>r.url.startsWith('/api/library')).length,1);
  const html=readFileSync(path.join(staticDir,'index.html'),'utf8');
  assert.match(html,/<progress aria-label="Library loading"><\/progress>/);
  assert.match(html,/<strong>Loading your iBroadcast library…<\/strong>/);
});

test('an older library reply cannot hide a newer load or replace its albums', async () => {
  const p=livePage(); await settle(); const albums=p.json('state.albums');
  let first,second;
  p.setFetch(url=>new Promise(resolve=> { if(url.endsWith('refresh=1'))second=resolve;else first=resolve; }));
  const old=p.run('loadLive()'); await settle();
  const previousMessage=p.nodes.get('#library-loading-detail').textContent;
  const newer=p.run('loadLive(true)'); await settle();
  const currentMessage=p.nodes.get('#library-loading-detail').textContent;
  assert.notEqual(currentMessage,previousMessage);
  assert.match(p.nodes.get('#library-loading-detail').textContent,/fresh copy/);
  first({ok:true,json:async()=>({albums:[{...albums[0],name:'Old response'}],artists:[]})}); await old;
  assert.equal(p.nodes.get('#library-loading').hidden,false);
  assert.equal(p.run('state.loading'),true);
  assert.equal(p.run('state.albums.length'),0);
  assert.equal(p.nodes.get('#library-loading-detail').textContent,currentMessage);
  second({ok:true,json:async()=>({albums:[{...albums[0],name:'Newest response'}],artists:[]})}); await newer; await settle();
  assert.equal(p.nodes.get('#library-loading').hidden,true);
  assert.equal(p.run('state.albums[0].name'),'Newest response');
});

test('disconnect and load errors retire the indicator and ignore old account data', async () => {
  const p=livePage(); await settle(); const albums=p.json('state.albums');
  let release; p.setFetch(()=>new Promise(resolve=>{release=resolve;}));
  const pending=p.run('loadLive()'); await settle();
  p.run('state.connection.connected=false; useLocal(demoLibrary(),"demo"); updateChrome(); render()');
  assert.equal(p.nodes.get('#library-loading').hidden,true);
  release({ok:true,json:async()=>({albums:[{...albums[0],name:'Disconnected account'}],artists:[]})}); await pending;
  assert.equal(p.run('state.mode'),'demo');
  assert.equal(p.run('state.albums.some(a=>a.name==="Disconnected account")'),false);
  p.setFetch(()=>({ok:false,status:401,json:async()=>({error:'Sign-in expired'})}));
  await p.run('loadLive()'); await settle();
  assert.equal(p.nodes.get('#library-loading').hidden,true);
  assert.equal(p.run('state.loading'),false);
  assert.equal(p.run('state.connection.connected'),false);
});

test("optimistic metadata updates preserve artist image filters and editing", () => {
  const p = livePage();
  p.run(`applyLocally([{kind: "album", albumId: state.albums[0].id, fields: {year: {after: 2000}}}])`);
  assert.equal(p.run("state.albums[0].year"), 2000);
  assert.equal(p.run("FILTERS.artist_image[1](state.albums[0])"), false);
  assert.equal(p.run('artistPageTarget("Pink Floyd").id'), "42");
  assert.equal(p.run("state.albums[0].artist_artwork_id"), 8);
});

test("changing to a known album artist uses that artist's image and ID", () => {
  const p = livePage();
  p.run(`applyLocally([{kind: "album", albumId: state.albums[0].id, fields: {artist: {after: "Kate Bush"}}}])`);
  assert.equal(p.run("state.albums[0].artist_id"), 43);
  assert.equal(p.run("state.albums[0].artist_artwork_id"), 9);
  assert.equal(p.run('artistPageTarget("Kate Bush").id'), "43");
});

test("a new album artist does not inherit the old artist's artwork target", () => {
  const p = livePage();
  p.run(`applyLocally([{kind: "album", albumId: state.albums[0].id, fields: {artist: {after: "New artist"}}}])`);
  assert.equal(p.run("state.albums[0].artist_id"), 0);
  assert.equal(p.run("state.albums[0].artist_image"), "");
  assert.equal(p.run('artistPageTarget("New artist")'), null);
});

test("year inputs reject out-of-range edits, accept boundaries and leave other numeric fields alone", async () => {
  const p = page(); await settle();
  await p.run("openEditor([state.albums[0].id])");
  assert.match(p.nodes.get("#editor-content").innerHTML, /name="year"[^>]*max="2050"/);
  assert.match(p.nodes.get("#editor-content").innerHTML, /name="disc"[^>]*max="9999"/);
  for (const year of ["", "0", "1800", "2027", "2050"]) assert.equal(p.run(`readYear(${JSON.stringify(year)})`), Number(year));
  for (const year of ["-1", "1", "1799", "2051", "3000", "2000.5"]) {
    assert.throws(() => p.run(`readYear(${JSON.stringify(year)})`), /1800 to 2050/);
  }
  assert.equal(p.run('readNumber("9999")'), 9999);
  assert.equal(p.run('readMetadataNumber("year", "3000", 3000)'), 3000);
  const input = {value: "1799", dataset: {originalYear: "1975"}, setCustomValidity(message) { this.message = message; }};
  p.nodes.set("#year-validation-input", input);
  p.run('validateYearInput($("#year-validation-input"))');
  assert.match(input.message, /1800 to 2050/);
  input.value = "2050";
  p.run('validateYearInput($("#year-validation-input"))');
  assert.equal(input.message, "");
  input.value = "3000"; input.dataset.originalYear = "3000";
  p.run('validateYearInput($("#year-validation-input"))');
  assert.equal(input.message, "", "An existing invalid value can remain unchanged");
});

test("year suggestions and album-wide track-year changes enforce the same range", async () => {
  const p = page(); await settle();
  await p.run("openEditor([state.albums[0].id])");
  const input = {type: "number", value: "2000", disabled: false, dataset: {originalYear: "2000"},
    classList: {remove() {}, add() {}}, setCustomValidity() {}};
  p.nodes.get("#metadata-form").elements = {year: input, namedItem: name => name === "year" ? input : null};
  p.run('setFormField("year", "2051")');
  assert.equal(input.value, "2000");
  assert.equal(p.run('editing.dirty.has("year")'), false);
  p.run('setFormField("year", "2027"); buildReview()');
  assert.equal(p.run('pending.changes[0].fields.year.after'), 2027);
  p.run('pending = null; editing.dirty.clear()');
  input.value = "3000"; p.nodes.get("#track-years").checked = true;
  p.run('buildReview()');
  assert.equal(p.run("pending"), null, "An unchanged bad album year cannot be copied to tracks");
});

test("unchanged bad album and track years do not block title corrections", async () => {
  const p = page(); await settle();
  p.run('state.details.get(state.albums[0].id).year = 3000');
  await p.run("openEditor([state.albums[0].id])");
  assert.match(p.nodes.get("#editor-content").innerHTML, /name="year"[^>]*max="3000"/);
  const title = {value: "Corrected title", type: "text", disabled: false};
  const year = {value: "3000", type: "number", disabled: false};
  p.nodes.get("#metadata-form").elements = {namedItem: name => name === "year" ? year : name === "name" ? title : null};
  p.run('editing.dirty.add("name"); editing.dirty.add("year"); buildReview()');
  assert.deepEqual(p.json('Object.keys(pending.changes[0].fields)'), ["name"]);
  const pane = p.nodes.get("#track-inline");
  const trackId = p.run('String(editing.originals[0].tracks[0].id)');
  p.run('editing.originals[0].tracks[0].year = 1700');
  pane.dataset.track = trackId;
  const trackYear = {type: "number", value: "1700", dataset: {key: "year"}};
  pane.querySelectorAll = () => [{type: "text", value: "Correct track title", dataset: {key: "title"}}, trackYear];
  p.run("stashTrack()");
  assert.deepEqual(p.json(`editing.trackPatches[${JSON.stringify(trackId)}]`), {title: "Correct track title"});
  trackYear.value = "1799";
  assert.throws(() => p.run("stashTrack()"), /1800 to 2050/);
  trackYear.value = ""; trackYear.validity = {badInput: true};
  assert.throws(() => p.run("stashTrack()"), /1800 to 2050/, "Malformed numeric input must not clear the year");
});

function artistEditorForm(p, value = "Pink Floyd", enable = null) {
  const input = {type: "text", value, disabled: false, hidden: false, classList: {remove() {}, add() {}}};
  const form = p.nodes.get("#metadata-form");
  form.elements = {namedItem: name => name === "artist" ? input : null};
  form.querySelector = selector => selector === '[data-enable="artist"]' ? enable : null;
  return input;
}

async function tickVariousArtists(p, checked) {
  const box = p.nodes.get("#album-various-artists");
  box.id = "album-various-artists"; box.checked = checked;
  await p.emitDocument("input", {target: box});
}

test("Various Artists checks the native album identity, including a real artist with the same name", async () => {
  const p = livePage(); await settle();
  p.run('Object.assign(state.details.get(state.albums[0].id), {artist: "Various Artists", artist_id: 0})');
  await p.run("openEditor([state.albums[0].id])");
  assert.equal(p.nodes.get("#album-various-artists").checked, true);
  assert.match(p.nodes.get("#editor-content").innerHTML, /name="artist"[^>]*value=""[^>]*hidden/);
  p.nodes.get("#editor").close();
  p.run('state.details.get(state.albums[0].id).artist_id = 99');
  await p.run("openEditor([state.albums[0].id])");
  assert.equal(p.nodes.get("#album-various-artists").checked, false);
  const input = artistEditorForm(p, "Various Artists");
  await tickVariousArtists(p, true); p.run("buildReview()");
  assert.deepEqual(p.json('pending.changes[0].fields.artist_id'),
    {before: 99, after: 0, before_name: "Various Artists (named artist)", after_name: "Various Artists"});
  assert.equal(input.hidden, true);
});

test("Various Artists reviews only the album artist and preserves tracks, credits and playback", async () => {
  const p = livePage(); await settle();
  p.run('playTracks(state.details.get(state.albums[0].id))');
  const tracks = p.json('state.details.get(state.albums[0].id).tracks');
  await p.run("openEditor([state.albums[0].id])");
  const input = artistEditorForm(p);
  await tickVariousArtists(p, true); p.run("buildReview()");
  assert.equal(input.hidden, true); assert.equal(input.disabled, true);
  assert.equal(p.run("pending.changes.length"), 1);
  assert.equal(p.run('pending.changes[0].kind'), "album");
  assert.deepEqual(p.json('Object.keys(pending.changes[0].fields)'), ["artist_id"]);
  assert.match(p.run('reviewList(pending.changes)'), /Album artist.*Pink Floyd.*Various Artists/);
  p.run("applyLocally(pending.changes)");
  assert.equal(p.run('state.albums[0].artist'), "Various Artists");
  assert.equal(p.run('state.albums[0].artist_id'), 0);
  assert.equal(p.run('state.albums[0].artist_image'), "");
  assert.deepEqual(p.json('state.details.get(state.albums[0].id).tracks'), tracks);
  assert.equal(p.nodes.get("#audio").paused, false);
  assert.ok(p.requests.every(r => !r.options?.body), "Checking and reviewing never writes");
  await tickVariousArtists(p, false);
  assert.equal(input.value, "Pink Floyd"); assert.equal(input.hidden, false);
});

test("unchecking an existing compilation requires a named album artist and preserves track artists", async () => {
  const p = livePage(); await settle();
  p.run('Object.assign(state.details.get(state.albums[0].id), {artist: "Various Artists", artist_id: 0})');
  await p.run("openEditor([state.albums[0].id])");
  const input = artistEditorForm(p, "");
  await tickVariousArtists(p, false); p.run("buildReview()");
  assert.equal(p.run("pending"), null, "An empty album artist is not a valid replacement");
  assert.equal(input.disabled, false); assert.equal(input.hidden, false);
  input.value = "Kate Bush"; p.run("buildReview()");
  assert.deepEqual(p.json('pending.changes.map(c => [c.kind, c.fields.artist])'),
    [["album", {before: "Various Artists", after: "Kate Bush"}]]);
});

test("album artist suggestions replace the checkbox selection and retain the named draft when toggled back", async () => {
  const p = livePage(); await settle();
  await p.run("openEditor([state.albums[0].id])");
  const input = artistEditorForm(p);
  await tickVariousArtists(p, true);
  p.run('setFormField("artist", "Kate Bush")');
  assert.equal(p.nodes.get("#album-various-artists").checked, false);
  assert.equal(input.disabled, false); assert.equal(input.hidden, false);
  p.run('setFormField("artist", "Various Artists")');
  assert.equal(p.nodes.get("#album-various-artists").checked, true);
  assert.equal(input.hidden, true);
  await tickVariousArtists(p, false);
  assert.equal(input.value, "Kate Bush");
  p.run("buildReview()");
  assert.deepEqual(p.json('Object.keys(pending.changes[0].fields)'), ["artist"]);
});

test("bulk Various Artists waits for Change Album artist and keeps every track artist", async () => {
  const p = livePage(); await settle();
  p.run(`const another = structuredClone(state.details.get(state.albums[0].id)); another.id = "88"; another.name = "Another album";
    state.details.set("88", another); state.albums.push(summarize(another)); state.artist = "Pink Floyd";`);
  await p.run('openEditor([state.albums[0].id, "88"])');
  const enable = {checked: false}; const input = artistEditorForm(p, "Pink Floyd", enable);
  assert.equal(p.nodes.get("#album-various-artists").disabled, true);
  p.run("buildReview()"); assert.equal(p.run("pending"), null);
  enable.checked = true; p.run("syncAlbumArtistControls()");
  await tickVariousArtists(p, true); p.run("buildReview()");
  assert.equal(input.disabled, true);
  assert.equal(p.run("pending.scope"), "artist");
  assert.deepEqual(p.json('pending.changes.map(c => [c.kind, c.fields.artist_id.after])'), [["album", 0], ["album", 0]]);
});

test("Various Artists works in the local demo without sending writes", async () => {
  const p = page(); await settle();
  await p.run("openEditor([state.albums[0].id])");
  artistEditorForm(p);
  const tracks = p.json('editing.originals[0].tracks');
  await tickVariousArtists(p, true); p.run("buildReview(); applyDraft()");
  assert.equal(p.run('state.albums[0].artist'), "Various Artists");
  assert.deepEqual(p.json('state.details.get(state.albums[0].id).tracks'), tracks);
  assert.ok(p.requests.every(r => !r.options?.body));
});

test("Various Artists reviews every disc of one native set without track changes", async () => {
  const p = setPage(); await settle();
  p.run('state.mode = "live"; for (const id of ["71", "72", "73"]) state.details.get(id).artist_id = 42; state.albums = [...state.details.values()].map(summarize)');
  await p.run('openEditor(["71", "72", "73"])');
  artistEditorForm(p);
  await tickVariousArtists(p, true); p.run("buildReview()");
  assert.equal(p.run("editing.set"), true);
  assert.equal(p.run("pending.scope"), "album");
  assert.deepEqual(p.json('pending.changes.map(c => [c.kind, String(c.id), c.fields.artist_id.after])'),
    [["album", "71", 0], ["album", "72", 0], ["album", "73", 0]]);
});

test("Various Artists hides only the album credits being cleared and restores the same draft", async () => {
  const p = livePage(); await settle();
  p.run('state.details.get(state.albums[0].id).credits = [{artist_id:77,name:"Guest Band",type:"band",phrase:"with"}]');
  await p.run("openEditor([state.albums[0].id])");
  artistEditorForm(p);
  p.run('$("#test-album-credits")');
  const form = p.nodes.get("#metadata-form"), credits = p.nodes.get("#test-album-credits");
  credits.dataset.dirty = "true";
  // An unfinished hidden credit draft must not block the explicit clearing review.
  credits.querySelectorAll = () => { throw Error("Do not parse the hidden credit draft"); };
  form.querySelector = selector => selector === '[data-credit-editor="album-credits"]' ? credits : null;
  const note = p.nodes.get("#album-various-artists-note");
  p.run("syncAlbumArtistControls()"); assert.equal(credits.hidden, false); assert.equal(note.hidden, true);
  const requests = p.requests.length;
  await tickVariousArtists(p, true);
  assert.equal(credits.hidden, true); assert.equal(note.hidden, false);
  assert.equal(credits.dataset.dirty, "true");
  assert.equal(p.requests.length, requests, "The visual change makes no requests");
  p.run("buildReview()");
  assert.deepEqual(p.json('pending.changes.map(c => [c.kind,c.fields.credits.after])'), [["album",[]]]);
  assert.deepEqual(p.json('pending.changes[0].fields.credits.before'), [{artist_id:77,name:"Guest Band",type:"band",phrase:"with"}]);
  await tickVariousArtists(p, false);
  assert.equal(credits.hidden, false); assert.equal(note.hidden, true);
  assert.equal(credits.dataset.dirty, "true", "Unticking retains the exact credit editor and its draft");
  assert.ok(p.requests.every(r => !r.options?.body));
});

test("unchanged Various Artists and disabled bulk artist changes keep album credits visible", async () => {
  const p = livePage(); await settle();
  p.run('Object.assign(state.details.get(state.albums[0].id), {artist:"Various Artists",artist_id:0,credits:[{artist_id:77,name:"Guest",type:"artist",phrase:null}]})');
  await p.run("openEditor([state.albums[0].id])");
  artistEditorForm(p, "");
  p.run('$("#test-album-credits")');
  const credits = p.nodes.get("#test-album-credits"), enable = {checked:false};
  const form = p.nodes.get("#metadata-form");
  form.querySelector = selector => selector === '[data-credit-editor="album-credits"]' ? credits : selector === '[data-enable="artist"]' ? enable : null;
  p.run("syncAlbumArtistControls()");
  assert.equal(credits.hidden, false, "Opening an existing compilation does not promise to clear untouched credits");
  p.run("editing.bulk = true; syncAlbumArtistControls()");
  assert.equal(credits.hidden, false); assert.equal(p.nodes.get("#album-various-artists-note").hidden, true);
  enable.checked = true; p.run("syncAlbumArtistControls()");
  assert.equal(credits.hidden, true);
  enable.checked = false; p.run("syncAlbumArtistControls()");
  assert.equal(credits.hidden, false, "Disabling the bulk artist change restores the original credit controls");
});

test("opening an album shows read-only tracks; editing remains an explicit choice", async () => {
  const p = page();
  await p.click({"[data-album]": {dataset: {album: "1"}}});
  assert.equal(p.run("state.screen"), "album");
  assert.equal(p.run("editing"), null);
  assert.match(p.nodes.get("#album-page").innerHTML, /Shine On You Crazy Diamond/);
  assert.match(p.nodes.get("#album-page").innerHTML, /data-edit-album="1"/);
  assert.match(p.nodes.get("#album-page").innerHTML, /data-play-album-id="1" disabled/);
  await p.click({"[data-edit-album]": {dataset: {editAlbum: "1"}}});
  assert.equal(p.nodes.get("#editor").open, true);
  assert.equal(p.run("editing.ids[0]"), "1");
  assert.ok(p.requests.every(r => !r.options?.body));
});

test("album details escape metadata and format durations", async () => {
  const p = page();
  p.run(`state.details.get("1").name = '<script>bad</script>'; state.details.get("1").tracks[0].title = '<img onerror="bad">';
    state.details.get("1").tracks[0].length = 125;`);
  await p.run('openAlbum("1")');
  const html = p.nodes.get("#album-page").innerHTML;
  assert.match(html, /&lt;script&gt;bad&lt;\/script&gt;/);
  assert.match(html, /&lt;img onerror=&quot;bad&quot;&gt;/);
  assert.match(html, /2:05/);
  assert.doesNotMatch(html, /<script>|<img onerror=/);
  assert.equal(p.run("trackDuration(3605)"), "1:00:05");
  assert.equal(p.run("trackDuration(undefined)"), "–");
});

test("browsing a different album preserves playback and plays the viewed album, not the editor", async () => {
  const p = page();
  await p.run('openEditor(["1"])');
  p.run('state.mode = "live"');
  await p.run('openAlbum("1")');
  await p.click({"[data-play]": {dataset: {play: "101", playAlbumId: "1"}}});
  assert.equal(p.nodes.get("#audio").src, "/api/stream/101?quality=128");
  await p.run('openAlbum("3")');
  assert.equal(p.nodes.get("#audio").src, "/api/stream/101?quality=128");
  assert.equal(p.nodes.get("#audio").paused, false);
  await p.click({"[data-play-album]": {dataset: {playAlbumId: "3"}}});
  assert.equal(p.run("player.album.name"), "Hounds of Love");
  assert.equal(p.nodes.get("#audio").src, "/api/stream/300?quality=128");
  p.nodes.get("#editor").close();
  p.history.back(); await settle();
  assert.equal(p.run("state.screen"), "album");
  assert.equal(p.run("albumView.id"), "1", "Back returns to the album viewed before");
  assert.equal(p.nodes.get("#audio").src, "/api/stream/300?quality=128");
  assert.equal(p.nodes.get("#audio").paused, false);
});

test("Shuffle album replaces only the play queue and ordinary Play restores album order", async () => {
  const p = livePage(); await settle();
  p.run('playTracks(state.details.get("3")); Math.random = () => 0');
  await p.run('openAlbum("1")');
  const original = p.json('state.details.get("1")'), ids = original.tracks.map(t => String(t.id));
  const history = p.history.length, audio = p.nodes.get("#audio");
  assert.match(p.nodes.get("#album-page").innerHTML, /▶ Play album<\/button><button[^>]*data-shuffle-album[^>]*>Shuffle album/);
  await p.click({"[data-shuffle-album]": {dataset: {playAlbumId: "1"}}});
  const shuffled = [...ids.slice(1), ids[0]];
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), shuffled);
  assert.equal(p.run('player.index'), 0);
  assert.equal(audio.src, `/api/stream/${shuffled[0]}?quality=128`);
  assert.equal(p.nodes.get("#audio"), audio);
  assert.equal(p.run('encodedLocalQueue().shuffle'), true);
  assert.deepEqual(p.json('encodedLocalQueue().tracks'), shuffled.map(Number));
  assert.deepEqual(p.json('state.details.get("1")'), original);
  const visited = [p.run('player.queue[player.index].id')];
  for (let i = 1; i < ids.length; i++) {
    await audio.emit('ended'); visited.push(p.run('player.queue[player.index].id'));
  }
  assert.deepEqual(visited, shuffled);
  await audio.emit('ended'); assert.equal(p.run('player.index'), ids.length - 1);
  assert.equal(audio.src, `/api/stream/${shuffled.at(-1)}?quality=128`);
  assert.equal(p.history.length, history); assert.equal(p.run('state.history.length'), 0);
  assert.ok(p.requests.every(r => !r.options?.body));
  await p.click({"[data-play-album]": {dataset: {playAlbumId: "1"}}});
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), ids);
  assert.equal(p.run('player.shuffle'), false);
  assert.equal(audio.src, `/api/stream/${ids[0]}?quality=128`);
});

test("Shuffle album includes every disc once without mutating disc or track order", async () => {
  const p = setPage(); await settle();
  p.run('state.mode = "live"; Math.random = () => 0');
  await p.run('openAlbum("71")');
  const before = p.json('["71","72","73"].map(id => state.details.get(id))');
  await p.click({"[data-shuffle-album]": {dataset: {playAlbumId: "71"}}});
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), ['7102','7201','7202','7301','7302','7101']);
  assert.equal(p.run('player.queue.length'), 6);
  assert.equal(p.run('player.album.name'), 'The Wall');
  assert.deepEqual(p.json('["71","72","73"].map(id => state.details.get(id))'), before);
  await p.click({"[data-play-album]": {dataset: {playAlbumId: "71"}}});
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), ['7101','7102','7201','7202','7301','7302']);
});

test("Shuffle album respects preview, empty albums, single tracks and queue-controller ownership", async () => {
  const p = page(); await settle(); await p.run('openAlbum("1")');
  assert.match(p.nodes.get("#album-page").innerHTML, /data-shuffle-album data-play-album-id="1" disabled/);
  await p.click({"[data-shuffle-album]": {dataset: {playAlbumId: "1"}}});
  assert.equal(p.run('player.queue.length'), 0);
  p.run('state.mode = "live"; playTracks(state.details.get("3")); state.details.get("1").tracks = []; renderAlbumView()');
  const kept = p.json('player.queue');
  assert.match(p.nodes.get("#album-page").innerHTML, /data-shuffle-album data-play-album-id="1" disabled/);
  await p.click({"[data-shuffle-album]": {dataset: {playAlbumId: "1"}}});
  assert.deepEqual(p.json('player.queue'), kept);
  p.run('state.details.get("1").tracks = [state.details.get("3").tracks[0]]; renderAlbumView()');
  await p.click({"[data-shuffle-album]": {dataset: {playAlbumId: "1"}}});
  assert.equal(p.run('player.queue.length'), 1); assert.equal(p.run('player.index'), 0);
  const single = p.json('player.queue'), src = p.nodes.get('#audio').src;
  p.run('audio.pause(); queueSync.active = true; queueSync.allowed = false; queueSync.view = {own:false,state:{role:"controller"}}');
  const requests = p.requests.length;
  await p.click({"[data-shuffle-album]": {dataset: {playAlbumId: "1"}}});
  assert.deepEqual(p.json('player.queue'), single); assert.equal(p.nodes.get('#audio').src, src);
  assert.equal(p.nodes.get('#audio').paused, true); assert.equal(p.requests.length, requests);
});

test("album shuffle keeps Repeat track and Repeat queue semantics in the mixed queue", async () => {
  const p = livePage(); await settle();
  p.run('Math.random = () => 0'); await p.run('openAlbum("1")');
  await p.click({"[data-shuffle-album]": {dataset: {playAlbumId: "1"}}});
  const mixed = p.json('player.queue.map(t => t.id)');
  p.run('player.repeat = "track"'); await p.nodes.get('#audio').emit('ended');
  assert.equal(p.run('player.index'), 0);
  p.run('player.repeat = "queue"; player.index = player.queue.length - 1; playCurrent()');
  await p.nodes.get('#audio').emit('ended');
  assert.equal(p.run('player.index'), 0); assert.deepEqual(p.json('player.queue.map(t => t.id)'), mixed);
  assert.equal(p.run('player.shuffle'), true);
});

test("album playback supports pause, resume and automatic next track without looping", async () => {
  const p = page();
  p.run('state.mode = "live"');
  await p.run('openAlbum("1")');
  const target = {"[data-play]": {dataset: {play: "101", playAlbumId: "1"}}};
  await p.click(target);
  await p.click(target);
  assert.equal(p.nodes.get("#audio").paused, true);
  await p.click(target);
  assert.equal(p.nodes.get("#audio").paused, false);
  await p.nodes.get("#audio").emit("ended");
  assert.equal(p.nodes.get("#audio").src, "/api/stream/102?quality=128");
  p.run("player.index = player.queue.length - 1; playCurrent()");
  const last = p.nodes.get("#audio").src;
  await p.nodes.get("#audio").emit("ended");
  assert.equal(p.nodes.get("#audio").src, last);
  p.run("stopPlayer()");
  assert.equal(p.nodes.get("#audio").src, undefined);
  assert.equal(p.run("player.album"), null);
});

test("player artist and album navigation preserve playback and browser history", async () => {
  const p = livePage();
  p.run('playTracks(state.details.get("1"), "101"); showArtistBrowse(); $("#filter").value = "cover"; $("#search").value = "No match"');
  assert.equal(p.nodes.get("#player-artist").textContent, "Pink Floyd");
  assert.equal(p.nodes.get("#player-album").textContent, "Wish You Were Here");
  assert.equal(p.nodes.get("#player-track-line").hidden, true);
  await p.nodes.get("#player-artist").emit("click");
  assert.equal(p.location.hash, "#/artist/Pink%20Floyd");
  assert.equal(p.nodes.get("#filter").value, "all");
  assert.equal(p.nodes.get("#search").value, "");
  assert.equal(p.run("filteredAlbums().length"), 2);
  await p.nodes.get("#player-album").emit("click");
  assert.equal(p.location.hash, "#/album/1");
  assert.equal(p.run("albumView.found"), "101");
  p.history.back();
  assert.equal(p.location.hash, "#/artist/Pink%20Floyd");
  assert.equal(p.nodes.get("#audio").src, "/api/stream/101?quality=128");
  assert.equal(p.nodes.get("#audio").paused, false);
  assert.equal(p.run("player.index"), 1);
  assert.ok(p.requests.every(r => !r.options?.body));
});

test("the player separates album artist from compound track artists and each link opens the right albums", async () => {
  const p = livePage();
  p.run('state.details.get("1").tracks[0].artist = "Pink Floyd; Guest Artist"; state.details.get("1").tracks[0].artist_id = 99; playTracks(state.details.get("1"), "100")');
  p.setFetch(url => {
    const params = new URL(url, "http://localhost").searchParams;
    assert.equal(params.get("kind"), "track-artists"); assert.equal(params.get("key"), "99");
    return {ok: true, json: async () => ({group: {key: "99", label: "Pink Floyd; Guest Artist"}, album_ids: ["1"]})};
  });
  assert.equal(p.nodes.get("#player-artist").getAttribute("aria-label"), "Open albums by Pink Floyd");
  assert.equal(p.nodes.get("#player-track-artist").textContent, "Pink Floyd; Guest Artist");
  assert.equal(p.nodes.get("#player-track-line").hidden, false);
  await p.nodes.get("#player-artist").emit("click");
  assert.equal(p.location.hash, "#/artist/Pink%20Floyd");
  await p.nodes.get("#player-track-artist").emit("click"); await settle();
  assert.equal(p.location.hash, "#/track-artists/99");
  assert.match(p.nodes.get("#browse-list").innerHTML, /data-album="1"/);
  assert.equal(p.nodes.get("#audio").src, "/api/stream/100?quality=128");
  assert.equal(p.nodes.get("#audio").paused, false);
  assert.ok(p.requests.every(r => !r.options?.body));
});

test("player labels update on the next track and cannot navigate after stopping", async () => {
  const p = livePage();
  p.run('state.details.get("1").tracks[1].artist = "<img onerror=bad>"; playTracks(state.details.get("1"), "100"); step(1)');
  assert.equal(p.nodes.get("#player-artist").textContent, "Pink Floyd");
  assert.equal(p.nodes.get("#player-track-artist").textContent, "<img onerror=bad>");
  assert.equal(p.nodes.get("#player-track-artist").innerHTML, "");
  assert.equal(p.nodes.get("#player-track-artist").title, "<img onerror=bad>");
  p.run("stopPlayer()");
  const hash = p.location.hash;
  await p.nodes.get("#player-artist").emit("click");
  await p.nodes.get("#player-album").emit("click");
  await p.nodes.get("#player-track-artist").emit("click");
  assert.equal(p.location.hash, hash);
  assert.equal(p.nodes.get("#audio").src, undefined);
});

test("artist image Undo survives an older read-back waiting for the editor to close", async () => {
  const p = page();
  p.run(`state.mode = "live";
    state.albums = state.albums.map(a => a.artist === "Pink Floyd" ? {...a, artist_id: 42, artist_artwork_id: 77, artist_image: "https://example.test/artwork/77-150"} : a);
    $("#editor").open = true; pendingAlbums = structuredClone(state.albums);
    state.history = [artworkEntry({target: "artist", id: "42", label: "Pink Floyd", artist: "Pink Floyd"},
      {artwork_id: 77, image: "https://example.test/artwork/77-300", previous: {artwork_id: 500}, results: []}, "iBroadcast", "https://example.test/artwork/500-300")]`);
  p.setFetch((url, options) => {
    assert.equal(url, "/api/artwork/undo");
    assert.deepEqual(JSON.parse(options.body).previous, {artwork_id: 500});
    return {ok: true, json: async () => ({artwork_id: 500, image: "https://example.test/artwork/500-300",
      previous: {artwork_id: 77}, results: [], job: "undo-1"})};
  });
  await p.run("undoArtwork(state.history[0])");
  p.run('$("#editor").open = false; flushPendingAlbums()');
  assert.equal(p.run('state.albums.find(a => a.artist_id === 42).artist_artwork_id'), 500);
  assert.equal(p.run('state.albums.find(a => a.artist_id === 42).artist_image'), "https://example.test/artwork/500-150");
  assert.equal(p.run("state.history[1].undone"), true);
});

test("History explains unavailable image Undo and shows restore errors inside the dialog", async () => {
  const p = page();
  p.run(`state.history = [artworkEntry({target: "artist", id: "42", label: "Pink Floyd", artist: "Pink Floyd"},
    {artwork_id: 77, image: "https://example.test/artwork/77-300", previous: {artwork_id: 0}, results: []}, "iBroadcast", "")]; showHistory()`);
  assert.match(p.nodes.get("#history-content").innerHTML, /disabled[^]*No previous artist image was saved to restore/);
  await p.run("undoArtwork(state.history[0])");
  assert.equal(p.requests.filter(r => r.url === "/api/artwork/undo").length, 0);
  p.run("state.history[0].artwork.previous.artwork_id = 500; showHistory()");
  p.setFetch(() => ({ok: false, status: 409, json: async () => ({error: "The artist image changed in iBroadcast."})}));
  await p.run("undoArtwork(state.history[0])");
  assert.equal(p.nodes.get("#history-status").textContent, "The artist image changed in iBroadcast.");
  assert.equal(p.run("state.history[0].undone"), undefined);
});

test("playback remains available in the single-album editor and is blocked in previews", async () => {
  const p = page();
  await p.run('openEditor(["1"])');
  const target = {"[data-play]": {dataset: {play: "100"}}, "#editor": {}};
  await p.click(target);
  assert.equal(p.nodes.get("#audio").src, undefined);
  p.run('state.mode = "live"');
  await p.click(target);
  assert.equal(p.nodes.get("#audio").src, "/api/stream/100?quality=128");
  p.run('useLocal(demoLibrary(), "demo")');
  assert.equal(p.nodes.get("#audio").src, undefined);
  assert.equal(p.run("player.queue.length"), 0);
});

test("leaving album details while loading cannot reopen the page or contaminate a replacement library", async () => {
  const p = page();
  let resolve;
  p.setFetch(() => new Promise(done => { resolve = done; }));
  const album = p.json('state.details.get("1")');
  p.run('state.mode = "live"; state.details = new Map()');
  const loading = p.run('openAlbum("1")');
  p.run('useLocal(demoLibrary(), "demo"); showScreen("overview")');
  resolve({ok: true, json: async () => ({albums: [{...album, name: "Stale album"}]})});
  await loading;
  assert.equal(p.run("state.screen"), "overview");
  assert.equal(p.nodes.get("#album-page").hidden, true);
  assert.equal(p.run('state.details.get("1").name'), "Wish You Were Here");
});

test("a save refreshes visible album details without restarting playback", async () => {
  const p = page();
  p.run('state.mode = "live"');
  await p.run('openAlbum("1")');
  p.run('playTracks(state.details.get("1"), "100")');
  p.run('applyLocally([{kind: "album", albumId: "1", fields: {name: {after: "Updated name"}}}]); render()');
  assert.match(p.nodes.get("#album-page").innerHTML, /Updated name/);
  assert.equal(p.nodes.get("#audio").src, "/api/stream/100?quality=128");
  assert.equal(p.nodes.get("#audio").paused, false);
  assert.equal(p.run("player.album.name"), "Wish You Were Here", "Playback retains its independent snapshot");
});

test("album artist overview includes all album artists, independently of album filters", async () => {
  const p = page();
  p.run('state.artist = "Pink Floyd"; state.artistNames = ["Track-only artist"]; $("#filter").value = "genre"');
  await p.nodes.get("#show-artists").emit("click");
  assert.equal(p.run("state.screen"), "artists");
  assert.equal(p.nodes.get("#breadcrumb").textContent, "Artist");
  assert.equal(p.nodes.get("#show-artists").classList.contains("active"), true);
  assert.equal(p.nodes.get("#albums-page").hidden, true);
  assert.equal(p.nodes.get("#artists-results").textContent, "3 album artists");
  assert.deepEqual(p.json("filteredArtistGroups().map(([name]) => name)"), ["Kate Bush", "Massive Attack", "Pink Floyd"]);
  assert.deepEqual(p.json("filteredArtistGroups().map(([, group]) => group.count)"), [2, 2, 2]);
  assert.doesNotMatch(p.nodes.get("#artists-grid").innerHTML, /Track-only artist/);
  assert.equal(p.run("editing"), null);
  assert.ok(p.requests.every(r => ["/api/status", "/api/settings", "/api/updates"].includes(r.url)), "Overview uses summaries without downloading tracks");
});

test("artist overview paginates a large collection and resets paging on search and sort", async () => {
  const p = page();
  p.run(`state.albums = Array.from({length: 202}, (_, i) => ({...state.albums[0], id: String(i), artist: "Artist " + String(i).padStart(3, "0")})); showArtistBrowse()`);
  assert.equal((p.nodes.get("#artists-grid").innerHTML.match(/data-browse-artist=/g) || []).length, 24);
  assert.equal(p.nodes.get("#artists-results").textContent, "202 album artists");
  await p.click({"[data-artist-page]": {dataset: {artistPage: "1"}}});
  assert.equal(p.run("artistBrowse.page"), 1);
  assert.match(p.nodes.get("#artists-grid").innerHTML, /Artist 024/);
  p.nodes.get("#artists-sort").value = "za";
  await p.nodes.get("#artists-sort").emit("change");
  assert.equal(p.run("artistBrowse.page"), 0);
  assert.match(p.nodes.get("#artists-grid").innerHTML, /Artist 201/);
  await p.click({"[data-artist-page]": {dataset: {artistPage: "1"}}});
  p.nodes.get("#artists-search").value = "  ARTIST 201  ";
  await p.nodes.get("#artists-search").emit("input");
  p.flushTimers(150);
  assert.equal(p.run("artistBrowse.page"), 0);
  assert.equal(p.nodes.get("#artists-results").textContent, "1 album artist");
  assert.equal((p.nodes.get("#artists-grid").innerHTML.match(/data-browse-artist=/g) || []).length, 1);
  assert.equal(p.nodes.get("#artists-pagination").innerHTML, "");
  p.nodes.get("#artists-search").value = "No matching artist";
  await p.nodes.get("#artists-search").emit("input"); p.flushTimers(150);
  assert.match(p.nodes.get("#artists-grid").innerHTML, /No album artists match/);
});

test('clearing the artist search resets only its text and page, cancels pending filtering and returns focus', async () => {
  const p = livePage(); await settle();
  p.run(`playTracks(state.details.get("1")); audio.currentTime=24;
    state.albums=Array.from({length:60},(_,i)=>({...state.albums[0],id:String(i),artist_id:i+10,
      artist:"Artist "+String(i).padStart(2,"0"),artist_image:"",album_artists:undefined}));
    showArtistBrowse(); $("#artists-filter").value="no_image"; $("#artists-sort").value="za";
    artistBrowse.page=1; renderArtistBrowse();`);
  const button = p.nodes.get('#artists-search-clear'), input = p.nodes.get('#artists-search');
  assert.equal(button.hidden, true);
  const queue = p.json('player.queue'), source = p.nodes.get('#audio').src, requests = p.requests.length;
  input.value = 'toots'; await input.emit('input');
  assert.equal(button.hidden, false, 'The clear button appears without waiting for debounce');
  button.focus();
  await button.emit('click');
  assert.equal(input.value, '');
  assert.equal(button.hidden, true);
  assert.equal(p.run('artistBrowse.page'), 0);
  assert.equal(p.nodes.get('#artists-filter').value, 'no_image');
  assert.equal(p.nodes.get('#artists-sort').value, 'za');
  assert.equal(p.nodes.get('#artists-results').textContent, '60 album artists');
  assert.equal(p.run('document.activeElement === $("#artists-search")'), true);
  const entries = p.history.length;
  p.flushTimers(150);
  assert.equal(p.history.length, entries, 'The cancelled search timer adds no later history entry');
  assert.deepEqual(p.json('player.queue'), queue);
  assert.equal(p.nodes.get('#audio').src, source);
  assert.equal(p.nodes.get('#audio').currentTime, 24);
  assert.equal(p.requests.length, requests, 'Clearing a local search needs no library request');
});

test('the artist clear button follows typing, manual deletion and restored browser history', async () => {
  const p = page(); await settle();
  p.run('showArtistBrowse()');
  const input = p.nodes.get('#artists-search'), button = p.nodes.get('#artists-search-clear');
  input.value = 'Pink'; await input.emit('input'); p.flushTimers(150);
  assert.equal(button.hidden, false);
  assert.match(p.nodes.get('#artists-grid').innerHTML, /Pink Floyd/);
  await p.nodes.get('#all-albums').emit('click');
  p.history.back(); await settle();
  assert.equal(input.value, 'Pink');
  assert.equal(button.hidden, false);
  await button.emit('click');
  await p.nodes.get('#all-albums').emit('click');
  p.history.back(); await settle();
  assert.equal(input.value, '');
  assert.equal(button.hidden, true);
  p.history.forward(); await settle();
  p.history.back(); await settle();
  assert.equal(button.hidden, true);
  input.value = ' '; await input.emit('input');
  assert.equal(button.hidden, false, 'Whitespace can also be cleared');
  input.value = ''; await input.emit('input');
  assert.equal(button.hidden, true, 'Deleting the final character hides the clear button immediately');
});

test("artist cards use an available image, safe metadata and initials when an image is missing", () => {
  const p = page();
  p.run(`state.albums[0].artist_image = ""; state.albums[1].artist_image = "https://example.test/artist-150";
    state.albums[2].artist = '<img onerror="bad">'; showArtistBrowse()`);
  const html = p.nodes.get("#artists-grid").innerHTML;
  assert.match(html, /https:\/\/example.test\/artist-300/);
  assert.match(html, /&lt;img onerror=&quot;bad&quot;&gt;/);
  assert.match(html, /<span>MA<\/span>/);
  assert.doesNotMatch(html, /<img onerror=/);
  assert.match(html, /loading="lazy" referrerpolicy="no-referrer"/);
});

test("live artist overview cards open albums without exposing image editing", async () => {
  const p=livePage(); await settle(); p.run('showArtistBrowse()');
  const html=p.nodes.get('#artists-grid').innerHTML;
  assert.match(html, /<button class="artist-card" data-browse-artist="Kate Bush"/);
  assert.doesNotMatch(html, /data-artist-image|image-edit-label|Change image|Add image/);
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
});

test("artist header puts its image action on the photo and demo cards keep navigation only", async () => {
  const p = livePage(); await settle();
  p.run('setArtist("Kate Bush")');
  const html = p.nodes.get('#artist-panel').innerHTML;
  assert.match(html, /<button type="button" class="artist-photo image-edit-button" id="change-artist-page-image"/);
  assert.equal((html.match(/Change image/g)||[]).length, 2, 'One accessible label and one overlay label');
  assert.doesNotMatch(html, /artist-meta|albums<|tracks</, 'The redundant header counts are removed');
  assert.match(p.nodes.get('#results-count').textContent, /2 albums by Kate Bush/);
  p.run('state.mode="demo"; showArtistBrowse()');
  assert.doesNotMatch(p.nodes.get('#artists-grid').innerHTML, /data-artist-image=/);
  assert.match(p.nodes.get('#artists-grid').innerHTML, /data-browse-artist=/);
});

test("artist page image editing uses the identity supplying the photo when native names are shared", async () => {
  const p=livePage(); await settle();
  p.run(`state.albums = [
    {...state.albums[0],id:"a",artist:"Shared name",artist_id:"10",artist_image:""},
    {...state.albums[0],id:"b",artist:"Shared name",artist_id:"11",artist_image:"https://example.test/eleven-150"}
  ]; showArtistBrowse()`);
  p.run('setArtist("Shared name")');
  assert.match(p.nodes.get('#artist-panel').innerHTML,/data-artist-page-image-id="11"/);
  p.setFetch(()=>({ok:true,json:async()=>({options:[]})}));
  await p.click({'#change-artist-page-image':{dataset:{artistPageImageId:'11'}}});
  assert.equal(p.run('art.target.id'),'11');
  assert.equal(p.run('art.target.current'),'https://example.test/eleven-300');
});

test("Random album order spans every page, preserves filtered subsets and leaves selection and playback intact", async () => {
  const p = livePage(); await settle();
  p.run(`playTracks(state.details.get("1"), "100");
    state.albums = Array.from({length: 75}, (_, i) => ({...state.albums[0], id: String(i),
      name: "Album " + String(i).padStart(3, "0"), artist: i % 2 ? "Other artist" : "Test artist",
      year: i % 3 ? 2000 : 0, disc: 1}));
    let albumShuffleCalls = 0; Math.random = () => { albumShuffleCalls += 1; return 0; };
    showScreen("albums"); state.selected.add("0");
    $('#albums-browse-options').dataset.browseOptions = 'albums';
    openBrowseOptions($('#albums-browse-options')); chooseBrowseOption('sort:random');`);
  const order = p.json("filteredAlbums().map(a => String(a.id))");
  assert.equal(order.length, 75); assert.equal(new Set(order).size, 75);
  assert.notDeepEqual(order, Array.from({length: 75}, (_, i) => String(i)));
  const requests = p.requests.length, calls = p.run("albumShuffleCalls"), queue = p.json("player.queue");
  const visibleIds = () => [...p.nodes.get("#albums").innerHTML.matchAll(/data-album="([^"]+)"/g)].map(match => match[1]);
  const pages = visibleIds();
  for (let i = 1; i < 4; i++) {
    await p.click({"[data-page]": {dataset: {page: "1"}}}); pages.push(...visibleIds());
  }
  assert.deepEqual(pages, order, "Each displayed album appears once across all pages");
  p.nodes.get("#search").value = "Album 03";
  await p.nodes.get("#search").emit("input"); p.flushTimers(150);
  assert.deepEqual(p.json("filteredAlbums().map(a => String(a.id))"), order.filter(id => Number(id) >= 30 && Number(id) < 40));
  p.nodes.get("#search").value = "";
  await p.nodes.get("#search").emit("input"); p.flushTimers(150);
  p.nodes.get("#filter").value = "year";
  await p.nodes.get("#filter").emit("change");
  assert.deepEqual(p.json("filteredAlbums().map(a => String(a.id))"), order.filter(id => Number(id) % 3 === 0));
  p.nodes.get("#filter").value = "all";
  await p.nodes.get("#filter").emit("change");
  p.run('state.artist = "Test artist"; render()');
  assert.deepEqual(p.json("filteredAlbums().map(a => String(a.id))"), order.filter(id => Number(id) % 2 === 0));
  p.run('state.artist = null; render()');
  p.nodes.get("#per-page").value = "50";
  await p.nodes.get("#per-page").emit("change", {target: p.nodes.get("#per-page")});
  assert.deepEqual(visibleIds(), order.slice(0, 50));
  assert.equal(p.run("albumShuffleCalls"), calls);
  assert.equal(p.requests.length, requests, "Ordering never loads details or writes");
  assert.deepEqual(p.json("[...state.selected]"), ["0"]);
  assert.deepEqual(p.json("player.queue"), queue);
  assert.equal(p.nodes.get("#audio").src, "/api/stream/100?quality=128");
  assert.equal(p.nodes.get("#audio").paused, false);
  assert.match(p.nodes.get('#albums-browse-options').innerHTML, /Random album order/);
});

test("Random album order restores each history shuffle, follows metadata read-backs and resets across libraries", async () => {
  const p = page(); await settle();
  await p.nodes.get("#all-albums").emit("click");
  p.run("Math.random = () => 0");
  p.nodes.get("#sort").value = "random"; await p.nodes.get("#sort").emit("change");
  const original = p.json("filteredAlbums().map(a => String(a.id))");
  await p.click({"[data-album]": {dataset: {album: original[0]}}});
  await p.nodes.get("#all-albums").emit("click");
  p.nodes.get("#sort").value = "title"; await p.nodes.get("#sort").emit("change");
  p.run("Math.random = () => 0.999");
  p.nodes.get("#sort").value = "random"; await p.nodes.get("#sort").emit("change");
  const second = p.json("filteredAlbums().map(a => String(a.id))");
  assert.notDeepEqual(second, original);
  p.history.back(); p.history.back(); await settle();
  assert.equal(p.nodes.get("#sort").value, "random");
  assert.deepEqual(p.json("filteredAlbums().map(a => String(a.id))"), original);
  p.history.forward(); p.history.forward(); await settle();
  assert.deepEqual(p.json("filteredAlbums().map(a => String(a.id))"), second);
  p.run('applyLocally([{kind: "album", albumId: "1", fields: {name: {after: "Renamed album"}}}]); render()');
  assert.deepEqual(p.json("filteredAlbums().map(a => String(a.id))"), second);
  p.run('state.albums = [...state.albums, {...state.albums[0], id: "added", name: "A new album"}]; render()');
  assert.deepEqual(p.json("filteredAlbums().map(a => String(a.id))"), [...second, "added"]);
  p.run('state.albums = state.albums.filter(a => String(a.id) !== "added"); render()');
  assert.deepEqual(p.json("filteredAlbums().map(a => String(a.id))"), second);
  const saved = p.json("history.state"), generation = p.run("albumOrder.library");
  p.run('Math.random = () => 0; useLocal(demoLibrary(), "demo"); render()');
  assert.notEqual(p.run("albumOrder.library"), generation);
  p.run(`showRoute({screen: "albums"}, ${JSON.stringify(saved)})`);
  assert.notDeepEqual(p.json("filteredAlbums().map(a => String(a.id))"), saved.albumsRandomIds,
    "History from a replaced library cannot reinstate its old permutation");
  const localGeneration = p.run("albumOrder.library");
  p.setFetch(async url => {
    assert.equal(url, "/api/library");
    return {ok: true, json: async () => ({albums: p.json("state.albums"), artists: []})};
  });
  await p.run("loadLive()"); await settle();
  assert.notEqual(p.run("albumOrder.library"), localGeneration);
});

test("Random album order counts multi-disc sets once and an already checked choice does not reshuffle", async () => {
  const p = setPage(); await settle();
  await p.nodes.get("#all-albums").emit("click");
  p.run(`Math.random = () => 0; $('#albums-browse-options').dataset.browseOptions = 'albums';
    openBrowseOptions($('#albums-browse-options')); chooseBrowseOption('sort:random');`);
  const order = p.json("filteredAlbums().map(a => String(a.id))"), requests = p.requests.length;
  assert.equal(order.length, 7);
  assert.equal(order.filter(id => ["71", "72", "73"].includes(id)).length, 1);
  p.run("Math.random = () => 0.999; openBrowseOptions($('#albums-browse-options')); chooseBrowseOption('sort:random')");
  assert.deepEqual(p.json("filteredAlbums().map(a => String(a.id))"), order);
  assert.equal(p.requests.length, requests);
  p.run("openBrowseOptions($('#albums-browse-options')); chooseBrowseOption('sort:title'); openBrowseOptions($('#albums-browse-options')); chooseBrowseOption('sort:random')");
  assert.notDeepEqual(p.json("filteredAlbums().map(a => String(a.id))"), order);
});

test("Random album artists keeps one complete order across pages, filters and Back without loading tracks", async () => {
  const p = livePage(); await settle();
  p.run(`playTracks(state.details.get("1"), "100");
    state.albums = Array.from({length: 75}, (_, i) => ({...state.albums[0], id: String(i),
      artist: "Artist " + String(i).padStart(3, "0"), artist_image: i % 3 ? "https://example.test/photo" : ""}));
    let shuffleCalls = 0; Math.random = () => { shuffleCalls += 1; return 0; }; showArtistBrowse()`);
  p.nodes.get("#artists-sort").value = "random";
  await p.nodes.get("#artists-sort").emit("change");
  const order = p.json("filteredArtistGroups().map(([name]) => name)");
  assert.equal(order.length, 75);
  assert.equal(new Set(order).size, 75);
  assert.notDeepEqual(order, [...order].sort());
  const requests = p.requests.length, shuffleCalls = p.run("shuffleCalls");
  const visibleNames = () => [...p.nodes.get("#artists-grid").innerHTML.matchAll(/data-browse-artist="([^"]+)"/g)].map(match => match[1]);
  const pages = visibleNames();
  for (let pageIndex = 1; pageIndex < 4; pageIndex++) {
    await p.click({"[data-artist-page]": {dataset: {artistPage: "1"}}});
    pages.push(...visibleNames());
  }
  assert.deepEqual(pages, order, "Every artist appears once across all pages");
  await p.click({"[data-browse-artist]": {dataset: {browseArtist: order[72]}}});
  await p.nodes.get("#artist-back").emit("click");
  assert.equal(p.nodes.get("#artists-sort").value, "random");
  assert.equal(p.run("artistBrowse.page"), 3);
  assert.deepEqual(visibleNames(), order.slice(72));
  p.nodes.get("#artists-search").value = "Artist 03";
  await p.nodes.get("#artists-search").emit("input"); p.flushTimers(150);
  assert.deepEqual(p.json("filteredArtistGroups().map(([name]) => name)"), order.filter(name => name.includes("Artist 03")));
  p.nodes.get("#artists-search").value = "";
  await p.nodes.get("#artists-search").emit("input"); p.flushTimers(150);
  p.nodes.get("#artists-filter").value = "no_image";
  await p.nodes.get("#artists-filter").emit("change");
  assert.deepEqual(p.json("filteredArtistGroups().map(([name]) => name)"), order.filter(name => Number(name.slice(-3)) % 3 === 0));
  p.nodes.get("#artists-filter").value = "all";
  await p.nodes.get("#artists-filter").emit("change");
  p.nodes.get("#artists-per-page").value = "50";
  await p.nodes.get("#artists-per-page").emit("change", {target: p.nodes.get("#artists-per-page")});
  assert.deepEqual(visibleNames(), order.slice(0, 50));
  assert.equal(p.run("shuffleCalls"), shuffleCalls);
  assert.equal(p.requests.length, requests, "Sorting uses existing album summaries only");
  assert.equal(p.nodes.get("#audio").src, "/api/stream/100?quality=128");
  assert.equal(p.nodes.get("#audio").paused, false);
  assert.equal(p.run('browseChoices.views.get("artists").find(option=>option.key==="sort:random").label'), "Random");
});

test("Random artists can reshuffle, follow metadata edits and discard an old library's remembered order", async () => {
  const p = livePage(); await settle();
  p.run("Math.random = () => 0; showArtistBrowse()");
  p.nodes.get("#artists-sort").value = "random";
  await p.nodes.get("#artists-sort").emit("change");
  const original = p.json("filteredArtistGroups().map(([name]) => name)");
  await p.click({"[data-browse-artist]": {dataset: {browseArtist: original[0]}}});
  await p.nodes.get("#show-artists").emit("click");
  p.nodes.get("#artists-sort").value = "az";
  await p.nodes.get("#artists-sort").emit("change");
  assert.deepEqual(p.json("filteredArtistGroups().map(([name]) => name)"), [...original].sort());
  p.run("Math.random = () => 0.999");
  p.nodes.get("#artists-sort").value = "random";
  await p.nodes.get("#artists-sort").emit("change");
  assert.notDeepEqual(p.json("filteredArtistGroups().map(([name]) => name)"), original);
  p.history.back(); p.history.back();
  assert.deepEqual(p.json("filteredArtistGroups().map(([name]) => name)"), original, "Older history restores its own shuffle");
  p.run('applyLocally([{kind: "album", albumId: "1", fields: {artist: {after: "New artist"}}}]); render()');
  assert.deepEqual(p.json("filteredArtistGroups().map(([name]) => name)"), [...original, "New artist"]);
  p.run('state.albums = state.albums.filter(a => a.artist !== "New artist"); render()');
  assert.deepEqual(p.json("filteredArtistGroups().map(([name]) => name)"), original);
  const saved = p.json("history.state");
  p.run('useLocal(demoLibrary().map(a => ({...a, artist: "Replacement " + a.artist})), "demo"); render()');
  assert.equal(p.run("artistBrowse.page"), 0);
  p.run(`showRoute({screen: "artists"}, ${JSON.stringify(saved)})`);
  const replacement = p.json("filteredArtistGroups().map(([name]) => name)");
  assert.equal(replacement.length, 3);
  assert.ok(replacement.every(name => name.startsWith("Replacement ")));
  p.setFetch(async url => {
    assert.equal(url, "/api/library");
    return {ok: true, json: async () => ({albums: p.json('state.albums').map(a => ({...a, artist: "Live " + a.artist})), artists: []})};
  });
  await p.run("loadLive()"); await settle();
  assert.ok(p.json("filteredArtistGroups().map(([name]) => name)").every(name => name.startsWith("Live ")));
  assert.notEqual(p.run("artistBrowse.library"), saved.artistsLibrary);
});

test("an artist card opens all of that artist's albums and keeps music playing", async () => {
  const p = livePage();
  p.run('playTracks(state.details.get("1"), "100"); $("#filter").value = "cover"; $("#search").value = "No match"; showArtistBrowse()');
  await p.click({"[data-browse-artist]": {dataset: {browseArtist: "Kate Bush"}}});
  assert.equal(p.run("state.screen"), "albums");
  assert.equal(p.run("state.artist"), "Kate Bush");
  assert.equal(p.nodes.get("#filter").value, "all");
  assert.equal(p.nodes.get("#search").value, "");
  assert.equal(p.run("filteredAlbums().length"), 2);
  assert.equal(p.nodes.get("#show-artists").classList.contains("active"), false);
  assert.equal(p.nodes.get("#audio").src, "/api/stream/100?quality=128");
  assert.equal(p.nodes.get("#audio").paused, false);
  assert.ok(p.requests.every(r => !r.options?.body));
});

test("artist overview updates after local edits and handles library loading and empty results", () => {
  const p = page();
  p.run('showArtistBrowse(); applyLocally([{kind: "album", albumId: "1", fields: {artist: {after: "New artist"}}}]); render()');
  assert.equal(p.nodes.get("#artists-results").textContent, "4 album artists");
  assert.match(p.nodes.get("#artists-grid").innerHTML, /New artist/);
  assert.match(p.nodes.get("#artists-grid").innerHTML, /1 album<\/span>/);
  p.run("state.albums = []; state.loading = true; artistBrowse.page = 9; render()");
  assert.equal(p.run("artistBrowse.page"), 0);
  assert.match(p.nodes.get("#artists-grid").innerHTML, /Loading album artists/);
  p.run("state.loading = false; render()");
  assert.match(p.nodes.get("#artists-grid").innerHTML, /No album artists match/);
});

test("album artist links and overview remain reachable from the artist grid", async () => {
  const p = page();
  p.run("showArtistBrowse()");
  await p.click({"[data-artist]": {dataset: {artist: "Pink Floyd"}}});
  assert.equal(p.run("state.screen"), "albums");
  assert.equal(p.run("state.artist"), "Pink Floyd");
  p.run("showArtistBrowse()");
  await p.click({"#show-overview": {}});
  assert.equal(p.run("state.screen"), "overview");
  assert.equal(p.nodes.get("#artists-page").hidden, true);
});

// ---- navigation: the start page, browser history and "Back" -------------------------

const settle = () => new Promise(resolve => setImmediate(resolve));

test("Tagcast starts on Album artists, the first page in the sidebar", async () => {
  const p = page();
  await settle();
  assert.equal(p.run("state.screen"), "artists");
  assert.equal(p.location.hash, "#/artists");
  assert.equal(p.nodes.get("#artists-page").hidden, false);
  assert.equal(p.nodes.get("#albums-page").hidden, true);
  const html = readFileSync(path.join(staticDir, "index.html"), "utf8");
  const order = ["show-artists", "all-albums", "show-tracks", "show-overview", "show-history"].map(id => html.indexOf(`id="${id}"`));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.doesNotMatch(html, /import-file|Import library/);
});

test('sidebar shortcuts hide independently of feature settings, persist and preserve essential controls and playback', async () => {
  const storage = {}, p = page({storage}); await settle();
  p.run('state.mode="live"; playTracks(state.details.get(state.albums[0].id)); openSettings()');
  assert.match(p.nodes.get('#settings-content').innerHTML, /id="sidebar-layout-list"/);
  const queue = p.json('player.queue'), src = p.nodes.get('#audio').src, count = p.requests.length, route = p.location.hash;
  const input = {checked:false,dataset:{sidebarItem:'show-genres'},matches(selector) {return selector === '[data-sidebar-item]';}};
  await p.change(input);
  assert.equal(p.nodes.get('#show-genres').hidden, true);
  input.dataset.sidebarItem = 'show-history'; await p.change(input);
  assert.equal(p.nodes.get('#show-history').hidden, false);
  assert.equal(p.nodes.get('#show-artists').hidden, false); assert.equal(p.nodes.get('#all-albums').hidden, false);
  assert.notEqual(p.run('$("#settings-button").hidden'), true);
  input.dataset.sidebarItem = 'show-recently-played'; await p.change(input);
  p.run('playReporting.enabled=true; updateRecentlyPlayedControls()');
  assert.equal(p.nodes.get('#show-recently-played').hidden, true);
  input.checked = true; await p.change(input);
  assert.equal(p.nodes.get('#show-recently-played').hidden, false);
  p.run('playReporting.enabled=false; updateRecentlyPlayedControls()');
  assert.equal(p.nodes.get('#show-recently-played').hidden, true);
  assert.equal(p.requests.length, count); assert.equal(p.location.hash, route);
  assert.deepEqual(p.json('player.queue'), queue); assert.equal(p.nodes.get('#audio').src, src);
  const reloaded = page({storage}); await settle();
  assert.equal(reloaded.nodes.get('#show-genres').hidden, true);
  assert.equal(reloaded.nodes.get('#show-album-guide').hidden, true);
  assert.equal(reloaded.nodes.get('#show-history').hidden, false);
});

test('sidebar order changes DOM and keyboard order, restores defaults, and ignores invalid saved items', async () => {
  const storage = {'tagcast-sidebar':JSON.stringify({order:['unknown','show-genres','show-genres'],hidden:['show-artists','unknown','show-composers']})};
  const p = page({storage}); await settle();
  assert.equal(p.run('sidebarLayout.order[0]'), 'show-genres');
  assert.equal(p.nodes.get('#workspace-nav').children[0], p.nodes.get('#show-genres'));
  assert.equal(p.nodes.get('#show-artists').hidden, false);
  assert.equal(p.nodes.get('#show-composers').hidden, true);
  assert.equal(new Set(p.json('sidebarLayout.order')).size, p.run('SIDEBAR_ITEMS.length'));
  await p.click({'[data-sidebar-move]': {dataset:{sidebarMove:'show-genres',direction:'1'}}});
  assert.equal(p.nodes.get('#workspace-nav').children[1], p.nodes.get('#show-genres'));
  assert.equal(JSON.parse(storage['tagcast-sidebar']).order[1], 'show-genres');
  const reloaded = page({storage}); await settle();
  assert.equal(reloaded.nodes.get('#workspace-nav').children[1], reloaded.nodes.get('#show-genres'));
  await p.click({'[data-sidebar-reset]': {}});
  assert.deepEqual(p.json('sidebarLayout.order'), p.json('SIDEBAR_ITEMS.map(i=>i[0])'));
  assert.equal(p.nodes.get('#workspace-nav').children[0], p.nodes.get('#show-artists'));
  assert.equal(p.nodes.get('#show-composers').hidden, false);
  assert.equal(p.nodes.get('#show-album-guide').hidden, true, 'Restoring shortcuts cannot enable a feature');
  p.run('localStorage.setItem = () => {throw Error("Storage unavailable")}; sidebarLayout.hidden=["show-genres"]; saveSidebarLayout()');
  assert.equal(p.nodes.get('#show-genres').hidden, true);
  assert.match(p.nodes.get('#toast').textContent, /could not save/);
  for (const saved of ['broken', 'null', '[]', '{"order":12,"hidden":false}']) {
    const fresh = page({storage:{'tagcast-sidebar':saved}}); await settle();
    assert.deepEqual(fresh.json('sidebarLayout.order'), fresh.json('SIDEBAR_ITEMS.map(i=>i[0])'));
  }
});

test("Back returns from an album to the artist and then to the artist grid as it was", async () => {
  const p = page();
  await settle();
  p.nodes.get("#artists-search").value = "a";
  p.run("artistBrowse.page = 0; renderArtistBrowse()");
  await p.click({"[data-browse-artist]": {dataset: {browseArtist: "Kate Bush"}}});
  assert.equal(p.location.hash, "#/artist/Kate%20Bush");
  assert.equal(p.nodes.get("#artist-back").hidden, false);
  assert.equal(p.nodes.get("#artist-back").textContent, "← Back to Artist");
  await p.click({"[data-album]": {dataset: {album: "3"}}});
  assert.equal(p.location.hash, "#/album/3");
  assert.match(p.nodes.get("#breadcrumb").innerHTML, /Artist.*Kate Bush/);
  await p.click({"[data-album-crumb]": {dataset: {albumCrumb: "1"}}});
  assert.equal(p.run("state.screen"), "albums");
  assert.equal(p.run("state.artist"), "Kate Bush");
  await p.nodes.get("#artist-back").emit("click");
  assert.equal(p.run("state.screen"), "artists");
  assert.equal(p.nodes.get("#artists-search").value, "a", "The artist search is restored");
  p.history.forward();
  assert.equal(p.run("state.artist"), "Kate Bush");
  assert.equal(p.run("state.screen"), "albums");
});

test("an album opened from the Overview goes back to the Overview", async () => {
  const p = page();
  await settle();
  await p.click({"#show-overview": {}});
  await p.click({"[data-album]": {dataset: {album: "2"}}});
  assert.match(p.nodes.get("#breadcrumb").innerHTML, /Overview/);
  await p.click({"[data-album-crumb]": {dataset: {albumCrumb: "0"}}});
  assert.equal(p.run("state.screen"), "overview");
  assert.equal(p.location.hash, "#/overview");
});

test("the browser's Back restores the album list's search, filter and page", async () => {
  const p = page();
  await settle();
  await p.nodes.get("#all-albums").emit("click");
  p.nodes.get("#filter").value = "year"; p.nodes.get("#search").value = "kate";
  p.run("state.page = 0; render()");
  await p.click({"[data-album]": {dataset: {album: "3"}}});
  p.nodes.get("#filter").value = "all"; p.nodes.get("#search").value = "";
  p.history.back();
  assert.equal(p.run("state.screen"), "albums");
  assert.equal(p.nodes.get("#filter").value, "year");
  assert.equal(p.nodes.get("#search").value, "kate");
  assert.equal(p.location.hash, "#/albums");
});

test("Back keeps an open editor and its page in place", async () => {
  const p = page();
  await settle();
  await p.click({"[data-album]": {dataset: {album: "1"}}});
  await p.click({"[data-edit-album]": {dataset: {editAlbum: "1"}}});
  p.history.back();
  assert.equal(p.run("state.screen"), "album");
  assert.equal(p.run("albumView.id"), "1");
  assert.equal(p.location.hash, "#/album/1");
  assert.equal(p.nodes.get("#editor").open, true);
  assert.match(p.nodes.get("#toast").textContent, /Close the editor first/);
});

test("an address of an album opens that album once the library is there", async () => {
  const p = page({hash: "#/album/3"});
  assert.equal(p.run("state.screen"), "artists");
  await settle();
  assert.equal(p.run("state.screen"), "album");
  assert.equal(p.run("albumView.id"), "3");
  assert.equal(p.location.hash, "#/album/3");
  const unknown = page({hash: "#/album/999"});
  await settle();
  assert.equal(unknown.run("state.screen"), "artists");
  assert.equal(unknown.location.hash, "#/artists");
});

// The demo library plus a set of three discs, as iBroadcast sends it while
// "Combine Multi-Disc Album Sets" is off: one album per disc, with the same title.
// Fork v95: with "All", albums come first, then EPs, then singles; each group keeps the chosen sort.
function grouped(p, ids) {
  return p.json(`(() => { const rank = {album: 0, ep: 1, single: 2}, shelf = new Map(albumShelf().map(a => [String(a.id), a]));
    return ${JSON.stringify(ids)}.map((id, i) => [id, i]).sort((a, b) => rank[releaseKind(shelf.get(a[0]))] - rank[releaseKind(shelf.get(b[0]))] || a[1] - b[1]).map(x => x[0]); })()`);
}

function setPage() {
  const p = page();
  p.run(`const discs = [1, 2, 3].map(n => ({id: 70 + n, artist: "Pink Floyd", name: "The Wall", year: 0,
      disc: n, color: colors[0], tracks: [1, 2].map(t => ({id: (70 + n) * 100 + t, title: "Part " + n + "." + t,
      artist: "Pink Floyd", year: 1979, genre: "Rock", track: t, length: 60}))}));
    useLocal([...demoLibrary(), ...discs], "demo"); render()`);
  return p;
}

test("album sorting keeps sets together, missing years last and restores the chosen order on Back", async () => {
  const p = setPage();
  await settle();
  await p.nodes.get("#all-albums").emit("click");
  const summaries = p.json("state.albums.map(a => a.id)");
  const orders = {
    artist: ["3", "4", "6", "5", "2", "71", "1"],
    artist_za: ["2", "71", "1", "6", "5", "3", "4"],
    title: ["6", "3", "5", "2", "4", "71", "1"],
    title_za: ["1", "71", "4", "2", "5", "3", "6"],
    year: ["1", "4", "6", "5", "2", "3", "71"],
    newest: ["2", "5", "6", "4", "1", "3", "71"],
  };
  for (const [sort, ids] of Object.entries(orders)) {
    p.nodes.get("#sort").value = sort;
    p.run("state.page = 9");
    await p.nodes.get("#sort").emit("change");
    assert.equal(p.run("state.page"), 0);
    assert.deepEqual(p.json("filteredAlbums().map(a => a.id)"), grouped(p, ids), sort);
  }
  assert.deepEqual(p.json("state.albums.map(a => a.id)"), summaries, "Sorting preserves the library summaries");
  await p.click({"[data-album]": {dataset: {album: "71"}}});
  p.nodes.get("#sort").value = "artist";
  p.history.back();
  assert.equal(p.nodes.get("#sort").value, "newest");
  assert.deepEqual(p.json("filteredAlbums().map(a => a.id)"), grouped(p, orders.newest));
});

test("the discs of a set are one album in the lists, with their numbers added up", async () => {
  const p = setPage();
  await settle();
  const ids = p.json("filteredAlbums().map(a => a.id)");
  assert.equal(ids.length, 7);
  assert.ok(ids.includes("71") && !ids.includes("72") && !ids.includes("73"));
  assert.equal(p.nodes.get("#album-count").textContent, "7");
  const set = p.json('filteredAlbums().find(a => a.id === "71")');
  assert.equal(set.track_count, 6);
  assert.equal(set.discs.length, 3);
  assert.equal(set.year, 0, "One disc without a year makes the set miss a year");
  p.nodes.get("#filter").value = "year";
  assert.ok(p.json("filteredAlbums().map(a => a.id)").includes("71"));
  p.nodes.get("#filter").value = "all";
  await p.nodes.get("#all-albums").emit("click");
  const card = p.nodes.get("#albums").innerHTML.match(/<article[^]*?<\/article>/g).find(html => html.includes('data-album="71"'));
  assert.match(card, /6 tracks · album · <span class="disc-icons" role="img" aria-label="3 discs"/);
  assert.equal(card.match(/<span class="disc-icons"[^]*?<\/span>/)[0].match(/<svg/g).length, 3, "One CD icon per disc");
  assert.match(p.run("discIcons(9)"), /<small>9<\/small>/);
  assert.equal(p.run("discIcons(9)").match(/<svg/g).length, 6);
  assert.equal(p.json("artistGroups()").find(([name]) => name === "Pink Floyd")[1].count, 3);
});

test("the album page of a set lists every disc and plays them as one album", async () => {
  const p = setPage();
  await settle();
  p.run('state.mode = "live"');
  await p.click({"[data-album]": {dataset: {album: "72"}}});
  assert.equal(p.run("albumView.id"), "71", "Any disc opens the set under its first disc");
  assert.equal(p.location.hash, "#/album/71");
  const html = p.nodes.get("#album-page").innerHTML;
  assert.match(html, /Year unknown · 6 tracks · <span class="disc-icons" role="img" aria-label="3 discs"[^]*<\/span> · 6:00/);
  assert.match(html, /Disc 1<\/span>[\s\S]*Part 1\.2[\s\S]*Disc 3<\/span>[\s\S]*Part 3\.2/);
  assert.equal((html.match(/class="disc-gap"/g) || []).length, 2, "Space between the discs, not above the first");
  assert.ok(html.indexOf('class="disc-gap"') > html.indexOf("Part 1.2"));
  assert.match(html, /data-edit-album="71,72,73">Edit</);
  assert.match(html, /data-edit-album="73">Edit disc 3/);
  await p.click({"[data-play-album]": {dataset: {playAlbumId: "71"}}});
  assert.equal(p.run("player.queue.length"), 6);
  p.run("player.index = 1; playCurrent()");
  await p.nodes.get("#audio").emit("ended");
  assert.equal(p.nodes.get("#audio").src, "/api/stream/7201?quality=128", "Playback continues on the next disc");
});

test("a set is edited as one album and saved per disc", async () => {
  const p = setPage();
  await p.click({"[data-edit-album]": {dataset: {editAlbum: "71,72,73"}}});
  assert.equal(p.run("editing.set"), true);
  assert.equal(p.run("editing.bulk"), false);
  const html = p.nodes.get("#editor-content").innerHTML;
  assert.match(html, /ONE ALBUM \/ ALL 3 DISCS/);
  assert.doesNotMatch(html, /name="disc"/, "One disc number for every disc would break the set");
  assert.match(html, /name="year"[^>]*value=""/);
  assert.match(html, /Disc 2<\/td>/);
  p.nodes.get("#metadata-form").elements = {namedItem: name => name === "year" ? {type: "number", value: "1980", disabled: false} : null};
  p.run('editing.dirty.add("year"); buildReview()');
  assert.equal(p.run("pending.scope"), "album");
  assert.deepEqual(p.json('pending.changes.filter(c => c.kind === "album").map(c => [String(c.id), c.label, c.fields.year.after])'),
    [["71", "The Wall · Disc 1", 1980], ["72", "The Wall · Disc 2", 1980], ["73", "The Wall · Disc 3", 1980]]);
  p.run("applyDraft()");
  assert.equal(p.json('filteredAlbums().find(a => a.id === "71")').year, 1980);
});

test("one disc can still be edited on its own, and opens the whole set from there", async () => {
  const p = setPage();
  await p.run('openEditor(["72"])');
  assert.equal(p.run("editing.set"), false);
  const html = p.nodes.get("#editor-content").innerHTML;
  assert.match(html, /name="disc"/);
  assert.match(html, /Disc 2 of 3/);
  p.nodes.get("#editor").close();
  await p.click({"[data-edit-set]": {dataset: {editSet: "72"}}});
  assert.deepEqual(p.json("editing.ids"), ["71", "72", "73"]);
  assert.equal(p.run("state.artist"), null, "Editing the set does not leave the page you are on");
});

test("selecting a set selects all its discs; a selection with two discs of a set hides the disc number", async () => {
  const p = setPage();
  p.run('setArtist("Pink Floyd")');
  await p.change({matches: s => s === "[data-select]", checked: true, dataset: {select: "71"}});
  assert.deepEqual(p.json("[...state.selected]"), ["71", "72", "73"]);
  assert.equal(p.nodes.get("#selection-count").textContent, "1 album selected · Pink Floyd");
  await p.run('openEditor([...state.selected, "1"])');
  assert.equal(p.run("editing.bulk"), true);
  assert.doesNotMatch(p.nodes.get("#editor-content").innerHTML, /name="disc"/);
  p.nodes.get("#editor").close();
  await p.change({matches: s => s === "[data-select]", checked: false, dataset: {select: "71"}});
  assert.equal(p.run("state.selected.size"), 0);
});

test("Next album goes from the album before a set to the whole set, and on past it", async () => {
  const p = setPage();
  assert.equal(p.run('nextAlbumId("2")'), "71");
  assert.equal(p.run('nextAlbumId("73")'), "1");
  await p.run('openEditor(["2"])');
  await p.click({"#next-album": {}});
  assert.deepEqual(p.json("editing.ids"), ["71", "72", "73"]);
});

test("a set gets one cover: uploaded once, then put on every disc in the background, each with its own History entry", async () => {
  const p = setPage();
  const posts = [];
  let fail = 0;
  p.setFetch(async (url, options) => {
    if (url.startsWith("/api/artwork/related")) return {ok: true, json: async () => ({artwork: []})};
    if (url === "/api/artwork") {
      const body = JSON.parse(options.body);
      posts.push(body);
      if (fail && posts.length === fail) return {ok: false, status: 502, json: async () => ({error: "iBroadcast did not answer."})};
      const previous = {tracks: Object.fromEntries(Object.keys(body.before.tracks).map(id => [id, 0]))};
      return {ok: true, json: async () => ({artwork_id: 555, image: "https://example.test/555-300", job: `job-${body.id}`, note: "", previous,
        results: [{kind: "album", id: body.id, label: body.label, fields: ["cover"], status: "sent"}]})};
    }
    return {ok: true, json: async () => ({state: "checking"})};
  });
  p.run('state.mode = "live"');
  await p.run('openEditor(["71", "72", "73"])');
  assert.match(p.nodes.get("#editor-content").innerHTML, /id="change-cover"/);
  p.run("openArtwork(albumArtTarget()); choose(addOption({url: 'https://example.test/wall.jpg', thumb: 'x', source: 'Your address'}))");
  assert.match(p.nodes.get("#artwork-content").innerHTML, /on all 3 discs/);
  fail = 2;
  const saving = p.run("saveArtwork()");
  assert.equal(p.nodes.get("#artwork").open, false, "The dialog closes at once; the work goes on in the background");
  assert.match(p.nodes.get("#toast").textContent, /in the background/);
  await saving;
  assert.match(p.nodes.get("#toast").textContent, /1 of 3 discs have the new cover[^]*Already in iBroadcast/);
  fail = 0;
  p.run("openArtwork(albumArtTarget()); choose(addOption({artwork_id: 555, url: 'https://example.test/555-1000', thumb: 'x', source: 'iBroadcast'}))");
  await p.run("saveArtwork()");
  assert.deepEqual(posts.map(b => [b.id, b.source]), [
    ["71", {url: "https://example.test/wall.jpg"}], ["72", {artwork_id: 555}],
    ["71", {artwork_id: 555}], ["72", {artwork_id: 555}], ["73", {artwork_id: 555}]]);
  assert.deepEqual(p.json("state.history.map(h => h.artwork.label)"), ["The Wall · Disc 3", "The Wall · Disc 2", "The Wall · Disc 1", "The Wall · Disc 1"]);
  assert.deepEqual(p.json('["71", "72", "73"].map(id => state.details.get(id).artwork)'), Array(3).fill("https://example.test/555-300"));
  assert.match(p.nodes.get("#toast").textContent, /saved on all 3 discs/);
});

test("you choose how many albums and album artists a page shows, and Tagcast remembers it", async () => {
  const storage = {};
  const p = page({storage});
  p.run(`state.albums = Array.from({length: 230}, (_, i) => ({...state.albums[0], id: String(i), artist: "Artist " + String(i).padStart(3, "0")}));
    setArtist(null)`);
  assert.equal(p.nodes.get("#per-page").value, "24", "Covers show 24 until you choose");
  assert.equal((p.nodes.get("#albums").innerHTML.match(/<article/g) || []).length, 24);
  p.run("state.page = 4; render()");
  p.nodes.get("#per-page").value = "50";
  await p.nodes.get("#per-page").emit("change", {target: p.nodes.get("#per-page")});
  assert.equal((p.nodes.get("#albums").innerHTML.match(/<article/g) || []).length, 50);
  assert.equal(p.run("state.page"), 1, "Album 97 of the old page 5 is on the new page 2");
  assert.match(p.nodes.get("#pagination").innerHTML, /Page 2 of 5/);
  await p.click({"[data-view]": {dataset: {view: "list"}}});
  assert.equal(p.nodes.get("#per-page").value, "50", "The choice holds for the list too");
  p.run("showArtistBrowse()");
  assert.equal((p.nodes.get("#artists-grid").innerHTML.match(/data-browse-artist=/g) || []).length, 24);
  p.nodes.get("#artists-per-page").value = "200";
  await p.nodes.get("#artists-per-page").emit("change", {target: p.nodes.get("#artists-per-page")});
  assert.equal((p.nodes.get("#artists-grid").innerHTML.match(/data-browse-artist=/g) || []).length, 200);
  assert.deepEqual([storage["tagcast-per-page"], storage["tagcast-artists-per-page"]], ["50", "200"]);
  const again = page({storage});
  assert.equal(again.run("pageSize()"), 50);
  assert.equal(again.run("artistBrowse.pageSize"), 200);
});

test("Duplicate badges mark repeated titles only; extra-copy selection requires matching titles per disc", async () => {
  const p = page();
  p.run(`const album = state.details.get("5"); album.tracks.push(
      {...album.tracks[2], id: 599, title: " TEARDROP "},
      {...album.tracks[2], id: 598, track: 17},
      {...album.tracks[2], id: 597, title: "Different song"},
      {id: 596, title: "Unknown", track: 0}, {id: 595, title: "Unknown"});
    state.albums = [...state.details.values()].map(summarize); render()`);
  p.nodes.get("#filter").value = "duplicates";
  assert.deepEqual(p.json("filteredAlbums().map(a => String(a.id))"), ["5"]);
  await p.run('openAlbum("5")');
  assert.equal((p.nodes.get("#album-page").innerHTML.match(/>Duplicated</g) || []).length, 5, "Every repeated title is marked (Teardrop x3, Unknown x2); a repeated number with a different title is not");
  assert.deepEqual(p.json('extraCopies([state.details.get("5")])'), ["599"], "Reprises and missing numbers are not selected");
  const sets = setPage();
  sets.run(`state.details.get("72").tracks.push({...state.details.get("72").tracks[0], id: 7299});
    state.details.get("73").tracks[0].title = "Part 2.1";
    state.albums = [...state.details.values()].map(summarize)`);
  assert.equal(sets.json('albumShelf().find(a => a.id === "71")').duplicates, 1, "A set adds up its discs");
  assert.deepEqual(sets.json('extraCopies([state.details.get("72"), state.details.get("73")])'), ["7299"], "Separate discs stay separate");
});

test("Quote variants agree across duplicate filters, badges and extra-copy selection", async () => {
  const p = page();
  const plain = "Red Shoes (from the Dumplin' Original Motion Picture Soundtrack)";
  const quoted = 'Red Shoes (from the "Dumplin\'" Original Motion Picture Soundtrack)';
  const curly = "Red Shoes (from the “Dumplin’” Original Motion Picture Soundtrack)";
  p.run(`useLocal([{id: 91, name: "Dumplin'", artist: "Dolly Parton", disc: 1, year: 2018,
    tracks: [
      {id: 941, title: ${JSON.stringify(plain)}, track: 4},
      {id: 942, title: ${JSON.stringify(quoted)}, track: 4},
      {id: 943, title: ${JSON.stringify(curly)}, track: 4},
      {id: 944, title: ${JSON.stringify(plain)}, track: 17},
      {id: 945, title: ${JSON.stringify(plain + " (Live)")}, track: 4}
    ]}], "demo"); render()`);
  p.nodes.get("#filter").value = "duplicates";
  assert.deepEqual(p.json("filteredAlbums().map(a => a.id)"), ["91"]);
  assert.equal(p.run('state.albums[0].duplicates'), 3);
  await p.run('openAlbum("91")');
  assert.equal((p.nodes.get("#album-page").innerHTML.match(/>Duplicated</g) || []).length, 4);
  assert.deepEqual(p.json('extraCopies([state.details.get("91")])'), ["942", "943"]);
  assert.deepEqual(p.json('state.details.get("91").tracks.slice(0, 3).map(t => t.title)'), [plain, quoted, curly]);
  for (const [first, second] of [["Song (Live)", "Song"], ["Song (Radio Edit)", "Song"],
    ["Song (Parts I–V)", "Song (Parts VI–IX)"], ["Rock & Roll", "Rock Roll"]]) {
    assert.notEqual(p.run(`titleKey(${JSON.stringify(first)})`), p.run(`titleKey(${JSON.stringify(second)})`));
  }
  assert.equal(p.run('duplicateTrackKey({track: 4, title: "\\\"\\\""})'), "", "Quote-only titles are not matched");
});

test('Repeated titles find soundtrack title variants, while extra-copy selection keeps different titles', async () => {
  const p = page(); await settle();
  const first = 'Sous le soleil exactement', second = "C'est la cristallisation comme dit Stendhal";
  const tracks = [
    {id: 901, title: first, artist: 'Michel Colombier', track: 1},
    {id: 902, title: first, artist: 'Anna Karina', track: 2},
    {id: 903, title: first + ' (Bande originale de la comédie musicale télévisée "Anna")', artist: 'Anna Karina', track: 2},
    {id: 904, title: second, artist: 'Serge Gainsbourg', track: 3},
    {id: 905, title: second + ' (BOF "Anna")', artist: 'Serge Gainsbourg', track: 3},
    {id: 906, title: 'Pas mal pas mal du tout', track: 4},
    {id: 907, title: 'Pas mal pas mal du tout', track: 4},
    {id: 908, title: first, track: 17},
    {id: 909, title: 'Unknown', track: 0}, {id: 910, title: 'Unknown'}];
  const album = {id: 91, name: 'Anna', artist: 'Serge Gainsbourg', disc: 1, year: 1967, tracks};
  p.run(`useLocal([${JSON.stringify(album)}], "live"); playTracks(state.details.get("91")); render()`);
  const queue = p.json('player.queue'), source = p.nodes.get('#audio').src;
  const summary = p.json('state.albums[0]'), detail = p.json('state.details.get("91")');
  assert.deepEqual([summary.repeated_numbers, summary.duplicates], [3, 4]);
  p.run('state.details = new Map()'); // The live album list has summaries only.
  const before = p.requests.length;
  p.nodes.get('#filter').value = 'duplicates'; p.run('render()');
  assert.deepEqual(p.json('filteredAlbums().map(a => a.id)'), ['91']);
  assert.equal(p.requests.length, before, 'Finding candidates never downloads album tracks');
  assert.match(p.nodes.get('#page-subtitle').textContent, /same title appears more than once/);
  p.setFetch(url => {
    assert.equal(url, '/api/albums?ids=91');
    return {ok: true, json: async () => ({albums: [detail]})};
  });
  await p.run('openAlbum("91")');
  const html = p.nodes.get('#album-page').innerHTML;
  assert.equal((html.match(/>Duplicated</g) || []).length, 7, "901, 902, 908 (same title), 906, 907, 909, 910");
  assert.equal((html.match(/title="This title appears more than once on this album/g) || []).length, 7);
  assert.match(html.match(/<tr data-row="901"[\s\S]*?<\/tr>/)[0], />Duplicated</, 'The same title at another track number is flagged');
  assert.doesNotMatch(html.match(/<tr data-row="903"[\s\S]*?<\/tr>/)[0], />Duplicated</, 'A different title at the same number is not');
  await p.click({'[data-trash-start]': {}});
  await p.click({'[data-trash-duplicates]': {}});
  assert.deepEqual(p.json('[...albumView.trash]'), ['907'], 'Only the matching title is preselected');
  assert.deepEqual(p.json('player.queue'), queue);
  assert.equal(p.nodes.get('#audio').src, source);
  assert.equal(p.nodes.get('#audio').paused, false);
  assert.equal(p.requests.filter(r => r.options?.method === 'POST').length, 0);
  assert.deepEqual(p.json('state.details.get("91").tracks.map(t => t.title)'), tracks.map(t => t.title));
});

test('Repeated-title counts stay per disc when albums are merged', () => {
  const p = setPage();
  p.run('state.albums = [...state.details.values()].map(summarize)');
  p.nodes.get('#filter').value = 'duplicates';
  assert.deepEqual(p.json('filteredAlbums().map(a => a.id)'), []);
  p.run(`state.details.get("72").tracks.push({...state.details.get("72").tracks[0], id: 7298, title: "Different title"});
    state.albums = [...state.details.values()].map(summarize)`);
  assert.deepEqual(p.json('filteredAlbums().map(a => a.id)'), [], "Same number, different title: not a duplicate");
  p.run(`state.details.get("72").tracks.push({...state.details.get("72").tracks[0], id: 7299});
    state.albums = [...state.details.values()].map(summarize)`);
  assert.deepEqual(p.json('filteredAlbums().map(a => a.id)'), ['71']);
  assert.deepEqual(p.json('[(albumShelf().find(a => a.id === "71")).repeated_numbers, (albumShelf().find(a => a.id === "71")).duplicates]'), [2, 1]);
  assert.deepEqual(p.json('extraCopies([state.details.get("72"), state.details.get("73")])'), ["7299"], "Only the exact same-number, same-title copy is a removable extra");
});

test('Native combined sets retain original disc boundaries for duplicate badges and selection', async () => {
  const p = page(); await settle();
  p.run(`useLocal([{id: 91, name: "Combined set", artist: "Artist", year: 1970, disc: 1,
    tracks: [{id: 1, album_id: "81", track: 1, title: "Same title"},
             {id: 2, album_id: "82", track: 1, title: "Same title"}]}], "demo"); render()`);
  p.nodes.get('#filter').value = 'duplicates';
  assert.deepEqual(p.json('filteredAlbums().map(a => a.id)'), []);
  await p.run('openAlbum("91")');
  assert.doesNotMatch(p.nodes.get('#album-page').innerHTML, />Duplicated</);
  assert.deepEqual(p.json('extraCopies([state.details.get("91")])'), []);
  p.run(`state.details.get("91").tracks.push({id: 3, album_id: "82", track: 1, title: "Different title"});
    state.albums = [...state.details.values()].map(summarize); render()`);
  assert.deepEqual(p.json('filteredAlbums().map(a => a.id)'), [], "A different title at the same number is not a duplicate");
  p.run(`state.details.get("91").tracks.push({id: 4, album_id: "82", track: 2, title: "Same title"});
    state.albums = [...state.details.values()].map(summarize); render()`);
  assert.deepEqual(p.json('filteredAlbums().map(a => a.id)'), ['91']);
  assert.equal((p.nodes.get('#album-page').innerHTML.match(/>Duplicated</g) || []).length, 2);
  assert.deepEqual(p.json('extraCopies([state.details.get("91")])'), []);
});

test('The album overview and track rows mark repeated titles with the same Duplicated label', async () => {
  const p = page(); await settle();
  p.run(`useLocal([{id: 91, name: "Listen", artist: "A Flock of Seagulls", year: 1983, disc: 1,
    tracks: [{id: 901, album_id: "91", track: 9, title: "The Fall", genre: "Pop"},
             {id: 902, album_id: "91", track: 10, title: "(It's Not Me) Talking", genre: "Pop"},
             {id: 903, album_id: "91", track: 11, title: "(It's Not Me) Talking", genre: "Pop"}]},
    {id: 92, name: "No duplicates", artist: "Artist", year: 1980, disc: 1,
     tracks: [{id: 904, track: 1, title: "First song"}, {id: 905, track: 1, title: "Second song"}]}], "live"); render()`);
  const detail = p.json('state.details.get("91")');
  p.run('state.details = new Map()');
  const before = p.requests.length;
  assert.equal((p.nodes.get('#albums').innerHTML.match(/>Duplicated</g) || []).length, 1,
    'The unfiltered overview marks candidates using compact summaries only');
  p.nodes.get('#filter').value = 'duplicates'; p.run('render()');
  assert.deepEqual(p.json('filteredAlbums().map(a => a.id)'), ['91']);
  assert.equal((p.nodes.get('#albums').innerHTML.match(/>Duplicated</g) || []).length, 1);
  p.run('state.view = "list"; render()');
  assert.equal((p.nodes.get('#albums').innerHTML.match(/>Duplicated</g) || []).length, 1);
  assert.equal(p.requests.length, before, 'Grid, list and filtering never download track details');
  assert.match(p.run('duplicateAlbumBadge({duplicates: 1})'), />Duplicated</,
    'Older compact summaries still mark known candidates');
  p.setFetch(url => {
    assert.equal(url, '/api/albums?ids=91');
    return {ok: true, json: async () => ({albums: [detail]})};
  });
  await p.run('openAlbum("91")');
  const html = p.nodes.get('#album-page').innerHTML;
  for (const id of [902, 903]) assert.match(html.match(new RegExp(`<tr data-row="${id}"[\\s\\S]*?<\\/tr>`))[0], />Duplicated</);
  assert.doesNotMatch(html.match(/<tr data-row="901"[\s\S]*?<\/tr>/)[0], />Duplicated</);
  assert.deepEqual(p.json('extraCopies([state.details.get("91")])'), [],
    'Marking a different version does not automatically select it for removal');
  assert.equal(p.requests.filter(r => r.options?.method === 'POST').length, 0);
});

test("Overview artist-image health opens only the missing album artists and preserves paging, history and playback", async () => {
  const p = livePage(); await settle();
  p.run(`playTracks(state.details.get("1"));
    state.albums = Array.from({length: 273}, (_, i) => ({...state.albums[0], id: String(i + 1000),
      artist: (i < 72 ? "Missing " : "With image ") + String(i).padStart(3, "0"),
      artist_image: i < 72 ? "" : "https://example.test/photo"}));
    state.albums.push({...state.albums[0], id: "2000", artist: "Various Artists", artist_image: ""});
    $("#artists-search").value = "With image"; $("#artists-filter").value = "all";
    artistBrowse.page = 8; $("#artists-sort").value = "za";
    $("#filter").value = "cover"; $("#search").value = "stale album search"; state.artist = "Stale artist"`);
  const stats = {health: {artist_image: {missing: 72, total: 273}}, formats: [], uploads: [],
    top_tracks: [], top_albums: [], top_artists: []};
  p.setFetch(url => {
    assert.equal(url, '/api/overview');
    return {ok: true, json: async () => ({account: {preferences: {}, linked: {}}, stats})};
  });
  p.run('showScreen("overview")'); await settle();
  assert.match(p.nodes.get('#overview-page').innerHTML, /72 album artists without an image/);
  assert.match(p.nodes.get('#overview-page').innerHTML, /data-health="artist_image">Show album artists →/);
  const source = p.nodes.get('#audio').src, queue = p.json('player.queue'), requests = p.requests.length;
  await p.click({'[data-health]': {dataset: {health: 'artist_image'}}});
  assert.equal(p.run('state.screen'), 'artists');
  assert.equal(p.location.hash, '#/artists');
  assert.equal(p.nodes.get('#artists-filter').value, 'no_image');
  assert.equal(p.nodes.get('#artists-search').value, '');
  assert.equal(p.run('artistBrowse.page'), 0);
  assert.equal(p.nodes.get('#artists-results').textContent, '72 album artists');
  assert.equal(p.run('filteredArtistGroups().length'), 72);
  assert.doesNotMatch(p.nodes.get('#artists-grid').innerHTML, /With image|Various Artists|<img/);
  assert.equal(p.requests.length, requests, 'Filtering uses existing summaries without fetching tracks');
  await p.click({'[data-artist-page]': {dataset: {artistPage: '1'}}});
  await p.click({'[data-browse-artist]': {dataset: {browseArtist: 'Missing 040'}}});
  assert.equal(p.run('state.artist'), 'Missing 040');
  assert.equal(p.nodes.get('#filter').value, 'all', 'Opening an artist shows all of their albums');
  assert.equal(p.nodes.get('#results-count').textContent, '1 album by Missing 040');
  p.history.back(); await settle();
  assert.equal(p.location.hash, '#/artists');
  assert.equal(p.run('artistBrowse.page'), 1);
  assert.equal(p.nodes.get('#artists-filter').value, 'no_image');
  assert.equal(p.nodes.get('#artists-results').textContent, '72 album artists');
  assert.equal(p.nodes.get('#audio').src, source);
  assert.equal(p.nodes.get('#audio').paused, false);
  assert.deepEqual(p.json('player.queue'), queue);
  assert.equal(p.requests.length, requests);
});

test("other Overview health links keep opening their matching album filters", async () => {
  const p = page(); await settle();
  p.run('state.screen = "overview"; state.artist = "Pink Floyd"; state.page = 5; $("#search").value = "stale search"; syncHistory()');
  await p.click({'[data-health]': {dataset: {health: 'genre'}}});
  assert.equal(p.run('state.screen'), 'albums');
  assert.equal(p.location.hash, '#/albums');
  assert.equal(p.run('state.artist'), null);
  assert.equal(p.nodes.get('#filter').value, 'genre');
  assert.equal(p.nodes.get('#search').value, '');
  assert.equal(p.run('state.page'), 0);
});

test("Album artists can show only the artists without an image", async () => {
  const p = livePage();
  p.run("showArtistBrowse()");
  assert.equal((p.nodes.get("#artists-grid").innerHTML.match(/data-browse-artist=/g) || []).length, 3);
  p.nodes.get("#artists-filter").value = "no_image";
  await p.nodes.get("#artists-filter").emit("change");
  assert.match(p.nodes.get("#artists-grid").innerHTML, /data-browse-artist="Massive Attack"/);
  assert.equal((p.nodes.get("#artists-grid").innerHTML.match(/data-browse-artist=/g) || []).length, 1);
  assert.equal(p.run("history.state.artistsFilter"), "no_image", "Back brings the filter back");
});

test("tracks go to the trash only after a review, and duplicates can be picked for it", async () => {
  const p = page();
  const posts = [];
  p.setFetch(async (url, options) => {
    if (url === "/api/trash") {
      const body = JSON.parse(options.body);
      posts.push(body);
      return {ok: true, json: async () => ({job: "job-1", results: body.tracks.map(t => ({kind: "track", id: t.id, label: t.title, fields: ["trash"], status: "sent"}))})};
    }
    return {ok: true, json: async () => ({state: "checking"})};
  });
  p.run(`const album = state.details.get("5"); album.tracks.push({...album.tracks[2], id: 599, title: "Teardrop"});
    state.albums = [...state.details.values()].map(summarize); state.mode = "live"`);
  await p.run('openAlbum("5")');
  assert.match(p.nodes.get("#album-page").innerHTML, /data-album-more/);
  assert.doesNotMatch(p.nodes.get("#album-page").innerHTML, /Move to trash/);
  assert.doesNotMatch(p.nodes.get("#album-page").innerHTML, /data-trash-track/, "No checkboxes until you ask for them");
  await p.click({"[data-trash-start]": {}});
  assert.match(p.nodes.get("#album-page").innerHTML, /0 of 12 tracks selected/);
  await p.click({"[data-trash-duplicates]": {}});
  assert.deepEqual(p.json("[...albumView.trash]"), ["599"], "The first copy stays");
  await p.change({matches: s => s === "[data-trash-track]", checked: true, dataset: {trashTrack: "500"}});
  assert.match(p.nodes.get("#album-page").innerHTML, /2 of 12 tracks selected/);
  assert.equal(posts.length, 0);
  await p.click({"[data-trash-review]": {}});
  assert.equal(p.nodes.get("#trash-review").open, true);
  const review = p.nodes.get("#trash-content").innerHTML;
  assert.match(review, /Angel[\s\S]*Teardrop/);
  assert.match(review, /Move 2 tracks to the trash/);
  assert.equal(posts.length, 0, "Nothing is sent before you confirm");
  await p.click({"#trash-confirm": {}});
  assert.deepEqual(posts[0].tracks.map(t => [t.id, t.album_id]), [["500", "5"], ["599", "5"]]);
  assert.equal(p.run('state.details.get("5").tracks.length'), 10);
  assert.equal(p.run('state.albums.find(a => a.id === "5").duplicates'), 0);
  assert.equal(p.run("state.history[0].trash"), true);
  assert.equal(p.run("albumView.trash"), null);
  assert.doesNotMatch(p.nodes.get("#album-page").innerHTML, /data-trash-track/);
});

test('Trash suggestions group two complete uploads and prefer older FLAC over newer MP3 without selecting or writing', async () => {
  const p = page(); await settle();
  const tracks = Array.from({length: 10}, (_, i) => [
    {id: `old-${i}`, album_id: '91', track: i + 1, title: `Song ${i + 1}`, artist: 'Artist', length: 180 + i,
      format: 'FLAC', uploaded_at: '2022-04-05T09:45:47'},
    {id: `new-${i}`, album_id: '91', track: i + 1, title: `Song ${i + 1} (Remastered Version)`, artist: 'Artist', length: 180 + i,
      format: 'MP3', uploaded_at: '2026-09-23T22:48:19'},
  ]).flat();
  p.run(`useLocal([{id: 91, name: "Two uploads", artist: "Artist", year: 1980, disc: 1,
    tracks: ${JSON.stringify(tracks)}}], "live"); playTracks(state.details.get("91")); render()`);
  const queue = p.json('player.queue'), source = p.nodes.get('#audio').src, count = p.requests.length;
  const original = p.json('state.details.get("91").tracks');
  await p.run('openAlbum("91")');
  await p.click({'[data-trash-start]': {}});
  assert.deepEqual(p.json('[...albumView.trash]'), [], 'Opening only presents the proposal');
  assert.deepEqual(p.json('trashSuggestion(albumDiscs()).remove'), tracks.filter(t => t.format === 'MP3').map(t => t.id));
  let html = p.nodes.get('#album-page').innerHTML;
  assert.match(html, /2022-04-05<\/td><td>FLAC<\/td><td>10<\/td><td>1, 2, 3, 4, 5, 6, 7, 8, 9, 10/);
  assert.match(html, /2026-09-23<\/td><td>MP3<\/td><td>10<\/td>/);
  assert.equal((html.match(/>Suggested keep</g) || []).length, 10);
  assert.equal((html.match(/>Suggested trash</g) || []).length, 10);
  assert.match(html, /Titles differ; compare versions before confirming/);
  assert.match(html, /Uploaded 2022-04-05 09:45:47/);
  p.run('$("#album-page .trash-upload-groups").open = true');
  await p.click({'[data-trash-suggested]': {}});
  assert.match(p.nodes.get('#album-page').innerHTML, /class="trash-upload-groups" open/);
  assert.equal(p.run('document.activeElement === $("[data-trash-suggested]")'), true);
  assert.deepEqual(p.json('[...albumView.trash]'), tracks.filter(t => t.format === 'MP3').map(t => t.id));
  assert.match(p.nodes.get('#album-page').innerHTML, /10 of 20 tracks selected/);
  await p.click({'[data-trash-review]': {}});
  html = p.nodes.get('#trash-content').innerHTML;
  assert.match(html, /Move 10 tracks to the trash/);
  assert.match(html, /MP3.*Uploaded 2026-09-23 22:48:19/);
  assert.doesNotMatch(html, /2022-04-05|old-0/);
  assert.ok(p.requests.slice(count).every(r=>r.url.startsWith('/api/album-guide/album?')||r.url.startsWith('/api/lyrics/cache?')), 'Only album opening checks local text; suggestions never fetch audio/details or write');
  assert.deepEqual(p.json('player.queue'), queue);
  assert.equal(p.nodes.get('#audio').src, source);
  assert.equal(p.nodes.get('#audio').paused, false);
  assert.deepEqual(p.json('state.details.get("91").tracks'), original);
});

test('Trash suggestions use the newest upload within one format and preserve unresolved versions and disc boundaries', () => {
  const p = page();
  const base = {album_id: '91', track: 1, title: 'Song', artist: 'Artist', length: 180, format: 'FLAC', uploaded_at: '2026-10-15T10:00:00'};
  const propose = copies => p.json(`trashSuggestion([{tracks:${JSON.stringify(copies)}}]).remove`);
  assert.deepEqual(propose([{...base,id:'old'}, {...base,id:'new',uploaded_at:'2026-10-15T11:00:00'}]), ['old']);
  assert.deepEqual(propose([{...base,id:'old'}, {...base,id:'new',uploaded_at:'2026-10-16'}]), ['old']);
  assert.deepEqual(propose([{...base,id:'old',format:'MP3'}, {...base,id:'new',uploaded_at:'2026-10-16'}]), ['old']);
  assert.deepEqual(propose([{...base,id:'first'}, {...base,id:'second'}]), [], 'Equal timestamps need a manual decision');
  for (const patch of [{length:240}, {artist:'Other artist'}, {format:''}, {format:'AAC/ALAC'},
    {uploaded_at:''}, {uploaded_at:'2026-02-30'}, {uploaded_at:'2026-10-15'}, {track:2}, {track:0}, {album_id:'92'}]) {
    assert.deepEqual(propose([{...base,id:'first'}, {...base,...patch,id:'second'}]), [], JSON.stringify(patch));
  }
  assert.deepEqual(p.json(`trashSuggestion([{tracks:[${JSON.stringify({...base,id:'first'})}]},
    {tracks:[${JSON.stringify({...base,id:'second',uploaded_at:'2026-10-16'})}]}]).remove`), [], 'Separate discs stay separate');
  assert.deepEqual(propose([{...base,id:'flac-1'}, {...base,id:'flac-2'}, {...base,id:'mp3',format:'MP3'}]), ['mp3'],
    'Equivalent FLAC candidates both stay; only the lower-priority MP3 is proposed');
});

test("Tracks searches every track by title, artist, album or composer and opens its album with the track marked", async () => {
  const p = page();
  await settle();
  await p.nodes.get("#show-tracks").emit("click");
  assert.equal(p.run("state.screen"), "tracks");
  assert.equal(p.location.hash, "#/tracks");
  assert.equal(p.nodes.get("#tracks-page").hidden, false);
  assert.match(p.nodes.get("#tracks-list").innerHTML, /at least two letters/);
  const search = async query => {
    p.nodes.get("#tracks-search").value = query;
    await p.nodes.get("#tracks-search").emit("input");
    p.flushTimers(250);
    await settle();
  };
  await search("kate LOVE");  // artist and album, or artist and title
  assert.equal(p.nodes.get("#tracks-results").textContent, "13 tracks");
  const list = p.nodes.get("#tracks-list").innerHTML;
  assert.ok(list.indexOf("Running Up That Hill") < list.indexOf("All the Love"), "Album by album");
  await search("dreaming houdíni");  // accents don't count
  assert.equal(p.nodes.get("#tracks-results").textContent, "1 track");
  assert.match(p.nodes.get("#tracks-list").innerHTML, /data-track-open="408" data-track-album="4"[\s\S]*Track 9/);
  assert.match(p.nodes.get("#tracks-list").innerHTML, /data-track-play="408"[^>]*disabled/, "The demo cannot play");
  await search("nothing like this");
  assert.match(p.nodes.get("#tracks-list").innerHTML, /No tracks match “nothing like this”/);
  await search("houdini");
  await p.click({"[data-track-open]": {dataset: {trackOpen: "408", trackAlbum: "4"}}});
  assert.equal(p.run("state.screen"), "album");
  assert.match(p.nodes.get("#album-page").innerHTML, /data-row="408" class="found"/);
  assert.equal((p.nodes.get("#album-page").innerHTML.match(/class="found"/g) || []).length, 1);
  assert.match(p.nodes.get("#breadcrumb").innerHTML, /Tracks/);
  await p.click({"[data-album-crumb]": {dataset: {albumCrumb: "0"}}});
  assert.equal(p.run("state.screen"), "tracks");
  assert.equal(p.nodes.get("#tracks-search").value, "houdini", "Back brings the search back");
  assert.match(p.nodes.get("#tracks-list").innerHTML, /Houdini/);
  await p.run('openAlbum("4")');
  assert.doesNotMatch(p.nodes.get("#album-page").innerHTML, /class="found"/, "Opened another way, nothing is marked");
});

test("Tracks only adds a scroll-region Tab stop when it overflows, without moving focus", async () => {
  const p = page(); await settle();
  await p.nodes.get("#show-tracks").emit("click");
  const list = p.nodes.get("#tracks-list"), search = p.nodes.get("#tracks-search");
  search.focus();
  const requests = p.requests.length, hash = p.location.hash;
  for (const [width, content, expected] of [[365, 680, "0"], [921, 921, "-1"],
                                          [474, 680, "0"], [365, 365, "-1"],
                                          [0, 680, "-1"]]) {
    list.clientWidth = width; list.scrollWidth = content;
    p.run("renderTrackSearch()");
    assert.equal(list.getAttribute("tabindex"), expected);
    assert.equal(p.run("document.activeElement"), search);
  }
  list.focus(); list.clientWidth = list.scrollWidth = 921;
  p.run("updateTrackSearchScrollFocus()");
  assert.equal(list.getAttribute("tabindex"), "-1");
  assert.equal(p.run("document.activeElement"), list, "Resize must not steal existing focus");
  assert.equal(p.requests.length, requests, "Focus updates make no requests");
  assert.equal(p.location.hash, hash, "Focus updates do not navigate");
});

test("a connected library is searched by the server, and a found track plays its album from there", async () => {
  const storage = {};
  const p = page({storage});
  const asked = [];
  const found = Array.from({length: 120}, (_, i) => ({id: i ? String(9000 + i) : "101", album_id: "1", title: i ? `Other ${i}` : "Welcome to the Machine",
    artist: "Pink Floyd", composers: i ? [] : ["Roger Waters"], album: "Wish You Were Here", disc: 1, track: 2, year: 1975, length: 451}));
  p.setFetch(async url => {
    asked.push(url);
    return {ok: true, json: async () => url.startsWith("/api/tracks") ? {tracks: found, total: 1500} : {state: "checking"}};
  });
  p.run('state.mode = "live"');
  p.nodes.get("#tracks-search").value = "welcome machine";
  p.run("showTracks()");
  await settle();
  assert.deepEqual(asked.filter(u => u.startsWith("/api/tracks")), ["/api/tracks?q=welcome%20machine"]);
  assert.equal(p.nodes.get("#tracks-results").textContent, "1,500 tracks · showing the first 120. Add a word to narrow it down.");
  assert.equal((p.nodes.get("#tracks-list").innerHTML.match(/<tr data-row=/g) || []).length, 50);
  assert.match(p.nodes.get("#tracks-list").innerHTML, /Pink Floyd(<\/span>)? · Roger Waters[\s\S]*7:31/);
  assert.match(p.nodes.get("#tracks-pagination").innerHTML, /Page 1 of 3/);
  p.nodes.get("#tracks-per-page").value = "100";
  await p.nodes.get("#tracks-per-page").emit("change", {target: p.nodes.get("#tracks-per-page")});
  assert.equal((p.nodes.get("#tracks-list").innerHTML.match(/<tr data-row=/g) || []).length, 100);
  assert.equal(storage["tagcast-tracks-per-page"], "100");
  await p.click({"[data-track-play]": {dataset: {trackPlay: "101", trackAlbum: "1"}}});
  assert.equal(p.nodes.get("#audio").src, "/api/stream/101?quality=128");
  assert.equal(p.run("player.album.name"), "Wish You Were Here");
  assert.equal(p.run("player.queue.length"), 5, "The rest of the album follows");
  await p.click({"[data-track-play]": {dataset: {trackPlay: "101", trackAlbum: "1"}}});
  assert.equal(p.nodes.get("#audio").paused, true, "The same track pauses");
  p.setFetch(async () => ({ok: false, status: 404, json: async () => ({error: "Unknown endpoint."})}));
  p.nodes.get("#tracks-search").value = "angel";
  await p.run("runTrackSearch()");
  assert.match(p.nodes.get("#tracks-list").innerHTML, /Restart Tagcast to search tracks/, "An older running server says what to do");
});


test("all four browse overviews open matching albums in preview without downloading tracks or writing", async () => {
  const p = page(); await settle(); p.run("browseView.byArtist = false");
  p.run('state.details.get("1").tracks[0].composers = ["Björk"]; state.details.get("1").tracks[0].composer_ids = [55]');
  for (const [kind, key, album] of [["track-artists", "name:Pink Floyd", "1"], ["composers", "55", "1"],
    ["genres", "progressive rock", "1"], ["years", "1982", "4"]]) {
    p.run(`showBrowse(${JSON.stringify(kind)})`); await settle();
    assert.ok(p.run("browseView.total") > 0);
    await p.click({"[data-browse-key]": {dataset: {browseKey: key, browseLabel: key}}}); await settle();
    assert.match(p.nodes.get("#browse-list").innerHTML, new RegExp(`data-album="${album}"`));
    assert.doesNotMatch(p.nodes.get("#browse-list").innerHTML, /data-track-play|data-select/);
    assert.equal(p.run("state.screen"), "browse");
    await p.click({"[data-album]": {dataset: {album}}});
    assert.equal(p.location.hash, `#/album/${album}`);
    p.history.back(); await settle();
    assert.equal(p.location.hash, `#/${kind}/${encodeURIComponent(key)}`);
  }
  assert.ok(p.requests.every(r => ["/api/status", "/api/settings", "/api/updates"].includes(r.url)), JSON.stringify(p.requests));
});

test("genre links preserve combined labels and Back returns from albums to the genre selection", async () => {
  const p = page(); await settle(); p.run("browseView.byArtist = false");
  p.run('state.details.get("1").tracks[0].genres = ["Pop;Rock", "<Genre>"]; state.albums = [...state.details.values()].map(summarize)');
  await p.run('openAlbum("1")');
  const html = p.nodes.get("#album-page").innerHTML;
  assert.match(html, /data-browse-key="pop;rock"/);
  assert.match(html, /data-browse-key="&lt;genre&gt;"/);
  await p.click({"[data-browse-kind]": {dataset: {browseKind: "genres", browseKey: "pop;rock", browseLabel: "Pop;Rock"}}});
  assert.equal(p.location.hash, "#/genres/pop%3Brock");
  assert.equal(p.run("browseView.total"), 1);
  assert.match(p.nodes.get("#browse-list").innerHTML, /data-album="1"/);
  p.history.back(); await settle();
  assert.equal(p.location.hash, "#/album/1");
});

test("browse groups keep multi-disc sets together even when only one disc matches", async () => {
  const p = page(); await settle(); p.run("browseView.byArtist = false");
  p.run(`const set = [{id: "201", name: "Set", artist: "Duo", disc: 1, year: 2000, tracks: [{id: "2010", title: "One", artist: "Singer A", year: 2000, genre: "Rock", track: 1}]},
    {id: "202", name: "Set", artist: "Duo", disc: 2, year: 2000, tracks: [{id: "2020", title: "Two", artist: "Singer B", year: 2000, genre: "Jazz", track: 1}]}]; useLocal(set, "demo"); showBrowse("genres", "jazz")`);
  assert.equal(p.run("browseView.total"), 1);
  assert.match(p.nodes.get("#browse-list").innerHTML, /data-album="201"/);
  await p.click({"[data-album]": {dataset: {album: "201"}}});
  assert.match(p.nodes.get("#album-page").innerHTML, /Disc 1/);
  assert.match(p.nodes.get("#album-page").innerHTML, /Disc 2/);
});

test("browse album search, sort and pagination stay local and restore on Back", async () => {
  const p = livePage(); await settle();
  p.run('state.albums = Array.from({length: 70}, (_, i) => ({...state.albums[0], id: String(i + 1), name: `Album ${String(i).padStart(2, "0")}`}))');
  p.setFetch(url => {
    const params = new URL(url, "http://localhost").searchParams;
    assert.equal(params.get("key"), "7");
    return {ok: true, json: async () => ({group: {key: "7", label: "Composer"}, album_ids: p.json('state.albums.map(a => a.id)')})};
  });
  p.run('showBrowse("composers", "7", {page: 1, sort: "title_za"})'); await settle();
  assert.equal(p.run("browseView.page"), 1, "Loading does not reset a restored album page");
  assert.match(p.nodes.get("#browse-list").innerHTML, /Album 45/);
  const before = p.requests.length;
  await p.nodes.get("#browse-sort").emit("change", {target: {value: "title"}});
  await p.click({"[data-browse-page]": {dataset: {browsePage: "1"}}});
  assert.equal(p.run("browseView.page"), 1);
  assert.equal(p.requests.length, before, "Sorting and paging loaded album summaries need no API call");
  p.run('$("#browse-search").value = "Album"'); await p.nodes.get("#browse-search").emit("input");
  // Navigate before the debounce runs: Back must still remember the typed query.
  await p.run('openAlbum("1")'); p.history.back(); await settle();
  assert.equal(p.nodes.get("#browse-search").value, "Album");
  assert.equal(p.run("browseView.sort"), "title");
  assert.equal(p.nodes.get("#browse-sort").value, "title");
  assert.equal(p.run("browseView.total"), 70);
});

test("browse overview server paging and accent search survive Back and stale responses cannot replace a new library", async () => {
  const p = livePage(); await settle();
  let finish;
  p.setFetch(url => {
    const params = new URL(url, "http://localhost").searchParams;
    if (params.get("key")) return {ok: true, json: async () => ({group: {key: "55", label: "Björk"}, album_ids: ["1"]})};
    return {ok: true, json: async () => ({groups: [{key: "55", label: "Björk", image: "", tracks: 5}], total: 80, count: 80, offset: Number(params.get("offset"))})};
  });
  p.run('showBrowse("composers")'); await settle();
  await p.click({"[data-browse-page]": {dataset: {browsePage: "1"}}});
  assert.match(p.requests.at(-1).url, /offset=24/);
  await p.click({"[data-browse-key]": {dataset: {browseKey: "55", browseLabel: "Björk"}}});
  await p.run('openAlbum("1")'); p.history.back(); await settle(); p.history.back(); await settle();
  assert.equal(p.run("browseView.page"), 1);
  p.run('$("#browse-search").value = "bjork"'); await p.nodes.get("#browse-search").emit("input"); p.flushTimers(250); await settle();
  assert.match(p.requests.at(-1).url, /q=bjork/);
  p.setFetch(() => new Promise(resolve => { finish = resolve; }));
  const pending = p.run('loadBrowse()');
  p.run('useLocal(demoLibrary(), "demo"); showBrowse("years")');
  finish({ok: true, json: async () => ({groups: [{key: "55", label: "OLD ACCOUNT", image: "", tracks: 5}], total: 1, offset: 0})});
  await pending;
  assert.equal(p.run("browseView.kind"), "years");
  assert.doesNotMatch(p.nodes.get("#browse-list").innerHTML, /OLD ACCOUNT/);
});

test("browse deep links work in previews, escape group names and handle an older server", async () => {
  const p = page({hash: "#/genres/progressive%20rock"}); await settle(); p.run("browseView.byArtist = false; renderBrowse()");
  assert.equal(p.run("state.screen"), "browse"); assert.equal(p.run("browseView.total"), 2);
  const live = livePage(); await settle();
  live.setFetch(() => ({ok: true, json: async () => ({groups: [{key: "1", label: "<script>bad</script>", image: "", tracks: 1}], total: 1, offset: 0})}));
  live.run('showBrowse("composers")'); await settle();
  assert.match(live.nodes.get("#browse-list").innerHTML, /&lt;script&gt;bad/);
  assert.doesNotMatch(live.nodes.get("#browse-list").innerHTML, /<script>/);
  live.setFetch(() => ({ok: false, status: 404, json: async () => ({error: "Old server"})}));
  live.run('showBrowse("genres")'); await settle();
  assert.match(live.nodes.get("#browse-list").innerHTML, /Restart Tagcast/);
});

test("opening a browse overview while the library loads searches the finished library", async () => {
  const p = livePage(); await settle();
  p.setFetch(() => ({ok: true, json: async () => ({groups: [{key: "1", label: "Loaded artist", image: "", tracks: 4}], total: 1, offset: 0})}));
  p.run('state.loading = true; showBrowse("track-artists")');
  const before = p.requests.length;
  assert.match(p.nodes.get("#browse-list").innerHTML, /Loading your collection/);
  p.run('state.loading = false; render()'); await settle();
  assert.equal(p.requests.length, before + 1);
  assert.match(p.nodes.get("#browse-list").innerHTML, /Loaded artist/);
});

test("browse counts include albums for all four groups and count a disc set once", async () => {
  const p = page(); await settle();
  p.run(`useLocal([{id: "201", name: "Set", artist: "Duo", disc: 1, year: 2000,
    tracks: [{id: "2010", title: "One", artist: "Singer", artist_id: 9, year: 2000, genres: ["Rock"], composers: ["Writer"], composer_ids: [55], track: 1}]},
    {id: "202", name: "Set", artist: "Duo", disc: 2, year: 2000,
    tracks: [{id: "2020", title: "Two", artist: "Singer", artist_id: 9, year: 2000, genres: ["Rock", "Jazz"], composers: ["Writer"], composer_ids: [55], track: 1}]}], "demo")`);
  // Totals use the compact summaries even when no track details are available.
  const requests = p.requests.length;
  p.run('const countDetails = state.details; state.details = new Map(); state.artist = "Duo"; state.screen = "albums"; state.mode = "live"; render()');
  assert.equal(p.nodes.get("#total-albums").textContent, "1");
  assert.equal(p.nodes.get("#total-tracks").textContent, "2 tracks");
  assert.doesNotMatch(p.nodes.get("#artist-panel").innerHTML, /artist-meta|tracks<|albums?</, "Artist header keeps only the photo; counts remain above the album list");
  assert.equal(p.requests.length, requests, "Headers never download track details to count them");
  p.run('state.details = countDetails; state.artist = null; state.mode = "demo"');
  for (const [kind, key] of [["genres", "rock"], ["track-artists", "9"], ["composers", "55"], ["years", "2000"]]) {
    p.run(`showBrowse(${JSON.stringify(kind)})`); await settle();
    assert.equal(p.run(`browseView.rows.find(g => g.key === ${JSON.stringify(key)}).albums`), 1);
    assert.match(p.nodes.get("#browse-list").innerHTML, /class="artist-card-count">1 album<\/span><small class="artist-card-tracks">2 tracks<\/small>/);
  }
  p.run('showBrowse("genres")'); await settle();
  assert.match(p.nodes.get("#browse-list").innerHTML, /class="artist-card-count">1 album<\/span><small class="artist-card-tracks">1 track<\/small>/);
  p.run('state.albums = state.albums.map(a => ({...a, disc: 1})); resetBrowse(); showBrowse("genres")'); await settle();
  assert.match(p.nodes.get("#browse-list").innerHTML, /class="artist-card-count">2 albums<\/span><small class="artist-card-tracks">2 tracks<\/small>/, "Duplicate disc numbers stay separate");
  const live = livePage(); await settle();
  live.setFetch(() => ({ok: true, json: async () => ({groups: [{key: "x", label: "Rock", tracks: 5000, albums: 1234}], total: 1, offset: 0})}));
  live.run('showBrowse("genres")'); await settle();
  assert.match(live.nodes.get("#browse-list").innerHTML, /class="artist-card-count">1,234 albums<\/span><small class="artist-card-tracks">5,000 tracks<\/small>/);
});

test("sidebar account status is compact, safe and preserves preview and snapshot explanations", async () => {
  const p = page(); await settle();
  p.run('state.connection = {connected: true, account: "<Cyberdelia>"}; state.mode = "live"; updateChrome()');
  assert.equal(p.nodes.get("#connection-title").textContent, "<Cyberdelia> · iBroadcast");
  assert.equal(p.nodes.get("#connection-text").hidden, true);
  assert.equal(p.nodes.get("#connection-text").textContent, "");
  assert.equal(p.nodes.get("#connection-title").innerHTML, "", "Account names are never parsed as markup");
  p.run('state.mode = "demo"; updateChrome()');
  assert.equal(p.nodes.get("#connection-title").textContent, "<Cyberdelia> · Snapshot");
  assert.equal(p.nodes.get("#connection-text").hidden, false);
  assert.match(p.nodes.get("#connection-text").textContent, /Reload your library/);
  p.run('state.connection.connected = false; updateChrome()');
  assert.equal(p.nodes.get("#connection-title").textContent, "Preview workspace");
  assert.match(p.nodes.get("#connection-text").textContent, /Edits stay in this browser tab/);
});

test("mobile menu toggles without history entries, closes on selection and Escape returns focus", async () => {
  const p = page(); await settle();
  const before = p.history.length;
  await p.nodes.get("#menu-toggle").emit("click");
  assert.equal(p.nodes.get("#menu-toggle").getAttribute("aria-expanded"), "true");
  assert.equal(p.nodes.get("#sidebar").classList.contains("menu-open"), true);
  assert.equal(p.history.length, before);
  await p.keydown("Escape");
  assert.equal(p.nodes.get("#menu-toggle").getAttribute("aria-expanded"), "false");
  assert.equal(p.run('document.activeElement === $("#menu-toggle")'), true);
  await p.nodes.get("#menu-toggle").emit("click");
  await p.click({"[data-browse-kind]": {dataset: {browseKind: "genres"}}});
  await p.nodes.get("#sidebar-menu").emit("click", {target: {closest: () => ({})}});
  assert.equal(p.location.hash, "#/genres");
  assert.equal(p.history.length, before + 1, "Only the selected page adds an entry");
  assert.equal(p.nodes.get("#menu-toggle").getAttribute("aria-expanded"), "false");
  await p.nodes.get("#menu-toggle").emit("click");
  await p.nodes.get("#show-history").emit("click");
  await p.nodes.get("#sidebar-menu").emit("click", {target: {closest: () => ({})}});
  assert.equal(p.nodes.get("#history").open, true, "History remains a dialog");
  assert.equal(p.nodes.get("#sidebar").classList.contains("menu-open"), false);
  assert.equal(p.history.length, before + 1);
});

test("update notifications use the running server's version, open only on request and keep safe release links", async () => {
  const p = page(); await settle();
  assert.equal(p.requests.filter(r => r.url === "/api/updates").length, 1, "Startup checks without an iBroadcast account");
  assert.equal(p.nodes.get("#update-button").hidden, true);
  const albums = p.json("state.albums"), before = p.history.length;
  p.setUpdateFetch(() => ({ok: true, json: async () => ({current: "0.10.2", latest: "0.11.0", available: true,
    state: "available", auto_updates: true, name: "<New release>", url: "javascript:bad"})}));
  await p.run("checkForUpdates(true)");
  assert.equal(p.nodes.get("#update-button").hidden, true, "v66: the original Tagcast's releases are never offered");
  p.setUpdateFetch(() => ({ok: true, json: async () => ({current: "fork v65", latest: "fork v66", available: true, fork: true,
    state: "available", auto_updates: true, name: "<New release>", url: "javascript:bad", page: "https://github.com/empyreanwolf/tagcast/commits/main"})}));
  await p.run("checkForUpdates(true)");
  assert.equal(p.nodes.get("#update-button").textContent, "Update available · fork v66");
  assert.equal(p.nodes.get("#update-button").hidden, false);
  assert.notEqual(p.run('$("#updates").open'), true, "A background check never opens a dialog");
  assert.equal(p.requests.at(-1).url, "/api/updates/check");
  assert.equal(p.requests.at(-1).options.headers["X-Tagcast"], "1");
  assert.equal(p.requests.at(-1).options.body, "{}", "No account or library data in the manual request");
  await p.nodes.get("#update-button").emit("click");
  assert.equal(p.nodes.get("#updates").open, true);
  assert.match(p.nodes.get("#updates-content").innerHTML, /running fork v65/);
  assert.match(p.nodes.get("#updates-content").innerHTML, /https:\/\/github.com\/empyreanwolf\/tagcast\/archive\/refs\/heads\/main.zip/);
  assert.doesNotMatch(p.nodes.get("#updates-content").innerHTML, /javascript:/);
  assert.deepEqual(p.json("state.albums"), albums);
  assert.equal(p.history.length, before, "Update details are a dialog, not a page");
});

test("update failures and an older server do not claim success or disturb playback", async () => {
  const p = page(); await settle();
  p.run('$("#audio").src = "/api/stream/1?quality=128"; $("#audio").paused = false');
  p.setUpdateFetch(() => ({ok: false, status: 404, json: async () => ({error: "Unknown endpoint"})}));
  await p.run("checkForUpdates(true)");
  assert.match(p.run("updateStatusText()"), /Restart Tagcast/);
  assert.equal(p.nodes.get("#update-button").hidden, true);
  p.setUpdateFetch(() => { throw Error("Offline"); });
  await p.run("checkForUpdates(true)");
  assert.match(p.run("updateStatusText()"), /Could not check/);
  assert.doesNotMatch(p.run("updateStatusText()"), /up to date/);
  assert.equal(p.nodes.get("#audio").src, "/api/stream/1?quality=128");
  assert.equal(p.nodes.get("#audio").paused, false);
  const filePreview = page({server: false}); await settle();
  assert.ok(filePreview.requests.every(r => r.url !== "/api/updates"), "Opening HTML without the server does not check GitHub");
});

test("update checks cannot overlap or overwrite a newer saved automatic-check preference", async () => {
  const p = page(); await settle();
  let finish;
  p.setUpdateFetch(() => new Promise(resolve => { finish = resolve; }));
  const request = p.run("checkForUpdates(true)");
  const count = p.requests.length;
  await p.run("checkForUpdates(true)");
  assert.equal(p.requests.length, count);
  assert.equal(p.nodes.get("#check-updates").disabled, true);
  p.run('applyUpdateSettings({auto_updates:false})');
  finish({ok: true, json: async () => ({current: "0.10.1", latest: "0.10.1", available: false, state: "current", auto_updates: true})});
  await request;
  assert.equal(p.run("updateNotice.automatic"), false);
  assert.equal(p.nodes.get("#check-updates").disabled, false);
});

test("update preferences share the settings save without changing source lookup options", async () => {
  const p = page(); await settle();
  p.run('lookup.sources = [{name:"musicbrainz",label:"MusicBrainz",enabled:true}]; lookup.auto = true; openSettings()');
  assert.match(p.nodes.get("#settings-content").innerHTML, /name="auto_updates" checked/);
  assert.match(p.nodes.get("#settings-content").innerHTML, /Check for updates/);
  const bodies = [];
  p.setFetch((url, options) => {
    assert.equal(url, "/api/settings");
    bodies.push(JSON.parse(options.body));
    return {ok: true, json: async () => ({sources: [{name:"musicbrainz",label:"MusicBrainz",enabled:true}], auto_lookup: true, auto_updates: false})};
  });
  await p.run('saveSettings({elements:{auto_lookup:{checked:true},auto_updates:{checked:false}},querySelectorAll:()=>[]})');
  assert.deepEqual(bodies, [{auto_lookup: true, auto_updates: false}]);
  assert.equal(p.run("lookup.auto"), true);
  assert.equal(p.run("updateNotice.automatic"), false);
  p.run("openSettings()");
  assert.doesNotMatch(p.nodes.get("#settings-content").innerHTML, /name="auto_updates" checked/);
});

test("queue appends albums and single tracks without interrupting audio, and changes album metadata at the boundary", async () => {
  const p = livePage(); await settle();
  p.run('playTracks(state.details.get("1"), "100")');
  const oldSrc = p.nodes.get("#audio").src;
  await p.run('addToQueue("2", "200")');
  assert.equal(p.nodes.get("#audio").src, oldSrc);
  assert.equal(p.run('player.queue.at(-1).id'), "200");
  assert.equal(p.run('String(player.queue.at(-1).album.id)'), "2");
  await p.run('addToQueue("2")');
  assert.equal(p.run('player.queue.length'), 16);
  p.run('player.index = 4; playCurrent(); step(1)');
  assert.equal(p.run('String(player.album.id)'), "2");
  assert.equal(p.nodes.get("#player-album").textContent, p.run('state.details.get("2").name'));
  assert.equal(p.nodes.get("#player-artist").textContent, p.run('state.details.get("2").artist'));
  assert.equal(p.requests.filter(r => r.options?.method === "POST").length, 0);
});

test("Settings opt into play recording, keep source options, and do not restart audio", async () => {
  const p = livePage(); await settle();
  p.run('lookup.sources = [{name:"musicbrainz",label:"MusicBrainz",enabled:true}]; state.connection.playback_session="session-123"; playTracks(state.details.get("1")); openSettings()');
  const source = p.nodes.get("#audio").src;
  assert.match(p.nodes.get("#settings-content").innerHTML, /name="record_plays" > Record played tracks/);
  const bodies = [];
  p.setFetch((url, options) => {
    assert.equal(url, "/api/settings"); bodies.push(JSON.parse(options.body));
    return {ok:true,json:async()=>({sources:[{name:"musicbrainz",label:"MusicBrainz",enabled:true}],auto_lookup:true,auto_updates:true,record_plays:true})};
  });
  await p.run('saveSettings({elements:{auto_lookup:{checked:true},auto_updates:{checked:true},record_plays:{checked:true}},querySelectorAll:()=>[]})');
  assert.deepEqual(bodies, [{auto_lookup:true,auto_updates:true,record_plays:true}]);
  assert.equal(p.run("playReporting.enabled"), true);
  assert.equal(p.nodes.get("#audio").src, source);
  assert.equal(p.nodes.get("#audio").paused, false);
  p.run("openSettings()");
  assert.match(p.nodes.get("#settings-content").innerHTML, /name="record_plays" checked/);
});

test("play recording counts actual listening across pauses and seeks, once per play", async () => {
  const p = livePage(); await settle();
  const sent = [];
  p.setFetch((url, options) => {
    assert.equal(url, "/api/play"); sent.push(JSON.parse(options.body));
    return {ok:true,json:async()=>({status:"sent"})};
  });
  p.run('state.connection.playback_session="session-123"; audio.currentTime=0; playTracks(state.details.get("1"))');
  p.setPlaybackClock(20000); p.run('audio.currentTime=20'); await p.nodes.get("#audio").emit("timeupdate");
  assert.equal(sent.length, 0, "Default remains off even after twenty seconds");
  p.run('applyPlaybackSettings({record_plays:true})');
  await p.nodes.get("#audio").emit("playing");
  p.setPlaybackClock(25000); p.run('audio.currentTime=25'); await p.nodes.get("#audio").emit("pause");
  p.setPlaybackClock(75000); await p.nodes.get("#audio").emit("playing");
  p.setPlaybackClock(76000); p.run('audio.currentTime=140; audio.seeking=true'); await p.nodes.get("#audio").emit("seeking");
  await p.nodes.get("#audio").emit("timeupdate");
  p.run('audio.seeking=false'); await p.nodes.get("#audio").emit("seeked");
  p.setPlaybackClock(81000); p.run('audio.currentTime=145'); await p.nodes.get("#audio").emit("timeupdate");
  assert.equal(sent.length, 0, "Exactly ten seconds, pauses and seek jumps are not plays");
  p.setPlaybackClock(81500); p.run('audio.currentTime=145.5'); await p.nodes.get("#audio").emit("timeupdate");
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].listened, 10.5);
  assert.equal(sent[0].session, "session-123");
  assert.equal(sent[0].track_id, "100");
  assert.ok(sent[0].event_id.length >= 16);
  p.setPlaybackClock(83000); p.run('audio.currentTime=147'); await p.nodes.get("#audio").emit("timeupdate");
  await p.nodes.get("#audio").emit("pause"); await p.nodes.get("#audio").emit("playing");
  assert.equal(sent.length, 1, "Pause/resume and more progress do not repeat a play");
  p.run('step(1); audio.currentTime=0'); await p.nodes.get("#audio").emit("playing");
  p.setPlaybackClock(94500); p.run('audio.currentTime=11.5'); await p.nodes.get("#audio").emit("timeupdate");
  await settle();
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].event_id, sent[1].event_id);
  assert.equal(sent[1].track_id, "101");
});

test("stalls, session/library changes and disabling prevent unwanted play reports", async () => {
  const p = livePage(); await settle();
  p.run('state.connection.playback_session="session-123"; applyPlaybackSettings({record_plays:true}); audio.currentTime=0; playTracks(state.details.get("1"))');
  await p.nodes.get("#audio").emit("playing");
  p.setPlaybackClock(20000); await p.nodes.get("#audio").emit("timeupdate");
  assert.equal(p.run("playReporting.watch.listened"), 0, "A stalled position adds no listening time");
  p.run('state.connection.playback_session="new-session"; audio.currentTime=21');
  p.setPlaybackClock(41000); await p.nodes.get("#audio").emit("timeupdate");
  assert.equal(p.run("playReporting.watch"), null);
  p.run('playTracks(state.details.get("1")); audio.currentTime=0'); await p.nodes.get("#audio").emit("playing");
  p.run('state.details = new Map(state.details); audio.currentTime=21');
  p.setPlaybackClock(62000); await p.nodes.get("#audio").emit("timeupdate");
  assert.equal(p.run("playReporting.watch"), null);
  p.run('playTracks(state.details.get("1")); applyPlaybackSettings({record_plays:false}); audio.currentTime=100');
  await p.nodes.get("#audio").emit("timeupdate");
  p.run('stopPlayer()');
  assert.ok(!p.requests.some(r => r.url === "/api/play"));
});

test("a failed play report is never repeated and playback continues", async () => {
  const p = livePage(); await settle();
  p.setFetch(() => { throw Error("Lost reply"); });
  p.run('state.connection.playback_session="session-123"; applyPlaybackSettings({record_plays:true}); audio.currentTime=0; playTracks(state.details.get("1"))');
  const source = p.nodes.get("#audio").src;
  await p.nodes.get("#audio").emit("playing");
  p.setPlaybackClock(11000); p.run('audio.currentTime=11'); await p.nodes.get("#audio").emit("timeupdate");
  await settle();
  p.setPlaybackClock(22000); p.run('audio.currentTime=22'); await p.nodes.get("#audio").emit("timeupdate");
  assert.equal(p.requests.filter(r => r.url === "/api/play").length, 1);
  assert.equal(p.nodes.get("#audio").paused, false);
  assert.equal(p.nodes.get("#audio").src, source);
  assert.match(p.run("playReporting.error"), /Lost reply/);
});

test("playback rate uses listening time and replaying a completed track counts a new play", async () => {
  const p = livePage(); await settle();
  const sent = [];
  p.setFetch((url, options) => { sent.push(JSON.parse(options.body)); return {ok:true,json:async()=>({status:"sent"})}; });
  p.run('state.connection.playback_session="session-123"; applyPlaybackSettings({record_plays:true}); audio.currentTime=0; audio.playbackRate=2; playTracks(state.details.get("1"), "104")');
  await p.nodes.get("#audio").emit("playing");
  const source = p.nodes.get("#audio").src;
  p.setPlaybackClock(5000); p.run('audio.currentTime=10'); await p.nodes.get("#audio").emit("timeupdate");
  assert.equal(sent.length, 0, "Ten media seconds at twice the speed are only five listening seconds");
  p.setPlaybackClock(11000); p.run('audio.currentTime=22'); await p.nodes.get("#audio").emit("timeupdate");
  p.setPlaybackClock(15000); p.run('audio.currentTime=30'); await p.nodes.get("#audio").emit("ended");
  p.run('audio.currentTime=0'); await p.nodes.get("#audio").emit("playing");
  p.setPlaybackClock(26000); p.run('audio.currentTime=22'); await p.nodes.get("#audio").emit("timeupdate");
  await settle();
  assert.equal(sent.length, 2);
  assert.equal(sent[0].track_id, sent[1].track_id);
  assert.notEqual(sent[0].event_id, sent[1].event_id);
  assert.equal(p.nodes.get("#audio").src, source);
});

test("a late initial settings response cannot undo a newly saved playback preference", async () => {
  const p = livePage(); await settle();
  p.run('lookup.sources=[{name:"musicbrainz",label:"MusicBrainz",enabled:true}]');
  let finish;
  p.setFetch((url, options) => options?.body
    ? {ok:true,json:async()=>({sources:[{name:"musicbrainz",label:"MusicBrainz",enabled:true}],auto_lookup:true,auto_updates:true,record_plays:true})}
    : new Promise(resolve=>{finish=resolve;}));
  const pending = p.run("loadSettings()");
  await p.run('saveSettings({elements:{auto_lookup:{checked:true},auto_updates:{checked:true},record_plays:{checked:true}},querySelectorAll:()=>[]})');
  finish({ok:true,json:async()=>({sources:[],record_plays:false})});
  await pending;
  assert.equal(p.run("lookup.recordPlays"), true);
  assert.equal(p.run("playReporting.enabled"), true);
});

test("the library info banner can be hidden, remembered and restored without requests or stopping audio", async () => {
  const storage = {}, p = livePage(); await settle();
  p.run('playTracks(state.details.get("1")); updateChrome()');
  const source = p.nodes.get("#audio").src, requests = p.requests.length;
  await p.nodes.get("#notice-dismiss").emit("click");
  assert.equal(p.nodes.get("#library-notice").hidden, true);
  p.run('updateChrome(); openSettings()');
  assert.equal(p.nodes.get("#library-notice").hidden, true);
  assert.match(p.nodes.get("#settings-content").innerHTML, /Show library information banner/);
  await p.click({"[data-show-notice]": {}});
  assert.equal(p.nodes.get("#library-notice").hidden, false);
  assert.equal(p.nodes.get("#audio").src, source);
  assert.equal(p.nodes.get("#audio").paused, false);
  assert.equal(p.requests.length, requests);
  const saved = page({storage}); await settle();
  await saved.nodes.get("#notice-dismiss").emit("click");
  const reopened = page({storage}); await settle(); reopened.run("updateChrome()");
  assert.equal(reopened.nodes.get("#library-notice").hidden, true);
  assert.equal(reopened.run("libraryNotice.visible"), false);
  const html = readFileSync(path.join(staticDir, "index.html"), "utf8");
  assert.match(html, /id="settings-button">Settings</);
  assert.match(html, /<h1 id="settings-title" tabindex="-1">Settings<span>\.<\/span><\/h1>/);
});

test("compact player display choices act independently without changing playback, queue or full metadata views", async () => {
  const p = livePage(); await settle();
  p.run(`state.connection.premium = true; state.connection.playback_session = "display-test-session";
    const displayAlbum = state.details.get("1");
    displayAlbum.tracks[0].format = "FLAC"; displayAlbum.tracks[0].artist = "Guest Artist";
    displayAlbum.tracks[1].artist = "Second Guest";
    lookup.streamQuality = "orig"; applyPlaybackSettings({record_plays:true});
    playTracks(displayAlbum, "100"); audio.currentTime = 24; const displayWatch = playReporting.watch; openSettings()`);
  const source = p.nodes.get("#audio").src, queue = p.json("player.queue"), epoch = p.run("player.epoch"), requests = p.requests.length;
  assert.match(p.nodes.get("#settings-content").innerHTML, /data-player-display="quality" checked/);
  assert.match(p.nodes.get("#settings-content").innerHTML, /data-player-display="track-artists" checked/);
  const toggle = (key, checked) => p.change({dataset:{playerDisplay:key}, checked, matches: selector => selector === "[data-player-display]"});
  await toggle("quality", false);
  assert.equal(p.nodes.get("#player-quality").hidden, true);
  assert.equal(p.nodes.get("#player-track-line").hidden, false);
  await toggle("quality", true); await toggle("track-artists", false);
  assert.equal(p.nodes.get("#player-quality").hidden, false);
  assert.equal(p.nodes.get("#player-track-line").hidden, true);
  await toggle("quality", false);
  assert.equal(p.nodes.get("#audio").src, source);
  assert.equal(p.nodes.get("#audio").paused, false);
  assert.equal(p.nodes.get("#audio").currentTime, 24);
  assert.equal(p.run("playReporting.watch === displayWatch"), true);
  assert.equal(p.run("player.epoch"), epoch);
  assert.deepEqual(p.json("player.queue"), queue);
  assert.equal(p.requests.length, requests, "Interface choices are not sent to the server");
  assert.equal(p.nodes.get("#player-title").textContent, p.run("displayAlbum.tracks[0].title"));
  assert.equal(p.nodes.get("#player-artist").textContent, "Pink Floyd");
  assert.equal(p.nodes.get("#player-album").textContent, "Wish You Were Here");
  p.run('closeSettings(); openVisualPlayer()');
  assert.equal(p.nodes.get("#visual-player-quality").textContent, "File: FLAC · Stream: Original FLAC");
  assert.equal(p.nodes.get("#visual-player-track-artist").textContent, "Track artist: Guest Artist");
  assert.equal(p.nodes.get("#visual-player-track-artist").hidden, false);
  await p.run("closeVisualPlayer(); openAlbum('1')");
  assert.match(p.nodes.get("#album-page").innerHTML, /Guest Artist/);
  assert.match(p.nodes.get("#album-page").innerHTML, /FLAC/);
  await p.nodes.get("#audio").emit("error");
  assert.match(p.nodes.get("#player-quality").textContent, /fallback/);
  assert.equal(p.nodes.get("#player-quality").hidden, true, "A stream fallback keeps the display preference");
  p.run("step(1)");
  assert.equal(p.nodes.get("#player-title").textContent, p.run("displayAlbum.tracks[1].title"));
  assert.equal(p.nodes.get("#player-quality").hidden, true);
  assert.equal(p.nodes.get("#player-track-line").hidden, true, "The next track does not restore hidden info");
  await toggle("track-artists", true);
  assert.equal(p.nodes.get("#player-track-line").hidden, false);
  assert.equal(p.nodes.get("#player-track-artist").textContent, "Second Guest");
  await toggle("quality", true);
  assert.equal(p.nodes.get("#player-quality").hidden, false);
});

test("compact player choices survive reloads and work when browser storage is unavailable", async () => {
  const storage = {}, p = page({storage}); await settle();
  const toggle = (page, key, checked) => page.change({dataset:{playerDisplay:key}, checked, matches: selector => selector === "[data-player-display]"});
  await toggle(p, "quality", false);
  assert.equal(storage["tagcast-player-quality"], "hidden");
  assert.equal(storage["tagcast-player-track-artists"], undefined);
  const reopened = page({storage}); await settle();
  reopened.run(`state.mode="live"; state.details.get("1").tracks[0].artist="Guest Artist";
    playTracks(state.details.get("1"), "100"); openSettings()`);
  assert.equal(reopened.nodes.get("#player-quality").hidden, true);
  assert.equal(reopened.nodes.get("#player-track-line").hidden, false);
  assert.match(reopened.nodes.get("#settings-content").innerHTML, /data-player-display="quality" >/);
  assert.match(reopened.nodes.get("#settings-content").innerHTML, /data-player-display="track-artists" checked/);
  await toggle(reopened, "track-artists", false);
  const bothHidden = page({storage}); await settle();
  bothHidden.run("openSettings()");
  assert.match(bothHidden.nodes.get("#settings-content").innerHTML, /data-player-display="track-artists" >/);
  assert.equal(bothHidden.run("playerDisplay.quality"), false);
  assert.equal(bothHidden.run("playerDisplay.trackArtists"), false);
  bothHidden.run('localStorage.setItem = () => { throw Error("Storage unavailable"); }');
  await toggle(bothHidden, "quality", true);
  assert.equal(bothHidden.run("playerDisplay.quality"), true);
  assert.equal(bothHidden.nodes.get("#player-quality").hidden, false);
  bothHidden.run('localStorage.getItem = () => { throw Error("Storage unavailable"); }');
  assert.equal(bothHidden.run('storedPlayerDisplay("quality")'), true);
});

test("Now playing escapes metadata and has no route, queue jumping works, and Clear queue stops everything", async () => {
  const p = livePage(); await settle();
  p.run('$("#now-playing-panel").hidden = true');
  p.run('state.details.get("1").tracks[0].title = "<script>unsafe</script>"; playTracks(state.details.get("1"), "100")');
  const length = p.history.length;
  await p.nodes.get("#player-queue").emit("click");
  assert.equal(p.nodes.get("#now-playing-panel").hidden, false);
  assert.match(p.nodes.get("#now-playing-current").innerHTML, /&lt;script&gt;/);
  assert.doesNotMatch(p.nodes.get("#now-playing-list").innerHTML, /<script>/);
  assert.equal(p.history.length, length);
  await p.click({"[data-queue-index]": {dataset: {queueIndex: "1"}}});
  assert.equal(p.run("player.index"), 1);
  await p.nodes.get("#queue-clear").emit("click");
  assert.equal(p.run("player.queue.length"), 0);
  assert.equal(p.nodes.get("#audio").paused, true);
  assert.equal(p.nodes.get("#audio").src, undefined);
  assert.match(p.nodes.get("#now-playing-current").innerHTML, /add an album/);
  assert.equal(p.nodes.get("#queue-clear").disabled, true);
  await p.keydown("Escape");
  assert.equal(p.nodes.get("#now-playing-panel").hidden, true);
});

test('fork v143: the queue can clear just the rest, groups songs of one album under a cover, and jumps to the current song', async () => {
  const p = livePage(); await settle();
  p.run('$("#now-playing-panel").hidden = true');
  p.run('playTracks(state.details.get("1"), "100")');
  await p.nodes.get("#player-queue").emit("click");
  const total = p.run('player.queue.length');
  assert.ok(total >= 2);
  // one header per run of songs from the same album; every song keeps its own row
  const html = p.nodes.get("#now-playing-list").innerHTML;
  assert.equal((html.match(/data-queue-row=/g) || []).length, total);
  assert.equal((html.match(/queue-group/g) || []).length, 1);
  p.run('appendToQueue(state.details.get("2"))');
  assert.equal((p.nodes.get("#now-playing-list").innerHTML.match(/class="queue-group/g) || []).length, 2);
  // Jump to current scrolls the playing row into view; Follow keeps doing it
  const calls = [];
  p.run('$("#now-playing-list").querySelector = sel => ({scrollIntoView: o => globalThis.__scrolled.push(sel)})'.replace('globalThis.__scrolled', '__scrolled'));
  p.run('globalThis.__scrolled = []'); p.run('var __scrolled = globalThis.__scrolled');
  await p.nodes.get("#queue-jump").emit("click");
  assert.ok(p.json('globalThis.__scrolled').length >= 1);
  // Clear the rest keeps the playing song and drops what follows
  assert.equal(p.nodes.get("#queue-clear-rest").disabled, false);
  await p.nodes.get("#queue-clear-rest").emit("click");
  assert.equal(p.run('player.queue.length'), 1);
  assert.equal(p.run('player.index'), 0);
  assert.equal(p.nodes.get("#queue-clear-rest").disabled, true);
});

function queueRemoveControl(p, index) {
  p.run(`$("#test-queue-remove").dataset = {queueRemove: ${JSON.stringify(String(index))}, queueRevision: String(nowPlayingRows.revision)}`);
  return p.nodes.get("#test-queue-remove");
}

test("queue removal targets one occurrence and preserves the current audio, position and listening watch", async () => {
  const p = livePage(); await settle();
  p.run('playTracks(state.details.get("1")); appendToQueue(state.details.get("1")); player.index = 1; playCurrent(); setNowPlaying(true); audio.currentTime = 42; playReporting.watch = {test: "unchanged"}');
  const audio = p.nodes.get("#audio"), source = audio.src;
  const current = p.run('player.queue[player.index].id'), before = p.json('player.queue.map(t => t.id)');
  const history = p.history.length, requests = p.requests.length;
  const control = queueRemoveControl(p, 0);
  await p.click({"[data-queue-remove]": control, "[data-queue-index]": {dataset: {queueIndex: "0"}}});
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), before.slice(1));
  assert.equal(p.run('player.index'), 0);
  assert.equal(p.run('player.queue[player.index].id'), current);
  assert.equal(audio.src, source);
  assert.equal(audio.currentTime, 42);
  assert.equal(audio.paused, false);
  assert.deepEqual(p.json('playReporting.watch'), {test: "unchanged"});
  const repeated = p.run('player.queue.findIndex((t, i) => i > player.index && t.id === player.queue[0].id)');
  assert.ok(repeated > 0);
  await p.click({"[data-queue-remove]": queueRemoveControl(p, repeated)});
  assert.equal(p.run('player.queue.filter(t => t.id === player.queue[0].id).length'), 1);
  assert.equal(audio.src, source);
  assert.equal(audio.currentTime, 42);
  assert.equal(p.history.length, history);
  assert.equal(p.requests.length, requests, 'Removing a loaded queue entry neither reads nor writes metadata');
});

test("removing the current queue position advances once and keeps paused playback paused", async () => {
  for (const paused of [false, true]) {
    const p = livePage(); await settle();
    p.run('playTracks(state.details.get("1")); setNowPlaying(true)');
    const next = p.run('player.queue[1].id');
    if (paused) p.nodes.get('#audio').pause();
    await p.click({"[data-queue-remove]": queueRemoveControl(p, 0)});
    assert.equal(p.run('player.index'), 0);
    assert.equal(p.run('player.queue[0].id'), next);
    assert.match(p.nodes.get('#audio').src, new RegExp(`/api/stream/${next}\\?`));
    assert.equal(p.nodes.get('#audio').paused, paused);
    assert.equal(p.nodes.get('#player-title').textContent, p.run('player.queue[0].title'));
    assert.equal(p.run('player.queue.length'), p.run('state.details.get("1").tracks.length - 1'));
  }
});

test("removing the last current entry stops audio while retaining earlier queue entries and repeat cannot revive it", async () => {
  const p = livePage(); await settle();
  p.run('playTracks(state.details.get("1")); player.index = player.queue.length - 1; playCurrent(); player.repeat = "queue"; setNowPlaying(true)');
  const original = p.json('player.queue.map(t => t.id)');
  await p.click({"[data-queue-remove]": queueRemoveControl(p, original.length - 1)});
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), original.slice(0, -1));
  assert.equal(p.run('player.index'), original.length - 2);
  const source = p.nodes.get('#audio').src;
  assert.match(source, new RegExp(`/api/stream/${original.at(-2)}\\?`));
  assert.equal(p.nodes.get('#audio').paused, true);
  assert.equal(p.nodes.get('#player').hidden, false, 'The queue must remain reachable from the compact player');
  assert.equal(p.run('playReporting.watch'), null);
  assert.equal(p.run('encodedLocalQueue().current_song'), Number(original.at(-2)));
  assert.equal(p.run('encodedLocalQueue().pause'), true);
  assert.equal(p.run('encodedLocalQueue().data.play_index'), original.length - 2);
  await p.nodes.get('#audio').emit('ended');
  assert.equal(p.nodes.get('#audio').src, source, 'A late ended event must not restart the paused retained queue');
  assert.equal(p.nodes.get('#audio').paused, true);
  p.run('applyQueueSettings({queue_sync:false})');
  assert.equal(p.nodes.get('#player').hidden, false);
  p.run('setNowPlaying(false); setNowPlaying(true)');
  assert.equal(p.nodes.get('#now-playing-panel').hidden, false);
  await p.click({"[data-queue-index]": {dataset: {queueIndex: "0"}}});
  assert.equal(p.nodes.get('#audio').paused, false);
  assert.equal(p.run('player.queue[player.index].id'), original[0]);
  p.run('player.queue = player.queue.slice(0, 1); player.index = 0; setNowPlaying(true)');
  await p.click({"[data-queue-remove]": queueRemoveControl(p, 0)});
  assert.equal(p.run('player.queue.length'), 0);
  assert.equal(p.nodes.get('#queue-clear').disabled, true);
  assert.equal(p.run('document.activeElement === $("#now-playing-close")'), true);
});

test("queue removal preserves Up next ordering and its separate native queue encoding", async () => {
  const p = livePage(); await settle();
  p.run('playTracks(state.details.get("1")); appendToQueue(state.details.get("2"), null, true); setNowPlaying(true)');
  const base = p.json('encodedLocalQueue().tracks'), next = p.json('encodedLocalQueue().play_next');
  await p.click({"[data-queue-remove]": queueRemoveControl(p, 1)});
  assert.deepEqual(p.json('encodedLocalQueue().tracks'), base);
  assert.deepEqual(p.json('encodedLocalQueue().play_next'), next.slice(1));
  p.run('step(1)');
  assert.equal(p.run('Number(player.queue[player.index].id)'), next[1]);
  assert.equal(p.run('player.queue[player.index].upNext'), true);
  await p.click({"[data-queue-remove]": queueRemoveControl(p, p.run('player.index'))});
  assert.deepEqual(p.json('encodedLocalQueue().tracks'), base);
  assert.deepEqual(p.json('encodedLocalQueue().play_next'), next.slice(2));
});

test("queue removal rejects stale, detached, closed and remote-controller actions", async () => {
  const p = livePage(); await settle();
  p.run('playTracks(state.details.get("1")); setNowPlaying(true)');
  const original = p.json('player.queue.map(t => t.id)');
  const control = queueRemoveControl(p, 1);
  p.run('renderNowPlaying()');
  await p.click({"[data-queue-remove]": control});
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), original);
  queueRemoveControl(p, 1).isConnected = false;
  await p.click({"[data-queue-remove]": control});
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), original);
  control.isConnected = true;
  queueRemoveControl(p, 1); p.run('player.queue.unshift({...player.queue[0]})');
  await p.click({"[data-queue-remove]": control});
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), [original[0], ...original]);
  p.run('renderNowPlaying(); setNowPlaying(false)'); queueRemoveControl(p, 1);
  await p.click({"[data-queue-remove]": control});
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), [original[0], ...original]);
  p.run('setNowPlaying(true); queueSync.active = true; queueSync.view = {own:false,state:{role:"controller"}}; renderNowPlaying()');
  assert.doesNotMatch(p.nodes.get('#now-playing-list').innerHTML, /data-queue-remove/);
  queueRemoveControl(p, 1);
  await p.click({"[data-queue-remove]": control});
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), [original[0], ...original]);
});

test("queue additions retain click order and clearing during a fetch cancels late additions", async () => {
  const p = livePage(); await settle();
  p.run('state.details.delete("2")');
  let finish;
  const album = p.json('demoLibrary()[1]');
  p.setFetch(() => new Promise(resolve => { finish = resolve; }));
  const first = p.run('addToQueue("2", "200")'); await settle();
  const second = p.run('addToQueue("1", "100")');
  finish({ok: true, json: async () => ({albums: [album]})});
  await first; await second;
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), ["200", "100"]);
  p.run('stopPlayer(); state.details.delete("2")');
  const late = p.run('addToQueue("2")'); await settle();
  p.run('stopPlayer()');
  finish({ok: true, json: async () => ({albums: [album]})}); await late;
  assert.equal(p.run('player.queue.length'), 0);
  assert.equal(p.nodes.get("#audio").src, undefined);
  p.run('useLocal(demoLibrary(), "demo")');
  await p.run('addToQueue("1")');
  assert.equal(p.run('player.queue.length'), 0);
});

test("queue continues an ended album when music is appended, preserves pause and keeps multi-disc order", async () => {
  const p = livePage(); await settle();
  await p.run('addToQueue("1", "100")');
  assert.equal(p.nodes.get("#audio").src, "/api/stream/100?quality=128");
  p.nodes.get("#audio").pause();
  await p.run('addToQueue("2", "200")');
  assert.equal(p.nodes.get("#audio").paused, true);
  p.nodes.get("#audio").ended = true;
  await p.run('addToQueue("2", "201")');
  assert.equal(p.nodes.get("#audio").src, "/api/stream/200?quality=128");
  p.nodes.get("#audio").ended = false;
  p.run(`stopPlayer(); const discs = [{id: "31", name: "Set", artist: "A", disc: 1, tracks: [{id: "310", title: "First", artist: "A", track: 1}]}, {id: "32", name: "Set", artist: "A", disc: 2, tracks: [{id: "320", title: "Second", artist: "A", track: 1}]}]; useLocal(discs, "demo"); state.mode = "live"; state.connection.connected = true`);
  await p.run('addToQueue("32")');
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), ["310", "320"]);
});

test("decades sample unique merged albums, Surprise reshuffles locally and Back preserves the selection", async () => {
  const p = page(); await settle();
  p.run(`useLocal(Array.from({length: 60}, (_, i) => ({id: String(i+1), name: "Album " + i, artist: "A", year: 1980 + i % 10, disc: 1, tracks: [{id: String(i+100), title: "Song", artist: "A", year: 0, track: 1}]})), "demo"); showBrowse("decades", "1980")`);
  const selected = p.json('browseView.randomIds');
  assert.equal(selected.length, 60);
  assert.equal(new Set(selected).size, 60);
  assert.match(p.nodes.get("#browse-results").textContent, /Showing 24 random albums of 60/);
  assert.equal(p.nodes.get("#browse-pagination").innerHTML, "");
  const introduction = p.nodes.get("#browse-decade-intro").textContent;
  assert.match(introduction, /Synth-pop/);
  assert.equal(p.nodes.get("#browse-decade-intro").hidden, false);
  assert.equal(p.nodes.get("#browse-toolbar").hidden, false);
  assert.equal(p.nodes.get("#browse-per-page").hidden, false);
  await p.run(`openAlbum("${selected[0]}")`); p.history.back(); await settle();
  assert.deepEqual(p.json('browseView.randomIds'), selected);
  assert.equal(p.nodes.get("#browse-decade-intro").textContent, introduction);
  const calls = p.requests.length;
  p.run('Math.random = () => 0');
  await p.nodes.get("#browse-surprise").emit("click");
  assert.notDeepEqual(p.json('browseView.randomIds'), selected);
  assert.equal(p.requests.length, calls);
  assert.equal(p.location.hash, "#/decades/1980");
  assert.equal(p.nodes.get("#browse-sort").hidden, true);
});

test("the decade overview has no toolbar and introductions follow the chosen decade without leaking into other browse pages", async () => {
  const p = page(); await settle();
  p.run('showBrowse("decades", null, {sort: "count"})');
  assert.equal(p.nodes.get('#browse-toolbar').hidden, true);
  assert.equal(p.nodes.get('#browse-sort').hidden, true);
  assert.equal(p.nodes.get('#browse-per-page').hidden, true);
  assert.equal(p.nodes.get('#browse-decade-intro').hidden, true);
  const keys = p.json('browseView.rows.map(g => Number(g.key))');
  assert.deepEqual(keys, [...keys].sort((a, b) => b - a));
  const calls = p.requests.length;
  await p.click({'[data-browse-key]': {dataset: {browseKey: '1980', browseLabel: '1980s'}}});
  assert.match(p.nodes.get('#browse-decade-intro').textContent, /Synth-pop/);
  assert.equal(p.nodes.get('#browse-toolbar').hidden, false);
  assert.equal(p.nodes.get('#browse-search-field').hidden, false);
  assert.equal(p.nodes.get('#browse-surprise').hidden, false);
  p.run('showBrowse("decades", "1990", {label: "1990s"})');
  assert.match(p.nodes.get('#browse-decade-intro').textContent, /Grunge/);
  assert.doesNotMatch(p.nodes.get('#browse-decade-intro').textContent, /Synth-pop/);
  p.run('showBrowse("genres")');
  assert.equal(p.nodes.get('#browse-toolbar').hidden, false);
  assert.equal(p.nodes.get('#browse-sort').hidden, false);
  assert.equal(p.nodes.get('#browse-per-page').hidden, false);
  assert.equal(p.nodes.get('#browse-decade-intro').hidden, true);
  assert.equal(p.nodes.get('#browse-decade-intro').textContent, '');
  assert.equal(p.requests.length, calls);
});

test("album grid and browse cards keep the compact queue action inside their metadata footer", async () => {
  const p = livePage(); await settle();
  const grid = p.run("gridView(albumShelf().slice(0, 1))");
  assert.match(grid, /class="card-meta"[\s\S]*class="queue-add queue-compact queue-menu-trigger"[\s\S]*<\/div><\/article>/);
  assert.doesNotMatch(grid, /\+ Add to queue/);
  assert.match(p.run("browseAlbumCard(albumShelf()[0])"), /queue-compact/);
  assert.match(p.run("queueButton(state.albums[0].id)"), /\+ Queue/); // album detail keeps the full action
});

test("queue dropdown waits for a choice, appends or plays next, and keeps focus and playback on dismissal", async () => {
  const p = livePage(); await settle();
  p.run('playTracks(state.details.get("1"), "100")');
  const original = p.json('player.queue.map(t => t.id)'), audio = p.nodes.get('#audio'), source = audio.src;
  p.run('$("#test-queue-trigger").dataset = {queueAlbum: "2", queueTrack: String(state.details.get("2").tracks[0].id)}');
  const trigger = p.nodes.get('#test-queue-trigger');
  await p.click({'[data-queue-album]': trigger});
  assert.equal(p.nodes.get('#queue-action-menu').hidden, false);
  assert.equal(trigger.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), original);
  assert.equal(p.run('document.activeElement === $("#queue-action-append")'), true);
  await p.nodes.get('#queue-action-menu').emit('keydown', {key: 'ArrowDown', preventDefault() {}});
  assert.equal(p.run('document.activeElement === $("#queue-action-next")'), true);
  await p.nodes.get('#queue-action-menu').emit('keydown', {key: 'End', preventDefault() {}});
  assert.equal(p.run('document.activeElement === $("#queue-action-playlist")'), true);
  await p.nodes.get('#queue-action-menu').emit('keydown', {key: 'ArrowDown', preventDefault() {}});
  assert.equal(p.run('document.activeElement === $("#queue-action-append")'), true);
  await p.nodes.get('#queue-action-menu').emit('keydown', {key: 'Escape', preventDefault() {}});
  assert.equal(p.nodes.get('#queue-action-menu').hidden, true);
  assert.equal(trigger.getAttribute('aria-expanded'), 'false');
  assert.equal(p.run('document.activeElement === $("#test-queue-trigger")'), true);
  assert.equal(audio.src, source);
  assert.equal(audio.paused, false);
  await p.click({'[data-queue-album]': trigger});
  await p.nodes.get('#queue-action-append').emit('click');
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), [...original, trigger.dataset.queueTrack]);
  await p.click({'[data-queue-album]': trigger});
  await p.nodes.get('#queue-action-next').emit('click');
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), [original[0], trigger.dataset.queueTrack, ...original.slice(1), trigger.dataset.queueTrack]);
  assert.equal(p.run('player.queue[1].upNext'), true);
  assert.equal(audio.src, source);
  assert.equal(p.nodes.get('#queue-action-menu').hidden, true);
  await p.click({'[data-queue-album]': trigger});
  await p.click({});
  assert.equal(p.nodes.get('#queue-action-menu').hidden, true);
  assert.ok(p.requests.every(r => !r.options?.body), 'Queue choices never write library metadata');
});

test("album queue menus keep album order and ignore choices from detached controls or a replaced library", async () => {
  const p = livePage(); await settle();
  p.run('playTracks(state.details.get("1"), "100"); $("#test-album-trigger").dataset = {queueAlbum: "2"}');
  const original = p.json('player.queue.map(t => t.id)'), trigger = p.nodes.get('#test-album-trigger');
  await p.click({'[data-queue-album]': trigger});
  trigger.isConnected = false;
  await p.nodes.get('#queue-action-next').emit('click');
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), original);
  trigger.isConnected = true;
  await p.click({'[data-queue-album]': trigger});
  p.run('state.details = new Map(state.details)');
  await p.nodes.get('#queue-action-next').emit('click');
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), original);
  await p.click({'[data-queue-album]': trigger});
  await p.nodes.get('#queue-action-next').emit('click');
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), [original[0], ...p.json('queueTracks(state.details.get("2")).map(t => t.id)'), ...original.slice(1)]);
  await p.click({'[data-queue-album]': trigger});
  p.run('showScreen("tracks")');
  assert.equal(p.nodes.get('#queue-action-menu').hidden, true);
  await p.nodes.get('#queue-action-append').emit('click');
  assert.equal(p.run('player.queue.length'), original.length + p.run('state.details.get("2").tracks.length'));
});

test("additional performers appear as individual links and are searchable and browsable in preview", async () => {
  const p = livePage(); await settle();
  p.run('const a = state.details.get(state.albums[0].id); a.tracks[0].performers = [{id:"41", name:a.artist}, {id:"99", name:"Guest & Friend"}]; playTracks(a);');
  assert.match(p.nodes.get("#player-extra-artists").innerHTML, /data-performer-id="99"/);
  assert.match(p.nodes.get("#player-extra-artists").innerHTML, /Guest &amp; Friend/);
  p.run('state.mode = "demo"; showBrowse("track-artists", "99")');
  assert.equal(p.run("browseView.albumIds.size"), 1);
  assert.equal(p.run('localTracks("guest").total'), 1);
});

test("cleanup previews require explicit approval, preserve exclusions and reject stale responses", async () => {
  const p = livePage(); await settle();
  const preview = {id: "draft", state: "preview", category: "genres", tracks: 8, albums: 2, counts: {pending:8}, excluded:[], batch_tracks:200, batch_albums:20,
    selection:[{id:"1",tracks:3},{id:"2",tracks:5}], groups:[{id:"1",album:"A < B",artist:"Artist",tracks:3,examples:[{title:"Track",before:["Pop;Rock"],after:["Pop","Rock"]}]}]};
  p.setFetch(async (url) => ({ok:true,json:async () => preview}));
  await p.run("openCleanup()");
  assert.match(p.nodes.get("#cleanup-content").innerHTML, /A &lt; B/);
  p.run('cleanupView.excluded.add("1"); updateCleanupSelection()');
  assert.match(p.nodes.get("#cleanup-selected").textContent, /1 albums · 5 tracks/);
  const before = p.requests.length;
  await p.run('cleanupAction("start")');
  assert.equal(p.requests.length, before);
  p.run('$("#cleanup-approved").checked = true; updateCleanupSelection()');
  assert.equal(p.nodes.get("#cleanup-start").disabled, false);
  await p.run('cleanupAction("start")');
  const start = p.requests.find(r => r.url === "/api/cleanup/start");
  assert.deepEqual(JSON.parse(start.options.body), {id:"draft",excluded:["1"]});
  let finish;
  p.setFetch(() => new Promise(resolve => {finish = resolve;}));
  const pending = p.run("fetchCleanup()");
  p.run('state.details = new Map(); state.mode = "demo"');
  finish({ok:true,json:async () => ({...preview,id:"stale"})});
  await pending;
  assert.equal(p.run("cleanupView.data.id"), "draft");
});

test("album artist cleanup reviews primary/additional names, every disc and blocked entries before approval", async () => {
  const p = livePage(); await settle();
  const preview = {id:"album-draft", state:"preview", category:"album-artists", tracks:36, records:3,
    albums:1, counts:{pending:3}, excluded:[], batch_tracks:200, batch_albums:20,
    selection:[{id:"1",tracks:36}], groups:[{id:"1",album:"Joint album",artist:"A;B",tracks:36,
      examples:[1,2,3].map(disc => ({title:`Disc ${disc}`,before:["A < B;C"],after:["A < B","C"],primary:"A < B",additional:["C"]}))}]};
  p.setFetch(async url => ({ok:true,json:async () => url.endsWith("/preview") ? preview : {state:"empty"}}));
  await p.run("openCleanup()");
  await p.nodes.get("#cleanup").emit("change", {target:{id:"cleanup-category",value:"album-artists"}});
  assert.match(p.nodes.get("#cleanup-content").innerHTML, /first name becomes the primary album artist/);
  const audio = p.nodes.get("#audio");
  await p.run('cleanupAction("preview")');
  assert.deepEqual(JSON.parse(p.requests.at(-1).options.body), {category:"album-artists"});
  const html = p.nodes.get("#cleanup-content").innerHTML;
  assert.match(html, /<span>Primary<\/span><span>A &lt; B/);
  assert.match(html, /<span>Additional<\/span><span>C/);
  assert.match(html, /Disc 3/);
  assert.doesNotMatch(html, /Album artists and other metadata stay unchanged/);
  assert.equal(p.nodes.get("#cleanup-start").disabled, true);
  const count = p.requests.length;
  await p.run('cleanupAction("start")');
  assert.equal(p.requests.length, count);
  p.run('$("#cleanup-approved").checked=true; updateCleanupSelection()');
  assert.equal(p.nodes.get("#cleanup-start").disabled, false);
  p.run('cleanupView.excluded.add("1"); updateCleanupSelection()');
  assert.equal(p.nodes.get("#cleanup-start").disabled, true);
  p.run('cleanupView.data.groups[0].examples=[{title:"Disc 1",before:["Bad; name"],after:[],blocked:"Fix <name> individually"}]; renderCleanup()');
  assert.match(p.nodes.get("#cleanup-content").innerHTML, /Blocked: Fix &lt;name&gt; individually/);
  assert.doesNotMatch(p.nodes.get("#cleanup-content").innerHTML, /No genres/);
  assert.equal(p.nodes.get("#audio"), audio);
});

test("random album respects library filters across pages, plays full disc sets and avoids the current album", async () => {
  const p = livePage(); await settle();
  p.run(`useLocal([
    ...Array.from({length: 30}, (_, i) => ({id: String(i+1), name: "Album " + String(i).padStart(2,"0"), artist: "A", year:1985, disc:1, tracks:[{id:String(i+100),title:"Song",artist:"A",track:1,genres:["Rock"]}]})),
    {id:"31",name:"Z Set",artist:"A",year:1985,disc:1,tracks:[{id:"310",title:"First",artist:"A",track:1,genres:["Rock"]},{id:"311",title:"Second",artist:"A",track:2,genres:["Rock"]}]},
    {id:"32",name:"Z Set",artist:"A",year:1985,disc:2,tracks:[{id:"320",title:"Third",artist:"A",track:1,genres:["Rock"]}]},
    {id:"33",name:"Excluded",artist:"B",year:1985,disc:1,tracks:[{id:"330",title:"Jazz",artist:"B",track:1,genres:["Jazz"]}]}
  ], "demo"); state.mode="live"; state.artist="A"; state.page=0; Math.random=()=>0.999; render()`);
  const route = p.location.hash, history = p.history.length;
  await p.nodes.get("#albums-random").emit("click");
  assert.equal(p.run('player.album.id'), "31", "Selection includes albums beyond the first page; disc set has one chance");
  assert.deepEqual(p.json('player.queue.map(t=>t.id)'), ["310","311","320"]);
  assert.equal(p.run('player.index'), 0);
  assert.equal(p.location.hash, route);
  assert.equal(p.history.length, history);
  await p.nodes.get("#albums-random").emit("click");
  assert.equal(p.run('player.album.id'), "30", "The current set is excluded when alternatives exist");
  p.nodes.get("#search").value = "Z Set"; p.run("render()");
  await p.nodes.get("#albums-random").emit("click");
  assert.equal(p.run('player.album.id'), "31");
  p.nodes.get("#search").value = "no match"; p.run("render()");
  assert.equal(p.nodes.get("#albums-random").disabled, true);
  const queue = p.json('player.queue');
  await p.nodes.get("#albums-random").emit("click");
  assert.deepEqual(p.json('player.queue'), queue);
  assert.equal(p.requests.filter(r=>r.options?.method === "POST").length,0);
});

test("random album uses exact genre, year and decade membership and search, beyond the decade sample", async () => {
  const p = page(); await settle();
  p.run(`useLocal(Array.from({length: 60}, (_, i) => ({id:String(i+1),name:"Album "+String(i).padStart(2,"0"),artist:"A",year:i<30?1985:1995,disc:1,tracks:[{id:String(i+100),title:"Song",artist:"A",track:1,genres:[i%2?"Jazz":"Rock"]}]})),"demo")`);
  for (const [kind,key,expected] of [["genres","rock","59"],["years","1985","30"],["decades","1980","29"]]) {
    p.run(`state.mode="demo"; showBrowse("${kind}","${key}"); state.mode="live"; Math.random=()=>0.999; updateRandomControls()`);
    const ids = p.json('browseView.randomIds'), history = p.history.length, route = p.location.hash;
    const requests = p.requests.length;
    await p.nodes.get("#browse-random").emit("click");
    assert.equal(p.run('player.album.id'), expected, kind);
    assert.deepEqual(p.json('browseView.randomIds'), ids, "Playback keeps the displayed random sample");
    assert.equal(p.location.hash, route);
    assert.equal(p.history.length, history);
    assert.equal(p.requests.length, requests, "Cached albums need no library download");
    assert.equal(p.nodes.get("#browse-random").hidden, false);
  }
  p.run('browseView.query="Album 00"; renderBrowse()');
  await p.nodes.get("#browse-random").emit("click");
  assert.equal(p.run('player.album.id'), "1");
  p.run('browseView.query="missing"; renderBrowse()');
  assert.equal(p.nodes.get("#browse-random").disabled, true);
  p.run('browseView.key=null; updateRandomControls()');
  assert.equal(p.nodes.get("#browse-random").hidden, true);
  p.run('state.mode="demo"; render()');
  assert.equal(p.nodes.get("#albums-random").disabled, true);
});

test("shuffle play builds one playlist from every matching album in a group, not just one", async () => {
  const p = page(); await settle();
  p.run(`useLocal([
    {id:"1",name:"A1",artist:"X",year:1985,disc:1,tracks:[{id:"10",title:"One",artist:"X",track:1,genres:["Rock"]},{id:"11",title:"Two",artist:"X",track:2,genres:["Rock"]}]},
    {id:"2",name:"A2",artist:"Y",year:1990,disc:1,tracks:[{id:"20",title:"Three",artist:"Y",track:1,genres:["Rock"]}]},
    {id:"3",name:"A3",artist:"Z",year:1990,disc:1,tracks:[{id:"30",title:"Jazz Song",artist:"Z",track:1,genres:["Jazz"]}]},
    {id:"4",name:"Empty",artist:"W",year:1990,disc:1,tracks:[]}
  ], "demo"); state.mode="demo"; showBrowse("genres","rock"); state.mode="live"; updateRandomControls()`);
  assert.equal(p.nodes.get("#browse-shuffle").hidden, false);
  assert.equal(p.nodes.get("#browse-shuffle").disabled, false);
  await p.nodes.get("#browse-shuffle").emit("click");
  assert.deepEqual(p.json('player.queue.map(t=>t.id).slice().sort()'), ["10","11","20"], "every rock track, nothing from Jazz");
  assert.equal(p.run('player.shuffle'), true);
  assert.equal(p.run('player.index'), 0);
  assert.match(p.nodes.get("#toast").textContent, /Shuffling 3 songs/);
  p.run('browseView.query="missing"; renderBrowse()');
  assert.equal(p.nodes.get("#browse-shuffle").disabled, true);
  p.run('browseView.key=null; updateRandomControls()');
  assert.equal(p.nodes.get("#browse-shuffle").hidden, true);
});

test("random playback lazily loads only its selected album, cancels late loads and preserves playback on failure", async () => {
  const p = livePage(); await settle();
  const album = p.json('state.details.get("2")');
  p.run('playTracks(state.details.get("1")); state.details.delete("2")');
  const original = p.nodes.get("#audio").src;
  let finish;
  p.setFetch((url) => {
    assert.equal(url,"/api/albums?ids=2");
    return new Promise(resolve=>{finish=resolve;});
  });
  let pending = p.run('playRandomAlbum(state.albums.filter(a=>a.id==="2"))'); await settle();
  assert.equal(p.nodes.get("#albums-random").disabled,true);
  assert.equal(p.nodes.get("#audio").src,original);
  await p.nodes.get("#queue-clear").emit("click");
  finish({ok:true,json:async()=>({albums:[album]})}); await pending;
  assert.equal(p.run('player.queue.length'),0);
  assert.equal(p.run('player.randomLoading'),false);
  p.run('state.details.delete("2")');
  pending = p.run('playRandomAlbum(state.albums.filter(a=>a.id==="2"))'); await settle();
  await p.click({"[data-play]":{dataset:{play:"100",playAlbumId:"1"}}});
  finish({ok:true,json:async()=>({albums:[album]})}); await pending;
  assert.equal(p.run('String(player.album.id)'),"1");
  p.run('state.details.delete("2")');
  pending = p.run('playRandomAlbum(state.albums.filter(a=>a.id==="2"))'); await settle();
  p.run('state.details=new Map()');
  finish({ok:true,json:async()=>({albums:[album]})}); await pending;
  assert.equal(p.run('String(player.album.id)'),"1", "A library switch cancels the pending selection");
  p.setFetch(async()=>{throw Error("Offline");});
  await p.run('playRandomAlbum(state.albums.filter(a=>a.id==="2"))');
  assert.equal(p.run('String(player.album.id)'),"1");
  assert.match(p.nodes.get("#toast").textContent,/Offline/);
  assert.equal(p.run('player.randomLoading'),false);
  assert.equal(p.nodes.get("#albums-random").disabled,false);
});

test("fullscreen Now playing reuses audio and queue, updates metadata safely and restores the library without requests", async () => {
  const p = livePage(); await settle();
  p.setLyricsFetch(() => ({ok:true,json:async()=>({status:"missing",text:"",source:"ibroadcast",native_text:"",
    can_save:false,can_lookup:false,persisted:true,synced:[]})}));
  p.run('playTracks(state.details.get("1")); $("main").inert = false; $(".sidebar").inert = true; audio.currentTime = 43; player.queue[0].title = "<img onerror=bad>"');
  const src = p.nodes.get("#audio").src, queue = p.json('player.queue'), history = p.history.length, requests = p.requests.length;
  await p.nodes.get("#player-fullscreen").emit("click");
  assert.equal(p.run('visualPlayer.open'), true);
  assert.equal(p.nodes.get("#visual-player").hidden, false);
  assert.equal(p.nodes.get("#visual-player-title").textContent, "<img onerror=bad>");
  assert.equal(p.nodes.get("#visual-player-title").innerHTML, "");
  assert.equal(p.nodes.get("main").inert, true);
  assert.equal(p.run('audio.currentTime'), 43);
  assert.equal(p.nodes.get("#audio").src, src);
  assert.equal(p.nodes.get("#audio").paused, false);
  assert.deepEqual(p.json('player.queue'), queue);
  // Opening fullscreen now also checks lyrics for the current track; that is the only new request.
  assert.equal(p.requests.filter(r => !r.url.startsWith("/api/lyrics")).length, requests, "The view never fetches album or track details");
  p.run('audio.pause()');
  assert.equal(p.run('visualPlayer.open'), true);
  p.run('step(1)');
  assert.equal(p.nodes.get("#visual-player-title").textContent, p.run('player.queue[1].title'));
  const nextSrc = p.nodes.get("#audio").src;
  await p.keydown("Escape"); await settle();
  assert.equal(p.run('visualPlayer.open'), false);
  assert.equal(p.nodes.get("#audio").src, nextSrc);
  assert.equal(p.nodes.get("#audio").paused, false);
  assert.equal(p.nodes.get("main").inert, false);
  assert.equal(p.nodes.get(".sidebar").inert, true, "Existing inert state is restored");
  assert.equal(p.run('document.activeElement === $("#player-fullscreen")'), true);
  assert.equal(p.history.length, history);
  await p.nodes.get("#player-fullscreen").emit("click");
  await p.nodes.get("#player-close").emit("click");
  assert.equal(p.run('visualPlayer.open'), false);
  assert.equal(p.run('player.queue.length'), 0);
  assert.equal(p.run('document.activeElement === $("#home")'), true);
  const preview = page(); await settle();
  await preview.nodes.get("#player-fullscreen").emit("click");
  assert.equal(preview.run('visualPlayer.open'), false);
});

test("Now playing can fill the app window without native fullscreen or playback changes", async () => {
  const storage = {}, p = livePage({storage}); await settle();
  p.setLyricsFetch(() => ({ok:true,json:async()=>({status:"missing",text:"",source:"ibroadcast",native_text:"",
    can_save:false,can_lookup:false,persisted:true,synced:[]})}));
  p.run('playTracks(state.details.get("1")); audio.currentTime = 39; openSettings(); let fullRequests = 0; $("#player-stage").requestFullscreen = () => {fullRequests++; return Promise.resolve()}');
  const source = p.nodes.get('#audio').src, queue = p.json('player.queue'), requests = p.requests.length, history = p.history.length;
  assert.match(p.nodes.get('#settings-content').innerHTML, /value="fullscreen" selected/);
  await p.change({id: 'player-view-mode', value: 'window', matches: () => false});
  assert.equal(storage['tagcast-player-view'], 'window');
  assert.equal(p.nodes.get('#audio').src, source);
  assert.equal(p.nodes.get('#audio').currentTime, 39);
  assert.equal(p.nodes.get('#audio').paused, false);
  assert.equal(p.requests.length, requests);
  p.run('closeSettings(); $("#player-fullscreen").focus()');
  assert.equal(p.nodes.get('#player-fullscreen').getAttribute('aria-label'), 'Open Now playing in app window');
  await p.nodes.get('#player-fullscreen').emit('click');
  assert.equal(p.run('visualPlayer.open'), true);
  assert.equal(p.run('fullRequests'), 0);
  assert.equal(p.nodes.get('#player-stage').getAttribute('aria-label'), 'Now playing');
  assert.equal(p.nodes.get('main').inert, true);
  await p.keydown('Escape'); await settle();
  assert.equal(p.run('visualPlayer.open'), false);
  assert.equal(p.run('document.activeElement === $("#player-fullscreen")'), true);
  assert.equal(p.nodes.get('#audio').src, source);
  assert.equal(p.nodes.get('#audio').currentTime, 39);
  assert.deepEqual(p.json('player.queue'), queue);
  assert.equal(p.history.length, history);
  // Opening the window view now also checks lyrics for the current track; that is the only new request.
  assert.equal(p.requests.filter(r => !r.url.startsWith("/api/lyrics")).length, requests);
  p.run('openSettings()');
  assert.match(p.nodes.get('#settings-content').innerHTML, /value="window" selected/);
  await p.change({id:'player-view-mode', value:'fullscreen', matches: () => false});
  p.run('closeSettings(); openVisualPlayer()');
  assert.equal(p.run('fullRequests'), 1, 'Choosing Fullscreen restores the original opening behavior');
});

test("Now playing presentation persists, validates stored values and works without local storage", async () => {
  const p = livePage({storage:{'tagcast-player-view':'window'}}); await settle();
  assert.equal(p.run('visualPlayerMode'), 'window');
  p.run('playTracks(state.details.get("1")); let fullRequests = 0; $("#player-stage").requestFullscreen = () => {fullRequests++}; openVisualPlayer()');
  assert.equal(p.run('fullRequests'), 0);
  await p.change({id:'player-view-mode',value:'fullscreen', matches: () => false});
  assert.equal(p.run('fullRequests'), 0, 'Preferences apply on next opening, never during a view');
  await p.change({id:'player-view-mode',value:'invalid', matches: () => false});
  assert.equal(p.run('visualPlayerMode'), 'fullscreen');
  p.run('localStorage.setItem = () => {throw Error("Disabled")}; setVisualPlayerMode("window")');
  assert.equal(p.run('visualPlayerMode'), 'window');
  p.run('localStorage.getItem = () => {throw Error("Disabled")}');
  assert.equal(p.run('storedVisualPlayerMode()'), 'fullscreen');
  const invalid = page({storage:{'tagcast-player-view':'invalid'}}); await settle();
  assert.equal(invalid.run('visualPlayerMode'), 'fullscreen');
  invalid.run('openSettings()');
  assert.match(invalid.nodes.get('#settings-content').innerHTML, /id="player-view-mode"/);
});

test("in-window Now playing leaves an existing browser fullscreen session untouched", async () => {
  const p = livePage({storage:{'tagcast-player-view':'window'}}); await settle();
  p.run('playTracks(state.details.get("1")); document.fullscreenElement = $("main"); let exits = 0; document.exitFullscreen = () => {exits++}; openVisualPlayer()');
  await p.nodes.get('#visual-player-close').emit('click');
  assert.equal(p.run('exits'), 0);
  assert.equal(p.run('document.fullscreenElement === $("main")'), true);
  assert.equal(p.run('visualPlayer.open'), false);
  assert.equal(p.nodes.get('#audio').paused, false);
});

test("fullscreen loads known large artwork only on opening, falls back once and preserves playback", async () => {
  const p = livePage(); await settle();
  p.setLyricsFetch(() => ({ok:true,json:async()=>({status:"missing",text:"",source:"ibroadcast",native_text:"",
    can_save:false,can_lookup:false,persisted:true,synced:[]})}));
  p.run('const largeArtAlbum = state.details.get("1"); largeArtAlbum.artwork = "https://art.example/artwork/77-300?variant=1"; playTracks(largeArtAlbum)');
  const art = p.nodes.get('#visual-player-art'), writes = [];
  let imageSrc;
  Object.defineProperty(art, 'src', {configurable: true, get() { return imageSrc; }, set(value) { imageSrc = value; writes.push(value); }});
  const source = p.nodes.get('#audio').src, queue = p.json('player.queue'), requests = p.requests.length;
  assert.equal(art.src, undefined, 'Compact playback does not load fullscreen artwork');
  p.run('openVisualPlayer()');
  assert.equal(art.src, 'https://art.example/artwork/77-1000?variant=1');
  p.run('markPlaying()');
  assert.equal(writes.length, 1, 'Repeated playback rendering keeps the same image request');
  await art.emit('error');
  assert.equal(art.src, 'https://art.example/artwork/77-300?variant=1');
  p.run('markPlaying()');
  assert.equal(writes.length, 2, 'Rendering keeps the original-image fallback');
  await art.emit('error');
  p.run('markPlaying()');
  assert.equal(art.hidden, true);
  assert.equal(writes.length, 2, 'Neither failed size is retried during playback');
  assert.equal(p.nodes.get('#audio').src, source);
  assert.equal(p.nodes.get('#audio').paused, false);
  assert.deepEqual(p.json('player.queue'), queue);
  // Opening fullscreen now also checks lyrics for the current track; that is the only new request.
  assert.equal(p.requests.filter(r => !r.url.startsWith("/api/lyrics")).length, requests, 'Artwork requires no library or track API request');
  p.run('player.queue[player.index].album.artwork = "https://art.example/artwork/88-150"; markPlaying()');
  assert.equal(art.src, 'https://art.example/artwork/88-1000');
  assert.equal(art.hidden, false, 'Changing artwork recovers from the previous failure');
  p.run('hideVisualPlayer()');
  await art.emit('error');
  assert.equal(art.src, undefined, 'Closing clears the image and ignores late errors');
  assert.equal(writes.length, 3);
  p.run('player.queue[player.index].album.artwork = "https://provider.example/image-300.jpg"; openVisualPlayer()');
  assert.equal(art.src, 'https://provider.example/image-300.jpg', 'Other providers keep their original URLs');
  p.run('player.queue[player.index].album.artwork = ""; markPlaying()');
  assert.equal(art.hidden, true);
  assert.equal(art.src, undefined);
});

test("native fullscreen handles browser Escape, rejection and a late request after closing", async () => {
  const p = livePage(); await settle();
  p.run('playTracks(state.details.get("1")); $("#player-stage").requestFullscreen = () => {document.fullscreenElement = $("#player-stage"); return Promise.resolve()}; document.exitFullscreen = () => {document.fullscreenElement = null; return Promise.resolve()}');
  await p.nodes.get("#player-fullscreen").emit("click");
  await p.emitDocument("fullscreenchange");
  assert.equal(p.run('visualPlayer.native'), true);
  p.run('document.fullscreenElement = null');
  await p.emitDocument("fullscreenchange");
  assert.equal(p.run('visualPlayer.open'), false);
  assert.equal(p.nodes.get("#audio").paused, false);
  p.run('$("#player-stage").requestFullscreen = () => Promise.reject(Error("Not permitted"))');
  await p.nodes.get("#player-fullscreen").emit("click"); await settle();
  assert.equal(p.run('visualPlayer.open'), true);
  assert.match(p.nodes.get("#visual-player-status").textContent, /in this window/);
  await p.nodes.get("#visual-player-close").emit("click");
  p.run('let finishFullscreen; $("#player-stage").requestFullscreen = () => new Promise(resolve => {finishFullscreen = () => {document.fullscreenElement = $("#player-stage"); resolve()}})');
  await p.nodes.get("#player-fullscreen").emit("click");
  p.run('stopPlayer(); finishFullscreen()'); await settle();
  assert.equal(p.run('visualPlayer.open'), false);
  assert.equal(p.run('document.fullscreenElement'), null, "A late native request cannot reopen a stopped player");
});

test("fullscreen keyboard focus stays on its controls and failed artwork falls back without retrying", async () => {
  const p = livePage(); await settle();
  p.run('const visualAlbum = state.details.get("1"); visualAlbum.artwork = "https://example.test/cover-300"; playTracks(visualAlbum); openVisualPlayer(); $("#player-stage").querySelectorAll = () => [$("#visual-player-close"), audio, $("#player-close")]; for (const node of $("#player-stage").querySelectorAll()) node.getClientRects = () => [1]');
  let prevented = false;
  await p.emitDocument("keydown", {key: "Tab", shiftKey: true, preventDefault() { prevented = true; }});
  assert.equal(prevented, true);
  assert.equal(p.run('document.activeElement === $("#player-close")'), true);
  await p.emitDocument("keydown", {key: "Tab", shiftKey: false, preventDefault() {}});
  assert.equal(p.run('document.activeElement === $("#visual-player-close")'), true);
  await p.nodes.get("#visual-player-art").emit("error");
  p.run('markPlaying()');
  assert.equal(p.nodes.get("#visual-player-art").hidden, true, "Playback events do not retry a failed cover");
  assert.equal(p.nodes.get("#visual-player-placeholder").textContent, "PF");
  p.run('setNowPlaying(false); useLocal(demoLibrary(), "demo")');
  assert.equal(p.run('visualPlayer.open'), false, "A replacement library closes the fullscreen view");
});

test("colour palettes persist independently of appearance without requests or playback changes", async () => {
  const storage = {"tagcast-palette": "ibroadcast", "tagcast-theme": "dark"};
  const p = page({storage});
  await settle();
  assert.equal(p.run('document.documentElement.dataset.palette'), "ibroadcast");
  assert.equal(p.run('document.documentElement.dataset.theme'), "dark");
  assert.equal(p.nodes.get("#palette-ibroadcast").checked, true);
  p.run(`player.queue = [{id:"900",title:"Playing",artist:"Artist"}]; player.index=0;
    $("#audio").src="/api/stream/900?quality=128"; $("#audio").currentTime=27; $("#audio").paused=false;`);
  const requests = p.requests.length, history = p.history.length, queue = p.json("player.queue");
  for (const palette of ["ocean", "warm", "ibroadcast", "forest"]) {
    await p.nodes.get("#theme-menu").emit("change", {target: {value: palette, dataset: {paletteChoice: ""}}});
    assert.equal(p.run('document.documentElement.dataset.palette'), palette === "forest" ? undefined : palette);
    assert.equal(storage["tagcast-palette"], palette);
    assert.equal(p.run('document.documentElement.dataset.theme'), "dark");
    assert.equal(p.run('$("#audio").currentTime'), 27);
    assert.equal(p.run('$("#audio").paused'), false);
    assert.equal(p.run('$("#audio").src'), "/api/stream/900?quality=128");
    assert.deepEqual(p.json("player.queue"), queue);
  }
  p.run('setColourPalette("warm")');
  await p.nodes.get("#theme-menu").emit("change", {target: {value: "auto", dataset: {appearanceChoice: ""}}});
  assert.equal(p.run('document.documentElement.dataset.theme'), undefined, "Auto follows the OS through CSS");
  assert.equal(p.run('document.documentElement.dataset.palette'), "warm");
  assert.equal(storage["tagcast-theme"], "auto");
  assert.equal(p.requests.length, requests);
  assert.equal(p.history.length, history);
  const reloaded = page({storage});
  assert.equal(reloaded.nodes.get("#palette-forest").checked, true);
  assert.equal(reloaded.run('document.documentElement.dataset.theme'), undefined);
});

test("appearance restores before scripts load and invalid or unavailable storage stays usable", async () => {
  const source = readFileSync(path.join(staticDir, "index.html"), "utf8").match(/<script>([\s\S]*?)<\/script>/)[1];
  for (const palette of ["ocean", "warm", "ibroadcast"]) {
    const document = {documentElement: {dataset: {}}};
    vm.runInNewContext(source, {document, localStorage: {getItem: key => key === "tagcast-palette" ? palette : key === "tagcast-look" ? "classic" : "light"}});
    assert.deepEqual(document.documentElement.dataset, {theme:"light",palette});
    const p = page({storage:{"tagcast-palette":palette}});
    assert.equal(p.nodes.get("#palette-" + palette).checked, true);
  }
  const p = page({storage:{"tagcast-palette":"bad\" injected", "tagcast-theme":"bad"}});
  assert.equal(p.run('document.documentElement.dataset.palette'), undefined);
  assert.equal(p.run('document.documentElement.dataset.theme'), undefined);
  const document = {documentElement: {dataset: {}}};
  vm.runInNewContext(source, {document, localStorage: {getItem() {throw Error("Blocked");}}});
  assert.deepEqual(document.documentElement.dataset, {});
  p.run('localStorage.setItem = () => {throw Error("Blocked")};');
  await p.nodes.get("#theme-menu").emit("change", {target: {value: "ocean", dataset: {paletteChoice: ""}}});
  assert.equal(p.run('document.documentElement.dataset.palette'), "ocean");
  await p.nodes.get("#theme-menu").emit("change", {target: {value: "invalid", dataset: {paletteChoice: ""}}});
  assert.equal(p.nodes.get("#palette-forest").checked, true);
  assert.equal(p.run('document.documentElement.dataset.palette'), undefined);
});


test("the unified theme disclosure opens without changing choices, supports Escape and closes outside", async () => {
  const p = page({storage:{"tagcast-theme":"dark", "tagcast-palette":"ocean"}});
  await settle();
  const history = p.history.length, requests = p.requests.length;
  await p.nodes.get("#theme-button").emit("click");
  assert.equal(p.nodes.get("#theme-menu").hidden, false);
  assert.equal(p.nodes.get("#theme-button").getAttribute("aria-expanded"), "true");
  assert.equal(p.run('document.activeElement === $("#appearance-dark")'), true);
  assert.equal(p.run('document.documentElement.dataset.theme'), "dark");
  await p.nodes.get("#theme-menu").emit("change", {target: {value: "light", dataset: {appearanceChoice: ""}}});
  assert.equal(p.run('document.documentElement.dataset.palette'), "ocean");
  assert.equal(p.nodes.get("#appearance-light").checked, true);
  await p.emitDocument("keydown", {key:"Escape", preventDefault() {this.defaultPrevented = true;}});
  assert.equal(p.nodes.get("#theme-menu").hidden, true);
  assert.equal(p.run('document.activeElement === $("#theme-button")'), true);
  await p.nodes.get("#theme-button").emit("click");
  await p.click({});
  assert.equal(p.nodes.get("#theme-menu").hidden, true);
  assert.equal(p.nodes.get("#theme-button").getAttribute("aria-expanded"), "false");
  assert.equal(p.history.length, history);
  assert.equal(p.requests.length, requests);
});

test("disc sets require matching album years and active upload date sets after detail summarization", async () => {
  const p = livePage(); await settle();
  const before = p.requests.length;
  p.run(`useLocal([1,2,3,4].map(n => ({id:String(n),name:"One album",artist:"A",year:n===3?2001:2000,disc:n,
    tracks:[{id:String(n*10),title:"Song",track:1,genres:["Rock"],uploaded_on:n===4?"2026-10-03 09:00:00":"2026-10-02 " + (n===1?"09:00:00":"21:00:00")}]})), "demo")`);
  assert.deepEqual(p.json('albumShelf().map(a=>a.id)'), ["1", "3", "4"]);
  assert.deepEqual(p.json('discSet(state.albums[0]).map(a=>a.id)'), ["1", "2"]);
  assert.equal(p.run('discSet(state.albums[2])'), null);
  assert.equal(p.requests.length, before, "Grouping uses summaries without additional requests");
  await p.run('openEditor(["1"])');
  p.run('editing.trackPatches["10"]={genres:["New genre"]}; buildReview(); applyDraft()');
  assert.deepEqual(p.json('discSet(state.albums[0]).map(a=>a.id)'), ["1", "2"], "Resummarizing preserves upload dates");
});

test("manual genre review keeps slash text whole and requires a new preview after edits", async () => {
  const p = livePage(); await settle();
  const label = "Rock/Pop/R <test>";
  const inventory = {labels:[{label,tracks:3,albums:1}],total:1,offset:0,limit:50};
  const preview = {id:"rule",state:"preview",category:"genre-labels",tracks:3,albums:1,counts:{pending:3},excluded:[],batch_tracks:200,batch_albums:20,
    mapping:{label,replacements:["Rock","Pop","R"]},selection:[{id:"1",tracks:3}],groups:[{id:"1",album:"A",artist:"B",tracks:3,examples:[{title:"Song",before:[label,"Films/Games"],after:["Rock","Pop","R","Films/Games"]}]}]};
  p.setFetch(async url => ({ok:true,json:async()=>url.startsWith("/api/cleanup/labels") ? inventory : url.endsWith("/preview") ? preview : {state:"empty"}}));
  await p.run("openCleanup()");
  await p.nodes.get("#cleanup").emit("change", {target:{id:"cleanup-category",value:"genre-labels"}});
  await settle();
  assert.match(p.nodes.get("#cleanup-content").innerHTML, /Rock\/Pop\/R &lt;test&gt;/);
  await p.nodes.get("#cleanup").emit("change", {target:{id:"cleanup-label-choice",value:label}});
  assert.equal(p.run("cleanupView.ruleText"), label, "There is no automatic slash splitting or R removal");
  await p.nodes.get("#cleanup").emit("input", {target:{id:"cleanup-label-replacements",value:"Rock\nPop\nR"}});
  await p.run('cleanupAction("preview")');
  assert.deepEqual(JSON.parse(p.requests.find(r=>r.url.endsWith("/preview")).options.body), {category:"genre-labels",label,replacements:["Rock","Pop","R"]});
  const html = p.nodes.get("#cleanup-content").innerHTML;
  assert.match(html, /Films\/Games/);
  assert.doesNotMatch(html, /id="cleanup-label-replacements"[^>]*disabled/, "Fields remain editable after the preview");
  p.run('$("#cleanup-approved").checked=true; updateCleanupSelection()');
  assert.equal(p.nodes.get("#cleanup-start").disabled, false);
  await p.nodes.get("#cleanup").emit("input", {target:{id:"cleanup-label-replacements",value:"Rock\nPop"}});
  assert.equal(p.nodes.get("#cleanup-start").disabled, true);
  const count = p.requests.length;
  await p.run('cleanupAction("start")');
  assert.equal(p.requests.length,count,"An edited rule cannot execute the previous preview");
});

test("genre label search pages on the server and rejects stale results after library replacement", async () => {
  const p = livePage(); await settle();
  p.run('cleanupView.category="genre-labels"; cleanupView.labelQuery="Films/Games"; cleanupView.labelOffset=50');
  let finish;
  p.setFetch(()=>new Promise(resolve=>{finish=resolve;}));
  const pending = p.run('fetchGenreLabels()');
  assert.equal(p.requests.at(-1).url,"/api/cleanup/labels?q=Films%2FGames&offset=50&limit=50");
  p.run('resetCleanup(); state.details=new Map()');
  finish({ok:true,json:async()=>({labels:[{label:"stale",albums:1,tracks:1}],total:51,offset:50,limit:50})});
  await pending;
  assert.equal(p.run('cleanupView.labels'),null);
});

test("removing an exact genre needs explicit mode and reviewed preview, with empty genres shown clearly", async () => {
  const p = livePage(); await settle();
  const preview = {id:"remove",state:"preview",category:"genre-labels",tracks:1,albums:1,counts:{pending:1},excluded:[],batch_tracks:200,batch_albums:20,
    mapping:{label:"P",replacements:[],remove:true},selection:[{id:"1",tracks:1}],groups:[{id:"1",album:"A",artist:"B",tracks:1,examples:[{title:"Song",before:["P"],after:[]}]}]};
  p.setFetch(async () => ({ok:true,json:async()=>preview}));
  p.run('cleanupView.category="genre-labels"; cleanupView.ruleLabel="P"; cleanupView.ruleText=""');
  const count = p.requests.length;
  await p.run('cleanupAction("preview")');
  assert.equal(p.requests.length,count,"Empty replacement text alone does not remove genres");
  await p.nodes.get("#cleanup").emit("change",{target:{id:"cleanup-label-remove",checked:true}});
  assert.match(p.nodes.get("#cleanup-content").innerHTML,/id="cleanup-label-replacements"[^>]*disabled/);
  await p.run('cleanupAction("preview")');
  assert.deepEqual(JSON.parse(p.requests.at(-1).options.body),{category:"genre-labels",label:"P",replacements:[],remove:true});
  assert.match(p.nodes.get("#cleanup-content").innerHTML,/Reviewed rule:[\s\S]*Remove this label/);
  assert.match(p.nodes.get("#cleanup-content").innerHTML,/No genres/);
  assert.equal(p.nodes.get("#cleanup-start").disabled,true);
  p.run('$("#cleanup-approved").checked=true; updateCleanupSelection()');
  assert.equal(p.nodes.get("#cleanup-start").disabled,false);
  await p.nodes.get("#cleanup").emit("change",{target:{id:"cleanup-label-remove",checked:false}});
  assert.equal(p.nodes.get("#cleanup-start").disabled,true,"Changing removal mode invalidates approval");
  p.run('resetCleanup()');
  await p.run('fetchCleanup()');
  assert.equal(p.run('cleanupView.removeLabel'),true,"Persisted removal reports restore removal mode");
  await p.nodes.get("#cleanup").emit("change",{target:{id:"cleanup-label-choice",value:"Rock"}});
  assert.equal(p.run('cleanupView.removeLabel'),false,"Another label starts without removal selected");
});

test("track format labels use existing metadata in album rows and search, hide unknowns and escape text", async () => {
  const p = page(); await settle();
  p.run('state.details.get("1").tracks[0].format="FLAC"; state.details.get("1").tracks[1].format="MP3"');
  const count = p.requests.length;
  await p.run('openAlbum("1")');
  const html = p.nodes.get("#album-page").innerHTML;
  assert.match(html, /track-list-summary">5 tracks · FLAC \/ MP3 \(known files\)/);
  assert.match(html, /track-format-exception"[^>]*>MP3/);
  assert.equal((html.match(/class="pill missing track-format-exception"/g)||[]).length,2,"Tied formats are both identified; missing data stays blank");
  assert.equal(p.requests.length,count,"Format labels do not fetch more data");
  const result = p.json('localTracks("welcome").tracks[0]');
  assert.equal(result.format,"MP3");
  assert.match(p.run('foundTrackRow(localTracks("welcome").tracks[0])'),/class="track-format" title="File format">MP3/);
  assert.equal(p.run('trackFormatLabel({})'),"");
  assert.equal(p.run('trackFormatLabel({format:"<bad>"})'),'<small class="track-format" title="File format">&lt;bad&gt;</small>');
});

test("Recently played is opt-in, uses server order and paging, and preserves playback on Back and refresh", async () => {
  const p = livePage(); await settle();
  p.run('updateChrome()');
  assert.equal(p.nodes.get("#show-recently-played").hidden, true);
  await p.run('showRecentlyPlayed()');
  assert.match(p.nodes.get("#recently-played-list").innerHTML, /Enable Record played tracks/);
  assert.ok(p.requests.every(r => !r.url.startsWith("/api/recently-played")));
  p.setFetch(async url => {
    assert.match(url, /^\/api\/recently-played\?/);
    return {ok: true, json: async () => ({enabled: true, available: true, total: 120,
      offset: Number(new URL(url, "http://test").searchParams.get("offset")),
      tracks: [{id: "100", album_id: "1", title: "Recent <song>", artist: "Artist", album: "Album", track: 1, rating: 0},
        {id: "101", album_id: "1", title: "Older song", artist: "Artist", album: "Album", track: 2, rating: 0}]})};
  });
  p.run('state.connection.playback_session = "recent-session"; applyPlaybackSettings({record_plays: true})'); await settle();
  assert.equal(p.nodes.get("#show-recently-played").hidden, false);
  const html = p.nodes.get("#recently-played-list").innerHTML;
  assert.ok(html.indexOf("Recent &lt;song&gt;") < html.indexOf("Older song"));
  assert.match(html, /data-track-play="100"/);
  p.run('$("#recently-played-search").value = "wish"; showRecentlyPlayed(1)'); await settle();
  assert.equal(p.location.hash, "#/recently-played");
  assert.match(p.requests.at(-1).url, /q=wish&offset=50&limit=50/);
  assert.match(p.nodes.get("#recently-played-pagination").innerHTML, /Page 2 of 3/);
  p.run('playTracks(state.details.get("1"), "100")');
  await p.run('openFoundTrack("100", "1")');
  p.history.back(); await settle();
  assert.equal(p.location.hash, "#/recently-played");
  assert.equal(p.nodes.get("#recently-played-search").value, "wish");
  assert.equal(p.run("recentlyPlayed.page"), 1);
  const audioSource = p.nodes.get("#audio").src;
  await p.nodes.get("#recently-played-refresh").emit("click");
  assert.match(p.requests.at(-1).url, /&refresh=1$/);
  assert.equal(p.nodes.get("#audio").src, audioSource);
  assert.equal(p.nodes.get("#audio").paused, false);
  p.run('applyPlaybackSettings({record_plays: false})');
  assert.equal(p.nodes.get("#show-recently-played").hidden, true);
  assert.equal(p.run("recentlyPlayed.rows.length"), 0);
  assert.equal(p.location.hash, "#/artists");
  assert.equal(p.nodes.get("#audio").src, audioSource);
  assert.equal(p.nodes.get("#audio").paused, false);
});

test("Recently played distinguishes missing, empty and failed remote lists, and suppresses stale sessions", async () => {
  const p = livePage(); await settle();
  p.run('state.connection.playback_session = "recent-session"; applyPlaybackSettings({record_plays: true})');
  p.setFetch(async () => ({ok: true, json: async () => ({enabled: true, available: false, tracks: [], total: 0})}));
  await p.run('showRecentlyPlayed()');
  await settle();
  assert.match(p.nodes.get("#recently-played-list").innerHTML, /did not provide/);
  p.setFetch(async () => ({ok: true, json: async () => ({enabled: true, available: true, tracks: [], total: 0})}));
  await p.run('loadRecentlyPlayed()');
  assert.match(p.nodes.get("#recently-played-list").innerHTML, /No recently played tracks/);
  p.setFetch(async () => ({ok: false, status: 500, json: async () => ({error: "Remote unavailable"})}));
  await p.run('loadRecentlyPlayed()');
  assert.match(p.nodes.get("#recently-played-list").innerHTML, /Remote unavailable/);
  let finish;
  p.setFetch(() => new Promise(resolve => { finish = resolve; }));
  const loading = p.run('loadRecentlyPlayed()');
  p.run('state.connection.playback_session = "new-session"');
  finish({ok: true, json: async () => ({enabled: true, available: true, tracks: [{id: "999", title: "Wrong account"}], total: 1})});
  // A session change resets and rechecks the current page; disable before another fetch.
  p.run('applyPlaybackSettings({record_plays: false})');
  await loading;
  assert.equal(p.run("recentlyPlayed.rows.length"), 0);
  assert.doesNotMatch(p.nodes.get("#recently-played-list").innerHTML, /Wrong account/);
  const html = readFileSync(path.join(staticDir, "index.html"), "utf8");
  assert.match(html, /id="show-history"[^\n]*Change history/);
  assert.match(html, />Export changes ↓</);
});

test("cover clicks preserve title and keyboard navigation while a double-click opens a modal without requests or history", async () => {
  const p = page(); await settle();
  p.run('state.albums[0].artwork = "https://art.example/artwork/77-300"; render()');
  assert.doesNotMatch(p.nodes.get("#albums").innerHTML, /data-cover-preview|Double-click/);
  assert.match(p.run('cover(state.albums.find(a => a.id === "1"), false, true)'), /data-cover-preview/);
  const requests = p.requests.length, entries = p.history.length, route = p.location.hash;
  let actionCount = 0;
  p.run('coverTestActions = 0');
  p.run('coverClick({detail: 1}, () => coverTestActions++, {album: {artwork: "cover"}})');
  assert.equal(p.run('coverTestActions'), 0);
  p.flushTimers(400);
  assert.equal(p.run('coverTestActions'), 1);
  p.run('coverClick({detail: 0}, () => coverTestActions++, {album: {artwork: "cover"}})');
  assert.equal(p.run('coverTestActions'), 2, 'Keyboard activates immediately');
  p.run('coverClick({detail: 1}, () => coverTestActions++, null)');
  assert.equal(p.run('coverTestActions'), 3, 'Titles and placeholders activate immediately');
  p.run('coverClick({detail: 1}, () => coverTestActions++, {album: {artwork: "cover"}}); coverClick({detail: 2}, () => coverTestActions++, {album: {artwork: "cover"}})');
  const origin = p.nodes.get("#home");
  const coverNode = {dataset: {coverSrc: "https://art.example/artwork/77-300", coverName: "Cover <title>", coverArtist: "Artist & friends"}, closest: () => origin};
  await p.emitDocument('dblclick', {preventDefault() { actionCount++; },
    target: {closest: selector => selector === '#album-page [data-cover-preview]' ? coverNode : null}});
  p.flushTimers(400);
  assert.equal(p.run('coverTestActions'), 3, 'The double-click cancels the pending single action');
  assert.equal(actionCount, 1);
  assert.equal(p.run('coverLightbox.open'), true);
  assert.equal(p.nodes.get('#cover-lightbox').open, true);
  assert.equal(p.nodes.get('#cover-lightbox-title').textContent, 'Cover <title>');
  assert.equal(p.nodes.get('#cover-lightbox-image').src, 'https://art.example/artwork/77-1000');
  assert.equal(p.run('document.activeElement === $("#cover-lightbox-close")'), true);
  assert.equal(p.requests.length, requests, 'No library download or write');
  assert.equal(p.history.length, entries);
  assert.equal(p.location.hash, route);
  await p.nodes.get('#cover-lightbox-image').emit('load');
  assert.equal(p.nodes.get('#cover-lightbox-status').textContent, '');
  await p.nodes.get('#cover-lightbox-close').emit('click');
  assert.equal(p.run('coverLightbox.open'), false);
  assert.equal(p.run('document.activeElement === $("#home")'), true);
  assert.equal(p.nodes.get('#cover-lightbox-image').src, undefined);
});

test("player covers keep immediate actions without enlargement; the album viewer preserves audio", async () => {
  const p = livePage(); await settle();
  p.run('const coverAlbum = state.details.get("1"); coverAlbum.artwork = "https://art.example/artwork/9-300"; playTracks(coverAlbum, "100"); setNowPlaying(false)');
  const source = p.nodes.get('#audio').src, queue = p.json('player.queue'), route = p.location.hash;
  await p.nodes.get('#player-cover-button').emit('click', {detail: 1});
  assert.equal(p.nodes.get('#now-playing-panel').hidden, false, 'One click opens Now playing immediately');
  const origin = p.nodes.get('#player-cover-button');
  await p.emitDocument('dblclick', {preventDefault() {}, target: {closest: selector => selector === '#player-cover-button, .visual-player-cover' ? origin : null}});
  assert.equal(p.run('coverLightbox.open'), false);
  p.run('openCoverLightbox({album: player.queue[player.index].album})');
  await p.emitDocument('keydown', {key: 'Escape', preventDefault() { this.defaultPrevented = true; }});
  assert.equal(p.run('coverLightbox.open'), false);
  assert.equal(p.nodes.get('#audio').src, source);
  assert.equal(p.nodes.get('#audio').paused, false);
  p.run('openVisualPlayer(); openCoverLightbox({album: player.queue[player.index].album, focus: $("#visual-player-close")})');
  assert.equal(p.run('visualPlayer.open && coverLightbox.open'), true);
  await p.emitDocument('keydown', {key: 'Escape', preventDefault() { this.defaultPrevented = true; }});
  assert.equal(p.run('visualPlayer.open'), true);
  assert.equal(p.run('coverLightbox.open'), false);
  assert.equal(p.nodes.get('#audio').src, source);
  assert.deepEqual(p.json('player.queue'), queue);
  assert.equal(p.location.hash, route);
  p.run('openCoverLightbox({album: player.queue[player.index].album}); closeVisualPlayer()');
  assert.equal(p.run('coverLightbox.open'), false);
});

test("cover previews handle missing images, try the existing cover once and close on library replacement", async () => {
  const p = page(); await settle();
  p.run('openCoverLightbox({album: {name: "No image", artwork: ""}})');
  assert.equal(p.run('coverLightbox.open'), false);
  p.run('openCoverLightbox({album: {name: "Album", artwork: "https://art.example/artwork/9-300"}})');
  await p.nodes.get('#cover-lightbox-image').emit('error');
  assert.equal(p.nodes.get('#cover-lightbox-image').src, 'https://art.example/artwork/9-300');
  await p.nodes.get('#cover-lightbox-image').emit('error');
  assert.equal(p.nodes.get('#cover-lightbox-image').hidden, true);
  assert.match(p.nodes.get('#cover-lightbox-status').textContent, /could not be loaded/);
  p.run('useLocal(demoLibrary(), "demo")');
  assert.equal(p.run('coverLightbox.open'), false);
  assert.equal(p.nodes.get('#cover-lightbox-image').src, undefined);
  p.run('openCoverLightbox({album: {name: "External cover", artwork: "https://provider.example/image-300.jpg"}})');
  assert.equal(p.nodes.get('#cover-lightbox-image').src, 'https://provider.example/image-300.jpg');
  await p.nodes.get('#cover-lightbox-image').emit('error');
  assert.equal(p.nodes.get('#cover-lightbox-image').hidden, true);
  const dialog = p.nodes.get('#cover-lightbox');
  dialog.getBoundingClientRect = () => ({left: 100, right: 500, top: 100, bottom: 500});
  await dialog.emit('click', {target: dialog, clientX: 50, clientY: 50});
  assert.equal(p.run('coverLightbox.open'), false);
});

test("Play next keeps whole albums in FIFO order, consumes Up next and preserves the base queue", async () => {
  const p = livePage(); await settle();
  p.run('playTracks(state.details.get("1"), "100"); appendToQueue(state.details.get("2"), null, true); appendToQueue(state.details.get("3"), null, true)');
  const ordered = p.json('player.queue.map(t => t.id)');
  const first = p.json('queueTracks(state.details.get("1")).map(t => t.id)');
  const next = p.json('[...queueTracks(state.details.get("2")), ...queueTracks(state.details.get("3"))].map(t => t.id)');
  assert.deepEqual(ordered, [first[0], ...next, ...first.slice(1)]);
  assert.deepEqual(p.json('encodedLocalQueue().tracks'), first.map(Number));
  assert.deepEqual(p.json('encodedLocalQueue().play_next'), next.map(Number));
  p.run('step(1)');
  assert.equal(p.run('encodedLocalQueue().data.play_from'), 'play_next');
  assert.equal(p.run('encodedLocalQueue().data.play_index'), 1);
  p.run('step(1)');
  assert.equal(p.run('player.queue.some(t => t.id === ' + JSON.stringify(next[0]) + ' && t.upNext)'), false);
  p.run('stopPlayer(); playTracks(state.details.get("1"), "100"); player.repeat = "queue"; player.index = player.queue.length - 1');
  await p.nodes.get('#audio').emit('ended');
  assert.equal(p.run('player.index'), 0);
  p.run('player.repeat = "track"; player.index = 1');
  await p.nodes.get('#audio').emit('ended');
  assert.equal(p.run('player.index'), 1);
  p.run('player.repeat = "none"; player.index = player.queue.length - 1');
  await p.nodes.get('#audio').emit('ended');
  assert.equal(p.run('player.index'), first.length - 1);
});

test("Quality changes apply on the next song, label file and stream separately, and Original falls back once", async () => {
  const p = livePage(); await settle();
  p.run('state.connection.premium = true; state.details.get("1").tracks[0].format = "FLAC"; lookup.streamQuality = "320"; playTracks(state.details.get("1"), "100")');
  const audio = p.nodes.get('#audio');
  assert.match(audio.src, /quality=320/);
  assert.equal(p.nodes.get('#player-quality').textContent, 'File: FLAC · Stream: MP3 320 kbps');
  p.run('applyPlaybackSettings({record_plays: false, stream_quality: "orig"})');
  assert.match(audio.src, /quality=320/, 'Settings do not interrupt playback');
  p.run('playCurrent()');
  assert.match(audio.src, /quality=orig/);
  await audio.emit('error');
  assert.match(audio.src, /quality=128/);
  assert.match(p.nodes.get('#player-quality').textContent, /fallback/);
  await audio.emit('error');
  assert.equal(p.run('player.fallback'), true);
  p.run('state.connection.premium = false; lookup.streamQuality = "320"; playCurrent()');
  assert.match(audio.src, /quality=128/);
});

test("A queue controller cannot start audio, advance on ended or record a play", async () => {
  const p = livePage(); await settle();
  p.run('playTracks(state.details.get("1"), "100"); audio.pause(); state.connection.playback_session = "controller-test-session"; queueSync.active = true; queueSync.allowed = true; queueSync.view = {owner: queueSync.browser, own: true, state: {role: "controller"}}; applyPlaybackSettings({record_plays: true}); beginPlaybackWatch()');
  const ids = p.json('player.queue.map(t => t.id)'), index = p.run('player.index');
  p.run('playTracks(state.details.get("2"), "200")');
  assert.equal(p.nodes.get('#audio').paused, true);
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), ids);
  assert.equal(p.run('playReporting.watch'), null);
  await p.nodes.get('#audio').play();
  assert.equal(p.nodes.get('#audio').paused, true, 'Native audio controls cannot start a controller');
  await p.nodes.get('#audio').emit('ended');
  assert.equal(p.run('player.index'), index);
  assert.ok(p.requests.every(r => r.url !== '/api/play'));
});

test("Playlist review keeps order, escapes labels and sends nothing before the save button", async () => {
  const p = livePage(); await settle();
  p.setFetch(url => ({ok: true, json: async () => url.startsWith('/api/playlists') ? {playlists: []} : {}}));
  await p.run('openPlaylistSave(queueTracks(state.details.get("1")))');
  await p.run(`reviewPlaylist({elements: {destination: {value: "new"}, name: {value: "<New playlist>"}, description: {value: ""}}, querySelectorAll: () => playlistDraft.tracks.map(t => ({value: t.id, checked: true}))})`);
  assert.equal(p.run('playlistDraft.body.action'), 'create');
  assert.deepEqual(p.json('playlistDraft.body.tracks'), p.json('queueTracks(state.details.get("1")).map(t => Number(t.id))'));
  assert.match(p.nodes.get('#playlist-dialog-content').innerHTML, /&lt;New playlist&gt;/);
  assert.ok(p.requests.every(r => r.url !== '/api/playlist'));
  p.setFetch(() => { throw Error('Network interrupted'); });
  await p.run('savePlaylistDraft()');
  assert.equal(p.run('playlistDraft.body'), null, 'An ambiguous creation is never retried');
  await p.run('savePlaylistDraft()');
  assert.equal(p.requests.filter(r => r.url === '/api/playlist').length, 1);
});

test("description-only playlist review sends only changed text and preserves playback and revised input", async () => {
  const p=livePage(); await settle();
  p.run('playTracks(state.details.get("1")); state.connection.playback_session="text-session"; const textEdit={id:"81",name:"My list",description:"Before",before_token:"text-snapshot"};');
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})');
  await p.run('openPlaylistSave(queueTracks(state.details.get("1")), textEdit)');
  const review=`reviewPlaylist({elements:{name:{value:"My list"},description:{value:"After <safe>"}},querySelectorAll:()=>playlistDraft.tracks.map(t=>({value:t.id,checked:true}))})`;
  await p.run(review);
  assert.deepEqual(p.json('playlistDraft.body'), {action:'metadata',playlist:'81',before_token:'text-snapshot',before_name:'My list',session:'text-session',approved:true,fields:{description:'After <safe>'}});
  assert.match(p.nodes.get('#playlist-dialog-content').innerHTML,/Track selection and order stay unchanged/);
  assert.match(p.nodes.get('#playlist-dialog-content').innerHTML,/Before.*After &lt;safe&gt;/s);
  assert.doesNotMatch(p.nodes.get('#playlist-dialog-content').innerHTML,/Replace the playlist|playlist-review-tracks/);
  await p.click({'[data-playlist-revise]':{}});
  assert.match(p.nodes.get('#playlist-dialog-content').innerHTML,/After &lt;safe&gt;<\/textarea>/);
  await p.run(review);
  p.setFetch((url,options)=> {
    if(url==='/api/playlist') {
      assert.deepEqual(JSON.parse(options.body).fields,{description:'After <safe>'});
      assert.equal('tracks' in JSON.parse(options.body),false);
      return {ok:true,json:async()=>({job:'text-check'})};
    }
    assert.equal(url,'/api/jobs/text-check');
    return {ok:true,json:async()=>({state:'done',results:[{id:'81',status:'saved'}]})};
  });
  await p.run('savePlaylistDraft()');
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'),before);
});

test("playlist review avoids no-op writes and keeps explicit track removals separate from text edits", async () => {
  const p=livePage(); await settle();
  p.run('state.connection.playback_session="text-session"; const removalEdit={id:"81",name:"My list",description:"Before",before_token:"snapshot"};');
  await p.run('openPlaylistSave(queueTracks(state.details.get("1")), removalEdit)');
  await p.run(`reviewPlaylist({elements:{name:{value:"My list"},description:{value:"Before"}},querySelectorAll:()=>playlistDraft.tracks.map(t=>({value:t.id,checked:true}))})`);
  assert.equal(p.run('playlistDraft.body'),null);
  assert.match(p.nodes.get('#toast').textContent,/No playlist changes/);
  await p.run(`reviewPlaylist({elements:{name:{value:"My list"},description:{value:"After"}},querySelectorAll:()=>playlistDraft.tracks.map((t,i)=>({value:t.id,checked:i===0}))})`);
  assert.equal(p.run('playlistDraft.body.action'),'replace');
  assert.equal(p.run('playlistDraft.body.tracks.length'),1);
  assert.match(p.nodes.get('#playlist-dialog-content').innerHTML,/Replace the playlist with 1 track/);
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist').length,0);
});

test("album ratings show the requested stars immediately, then confirm and repaint without refresh", async () => {
  const p = livePage(); await settle();
  await p.run('openAlbum("1")');
  p.run('playTracks(state.details.get("1"), "100")');
  const source = p.nodes.get('#audio').src, route = p.location.hash;
  let accept, verify;
  p.setFetch(url => new Promise(resolve => { if (url === '/api/album-rating') accept = resolve; else { assert.equal(url, '/api/jobs/rating'); verify = resolve; } }));
  const savingRating = p.run('rateAlbum(["1"], 4, false)');
  assert.match(p.nodes.get('#album-page').innerHTML, /Saving rating/);
  assert.equal((p.run('albumRatingControls([state.details.get("1")])').match(/★/g) || []).length, 4);
  assert.equal(p.run('state.details.get("1").rating || 0'), 0, 'Pending display is not a confirmed cached rating');
  accept({ok: true, json: async () => ({job: 'rating'})}); await settle();
  assert.match(p.nodes.get('#album-page').innerHTML, /checking iBroadcast/);
  verify({ok: true, json: async () => ({state: 'done', results: [{id: 1, rating: 4, status: 'saved'}]})});
  await savingRating;
  assert.equal(p.run('state.details.get("1").rating'), 4);
  assert.equal(p.run('state.albums.find(a => a.id === "1").rating'), 4);
  assert.match(p.nodes.get('#album-page').innerHTML, /saved and confirmed/);
  assert.equal(p.nodes.get('#audio').src, source);
  assert.equal(p.location.hash, route);
});

test("refused or stale album ratings do not leave a successful-looking cached rating", async () => {
  const p = livePage(); await settle(); await p.run('openAlbum("1")');
  p.setFetch(() => { throw Error('Rating refused'); });
  await p.run('rateAlbum(["1"], 5, false)');
  assert.equal(p.run('state.details.get("1").rating || 0'), 0);
  assert.equal(p.run('collectionsView.rating.pending'), false);
  assert.match(p.nodes.get('#album-page').innerHTML, /Rating refused/);
  let verify;
  p.setFetch(url => url === '/api/album-rating' ? {ok: true, json: async () => ({job: 'old'})}
    : new Promise(resolve => { verify = resolve; }));
  const rating = p.run('rateAlbum(["1"], 5, false)'); await settle();
  p.run('state.details = new Map([...state.details].map(([id, a]) => [id, structuredClone(a)]))');
  verify({ok: true, json: async () => ({state: 'done', results: [{id: '1', rating: 5, status: 'saved'}]})});
  await rating;
  assert.equal(p.run('state.details.get("1").rating || 0'), 0);
  assert.equal(p.run('collectionsView.busy'), false);
});

test("Add to playlist in the track dropdown loads and appends only the chosen track after review", async () => {
  const p = livePage(); await settle(); p.run('playTracks(state.details.get("1"), "100")');
  const row = p.json('queueTracks(state.details.get("2"))[0]'), queue = p.json('player.queue'), source = p.nodes.get('#audio').src;
  const destination = {id: '81', name: 'Singles', tracks: [100], before: [100], total: 1};
  p.setFetch((url, options) => {
    if (url === '/api/queue-tracks') { assert.deepEqual(JSON.parse(options.body).tracks, [Number(row.id)]); return {ok: true, json: async () => ({tracks: [row]})}; }
    if (url.startsWith('/api/playlists?id=')) return {ok: true, json: async () => destination};
    if (url === '/api/playlists') return {ok: true, json: async () => ({playlists: [destination]})};
    if (url === '/api/playlist') return {ok: true, json: async () => ({job: 'append'})};
    assert.equal(url, '/api/jobs/append'); return {ok: true, json: async () => ({state: 'done', results: [{id: '81', status: 'saved'}]})};
  });
  p.run(`$("#test-playlist-trigger").dataset = {queueAlbum: "2", queueTrack: ${JSON.stringify(row.id)}}`);
  await p.click({'[data-queue-album]': p.nodes.get('#test-playlist-trigger')});
  assert.equal(p.nodes.get('#queue-action-playlist').hidden, false);
  await p.nodes.get('#queue-action-playlist').emit('click');
  assert.equal(p.nodes.get('#playlist-dialog').open, true);
  assert.deepEqual(p.json('playlistDraft.tracks.map(t => t.id)'), [row.id]);
  await p.run(`reviewPlaylist({elements: {destination: {value: "81"}, name: {value: ""}, description: {value: ""}}, querySelectorAll: () => playlistDraft.tracks.map(t => ({value: t.id, checked: true}))})`);
  assert.equal(p.requests.filter(r => r.url === '/api/playlist').length, 0);
  await p.run('savePlaylistDraft()');
  const body = JSON.parse(p.requests.find(r => r.url === '/api/playlist').options.body);
  assert.equal(body.action, 'append'); assert.deepEqual(body.tracks, [Number(row.id)]);
  assert.deepEqual(body.before, [100]);
  assert.deepEqual(p.json('player.queue'), queue); assert.equal(p.nodes.get('#audio').src, source);
});

test("playlist deletion is reviewed, cancellation sends nothing, and deletion leaves playback intact", async () => {
  const p = livePage(); await settle(); p.run('playTracks(state.details.get("1"), "100")');
  const queue = p.json('player.queue'), source = p.nodes.get('#audio').src;
  p.setFetch(url => ({ok: true, json: async () => url.startsWith('/api/playlists?id=') ? {id: '81', name: '<Old list>', before: [100], tracks: [100], total: 1}
    : url === '/api/playlist' ? {job: 'delete'} : {state: 'done', results: [{id: '81', status: 'saved'}]}}));
  await p.run('openPlaylistDelete("81")');
  assert.match(p.nodes.get('#playlist-dialog-content').innerHTML, /&lt;Old list&gt;/);
  assert.match(p.nodes.get('#playlist-dialog-content').innerHTML, /tracks stay in your music library/);
  assert.equal(p.requests.filter(r => r.url === '/api/playlist').length, 0);
  p.nodes.get('#playlist-dialog').close(); await p.run('savePlaylistDraft()');
  assert.equal(p.requests.filter(r => r.url === '/api/playlist').length, 0);
  await p.run('openPlaylistDelete("81");'); await p.run('savePlaylistDraft()');
  const body = JSON.parse(p.requests.find(r => r.url === '/api/playlist').options.body);
  assert.equal(body.action, 'delete'); assert.equal(body.confirm_delete, true);
  assert.equal(body.playlist, '81'); assert.deepEqual(body.before, [100]);
  assert.equal(p.nodes.get('#playlist-dialog').open, false);
  assert.deepEqual(p.json('player.queue'), queue); assert.equal(p.nodes.get('#audio').src, source);
});

test("Restoring a native queue stays paused and inserts Up next after the current base track", async () => {
  const p = livePage(); await settle();
  const rows = p.json('[...state.details.values()].flatMap(a => queueTracks(a))');
  p.setFetch((url, options) => {
    assert.equal(url, '/api/queue-tracks');
    const ids = JSON.parse(options.body).tracks;
    return {ok: true, json: async () => ({tracks: ids.map(id => rows.find(t => t.id === String(id)))})};
  });
  p.run(`state.connection.playback_session = "test-session"; queueSync.active = true; queueSync.allowed = false;
    queueSync.view = {owner:queueSync.browser, own:true, state:{role:"player", tracks:[100,101,102], play_next:[200], current_song:100,
    pause:true, start_position:7, start_time:Date.now()/1000, volume:0.5, data:{play_index:0,play_from:"tracks",repeat_mode:"queue"}}}`);
  await p.run('restoreQueue(queueSync.view)');
  assert.deepEqual(p.json('player.queue.map(t => t.id)'), ['100', '200', '101', '102']);
  assert.equal(p.run('player.index'), 0);
  assert.equal(p.nodes.get('#audio').paused, true, 'Restoration does not briefly play audio');
  await p.nodes.get('#audio').emit('loadedmetadata');
  assert.equal(p.nodes.get('#audio').currentTime, 7);
  assert.deepEqual(p.json('encodedLocalQueue().tracks'), [100, 101, 102]);
  assert.deepEqual(p.json('encodedLocalQueue().play_next'), [200]);
  assert.equal(p.run('player.repeat'), 'queue');
});

test("Finishing Up next at the end consumes it, retains the base queue and appending starts at the first new track", async () => {
  const p = livePage(); await settle();
  p.run('playTracks(state.details.get("1"), state.details.get("1").tracks.at(-1).id); appendToQueue(state.details.get("2"), null, true); while (player.index < player.queue.length - 1) step(1); player.repeat = "none"');
  await p.nodes.get('#audio').emit('ended');
  assert.equal(p.run('player.queue.some(t => t.upNext)'), false);
  assert.deepEqual(p.json('encodedLocalQueue().tracks'), p.json('state.details.get("1").tracks.map(t => Number(t.id))'));
  assert.equal(p.run('encodedLocalQueue().current_song'), 0);
  p.run('appendToQueue(state.details.get("3"))');
  assert.equal(p.run('player.queue[player.index].id'), p.run('String(state.details.get("3").tracks[0].id)'));
});

test("album breadcrumbs remember the actual tag source, filters, ordering and scroll", async () => {
  const p = page(); await settle();
  p.run('for (const album of state.details.values()) for (const track of album.tracks) track.tags=[{id:"10",name:"<Emusic>"}]');
  p.run('showBrowse("tags")'); await settle();
  p.run('showBrowse("tags","10",{label:"<Emusic>",sort:"name-desc"})'); await settle();
  p.run('window.scrollY=412; syncHistory()');
  const source = p.location.hash, random = p.json('browseView.randomIds');
  await p.run('openAlbum("1")');
  assert.match(p.nodes.get('#breadcrumb').innerHTML, /Tags.*&lt;Emusic&gt;.*Wish You Were Here/);
  assert.doesNotMatch(p.nodes.get('#album-page').innerHTML, /YOUR ALBUM|data-album-back/);
  assert.equal(p.history.state.albumOrigin.at(-1).saved.scrollY,412);
  await p.run('openAlbum("3")');
  assert.match(p.nodes.get('#breadcrumb').innerHTML, /Tags.*&lt;Emusic&gt;.*Hounds of Love/);
  p.nodes.get('#editor').showModal();
  await p.click({'[data-album-crumb]':{dataset:{albumCrumb:'1'}}});
  assert.equal(p.location.hash,'#/album/3','A draft stays open over its current page');
  p.nodes.get('#editor').close();
  await p.click({'[data-album-crumb]':{dataset:{albumCrumb:'1'}}}); await settle();
  p.flushTimers(0);
  assert.equal(p.location.hash,source);
  assert.equal(p.run('browseView.sort'),'name-desc');
  assert.deepEqual(p.json('browseView.randomIds'),random);
  assert.equal(p.run('window.scrollY'),412);
  p.history.forward(); await settle(); p.flushTimers(0);
  assert.equal(p.location.hash,'#/album/1');
  assert.match(p.nodes.get('#breadcrumb').innerHTML, /Tags.*&lt;Emusic&gt;/);
  p.run('state.details = new Map(state.details); renderAlbumView()');
  assert.doesNotMatch(p.nodes.get('#breadcrumb').innerHTML, /Emusic/,'A replaced library cannot reuse the old origin');
});

test("direct album breadcrumbs have a working Albums fallback and Workspace returns to artists", async () => {
  const p=page({hash:'#/album/3'}); await settle();
  assert.match(p.nodes.get('#breadcrumb').innerHTML,/Albums.*Hounds of Love/);
  await p.click({'[data-album-crumb]':{dataset:{albumCrumb:'0'}}});
  assert.equal(p.location.hash,'#/albums');
  await p.run('openAlbum("3")');
  await p.click({'[data-breadcrumb-root]':{}});
  assert.equal(p.location.hash,'#/artists');
});

test("breadcrumbs restore a decade's sampled order and reject a stale branch", async () => {
  const p=page(); await settle();
  p.run('showBrowse("decades","1980",{label:"1980s"})'); await settle();
  p.run('browseView.randomIds = browseAlbums().map(a=>String(a.id)).reverse(); renderBrowse(); window.scrollY=250');
  const sample=p.json('browseView.randomIds');
  await p.run('openAlbum("3")');
  await p.click({'[data-album-crumb]':{dataset:{albumCrumb:'1'}}}); await settle(); p.flushTimers(0);
  assert.equal(p.location.hash,'#/decades/1980');
  assert.deepEqual(p.json('browseView.randomIds'),sample);
  assert.equal(p.run('window.scrollY'),250);
  // A new branch drops remembered forward entries rather than jumping to an unrelated page.
  p.history.back(); await settle(); p.flushTimers(0);
  p.run('showScreen("albums"); render()');
  await p.run('openAlbum("1")');
  assert.match(p.nodes.get('#breadcrumb').innerHTML,/Albums.*Wish You Were Here/);
  assert.doesNotMatch(p.nodes.get('#breadcrumb').innerHTML,/1980s/);
});

test("More album actions only starts an empty reviewed trash selection after an explicit choice", async () => {
  const p=livePage(); await settle(); await p.run('openAlbum("1")');
  const trigger=p.run('document.querySelector("[data-album-more]")'); trigger.disabled=false;
  const length=p.history.length, count=p.requests.length;
  p.run('playTracks(state.details.get("1"))');
  const audio=p.nodes.get('#audio'), src=audio.src;
  await p.click({'[data-album-more]':trigger});
  assert.equal(p.nodes.get('#album-action-menu').hidden,false);
  assert.equal(trigger.getAttribute('aria-expanded'),'true');
  assert.equal(p.run('albumView.trash'),null);
  assert.equal(p.requests.length,count);
  await p.nodes.get('#album-action-menu').emit('keydown',{key:'Escape',preventDefault(){}});
  assert.equal(p.nodes.get('#album-action-menu').hidden,true);
  assert.equal(p.run('document.activeElement')===trigger,true);
  await p.click({'[data-album-more]':trigger}); await p.click({});
  assert.equal(p.nodes.get('#album-action-menu').hidden,true);
  await p.click({'[data-album-more]':trigger});
  await p.nodes.get('#album-action-trash').emit('click');
  assert.deepEqual(p.json('[...albumView.trash]'),[]);
  assert.match(p.nodes.get('#album-page').innerHTML,/0 of .* tracks selected/);
  assert.equal(p.nodes.get('#trash-review').open,undefined);
  assert.equal(p.history.length,length);
  assert.equal(audio.src,src); assert.equal(audio.paused,false);
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
});

test("More album actions rejects stale albums and library replacement", async () => {
  const p=livePage(); await settle(); await p.run('openAlbum("1")');
  const trigger=p.run('document.querySelector("[data-album-more]")'); trigger.disabled=false;
  p.run('openAlbumActions(document.querySelector("[data-album-more]")); state.details=new Map(state.details)');
  await p.nodes.get('#album-action-trash').emit('click');
  assert.equal(p.run('albumView.trash'),null);
  p.run('openAlbumActions(document.querySelector("[data-album-more]")); albumView.id="3"');
  await p.nodes.get('#album-action-trash').emit('click');
  assert.equal(p.run('albumView.trash'),null);
  p.run('albumView.id="1"; openAlbumActions(document.querySelector("[data-album-more]")); showScreen("albums")');
  assert.equal(p.nodes.get('#album-action-menu').hidden,true);
});

test("album rating choices stay neutral when empty and retain Clear for mixed disc ratings", async () => {
  const p=livePage(); await settle();
  assert.doesNotMatch(p.run('albumRatingControls([{id:"1",rating:0}])'),/is-selected|>Clear</);
  const rated=p.run('albumRatingControls([{id:"1",rating:3}])');
  assert.equal((rated.match(/is-selected/g)||[]).length,3);
  assert.match(rated,/>Clear</);
  const mixed=p.run('albumRatingControls([{id:"1",rating:0},{id:"2",rating:5}])');
  assert.match(mixed,/>Clear<.*Different disc ratings/);
  assert.doesNotMatch(mixed,/is-selected/);
  assert.match(p.run('albumRatingControls([{id:"1",rating:5}])'),/data-heart[^>]*aria-pressed="false"/);
});

test("the album release year opens the existing year browse without changing playback", async () => {
  const p = livePage(); await settle();
  p.run('state.details.get("3").year=1955; state.albums.find(a=>a.id==="3").year=1955');
  await p.run('openAlbum("3")');
  const year = p.run('albumYear(albumDiscs())');
  assert.match(p.nodes.get('#album-page').innerHTML, new RegExp(`class="album-year-link" data-browse-kind="years" data-browse-key="${year}"`));
  p.run('playTracks(state.details.get("3"))');
  const audio = p.nodes.get('#audio'), src = audio.src, queue = p.json('player.queue');
  const before = p.requests.length;
  p.setFetch(url => {
    assert.match(url, new RegExp(`/api/browse\\?.*kind=years.*key=${year}`));
    return {ok:true,json:async()=>({group:{key:String(year),label:String(year)},album_ids:['3']})};
  });
  await p.click({'[data-browse-kind]':{dataset:{browseKind:'years',browseKey:String(year),browseLabel:String(year)}}});
  assert.equal(p.location.hash,`#/years/${year}`);
  assert.equal(p.run('browseView.label'),String(year));
  assert.equal(p.run('browseAlbums()[0].id'),'3');
  assert.equal(audio.src,src); assert.equal(audio.paused,false);
  assert.deepEqual(p.json('player.queue'),queue);
  assert.equal(p.requests.slice(before).filter(r=>r.options?.method==='POST').length,0);
  p.history.back(); await settle();
  assert.equal(p.location.hash,'#/album/3');
  p.run('state.details.get("3").year=0; renderAlbumView()');
  assert.match(p.nodes.get('#album-page').innerHTML,/Year unknown/);
  assert.doesNotMatch(p.nodes.get('#album-page').innerHTML,/album-year-link/);
});

test("album hearts save locally without changing stars, playback or history", async () => {
  const p = livePage(); await settle(); await p.run('openAlbum("1")');
  p.run('state.details.get("1").rating=3; state.albums.find(a=>a.id==="1").rating=3; playTracks(state.details.get("1"),"100")');
  const source = p.nodes.get('#audio').src, queue = p.json('player.queue'), route = p.location.hash;
  const writes = [];
  p.setFetch((url, options) => {
    assert.equal(url, '/api/album-favourite');
    const body = JSON.parse(options.body); writes.push(body);
    return {ok: true, json: async () => ({results: body.albums.map(id => ({id, favourite: body.favourite}))})};
  });
  await p.run('toggleAlbumFavourite(["1"])');
  assert.equal(p.run('state.albumFavourites.has("1")'), true);
  assert.equal(p.run('state.details.get("1").rating'), 3);
  assert.equal((p.run('albumRatingControls([state.details.get("1")])').match(/★/g) || []).length, 3);
  await p.run('showCollections("album-favourites")'); await settle();
  assert.match(p.nodes.get('#collections-page').innerHTML, /Saved on this computer/);
  assert.match(p.nodes.get('#collections-page').innerHTML, /data-album="1"/);
  await p.run('toggleAlbumFavourite(["1"])');
  assert.equal(p.run('state.albumFavourites.has("1")'), false);
  assert.equal(p.run('state.details.get("1").rating'), 3);
  assert.deepEqual(writes.map(b => [b.before, b.favourite]), [[[false], true], [[true], false]]);
  assert.equal(p.nodes.get('#audio').src, source);
  assert.deepEqual(p.json('player.queue'), queue);
  assert.equal(p.run('state.history.length'), 0);
  assert.notEqual(p.location.hash, route, 'Only explicit navigation changes the route');
});

test("rating an album five stars or clearing its stars does not toggle its local heart", async () => {
  const p = livePage(); await settle(); await p.run('openAlbum("1")');
  let value;
  p.setFetch((url, options) => {
    if (url === '/api/album-rating') { value = JSON.parse(options.body).rating; return {ok: true, json: async () => ({job: 'stars'})}; }
    assert.equal(url, '/api/jobs/stars');
    return {ok: true, json: async () => ({state: 'done', results: [{id: '1', rating: value, status: 'saved'}]})};
  });
  await p.run('rateAlbum(["1"],5)');
  assert.equal(p.run('state.albumFavourites.has("1")'), false);
  assert.match(p.run('albumRatingControls([state.details.get("1")])'), /data-heart[^>]*aria-pressed="false"/);
  p.run('state.albumFavourites.add("1")');
  await p.run('rateAlbum(["1"],0)');
  assert.equal(p.run('state.albumFavourites.has("1")'), true);
  assert.equal(p.run('state.details.get("1").rating'), 0);
  assert.match(p.run('albumRatingControls([state.details.get("1")])'), /data-heart[^>]*aria-pressed="true"/);
});

test("album favourite failures and late responses cannot change another library", async () => {
  const p = livePage(); await settle(); await p.run('openAlbum("1")');
  p.setFetch(() => { throw Error('Local disk unavailable'); });
  await p.run('toggleAlbumFavourite(["1"])');
  assert.equal(p.run('state.albumFavourites.size'), 0);
  assert.match(p.nodes.get('#album-page').innerHTML, /Local disk unavailable/);
  let finish;
  p.setFetch(() => new Promise(resolve => { finish = resolve; }));
  const write = p.run('toggleAlbumFavourite(["1"])'); await settle();
  assert.equal(p.run('state.albumFavourites.size'), 0, 'Pending hearts are not confirmed local data');
  assert.match(p.nodes.get('#album-page').innerHTML, /data-heart[^>]*aria-pressed="true"/);
  p.run('useLocal(demoLibrary(),"demo")');
  finish({ok: true, json: async () => ({results: [{id: '1', favourite: true}]})});
  await write;
  assert.equal(p.run('state.albumFavourites.size'), 0);
  assert.equal(p.run('collectionsView.busy'), false);
});

test("local album favourites restore with the library and storage errors leave stars usable", async () => {
  const p = livePage(); await settle();
  const albums = p.json('state.albums');
  p.setFetch(url => {
    assert.equal(url, '/api/library');
    return {ok: true, json: async () => ({albums, artists: [], album_favourites: {albums: ['1']}})};
  });
  await p.run('loadLive()');
  assert.equal(p.run('state.albumFavourites.has("1")'), true);
  p.setFetch(() => ({ok: true, json: async () => ({albums, artists: [], album_favourites: {albums: null, error: 'Local favourites unavailable'}})}));
  await p.run('loadLive()');
  const controls = p.run('albumRatingControls([{id:"1",rating:4}])');
  assert.match(controls, /data-heart[^>]*disabled/);
  assert.doesNotMatch(controls, /data-album-rating="1"[^>]*disabled/);
  assert.match(controls, /Local favourites unavailable/);
  assert.equal(p.run('state.albumFavourites.size'), 0);
});

test("album rows omit their album artist, retain distinct credits and keep plain tracks to one line", async () => {
  const p = livePage(); await settle();
  assert.equal(p.run('albumTrackMetadata({artist:"Yma Sumac",artist_id:41},{artist:"Yma Sumac",artist_id:41,format:"FLAC"},{main:"FLAC"})'), '');
  const credits = p.run(`albumTrackMetadata({artist:"Yma Sumac",artist_id:41},
    {artist:"Yma Sumac",performers:[{id:"41",name:"Yma Sumac"},{id:"62",name:"Billy May"},{id:"63",name:"Moises Vivanco"},{id:"99",name:"  YMA  SUMAC "},{id:"62",name:"Billy May"}],composers:["Composer <name>"],format:"FLAC"}, {main:"FLAC"})`);
  assert.doesNotMatch(credits, /Sumac|SUMAC/);
  assert.equal((credits.match(/>Billy May<\/button>/g)||[]).length,1);
  assert.match(credits,/data-performer-id="62"/);
  assert.match(credits,/data-performer-id="63"/);
  assert.match(credits,/Composer: Composer &lt;name&gt;/);
  const compilation = p.run('albumTrackMetadata({artist:"Various Artists",artist_id:0},{artist:"Guest Artist",artist_id:42},{main:""})');
  assert.match(compilation,/data-performer-id="42"[^>]*>Guest Artist/);
  const count = p.requests.length;
  await p.run('openAlbum("1")');
  const row = p.nodes.get('#album-page').innerHTML.match(/<tr data-row="100">([\s\S]*?)<\/tr>/)[1];
  assert.match(row,/<td><strong>Shine On You Crazy Diamond \(Parts I–V\)<\/strong><span data-lyrics-label="100" hidden><\/span><\/td>/);
  assert.doesNotMatch(row,/album-track-meta|>Pink Floyd<|class="track-tags"/);
  assert.match(row,/data-track-tags="100"/,'Untagged tracks retain tag management in their actions');
  assert.ok(p.requests.slice(count).every(r=>r.url.startsWith('/api/album-guide/album?')||r.url.startsWith('/api/lyrics/cache?')));
});

test("album format summaries distinguish a common format, ties and missing file metadata", async () => {
  const p = livePage(); await settle();
  assert.deepEqual(p.json('albumTrackFormats([{format:"FLAC"},{format:"FLAC"}])'),{main:'FLAC',label:'FLAC'});
  assert.deepEqual(p.json('albumTrackFormats([{format:"FLAC"},{format:"MP3"},{format:"FLAC"}])'),{main:'FLAC',label:'FLAC · mixed formats'});
  assert.deepEqual(p.json('albumTrackFormats([{format:"MP3"},{format:"FLAC"}])'),{main:'',label:'FLAC / MP3'});
  assert.deepEqual(p.json('albumTrackFormats([{format:"FLAC"},{}])'),{main:'FLAC',label:'FLAC (known files)'});
  assert.deepEqual(p.json('albumTrackFormats([{},{}])'),{main:'',label:''});
  p.run('state.details.get("1").tracks.forEach((t,i)=>{t.format=i===2?"MP3":"FLAC";t.length=60})');
  const before = p.requests.length;
  await p.run('openAlbum("1")');
  const html=p.nodes.get('#album-page').innerHTML;
  assert.match(html,/track-list-summary">5 tracks · 5:00 · FLAC · mixed formats/);
  assert.equal((html.match(/track-format-exception/g)||[]).length,1);
  assert.match(html,/title="File format: MP3 · album mainly FLAC">MP3/);
  assert.doesNotMatch(html,/class="track-format"/,'Repeated file labels are absent from ordinary time cells');
  assert.ok(p.requests.slice(before).every(r=>r.url.startsWith('/api/album-guide/album?')||r.url.startsWith('/api/lyrics/cache?')));
});

test("track tags and unusual formats add metadata without a repeated album artist or an empty row", async () => {
  const p=livePage(); await settle();
  const html=p.run('albumTrackMetadata({artist:"A"},{id:"1",artist:"A",tags:[{id:"9",name:"Listen <later>"}],format:"MP3"},{main:"FLAC"})');
  assert.match(html,/data-browse-kind="tags" data-browse-key="9"/);
  assert.match(html,/Listen &lt;later&gt;/);
  assert.match(html,/track-format-exception/);
  assert.doesNotMatch(html,/>A<|Tags…|data-track-tags/);
  assert.match(p.run('trackTagControls({id:"1"},{id:"2",title:"Title <unsafe>"})'),/aria-label="Manage tags for Title &lt;unsafe&gt;"/);
  assert.equal(p.run('albumTrackMetadata({artist:"A"},{artist:"A",tags:[],format:"FLAC"},{main:"FLAC"})'),'');
});

test("compact rows keep cleanup formats, upload advice and adjustable track selection", async () => {
  const p=livePage(); await settle();
  p.run('state.details.get("1").tracks.forEach(t=>{t.format="FLAC";t.uploaded_on="2026-10-01";t.uploaded_at="2026-10-01T12:00:00"})');
  await p.run('openAlbum("1")'); p.run('startAlbumTrash()');
  const html=p.nodes.get('#album-page').innerHTML;
  assert.match(html,/album-tracklist trash-mode/);
  assert.equal((html.match(/class="track-format" title="File format">FLAC/g)||[]).length,5);
  assert.match(html,/Uploaded 2026-10-01/);
  assert.match(html,/data-trash-track="100"/);
  assert.match(html,/track-row-actions/);
  assert.equal(p.run('albumView.trash.size'),0);
});

test("artist hearts save locally for the complete native group without stars, history or audio changes", async () => {
  const p = livePage(); await settle();
  p.run('state.connection.playback_session="artist-session"; state.albums[1].artist_id=42; setArtist("Pink Floyd"); playTracks(state.details.get("1"))');
  const ratings = p.json('state.albums.map(a=>a.rating)'), history = p.history.length, src = p.nodes.get('#audio').src;
  assert.match(p.nodes.get('#page-title').innerHTML, /data-artist-favourite="Pink Floyd"/);
  let finish;
  p.setFetch((url, options) => {
    assert.equal(url, '/api/artist-favourite');
    assert.deepEqual(JSON.parse(options.body), {artists: ['42'], name: 'Pink Floyd', session: 'artist-session', before: false, favourite: true});
    return new Promise(resolve => { finish = resolve; });
  });
  const task = p.run('toggleArtistFavourite("Pink Floyd")'); await settle();
  assert.match(p.nodes.get('#page-title').innerHTML, /aria-pressed="true" aria-busy="true"/);
  assert.deepEqual(p.json('[...state.artistFavourites]'), [], 'Pending choices are not confirmed favourites');
  finish({ok: true, json: async () => ({results: [{id: '42', favourite: true}]})}); await task;
  assert.deepEqual(p.json('[...state.artistFavourites]'), ['42']);
  assert.deepEqual(p.json('state.albums.map(a=>a.rating)'), ratings);
  assert.deepEqual(p.json('[...state.albumFavourites]'), []);
  assert.equal(p.run('state.history.length'), 0);
  assert.equal(p.history.length, history);
  assert.equal(p.nodes.get('#audio').src, src); assert.equal(p.nodes.get('#audio').paused, false);
  p.run('showArtistBrowse(); $("#artists-filter").value="favourites"; renderArtistBrowse()');
  assert.equal(p.nodes.get('#artists-results').textContent, '1 album artist');
  assert.match(p.nodes.get('#artists-grid').innerHTML, /Favourite artist/);
  assert.doesNotMatch(p.nodes.get('#artists-grid').innerHTML, /data-browse-artist="Kate Bush"/);
  assert.equal(p.requests.filter(r=>r.url.includes('artist-biography')).length, 0);
});

test("artist favourites preserve filters, paging and playback on Back and restore from the local server", async () => {
  const p = livePage(); await settle();
  const albums = p.json('state.albums');
  p.setFetch(url=>({ok:true,json:async()=>url.startsWith('/api/library') ? {albums, artists: [], artist_favourites:{artists:['42']}} : {}}));
  await p.run('loadLive()');
  assert.deepEqual(p.json('[...state.artistFavourites]'), ['42']);
  p.run('state.albums=Array.from({length:60},(_,i)=>({...state.albums[0],id:String(i),artist_id:i+1,artist:"Artist "+String(i).padStart(2,"0")})); state.artistFavourites=new Set(state.albums.map(a=>String(a.artist_id))); showArtistBrowse(); $("#artists-filter").value="favourites"; artistBrowse.page=1; renderArtistBrowse()');
  const requests = p.requests.length;
  await p.click({'[data-browse-artist]': {dataset:{browseArtist:'Artist 24'}}});
  await p.nodes.get('#artist-back').emit('click');
  assert.equal(p.nodes.get('#artists-filter').value, 'favourites');
  assert.equal(p.run('artistBrowse.page'), 1);
  assert.match(p.nodes.get('#artists-grid').innerHTML, /Artist 24/);
  assert.equal(p.requests.length, requests, 'Filtering and navigation use summaries, not track details');
});

test("artist favourite failures and late replies cannot change another library", async () => {
  const p=livePage(); await settle();
  p.run('setArtist("Pink Floyd")');
  let finish;
  p.setFetch(()=>new Promise(resolve=>{finish=resolve;}));
  const task=p.run('toggleArtistFavourite("Pink Floyd")'); await settle();
  p.run('useLocal(demoLibrary(),"demo")');
  finish({ok:true,json:async()=>({results:[{id:'42',favourite:true}]})}); await task;
  assert.deepEqual(p.json('[...state.artistFavourites]'), []);
  p.run('state.mode="live"; state.albums[0].artist_id=42; setArtist("Pink Floyd")');
  p.setFetch(()=>({ok:false,status:409,json:async()=>({error:'Favourite changed. Reload the library.'})}));
  await p.run('toggleArtistFavourite("Pink Floyd")');
  assert.deepEqual(p.json('[...state.artistFavourites]'), []);
  assert.match(p.nodes.get('#artist-favourite-status').textContent,/Reload the library/);
  p.run('state.artistFavouriteError="Could not read artist-favourites.json"; renderArtistProfile()');
  assert.match(p.nodes.get('#page-title').innerHTML,/disabled/);
});

test("artist biographies are opt-in, lazy and cached, and provider text is escaped", async () => {
  const p=livePage(); await settle();
  p.run('state.connection.playback_session="bio-session"; setArtist("Pink Floyd"); playTracks(state.details.get("1"))');
  assert.equal(p.nodes.get('#artist-biography').hidden,true);
  assert.equal(p.requests.filter(r=>r.url==='/api/artist-biography').length,0);
  const src=p.nodes.get('#audio').src, history=p.history.length;
  let reads=0, lookups=0, finish;
  p.setFetch((url,options)=>{
    assert.equal(url,'/api/artist-biography'); const body=JSON.parse(options.body);
    assert.equal(body.name,'Pink Floyd');
    if(!body.lookup){reads++;return {ok:true,json:async()=>({enabled:true,status:'not_cached',needs_lookup:true})};}
    lookups++; return new Promise(resolve=>{finish=resolve;});
  });
  p.run('applyArtistSettings({artist_biographies:true})'); await settle();
  assert.equal(reads,1); assert.equal(lookups,1);
  assert.match(p.nodes.get('#artist-biography').innerHTML,/Loading artist biography/);
  finish({ok:true,json:async()=>({enabled:true,status:'ready',biography:'A <script>bad()<\/script> & B.\n\nSecond paragraph.',url:'https://www.theaudiodb.com/artist/123',needs_lookup:false})}); await settle();
  const html=p.nodes.get('#artist-biography').innerHTML;
  assert.match(html,/About this artist/); assert.match(html,/&lt;script&gt;bad\(\)&lt;\/script&gt; &amp; B/);
  assert.doesNotMatch(html,/<script>/); assert.match(html,/Second paragraph/); assert.match(html,/TheAudioDB ↗/);
  p.run('showArtistBrowse(); setArtist("Pink Floyd"); render()'); await settle();
  assert.equal(reads,1); assert.equal(lookups,1);
  assert.equal(p.nodes.get('#audio').src,src); assert.equal(p.nodes.get('#audio').paused,false);
  assert.equal(p.run('state.history.length'),0);
  assert.ok(p.history.length>=history,'Only normal artist navigation adds history');
});

test("stored biography displays immediately and remains available when its refresh fails", async () => {
  const p=livePage(); await settle(); p.run('setArtist("Pink Floyd")');
  let finish;
  p.setFetch((url,options)=>{
    const body=JSON.parse(options.body);
    return body.lookup ? new Promise(resolve=>{finish=resolve;})
      : {ok:true,json:async()=>({enabled:true,status:'ready',biography:'Stored biography.',url:'https://www.theaudiodb.com/artist/123',needs_lookup:true})};
  });
  p.run('applyArtistSettings({artist_biographies:true})'); await settle();
  assert.match(p.nodes.get('#artist-biography').innerHTML,/Stored biography/);
  finish({ok:false,status:400,json:async()=>({error:'TheAudioDB is busy. Try later.'})}); await settle();
  assert.match(p.nodes.get('#artist-biography').innerHTML,/Stored biography/);
  assert.match(p.nodes.get('#artist-biography').innerHTML,/Try again/);
  assert.match(p.nodes.get('#artist-biography').innerHTML,/TheAudioDB is busy/);
});

test("biography reads and lookups cannot repaint after navigation, disable or library replacement", async () => {
  for(const change of ['navigate','disable','replace']){
    const p=livePage(); await settle(); p.run('setArtist("Pink Floyd")'); let finish;
    p.setFetch(()=>new Promise(resolve=>{finish=resolve;}));
    p.run('applyArtistSettings({artist_biographies:true})'); await settle();
    const first = finish;
    if(change==='navigate')p.run('setArtist("Kate Bush")');
    else if(change==='disable')p.run('applyArtistSettings({artist_biographies:false})');
    else p.run('useLocal(demoLibrary(),"demo"); render()');
    first({ok:true,json:async()=>({enabled:true,status:'ready',biography:'Wrong artist text.',needs_lookup:true})}); await settle();
    assert.doesNotMatch(p.nodes.get('#artist-biography').innerHTML,/Wrong artist text/);
    assert.equal(p.requests.filter(r=>r.url==='/api/artist-biography'&&JSON.parse(r.options.body).lookup).length,0);
  }
});

test("Settings enables biographies only on saving and missing biographies stay compact", async () => {
  const p=livePage(); await settle();
  p.run('lookup.sources=[{name:"theaudiodb",label:"TheAudioDB",enabled:true}]; openSettings()');
  assert.match(p.nodes.get('#settings-content').innerHTML,/name="artist_biographies" > Show artist biographies/);
  assert.equal(p.requests.filter(r=>r.url==='/api/artist-biography').length,0);
  p.setFetch((url,options)=>({ok:true,json:async()=>url==='/api/settings' ? {sources:[],auto_lookup:false,...JSON.parse(options.body)}
    : {enabled:true,status:'ambiguous',needs_lookup:false}}));
  await p.run('saveSettings({elements:{auto_lookup:{checked:false},auto_updates:{checked:false},artist_biographies:{checked:true}},querySelectorAll:()=>[]})');
  assert.equal(p.run('artistProfile.enabled'),true);
  assert.equal(p.requests.filter(r=>r.url==='/api/artist-biography').length,0,'Enabling does not scan artists');
  p.run('setArtist("Pink Floyd")'); await settle();
  assert.match(p.nodes.get('#artist-biography').innerHTML,/More than one artist matches/);
  assert.doesNotMatch(p.nodes.get('#artist-biography').innerHTML,/<details/);
});

test('one Favourites shortcut switches three independent lists without writes, detail downloads or playback changes', async () => {
  const p = livePage(); await settle();
  p.run('state.albumFavourites.add("1"); state.artistFavourites.add("42"); playTracks(state.details.get("1"))');
  const src = p.nodes.get('#audio').src, queue = p.json('player.queue'), ratings = p.json('state.albums.map(a=>a.rating)');
  const count = p.requests.length;
  p.setFetch(url => {
    assert.match(url, /^\/api\/favourites\?/);
    return {ok:true,json:async()=>({tracks:[], total:0, count:2})};
  });
  p.run('showFavouriteView("albums")');
  assert.equal(p.location.hash, '#/album-favourites');
  assert.equal(p.nodes.get('#favourites-hub').hidden, false);
  assert.equal(p.nodes.get('#show-favourites').classList.contains('active'), true);
  assert.equal(p.nodes.get('#collections-page').getAttribute('role'), 'tabpanel');
  assert.equal(p.nodes.get('#favourites-tab-albums').getAttribute('aria-selected'), 'true');
  assert.equal(p.nodes.get('#favourites-tab-tracks').getAttribute('tabindex'), '-1');
  assert.match(p.nodes.get('#collections-page').innerHTML, /data-album="1"/);
  p.run('showFavouriteView("artists")');
  assert.equal(p.location.hash, '#/artist-favourites');
  assert.equal(p.nodes.get('#collections-page').hidden, true);
  assert.equal(p.nodes.get('#artist-favourites-page').hidden, false);
  assert.match(p.nodes.get('#favourite-artists-grid').innerHTML, /Open albums by Pink Floyd/);
  assert.equal(p.nodes.get('#favourite-artists-count').textContent, '1');
  assert.equal(p.requests.length, count, 'Album and artist tabs use only compact summaries');
  p.run('showFavouriteView("tracks")'); await settle();
  assert.equal(p.location.hash, '#/favourites');
  assert.equal(p.nodes.get('#artist-favourites-page').hidden, true);
  assert.equal(p.nodes.get('#favourites-count').textContent, '2');
  assert.equal(p.requests.length, count + 1, 'Only one server page of tracks is read');
  assert.deepEqual(p.json('state.albums.map(a=>a.rating)'), ratings);
  assert.equal(p.nodes.get('#audio').src, src);
  assert.equal(p.nodes.get('#audio').paused, false);
  assert.deepEqual(p.json('player.queue'), queue);
  const html = readFileSync(path.join(staticDir, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /id="show-album-favourites"/);
});

test('favourite tabs keep search and pagination on switching, Back and artist visits, independently of playlists', async () => {
  const p = livePage(); await settle();
  p.setFetch(url => ({ok:true,json:async()=>url.startsWith('/api/favourites')
    ? {tracks:[], total:120, count:120, offset:Number(new URL(url, 'http://test').searchParams.get('offset'))}
    : {playlists:[], total:0}}));
  p.run('$("#favourites-search").value="wish"; showFavourites(1)'); await settle();
  p.run('state.albums=Array.from({length:60},(_,i)=>({...state.albums[0],id:String(i+1),name:"Album "+i,artist_id:i+1,artist:"Artist "+String(i).padStart(2,"0")})); state.artistFavourites=new Set(state.albums.map(a=>String(a.artist_id))); state.albumFavourites=new Set(state.albums.map(a=>a.id)); showFavouriteView("albums"); collectionsView.query="Album"; collectionsView.offset=50; renderCollections()');
  p.run('showFavouriteView("artists"); $("#favourite-artists-search").value="Artist"; $("#favourite-artists-sort").value="za"; favouriteArtists.page=1; renderFavouriteArtists()');
  assert.match(p.nodes.get('#favourite-artists-pagination').innerHTML, /Page 2 of 3/);
  const requests = p.requests.length;
  await p.click({'[data-browse-artist]': {dataset:{browseArtist:'Artist 35'}}});
  p.history.back(); await settle();
  assert.equal(p.location.hash, '#/artist-favourites');
  assert.equal(p.nodes.get('#favourite-artists-search').value, 'Artist');
  assert.equal(p.nodes.get('#favourite-artists-sort').value, 'za');
  assert.equal(p.run('favouriteArtists.page'), 1);
  assert.equal(p.requests.length, requests);
  p.history.back(); await settle();
  assert.equal(p.location.hash, '#/album-favourites');
  assert.equal(p.run('collectionsView.query'), 'Album');
  assert.equal(p.run('collectionsView.offset'), 50);
  p.history.back(); await settle();
  assert.equal(p.location.hash, '#/favourites');
  assert.equal(p.nodes.get('#favourites-search').value, 'wish');
  assert.equal(p.run('favourites.page'), 1);
  p.run('showFavouriteView("albums"); showCollections("playlists")'); await settle();
  p.run('showFavouriteView("albums")');
  assert.equal(p.run('collectionsView.query'), 'Album');
  assert.equal(p.run('collectionsView.offset'), 50);
  p.run('showFavouriteView("artists"); showScreen("albums")');
  await p.nodes.get('#show-favourites').emit('click');
  assert.equal(p.location.hash, '#/artist-favourites', 'Sidebar reopens the last selected favourite type');
  assert.equal(p.nodes.get('#favourite-artists-search').value, 'Artist');
});

test('favourite tabs support keyboard selection and direct links, with safe empty and account replacement states', async () => {
  const p = page({hash:'#/artist-favourites'}); await settle();
  assert.equal(p.location.hash, '#/artist-favourites');
  assert.match(p.nodes.get('#favourite-artists-grid').innerHTML, /Connect iBroadcast/);
  p.run('state.mode="live"; state.artistFavouriteError="Cannot read <file>"; renderFavouriteArtists()');
  assert.match(p.nodes.get('#favourite-artists-grid').innerHTML, /Cannot read &lt;file&gt;/);
  p.run('state.artistFavouriteError=""; state.artistFavourites=new Set(["42"]); renderFavouriteArtists()');
  let prevented = 0;
  const target = kind => ({closest:()=>({dataset:{favouriteView:kind}})});
  await p.nodes.get('#favourites-tabs').emit('keydown', {key:'ArrowLeft',target:target('artists'),preventDefault(){prevented++;}});
  assert.equal(p.location.hash, '#/album-favourites');
  assert.equal(p.run('document.activeElement === $("#favourites-tab-albums")'), true);
  await p.nodes.get('#favourites-tabs').emit('keydown', {key:'End',target:target('albums'),preventDefault(){prevented++;}});
  assert.equal(p.location.hash, '#/artist-favourites');
  assert.equal(p.nodes.get('#favourites-tab-artists').getAttribute('tabindex'), '0');
  assert.equal(prevented, 2);
  p.run('useLocal(demoLibrary(), "demo"); showFavouriteArtists()');
  assert.match(p.nodes.get('#favourite-artists-grid').innerHTML, /Connect iBroadcast/);
  assert.doesNotMatch(p.nodes.get('#favourite-artists-grid').innerHTML, /data-browse-artist/);
  assert.ok(p.requests.every(r=>!r.options?.body), 'Navigation never changes any favourites');
});

test('legacy album-favourites shortcuts merge without losing the only visible favourite entry', async () => {
  const saved = {order:['show-album-favourites','show-favourites'],hidden:['show-favourites']};
  const p = page({storage:{'tagcast-sidebar':JSON.stringify(saved)}}); await settle();
  assert.equal(p.run('sidebarLayout.order[0]'), 'show-favourites');
  assert.equal(p.run('sidebarLayout.order.filter(id=>id==="show-favourites").length'), 1);
  assert.equal(p.run('sidebarLayout.order.includes("show-album-favourites")'), false);
  assert.equal(p.nodes.get('#show-favourites').hidden, false);
  saved.hidden.push('show-album-favourites');
  const hidden = page({storage:{'tagcast-sidebar':JSON.stringify(saved)}}); await settle();
  assert.equal(hidden.nodes.get('#show-favourites').hidden, true);
});

test('Settings exports the existing browser history without saving preferences or disturbing playback', async () => {
  const entry = {created:'2026-10-18T10:00:00Z',source:'ibroadcast',status:'saved',selection:[{id:'1',name:'Album'}],changes:[]};
  const p = page({storage:{'tagcast-history':JSON.stringify([entry])}}); await settle();
  p.run('state.mode="live"; playTracks(state.details.get("1")); openSettings()');
  const count = p.requests.length, queue = p.json('player.queue'), src = p.nodes.get('#audio').src, route = p.location.hash;
  assert.match(p.nodes.get('#settings-content').innerHTML, /<section class="history-settings" data-settings-category="data">/);
  assert.match(p.nodes.get('#settings-content').innerHTML, /type="button" class="button small" id="export-button" >Export changes/);
  await p.click({'#export-button':{}});
  assert.equal(p.downloads.length, 1);
  const exported = JSON.parse(await p.downloads[0].blob.text());
  assert.equal(exported.format, 'tagcast-history');
  assert.deepEqual(exported.entries, [entry]);
  assert.equal(p.requests.length, count);
  assert.equal(p.run('state.screen'), 'settings');
  assert.equal(p.location.hash, route);
  assert.equal(p.nodes.get('#audio').src, src);
  assert.deepEqual(p.json('player.queue'), queue);
  p.run('state.history=[]; openSettings()');
  assert.match(p.nodes.get('#settings-content').innerHTML, /id="export-button" disabled/);
  const html = readFileSync(path.join(staticDir, 'index.html'),'utf8');
  assert.doesNotMatch(html.match(/<header class="topbar">.*?<\/header>/)[0], /export-button|Export changes/);
});

test('albums sort by native rating and latest upload, with unknown values last and all set discs included', async () => {
  const p=page(); await settle();
  p.run(`const sortedAlbums=[
    {id:'a',artist:'Artist',name:'Older',rating:2,uploaded_at:'2026-10-01T10:00:00'},
    {id:'b',artist:'Artist',name:'Newer',rating:5,uploaded_at:'2026-10-01T12:00:00'},
    {id:'c',artist:'Artist',name:'Unknown',rating:0,uploaded_at:''}];`);
  for (const [sort, expected] of [['rating_high',['b','a','c']],['rating_low',['a','b','c']],
    ['uploaded_newest',['b','a','c']],['uploaded_oldest',['a','b','c']]]) {
    assert.deepEqual(p.json(`[...sortedAlbums].sort(SORTS.${sort}).map(a=>a.id)`),expected);
  }
  assert.equal(p.run(`mergeDiscs([sortedAlbums[0],sortedAlbums[1]]).uploaded_at`),'2026-10-01T12:00:00');
  p.run('state.albums=sortedAlbums; $("#sort").value="uploaded_newest"; showScreen("albums"); render()');
  assert.deepEqual(p.json('filteredAlbums().map(a=>a.id)'),['b','a','c']);
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
});

test('artist sorting uses native artist ratings instead of album stars and stays available in favourites and on Back', async () => {
  const p=livePage(); await settle();
  p.run(`state.albums=[
    {...state.albums[0],id:'a',artist:'Alpha',artist_id:11,artist_rating:1,rating:5},
    {...state.albums[0],id:'b',artist:'Beta',artist_id:12,artist_rating:5,rating:1},
    {...state.albums[0],id:'c',artist:'Unrated',artist_id:13,artist_rating:0,rating:3}];
    state.artistFavourites=new Set(['11','12','13']); showArtistBrowse(); $("#artists-sort").value='rating_high'; renderArtistBrowse()`);
  const requests=p.requests.length;
  assert.deepEqual(p.json('filteredArtistGroups().map(([name])=>name)'),['Beta','Alpha','Unrated']);
  await p.click({'[data-browse-artist]':{dataset:{browseArtist:'Beta'}}});
  p.history.back(); await settle();
  assert.equal(p.nodes.get('#artists-sort').value,'rating_high');
  p.run('showFavouriteArtists(); $("#favourite-artists-sort").value="rating_low"; renderFavouriteArtists()');
  const html=p.nodes.get('#favourite-artists-grid').innerHTML;
  assert.ok(html.indexOf('Open albums by Alpha')<html.indexOf('Open albums by Beta'));
  assert.ok(html.indexOf('Open albums by Beta')<html.indexOf('Open albums by Unrated'));
  p.run('showScreen("albums")'); p.history.back(); await settle();
  assert.equal(p.nodes.get('#favourite-artists-sort').value,'rating_low');
  assert.equal(p.requests.length,requests,'Rating sorts use compact summaries only');
  const pageHtml=readFileSync(path.join(staticDir,'index.html'),'utf8');
  assert.ok(p.json('Object.keys(artistSortLabels)').every(key=>!key.startsWith('uploaded')));
  assert.doesNotMatch(pageHtml.match(/<select id="favourite-artists-sort"[\s\S]*?<\/select>/)[0],/uploaded/);
});

test('artist stars save independently of local hearts, album stars, history and playback, and wait for read-back', async () => {
  const p=livePage(); await settle();
  p.run('state.connection.playback_session="rating-session"; state.albums[0].artist_rating=3; state.artistFavourites.add("42"); setArtist("Pink Floyd"); playTracks(state.details.get("1"))');
  const hearts=p.json('[...state.artistFavourites]'), albumStars=p.json('state.albums.map(a=>a.rating)'), history=p.json('state.history'), queue=p.json('player.queue'), src=p.nodes.get('#audio').src;
  let resolve;
  p.setFetch((url,options)=>{
    if(url==='/api/artist-rating') {
      assert.deepEqual(JSON.parse(options.body),{artists:['42'],name:'Pink Floyd',session:'rating-session',before:[3],rating:5});
      return new Promise(r=>{resolve=r;});
    }
    assert.equal(url,'/api/jobs/artist-rating');
    return {ok:true,json:async()=>({state:'done',results:[{id:'42',rating:5,status:'saved'}]})};
  });
  const pending=p.run('rateArtist(5)'); await settle();
  assert.equal(p.nodes.get('#artist-rating').getAttribute('aria-busy'),'true');
  assert.equal((p.nodes.get('#artist-rating').innerHTML.match(/aria-pressed="true"/g)||[]).length,5);
  assert.equal(p.run('state.albums[0].artist_rating'),3,'Pending stars are not yet confirmed');
  resolve({ok:true,json:async()=>({job:'artist-rating',error:''})}); await pending;
  assert.equal(p.run('state.albums[0].artist_rating'),5);
  assert.equal(p.run('state.details.get("1").artist_rating'),5);
  assert.equal(p.nodes.get('#artist-rating').getAttribute('aria-busy'),'false');
  assert.deepEqual(p.json('[...state.artistFavourites]'),hearts);
  assert.deepEqual(p.json('state.albums.map(a=>a.rating)'),albumStars);
  assert.deepEqual(p.json('state.history'),history);
  assert.deepEqual(p.json('player.queue'),queue);
  assert.equal(p.nodes.get('#audio').src,src);
});

test('refused and late artist ratings never leave optimistic stars in another account or library', async () => {
  const p=livePage(); await settle();
  p.run('state.connection.playback_session="rating-session"; state.albums[0].artist_rating=2; setArtist("Pink Floyd")');
  p.setFetch(()=>({ok:false,status:409,json:async()=>({error:'Artist rating changed elsewhere'})}));
  await p.run('rateArtist(5)');
  assert.equal(p.run('state.albums[0].artist_rating'),2);
  assert.equal((p.nodes.get('#artist-rating').innerHTML.match(/aria-pressed="true"/g)||[]).length,2);
  assert.match(p.nodes.get('#artist-rating').innerHTML,/changed elsewhere/);
  let resolve;
  p.setFetch(()=>new Promise(r=>{resolve=r;}));
  const pending=p.run('rateArtist(4)'); await settle();
  p.run('useLocal(demoLibrary(),"demo")');
  resolve({ok:true,json:async()=>({job:'late'})}); await pending;
  assert.equal(p.run('artistProfile.rating'),null);
  assert.equal(p.run('collectionsView.busy'),false);
  assert.equal(p.nodes.get('#artist-rating').hidden,true);
  assert.ok(p.json('state.albums.map(a=>a.artist_rating||0)').every(n=>n===0));
});

test('biographies recover from metadata and tag read-back while an old read or lookup completes', async () => {
  for (const write of ['metadata', 'tags']) for (const phase of ['read', 'lookup']) {
    const p=livePage(); await settle();
    p.run('state.connection.playback_session="review-session"; setArtist("Pink Floyd"); playTracks(state.details.get("1"))');
    const source=p.nodes.get('#audio').src, queue=p.json('player.queue');
    let finish, reads=0;
    const albums=p.json('state.albums');
    p.setFetch((url,options)=>{
      if (url==='/api/artist-biography') {
        const body=JSON.parse(options.body);
        if (!body.lookup) {
          reads++;
          if (reads>1) return {ok:true,json:async()=>({enabled:true,status:'ready',biography:'Fresh cached biography.',needs_lookup:false})};
          if (phase==='lookup') return {ok:true,json:async()=>({enabled:true,needs_lookup:true})};
        }
        return new Promise(resolve=>{finish=resolve;});
      }
      if (url==='/api/tags/save') return {ok:true,json:async()=>({job:'tags-refresh',sent:1})};
      return {ok:true,json:async()=>({state:'done',albums,results:write==='tags'?[{status:'saved'}]:[]})};
    });
    p.run('applyArtistSettings({artist_biographies:true})'); await settle();
    const old=p.run('[...artistProfile.entries.values()][0]');
    if (write==='metadata') {
      p.run('state.history=[{status:"sent",source:"ibroadcast",changes:[]}]');
      const job=p.run('followJob("metadata-refresh",state.history[0])');
      p.flushTimers(2000); await job;
    } else {
      p.run('tagDraft.details=state.details; tagDraft.session=state.connection.playback_session; tagDraft.body={action:"create",name:"Review tag"}');
      await p.run('saveTags()');
    }
    finish({ok:true,json:async()=>({enabled:true,status:'ready',biography:'Stale reply.',needs_lookup:false})});
    await settle();
    p.run('renderArtistProfile()'); await settle();
    assert.equal(old.loading,false,`${write}/${phase}: retired reads must finish`);
    assert.equal(reads,2,`${write}/${phase}: recover through a new cache read`);
    assert.match(p.nodes.get('#artist-biography').innerHTML,/Fresh cached biography/);
    assert.doesNotMatch(p.nodes.get('#artist-biography').innerHTML,/Loading artist biography|Stale reply/);
    assert.equal(p.nodes.get('#audio').src,source);
    assert.deepEqual(p.json('player.queue'),queue);
  }
});

test('a biography discarded while hidden is fetched on the next visit, never in the background', async () => {
  const p=livePage(); await settle(); p.run('setArtist("Pink Floyd")');
  let finish, reads=0;
  p.setFetch(()=>{
    reads++;
    return reads===1 ? new Promise(resolve=>{finish=resolve;})
      : {ok:true,json:async()=>({enabled:true,status:'ready',biography:'Revisited biography.',needs_lookup:false})};
  });
  p.run('applyArtistSettings({artist_biographies:true}); showArtistBrowse(); state.details=new Map(state.details)'); await settle();
  finish({ok:true,json:async()=>({enabled:true,status:'ready',biography:'Old text.'})}); await settle();
  assert.equal(reads,1);
  assert.equal(p.run('artistProfile.entries.size'),0);
  p.run('setArtist("Pink Floyd")'); await settle();
  assert.equal(reads,2);
  assert.match(p.nodes.get('#artist-biography').innerHTML,/Revisited biography/);
});

test('confirmed multi-disc ratings refresh cached set values and the visible rating sort', async () => {
  const p=livePage(); await settle();
  p.run(`const ratedDiscOne=structuredClone(state.details.get("1"));
    Object.assign(ratedDiscOne,{id:"d1",name:"Rated set",disc:1,rating:0});
    const ratedDiscTwo={...structuredClone(ratedDiscOne),id:"d2",disc:2,rating:1};
    const ratedOther={...structuredClone(ratedDiscOne),id:"x",name:"Other album",rating:3};
    state.details=new Map([ratedDiscOne,ratedDiscTwo,ratedOther].map(a=>[a.id,a]));
    state.albums=[...state.details.values()].map(summarize);
    state.artist=null; state.screen="albums"; $("#sort").value="rating_high"; render()`);
  assert.equal(p.run('albumShelf().find(a=>a.id==="d1").ratingMixed'),true);
  let rating=5, partial=false;
  p.setFetch(url=>({ok:true,json:async()=>url==='/api/album-rating'?{job:'set-rating'}:
    {state:'done',results:['d1','d2'].map(id=>({id,rating:partial&&id==='d2'?0:rating,
      status:partial&&id==='d2'?'unverified':'saved'}))}}));
  const requests=p.requests.length;
  await p.run('rateAlbum(["d1","d2"],5)');
  assert.equal(p.run('albumShelf().find(a=>a.id==="d1").rating'),5);
  assert.equal(p.run('albumShelf().find(a=>a.id==="d1").ratingMixed'),false);
  assert.deepEqual(p.json('filteredAlbums().map(a=>a.id)'),grouped(p,['d1','x']));
  const html=p.nodes.get('#albums').innerHTML;
  assert.ok(html.indexOf('Rated set')<html.indexOf('Other album'),'Visible results repaint after read-back');
  p.run('$("#sort").value="rating_low"; render()');
  assert.deepEqual(p.json('filteredAlbums().map(a=>a.id)'),grouped(p,['x','d1']));
  rating=0;
  await p.run('rateAlbum(["d1","d2"],0)');
  assert.equal(p.run('albumShelf().find(a=>a.id==="d1").rating'),0);
  assert.deepEqual(p.json('filteredAlbums().map(a=>a.id)'),grouped(p,['x','d1']));
  assert.equal(p.requests.length,requests+4,'Only the two explicit writes and their read-backs are requested');
  partial=true; rating=5;
  await p.run('rateAlbum(["d1","d2"],5)');
  assert.equal(p.run('collectionsView.rating.error'),true);
  assert.equal(p.run('albumShelf().find(a=>a.id==="d1").rating'),0);
  assert.equal(p.run('albumShelf().find(a=>a.id==="d1").ratingMixed'),true,'Partial confirmation invalidates copied mixed-rating state too');
});

test('an artist heart survives a metadata read-back and uses its confirmed value on the next click', async () => {
  const p=livePage(); await settle();
  p.run('state.connection.playback_session="heart-review"; setArtist("Pink Floyd"); playTracks(state.details.get("1"))');
  const source=p.nodes.get('#audio').src, queue=p.json('player.queue'), albums=p.json('state.albums');
  let finish;
  p.setFetch(url=>url==='/api/artist-favourite' ? new Promise(resolve=>{finish=resolve;})
    : {ok:true,json:async()=>({state:'done',results:[],albums})});
  const heart=p.run('toggleArtistFavourite("Pink Floyd")'); await settle();
  p.run('state.history=[{status:"sent",source:"ibroadcast",changes:[]}]');
  const job=p.run('followJob("heart-readback",state.history[0])');
  p.flushTimers(2000); await job;
  finish({ok:true,json:async()=>({results:[{id:'42',favourite:true}]})}); await heart;
  assert.equal(p.run('artistProfile.favourite.pending'),false);
  assert.deepEqual(p.json('[...state.artistFavourites]'),['42']);
  assert.equal(p.nodes.get('#artist-favourite-status').hidden,true);
  assert.match(p.nodes.get('#page-title').innerHTML,/aria-pressed="true" aria-busy="false"/);
  p.setFetch((url,options)=>{
    assert.equal(JSON.parse(options.body).before,true);
    return {ok:true,json:async()=>({results:[{id:'42',favourite:false}]})};
  });
  await p.run('toggleArtistFavourite("Pink Floyd")');
  assert.equal(p.run('state.artistFavourites.size'),0);
  assert.equal(p.nodes.get('#audio').src,source);
  assert.deepEqual(p.json('player.queue'),queue);
  assert.equal(p.run('state.history.length'),1,'Hearts add no metadata history');
});

test('biography retries show their wait and become available without automatically contacting the provider', async () => {
  const p=livePage(); await settle();
  p.run('let biographyReviewClock=1000000; Date.now=()=>biographyReviewClock; setArtist("Pink Floyd")');
  let lookups=0, finishRetry;
  p.setFetch((url,options)=>{
    if (!JSON.parse(options.body).lookup) return {ok:true,json:async()=>({enabled:true,status:'ready',biography:'Stored text.',needs_lookup:true})};
    lookups++;
    return lookups===1 ? {ok:false,status:429,json:async()=>({error:'TheAudioDB is busy.',retry_after:60})}
      : new Promise(resolve=>{finishRetry=resolve;});
  });
  p.run('applyArtistSettings({artist_biographies:true})'); await settle();
  assert.match(p.nodes.get('#artist-biography').innerHTML,/Stored text/);
  const retryTime=p.run('new Date(biographyReviewClock+60000).toLocaleTimeString("en-GB",{hour:"2-digit",minute:"2-digit",second:"2-digit"})');
  assert.ok(p.nodes.get('#artist-biography').innerHTML.includes(`data-artist-biography-retry disabled>Try again at ${retryTime}`));
  const requests=p.requests.length;
  await p.click({'[data-artist-biography-retry]':{}});
  assert.equal(p.requests.length,requests,'Even a synthetic click cannot bypass the wait');
  p.run('biographyReviewClock+=60000'); p.flushTimers(60000); await settle();
  assert.equal(p.requests.length,requests,'Expiry only enables the retry button');
  assert.match(p.nodes.get('#artist-biography').innerHTML,/data-artist-biography-retry>Try again/);
  await p.click({'[data-artist-biography-retry]':{}}); await settle();
  assert.equal(lookups,2);
  assert.match(p.nodes.get('#artist-biography').innerHTML,/Stored text/,'Retry keeps cached text visible while loading');
  finishRetry({ok:true,json:async()=>({enabled:true,status:'ready',biography:'Updated text.',needs_lookup:false})}); await settle();
  assert.match(p.nodes.get('#artist-biography').innerHTML,/Updated text/);
  assert.doesNotMatch(p.nodes.get('#artist-biography').innerHTML,/Try again|is busy/);
});

test('a missing stored artist name explains why no biography lookup is offered', async () => {
  const p=livePage(); await settle(); p.run('setArtist("Pink Floyd")');
  let reads=0;
  p.setFetch((url,options)=>{
    assert.equal(JSON.parse(options.body).lookup,undefined); reads++;
    return {ok:true,json:async()=>({enabled:true,status:'unavailable',reason:'missing_name',needs_lookup:false})};
  });
  p.run('applyArtistSettings({artist_biographies:true})'); await settle();
  assert.equal(reads,1);
  assert.match(p.nodes.get('#artist-biography').innerHTML,/Add an artist name/);
  assert.doesNotMatch(p.nodes.get('#artist-biography').innerHTML,/Try again|Loading/);
});

test('an old artist heart reply cannot finish a newer account request', async () => {
  const p=livePage(); await settle();
  p.run('state.connection.playback_session="old-heart-session"; setArtist("Pink Floyd")');
  let oldReply, newReply;
  p.setFetch(()=>new Promise(resolve=>{oldReply=resolve;}));
  const oldTask=p.run('toggleArtistFavourite("Pink Floyd")'); await settle();
  p.run('useLocal([...state.details.values()],"live"); state.connection.playback_session="new-heart-session"; setArtist("Pink Floyd")');
  p.setFetch(()=>new Promise(resolve=>{newReply=resolve;}));
  const newTask=p.run('toggleArtistFavourite("Pink Floyd")'); await settle();
  oldReply({ok:true,json:async()=>({results:[{id:'42',favourite:true}]})}); await oldTask;
  assert.equal(p.run('artistProfile.favourite.pending'),true);
  assert.equal(p.run('state.artistFavourites.size'),0);
  newReply({ok:true,json:async()=>({results:[{id:'42',favourite:true}]})}); await newTask;
  assert.equal(p.run('artistProfile.favourite.pending'),false);
  assert.deepEqual(p.json('[...state.artistFavourites]'),['42']);
});

test('biography retry timers cannot repaint after disabling or replacing the library', async () => {
  for (const change of ['disable','replace']) {
    const p=livePage(); await settle(); p.run('setArtist("Pink Floyd")');
    p.setFetch((url,options)=>JSON.parse(options.body).lookup
      ? {ok:false,status:429,json:async()=>({error:'Temporary provider failure.',retry_after:60})}
      : {ok:true,json:async()=>({enabled:true,needs_lookup:true})});
    p.run('applyArtistSettings({artist_biographies:true})'); await settle();
    if (change==='disable') p.run('applyArtistSettings({artist_biographies:false})');
    else p.run('useLocal(demoLibrary(),"demo")');
    const requests=p.requests.length, html=p.nodes.get('#artist-biography').innerHTML;
    p.flushTimers(60000); await settle();
    assert.equal(p.requests.length,requests);
    assert.equal(p.nodes.get('#artist-biography').innerHTML,html);
    assert.equal(p.nodes.get('#artist-biography').hidden,true);
  }
});

test('changing biography preferences cannot discard a confirmed local artist heart', async () => {
  const p=livePage(); await settle(); p.run('setArtist("Pink Floyd")');
  let finish;
  p.setFetch(()=>new Promise(resolve=>{finish=resolve;}));
  const task=p.run('toggleArtistFavourite("Pink Floyd")'); await settle();
  p.run('applyArtistSettings({artist_biographies:false,artist_biographies_revision:42})');
  finish({ok:true,json:async()=>({results:[{id:'42',favourite:true}]})}); await task;
  assert.equal(p.run('artistProfile.favourite.pending'),false);
  assert.deepEqual(p.json('[...state.artistFavourites]'),['42']);
  assert.match(p.nodes.get('#page-title').innerHTML,/aria-pressed="true" aria-busy="false"/);
});

test('additional album artists have their own cards, profile, image, search and album links without detail reads', async () => {
  const p = livePage(); await settle();
  const count = p.requests.length;
  p.run(`const sharedAlbum = state.albums[0];
    sharedAlbum.album_artists = [albumArtistEntries(sharedAlbum)[0], {id:'77',name:'Shared Guest',rating:4,image:'https://example.test/guest-150',artwork_id:22}];
    state.albums = [...state.albums]; renderArtistBrowse(); setArtist('Shared Guest');`);
  assert.equal(p.run('filteredAlbums().length'), 1);
  assert.deepEqual(p.json('artistProfileSelection("Shared Guest").artists'), ['77']);
  assert.equal(p.run('nativeArtistRatings(artistProfileSelection("Shared Guest"))[0]'), 4);
  assert.match(p.nodes.get('#artist-panel').innerHTML, /guest-300/);
  assert.equal(p.run('artistPageTarget("Shared Guest").id'), '77');
  assert.match(p.run('albumArtistLinks(state.albums[0])'), /data-artist="Shared Guest"/);
  p.run('state.artist=null; $("#search").value="Shared Guest"');
  assert.equal(p.run('filteredAlbums().length'), 1);
  assert.equal(p.requests.length, count);
});

test('credit editing preserves native identities, unknown roles and phrases until explicitly changed', async () => {
  const p = page(); await settle();
  p.run(`const originalCredit = {artist_id:77,name:'Guest',type:'guitar',phrase:null};
    const creditName = {value:'Guest'}, creditRole = {value:'guitar'}, creditPhrase = {value:''};
    const creditRow = {dataset:{original:JSON.stringify(originalCredit)},querySelector:selector => ({'[data-credit-name]':creditName,'[data-credit-role]':creditRole,'[data-credit-phrase]':creditPhrase})[selector]};
    const creditError={textContent:''}; const creditEditor = {querySelectorAll:()=>[creditRow],querySelector:()=>creditError};`);
  assert.deepEqual(p.json('readCredits(creditEditor)'), [{artist_id:77,name:'Guest',type:'guitar',phrase:null}]);
  p.run('creditName.value="Another Guest"; creditRole.value="lyricist"; creditPhrase.value="Words by"');
  assert.deepEqual(p.json('readCredits(creditEditor)'), [{artist_id:null,name:'Another Guest',type:'lyricist',phrase:'Words by'}]);
  assert.match(p.run('creditRows([originalCredit])'), /value="guitar" selected/);
  assert.match(p.run('creditRows([{...originalCredit,name:"<img src=x>"}])'), /&lt;img src=x&gt;/);
  p.run('creditName.value=""');
  assert.throws(() => p.run('readCredits(creditEditor)'), /names are required/);
  assert.match(p.run('creditError.textContent'), /names are required/);
});

test('genre input accepts 200 characters and keeps oversized input instead of truncating or committing it', async () => {
  const p = page(); await settle();
  assert.equal(p.run('addGenres([], "x".repeat(200))[0].length'), 200);
  assert.equal(p.run('addGenres([], "🎵".repeat(200)).length'), 1);
  assert.throws(() => p.run('addGenres([], "x".repeat(201))'), /200 characters/);
  assert.throws(() => p.run('addGenres(Array.from({length:20},(_,i)=>String(i)), "one more")'), /20 labels/);
  p.run(`const longGenreInput={value:'x'.repeat(201)};
    const longGenreField={dataset:{value:'[]'},querySelector:()=>longGenreInput};`);
  assert.throws(() => p.run('commitTyped(longGenreField)'), /input has been kept/);
  assert.equal(p.run('longGenreInput.value.length'), 201);
  assert.equal(p.run('longGenreField.dataset.value'), '[]');
  assert.doesNotMatch(p.run('genreField("genres", "Genres", [])'), /maxlength=/);
});

test('track thumbs-down waits for read-back, clears a heart and can be removed without touching playback', async () => {
  const p = livePage(); await settle();
  p.run('const dislikedTrack=state.details.get(state.albums[0].id).tracks[0]; dislikedTrack.rating=5; playTracks(state.details.get(state.albums[0].id))');
  const id = p.run('String(dislikedTrack.id)'), source = p.nodes.get('#audio').src, entries = p.history.length;
  const writes = [];
  p.setFetch((url, options) => {
    if (url === '/api/favourite') {
      const body = JSON.parse(options.body); writes.push(body);
      return {ok:true,json:async()=>({job:'dislike'})};
    }
    if (url === '/api/jobs/dislike') return {ok:true,json:async()=>({state:'done',results:[{id,rating:writes.at(-1).rating,status:'saved'}]})};
    return {ok:true,json:async()=>({tracks:[],count:0,total:0,offset:0})};
  });
  const pending = p.run('toggleFavourite(String(dislikedTrack.id), 5, dislikedTrack.title, 1)'); await settle();
  assert.equal(p.run('dislikedTrack.rating'), 5);
  assert.equal(p.nodes.get('#player-dislike').getAttribute('aria-pressed'), 'true');
  assert.equal(p.nodes.get('#player-favourite').getAttribute('aria-pressed'), 'false');
  p.flushTimers(2000); await pending;
  assert.equal(p.run('dislikedTrack.rating'), 1);
  const clear = p.run('toggleFavourite(String(dislikedTrack.id), 1, dislikedTrack.title, 0)'); await settle(); p.flushTimers(2000); await clear;
  assert.deepEqual(writes.map(w=>w.rating), [1,0]);
  assert.equal(p.run('dislikedTrack.rating'), 0);
  assert.equal(p.nodes.get('#audio').src, source);
  assert.equal(p.nodes.get('#audio').paused, false);
  assert.equal(p.history.length, entries);
  assert.equal(p.run('state.history.length'), 0);
});

test('old track-rating replies cannot release a newer account rating lock', async () => {
  const p = livePage(); await settle(); let firstReply, secondReply;
  p.setFetch((url) => {
    if (url === '/api/favourite') return new Promise(resolve => { if (!firstReply) firstReply=resolve; else secondReply=resolve; });
    return {ok:true,json:async()=>({tracks:[],count:0,total:0,offset:0})};
  });
  const first = p.run('toggleFavourite("101", 0, "Old account track", 1)'); await settle();
  p.run('resetFavourites()');
  const second = p.run('toggleFavourite("102", 0, "New account track", 1)'); await settle();
  firstReply({ok:true,json:async()=>({rating:1})}); await first;
  assert.equal(p.run('favourites.busy'), true);
  assert.equal(p.run('favourites.pending.id'), '102');
  secondReply({ok:true,json:async()=>({rating:1})}); await second;
  assert.equal(p.run('favourites.busy'), false);
});

test('large playlists render a bounded page and use a compact deletion snapshot without fetching every track', async () => {
  const p=livePage(); await settle();
  p.run('playTracks(state.details.get(state.albums[0].id))');
  const source=p.nodes.get('#audio').src, queue=p.json('player.queue');
  p.setFetch(url=>{
    assert.match(url,/^\/api\/playlists/);
    return {ok:true,json:async()=>({id:'88',name:'Large playlist',description:'',large:true,total:20002,stored_total:20002,offset:10000,
      before:[],before_token:'snapshot-token',tracks:[101],rows:[]})};
  });
  p.run('showCollections("playlists","88",{offset:10000})'); await settle();
  assert.match(p.nodes.get('#collections-page').innerHTML,/20002 tracks/);
  assert.match(p.nodes.get('#collections-page').innerHTML,/Play this page/);
  assert.match(p.nodes.get('#collections-page').innerHTML,/data-playlist-edit disabled/);
  await p.run('openPlaylistDelete("88")');
  assert.deepEqual(p.json('playlistDraft.body'),{action:'delete',playlist:'88',before_token:'snapshot-token',before_name:'Large playlist',confirm_delete:true});
  assert.ok(p.requests.every(r=>r.options?.method!=='POST'));
  assert.equal(p.nodes.get('#audio').src,source); assert.deepEqual(p.json('player.queue'),queue);
});

test('reviewed individual credits override bulk composers and read-back supplies IDs for Undo', async () => {
  const p=livePage(); await settle();
  await p.run('openEditor([state.albums[0].id])');
  p.run(`const reviewedTrack=editing.originals[0].tracks[0];
    editing.trackPatches[String(reviewedTrack.id)]={credits:[{artist_id:null,name:'New Writer',type:'lyricist',phrase:'Words by'}]};
    editing.dirty.add('composers');`);
  const composerField={dataset:{value:'["Bulk Composer"]'},classList:{contains:()=>false},querySelector:()=>({value:''})};
  p.nodes.get('#metadata-form').querySelector=selector=>selector==='[data-genres="composers"]'?composerField:null;
  p.run('buildReview()');
  const selected=p.json('pending.changes.find(c=>String(c.id)===String(reviewedTrack.id))');
  assert.equal(selected.fields.credits.after[0].name,'New Writer');
  assert.equal(selected.fields.composers,undefined);
  p.run('state.history=[{status:"sent",source:"ibroadcast",changes:structuredClone(pending.changes)}]');
  const changes=p.json('pending.changes'), albums=p.json('state.albums');
  p.setFetch(()=>({ok:true,json:async()=>({state:'done',albums,results:changes.map(c=>({kind:c.kind,id:c.id,status:'saved',
    ...(c.fields.credits?{credits:[{artist_id:88,name:'New Writer',type:'lyricist',phrase:'Words by'}]}:{})}))})}));
  const checked=p.run('followJob("credit-check",state.history[0])'); p.flushTimers(2000); await checked;
  assert.equal(p.run('state.history[0].changes.find(c=>c.fields.credits).fields.credits.after[0].artist_id'),88);
  assert.deepEqual(p.json('state.history[0].changes.find(c=>c.fields.credits).fields.credits.before'),selected.fields.credits.before);
});

test('an additional album artist is linked in the player without repeating it as a track artist', async () => {
  const p=livePage(); await settle();
  p.run(`const multiArtistAlbum=state.details.get(state.albums[0].id);
    multiArtistAlbum.album_artists=[albumArtistEntries(multiArtistAlbum)[0],{id:'77',name:'Shared Guest'}];
    multiArtistAlbum.tracks[0].artist='Shared Guest'; multiArtistAlbum.tracks[0].artist_id=77;
    multiArtistAlbum.tracks[0].performers=[{id:77,name:'Shared Guest'}]; playTracks(multiArtistAlbum);`);
  assert.match(p.nodes.get('#player-additional-album-artists').innerHTML,/data-artist="Shared Guest"/);
  assert.equal(p.nodes.get('#player-track-line').hidden,true);
  assert.deepEqual(p.json('player.queue[0].album.album_artists.map(a=>a.name)'),[p.run('multiArtistAlbum.artist'),'Shared Guest']);
});

test('large playlist playback uses the selected row within the current page', async () => {
  const p=livePage(); await settle();
  p.run(`collectionsView.data={large:true,offset:10000,tracks:[101,102]};`);
  p.setFetch((url,options)=>{
    assert.equal(url,'/api/queue-tracks'); assert.deepEqual(JSON.parse(options.body).tracks,[101,102]);
    return {ok:true,json:async()=>({tracks:[101,102].map(id=>({id:String(id),title:'Track '+id,artist:'Artist',album:{id:'1',name:'Album',artist:'Artist'}}))})};
  });
  await p.click({'[data-playlist-position]':{dataset:{playlistPosition:'10001'},hasAttribute:key=>key==='data-playlist-position'}});
  assert.equal(p.run('player.queue[player.index].id'),'102');
  assert.equal(p.run('player.index'),1);
  assert.equal(p.nodes.get('#audio').src,'/api/stream/102?quality=128');
});

test('playlist shuffle mixes only the playback queue and ordinary Play restores the saved order', async () => {
  const p = livePage(); await settle();
  p.run('collectionsView.data = {id:"88", tracks:[101,102,103,104]}; Math.random = () => 0');
  p.setFetch((url, options) => {
    assert.equal(url, '/api/queue-tracks');
    const ids = JSON.parse(options.body).tracks;
    assert.deepEqual(ids, [101,102,103,104]);
    return {ok:true,json:async()=>({tracks:ids.map(id=>({id:String(id),title:'Track '+id,artist:'Artist',album:{id:'1',name:'Album',artist:'Artist'}}))})};
  });
  const history = p.history.length;
  await p.click({'[data-playlist-shuffle]':{hasAttribute:key=>key==='data-playlist-shuffle'}});
  assert.deepEqual(p.json('player.queue.map(t=>t.id)'), ['102','103','104','101']);
  assert.deepEqual(p.json('collectionsView.data.tracks'), [101,102,103,104]);
  assert.equal(p.run('player.index'), 0);
  assert.equal(p.nodes.get('#audio').src, '/api/stream/102?quality=128');
  assert.equal(p.run('encodedLocalQueue().shuffle'), true);
  const visited = [p.run('player.queue[player.index].id')];
  for (let i=1; i<4; i++) {
    await p.nodes.get('#audio').emit('ended');
    visited.push(p.run('player.queue[player.index].id'));
  }
  assert.deepEqual(visited, ['102','103','104','101']);
  assert.equal(p.history.length, history);
  assert.equal(p.run('state.history.length'), 0);
  await p.click({'[data-playlist-play]':{hasAttribute:()=>false}});
  assert.deepEqual(p.json('player.queue.map(t=>t.id)'), ['101','102','103','104']);
  assert.equal(p.run('player.shuffle'), false);
  assert.equal(p.nodes.get('#audio').src, '/api/stream/101?quality=128');
});

test('shuffle includes all positions of an ordinary playlist using bounded metadata reads', async () => {
  const p = livePage(); await settle();
  p.run('collectionsView.data = {id:"88",offset:100,tracks:Array.from({length:2100},(_,i)=>i+100)}; $("#now-playing-panel").hidden=true; Math.random=()=>0');
  const batches = [];
  p.setFetch((url, options) => {
    assert.equal(url, '/api/queue-tracks');
    const ids = JSON.parse(options.body).tracks; batches.push(ids);
    return {ok:true,json:async()=>({tracks:ids.map(id=>({id:String(id),title:'Track '+id,artist:'Artist',album:{id:'1',name:'Album',artist:'Artist'}}))})};
  });
  await p.click({'[data-playlist-shuffle]':{hasAttribute:key=>key==='data-playlist-shuffle'}});
  assert.deepEqual(batches.map(ids=>ids.length), [1000,1000,100]);
  assert.equal(p.run('player.queue.length'), 2100);
  assert.equal(p.run('new Set(player.queue.map(t=>t.id)).size'), 2100);
  assert.deepEqual(p.json('player.queue.map(t=>Number(t.id)).sort((a,b)=>a-b)'), batches.flat());
  assert.deepEqual(p.json('collectionsView.data.tracks'), batches.flat());
});

test('large playlist shuffle is explicitly limited to the current page and empty playlists disable it', async () => {
  const p = livePage(); await settle();
  p.run('state.screen="playlists"; collectionsView.playlist="88"; collectionsView.offset=10000; Math.random=()=>0');
  p.setFetch((url, options) => {
    if (url.startsWith('/api/playlists?')) return {ok:true,json:async()=>({id:'88',name:'Large',description:'',
      large:true,total:20002,offset:10000,tracks:[101,102],rows:[]})};
    assert.equal(url, '/api/queue-tracks');
    assert.deepEqual(JSON.parse(options.body).tracks, [101,102]);
    return {ok:true,json:async()=>({tracks:[101,102].map(id=>({id:String(id),title:'Track '+id,artist:'Artist',album:{id:'1',name:'Album',artist:'Artist'}}))})};
  });
  await p.run('renderCollections()');
  assert.match(p.nodes.get('#collections-page').innerHTML, /data-playlist-shuffle[^>]*>Shuffle this page/);
  assert.match(p.nodes.get('#collections-page').innerHTML, /Playback and shuffle use only this page/);
  await p.click({'[data-playlist-shuffle]':{hasAttribute:key=>key==='data-playlist-shuffle'}});
  assert.deepEqual(p.json('player.queue.map(t=>t.id)'), ['102','101']);
  p.setFetch(()=>({ok:true,json:async()=>({id:'88',name:'Empty',description:'',tracks:[],rows:[],total:0})}));
  await p.run('renderCollections()');
  assert.match(p.nodes.get('#collections-page').innerHTML, /data-playlist-shuffle disabled>Shuffle playlist/);
});

test('pending playlist shuffle cannot undo stopping, another Play, or a library or session replacement', async () => {
  for (const change of ['stopPlayer()', 'playTracks(state.details.get("2"))',
    'state.details=new Map(state.details)', 'state.connection.playback_session="another-session"']) {
    const p = livePage(); await settle();
    p.run('playTracks(state.details.get("1")); collectionsView.data={id:"88",tracks:[101,102]}');
    let finish;
    p.setFetch(url=>{
      assert.equal(url, '/api/queue-tracks');
      return new Promise(resolve=>{finish=resolve;});
    });
    const pending = p.click({'[data-playlist-shuffle]':{hasAttribute:key=>key==='data-playlist-shuffle'}});
    await settle(); p.run(change);
    const queue = p.json('player.queue'), source = p.nodes.get('#audio').src;
    finish({ok:true,json:async()=>({tracks:[101,102].map(id=>({id:String(id),title:'Track '+id,artist:'A',album:{id:'1',name:'Album',artist:'A'}}))})});
    await pending;
    assert.deepEqual(p.json('player.queue'), queue, change);
    assert.equal(p.nodes.get('#audio').src, source, change);
  }
});

test('the most recent playlist Play wins over delayed shuffle and remote controllers cannot start it', async () => {
  const p = livePage(); await settle();
  p.run('collectionsView.data={id:"88",tracks:[101,102]}; Math.random=()=>0');
  const response = {ok:true,json:async()=>({tracks:[101,102].map(id=>({id:String(id),title:'Track '+id,artist:'A',album:{id:'1',name:'Album',artist:'A'}}))})};
  let finish, calls=0;
  p.setFetch(url=>{
    assert.equal(url, '/api/queue-tracks');
    if (++calls===1) return new Promise(resolve=>{finish=resolve;});
    return response;
  });
  const pending = p.click({'[data-playlist-shuffle]':{hasAttribute:key=>key==='data-playlist-shuffle'}});
  await settle();
  await p.click({'[data-playlist-play]':{hasAttribute:()=>false}});
  finish(response); await pending;
  assert.deepEqual(p.json('player.queue.map(t=>t.id)'), ['101','102']);
  assert.equal(p.run('player.shuffle'), false);
  const queue = p.json('player.queue'), source = p.nodes.get('#audio').src, before = p.requests.length;
  p.run('queueSync.active=true; queueSync.allowed=false; queueSync.view={own:false,state:{role:"controller"}}');
  await p.click({'[data-playlist-shuffle]':{hasAttribute:key=>key==='data-playlist-shuffle'}});
  assert.equal(p.requests.length, before);
  assert.deepEqual(p.json('player.queue'), queue);
  assert.equal(p.nodes.get('#audio').src, source);
});

test('playlist rows follow playback when opened, paused, advanced and stopped without replacing the queue', async () => {
  const p = livePage(); await settle();
  p.run(`playTracks(state.details.get("1"));
    const playlistMarkerRows = [$("#playlist-marker-first"), $("#playlist-marker-second")];
    playlistMarkerRows.forEach((row, i) => row.dataset.row = player.queue[i].id);
    document.querySelectorAll = selector => selector === "[data-row]" ? playlistMarkerRows : [];
    state.screen = "playlists"; collectionsView.playlist = "88"; audio.currentTime = 37;`);
  const tracks = p.json('player.queue.slice(0, 2)');
  p.setFetch(url => {
    assert.match(url, /^\/api\/playlists\?id=88&offset=0$/);
    return {ok: true, json: async () => ({id: '88', name: 'Playlist', description: '',
      tracks: tracks.map(t => Number(t.id)), total: 2,
      rows: tracks.map((t, position) => ({...t, position, album_id: t.album.id, album: t.album.name}))})};
  });
  const queue = p.json('player.queue'), source = p.nodes.get('#audio').src, requests = p.requests.length;
  await p.run('renderCollections()');
  const history = p.history.length;
  const first = p.nodes.get('#playlist-marker-first'), second = p.nodes.get('#playlist-marker-second');
  const html = p.nodes.get('#collections-page').innerHTML;
  assert.match(html, /class="album-tracks album-tracklist track-results"/);
  assert.match(html, new RegExp(`<tr data-row="${tracks[0].id}">`));
  assert.match(html, /data-playlist-position="0"[^>]*>[\s\S]*?class="track-playing-icon"/);
  assert.equal(first.classList.contains('playing'), true);
  assert.equal(first.getAttribute('aria-current'), 'true');
  assert.equal(second.classList.contains('playing'), false);
  assert.deepEqual(p.json('player.queue'), queue);
  assert.equal(p.nodes.get('#audio').src, source);
  assert.equal(p.nodes.get('#audio').currentTime, 37);
  p.nodes.get('#audio').pause();
  assert.equal(first.classList.contains('playing'), false);
  assert.equal(first.getAttribute('aria-current'), undefined);
  await p.nodes.get('#audio').play();
  assert.equal(first.classList.contains('playing'), true);
  await p.nodes.get('#audio').emit('ended');
  assert.equal(first.classList.contains('playing'), false);
  assert.equal(second.classList.contains('playing'), true);
  assert.equal(second.getAttribute('aria-current'), 'true');
  p.run('stopPlayer()');
  assert.equal(second.classList.contains('playing'), false);
  assert.equal(second.getAttribute('aria-current'), undefined);
  assert.equal(p.history.length, history);
  assert.equal(p.requests.length - requests, 1,
    'Displaying and updating playback markers needs only the normal playlist read');
});

test('a large playlist page shows its playlist positions and applies the latest playback state after loading', async () => {
  const p = livePage(); await settle();
  p.run(`playTracks(state.details.get("1"));
    const pagedPlaylistRows = [$("#playlist-page-first"), $("#playlist-page-second")];
    pagedPlaylistRows.forEach((row, i) => row.dataset.row = player.queue[i].id);
    document.querySelectorAll = selector => selector === "[data-row]" ? pagedPlaylistRows : [];
    state.screen = "playlists"; collectionsView.playlist = "99"; collectionsView.offset = 10000;`);
  const tracks = p.json('player.queue.slice(0, 2)');
  let finish;
  p.setFetch(url => {
    assert.equal(url, '/api/playlists?id=99&offset=10000');
    return new Promise(resolve => { finish = resolve; });
  });
  const read = p.run('renderCollections()'); await settle();
  p.run('step(1)');
  p.nodes.get('#playlist-page-second').classList.remove('playing');
  finish({ok: true, json: async () => ({id: '99', name: 'Large', description: '', large: true,
    offset: 10000, total: 10002, tracks: tracks.map(t => Number(t.id)),
    rows: tracks.map((t, i) => ({...t, track: 9 - i, position: 10000 + i,
      album_id: t.album.id, album: t.album.name}))})});
  await read;
  const html = p.nodes.get('#collections-page').innerHTML;
  assert.match(html, /data-playlist-position="10000"[^>]*><span class="track-position" aria-hidden="true">10001<\/span>/);
  assert.match(html, /data-playlist-position="10001"[^>]*><span class="track-position" aria-hidden="true">10002<\/span>/);
  assert.equal(p.nodes.get('#playlist-page-first').classList.contains('playing'), false);
  assert.equal(p.nodes.get('#playlist-page-second').classList.contains('playing'), true);
  assert.equal(p.run('player.index'), 1);
  p.nodes.get('#audio').pause();
  p.setFetch(() => ({ok: true, json: async () => ({id: '99', name: 'Other page', description: '',
    large: true, offset: 0, total: 10002, tracks: [], rows: []})}));
  await p.run('renderCollections()');
  assert.equal(p.nodes.get('#playlist-page-second').classList.contains('playing'), false);
  assert.equal(p.nodes.get('#audio').paused, true);
});

test('bulk editing accepts albums sharing an additional album artist and keeps mixed credits opt-in', async () => {
  const p=livePage(); await settle();
  p.run(`const sharedIds=[state.albums[0].id,state.albums[2].id];
    for(const id of sharedIds) { const album=state.details.get(id);
      album.credits=[{artist_id:77,name:'Shared Guest',type:'artist',phrase:null}];
      album.album_artists=[albumArtistEntries(album)[0],{id:'77',name:'Shared Guest',rating:0}]; }
    state.albums=[...state.details.values()].map(summarize); state.artist='Shared Guest';`);
  await p.run('openEditor(sharedIds)');
  assert.equal(p.run('editing.bulk'),true);
  assert.equal(p.run('editing.originals.length'),2);
  assert.match(p.nodes.get('#editor-content').innerHTML,/Change additional album artists/);
  assert.match(p.nodes.get('#editor-content').innerHTML,/credit-editor disabled/);
});

test('the artist menu combines independent filter and sort choices and omits empty filters without library reads', async () => {
  const p=livePage(); await settle();
  p.run(`state.albums=[
    {...state.albums[0],id:'a',artist:'Alpha',artist_id:11,artist_image:'https://example.test/a'},
    {...state.albums[0],id:'b',artist:'Beta',artist_id:12,artist_image:''}];
    state.artistFavourites=new Set(); showArtistBrowse();
    $('#artists-browse-options').dataset.browseOptions='artists';`);
  const requests=p.requests.length, entries=p.history.length;
  p.run('openBrowseOptions($("#artists-browse-options"))');
  let html=p.nodes.get('#browse-options-menu').innerHTML;
  assert.match(html,/role="group" aria-label="Sort"/);
  assert.match(html,/role="group" aria-label="Show"/);
  assert.match(html,/data-browse-choice="filter:no_image"[^>]*>[\s\S]*?Without image · 1/);
  assert.doesNotMatch(html,/filter:favourites/);
  assert.equal(p.history.length,entries,'Opening does not add a history entry');
  p.run('chooseBrowseOption("filter:no_image")');
  assert.equal(p.nodes.get('#artists-filter').value,'no_image');
  p.run('openBrowseOptions($("#artists-browse-options")); chooseBrowseOption("sort:za")');
  assert.equal(p.nodes.get('#artists-sort').value,'za');
  assert.equal(p.nodes.get('#artists-filter').value,'no_image');
  assert.deepEqual(p.json('filteredArtistGroups().map(([name])=>name)'),['Beta']);
  p.run('openBrowseOptions($("#artists-browse-options"))');
  html=p.nodes.get('#browse-options-menu').innerHTML;
  assert.match(html,/aria-checked="true" data-browse-choice="sort:za"/);
  assert.match(html,/aria-checked="true" data-browse-choice="filter:no_image"/);
  assert.equal(p.requests.length,requests);
});

test('album menu counts merged albums in the current artist scope and keeps search separate from zero filters', async () => {
  const p=setPage(); await settle();
  p.run(`setArtist('Pink Floyd'); $('#search').value='no matches'; render();
    $('#albums-browse-options').dataset.browseOptions='albums'; openBrowseOptions($('#albums-browse-options'));`);
  const count=p.run('albumShelf().filter(a=>albumHasArtist(a,"Pink Floyd")).length');
  assert.match(p.nodes.get('#browse-options-menu').innerHTML,new RegExp(`All albums · ${count}`));
  assert.deepEqual(p.json('browseChoices.views.get("albums").filter(o=>o.key.startsWith("sort:")).map(o=>o.key)'),
    ['sort:artist','sort:artist_za','sort:title','sort:title_za','sort:random','sort:year','sort:newest','sort:rating_high','sort:rating_low','sort:uploaded_newest','sort:uploaded_oldest']);
  p.run(`chooseBrowseOption('sort:title_za'); $('#filter').value='cover';
    state.albums=state.albums.map(a=>({...a,no_cover:0})); render(); openBrowseOptions($('#albums-browse-options'));`);
  assert.doesNotMatch(p.nodes.get('#browse-options-menu').innerHTML,/filter:cover/);
  assert.equal(p.nodes.get('#filter').value,'cover','A selected filter survives results disappearing');
  assert.equal(p.nodes.get('#search').value,'no matches');
  p.run('chooseBrowseOption("filter:all")');
  assert.equal(p.nodes.get('#sort').value,'title_za');
  assert.equal(p.nodes.get('#filter').value,'all');
});

test('browse menus support keyboard focus, dismissal, navigation and stale-library guards without changing playback', async () => {
  const p=livePage(); await settle();
  p.run(`playTracks(state.details.get('1')); showArtistBrowse();
    const menuTrigger=$('#artists-browse-options'); menuTrigger.dataset.browseOptions='artists';
    const keyboardOptions=['sort:az','sort:za','filter:all'].map(key=>({dataset:{browseChoice:key},focus(){document.activeElement=this;},getAttribute:name=>name==='data-browse-choice'?key:null}));
    $('#browse-options-menu').querySelectorAll=()=>keyboardOptions;
    $('#browse-options-menu').querySelector=()=>keyboardOptions[0]; openBrowseOptions(menuTrigger);`);
  const source=p.nodes.get('#audio').src, queue=p.json('player.queue'), entries=p.history.length;
  let prevented=false;
  const keyEvent=key=>({key,target:{closest:selector=>selector==='#browse-options-menu'?{}:null},preventDefault(){prevented=true;this.defaultPrevented=true;}});
  await p.emitDocument('keydown',keyEvent('End'));
  assert.equal(p.run('document.activeElement.dataset.browseChoice'),'filter:all');
  await p.emitDocument('keydown',keyEvent('ArrowDown'));
  assert.equal(p.run('document.activeElement.dataset.browseChoice'),'sort:az');
  await p.emitDocument('keydown',keyEvent('Escape'));
  assert.equal(prevented,true); assert.equal(p.nodes.get('#browse-options-menu').hidden,true);
  assert.equal(p.run('document.activeElement===menuTrigger'),true);
  p.run('openBrowseOptions(menuTrigger)'); await p.click({});
  assert.equal(p.nodes.get('#browse-options-menu').hidden,true);
  assert.equal(p.history.length,entries);
  p.run('openBrowseOptions(menuTrigger); showScreen("albums")');
  assert.equal(p.nodes.get('#browse-options-menu').hidden,true);
  p.run('showArtistBrowse(); openBrowseOptions(menuTrigger); state.details=new Map(state.details); chooseBrowseOption("sort:za")');
  assert.equal(p.nodes.get('#artists-sort').value,'az');
  assert.equal(p.nodes.get('#audio').src,source); assert.deepEqual(p.json('player.queue'),queue);
});

test('removed metadata sorting falls back on history restore while combined artist choices survive Back', async () => {
  const p=livePage(); await settle();
  p.run(`showScreen('albums'); showRoute({screen:'albums'},{sort:'fewest'});`);
  assert.equal(p.nodes.get('#sort').value,'artist');
  p.run(`showArtistBrowse(); $('#artists-browse-options').dataset.browseOptions='artists';
    openBrowseOptions($('#artists-browse-options')); chooseBrowseOption('sort:rating_high');
    openBrowseOptions($('#artists-browse-options')); chooseBrowseOption('filter:no_image');`);
  const filter=p.nodes.get('#artists-filter').value;
  p.run('showScreen("albums")'); p.history.back(); await settle();
  assert.equal(p.nodes.get('#artists-filter').value,filter);
  assert.equal(p.nodes.get('#artists-sort').value,'rating_high');
  assert.match(p.nodes.get('#artists-browse-options').innerHTML,/Without image/);
});

function albumInformationReply(overrides = {}) {
  return {enabled:true, status:'ready', artist:'Pink Floyd', album:'Wish You Were Here',
    description:'Album background.', url:'https://www.theaudiodb.com/album/123',
    needs_lookup:false, ...overrides};
}

test('album information is off by default, lazy, escaped and cached without changing playback or history', async () => {
  const p = livePage(); await settle();
  p.run('state.connection.playback_session="album-info-session"');
  await p.run('openAlbum("1")');
  assert.equal(p.nodes.get('#album-information').hidden, true);
  assert.equal(p.requests.filter(r=>r.url==='/api/album-information').length, 0);
  p.run('playTracks(state.details.get("1"))');
  const src=p.nodes.get('#audio').src, queue=p.json('player.queue'), history=p.history.length;
  let reads=0, lookups=0, finish;
  p.setFetch((url,options)=>{
    assert.equal(url,'/api/album-information');
    const body=JSON.parse(options.body);
    assert.equal(body.album_id,'1'); assert.equal(body.artist,'Pink Floyd');
    assert.equal(body.album,p.run('state.albums[0].name'));
    assert.equal(body.session,'album-info-session');
    if(!body.lookup){reads++;return {ok:true,json:async()=>({enabled:true,status:'not_cached',needs_lookup:true})};}
    lookups++; return new Promise(resolve=>{finish=resolve;});
  });
  p.run('applyAlbumInformationSettings({album_information:true})'); await settle();
  assert.equal(reads,1); assert.equal(lookups,1);
  assert.match(p.nodes.get('#album-information').innerHTML,/Loading album information/);
  finish({ok:true,json:async()=>albumInformationReply({description:'A <script>bad()<\/script> & B.\n\nSecond paragraph.'})}); await settle();
  const html=p.nodes.get('#album-information').innerHTML;
  assert.match(html,/About this album/); assert.match(html,/TheAudioDB/);
  assert.match(html,/&lt;script&gt;bad\(\)&lt;\/script&gt; &amp; B/);
  assert.doesNotMatch(html,/<script>/); assert.match(html,/Second paragraph/); assert.match(html,/Saved on this computer/);
  p.run('render(); renderAlbumInformation()'); await settle();
  assert.equal(reads,1); assert.equal(lookups,1);
  assert.equal(p.nodes.get('#audio').src,src); assert.equal(p.nodes.get('#audio').paused,false);
  assert.deepEqual(p.json('player.queue'),queue);
  assert.equal(p.history.length,history); assert.equal(p.run('state.history.length'),0);
});

test('album text keeps its disclosure and source through refresh failures and explicit retries', async () => {
  const p=livePage(); await settle(); await p.run('openAlbum("1")');
  let finish, lookups=0;
  p.setFetch((url,options)=>{
    const body=JSON.parse(options.body);
    if (!body.lookup) return {ok:true,json:async()=>albumInformationReply({description:'Stored album text.',needs_lookup:true})};
    lookups++; return new Promise(resolve=>{finish=resolve;});
  });
  p.run('applyAlbumInformationSettings({album_information:true})'); await settle();
  const panel=p.nodes.get('#album-information');
  assert.match(panel.innerHTML,/Stored album text/);
  await p.emitDocument('toggle',{target:{isConnected:true,open:true,matches:s=>s==='#album-information details'}});
  finish({ok:false,status:429,json:async()=>({error:'TheAudioDB is busy.',retry_after:60})}); await settle();
  assert.match(panel.innerHTML,/<details open/);
  assert.match(panel.innerHTML,/Stored album text/);
  assert.match(panel.innerHTML,/data-album-information-retry disabled/);
  const requests=p.requests.length;
  await p.click({'[data-album-information-retry]':{}});
  assert.equal(p.requests.length,requests);
  p.run('albumInformation.entries.values().next().value.retryAt=Date.now()-1; renderAlbumInformation()');
  assert.match(panel.innerHTML,/data-album-information-retry>Try again/);
  await p.click({'[data-album-information-retry]':{}}); await settle();
  assert.equal(lookups,2); assert.match(panel.innerHTML,/Stored album text/);
  finish({ok:true,json:async()=>albumInformationReply({description:'Updated album text.'})}); await settle();
  assert.match(panel.innerHTML,/<details open/); assert.match(panel.innerHTML,/Updated album text/);
  assert.doesNotMatch(panel.innerHTML,/Try again|is busy/);
});

test('album information never starts provider lookups after leaving, disabling or replacing its session', async () => {
  for(const change of ['navigate','disable','replace','session','identity']) {
    const p=livePage(); await settle(); await p.run('openAlbum("1")'); let finish;
    p.setFetch(()=>new Promise(resolve=>{finish=resolve;}));
    p.run('applyAlbumInformationSettings({album_information:true})'); await settle();
    if(change==='navigate') p.run('showScreen("albums")');
    else if(change==='disable') p.run('applyAlbumInformationSettings({album_information:false})');
    else if(change==='replace') p.run('useLocal(demoLibrary(),"demo"); render()');
    else if(change==='session') p.run('state.connection.playback_session="changed"');
    else p.run('state.albums[0].name="Renamed album"');
    finish({ok:true,json:async()=>albumInformationReply({description:'Wrong album text.',needs_lookup:true})}); await settle();
    assert.doesNotMatch(p.nodes.get('#album-information').innerHTML,/Wrong album text/);
    assert.equal(p.requests.filter(r=>r.url==='/api/album-information'&&JSON.parse(r.options.body).lookup).length,0);
  }
});

test('a late provider response cannot repaint a different album and Back reuses valid stored text', async () => {
  const p=livePage(); await settle(); await p.run('openAlbum("1")');
  let finish;
  p.setFetch((url,options)=>{
    const body=JSON.parse(options.body);
    if(body.album_id!=='1') return {ok:true,json:async()=>albumInformationReply({status:'missing',description:''})};
    if(!body.lookup) return {ok:true,json:async()=>({enabled:true,needs_lookup:true})};
    return new Promise(resolve=>{finish=resolve;});
  });
  p.run('applyAlbumInformationSettings({album_information:true})'); await settle();
  await p.run('openAlbum(state.albums[2].id)'); await settle();
  finish({ok:true,json:async()=>albumInformationReply({description:'First album text.'})}); await settle();
  assert.doesNotMatch(p.nodes.get('#album-information').innerHTML,/First album text/);
  const remoteReads=()=>p.requests.filter(r=>!r.url.startsWith('/api/lyrics/cache?')).length;
  const requests=remoteReads();
  p.history.back(); await settle();
  assert.match(p.nodes.get('#album-information').innerHTML,/First album text/);
  assert.equal(remoteReads(),requests,'Back may restore the local lyrics cache without repeating provider reads');
});

test('album information recovers only the visible same album after a metadata cache replacement', async () => {
  for (const visible of [true,false]) {
    const p=livePage(); await settle(); await p.run('openAlbum("1")');
    let finish, reads=0;
    p.setFetch(()=>{
      reads++;
      if(reads===1) return new Promise(resolve=>{finish=resolve;});
      return {ok:true,json:async()=>albumInformationReply({description:'Fresh cached text.'})};
    });
    p.run('applyAlbumInformationSettings({album_information:true})'); await settle();
    p.run('state.details=new Map(state.details)');
    if (!visible) p.run('showScreen("albums")');
    finish({ok:true,json:async()=>albumInformationReply({description:'Stale reply.'})}); await settle();
    assert.equal(reads,visible?2:1);
    assert.doesNotMatch(p.nodes.get('#album-information').innerHTML,/Stale reply/);
    if(visible) assert.match(p.nodes.get('#album-information').innerHTML,/Fresh cached text/);
  }
});

test('Settings saves album information independently without scanning or enabling biographies or 1001 Albums', async () => {
  const p=livePage(); await settle();
  p.run('lookup.sources=[{name:"theaudiodb",label:"TheAudioDB",enabled:true}]; openSettings()');
  assert.match(p.nodes.get('#settings-content').innerHTML,/name="album_information" > Show album information/);
  p.setFetch((url,options)=>({ok:true,json:async()=>({sources:[],auto_lookup:false,...JSON.parse(options.body)})}));
  await p.run('saveSettings({elements:{auto_lookup:{checked:false},auto_updates:{checked:false},album_information:{checked:true}},querySelectorAll:()=>[]})');
  assert.equal(p.run('albumInformation.enabled'),true);
  assert.equal(p.run('artistProfile.enabled'),false);
  assert.equal(p.run('albumGuide.enabled'),false);
  assert.equal(p.requests.filter(r=>r.url==='/api/album-information').length,0);
});

test('missing album text stays compact, uncertain matches stay unresolved and unsafe links are excluded', async () => {
  for (const status of ['missing','unavailable','ambiguous','ready']) {
    const p=livePage(); await settle(); await p.run('openAlbum("1")');
    p.setFetch(()=>({ok:true,json:async()=>albumInformationReply({status,url:'javascript:bad()'})}));
    p.run('applyAlbumInformationSettings({album_information:true})'); await settle();
    const html=p.nodes.get('#album-information').innerHTML;
    assert.doesNotMatch(html,/javascript:/);
    if(status==='ready') assert.match(html,/href="https:\/\/www.theaudiodb.com\/"/);
    else {assert.doesNotMatch(html,/<details/);assert.match(html,/No matching album|Album found on TheAudioDB|More than one album/);}
  }
});


const localAlbumReference = {id:1,album:'Reference album',artist:'Reference artist'};
const localAlbumNote = {...localAlbumReference,text:'Preferred 1001 text.',source_url:'https://en.wikipedia.org/wiki/Example'};
function setLocalAlbumText(p) {
  p.run(`guideNoteAlbums.details=state.details;
    guideNoteAlbums.entries.set(guideNoteAlbumKey(albumInformationSelection()),{loading:false,entries:[${JSON.stringify(localAlbumReference)}]});
    guideNotes.data=new Map([[1,${JSON.stringify(localAlbumNote)}]]);`);
}

test('1001 album text is available with both discovery and AudioDB disabled without any analysis or external lookup', async () => {
  const p=livePage(); await settle();
  p.setAlbumNotesFetch(()=>({ok:true,json:async()=>({entries:[localAlbumReference]})}));
  p.setNotesFetch(()=>({ok:true,json:async()=>({schema:1,entries:[localAlbumNote]})}));
  p.run('playTracks(state.details.get("1"))');
  const src=p.nodes.get('#audio').src, queue=p.json('player.queue');
  await p.run('openAlbum("1")'); await settle();
  assert.equal(p.run('albumGuide.enabled'),false);
  assert.equal(p.run('albumInformation.enabled'),false);
  assert.equal(p.run('albumGuide.data'),null);
  assert.equal(p.nodes.get('#show-album-guide').hidden,true);
  assert.match(p.nodes.get('#album-guide-notes').innerHTML,/Preferred 1001 text/);
  assert.match(p.nodes.get('#album-guide-notes').innerHTML,/Wikipedia contributors/);
  assert.match(p.nodes.get('#album-guide-notes').innerHTML,/CC BY-SA 4.0/);
  assert.equal(p.nodes.get('#album-information').hidden,true);
  assert.equal(p.requests.filter(r=>r.url==='/api/album-guide'||r.url.includes('/analyse')||r.url==='/api/album-information').length,0);
  assert.deepEqual(p.json('player.queue'),queue); assert.equal(p.nodes.get('#audio').src,src);
  assert.equal(p.run('state.history.length'),0);
  const count=p.requests.length, history=p.history.length;
  p.run('renderAlbumView(); renderGuideAlbumNotes()'); await settle();
  assert.equal(p.requests.length,count); assert.equal(p.history.length,history);
});

test('optional AudioDB waits for the visited-album match and bundled text even with discovery off', async () => {
  const p=livePage(); await settle();
  let matchReady, notesReady;
  p.setAlbumNotesFetch(()=>new Promise(resolve=>{matchReady=resolve;}));
  p.setNotesFetch(()=>new Promise(resolve=>{notesReady=resolve;}));
  p.run('applyAlbumInformationSettings({album_information:true})'); await p.run('openAlbum("1")'); await settle();
  assert.equal(p.nodes.get('#album-information').hidden,true);
  assert.equal(p.requests.filter(r=>r.url==='/api/album-information').length,0);
  p.run('applyAlbumGuideSettings({album_guide:false})');
  matchReady({ok:true,json:async()=>({entries:[localAlbumReference]})}); await settle();
  assert.equal(typeof notesReady,'function');
  assert.equal(p.requests.filter(r=>r.url==='/api/album-information').length,0);
  notesReady({ok:true,json:async()=>({schema:1,entries:[localAlbumNote]})}); await settle();
  assert.match(p.nodes.get('#album-guide-notes').innerHTML,/Preferred 1001 text/);
  assert.equal(p.nodes.get('#album-information').hidden,true);
  assert.equal(p.requests.filter(r=>r.url==='/api/album-information').length,0);
  assert.equal(p.requests.filter(r=>r.url==='/api/album-guide'||r.url.includes('/analyse')).length,0);
});

test('albums without a valid local text still use optional AudioDB and only send the chosen identity', async () => {
  for(const fixture of ['unmatched','missing-note','wrong-title','wrong-artist']) {
    const p=livePage(); await settle();
    p.setAlbumNotesFetch(url=>{
      assert.equal(new URL('http://localhost'+url).searchParams.get('album_id'),'1');
      return {ok:true,json:async()=>({entries:fixture==='unmatched'?[]:[localAlbumReference]})};
    });
    const note={...localAlbumNote};
    if(fixture==='wrong-title')note.album='Another title';
    if(fixture==='wrong-artist')note.artist='Another artist';
    p.setNotesFetch(()=>({ok:true,json:async()=>({schema:1,entries:fixture==='missing-note'?[]:[note]})}));
    p.setFetch(url=>{assert.equal(url,'/api/album-information');return {ok:true,json:async()=>albumInformationReply()};});
    p.run('applyAlbumInformationSettings({album_information:true})'); await p.run('openAlbum("1")'); await settle();
    assert.equal(p.nodes.get('#album-guide-notes').hidden,true);
    assert.equal(p.nodes.get('#album-information').hidden,false);
    assert.match(p.nodes.get('#album-information').innerHTML,/Album background/);
    assert.equal(p.requests.filter(r=>r.url==='/api/album-information').length,1);
  }
});

test('local identity or text read errors permit optional AudioDB without starting a guide analysis', async () => {
  for(const fail of ['match','notes']) {
    const p=livePage(); await settle();
    p.setAlbumNotesFetch(()=>fail==='match'
      ? {ok:false,status:500,json:async()=>({error:'Local identity unavailable.'})}
      : {ok:true,json:async()=>({entries:[localAlbumReference]})});
    p.setFetch(url=>{assert.equal(url,'/api/album-information');return {ok:true,json:async()=>albumInformationReply()};});
    p.setNotesFetch(()=>({ok:false,status:500,json:async()=>({error:'Bundled notes unavailable.'})}));
    p.run('applyAlbumInformationSettings({album_information:true})'); await p.run('openAlbum("1")'); await settle();
    assert.equal(p.nodes.get('#album-information').hidden,false);
    assert.match(p.nodes.get('#album-information').innerHTML,/Album background/);
    assert.equal(p.requests.filter(r=>r.url==='/api/album-information').length,1);
    assert.equal(p.requests.filter(r=>r.url==='/api/album-guide'||r.url.includes('/analyse')).length,0);
  }
});

test('local text arriving during an AudioDB read or lookup hides late text, retry and further lookups', async () => {
  for(const stage of ['cache','lookup']) {
    const p=livePage(); await settle(); await p.run('openAlbum("1")');
    let finish;
    p.setFetch((url,options)=>{
      assert.equal(url,'/api/album-information');
      if(stage==='lookup'&&!JSON.parse(options.body).lookup)return {ok:true,json:async()=>({enabled:true,needs_lookup:true})};
      return new Promise(resolve=>{finish=resolve;});
    });
    p.run('applyAlbumInformationSettings({album_information:true})'); await settle();
    const count=p.requests.length;
    setLocalAlbumText(p); p.run('renderGuideAlbumNotes()');
    assert.equal(p.nodes.get('#album-information').hidden,true);
    finish({ok:true,json:async()=>albumInformationReply({description:'Late AudioDB text.',needs_lookup:stage==='cache'})}); await settle();
    p.run('renderAlbumView()'); await p.click({'[data-album-information-retry]':{}}); await settle();
    assert.equal(p.requests.length,count);
    assert.equal(p.nodes.get('#album-information').hidden,true);
    assert.equal(p.nodes.get('#album-information').innerHTML,'');
    assert.match(p.nodes.get('#album-guide-notes').innerHTML,/Preferred 1001 text/);
  }
});

test('local text priority survives Back and discovery setting changes without fetching or losing expansion', async () => {
  const p=livePage(); await settle();
  p.setAlbumNotesFetch(()=>({ok:true,json:async()=>({entries:[localAlbumReference]})}));
  p.setNotesFetch(()=>({ok:true,json:async()=>({schema:1,entries:[localAlbumNote]})}));
  await p.run('openAlbum("1")'); await settle();
  p.run('guideNotes.open.add(1); guideDisplay.matching=false; applyAlbumInformationSettings({album_information:true}); applyAlbumGuideSettings({album_guide:true}); showScreen("albums")');
  const remoteReads=()=>p.requests.filter(r=>!r.url.startsWith('/api/lyrics/cache?')).length;
  const count=remoteReads();
  p.history.back(); await settle();
  assert.match(p.nodes.get('#album-guide-notes').innerHTML,/<details[^>]* open>/);
  assert.match(p.nodes.get('#album-guide-notes').innerHTML,/Preferred 1001 text/);
  p.run('applyAlbumGuideSettings({album_guide:false})'); await settle();
  assert.equal(remoteReads(),count,'Local lyrics-cache restoration does not fetch album background text');
  assert.equal(p.nodes.get('#album-guide-notes').hidden,false);
  assert.equal(p.nodes.get('#album-information').hidden,true);
  assert.equal(p.requests.filter(r=>r.url==='/api/album-information').length,0);
});

test('source priority rechecks only the visited album after a metadata-only cache replacement', async () => {
  const p=livePage(); await settle(); await p.run('openAlbum("1")');
  setLocalAlbumText(p); p.run('applyAlbumInformationSettings({album_information:true}); renderGuideAlbumNotes()');
  let release;
  p.setAlbumNotesFetch(url=>{
    assert.ok(url.startsWith('/api/album-guide/album?'));
    return new Promise(resolve=>{release=resolve;});
  });
  p.run('state.details=new Map(state.details); renderAlbumInformation()'); await settle();
  assert.equal(typeof release,'function'); assert.equal(p.nodes.get('#album-information').hidden,true);
  release({ok:true,json:async()=>({entries:[localAlbumReference]})}); await settle();
  assert.match(p.nodes.get('#album-guide-notes').innerHTML,/Preferred 1001 text/);
  assert.equal(p.nodes.get('#album-information').hidden,true);
  assert.equal(p.requests.filter(r=>r.url==='/api/album-information'||r.url==='/api/album-guide').length,0);
});

test('late per-album background matches cannot load text or repaint after navigation, replacement or a new session', async () => {
  for(const change of ['navigate','replace','session','rename']) {
    const p=livePage(); await settle(); let finish;
    p.setAlbumNotesFetch(()=>new Promise(resolve=>{finish=resolve;}));
    await p.run('openAlbum("1")'); await settle();
    if(change==='navigate')p.run('showScreen("albums")');
    else if(change==='replace')p.run('useLocal(demoLibrary(),"demo"); render()');
    else if(change==='session')p.run('state.connection.playback_session="other"');
    else p.run('state.albums[0].name="Different album"');
    const count=p.requests.length;
    finish({ok:true,json:async()=>({entries:[localAlbumReference]})}); await settle();
    assert.equal(p.requests.length,count);
    assert.doesNotMatch(p.nodes.get('#album-guide-notes')?.innerHTML || '',/Preferred 1001 text/);
  }
});

test('Mambo! is found with its punctuation but missing English text is distinguished from a missing album', async () => {
  const p=livePage(); await settle();
  p.run('Object.assign(state.albums[0],{name:"Mambo!",artist:"Yma Sumac"}); Object.assign(state.details.get("1"),{name:"Mambo!",artist:"Yma Sumac"})');
  await p.run('openAlbum("1")');
  p.setFetch((url,options)=>{
    assert.equal(JSON.parse(options.body).album,'Mambo!');
    assert.equal(JSON.parse(options.body).artist,'Yma Sumac');
    return {ok:true,json:async()=>albumInformationReply({status:'unavailable',artist:'Yma Sumac',album:'Mambo!',description:'',url:'https://www.theaudiodb.com/album/2309687'})};
  });
  p.run('applyAlbumInformationSettings({album_information:true})'); await settle();
  const html=p.nodes.get('#album-information').innerHTML;
  assert.match(html,/Album found on TheAudioDB, but no English background text is available/);
  assert.match(html,/href="https:\/\/www.theaudiodb.com\/album\/2309687"/);
  assert.doesNotMatch(html,/No matching album|<details/);
});

function editorArtistInput(p, value = "") {
  const input = artistEditorForm(p, value), attributes = new Map();
  Object.assign(input, {name: "artist", dataset: {}, isConnected: true,
    setAttribute: (name, value) => attributes.set(name, value),
    removeAttribute: name => attributes.delete(name), getAttribute: name => attributes.get(name),
    getBoundingClientRect: () => ({left: 100, right: 400, top: 150, bottom: 190, width: 300}),
    focus() { p.nodes.get("#metadata-form").focused = input; },
    dispatchEvent: event => p.emitDocument(event.type, {target: input}),
    matches: selector => selector === "[data-artist-suggestions]",
    closest: selector => selector === "#metadata-form" ? p.nodes.get("#metadata-form") : null});
  return input;
}

test("artist choices reuse loaded names, bound the visible list and preserve exact punctuation", async () => {
  const p = livePage(); await settle();
  p.run(`state.artistNames = [...Array.from({length: 10000}, (_, i) => 'Artist ' + i),
    'Kate Bush', 'Kate Bush', 'Earth; Wind & Fire', '<Guest "Artist">', 'Last-only Performer'];
    playTracks(state.details.get(state.albums[0].id))`);
  await p.run("openEditor([state.albums[0].id])");
  const input = editorArtistInput(p), list = p.nodes.get("#editor-artist-names");
  const count = p.requests.length, source = p.nodes.get("#audio").src, queue = p.json("player.queue");
  await p.emitDocument("focusin", {target: input});
  assert.equal([...list.innerHTML.matchAll(/role="option"/g)].length, 40);
  assert.deepEqual(p.json("[...editing.dirty]"), [], "Opening suggestions cannot alter the draft");
  input.value = "last-only";
  await p.emitDocument("focusin", {target: input});
  assert.match(list.innerHTML, />Last-only Performer<\/button>/);
  input.value = "EARTH;";
  await p.emitDocument("focusin", {target: input});
  assert.match(list.innerHTML, />Earth; Wind &amp; Fire<\/button>/);
  input.value = "guest";
  await p.emitDocument("focusin", {target: input});
  assert.match(list.innerHTML, />&lt;Guest &quot;Artist&quot;&gt;<\/button>/);
  input.value = "kate bush";
  await p.emitDocument("focusin", {target: input});
  assert.equal([...list.innerHTML.matchAll(/role="option"/g)].length, 1);
  assert.match(list.innerHTML, />Kate Bush<\/button>/);
  assert.equal(p.requests.length, count, "Typing/focusing makes no library or provider request");
  assert.deepEqual(p.json("player.queue"), queue); assert.equal(p.nodes.get("#audio").src, source);
  assert.equal(p.nodes.get("#audio").paused, false); assert.equal(p.run("state.history.length"), 0);
});

test("existing artist selection and new names remain reviewed drafts, with disabled fields untouched", async () => {
  const p = livePage(); await settle();
  p.run('state.artistNames = ["Kate Bush"]');
  await p.run("openEditor([state.albums[0].id])");
  await settle();
  const input = editorArtistInput(p, "Kate Bush"), count = p.requests.length;
  await p.emitDocument("input", {target: input});
  assert.equal(p.requests.length, count);
  p.run("buildReview()");
  assert.deepEqual(p.json("pending.changes.map(c => [c.kind, c.fields.artist?.after])"), [["album", "Kate Bush"]]);
  assert.doesNotMatch(p.nodes.get("#review-warnings").innerHTML, /New artist in iBroadcast/);
  assert.ok(p.requests.slice(count).every(r => r.url === "/api/account-settings" && !r.options?.method));
  input.value = "A new handwritten artist";
  await p.emitDocument("input", {target: input});
  assert.equal(input.value, "A new handwritten artist");
  assert.match(p.nodes.get("#editor-artist-names").innerHTML, /No existing artist matches/);
  p.run("buildReview()");
  assert.match(p.nodes.get("#review-warnings").innerHTML, /New artist in iBroadcast/);
  assert.ok(p.requests.slice(count).every(r => r.url === "/api/account-settings" && !r.options?.method), "Only the normal review's account settings read is allowed");
  p.run("resetEditorArtistChoices(); editing.dirty.clear()");
  input.disabled = true;
  await p.emitDocument("focusin", {target: input});
  assert.equal(p.nodes.get("#editor-artist-names").innerHTML, "");
  assert.deepEqual(p.json("[...editing.dirty]"), []);
});

test("artist choice names are discarded on close and library replacement", async () => {
  const p = livePage(); await settle();
  p.run('state.artistNames = ["Old account only"]');
  await p.run("openEditor([state.albums[0].id])");
  const input = editorArtistInput(p, "account");
  await p.emitDocument("focusin", {target: input});
  assert.match(p.nodes.get("#editor-artist-names").innerHTML, /Old account only/);
  p.run('state.artistNames = ["New account only"]');
  await p.emitDocument("focusin", {target: input});
  assert.doesNotMatch(p.nodes.get("#editor-artist-names").innerHTML, /Old account/);
  assert.match(p.nodes.get("#editor-artist-names").innerHTML, /New account only/);
  await p.nodes.get("#editor").emit("close");
  assert.equal(p.nodes.get("#editor-artist-names").innerHTML, "");
  assert.equal(p.run("editorArtistChoices.values.length"), 0);
  p.run('useLocal(demoLibrary(), "demo")');
  assert.equal(p.nodes.get("#editor-artist-names").innerHTML, "");
  assert.equal(p.run("editorArtistChoices.values.length"), 0);
});

test("album, additional-credit and track-artist fields share suggestions without changing credit IDs", async () => {
  const p = livePage(); await settle();
  await p.run("openEditor([state.albums[0].id])");
  assert.match(p.nodes.get("#editor-content").innerHTML, /name="artist"[^>]*aria-controls="editor-artist-names"[^>]*data-artist-suggestions/);
  assert.match(p.run('creditRows([{artist_id:77,name:"Guest",type:"artist",phrase:null}], true)'),
    /data-credit-name[^>]*aria-controls="editor-artist-names"[^>]*data-artist-suggestions/);
  p.run('const CSS = {escape: value => String(value)}; $("#track-inline").scrollIntoView = () => {}');
  p.run("editTrack(String(editing.originals[0].tracks[0].id))");
  assert.match(p.nodes.get("#track-inline").innerHTML, /data-key="artist"[^>]*aria-controls="editor-artist-names"[^>]*data-artist-suggestions/);
  assert.doesNotMatch(p.nodes.get("#track-inline").innerHTML, /data-key="title"[^>]*data-artist-suggestions/);
  p.run(`const untouchedCredit = {artist_id:77,name:'Guest',type:'artist',phrase:null};
    const unchangedRow = {dataset:{original:JSON.stringify(untouchedCredit)}, querySelector: selector =>
      ({value:selector === '[data-credit-name]' ? 'Guest' : selector === '[data-credit-role]' ? 'artist' : ''})};
    const unchangedCreditEditor = {querySelector:()=>null,querySelectorAll:()=>[unchangedRow]};`);
  assert.deepEqual(p.json("readCredits(unchangedCreditEditor)"), [{artist_id:77,name:"Guest",type:"artist",phrase:null}]);
});

test("artist choices support keyboard selection and dismissal, rejecting stale draft results", async () => {
  const p = livePage(); await settle();
  p.run('state.artistNames = ["Unique existing artist"]');
  await p.run("openEditor([state.albums[0].id])");
  const input = editorArtistInput(p, "Unique"), menu = p.nodes.get("#editor-artist-names");
  await p.emitDocument("focusin", {target: input});
  p.run('$("#editor-artist-choice-0").scrollIntoView = () => {}');
  const keys = [];
  const key = async value => p.emitDocument("keydown", {target: input, key: value,
    preventDefault() { keys.push(value); }, stopPropagation() { keys.push("stopped"); }});
  await key("ArrowDown");
  assert.equal(input.getAttribute("aria-activedescendant"), "editor-artist-choice-0");
  assert.equal(input.value, "Unique", "Highlighting must not replace the text");
  await key("Enter");
  assert.equal(input.value, "Unique existing artist");
  assert.equal(menu.hidden, true); assert.equal(input.getAttribute("aria-expanded"), "false");
  assert.equal(p.run('editing.dirty.has("artist")'), true);
  await p.emitDocument("focusin", {target: input});
  await key("Escape");
  assert.ok(keys.includes("stopped")); assert.equal(p.nodes.get("#editor").open, true);
  assert.equal(menu.hidden, true);
  await p.emitDocument("focusin", {target: input});
  await key("Tab"); assert.ok(!keys.includes("Tab"), "Tab must keep normal focus navigation");
  input.value = "Unique";
  await p.emitDocument("focusin", {target: input});
  p.run("state.details = new Map(state.details)");
  p.run("chooseEditorArtist(0)");
  assert.equal(input.value, "Unique", "A replaced library invalidates the shown choices");
  assert.equal(menu.hidden, true);
});

function editorLabelInput(p, kind, values = [], value = "") {
  const input = editorArtistInput(p, value), chips = {innerHTML: ""}, error = {textContent: ""};
  input.name = ""; input.dataset.editorChoiceKind = kind;
  const key = kind === "composer" ? "composers" : "genres";
  const field = {dataset: {genres: key, noun: kind, value: JSON.stringify(values), ordered: kind === "composer" ? "0" : "1"},
    classList: {contains: () => input.disabled, add() {}, remove() {}},
    querySelector: selector => selector === ".genre-chips" ? chips : selector === "[data-genre-error]" ? error : input};
  input.closest = selector => selector === ".genre-input input" ? input : selector === ".genre-input" ? field
    : selector === "#metadata-form" ? p.nodes.get("#metadata-form") : null;
  const form = p.nodes.get("#metadata-form");
  form.querySelector = selector => selector === `[data-genres="${key}"]` ? field : null;
  p.run('const CSS = {escape: value => String(value)}; $("#editor-artist-choice-0").scrollIntoView = () => {}');
  return {input, field, error, chips};
}

function labelChoiceKey(p, input, key) {
  return p.emitDocument("keydown", {target: input, key, defaultPrevented: false,
    preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}});
}

test("genre and composer choices use separate exact catalogues with bounded lists and no extra requests", async () => {
  const p = livePage(); await settle();
  p.run(`state.editorNames = {genres:[...Array.from({length:10000},(_,i)=>'Style '+i), 'Pop;Rock', 'Jazz / Blues'],
    composers:['Bach; Handel','Existing composer']}; state.artistNames=['Not a composer'];`);
  await p.run("openEditor([state.albums[0].id])");
  const {input, field} = editorLabelInput(p, "genre"), menu = p.nodes.get("#editor-artist-names");
  const count = p.requests.length;
  await p.emitDocument("focusin", {target: input});
  assert.equal([...menu.innerHTML.matchAll(/role="option"/g)].length, 40);
  assert.doesNotMatch(menu.innerHTML, /Existing composer|Not a composer/);
  input.value = "pop;";
  await p.emitDocument("focusin", {target: input});
  assert.deepEqual(p.json("editorArtistChoices.results"), ["Pop;Rock"]);
  p.run("chooseEditorArtist(0)");
  assert.deepEqual(JSON.parse(field.dataset.value), ["Pop;Rock"], "Selecting a stored label must not split its semicolon");
  assert.equal(input.value, "");
  input.dataset.editorChoiceKind = "composer"; field.dataset.noun = "composer";
  input.value = "Existing composer";
  await p.emitDocument("focusin", {target: input});
  assert.deepEqual(p.json("editorArtistChoices.results"), ["Existing composer"]);
  assert.equal(menu.getAttribute("aria-label"), "Existing composers");
  assert.equal(p.requests.length, count);
});

test("Enter selects the highlighted full genre once, and the result still needs review", async () => {
  const p = livePage(); await settle();
  p.run('state.editorNames = {genres:["Progressive Rock"],composers:[]}');
  await p.run("openEditor([state.albums[0].id])");
  const {input, field} = editorLabelInput(p, "genre", ["Rock"], "Pro");
  const count = p.requests.length;
  await p.emitDocument("focusin", {target: input});
  await labelChoiceKey(p, input, "ArrowDown");
  await labelChoiceKey(p, input, "Enter");
  assert.deepEqual(JSON.parse(field.dataset.value), ["Rock", "Progressive Rock"]);
  assert.equal(input.value, ""); assert.equal(p.nodes.get("#editor-artist-names").hidden, true);
  assert.equal(p.run('editing.dirty.has("genres")'), true);
  assert.equal(p.requests.length, count);
  p.run("buildReview()");
  assert.ok(p.json("pending.changes").every(c => c.kind === "track" && JSON.stringify(c.fields.genres.after) === '["Rock","Progressive Rock"]'));
  assert.equal(p.requests.length, count, "Reviewing genres must not write or reload tracks");
});

test("new genre typing keeps Enter, semicolon, validation and explicit split behavior", async () => {
  const p = livePage(); await settle();
  await p.run("openEditor([state.albums[0].id])");
  const {input, field, error} = editorLabelInput(p, "genre", [], "My new genre");
  await labelChoiceKey(p, input, "Enter");
  input.value = "Another new genre";
  await labelChoiceKey(p, input, ";");
  assert.deepEqual(JSON.parse(field.dataset.value), ["My new genre", "Another new genre"]);
  input.value = "x".repeat(201);
  await labelChoiceKey(p, input, "Enter");
  assert.equal(input.value.length, 201); assert.match(error.textContent, /200 characters/);
  field.dataset.value = JSON.stringify(Array.from({length:20},(_,i)=>`Genre ${i}`));
  input.value = "One more";
  await labelChoiceKey(p, input, ";");
  assert.equal(input.value, "One more"); assert.equal(JSON.parse(field.dataset.value).length, 20);
  assert.match(error.textContent, /20 labels/);
  assert.deepEqual(p.json('splitGenres(["Pop;Rock"])'), ["Pop", "Rock"]);
  input.disabled = true;
  p.run("resetEditorArtistChoices()");
  await p.emitDocument("focusin", {target: input});
  assert.equal(p.nodes.get("#editor-artist-names").hidden, true);
});

test("composer selection preserves a compound name and new composer names remain editable", async () => {
  const p = livePage(); await settle();
  p.run('state.editorNames = {genres:[],composers:["Bach; Handel"]}');
  await p.run("openEditor([state.albums[0].id])");
  const {input, field, error} = editorLabelInput(p, "composer", [], "Bach");
  await p.emitDocument("focusin", {target: input});
  await labelChoiceKey(p, input, "ArrowDown");
  await labelChoiceKey(p, input, "Enter");
  assert.deepEqual(JSON.parse(field.dataset.value), ["Bach; Handel"]);
  input.value = "New Composer";
  await labelChoiceKey(p, input, ";");
  assert.deepEqual(JSON.parse(field.dataset.value), ["Bach; Handel", "New Composer"]);
  input.value = "x".repeat(1001);
  await labelChoiceKey(p, input, "Enter");
  assert.equal(input.value.length, 1001); assert.match(error.textContent, /1000 characters/);
  input.value = "";
  p.run("buildReview()");
  assert.ok(p.json("pending.changes").every(c => c.kind === "track" && JSON.stringify(c.fields.composers.after) === '["Bach; Handel","New Composer"]'));
  assert.match(p.nodes.get("#review-warnings").innerHTML, /New Composer/);
  assert.ok(p.requests.every(r => r.options?.method !== "POST"));
});

test("a refreshed name catalogue replaces old genre/composer choices and rejects old selections", async () => {
  const p = livePage(); await settle();
  p.run('state.editorNames = {genres:["Old label"],composers:[]}');
  await p.run("openEditor([state.albums[0].id])");
  const {input, field} = editorLabelInput(p, "genre", [], "Old label");
  await p.emitDocument("focusin", {target: input});
  p.run('applyEditorNames({genres:["New label"],composers:["New Composer"]}); chooseEditorArtist(0)');
  assert.deepEqual(JSON.parse(field.dataset.value), []);
  input.value = "New label";
  await p.emitDocument("focusin", {target: input});
  assert.deepEqual(p.json("editorArtistChoices.results"), ["New label"]);
  assert.deepEqual(p.json("state.editorNames.composers"), ["New Composer"]);
});

test("individual composer credits switch between composer and artist choices without replacing names or IDs", async () => {
  const p = livePage(); await settle();
  assert.match(p.run('creditRows([{artist_id:77,name:"Bach",type:"composer",phrase:null}])'), /data-editor-choice-kind="composer"/);
  assert.match(p.run('creditRows([{artist_id:77,name:"Bach",type:"composer",phrase:null}])'), /Show existing composers/);
  const name = {value:"Bach",dataset:{}}, labels = [];
  const row = {querySelector: selector => selector === "[data-credit-name]" ? name : {setAttribute: (_, value) => labels.push(value)}};
  const editor = {dataset:{dirty:"false"}};
  const role = {value:"composer", matches: selector => selector === "[data-credit-role]",
    closest: selector => selector === "[data-credit-editor]" ? editor : selector === "[data-credit-row]" ? row : null};
  await p.emitDocument("change", {target:role});
  assert.equal(name.dataset.editorChoiceKind, "composer"); assert.equal(name.value, "Bach");
  role.value = "artist";
  await p.emitDocument("change", {target:role});
  assert.equal(name.dataset.editorChoiceKind, "artist"); assert.equal(name.value, "Bach");
  assert.deepEqual(labels, ["Show existing composers","Show existing artists"]);
});

test("metadata export in Settings prepares linked tables and offers an explicit native download", async () => {
  const p = page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="export-session"; playTracks(state.details.get("1")); openSettings()');
  const before = p.run('JSON.stringify({queue:player.queue,history:state.history,src:audio.src,page:state.screen})');
  const settings = p.nodes.get('#settings-content').innerHTML;
  assert.match(settings, /Export library metadata/);
  assert.match(settings, /data-metadata-option="tags"/);
  assert.ok(settings.indexOf('id="metadata-export"') < settings.indexOf('id="settings-form"') || !settings.includes('id="settings-form"'));
  const id = 'a'.repeat(32);
  p.setFetch((url, options) => {
    if (url === '/api/metadata-export') {
      assert.equal(options.headers['X-Tagcast'], '1');
      assert.deepEqual(JSON.parse(options.body), {format:'json', session:'export-session', include_tags:false, include_playlists:true, include_favourites:true});
      return {ok:true,json:async()=>({id,state:'preparing',format:'json'})};
    }
    assert.equal(url, `/api/metadata-export/status?id=${id}&session=export-session`);
    return {ok:true,json:async()=>({id,state:'ready',format:'json',filename:'tagcast-metadata-test.json',
      manifest:{counts:{albums:2,tracks:20,credits:35},optional:{tags:{requested:false,status:'not_requested'},playlists:{requested:true,status:'not_loaded'}}}})};
  });
  await p.change({dataset:{metadataOption:'tags'},checked:false,matches:()=>false,closest:()=>null});
  await p.run('prepareMetadataExport("json")'); await settle();
  const status = p.nodes.get('#metadata-export-status').innerHTML;
  assert.match(status, /2 native album\/disc records · 20 tracks · 35 credits/);
  assert.match(status, /Download JSON/);
  assert.match(status, /Unavailable: playlists/);
  assert.match(status, /href="\/api\/metadata-export\/download\?id=a{32}&amp;session=export-session" download="tagcast-metadata-test.json"/);
  assert.equal(p.downloads.length, 0, 'Preparation never downloads a blob or changes the page');
  assert.equal(p.run('JSON.stringify({queue:player.queue,history:state.history,src:audio.src,page:state.screen})'), before);
  assert.equal(p.requests.filter(r=>r.url==='/api/settings' && r.options?.method==='POST').length,0);
  assert.equal(p.requests.filter(r=>r.url.startsWith('/api/albums')).length,0);
});

test("metadata export is disabled in preview and polling pauses when Settings closes", async () => {
  const p = page(); await settle(); p.run('openSettings()');
  assert.match(p.nodes.get('#metadata-export-actions').innerHTML, /data-metadata-prepare="json" disabled/);
  await p.run('prepareMetadataExport("json")');
  assert.equal(p.requests.filter(r=>r.url.startsWith('/api/metadata-export')).length,0);
  const id='b'.repeat(32); let ready=false;
  p.setFetch(url=>({ok:true,json:async()=>url==='/api/metadata-export' ? {id,state:'preparing',format:'csv'}
    : ready ? {id,state:'ready',format:'csv',filename:'metadata.zip',manifest:{counts:{}}} : {id,state:'preparing',format:'csv'}}));
  p.run('state.mode="live"; state.connection.playback_session="export-session"; openSettings()');
  await p.run('prepareMetadataExport("csv")'); await settle();
  assert.match(p.nodes.get('#metadata-export-actions').innerHTML,/Cancel preparation/);
  p.run('showScreen("artists")');
  const count = p.requests.length;
  p.flushTimers(1000); await settle();
  assert.equal(p.requests.length,count);
  ready=true; p.run('openSettings()'); await settle();
  assert.match(p.nodes.get('#metadata-export-status').innerHTML,/Download CSV ZIP/);
  assert.equal(p.downloads.length,0);
});

test("late metadata preparations and status replies cannot expose a replaced library's download", async () => {
  const p = page(); await settle(); const id='c'.repeat(32);
  p.run('state.mode="live"; state.connection.playback_session="first"; openSettings()');
  let release;
  p.setFetch(()=>new Promise(resolve=>{release=resolve;}));
  const pending=p.run('prepareMetadataExport("json")');
  p.run('state.details=new Map(); state.connection.playback_session="second"; render()');
  release({ok:true,json:async()=>({id,state:'preparing',format:'json'})}); await pending; await settle();
  assert.equal(p.run('metadataExportView.job'),null);
  assert.doesNotMatch(p.nodes.get('#metadata-export-status').innerHTML,/Download/);
  let delayed;
  p.setFetch(url=>url==='/api/metadata-export' ? {ok:true,json:async()=>({id,state:'preparing',format:'json'})}
    : new Promise(resolve=>{delayed=resolve;}));
  await p.run('prepareMetadataExport("json")'); await settle();
  p.run('useLocal(demoLibrary(),"demo"); updateChrome()');
  delayed({ok:true,json:async()=>({id,state:'ready',format:'json',filename:'old.json',manifest:{counts:{}}})}); await settle();
  assert.equal(p.run('metadataExportView.job'),null);
  assert.doesNotMatch(p.nodes.get('#metadata-export-status').innerHTML,/old.json|Download/);
});

test("metadata cancellation and expiry allow a fresh preparation without saving settings", async () => {
  const p=page(); await settle(); const id='d'.repeat(32);
  p.run('state.mode="live"; state.connection.playback_session="export-session"; openSettings()');
  let expired=false;
  p.setFetch((url,options)=> {
    if(url==='/api/metadata-export/cancel') {
      assert.deepEqual(JSON.parse(options.body),{id,session:'export-session'});
      return {ok:true,json:async()=>({state:'cancelled'})};
    }
    return expired ? {ok:false,status:400,json:async()=>({error:'This metadata export expired.'})}
      : {ok:true,json:async()=>({id,state:'preparing',format:'json'})};
  });
  await p.run('prepareMetadataExport("json")'); await settle();
  await p.run('cancelMetadataExport()'); await settle();
  assert.equal(p.run('metadataExportView.job'),null);
  assert.equal(p.run('metadataExportView.busy'),false);
  await p.run('prepareMetadataExport("json")'); await settle();
  expired=true; p.flushTimers(1000); await settle();
  assert.match(p.nodes.get('#metadata-export-status').innerHTML,/expired/);
  assert.doesNotMatch(p.nodes.get('#metadata-export-actions').innerHTML,/data-metadata-prepare="json" disabled/);
  assert.equal(p.requests.filter(r=>r.url==='/api/settings' && r.options?.method==='POST').length,0);
});

test("reopening Settings ignores an older in-flight export status reply", async () => {
  const p=page(); await settle(); const id='e'.repeat(32); let release, reads=0;
  p.run('state.mode="live"; state.connection.playback_session="export-session"; openSettings()');
  p.setFetch(url=> {
    if(url==='/api/metadata-export') return {ok:true,json:async()=>({id,state:'preparing',format:'json'})};
    reads++;
    if(reads===1) return new Promise(resolve=>{release=resolve;});
    return {ok:true,json:async()=>({id,state:'ready',format:'json',filename:'new.json',manifest:{counts:{}}})};
  });
  await p.run('prepareMetadataExport("json")'); await settle();
  p.run('showScreen("artists")');
  p.run('openSettings()'); await settle();
  assert.match(p.nodes.get('#metadata-export-status').innerHTML,/Download JSON/);
  release({ok:true,json:async()=>({id,state:'preparing',format:'json'})}); await settle();
  assert.equal(p.run('metadataExportView.busy'),false);
  assert.match(p.nodes.get('#metadata-export-status').innerHTML,/Download JSON/);
});

test('playlist detail shows whole-list duration and an accessible cover action, including missing images and durations', async () => {
  const p=page(); await settle(); p.run('state.mode="live"');
  const data={id:'81',name:'Long <list>',description:'',tracks:['100'],rows:[],total:750,offset:100,duration:187200,duration_missing:0};
  p.setFetch(()=>({ok:true,json:async()=>data}));
  p.run('showCollections("playlists","81")'); await settle();
  let html=p.nodes.get('#collections-page').innerHTML;
  assert.match(html,/750 tracks · 52:00:00 · in playlist order/);
  assert.match(html,/class="image-edit-button playlist-cover-edit" data-playlist-cover aria-label="Change cover for Long &lt;list&gt;"/);
  assert.match(html,/playlist-placeholder/);
  assert.equal((html.match(/data-playlist-cover/g)||[]).length,1);
  assert.doesNotMatch(html,/Change cover…/);
  Object.assign(data,{duration:180,duration_missing:2,artwork:'https://example.invalid/cover.jpg'});
  await p.run('renderCollections()'); html=p.nodes.get('#collections-page').innerHTML;
  assert.match(html,/3:00 known · 2 tracks without duration/);
  assert.match(html,/src="https:\/\/example.invalid\/cover.jpg"/);
  assert.equal(p.run('playlistDuration({duration:0,duration_missing:1})'),' · 1 track without duration');
  assert.equal(p.run('playlistDuration({duration:0,duration_missing:0})'),' · 0:00');
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
});

test('playlist list view is remembered locally and switches without requests, metadata writes or playback changes', async () => {
  const storage={}, p=page({storage}); await settle();
  p.run('state.mode="live"; playTracks(state.details.get("1"));');
  const data={total:2,offset:0,playlists:[
    {id:'81',kind:'playlist',name:'A <list>',count:4,active_count:3,unavailable_count:1,duration:7260,duration_missing:0},
    {id:'82',kind:'folder',name:'Folder',count:2}
  ]};
  p.setFetch(()=>({ok:true,json:async()=>data}));
  p.run('showCollections("playlists")'); await settle();
  const requests=p.requests.length, before=p.run('JSON.stringify({queue:player.queue,src:audio.src,albumView:state.view,query:collectionsView.query,offset:collectionsView.offset})');
  await p.click({'[data-playlists-view]':{isConnected:true,dataset:{playlistsView:'list'}}});
  const html=p.nodes.get('#collections-page').innerHTML;
  assert.match(html,/class="playlist-list"/); assert.match(html,/A &lt;list&gt;/);
  assert.match(html,/2:01:00/); assert.match(html,/1 unavailable track/);
  assert.match(html,/2 references/); assert.match(html,/data-playlists-view="list"[^>]+aria-pressed="true"/);
  assert.equal(storage['tagcast-playlists-view'],'list');
  assert.equal(p.requests.length,requests);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,albumView:state.view,query:collectionsView.query,offset:collectionsView.offset})'),before);
  const restored=page({storage}); assert.equal(restored.run('collectionsView.view'),'list');
  await p.click({'[data-playlists-view]':{isConnected:true,dataset:{playlistsView:'grid'}}});
  assert.match(p.nodes.get('#collections-page').innerHTML,/class="playlist-cards"/);
  assert.match(p.nodes.get('#collections-page').innerHTML,/3 tracks \/ 2:01:00 · 1 unavailable/);
  assert.match(p.nodes.get('#collections-page').innerHTML,/2 playlist references · Folder/);
  assert.match(p.run('playlistBrowseCard({id:"83",kind:"playlist",name:"Partial",count:3,duration:180,duration_missing:2})'),/3 tracks \/ 3:00 known · 2 tracks without duration/);
  assert.match(p.run('playlistBrowseCard({id:"84",kind:"playlist",name:"Missing",count:1,active_count:0,unavailable_count:1,duration:0})'),/0 tracks \/ 0:00 · 1 unavailable/);
  assert.equal(p.requests.length,requests);
});

test('playlist browsing shows native covers and folders without treating folder references as tracks', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="session-folders"; playTracks(state.details.get("1"))');
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})');
  p.setFetch(url=>({ok:true,json:async()=>url.includes('id=40') ? {id:'40',name:'Decades',description:'',is_folder:true,total:2,offset:0,before_token:'folder-before',parents:[],parent_count:0,
    playlists:[{id:'81',name:'Eighties',kind:'playlist',count:5,artwork:'https://example.invalid/cover.jpg'}, {id:'999',name:'Unavailable playlist',kind:'unavailable',count:0}]}
    : {playlists:[{id:'40',name:'Decades',kind:'folder',count:2},{id:'82',name:'Covered',kind:'playlist',count:2,artwork:'https://example.invalid/list.jpg'}],total:2,offset:0}}));
  p.run('showCollections("playlists")'); await settle();
  assert.match(p.requests.at(-1).url,/browse=1/);
  assert.match(p.nodes.get('#collections-page').innerHTML,/Create folder/);
  assert.match(p.nodes.get('#collections-page').innerHTML,/list.jpg/);
  p.run('showCollections("playlists","40")'); await settle();
  const html=p.nodes.get('#collections-page').innerHTML;
  assert.match(html,/PLAYLIST FOLDER/); assert.match(html,/Add playlists or folders/);
  assert.match(html,/data-folder-remove="999"/);
  assert.doesNotMatch(html,/data-playlist-play|data-playlist-edit|data-playlist-position/);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'),before);
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
});

test('folder creation is reviewed and confirmed independently of metadata and playback', async () => {
  const p=page(); await settle(); p.run('state.mode="live"; state.connection.playback_session="folder-session"; playTracks(state.details.get("1"))');
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})');
  p.setFetch((url,options)=> {
    if(url==='/api/playlist-folder') {
      const body=JSON.parse(options.body); assert.equal(body.action,'create'); assert.equal(body.approved,true);
      assert.equal(body.session,'folder-session'); assert.equal(body.name,'<Decades>'); assert.equal(body.tracks,undefined);
      return {ok:true,json:async()=>({id:'40',job:'folder-save'})};
    }
    return {ok:true,json:async()=>({state:'done',results:[{id:'40',status:'saved'}]})};
  });
  await p.run('openPlaylistFolder("create")');
  p.run('reviewPlaylistFolder({elements:{name:{value:"<Decades>"},description:{value:"Notes"}}})');
  assert.match(p.nodes.get('#playlist-dialog-content').innerHTML,/&lt;Decades&gt;/);
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist-folder').length,0);
  await p.run('savePlaylistFolder()');
  assert.equal(p.nodes.get('#playlist-dialog').open,false);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'),before);
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist-folder').length,1);
});

test('folder additions retain selections across bounded pages and submit playlist identities after review', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="folder-session"; collectionsView.data={id:"40",offset:0}');
  const folder={id:'40',name:'Decades',description:'',is_folder:true,playlists:[],total:0,offset:0,before_token:'folder-token'};
  p.setFetch(url=>({ok:true,json:async()=>url.startsWith('/api/playlists?id=') ? folder : {playlists:url.includes('offset=100') ? [{id:'82',name:'Nineties',kind:'folder',before_token:'child-82'}] : [{id:'81',name:'Eighties',kind:'playlist',count:50,before_token:'child-81'}],total:101,offset:url.includes('offset=100')?100:0}}));
  await p.run('openPlaylistFolder("add")');
  await p.change({dataset:{folderChoice:'81'},checked:true,matches:()=>false,closest:()=>null});
  p.run('folderDraft.offset=100'); await p.run('loadFolderChoices()');
  await p.change({dataset:{folderChoice:'82'},checked:true,matches:()=>false,closest:()=>null});
  p.run('reviewPlaylistFolder()');
  const body=p.json('folderDraft.body');
  assert.equal(body.action,'add'); assert.equal(body.before_token,'folder-token');
  assert.deepEqual(body.members.map(m=>m.id),['81','82']);
  assert.equal(body.tracks,undefined); assert.equal(body.members[0].before_token,'child-81');
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
  p.nodes.get('#playlist-dialog').close(); await p.nodes.get('#playlist-dialog').emit('close');
  await p.run('savePlaylistFolder()');
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist-folder').length,0);
});

test('folder unlink review identifies the reference and never queues or deletes the child playlist', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="folder-session"; collectionsView.data={id:"40",offset:100}');
  p.setFetch(url=> { assert.match(url,/id=40&offset=100/); return {ok:true,json:async()=>({id:'40',name:'Decades',is_folder:true,offset:100,before_token:'before',playlists:[{id:'81',name:'Eighties',kind:'playlist',before_token:'child'}]})}; });
  await p.run('openPlaylistFolder("remove","81")');
  assert.match(p.nodes.get('#playlist-dialog-content').innerHTML,/playlists themselves stay available/);
  const body=p.json('folderDraft.body'); assert.equal(body.action,'remove'); assert.equal(body.members[0].id,'81');
  assert.equal(body.confirm_delete,undefined); assert.equal(body.tracks,undefined);
});

test('stale folder reads and writes are rejected after library or dialog replacement', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="folder-session"; collectionsView.data={id:"40"}');
  let release;
  p.setFetch(()=>new Promise(resolve=>{release=resolve;}));
  const pending=p.run('openPlaylistFolder("rename")');
  p.run('state.details=new Map(); state.connection.playback_session="new-account"');
  release({ok:true,json:async()=>({id:'40',name:'OLD PRIVATE FOLDER',is_folder:true,playlists:[]})}); await pending;
  assert.doesNotMatch(p.nodes.get('#playlist-dialog-content').innerHTML,/OLD PRIVATE FOLDER/);
  await p.run('savePlaylistFolder()'); assert.equal(p.requests.filter(r=>r.url==='/api/playlist-folder').length,0);
  p.setFetch(()=>({ok:true,json:async()=>({playlists:[]})}));
  await p.run('openPlaylistSave()');
  assert.equal(p.run('folderDraft.body'),null);
});

test('playlist covers use the existing comparison and a separate checked save without changing tracks or History', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="cover-session"; playTracks(state.details.get("1")); collectionsView.data={id:"81",name:"My list",before_token:"cover-before",artwork:"https://example.invalid/old.jpg"}');
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})');
  const requests=p.requests.length;
  p.run('openPlaylistCover()');
  assert.match(p.nodes.get('#artwork-content').innerHTML,/PLAYLIST COVER/);
  assert.match(p.nodes.get('#artwork-content').innerHTML,/Track and album artwork stays unchanged/);
  assert.equal(p.requests.length,requests,'Opening never searches online sources or fetches related track artwork');
  p.setFetch((url,options)=> {
    if(url==='/api/playlist/artwork') {
      const body=JSON.parse(options.body); assert.deepEqual(body.source,{artwork_id:99});
      assert.equal(body.before_token,'cover-before'); assert.equal(body.approved,true);
      return {ok:true,json:async()=>({job:'cover-job',artwork_id:99,image:'https://example.invalid/new.jpg'})};
    }
    return {ok:true,json:async()=>({state:'done',results:[{id:'81',status:'saved'}]})};
  });
  p.run('art.options=[{artwork_id:99}]; art.choice=0'); await p.run('saveArtwork()');
  assert.equal(p.nodes.get('#artwork').open,false);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'),before);
});

test('an ambiguous playlist cover save cannot repeat and stale account targets cannot send', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="cover-session"; collectionsView.data={id:"81",name:"List",before_token:"before"}; openPlaylistCover(); art.options=[{artwork_id:99}]; art.choice=0');
  p.setFetch(()=>({ok:false,status:503,json:async()=>({error:'Uncertain request'})}));
  await p.run('saveArtwork()'); await p.run('saveArtwork()');
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist/artwork').length,1);
  assert.match(p.nodes.get('#art-status').textContent,/Check the playlist before retrying/);
  p.run('state.connection.playback_session="other-account"; art.submitted=false'); await p.run('saveArtwork()');
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist/artwork').length,1);
});


test('folder rename review shows the exact new name and escaped description', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="folder-session"; collectionsView.data={id:"40"}');
  p.setFetch(()=>({ok:true,json:async()=>({id:'40',name:'Before',description:'Old',is_folder:true,playlists:[],before_token:'token'})}));
  await p.run('openPlaylistFolder("rename")');
  p.run('reviewPlaylistFolder({elements:{name:{value:"After"},description:{value:"<New notes>"}}})');
  assert.match(p.nodes.get('#playlist-dialog-content').innerHTML,/Name: Before → After/);
  assert.match(p.nodes.get('#playlist-dialog-content').innerHTML,/Description: &lt;New notes&gt;/);
  assert.equal(p.json('folderDraft.body').description,'<New notes>');
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
});

async function csvImportPage() {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="csv-session"; playTracks(state.details.get("1")); openPlaylistImport()');
  return p;
}
function csvMatched(overrides={}) {
  const track={id:'101',album_id:'1',title:'Song',artist:'Artist',performers:[{name:'Artist'}],album:'Album',album_artist:'Artist',disc:1,track:1,year:1985,length:180,format:'FLAC'};
  return {id:'a'.repeat(32),revision:2,phase:'matched',summary:{total:2,resolved:1,unresolved:1,skipped:0,duplicates:0,unique:1,automatic:1,manual:0,blank_records:0},
    rows:[{position:0,line:2,status:'automatic',eligible:1,source:{title:'Song',artist:'Artist',album:'Album',duration:'3:00',year:1985,warnings:[]},choice:track,candidates:[track]},
      {position:1,line:3,status:'missing',eligible:0,source:{title:'<Unknown>',artist:'Artist',album:'',duration:'',year:0,warnings:[]},choice:null,candidates:[]}],
    offset:0,total:2,show:'all',...overrides};
}

test('CSV import opens only for a connected loaded library and starts no lookup or playback changes', async () => {
  const p=page(); await settle();
  p.run('openPlaylistImport()'); assert.equal(Boolean(p.nodes.get('#playlist-import').open),false);
  p.run('state.mode="live"; state.connection.playback_session="csv-session"; playTracks(state.details.get("1"))');
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'), requests=p.requests.length;
  p.run('openPlaylistImport()');
  assert.equal(p.nodes.get('#playlist-import').open,true);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/First record contains column headings/);
  assert.equal(p.requests.length,requests);
  p.run('openHelp()'); assert.equal(p.run('helpTour.topic'),'playlist-import'); p.run('closeHelp()');
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'),before);
});

function urlImportMapping() {
  return {id:'a'.repeat(32),revision:1,phase:'mapping',columns:['Track title','Artist','Album','Duration'],
    mapping:{title:0,artist:1,album:null,album_artist:null,duration:3,year:null,track:null},
    total:2,blank_records:0,name:'<Public playlist>',duration_unit:'seconds',artist_separator:'',
    origin:{provider:'deezer',id:'123'},source_url:'https://www.deezer.com/playlist/123',
    sample:[{line:2,cells:['Song','Artist','Other album','180']}]};
}

test('Playlist URL opens without fetching and explicit Fetch uses shared mapping without touching audio or review', async () => {
  const p=await csvImportPage(); p.nodes.get('#playlist-import').close(); await settle();
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'), count=p.requests.length;
  await p.click({'[data-playlist-url]':{}});
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/id="playlist-url-form"/);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/ListenBrainz is experimental/);
  assert.equal(p.requests.length,count);
  p.setFetch((url,options)=> {
    assert.equal(url,'/api/playlist-import/url');
    assert.deepEqual(JSON.parse(options.body),{url:'https://deezer.com/playlist/123',session:'csv-session'});
    return {ok:true,json:async()=>urlImportMapping()};
  });
  await p.emitDocument('submit',{preventDefault(){},target:{id:'playlist-url-form',elements:{url:{value:' https://deezer.com/playlist/123 '}}}});
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/1. Link columns/);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/Public playlist from/);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/href="https:\/\/www.deezer.com\/playlist\/123"/);
  assert.equal(p.run('csvImport.name'),'<Public playlist>');
  p.run(`renderCsvMatches(${JSON.stringify(csvMatched())})`);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/Playlist track 1:/);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/value="&lt;Public playlist&gt;"/);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'),before);
  assert.equal(p.requests.filter(r=>r.url.endsWith('/save')||r.url.endsWith('/match')||r.url.endsWith('/review')).length,0);
});

test('URL fetch failures keep input and late replies discard only their local draft without reopening', async () => {
  const p=await csvImportPage(); p.nodes.get('#playlist-import').close(); await settle();
  p.run('openPlaylistUrlImport(); $("#playlist-url-input").value="https://listenbrainz.org/playlist/example"');
  p.setFetch(()=>({ok:false,status:400,json:async()=>({error:'The source returned a browser check. Use CSV.'})}));
  await p.run('fetchPlaylistUrl({elements:{url:{value:$("#playlist-url-input").value}}})');
  assert.match(p.nodes.get('#csv-import-status').textContent,/browser check/);
  assert.equal(p.nodes.get('#playlist-url-input').value,'https://listenbrainz.org/playlist/example');
  assert.equal(p.run('csvImport.busy'),false);
  p.run('requestClosePlaylistImport()');
  assert.equal(p.nodes.get('#csv-import-discard').open,true);
  p.nodes.get('#csv-import-discard').close();
  let finish;
  p.setFetch((url)=>url.endsWith('/url')?new Promise(resolve=>{finish=resolve;}):{ok:true,json:async()=>({discarded:true})});
  const pending=p.run('fetchPlaylistUrl({elements:{url:{value:"https://deezer.com/playlist/123"}}})');
  const requests=p.requests.filter(r=>r.url.endsWith('/url')).length;
  await p.run('fetchPlaylistUrl({elements:{url:{value:"https://deezer.com/playlist/123"}}})');
  assert.equal(p.requests.filter(r=>r.url.endsWith('/url')).length,requests,'One in-flight fetch');
  p.nodes.get('#playlist-import').close();
  finish({ok:true,json:async()=>urlImportMapping()}); await pending; await settle();
  assert.equal(p.nodes.get('#playlist-import').open,false);
  assert.equal(p.requests.filter(r=>r.url.endsWith('/discard')).length,1);
  assert.equal(p.requests.filter(r=>r.url.endsWith('/save')).length,0);
});

test('URL replies after an account change cannot restore data or discard another account draft', async () => {
  const p=await csvImportPage(); p.nodes.get('#playlist-import').close(); await settle();
  p.run('openPlaylistUrlImport()');
  let finish;
  p.setFetch(()=>new Promise(resolve=>{finish=resolve;}));
  const pending=p.run('fetchPlaylistUrl({elements:{url:{value:"https://deezer.com/playlist/123"}}})');
  p.run('state.connection.playback_session="other-account"');
  finish({ok:true,json:async()=>urlImportMapping()}); await pending;
  assert.equal(p.run('csvImport.data'),null);
  assert.equal(p.requests.filter(r=>r.url.endsWith('/discard')||r.url.endsWith('/save')).length,0);
});

test('CSV reader handles Unicode BOM, explicit Windows encoding and CSV column preview without following URLs', async () => {
  const p=await csvImportPage(); await settle();
  p.setFetch((url,options)=> {
    assert.equal(url,'/api/playlist-import/read'); const body=JSON.parse(options.body);
    assert.match(body.text,/Björk/); assert.equal(body.delimiter,';'); assert.equal(body.header,true);
    return {ok:true,json:async()=>({id:'a'.repeat(32),revision:1,phase:'mapping',columns:['Title','Artist','Duration (ms)','Cover URL'],mapping:{title:0,artist:1,duration:2},total:1,blank_records:0,
      sample:[{line:2,cells:['<Title>','Björk','180000','https://example.invalid/do-not-fetch']} ]})};
  });
  await p.run(`readPlaylistCsv({elements:{file:{files:[{name:'My list.csv',size:60,arrayBuffer:async()=>new TextEncoder().encode('Title;Artist\\nSong;Björk').buffer}]},encoding:{value:'auto'},delimiter:{value:';'},header:{checked:true}}})`);
  assert.equal(p.run('csvImport.name'),'My list');
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/&lt;Title&gt;/);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/value="milliseconds" selected/);
  assert.equal(p.requests.filter(r=>r.url.startsWith('https:')).length,0);
  p.run('csvImport.data=null');
  await p.run(`readPlaylistCsv({elements:{file:{files:[{name:'Windows.csv',size:3,arrayBuffer:async()=>new Uint8Array([66,106,246,114,107]).buffer}]},encoding:{value:'windows-1252'},delimiter:{value:';'},header:{checked:true}}})`);
  assert.equal(p.run('csvImport.name'),'Windows');
});

test('CSV file errors retain the file step and do not send truncated or undecodable contents', async () => {
  const p=await csvImportPage(); await settle(); const requests=p.requests.length;
  await p.run(`readPlaylistCsv({elements:{file:{files:[{name:'Too big.csv',size:6*1024*1024}]}}})`);
  assert.match(p.nodes.get('#csv-import-status').textContent,/5 MB/);
  await p.run(`readPlaylistCsv({elements:{file:{files:[{name:'Bad.csv',size:1,arrayBuffer:async()=>new Uint8Array([255]).buffer}]},encoding:{value:'auto'},delimiter:{value:'auto'},header:{checked:true}}})`);
  assert.match(p.nodes.get('#csv-import-status').textContent,/Windows-1252/);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/csv-file-form/);
  assert.equal(p.requests.length,requests);
});

test('CSV mapping explains album strictness and keeps explicit copy preference when revisiting columns', async () => {
  const p=await csvImportPage(); await settle();
  const before=p.requests.length;
  p.run(`csvImport.mapping={title:0,artist:1}; csvImport.copyPreference="flac_oldest";
    renderCsvMapping({id:"draft",revision:1,columns:["Title","Artist","Album"],sample:[],total:2,blank_records:0,mapping:{title:0,artist:1,album:2}});`);
  let html=p.nodes.get('#csv-import-content').innerHTML;
  assert.match(html,/Mapping Album title makes matching stricter/);
  assert.match(html,/copies from other albums or compilations/);
  assert.match(html,/value="flac_oldest" selected/);
  assert.match(html,/apply only when all mapped fields match/);
  assert.match(html,/unknown years last/);
  assert.match(html,/lowest track ID/);
  assert.equal((html.match(/<option value="(?:manual|flac|oldest|first|flac_oldest)"/g)||[]).length,5);
  await p.click({'[data-csv-columns]':{}});
  html=p.nodes.get('#csv-import-content').innerHTML;
  assert.match(html,/value="flac_oldest" selected/);
  assert.equal(p.requests.length,before,'Choosing or viewing options never writes or fetches');
});

test('CSV mapping submits zero-based column choices and units only after the match button', async () => {
  const p=await csvImportPage(); await settle();
  p.run('csvImport.data={id:"'+'a'.repeat(32)+'",revision:1}');
  p.setFetch((url,options)=> {
    assert.equal(url,'/api/playlist-import/match'); const body=JSON.parse(options.body);
    assert.deepEqual(body.mapping,{title:0,artist:1,album:null,album_artist:null,duration:2,year:null,track:null});
    assert.equal(body.duration_unit,'milliseconds'); assert.equal(body.artist_separator,';'); assert.equal(body.copy_preference,'flac_oldest');
    assert.equal(body.show,'unresolved'); assert.equal(body.offset,0);
    return {ok:true,json:async()=>csvMatched({show:'unresolved'})};
  });
  await p.emitDocument('submit',{preventDefault(){},target:{id:'csv-map-form',elements:{map_title:{value:'0'},map_artist:{value:'1'},map_album:{value:''},map_album_artist:{value:''},map_duration:{value:'2'},map_year:{value:''},map_track:{value:''},duration_unit:{value:'milliseconds'},artist_separator:{value:';'},copy_preference:{value:'flac_oldest'}}}});
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/1 unresolved/);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/&lt;Unknown&gt;/);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/value="unresolved" selected/);
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist-import/save').length,0);
});

test('CSV import can review only selected matches and clearly omit unresolved records without skipping them', async () => {
  const p=await csvImportPage(); await settle();
  const data=csvMatched({show:'unresolved',total:900});
  data.summary={total:1000,resolved:100,unresolved:900,skipped:0,duplicates:0,unique:100,automatic:100,manual:0,blank_records:0};
  data.rows=[{...data.rows[1],position:100}];
  p.run(`renderCsvMatches(${JSON.stringify(data)})`);
  let html=p.nodes.get('#csv-import-content').innerHTML;
  assert.match(html,/class="button primary" >Review 100 matched tracks →/);
  assert.match(html,/900 unresolved CSV records will be left out/);
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})');
  const review={...data,revision:3,phase:'review',name:'Found tracks',description:'',total:100,offset:0,omitted_unresolved:900,review_token:'partial-review',tracks:[csvMatched().rows[0].choice]};
  p.setFetch((url,options)=> {
    assert.equal(url,'/api/playlist-import/review');
    assert.deepEqual(JSON.parse(options.body),{id:data.id,revision:2,session:'csv-session',name:'Found tracks',description:'',omit_unresolved:true});
    return {ok:true,json:async()=>review};
  });
  await p.emitDocument('submit',{preventDefault(){},target:{id:'csv-review-form',elements:{name:{value:'Found tracks'},description:{value:''}}}});
  html=p.nodes.get('#csv-import-content').innerHTML;
  assert.match(html,/900 unresolved \(left out\)/);
  assert.match(html,/900 unresolved CSV records will be left out/);
  assert.match(html,/Create a new private playlist with 100 tracks/);
  assert.match(html,/Create private playlist in iBroadcast/);
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist-import/save').length,0);
  p.setFetch((url,options)=> {
    assert.equal(url,'/api/playlist-import/revise');
    assert.deepEqual(JSON.parse(options.body),{id:data.id,revision:3,session:'csv-session',show:'unresolved',offset:0});
    return {ok:true,json:async()=>({...data,revision:4})};
  });
  await p.click({'[data-csv-revise]':{}});
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/value="unresolved" selected/);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/900 unresolved/);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'),before);
});

test('CSV review remains disabled when no track is selected', async () => {
  const p=await csvImportPage(); await settle();
  const data=csvMatched(); Object.assign(data.summary,{unique:0,resolved:0,automatic:0,unresolved:2});
  p.run(`renderCsvMatches(${JSON.stringify(data)})`);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/class="button primary" disabled>Review 0 matched tracks/);
});

test('CSV unresolved export downloads original file text without changing choices, playback or history', async () => {
  const p=await csvImportPage(); await settle();
  const data=csvMatched(); p.run(`renderCsvMatches(${JSON.stringify(data)})`);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/data-csv-export/);
  const before=p.run('JSON.stringify({data:csvImport.data,queue:player.queue,src:audio.src,history:state.history})');
  const content='\ufeff# Tagcast playlist CSV 1: escaped text\r\nTitle,Artist\r\nMissing,Unknown\r\n';
  p.setFetch((url,options)=> {
    assert.equal(url,'/api/playlist-import/export');
    assert.deepEqual(JSON.parse(options.body),{id:data.id,revision:2,session:'csv-session'});
    return {ok:true,json:async()=>({text:content,count:1,filename:'tagcast-unresolved-1.csv'})};
  });
  await p.click({'[data-csv-export]':{}});
  assert.equal(p.downloads.length,1);
  assert.equal(p.downloads[0].name,'tagcast-unresolved-1.csv');
  assert.equal(p.downloads[0].blob.type,'text/csv;charset=utf-8');
  assert.equal(await p.downloads[0].blob.text(),content.slice(1));
  assert.equal(p.run('JSON.stringify({data:csvImport.data,queue:player.queue,src:audio.src,history:state.history})'),before);
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist-import/save').length,0);
});

test('CSV export errors preserve the draft and late replies after close never download', async () => {
  const p=await csvImportPage(); await settle();
  p.run(`renderCsvMatches(${JSON.stringify(csvMatched())})`);
  p.setFetch(()=>({ok:false,status:409,json:async()=>({error:'The import changed'})}));
  await p.run('exportUnresolvedCsv()');
  assert.equal(p.downloads.length,0);
  assert.match(p.nodes.get('#csv-import-status').textContent,/import changed/);
  assert.equal(p.run('csvImport.data.revision'),2);
  let release;
  p.setFetch(url=>url.endsWith('/discard')?{ok:true,json:async()=>({})}:new Promise(resolve=>{release=resolve;}));
  const pending=p.run('exportUnresolvedCsv()'); await settle();
  p.nodes.get('#playlist-import').close(); await p.nodes.get('#playlist-import').emit('close');
  release({ok:true,json:async()=>({text:'private CSV',count:1,filename:'unresolved.csv'})}); await pending;
  assert.equal(p.downloads.length,0);
  assert.equal(p.run('csvImport.data'),null);
});

test('a partial import offers unresolved CSV after confirmed creation and opens the playlist on close', async () => {
  const p=await csvImportPage(); await settle();
  const data=csvMatched({phase:'review',review_token:'one-use',total:1,tracks:[csvMatched().rows[0].choice],name:'Partial',description:''});
  p.run(`renderCsvReview(${JSON.stringify(data)})`);
  p.setFetch(url=>({ok:true,json:async()=>url.endsWith('/save')?{id:'88',job:'check'}:url.startsWith('/api/jobs/')?{state:'done',results:[{id:'88',status:'saved'}]}:url.endsWith('/export')?{text:'Title,Artist\r\nMissing,Unknown\r\n',count:1,filename:'tagcast-unresolved-1.csv'}:{id:'88',name:'Partial',tracks:[101],rows:[],total:1}}));
  await p.run('saveCsvPlaylist()'); await settle();
  assert.equal(p.nodes.get('#playlist-import').open,true);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/Playlist created/);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/data-csv-export/);
  assert.doesNotMatch(p.nodes.get('#csv-import-content').innerHTML,/data-csv-save/);
  await p.run('saveCsvPlaylist()');
  assert.equal(p.requests.filter(r=>r.url.endsWith('/save')).length,1);
  await p.run('exportUnresolvedCsv()');
  assert.equal(p.downloads.length,1);
  p.nodes.get('#playlist-import').close(); await p.nodes.get('#playlist-import').emit('close'); await settle();
  assert.equal(p.run('collectionsView.playlist'),'88');
  assert.equal(p.run('csvImport.createdPlaylist'),null);
});

test('Tagcast unresolved CSV files can be re-imported above the normal file limit', async () => {
  const p=await csvImportPage(); await settle();
  const content='\ufeff# Tagcast playlist CSV 1: escaped text\r\nTitle,Artist\r\nMissing,Unknown\r\n';
  p.setFetch((url,options)=> {
    assert.equal(url,'/api/playlist-import/read'); assert.match(JSON.parse(options.body).text,/# Tagcast playlist CSV 1/);
    return {ok:true,json:async()=>({id:'a'.repeat(32),revision:1,columns:['Title','Artist'],mapping:{title:0,artist:1},sample:[],total:1,blank_records:0})};
  });
  await p.run(`readPlaylistCsv({elements:{file:{files:[{name:'tagcast-unresolved.csv',size:6*1024*1024,arrayBuffer:async()=>new TextEncoder().encode(${JSON.stringify(content)}).buffer}]},encoding:{value:'auto'},delimiter:{value:'auto'},header:{checked:true}}})`);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/Link columns/);
});

test('CSV manual resolver shows version, album, format and duration and searches a bounded page', async () => {
  const p=await csvImportPage(); await settle();
  p.run(`renderCsvMatches(${JSON.stringify(csvMatched())}); renderCsvResolver(0)`);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/Suggestions are alternatives/);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/FLAC/);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/Disc 1, track 1/);
  p.setFetch((url,options)=> {
    assert.equal(url,'/api/playlist-import/search');
    assert.deepEqual(JSON.parse(options.body),{id:'a'.repeat(32),revision:2,session:'csv-session',query:'song',offset:0});
    return {ok:true,json:async()=>({tracks:[csvMatched().rows[0].choice],total:80,offset:0})};
  });
  await p.emitDocument('submit',{preventDefault(){},target:{id:'csv-search-form',elements:{query:{value:'song'}}}});
  assert.match(p.nodes.get('#csv-search-results').innerHTML,/80 library matches/);
  assert.match(p.nodes.get('#csv-search-results').innerHTML,/data-csv-choose="101"/);
  assert.match(p.nodes.get('#csv-search-results').innerHTML,/data-offset="50"/);
});

test('CSV unexplained rows show escaped reasons in the overview and differences for each suggestion', async () => {
  const p=await csvImportPage(); await settle();
  const data=csvMatched(), row=data.rows[1];
  row.status='ambiguous';
  row.reasons=['Compared with the first suggestion: Performing artist name differs.','<script>untrusted</script>'];
  row.candidates=[{...data.rows[0].choice,differences:['Performing artist name differs','<img src=x>']}];
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'), requests=p.requests.length;
  p.run(`renderCsvMatches(${JSON.stringify(data)})`);
  let html=p.nodes.get('#csv-import-content').innerHTML;
  assert.equal((html.match(/Match explanation/g)||[]).length,1);
  assert.match(html,/Compared with the first suggestion: Performing artist name differs/);
  assert.match(html,/&lt;script&gt;untrusted&lt;\/script&gt;/);
  p.run('renderCsvResolver(1)');
  html=p.nodes.get('#csv-import-content').innerHTML;
  assert.match(html,/Match explanation/);
  assert.match(html,/Differs from CSV:<\/strong> Performing artist name differs; &lt;img src=x&gt;/);
  assert.doesNotMatch(html,/<script>|<img src=x>/);
  assert.match(html,/data-csv-choose="101"/);
  assert.equal(p.requests.length,requests);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'),before);
});

test('CSV multiple-copy reasons distinguish agreeing suggestions from invalid CSV fields', async () => {
  const p=await csvImportPage(); await settle();
  const data=csvMatched(), row=data.rows[0];
  Object.assign(row,{status:'ambiguous',eligible:2,choice:null,reasons:['2 library tracks match all mapped fields. Choose a copy.']});
  row.candidates[0].differences=[];
  p.run(`renderCsvMatches(${JSON.stringify(data)}); renderCsvResolver(0)`);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/2 library tracks match all mapped fields/);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/Matches all mapped fields\./);
  row.source.warnings=['Invalid duration; check the column and units'];
  row.reasons=['CSV fields need attention; check the warnings.'];
  p.run(`renderCsvMatches(${JSON.stringify(data)}); renderCsvResolver(0)`);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/No differences in the valid CSV fields; check the warnings/);
  assert.doesNotMatch(p.nodes.get('#csv-import-content').innerHTML,/Matches all mapped fields\./);
});

test('CSV choice and explicit skip retain row identity, filter and input-order review counts', async () => {
  const p=await csvImportPage(); await settle();
  p.run(`renderCsvMatches(${JSON.stringify(csvMatched())}); renderCsvResolver(1)`);
  p.setFetch((url,options)=> {
    assert.equal(url,'/api/playlist-import/choose'); const body=JSON.parse(options.body);
    assert.equal(body.position,1); assert.equal(body.track_id,'101'); assert.equal(body.skip,undefined);
    return {ok:true,json:async()=>csvMatched({revision:3,summary:{total:2,resolved:2,unresolved:0,skipped:0,duplicates:1,unique:1,automatic:1,manual:1,blank_records:0}})};
  });
  await p.click({'[data-csv-choose]':{dataset:{csvChoose:'101'}}});
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/1 repeated selections/);
  p.setFetch((url,options)=> {
    const body=JSON.parse(options.body); assert.equal(body.skip,true); assert.equal(body.position,1); assert.equal(body.revision,3);
    return {ok:true,json:async()=>csvMatched({revision:4})};
  });
  await p.click({'[data-csv-skip]':{dataset:{csvSkip:'1'}}});
  assert.equal(p.run('csvImport.data.revision'),4);
});

test('CSV match pages and filters retain the playlist name and never touch playback or browser history', async () => {
  const p=await csvImportPage(); await settle();
  p.run(`renderCsvMatches(${JSON.stringify(csvMatched())})`);
  await p.emitDocument('input',{target:{id:'csv-playlist-name',value:'My import'}});
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'); const entries=p.history.length;
  p.setFetch((url,options)=> {
    const body=JSON.parse(options.body); assert.equal(url,'/api/playlist-import/view'); assert.equal(body.show,'unresolved');
    return {ok:true,json:async()=>csvMatched({show:'unresolved',offset:0,total:1})};
  });
  await p.change({id:'csv-import-filter',value:'unresolved',matches:()=>false,closest:()=>null});
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/value="My import"/);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'),before);
  assert.equal(p.history.length,entries);
});

test('CSV final review has a separate save and uses only its server token to create the playlist', async () => {
  const p=await csvImportPage(); await settle(); const track=csvMatched().rows[0].choice;
  p.run(`renderCsvMatches(${JSON.stringify(csvMatched())})`);
  const summary={total:2,resolved:1,unresolved:0,skipped:1,duplicates:0,unique:1,automatic:1,manual:0,blank_records:0};
  const review={id:'a'.repeat(32),revision:3,phase:'review',review_token:'review-token',name:'Chosen',description:'Notes',summary,total:1,offset:0,tracks:[track]};
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})');
  p.setFetch((url,options)=> {
    if(url==='/api/playlist-import/review') return {ok:true,json:async()=>review};
    if(url==='/api/playlist-import/save') {
      assert.deepEqual(JSON.parse(options.body),{id:review.id,revision:3,session:'csv-session',review_token:'review-token',approved:true});
      return {ok:true,json:async()=>({id:'88',job:'csv-check'})};
    }
    if(url==='/api/jobs/csv-check') return {ok:true,json:async()=>({state:'done',results:[{id:'88',status:'saved'}]})};
    return {ok:true,json:async()=>({id:'88',name:'Chosen',tracks:[101],rows:[],total:1,offset:0})};
  });
  await p.emitDocument('submit',{preventDefault(){},target:{id:'csv-review-form',elements:{name:{value:'Chosen'},description:{value:'Notes'}}}});
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/1 skipped/);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/Create private playlist in iBroadcast/);
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist-import/save').length,0);
  await p.run('saveCsvPlaylist()'); await settle();
  assert.equal(p.nodes.get('#playlist-import').open,false);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'),before);
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist-import/save').length,1);
});

function pausedCsvRow(overrides={}) {
  return {id:'b'.repeat(32),token:'c'.repeat(32),name:'My paused import',description:'Notes',
    saved_at:1792486800,state:'paused',phase:'matched',total:2,manual:1,unresolved:1,playlist:'',...overrides};
}

test('Pause import explicitly saves local progress and closes only after success without affecting playback', async () => {
  for (const success of [true,false]) {
    const p=await csvImportPage(); await settle();
    p.run(`renderCsvMatches(${JSON.stringify(csvMatched())}); csvImport.mapping={title:0,artist:1}; csvImport.copyPreference="flac_oldest";
      $("#csv-playlist-name").value="My paused import"; $("#csv-playlist-description").value="Notes";
      { const query=document.querySelector.bind(document); document.querySelector=s=>s==="#csv-map-form"?null:query(s); }`);
    assert.equal(p.nodes.get('#csv-import-pause').hidden,false);
    const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})');
    p.setFetch((url,options)=> {
      assert.equal(url,'/api/playlist-import/pause');
      const body=JSON.parse(options.body);
      assert.deepEqual(body.mapping,{title:0,artist:1});
      assert.equal(body.name,'My paused import'); assert.equal(body.description,'Notes'); assert.equal(body.copy_preference,'flac_oldest');
      assert.equal(body.revision,2); assert.equal(body.session,'csv-session');
      return {ok:success,status:503,json:async()=>success?{saved:pausedCsvRow()}:{error:'Local disk full'}};
    });
    await p.run('pausePlaylistImport()');
    assert.equal(p.nodes.get('#playlist-import').open,!success);
    if (!success) { assert.match(p.nodes.get('#csv-import-status').textContent,/disk full/); assert.equal(p.run('csvImport.data.revision'),2); }
    assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'),before);
    assert.equal(p.requests.filter(r=>r.url==='/api/playlist-import/save').length,0);
  }
});

test('Paused imports lists compact local checkpoints and requires an explicit removal review', async () => {
  const p=await csvImportPage(); p.nodes.get('#playlist-import').close();
  p.setFetch((url,options)=> {
    if (url.endsWith('/paused')) return {ok:true,json:async()=>({imports:[pausedCsvRow({name:'<Saved CSV>'})],limit:10})};
    assert.equal(url,'/api/playlist-import/remove-paused');
    assert.deepEqual(JSON.parse(options.body),{saved_id:'b'.repeat(32),saved_token:'c'.repeat(32),session:'csv-session'});
    return {ok:true,json:async()=>({removed:true})};
  });
  await p.run('openPausedImports()');
  let html=p.nodes.get('#csv-import-content').innerHTML;
  assert.match(html,/&lt;Saved CSV&gt;/); assert.match(html,/Refresh library & resume/);
  assert.equal(p.nodes.get('#csv-import-pause').hidden,true);
  await p.click({'[data-csv-remove-paused]':{dataset:{csvRemovePaused:'b'.repeat(32)}}});
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/Keep saved import/);
  assert.equal(p.requests.filter(r=>r.url.endsWith('/remove-paused')).length,0);
  await p.click({'[data-csv-remove-cancel]':{}});
  assert.equal(p.requests.filter(r=>r.url.endsWith('/remove-paused')).length,0);
  await p.click({'[data-csv-remove-paused]':{dataset:{csvRemovePaused:'b'.repeat(32)}}});
  await p.click({'[data-csv-remove-confirm]':{dataset:{csvRemoveConfirm:'b'.repeat(32)}}});
  html=p.nodes.get('#csv-import-content').innerHTML;
  assert.match(html,/No paused imports/);
  assert.equal(p.requests.filter(r=>r.url.endsWith('/remove-paused')).length,1);
});

test('Resuming refreshes the library before restoring matches and never reuses a playlist approval', async () => {
  const p=await csvImportPage(); await settle();
  const row=pausedCsvRow();
  p.run(`csvPausedView.rows=[${JSON.stringify(row)}]; globalThis.refreshFinished=false;
    loadLive=async()=>{libraryLoadRequest++; state.details=new Map(state.details);refreshFinished=true;};`);
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})');
  p.setFetch((url,options)=> {
    assert.equal(p.run('refreshFinished'),true); assert.equal(url,'/api/playlist-import/resume');
    assert.deepEqual(JSON.parse(options.body),{saved_id:row.id,saved_token:row.token,session:'csv-session'});
    return {ok:true,json:async()=>({name:row.name,description:row.description,
      mapping:{title:0,artist:1},duration_unit:'seconds',artist_separator:'',copy_preference:'flac_oldest',file:{mapping:{title:0,artist:1},columns:['Title','Artist'],sample:[]},
      view:csvMatched({show:'manual'})})};
  });
  await p.run(`resumePausedImport(${JSON.stringify(row)})`);
  assert.equal(p.nodes.get('#playlist-import').open,true);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/value="My paused import"/);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/value="manual" selected/);
  assert.match(p.nodes.get('#csv-import-status').textContent,/Resumed/);
  assert.equal(p.run('csvImport.submitted'),false);
  assert.equal(p.run('csvImport.copyPreference'),'flac_oldest');
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'),before);
  assert.equal(p.requests.filter(r=>r.url.endsWith('/save')||r.url.endsWith('/review')).length,0);
});

test('An account change during resume refresh cannot reopen another account import', async () => {
  const p=await csvImportPage(); await settle();
  p.run('loadLive=()=>{libraryLoadRequest++; return new Promise(resolve=>{globalThis.finishResumeRefresh=resolve;});};');
  const pending=p.run(`resumePausedImport(${JSON.stringify(pausedCsvRow())})`);
  p.run('state.connection.playback_session="another-account"; finishResumeRefresh()');
  await pending;
  assert.equal(p.nodes.get('#playlist-import').open,false);
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist-import/resume').length,0);
});

test('CSV close buttons and Escape preserve the complete draft when discard is declined', async () => {
  const p=await csvImportPage(); await settle();
  p.run(`renderCsvMatches(${JSON.stringify(csvMatched())}); csvImport.name="Keep my work";
    csvImport.description="Notes"; csvImport.offset=50; csvImport.show="manual";
    csvImport.mapping={title:0,artist:1}; csvImport.resolving=csvImport.data.rows[1];
    csvImport.search={query:"Find a copy",offset:50};
    $("#playlist-import").scrollTop=240; $("#csv-playlist-name").focus();`);
  const before=p.run('JSON.stringify({draft:csvImport,html:$("#csv-import-content").innerHTML,queue:player.queue,src:audio.src,history:state.history})');
  for (const label of ['cross','Cancel']) {
    await p.click({'[data-close]':{dataset:{close:'playlist-import'},label}});
    assert.equal(p.nodes.get('#playlist-import').open,true);
    assert.equal(p.nodes.get('#csv-import-discard').open,true);
    assert.match(p.nodes.get('#csv-discard-message').textContent,/manual choices will be lost/);
    assert.equal(p.run('document.activeElement === $("#csv-discard-keep")'),true);
    await p.click({'[data-close]':{dataset:{close:'csv-import-discard'}}});
    await p.nodes.get('#csv-import-discard').emit('close');
    assert.equal(p.run('document.activeElement === $("#csv-playlist-name")'),true);
  }
  let prevented=false;
  await p.nodes.get('#playlist-import').emit('cancel',{preventDefault(){prevented=true;}});
  assert.equal(prevented,true);
  assert.equal(p.nodes.get('#csv-import-discard').open,true);
  p.nodes.get('#csv-import-discard').close(); // Native Escape closes only the top dialog.
  await p.nodes.get('#csv-import-discard').emit('close');
  assert.equal(p.nodes.get('#playlist-import').open,true);
  assert.equal(p.nodes.get('#playlist-import').scrollTop,240);
  assert.equal(p.run('JSON.stringify({draft:csvImport,html:$("#csv-import-content").innerHTML,queue:player.queue,src:audio.src,history:state.history})'),before);
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist-import/discard').length,0);
});

test('a mixed frontend update reports how to reload instead of silently losing the CSV draft', async () => {
  const p=await csvImportPage(); await settle();
  p.run(`renderCsvMatches(${JSON.stringify(csvMatched())}); requestClosePlaylistImport=undefined`);
  const before=p.run('JSON.stringify(csvImport)');
  await p.click({'[data-close]':{dataset:{close:'playlist-import'}}});
  assert.equal(p.nodes.get('#playlist-import').open,true);
  assert.equal(p.run('JSON.stringify(csvImport)'),before);
  assert.match(p.nodes.get('#toast').textContent,/Reload this tab/);
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist-import/discard').length,0);
});

test('confirmed CSV discard clears once and ignores a late match response', async () => {
  const p=await csvImportPage(); await settle(); let release;
  p.run('csvImport.data={id:"'+'a'.repeat(32)+'",revision:1}');
  p.setFetch(url=>url.endsWith('/discard') ? {ok:true,json:async()=>({discarded:true})} : new Promise(resolve=>{release=resolve;}));
  const pending=p.run('csvImportCall("match",{mapping:{title:0,artist:1}})');
  await p.click({'[data-close]':{dataset:{close:'playlist-import'}}});
  assert.equal(p.nodes.get('#playlist-import').open,true);
  await p.click({'#csv-discard-confirm':{}});
  assert.equal(p.nodes.get('#playlist-import').open,false);
  await p.nodes.get('#playlist-import').emit('close');
  release({ok:true,json:async()=>csvMatched()}); await pending;
  assert.equal(p.run('csvImport.data'),null);
  assert.equal(p.nodes.get('#csv-import-content').innerHTML,'');
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist-import/discard').length,1);
});

test('CSV close protection covers selected input and running creation but leaves empty and finished dialogs alone', async () => {
  const p=await csvImportPage(); await settle();
  p.run('requestClosePlaylistImport()');
  assert.equal(p.nodes.get('#playlist-import').open,false);
  assert.equal(Boolean(p.nodes.get('#csv-import-discard').open),false);
  p.run('openPlaylistImport(); $("#csv-file-form").elements={file:{files:[{name:"list.csv"}]}}; requestClosePlaylistImport()');
  assert.equal(p.nodes.get('#playlist-import').open,true);
  assert.equal(p.nodes.get('#csv-import-discard').open,true);
  p.nodes.get('#csv-import-discard').close(); await p.nodes.get('#csv-import-discard').emit('close');
  p.run('$("#csv-file-form").elements={pasted:{value:"Title,Artist"}}; requestClosePlaylistImport()');
  assert.equal(p.nodes.get('#playlist-import').open,true);
  assert.equal(p.nodes.get('#csv-import-discard').open,true);
  p.nodes.get('#csv-import-discard').close(); await p.nodes.get('#csv-import-discard').emit('close');
  p.run('csvImport.submitted=true; csvImport.busy=true; requestClosePlaylistImport()');
  assert.match(p.nodes.get('#csv-discard-message').textContent,/does not cancel it/);
  assert.equal(p.nodes.get('#csv-discard-confirm').textContent,'Close import');
  p.nodes.get('#csv-import-discard').close(); await p.nodes.get('#csv-import-discard').emit('close');
  p.run('csvImport.busy=false; requestClosePlaylistImport()');
  assert.equal(p.nodes.get('#playlist-import').open,false);
  assert.equal(p.nodes.get('#csv-import-discard').open,false);
  p.run('$("#editor").showModal()');
  await p.click({'[data-close]':{dataset:{close:'editor'}}});
  assert.equal(p.nodes.get('#editor').open,false);
  assert.equal(p.nodes.get('#csv-import-discard').open,false);
});

test('CSV close and account replacement ignore late match results and prevent saved choices crossing sessions', async () => {
  const p=await csvImportPage(); await settle(); let release;
  p.run('csvImport.data={id:"'+'a'.repeat(32)+'",revision:1}');
  p.setFetch(url=>url.endsWith("/discard") ? {ok:true,json:async()=>({discarded:true})} : new Promise(resolve=>{release=resolve;}));
  const pending=p.run('csvImportCall("match",{mapping:{title:0,artist:1}})');
  p.nodes.get('#playlist-import').close(); await p.nodes.get('#playlist-import').emit('close');
  release({ok:true,json:async()=>csvMatched()}); await pending;
  assert.equal(p.run('csvImport.data'),null);
  assert.doesNotMatch(p.nodes.get('#csv-import-content').innerHTML,/Cloudbusting|Check matches/);
  p.run('openPlaylistImport(); state.connection.playback_session="new-account"');
  await p.run('saveCsvPlaylist()');
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist-import/save').length,0);
});

test('an uncertain CSV playlist creation can never be sent again from the same review', async () => {
  const p=await csvImportPage(); await settle();
  p.run('csvImport.data={id:"'+'a'.repeat(32)+'",revision:3,phase:"review",review_token:"one-use"}');
  p.setFetch(()=>({ok:false,status:503,json:async()=>({error:'Connection lost'})}));
  await p.run('saveCsvPlaylist()'); await p.run('saveCsvPlaylist()');
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist-import/save').length,1);
  assert.match(p.nodes.get('#csv-import-status').textContent,/Check Playlists before importing again/);
  assert.doesNotMatch(p.nodes.get('#csv-import-content').innerHTML,/data-csv-save/);
});

test('pasted CSV bypasses file decoding and remains plain text in a separate mapping draft', async () => {
  const p=await csvImportPage();
  p.setFetch((url,options)=> {
    assert.equal(url,'/api/playlist-import/read'); const body=JSON.parse(options.body);
    assert.equal(body.text,'Title;Artist\nSong;Björk'); assert.equal(body.header,true); assert.equal(body.delimiter,';');
    return {ok:true,json:async()=>({id:'b'.repeat(32),revision:1,columns:['Title','Artist'],mapping:{title:0,artist:1},sample:[],total:1,blank_records:0})};
  });
  await p.run(`readPlaylistCsv({elements:{pasted:{value:'Title;Artist\\nSong;Björk'},file:{files:[]},delimiter:{value:';'},header:{checked:true}}})`);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/Link columns/);
  assert.equal(p.run('csvImport.name'),'Imported playlist');
});

test('a CSV draft closes and clears its displayed data when the active session changes', async () => {
  const p=await csvImportPage();
  p.run(`renderCsvMatches(${JSON.stringify(csvMatched())}); requestClosePlaylistImport(); state.connection.playback_session='another-session'; updateChrome()`);
  assert.equal(p.nodes.get('#playlist-import').open,false);
  assert.equal(p.nodes.get('#csv-import-discard').open,false);
  assert.equal(p.nodes.get('#csv-import-content').innerHTML,'');
  assert.equal(p.run('csvImport.data'),null);
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist-import/save').length,0);
});

function searchClearFixture(p, id, value) {
  p.run(`{
    const input=document.getElementById(${JSON.stringify(id)});
    input.id=${JSON.stringify(id)}; input.value=${JSON.stringify(value)};
    const button=document.getElementById(${JSON.stringify(id+'-test-clear')});
    button.dataset.searchClear=${JSON.stringify(id)};
    document.querySelectorAll=selector=>selector==='[data-search-clear]'?[button]:[];
    syncSearchClearButtons();
  }`);
  return {input:p.nodes.get('#'+id),button:p.nodes.get('#'+id+'-test-clear'),
    clear:()=>p.click({'[data-search-clear]':p.nodes.get('#'+id+'-test-clear')})};
}

test('every static search has an accessible non-submit clear button', () => {
  const html=readFileSync(path.join(staticDir,'index.html'),'utf8');
  const ids=['favourite-artists-search','guide-search','artists-search','browse-search','tracks-search','favourites-search','recently-played-search','search','guide-link-search'];
  for (const id of ids) {
    const button=html.match(new RegExp(`<button[^>]*data-search-clear="${id}"[^>]*>`))?.[0];
    assert.ok(button,id); assert.match(button,/type="button"/);
    assert.match(button,new RegExp(`aria-controls="${id}"`));
    assert.match(button,/aria-label="Clear [^"]+"/); assert.match(button,/ hidden>/);
  }
});

test('shared album search clear preserves filters, order, selection, playback and restored history', async () => {
  const p=page(); await settle();
  await p.nodes.get('#all-albums').emit('click');
  p.run('playTracks(state.details.get("1")); state.selected.add("1"); $("#filter").value="all"; $("#sort").value="title_za"; state.page=4');
  const {input,button,clear}=searchClearFixture(p,'search','Pink');
  input.dispatchEvent(new Event('input',{bubbles:true})); p.flushTimers(150);
  assert.equal(button.hidden,false);
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,selected:[...state.selected],changes:state.history})');
  const requests=p.requests.length;
  await clear(); p.flushTimers(150);
  assert.equal(input.value,''); assert.equal(button.hidden,true); assert.equal(p.run('state.page'),0);
  assert.equal(p.nodes.get('#sort').value,'title_za'); assert.equal(p.nodes.get('#filter').value,'all');
  assert.equal(p.run('document.activeElement === $("#search")'),true);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,selected:[...state.selected],changes:state.history})'),before);
  assert.equal(p.requests.length,requests);
  input.value='Pink'; input.dispatchEvent(new Event('input',{bubbles:true})); p.flushTimers(150);
  await p.nodes.get('#show-artists').emit('click');
  p.history.back(); await settle();
  assert.equal(input.value,'Pink'); assert.equal(button.hidden,false);
  await clear(); p.flushTimers(150);
  await p.nodes.get('#show-artists').emit('click'); p.history.back(); await settle();
  assert.equal(input.value,''); assert.equal(button.hidden,true);
});

test('dynamic collection search clears the query and paging without modifying native collections', async () => {
  const p=page(); await settle();
  p.run('collectionsView.query="Test"; collectionsView.offset=100');
  const {input,button,clear}=searchClearFixture(p,'collection-search','Test');
  const requests=p.requests.length;
  await clear();
  assert.equal(input.value,''); assert.equal(button.hidden,true);
  assert.equal(p.run('collectionsView.query'),''); assert.equal(p.run('collectionsView.offset'),0);
  assert.equal(p.requests.length,requests,'Clearing uses the normal debounce, without a write');
  input.value=' '; input.dispatchEvent(new Event('input',{bubbles:true})); assert.equal(button.hidden,false);
  input.value=''; input.dispatchEvent(new Event('input',{bubbles:true})); assert.equal(button.hidden,true);
});

test('clearing explicit dialog searches does not submit, fetch, clear metadata or discard CSV choices', async () => {
  const p=await csvImportPage(); await settle();
  p.run(`renderCsvMatches(${JSON.stringify(csvMatched())}); renderCsvResolver(0); cleanupView.ruleLabel="Rock"; cleanupView.ruleText="Rock music"`);
  assert.match(p.nodes.get('#csv-import-content').innerHTML,/data-search-clear="csv-library-query"/);
  assert.match(p.run('lookupPanel({artist:"<Artist>",name:"Album"})'),/value="&lt;Artist&gt;"/);
  const before=p.run('JSON.stringify({csv:csvImport.data,selected:csvImport.resolving,queue:player.queue,src:audio.src,changes:state.history})');
  const requests=p.requests.length;
  for(const id of ['csv-library-query','playlist-destination-query','playlist-folder-query','lookup-artist-search','lookup-album-search','cleanup-label-search']) {
    const {input,button,clear}=searchClearFixture(p,id,'Some query');
    await clear(); assert.equal(input.value,'',id); assert.equal(button.hidden,true,id);
    assert.equal(p.run(`document.activeElement === document.getElementById(${JSON.stringify(id)})`),true,id);
  }
  assert.equal(p.run('cleanupView.labelQuery'),'');
  assert.equal(p.run('cleanupView.ruleLabel'),'Rock'); assert.equal(p.run('cleanupView.ruleText'),'Rock music');
  assert.equal(p.run('JSON.stringify({csv:csvImport.data,selected:csvImport.resolving,queue:player.queue,src:audio.src,changes:state.history})'),before);
  assert.equal(p.requests.length,requests,'Only an explicit Search/Find can start these lookups');
});

test('disabled and readonly searches cannot be cleared and newly rendered queries are escaped', async () => {
  const p=page(); await settle();
  const {input,button,clear}=searchClearFixture(p,'cleanup-label-search','Keep');
  for(const property of ['disabled','readOnly']) {
    input[property]=true; p.run('syncSearchClearButtons()'); assert.equal(button.hidden,true);
    await clear(); assert.equal(input.value,'Keep'); input[property]=false;
  }
  const html=p.run(`clearableSearchInput('safe-query','name="query"','"/><img onerror="bad">')`);
  assert.doesNotMatch(html,/<img/); assert.match(html,/&lt;img onerror=&quot;bad&quot;&gt;/);
  p.run('cleanupView.labelQuery="Keep"');
  assert.match(p.run('genreLabelControls(true)'),/data-search-clear="cleanup-label-search"[^>]* hidden/);
});

function selectableSources() {
  return [
    {name:'musicbrainz',label:'MusicBrainz',albums:true,artists:false,key:'',available:true,selected:true,enabled:true},
    {name:'deezer',label:'Deezer',albums:true,artists:true,key:'',available:true,selected:true,enabled:true},
    {name:'itunes',label:'Apple Music / iTunes',albums:true,artists:false,key:'',available:true,selected:true,enabled:true},
    {name:'discogs',label:'Discogs',albums:true,artists:true,key:'discogs_token',key_help:'Token help',available:true,selected:true,enabled:true},
    {name:'lastfm',label:'Last.fm',albums:true,artists:false,key:'lastfm_api_key',key_help:'Key help',available:false,selected:true,enabled:false},
  ];
}

test('Settings offers selected source switches even without keys and keeps saved-key controls when disabled', async () => {
  const p=page(); await settle();
  const sources=selectableSources(); sources[1].selected=false; sources[1].enabled=false;
  sources[3].selected=false; sources[3].enabled=false;
  p.run(`lookup.sources=${JSON.stringify(sources)}; openSettings()`);
  const html=p.nodes.get('#settings-content').innerHTML;
  assert.match(html,/data-source-toggle="itunes" checked/);
  assert.match(html,/data-source-toggle="lastfm" checked/,'No key does not change the source preference');
  assert.doesNotMatch(html,/data-source-toggle="deezer" checked/);
  assert.doesNotMatch(html,/data-source-toggle="discogs" checked/);
  assert.match(html,/data-clear-key="discogs_token"/,'Disabling preserves the saved key and its Remove control');
  assert.match(html,/Saved · type to replace/);
  assert.match(html,/separate switches under Discovery/);
  const before=p.requests.length;
  await p.emitDocument('change',{target:{dataset:{sourceToggle:'itunes'},checked:false,closest:()=>null,matches:()=>false}});
  assert.equal(p.requests.length,before,'Changing a checkbox is a draft until Save');
});

test('saving and reenabling sources uses the settings POST, preserving playback and editor draft', async () => {
  const p=page(); await settle();
  p.run(`lookup.sources=${JSON.stringify(selectableSources())}; lookup.auto=false; playTracks(state.details.get("1"));`);
  await p.run('openEditor(["1"])');
  p.run('editing.dirty.add("name")');
  const before=p.run('JSON.stringify({editing,queue:player.queue,src:audio.src,history:state.history})');
  const bodies=[];
  p.setFetch((url,options)=>{
    assert.equal(url,'/api/settings'); const body=JSON.parse(options.body); bodies.push(body);
    return {ok:true,json:async()=>({sources:selectableSources().map(s=>({...s,selected:!body.disabled_sources.includes(s.name),enabled:s.available&&!body.disabled_sources.includes(s.name)})),auto_lookup:false,auto_updates:false})};
  });
  for (const disabled of [['deezer','itunes','discogs'],[]]) {
    await p.run(`saveSettings({elements:{auto_lookup:{checked:false},auto_updates:{checked:false}},querySelectorAll:selector=>selector==='[data-source-toggle]'?lookup.sources.map(s=>({dataset:{sourceToggle:s.name},checked:!${JSON.stringify(disabled)}.includes(s.name)})):[]})`);
    assert.deepEqual(bodies.at(-1).disabled_sources,disabled);
    assert.equal(p.run('lookup.sources.find(s=>s.name==="deezer").selected'),!disabled.length);
  }
  assert.equal(p.run('JSON.stringify({editing,queue:player.queue,src:audio.src,history:state.history})'),before);
});

test('automatic and manual suggestions skip disabled sources, distinguish missing keys and handle all-off', async () => {
  const p=page(); await settle();
  const sources=selectableSources().map(s=>({...s,selected:!['deezer','itunes'].includes(s.name),enabled:s.enabled&&!['deezer','itunes'].includes(s.name)}));
  p.run(`lookup.sources=${JSON.stringify(sources)}; lookup.auto=true; renderSource=()=>{}`);
  p.setFetch(()=>({ok:true,json:async()=>({candidates:[]})}));
  const first=p.requests.length;
  p.run('startLookups({artist:"Artist",name:"Album"})'); await settle();
  const names=()=>p.requests.slice(first).map(r=>new URL(r.url,'http://localhost').searchParams.get('source'));
  assert.deepEqual(names().sort(),['discogs','musicbrainz']);
  let html=p.nodes.get('#lookup-results').innerHTML;
  assert.match(html,/Last\.fm needs a key/); assert.doesNotMatch(html,/Deezer|iTunes/);
  p.run('runLookups("Artist","Album")'); await settle();
  assert.deepEqual(names().sort(),['discogs','discogs','musicbrainz','musicbrainz']);
  const count=p.requests.length;
  p.run('applyLookupSources(lookup.sources.map(s=>({...s,enabled:false,selected:false}))); runLookups("Artist","Album")');
  assert.equal(p.requests.length,count);
  html=p.nodes.get('#lookup-results').innerHTML;
  assert.match(html,/switched off/); assert.doesNotMatch(html,/needs? a key/);
});

test('source preference changes reject late album and artwork suggestions and reenabling allows fresh lookups', async () => {
  const p=page(); await settle();
  const sources=selectableSources().filter(s=>s.name==='deezer');
  p.run(`lookup.sources=${JSON.stringify(sources)}; let received=[]`);
  const pending=[];
  p.setFetch(()=>new Promise(resolve=>pending.push(resolve)));
  p.run('fetchSuggestions("album",{artist:"Artist",album:"Album"},s=>received.push(s.name),"album"); fetchSuggestions("artist",{name:"Artist"},s=>received.push(s.name),"artwork")');
  assert.equal(pending.length,2);
  p.run('lookup.results.set("deezer",[{cover:"https://example.test/old",score:1}]); applyLookupSources(lookup.sources.map(s=>({...s,selected:false,enabled:false})))');
  for(const resolve of pending) resolve({ok:true,json:async()=>({candidates:[{title:'Late'}]})});
  await settle(); assert.deepEqual(p.json('received'),[]); assert.equal(p.run('coverChoices().length'),0);
  const count=p.requests.length;
  p.run('fetchSuggestions("artist",{name:"Artist"},s=>received.push(s.name),"artwork")');
  assert.equal(p.requests.length,count);
  p.setFetch(()=>({ok:true,json:async()=>({candidates:[]})}));
  p.run('applyLookupSources(lookup.sources.map(s=>({...s,selected:true,enabled:true}))); fetchSuggestions("artist",{name:"Artist"},s=>received.push(s.name),"artwork")');
  await settle(); assert.deepEqual(p.json('received'),['deezer']);
});

test('selected album trash shows activity through its POST, stop request and read-back, then clears it', async () => {
  const p=livePage(); await settle();
  p.run('state.connection.connected=true; playTracks(state.details.get("1")); state.selected=new Set(["1"])');
  await p.run('reviewSelectedAlbumTrash()');
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src})');
  const albums=p.json('state.albums'), rows=p.json('selectedAlbumsTrash.groups.flatMap(g=>g.discs.flatMap(d=>d.tracks.map(t=>({kind:"track",id:t.id,status:"saved"}))))');
  let send,read; const calls=[];
  p.setFetch((url,options)=>{
    calls.push(url); return new Promise(resolve=>{if(options?.body) send=resolve; else read=resolve;});
  });
  const work=p.run('trashSelectedAlbums()'); await settle();
  const status=p.nodes.get('#selected-trash-status');
  assert.equal(status.getAttribute('data-working'),'true');
  assert.equal(status.getAttribute('role'),'status');
  assert.match(status.textContent,/Checking and moving batch 1 of 1/);
  await p.nodes.get('#trash-review').emit('click',{target:{closest:s=>s==='#selected-trash-stop'?{}:null}});
  assert.match(status.textContent,/Stopping/); assert.equal(status.getAttribute('data-working'),'true');
  send({ok:true,json:async()=>({job:'visible-trash',results:rows})}); await settle();
  assert.match(status.textContent,/Verifying batch 1 of 1/);
  assert.equal(p.nodes.get('#mode-badge').getAttribute('data-working'),'true');
  p.flushTimers(2000); await settle();
  assert.equal(status.getAttribute('data-working'),'true','Polling is still part of the operation');
  read({ok:true,json:async()=>({state:'done',results:rows,albums})}); await work;
  assert.equal(status.getAttribute('data-working'),'false');
  assert.equal(p.nodes.get('#mode-badge').getAttribute('data-working'),'false');
  assert.match(status.textContent,/confirmed/);
  assert.deepEqual(calls,['/api/trash/albums','/api/jobs/visible-trash']);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src})'),before);
});

test('operation status stops on failed trash and resets with library replacement without extra writes', async () => {
  const p=livePage(); await settle();
  p.run('state.selected=new Set(["1"])'); await p.run('reviewSelectedAlbumTrash()');
  let reject; p.setFetch(()=>new Promise((_,fail)=>{reject=fail;}));
  const work=p.run('trashSelectedAlbums()'); await settle();
  const status=p.nodes.get('#selected-trash-status');
  assert.equal(status.getAttribute('data-working'),'true');
  reject(Error('Connection unavailable')); await work;
  assert.equal(status.getAttribute('data-working'),'false'); assert.match(status.textContent,/Connection unavailable/);
  p.run('setActionStatus("#selected-trash-status","Old request",true); resetSelectedAlbumTrash()');
  assert.equal(status.getAttribute('data-working'),'false'); assert.equal(status.textContent,'');
  assert.equal(p.requests.filter(r=>r.url==='/api/trash/albums').length,1);
});

test('Cleanup running reports animate while completed reports and CSV errors remain still', async () => {
  const p=page(); await settle();
  p.run(`cleanupView.data={id:"draft",state:"running",category:"genres",albums:0,tracks:0,groups:[],counts:{confirmed:3,pending:4}}; renderCleanup()`);
  assert.match(p.nodes.get('#cleanup-content').innerHTML,/class="operation-status" data-working="true"/);
  p.run('cleanupView.data.state="done"; renderCleanup()');
  assert.doesNotMatch(p.nodes.get('#cleanup-content').innerHTML,/data-working="true"/);
  p.run('csvImportWorking(true,"Matching against the loaded library…")');
  const status=p.nodes.get('#csv-import-status'); assert.equal(status.getAttribute('data-working'),'true');
  p.run('csvImportWorking(false,"Unable to match")');
  assert.equal(status.getAttribute('data-working'),'false'); assert.equal(status.textContent,'Unable to match');
  p.run('setActionStatus("#cleanup-status","Still checking",true); resetCleanup()');
  assert.equal(p.nodes.get('#cleanup-status').getAttribute('data-working'),'false');
});

test('compact progress respects reduced motion and remains separate from full library loading', async () => {
  const p=livePage(); await settle();
  p.run('state.connection.connected=true; checking=1; updateChrome()');
  assert.equal(p.nodes.get('#mode-badge').getAttribute('data-working'),'true');
  assert.equal(p.nodes.get('#library-loading').hidden,true);
  p.run('state.loading=true; updateChrome()');
  assert.equal(p.nodes.get('#mode-badge').getAttribute('data-working'),'false');
  assert.equal(p.nodes.get('#library-loading').hidden,false);
  p.run('state.loading=false; state.connection.connected=false; updateChrome()');
  assert.equal(p.nodes.get('#mode-badge').getAttribute('data-working'),'false');
  p.run('state.mode="demo"; updateChrome()');
  assert.equal(p.nodes.get('#mode-badge').getAttribute('data-working'),'false');
  const css=readFileSync(path.join(staticDir,'style.css'),'utf8');
  assert.match(css,/@media\(prefers-reduced-motion:reduce\)\{\.operation-status\[data-working="true"\]::before,[\s\S]*?animation:none/);
});

test('opening an album restores only saved lyrics locally, without track requests or playback', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="restored-session";');
  p.setLyricsCacheFetch(()=>({ok:true,json:async()=>({tracks:[{
    selection:p.json('lyricsSelection(state.details.get("1").tracks[0])'),
    data:{status:'ready',source:'ibroadcast',text:'Saved preview verse',native_text:'Saved preview verse',can_save:true,persisted:true}
  }]})}));
  await p.run('openAlbum("1")'); await settle();
  p.run('renderAlbumView()');
  assert.match(p.nodes.get('#album-page').innerHTML,/data-lyrics-view="100"/);
  assert.equal(p.requests.filter(r=>r.url.startsWith('/api/lyrics/cache?')).length,1);
  assert.equal(p.requests.filter(r=>r.url.startsWith('/api/lyrics?')).length,0);
  assert.equal(p.run('player.queue.length'),0);
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
});

test('late disk-cache results cannot replace newer native text or a different library', async () => {
  for (const replace of [false,true]) {
    const p=page(); await settle();
    p.run('state.mode="live"; state.connection.playback_session="restored-session";');
    let release;
    p.setLyricsCacheFetch(()=>new Promise(resolve=>{release=resolve;}));
    await p.run('openAlbum("1")');
    const selection=p.json('lyricsSelection(state.details.get("1").tracks[0])');
    if (replace) p.run('state.details=new Map(state.details); resetTrackLyrics()');
    else p.run('lyricsEntry(lyricsSelection(state.details.get("1").tracks[0])).data={status:"ready",source:"ibroadcast",text:"Fresh text"}');
    release({ok:true,json:async()=>({tracks:[{selection,data:{status:'ready',source:'ibroadcast',text:'Old text',persisted:true}}]})});
    await settle();
    assert.equal(p.run('trackLyrics.entries.size'),replace?0:1);
    if (!replace) assert.equal(p.run('[...trackLyrics.entries.values()][0].data.text'),'Fresh text');
  }
});

test('revisiting an album restores saved labels after the bounded memory cache evicts them', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="restored-session";');
  const selection=p.json('lyricsSelection(state.details.get("1").tracks[0])');
  p.setLyricsCacheFetch(()=>({ok:true,json:async()=>({tracks:[{selection,
    data:{status:'ready',source:'ibroadcast',text:'Saved preview verse',persisted:true}
  }]})}));
  await p.run('openAlbum("1")'); await settle();
  p.run('for(let i=0;i<100;i++) lyricsEntry({track_id:String(1000+i),title:"Other",artist:"Artist",session:"restored-session"}); showScreen("albums")');
  assert.equal(p.run('knownTrackLyrics(state.details.get("1").tracks[0])'),null);
  await p.run('openAlbum("1")'); await settle();
  assert.equal(p.run('knownTrackLyrics(state.details.get("1").tracks[0]).text'),'Saved preview verse');
  assert.equal(p.requests.filter(r=>r.url.startsWith('/api/lyrics/cache?')).length,2);
  assert.equal(p.requests.filter(r=>r.url.startsWith('/api/lyrics?')).length,0);
});

test('changing lyrics sources during a read starts a fresh read and keeps late completion separate', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="lyrics-session"; playTracks(state.details.get("1"));');
  const pending=[];
  p.setFetch(()=>new Promise(resolve=>pending.push(resolve)));
  p.run('setNowPlaying(true); lyricsEntry(visibleLyricsSelection("player")).draft="Keep my draft"; invalidateLyricsSource()');
  assert.equal(pending.length,2);
  const reply=text=>({ok:true,json:async()=>({status:'ready',source:'ibroadcast',text,native_text:text,can_save:true,can_lookup:false})});
  pending[0](reply('Old source result')); await settle();
  assert.equal(p.run('lyricsEntry(visibleLyricsSelection("player")).loading'),true);
  p.run('loadTrackLyrics(visibleLyricsSelection("player"),lyricsEntry(visibleLyricsSelection("player")))');
  assert.equal(pending.length,2,'The current request remains coalesced after an old request finishes');
  pending[1](reply('Current result')); await settle();
  assert.equal(p.run('lyricsEntry(visibleLyricsSelection("player")).data.text'),'Current result');
  assert.equal(p.run('lyricsEntry(visibleLyricsSelection("player")).draft'),'Keep my draft');
});

test('reviewing disk-cached lyrics first checks current native text and preserves a changed draft', async () => {
  for (const changed of [false,true]) {
    const p=page(); await settle();
    p.run('state.mode="live"; state.connection.premium=true; state.connection.playback_session="restored-session"; editing={originals:[state.details.get("1")],trackPatches:{},dirty:new Set()}; const CSS={escape:value=>String(value)}; $("#track-inline").scrollIntoView=()=>{}; $("#editor").showModal(); const restoredSelection=lyricsSelection(editing.originals[0].tracks[0]); const restoredEntry=lyricsEntry(restoredSelection); restoredEntry.data={status:"ready",source:"ibroadcast",text:"Saved verse",native_text:"Saved verse",persisted:true,can_save:true}; restoredEntry.draft="My edited verse"; editTrack(String(editing.originals[0].tracks[0].id))');
    p.setFetch((url,options)=>{
      if (url.startsWith('/api/lyrics?')) {
        assert.match(url,/refresh=1/);
        return {ok:true,json:async()=>({status:'ready',source:'ibroadcast',native_text:changed?'Changed elsewhere':'Saved verse',text:'Current verse',can_save:true,before_token:'fresh-token'})};
      }
      assert.equal(url,'/api/lyrics/review');
      assert.equal(JSON.parse(options.body).before_token,'fresh-token');
      assert.equal(JSON.parse(options.body).lyrics,'My edited verse');
      return {ok:true,json:async()=>({id:'new-review',title:'Preview',before:'Saved verse',after:'My edited verse'})};
    });
    await p.run('reviewTrackLyrics(restoredSelection,restoredEntry)');
    assert.equal(p.requests.filter(r=>r.url==='/api/lyrics/review').length,changed?0:1);
    assert.equal(p.run('restoredEntry.draft'),'My edited verse');
    if (changed) assert.match(p.nodes.get('#track-lyrics').innerHTML,/changed since the saved cache/);
    assert.equal(p.requests.filter(r=>r.url==='/api/lyrics/save').length,0);
  }
});

test('album lyrics check starts explicitly, runs serially and keeps results until invalidation or explicit refresh', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="album-lyrics-session"; playTracks(state.details.get("1"));');
  await p.run('openAlbum("1")'); await settle();
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,index:player.index,history:history.length})');
  const total=p.run('state.details.get("1").tracks.length');
  const trigger=p.run('document.querySelector("[data-album-more]")');
  await p.click({'[data-album-more]':trigger});
  assert.equal(p.requests.filter(r=>(r.url.startsWith('/api/lyrics?')||r.url==='/api/lyrics')).length,0);
  assert.equal(p.run('document.activeElement')===p.nodes.get('#album-action-lyrics'),true);
  await p.nodes.get('#album-action-menu').emit('keydown',{key:'ArrowDown',preventDefault(){}});
  assert.equal(p.run('document.activeElement')===p.nodes.get('#album-action-lyrics-import'),true);
  await p.nodes.get('#album-action-menu').emit('keydown',{key:'ArrowDown',preventDefault(){}});
  assert.equal(p.run('document.activeElement')===p.nodes.get('#album-action-trash'),true);
  await p.nodes.get('#album-action-menu').emit('keydown',{key:'Home',preventDefault(){}});
  assert.equal(p.run('document.activeElement')===p.nodes.get('#album-action-lyrics'),true);
  let active=0,maxActive=0;
  p.setFetch(async url=>{
    assert.match(url,/^\/api\/lyrics\?/); assert.match(url,/refresh=[01]/);
    maxActive=Math.max(maxActive,++active);
    await new Promise(resolve=>setImmediate(resolve)); active--;
    const ready=new URL('http://test'+url).searchParams.get('track_id')==='100';
    return {ok:true,json:async()=>({status:ready?'ready':'not_cached',source:'ibroadcast',text:ready?'Album preview verse':'',can_lookup:!ready,can_save:false})};
  });
  await p.nodes.get('#album-action-lyrics').emit('click');
  for (let i=0;i<=total;i++) await settle();
  assert.equal(maxActive,1);
  assert.equal(p.requests.filter(r=>(r.url.startsWith('/api/lyrics?')||r.url==='/api/lyrics')).length,total);
  assert.equal(p.run('albumLyricsCheck.found'),1);
  assert.match(p.nodes.get('#album-lyrics-status').textContent,/Lyrics available for 1/);
  assert.equal(p.nodes.get('#album-lyrics-stop').hidden,true);
  const count=p.requests.length;
  await p.run('checkAlbumLyrics()');
  assert.equal(p.requests.length,count);
  p.setPlaybackClock(30*86400000);
  await p.run('checkAlbumLyrics()');
  assert.equal(p.requests.filter(r=>(r.url.startsWith('/api/lyrics?')||r.url==='/api/lyrics')).length,total,'Positive and empty results do not expire on a timer');
  await p.run('loadTrackLyrics(lyricsSelection(state.details.get("1").tracks[0]),lyricsEntry(lyricsSelection(state.details.get("1").tracks[0])),false,true)');
  assert.equal(p.requests.filter(r=>(r.url.startsWith('/api/lyrics?')||r.url==='/api/lyrics')).length,total+1,'Explicit per-track refresh still fetches fresh native text');
  await p.run('checkAlbumLyrics()');
  assert.equal(p.requests.filter(r=>(r.url.startsWith('/api/lyrics?')||r.url==='/api/lyrics')).length,total+1);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,index:player.index,history:history.length})'),before);
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
  p.run('showScreen("playlists")');
  await p.run('checkAlbumLyrics()');
  assert.equal(p.requests.filter(r=>(r.url.startsWith('/api/lyrics?')||r.url==='/api/lyrics')).length,total+1,'There is no playlist check');
});

test('album lyrics checking stops on navigation, explicit Stop, errors and replacement without continuing requests', async () => {
  for (const action of ['navigation','stop','replacement','error']) {
    const p=page(); await settle();
    p.run('state.mode="live"; state.connection.playback_session="album-lyrics-session";');
    await p.run('openAlbum("1")'); await settle();
    let release;
    p.setFetch(url=>url.startsWith('/api/lyrics')?new Promise(resolve=>{release=resolve;})
      :{ok:true,json:async()=>({playlists:[],count:0})});
    const work=p.run('checkAlbumLyrics()');
    assert.equal(p.run('albumLyricsCheck.running'),true);
    assert.match(p.nodes.get('#album-lyrics-status').textContent,/0 of/);
    if (action==='navigation') p.run('showScreen("playlists")');
    if (action==='stop') await p.click({'#album-lyrics-stop':{}});
    if (action==='replacement') p.run('state.details=new Map(state.details); resetTrackLyrics()');
    release(action==='error'?{ok:false,status:503,json:async()=>({error:'Temporary error'})}
      :{ok:true,json:async()=>({status:'ready',source:'ibroadcast',text:'Preview verse'})});
    await work; await settle();
    assert.equal(p.requests.filter(r=>(r.url.startsWith('/api/lyrics?')||r.url==='/api/lyrics')).length,1,action);
    if (action==='error') assert.match(p.nodes.get('#album-lyrics-status').textContent,/stopped.*Temporary error/i);
    if (action==='stop') assert.match(p.nodes.get('#album-lyrics-status').textContent,/Stopped after/);
    if (action==='replacement') assert.equal(p.run('trackLyrics.entries.size'),0);
  }
});

test('album checking coalesces an open track read and never exceeds the existing 100-track cache bound', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="album-lyrics-session"; playTracks(state.details.get("1"));');
  await p.run('openAlbum("1")'); await settle();
  let release;
  p.setFetch(()=>new Promise(resolve=>{release=resolve;}));
  const work=p.run('checkAlbumLyrics()');
  p.run('setNowPlaying(true)'); await settle();
  assert.equal(p.requests.filter(r=>(r.url.startsWith('/api/lyrics?')||r.url==='/api/lyrics')).length,1);
  p.run('stopAlbumLyricsCheck()');
  release({ok:true,json:async()=>({status:'ready',source:'ibroadcast',text:'Preview verse'})});
  await work; await settle();
  assert.match(p.nodes.get('#now-playing-lyrics').innerHTML,/Preview verse/);
  p.run('setNowPlaying(false); state.details.get("1").tracks=Array.from({length:101},(_,i)=>({id:String(1000+i),title:"Preview "+i,artist:"Preview"}));');
  await p.run('checkAlbumLyrics()');
  assert.equal(p.requests.filter(r=>(r.url.startsWith('/api/lyrics?')||r.url==='/api/lyrics')).length,1);
  assert.match(p.nodes.get('#toast').textContent,/up to 100 tracks/);
});

test('album Lyrics labels reuse known text and open a read-only dialog without requests or playback', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="lyrics-session"; playTracks(state.details.get("1"));');
  await p.run('openAlbum("1")'); await settle();
  assert.doesNotMatch(p.nodes.get('#album-page').innerHTML,/data-lyrics-view=/);
  assert.equal(p.run('trackLyrics.entries.size'),0);
  assert.equal(p.requests.filter(r=>(r.url.startsWith('/api/lyrics?')||r.url==='/api/lyrics')).length,0);
  p.setFetch(()=>({ok:true,json:async()=>({status:'ready',source:'ibroadcast',text:'<b>Preview verse</b>\nNext line',native_text:'Preview verse',can_save:true,can_lookup:false})}));
  p.run('setNowPlaying(true)'); await settle();
  p.run('setNowPlaying(false); renderAlbumView()');
  assert.match(p.nodes.get('#album-page').innerHTML,/data-lyrics-view="100"[^>]*title="Lyrics saved in iBroadcast"/);
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,index:player.index,paused:audio.paused,time:audio.currentTime,history:history.length})');
  const reads=p.requests.length;
  const trigger={dataset:{lyricsView:'100'},isConnected:true,focus(){this.focused=true;}};
  await p.click({'[data-lyrics-view]':trigger});
  assert.equal(p.nodes.get('#lyrics-viewer').open,true);
  assert.match(p.nodes.get('#lyrics-viewer-content').innerHTML,/&lt;b&gt;Preview verse&lt;\/b&gt;\nNext line/);
  assert.doesNotMatch(p.nodes.get('#lyrics-viewer-content').innerHTML,/<b>|textarea|data-play|data-lyrics-action/);
  assert.equal(p.run('currentHelpContext()'),'lyrics-viewer');
  await p.nodes.get('#lyrics-viewer').emit('cancel',{preventDefault(){}});
  assert.equal(p.nodes.get('#lyrics-viewer').open,false);
  assert.equal(trigger.focused,true);
  assert.equal(p.requests.length,reads);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,index:player.index,paused:audio.paused,time:audio.currentTime,history:history.length})'),before);
});

test('Lyrics labels update in place and reject missing, stale, disabled-source or replaced-library text', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="lyrics-session";');
  await p.run('openAlbum("1")'); await settle();
  const slot={dataset:{lyricsLabel:'100'},innerHTML:'',hidden:true};
  p.nodes.get('#album-page').querySelectorAll=selector=>selector==='[data-lyrics-label]'?[slot]:[];
  const albumHTML=p.nodes.get('#album-page').innerHTML;
  p.run('const badgeSelection=lyricsSelection(state.details.get("1").tracks[0]); const badgeEntry=lyricsEntry(badgeSelection); badgeEntry.data={status:"ready",source:"lrclib",text:"Public preview"}; refreshAlbumLyricsLabels()');
  assert.equal(slot.hidden,false);
  assert.match(slot.innerHTML,/Lyrics available from LRCLIB/);
  assert.equal(p.nodes.get('#album-page').innerHTML,albumHTML,'Only the label changes, not album controls or focus');
  await p.click({'[data-lyrics-view]':{dataset:{lyricsView:'100'}}});
  assert.match(p.nodes.get('#lyrics-viewer-content').innerHTML,/https:\/\/lrclib.net\/|Public preview/);
  p.run('showScreen("albums")');
  assert.equal(p.nodes.get('#lyrics-viewer').open,false);
  await p.run('openAlbum("1")');
  for (const status of ['missing','instrumental','not_cached']) {
    p.run(`badgeEntry.data.status=${JSON.stringify(status)}; refreshAlbumLyricsLabels()`);
    assert.equal(slot.hidden,true);
  }
  p.run('badgeEntry.data.status="ready"; state.connection.playback_session="other-session"; refreshAlbumLyricsLabels()');
  assert.equal(slot.hidden,true);
  await p.click({'[data-lyrics-view]':{dataset:{lyricsView:'100'}}});
  assert.equal(p.nodes.get('#lyrics-viewer').open,false);
  p.run('state.connection.playback_session="lyrics-session"; refreshAlbumLyricsLabels()');
  assert.equal(slot.hidden,false);
  p.run('invalidateLyricsSource()');
  assert.equal(slot.hidden,true);
  p.run('badgeEntry.data={status:"ready",source:"ibroadcast",text:"Old library"}; state.details=new Map(state.details); refreshAlbumLyricsLabels()');
  assert.equal(slot.hidden,true);
  assert.equal(p.requests.filter(r=>(r.url.startsWith('/api/lyrics?')||r.url==='/api/lyrics')).length,0);
});

test('free accounts can read native and public lyrics but have no lyrics editing or Premium quality controls', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.premium=false; state.connection.playback_session="lyrics-session"; editing={originals:[state.details.get("1")],trackPatches:{},dirty:new Set()}; const CSS={escape:value=>String(value)}; $("#track-inline").scrollIntoView=()=>{}; $("#editor").showModal();');
  let response={status:'ready',source:'ibroadcast',text:'Stored preview',native_text:'Stored preview',can_save:false,can_lookup:false};
  p.setFetch(()=>({ok:true,json:async()=>response}));
  p.run('editTrack(String(editing.originals[0].tracks[0].id))'); await settle();
  assert.match(p.nodes.get('#track-lyrics').innerHTML,/Stored preview/);
  assert.doesNotMatch(p.nodes.get('#track-lyrics').innerHTML,/textarea|Review lyrics|Use these lyrics|Save lyrics|Premium/);
  response={status:'not_cached',source:'ibroadcast',text:'',native_text:'',can_save:false,can_lookup:true};
  await p.run('loadTrackLyrics(visibleLyricsSelection("track"),lyricsEntry(visibleLyricsSelection("track")))');
  assert.match(p.nodes.get('#track-lyrics').innerHTML,/Find lyrics on LRCLIB/);
  response={status:'ready',source:'lrclib',text:'Public preview',native_text:'',can_save:false,can_lookup:false};
  await p.run('loadTrackLyrics(visibleLyricsSelection("track"),lyricsEntry(visibleLyricsSelection("track")),true)');
  assert.match(p.nodes.get('#track-lyrics').innerHTML,/Public preview|LRCLIB/);
  assert.doesNotMatch(p.nodes.get('#track-lyrics').innerHTML,/textarea|Review lyrics|Use these lyrics/);
  p.run('lyricsEntry(visibleLyricsSelection("track")).data.can_save=true; renderLyrics("track")');
  await p.run('reviewTrackLyrics(visibleLyricsSelection("track"),lyricsEntry(visibleLyricsSelection("track")))');
  assert.equal(p.requests.filter(r=>r.url==='/api/lyrics/review').length,0,'Known free account overrides old cached capability');
  p.run('lookup.sources=[{name:"lrclib",enabled:true,selected:true}]; lookup.streamQuality="orig"; openSettings()');
  assert.match(p.nodes.get('#settings-content').innerHTML,/MP3 128 kbps/);
  assert.doesNotMatch(p.nodes.get('#settings-content').innerHTML,/name="stream_quality"|Original file \(Premium\)|MP3 320/);
  assert.equal(p.run('lookup.streamQuality'),'orig','Opening settings does not rewrite a saved preference');
  p.run('state.connection.premium=true; openSettings(); renderLyrics("track")');
  assert.match(p.nodes.get('#settings-content').innerHTML,/name="stream_quality"|Original file \(Premium\)/);
  p.run('closeSettings(); renderLyrics("track")');
  assert.match(p.nodes.get('#track-lyrics').innerHTML,/textarea|Review lyrics/);
});

test('Now playing reads native lyrics lazily, escapes text and leaves audio and queue intact', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="lyrics-session"; playTracks(state.details.get("1"));');
  assert.equal(p.requests.filter(r=>(r.url.startsWith('/api/lyrics?')||r.url==='/api/lyrics')).length,0);
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,index:player.index})');
  p.setFetch(()=>({ok:true,json:async()=>({status:'ready',source:'ibroadcast',text:'<script>Verse</script>\nNext',native_text:'Verse',can_save:true,can_lookup:false,before_token:'before'})}));
  p.run('setNowPlaying(true)'); await settle();
  const html=p.nodes.get('#now-playing-lyrics').innerHTML;
  assert.match(html,/&lt;script&gt;Verse&lt;\/script&gt;/);
  assert.doesNotMatch(html,/<script>|Find lyrics/);
  assert.match(html,/<summary>iBroadcast<\/summary>/);
  p.run('renderNowPlaying()'); await settle();
  assert.equal(p.requests.filter(r=>r.url.startsWith('/api/lyrics?')).length,1);
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,index:player.index})'),before);
});

test('LRCLIB lookup is explicit and a late reply cannot fill a replacement library', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="lyrics-session"; playTracks(state.details.get("1"));');
  p.setFetch(()=>({ok:true,json:async()=>({status:'not_cached',source:'ibroadcast',native_text:'',text:'',can_save:true,can_lookup:true,before_token:'before'})}));
  p.run('setNowPlaying(true)'); await settle();
  assert.match(p.nodes.get('#now-playing-lyrics').innerHTML,/Find lyrics on LRCLIB/);
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
  p.setFetch(()=>({ok:true,json:async()=>({status:'ready',source:'lrclib',text:'Public verse',native_text:'',can_save:true,can_lookup:false,before_token:'before'})}));
  await p.run('loadTrackLyrics(visibleLyricsSelection("player"), lyricsEntry(visibleLyricsSelection("player")), true)');
  assert.match(p.nodes.get('#now-playing-lyrics').innerHTML,/Public verse|LRCLIB/);
  assert.equal(p.requests.filter(r=>r.url==='/api/lyrics').length,1);
  let release;
  p.setFetch(()=>new Promise(resolve=>{release=resolve;}));
  p.run('loadTrackLyrics(visibleLyricsSelection("player"), lyricsEntry(visibleLyricsSelection("player")), true)');
  const html=p.nodes.get('#now-playing-lyrics').innerHTML;
  p.run('state.details=new Map(); resetTrackLyrics()');
  release({ok:true,json:async()=>({status:'ready',source:'lrclib',text:'Stale verse'})}); await settle();
  assert.equal(p.nodes.get('#now-playing-lyrics').innerHTML,html);
  assert.equal(p.run('trackLyrics.entries.size'),0);
});

test('track lyrics use a separate editable field and explicit review, without normal metadata patches', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="lyrics-session"; editing={originals:[state.details.get("1")],trackPatches:{},dirty:new Set()}; const CSS={escape:value=>String(value)}; $("#track-inline").scrollIntoView=()=>{}; $("#editor").showModal();');
  p.setFetch((url)=>({ok:true,json:async()=>url==='/api/lyrics/review'
    ? {id:'lyrics-review-id',title:'Track',before:'Old verse',after:'New verse'}
    : {status:'ready',source:'ibroadcast',text:'Old verse',native_text:'Old verse',can_save:true,can_lookup:false,before_token:'before'}}));
  p.run('editTrack(String(editing.originals[0].tracks[0].id))'); await settle();
  const html=p.nodes.get('#track-lyrics').innerHTML;
  assert.match(html,/textarea id="track-lyrics-text"/);
  assert.match(html,/Old verse/);
  assert.doesNotMatch(html,/data-key="lyrics"/);
  p.run('lyricsEntry(visibleLyricsSelection("track")).draft="New verse"');
  const beforeClick=p.nodes.get('#track-inline').innerHTML;
  p.run('let lyricsReopened=0; const lyricsOriginalEdit=editTrack; editTrack=()=>{lyricsReopened+=1;}');
  await p.click({'[data-track]':p.nodes.get('#track-inline')});
  assert.equal(p.run('lyricsReopened'),0);
  p.run('editTrack=lyricsOriginalEdit');
  assert.equal(p.nodes.get('#track-inline').innerHTML,beforeClick,'Clicks inside the track pane must not reopen the editor');
  await p.run('reviewTrackLyrics(visibleLyricsSelection("track"), lyricsEntry(visibleLyricsSelection("track")))');
  assert.equal(p.nodes.get('#lyrics-review').open,true);
  assert.match(p.nodes.get('#lyrics-review-content').innerHTML,/Old verse|New verse/);
  assert.equal(p.requests.filter(r=>r.url==='/api/lyrics/save').length,0);
  p.setFetch(()=>({ok:true,json:async()=>({status:'saved'})}));
  await p.run('saveTrackLyrics()'); await settle();
  assert.equal(p.requests.filter(r=>r.url==='/api/lyrics/save').length,1);
  assert.deepEqual(p.json('editing.trackPatches'),{});
  assert.equal(p.run('trackLyrics.busy'),false);
});

test('changing the lyrics source invalidates public results while preserving a typed native draft', async () => {
  const p=page(); await settle();
  p.run('state.mode="live"; state.connection.playback_session="lyrics-session"; playTracks(state.details.get("1"));');
  p.setFetch(()=>({ok:true,json:async()=>({status:'not_cached',source:'ibroadcast',native_text:'',text:'',can_save:true,can_lookup:false,before_token:'before'})}));
  p.run('setNowPlaying(true)'); await settle();
  p.run('lyricsEntry(visibleLyricsSelection("player")).draft="Keep typed lyrics"; lookup.sources=[{name:"lrclib",enabled:true,selected:true}]; applyLookupSources([{name:"lrclib",enabled:false,selected:false}]);');
  await settle();
  assert.equal(p.run('lyricsEntry(visibleLyricsSelection("player")).draft'),'Keep typed lyrics');
  assert.doesNotMatch(p.nodes.get('#now-playing-lyrics').innerHTML,/Find lyrics on LRCLIB/);
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
});

test('editor tabs keep both drafts in one review without requests, playback or history changes', async () => {
  const p=page(); await settle();
  await p.run('openEditor([state.albums[0].id])');
  const html=p.nodes.get('#editor-content').innerHTML;
  assert.match(html,/id="editor-tabs"[^>]*role="tablist"/);
  assert.match(html,/id="editor-tracks-panel"[^>]*hidden/);
  assert.equal(p.nodes.get('#editor-album-panel').hidden,false);
  assert.equal(p.nodes.get('#editor-tracks-panel').hidden,true);
  const input={value:'Changed album title',type:'text',disabled:false};
  p.nodes.get('#metadata-form').elements={namedItem:key=>key==='name'?input:null};
  p.run('$("#track-inline")');
  const pane=p.nodes.get('#track-inline');
  pane.dataset.track=p.run('String(editing.originals[0].tracks[0].id)');
  const trackInput={value:'Changed track title',type:'text',dataset:{key:'title'}};
  pane.querySelectorAll=selector=>selector==='input[data-key]'?[trackInput]:[];
  pane.innerHTML='Keep the existing track form';
  p.run('editing.dirty.add("name")');
  const requests=p.requests.length, history=p.history.length;
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src})');
  await p.click({'[data-editor-tab]':{dataset:{editorTab:'tracks'}}});
  assert.equal(p.run('editing.tab'),'tracks');
  assert.equal(p.nodes.get('#editor-album-panel').hidden,true);
  assert.equal(p.nodes.get('#editor-tracks-panel').hidden,false);
  assert.equal(p.nodes.get('#editor-layout').classList.contains('editing-tracks'),true);
  await p.click({'[data-editor-tab]':{dataset:{editorTab:'album'}}});
  assert.equal(pane.innerHTML,'Keep the existing track form');
  assert.equal(trackInput.value,'Changed track title');
  assert.equal(input.value,'Changed album title');
  assert.equal(p.requests.length,requests);
  assert.equal(p.history.length,history);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src})'),before);
  p.run('buildReview()');
  assert.equal(p.run('pending.changes.length'),2);
  assert.equal(p.run('pending.changes.find(c=>c.kind==="album").fields.name.after'),'Changed album title');
  assert.equal(p.run('pending.changes.find(c=>c.kind==="track").fields.title.after'),'Changed track title');
});

test('editor tabs support keyboard focus and reveal the correct panel for invalid fields', async () => {
  const p=page(); await settle(); await p.run('openEditor([state.albums[0].id])');
  const key=async(key,tab)=>p.emitDocument('keydown',{key,target:{closest:selector=>selector==='#editor-tabs [data-editor-tab]'?{dataset:{editorTab:tab}}:null},preventDefault(){}});
  await key('ArrowRight','album');
  assert.equal(p.run('editing.tab'),'tracks');
  assert.equal(p.nodes.get('#editor-tab-tracks').getAttribute('aria-selected'),'true');
  assert.equal(p.nodes.get('#editor-tab-tracks').getAttribute('tabindex'),'0');
  assert.equal(p.nodes.get('#editor-tab-album').getAttribute('tabindex'),'-1');
  assert.equal(p.run('document.activeElement === $("#editor-tab-tracks")'),true);
  assert.equal(p.run('currentHelpContext()'),'editing-tracks');
  await key('Home','tracks'); assert.equal(p.run('editing.tab'),'album');
  await key('End','album'); assert.equal(p.run('editing.tab'),'tracks');
  const form=p.nodes.get('#metadata-form');
  form.checkValidity=()=>false; form.reportValidity=()=>false;
  form.querySelector=selector=>selector===':invalid'?{closest:()=>null}:null;
  p.run('buildReview()'); assert.equal(p.run('editing.tab'),'album');
  const pane=p.nodes.get('#track-inline');
  pane.dataset.track=p.run('String(editing.originals[0].tracks[0].id)');
  pane.querySelectorAll=()=>[{value:'',type:'text',dataset:{key:'title'}}];
  p.run('buildReview()'); assert.equal(p.run('editing.tab'),'tracks');
  assert.equal(p.run('pending'),null);
});

test('bulk artist editing keeps its existing shared fields without individual track tabs', async () => {
  const p=page(); await settle();
  p.run('setArtist(state.albums[0].artist)');
  const ids=p.json('state.albums.filter(a=>a.artist===state.artist).map(a=>a.id)');
  assert.ok(ids.length>1);
  await p.run(`openEditor(${JSON.stringify(ids)})`);
  assert.equal(p.run('editing.bulk'),true);
  assert.doesNotMatch(p.nodes.get('#editor-content').innerHTML,/id="editor-tabs"|id="editor-tracks-panel"/);
  assert.match(p.nodes.get('#editor-content').innerHTML,/Edit selected albums/);
});

async function playlistOrderPage({size=4,offset=0}={}) {
  const p=page(); await settle();
  const before=size===4?[100,101,100,99999]:Array.from({length:size},(_,i)=>100+i);
  const data={id:'81',name:'Order <example>',before_token:'review-token',before,
    tracks:before,rows:[],total:size,stored_total:size,offset,description:'Keep',duration:180};
  p.run(`state.mode="live"; state.connection.playback_session="order-session"; playTracks(state.details.get("1")); state.screen="playlists"; collectionsView.playlist="81"; collectionsView.data=${JSON.stringify(data)}; collectionsView.offset=${offset}`);
  p.setFetch((url)=>{
    if(url.startsWith('/api/playlist/order?')) {
      const positions=new URL(url,'http://localhost').searchParams.get('positions').split(',').map(Number);
      return {ok:true,json:async()=>({rows:positions.map(source=>({id:String(before[source]),source_position:source,
        available:source!==3,title:source===3?'Unavailable track':`Track <${source}>`,artist:'Preview artist'}))})};
    }
    if(url.startsWith('/api/playlists?')) return {ok:true,json:async()=>data};
    throw Error('Unexpected request '+url);
  });
  return {p,data};
}

test('playlist order is a separate local draft, preserving repeats, unavailable positions and playback on cancel', async()=>{
  const {p}=await playlistOrderPage();
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,before:collectionsView.data.before,history:state.history})');
  p.run('openPlaylistOrder()'); await settle();
  assert.match(p.nodes.get('#playlist-order-content').innerHTML,/Track &lt;0&gt;/);
  assert.match(p.nodes.get('#playlist-order-content').innerHTML,/Unavailable track/);
  assert.equal(p.nodes.get('#playlist-order-save').disabled,true);
  assert.equal(p.run('currentHelpContext()'),'playlist-order');
  p.run('movePlaylistOrder(0,2)'); await settle();
  assert.deepEqual(p.json('playlistOrder.draft.order'),[1,2,0,3]);
  assert.equal(p.nodes.get('#playlist-order-save').disabled,false);
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
  p.run('closePlaylistOrder()');
  assert.equal(p.nodes.get('#playlist-order').open,false);
  assert.equal(p.run('playlistOrder.draft'),null);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,before:collectionsView.data.before,history:state.history})'),before);
});

test('Move to position crosses bounded pages and keeps every original position exactly once', async()=>{
  const {p}=await playlistOrderPage({size:1200,offset:800});
  p.run('openPlaylistOrder()'); await settle();
  await p.click({'[data-order-move]':{dataset:{orderMove:'850'}}});
  assert.match(p.nodes.get('#playlist-order-content').innerHTML,/id="playlist-order-move"/);
  await p.emitDocument('submit',{target:{id:'playlist-order-move',elements:{position:{value:'10'}}},preventDefault(){}});
  await settle();
  assert.equal(p.run('playlistOrder.draft.order[9]'),850);
  assert.equal(p.run('playlistOrder.draft.offset'),0);
  assert.equal(p.run('new Set(playlistOrder.draft.order).size'),1200);
  assert.equal(p.run('playlistOrder.draft.rows.size'),100);
  assert.equal(p.run('collectionsView.data.before[850]'),950);
  const reads=p.requests.filter(r=>r.url.startsWith('/api/playlist/order?'));
  assert.equal(reads.length,2);
  for(const read of reads) assert.equal(new URL(read.url,'http://localhost').searchParams.get('positions').split(',').length,100);
  assert.match(p.nodes.get('#playlist-order-status').textContent,/position 10/);
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
  const order=p.run('JSON.stringify(playlistOrder.draft.order)');
  for(const position of [-1,0,1201,1.5]) {
    p.run('playlistOrder.draft.move=850');
    await p.emitDocument('submit',{target:{id:'playlist-order-move',elements:{position:{value:String(position)}}},preventDefault(){}});
    assert.equal(p.run('JSON.stringify(playlistOrder.draft.order)'),order);
  }
});

test('playlist handles support keyboard and drag insertion without accepting external drops', async()=>{
  const {p}=await playlistOrderPage(); p.run('openPlaylistOrder()'); await settle();
  const handle={dataset:{orderHandle:'0'}};
  const target={closest:selector=>selector==='[data-order-handle]'?handle:null};
  await p.emitDocument('keydown',{key:'ArrowDown',target,preventDefault(){}}); await settle();
  assert.deepEqual(p.json('playlistOrder.draft.order'),[1,0,2,3]);
  const row={dataset:{orderRow:'3'},getBoundingClientRect:()=>({top:100,height:40}),classList:{add(){},remove(){}}};
  const drop={target:{closest:selector=>selector==='[data-order-row]'?row:null},clientY:139,preventDefault(){},dataTransfer:{}};
  await p.emitDocument('drop',drop); assert.deepEqual(p.json('playlistOrder.draft.order'),[1,0,2,3]);
  await p.emitDocument('dragstart',{target,dataTransfer:{setData(){}}});
  await p.emitDocument('dragover',drop); await p.emitDocument('drop',drop); await settle();
  assert.deepEqual(p.json('playlistOrder.draft.order'),[1,2,3,0]);
  assert.equal(p.run('playlistOrder.drag'),null);
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
});

test('playlist order saves once with positions only and waits for full confirmation without touching playback', async()=>{
  const {p,data}=await playlistOrderPage(); p.run('openPlaylistOrder()'); await settle();
  p.run('movePlaylistOrder(3,0)'); await settle();
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})');
  let send,read; const bodies=[];
  p.setFetch((url,options)=>{
    if(url==='/api/playlist') { bodies.push(JSON.parse(options.body)); return new Promise(resolve=>send=resolve); }
    if(url==='/api/jobs/order-job') return new Promise(resolve=>read=resolve);
    if(url.startsWith('/api/playlists?')) return {ok:true,json:async()=>data};
    throw Error('Unexpected request '+url);
  });
  const saving=p.run('savePlaylistOrder()');
  p.run('savePlaylistOrder(); closePlaylistOrder()');
  assert.equal(bodies.length,1); assert.equal(p.nodes.get('#playlist-order').open,true);
  assert.deepEqual(bodies[0],{action:'reorder',playlist:'81',before_token:'review-token',before_name:'Order <example>',session:'order-session',positions:[3,0,1,2],approved:true});
  send({ok:true,json:async()=>({job:'order-job'})}); await settle();
  assert.match(p.nodes.get('#playlist-order-status').textContent,/Checking playlist order/);
  read({ok:true,json:async()=>({state:'done',results:[{id:'81',status:'saved'}]})}); await saving; await settle();
  assert.equal(p.nodes.get('#playlist-order').open,false);
  assert.equal(p.run('collectionsView.busy'),false);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'),before);
});

test('uncertain order saves cannot repeat and stale or cancelled page replies cannot restore drafts', async()=>{
  for(const kind of ['network','unverified']) {
    const {p}=await playlistOrderPage(); p.run('openPlaylistOrder()'); await settle(); p.run('movePlaylistOrder(3,0)');
    let posts=0;
    p.setFetch(url=>{
      if(url==='/api/playlist') { posts++; if(kind==='network') throw Error('Connection lost'); return {ok:true,json:async()=>({job:'order-job'})}; }
      return {ok:true,json:async()=>({state:'done',results:[{id:'81',status:'unverified'}]})};
    });
    await p.run('savePlaylistOrder()'); await p.run('savePlaylistOrder()');
    assert.equal(posts,1);
    assert.match(p.nodes.get('#playlist-order-status').textContent,/will not be sent again/);
    assert.equal(p.nodes.get('#playlist-order-save').disabled,true);
  }
  for(const change of ['cancel','navigation','library','session']) {
    const {p}=await playlistOrderPage(); let release;
    p.setFetch(()=>new Promise(resolve=>release=resolve)); p.run('openPlaylistOrder()');
    if(change==='cancel') p.run('closePlaylistOrder()');
    if(change==='navigation') p.run('showScreen("albums")');
    if(change==='library') p.run('useLocal(demoLibrary(),"demo")');
    if(change==='session') p.run('state.connection.playback_session="other-session"');
    release({ok:true,json:async()=>({rows:[]})}); await settle();
    assert.equal(p.run('Boolean(playlistOrderCurrent())'),false);
    assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
  }
});

test('playlist search is paginated across the loaded playlist, clearable and keeps full playback and history state', async () => {
  const p=livePage(); await settle();
  p.run('playTracks(state.details.get("1")); state.screen="playlists"; collectionsView.playlist="88"; collectionsView.offset=200');
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src})');
  p.setFetch(url=>({ok:true,json:async()=>({id:'88',name:'Search playlist',description:'',total:500,matched_total:105,offset:0,
    tracks:[101,102,101],before:[101,102,101],rows:[{id:'101',title:'Needle',artist:'Artist',album:'Album',album_id:'1',position:432,length:180}]})}));
  const {input,clear}=searchClearFixture(p,'collection-search','Needle');
  input.focus(); input.dispatchEvent(new Event('input',{bubbles:true})); p.flushTimers(300); await settle();
  assert.equal(p.requests.at(-1).url,'/api/playlists?id=88&q=Needle&offset=0');
  const html=p.nodes.get('#collections-page').innerHTML;
  assert.match(html,/105 matching tracks/); assert.match(html,/data-playlist-position="432"/);
  assert.match(html,/1 \/ 2/); assert.match(html,/Search this playlist/);
  assert.equal(p.run('document.activeElement.id'),'collection-search');
  assert.equal(p.json('viewState(0).collections').query,'Needle');
  assert.deepEqual(p.json('collectionsView.data.tracks'),[101,102,101]);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src})'),before);
  await clear(); p.flushTimers(300); await settle();
  assert.equal(p.requests.at(-1).url,'/api/playlists?id=88&offset=0');
  assert.equal(p.run('collectionsView.query'),'');
});

test('filtered large-playlist row playback uses its original-position mapping and late search results are ignored', async () => {
  const p=livePage(); await settle();
  p.run('state.screen="playlists"; collectionsView.playlist="88"; collectionsView.query="new"');
  let oldReply;
  p.setFetch(url=>{
    if(url.includes('q=old')) return new Promise(resolve=>{oldReply=resolve;});
    if(url==='/api/queue-tracks') return {ok:true,json:async()=>({tracks:[101,102].map(id=>({id:String(id),title:'Track '+id,artist:'Artist',album:{id:'1',name:'Album'}}))})};
    return {ok:true,json:async()=>({id:'88',name:'New results',description:'',total:20000,matched_total:2,large:true,tracks:[101,102],rows:[],page_positions:[12000,19000],offset:0})};
  });
  p.run('collectionsView.query="old"'); const old=p.run('renderCollections()'); await settle();
  p.run('collectionsView.query="new"'); await p.run('renderCollections()');
  oldReply({ok:true,json:async()=>({id:'88',name:'Old results',tracks:[],rows:[],total:0})}); await old;
  assert.equal(p.run('collectionsView.data.name'),'New results');
  await p.click({'[data-playlist-play], [data-playlist-shuffle], [data-playlist-position], [data-playlist-edit]':{dataset:{playlistPosition:'19000'},hasAttribute:key=>key==='data-playlist-position'}});
  assert.equal(p.run('player.index'),1);
  assert.deepEqual(p.json('player.queue.map(t=>t.id)'),['101','102']);
});

async function playlistRemovePage() {
  const p=livePage(); await settle();
  const data={id:'88',name:'My <playlist>',description:'',total:101,matched_total:101,offset:100,
    before:[999999,101,102,101],before_token:'snapshot',tracks:[101,102,101],
    rows:[{id:'101',title:'Repeated <track>',artist:'Artist',album:'Album',album_id:'1',position:2,stored_position:3,length:180}]};
  p.run(`state.screen="playlists"; state.connection.playback_session="remove-session"; collectionsView.playlist="88"; collectionsView.query="Repeated"; collectionsView.offset=100; playTracks(state.details.get("1")); collectionsView.data=${JSON.stringify(data)}`);
  return {p,data};
}

test('playlist row cross reviews exactly the selected occurrence without requests or playback changes', async () => {
  const {p,data}=await playlistRemovePage();
  p.setFetch(()=>({ok:true,json:async()=>data})); await p.run('renderCollections()');
  assert.match(p.nodes.get('#collections-page').innerHTML,/data-playlist-remove="3"/);
  assert.match(p.nodes.get('#collections-page').innerHTML,/Remove Repeated &lt;track&gt; from playlist, position 3/);
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'), requests=p.requests.length;
  await p.click({'[data-playlist-remove]':{dataset:{playlistRemove:'3'}}});
  assert.equal(p.requests.length,requests);
  assert.deepEqual(p.json('playlistDraft.body'),{action:'remove-track',playlist:'88',position:3,track:101,approved:true,before_token:'snapshot',before_name:'My <playlist>',session:'remove-session'});
  assert.match(p.nodes.get('#playlist-dialog-content').innerHTML,/Only this occurrence is removed/);
  assert.match(p.nodes.get('#playlist-dialog-content').innerHTML,/&lt;track&gt;/);
  p.run('$("#playlist-dialog").close()'); await p.run('savePlaylistDraft()');
  assert.equal(p.requests.length,requests);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'),before);
});

test('confirmed playlist row removal sends once, retains search and playback and clamps the last result page', async () => {
  const {p,data}=await playlistRemovePage();
  p.run('openPlaylistTrackRemove(3)');
  const before=p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})');
  let finish;
  p.setFetch((url,options)=>{
    if(url==='/api/playlist') {
      assert.equal(JSON.parse(options.body).position,3);
      assert.equal(JSON.parse(options.body).action,'remove-track');
      return new Promise(resolve=>{finish=resolve;});
    }
    if(url.startsWith('/api/jobs/')) return {ok:true,json:async()=>({state:'done',results:[{id:'88',status:'saved'}]})};
    assert.equal(url,'/api/playlists?id=88&q=Repeated&offset=0');
    return {ok:true,json:async()=>({...data,matched_total:100,total:100,offset:0,rows:[]})};
  });
  const save=p.run('savePlaylistDraft()'); await settle(); await p.run('savePlaylistDraft()');
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist').length,1);
  finish({ok:true,json:async()=>({id:'88',job:'remove-job'})}); await save;
  assert.equal(p.run('collectionsView.query'),'Repeated'); assert.equal(p.run('collectionsView.offset'),0);
  assert.equal(p.nodes.get('#playlist-dialog').open,false);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'),before);
});

test('playlist row removal blocks stale sessions and consumes uncertain sends without retry', async () => {
  const {p}=await playlistRemovePage(); p.run('openPlaylistTrackRemove(3); state.connection.playback_session="other"');
  const count=p.requests.length; await p.run('savePlaylistDraft()'); assert.equal(p.requests.length,count);
  p.run('$("#playlist-dialog").close(); state.connection.playback_session="remove-session"; openPlaylistTrackRemove(3)');
  p.setFetch(()=>{throw Error('Connection lost after send');});
  await p.run('savePlaylistDraft()'); await p.run('savePlaylistDraft()');
  assert.equal(p.requests.filter(r=>r.url==='/api/playlist').length,1);
  assert.equal(p.run('playlistDraft.body'),null);
  assert.equal(p.nodes.get('#playlist-dialog').open,false);
  p.run('collectionsView.data.large=true; openPlaylistTrackRemove(3)');
  assert.equal(p.nodes.get('#playlist-dialog').open,false);
});

async function playlistOrderSearchPage() {
  const {p,data}=await playlistOrderPage({size:205});
  const respond=(url,options)=>{
    if(url.startsWith('/api/playlist/order?')) {
      const params=new URL(url,'http://localhost').searchParams;
      if(params.has('q')) return {ok:true,json:async()=>({positions:params.get('q')==='empty'?[]:[1,150,204]})};
      const positions=params.get('positions').split(',').map(Number);
      return {ok:true,json:async()=>({rows:positions.map(source=>({id:String(data.before[source]),source_position:source,available:true,title:`Found ${source}`,artist:'Preview'}))})};
    }
    if(url==='/api/playlist') return {ok:true,json:async()=>({id:'81',job:'saved-order'})};
    if(url.startsWith('/api/jobs/')) return {ok:true,json:async()=>({state:'done',results:[{id:'81',status:'saved'}]})};
    if(url.startsWith('/api/playlists?')) return {ok:true,json:async()=>data};
    throw Error('Unexpected request '+url);
  };
  p.setFetch(respond); p.run('openPlaylistOrder()'); await settle();
  return {p,data,respond};
}

async function typePlaylistOrderSearch(p,query) {
  const input=p.nodes.get('#playlist-order-search'); input.id='playlist-order-search'; input.value=query;
  input.focus(); input.dispatchEvent(new Event('input',{bubbles:true})); p.flushTimers(300); await settle();
}

test('playlist order search preserves local moves, full position numbers and playback across pages and clearing', async()=>{
  const {p}=await playlistOrderSearchPage();
  p.run('movePlaylistOrder(0,10)'); await settle();
  const order=p.run('JSON.stringify(playlistOrder.draft.order)');
  const playback=p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})');
  await typePlaylistOrderSearch(p,'Found');
  assert.equal(p.run('JSON.stringify(playlistOrder.draft.order)'),order);
  assert.deepEqual(p.json('playlistOrderSources(playlistOrder.draft)'),[1,150,204]);
  assert.match(p.nodes.get('#playlist-order-content').innerHTML,/3 matching positions/);
  assert.match(p.nodes.get('#playlist-order-content').innerHTML,/position 151 of 205/);
  assert.equal(p.run('document.activeElement.id'),'playlist-order-search');
  await p.click({'[data-order-move]':{dataset:{orderMove:'204'}}});
  await p.emitDocument('submit',{target:{id:'playlist-order-move',elements:{position:{value:'45'}}},preventDefault(){}}); await settle();
  assert.equal(p.run('playlistOrder.draft.order[44]'),204);
  assert.deepEqual(p.json('playlistOrderSources(playlistOrder.draft)'),[1,204,150]);
  assert.match(p.nodes.get('#playlist-order-content').innerHTML,/position 45 of 205/);
  const moved=p.run('JSON.stringify(playlistOrder.draft.order)');
  await typePlaylistOrderSearch(p,'');
  assert.equal(p.run('JSON.stringify(playlistOrder.draft.order)'),moved);
  assert.equal(p.run('playlistOrderSources(playlistOrder.draft).length'),205);
  assert.equal(p.run('playlistOrder.draft.rows.size'),100);
  assert.equal(p.run('JSON.stringify({queue:player.queue,src:audio.src,history:state.history})'),playback);
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
  p.run('closePlaylistOrder()'); assert.equal(p.run('playlistOrder.draft'),null);
});

test('saving from playlist order search still sends the full permutation and retains hidden positions', async()=>{
  const {p}=await playlistOrderSearchPage(); await typePlaylistOrderSearch(p,'Found');
  p.run('movePlaylistOrder(204,44)'); await settle();
  const order=p.json('playlistOrder.draft.order');
  await p.run('savePlaylistOrder()');
  const saves=p.requests.filter(r=>r.url==='/api/playlist'); assert.equal(saves.length,1);
  const body=JSON.parse(saves[0].options.body);
  assert.deepEqual(body.positions,order); assert.equal(body.positions.length,205);
  assert.equal(new Set(body.positions).size,205); assert.equal(body.positions[44],204);
  assert.equal(p.nodes.get('#playlist-order').open,false);
});

test('late or cancelled order searches cannot restore results and zero matches stay bounded', async()=>{
  const {p,respond}=await playlistOrderSearchPage(); let old;
  p.setFetch((url,options)=>url.includes('q=old')?new Promise(resolve=>{old=resolve;}):respond(url,options));
  await typePlaylistOrderSearch(p,'old');
  await typePlaylistOrderSearch(p,'empty');
  assert.equal(p.run('playlistOrder.draft.loading'),false);
  assert.equal(p.run('playlistOrder.draft.rows.size'),0);
  assert.match(p.nodes.get('#playlist-order-content').innerHTML,/No playlist positions match/);
  old({ok:true,json:async()=>({positions:[204]})}); await settle();
  assert.equal(p.run('playlistOrder.draft.matches.size'),0);
  await typePlaylistOrderSearch(p,'old'); p.run('closePlaylistOrder()');
  old({ok:true,json:async()=>({positions:[204]})}); await settle();
  assert.equal(p.run('playlistOrder.draft'),null); assert.equal(p.nodes.get('#playlist-order').open,false);
});

async function albumLyricsImportPage() {
  const p=page(); await settle();
  p.run(`state.mode="live"; state.connection.premium=true; state.connection.playback_session="import-session";
    state.screen="album"; albumView.id="1"; albumView.request=17;
    state.details.get("1").tracks=[{id:"100",title:"Song One",artist:"Artist A",track:1},
      {id:"101",title:"Song Two",artist:"Artist A",track:2}];
    function sidecar(name,text){const bytes=new TextEncoder().encode(text);return {name,size:bytes.length,arrayBuffer:async()=>bytes.buffer};}
    openAlbumLyricsImport();`);
  return p;
}

function lyricsImportResponses(p, {before={}, save}={}) {
  p.setFetch(async (url, options) => {
    if(url.startsWith('/api/lyrics?')) {
      const id=new URL('http://test'+url).searchParams.get('track_id');
      return {ok:true,json:async()=>({native_text:before[id]||'',before_token:'token-'+id,can_save:true})};
    }
    const body=JSON.parse(options.body);
    if(url==='/api/lyrics/review') return {ok:true,json:async()=>({id:'review-'+body.track_id,
      before:before[body.track_id]||'',after:body.lyrics})};
    assert.equal(url,'/api/lyrics/save');
    if(save) return save(body);
    return {ok:true,json:async()=>({status:'saved'})};
  });
}

test('lyrics sidecar matching keeps version identity and uses both number and title', async () => {
  const p=await albumLyricsImportPage();
  assert.deepEqual(p.json('lyricsImportFilename("01 - SONG_One.lrc")'),{disc:null,track:1,title:'song one'});
  assert.deepEqual(p.json('lyricsImportFilename("CD2 - 03 - Track Title.txt")'),{disc:2,track:3,title:'track title'});
  assert.deepEqual(p.json('lyricsImportFilename("2-03 - Track Title.txt")'),{disc:2,track:3,title:'track title'});
  await p.run('addAlbumLyricsFiles([sidecar("01 - SONG_One.lrc","[00:01.00]First line"),sidecar("02 - Song Two (Live).txt","Other version"),sidecar("Song Two.txt","No number")])');
  assert.deepEqual(p.json('[...albumLyricsImport.pairs]'),[['100','0']]);
  assert.equal(p.requests.filter(r=>r.url.startsWith('/api/lyrics')).length,0);
});

test('lyrics import shows two columns, escapes local text and removes timing without playback', async () => {
  const p=await albumLyricsImportPage();
  const before=p.json('({queue:player.queue,src:audio.src,history:history.length})');
  await p.run('addAlbumLyricsFiles([sidecar("01 - Song One.lrc","[ar:Example]\\r\\n[00:01.00][00:02.00]<00:01.500><script>Example</script>\\r\\n[00:03.00]Next")])');
  assert.equal(p.run('albumLyricsImport.files[0].text'),'<script>Example</script>\nNext');
  await p.click({'[data-lyrics-import-file]':{dataset:{lyricsImportFile:'0'}}});
  const html=p.nodes.get('#lyrics-import-content').innerHTML;
  assert.match(html,/Album tracks|LRC \/ TXT files/);
  assert.match(html,/&lt;script&gt;Example&lt;\/script&gt;/);
  assert.doesNotMatch(html,/<script>Example/);
  assert.deepEqual(p.json('({queue:player.queue,src:audio.src,history:history.length})'),before);
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
});

test('duplicate filenames and multi-disc duplicate positions stay manual', async () => {
  const p=await albumLyricsImportPage();
  await p.run('addAlbumLyricsFiles([sidecar("01 - Song One.txt","First"),sidecar("01 - Song One.lrc","[00:01.0]Second")])');
  assert.equal(p.run('albumLyricsImport.pairs.size'),0);
  p.run('albumLyricsImport.files=[]; albumLyricsImport.nextFile=0; albumLyricsImport.tracks[1]={...albumLyricsImport.tracks[0],id:"101",disc:2}; albumLyricsImport.tracks[0].disc=1;');
  await p.run('addAlbumLyricsFiles([sidecar("01 - Song One.txt","Ambiguous")])');
  assert.equal(p.run('albumLyricsImport.pairs.size'),0);
  await p.run('addAlbumLyricsFiles([sidecar("CD2 - 01 - Song One.txt","Disc two")])');
  assert.equal(p.run('albumLyricsImport.pairs.size'),0,'The extra undistinguished candidate prevents an automatic choice');
  p.run('albumLyricsImport.files=albumLyricsImport.files.slice(1); autoMatchAlbumLyrics(albumLyricsImport)');
  assert.deepEqual(p.json('[...albumLyricsImport.pairs]'),[['101','1']]);
});

test('manual links can override suggestions, use each file once and explicitly unlink', async () => {
  const p=await albumLyricsImportPage();
  await p.run('addAlbumLyricsFiles([sidecar("Different name.txt","Manual text")])');
  await p.click({'[data-lyrics-import-file]':{dataset:{lyricsImportFile:'0'}}});
  await p.click({'#lyrics-import-link':{}});
  assert.deepEqual(p.json('[...albumLyricsImport.pairs]'),[['100','0']]);
  await p.click({'[data-lyrics-import-track]':{dataset:{lyricsImportTrack:'101'}}});
  await p.click({'#lyrics-import-link':{}});
  assert.deepEqual(p.json('[...albumLyricsImport.pairs]'),[['101','0']]);
  await p.click({'[data-lyrics-import-unlink]':{dataset:{lyricsImportUnlink:'101'}}});
  assert.equal(p.run('albumLyricsImport.pairs.size'),0);
});

test('invalid, empty, oversized and incorrectly encoded lyrics do not become writable imports', async () => {
  const p=await albumLyricsImportPage();
  await p.run('addAlbumLyricsFiles([sidecar("bad.mp3","Audio"),sidecar("empty.lrc","[ar:Artist]"),sidecar("large.txt","x".repeat(50001)),{name:"bad.txt",size:1,arrayBuffer:async()=>new Uint8Array([255]).buffer}])');
  assert.equal(p.run('albumLyricsImport.files.filter(f=>f.error).length'),4);
  assert.equal(p.run('albumLyricsImport.pairs.size'),0);
  assert.equal(p.nodes.get('#lyrics-import-review').disabled,true);
  assert.equal(p.run('lyricsImportDecode(new Uint8Array([255,254,65,0]).buffer)'),'A');
  assert.equal(p.run('lyricsImportDecode(new Uint8Array([254,255,0,65]).buffer)'),'A');
  await p.run('addAlbumLyricsFiles(Array.from({length:101},()=>sidecar("01 - Song One.txt","Too many")))');
  assert.equal(p.run('albumLyricsImport.files.length'),4);
});

test('review reads only linked native lyrics freshly and defaults to preserving existing text', async () => {
  const p=await albumLyricsImportPage();
  await p.run('addAlbumLyricsFiles([sidecar("01 - Song One.txt","Imported first"),sidecar("02 - Song Two.txt","Imported second")])');
  lyricsImportResponses(p,{before:{100:'Existing lyrics'}});
  await p.run('reviewAlbumLyricsImport()');
  assert.deepEqual(p.json('albumLyricsImport.rows.map(r=>r.status)'),['Keep existing lyrics','Ready']);
  assert.match(p.nodes.get('#lyrics-import-content').innerHTML,/Existing lyrics|Imported first|Replace existing lyrics/);
  const reads=p.requests.filter(r=>r.url.startsWith('/api/lyrics?'));
  assert.equal(reads.length,2);
  assert.ok(reads.every(r=>r.url.includes('refresh=1')));
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
  assert.equal(p.run('currentHelpContext()'),'lyrics-import');
});

test('explicit save serializes native single-track reviews, preserves scope and skips kept tracks', async () => {
  const p=await albumLyricsImportPage();
  await p.run('addAlbumLyricsFiles([sidecar("01 - Song One.txt","Imported first"),sidecar("02 - Song Two.txt","Imported second")])');
  lyricsImportResponses(p,{before:{100:'Keep this'}});
  await p.run('reviewAlbumLyricsImport()');
  await p.run('saveAlbumLyricsImport()');
  const prepares=p.requests.filter(r=>r.url==='/api/lyrics/review');
  assert.equal(prepares.length,1);
  const body=JSON.parse(prepares[0].options.body);
  assert.equal(body.track_id,'101'); assert.equal(body.before_token,'token-101');
  assert.equal(body.replace_existing,false); assert.equal(body.album_scope.albums[0].tracks.length,2);
  assert.equal(p.requests.filter(r=>r.url==='/api/lyrics/save').length,1);
  assert.deepEqual(p.json('albumLyricsImport.rows.map(r=>r.status)'),['Keep existing lyrics','Saved and confirmed']);
  assert.equal(p.run('trackLyrics.busy'),false);
  assert.equal(p.run('knownTrackLyrics(albumLyricsImport.tracks[1]).text'),'Imported second');
});

test('replacement is per track and included in the guarded native review', async () => {
  const p=await albumLyricsImportPage();
  await p.run('addAlbumLyricsFiles([sidecar("01 - Song One.txt","Replacement")])');
  lyricsImportResponses(p,{before:{100:'Original'}}); await p.run('reviewAlbumLyricsImport()');
  p.nodes.get('#lyrics-import-content').querySelector=()=>({textContent:''});
  await p.change({dataset:{lyricsImportReplace:'0'},checked:true,matches:()=>false,closest:()=>null});
  assert.equal(p.run('albumLyricsImport.rows[0].status'),'Replace existing lyrics');
  await p.run('saveAlbumLyricsImport()');
  const request=p.requests.find(r=>r.url==='/api/lyrics/review');
  assert.equal(JSON.parse(request.options.body).replace_existing,true);
});

test('an unconfirmed import stops remaining saves and cannot replay the review', async () => {
  const p=await albumLyricsImportPage();
  await p.run('addAlbumLyricsFiles([sidecar("01 - Song One.txt","First"),sidecar("02 - Song Two.txt","Second")])');
  lyricsImportResponses(p,{save:()=>({ok:true,json:async()=>({status:'unverified'})})});
  await p.run('reviewAlbumLyricsImport()'); await p.run('saveAlbumLyricsImport()');
  assert.deepEqual(p.json('albumLyricsImport.rows.map(r=>r.status)'),['Unconfirmed · check iBroadcast','Not sent']);
  assert.equal(p.requests.filter(r=>r.url==='/api/lyrics/save').length,1);
  await p.run('saveAlbumLyricsImport()');
  assert.equal(p.requests.filter(r=>r.url==='/api/lyrics/save').length,1);
});

test('stopping import finishes the current save/read-back and leaves subsequent tracks unsent', async () => {
  const p=await albumLyricsImportPage();
  await p.run('addAlbumLyricsFiles([sidecar("01 - Song One.txt","First"),sidecar("02 - Song Two.txt","Second")])');
  lyricsImportResponses(p,{save:()=>{p.run('albumLyricsImport.stop=true');return {ok:true,json:async()=>({status:'saved'})};}});
  await p.run('reviewAlbumLyricsImport()'); await p.run('saveAlbumLyricsImport()');
  assert.deepEqual(p.json('albumLyricsImport.rows.map(r=>r.status)'),['Saved and confirmed','Not sent']);
  assert.equal(p.requests.filter(r=>r.url==='/api/lyrics/save').length,1);
});

test('replaced library invalidates import and rejects late native reads', async () => {
  const p=await albumLyricsImportPage();
  await p.run('addAlbumLyricsFiles([sidecar("01 - Song One.txt","First")])');
  let release;
  p.setFetch(()=>new Promise(resolve=>{release=resolve;}));
  const pending=p.run('reviewAlbumLyricsImport()'); await settle();
  p.run('state.details=new Map(state.details); resetTrackLyrics()');
  release({ok:true,json:async()=>({native_text:'',can_save:true,before_token:'late'})}); await pending;
  assert.equal(p.run('albumLyricsImport'),null);
  assert.equal(p.nodes.get('#lyrics-import').open,false);
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
});

test('free accounts cannot open a lyrics import and navigation discards its local files', async () => {
  const p=await albumLyricsImportPage();
  await p.run('addAlbumLyricsFiles([sidecar("01 - Song One.txt","First")])');
  p.run('showScreen("artists")');
  assert.equal(p.run('albumLyricsImport'),null);
  p.run('state.screen="album"; state.connection.premium=false; openAlbumLyricsImport()');
  assert.equal(p.run('albumLyricsImport'),null);
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
});

test('removing an imported file frees its link without reusing file identities', async () => {
  const p=await albumLyricsImportPage();
  await p.run('addAlbumLyricsFiles([sidecar("01 - Song One.txt","First"),sidecar("02 - Song Two.txt","Second")])');
  await p.click({'[data-lyrics-import-remove]':{dataset:{lyricsImportRemove:'0'}}});
  assert.deepEqual(p.json('[...albumLyricsImport.pairs]'),[['101','1']]);
  await p.run('addAlbumLyricsFiles([sidecar("01 - Song One.txt","New first")])');
  assert.deepEqual(p.json('albumLyricsImport.files.map(f=>f.id)'),['1','2']);
  assert.equal(p.run('albumLyricsImport.pairs.get("100")'),'2');
});

test('discard confirmation preserves the import when declined and closes it on explicit acceptance', async () => {
  const p=await albumLyricsImportPage();
  await p.run('addAlbumLyricsFiles([sidecar("01 - Song One.txt","First")])');
  p.run('confirm=()=>false; closeAlbumLyricsImport()');
  assert.equal(p.run('albumLyricsImport.files.length'),1);
  assert.equal(p.nodes.get('#lyrics-import').open,true);
  p.run('confirm=()=>true; closeAlbumLyricsImport()');
  assert.equal(p.run('albumLyricsImport'),null);
  assert.equal(p.nodes.get('#lyrics-import').open,false);
});

test("import duration presentation follows mapped units without changing source records", () => {
  const p = page();
  p.run('csvImport.durationUnit="seconds"');
  assert.equal(p.run('csvSourceDuration("203.0")'), "3:23");
  assert.equal(p.run('csvSourceDuration("203,5")'), "3:23");
  assert.equal(p.run('csvSourceDuration("3:23")'), "3:23");
  assert.equal(p.run('csvSourceDuration("not a duration")'), "not a duration");
  assert.equal(p.run('csvSourceDuration("0")'), "0");
  assert.equal(p.run('csvSourceDuration("86401")'), "86401");
  p.run('csvImport.durationUnit="milliseconds"');
  assert.equal(p.run('csvSourceDuration("203000")'), "3:23");
  assert.equal(p.run('csvSourceDuration("3:23")'), "3:23");
  p.run('globalThis.durationRow={position:0,line:2,source:{title:"Song",artist:"Artist",album:"",duration:"203000",year:0,warnings:[]}}');
  assert.match(p.run('csvSource(durationRow)'), / · 3:23/);
  assert.equal(p.run('durationRow.source.duration'), "203000");
});

test("empty cleanup previews omit selection and paging while preserving report actions", async () => {
  const p = livePage(); await settle();
  p.nodes.set("#cleanup-selected", null);
  p.run('cleanupView.data={id:"empty",state:"preview",category:"genres",albums:0,tracks:0,groups:[],counts:{},batch_tracks:200,batch_albums:20}; renderCleanup()');
  let html = p.nodes.get('#cleanup-content').innerHTML;
  assert.match(html, /No changes found for this preview/);
  assert.match(html, /id="cleanup-export"/);
  assert.doesNotMatch(html, /data-cleanup-page|id="cleanup-select-all"|id="cleanup-approved"|id="cleanup-start"/);
  p.run('cleanupView.data.albums=1; cleanupView.data.tracks=1; renderCleanup()');
  html = p.nodes.get('#cleanup-content').innerHTML;
  assert.match(html, /id="cleanup-approved"/);
  assert.doesNotMatch(html, /data-cleanup-page/);
  p.run('cleanupView.data.albums=26; renderCleanup()');
  assert.match(p.nodes.get('#cleanup-content').innerHTML, /data-cleanup-page="25"/);
  assert.match(p.nodes.get('#cleanup-content').innerHTML, /1 \/ 2/);
});

test("a direct Overview address refreshes its initial disconnected placeholder after library loading", async () => {
  const p = page({hash:"#/overview",deferReady:true}); await settle();
  assert.match(p.nodes.get('#overview-page').innerHTML, /Connect your iBroadcast account/);
  const stats = {albums:2, tracks:3, health:{}, formats:[], uploads:[], top_tracks:[], top_albums:[], top_artists:[]};
  p.setStatusFetch(() => ({ok:true,json:async()=>({connected:true,playback_session:"overview-fixture"})}));
  p.setFetch(url => ({ok:true,json:async()=>url.startsWith('/api/library')
    ? {albums:[],artists:[],source:"cache"}
    : url === '/api/overview' ? {account:{username:"Overview fixture",preferences:{},linked:{}},stats} : {sources:[]}}));
  await p.emitDocument('DOMContentLoaded'); await settle();
  assert.equal(p.location.hash, '#/overview');
  assert.match(p.nodes.get('#overview-page').innerHTML, /Overview fixture/);
  assert.doesNotMatch(p.nodes.get('#overview-page').innerHTML, /Connect your iBroadcast account/);
  assert.equal(p.requests.filter(r=>r.url==='/api/overview').length,1);
  p.run('render(); render()'); await settle();
  assert.equal(p.requests.filter(r=>r.url==='/api/overview').length,1, 'Ordinary renders do not poll Overview');
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
});

test('gapless prototype keeps unsupported browsers on the ordinary player and exposes its limits in Settings', async()=>{
 const p=livePage();await settle();p.run('openSettings(); playTracks(state.details.get("1"))');
 assert.match(p.nodes.get('#settings-content').innerHTML,/Gapless playback.*Experimental · next track/);
 assert.match(p.nodes.get('#settings-content').innerHTML,/track-based time bar keeps the continuous buffer/);
 assert.equal(p.run('gaplessSupported()'),false);assert.equal(p.run('gaplessTrial.active'),null);
 assert.equal(p.nodes.get('#audio').src,'/api/stream/100?quality=128');
});
test('gapless system positions and seek targets stay relative to the current track',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1')); gaplessTrial.active={current:{start:10,end:14,entry:player.queue[0]}}; audio.duration=20;audio.currentTime=12.5;`);
 assert.equal(p.run('playerTrackPosition()'),2.5);assert.equal(p.run('playerTrackDuration()'),4);
 p.run('seekSystemPlayback(3)');assert.equal(p.nodes.get('#audio').currentTime,13);
 p.run('seekSystemPlayback(100)');assert.equal(p.nodes.get('#audio').currentTime,14);
 p.run('gaplessTrial.active=null; seekSystemPlayback(2)');assert.equal(p.nodes.get('#audio').currentTime,2);
});
test('gapless next-entry planning respects Repeat, play-next and queue removal',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1')); const firstGaplessEntry=player.queue[0]; const trialPlan={current:{entry:firstGaplessEntry}};`);
 assert.equal(p.run('gaplessCandidate(trialPlan).entry===player.queue[1]'),true);
 p.run('player.repeat="track"');assert.equal(p.run('gaplessCandidate(trialPlan).entry===player.queue[0]'),true);
 p.run('player.repeat="queue"; trialPlan.current.entry=player.queue.at(-1)');assert.equal(p.run('gaplessCandidate(trialPlan).wrap'),true);
 p.run('player.repeat="none"');assert.equal(p.run('gaplessCandidate(trialPlan)'),null);
 p.run('player.queue=[]');assert.equal(p.run('gaplessCandidate(trialPlan)'),null);
});
test('gapless cancellation aborts pending streams and never resurrects a stopped queue',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));let abortedGapless=0;gaplessTrial.active={controllers:new Set([{abort(){abortedGapless++;}}]),timer:1,url:'blob:fixture'};stopPlayer();`);
 assert.equal(p.run('abortedGapless'),1);assert.equal(p.run('gaplessTrial.active'),null);assert.deepEqual(p.json('player.queue'),[]);
 assert.equal(p.nodes.get('#audio').src,undefined);assert.equal(p.nodes.get('#audio').paused,true);
});
test('gapless preparation rejects oversized streams before reading their body',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));const boundedGapless={session:state.connection.playback_session,quality:'128'};gaplessTrial.active=boundedGapless;`);
 let cancelled=false;p.setFetch(async url=>{assert.match(url,/\/api\/stream\/100\?quality=128/);return{ok:true,headers:{get:()=>String(97*1024**2)},body:{cancel:async()=>{cancelled=true;},getReader(){throw Error('Body must not be read');}}};});
 await assert.rejects(p.run('gaplessRead(boundedGapless,player.queue[0],{signal:{aborted:false}})'),/96 MiB/);assert.equal(cancelled,true);
});
test('gapless late stream replies are discarded after session replacement',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));const lateGapless={session:state.connection.playback_session,quality:'128'};gaplessTrial.active=lateGapless;`);
 let resolve,release=false;p.setFetch(()=>new Promise(done=>{resolve=done;}));
 const pending=p.run('gaplessRead(lateGapless,player.queue[0],{signal:{aborted:false}})');
 p.run('state.connection.playback_session="another-account-session";gaplessTrial.active=null');
 resolve({ok:true,headers:{get:()=>null},body:{getReader:()=>({read:async()=>({done:true}),releaseLock(){release=true;}})}});
 await assert.rejects(pending,/cancelled/);assert.equal(release,true);assert.equal(p.run('gaplessTrial.active'),null);
});
test('gapless fallback failures are scoped to both quality and account session',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));gaplessFail(player.queue[0],{quality:'128',session:state.connection.playback_session});`);
 assert.equal(p.run('gaplessFailed(player.queue[0],"128")'),true);assert.equal(p.run('gaplessFailed(player.queue[0],"orig")'),false);
 p.run('state.connection.playback_session="replacement"');assert.equal(p.run('gaplessFailed(player.queue[0],"128")'),false);
});


test('gapless clock handles minutes, hours and unavailable durations',()=>{
 const p=page();assert.equal(p.run('gaplessClock(336)'), '5:36');assert.equal(p.run('gaplessClock(3745)'), '1:02:25');assert.equal(p.run('gaplessClock(NaN)'), '0:00');
});
test('gapless transport displays only the current track and restores native controls on fallback',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));player.index=1;gaplessTrial.active={started:true,current:{entry:player.queue[1],start:145,end:481}};audio.currentTime=151;audio.duration=700;gaplessRenderTransport();`);
 assert.equal(p.nodes.get('#gapless-time').textContent,'0:06 / 5:36');assert.equal(p.nodes.get('#gapless-position').max,'336');assert.equal(p.nodes.get('#gapless-position').value,'6');assert.equal(p.nodes.get('#audio').hidden,true);assert.equal(p.nodes.get('#gapless-transport').hidden,false);
 p.run('gaplessTrial.active=null;gaplessRenderTransport()');assert.equal(p.nodes.get('#audio').hidden,false);assert.equal(p.nodes.get('#gapless-transport').hidden,true);
});
test('gapless timeline previews a seek without moving audio and commits a relative track position',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));gaplessTrial.active={started:true,current:{entry:player.queue[0],start:145,end:481}};audio.currentTime=150;gaplessRenderTransport();`);
 p.nodes.get('#gapless-position').value='20';await p.nodes.get('#gapless-position').emit('input');assert.equal(p.nodes.get('#audio').currentTime,150);assert.equal(p.nodes.get('#gapless-time').textContent,'0:20 / 5:36');
 await p.nodes.get('#gapless-position').emit('change');assert.equal(p.nodes.get('#audio').currentTime,165);assert.equal(p.run('gaplessControls.draft'),null);
});
test('a gapless slider drag cannot seek a new track after a natural or Repeat transition',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));gaplessTrial.active={started:true,current:{entry:player.queue[0],start:0,end:14}};audio.currentTime=13;gaplessRenderTransport();`);
 p.nodes.get('#gapless-position').value='5';await p.nodes.get('#gapless-position').emit('input');
 p.run(`gaplessTrial.active.current={entry:player.queue[0],start:14,end:28};audio.currentTime=14.5;gaplessRenderTransport();`);
 await p.nodes.get('#gapless-position').emit('change');assert.equal(p.nodes.get('#audio').currentTime,14.5);assert.equal(p.nodes.get('#gapless-time').textContent,'0:00 / 0:14');
});
test('gapless seeks reuse encoded fragments for evicted and not-yet-buffered current-track positions',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));let pumpedTimeline=0;gaplessPump=()=>{pumpedTimeline++;};gaplessTrial.active={current:{entry:player.queue[0],start:100,end:140,part:25,media:{parts:Array.from({length:40},(_,i)=>({start:i,end:i+1}))}},buffer:{buffered:{length:1,start:()=>120,end:()=>130}}};audio.currentTime=103;gaplessNativeSeek();`);
 assert.equal(p.run('gaplessTrial.active.current.part'),3);assert.equal(p.nodes.get('#audio').currentTime,103);
 p.run('audio.currentTime=135;gaplessNativeSeek()');assert.equal(p.run('gaplessTrial.active.current.part'),35);assert.equal(p.nodes.get('#audio').currentTime,135);assert.equal(p.run('pumpedTimeline'),2);
});
test('gapless transport keeps pause, mute, speed and the existing output dialog on the same audio',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));gaplessQueueChanged=()=>{};gaplessTrial.active={started:true,current:{entry:player.queue[0],start:0,end:14}};gaplessRenderTransport();`);
 await p.nodes.get('#gapless-play').emit('click');assert.equal(p.nodes.get('#audio').paused,true);
 await p.nodes.get('#gapless-play').emit('click');assert.equal(p.nodes.get('#audio').paused,false);
 await p.nodes.get('#gapless-mute').emit('click');assert.equal(p.nodes.get('#audio').muted,true);
 p.run('audio.volume=0');await p.nodes.get('#gapless-mute').emit('click');assert.equal(p.nodes.get('#audio').muted,false);assert.equal(p.nodes.get('#audio').volume,1);
 await p.nodes.get('#gapless-options').emit('click');assert.equal(p.nodes.get('#audio-output-dialog').open,true);
 await p.nodes.get('#gapless-speed').emit('change',{target:{value:'1.5'}});assert.equal(p.nodes.get('#audio').playbackRate,1.5);
});


test('gapless is off by default and only an explicit saved opt-in enables it',()=>{
 assert.equal(page().run('gaplessTrial.enabled'),false);
 assert.equal(page({storage:{'tagcast-gapless-test':'on'}}).run('gaplessTrial.enabled'),true);
 assert.equal(page({storage:{'tagcast-gapless-test':'off'}}).run('gaplessTrial.enabled'),false);
});
test('gapless provenance belongs only to albums explicitly played in order',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));`);
 assert.equal(p.run('Boolean(gaplessAlbumEntry(player.queue[0]))'),true);
 p.run(`playTracks(state.details.get('1'),undefined,true)`);assert.equal(p.run('Boolean(gaplessAlbumEntry(player.queue[0]))'),false);
 p.run(`playTracks(state.details.get('1'),undefined,false,{random:true})`);assert.equal(p.run('Boolean(gaplessAlbumEntry(player.queue[0]))'),false);
 p.run(`player.shuffle=false;player.queue=queueTracks(state.details.get('1'));player.index=0;gaplessTrial.enabled=true;gaplessSupported=()=>true;`);
 assert.equal(p.run('gaplessBegin(player.queue[0],true)'),false,'Even playlist/queued rows from one album cannot opt into gapless');
});
test('gapless album prefetch never bridges a reordered, inserted or unrelated track',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));const boundedAlbumPlan={current:{entry:player.queue[0]}};`);
 assert.equal(p.run('gaplessCandidate(boundedAlbumPlan).entry===player.queue[1]'),true);
 p.run('player.queue.reverse()');assert.equal(p.run('gaplessCandidate(boundedAlbumPlan)'),null);
 p.run(`player.queue.reverse();player.queue[1]={...player.queue[1]};`);assert.equal(p.run('gaplessCandidate(boundedAlbumPlan)'),null);
});
test('short gapless startup waits for a buffered next-track head rather than only a downloaded file',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));audio.pause();gaplessQueueChanged=()=>{};let readyHead=false;gaplessTrial.active={started:true,ready:false,autoPlay:true,quality:'128',session:state.connection.playback_session,current:{entry:player.queue[0],start:0,end:8},wanted:player.queue[1],next:{entry:player.queue[1],start:8,end:12,media:{duration:4,parts:[{end:1}]}},buffer:{updating:false,buffered:{get length(){return readyHead?1:0;},start:()=>8,end:()=>9}}};gaplessReadiness(gaplessTrial.active);`);
 assert.equal(p.nodes.get('#audio').paused,true);assert.equal(p.run('gaplessTrial.active.ready'),false);
 p.run('readyHead=true;gaplessReadiness(gaplessTrial.active)');assert.equal(p.nodes.get('#audio').paused,false);assert.equal(p.run('gaplessTrial.active.ready'),true);
});
test('late gapless seeks wait visibly for next audio and only the latest requested position is applied',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));gaplessQueueChanged=()=>{};gaplessPump=()=>{};gaplessPrefetch=()=>{};let readySeekHead=false;gaplessTrial.active={started:true,ready:true,quality:'128',session:state.connection.playback_session,current:{entry:player.queue[0],start:0,end:40},wanted:player.queue[1],next:{entry:player.queue[1],start:40,media:{duration:2,parts:[{end:1}]}},buffer:{updating:false,buffered:{get length(){return readySeekHead?1:0;},start:()=>40,end:()=>41}}};audio.currentTime=1;seekSystemPlayback(30);`);
 assert.equal(p.nodes.get('#audio').currentTime,1);assert.equal(p.nodes.get('#gapless-time').textContent,'Preparing…');assert.equal(p.nodes.get('#gapless-transport').getAttribute('aria-busy'),'true');
 p.run('seekSystemPlayback(35);audio.pause();readySeekHead=true;gaplessReadiness(gaplessTrial.active)');
 assert.equal(p.nodes.get('#audio').currentTime,35);assert.equal(p.nodes.get('#audio').paused,true);assert.equal(p.run('gaplessTrial.active.seekIntent'),null);
});
test('a deferred gapless seek is discarded if the current segment changes',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));gaplessQueueChanged=()=>{};gaplessPump=()=>{};gaplessPrefetch=()=>{};gaplessTrial.active={started:true,ready:true,quality:'128',session:state.connection.playback_session,current:{entry:player.queue[0],start:0,end:40},wanted:player.queue[1],next:{entry:player.queue[1],start:40,media:{duration:2,parts:[{end:1}]}},buffer:{updating:false,buffered:{length:0}}};audio.currentTime=1;seekSystemPlayback(35);gaplessTrial.active.current={entry:player.queue[1],start:40,end:42};audio.currentTime=40.1;gaplessReadiness(gaplessTrial.active);`);
 assert.equal(p.nodes.get('#audio').currentTime,40.1);assert.equal(p.run('gaplessTrial.active.seekIntent'),null);
});


test('a backward seek cancels pending forward preparation without shortening the next-track lead time',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));gaplessQueueChanged=()=>{};gaplessPump=()=>{};gaplessPrefetch=()=>{};gaplessTrial.active={started:true,ready:true,quality:'128',session:state.connection.playback_session,current:{entry:player.queue[0],start:0,end:40},wanted:player.queue[1],next:{entry:player.queue[1],start:40,media:{duration:2,parts:[{end:1}]}},buffer:{updating:false,buffered:{length:0}}};audio.currentTime=20;seekSystemPlayback(35);seekSystemPlayback(10);`);
 assert.equal(p.nodes.get('#audio').currentTime,10);assert.equal(p.run('gaplessTrial.active.seekIntent'),null);
});

test('Settings is a routed page with six categories and preserves existing preference keys', async()=>{
 const p=page({hash:'#/settings/playback',storage:{'tagcast-player-view':'window','tagcast-player-quality':'hidden','tagcast-gapless-test':'on'}});await settle();
 assert.equal(p.run('state.screen'),'settings');assert.equal(p.run('settingsView.category'),'playback');
 const html=readFileSync(path.join(staticDir,'index.html'),'utf8');assert.match(html,/<section id="settings"/);assert.doesNotMatch(html,/<dialog id="settings"/);
 assert.equal(p.run('Object.keys(SETTINGS_CATEGORIES).length'),6);
 assert.equal(p.run('visualPlayerMode'),'window');assert.equal(p.run('playerDisplay.quality'),false);assert.equal(p.run('gaplessTrial.enabled'),true);
 assert.match(p.nodes.get('#settings-content').innerHTML,/Supported audio and limitations/);
 assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
});
test('Settings category Back and Forward retain one pending server draft and never affect playback',async()=>{
 const p=livePage();await settle();p.run('playTracks(state.details.get("1"));openSettings("sources");');
 const src=p.nodes.get('#audio').src,markup=p.nodes.get('#settings-content').innerHTML;
 p.run(`const pendingChoice={name:'auto_lookup',type:'checkbox',checked:true};$("#settings-form").querySelectorAll=()=>[pendingChoice];settingsView.baseline=settingsFormSnapshot();pendingChoice.checked=false;updateSettingsSaveState();showSettings('playback');`);
 assert.equal(p.run('settingsView.dirty'),true);assert.equal(p.location.hash,'#/settings/playback');
 assert.equal(p.nodes.get('#settings-content').innerHTML,markup);
 p.history.back();assert.equal(p.run('settingsView.category'),'sources');assert.equal(p.run('pendingChoice.checked'),false);
 p.history.forward();assert.equal(p.run('settingsView.category'),'playback');assert.equal(p.run('settingsView.dirty'),true);
 assert.equal(p.nodes.get('#audio').src,src);assert.equal(p.nodes.get('#audio').paused,false);
});
test('Settings suspends and restores the same metadata editor DOM and draft on Back',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));editing={originals:[state.details.get('1')],dirty:new Set(['name']),trackPatches:{}};const preservedSettingsDraft=editing;$("#editor-content").innerHTML='Unsaved album draft';$("#editor").showModal();openSettings('sources');`);
 assert.equal(p.nodes.get('#editor').open,false);assert.equal(p.run('settingsView.editor.draft===preservedSettingsDraft'),true);
 p.history.back();assert.equal(p.nodes.get('#editor').open,true);assert.equal(p.run('editing===preservedSettingsDraft'),true);
 assert.equal(p.nodes.get('#editor-content').innerHTML,'Unsaved album draft');assert.equal(p.nodes.get('#audio').paused,false);
});
test('Settings save failure keeps the page and fields, serializes saves and releases locked controls',async()=>{
 const p=livePage();await settle();p.run('openSettings("sources")');let finish,posts=0;
 p.setFetch(()=>{posts++;return new Promise(resolve=>{finish=resolve;});});
 p.run(`const settingsKey={name:'discogs_token',type:'password',value:'typed-key',disabled:false};const saveTestForm={elements:{auto_lookup:{checked:true},auto_updates:{checked:false}},querySelectorAll:s=>s==='input.secret-field'?[settingsKey]:s==='input, select, button[data-clear-key]'?[settingsKey]:[]};`);
 const saving=p.run('saveSettings(saveTestForm)');await settle();assert.equal(p.run('settingsKey.disabled'),true);
 await p.run('saveSettings(saveTestForm)');assert.equal(posts,1);
 finish({ok:false,status:400,json:async()=>({error:'That key does not look right.'})});await saving;
 assert.equal(p.run('state.screen'),'settings');assert.equal(p.run('settingsKey.value'),'typed-key');assert.equal(p.run('settingsKey.disabled'),false);
 assert.match(p.nodes.get('#settings-feedback').textContent,/does not look right/);assert.equal(p.run('settingsView.saving'),false);
});
function publicStatusFixture(mode='operational') {
 const stamp=new Date().toISOString();return {overall:mode,stale:false,error:'',message:'Public report',fetched_at:stamp,checked_at:stamp,reported_at:stamp,
  services:[['streaming','Streaming'],['api','API Server'],['queue','Play Queue'],['artwork','Artwork'],['library','Library Generation']].map(([id,name],index)=>({id,name,state:index===0?mode:'operational',reported_at:stamp,details:index===0&&mode==='outage'?'<script>Untrusted outage detail</script>':''}))};
}
test('public service status works while disconnected and coalesces requests independently of account status',async()=>{
 const p=page();await settle();let finish,reads=0;p.setServiceStatusFetch(()=>{reads++;return new Promise(resolve=>{finish=resolve;});});
 p.run('showScreen("overview")');const pending=p.run('refreshServiceStatus()');p.run('refreshServiceStatus()');assert.equal(reads,1);
 finish({ok:true,json:async()=>publicStatusFixture()});await pending;await settle();
 assert.match(p.nodes.get('#service-status-content').innerHTML,/All five services operational/);
 assert.equal(p.run('state.connection.connected'),false);assert.equal(p.run('serviceStatus.pending'),null);
 const count=p.requests.length;p.run('showScreen("artists")');p.flushTimers(300000);await settle();assert.equal(p.requests.length,count);
});
test('public service health presents degraded/outage details safely and recovers without changing connection state',async()=>{
 const p=page();await settle();p.setServiceStatusFetch(()=>({ok:true,json:async()=>publicStatusFixture('degraded')}));p.run('showScreen("overview")');await settle();
 assert.match(p.nodes.get('#service-status-content').innerHTML,/Degraded performance/);
 p.setServiceStatusFetch(()=>({ok:true,json:async()=>publicStatusFixture('outage')}));await p.run('refreshServiceStatus(true)');
 assert.match(p.nodes.get('#service-status-content').innerHTML,/Service disruption/);assert.match(p.nodes.get('#service-status-content').innerHTML,/&lt;script&gt;/);assert.doesNotMatch(p.nodes.get('#service-status-content').innerHTML,/<script>/);
 p.setServiceStatusFetch(()=>({ok:true,json:async()=>publicStatusFixture()}));await p.run('refreshServiceStatus(true)');assert.match(p.nodes.get('#service-status-content').innerHTML,/All five services operational/);
 assert.equal(p.run('state.connection.connected'),false);
});
test('missing, stale, invalid and failed public status cannot display a current green state',async()=>{
 const p=page();await settle();p.run('showScreen("overview")');await settle();
 for(const data of [{}, {...publicStatusFixture(),stale:true}, {...publicStatusFixture(),reported_at:'2020-01-01T00:00:00Z'}, {...publicStatusFixture(),services:[]}]){
  p.setServiceStatusFetch(()=>({ok:true,json:async()=>data}));await p.run('refreshServiceStatus(true)');
  assert.doesNotMatch(p.nodes.get('#service-status-content').innerHTML,/All five services operational|state-operational/);
 }
 p.setServiceStatusFetch(()=>Promise.reject(Error('Network timeout')));await p.run('refreshServiceStatus(true)');
 assert.match(p.nodes.get('#service-status-content').innerHTML,/does not mean iBroadcast is down/);assert.doesNotMatch(p.nodes.get('#service-status-content').innerHTML,/state-operational/);
});


test('Settings direct-route bootstrap tolerates an unloaded form and Sidebar has no disclosure',()=>{
 const p=page();assert.equal(p.run('settingsFormSnapshot(null)'), '[]');
 const markup=p.run('sidebarSettingsPanel()');assert.match(markup, /id="sidebar-layout-list"/);assert.doesNotMatch(markup, /<details|<summary/);
});


test('gapless re-closes an end-of-stream source after buffer eviction reopens it',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));gaplessQueueChanged=()=>{};audio.currentTime=20;
 let eosCalls=0;const eofEngine={session:state.connection.playback_session,finished:true,trim:null,pending:false,wanted:null,current:{entry:player.queue[0],end:25,part:1,media:{parts:[{}]}},media:{readyState:'ended',duration:25,endOfStream(){eosCalls++;this.readyState='ended';}},buffer:{updating:false,buffered:{length:1,start:()=>0},remove(){this.buffered={length:1,start:()=>14};eofEngine.media.readyState='open';}}};
 gaplessTrial.active=eofEngine;gaplessPump(eofEngine);`);
 assert.equal(p.run('eofEngine.finished'),false);assert.equal(p.run('eofEngine.media.readyState'),'open');
 p.run('gaplessPump(eofEngine)');assert.equal(p.run('eosCalls'),1);assert.equal(p.run('eofEngine.media.readyState'),'ended');
});
test('gapless init block compatibility is checked against the original decoder not the previous track',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));gaplessPump=()=>{};gaplessPrefetchAhead=()=>{};gaplessPrepare=async()=>({key:'44100/2/16',maxBlock:4096,duration:2});const blockEngine={session:state.connection.playback_session,quality:'128',maxBlock:1152,ticket:1,media:{readyState:'open'},buffer:{updating:false},current:{entry:player.queue[0],media:{key:'44100/2/16'}},wanted:player.queue[1]};gaplessTrial.active=blockEngine;`);
 await p.run('gaplessPrefetch(blockEngine)');assert.equal(p.run('gaplessFailed(player.queue[1])'),true);assert.equal(p.run('Boolean(blockEngine.next)'),false);assert.match(p.run('blockEngine.nextProblem'),/larger decoder blocks/);
 p.run(`gaplessTrial.failures=new WeakMap();blockEngine.maxBlock=4096;`);await p.run('gaplessPrefetch(blockEngine)');
 assert.equal(p.run('gaplessFailed(player.queue[1])'),false);
});
test('gapless watchdog recovers a playing stall once and ignores paused, seeking or unready audio',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));gaplessQueueChanged=()=>{};let stallFallbacks=0;gaplessFallback=()=>{stallFallbacks++;gaplessTrial.active=null;};const stallEngine={session:state.connection.playback_session,ready:true};gaplessTrial.active=stallEngine;audio.currentTime=2;audio.paused=false;gaplessWatch(stallEngine,0);gaplessWatch(stallEngine,7999);`);
 assert.equal(p.run('stallFallbacks'),0);p.run('gaplessWatch(stallEngine,8000);gaplessWatch(stallEngine,16000)');assert.equal(p.run('stallFallbacks'),1);
 p.run(`gaplessTrial.active=stallEngine;for(const stateName of ['paused','seeking']){stallEngine.progress=null;audio[stateName]=true;gaplessWatch(stallEngine,0);gaplessWatch(stallEngine,20000);audio[stateName]=false;}stallEngine.ready=false;gaplessWatch(stallEngine,40000);`);
 assert.equal(p.run('stallFallbacks'),1);
});


test('gapless coded-byte policy reduces high-rate lookahead and retention without raising browser quotas',()=>{
 const p=page();const policy=p.json(`gaplessBufferPolicy({byteRate:1200000,current:{media:{maxPartBytes:401808}}})`);
 assert.equal(policy.bytes,6*1024**2);assert.ok(policy.ahead<4);assert.ok(policy.behind<2);
 assert.ok(p.json('gaplessBufferPolicy({byteRate:16000,current:{media:{}}})').ahead<=16);
});
test('gapless pump waits at its coded-byte budget and rejects an individually oversized fragment once',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));gaplessQueueChanged=()=>{};audio.currentTime=0;let budgetAppends=0,budgetFallbacks=0;gaplessFallback=()=>{budgetFallbacks++;gaplessTrial.active=null;};const budgetEngine={session:state.connection.playback_session,quality:'128',ready:true,started:true,trim:null,byteRate:1000000,current:{entry:player.queue[0],start:0,end:20,part:0,media:{parts:[{start:0,end:1,data:new Uint8Array(1000000)}]}},buffer:{updating:false,buffered:{length:1,start:()=>0,end:()=>5.5},appendBuffer(){budgetAppends++;}},media:{readyState:'open',duration:20}};gaplessTrial.active=budgetEngine;gaplessPump(budgetEngine);gaplessPump(budgetEngine);`);
 assert.equal(p.run('budgetAppends'),0);assert.equal(p.run('budgetFallbacks'),0);
 p.run('budgetEngine.buffer.buffered={length:0};budgetEngine.current.media.parts[0].data=new Uint8Array(7*1024**2);gaplessPump(budgetEngine);gaplessPump(budgetEngine)');
 assert.equal(p.run('budgetFallbacks'),1);assert.equal(p.run('budgetAppends'),0);
});


test('long gapless tracks start without waiting for a complete next file and early buffered seeks apply immediately',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));audio.pause();gaplessQueueChanged=()=>{};const responsiveEngine={session:state.connection.playback_session,quality:'128',started:true,ready:false,autoPlay:true,current:{entry:player.queue[0],start:0,end:40},wanted:player.queue[1],buffer:{updating:false,buffered:{length:1,start:()=>0,end:()=>16}}};gaplessTrial.active=responsiveEngine;gaplessReadiness(responsiveEngine);`);
 assert.equal(p.nodes.get('#audio').paused,false);assert.equal(p.run('responsiveEngine.ready'),true);
 p.run('audio.currentTime=.1;gaplessSeek(1)');assert.equal(p.nodes.get('#audio').currentTime,1);assert.equal(p.run('responsiveEngine.seekIntent'),null);
});
test('very short startup includes one prepared following track without unbounded lookahead',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));const shortEngine={quality:'128',current:{entry:player.queue[0],start:0,end:1},next:{entry:player.queue[1],start:1,end:1.5,media:{duration:.5,parts:[{end:.5}]}},wanted:player.queue[1],buffer:{buffered:{length:1,start:()=>0,end:()=>1.5}},prepared:new Map()};`);
 assert.equal(p.run('gaplessStartupReady(shortEngine)'),false);
 p.run('shortEngine.prepared.set(player.queue[2],{media:{bytes:20}})');assert.equal(p.run('gaplessStartupReady(shortEngine)'),true);
});
test('gapless preparation coalesces the same entry and retired late replies cannot repopulate its cache',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));let prepareReads=0,resolvePrepared;gaplessRead=()=>{prepareReads++;return new Promise(r=>{resolvePrepared=r;});};const cacheEngine={session:state.connection.playback_session,controllers:new Set(),prepared:new Map()};gaplessTrial.active=cacheEngine;const cacheOne=gaplessPrepare(cacheEngine,player.queue[1]),cacheTwo=gaplessPrepare(cacheEngine,player.queue[1]);`);
 assert.equal(p.run('prepareReads'),1);p.run('resolvePrepared({bytes:20})');await p.run('Promise.all([cacheOne,cacheTwo])');assert.equal(p.run('cacheEngine.prepared.size'),1);
 p.run('cacheEngine.prepared.clear();const cancelledPrepare=gaplessPrepare(cacheEngine,player.queue[1]);gaplessPrune(cacheEngine,new Set());resolvePrepared({bytes:20});');
 await assert.rejects(p.run('cancelledPrepare'),/cancelled/);assert.equal(p.run('cacheEngine.prepared.size'),0);
});
test('prepared audio budget counts shared media once and includes every in-flight read',()=>{
 const p=page();assert.equal(p.run(`(()=>{const media={bytes:100};return gaplessHeldBytes({current:{media},next:{media},prepared:new Map([['one',{media,received:20}],['two',{received:30}]])});})()`),150);
});
test('startup and deferred seeks have finite deadlines while normal pause remains unlimited',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));gaplessQueueChanged=()=>{};let deadlineFallbacks=0;gaplessFallback=()=>{deadlineFallbacks++;gaplessTrial.active=null;};const deadlineEngine={session:state.connection.playback_session,ready:false,createdAt:0};gaplessTrial.active=deadlineEngine;gaplessWatch(deadlineEngine,20000);`);
 assert.equal(p.run('deadlineFallbacks'),1);
 p.run('deadlineEngine.ready=true;deadlineEngine.seekIntent={at:0};gaplessTrial.active=deadlineEngine;gaplessWatch(deadlineEngine,10000)');assert.equal(p.run('deadlineFallbacks'),2);
});


test('an in-flight read cannot exceed the shared preparation budget even when its own file is small',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));const heldController={signal:{aborted:false}},heldRecord={controller:heldController,received:0};const heldEngine={session:state.connection.playback_session,quality:'128',current:{media:{bytes:96*1024**2-1}},prepared:new Map([[player.queue[1],heldRecord]])};gaplessTrial.active=heldEngine;`);
 let cancelled=false;p.setFetch(async()=>({ok:true,headers:{get:()=>null},body:{getReader:()=>({read:async()=>({done:false,value:new Uint8Array(2)}),cancel:async()=>{cancelled=true;},releaseLock(){}})}}));
 await assert.rejects(p.run('gaplessRead(heldEngine,player.queue[1],heldController)'),/exceeded/);assert.equal(cancelled,true);
});


test('fallback during startup preserves the requested autoplay rather than mistaking buffered data for playing audio',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));gaplessQueueChanged=()=>{};let startupAutoplay;playCurrent=value=>{startupAutoplay=value;};audio.pause();const startupFailure={session:state.connection.playback_session,quality:'128',controllers:new Set(),current:{entry:player.queue[0],start:0,end:20},started:true,ready:false,autoPlay:true};gaplessTrial.active=startupFailure;gaplessFallback(startupFailure,'injected startup error');`);
 assert.equal(p.run('startupAutoplay'),true);
 p.run("startupFailure.autoPlay=false;gaplessTrial.active=startupFailure;gaplessFallback(startupFailure,'injected paused startup error')");assert.equal(p.run('startupAutoplay'),false);
 p.run("startupFailure.ready=true;startupFailure.autoPlay=true;gaplessTrial.active=startupFailure;gaplessFallback(startupFailure,'injected paused playing error')");assert.equal(p.run('startupAutoplay'),false);
});


test('jumping beyond the prepared horizon discards unrelated cached files before the new read',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));const farEntry={...player.queue[2],id:'far-entry'};player.queue.push(farEntry);gaplessAlbumQueue(player.queue,true);const oldEngine={session:state.connection.playback_session,quality:player.quality,controllers:new Set(),current:{entry:player.queue[0],media:{bytes:20}},prepared:new Map([[player.queue[1],{media:{bytes:20}}],[player.queue[2],{media:{bytes:20}}]])};gaplessTrial.active=oldEngine;gaplessTrial.enabled=true;gaplessSupported=()=>true;let seededPrepared=-1;gaplessPrepare=g=>{seededPrepared=g.prepared.size;return Promise.reject(Error('Stop synthetic preparation'));};player.index=player.queue.length-1;gaplessBegin(farEntry,true);`);
 assert.equal(p.run('seededPrepared'),0);await settle();
});

test('production gapless-off playback uses the ordinary audio and retains seeking, Next and Previous',async()=>{
 const p=livePage();await settle();
 p.run(`gaplessTrial.enabled=false;gaplessSupported=()=>true;gaplessPrepare=()=>{throw Error('Disabled gapless prepared audio');};playTracks(state.details.get('1'));audio.duration=100;`);
 const identity=p.nodes.get('#audio');assert.equal(p.run('gaplessTrial.active'),null);assert.equal(identity.src,'/api/stream/100?quality=128');
 p.run('seekSystemPlayback(25)');assert.equal(identity.currentTime,25);
 p.run('step(1)');assert.equal(p.run('player.index'),1);assert.equal(p.run('gaplessTrial.active'),null);
 p.run('step(-1)');assert.equal(p.run('player.index'),0);assert.equal(identity.src,'/api/stream/100?quality=128');
 assert.equal(p.nodes.get('#audio'),identity);assert.equal(identity.hidden,false);assert.equal(p.run('gaplessDiagnostics.enabled'),false);
});

// Deterministic slow-transfer clock: no real network, sleeps or music fixtures.
async function gaplessTransferPage() {
 const p=livePage();await settle();
 p.run(`playTracks(state.details.get('1'));gaplessQueueChanged=()=>{};audio.pause();
 const transferTimers=new Map();let transferTimerId=0;
 setTimeout=(callback,delay)=>{const id=++transferTimerId;transferTimers.set(id,{callback,at:performance.now()+delay});return id;};
 clearTimeout=id=>transferTimers.delete(id);
 const transferEngine={session:state.connection.playback_session,quality:'orig',controllers:new Set(),prepared:new Map(),createdAt:0,ready:false};
 gaplessTrial.active=transferEngine;
 gaplessMedia.parseFlac=()=>({});gaplessMedia.pack=()=>({bytes:8,duration:40});`);
 let deliver, signal, released=false;
 p.setFetch(async(_url,options)=>{
  signal=options.signal;
  return {ok:true,headers:{get:()=>null},body:{getReader:()=>({
   read:()=>new Promise((resolve,reject)=>{deliver=resolve;signal.addEventListener('abort',()=>reject(signal.reason),{once:true});}),
   releaseLock(){released=true;}
  })}};
 });
 const pending=p.run('gaplessPrepare(transferEngine,player.queue[0])');await settle();
 const advance=async now=>{
  p.setPlaybackClock(now);
  p.run(`for(const [id,timer] of [...transferTimers])if(timer.at<=performance.now()){transferTimers.delete(id);timer.callback();}`);
  await settle();
 };
 return {p,pending,advance,send:async value=>{deliver(value);await settle();},signal:()=>signal,released:()=>released};
}
test('steady Original transfer beyond twenty seconds remains eligible and completes without retry',async()=>{
 const t=await gaplessTransferPage();
 await t.advance(19000);await t.send({done:false,value:new Uint8Array([102,76,97,67])});
 await t.advance(25000);t.p.run('gaplessWatch(transferEngine)');
 assert.equal(t.signal().aborted,false);assert.equal(t.p.run('gaplessTrial.active===transferEngine'),true);
 await t.advance(38000);await t.send({done:false,value:new Uint8Array([1,2,3,4])});
 await t.advance(45000);await t.send({done:true});
 assert.equal((await t.pending).duration,40);assert.equal(t.released(),true);
 assert.equal(t.p.run('transferTimers.size'),0);assert.equal(t.p.run('transferEngine.controllers.size'),0);
 assert.equal(t.p.requests.filter(r=>r.url.startsWith('/api/stream/')).length,1);
});
test('a transfer with no bytes for twenty seconds times out with a useful diagnostic cause',async()=>{
 const t=await gaplessTransferPage();const rejected=assert.rejects(t.pending,/preparation timed out/);
 await t.advance(19000);await t.send({done:false,value:new Uint8Array([102,76,97,67])});
 await t.advance(38999);assert.equal(t.signal().aborted,false);
 await t.advance(39000);await rejected;
 assert.equal(t.p.run('gaplessDiagnosticCause("Audio preparation timed out")'),'prepare-timeout');
 assert.equal(t.released(),true);assert.equal(t.p.run('transferTimers.size'),0);
 assert.equal(t.p.run('transferEngine.prepared.size'),0);
});
test('continued trickle cannot exceed the sixty-second preparation deadline',async()=>{
 const t=await gaplessTransferPage();const rejected=assert.rejects(t.pending,/preparation timed out/);
 for(const now of [19000,38000,57000]){await t.advance(now);await t.send({done:false,value:new Uint8Array([1])});}
 await t.advance(59999);assert.equal(t.signal().aborted,false);
 await t.advance(60000);await rejected;assert.equal(t.p.run('transferTimers.size'),0);
});
test('stopping a slow preparation releases its reader and both deadlines without retry',async()=>{
 const t=await gaplessTransferPage();const rejected=assert.rejects(t.pending);
 t.p.run('gaplessCancel()');await rejected;
 assert.equal(t.released(),true);assert.equal(t.p.run('transferTimers.size'),0);
 assert.equal(t.p.run('gaplessTrial.active'),null);
});
test('startup progress postpones inactivity fallback but cannot extend the absolute startup bound',async()=>{
 const p=livePage();await settle();p.run(`playTracks(state.details.get('1'));gaplessQueueChanged=()=>{};audio.pause();
 let progressFallbacks=0;gaplessFallback=()=>{progressFallbacks++;gaplessTrial.active=null;};
 const progressEngine={session:state.connection.playback_session,ready:false,createdAt:0,preparationProgressAt:19000};gaplessTrial.active=progressEngine;
 gaplessWatch(progressEngine,25000);`);
 assert.equal(p.run('progressFallbacks'),0);
 p.run('gaplessWatch(progressEngine,39000)');assert.equal(p.run('progressFallbacks'),1);
 p.run('gaplessTrial.active=progressEngine;progressEngine.preparationProgressAt=119999;gaplessWatch(progressEngine,120000)');
 assert.equal(p.run('progressFallbacks'),2);
});


test('release Settings keeps experimental gapless without the listening-build diagnostics panel', async()=>{
 const p=livePage();await settle();p.run('openSettings("playback")');
 const html=p.nodes.get('#settings-content').innerHTML;
 assert.match(html,/Enable gapless playback for albums in order/);
 assert.doesNotMatch(html,/Optional playback diagnostics|Collect playback diagnostics|gapless-diagnostics-download/);
 assert.equal(p.run('gaplessDiagnostics.enabled'),false);
 assert.match(readFileSync(path.join(staticDir,'index.html'),'utf8'),/<title>Tagcast ·/);
});

test('a maybe-preview Galaxy failure offers "Keep it (short track)"; other failures do not', async () => {
 const p = page(); await settle();
 p.run(`downloadsView.galaxy = {paused: false, running: true, api: {used: 0, quota: 45}}; downloadsView.queue = [
   {id: "a", state: "failed", title: "A WORD 4RM MEL", source: "galaxy", payload: {source: "netease"}, short_seconds: 32, note: "Maybe a preview (32s)"},
   {id: "b", state: "failed", title: "Magic", source: "galaxy", payload: {source: "netease"}, note: "Preview only (30s; MusicBrainz says 3:12)"}];`);
 const html = p.run('downloadsQueueBoxHtml()');
 assert.equal((html.match(/data-galaxy-control="allow_short"/g) || []).length, 1);
 assert.match(html, /data-galaxy-control="allow_short" data-id="a"/);
 assert.match(html, /Keep it \(short track\)/);
});

test('fork v33: every page defaults to 200 per page, and sizes saved before are reset once', async () => {
  const fresh = page({freshPageSizes: true}); await settle();
  assert.deepEqual(fresh.json('[pageSize(), artistBrowse.pageSize, favouriteArtists.pageSize, browseView.pageSize, trackSearch.pageSize, favourites.pageSize, recentlyPlayed.pageSize, albumGuide.pageSize]'),
    [200, 200, 200, 200, 200, 200, 200, 200]);
  const storage = {"tagcast-per-page": "24", "tagcast-artists-per-page": "50"};
  const upgraded = page({storage, freshPageSizes: true}); await settle();
  assert.deepEqual(upgraded.json('[pageSize(), artistBrowse.pageSize]'), [200, 200]);
  assert.equal(storage["tagcast-page-size-v33"], "1");
  storage["tagcast-per-page"] = "50";  // a size chosen after the update is kept
  const later = page({storage, freshPageSizes: true}); await settle();
  assert.equal(later.run('pageSize()'), 50);
});

test('fork v33: Artist pictures opens from Overview, not the sidebar, and returns there', async () => {
  const html = readFileSync(path.join(staticDir, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /id="show-artist-pictures"/);
  assert.match(html, /data-artist-pictures-back/);
  const p = page(); await settle();
  assert.match(p.run('healthCard({health: {}})'), /data-artist-pictures-open/);
  p.run('showArtistPictures()');
  assert.equal(p.nodes.get('#artist-pictures-page').hidden, false);
  assert.equal(p.nodes.get('#show-overview').classList.contains('active'), true);
  p.run('showScreen("overview")');
  assert.equal(p.nodes.get('#artist-pictures-page').hidden, true);
  assert.equal(p.nodes.get('#overview-page').hidden, false);
});

test('fork v81: Find lyrics opens from Overview, and iBroadcast LRC lyrics are read as timed lines', async () => {
  const html = readFileSync(path.join(staticDir, 'index.html'), 'utf8');
  assert.match(html, /data-lyrics-job-back/);
  assert.match(html, /<script src="lyrics-job\.js"/);
  const p = page(); await settle();
  assert.match(p.run('healthCard({health: {}})'), /data-lyrics-job-open/);
  p.run('showLyricsJob()');
  assert.equal(p.nodes.get('#lyrics-job-page').hidden, false);
  assert.equal(p.nodes.get('#show-overview').classList.contains('active'), true);
  p.run('showScreen("overview")');
  assert.equal(p.nodes.get('#lyrics-job-page').hidden, true);
  const timed = p.json('playbackLyricsParseLrc(["[00:01.50]hello","[01:05.25][02:00.00]world",""])');
  assert.deepEqual(timed.map(l => [l.start, l.end, l.text]), [[1.5, 65.25, "hello"], [65.25, 120, "world"], [120, 128, "world"]]);
  assert.equal(p.run('playbackLyricsParseLrc(["plain words","more words"])'), null);
  assert.equal(p.run('playbackLyricsParseLrc(["[00:01.50]only one"])'), null);
});

test('fork v33: an album artist page lists every track of the artist on a Tracks tab', async () => {
  const p = page({storage: {"tagcast-artist-tab": "albums"}}); await settle();
  const artist = p.run('albumArtistEntries(state.albums[0])[0].name');
  p.run(`setArtist(${JSON.stringify(artist)})`); await settle();
  assert.equal(p.nodes.get('#artist-tabs').hidden, false);
  assert.equal(p.nodes.get('#artist-tracks').hidden, true);
  assert.equal(p.nodes.get('#albums').hidden, false);
  const expected = p.json(`[...state.details.values()].filter(a => albumHasArtist(a, ${JSON.stringify(artist)})).flatMap(a => a.tracks.map(t => t.title))`);
  assert.ok(expected.length > 0);
  p.run('artistTracks.tab = "tracks"; renderArtistTabs()'); await settle(); await settle();
  assert.equal(p.nodes.get('#artist-tracks').hidden, false);
  assert.equal(p.nodes.get('#albums').hidden, true);
  assert.equal(p.nodes.get('#albums-toolbar').hidden, true);
  const html = p.nodes.get('#artist-tracks').innerHTML;
  for (const title of expected) assert.ok(html.includes(title), `missing ${title}`);
  assert.match(html, new RegExp(`${expected.length} tracks`));
  p.run(`artistTracks.query = ${JSON.stringify(expected[0])}; renderArtistTracks()`);
  assert.match(p.nodes.get('#artist-tracks').innerHTML, new RegExp(`of ${expected.length} tracks`));
  p.run('setArtist(null)'); await settle();
  assert.equal(p.nodes.get('#artist-tabs').hidden, true);
  assert.equal(p.nodes.get('#albums').hidden, false);
});

test('fork v142: an album artist page also shows the albums the artist is featured on, in a section and on a tab', async () => {
  const p = page({storage: {"tagcast-artist-tab": "albums"}}); await settle();
  const artist = p.run('albumArtistEntries(state.albums[0])[0].name');
  const guest = p.json(`(() => { const other = [...state.details.values()].find(a => !albumHasArtist(a, ${JSON.stringify(artist)}) && a.tracks.length >= 2);
    other.tracks[0].performers = [{id: "9001", name: ${JSON.stringify(artist)}}]; return {id: String(other.id), name: other.name, song: other.tracks[0].title, rest: other.tracks[1].title}; })()`);
  p.run(`setArtist(${JSON.stringify(artist)})`); await settle(); await settle();
  assert.match(p.nodes.get('#artist-featured-inline').innerHTML, /data-artist-featured-load/);  // nothing is read until asked
  p.run('loadArtistFeatured()'); await settle(); await settle();
  assert.match(p.nodes.get('#artist-featured-inline').innerHTML, new RegExp(guest.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(p.nodes.get('#artist-featured-inline').innerHTML, /Featured on/);
  assert.equal(p.nodes.get('#artist-featured-inline').hidden, false);
  assert.match(readFileSync(path.join(staticDir, 'index.html'), 'utf8'), /data-artist-tab="featured">Featured on</);
  p.run('artistTracks.tab = "featured"; renderArtistTabs()'); await settle();
  assert.equal(p.nodes.get('#artist-featured').hidden, false);
  assert.equal(p.nodes.get('#albums').hidden, true);
  assert.equal(p.nodes.get('#artist-featured-inline').hidden, true);
  assert.match(p.nodes.get('#artist-featured').innerHTML, new RegExp(guest.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  p.run('artistTracks.tab = "tracks"; renderArtistTabs()'); await settle(); await settle();
  const html = p.nodes.get('#artist-tracks').innerHTML;
  assert.ok(html.includes(guest.song), 'the featured song is listed');
    assert.ok(!p.json(`artistTracks.rows.map(r => r.track.title)`).includes(guest.rest), 'the other songs of that album are not');
});

test('fork v142: a track artist who is also an album artist opens the same profile page', async () => {
  const p = page(); await settle();
  const artist = p.run('albumArtistEntries(state.albums[0])[0].name');
  p.run(`openTrackArtist("9001", ${JSON.stringify(artist)})`); await settle();
  assert.equal(p.run('state.artist'), artist);
  assert.equal(p.run('state.screen'), 'albums');
  p.run('openTrackArtist("9002", "Someone Only Featured")'); await settle();
  assert.equal(p.run('state.screen'), 'browse');
});

test('fork v143: an album page offers More by this artist, from the library, and nothing when there is no other album', async () => {
  const p = livePage(); await settle();
  const pair = p.json(`(() => { const by = new Map(); for (const a of albumShelf()) by.set(a.artist, [...(by.get(a.artist) || []), a]);
    const many = [...by].find(([, list]) => list.length >= 2), spare = [...by].find(([name]) => name !== many[0]);
    const solo = spare[1][0]; for (const a of [state.albums.find(x => x.id === solo.id), state.details.get(String(solo.id))]) if (a) a.artist = "Solo Test Artist";
    return {artist: many[0], first: many[1][0].id, other: many[1][1].name, solo: solo.id}; })()`);
  await p.run(`openAlbum(${JSON.stringify(pair.first)})`); await settle();
  const html = p.nodes.get('#album-page').innerHTML;
  assert.match(html, /More by /);
  assert.ok(html.includes(pair.other), 'the other album is listed');
  assert.match(html, /data-artist=/);
  await p.run(`openAlbum(${JSON.stringify(pair.solo)})`); await settle();
  assert.doesNotMatch(p.nodes.get('#album-page').innerHTML, /More by /);
});

test('fork v33: two albums by one artist merge through the review dialog, by drag or selection', async () => {
  const p = livePage(); await settle();
  const artist = p.run(`(() => { const counts = new Map(); for (const a of albumShelf()) counts.set(a.artist, (counts.get(a.artist) || 0) + 1);
    return [...counts].find(([, n]) => n >= 2)[0]; })()`);
  p.run(`setArtist(${JSON.stringify(artist)})`); await settle();
  assert.match(p.nodes.get('#albums').innerHTML, /draggable="true" data-merge-album=/);
  const [small, big] = p.json(`albumShelf().filter(a => a.artist === ${JSON.stringify(artist)}).slice(0, 2)
    .sort((a, b) => a.track_count - b.track_count).map(a => ({id: a.id, name: a.name, year: a.year, tracks: a.track_count}))`);
  // Selecting exactly two offers "Quick merge" (fork v47 name) next to upstream's reviewed
  // "Merge albums…"; with Quick merge the one with more tracks keeps its title.
  p.run(`for (const a of albumShelf().filter(a => [${JSON.stringify(small.id)}, ${JSON.stringify(big.id)}].includes(a.id))) for (const id of itemIds(a)) state.selected.add(id); render()`);
  assert.equal(p.nodes.get('#quick-merge-selection').hidden, false);
  assert.equal(p.nodes.get('#merge-selection').hidden, false);
  p.run('selectedMergePair()');
  await p.run(`startAlbumMerge(selectedMergePair().source.id, selectedMergePair().target.id)`);
  const pending = p.json('pending');
  assert.equal(pending.scope, 'merge');
  assert.ok(pending.changes.length >= 1);
  for (const change of pending.changes) {
    assert.equal(change.kind, 'album');
    if (change.fields.name) assert.equal(change.fields.name.after, big.name);
    assert.ok(!('track' in change.fields), 'track numbers are never touched');
  }
  assert.match(p.nodes.get('#review-intro').textContent, /track numbers and covers stay as they are/);
  // Albums by different album artists are refused.
  const other = p.run(`albumShelf().find(a => a.artist !== ${JSON.stringify(artist)}).id`);
  p.run('pending = null');
  await p.run(`startAlbumMerge(${JSON.stringify(other)}, ${JSON.stringify(big.id)})`);
  assert.equal(p.run('pending'), null);
  assert.match(p.nodes.get('#toast').textContent, /same album artist/);
});

test('fork v35: the Activity log shows what worked and what failed, filters on the server and refreshes live', async () => {
  const p = livePage(); await settle();
  const asked = [];
  const entries = [
    {id: 3, t: Date.now() / 1000, cat: "downloads", status: "error", title: "Failed Song “Ink”: No download link", source: "galaxy", detail: "Step 0: Requesting link…"},
    {id: 2, t: Date.now() / 1000, cat: "metadata", status: "ok", title: "Saved 3 of 3 records to iBroadcast", ms: 1200},
  ];
  p.setFetch(url => {
    asked.push(url);
    const after = Number(new URL(url, "http://x").searchParams.get("after"));
    const fresh = after ? [{id: 4, t: Date.now() / 1000, cat: "page", status: "error", title: "script: <b>boom</b>"}] : entries;
    return {ok: true, json: async () => ({entries: fresh, latest: after ? 4 : 3, file: "C:\\Users\\me\\.tagcast\\activity.log",
      categories: {downloads: "Downloads", metadata: "Tags & metadata", page: "Page errors"},
      summary: [{cat: "downloads", label: "Downloads", ok: 5, error: 1, warn: 0, info: 2, last_problem: {t: Date.now() / 1000, title: "Failed Song “Ink”"}}]})};
  });
  p.run('showActivity("", "problems")'); await settle(); await settle();
  assert.equal(p.nodes.get('#activity-page').hidden, false);
  assert.match(asked[0], /^\/api\/activity\?cat=&status=problems&q=&after=0/);
  const html = p.nodes.get('#activity-content').innerHTML;
  assert.match(html, /Failed Song “Ink”: No download link/);
  assert.match(html, /5 OK · <b class="act-error-text">1 error<\/b>/);
  assert.match(html, /Step 0: Requesting link…/);  // details stay available
  assert.match(html, /1\.2 s/);
  assert.match(html, /href="\/api\/activity\/export"/);
  // The live refresh only asks for newer entries and puts them on top, escaped.
  const timer = p.run('activityView.timer');
  assert.ok(timer);
  await p.run('loadActivity()'); await settle();
  assert.match(asked.at(-1), /after=3/);
  const live = p.nodes.get('#activity-content').innerHTML, list = live.slice(live.indexOf('<ul'));
  assert.ok(list.indexOf("script: &lt;b&gt;boom&lt;/b&gt;") >= 0);
  assert.ok(list.indexOf("script: &lt;b&gt;boom&lt;/b&gt;") < list.indexOf("Failed Song"));
  // Leaving the page stops the refresh.
  p.run('showScreen("overview")');
  assert.equal(p.nodes.get('#activity-page').hidden, true);
});

test('fork v35: page script errors are sent to the Activity log, at most 20 a minute', async () => {
  const p = livePage(); await settle();
  const sent = [];
  p.setFetch((url, options) => { sent.push([url, JSON.parse(options.body)]); return {ok: true, json: async () => ({ok: true})}; });
  for (let i = 0; i < 25; i += 1) p.run(`reportPageProblem("script", "x is undefined ${i}", "album-merge.js:42")`);
  await settle(); await settle();
  assert.equal(sent.length, 20);
  assert.equal(sent[0][0], '/api/activity/client');
  assert.deepEqual([sent[0][1].kind, sent[0][1].where], ['script', 'album-merge.js:42']);
});


// ---- Background queue (fork v36) --------------------------------------------------------------

function queueFetchStub(calls, tasks) {
  // The server side of the queue, for tests that follow a task that is still going.
  return async (url, options) => {
    calls.push([url, options?.body ? JSON.parse(options.body) : null]);
    if (url === "/api/queue") return {ok: true, json: async () => ({task: {id: "t1", label: JSON.parse(options.body).label, state: "queued"}})};
    if (url === "/api/tasks/t1") return {ok: true, json: async () => tasks.answer()};
    if (url === "/api/tasks") return {ok: true, json: async () => tasks.view()};
    throw Error(`Unexpected request ${url}`);
  };
}

test("saves go through the queue; callers still get the answer, or the same error as a direct request", async () => {
  const p = livePage(); await settle();
  p.setFetch(url => url === "/api/save"
    ? {ok: false, status: 409, json: async () => ({error: "Changed in iBroadcast.", conflict: true})}
    : {ok: true, json: async () => ({results: []})});
  await assert.rejects(p.run('api("/api/save", {changes: []})'), error => error.status === 409 && error.data.conflict === true && error.message === "Changed in iBroadcast.");
  p.setFetch(() => ({ok: true, json: async () => ({job: "rating"})}));
  assert.deepEqual(p.json('api("/api/album-rating", {albums: ["1"]})') && await p.run('api("/api/album-rating", {albums: ["1"]})'), {job: "rating"});
  const paths = p.requests.map(r => r.url);
  assert.ok(paths.includes("/api/save") && paths.includes("/api/album-rating"));
  assert.ok(!paths.includes("/api/queue"), "the harness answers the queue itself and records the request it stands for");
});

test("reads and quick lookups never wait in the queue", async () => {
  const p = livePage(); await settle();
  assert.equal(p.run('QUEUED_PATHS.has("/api/library")'), false);
  assert.equal(p.run('QUEUED_PATHS.has("/api/galaxy/add")'), false);
  assert.equal(p.run('QUEUED_PATHS.has("/api/play")'), false);
  for (const path of ["/api/save", "/api/artwork", "/api/artwork/undo", "/api/trash", "/api/tags/save", "/api/playlist"]) assert.equal(p.run(`QUEUED_PATHS.has("${path}")`), true, path);
});

test("a queued task that is still waiting is followed until it finishes, and shown in the Tasks indicator", async () => {
  const p = livePage(); await settle();
  let state = "queued", result = {artwork_id: 7};
  const calls = [];
  p.context.fetch = queueFetchStub(calls, {
    answer: () => state === "done" ? {state, result} : {state},
    view: () => ({active: state === "done" ? 0 : 1, waiting: 0, congested: false, message: "",
      tasks: [{id: "t1", label: "Change cover: X", state: state === "done" ? "done" : "running", running_for: 3, took: 4}]})});
  let answer;
  const running = p.run('runQueued("/api/artwork", {target: "album", id: "1", label: "X"})').then(r => { answer = r; });
  await settle();
  assert.equal(answer, undefined, "Still going");
  assert.deepEqual(calls[0], ["/api/queue", {path: "/api/artwork", body: {target: "album", id: "1", label: "X"}, label: "Change cover: X"}]);
  p.flushTimers(0); await settle();
  assert.equal(p.nodes.get("#tasks").hidden, false);
  assert.match(p.nodes.get("#tasks-pill").textContent, /Working in the background: 1 change/);
  state = "done";
  p.flushTimers(800); await settle();
  await running;
  assert.deepEqual(answer, result);
});

test("a task that fails reaches its caller with the status the direct request would have had", async () => {
  const p = livePage(); await settle();
  p.context.fetch = queueFetchStub([], {
    answer: () => ({state: "error", status: 409, data: {error: "The cover changed in iBroadcast since you loaded it.", conflict: true}}),
    view: () => ({active: 0, tasks: []})});
  await assert.rejects(p.run('runQueued("/api/artwork", {label: "X"})'), error => error.status === 409 && error.data.conflict === true && /cover changed/.test(error.message));
});

test("when Tagcast stops answering, waiting callers are told instead of waiting for ever", async () => {
  const p = livePage(); await settle();
  p.context.fetch = async url => {
    if (url === "/api/queue") return {ok: true, json: async () => ({task: {id: "t1", label: "X"}})};
    if (url === "/api/tasks/t1") return {ok: true, json: async () => ({state: "running"})};
    throw Error("Failed to fetch");
  };
  const waiting = p.run('runQueued("/api/save", {changes: []})').catch(error => error.message);
  await settle();
  for (let i = 0; i < 6; i++) { p.flushTimers(0); p.flushTimers(800); p.flushTimers(2500); await settle(); }
  assert.equal(await waiting, "Failed to fetch");
});

test("a congested queue says so once, turns the indicator amber and lists what is waiting", async () => {
  const p = livePage(); await settle();
  const view = {active: 8, waiting: 7, congested: true, eta_seconds: 150,
    message: "8 changes are waiting to be saved to iBroadcast, one after the other. That will take about 3 minutes. You can keep using Tagcast; please keep it open until this is done.",
    tasks: [{id: "t1", label: "Save 3 records", state: "running", running_for: 5},
      ...Array.from({length: 7}, (_, i) => ({id: `w${i}`, label: `Change cover: Album ${i}`, state: "queued", waited: 12}))]};
  p.context.fetch = queueFetchStub([], {answer: () => ({state: "running"}), view: () => view});
  p.run('runQueued("/api/save", {changes: []})').catch(() => {});
  await settle();
  p.flushTimers(0); await settle();
  assert.match(p.nodes.get("#toast").textContent, /8 changes are waiting[^]*keep using Tagcast/);
  assert.equal(p.nodes.get("#tasks-pill").dataset.state, "busy");
  assert.match(p.nodes.get("#tasks-pill").textContent, /Working in the background: 8 changes · 7 waiting/);
  await p.click({"#tasks-pill": {}});
  const panel = p.nodes.get("#tasks-panel");
  assert.equal(panel.hidden, false);
  assert.match(panel.innerHTML, /about 3 minutes/);
  assert.match(panel.innerHTML, /Change cover: Album 6/);
  assert.match(panel.innerHTML, /Waiting · 12 s/);
  p.run('document.querySelector("#toast").textContent = ""');
  p.flushTimers(800); await settle();
  assert.equal(p.nodes.get("#toast").textContent, "", "The warning is not repeated on every refresh");
});

test("a change that was not saved stays in the indicator until you dismiss it", async () => {
  const p = livePage(); await settle();
  p.run(`bgTasks.view = {active: 0, tasks: [{id: "e1", label: "Change cover: X", state: "error", error: "iBroadcast did not answer."}]}; renderTasks()`);
  assert.equal(p.nodes.get("#tasks").hidden, false);
  assert.equal(p.nodes.get("#tasks-pill").dataset.state, "error");
  assert.match(p.nodes.get("#tasks-pill").textContent, /1 not saved/);
  await p.click({"#tasks-pill": {}});
  assert.match(p.nodes.get("#tasks-panel").innerHTML, /Change cover: X[^]*iBroadcast did not answer\./);
  await p.click({"[data-task-dismiss]": {dataset: {taskDismiss: "e1"}}});
  assert.equal(p.nodes.get("#tasks").hidden, true);
});

test("closing Tagcast while changes are still waiting asks first; otherwise it does not", async () => {
  const p = livePage(); await settle();
  assert.equal((await p.emitWindow("beforeunload")).prevented, undefined);
  p.run('bgTasks.view = {active: 2, tasks: []}');
  assert.equal((await p.emitWindow("beforeunload")).prevented, true);
});

function reviewedSave(p, genre = "Jazz") {
  return p.run(`const track = state.details.get("1").tracks[0].id;
    editing.trackPatches[String(track)] = {genres: [${JSON.stringify(genre)}]}; buildReview(); applyDraft()`);
}

test("Save closes the review at once and shows the reviewed values while the save waits in the background", async () => {
  const p = livePage(); await settle();
  await p.run('openEditor(["1"])');
  const sent = []; let finish;
  p.setFetch((url, options) => {
    if (url === "/api/save") { sent.push(JSON.parse(options.body)); return new Promise(resolve => { finish = resolve; }); }
    return {ok: true, json: async () => ({state: "checking"})};
  });
  await reviewedSave(p);
  assert.equal(p.nodes.get("#review").open, false);
  assert.equal(p.nodes.get("#editor").open, false);
  assert.equal(p.run('state.details.get("1").tracks[0].genres[0]'), "Jazz", "The reviewed value shows before iBroadcast has answered");
  assert.match(p.nodes.get("#toast").textContent, /in the background/);
  assert.equal(sent.length, 1);
  finish({ok: true, json: async () => ({results: sent[0].changes.map(c => ({kind: c.kind, id: c.id, label: c.label, fields: Object.keys(c.fields), status: "sent"})), job: "j1"})});
  await settle();
  assert.equal(p.run("state.history[0].status"), "sent");
  assert.match(p.nodes.get("#toast").textContent, /saved/);
  assert.equal(p.run('state.details.get("1").tracks[0].genres[0]'), "Jazz");
});

test("a refused save puts the old values back and offers to review the changes again", async () => {
  const p = livePage(); await settle();
  await p.run('openEditor(["1"])');
  const before = p.run('state.details.get("1").tracks[0].genres[0]');
  p.setFetch(url => url === "/api/save" ? {ok: false, status: 409, json: async () => ({error: "Changed in iBroadcast.", conflict: true})} : {ok: true, json: async () => ({})});
  await reviewedSave(p); await settle();
  assert.equal(p.run('state.details.get("1").tracks[0].genres[0]'), before, "The old value is back");
  assert.equal(p.nodes.get("#results").open, true);
  assert.equal(p.nodes.get("#results-title").textContent, "Not saved");
  const html = p.nodes.get("#results-content").innerHTML;
  assert.match(html, /Nothing was saved: Changed in iBroadcast\./);
  assert.match(html, /id="results-reload"/);
  assert.match(html, /data-review-rest/);
  assert.equal(p.run("state.history[0].status"), "failed");
  assert.equal(p.run("state.history[0].changes.every(c => c.status === 'failed')"), true);
  p.run("reviewRest(state.history[0])");
  assert.equal(p.nodes.get("#review").open, true, "The same changes are back in review");
});

test("a refused save does not interrupt the album you moved on to; History keeps it", async () => {
  const p = livePage(); await settle();
  await p.run('openEditor(["1"])');
  let fail;
  p.setFetch(url => url === "/api/save" ? new Promise(resolve => { fail = resolve; }) : {ok: true, json: async () => ({})});
  await reviewedSave(p);
  await p.run('openEditor(["2"])');
  fail({ok: false, status: 502, json: async () => ({error: "iBroadcast did not answer."})});
  await settle();
  assert.ok(!p.nodes.get("#results")?.open, "No results dialog interrupts you");
  assert.equal(p.nodes.get("#editor").open, true, "The album you are editing stays open");
  assert.match(p.nodes.get("#toast").textContent, /Nothing was saved: iBroadcast did not answer\.[^]*History/);
  assert.equal(p.run("state.history[0].status"), "failed");
});

// ---- Artist pictures (fork v36) ----------------------------------------------------------------

test("Artist pictures: a picture shows in the library as soon as iBroadcast has confirmed it, not before", async () => {
  const p = page();
  p.run(`state.mode = "live";
    state.albums = state.albums.map(a => a.artist === "Pink Floyd" ? {...a, artist_id: 42, artist_artwork_id: 0, artist_image: ""} : a)`);
  const job = status => ({artist: "Pink Floyd", artist_id: "42", status, artwork_id: 77, image: "https://example.test/artwork/77-300"});
  p.run(`applyArtistPictures([${JSON.stringify(job("saving"))}, ${JSON.stringify({...job("failed"), artist_id: "43"})}])`);
  assert.equal(p.run("state.albums.find(a => a.artist_id === 42).artist_artwork_id"), 0, "Not before iBroadcast has confirmed it");
  p.run(`applyArtistPictures([${JSON.stringify(job("saved"))}])`);
  assert.equal(p.run("state.albums.find(a => a.artist_id === 42).artist_artwork_id"), 77);
  assert.equal(p.run("state.albums.find(a => a.artist_id === 42).artist_image"), "https://example.test/artwork/77-150");
});

test("Artist pictures: each line says whether iBroadcast has the picture", async () => {
  const p = page();
  const html = status => p.run(`artistPicturesJobHtml(${JSON.stringify({artist: "A <b>", source: "cover", note: "Used a cover.", status})})`);
  assert.match(html("saved"), /Saved/);
  assert.match(html("saving"), /Saving…/);
  assert.match(html("unverified"), /Not showing yet[^]*has not shown this picture yet/);
  assert.match(html("failed"), /Failed/);
  assert.doesNotMatch(html("failed"), /Used a cover<\/span>/, "A failed save is not described as a cover that was used");
  assert.match(html("saved"), /A &lt;b&gt;/);
});

test("Queue all and Download album leave out instrumental versions (伴奏 included) but still list and tag them", async () => {
  const p = livePage(); await settle();
  const t = (title, n) => ({source: "netease", id: String(n), title, artists: ["A"], album: "Alb", track_no: n, path: "x.{ext}"});
  const tracks = [t("Song", 1), t("Song (Instrumental)", 2), t("Song 伴奏", 3), t("Song - Karaoke Version", 4), t("Song (Off Vocal)", 5), t("Song 纯音乐", 6), t("Other", 7)];
  assert.deepEqual(JSON.parse(JSON.stringify(p.run(`galaxyWanted(${JSON.stringify(tracks)}).map(x => x.title)`))), ["Song", "Other"]);
  assert.equal(p.run(`galaxyIsInstrumental({title: "Instrumentalist Blues"})`), true, "a title that merely contains the word counts; it stays listed and downloadable by hand");
  assert.equal(p.run(`galaxyIsInstrumental({title: "Hello"})`), false);
});

// ---- Recently uploaded (fork v38) -------------------------------------------------------------

test("Recently uploaded: days are listed newest first with counts, a cover mosaic and a problems count; Problems only hides clean days", async () => {
  const p = page();
  p.run(`uploadsView.sub = "uploads"; uploadsView.checked = new Set(["2026-10-01"]); uploadsView.days = [
    {date: "2026-10-02", albums: 2, tracks: 14, seconds: 3000, problems: 3, covers: ["https://a/1", "https://a/2"]},
    {date: "2026-10-01", albums: 1, tracks: 1, seconds: 125, problems: 0, covers: []}]`);
  const html = p.run("uploadsHtml()");
  assert.ok(html.indexOf("2026") >= 0 && html.indexOf('data-uploads-day="2026-10-02"') < html.indexOf('data-uploads-day="2026-10-01"'));
  assert.match(html, /2 albums · 14 tracks · 50 min 00 s/);
  assert.match(html, /1 album · 1 track · 2 min 05 s/);
  assert.match(html, /3 to check/);
  assert.match(html, /✓ Checked/);
  assert.equal((html.match(/<img src=/g) || []).length, 2);
  p.run("uploadsView.problemsOnly = true");
  const only = p.run("uploadsHtml()");
  assert.match(only, /2026-10-02/);
  assert.doesNotMatch(only, /data-uploads-day="2026-10-01"/);
});

test("Recently uploaded: a day shows albums and tracks with the fields to check, flags what is wrong, and Problems only keeps just those tracks", async () => {
  const p = page();
  const track = (title, extra = {}) => ({id: title, album_id: "9", title, track: 1, artist: "A <b>", album_artist: "A", album: "Alb", year: 2020,
    genres: ["Rock"], uploaded_at: "2026-10-02T09:00:00", problems: [], ...extra});
  p.run(`uploadsView.sub = "uploads"; uploadsView.day = "2026-10-02"; uploadsView.dayData = ${JSON.stringify({date: "2026-10-02", tracks: 2, seconds: 400, problems: 1,
    albums: [{id: "9", album: "Alb", album_artist: "A", year: 2020, cover: "", tracks: [track("Fine"), track("Bad", {genres: [], problems: ["no_genre"]})]}]})}`);
  const all = p.run("uploadsHtml()");
  assert.match(all, /Fine/); assert.match(all, /Bad/);
  assert.match(all, /No genre/);
  assert.match(all, /A &lt;b&gt;/);
  assert.match(all, /data-uploads-edit="9"/);
  assert.match(all, /1 with problems/);
  p.run("uploadsView.problemsOnly = true");
  const only = p.run("uploadsHtml()");
  assert.doesNotMatch(only, /Fine/); assert.match(only, /Bad/);
});

test("Recently uploaded: the Most recent view is one flat list with upload time and an Edit album button per row", async () => {
  const p = page();
  p.run(`uploadsView.sub = "uploads"; uploadsView.mode = "recent"; uploadsView.recent = {total: 900, tracks: [
    {id: "1", album_id: "5", title: "T", track: 1, artist: "X", album_artist: "X", album: "Z", year: 0, genres: [], uploaded_at: "2026-10-02T09:05:00", problems: ["no_year", "no_genre"]}]}`);
  const html = p.run("uploadsHtml()");
  assert.match(html, /2026-10-02 09:05/);
  assert.match(html, /900/);
  assert.match(html, /data-uploads-edit="5"/);
  assert.match(html, /No year/);
});

test("Recently uploaded: views come from memory; only Refresh asks iBroadcast for changes", async () => {
  const p = livePage(); await settle();
  p.setFetch(() => ({ok: true, json: async () => ({days: [], checked: []})}));
  p.run('state.screen = "downloads"; downloadsView.tab = "tagclean"; uploadsView.sub = "uploads"; uploadsView.days = null');
  await p.run("uploadsLoad(true)");
  await p.run("uploadsLoad(true, true)");
  const urls = p.requests.map(r => r.url).filter(u => u.startsWith("/api/uploads"));
  assert.deepEqual(urls, ["/api/uploads?view=days", "/api/uploads?view=days&refresh=1"]);
});

// ---- Charts: Spotify, Recommended for you, no Shazam/Billboard/Gemini (fork v44) --------------------

test("Charts has Spotify and Recommended for you tabs, and no Shazam, Billboard or Ask Gemini", async () => {
  const p = page();
  const labels = JSON.parse(JSON.stringify(p.run("chartsTabs.map(t => t[1])")));
  assert.ok(labels.includes("Spotify RapCaviar") && labels.includes("Recommended for you") && labels.includes("Browse"));
  assert.ok(!labels.some(l => /shazam|billboard/i.test(l)));
  const html = readFileSync(path.join(staticDir, "index.html"), "utf8");
  assert.doesNotMatch(html, /show-gemini|gemini-page|gemini\.js|show-recommendations|recommendations-page/);
});

test("the Recommended for you tab shows the Deezer list inside the Charts page and Get it uses the recommendations API", async () => {
  const p = livePage(); await settle();
  p.run(`state.screen = "charts"; chartsView.tab = "recommended";
    recommendationsView.data.deezer = {source: "deezer", error: "", when: 0, seeds: ["A"], progress: null,
      rows: [{rank: 1, artist: "Related Act", title: "Big Song", album: "", status: "new", why: "related to 2 artist(s) you have"}]}`);
  p.run("renderCharts()");
  const html = p.nodes.get("#charts-content").innerHTML;
  assert.match(html, /Related Act/); assert.match(html, /related to 2 artist/); assert.match(html, /data-recommendations="get"/);
  p.run("recommendationsView.picked.add(1)");
  p.setFetch(() => ({ok: true, json: async () => ({jobs: 1, source: "deezer", rows: [], error: "", seeds: [], progress: null, when: 0})}));
  await p.click({"#charts-page": {}, "[data-recommendations]": {dataset: {recommendations: "get"}}});
  await settle();
  assert.ok(p.requests.some(r => r.url === "/api/recommendations/get" && JSON.parse(r.options.body).source === "deezer"));
});

test("Browse offers a Spotify playlist link field", async () => {
  const p = page();
  p.run(`chartsView.browse.options = {spotify: {label: "Spotify playlist", needs_country: false, needs_genre: true,
    genre_label: "Playlist link", genre_placeholder: "https://open.spotify.com/playlist/…", note: "Paste a link."}};
    chartsView.browse.source = "spotify"`);
  const html = p.run("browseBodyHtml()");
  assert.match(html, /Playlist link/); assert.match(html, /open\.spotify\.com\/playlist/);
});

test("the Daily Digest names charts it could not read in one line instead of red errors", async () => {
  const p = page();
  const html = p.run(`digestChartsHtml(${JSON.stringify({
    netease_cn_rap: {ok: true, label: "NetEase", first_scan: false, new_entries: [{title: "S", artist: "A"}]},
    hotnewhiphop_top100: {ok: false, error: "Couldn't read HotNewHipHop"}})})`);
  assert.match(html, /NetEase/);
  assert.match(html, /Couldn't read right now: HotNewHipHop Top 100/);
  assert.doesNotMatch(html, /error-text/);
});

// ---- From a page (fork v45) ---------------------------------------------------------------------

test("From a page: lists every album with its status, ticks only sure New ones, offers Edit on Not sure rows and keeps the paste box", async () => {
  const p = page();
  assert.ok(p.run("downloadsTabs.some(([key, label]) => key === 'pagelist' && label === 'From a page')"));
  p.run(`pagelistView.job = {id: "j", state: "done", done: 3, total: 3, source: "x", items: [
    {id: "0", artist: "MIKE", album: "Showbiz!", year: "2024", raw: "", state: "ok", cover: "", status: "new", you_have: []},
    {id: "1", artist: "Kendrick Lamar", album: "GNX", year: "2024", raw: "", state: "ok", cover: "", status: "have", you_have: [{where: "ibroadcast", title: "GNX", artist: "Kendrick Lamar"}]},
    {id: "2", artist: "Nobody", album: "Nothing <b>", year: "", raw: "Nobody - Nothing <b>", state: "unsure", cover: "", status: "new", you_have: []}]};
    pagelistView.picked = new Set(["0"]); pagelistView.editing = "2"; pagelistView.textOpen = true`);
  const html = p.run("pagelistHtml()");
  assert.match(html, /1 New|2 New/);
  assert.match(html, /data-pagelist-pick="0" checked/);
  assert.doesNotMatch(html, /data-pagelist-pick="2" checked/);
  assert.match(html, /Not sure/);
  assert.match(html, /data-pagelist-recheck="2"/);
  assert.match(html, /Nothing &lt;b&gt;/);
  assert.match(html, /Download chosen albums \(1\)/);
  assert.match(html, /Paste the text instead/);
  assert.match(html, /<details open/);
  p.run("pagelistView.picked = new Set()");
  assert.match(p.run("pagelistHtml()"), /data-pagelist-get disabled/);
});

// ---- fork v46 -----------------------------------------------------------------------------------

test("v46: the genre decision page is one line per artist with MusicBrainz genres and your genres as buttons, never song lists", async () => {
  const p = page();
  p.run(`tagcleanView.data = {genres: ["Underground Hip Hop", "Electronica"], separators: [], artist_ready: [], genre_ready: [], scanned: 1,
    needs_decision: [{artist: "Some <b>Guy", count: 300, ids: ["a", "b"], suggestions: ["Electronica", "Underground Hip Hop"], tags: ["techno", "house"], current: "",
      evidence: [{source: "MusicBrainz", found: true, tags: ["techno", "house"], failed: false}]}]}`);
  const html = p.run("tagcleanDecisionHtml()");
  assert.match(html, /Some &lt;b&gt;Guy/);
  assert.match(html, /300 songs/);
  assert.match(html, /MusicBrainz: techno, house/);
  assert.match(html, /data-genre="Electronica"/);
  assert.match(html, /data-ids="a,b"/);
  assert.doesNotMatch(html, /<ul class="dl-list"><li><div>/);
});

test("v70: Needs your decision groups by album by default, shows each source's answer and can switch to artists", async () => {
  const p = page({storage: {}});
  p.run(`tagcleanView.groupBy = "album"; tagcleanView.data = {genres: ["English Song"], separators: [], artist_ready: [], genre_ready: [], scanned: 1, discogs: false,
    needs_decision: [{artist: "Billie Eilish", count: 1, ids: ["a"], suggestions: [], evidence: [{source: "Apple", found: true, tags: ["alternative"]}, {source: "MusicBrainz", found: false, tags: [], failed: true}]},
                     {artist: "CL", count: 1, ids: ["b"], suggestions: ["English Song"], evidence: []}],
    needs_album: [{album: "Hits 2026", count: 2, ids: ["a", "b"], artists: ["Billie Eilish", "CL"], suggestions: ["English Song"]}]}`);
  let html = p.run("tagcleanDecisionHtml()");
  assert.match(html, /Hits 2026/);
  assert.match(html, /data-ids="a,b" data-genre="English Song"/);
  assert.match(html, /Billie Eilish, CL/);
  assert.match(html, /Add a Discogs token/);
  p.run('tagcleanView.groupBy = "artist"');
  html = p.run("tagcleanDecisionHtml()");
  assert.match(html, /Apple: alternative · MusicBrainz didn't answer/);
  assert.match(html, /data-tagclean-recheck="Billie Eilish"/);
});

test("v46: Soulseek items waiting in the queue never make the Galaxy line say its thread stopped; instrumental albums start unticked", async () => {
  const p = page();
  p.run(`downloadsView.galaxy = {api: {used: 0, quota: 45}, paused: false, running: false};
    downloadsView.queue = [{id: "1", source: "soulseek", state: "queued", payload: {x: 1}}, {id: "2", source: "soulseek", state: "queued", payload: {x: 1}}]`);
  const idle = p.run("galaxyStatusHtml()");
  assert.doesNotMatch(idle, /stopped unexpectedly/i);
  p.run(`downloadsView.queue = [{id: "3", source: "galaxy", state: "queued", payload: {x: 1}}]`);
  assert.match(p.run("galaxyStatusHtml()"), /stopped unexpectedly/i);
  assert.equal(p.run(`discographyIsInstrumental({title: "NY's Finest (Instrumentals)"})`), true);
  assert.equal(p.run(`discographyIsInstrumental({title: "Petestrumentals 4"})`), true);
  assert.equal(p.run(`discographyIsInstrumental({title: "Soul Survivor II"})`), false);
});

test("v46: albums being looked up show on the Downloads queue page with what is happening now, and clear when done", async () => {
  const p = page();
  p.run(`downloadsView.queue = []; downloadsView.finding = [{id: "j", name: "Wu-Tang Clan", state: "running", done: 0, total: 1, current: "36 Chambers: searching Galaxy…", log: []}]`);
  assert.equal(p.run("downloadsBusy()"), true);
  let html = p.run("downloadsQueueBoxHtml()");
  assert.match(html, /Finding sources/);
  assert.match(html, /36 Chambers: searching Galaxy…/);
  p.run(`downloadsView.finding = [{id: "j", name: "Wu-Tang Clan", state: "done", done: 1, total: 1, current: "", log: [{title: "36 Chambers", source: null, note: "Not found on Bandcamp, Galaxy or Soulseek · on your wishlist"}]}]`);
  html = p.run("downloadsQueueBoxHtml()");
  assert.match(html, /Not found/); assert.match(html, /data-downloads-finding-dismiss/);
  assert.equal(p.run("downloadsBusy()"), false);
});

test("select page selects only the filtered current page and preserves other selections",async()=>{
  const p=livePage();await settle();
  p.run('useLocal(Array.from({length:30},(_,i)=>({id:String(i+1),name:"Ultra-Lounge "+String(i+1).padStart(2,"0"),artist:"Various Artists",year:1990,disc:1,tracks:[{id:String(i+100),title:"Song",artist:"A",track:1}]})),"demo");state.mode="live";state.screen="albums";state.perPage=24;state.page=0;state.selected=new Set(["30"]);render()');
  const requests=p.requests.length;
  await p.change({id:'select-page',checked:true,matches:()=>false});
  assert.equal(p.run('state.selected.size'),25);
  assert.equal(p.nodes.get('#select-page').checked,true);
  p.run('state.page=1;render()');
  assert.equal(p.nodes.get('#select-page').checked,false);
  assert.equal(p.nodes.get('#select-page').indeterminate,true);
  await p.change({id:'select-page',checked:true,matches:()=>false});
  assert.equal(p.run('state.selected.size'),30);
  await p.change({id:'select-page',checked:false,matches:()=>false});
  assert.equal(p.run('state.selected.size'),24);
  p.run('$("#search").value="Ultra-Lounge 01";state.page=0;render()');
  assert.match(p.nodes.get('#selection-count').textContent,/23 outside current results/);
  await p.change({id:'select-page',checked:true,matches:()=>false});
  assert.equal(p.run('state.selected.size'),24);
  assert.equal(p.requests.length,requests,'Selecting uses the loaded summaries only');
});

test("select page includes every disc of displayed sets and reports empty results",async()=>{
  const p=page();await settle();
  p.run('useLocal([{id:"11",name:"Set",artist:"A",year:2000,disc:1,tracks:[{id:"110",title:"One",track:1,artist:"A"}]},{id:"12",name:"Set",artist:"A",year:2000,disc:2,tracks:[{id:"120",title:"Two",track:1,artist:"A"}]}],"demo");render()');
  await p.change({id:'select-page',checked:true,matches:()=>false});
  assert.deepEqual(p.json('[...state.selected]'),['11','12']);
  assert.match(p.nodes.get('#selection-count').textContent,/1 album selected/);
  p.run('$("#search").value="no match";render()');
  assert.equal(p.nodes.get('#select-page').disabled,true);
  assert.equal(p.nodes.get('#select-page').checked,false);
});

function mergeFrontendFixture(p) {
  const albums=[{id:'11',name:'Fictional <fragments>',artist:'Various Artists',year:1995,disc:1,
    tracks:[{id:'101',title:'One',artist:'A',track:1,artwork_id:0}]},
    {id:'22',name:'Fictional <fragments>',artist:'B',year:1995,disc:1,
    tracks:[{id:'102',title:'Two',artist:'B',track:2,artwork_id:0}]},
    {id:'33',name:'Other',artist:'C',year:2000,disc:1,tracks:[{id:'103',title:'Other',artist:'C',track:1}]}];
  p.run(`useLocal(${JSON.stringify(albums)},"demo");state.mode="live";state.screen="albums";state.connection.playback_session="merge-session";state.selected=new Set(["11","22"]);render()`);
  const rows=albums.slice(0,2).map(a=>({...a,album_artists:[{name:a.artist,id:a.id}]}));
  return {selection:{selection:'selection-token',albums:rows,tracks:2},
    review:{review:'review-token',target:rows[0],albums:rows,
      tracks:rows.flatMap(a=>a.tracks.map(t=>({...t,source_id:a.id,source_name:a.name,source_artist:a.artist}))),
      overlapping_numbers:[],missing_numbers:0,artwork:''}};
}

test("album merge requires an explicit destination and separate review without writing",async()=>{
  const p=livePage();await settle();const fixture=mergeFrontendFixture(p),posts=[];
  p.setFetch((url,options)=>{posts.push({url,body:JSON.parse(options.body)});return {ok:true,json:async()=>url.endsWith('/selection')?fixture.selection:fixture.review};});
  const audio=p.nodes.get('#audio'),history=p.history.length;
  await p.run('openAlbumMerge()');
  assert.equal(posts.length,1);assert.match(posts[0].url,/selection$/);
  assert.deepEqual(posts[0].body.albums.map(a=>a.id),['11','22']);
  assert.match(p.nodes.get('#album-merge-content').innerHTML,/Fictional &lt;fragments&gt;/);
  assert.match(p.nodes.get('#album-merge-content').innerHTML,/id="album-merge-review" disabled/);
  p.nodes.get('#album-merge-target').value='11';await p.run('reviewAlbumMerge()');
  assert.equal(posts.length,2);assert.equal(posts[1].body.target,'11');
  assert.match(p.nodes.get('#album-merge-content').innerHTML,/cannot be undone/);
  assert.equal(p.nodes.get('#audio'),audio);assert.equal(p.history.length,history);
  assert.deepEqual(p.json('[...state.selected]'),['11','22']);
});

test("album merges block multi-disc and busy selections without any request",async()=>{
  const p=livePage();await settle();mergeFrontendFixture(p);let calls=0;
  p.setFetch(()=>{calls++;throw Error('Unexpected request');});
  p.run('saving=true');await p.run('openAlbumMerge()');p.run('saving=false');
  p.run('state.albums[1].disc=2');
  await p.run('openAlbumMerge()');assert.match(p.nodes.get('#toast').textContent,/same disc/);
  assert.equal(calls,0);
});

test("late album merge selection reads cannot restore a replaced library",async()=>{
  const p=livePage();await settle();const fixture=mergeFrontendFixture(p);let resolve;
  p.setFetch(()=>new Promise(done=>{resolve=done;}));
  const pending=p.run('openAlbumMerge()');await settle();
  p.run('useLocal(demoLibrary(),"demo")');resolve({ok:true,json:async()=>fixture.selection});await pending;
  assert.equal(p.nodes.get('#album-merge').open,false);
  assert.equal(p.run('albumMergeDraft.selection'),null);
});

test("lost album merge replies keep selection and cannot be retried",async()=>{
  const p=livePage();await settle();const fixture=mergeFrontendFixture(p);let saves=0;
  p.setFetch(url=>{
    if(url.endsWith('/save')){saves++;return {ok:false,status:503,json:async()=>({error:'Lost reply'})};}
    return {ok:true,json:async()=>url.endsWith('/selection')?fixture.selection:fixture.review};
  });
  await p.run('openAlbumMerge()');p.nodes.get('#album-merge-target').value='11';await p.run('reviewAlbumMerge()');
  await p.run('saveAlbumMerge()');await p.run('saveAlbumMerge()');
  await settle();
  assert.equal(saves,1);assert.deepEqual(p.json('[...state.selected].sort()'),['11','22']);
  assert.match(p.nodes.get('#toast').textContent,/No automatic retry/);
  assert.equal(p.run('state.history[0].status'),'unverified');
  p.run('showHistory()');assert.doesNotMatch(p.nodes.get('#history-content').innerHTML,/data-review-rest/);
});

test("confirmed album merge clears only its selection and preserves the same audio queue",async()=>{
  const p=livePage();await settle();const fixture=mergeFrontendFixture(p);
  p.run('playTracks(state.details.get("33"))');const audio=p.nodes.get('#audio'),queue=p.json('player.queue');
  const results=fixture.review.tracks.map(t=>({kind:'track',id:t.id,label:t.title,fields:['album'],status:'saved'}));
  const merged=p.json('state.albums.filter(a=>a.id!=="22")');merged[0].track_count=2;
  p.setFetch(url=>({ok:true,json:async()=>url.endsWith('/selection')?fixture.selection:url.endsWith('/review')?fixture.review:
    url.endsWith('/save')?{job:'merge',target:'11',results}:{state:'done',albums:merged,results}}));
  await p.run('openAlbumMerge()');p.nodes.get('#album-merge-target').value='11';await p.run('reviewAlbumMerge()');
  p.run('state.selected.add("33")');
  const saving=p.run('saveAlbumMerge()');await settle();p.flushTimers(2000);await settle();await saving;
  await settle();
  assert.deepEqual(p.json('[...state.selected]'),['33']);
  assert.match(p.nodes.get('#toast').textContent,/now has all 2 tracks/);
  assert.equal(p.nodes.get('#audio'),audio);assert.deepEqual(p.json('player.queue'),queue);
  assert.equal(p.run('state.history[0].status'),'saved');
});

test("album merge save closes the dialog at once and finishes in the background",async()=>{
  const p=livePage();await settle();const fixture=mergeFrontendFixture(p);let release;
  const results=fixture.review.tracks.map(t=>({kind:'track',id:t.id,label:t.title,fields:['album'],status:'saved'}));
  const merged=p.json('state.albums.filter(a=>a.id!=="22")');merged[0].track_count=2;
  p.setFetch(url=>{
    if(url.endsWith('/save'))return new Promise(done=>{release=()=>done({ok:true,json:async()=>({job:'merge',target:'11',results})});});
    return {ok:true,json:async()=>url.endsWith('/selection')?fixture.selection:url.endsWith('/review')?fixture.review:{state:'done',albums:merged,results}};
  });
  await p.run('openAlbumMerge()');p.nodes.get('#album-merge-target').value='11';await p.run('reviewAlbumMerge()');
  p.run('saveAlbumMerge()');await settle();
  assert.equal(p.nodes.get('#album-merge').open,false);
  assert.deepEqual(p.json('[...state.selected]'),[]);
  assert.match(p.nodes.get('#toast').textContent,/in the background/);
  release();await settle();p.flushTimers(2000);await settle();
  assert.equal(p.run('state.history[0].status'),'saved');
  assert.match(p.nodes.get('#toast').textContent,/now has all 2 tracks/);
});

test("a new album merge can start while the last one is still being checked",async()=>{
  const p=livePage();await settle();const fixture=mergeFrontendFixture(p);
  p.setFetch(url=>({ok:true,json:async()=>url.endsWith('/selection')?fixture.selection:fixture.review}));
  p.run('checking=1');await p.run('openAlbumMerge()');
  assert.equal(p.nodes.get('#album-merge').open,true);
  assert.notEqual(p.run('albumMergeDraft.selection'),null);
});

test("overlapping album numbers require confirmation and do not renumber the review",async()=>{
  const p=livePage();await settle();const fixture=mergeFrontendFixture(p);fixture.review.overlapping_numbers=[1];
  fixture.review.tracks[1].track=1;let saves=0;
  p.setFetch(url=>{if(url.endsWith('/save'))saves++;return {ok:true,json:async()=>url.endsWith('/selection')?fixture.selection:fixture.review};});
  await p.run('openAlbumMerge()');p.nodes.get('#album-merge-target').value='11';await p.run('reviewAlbumMerge()');
  assert.match(p.nodes.get('#album-merge-content').innerHTML,/Keep these overlapping track numbers/);
  await p.run('saveAlbumMerge()');assert.equal(saves,0);
  assert.deepEqual(p.json('albumMergeDraft.review.tracks.map(t=>t.track)'),[1,1]);
});


test("album merge review starts at the heading and cancellation returns focus without losing selection",async()=>{
  const p=livePage();await settle();const fixture=mergeFrontendFixture(p);
  p.setFetch(url=>({ok:true,json:async()=>url.endsWith('/selection')?fixture.selection:fixture.review}));
  await p.run('openAlbumMerge()');p.nodes.get('#album-merge-target').value='11';await p.run('reviewAlbumMerge()');
  assert.equal(p.run('document.activeElement === $("#album-merge-title")'),true);
  assert.equal(p.nodes.get('#album-merge-title').textContent,'Review album merge');
  assert.equal(p.nodes.get('#album-merge').scrollTop,0);
  await p.nodes.get('#album-merge').emit('close');
  assert.equal(p.run('document.activeElement === $("#merge-selection")'),true);
  assert.deepEqual(p.json('[...state.selected]'),['11','22']);
});

test('fork v47: Quick merge only shows for exactly two albums on an artist page', async () => {
  const p = livePage(); await settle();
  const two = p.json('albumShelf().slice(0, 2).map(a => a.id)');
  p.run(`for (const a of albumShelf().filter(a => ${JSON.stringify(two)}.includes(a.id))) for (const id of itemIds(a)) state.selected.add(id); render()`);
  assert.equal(p.nodes.get('#quick-merge-selection').hidden, true);  // not on an artist page
  const html = readFileSync(path.join(staticDir, 'index.html'), 'utf8');
  assert.match(html, /src="album-merge\.js"/);
  assert.match(html, /src="album-merge-review\.js"/);
  assert.equal((html.match(/id="merge-selection"/g) || []).length, 1);
});

test('fork v48: a browser that was connected asks for the library together with the status, once', async () => {
  const storage = {"tagcast-was-connected": "1"};
  const p = page({storage, deferReady: true});
  let releaseStatus;
  p.setStatusFetch(() => new Promise(resolve => { releaseStatus = resolve; }));
  p.setFetch(async url => ({ok: true, json: async () => url.startsWith('/api/library')
    ? {albums: [{id: "1", name: "Prefetched", artist: "A", album_artists: [{id: "1", name: "A"}], genres: [], track_count: 1, year: 2000}], artists: ["A"]}
    : {}}));
  const booted = p.emitDocument("DOMContentLoaded"); await settle();
  // The library is already on its way while the status is still being checked.
  assert.deepEqual(p.requests.filter(r => r.url.startsWith('/api/')).map(r => r.url).slice(0, 2).sort(), ['/api/library', '/api/status']);
  releaseStatus({ok: true, json: async () => ({connected: true, configured: true, playback_session: "s"})});
  await booted; for (let i = 0; i < 6; i++) await settle();
  assert.equal(p.requests.filter(r => r.url.startsWith('/api/library')).length, 1);
  assert.equal(p.run('state.albums[0].name'), "Prefetched");
  assert.equal(storage["tagcast-was-connected"], "1");
});

test('fork v48: no early library request for a browser that was not connected, and signing out clears the hint', async () => {
  const storage = {"tagcast-was-connected": "1"};
  const p = page({storage, deferReady: true});
  p.setStatusFetch(async () => ({ok: true, json: async () => ({connected: false, configured: true})}));
  p.setFetch(async () => ({ok: false, status: 401, json: async () => ({error: "Not connected"})}));
  await p.emitDocument("DOMContentLoaded"); await settle(); await settle();
  assert.equal(storage["tagcast-was-connected"], undefined);
  assert.equal(p.run('libraryPrefetch'), null);
  const fresh = page({storage, deferReady: true});
  fresh.setStatusFetch(async () => ({ok: true, json: async () => ({connected: false, configured: true})}));
  await fresh.emitDocument("DOMContentLoaded"); await settle();
  assert.equal(fresh.requests.filter(r => r.url.startsWith('/api/library')).length, 0);
});

test('fork v48: artist groups count an album once per name and keep the first image found', async () => {
  const p = livePage(); await settle();
  p.run(`state.albums = [
    {id: "1", name: "One", artist: "A", artist_id: 5, artist_image: "", genres: [], track_count: 1, album_artists: [{id: "5", name: "A"}, {id: "6", name: "B", image: "b.jpg"}, {id: "7", name: "A"}]},
    {id: "2", name: "Two", artist: "B", artist_id: 6, artist_image: "b2.jpg", genres: [], track_count: 1, album_artists: [{id: "6", name: "B"}]},
    {id: "3", name: "Three", artist: "A", artist_id: 5, artist_image: "a.jpg", genres: [], track_count: 1, album_artists: []}]`);
  const groups = Object.fromEntries(p.json('artistGroups()'));
  assert.deepEqual(Object.keys(groups), ["A", "B"]);
  assert.equal(groups.A.count, 2);
  assert.equal(groups.B.count, 2);
  assert.equal(groups.A.image, "a.jpg");
  assert.equal(groups.B.image, "b.jpg");
  assert.deepEqual(groups.A.ids, ["5", "7"]);
  assert.match(p.run('todayLocalDate()'), /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(p.run('todayLocalDate() === todayLocalDate()'), true);
});

// -- fork v49: one-click quick add to a playlist ---------------------------------------
function quickAddPage(storage = {}, listed = [1, 2, 3]) {
  const p = livePage({storage}); 
  const calls = [];
  const playlist = {id: "77", name: "Road trip", kind: "playlist", count: 3, before_token: "tok-77", tracks: listed, total: listed.length};
  p.setFetch(async (url, options) => {
    const body = options?.body ? JSON.parse(options.body) : null;
    calls.push({url, body});
    if (url.startsWith("/api/playlists?id=")) return {ok: true, json: async () => playlist};
    if (url.startsWith("/api/playlists")) return {ok: true, json: async () => ({playlists: [playlist, {id: "5", name: "A folder", kind: "folder", count: 2}], total: 2})};
    if (url === "/api/playlist") return {ok: true, json: async () => ({id: body.playlist || "88", job: "job-1"})};
    if (url.startsWith("/api/jobs/")) return {ok: true, json: async () => ({state: "done", results: [{id: body?.playlist || "88", status: "saved"}]})};
    if (url.startsWith("/api/albums")) return {ok: true, json: async () => ({albums: p.json("[...state.details.values()]")})};
    return {ok: true, json: async () => ({})};
  });
  return {p, calls};
}
const toastText = p => p.nodes.get("#toast").textContent;

test('fork v76: the quick-add ♫＋ button is hidden everywhere, queue buttons stay', async () => {
  const {p} = quickAddPage(); await settle();
  assert.equal(p.run(`quickAddButton(state.albums[0].id, state.details.get(state.albums[0].id).tracks[0])`), "");
  assert.equal(p.run(`quickAddButton(state.albums[0].id, null, true)`), "");
  assert.doesNotMatch(p.run("albumCardActions(state.albums[0])"), /quick-add/);
  assert.match(p.run("queueButton(state.albums[0].id, state.details.get(state.albums[0].id).tracks[0])"), /row-act/);
});

test('fork v49: with a quick playlist chosen, one click adds the track with no dialog and one write', async () => {
  const {p, calls} = quickAddPage({"tagcast-quick-playlist": JSON.stringify({id: "77", name: "Road trip"})}); await settle();
  const album = p.run("state.albums[0].id"), trackId = p.run("state.details.get(state.albums[0].id).tracks[0].id");
  await p.run(`quickAdd(${JSON.stringify(album)}, ${JSON.stringify(String(trackId))}, false)`);
  for (let i = 0; i < 6; i++) await settle();
  const writes = calls.filter(c => c.url === "/api/playlist");
  assert.equal(writes.length, 1);
  assert.deepEqual({...writes[0].body, tracks: undefined}, {action: "append", tracks: undefined, name: "Road trip", description: "", playlist: "77", before_name: "Road trip", before_token: "tok-77"});
  assert.deepEqual(writes[0].body.tracks, [Number(trackId)]);
  assert.equal(p.nodes.get("#playlist-dialog").open, undefined);
  assert.equal(p.nodes.get("#quick-playlist-dialog").open, undefined);
  assert.match(toastText(p), /Added 1 track to “Road trip”/);
  assert.equal(p.run("quickPlaylist.busy"), false);
  assert.equal(p.run("collectionsView.busy"), false);
});

test('fork v49: the first click asks which playlist once, then adds and remembers it', async () => {
  const storage = {};
  const {p, calls} = quickAddPage(storage); await settle();
  const album = p.run("state.albums[0].id"), trackId = String(p.run("state.details.get(state.albums[0].id).tracks[0].id"));
  const adding = p.run(`quickAdd(${JSON.stringify(album)}, ${JSON.stringify(trackId)}, false)`);
  for (let i = 0; i < 4; i++) await settle();
  assert.equal(p.nodes.get("#quick-playlist-dialog").open, true);
  assert.equal(calls.filter(c => c.url === "/api/playlist").length, 0, "nothing is written before a playlist is chosen");
  const list = p.nodes.get("#quick-playlist-list").innerHTML;
  assert.match(list, /data-quick-choose="77"/);
  assert.doesNotMatch(list, /A folder/, "folders cannot be a target");
  await p.nodes.get("#quick-playlist-dialog").emit("click", {target: {closest: s => s.includes("data-quick-choose") ? {dataset: {quickChoose: "77", quickName: "Road trip"}} : null}});
  await adding; for (let i = 0; i < 6; i++) await settle();
  assert.equal(calls.filter(c => c.url === "/api/playlist").length, 1);
  assert.deepEqual(JSON.parse(storage["tagcast-quick-playlist"]), {id: "77", name: "Road trip"});
  assert.match(toastText(p), /Added 1 track to “Road trip”/);
});

test('fork v49: closing the chooser writes nothing; a missing playlist is forgotten with a clear message', async () => {
  const {p, calls} = quickAddPage(); await settle();
  const album = p.run("state.albums[0].id"), trackId = String(p.run("state.details.get(state.albums[0].id).tracks[0].id"));
  const adding = p.run(`quickAdd(${JSON.stringify(album)}, ${JSON.stringify(trackId)}, false)`);
  for (let i = 0; i < 4; i++) await settle();
  p.nodes.get("#quick-playlist-dialog").close(); await p.nodes.get("#quick-playlist-dialog").emit("close");
  await adding; await settle();
  assert.equal(calls.filter(c => c.url === "/api/playlist").length, 0);
  assert.equal(p.run("quickPlaylist.busy"), false);
  // A playlist that was deleted in iBroadcast
  p.run("rememberQuickPlaylist({id: '404', name: 'Gone'})");
  p.setFetch(async url => url.startsWith("/api/playlists?id=") ? {ok: false, status: 400, json: async () => ({error: "This playlist is unavailable or managed by iBroadcast."})} : {ok: true, json: async () => ({})});
  await p.run(`quickAdd(${JSON.stringify(album)}, ${JSON.stringify(trackId)}, false)`); await settle();
  assert.equal(p.run("quickPlaylist.value"), null);
  assert.match(toastText(p), /“Gone” is not available any more/);
});

test('fork v49: Shift-click chooses another playlist even when one is set, and a failed write says to check first', async () => {
  const {p, calls} = quickAddPage({"tagcast-quick-playlist": JSON.stringify({id: "77", name: "Road trip"})}); await settle();
  const album = p.run("state.albums[0].id"), trackId = String(p.run("state.details.get(state.albums[0].id).tracks[0].id"));
  const choosing = p.run(`quickAdd(${JSON.stringify(album)}, ${JSON.stringify(trackId)}, true)`);
  for (let i = 0; i < 4; i++) await settle();
  assert.equal(p.nodes.get("#quick-playlist-dialog").open, true);
  p.nodes.get("#quick-playlist-dialog").close(); await p.nodes.get("#quick-playlist-dialog").emit("close"); await choosing;
  // an uncertain write is not repeated
  const failing = [];
  p.setFetch(async (url, options) => {
    failing.push(url);
    if (url.startsWith("/api/playlists?id=")) return {ok: true, json: async () => ({id: "77", name: "Road trip", before_token: "t", tracks: []})};
    if (url === "/api/playlist") return {ok: false, status: 500, json: async () => ({error: "iBroadcast did not answer."})};
    return {ok: true, json: async () => ({})};
  });
  await p.run(`quickAdd(${JSON.stringify(album)}, ${JSON.stringify(trackId)}, false)`);
  for (let i = 0; i < 6; i++) await settle();
  assert.equal(failing.filter(u => u === "/api/playlist").length, 1);
  assert.match(toastText(p), /Check “Road trip” before trying again/);
  assert.equal(p.run("collectionsView.busy"), false);
});

test('fork v49: creating a new playlist from the chooser adds the track to it and makes it the quick playlist', async () => {
  const storage = {};
  const {p, calls} = quickAddPage(storage); await settle();
  const album = p.run("state.albums[0].id"), trackId = String(p.run("state.details.get(state.albums[0].id).tracks[0].id"));
  const adding = p.run(`quickAdd(${JSON.stringify(album)}, ${JSON.stringify(trackId)}, false)`);
  for (let i = 0; i < 4; i++) await settle();
  p.nodes.get("#quick-playlist-new-name").value = "  Gym  ";
  await p.nodes.get("#quick-playlist-dialog").emit("click", {target: {closest: s => s.includes("quick-playlist-new-go") ? {} : null}});
  await adding; for (let i = 0; i < 6; i++) await settle();
  const writes = calls.filter(c => c.url === "/api/playlist");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].body.action, "create"); assert.equal(writes[0].body.name, "Gym");
  assert.deepEqual(writes[0].body.tracks, [Number(trackId)]);
  assert.deepEqual(JSON.parse(storage["tagcast-quick-playlist"]), {id: "88", name: "Gym"});
});

test('fork v49: the quick-add script is linked and the chooser dialog exists', async () => {
  const html = readFileSync(path.join(staticDir, 'index.html'), 'utf8');
  assert.match(html, /<script src="quick-playlist\.js" defer><\/script>/);
  assert.match(html, /<dialog id="quick-playlist-dialog"/);
  assert.match(html, /id="quick-playlist-new-go"/);
});

test('fork v49: text size buttons step through the sizes, persist and stop at the ends', async () => {
  const storage = {}; const p = livePage({storage}); await settle();
  const press = id => p.nodes.get("#" + id).emit("click");
  assert.equal(p.run("currentTextSize()"), "normal");
  await press("text-larger");
  assert.equal(p.run("document.documentElement.dataset.textSize"), "large");
  assert.equal(storage["tagcast-text-size"], "large");
  await press("text-larger");
  assert.equal(p.run("currentTextSize()"), "xlarge");
  assert.equal(p.run("$('#text-larger').disabled"), true);
  for (let i = 0; i < 3; i++) await press("text-smaller");
  assert.equal(p.run("currentTextSize()"), "small");
  assert.equal(p.run("$('#text-smaller').disabled"), true);
  p.run("setTextSize('normal')");
  assert.equal(p.run("document.documentElement.dataset.textSize"), undefined);
  assert.equal(p.run("setTextSize('bogus')"), "normal");
});

test('fork v49: Now Playing labels track, artist and album separately', async () => {
  const p = livePage({storage: {}}); await settle();
  p.run('playTracks(state.details.get("1")); setNowPlaying(true)');
  const html = p.nodes.get("#now-playing-current").innerHTML;
  assert.match(html, /role-label">Track<[\s\S]*role-label">Artist<[\s\S]*role-artist[\s\S]*role-label">Album<[\s\S]*role-album/);
  assert.doesNotMatch(html, /quick-add/, "fork v76 hides the quick-add button");
});

function preloadPage(streams, storage = {}) {
  const p = livePage({storage});
  p.setFetch(async url => {
    if (url.startsWith("/api/stream/")) {
      streams.push(url);
      if (streams.fail) return {ok: false, status: 502, headers: {get: () => null}, blob: async () => ({})};
      return {ok: true, headers: {get: () => "10"}, blob: async () => ({size: 10})};
    }
    return {ok: true, json: async () => ({})};
  });
  return p;
}

test('fork v50: the next two queued tracks are pre-loaded one at a time and play from memory', async () => {
  const streams = []; const p = preloadPage(streams, {"tagcast-preload": "on"}); await settle();
  p.run('playTracks(state.details.get("1")); player.queue.push(...player.queue.map(t => ({...t, id: t.id + 1000})), ...player.queue.map(t => ({...t, id: t.id + 2000}))); markPlaying()'); await settle(); await settle(); await settle();
  const queue = p.json("player.queue.map(t => t.id)");
  assert.equal(streams.filter(u => u.includes("/api/stream/")).length, 2);
  assert.ok(streams[0].includes(`/api/stream/${queue[1]}`) && streams[1].includes(`/api/stream/${queue[2]}`), streams.join());
  assert.equal(p.run("[...preload.items.values()].every(i => i.url.startsWith('blob:'))"), true);
  p.run("step(1)"); await settle(); await settle(); await settle();
  assert.ok(p.nodes.get("#audio").src.startsWith("blob:"), "second track plays from the pre-loaded copy");
  assert.equal(p.run("preload.items.size"), 2);   // the one after is now being kept
  assert.equal(streams.filter(u => u.includes(`/api/stream/${queue[3]}`)).length, 1);
});

test('fork v50: pre-load can be turned off, and failures fall back to normal streaming', async () => {
  const off = []; const q = preloadPage(off, {"tagcast-preload": "off"}); await settle();
  q.run('playTracks(state.details.get("1"))'); await settle(); await settle();
  assert.equal(off.length, 0);
  const streams = []; streams.fail = true;
  const p = preloadPage(streams, {"tagcast-preload": "on"}); await settle();
  p.run('playTracks(state.details.get("1")); player.queue.push(...player.queue.map(t => ({...t, id: t.id + 1000})), ...player.queue.map(t => ({...t, id: t.id + 2000}))); markPlaying()'); await settle(); await settle(); await settle();
  assert.equal(streams.length, 2, "each failed track is tried once, not in a loop");
  p.run("step(1)"); await settle();
  assert.match(p.nodes.get("#audio").src, /^\/api\/stream\//);
});

test('fork v51: smart shuffle keeps the same artist apart and loses no track', async () => {
  const p = livePage({storage: {}}); await settle();
  const tracks = [..."AAAABBBBCCCCDDDD"].map((artist, i) => ({id: i, artist}));
  for (let round = 0; round < 30; round++) {
    const out = p.json(`smartShuffle(${JSON.stringify(tracks)})`);
    assert.deepEqual(out.map(t => t.id).sort((a, b) => a - b), tracks.map(t => t.id));
    assert.equal(out.filter((t, i) => i && t.artist === out[i - 1].artist).length, 0, out.map(t => t.artist).join(""));
  }
  assert.equal(p.json("smartShuffle([{id: 1, artist: 'X'}, {id: 2, artist: 'X'}]).length"), 2);   // cannot be separated, still returned
});

test('fork v51: queue rows move by drag or Alt+arrow, the playing track keeps playing', async () => {
  const p = livePage({storage: {}}); await settle();
  p.run('playTracks(state.details.get("1")); setNowPlaying(true)');
  const ids = () => p.json("player.queue.map(t => t.id)");
  const before = ids(), audioSrc = p.nodes.get("#audio").src;
  assert.equal(p.run("moveQueueEntry(2, 0)"), true);
  assert.deepEqual(ids(), [before[2], before[0], before[1], ...before.slice(3)]);
  assert.equal(p.json("player.queue[player.index].id"), before[0], "the first track is still the one playing");
  assert.equal(p.nodes.get("#audio").src, audioSrc, "no restart");
  const playing = p.run("player.queue[player.index].id");
  p.run("moveQueueEntry(0, 3)");
  assert.equal(p.run("player.queue[player.index].id"), playing);
  assert.equal(p.run("moveQueueEntry(1, 1)"), false);
  assert.equal(p.run("moveQueueEntry(0, 99)"), false);
  // drag and drop path
  const rows = p.run("$('#now-playing-list').innerHTML");
  assert.match(rows, /data-queue-row="0" draggable="true"/);
  const first = ids();
  const rowAt = n => ({closest: s => String(s).includes("data-queue-row") ? {dataset: {queueRow: String(n)}} : null,
    classList: {add() {}, remove() {}, toggle() {}, contains: () => false}, matches: () => false, dataset: {}});
  await p.emitDocument("dragstart", {target: rowAt(0)});
  await p.emitDocument("drop", {target: rowAt(2), preventDefault() {}});
  assert.deepEqual(ids(), [first[1], first[2], first[0], ...first.slice(3)]);
});

test('fork v51: Clear queue can be undone once, and not over something new', async () => {
  const p = livePage({storage: {}}); await settle();
  p.run('playTracks(state.details.get("1")); setNowPlaying(true)');
  const before = p.json("player.queue.map(t => t.id)"), index = p.run("player.index");
  p.run("clearQueue()");
  assert.equal(p.run("player.queue.length"), 0);
  assert.match(p.nodes.get("#toast").innerHTML, /Cleared the play queue \(\d+ tracks\)[\s\S]*data-queue-undo/);
  await p.click({"[data-queue-undo]": {}});
  assert.deepEqual(p.json("player.queue.map(t => t.id)"), before);
  assert.equal(p.run("player.index"), index);
  assert.equal(p.run("audio.paused"), true);
  await p.click({"[data-queue-undo]": {}});   // second press does nothing
  assert.deepEqual(p.json("player.queue.map(t => t.id)"), before);
  p.run("clearQueue(); playTracks(state.details.get('1'))");
  const fresh = p.json("player.queue.map(t => t.id)");
  await p.click({"[data-queue-undo]": {}});
  assert.deepEqual(p.json("player.queue.map(t => t.id)"), fresh);
});

test('fork v51: quick add skips songs already in the playlist and says so', async () => {
  const probe = livePage({storage: {}}); await settle();
  const album = probe.run("state.albums[0].id"), tracks = probe.json("state.details.get(state.albums[0].id).tracks.map(t => t.id)");
  const {p, calls} = quickAddPage({"tagcast-quick-playlist": JSON.stringify({id: "77", name: "Road trip"})}, [Number(tracks[0])]); await settle();
  await p.run(`quickAdd(${JSON.stringify(album)}, ${JSON.stringify(String(tracks[0]))}, false)`);
  for (let i = 0; i < 6; i++) await settle();
  assert.equal(calls.filter(c => c.url === "/api/playlist").length, 0, "nothing sent when it is all duplicates");
  assert.match(toastText(p), /already in “Road trip”/);
  await p.run(`quickAdd(${JSON.stringify(album)}, "", false)`);
  for (let i = 0; i < 8; i++) await settle();
  const write = calls.find(c => c.url === "/api/playlist");
  assert.ok(write, "album add sent");
  assert.ok(!write.body.tracks.includes(Number(tracks[0])) && write.body.tracks.length === tracks.length - 1);
  assert.match(toastText(p), /1 already there, skipped/);
});

test('fork v51: the chooser lists recent playlists first, and the selection bar adds every selected album', async () => {
  const storage = {"tagcast-recent-playlists": JSON.stringify([{id: "9", name: "Gym"}, {id: "77", name: "Road trip"}])};
  const {p, calls} = quickAddPage(storage); await settle();
  p.run("quickAddButton");
  const album = p.run("state.albums[0].id");
  p.run(`pickQuickPlaylist({allowNew: true})`); await settle(); await settle();
  const html = p.nodes.get("#quick-playlist-list").innerHTML;
  assert.match(html, /Recent[\s\S]*data-quick-choose="9"[\s\S]*data-quick-choose="77"[\s\S]*All playlists/);
  p.run("finishPicker(quickPlaylist.picker, null)");
  p.run("rememberQuickPlaylist({id: '77', name: 'Road trip'})");
  assert.equal(JSON.parse(storage["tagcast-recent-playlists"])[0].id, "77");
  p.run(`for (const id of shelfIds(${JSON.stringify(album)})) state.selected.add(id); render()`);
  assert.equal(p.run("$('#quick-add-selection').disabled"), false);
  await p.click({"#quick-add-selection": {disabled: false}});
  for (let i = 0; i < 8; i++) await settle();
  const write = calls.find(c => c.url === "/api/playlist");
  assert.ok(write && write.body.tracks.length === p.run("state.details.get(state.albums[0].id).tracks.length"));
});

test('fork v52: Play / Shuffle results use the search and filter, not just the current page', async () => {
  const p = livePage({storage: {}}); await settle();
  const all = p.json("resultsAlbums().map(a => a.id)");
  assert.ok(all.length > 2);
  assert.equal(p.run("$('#results-play').disabled"), false);
  p.run("playResults(false)"); for (let i = 0; i < 6; i++) await settle();
  const expected = p.json("resultsAlbums().flatMap(a => state.details.get(a.id).tracks.map(t => String(t.id)))");
  assert.deepEqual(p.json("player.queue.map(t => String(t.id))"), expected);
  assert.equal(p.run("player.shuffle"), false);
  assert.match(toastText(p), /Playing \d+ songs from the current list/);
  p.run("playResults(true)"); for (let i = 0; i < 6; i++) await settle();
  assert.deepEqual(p.json("player.queue.map(t => String(t.id))").sort(), [...expected].sort());
  assert.equal(p.run("player.shuffle"), true);
  p.run("$('#search').value = 'zzzz-no-match'; render()");
  assert.equal(p.run("$('#results-play').disabled"), true);
});

test('fork v52: Add results to playlist sends every result track once through the quick playlist', async () => {
  const {p, calls} = quickAddPage({"tagcast-quick-playlist": JSON.stringify({id: "77", name: "Road trip"})}); await settle();
  const expected = p.json("resultsAlbums().flatMap(a => state.details.get(a.id).tracks.map(t => Number(t.id)))");
  await p.run("addResults(false)"); for (let i = 0; i < 10; i++) await settle();
  const writes = calls.filter(c => c.url === "/api/playlist");
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].body.tracks, expected);
});

test('fork v52: the play queue is remembered and resumed paused at the same track and position', async () => {
  const storage = {};
  const first = livePage({storage}); await settle();
  first.run('playTracks(state.details.get("1"), 3); audio.currentTime = 42; resumeSave()');
  first.flushTimers(800);
  const saved = JSON.parse(storage["tagcast-resume-queue"]);
  const ids = first.json("player.queue.map(t => String(t.id))"), index = first.run("player.index");
  assert.deepEqual(saved.queue.map(e => e.id), ids);
  assert.equal(saved.index, index); assert.equal(saved.position, 42);
  const second = livePage({storage}); await settle(); second.run("render()");
  assert.equal(second.run("$('#resume-queue').hidden"), false);
  assert.match(second.nodes.get("#toast").innerHTML, /data-resume-queue/);
  second.run("resumeQueue()"); for (let i = 0; i < 8; i++) await settle();
  assert.deepEqual(second.json("player.queue.map(t => String(t.id))"), ids);
  assert.equal(second.run("player.index"), index);
  assert.equal(second.run("audio.paused"), true);
  assert.equal(second.run("$('#resume-queue').hidden"), true);
});

test('fork v52: crossfade starts the next track under a fading-out copy of the ending one', async () => {
  const p = livePage({storage: {"tagcast-crossfade": "4"}}); await settle();
  const made = [];
  p.run("crossfade.makeAudio = () => globalThis.__fake = {volume: 1, playbackRate: 1, played: 0, play() { this.played++; return Promise.resolve(); }, pause() { this.paused = true; }, removeAttribute() { this.cleared = true; }, load() {}}");
  p.run('playTracks(state.details.get("1")); audio.volume = 1'); await settle();
  assert.equal(p.run("crossfade.seconds"), 4);
  const before = p.json("player.queue[player.index].id");
  p.run("Object.defineProperty(audio, 'duration', {value: 100, configurable: true}); audio.currentTime = 50; audio.paused = false; crossfadeTick()");
  assert.equal(p.run("player.index"), 0, "not near the end yet");
  p.run("audio.currentTime = 97; audio.paused = false; crossfadeTick()");
  assert.equal(p.run("player.index"), 1);
  assert.notEqual(p.json("player.queue[player.index].id"), before);
  assert.equal(p.run("globalThis.__fake.played"), 1);
  assert.equal(p.run("audio.volume"), 0);
  assert.ok(p.run("crossfade.active"));
  p.run("crossfadeTick()");   // no second fade while one runs
  assert.equal(p.run("player.index"), 1);
  p.run("finishCrossfade(crossfade.active)");
  assert.equal(p.run("audio.volume"), 1);
  assert.equal(p.run("globalThis.__fake.paused"), true);
  assert.equal(p.run("crossfade.active"), null);
});

test('fork v52: crossfade stays off for repeat-one, gapless, the last track and when set to Off', async () => {
  const p = livePage({storage: {"tagcast-crossfade": "4"}}); await settle();
  p.run('playTracks(state.details.get("1"))');
  assert.equal(p.run("crossfadeEligible()"), true);
  p.run("player.repeat = 'track'"); assert.equal(p.run("crossfadeEligible()"), false);
  p.run("player.repeat = 'none'; player.index = player.queue.length - 1"); assert.equal(p.run("crossfadeEligible()"), false);
  p.run("player.index = 0; crossfade.seconds = 0"); assert.equal(p.run("crossfadeEligible()"), false);
});

test('fork v52: smart playlists save the view, reopen it, and delete', async () => {
  const storage = {}; const p = livePage({storage}); await settle();
  p.run("$('#search').value = 'a'; $('#filter').value = 'year'; $('#sort').value = 'artist'; renderSavedLists()");
  p.run("$('#saved-lists-name').value = 'No year'; saveCurrentList()");
  const saved = JSON.parse(storage["tagcast-saved-lists"]);
  assert.deepEqual(saved.map(l => [l.name, l.search, l.filter, l.sort]), [["No year", "a", "year", "artist"]]);
  p.run("$('#search').value = ''; $('#filter').value = 'all'; render()");
  p.run("applySavedList(readSavedLists()[0])");
  assert.equal(p.run("$('#search').value"), "a"); assert.equal(p.run("$('#filter').value"), "year");
  assert.match(p.run("$('#saved-lists-list').innerHTML") + p.run("renderSavedLists(), $('#saved-lists-list').innerHTML"), /No year/);
  const del = {dataset: {savedDelete: "0"}};
  await p.nodes.get("#saved-lists-dialog").emit("click", {target: {closest: s => s === "[data-saved-delete]" ? del : null}});
  assert.deepEqual(JSON.parse(storage["tagcast-saved-lists"]), []);
});

test('fork v53: a track row shows Queue, Next and Playlist… buttons and each works in one click', async () => {
  const p = livePage({storage: {}}); await settle();
  const album = p.run("state.albums[0].id"), track = p.json("state.details.get(state.albums[0].id).tracks[1]");
  const html = p.run(`queueButton(${JSON.stringify(album)}, state.details.get(state.albums[0].id).tracks[1])`);
  assert.match(html, /data-row-act="append"[\s\S]*data-row-act="next"[\s\S]*data-row-act="playlist"/);
  assert.doesNotMatch(html, /queue-menu-trigger/);
  const button = act => ({disabled: false, dataset: {rowAct: act, rowAlbum: String(album), rowTrack: String(track.id)}});
  await p.click({"[data-row-act]": button("append")}); await settle(); await settle();
  assert.deepEqual(p.json("player.queue.map(t => String(t.id))"), [String(track.id)]);
  p.run(`playTracks(state.details.get(${JSON.stringify(String(album))}), ${JSON.stringify(String(p.json("state.details.get(state.albums[0].id).tracks[0].id")))})`);
  await p.click({"[data-row-act]": button("next")}); await settle(); await settle();
  assert.equal(String(p.json("player.queue[player.index + 1].id")), String(track.id));
  assert.equal(p.json("player.queue[player.index + 1].upNext"), true);
});

test('fork v53: the heart also adds the song to the chosen playlist, once, without changing the ♫＋ target', async () => {
  const storage = {"tagcast-heart-playlist": JSON.stringify({id: "55", name: "Mix Favourite"}), "tagcast-quick-playlist": JSON.stringify({id: "77", name: "Road trip"})};
  const p = livePage({storage}); await settle();
  const calls = [];
  p.run(`const favTrack = state.details.get(state.albums[0].id).tracks[0]; favTrack.rating = 0; playTracks(state.details.get(state.albums[0].id), String(favTrack.id))`);
  const id = p.run("String(favTrack.id)");
  p.setFetch(async (url, options) => {
    const body = options?.body ? JSON.parse(options.body) : null; calls.push({url, body});
    if (url === "/api/favourite") return {ok: true, json: async () => ({job: "like-1", status: "sent", rating: 5})};
    if (url === "/api/jobs/like-1") return {ok: true, json: async () => ({state: "done", results: [{id, rating: 5, status: "saved"}]})};
    if (url.startsWith("/api/favourites?")) return {ok: true, json: async () => ({tracks: [], count: 1, total: 0, offset: 0})};
    if (url.startsWith("/api/playlists?id=")) return {ok: true, json: async () => ({id: "55", name: "Mix Favourite", kind: "playlist", before_token: "t55", tracks: [], total: 0})};
    if (url === "/api/playlist") return {ok: true, json: async () => ({id: "55", job: "pl-1"})};
    if (url.startsWith("/api/jobs/")) return {ok: true, json: async () => ({state: "done", results: [{id: "55", status: "saved"}]})};
    return {ok: true, json: async () => ({})};
  });
  const write = p.run("toggleFavourite(String(favTrack.id), 0, favTrack.title)");
  await settle(); p.flushTimers(2000); await write; for (let i = 0; i < 8; i++) await settle();
  const adds = calls.filter(c => c.url === "/api/playlist");
  assert.equal(adds.length, 1);
  assert.deepEqual([adds[0].body.action, adds[0].body.playlist, adds[0].body.tracks], ["append", "55", [Number(id)]]);
  assert.match(toastText(p), /Added 1 track to “Mix Favourite”/);
  assert.equal(JSON.parse(storage["tagcast-quick-playlist"]).id, "77", "The ♫＋ target is unchanged");
});

test('fork v53: with the heart playlist off, only the rating is written', async () => {
  const p = livePage({storage: {"tagcast-heart-playlist": "off"}}); await settle();
  const calls = [];
  p.run(`const favTrack = state.details.get(state.albums[0].id).tracks[0]; favTrack.rating = 0; playTracks(state.details.get(state.albums[0].id), String(favTrack.id))`);
  const id = p.run("String(favTrack.id)");
  p.setFetch(async (url, options) => {
    calls.push(url);
    if (url === "/api/favourite") return {ok: true, json: async () => ({job: "like-1", status: "sent", rating: 5})};
    if (url === "/api/jobs/like-1") return {ok: true, json: async () => ({state: "done", results: [{id, rating: 5, status: "saved"}]})};
    return {ok: true, json: async () => ({tracks: [], count: 1, total: 0, offset: 0})};
  });
  const write = p.run("toggleFavourite(String(favTrack.id), 0, favTrack.title)");
  await settle(); p.flushTimers(2000); await write; await settle();
  assert.ok(!calls.includes("/api/playlist"));
  assert.equal(p.run("favTrack.rating"), 5);
});

test("changing the album year sets every track year by itself", async () => {
  const p = page(); await settle();
  await p.run("openEditor([state.albums[0].id])");
  const input = {type: "number", value: "2000", disabled: false, dataset: {originalYear: "2000"},
    classList: {remove() {}, add() {}}, setCustomValidity() {}};
  p.nodes.get("#metadata-form").elements = {year: input, namedItem: name => name === "year" ? input : null};
  p.run('setFormField("year", "2026"); buildReview()');
  assert.equal(p.run('pending.changes.some(c => c.kind === "track" && c.fields.year && c.fields.year.after === 2026)'), true);
});

test("the Daily Digest loads its sections one after another and shows the rest as loading", async () => {
  const p = page(); await settle();
  const seen = [], reply = body => ({ok: true, json: async () => body});
  p.setFetch(async url => {
    seen.push(url);
    if (url.includes("part=list")) return reply({parts: ["new_releases", "chart:x"]});
    if (url.includes("part=new_releases")) return reply({part: "new_releases", section: {ok: true, results: [], unseen: 0, total: 0}});
    return reply({part: "chart:x", section: {ok: true, label: "X", first_scan: true, new_entries: []}});
  });
  p.run("digestView.data = null; digestView.loading = null; digestView.loadedAt = 0");
  const pending = p.run("digestLoad()");
  let done = false; pending.then(() => { done = true; });
  for (let i = 0; i < 20 && !done; i++) { await settle(); p.flushTimers(400); }
  await pending;
  assert.deepEqual(seen.map(u => u.replace(/.*part=/, "")), ["list", "new_releases", "chart%3Ax"]);
  assert.equal(p.run("Object.keys(digestView.data.charts).join()"), "x");
  assert.match(p.run("digestBodyHtml({new_releases: null, wishlist_found: null, charts: {}, recommendations: {}})"), /Loading…/);
});

test("a download made at another PC reads 'downloaded at <PC>, not uploaded yet'", async () => {
  const p = page(); await settle();
  const html = p.run(`downloadsYouHave([{where: "history", title: "Yellow", artist: "Coldplay", source: "galaxy", when: 1700000000, pc: "Office"}])`);
  assert.match(html, /at <b>Office<\/b>, not uploaded yet/);
});

test("downloads that need a genre from you show a count and a banner", async () => {
  const p = page(); await settle();
  p.run('downloadsView.info = {genre_waiting: 3}; downloadsView.tab = "galaxy"');
  const html = p.run("downloadsTabsHtml()");
  assert.match(html, /<b>3<\/b> downloaded songs need a genre/);
  assert.match(html, /Clean up <b class="dl-count">3<\/b>/);
});

test("a genre lists each album artist once with its albums and songs", async () => {
  const p = page(); await settle();
  const rows = p.json(`browseArtistRows([
    {artist: "Afterjourney", track_count: 7, name: "A"}, {artist: "Afterjourney", track_count: 6, name: "B"}, {artist: "Other", track_count: 2, name: "C"}])`);
  assert.deepEqual(rows.map(r => [r.name, r.albums, r.tracks]), [["Afterjourney", 2, 13], ["Other", 1, 2]]);
  assert.match(p.run(`browseArtistCard({name: "Afterjourney", albums: 2, tracks: 13, image: ""})`), /2 albums[\s\S]*13 songs/);
});

test("fork v110: a failed single sits in the Failed list with the wishlist's copy and search buttons", async () => {
  const p = page(); await settle();
  p.run('downloadsView.queue = [{id: "1", state: "failed", title: "暫時", artist: "MC仁", album: "自行判斷", kind: "song", source: "galaxy", payload: {}}]');
  const html = p.run("downloadsQueueBoxHtml()");
  assert.match(html, /<h3>Failed <span class="muted">1<\/span><\/h3>/);
  assert.match(html, /data-dl-copy="MC仁 - 暫時 \(自行判斷\)"[^>]*>All/);
  assert.match(html, /data-dl-copy="自行判斷"[^>]*>Album/);
  assert.match(html, /⌕ Search/);
  assert.match(html, /data-dl-try-youtube="1"/);
  assert.match(html, /<span class="dl-type">Song<\/span>/);
});

test("fork v110: a failed album is labelled Album, EP or Single by its song count", async () => {
  const p = page(); await settle();
  p.run('downloadsView.queue = [{id: "2", state: "failed", title: "Rise Of Babel", artist: "派克特 PACT", album: "Rise Of Babel", kind: "album", tracks: 12, source: "galaxy", payload: {}},' +
        '{id: "3", state: "failed", title: "Cali Soul", artist: "Abstract Rude", kind: "album", tracks: 1, source: "galaxy", payload: {}},' +
        '{id: "4", state: "failed", title: "Some EP", artist: "X", kind: "album", release: "ep", source: "galaxy", payload: {}}]');
  const html = p.run("downloadsQueueBoxHtml()");
  assert.match(html, /<span class="dl-type">Album<\/span> <b>Rise Of Babel<\/b>/);
  assert.match(html, /<span class="dl-type">Single<\/span> <b>Cali Soul<\/b>/);
  assert.match(html, /<span class="dl-type">EP<\/span> <b>Some EP<\/b>/);
});

test("fork v110: the waiting queue shows 50 compact cells and a Show next 50 button", async () => {
  const p = page(); await settle();
  p.run('downloadsView.queueShown = 0; downloadsView.queue = Array.from({length: 120}, (_, n) => ({id: "q" + n, state: "queued", source: "bandcamp", kind: "song", title: "Song " + n, artist: "A", album: "Alb", payload: {}}))');
  let html = p.run("downloadsQueueBoxHtml()");
  assert.equal((html.match(/class="dl-job dl-cell /g) || []).length, 50);
  assert.match(html, /Showing 50 of 120/);
  assert.match(html, /<div class="dl-cell-album">Alb<\/div>/);
  assert.match(html, /data-dl-queue-more>Show next 50/);
  p.run("downloadsView.queueShown = 100");
  html = p.run("downloadsQueueBoxHtml()");
  assert.equal((html.match(/class="dl-job dl-cell /g) || []).length, 100);
  assert.match(html, /data-dl-queue-fewer/);
});

test("fork v110: a held decision row names the kind and the album on both sides", async () => {
  const p = page(); await settle();
  p.run('downloadsView.held = [{id: "h1", status: "downloaded", source: "bandcamp", kind: "album", title: "As If The World Gave Up", artist: "Blue Sky Black Death", tracks: 12, you_have: [{where: "history", when: 1795000000, source: "bandcamp", pc: "PC1", title: "As If The World Gave Up", artist: "Blue Sky Black Death", songs: 12}]},' +
        '{id: "h2", status: "have", source: "youtube", kind: "song", title: "No Image", artist: "Blue Sky Black Death", album: "The Holocaust", you_have: [{where: "ibroadcast", title: "No Image", artist: "Blue Sky Black Death", album: "The Holocaust"}]}]');
  const html = p.run("downloadsDecideHtml()");
  assert.match(html, /<span class="dl-type">Album<\/span> <b>As If The World Gave Up<\/b>[^]*\(Album, 12 songs\)/);
  assert.match(html, /<span class="dl-type">Song<\/span> <b>No Image<\/b> · Blue Sky Black Death · <i>The Holocaust<\/i>/);
});

test("fork v110: wishes say Album, EP, Single or Song, and a partly owned release can keep only its missing songs", async () => {
  const p = page(); await settle();
  p.run('missingView.picked = new Set(); missingView.wishlist = {every_days: 3, found: [], progress: null, items: [' +
        '{id: "w1", kind: "album", release: "single", artist: "Abstract Rude", title: "Cali Soul", tries: 5, note: "x", next_try: 1, last_try: 1},' +
        '{id: "w2", kind: "album", release: "single", artist: "Blue Sky Black Death", title: "The Ocean / No Image", tries: 5, note: "x", next_try: 1, last_try: 1, partial: {total: 2, have: [{title: "No Image", album: "The Holocaust"}], missing: ["The Ocean"]}},' +
        '{id: "w3", kind: "album", artist: "Old", title: "Old wish", tries: 1, note: "x", next_try: 1, last_try: 1}]}');
  const html = p.run("wishlistHtml()");
  assert.match(html, /<span class="dl-badge new">Single<\/span>[^]*<b>Cali Soul<\/b>/);
  assert.match(html, /<span class="dl-badge new">Release<\/span>[^]*<b>Old wish<\/b>/);
  assert.match(html, /Have 1 of 2/);
  assert.match(html, /data-wishlist="split" data-wish-id="w2"[^>]*>Keep only the missing songs \(1\)/);
  assert.match(html, /<option value="ep"/);
  assert.match(html, /<option value="single"/);
});

test("fork v110: the Missing search box shows library hits with a one-click remove for the matching wish", async () => {
  const p = page(); await settle();
  p.run('missingView.search = {q: "no image", busy: false, data: {songs: [{title: "No Image", artist: "BSBD", album: "The Holocaust", wishes: [{id: "w9", release: "single"}]}], albums: [], history: [], files: [], wished: [{id: "w9", kind: "album", release: "single", title: "The Ocean / No Image", artist: "BSBD", owned: false}], counts: {songs: 1}}}');
  const html = p.run("missingSearchHtml()");
  assert.match(html, /On your wishlist/);
  assert.match(html, /data-missing-search-remove="w9"/);
  assert.match(html, /Songs in your library/);
  const page2 = p.run("missingHtml()");
  assert.match(page2, /id="missing-search"/);
});

test("an artist created in a credit is offered in the artist list right after saving", async () => {
  const p = page(); await settle();
  p.run('state.artistNames = ["Edison Chen"]; rememberArtistNames([{fields: {credits: {after: [{name: "Mc仁", type: "artist"}, {name: "edison chen"}]}}}])');
  assert.deepEqual(p.json("state.artistNames"), ["Edison Chen", "Mc仁"]);
});

test("every Downloads table and list can be folded, and Finding sources starts closed", async () => {
  const p = page(); await settle();
  const html = p.run(`downloadsCollapsify('<h3>History <span>9</span></h3><table class="dl-table"><thead><tr><th>A</th></tr></thead><tbody><tr><td>1</td></tr><tr><td>2</td></tr></tbody></table><div><h3>Finding sources · done</h3><ul class="dl-list"><li>x</li></ul></div><ul class="menu"><li>no</li></ul>', "Queue")`);
  assert.match(html, /<details class="dl-fold" data-dl-fold="History" open>[\s\S]*<table[\s\S]*<\/table><\/details>/);
  assert.match(html, /summary data-dl-fold-toggle="History">History <span class="muted">2<\/span>/);
  assert.match(html, /data-dl-fold="Finding sources" >/);
  assert.doesNotMatch(html, /data-dl-fold="[^"]*" [^>]*><ul class="menu"/);
  assert.equal((html.match(/<details/g) || []).length, 2);
});

test("the YouTube tab lists songs per line and the settings can switch it off", async () => {
  const p = page(); await settle();
  p.run('youtubeView.status = {enabled: true, installed: false, version: ""}');
  const html = p.run("youtubeHtml()");
  assert.match(html, /Artist - Title/);
  assert.match(html, /yt-dlp is not installed yet/);
  assert.match(p.run("youtubeSettingsHtml()"), /checked> Try YouTube first/);
  assert.equal(p.run('downloadsTabs[0][0]'), "youtube");
  assert.equal(p.run('downloadsSourceLabels.youtube'), "YouTube");
});

test("the More sources tab searches, marks what you have and queues with one click", async () => {
  const p = page(); await settle();
  assert.ok(p.run('downloadsTabs.some(t => t[0] === "more")'));
  assert.ok(p.run('chartsTabs.some(t => t[0] === "soundcloud_hiphop")'));
  p.run(`moreView.results = [{title: "A", artist: "X", site: "SoundCloud", status: "new", url: "https://soundcloud.com/x/a"},
    {title: "B", artist: "X", site: "SoundCloud", status: "have", url: "https://soundcloud.com/x/b"}]; moreView.queued = new Set([0])`);
  const html = p.run("moreHtml()");
  assert.match(html, /Search SoundCloud/);
  assert.match(html, /Queued<\/span>[\s\S]*<b>A<\/b>/);
  assert.match(html, /Have it<\/span>/);
  assert.match(html, /Download all new \(0\)/);
  assert.match(html, /Paste links/);
});

test("the YouTube tab searches an artist's albums and singles, folds them and shares the link box", async () => {
  const p = page(); await settle();
  p.run(`youtubeView.status = {enabled: true, installed: true, version: "1"}; youtubeView.releases = {artist: "X", where: "youtube", fell_back: true,
    albums: [{title: "LP", status: "have", tracks: [{id: "a", title: "S1"}, {id: "b", title: "S2"}, {id: "c", title: "S3"}, {id: "d", title: "S4"}]}],
    singles: [{title: "Hit", status: "new", tracks: [{id: "e", title: "Hit"}]}]}`);
  const html = p.run("youtubeHtml()");
  assert.match(html, /data-youtube-where="music"/);
  assert.match(html, /YouTube Music found nothing/);
  assert.match(html, /Download all albums \(0 new\)/);
  assert.match(html, /Download all singles \(1 new\)/);
  assert.match(html, /Have it<\/span> <b>LP<\/b>/);
  assert.match(html, /Paste links[\s\S]*YouTube, Spotify, SoundCloud or Audiomack/);
  assert.doesNotMatch(p.run("downloadsCollapsify(youtubeArtistHtml(), 'x')"), /data-dl-fold=/);
});

test("split albums are found by title and merged into one album artist", async () => {
  const p = page(); await settle();
  p.run(`state.albums = [
    ...["Words", "Problemz", "Common", "Kweli"].map((artist, i) => ({id: String(10 + i), name: i ? "Lyricist Lounge Vol 1" : "Lyricist Lounge Vol. 1", artist, artist_id: 20 + i, year: i < 2 ? 1998 : 0, disc: 1, track_count: 1, artwork: "art", upload_dates: ["2026-10-01"]})),
    {id: "30", name: "Greatest Hits", artist: "A", artist_id: 1, year: 0, disc: 1, track_count: 12, artwork: "", upload_dates: []},
    {id: "31", name: "Greatest Hits", artist: "B", artist_id: 2, year: 0, disc: 1, track_count: 1, artwork: "", upload_dates: []},
    {id: "32", name: "Greatest Hits", artist: "C", artist_id: 3, year: 0, disc: 1, track_count: 1, artwork: "", upload_dates: []},
    {id: "40", name: "Solo", artist: "Z", artist_id: 9, year: 0, disc: 1, track_count: 10, artwork: "", upload_dates: []}]`);
  const groups = p.json("splitGroups().map(g => [g.name, g.parts.length, g.suggested, g.confident, g.year])");
  assert.deepEqual(groups, [["Lyricist Lounge Vol. 1", 4, "Various Artists", true, 1998], ["Greatest Hits", 3, "A", false, 0]]);
  assert.equal(p.run('FILTERS.split[1](state.albums[0])'), true);
  assert.equal(p.run('FILTERS.split[1](state.albums[7])'), false);
  p.run('$("#filter").value = "split"; state.artist = null; renderSplitAlbums()');
  const html = p.run('$("#split-albums").innerHTML');
  assert.match(html, /2 split albums/);
  assert.match(html, /Merge all \(1\)/);
  assert.match(html, /<option selected="">Various Artists<\/option>|<option selected>Various Artists<\/option>/);
  p.run(`state.details = new Map(state.albums.slice(0, 4).map(a => [a.id, {...a, credits: a.id === "11" ? [{artist_id: 5, name: "X", type: "artist", phrase: null}] : []}]))`);
  const changes = JSON.parse(await p.run('splitChanges(splitGroups()[0], "Various Artists").then(c => JSON.stringify(c))'));
  assert.equal(changes.length, 4);
  assert.deepEqual(changes[0].fields.artist_id, {before: 20, after: 0, before_name: "Words", after_name: "Various Artists"});
  assert.deepEqual(changes[1].fields.credits.after, []);
  assert.deepEqual(changes[2].fields.year, {before: 0, after: 1998});
});

test("queue rows show the real site, the query or link, and remove all from a link", async () => {
  const p = page(); await settle();
  p.run(`downloadsView.queue = [
    {id: "a", state: "queued", source: "more", title: "Hometown", artist: "French 79", link: "https://www.youtube.com/watch?v=BXa5&list=RDBXa5", payload: {site: "YouTube", source: "more"}},
    {id: "b", state: "queued", source: "more", title: "Juno Love", artist: "Nico", link: "https://www.youtube.com/watch?v=BXa5&list=RDBXa5", payload: {site: "YouTube", source: "more"}},
    {id: "c", state: "queued", source: "youtube", title: "Yellow", artist: "Coldplay", query: "Coldplay Yellow", payload: {source: "youtube"}}]`);
  const html = p.run("downloadsQueueBoxHtml()");
  assert.match(html, /<span class="dl-cell-src">YouTube<\/span>/);
  assert.match(html, /<span title="https:\/\/www\.youtube\.com\/watch\?v=BXa5&amp;list=RDBXa5">from: youtube\.com\/watch/);
  assert.match(html, /query: Coldplay Yellow/);
  assert.match(html, /data-dl-cancel-link="[^"]+"[^>]*>✕ all \(2\)/);
  assert.doesNotMatch(html, /SoundCloud\/Audiomack ·/);
});

test("a YouTube link with a list waits for This song or Whole album", async () => {
  const p = page(); await settle();
  p.run(`moreView.linkResults = [{line: "https://www.youtube.com/watch?v=x&list=OLAK5uy_1", choose: true, kind: "album", count: 12, has_song: true, title: "Airport 2"},
    {line: "https://www.youtube.com/playlist?list=PL1", choose: true, kind: "playlist", count: 3, has_song: false, title: "Mine"}]`);
  const html = p.run("moreLinksHtml()");
  assert.match(html, /<b>Airport 2<\/b>[\s\S]*data-more-pick="song" data-index="0">⬇ This song[\s\S]*⬇ Whole album \(12 songs\)/);
  assert.match(html, /<b>Mine<\/b><div class="muted">[^<]*<\/div><\/div>\s*<span class="dl-row-actions">\s*<button type="button" class="button primary" data-more-pick="list" data-index="1">⬇ Whole playlist \(3 songs\)/);
});

test("fork v105: a full-album video waits for This song or Split into tracks", async () => {
  const p = page(); await settle();
  p.run(`moreView.linkResults = [{line: "https://www.youtube.com/watch?v=x", choose: true, kind: "split", count: 9, has_song: true, title: "Jay - Greatest Hits"}]`);
  const html = p.run("moreLinksHtml()");
  assert.match(html, /<b>Jay - Greatest Hits<\/b>[\s\S]*data-more-pick="song" data-index="0">⬇ This song[\s\S]*data-more-pick="split" data-index="0">⬇ Split into 9 tracks/);
});

test("Labels tab lists a catalogue with one-click downloads", async () => {
  const p = page(); await settle();
  assert.ok(p.run('downloadsTabs.some(t => t[0] === "labels")'));
  p.run(`labelsView.data = {label: "Epitaph", where: "MusicBrainz", url: "https://musicbrainz.org/label/L1", others: [{id: "L0", name: "Epitaph Europe", note: "DE"}],
    rows: [{id: "g1", title: "The Mouse and the Mask", artist: "Danger Doom", year: "2005", type: "album", status: "new"},
           {id: "g2", title: "Owned", artist: "X", year: "2001", type: "ep", status: "have"}]}`);
  const html = p.run("labelsHtml()");
  assert.match(html, /Download all missing \(1\)/);
  assert.match(html, /data-labels-get="g1"/);
  assert.doesNotMatch(html, /data-labels-get="g2"/);
  assert.match(html, /Not this label\?[\s\S]*Epitaph Europe \(DE\)/);
});

test("Recommended hides artists you have and offers Discography; Digest releases download", async () => {
  const p = page(); await settle();
  p.run(`recommendationsView.data.deezer = {rows: [{rank: 1, artist: "New Guy", title: "Hit", status: "new", owned_albums: 0}, {rank: 2, artist: "Old Guy", title: "Song", status: "new", owned_albums: 3}]}`);
  let html = p.run("recommendationsBodyHtml()");
  assert.match(html, /Only artists I don't have \(1 hidden\)/);
  assert.match(html, /data-recommendations-discography="New Guy"/);
  assert.doesNotMatch(html, /Old Guy/);
  p.run("recommendationsView.onlyNew = false");
  assert.match(p.run("recommendationsBodyHtml()"), /3 albums in library/);
  html = p.run(`digestNewReleasesHtml({total: 2, results: [{id: "a", artist: "X", title: "New LP", status: "missing"}, {id: "b", artist: "Y", title: "Got", status: "have"}]})`);
  assert.match(html, /Download all new \(1\)/);
  assert.match(html, /data-digest-get="a"/);
  assert.doesNotMatch(html, /data-digest-get="b"/);
});

test("Bandcamp best-sellers is a chart tab and From a page has best-of lists", async () => {
  const p = page(); await settle();
  assert.ok(p.run('chartsTabs.some(t => t[0] === "bandcamp_hiphop")'));
  assert.match(p.run('chartsRowHtml({rank: 1, title: "LP", artist: "A", album: "LP", kind: "album", status: "new"})'), /<span class="pill">Album<\/span> LP · A <\/div>|<span class="pill">Album<\/span> LP · A/);
  assert.match(p.run("pagelistPresetsHtml()"), /Rolling Stone · Best hip-hop albums 2025/);
});

test("search tabs put the queue after the search, and failed songs offer Try YouTube", async () => {
  const p = page(); await settle();
  p.run('downloadsView.tab = "galaxy"; downloadsView.queue = [{id: "g1", state: "failed", kind: "song", source: "galaxy", title: "Afford the Best", artist: "Moka Only", payload: {source: "netease"}}]');
  assert.match(p.run("downloadsQueueBoxHtml()"), /data-dl-try-youtube="g1"/);
  assert.ok(p.run('DOWNLOADS_SEARCH_TABS.has("galaxy") && !DOWNLOADS_SEARCH_TABS.has("queue")'));
});

test("Galaxy album search lists matches and flags another artist; Spotify setup shows in More sources", async () => {
  const p = page(); await settle();
  p.run(`galaxyView.albumList = {query: "The Soulution Epidemic", source: "netease", albums: [
    {name: "The Soulution", artist: "Epidemic", tracks: 6, source: "netease", pic_id: "", different_artist: false},
    {name: "The Soulution", artist: "St Soul", tracks: 14, source: "netease", pic_id: "", different_artist: true}]}`);
  const html = p.run("galaxyAlbumListHtml()");
  assert.match(html, /<b>The Soulution<\/b> <span class="muted">· Epidemic · 6 tracks/);
  assert.match(html, /St Soul · 14 tracks · netease<\/span>\s*<span class="pill missing">Different artist<\/span>/);
  assert.match(html, /data-galaxy-album-get="0"/);
  p.run('spotifyView.status = {installed: false, installing: false, error: "", own_key: false}');
  assert.match(p.run("spotifyHtml()"), /Install spotDL \(one time\)/);
  assert.match(p.run("moreLinksHtml()"), /YouTube, Spotify, SoundCloud or Audiomack/);
});

test("v99: Spotify can be searched by name instead of pasting a link", async () => {
  const p = page(); await settle();
  p.run('spotifyView.status = {installed: true, installing: false, error: "", own_key: false}');
  assert.match(p.run("spotifyHtml()"), /id="spotify-search"/);
  p.run('$("#spotify-search").value = "Coldplay Yellow"');
  p.setFetch(url => url === "/api/spotify/search" ? {ok: true, json: async () => ({note: "1 queued with Spotify's tags", queued: 1})}
    : {ok: true, json: async () => ({queue: []})});
  await p.emitDocument("submit", {target: {closest: s => s === '[data-spotify="search-form"]' ? {} : null}, preventDefault() {}});
  assert.equal(p.run("spotifyView.searchNote"), "1 queued with Spotify's tags");
  assert.equal(p.run("spotifyView.searchQuery"), "");
});

test("v100: the Google Drive backup card shows status and can save a path and run now", async () => {
  const p = page(); await settle();
  p.run('backupView.data = {path: "", last: 0, last_ok: null, last_error: "", last_bytes: 0, running: false}');
  assert.match(p.run("backupCardHtml()"), /Set a folder below first\./);

  p.run('$("#backup-path").value = "G:\\\\My Drive\\\\Tagcast Backups"');
  p.setFetch(url => url === "/api/backup/settings"
    ? {ok: true, json: async () => ({path: "G:\\My Drive\\Tagcast Backups", last: 0, last_ok: null, last_error: "", last_bytes: 0, running: false})}
    : {ok: true, json: async () => ({})});
  await p.click({"[data-backup]": {dataset: {backup: "save"}}});
  assert.equal(p.run("backupView.data.path"), "G:\\My Drive\\Tagcast Backups");
  assert.doesNotMatch(p.run("backupCardHtml()"), /Set a folder below first\./);

  p.setFetch(url => url === "/api/backup/run"
    ? {ok: true, json: async () => ({path: "G:\\My Drive\\Tagcast Backups", last: 0, last_ok: null, last_error: "", last_bytes: 0, running: true})}
    : {ok: true, json: async () => ({path: "G:\\My Drive\\Tagcast Backups", last: 1700000000, last_ok: true, last_error: "", last_bytes: 1048576, running: false})});
  await p.click({"[data-backup]": {dataset: {backup: "run"}}});
  assert.equal(p.run("backupView.data.running"), true);
  assert.match(p.run("backupCardHtml()"), /Backing up…/);
  // the click fired backupPoll() without awaiting it; drive its fake timer to let it pick up the finished state
  p.flushTimers(1500);
  await settle(); await settle(); await settle();
  assert.equal(p.run("backupView.data.running"), false);
  assert.match(p.run("backupCardHtml()"), /1\.0 MB/);
});

// v69: upstream Tagcast 1.3.0 Now playing lyrics tests (fork defaults: native-first, open).
// Display-only Now playing lyrics exercise the actual page scripts below.
async function playbackLyricsPage(mode = "native") {
  const storage = {"tagcast-now-playing-lyrics": mode, "tagcast-now-playing-lyrics-open": "false"};
  const p = page({storage}); await settle();
  p.run('state.mode="live";state.connection.playback_session="lyrics-session";playTracks(state.details.get("1"));');
  return {p, storage};
}
function openDisplayLyrics(p) {
  p.run('visualPlayer.open=true;playbackLyricsView.open=true;renderVisualPlayer()');
}
const displayLyricsFixture = {status:"ready",source:"unison",timed:true,lines:[
  {start:1,end:3,text:"<script>Synthetic first line</script>"},
  {start:3,end:8,text:"Second test line"}]};
const emptyNativeLyrics = {status:"not_cached",source:"ibroadcast",text:"",native_text:"",can_lookup:false};

test('cover atmosphere is optional, profile-local and clears when artwork is unavailable or player closes',async()=>{
  const {p,storage}=await playbackLyricsPage();
  const art=p.nodes.get('#visual-player-art');
  art.complete=true;art.naturalWidth=300;art.hidden=false;art.src='https://artwork.example/cover.jpg';
  p.run('visualPlayer.open=true;renderLyricsCoverBackground()');
  assert.equal(p.nodes.get('#visual-player').classList.contains('cover-atmosphere'),false);
  await p.change({id:'playback-lyrics-cover-background',checked:true,matches:()=>false,closest:()=>null});
  assert.equal(storage['tagcast-now-playing-cover-background'],'true');
  assert.equal(p.nodes.get('#visual-player').classList.contains('cover-atmosphere'),true);
  assert.match(p.nodes.get('#visual-player').style['--lyrics-cover-image'],/cover.jpg/);
  art.hidden=true;p.run('renderLyricsCoverBackground()');
  assert.equal(p.nodes.get('#visual-player').style['--lyrics-cover-image'],undefined);
  p.run('hideVisualPlayer()');
  assert.equal(p.nodes.get('#visual-player').classList.contains('cover-atmosphere'),false);
});

test('display lyrics default to native and do not fetch while the large lyrics view is closed', async()=>{
  const {p,storage}=await playbackLyricsPage();
  p.setFetch(()=>({ok:true,json:async()=>({...emptyNativeLyrics,text:'Cached public LRCLIB text'})}));
  p.run('visualPlayer.open=true;renderVisualPlayer()');await settle();
  assert.equal(p.requests.filter(r=>r.url.startsWith('/api/lyrics?')).length,0);
  openDisplayLyrics(p);await settle();
  assert.equal(p.requests.filter(r=>r.url==='/api/lyrics/display').length,0);
  assert.equal(p.nodes.get('#visual-lyrics-lines').innerHTML,'');
  assert.match(p.nodes.get('#visual-lyrics-message').textContent,/No lyrics stored in iBroadcast/);
  assert.equal(storage['tagcast-now-playing-lyrics'],'native');
});

test('native-first display reuses native text and never calls Unison or writes',async()=>{
  const {p}=await playbackLyricsPage('native-first');
  p.setFetch(()=>({ok:true,json:async()=>({...emptyNativeLyrics,native_text:'Saved <verse>\n\nNext line'})}));
  const before=p.run('JSON.stringify({queue:player.queue,index:player.index,src:audio.src})');
  openDisplayLyrics(p);await settle();p.run('renderVisualPlayer()');await settle();
  assert.match(p.nodes.get('#visual-lyrics-lines').innerHTML,/Saved &lt;verse&gt;/);
  assert.doesNotMatch(p.nodes.get('#visual-lyrics-lines').innerHTML,/♪/,'Untimed verse breaks stay blank');
  assert.equal(p.requests.filter(r=>r.url.startsWith('/api/lyrics?')).length,1);
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);
  assert.equal(p.run('JSON.stringify({queue:player.queue,index:player.index,src:audio.src})'),before);
});

test('native-first falls back to attributed Unison text without changing native data or drafts',async()=>{
  const {p}=await playbackLyricsPage('native-first');
  p.setFetch(url=>({ok:true,json:async()=>url==='/api/lyrics/display'?displayLyricsFixture:emptyNativeLyrics}));
  openDisplayLyrics(p);await settle();
  const calls=p.requests.filter(r=>r.url.startsWith('/api/lyrics?')||r.url==='/api/lyrics/display');
  assert.equal(calls.length,2);assert.ok(calls[0].url.startsWith('/api/lyrics?'));
  assert.equal(calls[1].options.headers['X-Tagcast'],'1');
  assert.equal(JSON.parse(calls[1].options.body).enabled,true);
  assert.match(p.nodes.get('#visual-lyrics-lines').innerHTML,/&lt;script&gt;/);
  assert.doesNotMatch(p.nodes.get('#visual-lyrics-lines').innerHTML,/<script>/);
  assert.match(p.nodes.get('#visual-lyrics-source').innerHTML,/Lyrics from Unison/);
  assert.equal(p.run('lyricsEntry(lyricsSelection(player.queue[player.index])).data.native_text'),'');
  assert.equal(p.requests.filter(r=>/\/lyrics\/(review|save)/.test(r.url)).length,0);
  await p.nodes.get('#visual-player-lyrics-toggle').emit('click');
  await p.nodes.get('#visual-player-lyrics-toggle').emit('click');await settle();
  assert.equal(p.requests.filter(r=>r.url==='/api/lyrics/display').length,1,'Reopening reuses the bounded RAM cache');
});

test('Unison-first falls back on missing text or network failure without overwriting saved native lyrics',async()=>{
  for(const failed of [false,true]) {
    const {p}=await playbackLyricsPage('unison-first');
    p.setFetch(url=>({ok:!(failed&&url==='/api/lyrics/display'),json:async()=>url==='/api/lyrics/display'
      ? {status:'missing',lines:[],error:'Unavailable'} : {...emptyNativeLyrics,native_text:'Native fallback'}}));
    openDisplayLyrics(p);await settle();
    const calls=p.requests.filter(r=>r.url.startsWith('/api/lyrics?')||r.url==='/api/lyrics/display');
    assert.equal(calls[0].url,'/api/lyrics/display');assert.equal(calls.length,2);
    assert.match(p.nodes.get('#visual-lyrics-lines').innerHTML,/Native fallback/);
    assert.equal(p.nodes.get('#visual-lyrics-retry').hidden,!failed);
    assert.equal(p.requests.filter(r=>r.url==='/api/lyrics/save').length,0);
  }
});

test('changing source aborts an outstanding Unison lookup and ignores its late response',async()=>{
  const {p,storage}=await playbackLyricsPage('unison-first');let release,signal;
  p.setFetch((url,options)=>url==='/api/lyrics/display'?new Promise(resolve=>{release=resolve;signal=options.signal;})
    :{ok:true,json:async()=>({...emptyNativeLyrics,native_text:'Native after change'})});
  openDisplayLyrics(p);await settle();
  p.run('setPlaybackLyricsMode("native")');await settle();assert.equal(signal.aborted,true);
  release({ok:true,json:async()=>displayLyricsFixture});await settle();
  assert.equal(storage['tagcast-now-playing-lyrics'],'native');
  assert.match(p.nodes.get('#visual-lyrics-lines').innerHTML,/Native after change/);
  assert.doesNotMatch(p.nodes.get('#visual-lyrics-source').innerHTML,/Unison/);
});

test('temporary provider unavailability is retryable and never cached as missing lyrics',async()=>{
  const {p}=await playbackLyricsPage('unison-first');let recovered=false;
  p.setFetch(url=>({ok:true,json:async()=>url==='/api/lyrics/display'
    ? recovered?displayLyricsFixture:{status:'unavailable',source:'unison',lines:[],message:'Temporarily unavailable'}
    :emptyNativeLyrics}));
  openDisplayLyrics(p);await settle();
  assert.equal(p.run('playbackLyricsView.cache.size'),0);
  assert.equal(p.nodes.get('#visual-lyrics-retry').hidden,false);
  recovered=true;await p.nodes.get('#visual-lyrics-retry').emit('click');await settle();
  assert.equal(p.requests.filter(r=>r.url==='/api/lyrics/display').length,2);
  assert.equal(p.run('playbackLyricsView.cache.size'),1);
  assert.match(p.nodes.get('#visual-lyrics-source').innerHTML,/Lyrics from Unison/);
});

test('three rapid track selections show the last lyrics without retrying obsolete requests',async()=>{
  const {p}=await playbackLyricsPage('unison-first');const pending=[];
  p.run('player.queue.push({...player.queue[0],id:"synthetic-third",title:"Third test track"})');
  p.setFetch((url,options)=>url==='/api/lyrics/display'?new Promise(resolve=>pending.push({resolve,signal:options.signal}))
    :{ok:true,json:async()=>emptyNativeLyrics});
  openDisplayLyrics(p);await settle();
  p.run('player.index=1;renderVisualPlayer()');await settle();
  p.run('player.index=2;renderVisualPlayer()');await settle();
  assert.equal(pending.length,3);assert.ok(pending.slice(0,2).every(item=>item.signal.aborted));
  pending[2].resolve({ok:true,json:async()=>displayLyricsFixture});await settle();
  for(const item of pending.slice(0,2)) item.resolve({ok:true,json:async()=>({status:'unavailable',lines:[]})});
  await settle();
  assert.match(p.nodes.get('#visual-lyrics-source').innerHTML,/Lyrics from Unison/);
  assert.equal(p.nodes.get('#visual-lyrics-retry').hidden,true);
  assert.equal(p.requests.filter(r=>r.url==='/api/lyrics/display').length,3);
});

test('track changes and closing the player discard pending display lyrics',async()=>{
  const {p}=await playbackLyricsPage('unison-first');const releases=[];
  p.setFetch(()=>new Promise(resolve=>releases.push(resolve)));
  openDisplayLyrics(p);await settle();
  p.run('player.index=1;renderVisualPlayer()');await settle();
  assert.equal(releases.length,2);
  releases[0]({ok:true,json:async()=>displayLyricsFixture});await settle();
  assert.equal(p.nodes.get('#visual-lyrics-lines').innerHTML,'');
  p.run('hideVisualPlayer()');
  releases[1]({ok:true,json:async()=>displayLyricsFixture});await settle();
  assert.equal(p.nodes.get('#visual-lyrics-lines').innerHTML,'');
  assert.equal(p.run('playbackLyricsView.cache.size'),0);
});

test('line following uses current-track gapless time, handles seeking and yields to keyboard scrolling',async()=>{
  const {p}=await playbackLyricsPage('unison-first');
  p.setFetch(()=>({ok:true,json:async()=>displayLyricsFixture}));
  openDisplayLyrics(p);await settle();
  p.run('gaplessPosition=()=>2;audio.currentTime=999;syncPlaybackLyrics()');
  assert.equal(p.run('playbackLyricsView.active'),0);
  let stopped=false;
  await p.nodes.get('#visual-lyrics-lines').emit('keydown',{key:'ArrowDown',stopPropagation(){stopped=true;}});
  assert.equal(stopped,true);assert.equal(p.run('playbackLyricsView.following'),false);
  assert.equal(p.nodes.get('#visual-lyrics-follow').hidden,false);
  p.run('gaplessPosition=()=>4');await p.nodes.get('#audio').emit('seeked');await settle();
  assert.equal(p.run('playbackLyricsView.active'),1);
  await p.nodes.get('#visual-lyrics-follow').emit('click');
  assert.equal(p.run('playbackLyricsView.following'),true);
  p.run('gaplessPosition=()=>0;syncPlaybackLyrics()');assert.equal(p.run('playbackLyricsView.active'),-1);
  p.run('gaplessPosition=()=>9;syncPlaybackLyrics()');assert.equal(p.run('playbackLyricsView.active'),-1);
});

test('hidden documents suspend display lookups and session reset releases online text',async()=>{
  const {p}=await playbackLyricsPage('unison-first');
  p.setFetch(()=>({ok:true,json:async()=>displayLyricsFixture}));
  p.run('document.hidden=true');openDisplayLyrics(p);await settle();
  assert.equal(p.requests.filter(r=>r.url==='/api/lyrics/display').length,0);
  p.run('document.hidden=false');await p.emitDocument('visibilitychange');await settle();
  assert.equal(p.run('playbackLyricsView.cache.size'),1);
  p.run('resetTrackLyrics()');
  assert.equal(p.run('playbackLyricsView.cache.size'),0);
  assert.equal(p.nodes.get('#visual-lyrics-lines').innerHTML,'');
});

test('LRCLIB fallback is explicitly requested, attributed and remains display-only',async()=>{
  const {p}=await playbackLyricsPage('unison-first');
  p.setFetch(()=>({ok:true,json:async()=>({...displayLyricsFixture,source:'lrclib'})}));
  const before=p.run('JSON.stringify({queue:player.queue,index:player.index,src:audio.src})');
  openDisplayLyrics(p);await settle();
  const request=p.requests.find(r=>r.url==='/api/lyrics/display');
  assert.equal(JSON.parse(request.options.body).fallback_lrclib,true);
  assert.match(p.nodes.get('#visual-lyrics-source').innerHTML,/https:\/\/lrclib.net\//);
  assert.match(p.nodes.get('#visual-lyrics-source').innerHTML,/Not stored in iBroadcast/);
  assert.doesNotMatch(p.nodes.get('#visual-lyrics-source').innerHTML,/Unison/);
  assert.match(p.nodes.get('#visual-lyrics-lines').innerHTML,/&lt;script&gt;/);
  p.run('gaplessPosition=()=>4;syncPlaybackLyrics()');
  assert.equal(p.run('playbackLyricsView.active'),1);
  assert.equal(p.run('JSON.stringify({queue:player.queue,index:player.index,src:audio.src})'),before);
  assert.equal(p.requests.filter(r=>/\/lyrics\/(review|save)/.test(r.url)).length,0);
  assert.match(p.run('playbackLyricsSettings()'),/Unison → LRCLIB/);
});

test('disabling LRCLIB clears displayed fallback text and aborts late source replies',async()=>{
  const {p}=await playbackLyricsPage('unison-first');let release,signal;
  p.run('lookup.sources=[{name:"lrclib",enabled:true}]');
  p.setFetch((url,options)=>{
    if(url==='/api/lyrics/display'&&JSON.parse(options.body).fallback_lrclib)
      return new Promise(resolve=>{release=resolve;signal=options.signal;});
    return {ok:true,json:async()=>url==='/api/lyrics/display'?{status:'missing',source:'unison',lines:[]}:emptyNativeLyrics};
  });
  openDisplayLyrics(p);await settle();
  p.run('applyLookupSources([{name:"lrclib",enabled:false}])');await settle();
  assert.equal(signal.aborted,true);
  release({ok:true,json:async()=>({...displayLyricsFixture,source:'lrclib'})});await settle();
  const requests=p.requests.filter(r=>r.url==='/api/lyrics/display');
  assert.equal(JSON.parse(requests.at(-1).options.body).fallback_lrclib,false);
  assert.equal(p.nodes.get('#visual-lyrics-lines').innerHTML,'');
  assert.doesNotMatch(p.nodes.get('#visual-lyrics-source').innerHTML,/LRCLIB/);
});

test('LRCLIB plain lyrics stay untimed and instrumental results are clearly described',async()=>{
  for(const instrumental of [false,true]) {
    const {p}=await playbackLyricsPage('unison-first');
    p.setFetch(url=>({ok:true,json:async()=>url==='/api/lyrics/display'
      ? {status:instrumental?'instrumental':'ready',source:'lrclib',timed:false,
        lines:instrumental?[]:[{start:null,end:null,text:'Synthetic plain line'}]}:emptyNativeLyrics}));
    openDisplayLyrics(p);await settle();
    assert.match(p.nodes.get('#visual-lyrics-message').textContent,instrumental?/instrumental/:/no timing/);
    assert.equal(p.run('playbackLyricsView.active'),-1);
    assert.equal(p.requests.filter(r=>/\/lyrics\/(review|save)/.test(r.url)).length,0);
  }
});

const wordLyricsFixture = {status:'ready',source:'lrclib',timed:true,lines:[
  {start:1,end:5,text:'First <word>',words:[{start:1,end:2,text:'First '},{start:2,end:4,text:'<word>'}]},
  {start:3,end:6,text:'Other singer',words:[{start:3,end:6,text:'Other singer'}]}]};

test('word lyric markup escapes every segment and malformed words keep the complete line',async()=>{
  const {p}=await playbackLyricsPage('unison-first');
  p.setFetch(()=>({ok:true,json:async()=>structuredClone(wordLyricsFixture)}));openDisplayLyrics(p);await settle();
  const html=p.nodes.get('#visual-lyrics-lines').innerHTML;
  assert.match(html,/data-lyric-word="1">&lt;word&gt;<\/span>/);
  assert.doesNotMatch(html,/<word>/);assert.match(p.nodes.get('#visual-lyrics-message').textContent,/Word-timed/);
  assert.equal(p.run('playbackLyricWords({start:0,end:1,text:"All text",words:[{start:0,end:1,text:"Wrong"}]}).length'),0);
  assert.equal(p.run('playbackLyricWords({start:0,end:1,text:"All text",words:[{start:0,end:2,text:"All text"}]}).length'),0);
  p.run('playbackLyricsView.data.timed=false;paintPlaybackLyrics()');
  assert.doesNotMatch(p.nodes.get('#visual-lyrics-lines').innerHTML,/data-lyric-word/);
  assert.match(p.nodes.get('#visual-lyrics-lines').innerHTML,/First &lt;word&gt;/);
  assert.equal(p.requests.filter(r=>/\/lyrics\/(review|save)/.test(r.url)).length,0);
});

test('word progress uses supplied timestamps without dividing zero-length segments',()=>{
  const p=page();
  for(const [time,expected] of [[0,0],[1,0],[1.5,.25],[2,.5],[3,1],[4,1]])
    assert.equal(p.run(`playbackWordProgress({start:1,end:3},${time})`),expected);
  assert.equal(p.run('playbackWordProgress({start:1,end:1},1)'),1);
});

test('word progress seeks both directions using gapless track time and highlights overlapping singers',async()=>{
  const {p}=await playbackLyricsPage('unison-first');
  p.setFetch(()=>({ok:true,json:async()=>structuredClone(wordLyricsFixture)}));openDisplayLyrics(p);await settle();
  p.run(`playbackLyricsView.lineNodes=[0,1].map(()=>({offsetTop:100,setAttribute(k,v){this[k]=v;},removeAttribute(k){delete this[k];}}));
    playbackLyricsView.wordNodes=[[0,1],[0]].map(a=>a.map(()=>({style:{setProperty(k,v){this[k]=v;}}})));
    audio.currentTime=999;gaplessPosition=()=>3;syncPlaybackLyrics(true);`);
  assert.equal(p.run('playbackLyricsView.wordNodes[0][0].style["--lyric-progress"]'),'100%');
  assert.equal(p.run('playbackLyricsView.wordNodes[0][1].style["--lyric-progress"]'),'50%');
  assert.equal(p.run('playbackLyricsView.lineNodes.every(n=>n["aria-current"]==="true")'),true);
  p.run('gaplessPosition=()=>1.5;syncPlaybackLyrics()');
  assert.equal(p.run('playbackLyricsView.wordNodes[0][0].style["--lyric-progress"]'),'50%');
  assert.equal(p.run('playbackLyricsView.wordNodes[0][1].style["--lyric-progress"]'),'0%');
  // fork v128: a word that has started glows (--lyric-lit 1), one that has not does not
  assert.equal(p.run('playbackLyricsView.wordNodes[0][0].style["--lyric-lit"]'),'1');
  assert.equal(p.run('playbackLyricsView.wordNodes[0][1].style["--lyric-lit"]'),'0');
  assert.equal(p.run('playbackLyricsView.lineNodes[1]["aria-current"]'),undefined);
  p.run('gaplessPosition=()=>7;syncPlaybackLyrics()');
  assert.equal(p.run('playbackLyricsView.highlighted.size'),0);
});

test('word animation is single, visibility-bound, pause-aware and releases nodes on reset',async()=>{
  const {p}=await playbackLyricsPage('unison-first');
  p.run(`globalThis.lyricFrames=new Map();globalThis.lyricFrameId=0;
    globalThis.requestAnimationFrame=cb=>{lyricFrames.set(++lyricFrameId,cb);return lyricFrameId;};
    globalThis.cancelAnimationFrame=id=>lyricFrames.delete(id);`);
  p.setFetch(()=>({ok:true,json:async()=>structuredClone(wordLyricsFixture)}));openDisplayLyrics(p);await settle();
  assert.equal(p.run('lyricFrames.size'),1,'Playback was already started by the test helper');
  p.run('syncPlaybackLyrics();syncPlaybackLyrics()');assert.equal(p.run('lyricFrames.size'),1);
  const before=p.run('JSON.stringify({queue:player.queue,index:player.index,src:audio.src})');
  p.run('audio.paused=true');await p.nodes.get('#audio').emit('pause');await settle();
  assert.equal(p.run('lyricFrames.size'),0);
  p.run('audio.paused=false');await p.nodes.get('#audio').emit('play');await settle();
  assert.equal(p.run('lyricFrames.size'),1);
  p.run('document.hidden=true');await p.emitDocument('visibilitychange');await settle();
  assert.equal(p.run('lyricFrames.size'),0);
  p.run('document.hidden=false');await p.emitDocument('visibilitychange');await settle();
  assert.equal(p.run('lyricFrames.size'),1);
  await p.nodes.get('#visual-player-lyrics-toggle').emit('click');
  assert.equal(p.run('lyricFrames.size'),0);
  p.run('resetPlaybackLyrics()');assert.equal(p.run('playbackLyricsView.lineNodes.length'),0);
  assert.equal(p.run('playbackLyricsView.wordNodes.length'),0);
  assert.equal(p.run('JSON.stringify({queue:player.queue,index:player.index,src:audio.src})'),before);
});

test('reduced motion uses stepped word underlines without a continuous animation',async()=>{
  const {p}=await playbackLyricsPage('unison-first');
  p.setFetch(()=>({ok:true,json:async()=>structuredClone(wordLyricsFixture)}));openDisplayLyrics(p);await settle();
  p.run(`globalThis.matchMedia=()=>({matches:true});
    globalThis.requestAnimationFrame=()=>{throw Error("Animation in reduced motion");};
    playbackLyricsView.lineNodes=[{setAttribute(){},removeAttribute(){}}];
    playbackLyricsView.wordNodes=[[{style:{setProperty(k,v){this[k]=v;}}}]];
    gaplessPosition=()=>1.1;syncPlaybackLyrics();`);
  assert.equal(p.run('playbackLyricsView.wordNodes[0][0].style["--lyric-progress"]'),'100%');
  assert.equal(p.run('playbackLyricsView.frame'),0);
});


// v69: the browser bridge for upstream's Mini Player (Picture-in-Picture or popup).
test('browser Mini Player bridge mirrors the playing track and controls the same audio', async () => {
  const p = page(); await settle();
  p.run('state.mode="live";state.connection.playback_session="mini-session";playTracks(state.details.get("1"));');
  await settle();
  p.run('globalThis.miniStates=[];globalThis.miniBridge=window.tagcastMiniBridge({closed:false});miniBridge.onState(s=>miniStates.push(s));miniBridge.ready();publishMiniPlayer();');
  const snapshot = p.run('miniStates.at(-1).playback');
  assert.equal(snapshot.title, p.run('player.queue[player.index].title'));
  assert.equal(p.run('miniStates.at(-1).canPin'), false);
  p.run('audio.paused=false;globalThis.miniResult=null;miniBridge.command({action:"pause",document:miniStates.at(-1).playback.document,entry:miniStates.at(-1).playback.entry,segment:miniStates.at(-1).playback.segment}).then(ok=>{miniResult=ok;})');
  await settle();
  assert.equal(p.run('miniResult'), true);
  assert.equal(p.run('audio.paused'), true);
  p.run('miniResult=null;miniBridge.command({action:"pause",document:"old",entry:"x",segment:"y"}).then(ok=>{miniResult=ok;})');
  await settle();
  assert.equal(p.run('miniResult'), false, 'a command for an old track is refused');
});

test("fork v105: the global queue banner is hidden on tabs with their own full list", async () => {
  const p = page();
  p.run(`state.screen = "downloads"; downloadsView.queue = [{id: "x", state: "failed", title: "Oops"}]`);
  for (const tab of ["missing", "tagclean", "upload", "check", "pagelist", "decide"]) {
    p.run(`downloadsView.tab = "${tab}"; downloadsManagerRender()`);
    assert.equal(p.nodes.get("#dl-queue-box").innerHTML, "", `hidden on ${tab}`);
  }
  for (const tab of ["youtube", "galaxy", "bandcamp", "soulseek", "queue"]) {
    p.run(`downloadsView.tab = "${tab}"; downloadsManagerRender()`);
    assert.match(p.nodes.get("#dl-queue-box").innerHTML, /Oops/, `shown on ${tab}`);
  }
});

test("v70: Queue & history has its own menu entry that opens that Downloads tab and can be hidden", async () => {
  const p = page(); await settle();
  assert.ok(p.run('SIDEBAR_ITEMS.some(([id]) => id === "show-dl-queue")'));
  p.setFetch(() => ({ok: true, json: async () => ({queue: [{state: "queued"}, {state: "done"}], held: [], jobs: [], history: [], items: []})}));
  await p.click({"#show-dl-queue": {id: "show-dl-queue"}}); await settle();
  assert.equal(p.run("downloadsView.tab"), "queue");
  p.run('downloadsView.queue = [{state: "queued"}, {state: "running"}, {state: "done"}]; syncDownloadsNav()');
  assert.equal(p.nodes.get("#dl-queue-count").textContent, "2");
  assert.equal(p.nodes.get("#show-dl-queue").classList.contains("active"), true);
  assert.equal(p.nodes.get("#show-downloads").classList.contains("active"), false);
});

test("v70: Keep separate sends the unticked names against the ticked ones and the card leaves the list", async () => {
  const p = page(); await settle();
  p.run(`artistCleanupView.merge.groups = [{id: "g1", kind: "bilingual", target: {id: 1, name: "艾热 AIR"}, members: [
      {id: 1, name: "艾热 AIR", tracks: 141, reason: "", ticked: true}, {id: 2, name: "Air", tracks: 1, reason: "", ticked: false}]}];
    artistCleanupView.merge.choices = new Map([["g1", {include: false, ticked: new Set([1]), target: "", custom: ""}]]);
    artistCleanupView.merge.separate = [];`);
  assert.deepEqual(JSON.parse(p.run("JSON.stringify(separatePairs(artistCleanupView.merge.groups[0]))")), [["Air", "艾热 AIR"]]);
  p.run('artistCleanupView.merge.separate = [["Air", "艾热 AIR"]]; applySeparate()');
  assert.equal(p.run("artistCleanupView.merge.groups.length"), 0);
  p.run('artistCleanupView.merge.filter = "ignored"');
  assert.match(p.run("separateListHtml(false)"), /Air<\/span> ≠ <span class="ac-name">艾热 AIR/);
});

test("v72: queued links leave the paste box, failed ones stay", async () => {
  const p = page(); await settle();
  const out = p.run(`dropQueuedLines("https://youtu.be/a\\nhttps://youtu.be/b\\nColdplay - Yellow", [
    {line: "https://youtu.be/a", ok: true}, {line: "https://youtu.be/b", ok: false, note: "no"}, {line: "Coldplay - Yellow", ok: true}])`);
  assert.equal(out, "https://youtu.be/b");
});

test("v99: a partly owned album's badge shows how many songs you already have", async () => {
  const p = page(); await settle();
  const badge = p.run('discographyBadge("partly", {tracks: 10, you_have: [{tracks: 3}]})');
  assert.match(badge, /Partly \(3 of 10 songs\)/);
  const noCount = p.run('discographyBadge("partly", {tracks: 10, you_have: []})');
  assert.match(noCount, />Partly</);
  assert.doesNotMatch(noCount, /of 10/);
  assert.match(p.run('discographyBadge("have", {tracks: 10, you_have: [{tracks: 10}]})'), />Have</);
});

test("v107: Download links returns right away and the page stays usable while it reads in the background", async () => {
  const p = page(); await settle();
  p.run('state.screen = "downloads"; $("#more-lines").value = "https://youtu.be/a"');
  p.setFetch(url => url === "/api/more/links" ? {ok: true, json: async () => ({id: "j1", state: "running", done: 0, total: 1, results: []})}
    : {ok: true, json: async () => ({queue: [], held: [], jobs: []})});
  await p.click({"[data-more]": {dataset: {more: "links"}}});
  // the request came back at once (no "Reading…" block on the button), and the box isn't disabled,
  // so a new paste lands while the job is still being read on the server
  assert.doesNotMatch(p.run("moreLinksHtml()"), /disabled/);
  p.run('$("#more-lines").value = $("#more-lines").value + "\\nhttps://youtu.be/b"');
  assert.equal(Object.keys(p.run("moreView.linkJobs")).length, 1);
  p.setFetch(url => url === "/api/more/links/active"
    ? {ok: true, json: async () => ({jobs: [{id: "j1", state: "done", results: [{line: "https://youtu.be/a", ok: true, note: "1 queued"}]}]})}
    : {ok: true, json: async () => ({queue: [], held: [], jobs: []})});
  p.flushTimers(1500);
  await settle(); await settle(); await settle();
  assert.equal(p.run("moreView.lines"), "https://youtu.be/b");
  assert.equal(Object.keys(p.run("moreView.linkJobs")).length, 0);
});

test("v108: a full-album video opened from a Mix shows Split next to This song and Whole Mix", async () => {
  const p = page(); await settle();
  p.run(`moreView.linkResults = [{line: "https://www.youtube.com/watch?v=x&list=RDx", choose: true, kind: "mix", count: 50, has_song: true, split: 12, title: "Mix"}]`);
  const html = p.run("moreLinksResultsHtml()");
  assert.match(html, /data-more-pick="song"[\s\S]*data-more-pick="split" data-index="0">⬇ Split into 12 tracks[\s\S]*data-more-pick="list"[^>]*>⬇ Whole Mix/);
});

test("v108: a link job the server no longer has stops the polling and shows its row as failed", async () => {
  const p = page(); await settle();
  p.run(`state.screen = "downloads";
    moreView.linkResults = [{line: "https://youtu.be/x", reading: true}];
    moreView.linkJobs = {gone: {kind: "pick", index: 0}};
    moreLinksPoll([])`);
  assert.equal(Object.keys(p.run("moreView.linkJobs")).length, 0);
  // fork v171: a finished row's outcome is shown in "Your links"; the batch list only keeps rows that need you
  assert.match(p.json("moreView.linkResults[0]").note, /restarted before this link was read/);
  assert.equal(p.json("moreView.linkResults[0]").ok, false);
  assert.equal(p.run("downloadsBusy()"), false);
});

test("v107: a Choose row shows Reading… right away, then resolves to its own result", async () => {
  const p = page(); await settle();
  p.run(`state.screen = "downloads";
    moreView.linkResults = [{line: "https://www.youtube.com/watch?v=x", choose: true, kind: "split", count: 2, has_song: true, title: "Album"}]`);
  p.setFetch(url => url === "/api/more/links" ? {ok: true, json: async () => ({id: "j2", state: "running", done: 0, total: 1, results: []})}
    : {ok: true, json: async () => ({queue: [], held: [], jobs: []})});
  await p.click({"[data-more-pick]": {dataset: {morePick: "split", index: "0"}}});
  assert.match(p.run("moreLinksResultsHtml()"), /Reading…/);
  p.setFetch(url => url === "/api/more/links/active"
    ? {ok: true, json: async () => ({jobs: [{id: "j2", state: "done", results: [{line: "https://www.youtube.com/watch?v=x", ok: true, note: "Split into 2 tracks queued"}]}]})}
    : {ok: true, json: async () => ({queue: [], held: [], jobs: []})});
  p.flushTimers(1500);
  await settle(); await settle(); await settle();
  assert.match(p.json("moreView.linkResults[0]").note, /Split into 2 tracks queued/);  // fork v171: shown in "Your links"
  assert.doesNotMatch(p.run("moreLinksResultsHtml()"), /Reading…/);
});

test("v72: Missing rows copy title, artist, album or all", async () => {
  const p = page(); await settle();
  const html = p.run(`missingCopyHtml("Shadow", "派克特 PACT", "Rise Of Babel")`);
  assert.match(html, /data-dl-copy="Shadow"[^>]*>Title/);
  assert.match(html, /data-dl-copy="派克特 PACT"[^>]*>Artist/);
  assert.match(html, /data-dl-copy="Rise Of Babel"[^>]*>Album/);
  assert.match(html, /data-dl-copy="派克特 PACT - Shadow \(Rise Of Babel\)"[^>]*>All/);
});

test("fork v105: Download discography respects the Show filter", async () => {
  const p = page(); await settle();
  p.run(`bandcampView.releases = ["/a", "/b", "/c"];
    bandcampView.albums = new Map([
      ["/a", {status: "new", tracks: 5}],
      ["/b", {status: "partly", tracks: 3}],
      ["/c", {status: "have", tracks: 4}]]);
    bandcampView.base = "x.bandcamp.com"; bandcampView.filter = "all"`);
  let html = p.run("bandcampListHtml()");
  assert.match(html, /⬇ Download discography \(2 not complete\)/);
  assert.deepEqual(JSON.parse(JSON.stringify(p.run("bandcampTargetUrls(bandcampView)"))), ["/a", "/b"]);
  p.run(`bandcampView.filter = "new"`);
  html = p.run("bandcampListHtml()");
  assert.match(html, /⬇ Download shown \(1\)/);
  assert.deepEqual(JSON.parse(JSON.stringify(p.run("bandcampTargetUrls(bandcampView)"))), ["/a"]);
});

test("fork v105: Missing rows offer a web search opened in a new tab", async () => {
  const p = page(); await settle();
  const html = p.run(`missingCopyHtml("F'Real Version", "Abstract Rude")`);
  assert.match(html, /<a class="text-action" href="https:\/\/www\.google\.com\/search\?q=Abstract%20Rude%20-%20F'Real%20Version"[^>]*target="_blank"[^>]*>⌕ Search<\/a>/);
});

test("v72: the cover spins only while a song plays and the setting can turn it off", async () => {
  const p = page(); await settle();
  assert.match(p.run("spinDiscSettings()"), /id="spin-disc-enabled" checked/);
  p.run("spinDisc.enabled = false");
  assert.doesNotMatch(p.run("spinDiscSettings()"), /spin-disc-enabled" checked/);
});

test("v72: the Upload grid filters by created date, hides uploaded files and keeps edits pending", async () => {
  const p = page(); await settle();
  const now = Date.now() / 1000;
  p.run(`uploaderView.data = {settings: {folder: "C:\\\\Music", genres: ["Underground Hip Hop", "Chinese Hip Hop"]}, genres: ["Underground Hip Hop", "Chinese Hip Hop", "Rock"], failed: [], progress: null, connected: true, last_upload: ${now - 3600},
    rows: [
      {id: "a", name: "new.mp3", folder: "", title: "New", artist: "A", album_artist: "A", album: "X", track_no: 1, disc: 1, year: "2026", genre: "", has_cover: true, format: "mp3", size: 2000000, created: ${now - 60}, uploaded: 0, editable: true},
      {id: "b", name: "old.mp3", folder: "", title: "Old", artist: "B", album_artist: "B", album: "Y", track_no: 2, disc: 1, year: "2010", genre: "Rock", has_cover: false, format: "mp3", size: 3000000, created: ${now - 40 * 86400}, uploaded: 0, editable: true},
      {id: "c", name: "done.mp3", folder: "", title: "Done", artist: "C", album_artist: "C", album: "Z", track_no: 1, disc: 1, year: "2020", genre: "", has_cover: true, format: "mp3", size: 1000000, created: ${now - 60}, uploaded: ${now - 30}, editable: true}]}`);
  const names = () => JSON.parse(p.run("JSON.stringify(uploaderRows().map(r => r.id))"));
  assert.deepEqual(names().sort(), ["a", "b"], "uploaded files are hidden by default");
  p.run('uploaderView.showUploaded = true');
  assert.deepEqual(names().sort(), ["a", "b", "c"]);
  p.run('uploaderView.showUploaded = false; uploaderView.dates = "week"');
  assert.deepEqual(names(), ["a"], "last 7 days keeps only the newly created file");
  p.run('uploaderView.dates = "since"');
  assert.deepEqual(names(), ["a"], "since the last upload");
  p.run('uploaderView.dates = "all"; uploaderStage("a", {genre: "Chinese Hip Hop", title: "New"})');
  assert.deepEqual(JSON.parse(p.run('JSON.stringify([...uploaderView.edits])')), [["a", {genre: "Chinese Hip Hop"}]], "unchanged fields are not edits");
  const html = p.run("uploaderHtml()");
  assert.match(html, /Save \(1\)/);
  assert.match(html, /upl-pending/);
  assert.match(html, /Show uploaded \(1\)/);
  assert.match(html, /Created today|Since last upload/);
  assert.equal(p.run('uploaderCase("hello WORLD of the rings", "title")'), "Hello World Of The Rings");
  assert.deepEqual(JSON.parse(p.run('JSON.stringify(uploaderFromName("Air - Shadow.mp3", "%artist% - %title%"))')), {artist: "Air", title: "Shadow"});
});

test("v72: a flagged duplicate blocks the upload until you choose, and Skip all duplicates never uploads them", async () => {
  const p = page(); await settle();
  p.run(`uploaderView.data = {settings: {folder: "", genres: []}, genres: [], failed: [], progress: null, connected: true, last_upload: 0,
    rows: [{id: "a", name: "a.mp3", folder: "", title: "Powdered Water", artist: "Antiheroes", album_artist: "", album: "", track_no: 0, disc: 0, year: "", genre: "", has_cover: false, format: "mp3", size: 1000, created: 1, uploaded: 0, editable: true}]};
    uploaderView.sel = new Set(["a"]); uploaderView.dupes = {a: [{where: "ibroadcast", title: "Powdered Water", artist: "Antiheroes", album: "Blue", how: "same"}]};`);
  assert.match(p.run("uploaderHtml()"), /<button type="button" class="button primary" data-uploader="upload" disabled/);
  assert.match(p.run("uploaderHtml()"), /Decide the flagged duplicates|Choose Skip or Upload anyway/);
  p.run('uploaderView.decisions.set("a", "upload"); uploaderView.open = new Set(["a"])');
  const html = p.run("uploaderHtml()");
  assert.doesNotMatch(html, /data-uploader="upload" disabled/);
  assert.match(html, /In iBroadcast[\s\S]*same title/);
});

test("v73: the queue notification fires once when the last waiting download ends", async () => {
  const p = page(); await settle();
  assert.equal(p.run('queueNotifyCheck([{id: "a", state: "queued"}, {id: "b", state: "active"}])'), null);
  assert.equal(p.run('queueNotifyCheck([{id: "a", state: "done"}, {id: "b", state: "active"}])'), null);
  const done = JSON.parse(p.run('JSON.stringify(queueNotifyCheck([{id: "a", state: "done"}, {id: "b", state: "failed"}]))'));
  assert.match(done.title, /some failed/);
  assert.equal(done.body, "1 saved, 1 failed.");
  assert.equal(p.run('queueNotifyCheck([{id: "a", state: "done"}, {id: "b", state: "failed"}])'), null, "no second notification");
});

test("v73: Downloads settings shows the PC sync card and the update button is wired", async () => {
  const p = page(); await settle();
  p.run('syncView.data = {folder: "C:\\\\Sync", last: 1700000000, merged: {wishlist: 2}, others: ["Home"], error: ""}');
  const html = p.run("syncCardHtml()");
  assert.match(html, /Sync now/);
  assert.match(html, /added 2 wishlist items/);
  assert.match(html, /Other PCs: Home/);
  assert.match(html, /data-queue-notify/);
  assert.match(p.run("updateSettingsPanel()"), /data-update-install[\s\S]*Debug report/);
});

test("v74: range select ticks every album between two clicks and can untick them", async () => {
  const p = page(); await settle();
  p.run('state.albums = ["1", "2", "3", "4"].map(id => ({id, name: "Album " + id, artist: "A", albumArtist: "A", artist_id: 1, disc: 0, tracks: []})); state.selected.clear()');
  p.run('rangeSelectApply(["2", "3"], true)');
  assert.deepEqual(JSON.parse(p.run("JSON.stringify([...state.selected].sort())")), ["2", "3"]);
  p.run('rangeSelectApply(["3"], false)');
  assert.deepEqual(JSON.parse(p.run("JSON.stringify([...state.selected])")), ["2"]);
  assert.equal(p.run("typeof rangeSelectIds"), "function");
});

test("v74: Swap artist/album builds one swapped change per selected album", async () => {
  const p = page(); await settle();
  p.run('albumDetails = async ids => ids.map(id => ({id, name: "Hell Razah", artist: "Blood On The Chessboard"}))');
  const changes = JSON.parse(await p.run('swapNamesChanges(["7"]).then(c => JSON.stringify(c))'));
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0].fields.artist, {before: "Blood On The Chessboard", after: "Hell Razah"});
  assert.deepEqual(changes[0].fields.name, {before: "Hell Razah", after: "Blood On The Chessboard"});
});

// -- fork v76: Play / Shuffle play on the Favourites list ----------------------------------
test("fork v76: Favourites Play and Shuffle play queue every favourite from all pages", async () => {
  const p = livePage(); await settle();
  const ids = p.json("[...state.details.values()].flatMap(a => a.tracks.map(t => ({id: String(t.id), album_id: String(a.id), title: t.title})))").slice(0, 5);
  p.setFetch(async url => {
    assert.match(url, /^\/api\/favourites\?/);
    const offset = Number(new URL(url, "http://test").searchParams.get("offset"));
    return {ok: true, json: async () => ({tracks: ids.slice(offset, offset + 200), count: ids.length, total: ids.length, offset})};
  });
  p.run("showFavourites(0)"); await settle();
  assert.equal(p.nodes.get("#favourites-play").disabled, false);
  await p.run("playFavourites(false)"); await settle();
  assert.deepEqual(p.json("player.queue.map(t => t.id)"), ids.map(r => r.id));
  assert.equal(p.run("player.shuffle"), false);
  await p.run("playFavourites(true)"); await settle();
  assert.equal(p.json("player.queue.length"), ids.length);
  assert.equal(p.run("player.shuffle"), true);
  assert.equal(p.run("favourites.playing"), "");
});

test("fork v143: Recently played has Play and Shuffle play for every recent track, across pages", async () => {
  const p = livePage(); await settle();
  p.run("playReporting.enabled = true");
  const ids = p.json("[...state.details.values()].flatMap(a => a.tracks.map(t => ({id: String(t.id), album_id: String(a.id), title: t.title})))").slice(0, 5);
  const asked = [];
  p.setFetch(async url => {
    asked.push(url);
    assert.match(url, /^\/api\/recently-played\?/);
    const offset = Number(new URL(url, "http://test").searchParams.get("offset"));
    return {ok: true, json: async () => ({enabled: true, available: true, tracks: ids.slice(offset, offset + 200), total: ids.length, offset})};
  });
  p.run("showRecentlyPlayed(0)"); await settle();
  assert.equal(p.nodes.get("#recently-played-shuffle").disabled, false);
  await p.run("playRecentlyPlayed(false)"); await settle();
  assert.deepEqual(p.json("player.queue.map(t => t.id)"), ids.map(r => r.id));
  assert.equal(p.run("player.shuffle"), false);
  await p.nodes.get("#recently-played-shuffle").emit("click"); await settle();
  assert.equal(p.json("player.queue.length"), ids.length);
  assert.equal(p.run("player.shuffle"), true);
  assert.equal(p.run("recentlyPlayed.playing"), "");
});

test("fork v143: the Tracks page sorts by date added, lists without a search then, and plays or shuffles what it shows", async () => {
  const p = livePage(); await settle();
  const ids = p.json("[...state.details.values()].flatMap(a => a.tracks.map(t => ({id: String(t.id), album_id: String(a.id), title: t.title, artist: t.artist, album: a.name, performers: [], composers: [], length: 100, uploaded_at: '2026-12-01'})))").slice(0, 4);
  const asked = [];
  p.setFetch(async url => {
    asked.push(url);
    assert.match(url, /^\/api\/tracks\?/);
    return {ok: true, json: async () => ({tracks: ids, total: ids.length})};
  });
  p.run("showTracks(0)"); await settle();
  assert.equal(asked.length, 0, "no search and the default order: nothing is read");
  assert.equal(p.nodes.get("#tracks-play").disabled, true);
  p.nodes.get("#tracks-sort").value = "newest"; await p.nodes.get("#tracks-sort").emit("change", {target: p.nodes.get("#tracks-sort")}); await settle();
  assert.ok(asked.some(u => /sort=newest/.test(u)), "the sort goes to the server");
  assert.doesNotMatch(p.nodes.get("#tracks-list").innerHTML, /Type at least two letters/);
  assert.equal(p.nodes.get("#tracks-play").disabled, false);
  await p.run("playTrackResults(false)"); await settle();
  assert.deepEqual(p.json("player.queue.map(t => t.id)"), ids.map(r => r.id));
  assert.equal(p.run("player.shuffle"), false);
  await p.nodes.get("#tracks-shuffle").emit("click"); await settle();
  assert.equal(p.json("player.queue.length"), ids.length);
  assert.equal(p.run("player.shuffle"), true);
});

test("fork v143: Daily Digest starts with Recently added and Random picks from the library, and Reshuffle redraws the picks", async () => {
  const p = livePage(); await settle();
  p.run(`state.albums.forEach((a, i) => { a.uploaded_at = "2026-11-" + String(10 + i).padStart(2, "0"); })`);
  const newest = p.json("[...state.albums].sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at))[0].name");
  p.run("digestView.picks = null; showDigest()"); await settle();
  const html = p.nodes.get("#digest-library").innerHTML;
  assert.match(html, /Recently added/);
  assert.match(html, /Random picks/);
  assert.ok(html.indexOf(newest) > -1 && html.indexOf(newest) < html.indexOf("Random picks"), "the newest album leads Recently added");
  assert.match(html, /data-digest-reshuffle/);
  const before = p.run("digestView.picksRevision");
  await p.click({"[data-digest-reshuffle]": {dataset: {digestReshuffle: ""}}});
  assert.equal(p.run("digestView.picksRevision"), before + 1);
  p.run("digestView.picks = null; digestView.picksFor = null; state.albums = []; renderDigest()");
  assert.equal(p.nodes.get("#digest-library").innerHTML, "");
});

// -- fork v76: Sonora look ------------------------------------------------------------------
test("fork v76: Sonora is the default look, is always dark, and Classic brings back the old appearance", async () => {
  const storage = {"tagcast-theme": "light", "tagcast-look": "sonora"};
  const p = page({storage}); await settle();
  assert.equal(p.run("document.documentElement.dataset.look"), "sonora");
  assert.equal(p.run("document.documentElement.dataset.theme"), "dark");
  assert.equal(storage["tagcast-theme"], "light", "Sonora never overwrites the saved light/dark choice");
  p.run('sonoraApplyLook("classic")');
  assert.equal(p.run("document.documentElement.dataset.look"), undefined);
  assert.equal(p.run("document.documentElement.dataset.theme"), "light");
  assert.equal(storage["tagcast-look"], "classic");
  const source = readFileSync(path.join(staticDir, "index.html"), "utf8").match(/<script>([\s\S]*?)<\/script>/)[1];
  const document = {documentElement: {dataset: {}}};
  vm.runInNewContext(source, {document, localStorage: {getItem: () => null}});
  assert.equal(document.documentElement.dataset.look, "sonora", "no saved choice: Sonora");
});

test("fork v76: accent colours are fixed or follow the cover, and unreadable covers get a steady colour", async () => {
  const p = page({storage: {"tagcast-look": "sonora"}}); await settle();
  p.run('sonoraSetAccent("pink")');
  assert.equal(p.run("sonoraState.accent"), "pink");
  p.run('sonoraSetAccent("nonsense")');
  assert.equal(p.run("sonoraState.accent"), "auto");
  assert.match(p.run('sonoraNormalize(200, 30, 90)'), /^#[0-9a-f]{6}$/);
  assert.equal(p.run('sonoraHashColor("Abbey Road")'), p.run('sonoraHashColor("Abbey Road")'));
  assert.notEqual(p.run('sonoraHashColor("Abbey Road")'), p.run('sonoraHashColor("Dark Side")'));
});

// -- fork v77: player devices that follow the album's year ----------------------------------
test("fork v77: the device follows the album year, a forced choice wins, and no year gives a steady random one", async () => {
  const p = page({storage: {"tagcast-look": "classic"}}); await settle();
  const pick = (year, seed = "a", choice = "auto") => p.run(`pdPick(${JSON.stringify(year)}, ${JSON.stringify(seed)}, ${JSON.stringify(choice)})`);
  assert.equal(pick(1905), "phonograph");
  assert.equal(pick(1935), "radio");
  assert.equal(pick(1975), "carradio");
  assert.equal(pick(1985), "walkman");
  assert.equal(pick(2000), "cd");
  assert.equal(pick(2005), "ipod");
  assert.equal(pick(2010), "headphones");
  assert.equal(pick(2015), "dj");
  assert.equal(pick(2025), "stage");
  assert.equal(pick(1985, "a", "vinyl"), "vinyl", "a forced choice wins");
  assert.equal(pick(1985, "a", "off"), "", "off means the plain cover");
  const ids = p.json("pdDevices.map(d => d.id)");
  assert.equal(ids.length, 20);
  assert.ok(ids.includes(pick(0, "album 7")) && ids.includes(pick("", "album 8")));
  assert.equal(pick(0, "album 7"), pick(0, "album 7"), "the same album always gets the same random device");
});

test("fork v80: gapless is switched off once for everyone, then the user's choice stays", async () => {
  const storage = {"tagcast-gapless-test": "on"}; delete storage["tagcast-gapless-v80"];
  const p = page({storage}); delete storage["tagcast-gapless-v80"]; storage["tagcast-gapless-test"] = "on";
  const fresh = page({storage: {"tagcast-gapless-test": "on", "tagcast-gapless-v80": undefined}});
  await settle();
  assert.equal(fresh.run("gaplessTrial.enabled"), false);
  const kept = page({storage: {"tagcast-gapless-test": "on", "tagcast-gapless-v80": "done"}}); await settle();
  assert.equal(kept.run("gaplessTrial.enabled"), true);
});

// -- fork v78: rapper for hip hop, removed devices, visualizer, lyrics search ------------------
test("fork v78: hip hop albums get the rapper, the computer, phone, speaker and earbuds are gone, and no year never picks the rapper", async () => {
  const p = page({storage: {"tagcast-look": "classic"}}); await settle();
  const pick = (year, genres, choice = "auto", seed = "a") => p.run(`pdPick(${JSON.stringify(year)}, ${JSON.stringify(seed)}, ${JSON.stringify(choice)}, ${JSON.stringify(genres)})`);
  assert.equal(pick(2003, "Hip-Hop/Rap"), "rapper");
  assert.equal(pick(1995, "Hip Hop"), "rapper");
  assert.equal(pick(2019, "Trap, Pop"), "rapper");
  assert.equal(pick(2003, "Rock"), "mp3");
  assert.equal(pick(2003, "Hip Hop", "off"), "", "off still means the plain cover");
  assert.equal(pick(2003, "Hip Hop", "vinyl"), "vinyl", "a forced choice beats the genre");
  assert.equal(pick(2003, "Therapy"), "mp3", "words that merely contain 'rap' do not count");
  const ids = p.json("pdDevices.map(d => d.id)");
  for (const gone of ["computer", "phone", "speaker", "earbuds"]) assert.ok(!ids.includes(gone), gone);
  for (let i = 0; i < 60; i += 1) assert.notEqual(pick(0, "", "auto", "album " + i), "rapper");
  p.run('player.queue = [{id: "1", title: "Song", artist: "A", genres: ["Hip-Hop"], album: {id: "9", name: "Album", artist: "A", artwork: ""}, year: 2003}]; player.index = 0');
  assert.equal(p.run("psCurrentDevice()"), "rapper");
});

test("fork v78: the device stays in the left column beside the lyrics and has no caption over the title", async () => {
  const css = require("node:fs").readFileSync(require("node:path").join(__dirname, "../src/tagcast/static/player-styles.css"), "utf8");
  assert.doesNotMatch(css, /\.ps-name\{position:absolute/);
  assert.match(css, /lyrics-visible \.ps-stage[^{]*\{grid-column:1;grid-row:1;width:min\(100%,calc\(\(100dvh - 330px\)\*4\/3\)\)/);
});

test("fork v78: the visualizer picks where it shows, saves it and the engine can pretend to hear music", async () => {
  const storage = {"tagcast-look": "classic"};
  const p = page({storage}); await settle();
  assert.equal(p.run("bvState.where"), "off");
  assert.deepEqual(p.json("bvPlaces.map(x => x[0])"), ["off", "stage", "page", "site"]);
  p.run('bvSave("where", "site")');
  assert.equal(storage["tagcast-viz"], "site");
  const levels = p.json('(() => { const l = bvFakeLevels(1234); return [l.timeByteArray.length, Math.min(...l.timeByteArray), Math.max(...l.timeByteArray), l.timeByteArrayL.length, l.timeByteArrayR.length]; })()');
  assert.equal(levels[0], 1024); assert.equal(levels[3], 1024); assert.equal(levels[4], 1024);
  assert.ok(levels[1] >= 0 && levels[2] <= 255 && levels[2] > levels[1]);
  assert.match(p.run("bvCdn.lib"), /^https:\/\/cdn\.jsdelivr\.net\/npm\/butterchurn@/);
});

test("fork v78: lyrics search keeps typed words to their own song", async () => {
  const p = page({storage: {"tagcast-look": "classic"}}); await settle();
  p.run('playbackLyricsView.manual = {key: JSON.stringify({id: 5}), title: "Real Title", artist: "Real Artist"}');
  assert.equal(p.run('playbackLyricsManual({id: 5})?.title'), "Real Title");
  assert.equal(p.run('playbackLyricsManual({id: 6})'), null);
  assert.notEqual(p.run('playbackLyricsPublicKey({id: 5})'), p.run('playbackLyricsPublicKey({id: 6})'));
});

test("fork v77: every device draws with the cover, keeps its ids apart and shows the name", async () => {
  const p = page({storage: {"tagcast-look": "classic"}}); await settle();
  for (const id of p.json("pdDevices.map(d => d.id)")) {
    const svg = p.run(`pdSvg(${JSON.stringify(id)}, 'https://x.test/a"b.jpg', "t1")`);
    assert.match(svg, /^<svg class="pd pd-/, id);
    assert.match(svg, /aria-label="[^"]+ playing this album"/, id);
    assert.doesNotMatch(svg, /url\(#[gWBOMTFS]\)/, id + ": gradients get this svg's own ids");
    assert.doesNotMatch(svg, /a"b/, id + ": the cover address is escaped");
    const ids = [...svg.matchAll(/ id="([^"]+)"/g)].map(m => m[1]);
    assert.equal(new Set(ids).size, ids.length, id + ": ids are unique");
  }
  assert.equal(p.run('pdSvg("nonsense")'), "");
  assert.match(p.run('pdSvg("vinyl", "")'), /fill="url\(#pdg\)"/, "without a cover the shape gets the gradient");
});

test("fork v77: Player style is saved, forces a device for the playing song and Off brings the plain cover back", async () => {
  const storage = {"tagcast-look": "classic"};
  const p = page({storage}); await settle();
  p.run('player.queue = [{id: "1", title: "Song", artist: "A", album: {id: "9", name: "Album", artist: "A", artwork: ""}, year: 1985}]; player.index = 0');
  assert.equal(p.run("psCurrentDevice()"), "walkman");
  p.run('psChoose("vinyl")');
  assert.equal(storage["tagcast-player-style"], "vinyl");
  assert.equal(p.run("psCurrentDevice()"), "vinyl");
  p.run('psChoose("off")');
  assert.equal(p.run("psCurrentDevice()"), "");
  p.run('psChoose("bad value")');
  assert.equal(p.run("psState.choice"), "auto");
  assert.equal(p.run('psYearsText("walkman")'), "1985–1989");
  assert.equal(p.run('psYearsText("stage")'), "2018 on");
  assert.equal(p.run('psYearsText("rapper")'), "hip hop albums");
  assert.equal(p.run('psYearsText("phonograph")'), "before 1910");
});

test('fork v85: timed lyrics show in the player bar without the large Now playing view', async () => {
  const p=page({storage:{'tagcast-lyrics-bar':'true','tagcast-now-playing-lyrics':'native'}}); await settle();
  p.setFetch(()=>({ok:true,json:async()=>({status:'ready',source:'ibroadcast',text:'',native_text:'[00:01.00]First\n[00:05.00]Second <b>\n[00:09.00]Third',can_save:true,can_lookup:false,before_token:'before'})}));
  p.run('state.mode="live"; state.connection.playback_session="lyrics-session"; playTracks(state.details.get("1"));');
  await settle(); p.run('renderPlaybackLyrics()'); await settle();
  assert.equal(p.run('visualPlayer.open'),false);
  assert.equal(p.run('Boolean(playbackLyricsView.data && playbackLyricsView.data.timed)'),true);
  p.run('renderLyricsEverywhere(6)');
  assert.equal(p.nodes.get('#bar-lyrics').hidden,false);
  assert.equal(p.nodes.get('#bar-lyric-now').textContent,'Second <b>');
  assert.equal(p.nodes.get('#bar-lyric-next').textContent,'Third');
  assert.equal(p.run('JSON.stringify(lyricsEverywhereLines(6).prev)'),'"First"');
  assert.equal(p.requests.filter(r=>r.options?.method==='POST').length,0);  // iBroadcast only: no online lookup
  p.run('lyricsEverywhereSet("bar", false)');
  assert.equal(p.nodes.get('#bar-lyrics').hidden,true);
});

test('fork v86: timed lyrics found online are saved once to iBroadcast and listed in Change history', async () => {
  const p=page({storage:{'tagcast-lyrics-autosave':'true'}}); await settle();
  p.setFetch(()=>({ok:true,json:async()=>({status:'saved',note:'Timed lyrics saved.',confirmed:true})}));
  p.run('state.mode="live"; state.connection.playback_session="s1"; playTracks(state.details.get("1"));'); await settle();
  const before=p.run('state.history.length');
  p.run('globalThis.sel={track_id:"5",title:"T",artist:"A",session:"s1"}; globalThis.res={timed:true,source:"lrclib",lines:[{start:1,end:2,text:"one"},{start:2,end:3,text:"two"}]}');
  await p.run('lyricsAutosave(sel, null, res)'); await settle();
  await p.run('lyricsAutosave(sel, null, res)'); await settle();  // once per song
  const posts=p.requests.filter(r=>String(r.url).includes('/api/lyrics/autosave'));
  assert.equal(posts.length,1);
  assert.deepEqual(JSON.parse(posts[0].options.body).lines,[{start:1,text:'one'},{start:2,text:'two'}]);
  assert.equal(p.run('state.history.length'),before+1);
  assert.equal(p.run('state.history[0].changes[0].fields.lyrics.after'),'Timed lyrics from LRCLIB (2 lines)');
  await p.run('lyricsAutosave({...sel, track_id:"8"}, null, {...res, source:"gdstudio"})'); await settle();
  assert.equal(p.requests.filter(r=>String(r.url).includes('/api/lyrics/autosave')).length,2);
  assert.equal(p.run('state.history[0].changes[0].fields.lyrics.after'),'Timed lyrics from GD Studio (2 lines)');
  await p.run('lyricsAutosave({...sel, track_id:"6"}, null, {...res, source:"ibroadcast"})'); await settle();
  p.run('lyricsEverywhereSet("autosave", false)');
  await p.run('lyricsAutosave({...sel, track_id:"7"}, null, res)'); await settle();
  assert.equal(p.requests.filter(r=>String(r.url).includes('/api/lyrics/autosave')).length,2);
});

test('fork v87: album Find lyrics runs the server job for the album songs and reports the result', async () => {
  const p=page(); await settle();
  let started=false;
  p.setFetch(url=>{
    if(String(url).includes('/api/lyrics-job/start')){started=true; return {ok:true,json:async()=>({started:true,count:2})};}
    return {ok:true,json:async()=>({running:false,message:'',counts:started?{saved:4,none:1,review:1}:{saved:1}})};
  });
  p.run('albumLyricsTracks = () => [{id: 1}, {id: "2"}]');
  assert.match(p.run('albumFindLyricsButton()'),/data-find-lyrics="album"[^>]*>♪ Find lyrics</);
  await p.run('albumFindLyrics()'); await settle();
  const start=p.requests.find(r=>String(r.url).includes('/api/lyrics-job/start'));
  assert.deepEqual(JSON.parse(start.options.body),{track_ids:['1','2']});
  assert.match(p.run('albumFindLyricsButton()'),/disabled/);  // one run at a time
  p.flushTimers(800); await settle();
  assert.equal(p.run('albumLyricsRun.active'),false);
  assert.equal(p.nodes.get('#toast').textContent,'Lyrics: 3 saved, 1 not found, 1 need a look in Overview → Find lyrics.');
});

test('fork v87: a line translation shows under the current line, replaces the dim next line, and can be turned off', async () => {
  const p=page({storage:{'tagcast-lyrics-bar':'true','tagcast-now-playing-lyrics':'native'}}); await settle();
  p.setFetch(()=>({ok:true,json:async()=>({status:'ready',source:'ibroadcast',text:'',native_text:'[00:01.00]First\n[00:05.00]Second\n[00:09.00]Third',can_save:true,can_lookup:false,before_token:'before'})}));
  p.run('state.mode="live"; state.connection.playback_session="s"; playTracks(state.details.get("1"));');
  await settle(); p.run('renderPlaybackLyrics()'); await settle();
  p.run('playbackLyricsView.data.lines[1].tr = "Zweite <i>"');
  p.run('renderLyricsEverywhere(6)');
  assert.equal(p.nodes.get('#bar-lyric-now').textContent,'Second');
  assert.equal(p.nodes.get('#bar-lyric-next').textContent,'Zweite <i>');
  p.run('lyricsEverywhereSet("mini", true); audio.currentTime = 6');
  assert.deepEqual(p.json('lyricsEverywhereMini()'),{now:'Second',next:'Zweite <i>'});
  assert.equal(p.run('lyricsEverywhereLines(6).around[2].tr'),'Zweite <i>');
  p.run('lyricsEverywhereSet("translate", false)'); p.run('renderLyricsEverywhere(6)');
  assert.equal(p.nodes.get('#bar-lyric-next').textContent,'Third');
});


test('fork v88: Chinese lyrics get English lines from the translator, once per song, and a refusal changes nothing', async () => {
  const p=page({storage:{'tagcast-lyrics-bar':'true','tagcast-now-playing-lyrics':'native','tagcast-lyrics-autotranslate':'true'}}); await settle();
  let mode='ok';
  p.setFetch(url=>{
    if(String(url).includes('/api/lyrics/translate')){
      if(mode==='busy') return {ok:false,status:429,json:async()=>({error:'The translator says too many requests.'})};
      return {ok:true,json:async()=>({status:'ready',tr:['Hello','','Goodbye']})};
    }
    return {ok:true,json:async()=>({status:'ready',source:'ibroadcast',text:'',native_text:'[00:01.00]你好\n[00:05.00]♪\n[00:09.00]再见',can_save:true,can_lookup:false,before_token:'before'})};
  });
  mode='busy';
  p.run('state.mode="live"; state.connection.playback_session="s"; playTracks(state.details.get("1"));');
  await settle(); p.run('renderPlaybackLyrics()'); await settle();
  assert.equal(p.run('playbackLyricsView.data.lines[0].tr'),undefined);  // refused: nothing changes, no crash
  mode='ok';
  p.run('lyricsEverywhereSet("bar", true)');
  await p.run('lyricsTranslateEnglish(playbackLyricsView.data)'); await settle();
  p.run('renderLyricsEverywhere(2)');
  assert.equal(p.nodes.get('#bar-lyric-now').textContent,'你好');
  assert.equal(p.nodes.get('#bar-lyric-next').textContent,'Hello');
  const posts=()=>p.requests.filter(r=>String(r.url).includes('/api/lyrics/translate')).length;
  const before=posts();
  await p.run('lyricsTranslateEnglish(playbackLyricsView.data)'); await settle();
  assert.equal(posts(),before);  // once per song
});


test('fork v90: karaoke estimates word timing for line-timed lyrics, keeps real timing, and can be switched off', async () => {
  const p=page({storage:{'tagcast-lyrics-karaoke':'true'}}); await settle();
  p.run('globalThis.line={text:"你好 world",start:10,end:14}');
  const words=p.json('lyricsKaraokeEstimate(line)');
  assert.deepEqual(words.map(w=>w.text),['你','好',' ','world']);
  assert.equal(p.run('lyricsKaraokeEstimate(line).est'),true);
  assert.equal(words[0].start,10);
  for(let i=1;i<words.length;i++) assert.equal(words[i].start,words[i-1].end);
  assert.ok(words.at(-1).end<=14 && words.at(-1).end>words[0].start);
  assert.equal(p.run('lyricsKaraokeEstimate({text:"x",start:5,end:5})'),null);
  assert.equal(p.run('lyricsKaraokeEstimate({text:"  ",start:5,end:9})'),null);
  p.run('globalThis.data={timed:true,lines:[{text:"你好",start:1,end:3},{text:"real",start:3,end:5,words:[{text:"real",start:3,end:4}]}]}');
  p.run('lyricsKaraokeApply(data)');
  assert.equal(p.run('data.lines[0].words.est'),true);
  assert.equal(p.run('data.lines[1].words.length'),1);  // real timing stays
  assert.equal(p.run('data.lines[1].words.est'),undefined);
  assert.match(p.run('lyricsKaraokeHtml(data.lines[1])'),/^<span class="kar-line"><span class="kar-word" data-s="3" data-e="4">real<\/span><\/span>$/);
  assert.equal(p.run('playbackLyricWords(data.lines[0]).length'),2);  // the large view takes estimated words too
  p.run('lyricsEverywhereSet("karaokereal", true)'); p.run('lyricsKaraokeApply(data)');
  assert.equal(p.run('data.lines[0].words'),undefined);  // real timing only: no estimates
  assert.equal(p.run('data.lines[1].words.length'),1);
  p.run('lyricsEverywhereSet("karaoke", false)');
  assert.equal(p.run('lyricsKaraokeHtml(data.lines[1])'),'');
});

test('fork v90: karaoke lines join the song at its position and start again after a seek or pause', async () => {
  const p=page({storage:{'tagcast-lyrics-karaoke':'true'}}); await settle();
  p.run(`globalThis.vars={}; globalThis.cls=new Set(); globalThis.kline={classList:{remove:c=>cls.delete(c),add:c=>cls.add(c),toggle:(c,on)=>on?cls.add(c):cls.delete(c)},offsetWidth:0,
    querySelectorAll:()=>[{dataset:{s:"12",e:"13"},style:{setProperty:(k,v)=>{vars[k]=v;}}}]}`);
  p.run('lyricsKaraokeStart(kline, 12.5, false)');
  assert.equal(p.run('vars["--kd"]'),'-0.500s');  // a negative delay joins the word half way
  assert.equal(p.run('vars["--kt"]'),'1.000s');
  assert.equal(p.run('cls.has("kar-run") && !cls.has("kar-paused")'),true);
  p.run('lyricsKaraokeStart(kline, 11, true)');
  assert.equal(p.run('vars["--kd"]'),'1.000s');
  assert.equal(p.run('cls.has("kar-paused")'),true);
});

test('fork v90: the lyrics card size is remembered and defaults to medium', async () => {
  assert.equal(page().run('lyricsEverywhere.cardSize'),1);
  assert.equal(page({storage:{'tagcast-lyrics-cardsize':'2'}}).run('lyricsEverywhere.cardSize'),2);
  assert.equal(page({storage:{'tagcast-lyrics-cardsize':'9'}}).run('lyricsEverywhere.cardSize'),1);
  const p=page({storage:{'tagcast-lyrics-karaoke':'true'}}); await settle();
  p.run('globalThis.ln={text:"你好",start:1,end:3,tr:"Hello"}; lyricsKaraokeApply({timed:true,lines:[ln]})');
  assert.match(p.run('headerLyricInner(ln,true,true)'),/^<span class="kar-line">.*<\/span><small class="header-lyric-tr">Hello<\/small>$/);
  assert.equal(p.run('headerLyricInner(ln,true,false)'),'你好<small class="header-lyric-tr">Hello</small>');
});

test("fork v96: a wishlist row has its own Remove button, away from Search as…", async () => {
  const p = page();
  const items = [{id: "w1", title: "Shakespeare Science", artist: "Jus Allah", album: "", kind: "album", tries: 3, note: "x", next_try: 1},
    {id: "w2", title: "Other", artist: "Someone", album: "", kind: "song", tries: 1, note: "y", next_try: 1}];
  p.run(`state.screen = "downloads"; downloadsView.tab = "missing"; missingView.sub = "wishlist";
    missingView.wishlist = {items: ${JSON.stringify(items)}, found: [], every_days: 3}; render()`);
  await settle();
  const html = p.run("wishlistHtml()");
  assert.match(html, /data-wishlist="remove-one" data-wish-id="w1"[^>]*>Remove</);
  const searchasIdx = html.indexOf('data-wishlist="searchas-open" data-wish-id="w1"');
  const removeIdx = html.indexOf('data-wishlist="remove-one" data-wish-id="w1"');
  assert.ok(removeIdx > searchasIdx + 80, "Remove sits well apart from Search as…, not right beside it");
  let removed;
  p.setFetch((url, options) => { removed = JSON.parse(options.body); return {ok: true, json: async () => ({items: [items[1]], found: [], every_days: 3})}; });
  await p.click({"#downloads-page": {}, "[data-wishlist]": {dataset: {wishlist: "remove-one", wishId: "w1"}}});
  assert.deepEqual(removed, {ids: ["w1"]});
  assert.equal(p.json("missingView.wishlist.items.length"), 1);
});

test('fork v91: a wishlist row offers Search as… and a one-click credit suggestion', async () => {
  const p=page(); await settle();
  p.run('globalThis.row={id:"w1",title:"Shakespeare Science",artist:"Jus Allah",album:"",kind:"album",tries:3,note:"x",next_try:1}');
  let html=p.run('wishlistSearchAsHtml(row)');
  assert.match(html,/data-wishlist="searchas-open" data-wish-id="w1"/);
  assert.doesNotMatch(html,/data-wishlist="suggest"/);
  assert.doesNotMatch(html,/wish-sa-artist/);
  p.run('row.suggest="Poetic Death"; missingView.searchAs="w1"');
  html=p.run('wishlistSearchAsHtml(row)');
  assert.match(html,/data-wishlist="suggest"[^>]*data-wish-artist="Poetic Death"[^>]*data-wish-title="Shakespeare Science"/);
  assert.match(html,/id="wish-sa-artist"[^>]*value="Poetic Death"/);
  assert.match(html,/id="wish-sa-title"[^>]*value="Shakespeare Science"/);
});

test('fork v91: Skip duplicates keeps the first copy of a song only repeated inside the list', async () => {
  const p=page(); await settle();
  p.run(`uploaderView.data = {rows: [{id:"a",name:"01 - Flow.mp3"},{id:"b",name:"06 - Flow.mp3"},{id:"c",name:"09 - Flow.mp3"},{id:"d",name:"02 - Kems.mp3"}]};
    uploaderView.dupes = {
      a: [{where:"folder",name:"06 - Flow.mp3"},{where:"folder",name:"09 - Flow.mp3"}],
      b: [{where:"folder",name:"01 - Flow.mp3"},{where:"folder",name:"09 - Flow.mp3"}],
      c: [{where:"folder",name:"01 - Flow.mp3"},{where:"folder",name:"06 - Flow.mp3"}],
      d: [{where:"ibroadcast",title:"Kem's Theme (Intro)"}]}`);
  assert.deepEqual(JSON.parse(p.run("JSON.stringify(uploaderSkipIds().sort())")),["b","c","d"]);
});

test('fork v91: YouTube settings offer yt-dlp update and optional sign-in cookies', async () => {
  const p=page(); await settle();
  p.run('youtubeView.status = {enabled:true, installed:true, version:"2025.1.1", cookies_browser:"firefox", cookies_file:"", cookies_ok:true, browsers:["firefox","edge","chrome"], updating:false, update_note:"yt-dlp is up to date (2025.1.1)"}');
  const html=p.run("youtubeSettingsHtml()");
  assert.match(html,/data-youtube="update"/);
  assert.match(html,/<option value="firefox" selected>firefox<\/option>/);
  assert.match(html,/data-youtube-cookies="file"/);
  assert.match(html,/Cookies are used for YouTube downloads/);
  assert.match(html,/up to date/);
  p.run('youtubeView.status.updating = true');
  assert.match(p.run("youtubeSettingsHtml()"),/data-youtube="update" disabled>Updating yt-dlp…/);
});

test('fork v91: clicking an Upload row opens a tag popup; several files show <keep>; Previous/Next stage your typing', async () => {
  const p=page(); await settle();
  p.run(`uploaderView.data = {settings: {folder: "", genres: []}, genres: ["Hip Hop"], failed: [], progress: null, connected: true, last_upload: 0, scanned: 1,
    rows: [{id:"a",name:"01 - Kems Theme.mp3",folder:"",title:"Kems Theme",artist:"1200 Techniques",album_artist:"",album:"Consistency Theory",track_no:1,disc:1,year:"",genre:"Hip Hop",has_cover:false,format:"mp3",size:1000,created:1700000000,editable:true},
           {id:"b",name:"02 - B-Boy.mp3",folder:"",title:"B-Boy",artist:"1200 Techniques",album_artist:"",album:"Consistency Theory",track_no:2,disc:1,year:"",genre:"Hip Hop",has_cover:true,format:"mp3",size:2000,created:1700000000,editable:true}]};
    uploaderView.sel = new Set(["a"]); uploaderView.pop = true; uploaderView.popDraft = {};`);
  let html = p.run("uploaderPopupHtml()");
  assert.match(html, /01 - Kems Theme\.mp3/);
  assert.match(html, /data-uploader-pop="title" maxlength="300" value="Kems Theme"/);
  assert.match(html, /1 of 2/);
  assert.match(html, /data-uploader="pop-prev" disabled/);
  assert.doesNotMatch(html, /data-uploader="pop-next" disabled/);
  p.run('uploaderView.sel = new Set(["a","b"])');
  html = p.run("uploaderPopupHtml()");
  assert.match(html, /2 files selected/);
  assert.match(html, /data-uploader-pop="title"[^>]*placeholder="&lt;keep&gt;"/);
  assert.match(html, /data-uploader-pop="artist" maxlength="300" value="1200 Techniques"/);
  p.run('uploaderView.sel = new Set(["a"]); uploaderView.popDraft = {album: "Choose One"}; uploaderPopGo(1)');
  assert.equal(p.run('[...uploaderView.sel].join()'), "b");
  assert.equal(p.run('uploaderView.edits.get("a").album'), "Choose One");
  assert.equal(p.run('uploaderView.edits.has("b")'), false);
  p.run('uploaderView.pop = false');
  assert.equal(p.run("uploaderPopupHtml()"), "");
});

test('fork v91: the Track numbers page lists outcomes and the Upload tools no longer auto-number by order', async () => {
  const p=page(); await settle();
  p.run('state.mode = "live"; state.connection.connected = true');
  p.run(`trackNumbersView.data = {running:false, paused:false, message:"", progress:null, jobs:[{album_id:"1",artist:"Kems",album:"Choose One",status:"numbered",source:"MusicBrainz",note:"9 of 9 songs numbered."}],
    counts:{numbered:1,none:2}, total:4, remaining:1, review:[{album_id:"7",artist:"A",album:"B",missing:["Intro"],source:"Discogs"}], review_count:1, discogs:false}`);
  p.run("renderTrackNumbers()");
  const html=p.nodes.get('#track-numbers-content').innerHTML;
  assert.match(html,/id="tn-run"/);
  assert.match(html,/id="tn-retry"/);
  assert.match(html,/Numbered<\/span>|pill">Numbered/);
  assert.match(html,/Not on that release: Intro/);
  assert.match(html,/Discogs is off/);
  assert.doesNotMatch(p.run("uploaderToolsHtml()"),/Auto-number/);
});

test('fork v92: Queue missing skips what you have or queued; albums queue together; the queue shows an ETA', async () => {
  const p = livePage(); await settle();
  const t = (title, status, extra = {}) => ({source: "netease", id: title, title, artists: ["A"], album: "Alb", status, ...extra});
  const tracks = [t("New one", "new"), t("Have", "have"), t("Before", "downloaded"), t("Queued", "new", {queued: "queued"}), t("Folder", "folder", {on_disk: "x.mp3"}), t("Karaoke (Instrumental)", "new"), t("Unmarked", undefined)];
  assert.deepEqual(JSON.parse(JSON.stringify(p.run(`galaxyMissing(${JSON.stringify(tracks)}).map(x => x.title)`))), ["New one", "Unmarked"]);
  const mixed = [{title: "b2", album: "B", track_no: 2}, {title: "a1", album: "A", track_no: 1}, {title: "b1", album: "B", track_no: 1}];
  assert.deepEqual(JSON.parse(JSON.stringify(p.run(`galaxyByAlbum(${JSON.stringify(mixed)}).map(x => x.title)`))), ["a1", "b1", "b2"]);
  p.run(`downloadsView.galaxy = {api: {used: 49, quota: 49, wait: 204}, paused: false, running: true}; downloadsView.queue = Array.from({length: 98}, (_, i) => ({id: "q" + i, state: "queued", payload: {}, source: "galaxy"}))`);
  assert.match(p.run("galaxyStatusHtml()"), /waiting 204 s for the API limit · about 15 min left at this limit/);
});

test('fork v92: a lyrics card says why a song is not stored and offers Save now', async () => {
  const p = livePage(); await settle();
  p.run(`player.queue = [{id: "9", title: "T", artist: "A"}]; player.index = 0; lyricsEverywhere.saved = new Set(); lyricsEverywhere.reasons = {"9": "needs iBroadcast Premium"}; lyricsEverywhere.pending = {"9": {}}`);
  const html = p.run(`headerLyricsSource({source: "lrclib"})`);
  assert.match(html, /Not stored in iBroadcast \(needs iBroadcast Premium\)/);
  assert.match(html, /data-lyrics-save-now="9"/);
  p.run(`lyricsEverywhere.saved.add("9")`);
  const saved = p.run(`headerLyricsSource({source: "lrclib"})`);
  assert.match(saved, /Saved in iBroadcast/);
  assert.doesNotMatch(saved, /Save now/);
});

test('fork v94: the Galaxy page has a Try YouTube first box that is remembered', async () => {
  const p = livePage(); await settle();
  assert.equal(p.run("galaxyYoutubeFirst()"), false);
  p.run(`localStorage.setItem("tagcast.galaxyYoutubeFirst", "1")`);
  assert.equal(p.run("galaxyYoutubeFirst()"), true);
  p.run(`galaxyView.data = {mode: "search", query: "x", tracks: [{source: "netease", id: "1", title: "T", artists: ["A"], album: "B", status: "new"}], albums: []}; galaxyView.cards = null; galaxyView.cardFilter = "all"`);
  assert.match(p.run("galaxyResultsHtml()"), /data-galaxy-ytfirst checked> Try YouTube first/);
});

test("fork v95: albums, EPs and singles are grouped, singles fold into one bar, and chips show one kind", async () => {
  const p = page();
  p.run(`const singles = [1, 2].map(n => ({id: 90 + n, artist: "Connor Price", name: "Single " + n, year: 2024, color: colors[0],
      tracks: [{id: (90 + n) * 100, title: "Single " + n, artist: "Connor Price", year: 2024, genre: "Hip Hop", track: 1, length: 150}]}));
    useLocal([...demoLibrary(), ...singles], "demo"); render()`);
  await settle();
  const kinds = p.json("filteredAlbums().map(releaseKind)");
  assert.ok(kinds.includes("single") && kinds.includes("album"), JSON.stringify(kinds));
  assert.deepEqual(kinds, [...kinds].sort((a, b) => ({album: 0, ep: 1, single: 2})[a] - ({album: 0, ep: 1, single: 2})[b]));
  p.run("state.singlesOpen = false; render()");
  assert.ok(p.json("shownAlbums().every(a => releaseKind(a) !== 'single')"));
  assert.match(p.nodes.get("#albums").innerHTML, /data-singles-toggle aria-expanded="false">▸ Singles \(\d+\)/);
  await p.click({"[data-singles-toggle]": {}});
  assert.equal(p.run("state.singlesOpen"), true);
  assert.match(p.nodes.get("#albums").innerHTML, /▾ Singles/);
  assert.match(p.nodes.get("#release-kinds").innerHTML, /data-release-kind="single"/);
  await p.click({"[data-release-kind]": {dataset: {releaseKind: "single"}}});
  assert.ok(p.json("filteredAlbums().length > 0 && filteredAlbums().every(a => releaseKind(a) === 'single')"));
  assert.match(p.nodes.get("#results-count").textContent, /singles?/);
  assert.doesNotMatch(p.nodes.get("#albums").innerHTML, /release-group-title/);
  assert.equal(p.json("[1, 3, 4, 6, 7].map(n => releaseKind({track_count: n})).join()"), "single,single,ep,ep,album");
});

test('fork v96: YouTube settings have a SpotSaver back-up checkbox, on unless turned off', async () => {
  const p=page(); await settle();
  p.run('youtubeView.status = {enabled:true, installed:true, version:"2026.1.1", cookies_browser:"", cookies_file:"", cookies_ok:false, browsers:["firefox"], updating:false, update_note:"", spotsaver:true}');
  assert.match(p.run("youtubeSettingsHtml()"),/data-youtube-spotsaver checked> If yt-dlp fails or hangs, try SpotSaver/);
  p.run('youtubeView.status.spotsaver = false');
  assert.doesNotMatch(p.run("youtubeSettingsHtml()"),/data-youtube-spotsaver checked>/);
});

test("fork v109: the settings-file card shows a restore preview before anything is written", async () => {
  const p = page(); await settle();
  assert.match(p.run("settingsFileCardHtml()"), /href="\/api\/backup\/export"[\s\S]*Restore from file/);
  p.run(`settingsFileView.data = "x"; settingsFileView.preview = {made: "2026-11-19 00:30:00", fork: "v109", changes: 1,
    files: [{file: "wishlist.json", status: "changed", now: "1 wished for", backup: "2 wished for"}, {file: "youtube.json", status: "same", now: "", backup: ""}]}`);
  const html = p.run("settingsFileCardHtml()");
  assert.match(html, /1 file changes/);
  assert.match(html, /wishlist\.json[\s\S]*now: 1 wished for · backup: 2 wished for/);
  assert.match(html, /data-settings-file="restore"/);
  const requests = [];
  p.setFetch((url, options) => { requests.push(url); return {ok: true, json: async () => ({message: "Restoring 1 settings files. Tagcast is restarting…", restarting: true})}; });
  await p.click({"[data-settings-file]": {dataset: {settingsFile: "restore"}}});
  assert.ok(requests.includes("/api/backup/restore"));
  assert.match(p.run("settingsFileCardHtml()"), /Tagcast is restarting/);
});

test("fork v109: the fingerprint card offers install, then fingerprinting, then shows progress", async () => {
  const p = page(); await settle();
  p.run(`fingerprintView.data = {installed: false, installing: false, library_total: 100, done: 0, failed: 0, running: false}`);
  assert.match(p.run("fingerprintCardHtml()"), /data-fingerprint="install"[^>]*>Install fpcalc/);
  p.run(`fingerprintView.data = {installed: true, library_total: 100, done: 0, failed: 0, running: false}`);
  assert.match(p.run("fingerprintCardHtml()"), /data-fingerprint="start"[^>]*>Fingerprint my library/);
  p.run(`fingerprintView.data = {installed: true, library_total: 100, done: 40, failed: 0, running: true, progress: {done: 10, total: 60, current: "Song"}}`);
  const html = p.run("fingerprintCardHtml()");
  assert.match(html, /10 of 60 \(17%\) · Song/);
  assert.match(html, /data-fingerprint="stop"/);
  p.run(`fingerprintView.data = {installed: true, library_total: 100, done: 97, failed: 3, running: false}`);
  assert.match(p.run("fingerprintCardHtml()"), /97 of 100 library songs fingerprinted, 3 couldn't be read[\s\S]*|Retry the 3 that failed/);
});

test("v111: From a page has a flip button per row and a Flip ticked/all button", () => {
  const p = page();
  p.run(`pagelistView.job = {id: "j", state: "done", done: 2, total: 2, source: "x", items: [
    {id: "0", artist: "Dance With Me", album: "112", year: "", raw: "r", state: "ok", status: "new", you_have: [], cover: ""},
    {id: "1", artist: "A", album: "B", year: "", raw: "r", state: "checking", status: "", you_have: [], cover: ""}]};
    pagelistView.picked = new Set()`);
  let html = p.run("pagelistHtml()");
  assert.match(html, /data-pagelist-flip="0"/);
  assert.doesNotMatch(html, /data-pagelist-flip="1"/);
  assert.match(html, /Flip title \/ artist on all/);
  assert.match(html, /<b>112<\/b> <span class="muted">by<\/span> Dance With Me/);
  p.run(`pagelistView.picked = new Set(["0"])`);
  assert.match(p.run("pagelistHtml()"), /Flip title \/ artist on 1 ticked/);
});

test("v114: an active row shows percent, speed and a Reset button; a stuck one says so", () => {
  const p = page();
  const row = p.run(`downloadsCompactCellHtml({id: "x1", state: "active", source: "galaxy", kind: "song", title: "Song", artist: "A", payload: {},
    step: 1, progress: 45.4, speed: 1.2, eta: 130, idle: 75, resets: 2}, i => "Step 2/5 · Downloading", () => "active")`);
  assert.match(row, /45% · 1\.20 MB\/s · 2 min 10 s left/);
  assert.match(row, /no data for 1 min 15 s/);
  assert.match(row, /reset 2×/);
  assert.match(row, /data-galaxy-control="reset" data-id="x1"/);
  const quiet = p.run(`downloadsCompactCellHtml({id: "x2", state: "queued", source: "galaxy", kind: "song", title: "S", artist: "A", payload: {}}, i => "Waiting", () => "queued")`);
  assert.doesNotMatch(quiet, /data-galaxy-control="reset"/);
  assert.doesNotMatch(quiet, /MB\/s/);
});

test("v114: Finding sources has pause, stop, source switches and a restored note", () => {
  const p = page();
  p.run(`downloadsView.finding = [{id: "j", name: "Artist", state: "running", done: 1, total: 4, current: "Song: searching Galaxy…", log: []}];
    downloadsView.search = {paused: false, skipped: ["galaxy"], restored: 0, sources: ["galaxy", "bandcamp", "soulseek", "youtube", "soundcloud", "spotify"]}`);
  let html = p.run("downloadsFindingHtml()");
  assert.match(html, /data-search-control="pause"/);
  assert.match(html, /data-search-control="stop"/);
  assert.match(html, /data-search-source="galaxy"\s*>/);              // Galaxy is switched off: not checked
  assert.match(html, /data-search-source="bandcamp" checked/);
  assert.match(html, /Looking…/);
  p.run(`downloadsView.search = {...downloadsView.search, paused: true, restored: 5}`);
  html = p.run("downloadsFindingHtml()");
  assert.match(html, /data-search-control="resume"/);
  assert.match(html, /Restored 5 searches from before Tagcast closed/);
  assert.match(html, /Paused/);
  p.run(`downloadsView.finding = []; downloadsView.search = {paused: false, skipped: [], restored: 0, sources: []}`);
  assert.equal(p.run("downloadsFindingHtml()"), "");
  p.run(`downloadsView.search = {paused: false, skipped: ["galaxy"], restored: 0, sources: ["galaxy"]}`);
  assert.match(p.run("downloadsFindingHtml()"), /data-search-source="galaxy"/);   // a switched-off source stays visible to switch back on
});

test("fork v115: the vinyl device has a tonearm that follows the song and rests when paused", async () => {
  const p = page({storage: {"tagcast-look": "classic"}}); await settle();
  const svg = p.run('pdSvg("vinyl", "https://x.test/a.jpg", "t1")');
  assert.match(svg, /class="pd-tonearm"/);
  assert.match(svg, /class="a-spin slow"/, "the record turns behind the sleeve");
  assert.match(svg, /https:\/\/x\.test\/a\.jpg/, "the sleeve carries the album cover");
  p.run('psState.big = "vinyl|x"; psState.mini = ""');
  p.run('globalThis.__slot = document.querySelector("#ps-big") || {style: {setProperty(k, v) { globalThis.__arm = [k, v]; }}}');
  const css = require("node:fs").readFileSync(require("node:path").join(__dirname, "../src/tagcast/static/player-devices.css"), "utf8");
  assert.match(css, /\.ps-playing \.pd \.pd-tonearm\{transform:rotate\(var\(--vinyl-arm,0deg\)\)/);
  assert.match(css, /prefers-reduced-motion[\s\S]*\.pd \.pd-tonearm/);
});

test("fork v115: the three added visualizer presets are plain functions Butterchurn accepts", async () => {
  const p = page({storage: {"tagcast-look": "classic"}}); await settle();
  const names = p.json("Object.keys(bvExtraPresets())");
  assert.deepEqual(names, ["Tagcast · Ember Tunnel", "Tagcast · Kaleido Bloom", "Tagcast · Stereo Vectorscope"]);
  for (const name of names) {
    const preset = p.run(`typeof bvExtraPresets()[${JSON.stringify(name)}].frame_eqs`);
    assert.equal(preset, "function", name);
  }
  assert.equal(p.run('bvExtraPresets()["Tagcast · Kaleido Bloom"].shapes.length'), 4, "all four shape slots are present");
  const state = p.json('(() => { const e = bvExtraPresets()["Tagcast · Ember Tunnel"]; const s = e.init_eqs({}); s.time = 1; s.bass_att = 1.5; s.bass = 1.2; s.mid_att = 1; s.treb_att = 1; return Object.keys(e.frame_eqs(s)).includes("rot") && Number.isFinite(s.zoom); })()');
  assert.equal(state, true);
});

test("fork v115: Similar in your library follows the saved source and renders plain English", async () => {
  const p = page({storage: {"tagcast-look": "classic"}}); await settle();
  assert.equal(p.run("lookup.discoverSource"), "listenbrainz");
  p.run('applyDiscoverSettings({discover_source: "lastfm"})');
  assert.equal(p.run("lookup.discoverSource"), "lastfm");
  p.run('applyDiscoverSettings({discover_lastfm: false})');
  assert.equal(p.run("lookup.discoverSource"), "local", "the older on/off flag still maps");
  assert.equal(p.run('discoverSourceLabel("listenbrainz")'), "ListenBrainz");
  assert.equal(p.run('discoverSourceLabel("local")'), "Your library");
  assert.equal(p.run('discoverText("discover.introListenBrainz", {artist: "Björk"})'),
    "Albums in your library by artists related to Björk on ListenBrainz. Ratings choose an album for each artist.");
  assert.equal(p.run('discoverHtml("library.open.album", {name: "<b>x</b>"})'), "Open album &lt;b&gt;x&lt;/b&gt;");
  assert.match(p.run("$('#settings-content')?.innerHTML || ''") + p.run("String(typeof renderSettingsContent)"), /function|Similar music/);
});

test("fork v115: trash review text, counts and page check", async () => {
  const p = page({storage: {"tagcast-look": "classic"}}); await settle();
  assert.equal(p.run('trashText("trashEmpty.count", {count: 1})'), "1 track in iBroadcast trash");
  assert.equal(p.run('trashText("trashEmpty.count", {count: 1234})'), "1,234 tracks in iBroadcast trash");
  assert.equal(p.run('trashText("trashEmpty.page", {start: 1, end: 50, total: 120})'), "1–50 / 120");
  const ok = '{count: 1, offset: 0, limit: 50, review: "abcdefghijklmnopqrstuvwxyz", digest: "' + "a".repeat(64) + '", tracks: [{id: "5", title: "T", artist: "A", album: "B"}]}';
  assert.equal(p.run(`validEmptyTrashPage(${ok})`), true);
  assert.equal(p.run(`validEmptyTrashPage({...${ok}, limit: 10})`), false);
  assert.equal(p.run(`validEmptyTrashPage({...${ok}, tracks: []})`), false);
  assert.equal(p.run(`validEmptyTrashPage({...${ok}, tracks: [{id: "0", title: "", artist: "", album: ""}]})`), false);
  assert.match(p.run("emptyTrashPanel()"), /Review iBroadcast trash…/);
  assert.match(p.run('emptyTrashHistoryMarkup({emptyTrash: {count: 3}, status: "saved", created: "2026-11-23T10:00:00Z", error: ""})'), /3 tracks removed from iBroadcast trash/);
});

test("fork v115: track list comparison compares by position and stages explicit corrections only", async () => {
  const p = page({storage: {"tagcast-look": "classic"}}); await settle();
  const diff = (a, b) => p.json(`trackComparisonDifferences(${JSON.stringify(a)}, ${JSON.stringify(b)})`);
  const full = {title: "Song", disc: 1, number: "1", length: 200, artist: "A"};
  assert.deepEqual(diff(full, {...full}), []);
  assert.deepEqual(diff(full, null), ["unpaired"]);
  assert.deepEqual(diff(full, {...full, title: "Other"}), ["titleDiff"]);
  assert.deepEqual(diff(full, {...full, length: 201.5}), [], "two seconds or less is not flagged");
  assert.deepEqual(diff(full, {...full, length: 210}), ["durationDiff"]);
  assert.deepEqual(diff(full, {...full, number: "2"}), ["positionDiff"]);
  assert.ok(diff(full, {...full, length: 0}).includes("unknown"));
  assert.equal(p.run('comparisonText("trackComparison.count", {count: 3})'), "trackComparison.count", "unknown keys fall back to the key");
  assert.equal(p.run('draftTextVars("comparisonDraft.count", {count: 2})'), "Tracks with corrections: 2");
  const patch = p.json(`(() => { const original = {artist: "Artist", credits: []};
    return comparisonArtistPatch(original, {artist_credits: [{name: "artist"}, {name: "Guest", phrase: "feat."}]}); })()`);
  assert.equal(patch.artist, undefined, "a case-only change to the main artist is not a rename");
  assert.equal(patch.credits.length, 1);
  assert.equal(patch.credits[0].name, "Guest");
});

test('fork v125: the Activity page can copy the Claude digest and shows the log-sync panel', async () => {
  const p = livePage(); await settle();
  p.setFetch(url => ({ok: true, text: async () => "# Tagcast digest", json: async () => url.startsWith("/api/logsync")
    ? {on: false, repo: "", has_token: false, last: "", error: ""}
    : {entries: [], latest: 0, file: "", categories: {}, summary: []}}));
  p.run('showActivity("", "")'); await settle(); await settle();
  const html = p.nodes.get('#activity-content').innerHTML;
  assert.match(html, /data-activity-copy/);
  assert.match(html, /Send logs to Claude · off/);
  assert.doesNotMatch(html, /type="password"[^>]*value=/);
});

test('fork v125: typing in the log-sync panel survives the live refresh', async () => {
  const p = livePage(); await settle();
  p.setFetch(url => ({ok: true, text: async () => "", json: async () => url.startsWith("/api/logsync")
    ? {on: false, repo: "", has_token: false, last: "", error: ""}
    : {entries: [], latest: 0, file: "", categories: {}, summary: []}}));
  p.run('showActivity("", "")'); await settle(); await settle();
  p.run('activityView.draft = {repo: "me/tagcast-logs", token: "abc"}; activityView.syncOpen = true; renderActivity()');
  const html = p.nodes.get('#activity-content').innerHTML;
  assert.match(html, /<details class="act-sync" open>/);
  assert.match(html, /value="me\/tagcast-logs"/);
  assert.match(html, /class="secret-field"[^>]*value="abc"/);
});

test('fork v126: Send now shows a busy state and the last page list can be reopened', async () => {
  const p = livePage(); await settle();
  p.setFetch(url => ({ok: true, text: async () => "", json: async () => url.startsWith("/api/logsync")
    ? {on: true, repo: "me/r", has_token: true, last: "", error: ""}
    : url.startsWith("/api/pagelist/latest") ? {id: "abc", source: "x.test", total: 3}
    : {entries: [], latest: 0, file: "", categories: {}, summary: []}}));
  p.run('showActivity("", "")'); await settle(); await settle();
  p.run('activityView.sending = true; renderActivity()');
  assert.match(p.nodes.get('#activity-content').innerHTML, /data-logsync="send" disabled>Sending…/);
  assert.match(p.run('pagelistLastHtml()') || "", /^$|data-pagelist-open-last/);
});

test('fork v127: the Discography header shows genre and the most popular album with one click to get it', async () => {
  const p = livePage(); await settle();
  const html = p.run(`(() => {
    discographyView.genres = {genres: ["Hip-Hop", "Rap"], source: "Apple"};
    discographyView.top = {songs: [{title: "A", album: "Big Album", status: "missing"}, {title: "B", album: "Big Album", status: "have"}, {title: "C", album: "Other", status: "have"}]};
    return discographyGuestHtml();
  })()`);
  assert.match(html, /Genre: Hip-Hop, Rap \(Apple\)/);
  assert.match(html, /Most popular album: <b>Big Album<\/b>/);
  assert.match(html, /data-discography="get-top-album" data-discography-title="Big Album"/);
  const have = p.run(`(() => { discographyView.top = {songs: [{title: "A", album: "Big Album", status: "have"}]}; return discographyGuestHtml(); })()`);
  assert.match(have, /You have it/);
  assert.doesNotMatch(have, /get-top-album/);
});

test('fork v127: a Maybe-the-same album carries a pill naming your album', async () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../src/tagcast/static/discography.js'), 'utf8');
  assert.match(src, /Maybe the same as/);
  assert.match(src, /Same songs as/);
});

test("fork v130: similar albums list pairs, merge the smaller into the bigger, and remember Not the same", async () => {
  const p = livePage(); await settle(); mergeFrontendFixture(p);
  const pair = {key: "7~alpha~alphb", why: "Very similar names", artist: "Artist 7",
    albums: [{id: "11", name: "Alpha", year: 2020, disc: 1, track_count: 3}, {id: "22", name: "Alphb", year: 2020, disc: 1, track_count: 9}]};
  const posts = [];
  p.setFetch((url, options) => { posts.push({url, body: JSON.parse(options.body)}); return {ok: true, json: async () => url.endsWith('/scan') ? {pairs: [pair, {...pair, key: "7~x~y"}], total: 2} : {ok: true}}; });
  p.run('var mergeCalls = []; startAlbumMerge = (s, t) => mergeCalls.push([s, t])');
  await p.click({'[data-album-similar-open]': {}});
  assert.equal(p.nodes.get('#album-similar').open, true);
  const html = p.nodes.get('#album-similar-content').innerHTML;
  assert.match(html, /Merge into “Alphb”…/);   // the album with more songs keeps its name
  assert.match(html, /keeps its name/);
  await p.click({'[data-similar-merge]': {dataset: {similarMerge: '0'}}});
  assert.deepEqual(p.json('mergeCalls'), [['11', '22']]);
  assert.equal(p.json('albumSimilar.pairs.length'), 1);
  await p.click({'[data-similar-no]': {dataset: {similarNo: '0'}}});
  assert.equal(p.json('albumSimilar.pairs.length'), 0);
  assert.deepEqual(posts.at(-1), {url: '/api/albums/similar/dismiss', body: {key: '7~x~y'}});
  assert.match(p.nodes.get('#album-similar-content').innerHTML, /No similar albums found/);
});

test("fork v130: Galaxy artist albums show a status, only missing ones start ticked, one button queues the ticked ones", async () => {
  const p = livePage(); await settle();
  const t = (id, album, status) => ({source: "netease", id, title: "T" + id, artists: ["A"], album, status, track_no: 1});
  const data = {mode: "artist", query: "A", albums: [{name: "Full", songs: 2, source: "netease", pic_id: ""}, {name: "Part", songs: 2, source: "netease", pic_id: ""}, {name: "None", songs: 2, source: "netease", pic_id: ""}],
    tracks: [t("1", "Full", "have"), t("2", "Full", "have"), t("3", "Part", "have"), t("4", "Part", "new"), t("5", "None", "new"), t("6", "None", "new")]};
  p.run(`galaxyView.data = ${JSON.stringify(data)}; galaxyView.cards = null; galaxyView.cardFilter = "all"; galaxyView.albumTicks = new Map(); downloadsView.tab = "galaxy"`);
  assert.deepEqual(p.json('["Full", "Part", "None"].map(galaxyAlbumStatus)'), ["have", "partly", "missing"]);
  assert.deepEqual(p.json('["Full", "Part", "None"].map(galaxyAlbumTicked)'), [false, false, true]);
  let html = p.run("galaxyResultsHtml()");
  assert.match(html, /Download selected albums \(1\)/);
  assert.match(html, /data-galaxy-album-tick="None" checked/);
  assert.doesNotMatch(html, /data-galaxy-album-tick="Full" checked/);
  assert.doesNotMatch(html, /data-galaxy-album-tick="Part" checked/);
  await p.change({matches: s => s === "[data-galaxy-album-tick]", dataset: {galaxyAlbumTick: "Part"}, checked: true});
  assert.match(p.run("galaxyResultsHtml()"), /Download selected albums \(2\)/);
  const asked = [];
  p.setFetch((url, options) => {
    const body = options?.body ? JSON.parse(options.body) : {};
    if (url === "/api/galaxy/album") { asked.push(body.album); return {ok: true, json: async () => ({found: true, album_artist: "A", tracks: [t("9", body.album, "new")]})}; }
    if (url === "/api/galaxy/add") return {ok: true, json: async () => ({queued: 1, held: 0, skipped: 0})};
    return {ok: true, json: async () => ({queue: [], held: [], jobs: [], history: [], api: {used: 0, quota: 45, wait: 0}, running: true})};
  });
  await p.click({"#downloads-page": {}, "[data-galaxy-albums-selected]": {}});
  await settle();
  assert.deepEqual(asked, ["Part", "None"]);   // in list order; the album you already have is never asked for
});

test("fork v131: Split a long video shows the planned cuts, lets you untick one, and queues the rest", async () => {
  const p = livePage(); await settle();
  p.run(`vsplitView.plan = {id: "p1", state: "ready", album: "Fish Market", album_artist: "Chali 2na", duration: 360, gaps: 2, crosscheck: true, cuts: [
    {title: "Intro", start: 0, source: "anchor", on: true, length: 60, hint: null},
    {title: "Song A", start: 60, source: "gap", on: true, length: 120, hint: 100},
    {title: "Song B", start: 180, source: "guess", on: true, length: 120, hint: null}]}`);
  const html = p.run("videoSplitHtml()");
  assert.match(html, /found a quiet gap/);
  assert.match(html, /guessed/);
  assert.match(html, /value="1:00"/);
  assert.match(html, /Split into 3 tracks/);
  await p.change({matches: s => s === "[data-vsplit-on]", dataset: {vsplitOn: "2"}, checked: false});
  assert.match(p.run("videoSplitHtml()"), /Split into 2 tracks/);
  await p.change({matches: s => s === "[data-vsplit-start]", dataset: {vsplitStart: "1"}, value: "1:05"});
  const sent = [];
  p.setFetch((url, options) => {
    sent.push({url, body: options?.body ? JSON.parse(options.body) : null});
    return {ok: true, json: async () => ({queued: 1, held: 0, tracks: 2})};
  });
  await p.click({"#downloads-page": {}, "[data-vsplit-go]": {}});
  await settle();
  const call = sent.find(s => s.url === "/api/more/split/confirm");
  assert.deepEqual(call.body.cuts.map(c => [c.title, c.start, c.on]), [["Intro", 0, true], ["Song A", 65, true], ["Song B", 180, false]]);
  assert.equal(call.body.id, "p1");
  assert.equal(call.body.album, "Fish Market");
});

test("fork v131: Find the cuts sends the link, tracklist, other video and method", async () => {
  const p = livePage(); await settle();
  p.run(`vsplitView.url = "https://youtu.be/new"; vsplitView.tracklist = "Intro 1:00\\nSong A 2:00"; vsplitView.other = "https://youtu.be/old"; vsplitView.method = "youtube"`);
  const sent = [];
  p.setFetch((url, options) => {
    sent.push({url, body: options?.body ? JSON.parse(options.body) : null});
    return {ok: true, json: async () => ({id: "p9", state: "running"})};
  });
  await p.click({"#downloads-page": {}, "[data-vsplit-find]": {}});
  assert.deepEqual(sent.find(s => s.url === "/api/more/split/plan").body, {url: "https://youtu.be/new", tracklist: "Intro 1:00\nSong A 2:00", other: "https://youtu.be/old", method: "youtube"});
  assert.equal(p.run("vsplitView.id"), "p9");
});

test("fork v131: the YouTube settings choose tracklist or YouTube timing for splitting", async () => {
  const p = livePage(); await settle();
  p.run(`youtubeView.status = {enabled: true, installed: true, version: "1", browsers: [], spotsaver: true, split_timing: "tracklist"}`);
  const html = p.run("youtubeSettingsHtml()");
  assert.match(html, /data-split-timing="tracklist" checked/);
  assert.match(html, /data-split-timing="youtube"(?! checked)/);
  const sent = [];
  p.setFetch((url, options) => { sent.push({url, body: JSON.parse(options.body)}); return {ok: true, json: async () => ({enabled: true, installed: true, browsers: [], split_timing: "youtube"})}; });
  await p.change({matches: s => s === "[data-split-timing]", dataset: {splitTiming: "youtube"}, checked: true, value: "youtube"});
  assert.deepEqual(sent.at(-1), {url: "/api/youtube/settings", body: {split_timing: "youtube"}});
});

test("fork v134: Fix cover applies a sure cover, and offers the candidates when unsure", async () => {
  const p = livePage(); await settle();
  p.run('state.mode = "live"; globalThis.__calls = []; globalThis.__answer = {status: "fixed", source: "Deezer", album: "Beatnuts"}; api = async (path, body) => { __calls.push([path, body]); return __answer; }');
  await p.run('coverFixAlbum("5")');
  assert.deepEqual(JSON.parse(p.run("JSON.stringify(__calls[0])")), ["/api/cover-fix/album", {id: "5"}]);
  assert.match(p.run("coverFixLastMessage"), /Deezer/);
  p.run('__answer = {status: "choose", album: "Beatnuts", artist: "Beatnuts", candidates: [{url: "http://d/a.jpg", title: "Beatnuts (Deluxe)", tracks: 9, source: "Deezer"}]}');
  await p.run('coverFixAlbum("5")');
  const html = p.nodes.get("#cover-fix-content").innerHTML;
  assert.match(html, /data-cover-fix-pick="http:\/\/d\/a\.jpg"/);
  assert.match(html, /Beatnuts \(Deluxe\)/);
  p.run('__answer = {artwork_id: 9}');
  await p.click({"#cover-fix-content": {}, "[data-cover-fix-pick]": {dataset: {coverFixPick: "http://d/a.jpg", coverFixId: "5"}}});
  assert.deepEqual(JSON.parse(p.run("JSON.stringify(__calls.at(-1))")), ["/api/cover-fix/apply", {id: "5", url: "http://d/a.jpg"}]);
});

test("fork v134: Fix covers for an artist or the library runs in the background and lists the unsure ones", async () => {
  const p = livePage(); await settle();
  p.run('state.mode = "live"; globalThis.__calls = []; globalThis.__running = true; api = async (path, body) => { __calls.push([path, body]); return path === "/api/cover-fix/status" ? {running: __running, total: 3, checked: 3, fixed: 1, none: 1, failed: 0, review: [{id: "2", name: "Mystery Tape", artist: "Beatnuts", current: "x", candidates: [{url: "http://d/m.jpg", title: "Mystery Tape (Deluxe)", tracks: 9, source: "Deezer"}]}]} : {running: true, total: 3, checked: 0, fixed: 0, none: 0, failed: 0, review: []}; }');
  await p.run('coverFixRun("artist", "7")');
  assert.deepEqual(JSON.parse(p.run("JSON.stringify(__calls[0])")), ["/api/cover-fix/start", {scope: "artist", artist_id: "7"}]);
  p.run("__running = false");
  await p.run("coverFixPoll()");
  assert.match(p.run("coverFixLastMessage"), /1 fixed/);
  const html = p.nodes.get("#cover-fix-content").innerHTML;
  assert.match(html, /Mystery Tape/);
  assert.match(html, /data-cover-fix-pick="http:\/\/d\/m\.jpg"/);
  assert.match(html, /data-cover-fix-skip="2"/);
});

test("fork v134: the buttons are on the album editor, the artist page and the Overview", async () => {
  const p = livePage(); await settle();
  assert.match(p.run("coverFixButtonHtml('album', '5')"), /data-cover-fix-album="5"/);
  assert.match(p.run("coverFixButtonHtml('artist', '7')"), /data-cover-fix-run="artist" data-cover-fix-artist="7"/);
  assert.match(p.run("coverFixButtonHtml('library')"), /data-cover-fix-run="library"/);
  mergeFrontendFixture(p);
  await p.run('openEditor(["33"])');
  assert.match(p.nodes.get("#editor-content").innerHTML, /data-cover-fix-album="33"/);
});

test("fork v135: tracks by other artists are skipped, the note names them, and one click downloads them too", async () => {
  const p = livePage(); await settle();
  const t = (id, artist) => ({source: "netease", id: String(id), title: "S" + id, artists: [artist], album: "Alb", track_no: id, path: "x.{ext}"});
  const album = {found: true, album: "Alb", album_artist: "Conway", source: "netease", tracks: [t(1, "Conway"), t(2, "Conway"), t(3, "Zavage")]};
  p.run(`globalThis.__bodies = []; api = async (path, body) => { if (path === "/api/galaxy/add") { __bodies.push(body); return body.include_other ? {queued: 1, held: 0, skipped: 0} : {queued: 2, held: 0, skipped: 0, other_artists: {count: 1, names: ["Zavage"], ids: ["3"]}}; } return {}; };
    galaxyView.album = ${JSON.stringify(album)}; galaxyYoutubeFirst = () => false; loadDownloads = async () => {}; renderDownloads = () => {};`);
  await p.run("galaxyAdd(galaxyView.album.tracks, galaxyView.album)");
  assert.match(p.run("galaxyAlbumHtml()"), /1 tracks by other artists \(Zavage\), not downloaded[\s\S]*data-galaxy-other/);
  assert.equal(JSON.parse(p.run("JSON.stringify(__bodies[0].include_other === undefined)")), true);
  await p.run("galaxyAdd(galaxyView.otherArtists.tracks, galaxyView.otherArtists.album, true)");
  assert.equal(JSON.parse(p.run("JSON.stringify(__bodies[1].include_other)")), true);
  assert.deepEqual(JSON.parse(p.run("JSON.stringify(__bodies[1].tracks.map(x => x.id))")), ["3"]);
});

test("fork v144: Recently added is its own page, loads more on request and the setting hides the page and the Digest card", async () => {
  const p = livePage(); await settle();
  p.run(`state.albums.forEach((a, i) => { a.uploaded_at = "2026-11-" + String(10 + i).padStart(2, "0"); }); recentlyAdded.step = 2; applySidebarLayout()`);
  const sorted = p.json("[...state.albums].sort((a, b) => b.uploaded_at.localeCompare(a.uploaded_at)).map(a => a.name)");
  assert.equal(p.nodes.get("#show-recently-added").hidden, false);
  await p.click({"#show-recently-added": {}}); await settle();
  assert.equal(p.run("state.screen"), "recently-added");
  assert.equal(p.nodes.get("#recently-added-page").hidden, false);
  let html = p.nodes.get("#recently-added-list").innerHTML;
  assert.ok(html.includes(sorted[0]) && html.includes(sorted[1]) && !html.includes(sorted[2]), "newest first, one step at a time");
  assert.match(html, /data-recently-added-more/);
  p.run("recentlyAdded.shown += recentlyAdded.step; renderRecentlyAdded()");
  assert.ok(p.nodes.get("#recently-added-list").innerHTML.includes(sorted[2]));
  p.run("digestView.picks = null; showDigest()"); await settle();
  assert.match(p.nodes.get("#digest-library").innerHTML, /Recently added[\s\S]*data-show-recently-added/);
  p.run(`showScreen("recently-added"); applyRecentlyAddedSettings({show_recently_added: false, found_via_playlists: true})`);
  assert.equal(p.run("state.screen"), "artists", "turning it off leaves the page");
  assert.equal(p.nodes.get("#show-recently-added").hidden, true);
  p.run("showDigest()"); await settle();
  assert.doesNotMatch(p.nodes.get("#digest-library").innerHTML, /Recently added/);
});

test("fork v144: Found via names the list on the artist page, groups the lists on its page and makes the playlist on click", async () => {
  const p = livePage(); await settle();
  const artist = p.json("state.albums[0].artist");
  p.run(`applyFoundVia([[${JSON.stringify(artist)}, "Some Album", "album", "Chart: Deezer"], [${JSON.stringify(artist)}, "Song", "song", "Page: Best of"], ["Other", "X", "album", "Chart: Deezer"]])`);
  assert.equal(p.nodes.get("#show-found-via").hidden, false);
  assert.match(p.run(`foundViaLine(${JSON.stringify(artist)})`), /Found via: .*Chart: Deezer.*Page: Best of/);
  assert.equal(p.run(`foundViaLine("Nobody Here")`), "");
  p.run(`setArtist(${JSON.stringify(artist)})`); await settle();
  assert.match(p.nodes.get("#artist-found-via").innerHTML, /Chart: Deezer/);
  p.run("showFoundVia()");
  const html = p.nodes.get("#found-via-list").innerHTML;
  assert.match(html, /Chart: Deezer[\s\S]*Page: Best of|Page: Best of[\s\S]*Chart: Deezer/);
  assert.match(html, /data-found-via-sync="Chart: Deezer"/);
  const sent = [];
  p.setFetch(async (url, init) => { sent.push([url, init?.body]); return {ok: true, status: 200, json: async () => ({playlists: [{source: "Chart: Deezer", added: 5, created: true}]})}; });
  await p.run(`syncFoundVia("Chart: Deezer")`); await settle();
  assert.ok(sent.some(([u, b]) => /\/api\/found-via\/sync/.test(u) && /Chart: Deezer/.test(b)));
  assert.equal(p.run("foundVia.busy"), "");
  assert.match(p.nodes.get("#toast").textContent, /Made .Found via: Chart: Deezer. with 5 songs/);
  for (const [reply, expected] of [
    [{playlists: [], summary: [{source: "Chart: Deezer", total: 20, found: 0, added: 0, missing: ["A \u2013 One", "B \u2013 Two"]}]}, /None of the 20 .*A \u2013 One/],
    [{playlists: [], summary: [{source: "Chart: Deezer", total: 20, found: 14, added: 0, missing: ["C \u2013 Three"]}]}, /14 of 20.*already in the playlist.*C \u2013 Three/]]) {
    p.setFetch(async () => ({ok: true, status: 200, json: async () => reply}));
    await p.run(`syncFoundVia("Chart: Deezer")`); await settle();
    assert.match(p.nodes.get("#toast").textContent, expected);
  }
  p.run("applyFoundVia([])");
  assert.equal(p.nodes.get("#show-found-via").hidden, true, "no lists, no sidebar item");
});

test("fork v146: Settings says when a cookies.txt was found by itself, and where to leave one when none is set", async () => {
  const p = page(); await settle();
  const base = 'enabled:true, installed:true, version:"2026.1.1", cookies_browser:"", cookies_file:"", browsers:["firefox"], updating:false, update_note:""';
  p.run(`youtubeView.status = {${base}, cookies_ok:true, cookies_auto:"C:\\\\Tagcast\\\\cookies.txt"}`);
  assert.match(p.run("youtubeSettingsHtml()"), /Using the cookies\.txt Tagcast found at C:\\Tagcast\\cookies\.txt/);
  p.run(`youtubeView.status = {${base}, cookies_ok:false, cookies_auto:""}`);
  assert.match(p.run("youtubeSettingsHtml()"), /No cookies set\. Or leave a cookies\.txt in the Tagcast folder/);
});

test("fork v149: the split preview can be cancelled, and the link and tracklist stay for another try", async () => {
  const p = livePage(); await settle();
  p.run(`vsplitView.url = "https://youtu.be/x"; vsplitView.tracklist = "Intro 1:00"; vsplitView.id = "p1"; vsplitView.error = "old";
    vsplitView.plan = {id: "p1", state: "ready", album: "A", album_artist: "B", duration: 360, gaps: 0, cuts: [
    {title: "Intro", start: 0, source: "anchor", on: true, length: 60, hint: null}, {title: "Song A", start: 60, source: "gap", on: true, length: 120, hint: null}]}`);
  assert.match(p.run("videoSplitHtml()"), /data-vsplit-cancel/);
  await p.click({"#downloads-page": {}, "[data-vsplit-cancel]": {}});
  assert.equal(p.run("vsplitView.plan"), null);
  assert.equal(p.run("vsplitView.id"), "");
  assert.equal(p.run("vsplitView.error"), "");
  assert.equal(p.run("vsplitView.url"), "https://youtu.be/x");
  assert.doesNotMatch(p.run("videoSplitHtml()"), /Split into/);
  p.run(`vsplitView.id = "p2"; vsplitView.plan = {state: "running", note: "Reading the video…"}`);  // while it is still reading the video
  assert.match(p.run("videoSplitHtml()"), /data-vsplit-cancel/);
  p.run("splitCancel()");
  assert.equal(p.run("vsplitView.plan"), null);
});

// -- fork v151: playlists in the album card's ＋ menu ----------------------------------------
// Rows as /api/playlists really sends them: no "kind" (folders are already left out by the server).
function albumMenuPage(storage = {}) {
  const p = livePage({storage});
  const calls = [];
  const rows = [["10", "Old one"], ["20", "Chinese Hip Hop"], ["30", "Newer"], ["40", "Newest"]].map(([id, name]) => ({id, name, count: 2}));
  p.setFetch(async (url, options) => {
    const body = options?.body ? JSON.parse(options.body) : null;
    calls.push({url, body});
    const one = url.match(/^\/api\/playlists\?id=(\d+)/);
    if (one) return {ok: true, json: async () => ({id: one[1], name: rows.find(r => r.id === one[1]).name, before_token: "tok", tracks: []})};
    if (url.startsWith("/api/playlists")) return {ok: true, json: async () => ({playlists: rows, total: rows.length})};
    if (url === "/api/playlist") return {ok: true, json: async () => ({job: "job-1"})};
    if (url.startsWith("/api/jobs/")) return {ok: true, json: async () => ({state: "done", results: [{id: "20", status: "saved"}]})};
    if (url.startsWith("/api/albums")) return {ok: true, json: async () => ({albums: p.json("[...state.details.values()]")})};
    return {ok: true, json: async () => ({})};
  });
  const openMenu = async () => {
    p.run('$("#test-album-trigger").dataset = {queueAlbum: "2"}');
    await p.click({'[data-queue-album]': p.nodes.get('#test-album-trigger')});
    for (let i = 0; i < 4; i++) await settle();
  };
  const choose = async (id, name) => {
    await p.nodes.get("#queue-action-recent").emit("click", {target: {closest: () => ({dataset: {menuPlaylist: id, menuPlaylistName: name}})}});
    for (let i = 0; i < 10; i++) await settle();
  };
  return {p, calls, openMenu, choose};
}
const menuIds = p => [...p.nodes.get("#queue-action-recent").innerHTML.matchAll(/data-menu-playlist="(\d+)"/g)].map(m => m[1]);

test('fork v151: the album ＋ menu lists 3 playlists, last used first, then the newest', async () => {
  const storage = {"tagcast-recent-playlists": JSON.stringify([{id: "20", name: "Chinese Hip Hop"}, {id: "999", name: "Deleted"}])};
  const {p, openMenu} = albumMenuPage(storage); await settle();
  await openMenu();
  assert.deepEqual(menuIds(p), ["20", "40", "30"]);
  assert.equal(p.nodes.get("#queue-action-playlist").hidden, false);
});

test('fork v151: one click on a playlist in the menu adds the whole album, with no dialog', async () => {
  const storage = {};
  const {p, calls, openMenu, choose} = albumMenuPage(storage); await settle();
  await openMenu();
  const expected = p.json('queueTracks(state.details.get("2")).map(t => Number(t.id))');
  await choose("20", "Chinese Hip Hop");
  const writes = calls.filter(c => c.url === "/api/playlist");
  assert.equal(writes.length, 1);
  assert.equal(writes[0].body.action, "append");
  assert.equal(writes[0].body.playlist, "20");
  assert.deepEqual(writes[0].body.tracks, expected);
  assert.equal(p.nodes.get("#queue-action-menu").hidden, true);
  assert.equal(p.nodes.get("#playlist-dialog").open, undefined);
  assert.equal(p.nodes.get("#quick-playlist-dialog").open, undefined);
  assert.equal(JSON.parse(storage["tagcast-recent-playlists"])[0].id, "20");
});

test('fork v151: "Other playlist…" opens the chooser, which lists the real playlists', async () => {
  const {p, calls, openMenu} = albumMenuPage(); await settle();
  await openMenu();
  const choosing = p.nodes.get("#queue-action-playlist").emit("click");
  for (let i = 0; i < 8; i++) await settle();
  assert.equal(p.nodes.get("#quick-playlist-dialog").open, true);
  assert.match(p.nodes.get("#quick-playlist-list").innerHTML, /data-quick-choose="40"/);
  p.nodes.get("#quick-playlist-dialog").close(); await p.nodes.get("#quick-playlist-dialog").emit("close"); await choosing;
  assert.equal(calls.filter(c => c.url === "/api/playlist").length, 0);
});

test('fork v151: a playlist made in the playlist window counts as recent', async () => {
  const storage = {};
  const {p} = albumMenuPage(storage); await settle();
  p.run('$("#playlist-dialog").showModal(); Object.assign(playlistDraft, {details: state.details, session: state.connection.playback_session, body: {action: "create", name: "Fresh", tracks: [100]}})');
  p.run('$("[data-playlist-save]")');
  await p.run('savePlaylistDraft()');
  assert.deepEqual(JSON.parse(storage["tagcast-recent-playlists"]), [{id: "20", name: "Fresh"}]);
});

// -- fork v153: delete one track straight from its row ---------------------------------------
test('fork v153: every album track has a Delete button that reviews just that track', async () => {
  const p = livePage(); await settle();
  const posts = [];
  p.setFetch(async (url, options) => {
    if (url === "/api/trash") {
      const body = JSON.parse(options.body); posts.push(body);
      return {ok: true, json: async () => ({job: "job-1", results: body.tracks.map(t => ({kind: "track", id: t.id, label: t.title, fields: ["trash"], status: "sent"}))})};
    }
    return {ok: true, json: async () => ({state: "checking"})};
  });
  await p.run('openAlbum("5")');
  const ids = p.json('state.details.get("5").tracks.map(t => String(t.id))');
  const html = p.nodes.get("#album-page").innerHTML;
  assert.equal((html.match(/data-row-trash=/g) || []).length, ids.length);
  p.run('checking = 1');   // the check of an earlier delete must not block the next one
  await p.click({"[data-row-trash]": {dataset: {rowTrash: ids[1]}}});
  // fork v168: no dialog; the track leaves the page at once and the trash runs in the background
  assert.notEqual(p.nodes.get("#trash-review").open, true);
  assert.equal(p.run('state.details.get("5").tracks.length'), ids.length - 1);
  for (let i = 0; i < 4; i++) await settle();
  assert.deepEqual(posts[0].tracks.map(t => t.id), [ids[1]]);
  assert.equal(p.run('state.details.get("5").tracks.length'), ids.length - 1);
});

test('fork v153: no row Delete button while ticking tracks, or outside a live library', async () => {
  const p = livePage(); await settle();
  await p.run('openAlbum("5")');
  p.run('startAlbumTrash()');
  assert.doesNotMatch(p.nodes.get("#album-page").innerHTML, /data-row-trash=/);
  const demo = page(); await settle();
  await demo.run('openAlbum("5")');
  assert.doesNotMatch(demo.nodes.get("#album-page").innerHTML, /data-row-trash=/);
});

// -- fork v154: the "Duplicated" tag selects the extra copies --------------------------------
function duplicatedAlbumPage(number) {
  const p = livePage();
  p.run(`const album = state.details.get("5"); album.tracks.push({...album.tracks[2], id: 599${number ? `, track: ${number}` : ""}});
    state.albums = [...state.details.values()].map(summarize)`);
  return p;
}

test('fork v168: Delete duplicates keeps one copy per song and runs in the background, without a dialog', async () => {
  const p = duplicatedAlbumPage(); await settle();
  const posts = [];
  p.setFetch(async (url, options) => {
    if (url === "/api/trash") {
      const body = JSON.parse(options.body); posts.push(body);
      return {ok: true, json: async () => ({job: "job-1", results: body.tracks.map(t => ({kind: "track", id: t.id, label: t.title, fields: ["trash"], status: "sent"}))})};
    }
    return {ok: true, json: async () => ({state: "checking"})};
  });
  await p.run('openAlbum("5")');
  const html = p.nodes.get("#album-page").innerHTML;
  assert.match(html, /data-dupe-delete[^>]*>[\s\S]*Delete duplicates \(1\)/);
  assert.match(html, /will delete/);
  await p.click({"[data-dupe-delete]": {}});
  assert.notEqual(p.nodes.get("#trash-review").open, true, "no dialog");
  for (let i = 0; i < 4; i++) await settle();
  assert.equal(posts.length, 1);
  assert.equal(posts[0].tracks.length, 1);
  assert.equal(p.run('state.details.get("5").tracks.length'), 11);
  assert.doesNotMatch(p.nodes.get("#album-page").innerHTML, /data-dupe-delete/);
});

test('fork v168: the copy with more plays stays; "Keep this one" and "Keep all copies" change the plan', async () => {
  const p = duplicatedAlbumPage(); await settle();
  p.run('state.details.get("5").tracks.find(t => t.id === 599).plays = 9');
  await p.run('openAlbum("5")');
  const first = p.run('String(state.details.get("5").tracks[2].id)');
  assert.deepEqual(p.json('dupePlan(albumDiscs()).remove'), [first], "the played copy (599) stays");
  const key = p.run('dupePlan(albumDiscs()).groups[0].key');
  await p.click({"[data-dupe-keep]": {dataset: {dupeKeep: first, dupeKey: key}}});
  assert.deepEqual(p.json('dupePlan(albumDiscs()).remove'), ["599"]);
  await p.click({"[data-dupe-skip]": {dataset: {dupeSkip: key}}});
  assert.deepEqual(p.json('dupePlan(albumDiscs()).remove'), []);
  assert.doesNotMatch(p.nodes.get("#album-page").innerHTML, /data-dupe-delete/);
});

test('fork v168: "Featuring X" titles count as the same song; other lengths are left alone', async () => {
  const p = page(); await settle();
  p.run(`useLocal([{id: 91, name: "Evil Jeanius", artist: "BSBD", year: 2008, disc: 1, tracks: [
    {id: 1, track: 2, title: "Ahead of the Game", length: 246}, {id: 2, track: 2, title: "Ahead Of The Game Featuring Blacastan", length: 246},
    {id: 3, track: 4, title: "Threats (feat. Chen Lo)", length: 247}, {id: 4, track: 4, title: "Threats", length: 247},
    {id: 5, track: 5, title: "Away", length: 200}, {id: 6, track: 5, title: "Away", length: 260}]}], "live"); render()`);
  assert.deepEqual(p.json('state.albums[0].duplicates'), 3);
  await p.run('openAlbum("91")');
  assert.equal(p.json('dupePlan(albumDiscs()).remove.length'), 2, "the two Away copies differ by a minute: not touched");
  assert.match(p.nodes.get("#album-page").innerHTML, /another version\? Left alone/);
});

test("v155: no look makes a dialog the containing block of its fixed dropdowns", () => {
  const css = readFileSync(path.join(staticDir, "sonora.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  // The artist/genre/composer list is position:fixed inside the editor dialog; these properties would
  // measure it from the dialog's corner instead of the screen's.
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (!/(^|[\s,>])(dialog|\.editor-dialog|#editor)(\[open\])?\s*(,|$)/.test(selectors.trim())) continue;
    assert.doesNotMatch(body, /(^|;)\s*(-webkit-)?(backdrop-filter|filter|transform|perspective|contain|will-change)\s*:(?!\s*none)/, selectors);
  }
});

test("v157: each pasted link shows what happened, and a saved one offers to remove its wish", async () => {
  const p = page(); await settle();
  p.run(`missingView.links = [
    {url: "https://youtu.be/a", state: "done", title: "Thieves · Eddie Kaine", done: 1, total: 1, failed: 0, note: "", wishes: [{id: "w1", title: "Thieves", artist: "Eddie Kaine & BhramaBull"}]},
    {url: "https://youtu.be/b", state: "failed", title: "", done: 0, total: 0, failed: 0, note: "Private video", wishes: []},
    {url: "https://youtu.be/c", state: "downloading", title: "<b>x</b>", done: 1, total: 3, failed: 0, note: "", wishes: []}]`);
  const html = p.run("missingHtml()");
  assert.match(html, /Downloaded[^]*Thieves · Eddie Kaine[^]*data-missing-link-remove="w1"[^>]*>Remove from Missing/);
  assert.match(html, /Failed[^]*Private video/);
  assert.match(html, /1 of 3/);
  assert.doesNotMatch(html, /<b>x<\/b>/);
  assert.match(html, /data-missing-links-clear/);
});

test("v158: a failed Spotify link offers spodown as the last resort, other failures do not", async () => {
  const p = page(); await settle();
  p.run(`missingView.links = [
    {url: "https://open.spotify.com/track/abc", state: "failed", title: "", done: 0, total: 0, failed: 0, note: "nothing", wishes: []},
    {url: "https://youtu.be/b", state: "failed", title: "", done: 0, total: 0, failed: 0, note: "Private", wishes: []}]; missingView.linksAt = Date.now()`);
  const html = p.run("missingLinksHtml()");
  assert.equal(html.match(/data-missing-spodown=/g).length, 1);
  assert.match(html, /href="https:\/\/spodown\.com\/en\/"[^>]*data-missing-spodown="https:\/\/open\.spotify\.com\/track\/abc"[^>]*>Open in spodown/);
});

test("fork v159: Found via lets you choose the playlist, open it, and keeps the result on screen", async () => {
  const p = livePage(); await settle();
  const sent = [];
  p.setFetch(async (url, init) => {
    sent.push([url, init?.body]);
    const reply = /found-via\/sync/.test(url) ? {playlists: [], summary: [{source: "Chart: Deezer", total: 20, found: 14, added: 0, missing: [], playlist: "81", playlist_name: "Mine"}]}
      : {sources: [{name: "Chart: Deezer", count: 1, playlist: "81", playlist_name: "Mine"}], choices: [{id: "81", name: "Mine", count: 3}]};
    return {ok: true, status: 200, json: async () => reply};
  });
  p.run(`applyFoundVia([["Other", "X", "album", "Chart: Deezer"]]); showFoundVia()`); await settle();
  let html = p.nodes.get("#found-via-list").innerHTML;
  assert.match(html, /data-found-via-playlist="Chart: Deezer"[\s\S]*New playlist[\s\S]*value="81" selected[^>]*>Mine/);
  assert.match(html, /data-found-via-open="81"/);
  await p.change({dataset: {foundViaPlaylist: "Chart: Deezer"}, value: "", matches: () => false, closest: selector => selector === "[data-found-via-playlist]" ? {dataset: {foundViaPlaylist: "Chart: Deezer"}, value: ""} : null}); await settle();
  assert.ok(sent.some(([u, b]) => /found-via\/link/.test(u) && /"playlist":""/.test(b)));
  await p.run(`syncFoundVia("Chart: Deezer")`); await settle();
  html = p.nodes.get("#found-via-list").innerHTML;
  assert.match(html, /14 of 20 are in your library and already in .Mine./);
});

test("fork v168: a pasted non-music link asks first; music links still go at once", async () => {
  const p = livePage(); await settle();
  const posts = [];
  p.setFetch(async (url, options) => {
    if (url === "/api/links/any") posts.push(JSON.parse(options.body));
    return {ok: true, json: async () => ({lines: [], links: []})};
  });
  await p.run('missingSendLinks("https://www.facebook.com/1000/videos/mixtape/1777/")');
  assert.equal(posts.length, 0, "nothing sent yet");
  assert.match(p.nodes.get("#missing-search-results").innerHTML, /isn't a music link[\s\S]*data-missing-read-page/);
  await p.click({"[data-missing-read-page]": {}});
  for (let i = 0; i < 3; i++) await settle();
  assert.equal(posts.length, 1);
  await p.run('missingSendLinks("https://www.youtube.com/watch?v=abc\\nhttps://tidal.com/browse/track/1")');
  for (let i = 0; i < 3; i++) await settle();
  assert.equal(posts.length, 2, "music links go straight away");
});

test("fork v169: reopening Charts on the Browse tab never asks for a chart called “browse”", async () => {
  const p = livePage(); await settle();
  const asked = [];
  p.setFetch(async url => { asked.push(url); return {ok: true, json: async () => ({jobs: [], rows: []})}; });
  p.run('chartsView.tab = "browse"');
  await p.run('showCharts()');
  for (let i = 0; i < 3; i++) await settle();
  assert.equal(asked.filter(u => u.startsWith("/api/charts/view")).length, 0);
});

test("fork v169: a Downloads tab whose script hasn't loaded yet says Loading instead of crashing", async () => {
  const p = livePage(); await settle();
  p.run('globalThis.__tagclean = tagcleanHtml; tagcleanHtml = undefined; downloadsView.tab = "tagclean"');
  await p.run('showDownloads("tagclean")');
  assert.match(p.nodes.get("#downloads-content").innerHTML, /Loading…/);
});

test("fork v170: no password box anywhere, so Chrome never offers to save a password", () => {
  const fs = require("fs"), path = require("path");
  const dir = path.join(__dirname, "..", "src", "tagcast", "static");
  for (const f of fs.readdirSync(dir).filter(f => /\.(js|html)$/.test(f)))
    assert.doesNotMatch(fs.readFileSync(path.join(dir, f), "utf8"), /type=["']?password/, f);
});

test("fork v171: Your links shows each link's outcome, opens a list's songs, and offers Retry where it can", async () => {
  const p = livePage(); await settle();
  p.setFetch(async url => url.startsWith("/api/links/status") ? {ok: true, json: async () => ({lines: [
    {url: "https://www.youtube.com/playlist?list=PL1", state: "downloading", title: "Mixtape · Artist", done: 3, total: 5, skipped: 1, failed: 0,
     waiting: 0, source: "youtube", note: "", songs: [{title: "One", artist: "A", state: "done"}, {title: "Two", artist: "A", state: "busy"}]},
    {url: "https://youtu.be/bad", state: "failed", title: "", done: 0, total: 0, failed: 0, note: "Video unavailable", songs: []}]})}
    : {ok: true, json: async () => ({})});
  await p.run('yourLinksLoad("more")');
  let html = p.run('yourLinksListHtml("more")');
  assert.match(html, /Downloading[\s\S]*3 of 5 downloaded · 1 skipped · via/);
  assert.match(html, /Show 5 songs/);
  assert.match(html, /Failed[\s\S]*Video unavailable[\s\S]*data-your-link-retry/);
  p.run('yourLinksBox("more").open.add("https://www.youtube.com/playlist?list=PL1")');
  html = p.run('yourLinksListHtml("more")');
  assert.match(html, /your-link-songs[\s\S]*Downloaded<\/span> One[\s\S]*Downloading<\/span> Two/);
  assert.doesNotMatch(p.run('yourLinksListHtml("bandcamp")'), /data-your-link-retry/, "no list loaded for Bandcamp");
});

test("fork v171: every link box draws its own Your links list", async () => {
  const p = livePage(); await settle();
  for (const [fn, box] of [["moreHtml()", "more"], ["bandcampHtml()", "bandcamp"], ["videoSplitHtml()", "split"], ["pagelistHtml()", "pagelist"]])
    assert.match(p.run(fn), new RegExp(`id="your-links-${box}"`), fn);
});

test("fork v173: Download discography works before every release is checked, without a pop-up, in the background", async () => {
  const p = page(); await settle();
  const posts = [];
  p.setFetch(async (url, options) => {
    if (url === "/api/bandcamp/add_many") { posts.push(JSON.parse(options.body)); return {ok: true, json: async () => ({started: 3, already: 0})}; }
    return {ok: true, json: async () => ({lines: [], queue: [], held: [], jobs: []})};
  });
  p.run(`state.screen = "downloads"; downloadsView.tab = "bandcamp";
    bandcampView.url = "https://x.bandcamp.com"; bandcampView.releases = ["/a", "/b", "/c", "/d", "/e"];
    bandcampView.albums = new Map([["/a", {status: "new", tracks: [{}]}], ["/b", {status: "have", tracks: [{}]}],
      ["/c", {status: "new", tracks: [], unavailable: 9}], ["/d", "loading"]]);
    bandcampView.base = "x.bandcamp.com"; bandcampView.filter = "all"; bandcampView.queued = new Set()`);
  assert.match(p.run("bandcampListHtml()"), /Download discography \(3, 2 not checked yet\)/);
  p.run('downloadsView.busy = true');  // another download still running: this one does not wait for it
  await p.run('bandcampQueue(bandcampTargetUrls(bandcampView))');
  assert.deepEqual(posts[0].urls, ["/a", "/d", "/e"], "purchase-only /c and the one you have are left out");
  assert.equal(posts[0].pasted, "https://x.bandcamp.com");
  assert.match(p.run("bandcampListHtml()"), /Queued/);
  assert.deepEqual(JSON.parse(JSON.stringify(p.run("bandcampTargetUrls(bandcampView)"))), [], "nothing queued twice");
});
