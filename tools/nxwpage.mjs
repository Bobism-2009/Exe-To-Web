#!/usr/bin/env node
/**
 * Convert PE files to NXW and optionally deflate them and/or wrap them in a
 * single HTML page that runs the program. Invoked directly, or by exe2nxw
 * when it sees --html / --compress / -o.
 *
 *   node tools/nxwpage.mjs app.exe
 *   node tools/nxwpage.mjs --compress --html app.html app.exe
 *   node tools/nxwpage.mjs -o game.nxp game.exe engine.dll assets
 *   node tools/nxwpage.mjs --loose --compress -o game.nxw game.exe score.txt
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, statSync, readdirSync } from "fs";
import { spawnSync } from "child_process";
import { basename, dirname, extname, join, relative, resolve } from "path";
import { fileURLToPath } from "url";
import zlib from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const exe2nxw = join(root, "exe2nxw.exe");
const nexaRuntime = join(root, "runtime", "nx", "build", "web", "nxrun.js");

function usage() {
  console.log(`Convert a Windows EXE/DLL into an NXW module, and optionally a page that runs it.

Usage:
  exe2nxw <input.exe|input.dll> [output.nxw|.nxd]
  exe2nxw [--compress] [--loose] [--html [page.html]] [--separate] [-o out] <files...>

  --compress   Deflate the NXW payload, or the NXP zip. With --loose, each asset
               is written as its own .nxz next to the program.
  --loose      Copy assets beside the program instead of packing them into the
               .nxp. The program opens them by the same names either way.
  --html       Write an HTML page that runs the program full-page with the Nexa
               runtime. By default the converted file is embedded, so the page
               stands alone.
  --separate   With --html, leave the .nxw/.nxd/.nxp as its own file and have the
               page load it. Keep the HTML and that file together.
  -o           Output path. Default: .nxw/.nxd beside the input, or <name>.nxp
               when several modules or any assets are given.

  Pass asset files or a folder next to the EXE. They are packed into one .nxp
  under assets/. The program may open score.txt or assets/score.txt.
`);
}

function say(line) {
  console.log(line);
  if (globalThis.__pageLog) globalThis.__pageLog.push(line);
}

function parseArgs(argv) {
  let html = null;
  let compress = false;
  let separate = false;
  let loose = false;
  let out = null;
  const inputs = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--compress") compress = true;
    else if (a === "--loose") loose = true;
    else if (a === "--separate") separate = true;
    else if (a === "--help" || a === "-h") {
      usage();
      process.exit(0);
    } else if (a === "--html") {
      const n = argv[i + 1];
      if (n && !n.startsWith("-") && /\.html?$/i.test(n)) {
        html = n;
        i++;
      } else html = true;
    } else if (a.startsWith("--html=")) html = a.slice("--html=".length);
    else if (a === "-o" || a === "--output") {
      out = argv[++i];
      if (!out) throw new Error("-o needs a path");
    } else if (a.startsWith("-")) throw new Error("Unknown option " + a);
    else inputs.push(a);
  }
  return { html, compress, separate, loose, out, inputs };
}

function readJob(path) {
  const text = readFileSync(path, "utf8");
  return text.split(/\r?\n/).map((s) => s.trimEnd()).filter((s) => s.length > 0);
}

function convertPe(inputPath, outPath) {
  if (!existsSync(exe2nxw)) throw new Error("exe2nxw.exe was not found next to tools/. Build it first.");
  const r = spawnSync(exe2nxw, [inputPath, outPath], { encoding: "utf8" });
  if (r.status !== 0) {
    throw new Error(`exe2nxw failed for ${inputPath}\n${r.stdout || ""}${r.stderr || ""}`);
  }
}

function defaultModuleName(input) {
  const ext = extname(input).toLowerCase();
  const base = basename(input);
  if (ext === ".dll") return base.slice(0, -4) + ".nxd";
  if (ext === ".exe") return base.slice(0, -4) + ".nxw";
  return base;
}

function compressNxw(buf) {
  if (buf.length < 52) throw new Error("NXW file is too small to compress");
  if (buf.readUInt32LE(0) !== 0x0157584e) throw new Error("Not an NXW file");
  const flags = buf.readUInt16LE(6);
  if (flags & 4) return buf;
  const manifestLen = buf.readUInt32LE(32);
  const nsec = buf.readUInt16LE(36);
  const payloadStart = 52 + manifestLen + nsec * 32;
  if (payloadStart > buf.length) throw new Error("NXW file is truncated");
  const deflated = zlib.deflateRawSync(buf.subarray(payloadStart));
  const out = Buffer.alloc(payloadStart + deflated.length);
  buf.copy(out, 0, 0, payloadStart);
  deflated.copy(out, payloadStart);
  out.writeUInt16LE(flags | 4, 6);
  return out;
}

function put16(a, v) {
  a.push(v & 255, (v >> 8) & 255);
}
function put32(a, v) {
  a.push(v & 255, (v >> 8) & 255, (v >> 16) & 255, (v >>> 24) & 255);
}

function writeZip(entries, compress) {
  const out = [];
  const central = [];
  let offset = 0;
  for (const { name, data } of entries) {
    const raw = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const stored = compress ? zlib.deflateRawSync(raw) : raw;
    const method = compress ? 8 : 0;
    const nameBytes = Buffer.from(name);
    const localStart = offset;
    put32(out, 0x04034b50);
    put16(out, 20);
    put16(out, 0);
    put16(out, method);
    put16(out, 0);
    put16(out, 0);
    put32(out, 0);
    put32(out, stored.length);
    put32(out, raw.length);
    put16(out, nameBytes.length);
    put16(out, 0);
    for (const b of nameBytes) out.push(b);
    for (const b of stored) out.push(b);
    offset = out.length;

    put32(central, 0x02014b50);
    put16(central, 20);
    put16(central, 20);
    put16(central, 0);
    put16(central, method);
    put16(central, 0);
    put16(central, 0);
    put32(central, 0);
    put32(central, stored.length);
    put32(central, raw.length);
    put16(central, nameBytes.length);
    put16(central, 0);
    put16(central, 0);
    put16(central, 0);
    put16(central, 0);
    put32(central, 0);
    put32(central, localStart);
    for (const b of nameBytes) central.push(b);
  }
  const cdStart = out.length;
  for (const b of central) out.push(b);
  put32(out, 0x06054b50);
  put16(out, 0);
  put16(out, 0);
  put16(out, entries.length);
  put16(out, entries.length);
  put32(out, out.length - cdStart);
  put32(out, cdStart);
  put16(out, 0);
  return Buffer.from(out);
}

function newestNxa(dir, newest) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) {
      if (name === "build") continue;
      newest = newestNxa(p, newest);
    } else if (name.endsWith(".nxa") && st.mtimeMs > newest) newest = st.mtimeMs;
  }
  return newest;
}

function nexaCompiler() {
  const candidates = [process.env.NEXAC, "D:\\Projects\\Nexa-Lang\\NexaC.exe"].filter(Boolean);
  for (const c of candidates) if (existsSync(c)) return c;
  return "NexaC";
}

function ensureRuntime() {
  const srcTime = newestNxa(join(root, "runtime", "nx"), 0);
  if (!existsSync(nexaRuntime) || statSync(nexaRuntime).mtimeMs < srcTime) {
    say("Building the Nexa page runtime...");
    const r = spawnSync(nexaCompiler(), ["web.nxa", "--wasm", "-o", "build/web/nxrun"], {
      cwd: join(root, "runtime", "nx"),
      encoding: "utf8",
    });
    if (r.status !== 0 || !existsSync(nexaRuntime)) {
      throw new Error(`Could not build the Nexa page runtime.\n${r.stdout || ""}${r.stderr || ""}`);
    }
  }
  return readFileSync(nexaRuntime).toString("base64");
}

function htmlEscape(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function pageSrc(htmlPath, container) {
  const rel = relative(dirname(resolve(htmlPath)), resolve(container)).split("\\").join("/");
  const url = rel
    .split("/")
    .map((seg) => (seg === "." || seg === ".." ? seg : encodeURIComponent(seg)))
    .join("/");
  if (!url || url.startsWith("/") || url.startsWith(".")) return url || "./";
  return "./" + url;
}

function writeNxz(raw) {
  const deflated = zlib.deflateRawSync(raw);
  const out = Buffer.alloc(8 + deflated.length);
  out.write("NXZ", 0, "ascii");
  out[3] = 1;
  out.writeUInt32LE(raw.length, 4);
  deflated.copy(out, 8);
  return out;
}

function zipAssetName(name) {
  const n = name.replace(/\\/g, "/");
  if (n.toLowerCase().startsWith("assets/")) return n;
  return "assets/" + n;
}

function writePage(htmlPath, fileName, bytes, separate, looseAssets) {
  const runtime = ensureRuntime();
  const title = basename(fileName).replace(/\.(nxw|nxd|nxp)$/i, "");
  const spec = { title, file: basename(fileName) };
  if (separate) spec.src = pageSrc(htmlPath, fileName);
  else spec.b64 = bytes.toString("base64");
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${htmlEscape(title)}</title>
<style>
  html, body { margin: 0; height: 100%; background: #000; color: #ccc; }
  body { display: grid; place-items: center; }
  #nexa-status { font: 16px/1.4 sans-serif; }
  canvas { background: #000; }
</style>
</head>
<body>
<canvas id="canvas" oncontextmenu="event.preventDefault()"></canvas>
<div id="nexa-status">Loading…</div>
<script>
window.__NXW_PAGE=${JSON.stringify(spec)};
var nexaStatus=document.getElementById('nexa-status');
var Module={
  canvas:document.getElementById('canvas'),
  printErr:function(t){if(nexaStatus)nexaStatus.textContent=t;},
  onAbort:function(r){if(nexaStatus)nexaStatus.textContent=String(r);},
  onRuntimeInitialized:function(){if(nexaStatus)nexaStatus.remove();}
};
</script>
<script>
(function(){
  var assets=${JSON.stringify(looseAssets || [])};
  window.__NXW_FILES=window.__NXW_FILES||{};
  function remember(key,u){
    window.__NXW_FILES[key]=u;
    if(key.indexOf("assets/")===0) window.__NXW_FILES[key.slice(7)]=u;
    else window.__NXW_FILES["assets/"+key]=u;
  }
  function start(){
    var b64=${JSON.stringify(runtime)};
    var bin=atob(b64);
    var u=new Uint8Array(bin.length);
    for(var i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);
    var s=document.createElement('script');
    s.src=URL.createObjectURL(new Blob([u],{type:'text/javascript'}));
    document.body.appendChild(s);
  }
  if(!assets.length){ start(); return; }
  var left=assets.length;
  assets.forEach(function(a){
    fetch(a.url).then(function(r){ return r.ok ? r.arrayBuffer() : null; }).then(function(b){
      if(b) remember(a.key, new Uint8Array(b));
      if(--left===0) start();
    }).catch(function(){ if(--left===0) start(); });
  });
})();
</script>
</body>
</html>
`;
  mkdirSync(dirname(resolve(htmlPath)), { recursive: true });
  writeFileSync(htmlPath, html);
}

const MODULE_EXT = new Set([".exe", ".dll", ".nxw", ".nxd"]);

function pushAsset(assets, path, name) {
  const key = name.replace(/\\/g, "/");
  if (assets.some((a) => a.name === key)) return;
  assets.push({ path, name: key });
}

function walkDir(dir, prefix, modules, assets) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const rel = prefix ? prefix + "/" + name : name;
    if (statSync(p).isDirectory()) walkDir(p, rel, modules, assets);
    else if (!prefix && MODULE_EXT.has(extname(name).toLowerCase())) modules.push(p);
    else pushAsset(assets, p, rel);
  }
}

function collectInputs(list) {
  const modules = [];
  const assets = [];
  const seen = new Set();
  for (const input of list) {
    const p = resolve(input);
    if (!existsSync(p)) throw new Error("Input not found: " + input);
    if (statSync(p).isDirectory()) walkDir(p, "", modules, assets);
    else if (MODULE_EXT.has(extname(p).toLowerCase())) {
      if (!seen.has(p)) {
        seen.add(p);
        modules.push(p);
      }
    } else pushAsset(assets, p, basename(p));
  }
  const files = [];
  const got = new Set();
  for (const m of modules) {
    const r = resolve(m);
    if (got.has(r)) continue;
    got.add(r);
    files.push(r);
  }
  files.sort((a, b) => {
    const rank = (p) => (/\.(exe|nxw)$/i.test(p) ? 0 : 1);
    return rank(a) - rank(b) || a.localeCompare(b);
  });
  return { files, assets };
}

function kb(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / (1024 * 1024)).toFixed(2) + " MB";
}

function looseAssetList(page, container, assets, compress) {
  const pageDir = dirname(resolve(page));
  const base = dirname(resolve(container));
  return assets.map((a) => {
    const fileRel = a.name + (compress ? ".nxz" : "");
    let url = relative(pageDir, join(base, fileRel)).split("\\").join("/");
    if (url && !url.startsWith(".") && !url.startsWith("/")) url = "./" + url;
    return { url: url || "./", key: a.name };
  });
}

function writeLooseAssets(container, assets, compress) {
  const base = dirname(resolve(container));
  for (const a of assets) {
    const raw = readFileSync(a.path);
    const dest = join(base, a.name + (compress ? ".nxz" : ""));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, compress ? writeNxz(raw) : raw);
  }
  say(`Wrote ${assets.length} asset file(s) beside ${container}${compress ? " (.nxz)" : ""}`);
}

function main(argv) {
  const { html, compress, separate, loose, out, inputs } = parseArgs(argv);
  const { files, assets } = collectInputs(inputs);
  if (files.length === 0) {
    usage();
    process.exit(1);
  }

  const packAssets = assets.length > 0 && !loose;
  const single = files.length === 1 && !packAssets;
  let container;
  if (out) container = resolve(out);
  else if (single) {
    const ext = extname(files[0]).toLowerCase();
    if (ext === ".nxw" || ext === ".nxd" || ext === ".nxp") container = files[0];
    else {
      const name = defaultModuleName(files[0]);
      container = join(dirname(files[0]), name);
    }
  } else {
    const stem = basename(files[0]).replace(/\.(exe|dll|nxw|nxd)$/i, "");
    container = join(dirname(files[0]), stem + ".nxp");
  }
  if (packAssets && !/\.nxp$/i.test(container)) {
    container = container.replace(/\.(nxw|nxd)$/i, "") + ".nxp";
  }
  mkdirSync(dirname(container), { recursive: true });

  let bytes;
  if (single && !/\.nxp$/i.test(container)) {
    const ext = extname(files[0]).toLowerCase();
    let raw;
    if (ext === ".exe" || ext === ".dll") {
      convertPe(files[0], container);
      raw = readFileSync(container);
    } else {
      raw = readFileSync(files[0]);
      if (resolve(files[0]) !== container) writeFileSync(container, raw);
    }
    const before = raw.length;
    if (compress) {
      raw = compressNxw(raw);
      writeFileSync(container, raw);
    }
    bytes = raw;
    const note = compress ? ` (compressed, ${kb(raw.length)} from ${kb(before)})` : ` (${kb(raw.length)})`;
    say("Converted: " + files[0] + " -> " + container + note);
  } else {
    const tmp = join(root, ".nxwpack-tmp");
    mkdirSync(tmp, { recursive: true });
    const modules = [];
    const zipEntries = [];
    let entry = null;
    for (const input of files) {
      const ext = extname(input).toLowerCase();
      const moduleFile = defaultModuleName(input);
      let nxwPath = input;
      if (ext === ".exe" || ext === ".dll") {
        nxwPath = join(tmp, moduleFile);
        convertPe(input, nxwPath);
      }
      const data = readFileSync(nxwPath);
      zipEntries.push({ name: `modules/${moduleFile}`, data });
      modules.push({ file: moduleFile, name: basename(input) });
      if (/\.(exe|nxw)$/i.test(basename(input)) && !entry) entry = moduleFile;
    }
    if (!entry) entry = modules[0].file;
    const pkg = {
      name: basename(container).replace(/\.nxp$/i, ""),
      entry,
      modules,
    };
    zipEntries.unshift({
      name: "package.json",
      data: Buffer.from(JSON.stringify(pkg, null, 2)),
    });
    if (packAssets) {
      for (const a of assets) {
        zipEntries.push({ name: zipAssetName(a.name), data: readFileSync(a.path) });
      }
    }
    bytes = writeZip(zipEntries, compress);
    writeFileSync(container, bytes);
    const assetNote = packAssets ? `, ${assets.length} asset(s)` : "";
    say(`Packed ${modules.length} module(s)${assetNote} -> ${container} (${kb(bytes.length)}${compress ? ", deflate" : ""})`);
  }

  if (loose && assets.length > 0) writeLooseAssets(container, assets, compress);

  if (html) {
    const page = html === true
      ? container.replace(/\.(nxw|nxd|nxp)$/i, "") + ".html"
      : resolve(html);
    const pageAssets = loose ? looseAssetList(page, container, assets, compress) : [];
    writePage(page, container, bytes, separate, pageAssets);
    say(separate ? "Page: " + page + "  (loads " + pageSrc(page, container) + ")" : "Page: " + page);
  }
}

const argv = process.argv.slice(2);
let args = argv;
let logPath = "";
if (argv[0] === "--job") {
  logPath = argv[1] + ".log";
  globalThis.__pageLog = [];
  args = readJob(argv[1]);
}

try {
  main(args);
} catch (e) {
  console.error("Error: " + (e && e.message ? e.message : e));
  if (globalThis.__pageLog) globalThis.__pageLog.push("Error: " + (e && e.message ? e.message : e));
  if (logPath) writeFileSync(logPath, (globalThis.__pageLog || []).join("\n") + "\n");
  process.exit(1);
}
if (logPath && globalThis.__pageLog) writeFileSync(logPath, globalThis.__pageLog.join("\n") + "\n");
