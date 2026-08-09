function $(id) {
  return document.getElementById(id);
}

function showError(message) {
  const status = $("status");
  if (!status) {
    alert(message);
    return;
  }
  status.classList.add("error");
  status.textContent = message;
  const retry = $("retryBtn");
  if (retry) retry.classList.remove("hidden");
}

const VERSION_NAME = "vanilla";
const SOURCE_URL = new URL("Balatro.love", location.href).href;

async function ensureBuiltGame() {
  const progress = $("progressBar");
  const status = $("status");

  status.classList.remove("error");
  status.textContent = "Checking cache…";
  progress.value = 5;

  const cached = await loadCachedGame(VERSION_NAME);
  if (cached) {
    status.textContent = "Cached build ready";
    progress.value = 100;
    return cached;
  }

  status.textContent = "Downloading Balatro.love…";
  progress.value = 10;

  const response = await fetch(SOURCE_URL);
  if (!response.ok) {
    throw new Error(
      `Could not load Balatro.love (HTTP ${response.status}). Place your extracted game archive next to this page.`
    );
  }

  const total = Number(response.headers.get("Content-Length")) || 0;
  let file;
  if (response.body && total > 0 && response.body.getReader) {
    const reader = response.body.getReader();
    const chunks = [];
    let received = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      const pct = 10 + Math.min(25, Math.floor((received / total) * 25));
      progress.value = pct;
      status.textContent = `Downloading Balatro.love… ${(received / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MiB`;
    }
    file = new Blob(chunks);
  } else {
    file = await response.blob();
    progress.value = 35;
  }

  // buildFromSource updates #progressBar / #status itself
  const game = await buildFromSource(file, {});

  status.textContent = "Saving to cache…";
  progress.value = 95;
  await saveGameToCache(game, VERSION_NAME);
  progress.value = 100;
  status.textContent = "Launching…";
  return game;
}

async function boot() {
  const retry = $("retryBtn");
  if (retry) {
    retry.onclick = () => {
      retry.classList.add("hidden");
      boot();
    };
  }

  try {
    await ensureBuiltGame();
    $("status").textContent = "Launching…";
    runVersion(VERSION_NAME);
  } catch (err) {
    console.error(err);
    showError(err instanceof Error ? err.message : String(err));
  }
}

document.addEventListener("DOMContentLoaded", boot);
