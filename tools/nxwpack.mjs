#!/usr/bin/env node
/**
 * Pack EXE/DLL (or prebuilt .nxw/.nxd) files into an .nxp ZIP game package.
 *
 * Usage:
 *   node tools/nxwpack.mjs -o game.nxp samples/game/game.exe samples/game/engine.dll
 *   node tools/nxwpack.mjs -o game.nxp --dir samples/game
 */
import { readFileSync, writeFileSync, copyFileSync, readdirSync, statSync, existsSync, mkdirSync } from "fs";
import { basename, join, extname, resolve } from "path";
import { spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { dirname } from "path";
import { writeZipStore } from "../runtime/js/zip.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = resolve(__dirname, "..");
const exe2nxw = join(root, "exe2nxw.exe");

function usage() {
  console.log(`nxwpack - build an NXP game package (ZIP of NXW modules)

Usage:
  node tools/nxwpack.mjs -o <out.nxp> <file.exe|file.dll|file.nxw|file.nxd> ...
  node tools/nxwpack.mjs -o <out.nxp> --dir <folder>

Folder mode converts all .exe/.dll in the folder and packs assets/ if present.
`);
}

function convertPe(inputPath, outPath) {
  if (!existsSync(exe2nxw)) {
    throw new Error(`exe2nxw.exe not found at ${exe2nxw}. Build it first.`);
  }
  let src = inputPath;
  const ext = extname(inputPath).toLowerCase();
  if (ext === ".mfx" || ext === ".sft") {
    src = join(dirname(outPath), basename(inputPath, ext) + ".__pe.dll");
    copyFileSync(inputPath, src);
  }
  const r = spawnSync(exe2nxw, [src, outPath], { encoding: "utf8" });
  if (r.status !== 0 || !existsSync(outPath)) {
    throw new Error(`exe2nxw failed for ${inputPath}: ${r.stdout || ""}${r.stderr || ""}`);
  }
}

function collectFromDir(dir) {
  const files = [];
  const visit = (d, depth) => {
    for (const name of readdirSync(d)) {
      const p = join(d, name);
      const st = statSync(p);
      if (st.isDirectory()) {
        if (depth < 2 && name.toLowerCase() !== "assets") visit(p, depth + 1);
        continue;
      }
      const ext = extname(name).toLowerCase();
      if ([".exe", ".dll", ".mfx", ".sft", ".nxw", ".nxd", ".nxcfg"].includes(ext)) files.push(p);
    }
  };
  visit(dir, 0);
  // Prefer EXE / NXW first so entry module is listed ahead of DLLs.
  files.sort((a, b) => {
    const rank = (p) => /\.(exe|nxw)$/i.test(p) ? 0 : 1;
    return rank(a) - rank(b) || a.localeCompare(b);
  });
  return files;
}

function main(argv) {
  let out = null;
  let dir = null;
  const inputs = [];
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === "-o" || argv[i] === "--output") out = argv[++i];
    else if (argv[i] === "--dir") dir = argv[++i];
    else if (argv[i] === "-h" || argv[i] === "--help") { usage(); return; }
    else inputs.push(argv[i]);
  }
  if (!out) { usage(); process.exit(1); }
  if (dir) inputs.push(...collectFromDir(dir));
  // Dedupe by resolved path (explicit args + --dir can overlap)
  const seen = new Set();
  const unique = [];
  for (const input of inputs) {
    const key = resolve(input).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(input);
  }
  inputs.length = 0;
  inputs.push(...unique);
  if (inputs.length === 0) { usage(); process.exit(1); }

  const tmp = join(root, ".nxwpack-tmp");
  mkdirSync(tmp, { recursive: true });

  const modules = [];
  const zipEntries = [];
  let entry = null;
  let cfgPath = null;
  let cfgObj = null;

  // Pull out any .nxcfg config file(s) and auto-add preload DLLs they reference.
  const peInputs = [];
  for (const input of inputs) {
    if (extname(input).toLowerCase() === ".nxcfg") {
      cfgPath = resolve(input);
      const raw = readFileSync(cfgPath, "utf8");
      try {
        cfgObj = JSON.parse(raw);
      } catch (e) {
        throw new Error(`Invalid JSON in ${input}: ${e.message}`);
      }
      continue;
    }
    peInputs.push(input);
  }
  if (cfgObj && Array.isArray(cfgObj.preload)) {
    const cfgDir = dirname(cfgPath);
    for (const rel of cfgObj.preload) {
      if (typeof rel !== "string" || !rel.trim()) continue;
      const cand = resolve(cfgDir, rel);
      const candDir = dir ? resolve(dir, rel) : null;
      const found = existsSync(cand) ? cand : (candDir && existsSync(candDir) ? candDir : null);
      if (found) {
        const k = found.toLowerCase();
        if (!seen.has(k)) {
          seen.add(k);
          peInputs.push(found);
        }
      }
    }
  }

  for (const input of peInputs) {
    const ext = extname(input).toLowerCase();
    let nxwPath = input;
    let moduleFile;
    if (ext === ".exe" || ext === ".dll" || ext === ".mfx" || ext === ".sft") {
      moduleFile = basename(input).replace(/\.(exe|dll|mfx|sft)$/i, ext === ".exe" ? ".nxw" : ".nxd");
      nxwPath = join(tmp, moduleFile);
      convertPe(resolve(input), nxwPath);
    } else {
      moduleFile = basename(input);
      nxwPath = resolve(input);
    }
    const data = new Uint8Array(readFileSync(nxwPath));
    const zipPath = `modules/${moduleFile}`;
    zipEntries.push({ name: zipPath, data });
    const origName = basename(input);
    modules.push({ file: moduleFile, name: origName });
    if (/\.exe$/i.test(origName) || /\.nxw$/i.test(moduleFile)) {
      if (!entry) entry = moduleFile;
    }
  }

  if (!entry) entry = modules[0].file;

  const pkg = {
    name: basename(out).replace(/\.nxp$/i, ""),
    entry,
    modules,
  };
  zipEntries.unshift({
    name: "package.json",
    data: new TextEncoder().encode(JSON.stringify(pkg, null, 2)),
  });
  if (cfgPath && cfgObj) {
    zipEntries.push({
      name: "config.nxcfg",
      data: new TextEncoder().encode(JSON.stringify(cfgObj, null, 2)),
    });
  }

  // Optional assets: --dir/assets plus top-level SaveData/ and Mods/
  if (dir) {
    const walkAssets = (d, prefix) => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) walkAssets(p, `${prefix}${name}/`);
        else {
          zipEntries.push({
            name: `assets/${prefix}${name}`,
            data: new Uint8Array(readFileSync(p)),
          });
        }
      }
    };
    const assetsDir = join(dir, "assets");
    if (existsSync(assetsDir) && statSync(assetsDir).isDirectory()) {
      walkAssets(assetsDir, "");
    }
    for (const extra of ["SaveData", "Mods", "Modules"]) {
      const extraDir = join(dir, extra);
      if (existsSync(extraDir) && statSync(extraDir).isDirectory()) {
        walkAssets(extraDir, `${extra}/`);
      }
    }
  }

  const zip = writeZipStore(zipEntries);
  writeFileSync(out, zip);
  console.log(`Packed ${modules.length} module(s) -> ${out} (${zip.length} bytes)`);
  console.log(`Entry: ${entry}`);
  for (const m of modules) console.log(`  - ${m.name} => modules/${m.file}`);
}

try {
  main(process.argv);
} catch (e) {
  console.error("Error:", e.message);
  process.exit(1);
}
