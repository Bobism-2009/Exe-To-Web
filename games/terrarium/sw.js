self.addEventListener("fetch", (event) => {
  event.respondWith(
    (async () => {
      try {
        const pathname = new URL(event.request.url).pathname;
        if (pathname === "/games/terrarium/" || pathname === "/games/terrarium") {
          maybeFlushCache();
        }
        let req = await caches.match(event.request);
        if (req) {
          let headers = new Headers(req.headers);
          if (headers.get("Cross-Origin-Embedder-Policy") != "require-corp")
            headers.append("Cross-Origin-Embedder-Policy", "require-corp");
          if (headers.get("Cross-Origin-Opener-Policy") != "same-origin")
            headers.append("Cross-Origin-Opener-Policy", "same-origin");

          return new Response(req.body, {
            status: req.status,
            statusText: req.statusText,
            headers: headers,
          });
        }
        req = await fetch(event.request);
        return req;
      } catch (e) {
        console.log("error", e);
        return new Response("Worker error", {
          status: 500,
          statusText: "Network error",
        });
      }
    })(),
  );
});

async function installCache() {
  const cache = await caches.open("v1");
  const boot = await fetch("/games/terrarium/_framework/blazor.boot.json");
  const bootjson = await boot.json();
  let resources = [
    "/games/terrarium/",
    "/games/terrarium/MILESTONE",
    "/games/terrarium/_framework/blazor.boot.json",
    "/games/terrarium/app.ico",
    "/games/terrarium/backdrop.png",
    "/games/terrarium/AndyBold.ttf",
    "/games/terrarium/assets/index.js",
    "/games/terrarium/assets/index.css",
    ...Object.keys(bootjson.resources.fingerprinting).map(
      (r) => "/games/terrarium/_framework/" + r,
    ),
  ];
  await cache.addAll(resources);
}

self.addEventListener("install", (event) => {
  event.waitUntil(installCache());
  console.log("cache installed");
});

async function maybeFlushCache() {
  const cachedmilestone = await caches.match("/games/terrarium/MILESTONE");
  const response = await fetch("/games/terrarium/MILESTONE");
  const milestone = await response.text();
  if (cachedmilestone) {
    const cachedmilestoneText = await cachedmilestone.text();
    if (cachedmilestoneText === milestone) {
      console.log("cache up to date");
      return;
    }
  }

  caches.keys().then((cacheNames) => {
    console.log("flushing cache");
    return Promise.all(cacheNames.map((name) => caches.delete(name)));
  });
}

self.addEventListener("activate", (event) => {
  event.waitUntil(maybeFlushCache());
});
