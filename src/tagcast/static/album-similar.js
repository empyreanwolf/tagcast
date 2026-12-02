"use strict";

// Similar albums (fork v130): albums by the same artist whose names are nearly the same
// ("Heavy Lies the Crown" / "Heavy Lies The Crown!"). Deluxe, Remastered and Expanded editions
// are never offered. Nothing is merged without you: "Merge" opens the usual review, and the merge
// itself runs in the background. "Not the same" is remembered.

const albumSimilar = {pairs: null, total: 0, loading: false};

async function openAlbumSimilar() {
  if (!live()) { toast("Connect to iBroadcast first."); return; }
  $("#album-similar").showModal();
  if (albumSimilar.loading) return;
  albumSimilar.loading = true;
  $("#album-similar-content").innerHTML = '<p class="muted" role="status">Looking for similar albums…</p>';
  try {
    const data = await api("/api/albums/similar/scan", {});
    albumSimilar.pairs = data.pairs || []; albumSimilar.total = data.total || 0;
    renderAlbumSimilar();
  } catch (error) {
    $("#album-similar-content").innerHTML = `<p class="error-text" role="alert">${escapeHtml(error.message)}</p>`;
  } finally { albumSimilar.loading = false; }
}

// The album with more tracks keeps its name; the other is merged into it.
function similarDirection(pair) {
  const [a, b] = pair.albums;
  return (Number(b.track_count) || 0) > (Number(a.track_count) || 0) ? {source: a, target: b} : {source: b, target: a};
}

function similarAlbumLine(a, keeps) {
  const meta = [a.year ? a.year : "", `${a.track_count || 0} ${a.track_count === 1 ? "song" : "songs"}`, Number(a.disc) > 1 ? `disc ${a.disc}` : ""].filter(Boolean).join(" · ");
  return `<div class="similar-album"><strong>${escapeHtml(a.name)}</strong> <span class="muted">${escapeHtml(meta)}${keeps ? " · keeps its name" : ""}</span></div>`;
}

function renderAlbumSimilar() {
  const pairs = albumSimilar.pairs || [];
  const box = $("#album-similar-content");
  if (!pairs.length) { box.innerHTML = '<p>No similar albums found. Albums by the same artist with nearly the same name would show up here.</p>'; return; }
  box.innerHTML = `<p class="muted" role="status">${albumSimilar.total} possible ${albumSimilar.total === 1 ? "pair" : "pairs"}${albumSimilar.total > pairs.length ? ` (showing ${pairs.length})` : ""}. Deluxe, Remastered and Expanded editions are not included. Nothing merges until you review it.</p>`
    + pairs.map((pair, i) => {
      const {source, target} = similarDirection(pair);
      return `<div class="similar-pair" data-similar-pair="${i}"><div class="eyebrow">${escapeHtml(pair.artist)} · ${escapeHtml(pair.why)}</div>
        ${similarAlbumLine(target, true)}${similarAlbumLine(source, false)}
        <div class="similar-actions"><button type="button" class="button small primary" data-similar-merge="${i}">Merge into “${escapeHtml(target.name)}”…</button>
        <button type="button" class="button small" data-similar-no="${i}">Not the same</button></div></div>`;
    }).join("");
}

function dropSimilarPair(index) {
  albumSimilar.pairs.splice(index, 1); albumSimilar.total = Math.max(0, albumSimilar.total - 1);
  renderAlbumSimilar();
}

document.addEventListener("click", async event => {
  if (event.target.closest("[data-album-similar-open]")) { openAlbumSimilar(); return; }
  const merge = event.target.closest("[data-similar-merge]"), no = event.target.closest("[data-similar-no]");
  const index = Number((merge || no)?.dataset[merge ? "similarMerge" : "similarNo"]);
  const pair = albumSimilar.pairs?.[index];
  if (!pair) return;
  if (merge) {
    const {source, target} = similarDirection(pair);
    dropSimilarPair(index);
    startAlbumMerge(source.id, target.id);   // the usual review; the merge runs in the background
  } else {
    dropSimilarPair(index);
    try { await api("/api/albums/similar/dismiss", {key: pair.key}); }
    catch (error) { toast(`Could not remember that: ${error.message}`); }
  }
});
