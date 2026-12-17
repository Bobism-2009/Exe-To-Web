/**
 * x86-32 basic-block JIT → WebAssembly.
 * Falls back to the interpreter when a block contains unsupported ops.
 */
import {
  buildBlockModule,
  REG,
  TEMP0,
  TEMP1,
  TEMP2,
  TEMP3,
  LOOP_TRIP,
  SPILL_BASE,
  LOCAL_COUNT,
} from "./wasm-emit.js";

const MAX_BLOCK_INSNS = 64;

const JIT_CACHE_MAX = 32768;
const JIT_NEG_CACHE_MAX = 8192;

export class X86WasmJIT {
  constructor(cpu, options = {}) {
    this.cpu = cpu;
    this.cache = new Map(); // eip -> { run, insns, looping, usesXmm }
    this.negCache = new Set(); // eips that failed to compile
    this.regBase = options.regBase ?? (cpu.mem.length - 256);
    this.stats = {
      compiles: 0,
      hits: 0,
      misses: 0,
      fallbacks: 0,
      nativeSteps: 0,
      cacheFlushes: 0,
      missOps: Object.create(null),
    };
    this.enabled = options.enabled !== false;
    this._interpStreak = 0;
    this.writeSpillPtr();
  }

  writeSpillPtr() {
    const v = this.regBase >>> 0;
    if (!this._spillGlobal) {
      this._spillGlobal = new WebAssembly.Global({ value: "i32", mutable: true }, v);
    } else {
      this._spillGlobal.value = v;
    }
  }

  noteMissOp(eip) {
    try {
      const b0 = this.cpu.readU8(eip);
      let key = b0.toString(16).padStart(2, "0");
      if (b0 === 0x0f || b0 === 0xf3 || b0 === 0xf2 || b0 === 0x66) {
        key += b0 === 0x0f
          ? this.cpu.readU8(eip + 1).toString(16).padStart(2, "0")
          : this.cpu.readU8(eip + 1).toString(16).padStart(2, "0");
        if (b0 === 0xf3 || b0 === 0xf2 || b0 === 0x66) {
          const b1 = this.cpu.readU8(eip + 1);
          if (b1 === 0x0f) key += this.cpu.readU8(eip + 2).toString(16).padStart(2, "0");
        }
      }
      const m = this.stats.missOps;
      m[key] = (m[key] | 0) + 1;
    } catch {
      /* ignore */
    }
  }

  cacheSet(eip, entry) {
    if (this.cache.size >= JIT_CACHE_MAX) {
      // Drop oldest entries (Map insertion order). Keep room for hot blocks.
      let n = JIT_CACHE_MAX >> 3;
      for (const k of this.cache.keys()) {
        this.cache.delete(k);
        if (--n <= 0) break;
      }
    }
    this.cache.set(eip, entry);
  }

  negCacheAdd(eip) {
    if (this.negCache.size >= JIT_NEG_CACHE_MAX) {
      let n = JIT_NEG_CACHE_MAX >> 2;
      for (const k of this.negCache) {
        this.negCache.delete(k);
        if (--n <= 0) break;
      }
    }
    this.negCache.add(eip);
  }

  /** Touch entry for LRU (Map insertion order). */
  cacheTouch(eip, entry) {
    this.cache.delete(eip);
    this.cache.set(eip, entry);
  }

  get xmmBase() {
    // 8×16-byte XMM spill just below the GPR spill area.
    return (this.regBase - 128) >>> 0;
  }

  syncRegsToMem(opts = {}) {
    const withXmm = opts.xmm !== false;
    const v = this.cpu.view;
    const b = this.regBase;
    const c = this.cpu;
    v.setUint32(b + 0, c.eax >>> 0, true);
    v.setUint32(b + 4, c.ecx >>> 0, true);
    v.setUint32(b + 8, c.edx >>> 0, true);
    v.setUint32(b + 12, c.ebx >>> 0, true);
    v.setUint32(b + 16, c.esp >>> 0, true);
    v.setUint32(b + 20, c.ebp >>> 0, true);
    v.setUint32(b + 24, c.esi >>> 0, true);
    v.setUint32(b + 28, c.edi >>> 0, true);
    v.setUint32(b + 32, c.eflags >>> 0, true);
    v.setUint32(b + 36, c.eip >>> 0, true);
    if (withXmm && c.xmm) {
      const xb = this.xmmBase;
      const mem = c.mem;
      for (let r = 0; r < 8; r++) {
        const x = c.xmm[r];
        const o = xb + r * 16;
        for (let i = 0; i < 16; i++) mem[o + i] = x[i];
      }
    }
  }

  syncRegsFromMem(opts = {}) {
    const withXmm = opts.xmm !== false;
    const v = this.cpu.view;
    const b = this.regBase;
    const c = this.cpu;
    c.eax = v.getUint32(b + 0, true);
    c.ecx = v.getUint32(b + 4, true);
    c.edx = v.getUint32(b + 8, true);
    c.ebx = v.getUint32(b + 12, true);
    c.esp = v.getUint32(b + 16, true);
    c.ebp = v.getUint32(b + 20, true);
    c.esi = v.getUint32(b + 24, true);
    c.edi = v.getUint32(b + 28, true);
    c.eflags = v.getUint32(b + 32, true);
    c.eip = v.getUint32(b + 36, true);
    if (withXmm && c.xmm) {
      const xb = this.xmmBase;
      const mem = c.mem;
      for (let r = 0; r < 8; r++) {
        const x = c.xmm[r];
        const o = xb + r * 16;
        for (let i = 0; i < 16; i++) x[i] = mem[o + i];
      }
    }
  }

  /**
   * Try to run a compiled block at cpu.eip.
   * Re-enters on same-EIP yields (loop trip budget) so hot back-edges stay in JIT.
   * @returns {'ok'|'halt'|'fallback'}
   */
  tryRunBlock() {
    if (!this.enabled) return "fallback";
    // After a miss, stay in the interpreter for a short streak so hot unsupported
    // sites don't pay a JIT lookup (and fallback++) on every single instruction.
    if (this._interpStreak > 0) {
      this._interpStreak--;
      return "fallback";
    }
    let progressed = false;
    // Allow multiple budget yields / chained blocks without returning to the
    // interpreter pump. Cap so a mis-decoded infinite path can't freeze the tab.
    for (let reenter = 0; reenter < 64; reenter++) {
      if (this.cpu.sliceLimit > 0 && this.cpu.steps >= this.cpu.sliceLimit) {
        return progressed ? "ok" : "fallback";
      }
      const start = this.cpu.eip >>> 0;

      if (this.cpu.importHandler?.isImport(start)) {
        return progressed ? "ok" : "fallback";
      }

      if (this.negCache.has(start)) {
        if (progressed) return "ok";
        this.stats.fallbacks++;
        this._interpStreak = 48;
        return "fallback";
      }

      let entry = this.cache.get(start);
      if (!entry) {
        entry = this.compileBlock(start);
        if (!entry) {
          this.noteMissOp(start);
          this.negCacheAdd(start);
          if (progressed) return "ok";
          this.stats.fallbacks++;
          this._interpStreak = 48;
          return "fallback";
        }
        this.cacheSet(start, entry);
        this.stats.compiles++;
      } else {
        this.stats.hits++;
        // Refresh LRU so hot blocks survive eviction.
        if ((this.stats.hits & 31) === 0) this.cacheTouch(start, entry);
      }

      const xmmSync = { xmm: !!entry.usesXmm };
      this.syncRegsToMem(xmmSync);
      const ecxBefore = this.cpu.ecx >>> 0;
      let next;
      try {
        next = entry.run() >>> 0;
      } catch {
        this.cache.delete(start);
        this.negCacheAdd(start);
        if (progressed) return "ok";
        this.stats.fallbacks++;
        this._interpStreak = 48;
        return "fallback";
      }
      this.syncRegsFromMem(xmmSync);
      // Looping / REP blocks may execute far more than `insns` guest ops.
      let stepCredit = entry.looping ? entry.insns * 256 : entry.insns;
      if (entry.usesRep) {
        const consumed = (ecxBefore - (this.cpu.ecx >>> 0)) >>> 0;
        stepCredit = Math.max(stepCredit, consumed || 1);
      }
      this.stats.nativeSteps += stepCredit;
      this.cpu.steps += stepCredit;
      progressed = true;

      if (next === 0) {
        this.cpu.halted = true;
        this.cpu.eip = 0;
        return "halt";
      }
      this.cpu.eip = next;
      // Slice budget exhausted — return so runAsync can rAF.
      if (this.cpu.sliceLimit > 0 && this.cpu.steps >= this.cpu.sliceLimit) {
        return "ok";
      }
      // Trip-budget / REP quantum: still at block entry — keep spinning in JIT
      // only while the slice allows.
      if (next === start) continue;
      const chained = this.cache.get(next);
      if (chained) continue;
      return "ok";
    }
    return "ok";
  }

  compileBlock(startEip) {
    const cpu = this.cpu;
    const savedEip = cpu.eip;
    cpu.eip = startEip;

    const insns = [];
    let ok = true;
    try {
      for (let n = 0; n < MAX_BLOCK_INSNS; n++) {
        const eip = cpu.eip >>> 0;
        if (cpu.importHandler?.isImport(eip)) {
          if (insns.length === 0) { ok = false; break; }
          insns.push({ kind: "exit", eip, nextEip: eip, endsBlock: true });
          break;
        }
        const before = cpu.eip >>> 0;
        const decoded = this.decodeOne(cpu);
        if (!decoded) {
          // Hand off to interpreter at the unsupported instruction
          if (insns.length === 0) { ok = false; break; }
          insns.push({ kind: "exit", eip: before, nextEip: before, endsBlock: true });
          break;
        }
        insns.push(decoded);
        if (decoded.endsBlock) break;
      }
    } catch {
      ok = false;
    }
    cpu.eip = savedEip;
    if (!ok || insns.length === 0) return null;

    const blockStart = startEip >>> 0;
    const looping = insns.some(
      (i) => (i.kind === "jcc" || i.kind === "jmp") && (i.target >>> 0) === blockStart
    );
    const usesXmm = insns.some(
      (i) => i.kind === "movdqa_load" || i.kind === "movdqa_store"
    );
    const usesRep = insns.some((i) => String(i.kind).startsWith("rep_"));

    const fallthrough = insns[insns.length - 1].nextEip >>> 0;
    let modBytes;
    try {
      modBytes = buildBlockModule((e) => {
        const emitStoreAll = () => {
          for (let i = 0; i < 10; i++) {
            e.local_get(SPILL_BASE);
            if (i) {
              e.i32_const(i * 4);
              e.i32_add();
            }
            e.local_get(i);
            e.i32_store(2, 0);
          }
        };
        const emitReturnEip = (emitEip) => {
          emitStoreAll();
          emitEip();
          e.return_();
        };
        const emitHalt = () => {
          emitStoreAll();
          e.i32_const(0);
          e.return_();
        };
        const ctx = { emitReturnEip, emitHalt, emitStoreAll, blockStart, looping };

        // Hot memcpy/string loops end with jcc back to the block entry. Emitting a
        // wasm `loop` keeps those back-edges inside native code instead of exiting
        // the module every iteration (which previously made GIF decode crawl).
        if (looping) {
          e.i32_const(262144);
          e.local_set(LOOP_TRIP);
          e.loop();
        }
        for (const insn of insns) {
          if (!this.emitInsn(e, insn, ctx)) {
            throw new Error("emit failed");
          }
        }
        if (looping) e.end();
        if (!insns[insns.length - 1].endsBlock) {
          emitReturnEip(() => e.i32_const(fallthrough));
        } else {
          // Branches already returned; satisfy ()->i32 validator
          e.unreachable();
        }
      }, { localCount: LOCAL_COUNT });
    } catch {
      return null;
    }

    const wasmMem = this.ensureWasmMemory();
    this.writeSpillPtr();
    const self = this;
    let module;
    try {
      module = new WebAssembly.Module(modBytes);
    } catch {
      return null;
    }
    const instance = new WebAssembly.Instance(module, {
      env: {
        memory: wasmMem,
        spill_base: this._spillGlobal,
        host_import: (eip) => {
          self.syncRegsFromMem();
          self.cpu.eip = eip >>> 0;
          self.cpu.dispatchImportStub();
          self.syncRegsToMem();
          return self.cpu.halted ? 1 : 0;
        },
      },
    });

    return {
      run: instance.exports.run,
      insns: insns.length,
      looping,
      usesXmm,
      usesRep,
    };
  }

  ensureWasmMemory() {
    if (this._wasmMem) return this._wasmMem;
    const pages = Math.max(1, Math.ceil(this.cpu.mem.length / 65536));
    // Allow growth — large assets may be mapped after the JIT is already live.
    const maxPages = 8192; // 512 MiB
    this._wasmMem = new WebAssembly.Memory({ initial: pages, maximum: maxPages });
    const view = new Uint8Array(this._wasmMem.buffer);
    view.set(this.cpu.mem.subarray(0, Math.min(this.cpu.mem.length, view.length)));
    this.cpu.mem = view;
    this.cpu.view = new DataView(this._wasmMem.buffer);
    this.regBase = view.length - 256;
    this.writeSpillPtr();
    if (typeof this.cpu.onMemorySwap === "function") this.cpu.onMemorySwap(view, this._wasmMem.buffer);
    return this._wasmMem;
  }

  /**
   * Grow WASM guest memory to at least newSize bytes.
   * Spill base is published via env.spill_base global — compiled blocks load it
   * at runtime, so relocating spill does NOT require flushing the code cache.
   */
  growTo(newSize, opts = {}) {
    const moveSpill = opts.moveSpill === true;
    if (!this._wasmMem) {
      // ensureGuestMem before first JIT compile — just resize the JS buffer.
      if (newSize <= this.cpu.mem.length) return;
      const grown = new Uint8Array(newSize);
      grown.set(this.cpu.mem);
      this.cpu.mem = grown;
      this.cpu.view = new DataView(grown.buffer);
      this.regBase = grown.length - 256;
      this.writeSpillPtr();
      if (typeof this.cpu.onMemorySwap === "function") this.cpu.onMemorySwap(grown);
      return;
    }
    const needPages = Math.max(1, Math.ceil(newSize / 65536));
    const curPages = this._wasmMem.buffer.byteLength / 65536;
    if (needPages > curPages) {
      this._wasmMem.grow(needPages - curPages);
    }
    const view = new Uint8Array(this._wasmMem.buffer);
    // Preserve guest bytes that lived in a temporary grow buffer (caller may have
    // already copied into cpu.mem before calling us — prefer the longer source).
    if (this.cpu.mem !== view && this.cpu.mem?.length) {
      const n = Math.min(this.cpu.mem.length, view.length);
      if (n > curPages * 65536) {
        // Copy only the newly-visible region if old wasm was shorter.
        view.set(this.cpu.mem.subarray(curPages * 65536, n), curPages * 65536);
      }
    }
    this.cpu.mem = view;
    this.cpu.view = new DataView(this._wasmMem.buffer);
    const oldRegBase = this.regBase;
    const spillFits = oldRegBase != null && oldRegBase + 256 <= view.length;
    if (moveSpill || !spillFits) {
      const nextBase = view.length - 256;
      if (oldRegBase !== nextBase && oldRegBase != null && oldRegBase + 40 <= view.length) {
        // Relocate GPR spill bytes so in-flight host state stays coherent.
        view.copyWithin(nextBase, oldRegBase, oldRegBase + 40);
        if (oldRegBase >= 128) {
          view.copyWithin(nextBase - 128, oldRegBase - 128, oldRegBase);
        }
      }
      this.regBase = nextBase;
    }
    this.writeSpillPtr();
    // Cache stays valid — blocks load spill base from env.spill_base global.
    if (typeof this.cpu.onMemorySwap === "function") this.cpu.onMemorySwap(view, this._wasmMem.buffer);
  }

  // --- decode ---
  decodeOne(cpu) {
    const start = cpu.eip >>> 0;
    let op = cpu.readU8(cpu.eip++);
    let opSize16 = false;
    let f3 = false;
    let rep = false;
    // skip prefixes; honor 0x66 (operand-size) for a few hot MOV forms.
    // F3 C3/C2 is the MSVC "rep ret" padding — not a string op.
    // F3 0F 6F/7F is MOVDQU (treat like MOVDQA).
    // F3 A4/A5/AA/AB is REP MOVS/STOS (memset/memcpy).
    for (;;) {
      if (op === 0x66) { opSize16 = true; op = cpu.readU8(cpu.eip++); continue; }
      // FS/GS need segment translation — leave to interpreter.
      if (op === 0x64 || op === 0x65) return null;
      if (op === 0x67 || op === 0x2e || op === 0x3e ||
          op === 0x26 || op === 0x36 || op === 0xf0) {
        op = cpu.readU8(cpu.eip++);
        continue;
      }
      if (op === 0xf3) {
        const nxt = cpu.readU8(cpu.eip);
        if (nxt === 0xc3 || nxt === 0xc2) {
          op = cpu.readU8(cpu.eip++);
          break;
        }
        if (nxt === 0x0f) {
          f3 = true;
          op = cpu.readU8(cpu.eip++);
          continue;
        }
        // REP MOVS/STOS — leave to the interpreter (log1-era path). JIT quanta
        // here were far slower than one large interpreter burst per step.
        return null;
      }
      if (op === 0xf2) return null;
      break;
    }

    const peekModRM = () => {
      const modrm = cpu.readU8(cpu.eip);
      return { modrm, mod: modrm >> 6, reg: (modrm >> 3) & 7, rm: modrm & 7 };
    };

    const consumeModRM = () => {
      const modrm = cpu.readU8(cpu.eip++);
      const mod = modrm >> 6;
      const reg = (modrm >> 3) & 7;
      const rm = modrm & 7;
      let sib = null;
      let disp = 0;
      let abs = null;
      if (mod !== 3) {
        if (rm === 4) {
          sib = cpu.readU8(cpu.eip++);
        }
        if (rm === 5 && mod === 0 && sib === null) {
          abs = cpu.readU32(cpu.eip); cpu.eip += 4;
        } else if (sib !== null) {
          const base = sib & 7;
          if (base === 5 && mod === 0) { abs = cpu.readU32(cpu.eip); cpu.eip += 4; }
          else if (mod === 1) disp = cpu.readU8(cpu.eip++) << 24 >> 24;
          else if (mod === 2) { disp = cpu.readU32(cpu.eip) | 0; cpu.eip += 4; }
        } else {
          if (mod === 1) disp = cpu.readU8(cpu.eip++) << 24 >> 24;
          else if (mod === 2) { disp = cpu.readU32(cpu.eip) | 0; cpu.eip += 4; }
        }
      }
      return { modrm, mod, reg, rm, sib, disp, abs };
    };

    // 0x66: 16-bit GPR MOVs, or SSE2 MOVDQA (66 0F 6F/7F). Else → interpreter.
    if (opSize16 && op !== 0x89 && op !== 0x8b && op !== 0x0f) return null;

    if (op === 0x90) return { kind: "nop", nextEip: cpu.eip >>> 0, endsBlock: false };
    if (op === 0xcc) return { kind: "nop", nextEip: cpu.eip >>> 0, endsBlock: false };

    if (op === 0xc3) return { kind: "ret", nextEip: cpu.eip >>> 0, endsBlock: true };
    if (op === 0xc2) {
      const imm = cpu.readU16(cpu.eip); cpu.eip += 2;
      return { kind: "ret_imm", imm, nextEip: cpu.eip >>> 0, endsBlock: true };
    }
    if (op === 0xc9) return { kind: "leave", nextEip: cpu.eip >>> 0, endsBlock: false };

    if (op >= 0x50 && op <= 0x57) {
      return { kind: "push_r", r: op - 0x50, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op >= 0x58 && op <= 0x5f) {
      return { kind: "pop_r", r: op - 0x58, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x6a) {
      const imm = cpu.readU8(cpu.eip++) << 24 >> 24;
      return { kind: "push_imm", imm, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x68) {
      const imm = cpu.readU32(cpu.eip); cpu.eip += 4;
      return { kind: "push_imm", imm: imm | 0, nextEip: cpu.eip >>> 0, endsBlock: false };
    }

    if (op === 0xe8) {
      const rel = cpu.readU32(cpu.eip) | 0; cpu.eip += 4;
      const next = cpu.eip >>> 0;
      const target = (next + rel) >>> 0;
      return { kind: "call", target, ret: next, nextEip: next, endsBlock: true };
    }
    if (op === 0xe9) {
      const rel = cpu.readU32(cpu.eip) | 0; cpu.eip += 4;
      const target = (cpu.eip + rel) >>> 0;
      return { kind: "jmp", target, nextEip: cpu.eip >>> 0, endsBlock: true };
    }
    if (op === 0xeb) {
      const rel = cpu.readU8(cpu.eip++) << 24 >> 24;
      const target = (cpu.eip + rel) >>> 0;
      return { kind: "jmp", target, nextEip: cpu.eip >>> 0, endsBlock: true };
    }
    if (op >= 0x70 && op <= 0x7f) {
      const rel = cpu.readU8(cpu.eip++) << 24 >> 24;
      const next = cpu.eip >>> 0;
      const target = (next + rel) >>> 0;
      return { kind: "jcc", cc: op & 0xf, target, next, nextEip: next, endsBlock: true };
    }

    if (op >= 0xb8 && op <= 0xbf) {
      const imm = cpu.readU32(cpu.eip); cpu.eip += 4;
      return { kind: "mov_ri", r: op - 0xb8, imm, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0xa1) {
      const abs = cpu.readU32(cpu.eip); cpu.eip += 4;
      return { kind: "mov_eax_moffs", abs, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0xa3) {
      const abs = cpu.readU32(cpu.eip); cpu.eip += 4;
      return { kind: "mov_moffs_eax", abs, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0xa4) {
      return {
        kind: rep ? "rep_movsb" : "movsb",
        eip: start,
        nextEip: cpu.eip >>> 0,
        endsBlock: !!rep,
      };
    }
    if (op === 0xa5) {
      const sz = opSize16 ? 2 : 4;
      return {
        kind: rep ? (sz === 2 ? "rep_movsw" : "rep_movsd") : (sz === 2 ? "movsw" : "movsd"),
        eip: start,
        nextEip: cpu.eip >>> 0,
        endsBlock: !!rep,
      };
    }
    if (op === 0xaa) {
      return {
        kind: rep ? "rep_stosb" : "stosb",
        eip: start,
        nextEip: cpu.eip >>> 0,
        endsBlock: !!rep,
      };
    }
    if (op === 0xab) {
      const sz = opSize16 ? 2 : 4;
      return {
        kind: rep ? (sz === 2 ? "rep_stosw" : "rep_stosd") : (sz === 2 ? "stosw" : "stosd"),
        eip: start,
        nextEip: cpu.eip >>> 0,
        endsBlock: !!rep,
      };
    }
    if (op === 0xa8) {
      const imm = cpu.readU8(cpu.eip++);
      return { kind: "test_al_imm", imm, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0xa9) {
      const imm = cpu.readU32(cpu.eip); cpu.eip += 4;
      return { kind: "test_eax", imm, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op >= 0xb0 && op <= 0xb7) {
      const imm = cpu.readU8(cpu.eip++);
      return { kind: "mov8_ri", r: op - 0xb0, imm, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x99) {
      return { kind: "cdq", nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0xf8) return { kind: "clc", nextEip: cpu.eip >>> 0, endsBlock: false };
    if (op === 0xf9) return { kind: "stc", nextEip: cpu.eip >>> 0, endsBlock: false };
    if (op === 0xfc) return { kind: "cld", nextEip: cpu.eip >>> 0, endsBlock: false };
    if (op === 0xfd) return { kind: "std", nextEip: cpu.eip >>> 0, endsBlock: false };
    if (op >= 0x91 && op <= 0x97) {
      return { kind: "xchg_eax", r: op - 0x90, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x87) {
      const m = consumeModRM();
      return { kind: "xchg_rm", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x8f) {
      const m = consumeModRM();
      if (m.reg !== 0) return null;
      return { kind: "pop_m", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x69 || op === 0x6b) {
      const m = consumeModRM();
      const imm = op === 0x6b
        ? (cpu.readU8(cpu.eip++) << 24 >> 24)
        : (cpu.readU32(cpu.eip) | 0);
      if (op === 0x69) cpu.eip += 4;
      return { kind: "imul_imm", ...m, imm, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x11 || op === 0x13) {
      const m = consumeModRM();
      return { kind: op === 0x11 ? "adc_mr" : "adc_rm", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x15) {
      const imm = cpu.readU32(cpu.eip); cpu.eip += 4;
      return { kind: "adc_eax", imm, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x05) {
      const imm = cpu.readU32(cpu.eip); cpu.eip += 4;
      return { kind: "add_eax", imm, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x2d) {
      const imm = cpu.readU32(cpu.eip); cpu.eip += 4;
      return { kind: "sub_eax", imm, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x25) {
      const imm = cpu.readU32(cpu.eip); cpu.eip += 4;
      return { kind: "and_eax", imm, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x0d) {
      const imm = cpu.readU32(cpu.eip); cpu.eip += 4;
      return { kind: "or_eax", imm, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x35) {
      const imm = cpu.readU32(cpu.eip); cpu.eip += 4;
      return { kind: "xor_eax", imm, nextEip: cpu.eip >>> 0, endsBlock: false };
    }

    if (op === 0x89) {
      const m = consumeModRM();
      if (opSize16) return { kind: "mov16_mr", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
      return { kind: "mov_mr", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x8b) {
      const m = consumeModRM();
      if (opSize16) return { kind: "mov16_rm", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
      return { kind: "mov_rm", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    // Byte MOV — GIF LZW clear loop uses these heavily.
    if (op === 0x88) {
      if (opSize16) return null;
      const m = consumeModRM();
      return { kind: "mov8_mr", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x8a) {
      if (opSize16) return null;
      const m = consumeModRM();
      return { kind: "mov8_rm", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x8d) {
      const m = consumeModRM();
      if (m.mod === 3) return null;
      return { kind: "lea", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0xc7) {
      const m = consumeModRM();
      const imm = cpu.readU32(cpu.eip); cpu.eip += 4;
      return { kind: "mov_mi", ...m, imm, nextEip: cpu.eip >>> 0, endsBlock: false };
    }

    if (op === 0x31 || op === 0x33) {
      const m = consumeModRM();
      return { kind: op === 0x31 ? "xor_mr" : "xor_rm", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x01 || op === 0x03) {
      const m = consumeModRM();
      return { kind: op === 0x01 ? "add_mr" : "add_rm", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x29 || op === 0x2b) {
      const m = consumeModRM();
      return { kind: op === 0x29 ? "sub_mr" : "sub_rm", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x21 || op === 0x23) {
      const m = consumeModRM();
      return { kind: op === 0x21 ? "and_mr" : "and_rm", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x09 || op === 0x0b) {
      const m = consumeModRM();
      return { kind: op === 0x09 ? "or_mr" : "or_rm", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x39 || op === 0x3b) {
      const m = consumeModRM();
      return { kind: op === 0x39 ? "cmp_mr" : "cmp_rm", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x85) {
      const m = consumeModRM();
      return { kind: "test_rm", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x84) {
      const m = consumeModRM();
      return { kind: "test8_rm", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x80) {
      const m = consumeModRM();
      const imm = cpu.readU8(cpu.eip++);
      if (m.reg === 7) return { kind: "cmp8_imm", ...m, imm, nextEip: cpu.eip >>> 0, endsBlock: false };
      if (m.reg === 4) return { kind: "and8_imm", ...m, imm, nextEip: cpu.eip >>> 0, endsBlock: false };
      if (m.reg === 0) return { kind: "add8_imm", ...m, imm, nextEip: cpu.eip >>> 0, endsBlock: false };
      if (m.reg === 1) return { kind: "or8_imm", ...m, imm, nextEip: cpu.eip >>> 0, endsBlock: false };
      if (m.reg === 5) return { kind: "sub8_imm", ...m, imm, nextEip: cpu.eip >>> 0, endsBlock: false };
      if (m.reg === 6) return { kind: "xor8_imm", ...m, imm, nextEip: cpu.eip >>> 0, endsBlock: false };
      return null;
    }
    if (op === 0x1b || op === 0x19) {
      const m = consumeModRM();
      return { kind: op === 0x1b ? "sbb_rm" : "sbb_mr", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0xf7) {
      const m = consumeModRM();
      if (m.reg === 0) {
        const imm = cpu.readU32(cpu.eip); cpu.eip += 4;
        return { kind: "test_imm", ...m, imm, nextEip: cpu.eip >>> 0, endsBlock: false };
      }
      if (m.reg === 2) return { kind: "not", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
      if (m.reg === 3) return { kind: "neg", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
      return null;
    }
    if (op === 0x3c) {
      const imm = cpu.readU8(cpu.eip++);
      return { kind: "cmp_al_imm", imm, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x3d) {
      const imm = cpu.readU32(cpu.eip); cpu.eip += 4;
      return { kind: "cmp_imm_eax", imm, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0xc6) {
      const m = consumeModRM();
      if (m.reg !== 0) return null;
      const imm = cpu.readU8(cpu.eip++);
      return { kind: "mov8_mi", ...m, imm, nextEip: cpu.eip >>> 0, endsBlock: false };
    }

    if (op === 0x83) {
      const m = consumeModRM();
      const imm = cpu.readU8(cpu.eip++) << 24 >> 24;
      return { kind: "alu83", ...m, imm, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0x81) {
      const m = consumeModRM();
      const imm = cpu.readU32(cpu.eip); cpu.eip += 4;
      return { kind: "alu81", ...m, imm: imm | 0, nextEip: cpu.eip >>> 0, endsBlock: false };
    }

    if (op >= 0x40 && op <= 0x47) {
      return { kind: "inc_r", r: op - 0x40, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op >= 0x48 && op <= 0x4f) {
      return { kind: "dec_r", r: op - 0x48, nextEip: cpu.eip >>> 0, endsBlock: false };
    }

    if (op === 0xff) {
      const m = consumeModRM();
      if (m.reg === 0) return { kind: "inc_m", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
      if (m.reg === 1) return { kind: "dec_m", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
      if (m.reg === 2) return { kind: "call_m", ...m, nextEip: cpu.eip >>> 0, endsBlock: true };
      if (m.reg === 4) return { kind: "jmp_m", ...m, nextEip: cpu.eip >>> 0, endsBlock: true };
      if (m.reg === 6) return { kind: "push_m", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
      return null;
    }

    if (op === 0x0f) {
      const op2 = cpu.readU8(cpu.eip++);
      if (op2 >= 0x80 && op2 <= 0x8f) {
        if (opSize16) return null;
        const rel = cpu.readU32(cpu.eip) | 0; cpu.eip += 4;
        const next = cpu.eip >>> 0;
        return { kind: "jcc", cc: op2 & 0xf, target: (next + rel) >>> 0, next, nextEip: next, endsBlock: true };
      }
      if (op2 === 0x1f || op2 === 0x1e) {
        if (opSize16) return null;
        consumeModRM();
        return { kind: "nop", nextEip: cpu.eip >>> 0, endsBlock: false };
      }
      if (op2 === 0xb6 || op2 === 0xb7) {
        if (opSize16) return null;
        const m = consumeModRM();
        return { kind: op2 === 0xb6 ? "movzx8" : "movzx16", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
      }
      // 66/F3 0F 6F/7F MOVDQA/MOVDQU — ImageLib memcpy hot path.
      if ((opSize16 || f3) && (op2 === 0x6f || op2 === 0x7f)) {
        const m = consumeModRM();
        return {
          kind: op2 === 0x6f ? "movdqa_load" : "movdqa_store",
          ...m,
          nextEip: cpu.eip >>> 0,
          endsBlock: false,
        };
      }
      if (op2 === 0xbe || op2 === 0xbf) {
        if (opSize16) return null;
        const m = consumeModRM();
        return { kind: op2 === 0xbe ? "movsx8" : "movsx16", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
      }
      if (op2 >= 0x90 && op2 <= 0x9f) {
        if (opSize16) return null;
        const m = consumeModRM();
        return { kind: "setcc", cc: op2 & 0xf, ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
      }
      if (op2 === 0xaf) {
        if (opSize16) return null;
        const m = consumeModRM();
        return { kind: "imul_rm", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
      }
      return null;
    }

    if (op === 0xc1) {
      const m = consumeModRM();
      const imm = cpu.readU8(cpu.eip++);
      return { kind: "shift_imm", ...m, imm: imm & 31, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0xd1) {
      const m = consumeModRM();
      return { kind: "shift_imm", ...m, imm: 1, nextEip: cpu.eip >>> 0, endsBlock: false };
    }
    if (op === 0xd3) {
      const m = consumeModRM();
      return { kind: "shift_cl", ...m, nextEip: cpu.eip >>> 0, endsBlock: false };
    }

    void peekModRM;
    return null;
  }

  // --- emit ---
  /** Copy 16 bytes between guest addr (in TEMP0) and XMM spill slot. */
  emitXmmMemCopy(e, xmmIndex, toMem) {
    // slot = SPILL_BASE - 128 + xmmIndex*16  (XMM lives just below GPR spill)
    const xmmOff = ((xmmIndex & 7) * 16 - 128) | 0;
    for (let i = 0; i < 4; i++) {
      const off = (xmmOff + i * 4) | 0;
      if (toMem) {
        e.local_get(TEMP0);
        if (i) {
          e.i32_const(i * 4);
          e.i32_add();
        }
        e.local_get(SPILL_BASE);
        e.i32_const(off);
        e.i32_add();
        e.i32_load(2, 0);
        e.i32_store(2, 0);
      } else {
        e.local_get(SPILL_BASE);
        e.i32_const(off);
        e.i32_add();
        e.local_get(TEMP0);
        if (i) {
          e.i32_const(i * 4);
          e.i32_add();
        }
        e.i32_load(2, 0);
        e.i32_store(2, 0);
      }
    }
    return true;
  }

  /** EDI/ESI ± size depending on DF (EFLAGS bit 10). ptrLocal updated in place. */
  emitAdvanceStrPtr(e, ptrLocal, size) {
    e.local_get(REG.EFLAGS);
    e.i32_const(0x400);
    e.i32_and();
    e.if_();
    e.local_get(ptrLocal);
    e.i32_const(size);
    e.i32_sub();
    e.local_set(ptrLocal);
    e.else_();
    e.local_get(ptrLocal);
    e.i32_const(size);
    e.i32_add();
    e.local_set(ptrLocal);
    e.end();
  }

  /**
   * REP STOS/MOVS for one quantum. If ECX remains, return insn.eip so the
   * block re-enters; otherwise fall through to nextEip. Never truncates the
   * guest count (old clamp-to-max was corrupting large memsets).
   */
  emitRepStos(e, size, insn, ctx) {
    const { emitReturnEip } = ctx;
    // TEMP0 = min(ecx, QUANTUM)
    e.local_get(REG.ECX);
    e.i32_const(REP_QUANTUM);
    e.i32_lt_u();
    e.if_();
    e.local_get(REG.ECX);
    e.else_();
    e.i32_const(REP_QUANTUM);
    e.end();
    e.local_set(TEMP0);

    e.block();
    e.loop();
    e.local_get(TEMP0);
    e.i32_eqz();
    e.br_if(1);
    e.local_get(REG.EDI);
    e.local_get(REG.EAX);
    if (size === 1) e.i32_store8(0, 0);
    else if (size === 2) e.i32_store16(1, 0);
    else e.i32_store(2, 0);
    this.emitAdvanceStrPtr(e, REG.EDI, size);
    e.local_get(TEMP0);
    e.i32_const(1);
    e.i32_sub();
    e.local_set(TEMP0);
    e.local_get(REG.ECX);
    e.i32_const(1);
    e.i32_sub();
    e.local_set(REG.ECX);
    e.br(0);
    e.end();
    e.end();

    e.local_get(REG.ECX);
    e.i32_eqz();
    e.if_();
    emitReturnEip(() => e.i32_const(insn.nextEip >>> 0));
    e.else_();
    emitReturnEip(() => e.i32_const(insn.eip >>> 0));
    e.end();
    return true;
  }

  emitRepMovs(e, size, insn, ctx) {
    const { emitReturnEip } = ctx;
    e.local_get(REG.ECX);
    e.i32_const(REP_QUANTUM);
    e.i32_lt_u();
    e.if_();
    e.local_get(REG.ECX);
    e.else_();
    e.i32_const(REP_QUANTUM);
    e.end();
    e.local_set(TEMP0);

    e.block();
    e.loop();
    e.local_get(TEMP0);
    e.i32_eqz();
    e.br_if(1);
    e.local_get(REG.EDI);
    e.local_get(REG.ESI);
    if (size === 1) e.i32_load8_u(0, 0);
    else if (size === 2) e.i32_load16_u(1, 0);
    else e.i32_load(2, 0);
    if (size === 1) e.i32_store8(0, 0);
    else if (size === 2) e.i32_store16(1, 0);
    else e.i32_store(2, 0);
    this.emitAdvanceStrPtr(e, REG.ESI, size);
    this.emitAdvanceStrPtr(e, REG.EDI, size);
    e.local_get(TEMP0);
    e.i32_const(1);
    e.i32_sub();
    e.local_set(TEMP0);
    e.local_get(REG.ECX);
    e.i32_const(1);
    e.i32_sub();
    e.local_set(REG.ECX);
    e.br(0);
    e.end();
    e.end();

    e.local_get(REG.ECX);
    e.i32_eqz();
    e.if_();
    emitReturnEip(() => e.i32_const(insn.nextEip >>> 0));
    e.else_();
    emitReturnEip(() => e.i32_const(insn.eip >>> 0));
    e.end();
    return true;
  }

  emitAddr(e, m) {
    // push address i32 onto stack
    if (m.mod === 3) return false;
    if (m.abs !== null && m.sib === null && m.mod === 0 && m.rm === 5) {
      e.i32_const(m.abs >>> 0);
      return true;
    }
    if (m.sib !== null) {
      const base = m.sib & 7;
      const index = (m.sib >> 3) & 7;
      const scale = m.sib >> 6;
      if (base === 5 && m.mod === 0) {
        e.i32_const((m.abs || 0) >>> 0);
      } else {
        e.local_get(base);
      }
      if (index !== 4) {
        e.local_get(index);
        if (scale) { e.i32_const(scale); e.i32_shl(); }
        e.i32_add();
      }
      if (m.disp) { e.i32_const(m.disp | 0); e.i32_add(); }
      return true;
    }
    e.local_get(m.rm);
    if (m.disp) { e.i32_const(m.disp | 0); e.i32_add(); }
    return true;
  }

  emitLoad32(e, m) {
    if (m.mod === 3) { e.local_get(m.rm); return true; }
    if (!this.emitAddr(e, m)) return false;
    e.i32_load(2, 0);
    return true;
  }

  emitStore32(e, m, valLocal) {
    if (m.mod === 3) { e.local_get(valLocal); e.local_set(m.rm); return true; }
    if (!this.emitAddr(e, m)) return false;
    e.local_get(valLocal);
    e.i32_store(2, 0);
    return true;
  }

  emitFlagsLogic(e, valEmit) {
    // Must leave the stack empty — a leftover value makes later jcc/if use the wrong cond.
    valEmit();
    e.local_set(TEMP0);
    e.i32_const(0x202);
    e.local_get(TEMP0); e.i32_eqz(); e.i32_const(6); e.i32_shl(); e.i32_or(); // ZF
    e.local_get(TEMP0); e.i32_const(31); e.i32_shr_u(); e.i32_const(7); e.i32_shl(); e.i32_or(); // SF
    e.local_set(REG.EFLAGS);
  }

  /** ADD flags: ZF/SF/CF/OF. a+b → result in TEMP0 already stored to dest. */
  emitFlagsAdd(e, aLocal, bLocal, resultLocal) {
    e.i32_const(0x202);
    e.local_get(resultLocal); e.i32_eqz(); e.i32_const(6); e.i32_shl(); e.i32_or(); // ZF
    e.local_get(resultLocal); e.i32_const(31); e.i32_shr_u(); e.i32_const(7); e.i32_shl(); e.i32_or(); // SF
    // CF = unsigned(result) < unsigned(a)
    e.local_get(resultLocal); e.local_get(aLocal); e.i32_lt_u(); e.i32_or();
    // OF = ((a^~b) & (a^result)) bit31  — same as ((a^result)&(b^result)) for add
    e.local_get(aLocal); e.local_get(resultLocal); e.i32_xor();
    e.local_get(bLocal); e.local_get(resultLocal); e.i32_xor();
    e.i32_and(); e.i32_const(31); e.i32_shr_u(); e.i32_const(11); e.i32_shl(); e.i32_or();
    e.local_set(REG.EFLAGS);
  }

  /** SUB flags: ZF/SF/CF/OF. */
  emitFlagsSub(e, aLocal, bLocal, resultLocal) {
    e.i32_const(0x202);
    e.local_get(resultLocal); e.i32_eqz(); e.i32_const(6); e.i32_shl(); e.i32_or(); // ZF
    e.local_get(resultLocal); e.i32_const(31); e.i32_shr_u(); e.i32_const(7); e.i32_shl(); e.i32_or(); // SF
    // CF = a < b (unsigned)
    e.local_get(aLocal); e.local_get(bLocal); e.i32_lt_u(); e.i32_or();
    // OF = ((a^b) & (a^result)) bit31
    e.local_get(aLocal); e.local_get(bLocal); e.i32_xor();
    e.local_get(aLocal); e.local_get(resultLocal); e.i32_xor();
    e.i32_and(); e.i32_const(31); e.i32_shr_u(); e.i32_const(11); e.i32_shl(); e.i32_or();
    e.local_set(REG.EFLAGS);
  }

  emitFlagsCmp(e, aLocal, bLocal) {
    // result in TEMP2 (do not clobber aLocal/bLocal — they may be TEMP0/TEMP1)
    e.local_get(aLocal); e.local_get(bLocal); e.i32_sub(); e.local_set(TEMP2);
    e.i32_const(0x202);
    e.local_get(TEMP2); e.i32_eqz(); e.i32_const(6); e.i32_shl(); e.i32_or(); // ZF
    e.local_get(aLocal); e.local_get(bLocal); e.i32_lt_u(); e.i32_or(); // CF
    e.local_get(TEMP2); e.i32_const(31); e.i32_shr_u(); e.i32_const(7); e.i32_shl(); e.i32_or(); // SF
    // OF = ((a^b) & (a^r)) bit31
    e.local_get(aLocal); e.local_get(bLocal); e.i32_xor();
    e.local_get(aLocal); e.local_get(TEMP2); e.i32_xor();
    e.i32_and(); e.i32_const(31); e.i32_shr_u(); e.i32_const(11); e.i32_shl(); e.i32_or();
    e.local_set(REG.EFLAGS);
  }

  emitCond(e, cc) {
    const zf = () => { e.local_get(REG.EFLAGS); e.i32_const(0x40); e.i32_and(); };
    const cf = () => { e.local_get(REG.EFLAGS); e.i32_const(1); e.i32_and(); };
    const sfBit = () => { e.local_get(REG.EFLAGS); e.i32_const(0x80); e.i32_and(); e.i32_const(0); e.i32_ne(); };
    const ofBit = () => { e.local_get(REG.EFLAGS); e.i32_const(0x800); e.i32_and(); e.i32_const(0); e.i32_ne(); };
    switch (cc) {
      case 0x2: cf(); break; // b
      case 0x3: cf(); e.i32_eqz(); break; // ae
      case 0x4: zf(); break; // e
      case 0x5: zf(); e.i32_eqz(); break; // ne
      case 0x6: cf(); e.local_set(TEMP0); zf(); e.local_get(TEMP0); e.i32_or(); break; // be
      case 0x7: cf(); e.i32_eqz(); e.local_set(TEMP0); zf(); e.i32_eqz(); e.local_get(TEMP0); e.i32_and(); break; // a
      case 0x8: sfBit(); break;
      case 0x9: sfBit(); e.i32_eqz(); break;
      case 0xc: sfBit(); e.local_set(TEMP0); ofBit(); e.local_get(TEMP0); e.i32_xor(); break; // l
      case 0xd: sfBit(); e.local_set(TEMP0); ofBit(); e.local_get(TEMP0); e.i32_xor(); e.i32_eqz(); break; // ge
      case 0xe: zf(); e.local_set(TEMP1); sfBit(); e.local_set(TEMP0); ofBit(); e.local_get(TEMP0); e.i32_xor(); e.local_get(TEMP1); e.i32_or(); break; // le
      case 0xf: zf(); e.i32_eqz(); e.local_set(TEMP1); sfBit(); e.local_set(TEMP0); ofBit(); e.local_get(TEMP0); e.i32_xor(); e.i32_eqz(); e.local_get(TEMP1); e.i32_and(); break; // g
      default: e.i32_const(0);
    }
  }

  emitInsn(e, insn, ctx) {
    const { emitReturnEip, emitHalt, blockStart = 0, looping = false } = ctx;

    switch (insn.kind) {
      case "nop":
      case "exit":
        if (insn.kind === "exit") emitReturnEip(() => e.i32_const(insn.eip));
        return true;
      case "mov_ri":
        e.i32_const(insn.imm >>> 0); e.local_set(insn.r); return true;
      case "mov_eax_moffs":
        e.i32_const(insn.abs >>> 0); e.i32_load(2, 0); e.local_set(REG.EAX); return true;
      case "mov_moffs_eax":
        e.i32_const(insn.abs >>> 0); e.local_get(REG.EAX); e.i32_store(2, 0); return true;
      case "test_eax":
        e.local_get(REG.EAX); e.i32_const(insn.imm >>> 0); e.i32_and(); e.local_set(TEMP0);
        this.emitFlagsLogic(e, () => e.local_get(TEMP0)); return true;
      case "add_eax":
        e.local_get(REG.EAX); e.local_set(TEMP1);
        e.i32_const(insn.imm >>> 0); e.local_set(TEMP2);
        e.local_get(TEMP1); e.local_get(TEMP2); e.i32_add(); e.local_set(REG.EAX);
        this.emitFlagsAdd(e, TEMP1, TEMP2, REG.EAX); return true;
      case "sub_eax":
        e.local_get(REG.EAX); e.local_set(TEMP1);
        e.i32_const(insn.imm >>> 0); e.local_set(TEMP2);
        e.local_get(TEMP1); e.local_get(TEMP2); e.i32_sub(); e.local_set(REG.EAX);
        this.emitFlagsSub(e, TEMP1, TEMP2, REG.EAX); return true;
      case "and_eax":
        e.local_get(REG.EAX); e.i32_const(insn.imm >>> 0); e.i32_and(); e.local_set(REG.EAX);
        this.emitFlagsLogic(e, () => e.local_get(REG.EAX)); return true;
      case "or_eax":
        e.local_get(REG.EAX); e.i32_const(insn.imm >>> 0); e.i32_or(); e.local_set(REG.EAX); return true;
      case "xor_eax":
        e.local_get(REG.EAX); e.i32_const(insn.imm >>> 0); e.i32_xor(); e.local_set(REG.EAX);
        this.emitFlagsLogic(e, () => e.local_get(REG.EAX)); return true;
      case "push_r":
        e.local_get(REG.ESP); e.i32_const(4); e.i32_sub(); e.local_tee(REG.ESP);
        e.local_get(insn.r); e.i32_store(2, 0); return true;
      case "pop_r":
        e.local_get(REG.ESP); e.i32_load(2, 0); e.local_set(insn.r);
        e.local_get(REG.ESP); e.i32_const(4); e.i32_add(); e.local_set(REG.ESP); return true;
      case "push_imm":
        e.local_get(REG.ESP); e.i32_const(4); e.i32_sub(); e.local_tee(REG.ESP);
        e.i32_const(insn.imm | 0); e.i32_store(2, 0); return true;
      case "push_m":
        if (!this.emitLoad32(e, insn)) return false;
        e.local_set(TEMP0);
        e.local_get(REG.ESP); e.i32_const(4); e.i32_sub(); e.local_tee(REG.ESP);
        e.local_get(TEMP0); e.i32_store(2, 0); return true;
      case "leave":
        // mov esp, ebp; pop ebp
        e.local_get(REG.EBP); e.local_set(REG.ESP);
        e.local_get(REG.ESP); e.i32_load(2, 0); e.local_set(REG.EBP);
        e.local_get(REG.ESP); e.i32_const(4); e.i32_add(); e.local_set(REG.ESP);
        return true;
      case "ret":
        e.local_get(REG.ESP); e.i32_load(2, 0); e.local_set(TEMP0);
        e.local_get(REG.ESP); e.i32_const(4); e.i32_add(); e.local_set(REG.ESP);
        emitReturnEip(() => e.local_get(TEMP0)); return true;
      case "ret_imm":
        e.local_get(REG.ESP); e.i32_load(2, 0); e.local_set(TEMP0);
        e.local_get(REG.ESP); e.i32_const(4 + insn.imm); e.i32_add(); e.local_set(REG.ESP);
        emitReturnEip(() => e.local_get(TEMP0)); return true;
      case "jmp":
        if (looping && (insn.target >>> 0) === (blockStart >>> 0)) {
          e.local_get(LOOP_TRIP);
          e.i32_const(1);
          e.i32_sub();
          e.local_tee(LOOP_TRIP);
          e.i32_eqz();
          e.if_();
          emitReturnEip(() => e.i32_const(blockStart));
          e.end();
          e.br(0);
          return true;
        }
        emitReturnEip(() => e.i32_const(insn.target)); return true;
      case "jcc":
        this.emitCond(e, insn.cc);
        e.if_();
        if (looping && (insn.target >>> 0) === (blockStart >>> 0)) {
          // Taken back-edge: stay in the wasm loop (br 1 = continue past this if).
          e.local_get(LOOP_TRIP);
          e.i32_const(1);
          e.i32_sub();
          e.local_tee(LOOP_TRIP);
          e.i32_eqz();
          e.if_();
          emitReturnEip(() => e.i32_const(blockStart));
          e.end();
          e.br(1);
        } else {
          emitReturnEip(() => e.i32_const(insn.target));
        }
        e.else_();
        emitReturnEip(() => e.i32_const(insn.next));
        e.end();
        return true;
      case "call": {
        // Push return address and exit to the callee. The outer run loop handles
        // import stubs via dispatchImportStub — do NOT call host_import here:
        // emitStoreAll after an import would clobber the stub's return value in EAX.
        e.local_get(REG.ESP); e.i32_const(4); e.i32_sub(); e.local_tee(REG.ESP);
        e.i32_const(insn.ret); e.i32_store(2, 0);
        emitReturnEip(() => e.i32_const(insn.target));
        return true;
      }
      case "call_m":
        if (!this.emitLoad32(e, insn)) return false;
        e.local_set(TEMP0);
        // Null vtable/Image* call → return NULL (match interpreter guard).
        e.local_get(TEMP0);
        e.i32_const(0x10000);
        e.i32_lt_u();
        e.if_();
        e.i32_const(0);
        e.local_set(REG.EAX);
        emitReturnEip(() => e.i32_const(insn.nextEip));
        e.else_();
        e.local_get(REG.ESP); e.i32_const(4); e.i32_sub(); e.local_tee(REG.ESP);
        e.i32_const(insn.nextEip); e.i32_store(2, 0);
        emitReturnEip(() => e.local_get(TEMP0));
        e.end();
        return true;
      case "jmp_m":
        if (!this.emitLoad32(e, insn)) return false;
        e.local_set(TEMP0);
        e.local_get(TEMP0);
        e.i32_const(0x10000);
        e.i32_lt_u();
        e.if_();
        emitReturnEip(() => e.i32_const(insn.nextEip));
        e.else_();
        emitReturnEip(() => e.local_get(TEMP0));
        e.end();
        return true;

      case "mov_rm":
        if (!this.emitLoad32(e, insn)) return false;
        e.local_set(insn.reg); return true;
      case "mov_mr":
        e.local_get(insn.reg); e.local_set(TEMP0);
        return this.emitStore32(e, insn, TEMP0);
      case "mov_mi":
        e.i32_const(insn.imm >>> 0); e.local_set(TEMP0);
        return this.emitStore32(e, insn, TEMP0);
      case "mov16_mr": {
        // mov r/m16, r16 — keep high 16 of dest memory/reg
        e.local_get(insn.reg); e.i32_const(0xffff); e.i32_and(); e.local_set(TEMP0);
        if (insn.mod === 3) {
          e.local_get(insn.rm); e.i32_const(0xffff0000); e.i32_and();
          e.local_get(TEMP0); e.i32_or(); e.local_set(insn.rm);
          return true;
        }
        if (!this.emitAddr(e, insn)) return false;
        e.local_get(TEMP0);
        e.i32_store16(1, 0);
        return true;
      }
      case "mov16_rm": {
        if (insn.mod === 3) {
          e.local_get(insn.rm); e.i32_const(0xffff); e.i32_and();
        } else {
          if (!this.emitAddr(e, insn)) return false;
          e.i32_load16_u(1, 0);
        }
        e.local_set(TEMP0);
        e.local_get(insn.reg); e.i32_const(0xffff0000); e.i32_and();
        e.local_get(TEMP0); e.i32_or(); e.local_set(insn.reg);
        return true;
      }
      case "mov8_mr": {
        // mov r/m8, r8 — reg encodes AL..BH
        const r = insn.reg & 7;
        if (r < 4) {
          e.local_get(r); e.i32_const(0xff); e.i32_and();
        } else {
          e.local_get(r - 4); e.i32_const(8); e.i32_shr_u(); e.i32_const(0xff); e.i32_and();
        }
        e.local_set(TEMP0);
        if (insn.mod === 3) {
          const d = insn.rm & 7;
          if (d < 4) {
            e.local_get(d); e.i32_const(0xffffff00); e.i32_and();
            e.local_get(TEMP0); e.i32_or(); e.local_set(d);
          } else {
            e.local_get(d - 4); e.i32_const(0xffff00ff); e.i32_and();
            e.local_get(TEMP0); e.i32_const(8); e.i32_shl(); e.i32_or(); e.local_set(d - 4);
          }
          return true;
        }
        if (!this.emitAddr(e, insn)) return false;
        e.local_get(TEMP0);
        e.i32_store8(0, 0);
        return true;
      }
      case "mov8_rm": {
        if (insn.mod === 3) {
          const s = insn.rm & 7;
          if (s < 4) {
            e.local_get(s); e.i32_const(0xff); e.i32_and();
          } else {
            e.local_get(s - 4); e.i32_const(8); e.i32_shr_u(); e.i32_const(0xff); e.i32_and();
          }
        } else {
          if (!this.emitAddr(e, insn)) return false;
          e.i32_load8_u(0, 0);
        }
        e.local_set(TEMP0);
        const d = insn.reg & 7;
        if (d < 4) {
          e.local_get(d); e.i32_const(0xffffff00); e.i32_and();
          e.local_get(TEMP0); e.i32_or(); e.local_set(d);
        } else {
          e.local_get(d - 4); e.i32_const(0xffff00ff); e.i32_and();
          e.local_get(TEMP0); e.i32_const(8); e.i32_shl(); e.i32_or(); e.local_set(d - 4);
        }
        return true;
      }
      case "lea":
        if (!this.emitAddr(e, insn)) return false;
        e.local_set(insn.reg); return true;

      case "movdqa_load": {
        // movdqa xmm, xmm/m128 — slots at SPILL_BASE - 128 + idx*16
        if (insn.mod === 3) {
          const dstOff = ((insn.reg & 7) * 16 - 128) | 0;
          const srcOff = ((insn.rm & 7) * 16 - 128) | 0;
          for (let i = 0; i < 4; i++) {
            e.local_get(SPILL_BASE);
            e.i32_const(dstOff + i * 4);
            e.i32_add();
            e.local_get(SPILL_BASE);
            e.i32_const(srcOff + i * 4);
            e.i32_add();
            e.i32_load(2, 0);
            e.i32_store(2, 0);
          }
          return true;
        }
        if (!this.emitAddr(e, insn)) return false;
        e.local_set(TEMP0);
        return this.emitXmmMemCopy(e, insn.reg, false);
      }
      case "movdqa_store": {
        if (insn.mod === 3) {
          const dstOff = ((insn.rm & 7) * 16 - 128) | 0;
          const srcOff = ((insn.reg & 7) * 16 - 128) | 0;
          for (let i = 0; i < 4; i++) {
            e.local_get(SPILL_BASE);
            e.i32_const(dstOff + i * 4);
            e.i32_add();
            e.local_get(SPILL_BASE);
            e.i32_const(srcOff + i * 4);
            e.i32_add();
            e.i32_load(2, 0);
            e.i32_store(2, 0);
          }
          return true;
        }
        if (!this.emitAddr(e, insn)) return false;
        e.local_set(TEMP0);
        return this.emitXmmMemCopy(e, insn.reg, true);
      }

      case "xor_rm":
        e.local_get(insn.reg); if (!this.emitLoad32(e, insn)) return false; e.i32_xor(); e.local_set(insn.reg);
        this.emitFlagsLogic(e, () => e.local_get(insn.reg)); return true;
      case "xor_mr":
        if (!this.emitLoad32(e, insn)) return false;
        e.local_get(insn.reg); e.i32_xor(); e.local_set(TEMP0);
        this.emitFlagsLogic(e, () => e.local_get(TEMP0));
        return this.emitStore32(e, insn, TEMP0);
      case "add_rm":
        e.local_get(insn.reg); e.local_set(TEMP1);
        if (!this.emitLoad32(e, insn)) return false; e.local_set(TEMP2);
        e.local_get(TEMP1); e.local_get(TEMP2); e.i32_add(); e.local_set(insn.reg);
        this.emitFlagsAdd(e, TEMP1, TEMP2, insn.reg); return true;
      case "add_mr":
        if (!this.emitLoad32(e, insn)) return false; e.local_set(TEMP1);
        e.local_get(insn.reg); e.local_set(TEMP2);
        e.local_get(TEMP1); e.local_get(TEMP2); e.i32_add(); e.local_set(TEMP0);
        this.emitFlagsAdd(e, TEMP1, TEMP2, TEMP0);
        return this.emitStore32(e, insn, TEMP0);
      case "sub_rm":
        e.local_get(insn.reg); e.local_set(TEMP1);
        if (!this.emitLoad32(e, insn)) return false; e.local_set(TEMP2);
        e.local_get(TEMP1); e.local_get(TEMP2); e.i32_sub(); e.local_set(insn.reg);
        this.emitFlagsSub(e, TEMP1, TEMP2, insn.reg); return true;
      case "sub_mr":
        if (!this.emitLoad32(e, insn)) return false; e.local_set(TEMP1);
        e.local_get(insn.reg); e.local_set(TEMP2);
        e.local_get(TEMP1); e.local_get(TEMP2); e.i32_sub(); e.local_set(TEMP0);
        this.emitFlagsSub(e, TEMP1, TEMP2, TEMP0);
        return this.emitStore32(e, insn, TEMP0);
      case "and_rm":
        e.local_get(insn.reg); if (!this.emitLoad32(e, insn)) return false; e.i32_and(); e.local_set(insn.reg);
        this.emitFlagsLogic(e, () => e.local_get(insn.reg)); return true;
      case "and_mr":
        if (!this.emitLoad32(e, insn)) return false;
        e.local_get(insn.reg); e.i32_and(); e.local_set(TEMP0);
        this.emitFlagsLogic(e, () => e.local_get(TEMP0));
        return this.emitStore32(e, insn, TEMP0);
      case "or_rm":
        e.local_get(insn.reg); if (!this.emitLoad32(e, insn)) return false; e.i32_or(); e.local_set(insn.reg); return true;
      case "or_mr":
        if (!this.emitLoad32(e, insn)) return false;
        e.local_get(insn.reg); e.i32_or(); e.local_set(TEMP0);
        return this.emitStore32(e, insn, TEMP0);
      case "cmp_rm":
        e.local_get(insn.reg); e.local_set(TEMP0);
        if (!this.emitLoad32(e, insn)) return false;
        e.local_set(TEMP1);
        this.emitFlagsCmp(e, TEMP0, TEMP1); return true;
      case "cmp_mr":
        if (!this.emitLoad32(e, insn)) return false; e.local_set(TEMP0);
        e.local_get(insn.reg); e.local_set(TEMP1);
        this.emitFlagsCmp(e, TEMP0, TEMP1); return true;
      case "cmp_imm_eax":
        e.local_get(REG.EAX); e.local_set(TEMP0);
        e.i32_const(insn.imm >>> 0); e.local_set(TEMP1);
        this.emitFlagsCmp(e, TEMP0, TEMP1); return true;
      case "cmp_al_imm":
        e.local_get(REG.EAX); e.i32_const(0xff); e.i32_and(); e.local_set(TEMP0);
        e.i32_const(insn.imm & 0xff); e.local_set(TEMP1);
        this.emitFlagsCmp(e, TEMP0, TEMP1); return true;
      case "mov8_mi": {
        e.i32_const(insn.imm & 0xff); e.local_set(TEMP0);
        if (insn.mod === 3) {
          const d = insn.rm & 7;
          if (d < 4) {
            e.local_get(d); e.i32_const(0xffffff00); e.i32_and();
            e.local_get(TEMP0); e.i32_or(); e.local_set(d);
          } else {
            e.local_get(d - 4); e.i32_const(0xffff00ff); e.i32_and();
            e.local_get(TEMP0); e.i32_const(8); e.i32_shl(); e.i32_or(); e.local_set(d - 4);
          }
          return true;
        }
        if (!this.emitAddr(e, insn)) return false;
        e.local_get(TEMP0); e.i32_store8(0, 0); return true;
      }
      case "test_rm":
        e.local_get(insn.reg); if (!this.emitLoad32(e, insn)) return false; e.i32_and();
        e.local_set(TEMP0);
        this.emitFlagsLogic(e, () => e.local_get(TEMP0)); return true;
      case "test_imm":
        if (!this.emitLoad32(e, insn)) return false;
        e.i32_const(insn.imm >>> 0); e.i32_and(); e.local_set(TEMP0);
        this.emitFlagsLogic(e, () => e.local_get(TEMP0)); return true;
      case "test8_rm": {
        // TEST r/m8, r8
        const load8 = (reg) => {
          const r = reg & 7;
          if (r < 4) { e.local_get(r); e.i32_const(0xff); e.i32_and(); }
          else { e.local_get(r - 4); e.i32_const(8); e.i32_shr_u(); e.i32_const(0xff); e.i32_and(); }
        };
        if (insn.mod === 3) load8(insn.rm);
        else {
          if (!this.emitAddr(e, insn)) return false;
          e.i32_load8_u(0, 0);
        }
        e.local_set(TEMP0);
        load8(insn.reg);
        e.local_get(TEMP0); e.i32_and(); e.local_set(TEMP0);
        this.emitFlagsLogic(e, () => e.local_get(TEMP0)); return true;
      }
      case "cmp8_imm": {
        if (insn.mod === 3) {
          const r = insn.rm & 7;
          if (r < 4) { e.local_get(r); e.i32_const(0xff); e.i32_and(); }
          else { e.local_get(r - 4); e.i32_const(8); e.i32_shr_u(); e.i32_const(0xff); e.i32_and(); }
        } else {
          if (!this.emitAddr(e, insn)) return false;
          e.i32_load8_u(0, 0);
        }
        e.local_set(TEMP0);
        e.i32_const(insn.imm & 0xff); e.local_set(TEMP1);
        this.emitFlagsCmp(e, TEMP0, TEMP1); return true;
      }
      case "and8_imm": {
        if (insn.mod === 3) {
          const r = insn.rm & 7;
          if (r < 4) {
            e.local_get(r); e.i32_const(0xff); e.i32_and();
            e.i32_const(insn.imm & 0xff); e.i32_and(); e.local_set(TEMP0);
            e.local_get(r); e.i32_const(0xffffff00); e.i32_and();
            e.local_get(TEMP0); e.i32_or(); e.local_set(r);
          } else {
            e.local_get(r - 4); e.i32_const(8); e.i32_shr_u(); e.i32_const(0xff); e.i32_and();
            e.i32_const(insn.imm & 0xff); e.i32_and(); e.local_set(TEMP0);
            e.local_get(r - 4); e.i32_const(0xffff00ff); e.i32_and();
            e.local_get(TEMP0); e.i32_const(8); e.i32_shl(); e.i32_or(); e.local_set(r - 4);
          }
        } else {
          if (!this.emitAddr(e, insn)) return false;
          e.local_tee(TEMP1);
          e.i32_load8_u(0, 0);
          e.i32_const(insn.imm & 0xff); e.i32_and(); e.local_set(TEMP0);
          e.local_get(TEMP1); e.local_get(TEMP0); e.i32_store8(0, 0);
        }
        this.emitFlagsLogic(e, () => e.local_get(TEMP0)); return true;
      }
      case "neg": {
        e.i32_const(0); e.local_set(TEMP1);
        if (!this.emitLoad32(e, insn)) return false; e.local_set(TEMP2);
        e.local_get(TEMP1); e.local_get(TEMP2); e.i32_sub(); e.local_set(TEMP0);
        this.emitFlagsSub(e, TEMP1, TEMP2, TEMP0);
        return this.emitStore32(e, insn, TEMP0);
      }
      case "sbb_rm": {
        e.local_get(insn.reg); e.local_set(TEMP1);
        if (!this.emitLoad32(e, insn)) return false; e.local_set(TEMP2);
        e.local_get(REG.EFLAGS); e.i32_const(1); e.i32_and(); e.local_set(TEMP3);
        e.local_get(TEMP2); e.local_get(TEMP3); e.i32_add(); e.local_set(TEMP2);
        e.local_get(TEMP1); e.local_get(TEMP2); e.i32_sub(); e.local_set(insn.reg);
        this.emitFlagsSub(e, TEMP1, TEMP2, insn.reg); return true;
      }
      case "sbb_mr": {
        if (!this.emitLoad32(e, insn)) return false; e.local_set(TEMP1);
        e.local_get(insn.reg); e.local_set(TEMP2);
        e.local_get(REG.EFLAGS); e.i32_const(1); e.i32_and(); e.local_set(TEMP3);
        e.local_get(TEMP2); e.local_get(TEMP3); e.i32_add(); e.local_set(TEMP2);
        e.local_get(TEMP1); e.local_get(TEMP2); e.i32_sub(); e.local_set(TEMP0);
        this.emitFlagsSub(e, TEMP1, TEMP2, TEMP0);
        return this.emitStore32(e, insn, TEMP0);
      }
      case "setcc": {
        // emitCond leaves a truthy/falsy i32; normalize to 0/1 (void `if` cannot yield).
        this.emitCond(e, insn.cc);
        e.i32_const(0);
        e.i32_ne();
        e.local_set(TEMP0);
        if (insn.mod === 3) {
          const d = insn.rm & 7;
          if (d < 4) {
            e.local_get(d); e.i32_const(0xffffff00); e.i32_and();
            e.local_get(TEMP0); e.i32_or(); e.local_set(d);
          } else {
            e.local_get(d - 4); e.i32_const(0xffff00ff); e.i32_and();
            e.local_get(TEMP0); e.i32_const(8); e.i32_shl(); e.i32_or(); e.local_set(d - 4);
          }
          return true;
        }
        if (!this.emitAddr(e, insn)) return false;
        e.local_get(TEMP0); e.i32_store8(0, 0); return true;
      }

      case "alu83":
      case "alu81": {
        const imm = insn.imm | 0;
        if (insn.reg === 7) { // cmp
          if (!this.emitLoad32(e, insn)) return false; e.local_set(TEMP0);
          e.i32_const(imm); e.local_set(TEMP1);
          this.emitFlagsCmp(e, TEMP0, TEMP1); return true;
        }
        if (!this.emitLoad32(e, insn)) return false;
        e.local_set(TEMP1); // original r/m
        e.i32_const(imm); e.local_set(TEMP2);
        if (insn.reg === 2 || insn.reg === 3) {
          // ADC / SBB with immediate
          e.local_get(REG.EFLAGS); e.i32_const(1); e.i32_and(); e.local_set(TEMP3);
          e.local_get(TEMP2); e.local_get(TEMP3); e.i32_add(); e.local_set(TEMP2);
        }
        e.local_get(TEMP1); e.local_get(TEMP2);
        if (insn.reg === 0 || insn.reg === 2) e.i32_add();
        else if (insn.reg === 5 || insn.reg === 3) e.i32_sub();
        else if (insn.reg === 4) e.i32_and();
        else if (insn.reg === 1) e.i32_or();
        else if (insn.reg === 6) e.i32_xor();
        else return false;
        e.local_set(TEMP0);
        if (insn.reg === 0 || insn.reg === 2) this.emitFlagsAdd(e, TEMP1, TEMP2, TEMP0);
        else if (insn.reg === 5 || insn.reg === 3) this.emitFlagsSub(e, TEMP1, TEMP2, TEMP0);
        else this.emitFlagsLogic(e, () => e.local_get(TEMP0));
        return this.emitStore32(e, insn, TEMP0);
      }

      case "inc_r":
      case "dec_r": {
        // INC/DEC update ZF/SF/OF but must preserve CF.
        e.local_get(REG.EFLAGS); e.i32_const(1); e.i32_and(); e.local_set(TEMP2);
        e.local_get(insn.r); e.i32_const(1);
        if (insn.kind === "inc_r") e.i32_add(); else e.i32_sub();
        e.local_set(insn.r);
        this.emitFlagsLogic(e, () => e.local_get(insn.r));
        e.local_get(REG.EFLAGS); e.i32_const(~1); e.i32_and(); e.local_get(TEMP2); e.i32_or(); e.local_set(REG.EFLAGS);
        return true;
      }
      case "inc_m":
      case "dec_m": {
        e.local_get(REG.EFLAGS); e.i32_const(1); e.i32_and(); e.local_set(TEMP2);
        if (!this.emitLoad32(e, insn)) return false;
        e.i32_const(1);
        if (insn.kind === "inc_m") e.i32_add(); else e.i32_sub();
        e.local_set(TEMP0);
        this.emitFlagsLogic(e, () => e.local_get(TEMP0));
        e.local_get(REG.EFLAGS); e.i32_const(~1); e.i32_and(); e.local_get(TEMP2); e.i32_or(); e.local_set(REG.EFLAGS);
        return this.emitStore32(e, insn, TEMP0);
      }

      case "shift_imm":
        // SHL/SHR/SAR update ZF/SF — memset uses `shr ecx,2; jz` before REP STOSD.
        if (!this.emitLoad32(e, insn)) return false;
        e.i32_const(insn.imm);
        if (insn.reg === 4) e.i32_shl();
        else if (insn.reg === 5) e.i32_shr_u();
        else if (insn.reg === 7) e.i32_shr_s();
        else return false;
        e.local_set(TEMP0);
        this.emitFlagsLogic(e, () => e.local_get(TEMP0));
        return this.emitStore32(e, insn, TEMP0);
      case "shift_cl":
        if (!this.emitLoad32(e, insn)) return false;
        e.local_get(REG.ECX); e.i32_const(31); e.i32_and();
        if (insn.reg === 4) e.i32_shl();
        else if (insn.reg === 5) e.i32_shr_u();
        else if (insn.reg === 7) e.i32_shr_s();
        else return false;
        e.local_set(TEMP0);
        this.emitFlagsLogic(e, () => e.local_get(TEMP0));
        return this.emitStore32(e, insn, TEMP0);

      case "movzx8":
        if (insn.mod === 3) {
          e.local_get(insn.rm); e.i32_const(0xff); e.i32_and();
        } else {
          if (!this.emitAddr(e, insn)) return false;
          e.i32_load8_u(0, 0);
        }
        e.local_set(insn.reg); return true;
      case "movzx16":
        if (insn.mod === 3) {
          e.local_get(insn.rm); e.i32_const(0xffff); e.i32_and();
        } else {
          if (!this.emitAddr(e, insn)) return false;
          e.i32_load16_u(1, 0);
        }
        e.local_set(insn.reg); return true;
      case "movsx8":
        if (insn.mod === 3) {
          const s = insn.rm & 7;
          if (s < 4) { e.local_get(s); e.i32_const(0xff); e.i32_and(); }
          else { e.local_get(s - 4); e.i32_const(8); e.i32_shr_u(); e.i32_const(0xff); e.i32_and(); }
          e.i32_extend8_s();
        } else {
          if (!this.emitAddr(e, insn)) return false;
          e.i32_load8_s(0, 0);
        }
        e.local_set(insn.reg); return true;
      case "movsx16":
        if (insn.mod === 3) {
          e.local_get(insn.rm); e.i32_extend16_s();
        } else {
          if (!this.emitAddr(e, insn)) return false;
          e.i32_load16_s(1, 0);
        }
        e.local_set(insn.reg); return true;

      case "rep_stosb": return this.emitRepStos(e, 1, insn, ctx);
      case "rep_stosw": return this.emitRepStos(e, 2, insn, ctx);
      case "rep_stosd": return this.emitRepStos(e, 4, insn, ctx);
      case "rep_movsb": return this.emitRepMovs(e, 1, insn, ctx);
      case "rep_movsw": return this.emitRepMovs(e, 2, insn, ctx);
      case "rep_movsd": return this.emitRepMovs(e, 4, insn, ctx);
      case "stosb":
      case "stosw":
      case "stosd": {
        const size = insn.kind === "stosb" ? 1 : insn.kind === "stosw" ? 2 : 4;
        e.local_get(REG.EDI);
        e.local_get(REG.EAX);
        if (size === 1) e.i32_store8(0, 0);
        else if (size === 2) e.i32_store16(1, 0);
        else e.i32_store(2, 0);
        this.emitAdvanceStrPtr(e, REG.EDI, size);
        return true;
      }
      case "movsb":
      case "movsw":
      case "movsd": {
        const size = insn.kind === "movsb" ? 1 : insn.kind === "movsw" ? 2 : 4;
        e.local_get(REG.EDI);
        e.local_get(REG.ESI);
        if (size === 1) e.i32_load8_u(0, 0);
        else if (size === 2) e.i32_load16_u(1, 0);
        else e.i32_load(2, 0);
        if (size === 1) e.i32_store8(0, 0);
        else if (size === 2) e.i32_store16(1, 0);
        else e.i32_store(2, 0);
        this.emitAdvanceStrPtr(e, REG.ESI, size);
        this.emitAdvanceStrPtr(e, REG.EDI, size);
        return true;
      }

      case "clc":
        e.local_get(REG.EFLAGS); e.i32_const(~1); e.i32_and(); e.local_set(REG.EFLAGS); return true;
      case "stc":
        e.local_get(REG.EFLAGS); e.i32_const(1); e.i32_or(); e.local_set(REG.EFLAGS); return true;
      case "cld":
        e.local_get(REG.EFLAGS); e.i32_const(~0x400); e.i32_and(); e.local_set(REG.EFLAGS); return true;
      case "std":
        e.local_get(REG.EFLAGS); e.i32_const(0x400); e.i32_or(); e.local_set(REG.EFLAGS); return true;
      case "cdq":
        e.local_get(REG.EAX); e.i32_const(31); e.i32_shr_s(); e.local_set(REG.EDX); return true;
      case "test_al_imm":
        e.local_get(REG.EAX); e.i32_const(0xff); e.i32_and();
        e.i32_const(insn.imm & 0xff); e.i32_and(); e.local_set(TEMP0);
        this.emitFlagsLogic(e, () => e.local_get(TEMP0)); return true;
      case "mov8_ri": {
        const r = insn.r & 7;
        if (r < 4) {
          e.local_get(r); e.i32_const(0xffffff00); e.i32_and();
          e.i32_const(insn.imm & 0xff); e.i32_or(); e.local_set(r);
        } else {
          e.local_get(r - 4); e.i32_const(0xffff00ff); e.i32_and();
          e.i32_const((insn.imm & 0xff) << 8); e.i32_or(); e.local_set(r - 4);
        }
        return true;
      }
      case "xchg_eax": {
        e.local_get(REG.EAX); e.local_set(TEMP0);
        e.local_get(insn.r); e.local_set(REG.EAX);
        e.local_get(TEMP0); e.local_set(insn.r);
        return true;
      }
      case "xchg_rm":
        e.local_get(insn.reg); e.local_set(TEMP0);
        if (!this.emitLoad32(e, insn)) return false; e.local_set(TEMP1);
        e.local_get(TEMP1); e.local_set(insn.reg);
        return this.emitStore32(e, insn, TEMP0);
      case "pop_m":
        e.local_get(REG.ESP); e.i32_load(2, 0); e.local_set(TEMP0);
        e.local_get(REG.ESP); e.i32_const(4); e.i32_add(); e.local_set(REG.ESP);
        return this.emitStore32(e, insn, TEMP0);
      case "not":
        if (!this.emitLoad32(e, insn)) return false;
        e.i32_const(-1); e.i32_xor(); e.local_set(TEMP0);
        return this.emitStore32(e, insn, TEMP0);
      case "imul_rm":
        e.local_get(insn.reg);
        if (!this.emitLoad32(e, insn)) return false;
        e.i32_mul(); e.local_set(insn.reg);
        return true;
      case "imul_imm":
        if (!this.emitLoad32(e, insn)) return false;
        e.i32_const(insn.imm | 0); e.i32_mul(); e.local_set(insn.reg);
        return true;
      case "adc_eax": {
        e.local_get(REG.EAX); e.local_set(TEMP1);
        e.i32_const(insn.imm >>> 0); e.local_set(TEMP2);
        e.local_get(REG.EFLAGS); e.i32_const(1); e.i32_and(); e.local_set(TEMP3);
        e.local_get(TEMP2); e.local_get(TEMP3); e.i32_add(); e.local_set(TEMP2);
        e.local_get(TEMP1); e.local_get(TEMP2); e.i32_add(); e.local_set(REG.EAX);
        this.emitFlagsAdd(e, TEMP1, TEMP2, REG.EAX); return true;
      }
      case "adc_rm": {
        e.local_get(insn.reg); e.local_set(TEMP1);
        if (!this.emitLoad32(e, insn)) return false; e.local_set(TEMP2);
        e.local_get(REG.EFLAGS); e.i32_const(1); e.i32_and(); e.local_set(TEMP3);
        e.local_get(TEMP2); e.local_get(TEMP3); e.i32_add(); e.local_set(TEMP2);
        e.local_get(TEMP1); e.local_get(TEMP2); e.i32_add(); e.local_set(insn.reg);
        this.emitFlagsAdd(e, TEMP1, TEMP2, insn.reg); return true;
      }
      case "adc_mr": {
        if (!this.emitLoad32(e, insn)) return false; e.local_set(TEMP1);
        e.local_get(insn.reg); e.local_set(TEMP2);
        e.local_get(REG.EFLAGS); e.i32_const(1); e.i32_and(); e.local_set(TEMP3);
        e.local_get(TEMP2); e.local_get(TEMP3); e.i32_add(); e.local_set(TEMP2);
        e.local_get(TEMP1); e.local_get(TEMP2); e.i32_add(); e.local_set(TEMP0);
        this.emitFlagsAdd(e, TEMP1, TEMP2, TEMP0);
        return this.emitStore32(e, insn, TEMP0);
      }
      case "add8_imm":
      case "or8_imm":
      case "sub8_imm":
      case "xor8_imm": {
        const load8 = () => {
          if (insn.mod === 3) {
            const r = insn.rm & 7;
            if (r < 4) { e.local_get(r); e.i32_const(0xff); e.i32_and(); }
            else { e.local_get(r - 4); e.i32_const(8); e.i32_shr_u(); e.i32_const(0xff); e.i32_and(); }
          } else {
            if (!this.emitAddr(e, insn)) return false;
            e.i32_load8_u(0, 0);
          }
          return true;
        };
        if (!load8()) return false;
        e.local_set(TEMP1);
        e.i32_const(insn.imm & 0xff); e.local_set(TEMP2);
        e.local_get(TEMP1); e.local_get(TEMP2);
        if (insn.kind === "add8_imm") e.i32_add();
        else if (insn.kind === "sub8_imm") e.i32_sub();
        else if (insn.kind === "or8_imm") e.i32_or();
        else e.i32_xor();
        e.i32_const(0xff); e.i32_and(); e.local_set(TEMP0);
        if (insn.kind === "add8_imm") this.emitFlagsAdd(e, TEMP1, TEMP2, TEMP0);
        else if (insn.kind === "sub8_imm") this.emitFlagsSub(e, TEMP1, TEMP2, TEMP0);
        else this.emitFlagsLogic(e, () => e.local_get(TEMP0));
        if (insn.mod === 3) {
          const r = insn.rm & 7;
          if (r < 4) {
            e.local_get(r); e.i32_const(0xffffff00); e.i32_and();
            e.local_get(TEMP0); e.i32_or(); e.local_set(r);
          } else {
            e.local_get(r - 4); e.i32_const(0xffff00ff); e.i32_and();
            e.local_get(TEMP0); e.i32_const(8); e.i32_shl(); e.i32_or(); e.local_set(r - 4);
          }
          return true;
        }
        if (!this.emitAddr(e, insn)) return false;
        e.local_get(TEMP0); e.i32_store8(0, 0); return true;
      }

      default:
        return false;
    }
  }
}
