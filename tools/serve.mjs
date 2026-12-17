// Local static server for the browser runtime.
//
//   node tools/serve.mjs [root] [--port 8080]
//
// The wasm build uses threads, which need SharedArrayBuffer, so every response
// carries the cross-origin isolation headers (COOP/COEP). Large game files are
// streamed by the runtime with HTTP Range requests, so HEAD and Range are
// supported. No dependencies.
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
let port = 8080;
let root = ".";
for (let i = 0; i < args.length; i++) {
    if (args[i] === "--port" && i + 1 < args.length) port = Number(args[++i]);
    else root = args[i];
}
root = path.resolve(root);

const TYPES = {
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".json": "application/json",
    ".wasm": "application/wasm",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".txt": "text/plain; charset=utf-8",
};

function send(res, code, headers, body) {
    res.writeHead(code, {
        "Cross-Origin-Opener-Policy": "same-origin",
        "Cross-Origin-Embedder-Policy": "require-corp",
        "Cross-Origin-Resource-Policy": "same-origin",
        "Cache-Control": "no-cache",
        ...headers,
    });
    if (body === undefined) res.end();
    else if (typeof body === "string" || Buffer.isBuffer(body)) res.end(body);
    else body.pipe(res);
}

const server = http.createServer((req, res) => {
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, {}, "method not allowed");
    let rel;
    try {
        rel = decodeURIComponent(new URL(req.url, "http://x").pathname);
    } catch {
        return send(res, 400, {}, "bad request");
    }
    let file = path.join(root, rel);
    if (file !== root && !file.startsWith(root + path.sep)) return send(res, 403, {}, "forbidden");
    let st;
    try {
        st = fs.statSync(file);
        if (st.isDirectory()) {
            file = path.join(file, "index.html");
            st = fs.statSync(file);
        }
    } catch {
        return send(res, 404, { "Content-Type": "text/plain" }, "not found");
    }
    const type = TYPES[path.extname(file).toLowerCase()] || "application/octet-stream";
    const base = { "Content-Type": type, "Accept-Ranges": "bytes" };
    const range = req.headers.range && /^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (range && (range[1] !== "" || range[2] !== "")) {
        let start, end;
        if (range[1] === "") {
            start = Math.max(0, st.size - Number(range[2]));
            end = st.size - 1;
        } else {
            start = Number(range[1]);
            end = range[2] === "" ? st.size - 1 : Math.min(Number(range[2]), st.size - 1);
        }
        if (start > end || start >= st.size) {
            return send(res, 416, { "Content-Range": `bytes */${st.size}` });
        }
        const h = { ...base, "Content-Range": `bytes ${start}-${end}/${st.size}`, "Content-Length": end - start + 1 };
        return send(res, 206, h, req.method === "HEAD" ? undefined : fs.createReadStream(file, { start, end }));
    }
    const h = { ...base, "Content-Length": st.size };
    send(res, 200, h, req.method === "HEAD" ? undefined : fs.createReadStream(file));
});

server.listen(port, "127.0.0.1", () => {
    console.log(`Serving ${root} at http://127.0.0.1:${port}/ (cross-origin isolated, Range enabled)`);
});
