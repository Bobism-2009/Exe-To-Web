const grid = document.getElementById("game-grid");
const filtersEl = document.getElementById("filters");
const emptyEl = document.getElementById("empty");
const heroPlay = document.getElementById("hero-play");
const heroImg = document.getElementById("hero-img");

let games = [];
let activeTag = "all";

function playUrl(game) {
  return `/play/?id=${encodeURIComponent(game.id)}`;
}

function uniqueTags(list) {
  const set = new Set();
  for (const g of list) {
    for (const t of g.tags || []) set.add(t);
  }
  return ["all", ...[...set].sort()];
}

function renderFilters() {
  const tags = uniqueTags(games);
  filtersEl.innerHTML = tags
    .map(
      (tag) =>
        `<button type="button" class="filter-btn${tag === activeTag ? " active" : ""}" data-tag="${tag}">${
          tag === "all" ? "All" : tag
        }</button>`
    )
    .join("");
}

function renderGames() {
  const filtered =
    activeTag === "all"
      ? games
      : games.filter((g) => (g.tags || []).includes(activeTag));

  emptyEl.classList.toggle("hidden", filtered.length > 0);
  grid.innerHTML = filtered
    .map((g) => {
      const tags = (g.tags || [])
        .filter((t) => t !== "featured")
        .slice(0, 3)
        .map((t) => `<span>${t}</span>`)
        .join("");
      return `
        <article class="game-tile${g.featured ? " featured" : ""}">
          <div class="game-media">
            <img src="${g.thumb || g.cover}" alt="" loading="lazy">
          </div>
          <div class="game-body">
            <div class="game-tags">${tags}</div>
            <h3>${g.title}</h3>
            <p>${g.blurb}</p>
            <div class="game-meta">
              <span>${g.sizeHint || ""}${g.players ? ` · ${g.players}P` : ""}</span>
              <a class="play-link" href="${playUrl(g)}">Play</a>
            </div>
          </div>
        </article>`;
    })
    .join("");
}

filtersEl?.addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-tag]");
  if (!btn) return;
  activeTag = btn.dataset.tag;
  renderFilters();
  renderGames();
});

const catalog = await fetch("/games/catalog.json").then((r) => {
  if (!r.ok) throw new Error(`catalog ${r.status}`);
  return r.json();
});

games = catalog.games || [];
const featured = games.find((g) => g.featured) || games[0];
if (featured) {
  if (heroPlay) {
    heroPlay.href = playUrl(featured);
    heroPlay.textContent = `Play ${featured.title}`;
  }
  if (heroImg && (featured.cover || featured.thumb)) {
    heroImg.src = featured.cover || featured.thumb;
    heroImg.alt = featured.title;
  }
  document.title = `${catalog.site?.name || "Open Court"} — Unblocked Games`;
}

renderFilters();
renderGames();
