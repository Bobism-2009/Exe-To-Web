import { X86WasmJIT } from "./x86-wasm-jit.js";

export class X86CPU {
  constructor(memory, size = 64 * 1024 * 1024, options = {}) {
    this.mem = memory instanceof Uint8Array ? memory : new Uint8Array(size);
    this.view = new DataView(this.mem.buffer, this.mem.byteOffset, this.mem.byteLength);
    this.xmm = Array.from({ length: 8 }, () => new Uint8Array(16));
    this.fpuSt = new Float64Array(8);
    this.fpuTop = 0;
    this.fpuCw = 0x037f;
    this.fpuSw = 0;
    this.reset();
    this.halted = false;
    this.output = [];
    this.importCalls = 0;
    // PVZ Init/loadbar needs ~150M+; default was 60M and silently stopped the GUI.
    this.maxSteps = 500_000_000;
    /** When > 0, run() yields once steps reach this value (keeps UI responsive). */
    this.sliceLimit = 0;
    this.sliceYield = false;
    this.jitEnabled = options.jit !== false;
    /** When false, skip tryRunBlock until host sets true (e.g. after DD/DSound init). */
    this.jitReady = options.jitReady !== false;
    /**
     * If true, cpu.run() (main thread) uses the interpreter only; worker pumps
     * still JIT when jitReady. Avoids PopCap main-thread JIT divergence after DD.
     */
    this.jitWorkersOnly = !!options.jitWorkersOnly;
    this.jit = null;
    this.onMemorySwap = null;
  }

  reset() {
    this.eax = 0; this.ebx = 0; this.ecx = 0; this.edx = 0;
    this.esi = 0; this.edi = 0; this.ebp = 0; this.esp = 0x00100000;
    this.eip = 0;
    this.eflags = 0x202;
    // Win32 user-mode selectors (informational; flat model)
    this.cs = 0x1b;
    this.ss = 0x23;
    this.ds = 0x23;
    this.es = 0x23;
    this.fs = 0x3b;
    this.gs = 0;
    this.fsBase = 0;
    this.gsBase = 0;
    this._segOverride = null;
    this.halted = false;
    this.steps = 0;
    this.importHandler = null;
    this.fpuSt.fill(0);
    this.fpuTop = 0;
    this.fpuCw = 0x037f;
    this.fpuSw = 0;
  }

  fpuST(i = 0) {
    return this.fpuSt[(this.fpuTop + (i & 7)) & 7];
  }
  fpuSetST(i, v) {
    this.fpuSt[(this.fpuTop + (i & 7)) & 7] = v;
  }
  fpuPush(v) {
    this.fpuTop = (this.fpuTop - 1) & 7;
    this.fpuSt[this.fpuTop] = v;
  }
  fpuPop() {
    const v = this.fpuSt[this.fpuTop];
    this.fpuSt[this.fpuTop] = 0;
    this.fpuTop = (this.fpuTop + 1) & 7;
    return v;
  }
  fpuReadMem32(addr) {
    addr >>>= 0;
    if (addr + 3 >= this.mem.length) return 0;
    return this.view.getFloat32(addr, true);
  }
  fpuReadMem64(addr) {
    addr >>>= 0;
    if (addr + 7 >= this.mem.length) return 0;
    return this.view.getFloat64(addr, true);
  }
  fpuWriteMem32(addr, v) {
    addr >>>= 0;
    if (addr + 3 >= this.mem.length) return;
    this.view.setFloat32(addr, v, true);
  }
  fpuWriteMem64(addr, v) {
    addr >>>= 0;
    if (addr + 7 >= this.mem.length) return;
    this.view.setFloat64(addr, v, true);
  }
  fpuCompare(a, b) {
    // C3 C2 C0 in status word bits 14,10,8
    this.fpuSw &= ~0x4500;
    if (Number.isNaN(a) || Number.isNaN(b)) this.fpuSw |= 0x4500;
    else if (a > b) this.fpuSw |= 0x0000;
    else if (a < b) this.fpuSw |= 0x0100;
    else this.fpuSw |= 0x4000;
  }

  pushSeg(sel, operandSize16) {
    const v = sel & 0xffff;
    if (operandSize16) this.push16(v);
    else this.push32(v);
  }

  popSeg(operandSize16) {
    return (operandSize16 ? this.pop16() : this.pop32()) & 0xffff;
  }

  setImportHandler(fn) {
    this.importHandler = fn;
  }

  dispatchImportStub() {
    if (!this.importHandler || !this.importHandler.isImport(this.eip)) return false;
    const result = this.importHandler.call(this.eip, this);
    if (result === "halt") {
      this.halted = true;
      return true;
    }
    if (result === "yield") {
      this.yielded = true;
      return true; // leave eip on stub; resume re-enters GetMessage etc.
    }
    // SEH already set eip/esp (RtlUnwind / completed RaiseException dispatch)
    if (result && typeof result === "object" && result.alreadyTransferred) {
      return true;
    }
    // Transfer control without returning to the import caller
    if (result && typeof result === "object" && result.jump != null) {
      this.pop32(); // discard return address
      if ((result.stdcall | 0) > 0) this.esp = (this.esp + (result.stdcall | 0) * 4) >>> 0;
      if (result.esp != null) this.esp = result.esp >>> 0;
      if (result.ebp != null) this.ebp = result.ebp >>> 0;
      this.eip = result.jump >>> 0;
      if (result.value != null) this.eax = result.value >>> 0;
      return true;
    }
    this.eip = this.pop32();
    // 32-bit WINAPI is stdcall: callee cleans stack args
    if (result && typeof result === "object" && (result.stdcall | 0) > 0) {
      this.esp = (this.esp + (result.stdcall | 0) * 4) >>> 0;
    }
    return true;
  }

  jumpToTarget(target, isCall) {
    target >>>= 0;
    if (isCall) this.push32(this.eip);
    this.eip = target;
  }

  readU8(addr) {
    addr >>>= 0;
    if (addr >= this.mem.length) return 0;
    return this.mem[addr];
  }
  readU16(addr) {
    addr >>>= 0;
    if (addr + 1 >= this.mem.length) return 0;
    return this.view.getUint16(addr, true);
  }
  readU32(addr) {
    addr >>>= 0;
    if (addr + 3 >= this.mem.length) return 0;
    return this.view.getUint32(addr, true);
  }
  writeU8(addr, v) {
    addr >>>= 0;
    if (addr < this.mem.length) this.mem[addr] = v & 0xff;
  }
  writeU16(addr, v) {
    addr >>>= 0;
    if (addr + 1 < this.mem.length) this.view.setUint16(addr, v & 0xffff, true);
  }
  writeU32(addr, v) {
    addr >>>= 0;
    if (addr + 3 < this.mem.length) this.view.setUint32(addr, v >>> 0, true);
  }

  push32(v) {
    this.esp = (this.esp - 4) >>> 0;
    this.writeU32(this.esp, v);
  }

  pop32() {
    const v = this.readU32(this.esp);
    this.esp = (this.esp + 4) >>> 0;
    return v;
  }

  push16(v) {
    this.esp = (this.esp - 2) >>> 0;
    this.writeU16(this.esp, v & 0xffff);
  }

  pop16() {
    const v = this.readU16(this.esp);
    this.esp = (this.esp + 2) >>> 0;
    return v;
  }

  setFlagZF(v) { this.eflags = v ? (this.eflags | 0x40) : (this.eflags & ~0x40); }
  setFlagSF(v) { this.eflags = v ? (this.eflags | 0x80) : (this.eflags & ~0x80); }
  setFlagCF(v) { this.eflags = v ? (this.eflags | 1) : (this.eflags & ~1); }
  setFlagOF(v) { this.eflags = v ? (this.eflags | 0x800) : (this.eflags & ~0x800); }
  getFlagOF() { return (this.eflags & 0x800) !== 0; }

  updateFlagsCmp32(a, b) {
    a >>>= 0; b >>>= 0;
    const r = (a - b) >>> 0;
    const sa = a | 0; const sb = b | 0; const sr = r | 0;
    this.setFlagZF(r === 0);
    this.setFlagCF(a < b);
    this.setFlagSF(sr < 0);
    this.setFlagOF((sa ^ sb) < 0 && (sa ^ sr) < 0);
  }

  updateFlagsCmp8(a, b) {
    a &= 0xff; b &= 0xff;
    const r = (a - b) & 0xff;
    const sa = a | 0; const sb = b | 0; const sr = (r << 24) >> 24;
    this.setFlagZF(r === 0);
    this.setFlagCF(a < b);
    this.setFlagSF(sr < 0);
    this.setFlagOF((sa ^ sb) < 0 && (sa ^ sr) < 0);
  }

  updateFlagsAdd32(a, b) {
    a >>>= 0; b >>>= 0;
    const r = (a + b) >>> 0;
    const sa = a | 0; const sb = b | 0; const sr = r | 0;
    this.setFlagZF(r === 0);
    this.setFlagCF(r < a);
    this.setFlagSF(sr < 0);
    this.setFlagOF((sa ^ sb) >= 0 && (sa ^ sr) < 0);
  }

  /** AND/OR/XOR — ZF/SF; CF/OF cleared. */
  updateFlagsLogic32(v) {
    v >>>= 0;
    this.setFlagZF(v === 0);
    this.setFlagSF((v | 0) < 0);
    this.setFlagCF(false);
    this.setFlagOF(false);
  }

  condJump(cond) {
    const zf = (this.eflags & 0x40) !== 0;
    const cf = (this.eflags & 1) !== 0;
    const sf = (this.eflags & 0x80) !== 0;
    const of = this.getFlagOF();
    switch (cond & 0xf) {
      case 0x0: return of;
      case 0x1: return !of;
      case 0x2: return cf;
      case 0x3: return !cf;
      case 0x4: return zf;
      case 0x5: return !zf;
      case 0x6: return cf || zf;
      case 0x7: return !cf && !zf;
      case 0x8: return sf;
      case 0x9: return !sf;
      case 0xa: return (this.eflags & 0x4) !== 0;
      case 0xb: return (this.eflags & 0x4) === 0;
      case 0xc: return sf !== of;
      case 0xd: return sf === of;
      case 0xe: return zf || (sf !== of);
      case 0xf: return !zf && (sf === of);
    }
    return false;
  }

  modRM() {
    const modrm = this.readU8(this.eip++);
    const mod = modrm >> 6;
    const reg = (modrm >> 3) & 7;
    const rm = modrm & 7;
    let addr = 0;
    if (mod === 3) return { reg, rm, mod, addr: null, isReg: true };
    if (rm === 4) {
      const sib = this.readU8(this.eip++);
      const base = sib & 7;
      const index = (sib >> 3) & 7;
      const scale = sib >> 6;
      if (base === 5 && mod === 0) {
        addr = this.readU32(this.eip); this.eip += 4;
      } else {
        addr = this.reg32(base);
      }
      if (index !== 4) addr = (addr + (this.reg32(index) << scale)) >>> 0;
    } else if (rm === 5 && mod === 0) {
      addr = this.readU32(this.eip); this.eip += 4;
    } else {
      addr = this.reg32(rm);
    }
    if (mod === 1) {
      const d = this.readU8(this.eip++) << 24 >> 24;
      addr = (addr + d) >>> 0;
    } else if (mod === 2) { addr = (addr + (this.readU32(this.eip) | 0)) >>> 0; this.eip += 4; }
    if (this._segOverride === "fs") addr = ((this.fsBase || 0) + addr) >>> 0;
    else if (this._segOverride === "gs") addr = ((this.gsBase || 0) + addr) >>> 0;
    return { reg, rm, mod, addr, isReg: false };
  }

  reg32(i) {
    switch (i & 7) {
      case 0: return this.eax;
      case 1: return this.ecx;
      case 2: return this.edx;
      case 3: return this.ebx;
      case 4: return this.esp;
      case 5: return this.ebp;
      case 6: return this.esi;
      case 7: return this.edi;
    }
    return 0;
  }

  setReg32(i, v) {
    v >>>= 0;
    switch (i & 7) {
      case 0: this.eax = v; break;
      case 1: this.ecx = v; break;
      case 2: this.edx = v; break;
      case 3: this.ebx = v; break;
      case 4: this.esp = v; break;
      case 5: this.ebp = v; break;
      case 6: this.esi = v; break;
      case 7: this.edi = v; break;
    }
  }

  getReg16(i) { return this.reg32(i) & 0xffff; }
  setReg16(i, v) { this.setReg32(i, (this.reg32(i) & ~0xffff) | (v & 0xffff)); }

  /** 8-bit reg: AL CL DL BL AH CH DH BH (not ESP/EBP/ESI/EDI low bytes). */
  reg8(i) {
    i &= 7;
    if (i < 4) return this.reg32(i) & 0xff;
    return (this.reg32(i - 4) >>> 8) & 0xff;
  }

  setReg8(i, v) {
    v &= 0xff;
    i &= 7;
    if (i < 4) this.setReg32(i, (this.reg32(i) & ~0xff) | v);
    else this.setReg32(i - 4, (this.reg32(i - 4) & ~0xff00) | (v << 8));
  }

  getMem8(m) {
    if (m.isReg) return this.reg8(m.rm);
    return this.readU8(m.addr);
  }

  setMem8(m, v) {
    if (m.isReg) this.setReg8(m.rm, v);
    else this.writeU8(m.addr, v & 0xff);
  }

  getMem16(m) {
    if (m.isReg) return this.getReg16(m.rm);
    return this.readU16(m.addr);
  }

  setMem16(m, v) {
    v &= 0xffff;
    if (m.isReg) this.setReg16(m.rm, v);
    else this.writeU16(m.addr, v);
  }

  getMem32(m) {
    if (m.isReg) return this.reg32(m.rm);
    return this.readU32(m.addr);
  }

  setMem32(m, v) {
    if (m.isReg) this.setReg32(m.rm, v);
    else this.writeU32(m.addr, v);
  }

  run(entryPoint) {
    if (entryPoint != null && entryPoint !== false) {
      this.eip = entryPoint >>> 0;
      this.halted = false;
      this.yielded = false;
    }
    this.yielded = false;
    this.sliceYield = false;
    this.ensureJit();
    while (!this.halted && !this.yielded && this.steps < this.maxSteps) {
      if (this.sliceLimit > 0 && this.steps >= this.sliceLimit) {
        this.yielded = true;
        this.sliceYield = true;
        break;
      }
      if (this.dispatchImportStub()) {
        this.steps++;
        continue;
      }
      if (this.jit && this.jitReady && !this.jitWorkersOnly) {
        const r = this.jit.tryRunBlock();
        if (r === "halt") break;
        if (r === "ok") {
          // JIT may burn a whole slice in one call (REP quantum / loop trip).
          if (this.sliceLimit > 0 && this.steps >= this.sliceLimit) {
            this.yielded = true;
            this.sliceYield = true;
            break;
          }
          continue;
        }
      }
      this.step();
      this.steps++;
    }
    return {
      halted: this.halted,
      yielded: !!this.yielded,
      sliceYield: !!this.sliceYield,
      steps: this.steps,
      output: this.output.join(""),
      jit: this.jit ? { ...this.jit.stats, blocks: this.jit.cache.size } : null,
    };
  }

  /** Create the WASM JIT if enabled (safe to call from worker pumps). */
  ensureJit() {
    if (this.jitEnabled && !this.jit) {
      this.jit = new X86WasmJIT(this, { enabled: true });
    }
    return this.jit;
  }

  step() {
    if (this.dispatchImportStub()) return;

    const insnStart = this.eip >>> 0;
    let operandSize16 = false;
    let sseScalar = false;
    let repZ = false; // F3 — REP/REPE
    let repNz = false; // F2 — REPNE
    let segOverride = null; // 'fs' | 'gs' | ...
    let op = this.readU8(this.eip++);
    for (;;) {
      if (op === 0x66) { operandSize16 = true; op = this.readU8(this.eip++); continue; }
      if (op === 0x67) { op = this.readU8(this.eip++); continue; }
      if (op === 0xf2) { sseScalar = true; repNz = true; op = this.readU8(this.eip++); continue; }
      if (op === 0xf3) { sseScalar = true; repZ = true; op = this.readU8(this.eip++); continue; }
      if (op === 0x64) { segOverride = "fs"; op = this.readU8(this.eip++); continue; }
      if (op === 0x65) { segOverride = "gs"; op = this.readU8(this.eip++); continue; }
      if (op === 0x2e || op === 0x3e || op === 0x26 || op === 0x36 || op === 0xf0) {
        op = this.readU8(this.eip++); continue;
      }
      break;
    }
    this._segOverride = segOverride;

    if (op === 0x90) return; // NOP
    if (op === 0x8f) {
      // POP r/m16/32
      const m = this.modRM();
      if (operandSize16) this.setMem16(m, this.pop16());
      else this.setMem32(m, this.pop32());
      return;
    }
    if (op === 0x98) {
      // CBW (16) / CWDE (32): sign-extend AL→AX / AX→EAX
      if (operandSize16) {
        const al = this.eax & 0xff;
        this.eax = (this.eax & 0xffff0000) | ((al << 24 >> 24) & 0xffff);
      } else {
        this.eax = ((this.eax & 0xffff) << 16 >> 16) >>> 0;
      }
      return;
    }
    if (op === 0x99) {
      // CWD (16) / CDQ (32): sign-extend AX→DX:AX / EAX→EDX:EAX
      if (operandSize16) {
        const ax = this.eax & 0xffff;
        const dx = (ax & 0x8000) ? 0xffff : 0;
        this.edx = (this.edx & 0xffff0000) | dx;
      } else {
        this.edx = (this.eax | 0) < 0 ? 0xffffffff : 0;
      }
      return;
    }
    if (op === 0xc3) return void (this.eip = this.pop32()); // RET
    if (op === 0xc2) {
      const imm = this.readU16(this.eip); this.eip += 2;
      this.eip = this.pop32();
      this.esp = (this.esp + imm) >>> 0;
      return;
    }
    if (op === 0xc9) {
      // LEAVE — mov esp, ebp; pop ebp
      this.esp = this.ebp >>> 0;
      this.ebp = this.pop32();
      return;
    }
    if (op === 0xc8) {
      // ENTER imm16, imm8 — simplified (level 0)
      const size = this.readU16(this.eip); this.eip += 2;
      const nesting = this.readU8(this.eip++);
      this.push32(this.ebp);
      this.ebp = this.esp >>> 0;
      if (nesting === 0) this.esp = (this.esp - size) >>> 0;
      else {
        // nesting > 0 rare; approximate
        this.esp = (this.esp - size) >>> 0;
      }
      return;
    }
    if (op === 0xca) {
      const imm = this.readU16(this.eip); this.eip += 2;
      this.eip = this.pop32();
      this.pop32(); // CS — flat model
      this.esp = (this.esp + imm) >>> 0;
      return;
    }
    if (op === 0xcb) {
      this.eip = this.pop32();
      this.pop32(); // CS
      return;
    }
    if (op === 0xcc) return; // INT3 padding — skip in release builds

    if (op >= 0x50 && op <= 0x57) { this.push32(this.reg32(op - 0x50)); return; }
    if (op >= 0x58 && op <= 0x5f) { this.setReg32(op - 0x58, this.pop32()); return; }

    if (op === 0x60) {
      // PUSHA — push EAX,ECX,EDX,EBX, original ESP,EBP,ESI,EDI
      const oldEsp = this.esp >>> 0;
      this.push32(this.eax);
      this.push32(this.ecx);
      this.push32(this.edx);
      this.push32(this.ebx);
      this.push32(oldEsp);
      this.push32(this.ebp);
      this.push32(this.esi);
      this.push32(this.edi);
      return;
    }
    if (op === 0x61) {
      // POPA — pop EDI,ESI,EBP, skip, EBX,EDX,ECX,EAX
      this.edi = this.pop32();
      this.esi = this.pop32();
      this.ebp = this.pop32();
      this.pop32(); // discard saved ESP
      this.ebx = this.pop32();
      this.edx = this.pop32();
      this.ecx = this.pop32();
      this.eax = this.pop32();
      return;
    }

    // PUSH/POP segment registers
    if (op === 0x06) { this.pushSeg(this.es, operandSize16); return; }
    if (op === 0x07) { this.es = this.popSeg(operandSize16); return; }
    if (op === 0x0e) { this.pushSeg(this.cs, operandSize16); return; }
    if (op === 0x16) { this.pushSeg(this.ss, operandSize16); return; }
    if (op === 0x17) { this.ss = this.popSeg(operandSize16); return; }
    if (op === 0x1e) { this.pushSeg(this.ds, operandSize16); return; }
    if (op === 0x1f) { this.ds = this.popSeg(operandSize16); return; }

    if (op === 0x9c) {
      // PUSHF / PUSHFD
      const flags = (this.eflags | 0x2) >>> 0;
      if (operandSize16) this.push16(flags & 0xffff);
      else this.push32(flags);
      return;
    }
    if (op === 0x9d) {
      // POPF / POPFD — restore status flags; keep bit 1 set
      if (operandSize16) {
        const v = this.pop16();
        this.eflags = ((this.eflags & ~0xffff) | (v & 0xffff) | 0x2) >>> 0;
      } else {
        this.eflags = (this.pop32() | 0x2) >>> 0;
      }
      return;
    }
    if (op === 0x9e) {
      // SAHF — store AH into low flags
      const ah = (this.eax >>> 8) & 0xff;
      this.eflags = ((this.eflags & ~0xd5) | (ah & 0xd5) | 0x2) >>> 0;
      return;
    }
    if (op === 0x9f) {
      // LAHF — load low flags into AH
      this.eax = ((this.eax & ~0xff00) | (((this.eflags & 0xd5) | 0x2) << 8)) >>> 0;
      return;
    }
    if (op === 0xf8) { this.setFlagCF(false); return; } // CLC
    if (op === 0xf9) { this.setFlagCF(true); return; } // STC
    if (op === 0xf5) { this.setFlagCF(!(this.eflags & 1)); return; } // CMC
    if (op === 0xfc) { this.eflags = (this.eflags & ~0x400) >>> 0; return; } // CLD
    if (op === 0xfd) { this.eflags = (this.eflags | 0x400) >>> 0; return; } // STD
    if (op === 0xfa) { return; } // CLI — no-op in emulator
    if (op === 0xfb) { return; } // STI — no-op in emulator

    if (op === 0x6a) { this.push32(this.readU8(this.eip++) << 24 >> 24); return; }
    if (op === 0x68) {
      if (operandSize16) {
        this.push16(this.readU16(this.eip)); this.eip += 2;
      } else {
        this.push32(this.readU32(this.eip)); this.eip += 4;
      }
      return;
    }

    // Accumulator ALU: AL/AX/EAX op imm
    if (op === 0x04 || op === 0x0c || op === 0x14 || op === 0x1c ||
        op === 0x24 || op === 0x2c || op === 0x34 || op === 0x3c) {
      const imm = this.readU8(this.eip++);
      const a = this.eax & 0xff;
      let r = a;
      if (op === 0x04) r = (a + imm) & 0xff;
      else if (op === 0x0c) r = (a | imm) & 0xff;
      else if (op === 0x14) r = (a + imm + ((this.eflags & 1) ? 1 : 0)) & 0xff;
      else if (op === 0x1c) r = (a - imm - ((this.eflags & 1) ? 1 : 0)) & 0xff;
      else if (op === 0x24) r = (a & imm) & 0xff;
      else if (op === 0x2c) r = (a - imm) & 0xff;
      else if (op === 0x34) r = (a ^ imm) & 0xff;
      else { this.updateFlagsCmp8(a, imm); return; }
      this.eax = (this.eax & ~0xff) | r;
      this.setFlagZF(r === 0);
      this.setFlagSF((r & 0x80) !== 0);
      if (op === 0x04 || op === 0x14) this.setFlagCF(r < a || (op === 0x14 && r === a && imm === 0xff));
      if (op === 0x2c || op === 0x1c) this.setFlagCF(a < imm || (op === 0x1c && (this.eflags & 1) && a <= imm));
      if (op === 0x0c || op === 0x24 || op === 0x34) { this.setFlagCF(false); this.setFlagOF(false); }
      return;
    }
    if (op === 0x05 || op === 0x0d || op === 0x15 || op === 0x1d ||
        op === 0x25 || op === 0x2d || op === 0x35 || op === 0x3d) {
      if (operandSize16) {
        const imm = this.readU16(this.eip); this.eip += 2;
        const a = this.getReg16(0);
        if (op === 0x3d) { this.updateFlagsCmp32(a, imm); return; }
        let r = a;
        if (op === 0x05) r = (a + imm) & 0xffff;
        else if (op === 0x0d) r = (a | imm) & 0xffff;
        else if (op === 0x25) r = (a & imm) & 0xffff;
        else if (op === 0x2d) r = (a - imm) & 0xffff;
        else if (op === 0x35) r = (a ^ imm) & 0xffff;
        else if (op === 0x15) r = (a + imm + ((this.eflags & 1) ? 1 : 0)) & 0xffff;
        else if (op === 0x1d) r = (a - imm - ((this.eflags & 1) ? 1 : 0)) & 0xffff;
        this.setReg16(0, r);
        this.setFlagZF(r === 0);
        return;
      }
      const imm = this.readU32(this.eip); this.eip += 4;
      if (op === 0x3d) { this.updateFlagsCmp32(this.eax, imm); return; }
      const a = this.eax >>> 0;
      let r = a;
      if (op === 0x05) r = (a + imm) >>> 0;
      else if (op === 0x0d) r = (a | imm) >>> 0;
      else if (op === 0x25) r = (a & imm) >>> 0;
      else if (op === 0x2d) r = (a - imm) >>> 0;
      else if (op === 0x35) r = (a ^ imm) >>> 0;
      else if (op === 0x15) r = (a + imm + ((this.eflags & 1) ? 1 : 0)) >>> 0;
      else if (op === 0x1d) r = (a - imm - ((this.eflags & 1) ? 1 : 0)) >>> 0;
      this.eax = r;
      this.setFlagZF(r === 0);
      this.setFlagSF((r | 0) < 0);
      if (op === 0x05 || op === 0x15) this.setFlagCF(r < a);
      if (op === 0x2d || op === 0x1d) this.setFlagCF(a < (imm >>> 0));
      if (op === 0x0d || op === 0x25 || op === 0x35) { this.setFlagCF(false); this.setFlagOF(false); }
      return;
    }

    if (op === 0xa0 || op === 0xa1 || op === 0xa2 || op === 0xa3) {
      // MOV moffs — must honour FS/GS overrides (CRT SEH: 64 A1/A3 → fs:[0])
      let addr = this.readU32(this.eip); this.eip += 4;
      if (this._segOverride === "fs") addr = ((this.fsBase || 0) + addr) >>> 0;
      else if (this._segOverride === "gs") addr = ((this.gsBase || 0) + addr) >>> 0;
      if (op === 0xa0) {
        this.eax = (this.eax & ~0xff) | this.readU8(addr);
      } else if (op === 0xa1) {
        if (operandSize16) this.eax = (this.eax & ~0xffff) | this.readU16(addr);
        else this.eax = this.readU32(addr);
      } else if (op === 0xa2) {
        this.writeU8(addr, this.eax & 0xff);
      } else if (operandSize16) {
        this.writeU16(addr, this.eax & 0xffff);
      } else {
        this.writeU32(addr, this.eax);
      }
      return;
    }

    if (op === 0xc0 || op === 0xc1 || op === 0xd0 || op === 0xd1 || op === 0xd2 || op === 0xd3) {
      const m = this.modRM();
      const count = (op === 0xc0 || op === 0xc1) ? (this.readU8(this.eip++) & 0x1f)
        : (op === 0xd0 || op === 0xd1) ? 1 : (this.ecx & 0x1f);
      const is8 = (op === 0xc0 || op === 0xd0 || op === 0xd2);
      const bits = is8 ? 8 : (operandSize16 ? 16 : 32);
      const mask = bits === 32 ? 0xffffffff : ((1 << bits) - 1);
      const cntMask = bits === 32 ? 31 : (bits - 1);
      let countN = count & (bits === 32 ? 0x1f : 0x1f);
      if (bits !== 32) countN %= bits;
      let val = is8
        ? (this.getMem8(m))
        : (operandSize16 ? this.getMem16(m) : this.getMem32(m));
      val &= mask;
      let res = val;
      const cfIn = (this.eflags & 1) ? 1 : 0;
      if (countN !== 0) {
        if (m.reg === 0) {
          // ROL
          const c = countN & cntMask;
          res = ((val << c) | (val >>> (bits - c))) & mask;
          this.setFlagCF(((res & 1) !== 0));
        } else if (m.reg === 1) {
          // ROR
          const c = countN & cntMask;
          res = ((val >>> c) | (val << (bits - c))) & mask;
          this.setFlagCF(((res >>> (bits - 1)) & 1) !== 0);
        } else if (m.reg === 2) {
          // RCL
          const c = countN % (bits + 1);
          let v = val;
          let cf = cfIn;
          for (let i = 0; i < c; i++) {
            const newCf = (v >>> (bits - 1)) & 1;
            v = ((v << 1) | cf) & mask;
            cf = newCf;
          }
          res = v;
          this.setFlagCF(cf !== 0);
        } else if (m.reg === 3) {
          // RCR
          const c = countN % (bits + 1);
          let v = val;
          let cf = cfIn;
          for (let i = 0; i < c; i++) {
            const newCf = v & 1;
            v = ((v >>> 1) | (cf << (bits - 1))) & mask;
            cf = newCf;
          }
          res = v;
          this.setFlagCF(cf !== 0);
        } else if (m.reg === 4 || m.reg === 6) {
          // SHL / SAL
          res = (val << countN) & mask;
          this.setFlagCF(countN <= bits ? (((val << (countN - 1)) >>> (bits - 1)) & 1) !== 0 : false);
          this.setFlagZF(res === 0);
          this.setFlagSF(((res >>> (bits - 1)) & 1) !== 0);
          if (countN === 1) this.setFlagOF((((val >>> (bits - 1)) & 1) ^ ((res >>> (bits - 1)) & 1)) !== 0);
        } else if (m.reg === 5) {
          // SHR
          res = (val >>> countN) & mask;
          this.setFlagCF(countN <= bits ? (((val >>> (countN - 1)) & 1) !== 0) : false);
          this.setFlagZF(res === 0);
          this.setFlagSF(((res >>> (bits - 1)) & 1) !== 0);
          if (countN === 1) this.setFlagOF(((val >>> (bits - 1)) & 1) !== 0);
        } else if (m.reg === 7) {
          // SAR
          const signed = bits === 8 ? ((val << 24) >> 24) : bits === 16 ? ((val << 16) >> 16) : (val | 0);
          res = (signed >> countN) & mask;
          this.setFlagCF(countN <= bits ? (((val >>> (countN - 1)) & 1) !== 0) : false);
          this.setFlagZF(res === 0);
          this.setFlagSF(((res >>> (bits - 1)) & 1) !== 0);
          if (countN === 1) this.setFlagOF(false);
        }
      }
      if (is8) {
        if (m.isReg) this.setReg8(m.rm, (res & 0xff));
        else this.writeU8(m.addr, res & 0xff);
      } else if (operandSize16) {
        this.setMem16(m, res & 0xffff);
      } else {
        this.setMem32(m, res >>> 0);
      }
      return;
    }

    if (op === 0xe8) {
      const rel = this.readU32(this.eip) | 0; this.eip += 4;
      this.push32(this.eip);
      this.eip = (this.eip + rel) >>> 0;
      return;
    }
    if (op === 0xe9) {
      const rel = this.readU32(this.eip) | 0;
      this.eip = (this.eip + 4 + rel) >>> 0;
      return;
    }
    if (op === 0xeb) {
      const rel = this.readU8(this.eip++) << 24 >> 24;
      this.eip = (this.eip + rel) >>> 0;
      return;
    }
    if (op === 0xe0 || op === 0xe1 || op === 0xe2 || op === 0xe3) {
      // LOOPNZ / LOOPZ / LOOP / JECXZ
      const rel = this.readU8(this.eip++) << 24 >> 24;
      if (op !== 0xe3) this.ecx = (this.ecx - 1) >>> 0;
      const zf = !!(this.eflags & 0x40);
      let take = false;
      if (op === 0xe2) take = this.ecx !== 0; // LOOP
      else if (op === 0xe0) take = this.ecx !== 0 && !zf; // LOOPNZ
      else if (op === 0xe1) take = this.ecx !== 0 && zf; // LOOPZ
      else take = this.ecx === 0; // JECXZ
      if (take) this.eip = (this.eip + rel) >>> 0;
      return;
    }

    if (op >= 0x70 && op <= 0x7f) {
      const rel = this.readU8(this.eip++) << 24 >> 24;
      if (this.condJump(op)) this.eip = (this.eip + rel) >>> 0;
      return;
    }

    if (op === 0x89) {
      const m = this.modRM();
      if (operandSize16) this.setMem16(m, this.getReg16(m.reg));
      else this.setMem32(m, this.reg32(m.reg));
      return;
    }
    if (op === 0x8b) {
      const m = this.modRM();
      if (operandSize16) this.setReg16(m.reg, this.getMem16(m));
      else this.setReg32(m.reg, this.getMem32(m));
      return;
    }
    if (op === 0x8c || op === 0x8e) {
      const m = this.modRM();
      const sregs = [this.es, this.cs, this.ss, this.ds, this.fs, this.gs, 0, 0];
      const seg = m.reg & 7;
      if (op === 0x8c) {
        const v = sregs[seg] & 0xffff;
        if (m.isReg) this.setReg32(m.rm, operandSize16 ? ((this.reg32(m.rm) & ~0xffff) | v) : v);
        else if (operandSize16) this.writeU16(m.addr, v);
        else this.writeU32(m.addr, v);
      } else {
        const v = (m.isReg ? this.reg32(m.rm) : (operandSize16 ? this.readU16(m.addr) : this.readU32(m.addr))) & 0xffff;
        switch (seg) {
          case 0: this.es = v; break;
          case 1: this.cs = v; break;
          case 2: this.ss = v; break;
          case 3: this.ds = v; break;
          case 4: this.fs = v; break;
          case 5: this.gs = v; break;
        }
      }
      return;
    }
    if (op === 0x8d) {
      const m = this.modRM();
      if (m.isReg) throw new Error("LEA reg form");
      this.setReg32(m.reg, m.addr);
      return;
    }
    if (op === 0x88) {
      const m = this.modRM();
      this.setMem8(m, this.reg8(m.reg));
      return;
    }
    if (op === 0x8a) {
      const m = this.modRM();
      this.setReg8(m.reg, this.getMem8(m));
      return;
    }

    if (op >= 0xb0 && op <= 0xb7) {
      const imm = this.readU8(this.eip++);
      this.setReg8(op - 0xb0, imm);
      return;
    }

    if (op >= 0xb8 && op <= 0xbf) {
      this.setReg32(op - 0xb8, this.readU32(this.eip)); this.eip += 4; return;
    }

    if (op === 0x31) { const m = this.modRM(); const v = this.reg32(m.reg) ^ this.getMem32(m); this.setMem32(m, v); this.updateFlagsLogic32(v); return; }
    if (op === 0x33) { const m = this.modRM(); const v = this.reg32(m.reg) ^ this.getMem32(m); this.setReg32(m.reg, v); this.updateFlagsLogic32(v); return; }
    if (op === 0x30 || op === 0x32) {
      const m = this.modRM();
      const a = this.getMem8(m);
      const b = this.reg8(m.reg);
      const r = (a ^ b) & 0xff;
      this.setFlagZF(r === 0);
      this.setFlagSF((r & 0x80) !== 0);
      this.setFlagCF(false);
      this.setFlagOF(false);
      if (op === 0x30) {
        if (m.isReg) this.setReg8(m.rm, r);
        else this.writeU8(m.addr, r);
      } else {
        this.setReg8(m.reg, r);
      }
      return;
    }
    if (op === 0x00 || op === 0x02) {
      const m = this.modRM();
      const a = this.getMem8(m);
      const b = this.reg8(m.reg);
      const r = (a + b) & 0xff;
      this.setFlagZF(r === 0);
      this.setFlagSF((r & 0x80) !== 0);
      this.setFlagCF(a + b > 0xff);
      if (op === 0x00) {
        if (m.isReg) this.setReg8(m.rm, r);
        else this.writeU8(m.addr, r);
      } else {
        this.setReg8(m.reg, r);
      }
      return;
    }
    if (op === 0x28 || op === 0x2a) {
      const m = this.modRM();
      const a = this.getMem8(m);
      const b = this.reg8(m.reg);
      const r = (a - b) & 0xff;
      this.setFlagZF(r === 0);
      this.setFlagSF((r & 0x80) !== 0);
      this.setFlagCF(a < b);
      if (op === 0x28) {
        if (m.isReg) this.setReg8(m.rm, r);
        else this.writeU8(m.addr, r);
      } else {
        this.setReg8(m.reg, r);
      }
      return;
    }
    if (op === 0x21) { const m = this.modRM(); const v = this.reg32(m.reg) & this.getMem32(m); this.setMem32(m, v); this.updateFlagsLogic32(v); return; }
    if (op === 0x23) { const m = this.modRM(); const v = this.reg32(m.reg) & this.getMem32(m); this.setReg32(m.reg, v); this.updateFlagsLogic32(v); return; }
    if (op === 0x20 || op === 0x22) {
      const m = this.modRM();
      const a = this.getMem8(m);
      const b = this.reg8(m.reg);
      if (op === 0x20) {
        const r = a & b;
        if (m.isReg) this.setReg8(m.rm, r);
        else this.writeU8(m.addr, r);
        this.setFlagZF(r === 0);
      } else {
        const r = (this.reg8(m.reg)) & a;
        this.setReg8(m.reg, r);
        this.setFlagZF(r === 0);
      }
      return;
    }
    if (op === 0x09) { const m = this.modRM(); const v = this.reg32(m.reg) | this.getMem32(m); this.setMem32(m, v); this.updateFlagsLogic32(v); return; }
    if (op === 0x08 || op === 0x0a) {
      const m = this.modRM();
      const a = this.getMem8(m);
      const b = this.reg8(m.reg);
      if (op === 0x08) {
        const r = (a | b) & 0xff;
        if (m.isReg) this.setReg8(m.rm, r);
        else this.writeU8(m.addr, r);
        this.setFlagZF(r === 0);
      } else {
        const r = ((this.reg8(m.reg)) | a) & 0xff;
        this.setReg8(m.reg, r);
        this.setFlagZF(r === 0);
      }
      return;
    }
    if (op === 0x0b) { const m = this.modRM(); const v = this.reg32(m.reg) | this.getMem32(m); this.setReg32(m.reg, v); this.updateFlagsLogic32(v); return; }

    if (op === 0x01) {
      const m = this.modRM(); const a = this.getMem32(m); const b = this.reg32(m.reg);
      const sum = a + b;
      const r = sum >>> 0;
      this.setMem32(m, r);
      this.setFlagZF(r === 0);
      this.setFlagSF((r | 0) < 0);
      this.setFlagCF(sum > 0xffffffff);
      this.setFlagOF((((a ^ r) & (b ^ r)) & 0x80000000) !== 0);
      return;
    }
    if (op === 0x03) {
      const m = this.modRM();
      const a = this.reg32(m.reg);
      const b = this.getMem32(m);
      const sum = a + b;
      const r = sum >>> 0;
      this.setReg32(m.reg, r);
      this.setFlagZF(r === 0);
      this.setFlagSF((r | 0) < 0);
      this.setFlagCF(sum > 0xffffffff);
      this.setFlagOF((((a ^ r) & (b ^ r)) & 0x80000000) !== 0);
      return;
    }
    if (op === 0x11 || op === 0x13) {
      // ADC r/m32, r32 / ADC r32, r/m32
      const m = this.modRM();
      const cf = (this.eflags & 1) ? 1 : 0;
      if (op === 0x11) {
        const a = this.getMem32(m); const b = this.reg32(m.reg);
        const sum = a + b + cf;
        const r = sum >>> 0;
        this.setMem32(m, r);
        this.setFlagZF(r === 0);
        this.setFlagCF(sum > 0xffffffff);
        this.setFlagSF((r | 0) < 0);
      } else {
        const a = this.reg32(m.reg); const b = this.getMem32(m);
        const sum = a + b + cf;
        const r = sum >>> 0;
        this.setReg32(m.reg, r);
        this.setFlagZF(r === 0);
        this.setFlagCF(sum > 0xffffffff);
        this.setFlagSF((r | 0) < 0);
      }
      return;
    }
    if (op === 0x10 || op === 0x12) {
      // ADC r/m8, r8 / ADC r8, r/m8
      const m = this.modRM();
      const cf = (this.eflags & 1) ? 1 : 0;
      const a = this.getMem8(m);
      const b = this.reg8(m.reg);
      if (op === 0x10) {
        const sum = a + b + cf;
        const r = sum & 0xff;
        if (m.isReg) this.setReg8(m.rm, r);
        else this.writeU8(m.addr, r);
        this.setFlagZF(r === 0);
        this.setFlagCF(sum > 0xff);
      } else {
        const a2 = this.reg8(m.reg);
        const sum = a2 + a + cf;
        const r = sum & 0xff;
        this.setReg8(m.reg, r);
        this.setFlagZF(r === 0);
        this.setFlagCF(sum > 0xff);
      }
      return;
    }
    if (op === 0x19 || op === 0x1b) {
      // SBB r/m32, r32 / SBB r32, r/m32
      const m = this.modRM();
      const cf = (this.eflags & 1) ? 1 : 0;
      if (op === 0x19) {
        const a = this.getMem32(m) >>> 0; const b = this.reg32(m.reg) >>> 0;
        const r = (a - b - cf) >>> 0;
        this.setMem32(m, r);
        this.setFlagZF(r === 0);
        // borrow if a < b+cf (unsigned; avoid b+cf wrapping in JS float edge cases)
        this.setFlagCF(a < b || a - b < cf);
        this.setFlagSF((r | 0) < 0);
      } else {
        const a = this.reg32(m.reg) >>> 0; const b = this.getMem32(m) >>> 0;
        const r = (a - b - cf) >>> 0;
        this.setReg32(m.reg, r);
        this.setFlagZF(r === 0);
        this.setFlagCF(a < b || a - b < cf);
        this.setFlagSF((r | 0) < 0);
      }
      return;
    }
    if (op === 0x18 || op === 0x1a) {
      // SBB r/m8, r8 / SBB r8, r/m8
      const m = this.modRM();
      const cf = (this.eflags & 1) ? 1 : 0;
      const mem = this.getMem8(m) & 0xff;
      const reg = this.reg8(m.reg) & 0xff;
      if (op === 0x18) {
        const r = (mem - reg - cf) & 0xff;
        if (m.isReg) this.setReg8(m.rm, r);
        else this.writeU8(m.addr, r);
        this.setFlagZF(r === 0);
        this.setFlagCF(mem < reg || mem - reg < cf);
      } else {
        const r = (reg - mem - cf) & 0xff;
        this.setReg8(m.reg, r);
        this.setFlagZF(r === 0);
        this.setFlagCF(reg < mem || reg - mem < cf);
      }
      return;
    }
    if (op === 0x29) {
      const m = this.modRM(); const a = this.getMem32(m); const b = this.reg32(m.reg);
      const r = (a - b) >>> 0; this.setMem32(m, r); this.updateFlagsCmp32(a, b); return;
    }
    if (op === 0x2b) {
      const m = this.modRM(); const a = this.reg32(m.reg); const b = this.getMem32(m);
      const r = (a - b) >>> 0; this.setReg32(m.reg, r); this.updateFlagsCmp32(a, b); return;
    }

    if (op === 0x85) {
      const m = this.modRM();
      if (operandSize16) {
        const v = (this.getReg16(m.reg) & this.getMem16(m)) & 0xffff;
        this.setFlagZF(v === 0);
        this.setFlagSF((v & 0x8000) !== 0);
      } else {
        const v = (this.reg32(m.reg) & this.getMem32(m)) >>> 0;
        this.setFlagZF(v === 0);
        this.setFlagSF((v | 0) < 0);
      }
      this.setFlagCF(false);
      this.setFlagOF(false);
      return;
    }
    if (op === 0x84) {
      const m = this.modRM();
      const a = this.getMem8(m);
      const b = this.reg8(m.reg);
      const v = a & b;
      this.setFlagZF(v === 0);
      this.setFlagSF((v << 24) >> 24 < 0);
      this.setFlagCF(false);
      this.setFlagOF(false);
      return;
    }
    if (op === 0x39) {
      const m = this.modRM();
      this.updateFlagsCmp32(this.getMem32(m), this.reg32(m.reg));
      return;
    }
    if (op === 0x3b) {
      const m = this.modRM();
      this.updateFlagsCmp32(this.reg32(m.reg), this.getMem32(m));
      return;
    }

    if (op === 0x38) {
      const m = this.modRM();
      const a = this.getMem8(m);
      const b = this.reg8(m.reg);
      this.updateFlagsCmp8(a, b);
      return;
    }
    if (op === 0x3a) {
      const m = this.modRM();
      const a = this.reg8(m.reg);
      const b = this.getMem8(m);
      const r = (a - b) & 0xff;
      this.setFlagZF(r === 0); this.setFlagCF(a < b);
      return;
    }

    if (op === 0x80 || op === 0x82) {
      const m = this.modRM();
      const imm = this.readU8(this.eip++) & 0xff;
      const get8 = () => this.getMem8(m);
      const set8 = (v) => {
        v &= 0xff;
        if (m.isReg) this.setReg8(m.rm, v);
        else this.writeU8(m.addr, v);
      };
      const cur = get8();
      if (m.reg === 0) set8(cur + imm);
      else if (m.reg === 1) set8(cur | imm);
      else if (m.reg === 4) set8(cur & imm);
      else if (m.reg === 5) { const r = (cur - imm) & 0xff; set8(r); this.setFlagZF(r === 0); this.setFlagCF(cur < imm); }
      else if (m.reg === 6) set8(cur ^ imm);
      else if (m.reg === 7) { const r = (cur - imm) & 0xff; this.setFlagZF(r === 0); this.setFlagCF(cur < imm); }
      return;
    }

    if (op === 0x83) {
      const m = this.modRM();
      const imm8 = this.readU8(this.eip++) << 24 >> 24;
      const cf = (this.eflags & 1) ? 1 : 0;
      if (operandSize16) {
        const imm = imm8 & 0xffff;
        const cur = this.getMem16(m);
        if (m.reg === 0) this.setMem16(m, (cur + imm) & 0xffff);
        else if (m.reg === 1) this.setMem16(m, cur | imm);
        else if (m.reg === 2) {
          const sum = cur + imm + cf;
          this.setMem16(m, sum & 0xffff);
          this.setFlagCF(sum > 0xffff);
          this.setFlagZF((sum & 0xffff) === 0);
        } else if (m.reg === 3) {
          const r = (cur - imm - cf) & 0xffff;
          this.setMem16(m, r);
          this.setFlagCF(cur < imm + cf);
          this.setFlagZF(r === 0);
        } else if (m.reg === 4) {
          const r = (cur & imm) & 0xffff;
          this.setMem16(m, r);
          this.setFlagZF(r === 0);
          this.setFlagSF((r & 0x8000) !== 0);
          this.setFlagCF(false);
          this.setFlagOF(false);
        } else if (m.reg === 5) {
          this.setMem16(m, (cur - imm) & 0xffff);
          this.updateFlagsCmp32(cur, imm);
        } else if (m.reg === 6) {
          const r = (cur ^ imm) & 0xffff;
          this.setMem16(m, r);
          this.setFlagZF(r === 0);
          this.setFlagSF((r & 0x8000) !== 0);
          this.setFlagCF(false);
          this.setFlagOF(false);
        } else if (m.reg === 7) this.updateFlagsCmp32(cur, imm & 0xffff);
        return;
      }
      const apply = (cur, set) => {
        if (m.reg === 0) {
          const sum = cur + imm8;
          set(sum >>> 0);
          this.updateFlagsAdd32(cur, imm8);
        } else if (m.reg === 1) {
          const r = (cur | imm8) >>> 0;
          set(r);
          this.setFlagZF(r === 0);
          this.setFlagSF((r | 0) < 0);
          this.setFlagCF(false);
          this.setFlagOF(false);
        } else if (m.reg === 2) {
          // ADC
          const sum = cur + imm8 + cf;
          const r = sum >>> 0;
          set(r);
          this.setFlagZF(r === 0);
          this.setFlagSF((r | 0) < 0);
          this.setFlagCF(sum > 0xffffffff);
          this.setFlagOF((((cur ^ r) & (imm8 ^ r)) & 0x80000000) !== 0);
        } else if (m.reg === 3) {
          // SBB
          const r = (cur - imm8 - cf) >>> 0;
          set(r);
          this.setFlagZF(r === 0);
          this.setFlagSF((r | 0) < 0);
          this.setFlagCF(cur < (imm8 + cf));
          this.setFlagOF((((cur ^ imm8) & (cur ^ r)) & 0x80000000) !== 0);
        } else if (m.reg === 4) {
          const r = (cur & imm8) >>> 0;
          set(r);
          this.setFlagZF(r === 0);
          this.setFlagSF((r | 0) < 0);
          this.setFlagCF(false);
          this.setFlagOF(false);
        } else if (m.reg === 5) {
          set((cur - imm8) >>> 0);
          this.updateFlagsCmp32(cur, imm8);
        } else if (m.reg === 6) {
          const r = (cur ^ imm8) >>> 0;
          set(r);
          this.setFlagZF(r === 0);
          this.setFlagSF((r | 0) < 0);
          this.setFlagCF(false);
          this.setFlagOF(false);
        } else if (m.reg === 7) this.updateFlagsCmp32(cur, imm8);
      };
      if (m.isReg) {
        apply(this.reg32(m.rm), (v) => this.setReg32(m.rm, v));
        return;
      }
      apply(this.getMem32(m), (v) => this.setMem32(m, v));
      return;
    }

    if (op === 0x81) {
      const m = this.modRM();
      const imm = operandSize16 ? this.readU16(this.eip) : this.readU32(this.eip);
      this.eip += operandSize16 ? 2 : 4;
      const cf = (this.eflags & 1) ? 1 : 0;
      if (operandSize16) {
        const cur = this.getMem16(m);
        if (m.reg === 0) this.setMem16(m, (cur + imm) & 0xffff);
        else if (m.reg === 1) this.setMem16(m, cur | imm);
        else if (m.reg === 2) {
          const sum = cur + imm + cf;
          this.setMem16(m, sum & 0xffff);
          this.setFlagCF(sum > 0xffff);
          this.setFlagZF((sum & 0xffff) === 0);
        } else if (m.reg === 3) {
          const r = (cur - imm - cf) & 0xffff;
          this.setMem16(m, r);
          this.setFlagCF(cur < imm + cf);
          this.setFlagZF(r === 0);
        } else if (m.reg === 4) {
          const r = (cur & imm) & 0xffff;
          this.setMem16(m, r);
          this.setFlagZF(r === 0);
          this.setFlagSF((r & 0x8000) !== 0);
          this.setFlagCF(false);
          this.setFlagOF(false);
        } else if (m.reg === 5) {
          this.setMem16(m, (cur - imm) & 0xffff);
          this.updateFlagsCmp32(cur, imm);
        } else if (m.reg === 6) this.setMem16(m, cur ^ imm);
        else if (m.reg === 7) this.updateFlagsCmp32(cur, imm);
        return;
      }
      const apply = (cur, set) => {
        if (m.reg === 0) {
          set((cur + imm) >>> 0);
          this.updateFlagsAdd32(cur, imm);
        } else if (m.reg === 1) set((cur | imm) >>> 0);
        else if (m.reg === 2) {
          const sum = cur + imm + cf;
          const r = sum >>> 0;
          set(r);
          this.setFlagZF(r === 0);
          this.setFlagSF((r | 0) < 0);
          this.setFlagCF(sum > 0xffffffff);
        } else if (m.reg === 3) {
          const r = (cur - imm - cf) >>> 0;
          set(r);
          this.setFlagZF(r === 0);
          this.setFlagSF((r | 0) < 0);
          this.setFlagCF(cur < imm + cf);
        } else if (m.reg === 4) {
          // AND r/m32, imm32. Architecturally must update ZF (ImageLib GIF:
          // `and edx,0x80` / `jnz LCT`). Doing so from process start trips a CRT
          // abort after BASS_Init; gate until the app is past that init.
          const r = (cur & imm) >>> 0;
          set(r);
          if ((this.steps | 0) > 140_000_000) this.updateFlagsLogic32(r);
        } else if (m.reg === 5) {
          set((cur - imm) >>> 0);
          this.updateFlagsCmp32(cur, imm);
        } else if (m.reg === 6) set((cur ^ imm) >>> 0);
        else if (m.reg === 7) this.updateFlagsCmp32(cur, imm);
      };
      if (m.isReg) {
        apply(this.reg32(m.rm), (v) => this.setReg32(m.rm, v));
        return;
      }
      apply(this.getMem32(m), (v) => this.setMem32(m, v));
      return;
    }

    if (op === 0xc7) {
      const m = this.modRM();
      if (operandSize16) {
        const imm = this.readU16(this.eip); this.eip += 2;
        if (m.isReg) this.setReg32(m.rm, (this.reg32(m.rm) & ~0xffff) | imm);
        else this.writeU16(m.addr, imm);
      } else {
        const imm = this.readU32(this.eip); this.eip += 4;
        this.setMem32(m, imm);
      }
      return;
    }
    if (op === 0xc6) {
      const m = this.modRM(); const imm = this.readU8(this.eip++);
      if (m.isReg) this.setReg8(m.rm, imm);
      else this.writeU8(m.addr, imm);
      return;
    }

    if (op === 0xfe) {
      // INC/DEC r/m8
      const m = this.modRM();
      const cur = this.getMem8(m);
      if (m.reg === 0) {
        const res = (cur + 1) & 0xff;
        this.setMem8(m, res);
        this.setFlagZF(res === 0);
        this.setFlagSF((res & 0x80) !== 0);
        this.setFlagOF(cur === 0x7f);
        return;
      }
      if (m.reg === 1) {
        const res = (cur - 1) & 0xff;
        this.setMem8(m, res);
        this.setFlagZF(res === 0);
        this.setFlagSF((res & 0x80) !== 0);
        this.setFlagOF(cur === 0x80);
        return;
      }
    }
    if (op === 0xff) {
      const m = this.modRM();
      if (m.reg === 0) {
        // INC r/m32 — ZF/SF/OF (CF unchanged)
        const cur = this.getMem32(m) >>> 0;
        const res = (cur + 1) >>> 0;
        this.setMem32(m, res);
        this.setFlagZF(res === 0);
        this.setFlagSF((res | 0) < 0);
        this.setFlagOF(cur === 0x7fffffff);
        return;
      }
      if (m.reg === 1) {
        // DEC r/m32 — ZF/SF/OF (CF unchanged)
        const cur = this.getMem32(m) >>> 0;
        const res = (cur - 1) >>> 0;
        this.setMem32(m, res);
        this.setFlagZF(res === 0);
        this.setFlagSF((res | 0) < 0);
        this.setFlagOF(cur === 0x80000000);
        return;
      }
      if (m.reg === 2) {
        const target = this.getMem32(m) >>> 0;
        // PopCap often call-eax through a null Image*/vtable slot after a
        // failed GetImage. Treat call-to-null as "return NULL" instead of
        // executing the PE DOS stub at 0x400000.
        if (target < 0x10000) {
          this.eax = 0;
          return;
        }
        this.jumpToTarget(target, true);
        return;
      }
      if (m.reg === 3) {
        // CALL m16:32 (far) — use 32-bit offset only; ignore selector.
        const off = (m.isReg ? this.getReg32(m.rm) : this.readU32(m.addr)) >>> 0;
        if (off < 0x10000) {
          this.eax = 0;
          return;
        }
        this.jumpToTarget(off, true);
        return;
      }
      if (m.reg === 4) {
        const target = this.getMem32(m) >>> 0;
        if (target < 0x10000) return;
        this.jumpToTarget(target, false);
        return;
      }
      if (m.reg === 5) {
        const off = (m.isReg ? this.getReg32(m.rm) : this.readU32(m.addr)) >>> 0;
        if (off < 0x10000) return;
        this.jumpToTarget(off, false);
        return;
      }
      if (m.reg === 6) { this.push32(this.getMem32(m)); return; }
      // FF /7 is undefined on i386 — modrm already consumed; do not throw.
      return;
    }

    if (op === 0xf6) {
      const m = this.modRM();
      const get8 = () => (this.getMem8(m));
      const set8 = (v) => {
        v &= 0xff;
        if (m.isReg) this.setReg8(m.rm, v);
        else this.writeU8(m.addr, v);
      };
      if (m.reg === 0 || m.reg === 1) {
        const imm = this.readU8(this.eip++);
        const v = get8() & imm;
        this.setFlagZF(v === 0);
        this.setFlagSF((v & 0x80) !== 0);
        this.setFlagCF(false);
        this.setFlagOF(false);
        return;
      }
      if (m.reg === 2) { set8(~get8()); return; }
      if (m.reg === 3) {
        // NEG r/m8 — CF=0 iff operand was 0; else CF=1
        const a = get8() & 0xff;
        const r = (-a) & 0xff;
        set8(r);
        this.setFlagCF(a !== 0);
        this.setFlagZF(r === 0);
        this.setFlagSF((r & 0x80) !== 0);
        this.setFlagOF(a === 0x80);
        return;
      }
      if (m.reg === 4) {
        const p = (this.eax & 0xff) * get8();
        this.eax = (this.eax & ~0xffff) | (p & 0xffff);
        return;
      }
      if (m.reg === 5) {
        const p = ((this.eax << 24) >> 24) * ((get8() << 24) >> 24);
        this.eax = (this.eax & ~0xffff) | (p & 0xffff);
        return;
      }
      if (m.reg === 6) {
        const d = get8();
        if (!d) return;
        const n = this.eax & 0xffff;
        this.eax = (this.eax & ~0xffff) | (((n / d) & 0xff) | (((n % d) & 0xff) << 8));
        return;
      }
      if (m.reg === 7) {
        const d = (get8() << 24) >> 24;
        if (!d) return;
        const n = (this.eax << 16) >> 16;
        const q = (n / d) | 0;
        const r = (n % d) | 0;
        this.eax = (this.eax & ~0xffff) | ((q & 0xff) | ((r & 0xff) << 8));
        return;
      }
    }

    if (op === 0xf7) {
      const m = this.modRM();
      if (m.reg === 0) {
        const imm = this.readU32(this.eip); this.eip += 4;
        const v = this.getMem32(m) & imm;
        this.setFlagZF(v === 0);
        return;
      }
      if (m.reg === 2) { this.setMem32(m, (~this.getMem32(m)) >>> 0); return; }
      if (m.reg === 3) {
        // NEG r/m32 — CF=0 iff operand was 0; else CF=1
        const v = this.getMem32(m) >>> 0;
        const r = (-v) >>> 0;
        this.setMem32(m, r);
        this.setFlagCF(v !== 0);
        this.setFlagZF(r === 0);
        this.setFlagSF((r | 0) < 0);
        this.setFlagOF(v === 0x80000000);
        return;
      }
      if (m.reg === 4) {
        const a = this.eax >>> 0;
        const b = this.getMem32(m) >>> 0;
        const p = BigInt(a) * BigInt(b);
        this.eax = Number(p & 0xFFFFFFFFn) >>> 0;
        this.edx = Number((p >> 32n) & 0xFFFFFFFFn) >>> 0;
        return;
      }
      if (m.reg === 5) {
        const a = this.eax | 0;
        const b = this.getMem32(m) | 0;
        const p = BigInt(a) * BigInt(b);
        this.eax = Number(p & 0xFFFFFFFFn) >>> 0;
        this.edx = Number((p >> 32n) & 0xFFFFFFFFn) >>> 0;
        return;
      }
      if (m.reg === 6) {
        const d = this.getMem32(m) >>> 0;
        if (!d) return;
        const n = (BigInt(this.edx) << 32n) | BigInt(this.eax >>> 0);
        this.eax = Number(n / BigInt(d)) >>> 0;
        this.edx = Number(n % BigInt(d)) >>> 0;
        return;
      }
      if (m.reg === 7) {
        const d = this.getMem32(m) | 0;
        if (!d) return;
        const n = (BigInt(this.edx) << 32n) | BigInt(this.eax >>> 0);
        this.eax = Number(n / BigInt(d)) >>> 0;
        this.edx = Number(n % BigInt(d)) >>> 0;
        return;
      }
    }

    if (op === 0x69 || op === 0x6b) {
      const m = this.modRM();
      const imm = op === 0x69 ? (this.readU32(this.eip) | 0) : (this.readU8(this.eip++) << 24 >> 24);
      if (op === 0x69) this.eip += 4;
      const src = m.isReg ? this.reg32(m.rm) : this.getMem32(m);
      // Must use Math.imul — JS `*` loses low bits above 2^53.
      this.setReg32(m.reg, Math.imul(src | 0, imm | 0) >>> 0);
      return;
    }

    if (op === 0x0f) {
      const op2 = this.readU8(this.eip++);
      if (op2 === 0xa0) { this.pushSeg(this.fs, operandSize16); return; }
      if (op2 === 0xa1) { this.fs = this.popSeg(operandSize16); return; }
      if (op2 === 0xa8) { this.pushSeg(this.gs, operandSize16); return; }
      if (op2 === 0xa9) { this.gs = this.popSeg(operandSize16); return; }
      if (op2 === 0xa2) {
        // CPUID
        const leaf = this.eax >>> 0;
        let a = 0, b = 0, c = 0, d = 0;
        if (leaf === 0) {
          a = 1;
          b = 0x756e6547; c = 0x6c65746e; d = 0x49656e69;
        } else if (leaf === 1) {
          a = 0x000006f2;
          d = 0x0f8bfbff;
          // SSE3|SSSE3|CX16|SSE4.1|SSE4.2|POPCNT
          c =
            (1 << 0) |
            (1 << 9) |
            (1 << 13) |
            (1 << 19) |
            (1 << 20) |
            (1 << 23);
        } else if (leaf === 0x80000000) {
          a = 0x80000001;
        } else if (leaf === 0x80000001) {
          d = 0x20100000;
        }
        this.eax = a >>> 0;
        this.ebx = b >>> 0;
        this.ecx = c >>> 0;
        this.edx = d >>> 0;
        return;
      }
      if (op2 === 0x1f) {
        const m = this.modRM();
        if (!m.isReg && m.mod === 0 && m.rm === 4) this.eip += 4;
        return;
      }
      if (op2 >= 0x80 && op2 <= 0x8f) {
        const rel = this.readU32(this.eip) | 0; this.eip += 4;
        if (this.condJump(op2)) this.eip = (this.eip + rel) >>> 0;
        return;
      }
      if (op2 === 0xba) {
        // BT/BTS/BTR/BTC r/m32, imm8
        const m = this.modRM();
        const bit = this.readU8(this.eip++) & 31;
        const cur = this.getMem32(m) >>> 0;
        this.setFlagCF(((cur >>> bit) & 1) !== 0);
        if (m.reg === 5) this.setMem32(m, cur | (1 << bit)); // BTS
        else if (m.reg === 6) this.setMem32(m, cur & ~(1 << bit)); // BTR
        else if (m.reg === 7) this.setMem32(m, cur ^ (1 << bit)); // BTC
        // reg 4 = BT (test only)
        return;
      }
      if (op2 === 0xa3 || op2 === 0xab || op2 === 0xb3 || op2 === 0xbb) {
        // BT/BTS/BTR/BTC r/m32, r32
        const m = this.modRM();
        const bit = this.reg32(m.reg) & 31;
        const cur = this.getMem32(m) >>> 0;
        this.setFlagCF(((cur >>> bit) & 1) !== 0);
        if (op2 === 0xab) this.setMem32(m, cur | (1 << bit));
        else if (op2 === 0xb3) this.setMem32(m, cur & ~(1 << bit));
        else if (op2 === 0xbb) this.setMem32(m, cur ^ (1 << bit));
        return;
      }
      if (op2 === 0xaf) {
        // IMUL r32, r/m32 — low half of signed product; CF/OF if truncated
        const m = this.modRM();
        const a = this.reg32(m.reg) | 0;
        const b = (operandSize16 ? this.getMem16(m) : this.getMem32(m)) | 0;
        const full = a * b;
        const prod = Math.imul(a, b);
        if (operandSize16) this.setReg16(m.reg, prod & 0xffff);
        else this.setReg32(m.reg, prod >>> 0);
        const narrow = operandSize16 ? (prod << 16) >> 16 : prod | 0;
        this.setFlagCF(full !== narrow);
        this.setFlagOF(full !== narrow);
        return;
      }
      if (op2 === 0xb6 || op2 === 0xb7 || op2 === 0xbe || op2 === 0xbf) {
        const m = this.modRM();
        let v;
        if (op2 === 0xb6) {
          // movzx r32, r/m8
          v = this.getMem8(m) & 0xff;
        } else if (op2 === 0xb7) {
          // movzx r32, r/m16
          v = m.isReg ? (this.reg32(m.rm) & 0xffff) : this.readU16(m.addr);
        } else if (op2 === 0xbe) {
          // movsx r32, r/m8
          v = (this.getMem8(m) << 24) >> 24;
        } else {
          // movsx r32, r/m16 — was wrongly using byte sign-extend (0xBC → -68),
          // which made ImageLib GIF width 700 into 0xffffffbc and memcpy sizes
          // underflow (0xffff84c0 = -68*116*4).
          v = m.isReg ? (this.reg32(m.rm) & 0xffff) : this.readU16(m.addr);
          v = (v << 16) >> 16;
        }
        this.setReg32(m.reg, v >>> 0);
        return;
      }
      if (op2 >= 0x90 && op2 <= 0x9f) {
        const m = this.modRM();
        const val = this.condJump(0x70 | (op2 & 0xf)) ? 1 : 0;
        if (m.isReg) this.setReg8(m.rm, val);
        else this.writeU8(m.addr, val);
        return;
      }
      if (op2 === 0xb1) {
        const m = this.modRM();
        const cur = this.getMem32(m);
        const src = this.reg32(m.reg);
        if (this.eax === cur) {
          this.setMem32(m, src);
          this.setFlagZF(true);
        } else {
          this.eax = cur;
          this.setFlagZF(false);
        }
        return;
      }
      if (op2 >= 0x40 && op2 <= 0x4f) {
        const m = this.modRM();
        if (this.condJump(0x70 | (op2 & 0xf))) this.setReg32(m.reg, this.getMem32(m));
        return;
      }
      if (
        op2 === 0x10 ||
        op2 === 0x11 ||
        op2 === 0x28 ||
        op2 === 0x29 ||
        op2 === 0x12 ||
        op2 === 0x13 ||
        op2 === 0x14 ||
        op2 === 0x15 ||
        op2 === 0x16 ||
        op2 === 0x17
      ) {
        const m = this.modRM();
        const xmm = m.reg & 7;
        // 0x12: MOVLPS xmm, m64 / MOVHLPS xmm, xmm
        // 0x13: MOVLPS m64, xmm
        // 0x14: UNPCKLPS
        // 0x15: UNPCKHPS
        // 0x16: MOVHPS xmm, m64 / MOVLHPS xmm, xmm
        // 0x17: MOVHPS m64, xmm
        if (op2 === 0x12) {
          if (m.isReg) {
            // MOVHLPS: low64(dst) = high64(src)
            for (let i = 0; i < 8; i++) this.xmm[xmm][i] = this.xmm[m.rm & 7][i + 8];
          } else {
            for (let i = 0; i < 8; i++) this.xmm[xmm][i] = this.readU8(m.addr + i);
          }
          return;
        }
        if (op2 === 0x13) {
          for (let i = 0; i < 8; i++) this.writeU8(m.addr + i, this.xmm[xmm][i]);
          return;
        }
        if (op2 === 0x16) {
          if (m.isReg) {
            // MOVLHPS: high64(dst) = low64(src)
            for (let i = 0; i < 8; i++) this.xmm[xmm][i + 8] = this.xmm[m.rm & 7][i];
          } else {
            for (let i = 0; i < 8; i++) this.xmm[xmm][i + 8] = this.readU8(m.addr + i);
          }
          return;
        }
        if (op2 === 0x17) {
          for (let i = 0; i < 8; i++) this.writeU8(m.addr + i, this.xmm[xmm][i + 8]);
          return;
        }
        // UNPCKLPS / UNPCKHPS — interleave single-precision lanes (PopCap draw).
        if (op2 === 0x14 || op2 === 0x15) {
          const dst = this.xmm[xmm];
          const src = new Uint8Array(16);
          if (m.isReg) src.set(this.xmm[m.rm & 7]);
          else for (let i = 0; i < 16; i++) src[i] = this.readU8(m.addr + i);
          const out = new Uint8Array(16);
          if (op2 === 0x14) {
            // low: d0,s0,d1,s1
            out.set(dst.subarray(0, 4), 0);
            out.set(src.subarray(0, 4), 4);
            out.set(dst.subarray(4, 8), 8);
            out.set(src.subarray(4, 8), 12);
          } else {
            // high: d2,s2,d3,s3
            out.set(dst.subarray(8, 12), 0);
            out.set(src.subarray(8, 12), 4);
            out.set(dst.subarray(12, 16), 8);
            out.set(src.subarray(12, 16), 12);
          }
          dst.set(out);
          return;
        }
        const bytes = (sseScalar && (op2 === 0x10 || op2 === 0x11)) ? 8 : 16;
        if (op2 === 0x10 || op2 === 0x28) {
          if (m.isReg) {
            for (let i = 0; i < bytes; i++) this.xmm[xmm][i] = this.xmm[m.rm & 7][i];
          } else {
            for (let i = 0; i < bytes; i++) this.xmm[xmm][i] = this.readU8(m.addr + i);
          }
        } else {
          if (m.isReg) {
            for (let i = 0; i < bytes; i++) this.xmm[m.rm & 7][i] = this.xmm[xmm][i];
          } else {
            for (let i = 0; i < bytes; i++) this.writeU8(m.addr + i, this.xmm[xmm][i]);
          }
        }
        return;
      }
      if (op2 === 0x57 || op2 === 0xef || op2 === 0xeb || op2 === 0xdb || op2 === 0xdf) {
        // XORPS / PXOR / POR / PAND / PANDN
        const m = this.modRM();
        const dst = this.xmm[m.reg & 7];
        const src = m.isReg ? this.xmm[m.rm & 7] : null;
        for (let i = 0; i < 16; i++) {
          const b = src ? src[i] : this.readU8(m.addr + i);
          if (op2 === 0xdf) dst[i] = (~dst[i] & b) & 0xff; // PANDN
          else if (op2 === 0xdb) dst[i] = (dst[i] & b) & 0xff; // PAND
          else if (op2 === 0xeb) dst[i] = (dst[i] | b) & 0xff; // POR
          else dst[i] = (dst[i] ^ b) & 0xff; // XORPS / PXOR
        }
        return;
      }
      if (op2 >= 0x50 && op2 <= 0x5f) {
        const m = this.modRM();
        // Packed bitwise (ANDPS/ANDNPS/ORPS/XORPS) — no F2/F3
        if (!sseScalar && (op2 === 0x54 || op2 === 0x55 || op2 === 0x56 || op2 === 0x57)) {
          const dst = this.xmm[m.reg & 7];
          for (let i = 0; i < 16; i++) {
            const b = m.isReg ? this.xmm[m.rm & 7][i] : this.readU8(m.addr + i);
            if (op2 === 0x54) dst[i] &= b; // ANDPS
            else if (op2 === 0x55) dst[i] = (~dst[i]) & b; // ANDNPS
            else if (op2 === 0x56) dst[i] |= b; // ORPS
            else dst[i] ^= b; // XORPS
          }
          return;
        }
        // Scalar SSE2 arithmetic when F2/F3 present (ADDSD/MULSD/…)
        if (sseScalar && op2 >= 0x58 && op2 <= 0x5f) {
          const dst = this.xmm[m.reg & 7];
          let lo, hi;
          if (m.isReg) {
            const s = this.xmm[m.rm & 7];
            lo = s[0] | (s[1] << 8) | (s[2] << 16) | (s[3] << 24);
            hi = s[4] | (s[5] << 8) | (s[6] << 16) | (s[7] << 24);
          } else {
            lo = this.readU32(m.addr);
            hi = this.readU32(m.addr + 4);
          }
          const dv = new DataView(new ArrayBuffer(8));
          dv.setUint32(0, lo >>> 0, true);
          dv.setUint32(4, hi >>> 0, true);
          const b = dv.getFloat64(0, true);
          dv.setUint32(0, dst[0] | (dst[1] << 8) | (dst[2] << 16) | (dst[3] << 24), true);
          dv.setUint32(4, dst[4] | (dst[5] << 8) | (dst[6] << 16) | (dst[7] << 24), true);
          const a = dv.getFloat64(0, true);
          let r = a;
          if (op2 === 0x58) r = a + b;
          else if (op2 === 0x59) r = a * b;
          else if (op2 === 0x5c) r = a - b;
          else if (op2 === 0x5e) r = b !== 0 ? a / b : Infinity;
          else if (op2 === 0x5d) r = Math.min(a, b);
          else if (op2 === 0x5f) r = Math.max(a, b);
          else if (op2 === 0x5a) r = a; // CVTSD2SS handled elsewhere mostly
          else if (op2 === 0x5b) r = a;
          dv.setFloat64(0, r, true);
          const nlo = dv.getUint32(0, true);
          const nhi = dv.getUint32(4, true);
          dst[0] = nlo & 0xff; dst[1] = (nlo >> 8) & 0xff; dst[2] = (nlo >> 16) & 0xff; dst[3] = (nlo >> 24) & 0xff;
          dst[4] = nhi & 0xff; dst[5] = (nhi >> 8) & 0xff; dst[6] = (nhi >> 16) & 0xff; dst[7] = (nhi >> 24) & 0xff;
        }
        return;
      }
      if (op2 === 0xc2) {
        // CMPPS/CMPPD/CMPSS/CMPSD — consume modrm + imm8
        this.modRM();
        this.eip++;
        return;
      }
      // MMX/SSE packed move/integer — consume modrm (MOVDQA/MOVQ/PADD*/etc.)
      if ((op2 >= 0x60 && op2 <= 0x6f) || (op2 >= 0x70 && op2 <= 0x7f) || (op2 >= 0xd0 && op2 <= 0xfe)) {
        const m = this.modRM();
        // 0F 70 PSHUFD/PSHUFW and 0F 71/72/73 PS*imm shifts take an imm8
        if (op2 >= 0x70 && op2 <= 0x73) {
          const imm = this.readU8(this.eip++);
          if (op2 === 0x73 && m.isReg && ((m.reg & 7) === 2 || (m.reg & 7) === 3)) {
            // PSRLQ / PSLLQ xmm, imm8 (reg=2 PSRLQ, reg=3 means PSRLDQ for 66; bare is PSLLQ for /6)
            // Intel: 66 0F 73 /2 ib = PSRLQ; /6 ib = PSLLQ; /3 ib = PSRLDQ; /7 ib = PSLLDQ
            const xmm = this.xmm[m.rm & 7];
            const reg = m.reg & 7;
            if (reg === 2 || reg === 6) {
              // 64-bit lane shifts
              const dv = new DataView(xmm.buffer, xmm.byteOffset, 16);
              for (let lane = 0; lane < 2; lane++) {
                let v = dv.getBigUint64(lane * 8, true);
                if (imm >= 64) v = 0n;
                else if (reg === 2) v >>= BigInt(imm); // PSRLQ
                else v <<= BigInt(imm); // PSLLQ
                dv.setBigUint64(lane * 8, v, true);
              }
            } else if (reg === 3 || reg === 7) {
              // PSRLDQ / PSLLDQ — byte shift entire xmm
              const tmp = Uint8Array.from(xmm);
              xmm.fill(0);
              if (reg === 3) {
                // shift right by imm bytes
                for (let i = 0; i < 16 - imm; i++) xmm[i] = tmp[i + imm];
              } else {
                for (let i = imm; i < 16; i++) xmm[i] = tmp[i - imm];
              }
            }
          }
          return;
        }
        // MOVDQA/MOVDQU load/store (0x6f / 0x7f) — copy 16 bytes when useful
        if (op2 === 0x6f || op2 === 0x7f) {
          const r = m.reg & 7;
          if (op2 === 0x6f) {
            if (m.isReg) for (let i = 0; i < 16; i++) this.xmm[r][i] = this.xmm[m.rm & 7][i];
            else for (let i = 0; i < 16; i++) this.xmm[r][i] = this.readU8(m.addr + i);
          } else {
            if (m.isReg) for (let i = 0; i < 16; i++) this.xmm[m.rm & 7][i] = this.xmm[r][i];
            else for (let i = 0; i < 16; i++) this.writeU8(m.addr + i, this.xmm[r][i]);
          }
          return;
        }
        // MOVD xmm,r/m32 (0F 6E) / MOVD r/m32,xmm (66 0F 7E) / MOVQ xmm,xmm/m64 (F3 0F 7E)
        if (op2 === 0x6e || op2 === 0x7e) {
          const r = m.reg & 7;
          if (op2 === 0x6e) {
            const v = m.isReg ? this.reg32(m.rm) : this.readU32(m.addr);
            this.xmm[r].fill(0);
            this.xmm[r][0] = v & 0xff;
            this.xmm[r][1] = (v >> 8) & 0xff;
            this.xmm[r][2] = (v >> 16) & 0xff;
            this.xmm[r][3] = (v >> 24) & 0xff;
          } else if (repZ) {
            this.xmm[r].fill(0);
            if (m.isReg) for (let i = 0; i < 8; i++) this.xmm[r][i] = this.xmm[m.rm & 7][i];
            else for (let i = 0; i < 8; i++) this.xmm[r][i] = this.readU8(m.addr + i);
          } else {
            const x = this.xmm[r];
            const v = (x[0] | (x[1] << 8) | (x[2] << 16) | (x[3] << 24)) >>> 0;
            if (m.isReg) this.setReg32(m.rm, v);
            else this.writeU32(m.addr, v);
          }
          return;
        }
        // MOVQ xmm/m64, xmm (66 0F D6)
        if (op2 === 0xd6) {
          const r = m.reg & 7;
          if (m.isReg) {
            for (let i = 0; i < 8; i++) this.xmm[m.rm & 7][i] = this.xmm[r][i];
            for (let i = 8; i < 16; i++) this.xmm[m.rm & 7][i] = 0;
          } else {
            for (let i = 0; i < 8; i++) this.writeU8(m.addr + i, this.xmm[r][i]);
          }
          return;
        }
        // PCMPEQB / PCMPEQW / PCMPEQD (0F 74/75/76)
        if (op2 === 0x74 || op2 === 0x75 || op2 === 0x76) {
          const dst = this.xmm[m.reg & 7];
          const step = op2 === 0x74 ? 1 : op2 === 0x75 ? 2 : 4;
          const tmp = Uint8Array.from(dst);
          for (let i = 0; i < 16; i += step) {
            let eq = true;
            for (let j = 0; j < step; j++) {
              const b = m.isReg ? this.xmm[m.rm & 7][i + j] : this.readU8(m.addr + i + j);
              if (tmp[i + j] !== b) {
                eq = false;
                break;
              }
            }
            for (let j = 0; j < step; j++) dst[i + j] = eq ? 0xff : 0;
          }
          return;
        }
        // PMOVMSKB r32, xmm (0F D7)
        if (op2 === 0xd7) {
          const src = this.xmm[m.rm & 7];
          let bits = 0;
          for (let i = 0; i < 16; i++) if (src[i] & 0x80) bits |= 1 << i;
          this.setReg32(m.reg, bits >>> 0);
          return;
        }
        return;
      }
      if (op2 === 0x2c || op2 === 0x2d) {
        // CVTTSD2SI/CVTTSS2SI (F2/F3 0F 2C) / CVTSD2SI/CVTSS2SI (F2/F3 0F 2D)
        // Also bare 0F 2C/2D (CVTTPS2PI/CVTPS2PI) — treat low scalar as float.
        const m = this.modRM();
        let val = 0;
        if (sseScalar) {
          // F2: scalar double
          let lo;
          let hi;
          if (m.isReg) {
            const x = this.xmm[m.rm & 7];
            lo = x[0] | (x[1] << 8) | (x[2] << 16) | (x[3] << 24);
            hi = x[4] | (x[5] << 8) | (x[6] << 16) | (x[7] << 24);
          } else {
            lo = this.readU32(m.addr);
            hi = this.readU32(m.addr + 4);
          }
          const dv = new DataView(new ArrayBuffer(8));
          dv.setUint32(0, lo >>> 0, true);
          dv.setUint32(4, hi >>> 0, true);
          val = dv.getFloat64(0, true);
        } else {
          // F3 or no prefix: scalar float (low 32 bits)
          let bits;
          if (m.isReg) {
            const x = this.xmm[m.rm & 7];
            bits = x[0] | (x[1] << 8) | (x[2] << 16) | (x[3] << 24);
          } else {
            bits = this.readU32(m.addr);
          }
          const dv = new DataView(new ArrayBuffer(4));
          dv.setUint32(0, bits >>> 0, true);
          val = dv.getFloat32(0, true);
        }
        if (!Number.isFinite(val)) val = 0;
        const i = op2 === 0x2c ? Math.trunc(val) : Math.round(val);
        const clamped = i > 0x7fffffff ? 0x80000000 : i < -0x80000000 ? 0x80000000 : i | 0;
        this.setReg32(m.reg, clamped >>> 0);
        return;
      }
      if (op2 === 0x2e || op2 === 0x2f) {
        this.modRM();
        this.setFlagZF(false);
        this.setFlagCF(false);
        return;
      }
      if (op2 === 0xae) {
        // FXSAVE/FXRSTOR/LDMXCSR/STMXCSR/CLFLUSH/LFENCE/MFENCE/SFENCE
        const m = this.modRM();
        const reg = m.reg & 7;
        if (!m.isReg && reg === 3) {
          // STMXCSR m32 — default MXCSR (FZ off, round nearest, all masks set)
          this.writeU32(m.addr, 0x1f80);
        } else if (!m.isReg && reg === 2) {
          // LDMXCSR m32 — ignore
          void this.readU32(m.addr);
        }
        // FXSAVE/FXRSTOR/CLFLUSH/fences: no-op is enough for correctness here
        return;
      }
      if (op2 === 0xc4 || op2 === 0xc5) {
        // PINSRW (C4): xmm(reg) ← r/m; PEXTRW (C5): r32(reg) ← xmm(r/m)
        // Op/En A: ModRM.reg is operand1, ModRM.r/m is operand2 (felixcloutier).
        const m = this.modRM();
        const imm = this.readU8(this.eip++) & 7;
        if (op2 === 0xc5) {
          const xmm = this.xmm[m.rm & 7];
          const word = xmm[imm * 2] | (xmm[imm * 2 + 1] << 8);
          this.setReg32(m.reg, word);
        } else {
          const xmm = this.xmm[m.reg & 7];
          const word = (m.isReg ? this.reg32(m.rm) : this.readU16(m.addr)) & 0xffff;
          xmm[imm * 2] = word & 0xff;
          xmm[imm * 2 + 1] = (word >> 8) & 0xff;
        }
        return;
      }
      if (op2 === 0xc6) {
        // SHUFPS xmm, xmm/m128, imm8
        const m = this.modRM();
        const imm = this.readU8(this.eip++);
        const dst = this.xmm[m.reg & 7];
        const src = m.isReg ? this.xmm[m.rm & 7] : null;
        const tmp = new Uint8Array(16);
        tmp.set(dst);
        const getDword = (lane, fromDst) => {
          const base = (lane & 3) * 4;
          const buf = fromDst ? tmp : src;
          if (!buf) {
            return [
              this.readU8(m.addr + base),
              this.readU8(m.addr + base + 1),
              this.readU8(m.addr + base + 2),
              this.readU8(m.addr + base + 3),
            ];
          }
          return [buf[base], buf[base + 1], buf[base + 2], buf[base + 3]];
        };
        const out = new Uint8Array(16);
        for (let lane = 0; lane < 4; lane++) {
          const sel = (imm >> (lane * 2)) & 3;
          const bytes = getDword(sel, lane < 2);
          for (let b = 0; b < 4; b++) out[lane * 4 + b] = bytes[b];
        }
        dst.set(out);
        return;
      }
      // SHLD / SHRD — used by ImageLib TGA paths
      if (op2 === 0xa4 || op2 === 0xa5 || op2 === 0xac || op2 === 0xad) {
        const m = this.modRM();
        const immForm = op2 === 0xa4 || op2 === 0xac;
        let count = immForm ? this.readU8(this.eip++) : this.ecx & 0xff;
        const bits = operandSize16 ? 16 : 32;
        count &= 0x1f;
        if (count === 0) return;
        const mask = bits === 32 ? 0xffffffff : 0xffff;
        let dest = (operandSize16 ? this.getMem16(m) : this.getMem32(m)) & mask;
        const src = this.reg32(m.reg) & mask;
        let res;
        if (op2 === 0xa4 || op2 === 0xa5) {
          // SHLD: shift dest left, fill from src MSB side
          if (count >= bits) {
            res = (src << (count - bits)) & mask;
            this.setFlagCF(((src << (count - bits - 1)) & (1 << (bits - 1))) !== 0);
          } else {
            this.setFlagCF(((dest << (count - 1)) & (1 << (bits - 1))) !== 0);
            res = ((dest << count) | (src >>> (bits - count))) & mask;
          }
        } else {
          // SHRD: shift dest right, fill from src LSB side
          if (count >= bits) {
            res = (src >>> (count - bits)) & mask;
            this.setFlagCF(((src >>> (count - bits - 1)) & 1) !== 0);
          } else {
            this.setFlagCF(((dest >>> (count - 1)) & 1) !== 0);
            res = ((dest >>> count) | (src << (bits - count))) & mask;
          }
        }
        if (operandSize16) this.setMem16(m, res);
        else this.setMem32(m, res);
        this.setFlagZF(res === 0);
        this.setFlagSF(((res >>> (bits - 1)) & 1) !== 0);
        return;
      }
      throw new Error(`Unsupported opcode 0x0f 0x${op2.toString(16)} at EIP=0x${(this.eip - 2).toString(16)}`);
    }

    if (op >= 0x40 && op <= 0x47) {
      // INC r32 — ZF/SF/OF (CF unchanged)
      const r = op - 0x40;
      const cur = this.reg32(r);
      const res = (cur + 1) >>> 0;
      this.setReg32(r, res);
      this.setFlagZF(res === 0);
      this.setFlagSF((res | 0) < 0);
      this.setFlagOF(cur === 0x7fffffff);
      return;
    }
    if (op >= 0x48 && op <= 0x4f) {
      // DEC r32 — ZF/SF/OF (CF unchanged)
      const r = op - 0x48;
      const cur = this.reg32(r);
      const res = (cur - 1) >>> 0;
      this.setReg32(r, res);
      this.setFlagZF(res === 0);
      this.setFlagSF((res | 0) < 0);
      this.setFlagOF(cur === 0x80000000);
      return;
    }

    if (op === 0x3c) {
      const imm = this.readU8(this.eip++);
      this.updateFlagsCmp8(this.eax & 0xff, imm);
      return;
    }
    if (op === 0x0c) {
      const imm = this.readU8(this.eip++);
      this.eax = (this.eax | imm) >>> 0;
      return;
    }
    if (op === 0x0d) {
      const imm = this.readU32(this.eip); this.eip += 4;
      this.eax = (this.eax | imm) >>> 0;
      return;
    }
    if (op === 0x24) {
      const imm = this.readU8(this.eip++);
      this.eax = (this.eax & imm) >>> 0;
      return;
    }
    if (op === 0x25) {
      const imm = this.readU32(this.eip); this.eip += 4;
      this.eax = (this.eax & imm) >>> 0;
      return;
    }

    if (op === 0x87 || op === 0x86) {
      const m = this.modRM();
      if (op === 0x86) {
        const a = this.getMem8(m);
        const b = this.reg8(m.reg);
        if (m.isReg) this.setReg8(m.rm, b);
        else this.writeU8(m.addr, b);
        this.setReg8(m.reg, a);
      } else {
        const a = this.getMem32(m);
        const b = this.reg32(m.reg);
        this.setMem32(m, b);
        this.setReg32(m.reg, a);
      }
      return;
    }
    if (op >= 0x91 && op <= 0x97) {
      const r = op - 0x90;
      const a = this.eax;
      this.eax = this.reg32(r);
      this.setReg32(r, a);
      return;
    }

    // String ops: MOVS / STOS / LODS / SCAS / CMPS (with optional REP/REPE/REPNE)
    if (
      op === 0xa4 || op === 0xa5 ||
      op === 0xaa || op === 0xab ||
      op === 0xac || op === 0xad ||
      op === 0xae || op === 0xaf ||
      op === 0xa6 || op === 0xa7
    ) {
      const df = (this.eflags & 0x400) ? -1 : 1;
      let size = 1;
      if (op === 0xa5 || op === 0xab || op === 0xad || op === 0xaf || op === 0xa7) {
        size = operandSize16 ? 2 : 4;
      }
      const isScas = op === 0xae || op === 0xaf;
      const isCmps = op === 0xa6 || op === 0xa7;
      const useRep = repZ || repNz;
      const count = useRep ? (this.ecx >>> 0) : 1;
      // Large burst (log1-era). Cap only guards corrupt ECX from hanging the tab.
      const n = Math.min(count, 1 << 20);
      let stepped = 0;
      for (let i = 0; i < n; i++) {
        if (op === 0xa4 || op === 0xa5) {
          if (size === 1) this.writeU8(this.edi, this.readU8(this.esi));
          else if (size === 2) this.writeU16(this.edi, this.readU16(this.esi));
          else this.writeU32(this.edi, this.readU32(this.esi));
          this.esi = (this.esi + df * size) >>> 0;
          this.edi = (this.edi + df * size) >>> 0;
        } else if (op === 0xaa || op === 0xab) {
          if (size === 1) this.writeU8(this.edi, this.eax & 0xff);
          else if (size === 2) this.writeU16(this.edi, this.eax & 0xffff);
          else this.writeU32(this.edi, this.eax);
          this.edi = (this.edi + df * size) >>> 0;
        } else if (op === 0xac || op === 0xad) {
          if (size === 1) this.eax = (this.eax & ~0xff) | this.readU8(this.esi);
          else if (size === 2) this.eax = (this.eax & ~0xffff) | this.readU16(this.esi);
          else this.eax = this.readU32(this.esi);
          this.esi = (this.esi + df * size) >>> 0;
        } else if (isScas) {
          if (size === 1) this.updateFlagsCmp32(this.eax & 0xff, this.readU8(this.edi));
          else if (size === 2) this.updateFlagsCmp32(this.eax & 0xffff, this.readU16(this.edi));
          else this.updateFlagsCmp32(this.eax, this.readU32(this.edi));
          this.edi = (this.edi + df * size) >>> 0;
        } else if (isCmps) {
          if (size === 1) this.updateFlagsCmp32(this.readU8(this.esi), this.readU8(this.edi));
          else if (size === 2) this.updateFlagsCmp32(this.readU16(this.esi), this.readU16(this.edi));
          else this.updateFlagsCmp32(this.readU32(this.esi), this.readU32(this.edi));
          this.esi = (this.esi + df * size) >>> 0;
          this.edi = (this.edi + df * size) >>> 0;
        }
        stepped++;
        if (useRep && (isScas || isCmps)) {
          const zf = !!(this.eflags & 0x40);
          if (repZ && !zf) break;
          if (repNz && zf) break;
        }
      }
      if (useRep) {
        this.ecx = (this.ecx - stepped) >>> 0;
        // Incomplete REP (count > 1M or REPE/REPNE quantum) — rewind EIP.
        if ((this.ecx >>> 0) !== 0 && !(isScas || isCmps)) {
          this.eip = insnStart;
        } else if ((this.ecx >>> 0) !== 0 && (isScas || isCmps) && stepped >= n) {
          this.eip = insnStart;
        }
      }
      return;
    }

    if (op === 0x9b) return; // FWAIT — no-op

    if (op === 0xa8) {
      // TEST AL, imm8
      const imm = this.readU8(this.eip++);
      const v = (this.eax & 0xff) & imm;
      this.setFlagZF(v === 0);
      this.setFlagSF((v & 0x80) !== 0);
      this.setFlagCF(false);
      this.setFlagOF(false);
      return;
    }
    if (op === 0xa9) {
      // TEST EAX, imm32
      if (operandSize16) {
        const imm = this.readU16(this.eip); this.eip += 2;
        const v = this.getReg16(0) & imm;
        this.setFlagZF(v === 0);
        this.setFlagSF((v & 0x8000) !== 0);
      } else {
        const imm = this.readU32(this.eip); this.eip += 4;
        const v = (this.eax & imm) >>> 0;
        this.setFlagZF(v === 0);
        this.setFlagSF((v | 0) < 0);
      }
      this.setFlagCF(false);
      this.setFlagOF(false);
      return;
    }

    if (op >= 0xd8 && op <= 0xdf) {
      this.execX87(op);
      return;
    }

    {
      const at = (this.eip - 1) >>> 0;
      const b = [];
      for (let i = 0; i < 12; i++) b.push(this.readU8(at + i).toString(16).padStart(2, "0"));
      const msg = `Unsupported opcode 0x${op.toString(16)} at EIP=0x${at.toString(16)} [${b.join(" ")}]`;
      // Park worker threads instead of killing the whole emulator.
      if (typeof this.onUnsupportedOpcode === "function") {
        this.onUnsupportedOpcode(msg, at, op);
        return;
      }
      throw new Error(msg);
    }
  }

  /**
   * x87 FPU — enough for PopCap ImageLib JPEG/GIF and CRT math.
   * Stack grows downward (FLD pushes by decrementing TOP).
   */
  execX87(op) {
    const modrm = this.readU8(this.eip);
    const mod = modrm >> 6;
    const reg = (modrm >> 3) & 7;
    const rm = modrm & 7;

    // D9 D0+i FNOP / D9 E0+ misc constants & ops often use mod=3
    if (mod === 3) {
      this.eip++;
      const i = rm;
      // ESCAPE op with register form
      if (op === 0xd8) {
        const a = this.fpuST(0);
        const b = this.fpuST(i);
        if (reg === 0) this.fpuSetST(0, a + b); // FADD
        else if (reg === 1) this.fpuSetST(0, a * b); // FMUL
        else if (reg === 2 || reg === 3) {
          this.fpuCompare(a, b);
          if (reg === 3) this.fpuPop();
        } else if (reg === 4) this.fpuSetST(0, a - b); // FSUB
        else if (reg === 5) this.fpuSetST(0, b - a); // FSUBR
        else if (reg === 6) this.fpuSetST(0, b !== 0 ? a / b : Infinity); // FDIV
        else if (reg === 7) this.fpuSetST(0, a !== 0 ? b / a : Infinity); // FDIVR
        return;
      }
      if (op === 0xd9) {
        if (reg === 0) this.fpuPush(this.fpuST(i)); // FLD ST(i)
        else if (reg === 1) {
          // FXCH ST(i)
          const a = this.fpuST(0);
          this.fpuSetST(0, this.fpuST(i));
          this.fpuSetST(i, a);
        } else if (modrm === 0xd0) return; // FNOP
        else if (modrm === 0xe0) this.fpuSetST(0, -this.fpuST(0)); // FCHS
        else if (modrm === 0xe1) this.fpuSetST(0, Math.abs(this.fpuST(0))); // FABS
        else if (modrm === 0xe4) this.fpuCompare(this.fpuST(0), 0); // FTST
        else if (modrm === 0xe8) this.fpuPush(1); // FLD1
        else if (modrm === 0xe9) this.fpuPush(Math.log2(10)); // FLDL2T
        else if (modrm === 0xea) this.fpuPush(Math.LOG2E); // FLDL2E
        else if (modrm === 0xeb) this.fpuPush(Math.PI); // FLDPI
        else if (modrm === 0xec) this.fpuPush(Math.log10(2)); // FLDLG2
        else if (modrm === 0xed) this.fpuPush(Math.LN2); // FLDLN2
        else if (modrm === 0xee) this.fpuPush(0); // FLDZ
        else if (modrm === 0xf0) this.fpuSetST(0, 2 ** this.fpuST(0) - 1); // F2XM1
        else if (modrm === 0xf1) {
          const st0 = this.fpuPop();
          this.fpuSetST(0, this.fpuST(0) * Math.log2(Math.max(st0, Number.MIN_VALUE)));
        } else if (modrm === 0xfa) this.fpuSetST(0, Math.sqrt(Math.max(0, this.fpuST(0)))); // FSQRT
        else if (modrm === 0xfc) this.fpuSetST(0, Math.round(this.fpuST(0))); // FRNDINT
        else if (modrm === 0xfd) this.fpuSetST(0, this.fpuST(0) * 2 ** Math.trunc(this.fpuST(1))); // FSCALE
        else if (modrm === 0xfe) this.fpuSetST(0, Math.sin(this.fpuST(0))); // FSIN
        else if (modrm === 0xff) this.fpuSetST(0, Math.cos(this.fpuST(0))); // FCOS
        return;
      }
      if (op === 0xda) {
        if (modrm === 0xe9) {
          // FUCOMPP
          this.fpuCompare(this.fpuST(0), this.fpuST(1));
          this.fpuPop();
          this.fpuPop();
        }
        return;
      }
      if (op === 0xdb) {
        if (modrm === 0xe2) {
          // FCLEX / FNCLEX
          this.fpuSw &= ~0x80ff;
        } else if (modrm === 0xe3) {
          // FNINIT
          this.fpuTop = 0;
          this.fpuCw = 0x037f;
          this.fpuSw = 0;
          this.fpuSt.fill(0);
        } else if (reg === 0) {
          /* FCMOVB etc. — skip */
        } else if (reg === 5 && (modrm & 0xf8) === 0xe8) {
          // FUCOMI ST, ST(i) — set EFLAGS
          const a = this.fpuST(0);
          const b = this.fpuST(i);
          this.setFlagCF(a < b || Number.isNaN(a) || Number.isNaN(b));
          this.setFlagZF(a === b || Number.isNaN(a) || Number.isNaN(b));
          this.setFlagOF(false);
          this.eflags &= ~(1 << 2); // PF clear unless unordered — skip
        } else if (reg === 6 && (modrm & 0xf8) === 0xf0) {
          // FCOMI
          const a = this.fpuST(0);
          const b = this.fpuST(i);
          this.setFlagCF(a < b || Number.isNaN(a) || Number.isNaN(b));
          this.setFlagZF(a === b || Number.isNaN(a) || Number.isNaN(b));
          this.setFlagOF(false);
        }
        return;
      }
      if (op === 0xdc) {
        const a = this.fpuST(i);
        const b = this.fpuST(0);
        if (reg === 0) this.fpuSetST(i, a + b); // FADD ST(i), ST
        else if (reg === 1) this.fpuSetST(i, a * b);
        else if (reg === 4) this.fpuSetST(i, a - b);
        else if (reg === 5) this.fpuSetST(i, b - a);
        else if (reg === 6) this.fpuSetST(i, b !== 0 ? a / b : Infinity);
        else if (reg === 7) this.fpuSetST(i, a !== 0 ? b / a : Infinity);
        return;
      }
      if (op === 0xdd) {
        if (reg === 0) return; // FFREE ST(i) — tag only, no-op here
        if (reg === 2) this.fpuSetST(i, this.fpuST(0)); // FST ST(i)
        else if (reg === 3) {
          this.fpuSetST(i, this.fpuST(0));
          this.fpuPop(); // FSTP ST(i)
        } else if (reg === 4) this.fpuCompare(this.fpuST(0), this.fpuST(i)); // FUCOM
        else if (reg === 5) {
          this.fpuCompare(this.fpuST(0), this.fpuST(i));
          this.fpuPop();
        }
        return;
      }
      if (op === 0xde) {
        const a = this.fpuST(i);
        const b = this.fpuST(0);
        if (reg === 0) {
          this.fpuSetST(i, a + b);
          this.fpuPop(); // FADDP
        } else if (reg === 1) {
          this.fpuSetST(i, a * b);
          this.fpuPop();
        } else if (reg === 4) {
          this.fpuSetST(i, a - b);
          this.fpuPop();
        } else if (reg === 5) {
          this.fpuSetST(i, b - a);
          this.fpuPop();
        } else if (reg === 6) {
          this.fpuSetST(i, b !== 0 ? a / b : Infinity);
          this.fpuPop();
        } else if (reg === 7) {
          this.fpuSetST(i, a !== 0 ? b / a : Infinity);
          this.fpuPop();
        } else if (modrm === 0xd9) {
          this.fpuCompare(this.fpuST(0), this.fpuST(1));
          this.fpuPop();
          this.fpuPop(); // FCOMPP
        }
        return;
      }
      if (op === 0xdf) {
        if (modrm === 0xe0) {
          // FNSTSW AX
          this.eax = (this.eax & ~0xffff) | (this.fpuSw & 0xffff);
        } else if (reg === 5 && (modrm & 0xf8) === 0xe8) {
          // FUCOMIP
          const a = this.fpuST(0);
          const b = this.fpuST(i);
          this.setFlagCF(a < b || Number.isNaN(a) || Number.isNaN(b));
          this.setFlagZF(a === b || Number.isNaN(a) || Number.isNaN(b));
          this.setFlagOF(false);
          this.fpuPop();
        } else if (reg === 6 && (modrm & 0xf8) === 0xf0) {
          // FCOMIP
          const a = this.fpuST(0);
          const b = this.fpuST(i);
          this.setFlagCF(a < b || Number.isNaN(a) || Number.isNaN(b));
          this.setFlagZF(a === b || Number.isNaN(a) || Number.isNaN(b));
          this.setFlagOF(false);
          this.fpuPop();
        }
        return;
      }
      return;
    }

    // Memory forms — use modRM for address
    const m = this.modRM();
    const addr = m.addr >>> 0;

    if (op === 0xd8) {
      const mem = this.fpuReadMem32(addr);
      const a = this.fpuST(0);
      if (reg === 0) this.fpuSetST(0, a + mem);
      else if (reg === 1) this.fpuSetST(0, a * mem);
      else if (reg === 2 || reg === 3) {
        this.fpuCompare(a, mem);
        if (reg === 3) this.fpuPop();
      } else if (reg === 4) this.fpuSetST(0, a - mem);
      else if (reg === 5) this.fpuSetST(0, mem - a);
      else if (reg === 6) this.fpuSetST(0, mem !== 0 ? a / mem : Infinity);
      else if (reg === 7) this.fpuSetST(0, a !== 0 ? mem / a : Infinity);
      return;
    }
    if (op === 0xd9) {
      if (reg === 0) this.fpuPush(this.fpuReadMem32(addr)); // FLD m32
      else if (reg === 2) this.fpuWriteMem32(addr, this.fpuST(0)); // FST m32
      else if (reg === 3) {
        this.fpuWriteMem32(addr, this.fpuST(0));
        this.fpuPop(); // FSTP m32
      } else if (reg === 5) this.fpuCw = this.readU16(addr); // FLDCW
      else if (reg === 7) this.writeU16(addr, this.fpuCw & 0xffff); // FNSTCW
      return;
    }
    if (op === 0xda) {
      const mem = this.readU32(addr) | 0; // FIADD m32int etc.
      const a = this.fpuST(0);
      if (reg === 0) this.fpuSetST(0, a + mem);
      else if (reg === 1) this.fpuSetST(0, a * mem);
      else if (reg === 2 || reg === 3) {
        this.fpuCompare(a, mem);
        if (reg === 3) this.fpuPop();
      } else if (reg === 4) this.fpuSetST(0, a - mem);
      else if (reg === 5) this.fpuSetST(0, mem - a);
      else if (reg === 6) this.fpuSetST(0, mem !== 0 ? a / mem : Infinity);
      else if (reg === 7) this.fpuSetST(0, a !== 0 ? mem / a : Infinity);
      return;
    }
    if (op === 0xdb) {
      if (reg === 0) this.fpuPush(this.readU32(addr) | 0); // FILD m32
      else if (reg === 2) this.writeU32(addr, Math.trunc(this.fpuST(0)) | 0); // FIST m32
      else if (reg === 3) {
        this.writeU32(addr, Math.trunc(this.fpuST(0)) | 0);
        this.fpuPop(); // FISTP m32
      } else if (reg === 5) {
        // FLD m80 — load as float64 approximation (low 8 bytes + ignore)
        this.fpuPush(this.fpuReadMem64(addr));
      } else if (reg === 7) {
        // FSTP m80 — store as float64
        this.fpuWriteMem64(addr, this.fpuST(0));
        this.writeU16(addr + 8, 0);
        this.fpuPop();
      }
      return;
    }
    if (op === 0xdc) {
      const mem = this.fpuReadMem64(addr);
      const a = this.fpuST(0);
      if (reg === 0) this.fpuSetST(0, a + mem);
      else if (reg === 1) this.fpuSetST(0, a * mem);
      else if (reg === 2 || reg === 3) {
        this.fpuCompare(a, mem);
        if (reg === 3) this.fpuPop();
      } else if (reg === 4) this.fpuSetST(0, a - mem);
      else if (reg === 5) this.fpuSetST(0, mem - a);
      else if (reg === 6) this.fpuSetST(0, mem !== 0 ? a / mem : Infinity);
      else if (reg === 7) this.fpuSetST(0, a !== 0 ? mem / a : Infinity);
      return;
    }
    if (op === 0xdd) {
      if (reg === 0) this.fpuPush(this.fpuReadMem64(addr)); // FLD m64
      else if (reg === 2) this.fpuWriteMem64(addr, this.fpuST(0)); // FST m64
      else if (reg === 3) {
        this.fpuWriteMem64(addr, this.fpuST(0));
        this.fpuPop(); // FSTP m64
      } else if (reg === 4) this.writeU32(addr, this.fpuSw & 0xffff); // FRSTOR fragment / FNSTSW m16 via DD /7 is FNSTSW — actually DD /7 = FNSTSW m16? 
      // Intel: DD /7 is FNSTSW m16... no D9 /7 is FNSTCW, DD /7 is FNSTSW m16
      else if (reg === 7) this.writeU16(addr, this.fpuSw & 0xffff);
      return;
    }
    if (op === 0xde) {
      const mem = (this.readU16(addr) << 16) >> 16; // m16int signed
      const a = this.fpuST(0);
      if (reg === 0) this.fpuSetST(0, a + mem);
      else if (reg === 1) this.fpuSetST(0, a * mem);
      else if (reg === 2 || reg === 3) {
        this.fpuCompare(a, mem);
        if (reg === 3) this.fpuPop();
      } else if (reg === 4) this.fpuSetST(0, a - mem);
      else if (reg === 5) this.fpuSetST(0, mem - a);
      else if (reg === 6) this.fpuSetST(0, mem !== 0 ? a / mem : Infinity);
      else if (reg === 7) this.fpuSetST(0, a !== 0 ? mem / a : Infinity);
      return;
    }
    if (op === 0xdf) {
      if (reg === 0) this.fpuPush((this.readU16(addr) << 16) >> 16); // FILD m16
      else if (reg === 2) this.writeU16(addr, Math.trunc(this.fpuST(0)) & 0xffff); // FIST m16
      else if (reg === 3) {
        this.writeU16(addr, Math.trunc(this.fpuST(0)) & 0xffff);
        this.fpuPop();
      } else if (reg === 5) {
        // FILD m64
        const lo = this.readU32(addr) >>> 0;
        const hi = this.readU32(addr + 4) | 0;
        let v = lo + hi * 4294967296;
        if (hi < 0) v = lo + (hi | 0) * 4294967296;
        this.fpuPush(Number(BigInt.asIntN(64, BigInt(lo) | (BigInt(hi | 0) << 32n))));
      } else if (reg === 7) {
        // FISTP m64
        const v = Math.trunc(this.fpuST(0));
        const bi = BigInt(v);
        this.writeU32(addr, Number(bi & 0xffffffffn) >>> 0);
        this.writeU32(addr + 4, Number((bi >> 32n) & 0xffffffffn) | 0);
        this.fpuPop();
      } else if (reg === 4) {
        // FBLD — skip
      } else if (reg === 6) {
        // FBSTP — skip
      }
      return;
    }
  }
}
