const params = new URLSearchParams(location.search);
const id = params.get("id");
const titleEl = document.getElementById("play-title");
const frame = document.getElementById("play-frame");
const loading = document.getElementById("play-loading");
const fsBtn = document.getElementById("fullscreen-btn");

function runtimeUrl(pkg) {
  const q = new URLSearchParams({
    pkg,
    run: "1",
    embed: "1",
  });
  return `/runtime/?${q.toString()}`;
}

function gameSrc(game) {
  if (game.type === "html" || game.url) {
    return game.url || `/games/${game.id}/`;
  }
  if (game.pkg) return runtimeUrl(game.pkg);
  return null;
}

fsBtn?.addEventListener("click", async () => {
  const shell = document.querySelector(".play-shell");
  try {
    if (!document.fullscreenElement) await shell.requestFullscreen();
    else await document.exitFullscreen();
  } catch {
    /* ignore */
  }
});

frame?.addEventListener("load", () => {
  loading?.classList.add("hidden");
});

if (!id) {
  if (titleEl) titleEl.textContent = "No game selected";
  if (loading) loading.textContent = "Pick a game from the library.";
  setTimeout(() => {
    location.href = "/#games";
  }, 1200);
} else {
  const catalog = await fetch("/games/catalog.json").then((r) => r.json());
  const game = (catalog.games || []).find((g) => g.id === id);
  if (!game) {
    if (titleEl) titleEl.textContent = "Game not found";
    if (loading) loading.textContent = `Unknown game: ${id}`;
  } else {
    document.title = `${game.title} — Open Court`;
    if (titleEl) titleEl.textContent = game.title;
    const src = gameSrc(game);
    if (!src) {
      if (loading) loading.textContent = "This game has no playable package.";
    } else if (game.topLevel) {
      // SharedArrayBuffer / WASM threads need a top-level COOP+COEP document
      if (loading) loading.textContent = `Launching ${game.title}…`;
      location.replace(src);
    } else {
      frame.src = src;
    }
  }
}
