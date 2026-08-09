/**
 * x86-64 basic-block JIT → WebAssembly.
 * Guest VAs are translated to host offsets (guest - guestBase) for memory ops.
 * Falls back to the interpreter for unsupported encodings.
 */
import {
  WasmEmitter,
  buildBlockModule64,
  REG64,
  T64_0,
  T64_1,
  T64_2,
  T64_3,
  LOCAL_COUNT_64,
} from "./wasm-emit.js";

const LOOP_TRIP_LIMIT = 250000;
const MAX_CACHE_ENTRIES = 8192;

const MAX_BLOCK_INSNS = 64;
function toU64Number(v) {
  if (typeof v === "bigint") return Number(v);
  return Number(v);
}

export class X64WasmJIT {
  constructor(cpu, options = {}) {
    this.cpu = cpu;
    this.cache = new Map();
    this.regBase = options.regBase ?? (cpu.mem.length - 256);
    this.guestBase = Number(cpu.guestBase);
    this.stats = { compiles: 0, hits: 0, misses: 0, fallbacks: 0, nativeSteps: 0 };
    this.enabled = options.enabled !== false;
    this._regsInWasm = false;
  }

  syncRegsToMem() {
    const v = this.cpu.view;
    const b = this.regBase;
    const c = this.cpu;
    for (let i = 0; i < 16; i++) {
      const r = c.reg64(i);
      let u;
      if (typeof r === "bigint") u = BigInt.asUintN(64, r);
      else if (r === -1) u = 0xffffffffffffffffn;
      else u = BigInt.asUintN(64, BigInt(Math.trunc(Number(r))));
      v.setBigUint64(b + i * 8, u, true);
    }
    v.setBigUint64(b + 16 * 8, BigInt(c.rflags >>> 0), true);
    v.setBigUint64(b + 17 * 8, BigInt.asUintN(64, BigInt(Math.trunc(Number(c.rip)))), true);
  }

  syncRegsFromMem() {
    const v = this.cpu.view;
    const b = this.regBase;
    const c = this.cpu;
    for (let i = 0; i < 16; i++) {
      // Keep full u64 precision (Godot HashMap fastmod magic > 2^53).
      c.setReg64(i, v.getBigUint64(b + i * 8, true));
    }
    c.rflags = Number(v.getBigUint64(b + 16 * 8, true)) >>> 0;
    c.eflags = c.rflags;
    c.rip = Number(v.getBigUint64(b + 17 * 8, true));
    c.eip = c.rip >>> 0;
    c.syncAliasesFrom64();
  }

  flushToCpu() {
    if (this._regsInWasm) {
      this.syncRegsFromMem();
      this._regsInWasm = false;
    }
  }

  cacheSet(key, value) {
    if (this.cache.size >= MAX_CACHE_ENTRIES) {
      // Drop negative cache entries first, then clear if still full
      for (const [k, v] of this.cache) {
        if (v === false) this.cache.delete(k);
      }
      if (this.cache.size >= MAX_CACHE_ENTRIES) this.cache.clear();
    }
    this.cache.set(key, value);
  }

  tryRunBlock() {
    if (!this.enabled) return "fallback";
    const start = Number(this.cpu.rip);

    if (this.cpu.importHandler?.isImport(start)) {
      this.flushToCpu();
      return "fallback";
    }

    let entry = this.cache.get(start);
    if (entry === false) {
      this.flushToCpu();
      this.stats.fallbacks++;
      return "fallback";
    }
    if (!entry) {
      entry = this.compileBlock(start);
      if (!entry) {
        this.cacheSet(start, false);
        this.flushToCpu();
        this.stats.fallbacks++;
        return "fallback";
      }
      this.cacheSet(start, entry);
      this.stats.compiles++;
    } else {
      this.stats.hits++;
    }

    this.syncRegsToMem();
    this._regsInWasm = true;
    let next;
    try {
      next = toU64Number(entry.run());
    } catch {
      this.cacheSet(start, false);
      this.flushToCpu();
      this.stats.fallbacks++;
      return "fallback";
    }
    this.flushToCpu();
    let trips = 1;
    if (entry.loopBody) {
      trips = Number(this.cpu.view.getBigUint64(entry.iterSlot, true)) || 1;
    }
    const stepped = entry.loopBody ? entry.loopBody * trips : entry.insns;
    this.stats.nativeSteps += stepped;
    this.cpu.steps += stepped;

    if (next === 0) {
      // Don't kill the process — null RIP usually means a bad call/jmp target.
      // Fall back to the interpreter to attempt recovery.
      this.cacheSet(start, false);
      this.stats.fallbacks++;
      return "fallback";
    }
    this.cpu.rip = next;
    this.cpu.eip = next >>> 0;
    return "ok";
  }

  compileBlock(startRip) {
    const cpu = this.cpu;
    const saved = cpu.rip;
    cpu.rip = startRip;

    const insns = [];
    let ok = true;
    try {
      for (let n = 0; n < MAX_BLOCK_INSNS; n++) {
        const rip = Number(cpu.rip);
        if (cpu.importHandler?.isImport(rip)) {
          if (insns.length === 0) { ok = false; break; }
          insns.push({ kind: "exit", rip, nextRip: rip, endsBlock: true });
          break;
        }
        const before = Number(cpu.rip);
        const decoded = this.decodeOne(cpu);
        if (!decoded) {
          if (insns.length === 0) { ok = false; break; }
          insns.push({ kind: "exit", rip: before, nextRip: before, endsBlock: true });
          break;
        }
        insns.push(decoded);
        if (decoded.endsBlock) break;
      }
    } catch {
      ok = false;
    }
    cpu.rip = saved;
    if (!ok || insns.length === 0) return null;

    {
      const probe = new WasmEmitter();
      const noop = {
        emitReturnRip: (fn) => fn(),
        emitHalt: () => {},
        emitStoreAll: () => {},
        regBase: this.regBase,
        guestBase: this.guestBase,
      };
      for (const insn of insns) {
        if (!this.emitInsn(probe, insn, noop)) return null;
      }
    }

    const regBase = this.regBase;
    const guestBase = this.guestBase;
    const last = insns[insns.length - 1];
    const fallthrough = Number(last.nextRip);
    const loopBack = last.kind === "jcc" && Number(last.target) === Number(startRip);
    const bodyInsns = loopBack ? insns.slice(0, -1) : insns;
    const iterSlot = regBase + 18 * 8;

    const modBytes = buildBlockModule64((e) => {
      const emitStoreAll = () => {
        for (let i = 0; i < 18; i++) {
          e.i32_const(regBase + i * 8);
          e.local_get(i);
          e.i64_store(3, 0);
        }
      };
      const emitReturnRip = (emitRip) => {
        emitStoreAll();
        emitRip();
        e.return_();
      };
      const emitHalt = () => {
        emitStoreAll();
        e.i64_const(0n);
        e.return_();
      };
      const ctx = { emitReturnRip, emitHalt, emitStoreAll, regBase, guestBase };

      if (loopBack) {
        // trip counter in T64_3; also written to iterSlot for host step accounting
        e.i64_const(0n);
        e.local_set(T64_3);
        e.loop();
        e.local_get(T64_3);
        e.i64_const(1n);
        e.i64_add();
        e.local_tee(T64_3);
        e.i32_const(iterSlot);
        e.local_get(T64_3);
        e.i64_store(3, 0);
        e.local_get(T64_3);
        e.i64_const(BigInt(LOOP_TRIP_LIMIT));
        e.i64_ge_u();
        e.if_();
        emitReturnRip(() => e.i64_const(BigInt(Math.trunc(startRip))));
        e.end();

        for (const insn of bodyInsns) {
          this.emitInsn(e, insn, ctx);
        }
        this.emitCond(e, last.cc);
        e.br_if(0);
        emitReturnRip(() => e.i64_const(BigInt(Math.trunc(last.next))));
        e.end();
        e.unreachable();
      } else {
        e.i32_const(iterSlot);
        e.i64_const(1n);
        e.i64_store(3, 0);
        for (const insn of insns) {
          this.emitInsn(e, insn, ctx);
        }
        if (!last.endsBlock) {
          emitReturnRip(() => e.i64_const(BigInt(Math.trunc(fallthrough))));
        } else {
          e.unreachable();
        }
      }
    }, { regBase, localCount: LOCAL_COUNT_64, guestBase });

    const wasmMem = this.ensureWasmMemory();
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
        host_import: (rip) => {
          self.syncRegsFromMem();
          self.cpu.rip = toU64Number(rip);
          self.cpu.eip = self.cpu.rip >>> 0;
          self.cpu.dispatchImportStub();
          self.syncRegsToMem();
          return self.cpu.halted ? 1 : 0;
        },
      },
    });

    return {
      run: instance.exports.run,
      insns: bodyInsns.length + (loopBack ? 1 : 0),
      loopBody: loopBack ? bodyInsns.length + 1 : 0,
      iterSlot,
    };
  }

  ensureWasmMemory() {
    if (this._wasmMem) return this._wasmMem;
    const pages = Math.max(1, Math.ceil(this.cpu.mem.length / 65536));
    this._wasmMem = new WebAssembly.Memory({ initial: pages, maximum: pages });
    const view = new Uint8Array(this._wasmMem.buffer);
    view.set(this.cpu.mem.subarray(0, Math.min(this.cpu.mem.length, view.length)));
    this.cpu.mem = view;
    this.cpu.view = new DataView(this._wasmMem.buffer);
    if (typeof this.cpu.onMemorySwap === "function") this.cpu.onMemorySwap(view, this._wasmMem.buffer);
    return this._wasmMem;
  }

  // --- decode ---
  decodeOne(cpu) {
    let rex = 0;
    let op = cpu.readU8(cpu.rip++);
    while (true) {
      if (op >= 0x40 && op <= 0x4f) {
        rex = op;
        op = cpu.readU8(cpu.rip++);
        continue;
      }
      if (op === 0x66 || op === 0x67 || op === 0xf2 || op === 0xf3 ||
          op === 0x64 || op === 0x65 || op === 0x2e || op === 0x3e ||
          op === 0x26 || op === 0x36 || op === 0xf0) {
        if (op === 0x66) return null;
        op = cpu.readU8(cpu.rip++);
        continue;
      }
      break;
    }

    const rexW = (rex >> 3) & 1;
    const rexB = rex & 1;
    const bits = rexW ? 64 : 32;

    if (op === 0x90) return { kind: "nop", nextRip: Number(cpu.rip), endsBlock: false };
    if (op === 0xcc) return { kind: "nop", nextRip: Number(cpu.rip), endsBlock: false };

    if (op === 0xc3) return { kind: "ret", nextRip: Number(cpu.rip), endsBlock: true };
    if (op === 0xc2) {
      const imm = cpu.readU16(cpu.rip); cpu.rip += 2;
      return { kind: "ret_imm", imm, nextRip: Number(cpu.rip), endsBlock: true };
    }

    if (op >= 0x50 && op <= 0x57) {
      return { kind: "push_r", r: (op - 0x50) | (rexB << 3), nextRip: Number(cpu.rip), endsBlock: false };
    }
    if (op >= 0x58 && op <= 0x5f) {
      return { kind: "pop_r", r: (op - 0x58) | (rexB << 3), nextRip: Number(cpu.rip), endsBlock: false };
    }
    if (op === 0x6a) {
      const imm = cpu.readU8(cpu.rip++) << 24 >> 24;
      return { kind: "push_imm", imm, nextRip: Number(cpu.rip), endsBlock: false };
    }
    if (op === 0x68) {
      const imm = cpu.readU32(cpu.rip) | 0; cpu.rip += 4;
      return { kind: "push_imm", imm, nextRip: Number(cpu.rip), endsBlock: false };
    }

    if (op === 0xe8) {
      const rel = cpu.readU32(cpu.rip) | 0; cpu.rip += 4;
      const ret = Number(cpu.rip);
      return { kind: "call", target: ret + rel, ret, nextRip: ret, endsBlock: true };
    }
    if (op === 0xe9) {
      const rel = cpu.readU32(cpu.rip) | 0; cpu.rip += 4;
      const next = Number(cpu.rip);
      return { kind: "jmp", target: next + rel, nextRip: next, endsBlock: true };
    }
    if (op === 0xeb) {
      const rel = cpu.readU8(cpu.rip++) << 24 >> 24;
      const next = Number(cpu.rip);
      return { kind: "jmp", target: next + rel, nextRip: next, endsBlock: true };
    }
    if (op >= 0x70 && op <= 0x7f) {
      const rel = cpu.readU8(cpu.rip++) << 24 >> 24;
      const next = Number(cpu.rip);
      return { kind: "jcc", cc: op & 0xf, target: next + rel, next, nextRip: next, endsBlock: true };
    }

    if (op >= 0xb8 && op <= 0xbf) {
      const r = (op - 0xb8) | (rexB << 3);
      if (rexW) {
        const lo = cpu.readU32(cpu.rip); cpu.rip += 4;
        const hi = cpu.readU32(cpu.rip); cpu.rip += 4;
        return { kind: "mov_ri64", r, imm: (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0), nextRip: Number(cpu.rip), endsBlock: false };
      }
      const imm = cpu.readU32(cpu.rip); cpu.rip += 4;
      return { kind: "mov_ri32", r, imm, nextRip: Number(cpu.rip), endsBlock: false };
    }

    if (op === 0x89 || op === 0x8b || op === 0x8d || op === 0xc7 ||
        op === 0x31 || op === 0x33 || op === 0x01 || op === 0x03 ||
        op === 0x29 || op === 0x2b || op === 0x21 || op === 0x23 ||
        op === 0x09 || op === 0x0b || op === 0x39 || op === 0x3b ||
        op === 0x85 || op === 0x83 || op === 0x81 || op === 0x63 ||
        op === 0xff || op === 0xc1) {
      const m = this.decodeModRM(cpu, rex);
      if (!m) return null;

      if (op === 0x89) return { kind: "mov_mr", ...m, bits, nextRip: Number(cpu.rip), endsBlock: false };
      if (op === 0x8b) return { kind: "mov_rm", ...m, bits, nextRip: Number(cpu.rip), endsBlock: false };
      if (op === 0x8d) {
        if (m.isReg) return null;
        return { kind: "lea", ...m, bits, nextRip: Number(cpu.rip), endsBlock: false };
      }
      if (op === 0xc7) {
        const imm = cpu.readU32(cpu.rip) | 0; cpu.rip += 4;
        return { kind: "mov_mi", ...m, bits, imm, nextRip: Number(cpu.rip), endsBlock: false };
      }
      if (op === 0x63) return { kind: "movsxd", ...m, nextRip: Number(cpu.rip), endsBlock: false };
      if (op === 0x31 || op === 0x33) {
        return { kind: op === 0x31 ? "xor_mr" : "xor_rm", ...m, bits, nextRip: Number(cpu.rip), endsBlock: false };
      }
      if (op === 0x01 || op === 0x03) {
        return { kind: op === 0x01 ? "add_mr" : "add_rm", ...m, bits, nextRip: Number(cpu.rip), endsBlock: false };
      }
      if (op === 0x29 || op === 0x2b) {
        return { kind: op === 0x29 ? "sub_mr" : "sub_rm", ...m, bits, nextRip: Number(cpu.rip), endsBlock: false };
      }
      if (op === 0x21 || op === 0x23) {
        return { kind: op === 0x21 ? "and_mr" : "and_rm", ...m, bits, nextRip: Number(cpu.rip), endsBlock: false };
      }
      if (op === 0x09 || op === 0x0b) {
        return { kind: op === 0x09 ? "or_mr" : "or_rm", ...m, bits, nextRip: Number(cpu.rip), endsBlock: false };
      }
      if (op === 0x39 || op === 0x3b) {
        return { kind: op === 0x39 ? "cmp_mr" : "cmp_rm", ...m, bits, nextRip: Number(cpu.rip), endsBlock: false };
      }
      if (op === 0x85) return { kind: "test_rm", ...m, bits, nextRip: Number(cpu.rip), endsBlock: false };
      if (op === 0x83) {
        const imm = cpu.readU8(cpu.rip++) << 24 >> 24;
        return { kind: "alu83", ...m, bits, imm, nextRip: Number(cpu.rip), endsBlock: false };
      }
      if (op === 0x81) {
        const imm = cpu.readU32(cpu.rip) | 0; cpu.rip += 4;
        return { kind: "alu81", ...m, bits, imm, nextRip: Number(cpu.rip), endsBlock: false };
      }
      if (op === 0xc1) {
        const imm = cpu.readU8(cpu.rip++) & (bits === 64 ? 63 : 31);
        return { kind: "shift_imm", ...m, bits, imm, nextRip: Number(cpu.rip), endsBlock: false };
      }
      if (op === 0xff) {
        if (m.reg === 0) return { kind: "inc_m", ...m, bits, nextRip: Number(cpu.rip), endsBlock: false };
        if (m.reg === 1) return { kind: "dec_m", ...m, bits, nextRip: Number(cpu.rip), endsBlock: false };
        if (m.reg === 2) return { kind: "call_m", ...m, nextRip: Number(cpu.rip), endsBlock: true };
        if (m.reg === 4) return { kind: "jmp_m", ...m, nextRip: Number(cpu.rip), endsBlock: true };
        if (m.reg === 6) return { kind: "push_m", ...m, nextRip: Number(cpu.rip), endsBlock: false };
        return null;
      }
    }

    if (op === 0x3d) {
      const imm = cpu.readU32(cpu.rip); cpu.rip += 4;
      return { kind: "cmp_imm_eax", imm, nextRip: Number(cpu.rip), endsBlock: false };
    }
    if (op === 0x05) {
      const imm = cpu.readU32(cpu.rip) | 0; cpu.rip += 4;
      return { kind: "add_rax", imm, bits, nextRip: Number(cpu.rip), endsBlock: false };
    }
    if (op === 0x2d) {
      const imm = cpu.readU32(cpu.rip) | 0; cpu.rip += 4;
      return { kind: "sub_rax", imm, bits, nextRip: Number(cpu.rip), endsBlock: false };
    }
    if (op === 0x25) {
      const imm = cpu.readU32(cpu.rip); cpu.rip += 4;
      return { kind: "and_rax", imm, bits, nextRip: Number(cpu.rip), endsBlock: false };
    }
    if (op === 0x0d) {
      const imm = cpu.readU32(cpu.rip); cpu.rip += 4;
      return { kind: "or_rax", imm, bits, nextRip: Number(cpu.rip), endsBlock: false };
    }
    if (op === 0x35) {
      const imm = cpu.readU32(cpu.rip); cpu.rip += 4;
      return { kind: "xor_rax", imm, bits, nextRip: Number(cpu.rip), endsBlock: false };
    }
    if (op === 0xa9) {
      const imm = cpu.readU32(cpu.rip); cpu.rip += 4;
      return { kind: "test_rax", imm, nextRip: Number(cpu.rip), endsBlock: false };
    }

    if (op === 0x0f) {
      const op2 = cpu.readU8(cpu.rip++);
      if (op2 >= 0x80 && op2 <= 0x8f) {
        const rel = cpu.readU32(cpu.rip) | 0; cpu.rip += 4;
        const next = Number(cpu.rip);
        return { kind: "jcc", cc: op2 & 0xf, target: next + rel, next, nextRip: next, endsBlock: true };
      }
      if (op2 === 0x1f || op2 === 0x1e) {
        if (!this.decodeModRM(cpu, rex)) return null;
        return { kind: "nop", nextRip: Number(cpu.rip), endsBlock: false };
      }
      if (op2 === 0xb6 || op2 === 0xb7) {
        const m = this.decodeModRM(cpu, rex);
        if (!m) return null;
        return { kind: op2 === 0xb6 ? "movzx8" : "movzx16", ...m, bits, nextRip: Number(cpu.rip), endsBlock: false };
      }
      if (op2 === 0xbe || op2 === 0xbf) {
        const m = this.decodeModRM(cpu, rex);
        if (!m) return null;
        return { kind: op2 === 0xbe ? "movsx8" : "movsx16", ...m, bits, nextRip: Number(cpu.rip), endsBlock: false };
      }
      if (op2 === 0xaf) {
        // Temporarily leave IMUL to interpreter until JIT mul path is proven on Godot.
        return null;
        // const m = this.decodeModRM(cpu, rex);
        // if (!m) return null;
        // return { kind: "imul_rm", ...m, bits, nextRip: Number(cpu.rip), endsBlock: false };
      }
      if (op2 >= 0x40 && op2 <= 0x4f) {
        return null;
        // const m = this.decodeModRM(cpu, rex);
        // if (!m) return null;
        // return { kind: "cmov", cc: op2 & 0xf, ...m, bits, nextRip: Number(cpu.rip), endsBlock: false };
      }
      return null;
    }

    // F7 /4 MUL, /5 IMUL (unary) — interpreter for now
    if (op === 0xf7) {
      return null;
    }

    return null;
  }

  decodeModRM(cpu, rex) {
    const rexR = (rex >> 2) & 1;
    const rexX = (rex >> 1) & 1;
    const rexB = rex & 1;
    const modrm = cpu.readU8(cpu.rip++);
    const mod = modrm >> 6;
    const reg = ((modrm >> 3) & 7) | (rexR << 3);
    const rmLow = modrm & 7;
    const rm = rmLow | (rexB << 3);

    if (mod === 3) {
      return { mod, reg, rm, sib: null, disp: 0, absGuest: null, ripRel: false, isReg: true, rexX, scale: 0, indexNone: true, sibNoBase: false, baseReg: rm, indexReg: 0 };
    }

    let sib = null;
    let disp = 0;
    let absGuest = null;
    let ripRel = false;
    let scale = 0;
    let indexReg = 0;
    let indexNone = true;
    let sibNoBase = false;
    let baseReg = rm;

    if (rmLow === 4) {
      sib = cpu.readU8(cpu.rip++);
      const baseLow = sib & 7;
      const indexLow = (sib >> 3) & 7;
      scale = sib >> 6;
      baseReg = baseLow | (rexB << 3);
      indexReg = indexLow | (rexX << 3);
      indexNone = indexLow === 4;
      if (baseLow === 5 && mod === 0) {
        absGuest = cpu.readU32(cpu.rip) | 0;
        cpu.rip += 4;
        sibNoBase = true;
      } else if (mod === 1) {
        disp = cpu.readU8(cpu.rip++) << 24 >> 24;
      } else if (mod === 2) {
        disp = cpu.readU32(cpu.rip) | 0;
        cpu.rip += 4;
      }
    } else if (rmLow === 5 && mod === 0) {
      const d = cpu.readU32(cpu.rip) | 0;
      cpu.rip += 4;
      absGuest = Number(cpu.rip) + d;
      ripRel = true;
    } else {
      if (mod === 1) disp = cpu.readU8(cpu.rip++) << 24 >> 24;
      else if (mod === 2) {
        disp = cpu.readU32(cpu.rip) | 0;
        cpu.rip += 4;
      }
    }

    return { mod, reg, rm, sib, disp, absGuest, ripRel, isReg: false, rexX, scale, indexNone, sibNoBase, baseReg, indexReg };
  }

  // --- emit helpers ---
  emitGuestAddr(e, m) {
    if (m.isReg) return false;
    if (m.ripRel || (m.absGuest !== null && m.sib === null)) {
      e.i64_const(BigInt(Math.trunc(Number(m.absGuest))));
      return true;
    }
    if (m.sib !== null) {
      if (m.sibNoBase) {
        e.i64_const(BigInt(m.absGuest | 0));
      } else {
        e.local_get(m.baseReg);
      }
      if (!m.indexNone) {
        e.local_get(m.indexReg);
        if (m.scale) {
          e.i64_const(BigInt(m.scale));
          e.i64_shl();
        }
        e.i64_add();
      }
      if (m.disp) {
        e.i64_const(BigInt(m.disp | 0));
        e.i64_add();
      }
      return true;
    }
    e.local_get(m.rm);
    if (m.disp) {
      e.i64_const(BigInt(m.disp | 0));
      e.i64_add();
    }
    return true;
  }

  emitHostAddr(e, m, guestBase) {
    if (!this.emitGuestAddr(e, m)) return false;
    e.i64_const(BigInt(Math.trunc(guestBase)));
    e.i64_sub();
    e.i32_wrap_i64();
    return true;
  }

  emitLoad(e, m, bits, guestBase) {
    if (m.isReg) {
      e.local_get(m.rm);
      if (bits === 32) {
        e.i32_wrap_i64();
        e.i64_extend_i32_u();
      }
      return true;
    }
    if (!this.emitHostAddr(e, m, guestBase)) return false;
    if (bits === 64) e.i64_load(3, 0);
    else if (bits === 32) e.i64_load32_u(2, 0);
    else if (bits === 16) e.i64_load16_u(1, 0);
    else e.i64_load8_u(0, 0);
    return true;
  }

  /** Store value in valLocal to r/m; for 32-bit reg dest, zero-extends. */
  emitStore(e, m, bits, valLocal, guestBase) {
    if (m.isReg) {
      if (bits === 32) {
        e.local_get(valLocal);
        e.i32_wrap_i64();
        e.i64_extend_i32_u();
        e.local_set(m.rm);
      } else if (bits === 64) {
        e.local_get(valLocal);
        e.local_set(m.rm);
      } else {
        return false;
      }
      return true;
    }
    if (!this.emitHostAddr(e, m, guestBase)) return false;
    e.local_get(valLocal);
    if (bits === 64) e.i64_store(3, 0);
    else if (bits === 32) e.i64_store32(2, 0);
    else if (bits === 16) e.i64_store16(1, 0);
    else e.i64_store8(0, 0);
    return true;
  }

  emitZext32(e, local) {
    e.local_get(local);
    e.i32_wrap_i64();
    e.i64_extend_i32_u();
    e.local_set(local);
  }

  emitFlagsLogic(e, valLocal, bits) {
    e.i64_const(0x202n);
    e.local_get(valLocal);
    if (bits === 32) {
      e.i32_wrap_i64();
      e.i32_eqz();
    } else {
      e.i64_eqz();
    }
    e.i64_extend_i32_u();
    e.i64_const(6n);
    e.i64_shl();
    e.i64_or();
    // SF
    e.local_get(valLocal);
    if (bits === 32) {
      e.i32_wrap_i64();
      e.i32_const(31);
      e.i32_shr_u();
      e.i64_extend_i32_u();
    } else {
      e.i64_const(63n);
      e.i64_shr_u();
    }
    e.i64_const(7n);
    e.i64_shl();
    e.i64_or();
    e.local_set(REG64.RFLAGS);
  }

  /** Set ZF/SF/CF for ADD (isSub=false) or SUB (isSub=true). OF left clear. */
  emitFlagsAddSub(e, aLocal, bLocal, resultLocal, bits, isSub) {
    e.i64_const(0x202n);
    // ZF
    e.local_get(resultLocal);
    if (bits === 32) {
      e.i32_wrap_i64();
      e.i32_eqz();
    } else {
      e.i64_eqz();
    }
    e.i64_extend_i32_u();
    e.i64_const(6n);
    e.i64_shl();
    e.i64_or();
    // SF
    e.local_get(resultLocal);
    if (bits === 32) {
      e.i32_wrap_i64();
      e.i32_const(31);
      e.i32_shr_u();
      e.i64_extend_i32_u();
    } else {
      e.i64_const(63n);
      e.i64_shr_u();
    }
    e.i64_const(7n);
    e.i64_shl();
    e.i64_or();
    // CF: add → result < a; sub → a < b (unsigned)
    e.local_get(aLocal);
    e.local_get(isSub ? bLocal : resultLocal);
    if (bits === 32) {
      e.i32_wrap_i64();
      e.local_set(T64_2);
      e.i32_wrap_i64();
      e.local_get(T64_2);
      e.i32_lt_u();
    } else {
      e.i64_lt_u();
    }
    e.i64_extend_i32_u();
    e.i64_or();
    e.local_set(REG64.RFLAGS);
  }

  emitFlagsCmpFixed(e, aLocal, bLocal, bits) {
    if (bits === 32) {
      // mask to low 32 in temps
      e.local_get(aLocal); e.i64_const(0xffffffffn); e.i64_and(); e.local_set(T64_0);
      e.local_get(bLocal); e.i64_const(0xffffffffn); e.i64_and(); e.local_set(T64_1);
      e.local_get(T64_0); e.local_get(T64_1); e.i64_sub(); e.i64_const(0xffffffffn); e.i64_and(); e.local_set(T64_2);

      e.i64_const(0x202n);
      e.local_get(T64_2); e.i64_eqz(); e.i64_extend_i32_u(); e.i64_const(6n); e.i64_shl(); e.i64_or();
      e.local_get(T64_0); e.local_get(T64_1); e.i64_lt_u(); e.i64_extend_i32_u(); e.i64_or();
      e.local_get(T64_2); e.i64_const(31n); e.i64_shr_u(); e.i64_const(7n); e.i64_shl(); e.i64_or();
      // OF = ((a^b) & (a^r)) bit31
      e.local_get(T64_0); e.local_get(T64_1); e.i64_xor();
      e.local_get(T64_0); e.local_get(T64_2); e.i64_xor();
      e.i64_and(); e.i64_const(31n); e.i64_shr_u(); e.i64_const(11n); e.i64_shl(); e.i64_or();
      e.local_set(REG64.RFLAGS);
    } else {
      e.local_get(aLocal); e.local_get(bLocal); e.i64_sub(); e.local_set(T64_2);
      e.i64_const(0x202n);
      e.local_get(T64_2); e.i64_eqz(); e.i64_extend_i32_u(); e.i64_const(6n); e.i64_shl(); e.i64_or();
      e.local_get(aLocal); e.local_get(bLocal); e.i64_lt_u(); e.i64_extend_i32_u(); e.i64_or();
      e.local_get(T64_2); e.i64_const(63n); e.i64_shr_u(); e.i64_const(7n); e.i64_shl(); e.i64_or();
      e.local_set(REG64.RFLAGS);
    }
  }

  emitCond(e, cc) {
    const saveI32 = (local) => { e.i64_extend_i32_u(); e.local_set(local); };
    const loadI32 = (local) => { e.local_get(local); e.i32_wrap_i64(); };
    const zf = () => {
      e.local_get(REG64.RFLAGS); e.i32_wrap_i64(); e.i32_const(0x40); e.i32_and();
    };
    const cf = () => {
      e.local_get(REG64.RFLAGS); e.i32_wrap_i64(); e.i32_const(1); e.i32_and();
    };
    const sfBit = () => {
      e.local_get(REG64.RFLAGS); e.i32_wrap_i64(); e.i32_const(0x80); e.i32_and(); e.i32_const(0); e.i32_ne();
    };
    const ofBit = () => {
      e.local_get(REG64.RFLAGS); e.i32_wrap_i64(); e.i32_const(0x800); e.i32_and(); e.i32_const(0); e.i32_ne();
    };
    switch (cc) {
      case 0x2: cf(); break;
      case 0x3: cf(); e.i32_eqz(); break;
      case 0x4: zf(); break;
      case 0x5: zf(); e.i32_eqz(); break;
      case 0x6: cf(); saveI32(T64_0); zf(); loadI32(T64_0); e.i32_or(); break;
      case 0x7: cf(); e.i32_eqz(); saveI32(T64_0); zf(); e.i32_eqz(); loadI32(T64_0); e.i32_and(); break;
      case 0x8: sfBit(); break;
      case 0x9: sfBit(); e.i32_eqz(); break;
      case 0xc: sfBit(); saveI32(T64_0); ofBit(); loadI32(T64_0); e.i32_xor(); break;
      case 0xd: sfBit(); saveI32(T64_0); ofBit(); loadI32(T64_0); e.i32_xor(); e.i32_eqz(); break;
      case 0xe:
        zf(); saveI32(T64_1);
        sfBit(); saveI32(T64_0);
        ofBit(); loadI32(T64_0); e.i32_xor();
        loadI32(T64_1); e.i32_or();
        break;
      case 0xf:
        zf(); e.i32_eqz(); saveI32(T64_1);
        sfBit(); saveI32(T64_0);
        ofBit(); loadI32(T64_0); e.i32_xor(); e.i32_eqz();
        loadI32(T64_1); e.i32_and();
        break;
      default: e.i32_const(0);
    }
  }

  emitInsn(e, insn, ctx) {
    const { emitReturnRip, guestBase } = ctx;
    const gb = guestBase ?? this.guestBase;

    const aluRm = (opFn) => {
      e.local_get(insn.reg);
      if (!this.emitLoad(e, insn, insn.bits, gb)) return false;
      opFn();
      if (insn.bits === 32) {
        e.i32_wrap_i64();
        e.i64_extend_i32_u();
      }
      e.local_tee(insn.reg);
      this.emitFlagsLogic(e, insn.reg, insn.bits);
      return true;
    };
    const aluMr = (opFn) => {
      if (!this.emitLoad(e, insn, insn.bits, gb)) return false;
      e.local_get(insn.reg);
      opFn();
      if (insn.bits === 32) {
        e.i32_wrap_i64();
        e.i64_extend_i32_u();
      }
      e.local_tee(T64_0);
      this.emitFlagsLogic(e, T64_0, insn.bits);
      return this.emitStore(e, insn, insn.bits, T64_0, gb);
    };

    switch (insn.kind) {
      case "nop":
        return true;
      case "exit":
        emitReturnRip(() => e.i64_const(BigInt(Math.trunc(insn.rip))));
        return true;

      case "mov_ri64":
        e.i64_const(typeof insn.imm === "bigint" ? insn.imm : BigInt.asUintN(64, BigInt(Math.trunc(Number(insn.imm)))));
        e.local_set(insn.r);
        return true;
      case "mov_ri32":
        e.i64_const(BigInt(insn.imm >>> 0));
        e.local_set(insn.r);
        return true;

      case "push_r":
        e.local_get(REG64.RSP); e.i64_const(8n); e.i64_sub(); e.local_tee(REG64.RSP);
        e.i64_const(BigInt(Math.trunc(gb))); e.i64_sub(); e.i32_wrap_i64();
        e.local_get(insn.r); e.i64_store(3, 0);
        return true;
      case "pop_r":
        e.local_get(REG64.RSP); e.i64_const(BigInt(Math.trunc(gb))); e.i64_sub(); e.i32_wrap_i64();
        e.i64_load(3, 0); e.local_set(insn.r);
        e.local_get(REG64.RSP); e.i64_const(8n); e.i64_add(); e.local_set(REG64.RSP);
        return true;
      case "push_imm":
        e.local_get(REG64.RSP); e.i64_const(8n); e.i64_sub(); e.local_tee(REG64.RSP);
        e.i64_const(BigInt(Math.trunc(gb))); e.i64_sub(); e.i32_wrap_i64();
        e.i64_const(BigInt(insn.imm | 0)); e.i64_store(3, 0);
        return true;
      case "push_m":
        if (!this.emitLoad(e, insn, 64, gb)) return false;
        e.local_set(T64_0);
        e.local_get(REG64.RSP); e.i64_const(8n); e.i64_sub(); e.local_tee(REG64.RSP);
        e.i64_const(BigInt(Math.trunc(gb))); e.i64_sub(); e.i32_wrap_i64();
        e.local_get(T64_0); e.i64_store(3, 0);
        return true;

      case "ret":
        e.local_get(REG64.RSP); e.i64_const(BigInt(Math.trunc(gb))); e.i64_sub(); e.i32_wrap_i64();
        e.i64_load(3, 0); e.local_set(T64_0);
        e.local_get(REG64.RSP); e.i64_const(8n); e.i64_add(); e.local_set(REG64.RSP);
        emitReturnRip(() => e.local_get(T64_0));
        return true;
      case "ret_imm":
        e.local_get(REG64.RSP); e.i64_const(BigInt(Math.trunc(gb))); e.i64_sub(); e.i32_wrap_i64();
        e.i64_load(3, 0); e.local_set(T64_0);
        e.local_get(REG64.RSP); e.i64_const(BigInt(8 + insn.imm)); e.i64_add(); e.local_set(REG64.RSP);
        emitReturnRip(() => e.local_get(T64_0));
        return true;

      case "jmp":
        emitReturnRip(() => e.i64_const(BigInt(Math.trunc(insn.target))));
        return true;
      case "jcc":
        this.emitCond(e, insn.cc);
        e.if_();
        emitReturnRip(() => e.i64_const(BigInt(Math.trunc(insn.target))));
        e.else_();
        emitReturnRip(() => e.i64_const(BigInt(Math.trunc(insn.next))));
        e.end();
        return true;
      case "call":
        e.local_get(REG64.RSP); e.i64_const(8n); e.i64_sub(); e.local_tee(REG64.RSP);
        e.i64_const(BigInt(Math.trunc(gb))); e.i64_sub(); e.i32_wrap_i64();
        e.i64_const(BigInt(Math.trunc(insn.ret))); e.i64_store(3, 0);
        emitReturnRip(() => e.i64_const(BigInt(Math.trunc(insn.target))));
        return true;
      case "call_m":
        if (!this.emitLoad(e, insn, 64, gb)) return false;
        e.local_set(T64_0);
        e.local_get(REG64.RSP); e.i64_const(8n); e.i64_sub(); e.local_tee(REG64.RSP);
        e.i64_const(BigInt(Math.trunc(gb))); e.i64_sub(); e.i32_wrap_i64();
        e.i64_const(BigInt(Math.trunc(insn.nextRip))); e.i64_store(3, 0);
        emitReturnRip(() => e.local_get(T64_0));
        return true;
      case "jmp_m":
        if (!this.emitLoad(e, insn, 64, gb)) return false;
        e.local_set(T64_0);
        emitReturnRip(() => e.local_get(T64_0));
        return true;

      case "mov_rm":
        if (!this.emitLoad(e, insn, insn.bits, gb)) return false;
        e.local_set(insn.reg);
        return true;
      case "mov_mr":
        e.local_get(insn.reg); e.local_set(T64_0);
        return this.emitStore(e, insn, insn.bits, T64_0, gb);
      case "mov_mi":
        e.i64_const(BigInt(insn.imm | 0));
        e.local_set(T64_0);
        return this.emitStore(e, insn, insn.bits, T64_0, gb);
      case "lea":
        if (!this.emitGuestAddr(e, insn)) return false;
        if (insn.bits === 32) {
          e.i32_wrap_i64();
          e.i64_extend_i32_u();
        }
        e.local_set(insn.reg);
        return true;
      case "movsxd":
        if (insn.isReg) {
          e.local_get(insn.rm); e.i32_wrap_i64(); e.i64_extend_i32_s();
        } else {
          if (!this.emitHostAddr(e, insn, gb)) return false;
          e.i64_load32_s(2, 0);
        }
        e.local_set(insn.reg);
        return true;

      case "xor_rm": return aluRm(() => e.i64_xor());
      case "xor_mr": return aluMr(() => e.i64_xor());
      case "add_rm": return aluRm(() => e.i64_add());
      case "add_mr": return aluMr(() => e.i64_add());
      case "sub_rm": return aluRm(() => e.i64_sub());
      case "sub_mr": return aluMr(() => e.i64_sub());
      case "and_rm": return aluRm(() => e.i64_and());
      case "and_mr": return aluMr(() => e.i64_and());
      case "or_rm": {
        e.local_get(insn.reg);
        if (!this.emitLoad(e, insn, insn.bits, gb)) return false;
        e.i64_or();
        if (insn.bits === 32) { e.i32_wrap_i64(); e.i64_extend_i32_u(); }
        e.local_tee(insn.reg);
        this.emitFlagsLogic(e, insn.reg, insn.bits);
        return true;
      }
      case "or_mr": {
        if (!this.emitLoad(e, insn, insn.bits, gb)) return false;
        e.local_get(insn.reg); e.i64_or();
        if (insn.bits === 32) { e.i32_wrap_i64(); e.i64_extend_i32_u(); }
        e.local_tee(T64_0);
        this.emitFlagsLogic(e, T64_0, insn.bits);
        return this.emitStore(e, insn, insn.bits, T64_0, gb);
      }
      case "cmp_rm":
        e.local_get(insn.reg); e.local_set(T64_0);
        if (!this.emitLoad(e, insn, insn.bits, gb)) return false;
        e.local_set(T64_1);
        this.emitFlagsCmpFixed(e, T64_0, T64_1, insn.bits);
        return true;
      case "cmp_mr":
        if (!this.emitLoad(e, insn, insn.bits, gb)) return false;
        e.local_set(T64_0);
        e.local_get(insn.reg); e.local_set(T64_1);
        this.emitFlagsCmpFixed(e, T64_0, T64_1, insn.bits);
        return true;
      case "cmp_imm_eax":
        e.local_get(REG64.RAX); e.local_set(T64_0);
        e.i64_const(BigInt(insn.imm >>> 0)); e.local_set(T64_1);
        this.emitFlagsCmpFixed(e, T64_0, T64_1, 32);
        return true;
      case "test_rm":
        e.local_get(insn.reg);
        if (!this.emitLoad(e, insn, insn.bits, gb)) return false;
        e.i64_and();
        e.local_set(T64_0);
        this.emitFlagsLogic(e, T64_0, insn.bits);
        return true;
      case "test_rax":
        e.local_get(REG64.RAX); e.i64_const(BigInt(insn.imm >>> 0)); e.i64_and();
        e.local_set(T64_0);
        this.emitFlagsLogic(e, T64_0, 32);
        return true;

      case "alu83":
      case "alu81": {
        const imm = insn.imm | 0;
        if (insn.reg === 7) {
          if (!this.emitLoad(e, insn, insn.bits, gb)) return false;
          e.local_set(T64_0);
          e.i64_const(BigInt(imm)); e.local_set(T64_1);
          this.emitFlagsCmpFixed(e, T64_0, T64_1, insn.bits === 64 ? 64 : 32);
          return true;
        }
        if (!this.emitLoad(e, insn, insn.bits, gb)) return false;
        e.i64_const(BigInt(imm));
        if (insn.reg === 0) e.i64_add();
        else if (insn.reg === 5) e.i64_sub();
        else if (insn.reg === 4) e.i64_and();
        else if (insn.reg === 1) e.i64_or();
        else if (insn.reg === 6) e.i64_xor();
        else return false;
        if (insn.bits === 32) { e.i32_wrap_i64(); e.i64_extend_i32_u(); }
        e.local_tee(T64_0);
        this.emitFlagsLogic(e, T64_0, insn.bits);
        return this.emitStore(e, insn, insn.bits, T64_0, gb);
      }

      case "add_rax":
      case "sub_rax":
      case "and_rax":
      case "or_rax":
      case "xor_rax": {
        e.local_get(REG64.RAX);
        e.i64_const(BigInt(insn.imm | 0));
        if (insn.kind === "add_rax") e.i64_add();
        else if (insn.kind === "sub_rax") e.i64_sub();
        else if (insn.kind === "and_rax") e.i64_and();
        else if (insn.kind === "or_rax") e.i64_or();
        else e.i64_xor();
        if (insn.bits === 32) { e.i32_wrap_i64(); e.i64_extend_i32_u(); }
        e.local_tee(REG64.RAX);
        if (insn.kind !== "or_rax") this.emitFlagsLogic(e, REG64.RAX, insn.bits);
        return true;
      }

      case "inc_m":
      case "dec_m":
        if (!this.emitLoad(e, insn, insn.bits, gb)) return false;
        e.i64_const(1n);
        if (insn.kind === "inc_m") e.i64_add(); else e.i64_sub();
        if (insn.bits === 32) { e.i32_wrap_i64(); e.i64_extend_i32_u(); }
        e.local_tee(T64_0);
        this.emitFlagsLogic(e, T64_0, insn.bits);
        return this.emitStore(e, insn, insn.bits, T64_0, gb);

      case "shift_imm":
        if (!this.emitLoad(e, insn, insn.bits, gb)) return false;
        e.i64_const(BigInt(insn.imm));
        if (insn.reg === 4) e.i64_shl();
        else if (insn.reg === 5) e.i64_shr_u();
        else if (insn.reg === 7) e.i64_shr_s();
        else return false;
        if (insn.bits === 32) { e.i32_wrap_i64(); e.i64_extend_i32_u(); }
        e.local_set(T64_0);
        return this.emitStore(e, insn, insn.bits, T64_0, gb);

      case "movzx8":
        if (insn.isReg) {
          e.local_get(insn.rm); e.i64_const(0xffn); e.i64_and();
        } else {
          if (!this.emitHostAddr(e, insn, gb)) return false;
          e.i64_load8_u(0, 0);
        }
        e.local_set(insn.reg);
        return true;
      case "movzx16":
        if (insn.isReg) {
          e.local_get(insn.rm); e.i64_const(0xffffn); e.i64_and();
        } else {
          if (!this.emitHostAddr(e, insn, gb)) return false;
          e.i64_load16_u(1, 0);
        }
        e.local_set(insn.reg);
        return true;
      case "movsx8":
        if (insn.isReg) {
          e.local_get(insn.rm); e.i32_wrap_i64(); e.i32_const(24); e.i32_shl(); e.i32_const(24); e.i32_shr_s();
          e.i64_extend_i32_s();
        } else {
          if (!this.emitHostAddr(e, insn, gb)) return false;
          e.i64_load8_u(0, 0);
          e.i32_wrap_i64(); e.i32_const(24); e.i32_shl(); e.i32_const(24); e.i32_shr_s();
          e.i64_extend_i32_s();
        }
        e.local_set(insn.reg);
        return true;
      case "movsx16":
        if (insn.isReg) {
          e.local_get(insn.rm); e.i32_wrap_i64(); e.i32_const(16); e.i32_shl(); e.i32_const(16); e.i32_shr_s();
          e.i64_extend_i32_s();
        } else {
          if (!this.emitHostAddr(e, insn, gb)) return false;
          e.i64_load16_u(1, 0);
          e.i32_wrap_i64(); e.i32_const(16); e.i32_shl(); e.i32_const(16); e.i32_shr_s();
          e.i64_extend_i32_s();
        }
        e.local_set(insn.reg);
        return true;

      default:
        return false;
    }
  }
}
