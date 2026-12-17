/**
 * x86-64 (long mode) CPU emulator for NXW PE64 console programs.
 * Guest virtual addresses are translated: host = guest - guestBase.
 */
import { X64WasmJIT } from "./x64-wasm-jit.js";

/** Full u64 for HashMap fastmod magic (often > 2^53). */
function toU64Big(v) {
  if (typeof v === "bigint") return BigInt.asUintN(64, v);
  if (v === -1 || v === 0xffffffffffffffff) return 0xffffffffffffffffn;
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return 0n;
    return BigInt.asUintN(64, BigInt(Math.trunc(v)));
  }
  return BigInt.asUintN(64, BigInt(v));
}

function alu64Xor(a, b) { return BigInt.asUintN(64, toU64Big(a) ^ toU64Big(b)); }
function alu64And(a, b) { return BigInt.asUintN(64, toU64Big(a) & toU64Big(b)); }
function alu64Or(a, b) { return BigInt.asUintN(64, toU64Big(a) | toU64Big(b)); }
function alu64Add(a, b) { return BigInt.asUintN(64, toU64Big(a) + toU64Big(b)); }
function alu64Sub(a, b) { return BigInt.asUintN(64, toU64Big(a) - toU64Big(b)); }

/** AES S-box / InvS-box and GF(2^8) helpers for AES-NI opcodes. */
const AES_SBOX = new Uint8Array(256);
const AES_INV_SBOX = new Uint8Array(256);
const AES_GF_MUL = /* @__PURE__ */ (() => {
  const sbox = AES_SBOX;
  const inv = AES_INV_SBOX;
  // Build S-box via GF(2^8) inversion + affine transform.
  const gfMul = (a, b) => {
    let p = 0;
    for (let i = 0; i < 8; i++) {
      if (b & 1) p ^= a;
      const hi = a & 0x80;
      a = (a << 1) & 0xff;
      if (hi) a ^= 0x1b;
      b >>= 1;
    }
    return p;
  };
  const gfInv = (x) => {
    if (!x) return 0;
    let r = x;
    for (let i = 0; i < 6; i++) { r = gfMul(r, r); r = gfMul(r, x); }
    return gfMul(r, r); // x^254
  };
  for (let i = 0; i < 256; i++) {
    const invb = gfInv(i);
    let s = invb;
    s ^= (invb << 1) | (invb >>> 7);
    s ^= (invb << 2) | (invb >>> 6);
    s ^= (invb << 3) | (invb >>> 5);
    s ^= (invb << 4) | (invb >>> 4);
    s = (s ^ 0x63) & 0xff;
    sbox[i] = s;
    inv[s] = i;
  }
  inv[sbox[0]] = 0;
  const mul = Array.from({ length: 16 }, () => new Uint8Array(256));
  for (const a of [0x2, 0x3, 0x9, 0xb, 0xd, 0xe]) {
    for (let b = 0; b < 256; b++) mul[a][b] = gfMul(a, b);
  }
  return mul;
})();

function aesSubBytes(state, inverse) {
  const box = inverse ? AES_INV_SBOX : AES_SBOX;
  for (let i = 0; i < 16; i++) state[i] = box[state[i]];
}

function aesShiftRows(state, inverse) {
  const t = Uint8Array.from(state);
  if (!inverse) {
    state[1] = t[5]; state[5] = t[9]; state[9] = t[13]; state[13] = t[1];
    state[2] = t[10]; state[6] = t[14]; state[10] = t[2]; state[14] = t[6];
    state[3] = t[15]; state[7] = t[3]; state[11] = t[7]; state[15] = t[11];
  } else {
    state[1] = t[13]; state[5] = t[1]; state[9] = t[5]; state[13] = t[9];
    state[2] = t[10]; state[6] = t[14]; state[10] = t[2]; state[14] = t[6];
    state[3] = t[7]; state[7] = t[11]; state[11] = t[15]; state[15] = t[3];
  }
}

function aesMixColumns(state, inverse) {
  const m = AES_GF_MUL;
  for (let c = 0; c < 4; c++) {
    const i = c * 4;
    const a0 = state[i], a1 = state[i + 1], a2 = state[i + 2], a3 = state[i + 3];
    if (!inverse) {
      state[i] = m[0x2][a0] ^ m[0x3][a1] ^ a2 ^ a3;
      state[i + 1] = a0 ^ m[0x2][a1] ^ m[0x3][a2] ^ a3;
      state[i + 2] = a0 ^ a1 ^ m[0x2][a2] ^ m[0x3][a3];
      state[i + 3] = m[0x3][a0] ^ a1 ^ a2 ^ m[0x2][a3];
    } else {
      state[i] = m[0xe][a0] ^ m[0xb][a1] ^ m[0xd][a2] ^ m[0x9][a3];
      state[i + 1] = m[0x9][a0] ^ m[0xe][a1] ^ m[0xb][a2] ^ m[0xd][a3];
      state[i + 2] = m[0xd][a0] ^ m[0x9][a1] ^ m[0xe][a2] ^ m[0xb][a3];
      state[i + 3] = m[0xb][a0] ^ m[0xd][a1] ^ m[0x9][a2] ^ m[0xe][a3];
    }
  }
}

function aesXorBlock(dst, src) {
  for (let i = 0; i < 16; i++) dst[i] ^= src[i];
}

function aesEncRound(state, roundKey, last) {
  // SDM: ShiftRows → SubBytes → [MixColumns] → XOR round key
  aesShiftRows(state, false);
  aesSubBytes(state, false);
  if (!last) aesMixColumns(state, false);
  aesXorBlock(state, roundKey);
}

function aesDecRound(state, roundKey, last) {
  // SDM: InvShiftRows → InvSubBytes → [InvMixColumns] → XOR round key
  aesShiftRows(state, true);
  aesSubBytes(state, true);
  if (!last) aesMixColumns(state, true);
  aesXorBlock(state, roundKey);
}

function aesKeygenAssist(src, imm) {
  // Intel SDM: operate on src[127:96] (bytes 12..15 little-endian).
  const x1 = [src[12], src[13], src[14], src[15]];
  const sub = [AES_SBOX[x1[0]], AES_SBOX[x1[1]], AES_SBOX[x1[2]], AES_SBOX[x1[3]]];
  const rot = [sub[1], sub[2], sub[3], sub[0]];
  rot[0] ^= imm & 0xff;
  const out = new Uint8Array(16);
  out[0] = rot[0]; out[1] = rot[1]; out[2] = rot[2]; out[3] = rot[3];
  out[4] = sub[0]; out[5] = sub[1]; out[6] = sub[2]; out[7] = sub[3];
  out[8] = rot[0]; out[9] = rot[1]; out[10] = rot[2]; out[11] = rot[3];
  out[12] = sub[0]; out[13] = sub[1]; out[14] = sub[2]; out[15] = sub[3];
  return out;
}

export class X64CPU {
  constructor(memory, guestBase = 0, options = {}) {
    this.mem = memory instanceof Uint8Array ? memory : new Uint8Array(memory);
    this.view = new DataView(this.mem.buffer, this.mem.byteOffset, this.mem.byteLength);
    this.guestBase = Number(guestBase);
    this.is64 = true;
    this.reset();
    this.halted = false;
    this.output = [];
    this.importCalls = 0;
    this.maxSteps = 500_000_000;
    /** When > 0, run() yields once steps reach this value (keeps UI responsive). */
    this.sliceLimit = 0;
    this.sliceYield = false;
    this.xmm = Array.from({ length: 16 }, () => new Uint8Array(16));
    this.jitEnabled = options.jit !== false;
    this.jit = null;
    this.onMemorySwap = null;
    /** @type {{ start: number, end: number }[]} guest VA ranges that may execute */
    this.execRanges = [];
    this.cs = 0x33; // long-mode CS selector (informational)
    this.ds = 0x2b;
    this.es = 0x2b;
    this.ss = 0x2b;
    this.fs = 0x53;
    this.gs = 0x2b;
    this.fsBase = 0;
    this.gsBase = 0;
    /** @type {Map<number, (cpu: X64CPU) => void>} guest RIP → native fast-path */
    this.fastHooks = new Map();
  }

  /** Register executable guest ranges (PE IMAGE_SCN_MEM_EXECUTE + stub page). */
  setExecRanges(ranges) {
    this.execRanges = (ranges || []).map((r) => ({
      start: Number(r.start),
      end: Number(r.end),
    }));
  }

  isExecutable(addr) {
    const a = Number(addr);
    if (!Number.isFinite(a) || a < 0x10000) return false;
    if (this.importHandler?.isImport?.(a)) return true;
    if (!this.execRanges.length) return true; // no info → allow (compat)
    for (const r of this.execRanges) {
      if (a >= r.start && a < r.end) return true;
    }
    return false;
  }

  /** Soft-fail a CALL/JMP into non-code (vtable/data pointer). */
  rejectBadTarget(target, isCall) {
    if (isCall) {
      this.rax = 0;
      this.eax = 0;
      return;
    }
    try { this.rip = this.pop64(); } catch { /* keep going */ }
  }

  returnNear(stackClean = 0) {
    let ret = this.pop64();
    if (stackClean) this.rsp = Number(this.rsp) + stackClean;
    ret = Number(ret);
    // Corrupted return into .rdata / heap / null — keep unwinding a few frames.
    for (let i = 0; i < 6 && !this.isExecutable(ret); i++) {
      try {
        ret = Number(this.pop64());
      } catch {
        ret = 0;
        break;
      }
    }
    if (!this.isExecutable(ret)) {
      this.halted = true;
      this.output.push(`[bad return into non-exec 0x${(ret >>> 0).toString(16)}]\n`);
      return;
    }
    this.rip = ret;
  }

  reset() {
    this.rax = 0; this.rcx = 0; this.rdx = 0; this.rbx = 0;
    this.rsp = 0; this.rbp = 0; this.rsi = 0; this.rdi = 0;
    this.r8 = 0; this.r9 = 0; this.r10 = 0; this.r11 = 0;
    this.r12 = 0; this.r13 = 0; this.r14 = 0; this.r15 = 0;
    this.rip = 0;
    this.rflags = 0x202;
    this.halted = false;
    this.steps = 0;
    this.importHandler = null;
    // Compatibility aliases used by stubs / runner
    this.eax = 0; this.ecx = 0; this.edx = 0; this.ebx = 0;
    this.esp = 0; this.ebp = 0; this.esi = 0; this.edi = 0;
    this.eip = 0; this.eflags = 0x202;
  }

  syncAliasesFrom64() {
    const lo = (v) => {
      if (typeof v === "bigint") return Number(v & 0xffffffffn);
      return Number(v) >>> 0;
    };
    this.eax = lo(this.rax);
    this.ecx = lo(this.rcx);
    this.edx = lo(this.rdx);
    this.ebx = lo(this.rbx);
    this.esp = lo(this.rsp);
    this.ebp = lo(this.rbp);
    this.esi = lo(this.rsi);
    this.edi = lo(this.rdi);
    this.eip = lo(this.rip);
    this.eflags = this.rflags >>> 0;
  }

  sync64FromAliases() {
    const mergeLo = (hi, lo32) => {
      const lo = lo32 >>> 0;
      if (typeof hi === "bigint") {
        return (hi & ~0xffffffffn) | BigInt(lo);
      }
      const h = Number(hi);
      if (!Number.isFinite(h) || h === -1) return lo;
      // Preserve upper bits when hi is a safe Number or keep as Number.
      const upper = Math.floor(h / 0x100000000) * 0x100000000;
      return upper + lo;
    };
    this.rax = mergeLo(this.rax, this.eax);
    this.rcx = mergeLo(this.rcx, this.ecx);
    this.rdx = mergeLo(this.rdx, this.edx);
    this.rbx = mergeLo(this.rbx, this.ebx);
    this.rsp = Number(this.esp);
    this.rbp = Number(this.ebp);
    this.rsi = mergeLo(this.rsi, this.esi);
    this.rdi = mergeLo(this.rdi, this.edi);
  }

  setImportHandler(fn) {
    this.importHandler = fn;
  }

  toHost(guest) {
    const g = Number(guest);
    const off = g - this.guestBase;
    if (off < 0 || off >= this.mem.length) return -1;
    return off;
  }

  dispatchImportStub() {
    if (!this.importHandler || !this.importHandler.isImport(this.rip)) return false;
    this.syncAliasesFrom64();
    const result = this.importHandler.call(this.rip, this);
    if (typeof result === "number") {
      this.rax = Number(result);
      this.eax = result >>> 0;
    } else if (result && typeof result === "object" && result !== "halt" && result !== "yield") {
      const v = result.value ?? 0;
      this.rax = Number(v);
      this.eax = v >>> 0;
    }
    if (result === "halt") {
      this.halted = true;
      return true;
    }
    if (result === "yield") {
      this.yielded = true;
      return true;
    }
    this.rip = this.pop64();
    this.eip = this.rip >>> 0;
    return true;
  }

  jumpToTarget(target, isCall) {
    target = Number(target);
    // Null/near-null targets usually mean a missing vtable (e.g. stubbed cin/cout).
    // Treat CALL as a no-op return 0; treat JMP as skip (pop if needed via ret elsewhere).
    if (!Number.isFinite(target) || target < 0x10000) {
      this.rejectBadTarget(target, isCall);
      return;
    }
    // Calling into .rdata / heap (data-as-code) — same recovery as null vtable.
    if (!this.isExecutable(target)) {
      this.rejectBadTarget(target, isCall);
      return;
    }
    if (isCall) this.push64(this.rip);
    this.rip = target;
  }

  readU8(addr) {
    const h = this.toHost(addr);
    if (h < 0) return 0;
    return this.mem[h];
  }
  readU16(addr) {
    const h = this.toHost(addr);
    if (h < 0 || h + 1 >= this.mem.length) return 0;
    return this.view.getUint16(h, true);
  }
  readU32(addr) {
    const h = this.toHost(addr);
    if (h < 0 || h + 3 >= this.mem.length) return 0;
    return this.view.getUint32(h, true);
  }
  readU64(addr) {
    const lo = this.readU32(addr) >>> 0;
    const hi = this.readU32(Number(addr) + 4) >>> 0;
    // Number cannot represent all u64s. Godot HashMap fastmod magic
    // (hash_table_size_primes_inv) lives above 2^53 — keep BigInt there.
    if (hi === 0xffffffff && lo === 0xffffffff) return -1;
    if (hi === 0) return lo;
    const u = (BigInt(hi) << 32n) | BigInt(lo);
    if (u <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(u);
    return u;
  }
  writeU8(addr, v) {
    const h = this.toHost(addr);
    if (h >= 0) this.mem[h] = this.low32(v) & 0xff;
  }
  writeU16(addr, v) {
    const h = this.toHost(addr);
    if (h >= 0 && h + 1 < this.mem.length) this.view.setUint16(h, this.low32(v) & 0xffff, true);
  }
  writeU32(addr, v) {
    const h = this.toHost(addr);
    if (h >= 0 && h + 3 < this.mem.length) this.view.setUint32(h, this.low32(v), true);
  }

  /** Bulk copy guest→guest using host TypedArrays (huge CRT memcpy hot path). */
  copyBytes(dstGuest, srcGuest, n) {
    n = Number(n) >>> 0;
    if (!n) return;
    const d = this.toHost(dstGuest);
    const s = this.toHost(srcGuest);
    if (d < 0 || s < 0 || d + n > this.mem.length || s + n > this.mem.length) {
      for (let i = 0; i < n; i++) this.writeU8(Number(dstGuest) + i, this.readU8(Number(srcGuest) + i));
      return;
    }
    this.mem.copyWithin(d, s, s + n);
  }

  moveBytes(dstGuest, srcGuest, n) {
    n = Number(n) >>> 0;
    if (!n) return;
    const d = this.toHost(dstGuest);
    const s = this.toHost(srcGuest);
    if (d < 0 || s < 0 || d + n > this.mem.length || s + n > this.mem.length) {
      const tmp = new Uint8Array(n);
      for (let i = 0; i < n; i++) tmp[i] = this.readU8(Number(srcGuest) + i);
      for (let i = 0; i < n; i++) this.writeU8(Number(dstGuest) + i, tmp[i]);
      return;
    }
    this.mem.copyWithin(d, s, s + n);
  }

  fillBytes(dstGuest, val, n) {
    n = Number(n) >>> 0;
    if (!n) return;
    const d = this.toHost(dstGuest);
    if (d < 0 || d + n > this.mem.length) {
      const v = val & 0xff;
      for (let i = 0; i < n; i++) this.writeU8(Number(dstGuest) + i, v);
      return;
    }
    this.mem.fill(val & 0xff, d, d + n);
  }
  writeU64(addr, v) {
    let lo;
    let hi;
    if (typeof v === "bigint") {
      const x = BigInt.asUintN(64, v);
      lo = Number(x & 0xffffffffn);
      hi = Number((x >> 32n) & 0xffffffffn);
    } else {
      v = Number(v);
      if (!Number.isFinite(v)) v = 0;
      if (v === -1) {
        lo = 0xffffffff;
        hi = 0xffffffff;
      } else if (v < 0) {
        const x = BigInt.asUintN(64, BigInt(Math.trunc(v)));
        lo = Number(x & 0xffffffffn);
        hi = Number((x >> 32n) & 0xffffffffn);
      } else {
        lo = v >>> 0;
        hi = Math.floor(v / 0x100000000) >>> 0;
      }
    }
    this.writeU32(addr, lo);
    this.writeU32(Number(addr) + 4, hi);
  }

  push64(v) {
    this.rsp = Number(this.rsp) - 8;
    this.writeU64(this.rsp, v);
    this.esp = this.rsp >>> 0;
  }
  pop64() {
    const v = this.readU64(this.rsp);
    this.rsp = Number(this.rsp) + 8;
    this.esp = this.rsp >>> 0;
    return v;
  }
  push32(v) { this.push64(v >>> 0); }
  pop32() { return this.pop64() >>> 0; }

  setFlagZF(v) { this.rflags = v ? (this.rflags | 0x40) : (this.rflags & ~0x40); this.eflags = this.rflags; }
  setFlagSF(v) { this.rflags = v ? (this.rflags | 0x80) : (this.rflags & ~0x80); this.eflags = this.rflags; }
  setFlagCF(v) { this.rflags = v ? (this.rflags | 1) : (this.rflags & ~1); this.eflags = this.rflags; }
  setFlagOF(v) { this.rflags = v ? (this.rflags | 0x800) : (this.rflags & ~0x800); this.eflags = this.rflags; }
  getFlagOF() { return (this.rflags & 0x800) !== 0; }

  updateFlagsCmp32(a, b) {
    a >>>= 0; b >>>= 0;
    const r = (a - b) >>> 0;
    const sa = a | 0; const sb = b | 0; const sr = r | 0;
    this.setFlagZF(r === 0);
    this.setFlagCF(a < b);
    this.setFlagSF(sr < 0);
    this.setFlagOF((sa ^ sb) < 0 && (sa ^ sr) < 0);
  }
  updateFlagsCmp16(a, b) {
    a &= 0xffff; b &= 0xffff;
    const r = (a - b) & 0xffff;
    const sa = (a << 16) >> 16; const sb = (b << 16) >> 16; const sr = (r << 16) >> 16;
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
  updateFlagsLogic64(v) {
    this.setFlagZF(this.isZero64(v));
    let sf = false;
    if (v === -1) sf = true;
    else if (typeof v === "bigint") sf = (v & 0x8000000000000000n) !== 0n;
    else if (v > 0xffffffff) sf = Math.floor(Number(v) / 0x8000000000000000) % 2 === 1;
    else sf = (Number(v) | 0) < 0;
    this.setFlagSF(sf);
    this.setFlagCF(false);
    this.setFlagOF(false);
  }
  updateFlagsLogic32(v) {
    v >>>= 0;
    this.setFlagZF(v === 0);
    this.setFlagSF((v | 0) < 0);
    this.setFlagCF(false);
    this.setFlagOF(false);
  }

  condJump(cond) {
    const zf = (this.rflags & 0x40) !== 0;
    const cf = (this.rflags & 1) !== 0;
    const sf = (this.rflags & 0x80) !== 0;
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
      case 0xa: return (this.rflags & 0x4) !== 0;
      case 0xb: return (this.rflags & 0x4) === 0;
      case 0xc: return sf !== of;
      case 0xd: return sf === of;
      case 0xe: return zf || (sf !== of);
      case 0xf: return !zf && (sf === of);
    }
    return false;
  }

  /** Emulated CPUID — enough leaves for CRT / games to probe features. */
  execCpuid() {
    const leaf = Number(this.rax) >>> 0;
    const sub = Number(this.rcx) >>> 0;
    let a = 0, b = 0, c = 0, d = 0;
    if (leaf === 0) {
      a = 1; // max basic leaf
      // "GenuineIntel"
      b = 0x756e6547; c = 0x6c65746e; d = 0x49656e69;
    } else if (leaf === 1) {
      // Family 6 — advertise SSE4.2 (Godot 4 x64 hard-requires it). Do not claim
      // AVX/AVX2 here: engines would dispatch to opcodes we do not emulate yet.
      a = 0x000106a2;
      b = 0x00000800;
      // EDX: FPU|VME|DE|PSE|TSC|MSR|PAE|MCE|CX8|APIC|SEP|MTRR|PGE|MCA|CMOV|PAT|PSE36|CLFSH|MMX|FXSR|SSE|SSE2
      d = 0x0f8bfbff;
      // ECX: SSE3|SSSE3|CX16|SSE4.1|SSE4.2|POPCNT|AES-NI
      c =
        (1 << 0) |
        (1 << 9) |
        (1 << 13) |
        (1 << 19) |
        (1 << 20) |
        (1 << 23) |
        (1 << 25); // AES-NI — Godot mbedtls uses it when available
      void sub;
    } else if (leaf === 0x80000000) {
      a = 0x80000001;
    } else if (leaf === 0x80000001) {
      d = 0x20100800; // NX, RDTSCP-ish, LM (long mode)
      c = 0;
    } else {
      a = b = c = d = 0;
    }
    this.setReg32z(0, a);
    this.setReg32z(1, c); // ECX
    this.setReg32z(2, d); // EDX
    this.setReg32z(3, b); // EBX
    this.syncAliasesFrom64();
  }

  reg64(i) {
    switch (i & 15) {
      case 0: return this.rax;
      case 1: return this.rcx;
      case 2: return this.rdx;
      case 3: return this.rbx;
      case 4: return this.rsp;
      case 5: return this.rbp;
      case 6: return this.rsi;
      case 7: return this.rdi;
      case 8: return this.r8;
      case 9: return this.r9;
      case 10: return this.r10;
      case 11: return this.r11;
      case 12: return this.r12;
      case 13: return this.r13;
      case 14: return this.r14;
      case 15: return this.r15;
    }
    return 0;
  }

  setReg64(i, v) {
    let lo;
    if (typeof v === "bigint") {
      const u = BigInt.asUintN(64, v);
      if (u === 0xffffffffffffffffn) {
        v = -1;
        lo = 0xffffffff;
      } else {
        lo = Number(u & 0xffffffffn);
        const hi = Number(u >> 32n);
        // Keep BigInt when Number cannot represent the full u64 (above 2^53).
        const asNum = hi * 0x100000000 + lo;
        v = u <= BigInt(Number.MAX_SAFE_INTEGER) ? asNum : u;
      }
    } else {
      v = Number(v);
      if (!Number.isFinite(v)) v = 0;
      lo = v === -1 ? 0xffffffff : v >>> 0;
    }
    switch (i & 15) {
      case 0: this.rax = v; this.eax = lo; break;
      case 1: this.rcx = v; this.ecx = lo; break;
      case 2: this.rdx = v; this.edx = lo; break;
      case 3: this.rbx = v; this.ebx = lo; break;
      case 4: this.rsp = v === -1 ? 0xffffffffffffffff : v; this.esp = lo; break;
      case 5: this.rbp = v === -1 ? 0xffffffffffffffff : v; this.ebp = lo; break;
      case 6: this.rsi = v; this.esi = lo; break;
      case 7: this.rdi = v; this.edi = lo; break;
      case 8: this.r8 = v; break;
      case 9: this.r9 = v; break;
      case 10: this.r10 = v; break;
      case 11: this.r11 = v; break;
      case 12: this.r12 = v; break;
      case 13: this.r13 = v; break;
      case 14: this.r14 = v; break;
      case 15: this.r15 = v; break;
    }
  }

  /** True if a 64-bit register/memory value is zero (keeps -1ull sentinel nonzero). */
  isZero64(v) {
    if (v === -1) return false;
    if (typeof v === "bigint") return v === 0n;
    return !v;
  }

  setReg32z(i, v) {
    // 32-bit writes zero-extend into 64-bit regs
    if (typeof v === "bigint") v = Number(v & 0xffffffffn);
    else v = Number(v);
    this.setReg64(i, v >>> 0);
  }

  modRM(rex) {
    const rexR = (rex >> 2) & 1;
    const rexX = (rex >> 1) & 1;
    const rexB = rex & 1;
    const modrm = this.readU8(this.rip++);
    const mod = modrm >> 6;
    const reg = ((modrm >> 3) & 7) | (rexR << 3);
    const rm = (modrm & 7) | (rexB << 3);
    if (mod === 3) return { reg, rm, mod, addr: null, isReg: true };

    let addr = 0;
    let absDisp = false; // true: no base register in the encoding (not merely base==0)
    const rmLow = modrm & 7;
    if (rmLow === 4) {
      const sib = this.readU8(this.rip++);
      const baseLow = sib & 7;
      const indexLow = (sib >> 3) & 7;
      const scale = sib >> 6;
      const base = baseLow | (rexB << 3);
      const index = indexLow | (rexX << 3);
      if (baseLow === 5 && mod === 0) {
        // mod=0 base=5 → disp32 only (no base reg). Still may have an index.
        addr = this.readU32(this.rip) | 0;
        this.rip += 4;
        absDisp = indexLow === 4 && !rexX; // pure [disp32]
      } else {
        addr = Number(this.reg64(base));
      }
      // indexLow==4 means "no index" only when REX.X=0 (ESP). With REX.X=1 it is R12.
      if (indexLow !== 4 || rexX) addr += Number(this.reg64(index)) * (1 << scale);
    } else if (rmLow === 5 && mod === 0) {
      // RIP-relative: displacement is relative to the *next* instruction.
      // Defer adding RIP until effectiveAddr() so trailing immediates are
      // consumed first (e.g. C7 mov r/m, imm32 would otherwise be 4 bytes low).
      const disp = this.readU32(this.rip) | 0;
      this.rip += 4;
      return { reg, rm, mod, addr: 0, disp, ripRel: true, isReg: false };
    } else {
      addr = Number(this.reg64(rm));
    }
    if (mod === 1) {
      const d = this.readU8(this.rip++) << 24 >> 24;
      addr += d;
    } else if (mod === 2) {
      addr += this.readU32(this.rip) | 0;
      this.rip += 4;
    }
    return { reg, rm, mod, addr: Number(addr), isReg: false, absDisp };
  }

  /** Resolve ModRM memory address (finalizes RIP-relative after immediates). */
  effectiveAddr(m, opts = {}) {
    if (!m || m.isReg) return m?.addr ?? 0;
    let addr = m.ripRel
      ? Number(BigInt(Number(this.rip)) + BigInt(m.disp | 0))
      : Number(m.addr);
    if (opts.lea) return addr; // LEA ignores segment overrides
    const seg = this._segOverride | 0;
    if (seg === 0x65 && this.gsBase) addr = Number(this.gsBase) + addr;
    else if (seg === 0x64 && this.fsBase) addr = Number(this.fsBase) + addr;
    else if (!seg && this.gsBase && m.absDisp && addr > 0 && addr < 0x1000) {
      // Some CRT paths encode TEB fields as abs [disp32] without a GS prefix.
      // Only remap pure absolute displacements — NOT [reg+disp] when reg happens
      // to be null (that must stay a null-pointer access, else HashMap walks spin).
      addr = Number(this.gsBase) + addr;
    }
    return addr;
  }

  getOpWidth(rexW, defaultBits = 32) {
    if (rexW) return 64;
    return defaultBits;
  }

  low32(v) {
    if (v === -1) return 0xffffffff;
    if (typeof v === "bigint") return Number(BigInt.asUintN(32, v));
    return v >>> 0;
  }

  getMem(m, bits) {
    if (m.isReg) {
      const idx = m.rm & 15;
      const v = this.reg64(idx);
      if (bits === 8) return this.low32(v) & 0xff;
      if (bits === 16) return this.low32(v) & 0xffff;
      if (bits === 32) return this.low32(v);
      // bits === 64: never coerce BigInt→Number (destroys HashMap fastmod magic > 2^53).
      if (typeof v === "bigint") {
        const u = BigInt.asUintN(64, v);
        if (u === 0xffffffffffffffffn) return -1;
        if (u <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(u);
        return u;
      }
      return v;
    }
    const addr = this.effectiveAddr(m);
    if (bits === 8) return this.readU8(addr);
    if (bits === 16) return this.readU16(addr);
    if (bits === 32) return this.readU32(addr);
    return this.readU64(addr);
  }

  setMem(m, bits, v) {
    if (m.isReg) {
      if (bits === 8) {
        const cur = Number(this.reg64(m.rm));
        this.setReg64(m.rm, (cur & ~0xff) | (this.low32(v) & 0xff));
      } else if (bits === 16) {
        const cur = Number(this.reg64(m.rm));
        this.setReg64(m.rm, (cur & ~0xffff) | (this.low32(v) & 0xffff));
      } else if (bits === 32) {
        this.setReg32z(m.rm, this.low32(v));
      } else {
        this.setReg64(m.rm, v);
      }
      return;
    }
    const addr = this.effectiveAddr(m);
    if (bits === 8) this.writeU8(addr, v);
    else if (bits === 16) this.writeU16(addr, v);
    else if (bits === 32) this.writeU32(addr, v);
    else this.writeU64(addr, v);
  }

  run(entryPoint) {
    if (entryPoint != null && entryPoint !== false) {
      this.rip = Number(entryPoint);
      this.eip = this.rip >>> 0;
      this.halted = false;
      this.yielded = false;
    }
    this.yielded = false;
    this.sliceYield = false;
    if (this.jitEnabled && !this.jit) {
      this.jit = new X64WasmJIT(this, { enabled: true });
    }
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
      if (this.jit) {
        const r = this.jit.tryRunBlock();
        if (r === "halt") break;
        if (r === "ok") continue;
      }
      try {
        this.step();
      } catch (err) {
        this.output.push(`[cpu exception @ 0x${Number(this.rip).toString(16)}: ${err?.message || err}]\n`);
        this.halted = true;
        break;
      }
      this.steps++;
    }
    if (this.jit) this.jit.flushToCpu();
    return {
      halted: this.halted,
      yielded: !!this.yielded,
      sliceYield: !!this.sliceYield,
      steps: this.steps,
      output: this.output.join(""),
      jit: this.jit ? { ...this.jit.stats, blocks: this.jit.cache.size } : null,
    };
  }

  step() {
    const hook = this.fastHooks.get(Number(this.rip));
    if (hook) {
      hook(this);
      return;
    }
    if (this.dispatchImportStub()) return;

    let rex = 0;
    let operandSize16 = false;
    let sseScalar = false;
    let repZ = false; // F3 — REP/REPE
    let repNz = false; // F2 — REPNE
    let segOverride = 0; // 0x64 FS / 0x65 GS
    let op = this.readU8(this.rip++);

    for (;;) {
      if (op >= 0x40 && op <= 0x4f) {
        rex = op;
        op = this.readU8(this.rip++);
        continue;
      }
      if (op === 0x66) { operandSize16 = true; op = this.readU8(this.rip++); continue; }
      if (op === 0x67) { op = this.readU8(this.rip++); continue; }
      if (op === 0xf2) { sseScalar = true; repNz = true; op = this.readU8(this.rip++); continue; }
      if (op === 0xf3) { repZ = true; op = this.readU8(this.rip++); continue; }
      if (op === 0x64 || op === 0x65) {
        segOverride = op;
        op = this.readU8(this.rip++);
        continue;
      }
      if (op === 0x2e || op === 0x3e || op === 0x26 || op === 0x36 || op === 0xf0) {
        op = this.readU8(this.rip++);
        continue;
      }
      break;
    }
    this._segOverride = segOverride;

    const rexW = (rex >> 3) & 1;
    const rexB = rex & 1;

    if (op === 0x90) return; // NOP / xchg rax,rax
    if (op === 0x98) {
      // CWDE / CDQE
      if (rexW) this.setReg64(0, (this.rax | 0));
      else this.setReg32z(0, (this.rax << 16) >> 16);
      return;
    }
    if (op === 0x99) {
      // CDQ / CQO
      if (rexW) this.setReg64(2, (Number(this.rax) | 0) < 0 ? -1 : 0);
      else this.setReg32z(2, ((this.rax | 0) < 0) ? 0xffffffff : 0);
      return;
    }
    if (op === 0xc3) { this.returnNear(0); return; }
    if (op === 0xc2) {
      const imm = this.readU16(this.rip); this.rip += 2;
      this.returnNear(imm);
      return;
    }
    if (op === 0xcc) return; // INT3
    if (op === 0xcd) {
      const vec = this.readU8(this.rip++);
      // Windows __fastfail — often a GS false positive under imperfect emulation.
      // Skip the interrupt and continue so console apps can keep running.
      if (vec === 0x29) return;
      return;
    }
    if (op === 0x9c) {
      // PUSHF / PUSHFQ
      const flags = (Number(this.rflags) | 0x2) >>> 0;
      if (operandSize16 && !rexW) {
        this.rsp = Number(this.rsp) - 2;
        this.writeU16(this.rsp, flags & 0xffff);
      } else {
        this.push64(flags);
      }
      return;
    }
    if (op === 0x9d) {
      // POPF / POPFQ
      if (operandSize16 && !rexW) {
        const v = this.readU16(this.rsp);
        this.rsp = Number(this.rsp) + 2;
        this.rflags = ((Number(this.rflags) & ~0xffff) | (v & 0xffff) | 0x2) >>> 0;
      } else {
        this.rflags = (Number(this.pop64()) | 0x2) >>> 0;
      }
      this.eflags = this.rflags >>> 0;
      return;
    }
    if (op === 0x9e) {
      // SAHF
      const ah = (Number(this.rax) >>> 8) & 0xff;
      this.rflags = ((Number(this.rflags) & ~0xd5) | (ah & 0xd5) | 0x2) >>> 0;
      this.eflags = this.rflags >>> 0;
      return;
    }
    if (op === 0x9f) {
      // LAHF
      const low = ((Number(this.rflags) & 0xd5) | 0x2) & 0xff;
      this.setReg64(0, (Number(this.rax) & ~0xff00) | (low << 8));
      return;
    }

    // PUSH/POP r64
    if (op >= 0x50 && op <= 0x57) {
      this.push64(this.reg64((op - 0x50) | (rexB << 3)));
      return;
    }
    if (op >= 0x58 && op <= 0x5f) {
      this.setReg64((op - 0x58) | (rexB << 3), this.pop64());
      return;
    }

    if (op === 0x6a) {
      this.push64(this.readU8(this.rip++) << 24 >> 24);
      return;
    }
    if (op === 0x68) {
      this.push64(this.readU32(this.rip) | 0);
      this.rip += 4;
      return;
    }

    // CALL/JMP rel
    if (op === 0xe8) {
      const rel = this.readU32(this.rip) | 0;
      this.rip += 4;
      this.push64(this.rip);
      this.rip = Number(this.rip) + rel;
      return;
    }
    if (op === 0xe9) {
      const rel = this.readU32(this.rip) | 0;
      this.rip = Number(this.rip) + 4 + rel;
      return;
    }
    if (op === 0xeb) {
      const rel = this.readU8(this.rip++) << 24 >> 24;
      this.rip = Number(this.rip) + rel;
      return;
    }

    if (op >= 0x70 && op <= 0x7f) {
      const rel = this.readU8(this.rip++) << 24 >> 24;
      if (this.condJump(op)) this.rip = Number(this.rip) + rel;
      return;
    }

    // String ops: MOVS / STOS / LODS / SCAS / CMPS (with optional REP/REPE/REPNE)
    if (
      op === 0xa4 ||
      op === 0xa5 ||
      op === 0xaa ||
      op === 0xab ||
      op === 0xac ||
      op === 0xad ||
      op === 0xae ||
      op === 0xaf ||
      op === 0xa6 ||
      op === 0xa7
    ) {
      const df = this.rflags & 0x400 ? -1 : 1;
      let size = 1;
      if (op === 0xa5 || op === 0xab || op === 0xad || op === 0xaf || op === 0xa7) {
        if (rexW) size = 8;
        else if (operandSize16) size = 2;
        else size = 4;
      }
      const isScas = op === 0xae || op === 0xaf;
      const isCmps = op === 0xa6 || op === 0xa7;
      const useRep = repZ || repNz;
      const count = useRep ? Number(this.rcx) : 1;
      const n = Math.min(Math.max(0, count), 1 << 20);
      let stepped = 0;
      for (let i = 0; i < n; i++) {
        if (op === 0xa4 || op === 0xa5) {
          // MOVS
          if (size === 1) this.writeU8(this.rdi, this.readU8(this.rsi));
          else if (size === 2) this.writeU16(this.rdi, this.readU16(this.rsi));
          else if (size === 4) this.writeU32(this.rdi, this.readU32(this.rsi));
          else this.writeU64(this.rdi, this.readU64(this.rsi));
          this.setReg64(6, Number(this.rsi) + df * size);
          this.setReg64(7, Number(this.rdi) + df * size);
        } else if (op === 0xaa || op === 0xab) {
          // STOS
          if (size === 1) this.writeU8(this.rdi, this.rax & 0xff);
          else if (size === 2) this.writeU16(this.rdi, this.rax & 0xffff);
          else if (size === 4) this.writeU32(this.rdi, this.rax >>> 0);
          else this.writeU64(this.rdi, this.rax);
          this.setReg64(7, Number(this.rdi) + df * size);
        } else if (op === 0xac || op === 0xad) {
          // LODS
          if (size === 1) this.setReg64(0, (Number(this.rax) & ~0xff) | this.readU8(this.rsi));
          else if (size === 2) this.setReg64(0, (Number(this.rax) & ~0xffff) | this.readU16(this.rsi));
          else if (size === 4) this.setReg32z(0, this.readU32(this.rsi));
          else this.setReg64(0, this.readU64(this.rsi));
          this.setReg64(6, Number(this.rsi) + df * size);
        } else if (isScas) {
          // SCAS — compare AL/AX/EAX/RAX with [RDI], set flags like CMP
          let a;
          let b;
          if (size === 1) {
            a = this.rax & 0xff;
            b = this.readU8(this.rdi);
            const r = (a - b) & 0xff;
            this.setFlagZF(r === 0);
            this.setFlagSF((r & 0x80) !== 0);
            this.setFlagCF(a < b);
            this.setFlagOF((((a ^ b) & (a ^ r)) & 0x80) !== 0);
          } else if (size === 2) {
            a = this.rax & 0xffff;
            b = this.readU16(this.rdi);
            const r = (a - b) & 0xffff;
            this.setFlagZF(r === 0);
            this.setFlagSF((r & 0x8000) !== 0);
            this.setFlagCF(a < b);
            this.setFlagOF((((a ^ b) & (a ^ r)) & 0x8000) !== 0);
          } else if (size === 4) {
            a = this.rax >>> 0;
            b = this.readU32(this.rdi) >>> 0;
            const r = (a - b) >>> 0;
            this.setFlagZF(r === 0);
            this.setFlagSF((r & 0x80000000) !== 0);
            this.setFlagCF(a < b);
            this.setFlagOF((((a ^ b) & (a ^ r)) & 0x80000000) !== 0);
          } else {
            a = toU64Big(this.rax);
            b = toU64Big(this.readU64(this.rdi));
            const r = BigInt.asUintN(64, a - b);
            this.setFlagZF(r === 0n);
            this.setFlagSF((r & 0x8000000000000000n) !== 0n);
            this.setFlagCF(a < b);
            this.setFlagOF((((a ^ b) & (a ^ r)) & 0x8000000000000000n) !== 0n);
          }
          this.setReg64(7, Number(this.rdi) + df * size);
        } else if (isCmps) {
          // CMPS — compare [RSI] with [RDI]
          let a;
          let b;
          if (size === 1) {
            a = this.readU8(this.rsi);
            b = this.readU8(this.rdi);
            const r = (a - b) & 0xff;
            this.setFlagZF(r === 0);
            this.setFlagSF((r & 0x80) !== 0);
            this.setFlagCF(a < b);
            this.setFlagOF((((a ^ b) & (a ^ r)) & 0x80) !== 0);
          } else if (size === 2) {
            a = this.readU16(this.rsi);
            b = this.readU16(this.rdi);
            const r = (a - b) & 0xffff;
            this.setFlagZF(r === 0);
            this.setFlagSF((r & 0x8000) !== 0);
            this.setFlagCF(a < b);
            this.setFlagOF((((a ^ b) & (a ^ r)) & 0x8000) !== 0);
          } else if (size === 4) {
            a = this.readU32(this.rsi) >>> 0;
            b = this.readU32(this.rdi) >>> 0;
            const r = (a - b) >>> 0;
            this.setFlagZF(r === 0);
            this.setFlagSF((r & 0x80000000) !== 0);
            this.setFlagCF(a < b);
            this.setFlagOF((((a ^ b) & (a ^ r)) & 0x80000000) !== 0);
          } else {
            a = toU64Big(this.readU64(this.rsi));
            b = toU64Big(this.readU64(this.rdi));
            const r = BigInt.asUintN(64, a - b);
            this.setFlagZF(r === 0n);
            this.setFlagSF((r & 0x8000000000000000n) !== 0n);
            this.setFlagCF(a < b);
            this.setFlagOF((((a ^ b) & (a ^ r)) & 0x8000000000000000n) !== 0n);
          }
          this.setReg64(6, Number(this.rsi) + df * size);
          this.setReg64(7, Number(this.rdi) + df * size);
        }
        stepped++;
        if (useRep && (isScas || isCmps)) {
          // REPE (F3): repeat while ZF=1; REPNE (F2): while ZF=0
          const zf = !!(this.rflags & 0x40);
          if (repZ && !zf) break;
          if (repNz && zf) break;
        }
      }
      if (useRep) this.setReg64(1, Number(this.rcx) - stepped);
      return;
    }

    // MOV r/m, r / MOV r, r/m
    if (op === 0x89) {
      const m = this.modRM(rex);
      const bits = rexW ? 64 : (operandSize16 ? 16 : 32);
      this.setMem(m, bits, this.reg64(m.reg));
      return;
    }
    // MOV r/m16, Sreg (0x8C) / MOV Sreg, r/m16 (0x8E)
    if (op === 0x8c || op === 0x8e) {
      const m = this.modRM(rex);
      const sregs = [this.es, this.cs, this.ss, this.ds, this.fs, this.gs, 0, 0];
      const seg = m.reg & 7;
      if (op === 0x8c) {
        // Write selector; with REX.W zero-extend into 64-bit reg
        const bits = rexW ? 64 : (operandSize16 ? 16 : 32);
        this.setMem(m, bits, sregs[seg] & 0xffff);
      } else {
        const v = Number(this.getMem(m, 16)) & 0xffff;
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
    if (op === 0x8b) {
      const m = this.modRM(rex);
      const bits = rexW ? 64 : (operandSize16 ? 16 : 32);
      const v = this.getMem(m, bits);
      if (bits === 32) this.setReg32z(m.reg, v);
      else if (bits === 64) this.setReg64(m.reg, v);
      else this.setReg64(m.reg, (Number(this.reg64(m.reg)) & ~((1 << bits) - 1)) | v);
      return;
    }
    if (op === 0x88) {
      const m = this.modRM(rex);
      this.setMem(m, 8, this.reg64(m.reg));
      return;
    }
    if (op === 0x8a) {
      const m = this.modRM(rex);
      const v = this.getMem(m, 8);
      this.setReg64(m.reg, (Number(this.reg64(m.reg)) & ~0xff) | v);
      return;
    }
    if (op === 0x8d) {
      const m = this.modRM(rex);
      if (m.isReg) throw new Error("LEA reg form");
      const ea = this.effectiveAddr(m, { lea: true });
      if (rexW) this.setReg64(m.reg, ea);
      else this.setReg32z(m.reg, ea);
      return;
    }
    if (op === 0x63) {
      // MOVSXD r64, r/m32
      const m = this.modRM(rex);
      const v = this.getMem(m, 32) | 0;
      this.setReg64(m.reg, v);
      return;
    }
    if (op === 0x87 || op === 0x86) {
      const m = this.modRM(rex);
      const bits = op === 0x86 ? 8 : (rexW ? 64 : 32);
      const a = this.getMem(m, bits);
      const b = this.reg64(m.reg);
      this.setMem(m, bits, b);
      if (bits === 32) this.setReg32z(m.reg, a);
      else if (bits === 64) this.setReg64(m.reg, a);
      else this.setReg64(m.reg, (Number(this.reg64(m.reg)) & ~0xff) | (a & 0xff));
      return;
    }
    if (op >= 0x91 && op <= 0x97) {
      // XCHG rax, r64
      const r = (op - 0x90) | (rexB << 3);
      const a = Number(this.rax);
      const b = Number(this.reg64(r));
      if (rexW) { this.setReg64(0, b); this.setReg64(r, a); }
      else { this.setReg32z(0, b); this.setReg32z(r, a); }
      return;
    }

    // MOV r64, imm64 / MOV r32, imm32
    if (op >= 0xb8 && op <= 0xbf) {
      const r = (op - 0xb8) | (rexB << 3);
      if (rexW) {
        const lo = this.readU32(this.rip); this.rip += 4;
        const hi = this.readU32(this.rip); this.rip += 4;
        this.setReg64(r, (BigInt(hi) << 32n) | BigInt(lo >>> 0));
      } else {
        const imm = this.readU32(this.rip); this.rip += 4;
        this.setReg32z(r, imm);
      }
      return;
    }
    if (op >= 0xb0 && op <= 0xb7) {
      const r = (op - 0xb0) | (rexB << 3);
      const imm = this.readU8(this.rip++);
      this.setReg64(r, (Number(this.reg64(r)) & ~0xff) | imm);
      return;
    }

    if (op === 0xc7) {
      const m = this.modRM(rex);
      if (operandSize16) {
        const imm = this.readU16(this.rip); this.rip += 2;
        this.setMem(m, 16, imm);
      } else if (rexW) {
        // mov r/m64, imm32 sign-extended
        const imm = this.readU32(this.rip) | 0; this.rip += 4;
        this.setMem(m, 64, imm);
      } else {
        const imm = this.readU32(this.rip); this.rip += 4;
        this.setMem(m, 32, imm);
      }
      return;
    }
    if (op === 0xc6) {
      const m = this.modRM(rex);
      const imm = this.readU8(this.rip++);
      this.setMem(m, 8, imm);
      return;
    }

    // ALU
    if (op === 0x31 || op === 0x33) {
      const m = this.modRM(rex);
      const bits = rexW ? 64 : 32;
      if (op === 0x31) {
        const r = bits === 64
          ? alu64Xor(this.getMem(m, bits), this.reg64(m.reg))
          : ((this.getMem(m, bits) ^ this.low32(this.reg64(m.reg))) >>> 0);
        this.setMem(m, bits, r);
        if (bits === 64) this.updateFlagsLogic64(r); else this.updateFlagsLogic32(r);
      } else {
        const r = bits === 64
          ? alu64Xor(this.reg64(m.reg), this.getMem(m, bits))
          : ((this.low32(this.reg64(m.reg)) ^ this.getMem(m, bits)) >>> 0);
        if (bits === 32) this.setReg32z(m.reg, r); else this.setReg64(m.reg, r);
        if (bits === 64) this.updateFlagsLogic64(r); else this.updateFlagsLogic32(r);
      }
      return;
    }
    if (op === 0x01 || op === 0x03) {
      const m = this.modRM(rex);
      const bits = rexW ? 64 : 32;
      if (op === 0x01) {
        if (bits === 64) {
          const a = toU64Big(this.getMem(m, 64));
          const b = toU64Big(this.reg64(m.reg));
          const sum = a + b;
          const r = BigInt.asUintN(64, sum);
          this.setMem(m, 64, r);
          this.setFlagZF(r === 0n);
          this.setFlagCF(sum > 0xffffffffffffffffn);
          this.setFlagSF(BigInt.asIntN(64, r) < 0n);
          this.setFlagOF(false);
        } else {
          const a = this.getMem(m, 32) >>> 0;
          const b = this.low32(this.reg64(m.reg));
          const sum = a + b;
          this.setMem(m, 32, sum >>> 0);
          this.setFlagZF((sum >>> 0) === 0);
          this.setFlagCF(sum > 0xffffffff);
          this.setFlagSF((sum | 0) < 0);
          this.setFlagOF(false);
        }
      } else {
        if (bits === 64) {
          const a = toU64Big(this.reg64(m.reg));
          const b = toU64Big(this.getMem(m, 64));
          const sum = a + b;
          const r = BigInt.asUintN(64, sum);
          this.setReg64(m.reg, r);
          this.setFlagZF(r === 0n);
          this.setFlagCF(sum > 0xffffffffffffffffn);
          this.setFlagSF(BigInt.asIntN(64, r) < 0n);
          this.setFlagOF(false);
        } else {
          const a = this.low32(this.reg64(m.reg));
          const b = this.getMem(m, 32) >>> 0;
          const sum = a + b;
          this.setReg32z(m.reg, sum >>> 0);
          this.setFlagZF((sum >>> 0) === 0);
          this.setFlagCF(sum > 0xffffffff);
          this.setFlagSF((sum | 0) < 0);
          this.setFlagOF(false);
        }
      }
      return;
    }
    // ADC / SBB
    if (op === 0x11 || op === 0x13 || op === 0x19 || op === 0x1b) {
      const m = this.modRM(rex);
      const bits = rexW ? 64 : 32;
      const cf = (this.rflags & 1) ? 1 : 0;
      const isAdc = op === 0x11 || op === 0x13;
      const memDest = op === 0x11 || op === 0x19;
      const a = Number(memDest ? this.getMem(m, bits) : this.reg64(m.reg));
      const b = Number(memDest ? this.reg64(m.reg) : this.getMem(m, bits));
      let r, newCf;
      if (isAdc) {
        if (bits === 32) {
          const sum = (a >>> 0) + (b >>> 0) + cf;
          r = sum >>> 0;
          newCf = sum > 0xffffffff;
        } else {
          r = a + b + cf;
          newCf = r >= 0x10000000000000000 || r < 0;
          if (r >= 0x10000000000000000) r -= 0x10000000000000000;
        }
      } else {
        if (bits === 32) {
          const diff = (a >>> 0) - (b >>> 0) - cf;
          r = diff >>> 0;
          newCf = diff < 0;
        } else {
          r = a - b - cf;
          newCf = r < 0;
          if (r < 0) r += 0x10000000000000000;
        }
      }
      if (memDest) this.setMem(m, bits, bits === 32 ? r >>> 0 : r);
      else if (bits === 32) this.setReg32z(m.reg, r);
      else this.setReg64(m.reg, r);
      this.setFlagCF(!!newCf);
      if (bits === 32) this.updateFlagsLogic32(r);
      else this.updateFlagsLogic64(r);
      return;
    }
    if (op === 0x15) { // ADC AX/EAX/RAX, imm
      const cf = (this.rflags & 1) ? 1 : 0;
      if (operandSize16 && !rexW) {
        const imm = this.readU16(this.rip); this.rip += 2;
        const sum = ((Number(this.rax) & 0xffff) + imm + cf) & 0xffff;
        this.setReg64(0, (Number(this.rax) & ~0xffff) | sum);
        this.setFlagCF(((Number(this.rax) & 0xffff) + imm + cf) > 0xffff);
      } else {
        const imm = this.readU32(this.rip) | 0; this.rip += 4;
        if (rexW) {
          const r = Number(this.rax) + imm + cf;
          this.setReg64(0, r);
          this.setFlagCF(r >= 0x10000000000000000 || r < 0);
        } else {
          const sum = (this.rax >>> 0) + (imm >>> 0) + cf;
          this.setReg32z(0, sum);
          this.setFlagCF(sum > 0xffffffff);
        }
      }
      return;
    }
    if (op === 0x1c) { // SBB AL, imm8
      const imm = this.readU8(this.rip++);
      const cf = (this.rflags & 1) ? 1 : 0;
      const a = this.rax & 0xff;
      const diff = a - imm - cf;
      this.setReg64(0, (Number(this.rax) & ~0xff) | (diff & 0xff));
      this.setFlagCF(diff < 0);
      this.setFlagZF((diff & 0xff) === 0);
      this.setFlagSF((diff & 0x80) !== 0);
      return;
    }
    if (op === 0x1d) { // SBB AX/EAX/RAX, imm
      const cf = (this.rflags & 1) ? 1 : 0;
      if (operandSize16 && !rexW) {
        const imm = this.readU16(this.rip); this.rip += 2;
        const a = Number(this.rax) & 0xffff;
        const diff = a - imm - cf;
        this.setReg64(0, (Number(this.rax) & ~0xffff) | (diff & 0xffff));
        this.setFlagCF(diff < 0);
      } else {
        const imm = this.readU32(this.rip) | 0; this.rip += 4;
        if (rexW) {
          const r = Number(this.rax) - imm - cf;
          this.setReg64(0, r < 0 ? r + 0x10000000000000000 : r);
          this.setFlagCF(r < 0);
        } else {
          const diff = (this.rax >>> 0) - (imm >>> 0) - cf;
          this.setReg32z(0, diff);
          this.setFlagCF(diff < 0);
        }
      }
      return;
    }
    if (op === 0x29 || op === 0x2b) {
      const m = this.modRM(rex);
      const bits = rexW ? 64 : 32;
      if (op === 0x29) {
        if (bits === 64) {
          const a = toU64Big(this.getMem(m, 64));
          const b = toU64Big(this.reg64(m.reg));
          const r = BigInt.asUintN(64, a - b);
          this.setMem(m, 64, r);
          this.setFlagZF(r === 0n);
          this.setFlagCF(a < b);
          this.setFlagSF(BigInt.asIntN(64, r) < 0n);
          this.setFlagOF(false);
        } else {
          const a = this.getMem(m, 32) >>> 0;
          const b = this.low32(this.reg64(m.reg));
          this.setMem(m, 32, (a - b) >>> 0);
          this.updateFlagsCmp32(a, b);
        }
      } else {
        if (bits === 64) {
          const a = toU64Big(this.reg64(m.reg));
          const b = toU64Big(this.getMem(m, 64));
          const r = BigInt.asUintN(64, a - b);
          this.setReg64(m.reg, r);
          this.setFlagZF(r === 0n);
          this.setFlagCF(a < b);
          this.setFlagSF(BigInt.asIntN(64, r) < 0n);
          this.setFlagOF(false);
        } else {
          const a = this.low32(this.reg64(m.reg));
          const b = this.getMem(m, 32) >>> 0;
          this.setReg32z(m.reg, (a - b) >>> 0);
          this.updateFlagsCmp32(a, b);
        }
      }
      return;
    }
    if (op === 0x21 || op === 0x23) {
      const m = this.modRM(rex);
      const bits = rexW ? 64 : 32;
      if (op === 0x21) {
        const r = bits === 64
          ? alu64And(this.getMem(m, bits), this.reg64(m.reg))
          : (Number(this.getMem(m, bits)) & Number(this.reg64(m.reg))) >>> 0;
        this.setMem(m, bits, r);
        if (bits === 64) this.updateFlagsLogic64(r); else this.updateFlagsLogic32(r);
      } else {
        const r = bits === 64
          ? alu64And(this.reg64(m.reg), this.getMem(m, bits))
          : (Number(this.reg64(m.reg)) & Number(this.getMem(m, bits))) >>> 0;
        if (bits === 32) this.setReg32z(m.reg, r); else this.setReg64(m.reg, r);
        if (bits === 64) this.updateFlagsLogic64(r); else this.updateFlagsLogic32(r);
      }
      return;
    }
    if (op === 0x09 || op === 0x0b) {
      const m = this.modRM(rex);
      const bits = rexW ? 64 : 32;
      if (op === 0x09) {
        const r = bits === 64
          ? alu64Or(this.getMem(m, bits), this.reg64(m.reg))
          : (Number(this.getMem(m, bits)) | Number(this.reg64(m.reg))) >>> 0;
        this.setMem(m, bits, r);
        if (bits === 64) this.updateFlagsLogic64(r); else this.updateFlagsLogic32(r);
      } else {
        const r = bits === 64
          ? alu64Or(this.reg64(m.reg), this.getMem(m, bits))
          : (Number(this.reg64(m.reg)) | Number(this.getMem(m, bits))) >>> 0;
        if (bits === 32) this.setReg32z(m.reg, r); else this.setReg64(m.reg, r);
        if (bits === 64) this.updateFlagsLogic64(r); else this.updateFlagsLogic32(r);
      }
      return;
    }
    if (op === 0x39) {
      const m = this.modRM(rex);
      if (rexW) {
        const a = Number(this.getMem(m, 64));
        const b = Number(this.reg64(m.reg));
        this.setFlagZF(a === b);
        this.setFlagCF(a < b);
        this.setFlagSF(a - b < 0);
        this.setFlagOF(false);
      } else {
        this.updateFlagsCmp32(this.getMem(m, 32) >>> 0, this.low32(this.reg64(m.reg)));
      }
      return;
    }
    if (op === 0x3b) {
      const m = this.modRM(rex);
      if (rexW) {
        const a = Number(this.reg64(m.reg));
        const b = Number(this.getMem(m, 64));
        this.setFlagZF(a === b);
        this.setFlagCF(a < b);
        this.setFlagSF(a - b < 0);
        this.setFlagOF(false);
      } else {
        this.updateFlagsCmp32(this.low32(this.reg64(m.reg)), this.getMem(m, 32) >>> 0);
      }
      return;
    }
    if (op === 0x3d) {
      if (operandSize16 && !rexW) {
        const imm = this.readU16(this.rip); this.rip += 2;
        this.updateFlagsCmp16(Number(this.rax) & 0xffff, imm);
      } else {
        const imm = this.readU32(this.rip); this.rip += 4;
        this.updateFlagsCmp32(this.rax >>> 0, imm);
      }
      return;
    }
    if (op === 0xa8) {
      const imm = this.readU8(this.rip++);
      const v = (this.rax & 0xff) & imm;
      this.setFlagZF(v === 0);
      this.setFlagSF((v & 0x80) !== 0);
      this.setFlagCF(false);
      this.setFlagOF(false);
      return;
    }
    if (op === 0xa9) {
      if (operandSize16 && !rexW) {
        const imm = this.readU16(this.rip); this.rip += 2;
        this.updateFlagsLogic32((Number(this.rax) & imm) & 0xffff);
        return;
      }
      const imm = this.readU32(this.rip); this.rip += 4;
      if (rexW) {
        const v = Number(this.rax) & (imm | 0);
        this.updateFlagsLogic64(v);
      } else {
        this.updateFlagsLogic32((this.rax >>> 0) & imm);
      }
      return;
    }
    if (op === 0x85) {
      const m = this.modRM(rex);
      const bits = rexW ? 64 : 32;
      if (bits === 64) {
        const a = this.reg64(m.reg);
        const b = this.getMem(m, bits);
        // Avoid JS bitwise (&) which coerces to int32 and turns -1ull into 0.
        if (this.isZero64(a) || this.isZero64(b)) this.updateFlagsLogic64(0);
        else if (a === -1 && b === -1) this.updateFlagsLogic64(-1);
        else if (a === -1) this.updateFlagsLogic64(b);
        else if (b === -1) this.updateFlagsLogic64(a);
        else this.updateFlagsLogic64(alu64And(a, b));
      } else {
        const v = (Number(this.reg64(m.reg)) >>> 0) & (Number(this.getMem(m, bits)) >>> 0);
        this.updateFlagsLogic32(v);
      }
      return;
    }
    if (op === 0x84) {
      const m = this.modRM(rex);
      const v = (this.getMem(m, 8) & (this.reg64(m.reg) & 0xff));
      this.setFlagZF(v === 0);
      this.setFlagSF((v << 24) >> 24 < 0);
      this.setFlagCF(false);
      this.setFlagOF(false);
      return;
    }

    if (op === 0x83) {
      const m = this.modRM(rex);
      const imm8 = this.readU8(this.rip++) << 24 >> 24;
      const bits = rexW ? 64 : (operandSize16 ? 16 : 32);
      const imm = bits === 16 ? (imm8 << 16 >> 16) : imm8;
      if (bits === 64) {
        const cur = this.getMem(m, 64);
        const cf = (this.rflags & 1) ? 1 : 0;
        if (m.reg === 0) {
          const r = alu64Add(cur, imm);
          this.setMem(m, 64, r);
          this.setFlagZF(this.isZero64(r));
          this.setFlagSF(BigInt.asIntN(64, toU64Big(r)) < 0n);
          this.setFlagCF(toU64Big(r) < toU64Big(cur)); // wrap means carry for add... actually add carry is sum > max
          {
            const sum = toU64Big(cur) + BigInt.asUintN(64, BigInt(imm | 0));
            this.setFlagCF(sum > 0xffffffffffffffffn);
          }
          this.setFlagOF(false);
        } else if (m.reg === 1) {
          const r = alu64Or(cur, imm);
          this.setMem(m, 64, r);
          this.updateFlagsLogic64(r);
        } else if (m.reg === 2) this.setMem(m, 64, alu64Add(cur, imm + cf));
        else if (m.reg === 3) this.setMem(m, 64, alu64Sub(cur, imm + cf));
        else if (m.reg === 4) {
          const r = alu64And(cur, imm);
          this.setMem(m, 64, r);
          this.updateFlagsLogic64(r);
        } else if (m.reg === 5) {
          const a = toU64Big(cur);
          const b = BigInt.asUintN(64, BigInt(imm | 0));
          const r = BigInt.asUintN(64, a - b);
          this.setMem(m, 64, r);
          this.setFlagZF(r === 0n);
          this.setFlagCF(a < b);
          this.setFlagSF(BigInt.asIntN(64, r) < 0n);
          this.setFlagOF(false);
        } else if (m.reg === 6) {
          const r = alu64Xor(cur, imm);
          this.setMem(m, 64, r);
          this.updateFlagsLogic64(r);
        } else if (m.reg === 7) {
          const a = toU64Big(cur);
          const b = BigInt.asUintN(64, BigInt(imm | 0));
          this.setFlagZF(a === b);
          this.setFlagCF(a < b);
          this.setFlagSF(BigInt.asIntN(64, a - b) < 0n);
          this.setFlagOF(false);
        }
        return;
      }
      const cur = Number(this.getMem(m, bits));
      const cf = (this.rflags & 1) ? 1 : 0;
      if (m.reg === 0) {
        if (bits === 16) {
          const sum = (cur & 0xffff) + (imm & 0xffff);
          this.setMem(m, 16, sum & 0xffff);
          this.setFlagZF((sum & 0xffff) === 0);
          this.setFlagCF(sum > 0xffff);
          this.setFlagSF(((sum & 0xffff) << 16) >> 16 < 0);
        } else {
          const sum = (cur >>> 0) + (imm | 0);
          this.setMem(m, bits, sum >>> 0);
          this.setFlagZF((sum >>> 0) === 0);
          this.setFlagCF(sum > 0xffffffff);
          this.setFlagSF((sum | 0) < 0);
        }
        this.setFlagOF(false);
      } else if (m.reg === 1) {
        const r = bits === 16 ? (cur | imm) & 0xffff : (cur | imm) >>> 0;
        this.setMem(m, bits, r);
        this.updateFlagsLogic32(r);
      } else if (m.reg === 2) { // ADC
        if (bits === 32) {
          const sum = (cur >>> 0) + (imm >>> 0) + cf;
          this.setMem(m, bits, sum >>> 0);
          this.setFlagCF(sum > 0xffffffff);
          this.setFlagZF((sum >>> 0) === 0);
        } else {
          const sum = (cur & 0xffff) + (imm & 0xffff) + cf;
          this.setMem(m, 16, sum & 0xffff);
          this.setFlagCF(sum > 0xffff);
          this.setFlagZF((sum & 0xffff) === 0);
        }
      } else if (m.reg === 3) { // SBB
        if (bits === 32) {
          const diff = (cur >>> 0) - (imm >>> 0) - cf;
          this.setMem(m, bits, diff >>> 0);
          this.setFlagCF(diff < 0);
          this.setFlagZF((diff >>> 0) === 0);
        } else {
          const diff = (cur & 0xffff) - (imm & 0xffff) - cf;
          this.setMem(m, 16, diff & 0xffff);
          this.setFlagCF(diff < 0);
          this.setFlagZF((diff & 0xffff) === 0);
        }
      }
      else if (m.reg === 4) {
        const r = bits === 16 ? (cur & imm) & 0xffff : (cur & imm) >>> 0;
        this.setMem(m, bits, r);
        this.updateFlagsLogic32(r);
      }
      else if (m.reg === 5) {
        if (bits === 16) {
          this.setMem(m, 16, (cur - imm) & 0xffff);
          this.updateFlagsCmp16(cur, imm);
        } else {
          this.setMem(m, bits, (cur - imm) >>> 0);
          this.updateFlagsCmp32(cur >>> 0, imm >>> 0);
        }
      }
      else if (m.reg === 6) {
        const r = bits === 16 ? (cur ^ imm) & 0xffff : (cur ^ imm) >>> 0;
        this.setMem(m, bits, r);
        this.updateFlagsLogic32(r);
      }
      else if (m.reg === 7) {
        if (bits === 16) this.updateFlagsCmp16(cur, imm);
        else this.updateFlagsCmp32(cur >>> 0, imm >>> 0);
      }
      return;
    }
    if (op === 0x81) {
      const m = this.modRM(rex);
      // 66 81 /r: r/m16, imm16 — must not read imm32 or the next insn is consumed.
      const bits = rexW ? 64 : (operandSize16 ? 16 : 32);
      let imm;
      let immS;
      if (bits === 16) {
        imm = this.readU16(this.rip); this.rip += 2;
        immS = (imm << 16) >> 16;
      } else {
        imm = this.readU32(this.rip); this.rip += 4;
        immS = imm | 0;
      }
      if (bits === 64) {
        const cur = this.getMem(m, 64);
        const cf = (this.rflags & 1) ? 1 : 0;
        if (m.reg === 0) this.setMem(m, 64, alu64Add(cur, immS));
        else if (m.reg === 1) {
          const r = alu64Or(cur, immS);
          this.setMem(m, 64, r);
          this.updateFlagsLogic64(r);
        } else if (m.reg === 2) this.setMem(m, 64, alu64Add(cur, immS + cf));
        else if (m.reg === 3) this.setMem(m, 64, alu64Sub(cur, immS + cf));
        else if (m.reg === 4) {
          const r = alu64And(cur, immS);
          this.setMem(m, 64, r);
          this.updateFlagsLogic64(r);
        } else if (m.reg === 5) {
          const a = toU64Big(cur);
          const b = BigInt.asUintN(64, BigInt(immS));
          const r = BigInt.asUintN(64, a - b);
          this.setMem(m, 64, r);
          this.setFlagZF(r === 0n);
          this.setFlagCF(a < b);
          this.setFlagSF(BigInt.asIntN(64, r) < 0n);
          this.setFlagOF(false);
        } else if (m.reg === 6) {
          const r = alu64Xor(cur, immS);
          this.setMem(m, 64, r);
          this.updateFlagsLogic64(r);
        } else if (m.reg === 7) {
          const a = toU64Big(cur);
          const b = BigInt.asUintN(64, BigInt(immS));
          this.setFlagZF(a === b);
          this.setFlagCF(a < b);
          this.setFlagSF(BigInt.asIntN(64, a - b) < 0n);
          this.setFlagOF(false);
        }
        return;
      }
      const cur = Number(this.getMem(m, bits));
      const cf = (this.rflags & 1) ? 1 : 0;
      if (m.reg === 0) {
        if (bits === 16) this.setMem(m, 16, (cur + immS) & 0xffff);
        else this.setMem(m, bits, (cur + imm) >>> 0);
      } else if (m.reg === 1) {
        const r = bits === 16 ? (cur | imm) & 0xffff : (cur | imm) >>> 0;
        this.setMem(m, bits, r);
        this.updateFlagsLogic32(r);
      } else if (m.reg === 4) {
        const r = bits === 16 ? (cur & imm) & 0xffff : (cur & imm) >>> 0;
        this.setMem(m, bits, r);
        this.updateFlagsLogic32(r);
      } else if (m.reg === 6) {
        const r = bits === 16 ? (cur ^ imm) & 0xffff : (cur ^ imm) >>> 0;
        this.setMem(m, bits, r);
        this.updateFlagsLogic32(r);
      } else if (m.reg === 2) {
        if (bits === 32) {
          const sum = (cur >>> 0) + (imm >>> 0) + cf;
          this.setMem(m, bits, sum >>> 0);
          this.setFlagCF(sum > 0xffffffff);
        } else {
          const sum = (cur & 0xffff) + (imm & 0xffff) + cf;
          this.setMem(m, 16, sum & 0xffff);
          this.setFlagCF(sum > 0xffff);
        }
      } else if (m.reg === 3) {
        if (bits === 32) {
          const diff = (cur >>> 0) - (imm >>> 0) - cf;
          this.setMem(m, bits, diff >>> 0);
          this.setFlagCF(diff < 0);
        } else {
          const diff = (cur & 0xffff) - (imm & 0xffff) - cf;
          this.setMem(m, 16, diff & 0xffff);
          this.setFlagCF(diff < 0);
        }
      }
      else if (m.reg === 5) {
        if (bits === 16) {
          this.setMem(m, 16, (cur - immS) & 0xffff);
          this.updateFlagsCmp16(cur, immS);
        } else {
          this.setMem(m, bits, (cur - imm) >>> 0);
          this.updateFlagsCmp32(cur >>> 0, imm >>> 0);
        }
      }
      else if (m.reg === 7) {
        if (bits === 16) this.updateFlagsCmp16(cur, imm);
        else this.updateFlagsCmp32(cur >>> 0, imm);
      }
      return;
    }
    if (op === 0x80 || op === 0x82) {
      const m = this.modRM(rex);
      const imm = this.readU8(this.rip++);
      const cur = this.getMem(m, 8);
      if (m.reg === 0) this.setMem(m, 8, (cur + imm) & 0xff);
      else if (m.reg === 4) this.setMem(m, 8, cur & imm);
      else if (m.reg === 5) this.setMem(m, 8, (cur - imm) & 0xff);
      else if (m.reg === 7) this.updateFlagsCmp8(cur, imm);
      return;
    }

    if (op === 0x04) {
      const imm = this.readU8(this.rip++);
      this.setReg64(0, (Number(this.rax) & ~0xff) | (((this.rax & 0xff) + imm) & 0xff));
      return;
    }
    if (op === 0x05) {
      if (operandSize16 && !rexW) {
        const imm = this.readU16(this.rip); this.rip += 2;
        const r = ((Number(this.rax) & 0xffff) + imm) & 0xffff;
        this.setReg64(0, (Number(this.rax) & ~0xffff) | r);
      } else {
        const imm = this.readU32(this.rip); this.rip += 4;
        if (rexW) this.setReg64(0, alu64Add(this.rax, imm | 0));
        else this.setReg32z(0, (Number(this.rax) + imm) >>> 0);
      }
      return;
    }
    if (op === 0x00 || op === 0x02) {
      const m = this.modRM(rex);
      if (op === 0x00) this.setMem(m, 8, (this.getMem(m, 8) + (this.reg64(m.reg) & 0xff)) & 0xff);
      else this.setReg64(m.reg, (Number(this.reg64(m.reg)) & ~0xff) | (((this.reg64(m.reg) & 0xff) + this.getMem(m, 8)) & 0xff));
      return;
    }
    if (op === 0x08 || op === 0x0a) {
      const m = this.modRM(rex);
      if (op === 0x08) {
        const r = (this.getMem(m, 8) | (this.reg64(m.reg) & 0xff)) & 0xff;
        this.setMem(m, 8, r);
        this.updateFlagsLogic32(r);
      } else {
        const r = ((this.reg64(m.reg) & 0xff) | this.getMem(m, 8)) & 0xff;
        this.setReg64(m.reg, (Number(this.reg64(m.reg)) & ~0xff) | r);
        this.updateFlagsLogic32(r);
      }
      return;
    }
    if (op === 0x20 || op === 0x22) {
      const m = this.modRM(rex);
      if (op === 0x20) {
        const r = this.getMem(m, 8) & (this.reg64(m.reg) & 0xff);
        this.setMem(m, 8, r);
        this.updateFlagsLogic32(r);
      } else {
        const r = (this.reg64(m.reg) & 0xff) & this.getMem(m, 8);
        this.setReg64(m.reg, (Number(this.reg64(m.reg)) & ~0xff) | r);
        this.updateFlagsLogic32(r);
      }
      return;
    }
    if (op === 0x28 || op === 0x2a) {
      const m = this.modRM(rex);
      if (op === 0x28) this.setMem(m, 8, (this.getMem(m, 8) - (this.reg64(m.reg) & 0xff)) & 0xff);
      else this.setReg64(m.reg, (Number(this.reg64(m.reg)) & ~0xff) | (((this.reg64(m.reg) & 0xff) - this.getMem(m, 8)) & 0xff));
      return;
    }
    if (op === 0x30 || op === 0x32) {
      const m = this.modRM(rex);
      if (op === 0x30) {
        const r = (this.getMem(m, 8) ^ (this.reg64(m.reg) & 0xff)) & 0xff;
        this.setMem(m, 8, r);
        this.updateFlagsLogic32(r);
      } else {
        const r = ((this.reg64(m.reg) & 0xff) ^ this.getMem(m, 8)) & 0xff;
        this.setReg64(m.reg, (Number(this.reg64(m.reg)) & ~0xff) | r);
        this.updateFlagsLogic32(r);
      }
      return;
    }
    if (op === 0x38 || op === 0x3a) {
      const m = this.modRM(rex);
      if (op === 0x38) this.updateFlagsCmp8(this.getMem(m, 8), this.reg64(m.reg) & 0xff);
      else this.updateFlagsCmp8(this.reg64(m.reg) & 0xff, this.getMem(m, 8));
      return;
    }
    if (op === 0x2d) {
      if (operandSize16 && !rexW) {
        const imm = this.readU16(this.rip); this.rip += 2;
        const r = ((Number(this.rax) & 0xffff) - imm) & 0xffff;
        this.setReg64(0, (Number(this.rax) & ~0xffff) | r);
      } else {
        const imm = this.readU32(this.rip); this.rip += 4;
        if (rexW) this.setReg64(0, alu64Sub(this.rax, imm | 0));
        else this.setReg32z(0, (Number(this.rax) - imm) >>> 0);
      }
      return;
    }
    if (op === 0x25) {
      if (operandSize16 && !rexW) {
        const imm = this.readU16(this.rip); this.rip += 2;
        const r = (Number(this.rax) & imm) & 0xffff;
        this.setReg64(0, (Number(this.rax) & ~0xffff) | r);
        this.updateFlagsLogic32(r);
      } else {
        const imm = this.readU32(this.rip); this.rip += 4;
        const r = (this.rax & imm) >>> 0;
        this.setReg32z(0, r);
        this.updateFlagsLogic32(r);
      }
      return;
    }
    if (op === 0x24) {
      const imm = this.readU8(this.rip++);
      const r = (this.rax & imm) & 0xff;
      this.setReg64(0, (Number(this.rax) & ~0xff) | r);
      this.updateFlagsLogic32(r);
      return;
    }
    if (op === 0x0c) {
      const imm = this.readU8(this.rip++);
      const r = (this.rax | imm) & 0xff;
      this.setReg64(0, (Number(this.rax) & ~0xff) | r);
      this.updateFlagsLogic32(r);
      return;
    }
    if (op === 0x0d) {
      if (operandSize16 && !rexW) {
        const imm = this.readU16(this.rip); this.rip += 2;
        const r = ((Number(this.rax) & 0xffff) | imm) & 0xffff;
        this.setReg64(0, (Number(this.rax) & ~0xffff) | r);
        this.updateFlagsLogic32(r);
      } else {
        const imm = this.readU32(this.rip); this.rip += 4;
        const r = (this.rax | imm) >>> 0;
        this.setReg32z(0, r);
        this.updateFlagsLogic32(r);
      }
      return;
    }
    if (op === 0x34) {
      // XOR AL, imm8
      const imm = this.readU8(this.rip++);
      const r = ((this.rax & 0xff) ^ imm) & 0xff;
      this.setReg64(0, (Number(this.rax) & ~0xff) | r);
      this.updateFlagsLogic32(r);
      return;
    }
    if (op === 0x35) {
      // XOR EAX/RAX, imm16/imm32
      if (operandSize16 && !rexW) {
        const imm = this.readU16(this.rip); this.rip += 2;
        const r = ((Number(this.rax) & 0xffff) ^ imm) & 0xffff;
        this.setReg64(0, (Number(this.rax) & ~0xffff) | r);
        this.updateFlagsLogic32(r);
      } else {
        const imm = this.readU32(this.rip); this.rip += 4;
        if (rexW) {
          const r = BigInt.asUintN(64, toU64Big(this.rax) ^ BigInt.asIntN(32, BigInt(imm)));
          this.setReg64(0, r);
          this.updateFlagsLogic64(r);
        } else {
          const r = (Number(this.rax) ^ imm) >>> 0;
          this.setReg32z(0, r);
          this.updateFlagsLogic32(r);
        }
      }
      return;
    }

    // Shifts/rotates via C0/C1/D0/D1/D2/D3 (SHL/SHR/SAR + ROL/ROR)
    if (op === 0xc0 || op === 0xc1 || op === 0xd0 || op === 0xd1 || op === 0xd2 || op === 0xd3) {
      const m = this.modRM(rex);
      const bits = (op === 0xc0 || op === 0xd0 || op === 0xd2) ? 8 : (rexW ? 64 : 32);
      let count = 1;
      if (op === 0xc0 || op === 0xc1) count = this.readU8(this.rip++);
      else if (op === 0xd2 || op === 0xd3) count = this.rcx & 0xff;
      const mask = bits === 64 ? 63 : 31;
      count &= mask;
      const width = BigInt(bits);
      const umask = (1n << width) - 1n;
      const srcRaw = this.getMem(m, bits);
      let u;
      if (typeof srcRaw === "bigint") u = BigInt.asUintN(bits, srcRaw);
      else if (srcRaw === -1 && bits === 64) u = umask;
      else u = BigInt.asUintN(bits, BigInt(Math.trunc(Number(srcRaw))));
      const kind = m.reg; // 0 ROL, 1 ROR, 2 RCL, 3 RCR, 4 SHL, 5 SHR, 7 SAR
      if (count === 0) {
        // x86: count 0 leaves flags unchanged; still write back (no-op value)
        if (bits === 64) this.setMem(m, bits, u === umask ? -1 : (u > BigInt(Number.MAX_SAFE_INTEGER) ? u : Number(u)));
        else this.setMem(m, bits, Number(u));
        return;
      }
      let result = u;
      let cf = (this.rflags & 1) !== 0;
      if (kind === 4 || kind === 6) {
        // SHL / SAL
        if (count > 0) {
          cf = ((u >> (width - BigInt(count))) & 1n) === 1n;
          result = (u << BigInt(count)) & umask;
        }
      } else if (kind === 5) {
        // SHR
        if (count > 0) {
          cf = ((u >> BigInt(count - 1)) & 1n) === 1n;
          result = u >> BigInt(count);
        }
      } else if (kind === 7) {
        // SAR
        if (count > 0) {
          cf = ((u >> BigInt(count - 1)) & 1n) === 1n;
          const signed = BigInt.asIntN(bits, u);
          result = BigInt.asUintN(bits, signed >> BigInt(count));
        }
      } else if (kind === 0) {
        // ROL
        if (count > 0) {
          const c = BigInt(count);
          result = ((u << c) | (u >> (width - c))) & umask;
          cf = (result & 1n) === 1n;
        }
      } else if (kind === 1) {
        // ROR
        if (count > 0) {
          const c = BigInt(count);
          result = ((u >> c) | (u << (width - c))) & umask;
          cf = ((result >> (width - 1n)) & 1n) === 1n;
        }
      } else if (kind === 2 || kind === 3) {
        // RCL / RCR — include CF in the rotation
        if (count > 0) {
          const c = count % (bits + 1);
          let val = u;
          let carry = cf ? 1n : 0n;
          for (let i = 0; i < c; i++) {
            if (kind === 2) {
              const newCf = (val >> (width - 1n)) & 1n;
              val = ((val << 1n) | carry) & umask;
              carry = newCf;
            } else {
              const newCf = val & 1n;
              val = (val >> 1n) | (carry << (width - 1n));
              carry = newCf;
            }
          }
          result = val;
          cf = carry === 1n;
        }
      }
      if (bits === 64) this.setMem(m, bits, result === umask ? -1 : (result > BigInt(Number.MAX_SAFE_INTEGER) ? result : Number(result)));
      else this.setMem(m, bits, Number(result));
      if (count > 0) {
        this.setFlagCF(cf);
        this.setFlagZF(result === 0n);
        this.setFlagSF(((result >> (width - 1n)) & 1n) === 1n);
        if (count === 1) {
          if (kind === 4 || kind === 6) {
            // OF = MSB(result) XOR CF
            const msb = ((result >> (width - 1n)) & 1n) === 1n;
            this.setFlagOF(msb !== cf);
          } else if (kind === 5 || kind === 7) {
            // SHR: OF = original MSB; SAR: OF = 0
            this.setFlagOF(kind === 5 ? ((u >> (width - 1n)) & 1n) === 1n : false);
          } else if (kind === 0 || kind === 2) {
            const msb = ((result >> (width - 1n)) & 1n) === 1n;
            this.setFlagOF(msb !== cf);
          } else {
            const b0 = ((result >> (width - 1n)) & 1n) === 1n;
            const b1 = ((result >> (width - 2n)) & 1n) === 1n;
            this.setFlagOF(b0 !== b1);
          }
        } else {
          this.setFlagOF(false);
        }
      }
      return;
    }

    if (op === 0x69 || op === 0x6b) {
      // IMUL r, r/m, imm — 64-bit when REX.W (hash_one_uint64 / murmur use this)
      const m = this.modRM(rex);
      const bits = rexW ? 64 : (operandSize16 ? 16 : 32);
      let imm;
      if (op === 0x6b) imm = this.readU8(this.rip++) << 24 >> 24;
      else {
        imm = this.readU32(this.rip) | 0;
        this.rip += 4;
      }
      if (bits === 64) {
        const a = BigInt.asIntN(64, toU64Big(this.getMem(m, 64)));
        const b = BigInt(imm | 0); // imm32 sign-extended
        this.setReg64(m.reg, BigInt.asUintN(64, a * b));
      } else if (bits === 16) {
        const src = this.getMem(m, 16) & 0xffff;
        const p = (Math.imul(src << 16 >> 16, imm << 16 >> 16) & 0xffff);
        this.setReg64(m.reg, (Number(this.reg64(m.reg)) & ~0xffff) | p);
      } else {
        const src = this.getMem(m, 32) | 0;
        this.setReg32z(m.reg, Math.imul(src, imm | 0));
      }
      return;
    }

    if (op === 0xff) {
      const m = this.modRM(rex);
      if (m.reg === 0) { // INC
        const bits = rexW ? 64 : 32;
        if (bits === 64) {
          this.setMem(m, 64, alu64Add(this.getMem(m, 64), 1));
        } else {
          const v = (Number(this.getMem(m, 32)) + 1) >>> 0;
          this.setMem(m, 32, v);
        }
        return;
      }
      if (m.reg === 1) {
        const bits = rexW ? 64 : 32;
        if (bits === 64) {
          this.setMem(m, 64, alu64Sub(this.getMem(m, 64), 1));
        } else {
          const v = (Number(this.getMem(m, 32)) - 1) >>> 0;
          this.setMem(m, 32, v);
        }
        return;
      }
      if (m.reg === 2) { this.jumpToTarget(this.getMem(m, 64), true); return; }
      if (m.reg === 3) { // CALL m16:32/64 — treat as near call through first qword
        this.jumpToTarget(this.getMem(m, 64), true); return;
      }
      if (m.reg === 4) { this.jumpToTarget(this.getMem(m, 64), false); return; }
      if (m.reg === 5) { // JMP m16:32/64
        this.jumpToTarget(this.getMem(m, 64), false); return;
      }
      if (m.reg === 6) { this.push64(this.getMem(m, 64)); return; }
      return; // /7 unused — don't throw
    }

    if (op === 0x3c) {
      const imm = this.readU8(this.rip++);
      this.updateFlagsCmp8(this.rax & 0xff, imm);
      return;
    }

    if (op === 0xf6) {
      const m = this.modRM(rex);
      const get8 = () => this.getMem(m, 8);
      const set8 = (v) => this.setMem(m, 8, v);
      if (m.reg === 0 || m.reg === 1) {
        const imm = this.readU8(this.rip++);
        const v = get8() & imm;
        this.setFlagZF(v === 0);
        this.setFlagSF((v & 0x80) !== 0);
        this.setFlagCF(false);
        this.setFlagOF(false);
        return;
      }
      if (m.reg === 2) { set8(~get8()); return; }
      if (m.reg === 3) { const a = get8(); set8(-a); this.setFlagZF(a === 0); return; }
      if (m.reg === 4) {
        const p = (this.rax & 0xff) * get8();
        this.setReg64(0, (Number(this.rax) & ~0xffff) | (p & 0xffff));
        return;
      }
      if (m.reg === 6) {
        const d = get8();
        if (!d) return;
        const n = this.rax & 0xffff;
        this.setReg64(0, (Number(this.rax) & ~0xffff) | (((n / d) & 0xff) | (((n % d) & 0xff) << 8)));
        return;
      }
    }

    if (op === 0xf7) {
      const m = this.modRM(rex);
      const bits = rexW ? 64 : 32;
      // /0 TEST, /1 TEST (alias)
      if (m.reg === 0 || m.reg === 1) {
        // TEST r/m, imm32 (imm sign-extended for 64-bit)
        const imm32 = this.readU32(this.rip); this.rip += 4;
        if (rexW) {
          const imm = BigInt.asIntN(32, BigInt(imm32));
          const v = BigInt.asUintN(64, BigInt(this.getMem(m, 64)) & BigInt.asUintN(64, imm));
          this.setFlagZF(v === 0n);
          this.setFlagSF(Boolean(v >> 63n));
          this.setFlagCF(false);
          this.setFlagOF(false);
        } else {
          const v = (this.getMem(m, 32) & imm32) >>> 0;
          this.updateFlagsLogic32(v);
        }
        return;
      }
      if (m.reg === 2) { // NOT
        this.setMem(m, bits, bits === 32
          ? (~Number(this.getMem(m, 32))) >>> 0
          : BigInt.asUintN(64, ~BigInt(this.getMem(m, 64))));
        return;
      }
      if (m.reg === 3) { // NEG
        const v = Number(this.getMem(m, bits));
        this.setMem(m, bits, bits === 32 ? (-v) >>> 0 : BigInt.asIntN(64, -BigInt(this.getMem(m, 64))));
        this.setFlagZF(v === 0);
        return;
      }
      if (m.reg === 4) { // MUL
        if (rexW) {
          const a = toU64Big(this.reg64(0));
          const b = toU64Big(this.getMem(m, 64));
          const p = a * b;
          this.setReg64(0, p & 0xffffffffffffffffn);
          this.setReg64(2, p >> 64n);
        } else {
          const a = this.rax >>> 0;
          const b = this.getMem(m, 32) >>> 0;
          const p = BigInt(a) * BigInt(b);
          this.setReg32z(0, Number(p & 0xffffffffn));
          this.setReg32z(2, Number((p >> 32n) & 0xffffffffn));
        }
        return;
      }
      if (m.reg === 5) { // IMUL
        if (rexW) {
          const a = BigInt.asIntN(64, toU64Big(this.reg64(0)));
          const b = BigInt.asIntN(64, toU64Big(this.getMem(m, 64)));
          const p = a * b;
          this.setReg64(0, BigInt.asUintN(64, p));
          this.setReg64(2, BigInt.asUintN(64, p >> 64n));
        } else {
          const a = (this.rax << 0) >> 0;
          const b = (this.getMem(m, 32) << 0) >> 0;
          const p = BigInt(a) * BigInt(b);
          this.setReg32z(0, Number(p & 0xffffffffn));
          this.setReg32z(2, Number((p >> 32n) & 0xffffffffn));
        }
        return;
      }
      if (m.reg === 6) { // DIV
        if (rexW) {
          const d = toU64Big(this.getMem(m, 64));
          if (!d) return;
          const n = (toU64Big(this.reg64(2)) << 64n) | toU64Big(this.reg64(0));
          this.setReg64(0, n / d);
          this.setReg64(2, n % d);
        } else {
          const d = this.getMem(m, 32) >>> 0;
          if (!d) return;
          const n = (BigInt(this.rdx >>> 0) << 32n) | BigInt(this.rax >>> 0);
          this.setReg32z(0, Number(n / BigInt(d)));
          this.setReg32z(2, Number(n % BigInt(d)));
        }
        return;
      }
      if (m.reg === 7) { // IDIV
        if (rexW) {
          const d = BigInt.asIntN(64, BigInt(this.getMem(m, 64)));
          if (!d) return;
          const hi = BigInt.asIntN(64, BigInt(this.reg64(2)));
          const lo = BigInt.asUintN(64, BigInt(this.reg64(0)));
          const n = (hi << 64n) | lo;
          this.setReg64(0, Number(BigInt.asUintN(64, n / d)));
          this.setReg64(2, Number(BigInt.asUintN(64, n % d)));
        } else {
          const d = (this.getMem(m, 32) << 0) >> 0;
          if (!d) return;
          let n = (BigInt(this.rdx >>> 0) << 32n) | BigInt(this.rax >>> 0);
          n = BigInt.asIntN(64, n);
          this.setReg32z(0, Number(BigInt.asUintN(32, n / BigInt(d))));
          this.setReg32z(2, Number(BigInt.asUintN(32, n % BigInt(d))));
        }
        return;
      }
    }

    if (op === 0xa1) {
      // mov eax/rax, moffs — rare in PIC64; treat as absolute guest
      const abs = rexW ? this.readU64(this.rip) : this.readU32(this.rip);
      this.rip += rexW ? 8 : 4;
      if (rexW) this.setReg64(0, this.readU64(abs));
      else this.setReg32z(0, this.readU32(abs));
      return;
    }
    if (op === 0xa3) {
      const abs = rexW ? this.readU64(this.rip) : this.readU32(this.rip);
      this.rip += rexW ? 8 : 4;
      if (rexW) this.writeU64(abs, this.rax);
      else this.writeU32(abs, this.rax);
      return;
    }

    if (op === 0x0f) {
      const op2 = this.readU8(this.rip++);
      // UD2 — deliberate undefined insn (assert/noreturn fallthrough)
      if (op2 === 0x0b) {
        this.halted = true;
        this.output.push(`[ud2 @ 0x${(Number(this.rip) - 2).toString(16)}]\n`);
        return;
      }
      // CPUID
      if (op2 === 0xa2) {
        this.execCpuid();
        return;
      }
      // POPCNT r, r/m — F3 0F B8 (Godot HashMap / bitset; we advertise it in CPUID)
      if (op2 === 0xb8 && repZ) {
        const m = this.modRM(rex);
        const bits = rexW ? 64 : 32;
        let v = bits === 64 ? toU64Big(this.getMem(m, 64)) : BigInt(this.getMem(m, 32) >>> 0);
        if (bits === 64) v &= 0xffffffffffffffffn;
        else v &= 0xffffffffn;
        let count = 0;
        while (v !== 0n) {
          if (v & 1n) count++;
          v >>= 1n;
        }
        if (bits === 64) this.setReg64(m.reg, count);
        else this.setReg32z(m.reg, count);
        this.setFlagZF(count === 0);
        this.setFlagCF(false);
        this.setFlagOF(false);
        this.setFlagSF(false);
        return;
      }
      // BT/BTS/BTR/BTC r/m, imm8
      if (op2 === 0xba) {
        const m = this.modRM(rex);
        const imm = this.readU8(this.rip++) & (rexW ? 63 : 31);
        const bits = rexW ? 64 : 32;
        const v = Number(this.getMem(m, bits));
        const mask = bits === 64 ? (2 ** imm) : (1 << imm);
        // For Number, bit ops only work to 32; use BigInt for 64
        let val = bits === 64 ? BigInt(Math.trunc(v)) : BigInt(v >>> 0);
        const bit = (val >> BigInt(imm)) & 1n;
        this.setFlagCF(bit !== 0n);
        if (m.reg === 5) { // BTS
          val |= 1n << BigInt(imm);
          this.setMem(m, bits, bits === 64 ? Number(val) : Number(val & 0xffffffffn));
        } else if (m.reg === 6) { // BTR
          val &= ~(1n << BigInt(imm));
          this.setMem(m, bits, bits === 64 ? Number(val) : Number(val & 0xffffffffn));
        } else if (m.reg === 7) { // BTC
          val ^= 1n << BigInt(imm);
          this.setMem(m, bits, bits === 64 ? Number(val) : Number(val & 0xffffffffn));
        }
        // reg 4 = BT (test only)
        void mask;
        return;
      }
      // BT/BTS/BTR/BTC r/m, r
      if (op2 === 0xa3 || op2 === 0xab || op2 === 0xb3 || op2 === 0xbb) {
        const m = this.modRM(rex);
        const bits = rexW ? 64 : 32;
        const bitIdx = Number(this.reg64(m.reg)) & (bits === 64 ? 63 : 31);
        let val = bits === 64 ? BigInt(Math.trunc(Number(this.getMem(m, bits)))) : BigInt(this.getMem(m, bits) >>> 0);
        const bit = (val >> BigInt(bitIdx)) & 1n;
        this.setFlagCF(bit !== 0n);
        if (op2 === 0xab) val |= 1n << BigInt(bitIdx);       // BTS
        else if (op2 === 0xb3) val &= ~(1n << BigInt(bitIdx)); // BTR
        else if (op2 === 0xbb) val ^= 1n << BigInt(bitIdx);    // BTC
        if (op2 !== 0xa3) {
          this.setMem(m, bits, bits === 64 ? Number(val) : Number(val & 0xffffffffn));
        }
        return;
      }
      // endbr64: F3 0F 1E FA — f3 already stripped, so 1E FA
      if (op2 === 0x1e) {
        this.modRM(rex); // consume
        return;
      }
      if (op2 === 0x1f) {
        this.modRM(rex);
        return;
      }
      if (op2 >= 0x80 && op2 <= 0x8f) {
        const rel = this.readU32(this.rip) | 0; this.rip += 4;
        if (this.condJump(op2)) this.rip = Number(this.rip) + rel;
        return;
      }
      if (op2 === 0xb6 || op2 === 0xb7 || op2 === 0xbe || op2 === 0xbf) {
        const m = this.modRM(rex);
        let v = this.getMem(m, op2 === 0xb7 || op2 === 0xbf ? 16 : 8);
        if (op2 === 0xbe) v = (v << 24) >> 24;
        if (op2 === 0xbf) v = (v << 16) >> 16;
        if (rexW) this.setReg64(m.reg, v >>> 0);
        else this.setReg32z(m.reg, v >>> 0);
        return;
      }
      // BSF / TZCNT (F3 0F BC) and BSR / LZCNT (F3 0F BD)
      if (op2 === 0xbc || op2 === 0xbd) {
        const m = this.modRM(rex);
        const bits = rexW ? 64 : 32;
        let v = bits === 64
          ? BigInt(Math.trunc(Number(this.getMem(m, 64)))) & 0xffffffffffffffffn
          : BigInt(this.getMem(m, 32) >>> 0);
        const tzcnt = repZ && op2 === 0xbc;
        const lzcnt = repZ && op2 === 0xbd;
        if (v === 0n) {
          this.setFlagZF(true);
          if (tzcnt || lzcnt) {
            // TZCNT/LZCNT on zero → operand size; CF=1
            if (bits === 64) this.setReg64(m.reg, bits);
            else this.setReg32z(m.reg, bits);
            this.setFlagCF(true);
          } else {
            // BSF/BSR on zero: dest undefined — leave it; ZF=1
            this.setFlagCF(false);
          }
          this.setFlagOF(false);
          this.setFlagSF(false);
          return;
        }
        this.setFlagZF(false);
        this.setFlagCF(false);
        let idx = 0;
        if (op2 === 0xbc) {
          // BSF / TZCNT — index of least significant set bit
          let t = v;
          while ((t & 1n) === 0n) { t >>= 1n; idx++; }
        } else if (lzcnt) {
          // LZCNT — leading zeros
          idx = bits;
          let t = v;
          while (t !== 0n) { t >>= 1n; idx--; }
        } else {
          // BSR — index of most significant set bit
          let t = v;
          while (t !== 0n) { t >>= 1n; idx++; }
          idx--;
        }
        if (bits === 64) this.setReg64(m.reg, idx);
        else this.setReg32z(m.reg, idx);
        this.setFlagOF(false);
        this.setFlagSF(false);
        return;
      }
      if (op2 >= 0x90 && op2 <= 0x9f) {
        const m = this.modRM(rex);
        const val = this.condJump(0x70 | (op2 & 0xf)) ? 1 : 0;
        this.setMem(m, 8, val);
        return;
      }
      if (op2 === 0xb0 || op2 === 0xb1) {
        // CMPXCHG r/m8/r/m32/64, r — used by SafeRefCount / StringName interning
        const m = this.modRM(rex);
        const bits = op2 === 0xb0 ? 8 : rexW ? 64 : 32;
        if (bits === 64) {
          const memv = toU64Big(this.getMem(m, 64));
          const acc = toU64Big(this.rax);
          if (memv === acc) {
            this.setMem(m, 64, this.reg64(m.reg));
            this.setFlagZF(true);
          } else {
            this.setReg64(0, memv);
            this.setFlagZF(false);
          }
        } else if (bits === 8) {
          const memv = this.getMem(m, 8) & 0xff;
          const acc = this.rax & 0xff;
          if (memv === acc) {
            this.setMem(m, 8, this.low32(this.reg64(m.reg)) & 0xff);
            this.setFlagZF(true);
          } else {
            this.setReg64(0, (Number(this.rax) & ~0xff) | memv);
            this.setFlagZF(false);
          }
        } else {
          const memv = this.getMem(m, 32) >>> 0;
          const acc = this.low32(this.rax);
          if (memv === acc) {
            this.setMem(m, 32, this.low32(this.reg64(m.reg)));
            this.setFlagZF(true);
          } else {
            this.setReg32z(0, memv);
            this.setFlagZF(false);
          }
        }
        return;
      }
      if (op2 >= 0xc8 && op2 <= 0xcf) {
        // BSWAP r32/r64 — opcode encodes register (no ModRM)
        const reg = (op2 & 7) | ((rex & 1) << 3);
        if (rexW) {
          const u = toU64Big(this.reg64(reg));
          const swapped =
            ((u & 0xffn) << 56n) |
            ((u & 0xff00n) << 40n) |
            ((u & 0xff0000n) << 24n) |
            ((u & 0xff000000n) << 8n) |
            ((u & 0xff00000000n) >> 8n) |
            ((u & 0xff0000000000n) >> 24n) |
            ((u & 0xff000000000000n) >> 40n) |
            ((u & 0xff00000000000000n) >> 56n);
          this.setReg64(reg, BigInt.asUintN(64, swapped));
        } else {
          const v = this.low32(this.reg64(reg));
          const swapped =
            ((v & 0xff) << 24) |
            ((v & 0xff00) << 8) |
            ((v >>> 8) & 0xff00) |
            ((v >>> 24) & 0xff);
          this.setReg32z(reg, swapped >>> 0);
        }
        return;
      }
      if (op2 === 0xc0 || op2 === 0xc1) {
        // XADD r/m8 (C0) / r/m32/64 (C1)
        const m = this.modRM(rex);
        const bits = op2 === 0xc0 ? 8 : rexW ? 64 : 32;
        if (bits === 8) {
          const memv = this.getMem(m, 8) & 0xff;
          const regv = this.low32(this.reg64(m.reg)) & 0xff;
          this.setReg64(m.reg, (Number(this.reg64(m.reg)) & ~0xff) | memv);
          this.setMem(m, 8, (memv + regv) & 0xff);
        } else if (bits === 64) {
          const memv = toU64Big(this.getMem(m, 64));
          const regv = toU64Big(this.reg64(m.reg));
          this.setReg64(m.reg, memv);
          this.setMem(m, 64, BigInt.asUintN(64, memv + regv));
        } else {
          const memv = this.getMem(m, 32) >>> 0;
          const regv = this.low32(this.reg64(m.reg));
          this.setReg32z(m.reg, memv);
          this.setMem(m, 32, (memv + regv) >>> 0);
        }
        return;
      }
      if (op2 === 0xaf) {
        // IMUL r, r/m (2-operand): r *= r/m
        const m = this.modRM(rex);
        const bits = rexW ? 64 : (operandSize16 ? 16 : 32);
        if (bits === 64) {
          const a = BigInt.asIntN(64, toU64Big(this.reg64(m.reg)));
          const b = BigInt.asIntN(64, toU64Big(this.getMem(m, 64)));
          this.setReg64(m.reg, BigInt.asUintN(64, a * b));
        } else if (bits === 16) {
          const a = Number(this.reg64(m.reg)) & 0xffff;
          const b = this.getMem(m, 16) & 0xffff;
          const p = (a * b) & 0xffff;
          this.setReg64(m.reg, (Number(this.reg64(m.reg)) & ~0xffff) | p);
        } else {
          const a = Number(this.reg64(m.reg)) | 0;
          const b = this.getMem(m, 32) | 0;
          this.setReg32z(m.reg, Math.imul(a, b));
        }
        return;
      }
      if (op2 >= 0x40 && op2 <= 0x4f) {
        const m = this.modRM(rex);
        if (this.condJump(0x70 | (op2 & 0xf))) {
          if (rexW) this.setReg64(m.reg, this.getMem(m, 64));
          else this.setReg32z(m.reg, this.getMem(m, 32));
        }
        return;
      }
      // MOVLPS/MOVHPS (0F 12/13/16/17). Clang stores float pairs with these.
      if (op2 === 0x12 || op2 === 0x13 || op2 === 0x16 || op2 === 0x17) {
        const m = this.modRM(rex);
        const dst = this.xmm[m.reg & 15];
        const high = op2 === 0x16 || op2 === 0x17;
        const store = op2 === 0x13 || op2 === 0x17;
        if (m.isReg) {
          const src = this.xmm[m.rm & 15];
          if (op2 === 0x12) {
            for (let i = 0; i < 8; i++) dst[i] = src[i + 8];
          } else if (op2 === 0x16) {
            for (let i = 0; i < 8; i++) dst[i + 8] = src[i];
          }
        } else {
          const ea = this.effectiveAddr(m);
          const off = high ? 8 : 0;
          if (store) {
            for (let i = 0; i < 8; i++) this.writeU8(ea + i, dst[off + i]);
          } else {
            for (let i = 0; i < 8; i++) dst[off + i] = this.readU8(ea + i);
          }
        }
        return;
      }
      // SSE/MMX moves: MOVUPS/MOVAPS/MOVDQA/MOVDQU/MOVQ (0x6F/0x7F)
      if (op2 === 0x10 || op2 === 0x11 || op2 === 0x28 || op2 === 0x29 ||
          op2 === 0x6f || op2 === 0x7f || op2 === 0x6e || op2 === 0x7e || op2 === 0xd6) {
        const m = this.modRM(rex);
        const xmm = m.reg & 15;
        let bytes = 16;
        // F3 0F 10/11 = MOVSS (4); F2 0F 10/11 = MOVSD (8); plain = MOVUPS (16)
        if (repZ && (op2 === 0x10 || op2 === 0x11)) bytes = 4;
        else if (sseScalar && (op2 === 0x10 || op2 === 0x11)) bytes = 8;
        // 0x6E/0x7E MOVD: 32/64-bit GPR ↔ XMM low
        if (op2 === 0x6e) {
          const bits = rexW ? 64 : 32;
          const v = Number(this.getMem(m, bits));
          for (let i = 0; i < 16; i++) this.xmm[xmm][i] = 0;
          this.xmm[xmm][0] = v & 0xff;
          this.xmm[xmm][1] = (v >> 8) & 0xff;
          this.xmm[xmm][2] = (v >> 16) & 0xff;
          this.xmm[xmm][3] = (v >> 24) & 0xff;
          if (bits === 64) {
            const hi = Math.floor(v / 0x100000000) >>> 0;
            this.xmm[xmm][4] = hi & 0xff;
            this.xmm[xmm][5] = (hi >> 8) & 0xff;
            this.xmm[xmm][6] = (hi >> 16) & 0xff;
            this.xmm[xmm][7] = (hi >> 24) & 0xff;
          }
          return;
        }
        if (op2 === 0x7e || op2 === 0xd6) {
          // F3 0F 7E /r: MOVQ xmm, xmm/m64  (load into xmm, zero upper)
          // 66 0F 7E /r: MOVD/MOVQ r/m, xmm  (store low 32/64 from xmm)
          // 66 0F D6 /r: MOVQ xmm/m64, xmm
          if (repZ && op2 === 0x7e) {
            const dst = xmm;
            if (m.isReg) {
              const src = m.rm & 15;
              for (let i = 0; i < 8; i++) this.xmm[dst][i] = this.xmm[src][i];
            } else {
              const ea = this.effectiveAddr(m);
              for (let i = 0; i < 8; i++) this.xmm[dst][i] = this.readU8(ea + i);
            }
            for (let i = 8; i < 16; i++) this.xmm[dst][i] = 0;
            return;
          }
          const bits = (op2 === 0xd6 || rexW) ? 64 : 32;
          let v = this.xmm[xmm][0] | (this.xmm[xmm][1] << 8) | (this.xmm[xmm][2] << 16) | (this.xmm[xmm][3] << 24);
          v = v >>> 0;
          if (bits === 64) {
            const hi = this.xmm[xmm][4] | (this.xmm[xmm][5] << 8) | (this.xmm[xmm][6] << 16) | (this.xmm[xmm][7] << 24);
            v = v + (hi >>> 0) * 0x100000000;
          }
          this.setMem(m, bits, v);
          return;
        }
        // Without 66/F3, 6F/7F are MMX (8 bytes); with 66/F3 they're XMM 16
        if ((op2 === 0x6f || op2 === 0x7f) && !operandSize16 && !sseScalar && !repZ) bytes = 8;
        const load = op2 === 0x10 || op2 === 0x28 || op2 === 0x6f;
        if (load) {
          if (m.isReg) {
            for (let i = 0; i < bytes; i++) this.xmm[xmm][i] = this.xmm[m.rm & 15][i];
          } else {
            const ea = this.effectiveAddr(m);
            for (let i = 0; i < bytes; i++) this.xmm[xmm][i] = this.readU8(ea + i);
          }
          if (bytes < 16) for (let i = bytes; i < 16; i++) this.xmm[xmm][i] = 0;
        } else {
          if (m.isReg) {
            for (let i = 0; i < bytes; i++) this.xmm[m.rm & 15][i] = this.xmm[xmm][i];
          } else {
            const ea = this.effectiveAddr(m);
            for (let i = 0; i < bytes; i++) this.writeU8(ea + i, this.xmm[xmm][i]);
          }
        }
        return;
      }
      // CVTSI2SS/CVTSI2SD: F3/F2 0F 2A
      if (op2 === 0x2a) {
        const m = this.modRM(rex);
        const xmm = m.reg & 15;
        let intv;
        if (rexW) {
          const raw = this.getMem(m, 64);
          intv = typeof raw === "bigint" ? Number(raw) : Number(raw);
        } else {
          intv = this.getMem(m, 32) | 0;
        }
        if (repZ) {
          // CVTSI2SS — replace low 32, zero upper 96
          const buf = new ArrayBuffer(4);
          new Float32Array(buf)[0] = intv;
          const bytes = new Uint8Array(buf);
          this.xmm[xmm].fill(0);
          this.xmm[xmm][0] = bytes[0];
          this.xmm[xmm][1] = bytes[1];
          this.xmm[xmm][2] = bytes[2];
          this.xmm[xmm][3] = bytes[3];
        } else {
          // CVTSI2SD — low 64 as double
          const dbuf = new ArrayBuffer(8);
          new Float64Array(dbuf)[0] = intv;
          const dbytes = new Uint8Array(dbuf);
          this.xmm[xmm].fill(0);
          for (let i = 0; i < 8; i++) this.xmm[xmm][i] = dbytes[i];
        }
        return;
      }
      // CVTSS2SD (F3 0F 5A) / CVTSD2SS (F2 0F 5A)
      if (op2 === 0x5a && (repZ || sseScalar)) {
        const m = this.modRM(rex);
        const xmm = m.reg & 15;
        if (repZ) {
          // CVTSS2SD: float32 src → float64 dst (low 64), zero upper
          let f32;
          if (m.isReg) {
            f32 = new DataView(this.xmm[m.rm & 15].buffer, this.xmm[m.rm & 15].byteOffset, 4).getFloat32(0, true);
          } else {
            const h = this.toHost(this.effectiveAddr(m));
            f32 = h < 0 ? NaN : this.view.getFloat32(h, true);
          }
          const dbuf = new ArrayBuffer(8);
          new Float64Array(dbuf)[0] = f32;
          const dbytes = new Uint8Array(dbuf);
          this.xmm[xmm].fill(0);
          for (let i = 0; i < 8; i++) this.xmm[xmm][i] = dbytes[i];
        } else {
          // CVTSD2SS: float64 src → float32 dst (low 32), zero upper
          let f64;
          if (m.isReg) {
            f64 = new DataView(this.xmm[m.rm & 15].buffer, this.xmm[m.rm & 15].byteOffset, 8).getFloat64(0, true);
          } else {
            const h = this.toHost(this.effectiveAddr(m));
            f64 = h < 0 ? NaN : this.view.getFloat64(h, true);
          }
          const buf = new ArrayBuffer(4);
          new Float32Array(buf)[0] = f64;
          const bytes = new Uint8Array(buf);
          this.xmm[xmm].fill(0);
          for (let i = 0; i < 4; i++) this.xmm[xmm][i] = bytes[i];
        }
        return;
      }
      // ADDSS/MULSS/SUBSS/DIVSS (F3) and ADDSD/MULSD/SUBSD/DIVSD (F2)
      if ((repZ || sseScalar) && (op2 === 0x58 || op2 === 0x59 || op2 === 0x5c || op2 === 0x5e)) {
        const m = this.modRM(rex);
        const xmm = m.reg & 15;
        const use64 = sseScalar && !repZ;
        const dv = new DataView(this.xmm[xmm].buffer, this.xmm[xmm].byteOffset, 16);
        const a = use64 ? dv.getFloat64(0, true) : dv.getFloat32(0, true);
        let b;
        if (m.isReg) {
          const src = new DataView(this.xmm[m.rm & 15].buffer, this.xmm[m.rm & 15].byteOffset, 16);
          b = use64 ? src.getFloat64(0, true) : src.getFloat32(0, true);
        } else {
          const h = this.toHost(this.effectiveAddr(m));
          b = h < 0 ? NaN : (use64 ? this.view.getFloat64(h, true) : this.view.getFloat32(h, true));
        }
        let r = a;
        if (op2 === 0x58) r = a + b;
        else if (op2 === 0x59) r = a * b;
        else if (op2 === 0x5c) r = a - b;
        else if (op2 === 0x5e) r = b === 0 ? NaN : a / b;
        if (use64) {
          const dbuf = new ArrayBuffer(8);
          new Float64Array(dbuf)[0] = r;
          const dbytes = new Uint8Array(dbuf);
          for (let i = 0; i < 8; i++) this.xmm[xmm][i] = dbytes[i];
          for (let i = 8; i < 16; i++) this.xmm[xmm][i] = 0;
        } else {
          const buf = new ArrayBuffer(4);
          new Float32Array(buf)[0] = r;
          const bytes = new Uint8Array(buf);
          this.xmm[xmm][0] = bytes[0];
          this.xmm[xmm][1] = bytes[1];
          this.xmm[xmm][2] = bytes[2];
          this.xmm[xmm][3] = bytes[3];
        }
        return;
      }
      // Three-byte opcode maps: 0F 38 xx / 0F 3A xx (SSE4 / SSE4.2 / insertions)
      if (op2 === 0x38) {
        const op3 = this.readU8(this.rip++);
        const m = this.modRM(rex);
        const dst = this.xmm[m.reg & 15];
        const src = new Uint8Array(16);
        if (m.isReg) src.set(this.xmm[m.rm & 15]);
        else { const ea = this.effectiveAddr(m); for (let i = 0; i < 16; i++) src[i] = this.readU8(ea + i); }
        if (op3 === 0x00) {
          // PSHUFB
          const tmp = new Uint8Array(dst);
          for (let i = 0; i < 16; i++) {
            const b = src[i];
            dst[i] = b & 0x80 ? 0 : tmp[b & 0x0f];
          }
        } else if (op3 === 0x17) {
          // PTEST — set flags from AND/ANDN of dst,src
          let z = true, c = true;
          for (let i = 0; i < 16; i++) {
            if (dst[i] & src[i]) z = false;
            if ((~dst[i]) & src[i]) c = false;
          }
          this.setFlagZF(z);
          this.setFlagCF(c);
        } else if (op3 === 0xdc || op3 === 0xdd) {
          // AESENC / AESENCLAST: state = dst, round key = src
          aesEncRound(dst, src, op3 === 0xdd);
        } else if (op3 === 0xde || op3 === 0xdf) {
          // AESDEC / AESDECLAST
          aesDecRound(dst, src, op3 === 0xdf);
        } else if (op3 === 0xdb) {
          // AESIMC — Inverse Mix Columns on src → dst
          dst.set(src);
          aesMixColumns(dst, true);
        }
        // other 0F38: consume modrm only (already done)
        void op3;
        return;
      }
      if (op2 === 0x3a) {
        const op3 = this.readU8(this.rip++);
        const m = this.modRM(rex);
        const imm = this.readU8(this.rip++) & 0xff;
        const dst = this.xmm[m.reg & 15];
        // PINSRB/W/D/Q: 66 0F 3A 20/21/22
        if (op3 === 0x20 || op3 === 0x21 || op3 === 0x22) {
          const bits = op3 === 0x20 ? 8 : op3 === 0x21 ? 16 : rexW ? 64 : 32;
          const v = Number(this.getMem(m, bits === 8 ? 32 : bits));
          if (op3 === 0x20) {
            dst[imm & 15] = v & 0xff;
          } else if (op3 === 0x21) {
            const lane = imm & 7;
            dst[lane * 2] = v & 0xff;
            dst[lane * 2 + 1] = (v >> 8) & 0xff;
          } else if (rexW || bits === 64) {
            const lane = imm & 1;
            const lo = v >>> 0;
            const hi = Math.floor(v / 0x100000000) >>> 0;
            const o = lane * 8;
            dst[o] = lo & 0xff;
            dst[o + 1] = (lo >> 8) & 0xff;
            dst[o + 2] = (lo >> 16) & 0xff;
            dst[o + 3] = (lo >> 24) & 0xff;
            dst[o + 4] = hi & 0xff;
            dst[o + 5] = (hi >> 8) & 0xff;
            dst[o + 6] = (hi >> 16) & 0xff;
            dst[o + 7] = (hi >> 24) & 0xff;
          } else {
            const lane = imm & 3;
            const o = lane * 4;
            const lo = v >>> 0;
            dst[o] = lo & 0xff;
            dst[o + 1] = (lo >> 8) & 0xff;
            dst[o + 2] = (lo >> 16) & 0xff;
            dst[o + 3] = (lo >> 24) & 0xff;
          }
          return;
        }
        // PEXTRB/W/D/Q: 66 0F 3A 14/15/16
        if (op3 === 0x14 || op3 === 0x15 || op3 === 0x16) {
          let v = 0;
          if (op3 === 0x14) v = dst[imm & 15];
          else if (op3 === 0x15) {
            const lane = imm & 7;
            v = dst[lane * 2] | (dst[lane * 2 + 1] << 8);
          } else if (rexW) {
            const lane = imm & 1;
            const o = lane * 8;
            const lo = dst[o] | (dst[o + 1] << 8) | (dst[o + 2] << 16) | (dst[o + 3] << 24);
            const hi = dst[o + 4] | (dst[o + 5] << 8) | (dst[o + 6] << 16) | (dst[o + 7] << 24);
            v = (lo >>> 0) + (hi >>> 0) * 0x100000000;
            this.setMem(m, 64, v);
            return;
          } else {
            const lane = imm & 3;
            const o = lane * 4;
            v = dst[o] | (dst[o + 1] << 8) | (dst[o + 2] << 16) | (dst[o + 3] << 24);
          }
          this.setMem(m, 32, v >>> 0);
          return;
        }
        if (op3 === 0xdf) {
          // AESKEYGENASSIST xmm1, xmm2/m128, imm8
          const src = new Uint8Array(16);
          if (m.isReg) src.set(this.xmm[m.rm & 15]);
          else {
            const ea = this.effectiveAddr(m);
            for (let i = 0; i < 16; i++) src[i] = this.readU8(ea + i);
          }
          dst.set(aesKeygenAssist(src, imm));
          return;
        }
        // PSHUFD already handled as 0F 70; SHUFPS/PD: 0F C6 is separate
        // ROUND*/blend/etc: imm already consumed — OK
        void op3;
        void imm;
        return;
      }
      // SSE/SSE2 bitwise: ANDPS/ANDNPS/ORPS/XORPS + PAND/PANDN/POR/PXOR
      if (
        op2 === 0x54 || op2 === 0x55 || op2 === 0x56 || op2 === 0x57 ||
        op2 === 0xdb || op2 === 0xdf || op2 === 0xeb || op2 === 0xef
      ) {
        const m = this.modRM(rex);
        const dst = this.xmm[m.reg & 15];
        const src = new Uint8Array(16);
        if (m.isReg) src.set(this.xmm[m.rm & 15]);
        else { const ea = this.effectiveAddr(m); for (let i = 0; i < 16; i++) src[i] = this.readU8(ea + i); }
        for (let i = 0; i < 16; i++) {
          if (op2 === 0x54 || op2 === 0xdb) dst[i] &= src[i];
          else if (op2 === 0x55 || op2 === 0xdf) dst[i] = (~dst[i] & src[i]) & 0xff;
          else if (op2 === 0x56 || op2 === 0xeb) dst[i] |= src[i];
          else dst[i] ^= src[i]; // XORPS / PXOR
        }
        return;
      }
      // PSHUFD/PSHUFLW/PSHUFHW
      if (op2 === 0x70) {
        const m = this.modRM(rex);
        const imm = this.readU8(this.rip++);
        const dst = this.xmm[m.reg & 15];
        const src = new Uint8Array(16);
        if (m.isReg) src.set(this.xmm[m.rm & 15]);
        else { const ea = this.effectiveAddr(m); for (let i = 0; i < 16; i++) src[i] = this.readU8(ea + i); }
        if (operandSize16) {
          // PSHUFD — shuffle 32-bit lanes
          const tmp = new Uint8Array(16);
          for (let lane = 0; lane < 4; lane++) {
            const sel = (imm >> (lane * 2)) & 3;
            for (let b = 0; b < 4; b++) tmp[lane * 4 + b] = src[sel * 4 + b];
          }
          dst.set(tmp);
        } else if (repZ) {
          // PSHUFHW — high 64
          for (let lane = 0; lane < 4; lane++) {
            const sel = (imm >> (lane * 2)) & 3;
            dst[8 + lane * 2] = src[8 + sel * 2];
            dst[8 + lane * 2 + 1] = src[8 + sel * 2 + 1];
          }
        } else if (sseScalar) {
          // PSHUFLW — low 64
          for (let lane = 0; lane < 4; lane++) {
            const sel = (imm >> (lane * 2)) & 3;
            dst[lane * 2] = src[sel * 2];
            dst[lane * 2 + 1] = src[sel * 2 + 1];
          }
        } else {
          dst.set(src);
        }
        return;
      }
      // PCMPEQB/W/D
      if (op2 === 0x74 || op2 === 0x75 || op2 === 0x76) {
        const m = this.modRM(rex);
        const dst = this.xmm[m.reg & 15];
        const src = new Uint8Array(16);
        if (m.isReg) src.set(this.xmm[m.rm & 15]);
        else { const ea = this.effectiveAddr(m); for (let i = 0; i < 16; i++) src[i] = this.readU8(ea + i); }
        const step = op2 === 0x74 ? 1 : op2 === 0x75 ? 2 : 4;
        for (let i = 0; i < 16; i += step) {
          let eq = true;
          for (let b = 0; b < step; b++) if (dst[i + b] !== src[i + b]) eq = false;
          for (let b = 0; b < step; b++) dst[i + b] = eq ? 0xff : 0;
        }
        return;
      }
      // PUNPCKLBW/WD/DQ / PUNPCKHBW/WD/DQ (common in CRT / Godot)
      if (op2 >= 0x60 && op2 <= 0x6d) {
        const m = this.modRM(rex);
        const dst = this.xmm[m.reg & 15];
        const src = new Uint8Array(16);
        if (m.isReg) src.set(this.xmm[m.rm & 15]);
        else { const ea = this.effectiveAddr(m); for (let i = 0; i < 16; i++) src[i] = this.readU8(ea + i); }
        const tmp = new Uint8Array(16);
        tmp.set(dst);
        // Minimal: for unsupported unpack variants, leave dst (still consume modrm)
        if (op2 === 0x6c) {
          // PUNPCKLQDQ — interleave low 64
          for (let i = 0; i < 8; i++) dst[i] = tmp[i];
          for (let i = 0; i < 8; i++) dst[8 + i] = src[i];
        } else if (op2 === 0x6d) {
          for (let i = 0; i < 8; i++) dst[i] = tmp[8 + i];
          for (let i = 0; i < 8; i++) dst[8 + i] = src[8 + i];
        } else if (op2 === 0x60) {
          // PUNPCKLBW
          for (let i = 7; i >= 0; i--) {
            dst[i * 2] = tmp[i];
            dst[i * 2 + 1] = src[i];
          }
        } else if (op2 === 0x61) {
          for (let i = 3; i >= 0; i--) {
            dst[i * 4] = tmp[i * 2];
            dst[i * 4 + 1] = tmp[i * 2 + 1];
            dst[i * 4 + 2] = src[i * 2];
            dst[i * 4 + 3] = src[i * 2 + 1];
          }
        } else if (op2 === 0x62) {
          for (let i = 1; i >= 0; i--) {
            for (let b = 0; b < 4; b++) dst[i * 8 + b] = tmp[i * 4 + b];
            for (let b = 0; b < 4; b++) dst[i * 8 + 4 + b] = src[i * 4 + b];
          }
        }
        void src;
        return;
      }
      // PADD*/PSUB*/PMULLW family — best-effort integer SIMD
      if (
        (op2 >= 0xd0 && op2 <= 0xd5) ||
        (op2 >= 0xd8 && op2 <= 0xde) ||
        (op2 >= 0xe0 && op2 <= 0xe5) ||
        (op2 >= 0xe8 && op2 <= 0xee) ||
        (op2 >= 0xf0 && op2 <= 0xfe)
      ) {
        const m = this.modRM(rex);
        const dst = this.xmm[m.reg & 15];
        const src = new Uint8Array(16);
        if (m.isReg) src.set(this.xmm[m.rm & 15]);
        else { const ea = this.effectiveAddr(m); for (let i = 0; i < 16; i++) src[i] = this.readU8(ea + i); }
        if (op2 === 0xfc || op2 === 0xfd || op2 === 0xfe || op2 === 0xdc || op2 === 0xdd || op2 === 0xde) {
          const step = op2 === 0xfc || op2 === 0xdc ? 1 : op2 === 0xfd || op2 === 0xdd ? 2 : 4;
          const sub = op2 >= 0xd8 && op2 <= 0xde;
          for (let i = 0; i < 16; i += step) {
            if (step === 1) {
              dst[i] = (sub ? dst[i] - src[i] : dst[i] + src[i]) & 0xff;
            } else if (step === 2) {
              const a = dst[i] | (dst[i + 1] << 8);
              const b = src[i] | (src[i + 1] << 8);
              const r = (sub ? a - b : a + b) & 0xffff;
              dst[i] = r & 0xff;
              dst[i + 1] = (r >> 8) & 0xff;
            } else {
              const a = dst[i] | (dst[i + 1] << 8) | (dst[i + 2] << 16) | (dst[i + 3] << 24);
              const b = src[i] | (src[i + 1] << 8) | (src[i + 2] << 16) | (src[i + 3] << 24);
              const r = (sub ? a - b : a + b) | 0;
              dst[i] = r & 0xff;
              dst[i + 1] = (r >> 8) & 0xff;
              dst[i + 2] = (r >> 16) & 0xff;
              dst[i + 3] = (r >> 24) & 0xff;
            }
          }
        } else if (op2 === 0xef) {
          for (let i = 0; i < 16; i++) dst[i] ^= src[i];
        } else {
          // unhandled variant in this range: keep dst, still progressed
        }
        return;
      }
      // CVTTSS2SI (F3 0F 2C) / CVTTSD2SI (F2 0F 2C)
      if (op2 === 0x2c && (repZ || sseScalar)) {
        const m = this.modRM(rex);
        const reg = m.reg & 15;
        let val;
        if (repZ) {
          if (m.isReg) {
            val = new DataView(this.xmm[m.rm & 15].buffer, this.xmm[m.rm & 15].byteOffset, 4).getFloat32(0, true);
          } else {
            const h = this.toHost(this.effectiveAddr(m));
            val = h < 0 ? NaN : this.view.getFloat32(h, true);
          }
        } else {
          if (m.isReg) {
            val = new DataView(this.xmm[m.rm & 15].buffer, this.xmm[m.rm & 15].byteOffset, 8).getFloat64(0, true);
          } else {
            const h = this.toHost(this.effectiveAddr(m));
            val = h < 0 ? NaN : this.view.getFloat64(h, true);
          }
        }
        let iv = Number.isFinite(val) ? Math.trunc(val) : 0x8000000000000000;
        if (rexW) this.setReg64(reg, iv);
        else this.setReg32z(reg, iv | 0);
        return;
      }
      if (op2 === 0x2e || op2 === 0x2f) {
        // UCOMISS/COMISS or UCOMISD/COMISD (66 prefix → float64)
        const m = this.modRM(rex);
        const xmm = m.reg & 15;
        const use64 = operandSize16;
        const dv = new DataView(this.xmm[xmm].buffer, this.xmm[xmm].byteOffset, 16);
        const a = use64 ? dv.getFloat64(0, true) : dv.getFloat32(0, true);
        let b;
        if (m.isReg) {
          const src = new DataView(this.xmm[m.rm & 15].buffer, this.xmm[m.rm & 15].byteOffset, 16);
          b = use64 ? src.getFloat64(0, true) : src.getFloat32(0, true);
        } else {
          const h = this.toHost(this.effectiveAddr(m));
          b = h < 0 ? NaN : (use64 ? this.view.getFloat64(h, true) : this.view.getFloat32(h, true));
        }
        // Clear OF/SF; PF used for unordered
        this.setFlagOF(false);
        this.setFlagSF(false);
        if (Number.isNaN(a) || Number.isNaN(b)) {
          this.setFlagZF(true);
          this.setFlagCF(true);
          this.rflags |= 0x4; // PF
          this.eflags = this.rflags;
        } else if (a === b) {
          this.setFlagZF(true);
          this.setFlagCF(false);
          this.rflags &= ~0x4;
          this.eflags = this.rflags;
        } else if (a < b) {
          this.setFlagZF(false);
          this.setFlagCF(true);
          this.rflags &= ~0x4;
          this.eflags = this.rflags;
        } else {
          this.setFlagZF(false);
          this.setFlagCF(false);
          this.rflags &= ~0x4;
          this.eflags = this.rflags;
        }
        return;
      }
      // CMPSS/CMPSD: F3/F2 0F C2 /r ib
      if (op2 === 0xc2 && (repZ || sseScalar)) {
        const m = this.modRM(rex);
        const pred = this.readU8(this.rip++) & 7;
        const xmm = m.reg & 15;
        const use64 = sseScalar && !repZ;
        const dv = new DataView(this.xmm[xmm].buffer, this.xmm[xmm].byteOffset, 16);
        const a = use64 ? dv.getFloat64(0, true) : dv.getFloat32(0, true);
        let b;
        if (m.isReg) {
          const src = new DataView(this.xmm[m.rm & 15].buffer, this.xmm[m.rm & 15].byteOffset, 16);
          b = use64 ? src.getFloat64(0, true) : src.getFloat32(0, true);
        } else {
          const h = this.toHost(this.effectiveAddr(m));
          b = h < 0 ? NaN : (use64 ? this.view.getFloat64(h, true) : this.view.getFloat32(h, true));
        }
        const unordered = Number.isNaN(a) || Number.isNaN(b);
        let pass = false;
        switch (pred) {
          case 0: pass = !unordered && a === b; break;
          case 1: pass = !unordered && a < b; break;
          case 2: pass = !unordered && a <= b; break;
          case 3: pass = unordered; break;
          case 4: pass = unordered || a !== b; break;
          case 5: pass = unordered || a >= b; break;
          case 6: pass = unordered || a > b; break;
          case 7: pass = !unordered; break;
        }
        if (use64) {
          const fill = pass ? 0xff : 0;
          for (let i = 0; i < 8; i++) this.xmm[xmm][i] = fill;
        } else {
          const fill = pass ? 0xff : 0;
          for (let i = 0; i < 4; i++) this.xmm[xmm][i] = fill;
        }
        return;
      }
      // Packed ADDPS/MULPS/SUBPS/DIVPS. Scalar forms are handled above.
      if (!repZ && !sseScalar && (op2 === 0x58 || op2 === 0x59 || op2 === 0x5c || op2 === 0x5e)) {
        const m = this.modRM(rex);
        const dst = this.xmm[m.reg & 15];
        const src = new Uint8Array(16);
        if (m.isReg) src.set(this.xmm[m.rm & 15]);
        else {
          const ea = this.effectiveAddr(m);
          for (let i = 0; i < 16; i++) src[i] = this.readU8(ea + i);
        }
        const dd = new DataView(dst.buffer, dst.byteOffset, 16);
        const sd = new DataView(src.buffer, src.byteOffset, 16);
        for (let lane = 0; lane < 4; lane++) {
          const a = dd.getFloat32(lane * 4, true);
          const b = sd.getFloat32(lane * 4, true);
          let r = a;
          if (op2 === 0x58) r = a + b;
          else if (op2 === 0x59) r = a * b;
          else if (op2 === 0x5c) r = a - b;
          else r = b === 0 ? NaN : a / b;
          dd.setFloat32(lane * 4, r, true);
        }
        return;
      }
      // CVTDQ2PS — four int32 lanes to float32.
      if (op2 === 0x5b && !repZ && !sseScalar) {
        const m = this.modRM(rex);
        const dst = this.xmm[m.reg & 15];
        const src = new Uint8Array(16);
        if (m.isReg) src.set(this.xmm[m.rm & 15]);
        else {
          const ea = this.effectiveAddr(m);
          for (let i = 0; i < 16; i++) src[i] = this.readU8(ea + i);
        }
        const sd = new DataView(src.buffer, src.byteOffset, 16);
        const dd = new DataView(dst.buffer, dst.byteOffset, 16);
        for (let lane = 0; lane < 4; lane++) dd.setFloat32(lane * 4, sd.getInt32(lane * 4, true), true);
        return;
      }
      // CMPPS — four-lane compare, ib predicate, all-ones or zero mask.
      if (op2 === 0xc2 && !repZ && !sseScalar) {
        const m = this.modRM(rex);
        const pred = this.readU8(this.rip++) & 7;
        const dst = this.xmm[m.reg & 15];
        const src = new Uint8Array(16);
        if (m.isReg) src.set(this.xmm[m.rm & 15]);
        else {
          const ea = this.effectiveAddr(m);
          for (let i = 0; i < 16; i++) src[i] = this.readU8(ea + i);
        }
        const dd = new DataView(dst.buffer, dst.byteOffset, 16);
        const sd = new DataView(src.buffer, src.byteOffset, 16);
        for (let lane = 0; lane < 4; lane++) {
          const a = dd.getFloat32(lane * 4, true);
          const b = sd.getFloat32(lane * 4, true);
          const unordered = Number.isNaN(a) || Number.isNaN(b);
          let pass = false;
          switch (pred) {
            case 0: pass = !unordered && a === b; break;
            case 1: pass = !unordered && a < b; break;
            case 2: pass = !unordered && a <= b; break;
            case 3: pass = unordered; break;
            case 4: pass = unordered || a !== b; break;
            case 5: pass = unordered || a >= b; break;
            case 6: pass = unordered || a > b; break;
            default: pass = !unordered; break;
          }
          const fill = pass ? 0xff : 0;
          dst[lane * 4] = fill;
          dst[lane * 4 + 1] = fill;
          dst[lane * 4 + 2] = fill;
          dst[lane * 4 + 3] = fill;
        }
        return;
      }
      // SHUFPS — low two lanes from dest, high two from src, selected by ib.
      if (op2 === 0xc6 && !operandSize16 && !repZ && !sseScalar) {
        const m = this.modRM(rex);
        const imm = this.readU8(this.rip++) & 0xff;
        const dst = this.xmm[m.reg & 15];
        const src = new Uint8Array(16);
        if (m.isReg) src.set(this.xmm[m.rm & 15]);
        else {
          const ea = this.effectiveAddr(m);
          for (let i = 0; i < 16; i++) src[i] = this.readU8(ea + i);
        }
        const prev = new Uint8Array(dst);
        const take = (bytes, lane, at) => {
          const o = (lane & 3) * 4;
          dst[at] = bytes[o];
          dst[at + 1] = bytes[o + 1];
          dst[at + 2] = bytes[o + 2];
          dst[at + 3] = bytes[o + 3];
        };
        take(prev, imm, 0);
        take(prev, imm >> 2, 4);
        take(src, imm >> 4, 8);
        take(src, imm >> 6, 12);
        return;
      }
      // ANDPS/ANDPD/ANDNPD/ORPS/XORPS (0x54-0x57) — bitwise on xmm
      if (op2 >= 0x54 && op2 <= 0x57) {
        const m = this.modRM(rex);
        const dst = this.xmm[m.reg & 15];
        const src = new Uint8Array(16);
        if (m.isReg) src.set(this.xmm[m.rm & 15]);
        else {
          const ea = this.effectiveAddr(m);
          for (let i = 0; i < 16; i++) src[i] = this.readU8(ea + i);
        }
        for (let i = 0; i < 16; i++) {
          if (op2 === 0x54) dst[i] &= src[i];
          else if (op2 === 0x55) dst[i] = (~dst[i]) & src[i];
          else if (op2 === 0x56) dst[i] |= src[i];
          else dst[i] ^= src[i];
        }
        return;
      }
      // Remaining SSE/SSE2 escapes: consume ModRM so CRT/Godot can proceed.
      if (op2 >= 0x10 && op2 <= 0xfe) {
        this.modRM(rex);
        // Some encodings take an immediate
        if (op2 === 0xc2 || op2 === 0xc4 || op2 === 0xc5 || op2 === 0xc6 || op2 === 0x71 || op2 === 0x72 || op2 === 0x73) {
          this.rip++;
        }
        return;
      }
      throw new Error(`Unsupported opcode 0x0f 0x${op2.toString(16)} at RIP=0x${(this.rip - 2).toString(16)}`);
    }

    // FPU escape — no-op consume
    if (op >= 0xd8 && op <= 0xdf) {
      this.modRM(rex);
      return;
    }

    // Executing non-code (e.g. .rdata pointer bytes) — recover like a bad CALL.
    if (!this.isExecutable(Number(this.rip) - 1)) {
      this.rax = 0;
      this.eax = 0;
      try { this.rip = this.pop64(); } catch { this.halted = true; }
      return;
    }

    // INC/DEC r32 legacy — invalid in 64-bit (REX took 40-4F). Ignore if seen.
    throw new Error(`Unsupported opcode 0x${op.toString(16)} at RIP=0x${(this.rip - 1).toString(16)}`);
  }

  /**
   * Host-accelerate mbedtls-style AES-NI ECB crypt:
   *   rcx=ctx (nr @0, rk_index @8, keys @10+rk_index*4), rdx=mode≠0 encrypt,
   *   r8=src, r9=dst. Returns 0 in eax.
   */
  installAesNiEcbHook(rip) {
    const addr = Number(rip);
    this.fastHooks.set(addr, (cpu) => {
      const ctx = Number(cpu.rcx);
      const encrypt = (Number(cpu.rdx) | 0) !== 0;
      const src = Number(cpu.r8);
      const dst = Number(cpu.r9);
      const nr = cpu.readU32(ctx) >>> 0;
      const rkIndex = Number(cpu.readU64(ctx + 8)) | 0;
      let rk = ctx + rkIndex * 4 + 0x10;
      const state = new Uint8Array(16);
      for (let i = 0; i < 16; i++) state[i] = cpu.readU8(src + i);
      const loadRk = () => {
        const k = new Uint8Array(16);
        for (let i = 0; i < 16; i++) k[i] = cpu.readU8(rk + i);
        rk += 16;
        return k;
      };
      aesXorBlock(state, loadRk());
      const mid = Math.max(0, (nr >>> 0) - 1);
      if (encrypt) {
        for (let i = 0; i < mid; i++) aesEncRound(state, loadRk(), false);
        aesEncRound(state, loadRk(), true);
      } else {
        for (let i = 0; i < mid; i++) aesDecRound(state, loadRk(), false);
        aesDecRound(state, loadRk(), true);
      }
      for (let i = 0; i < 16; i++) cpu.writeU8(dst + i, state[i]);
      cpu.setReg64(0, 0);
      try {
        cpu.rip = cpu.pop64();
      } catch {
        cpu.halted = true;
      }
    });
  }
}
