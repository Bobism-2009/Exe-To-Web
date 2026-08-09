/** Minimal WASM binary emitter (MVP for JIT blocks). */

export function leb128u(v) {
  const out = [];
  v >>>= 0;
  for (;;) {
    let b = v & 0x7f;
    v >>>= 7;
    if (v) out.push(b | 0x80);
    else { out.push(b); break; }
  }
  return out;
}

export function leb128s(v) {
  const out = [];
  let more = true;
  while (more) {
    let b = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) more = false;
    else b |= 0x80;
    out.push(b);
  }
  return out;
}

export class WasmEmitter {
  constructor() {
    this.code = [];
  }
  raw(...bytes) { for (const b of bytes) this.code.push(b & 0xff); return this; }
  u32(v) { this.code.push(...leb128u(v)); return this; }
  i32(v) { this.code.push(...leb128s(v | 0)); return this; }
  op(op) { this.code.push(op); return this; }

  // Constants / locals
  i32_const(v) { return this.op(0x41).i32(v); }
  i64_const(v) {
    const n = typeof v === "bigint" ? v : BigInt(typeof v === "number" ? Math.trunc(v) : v);
    this.op(0x42);
    this.code.push(...leb128s64(n));
    return this;
  }
  local_get(i) { return this.op(0x20).u32(i); }
  local_set(i) { return this.op(0x21).u32(i); }
  local_tee(i) { return this.op(0x22).u32(i); }

  // Control
  end() { return this.op(0x0b); }
  return_() { return this.op(0x0f); }
  block() { return this.op(0x02).op(0x40); } // void block
  loop() { return this.op(0x03).op(0x40); }
  if_() { return this.op(0x04).op(0x40); }
  else_() { return this.op(0x05); }
  br(d) { return this.op(0x0c).u32(d); }
  br_if(d) { return this.op(0x0d).u32(d); }
  call(idx) { return this.op(0x10).u32(idx); }
  unreachable() { return this.op(0x00); }
  global_get(i) { return this.op(0x23).u32(i); }
  global_set(i) { return this.op(0x24).u32(i); }

  // i32 ops
  i32_eqz() { return this.op(0x45); }
  i32_eq() { return this.op(0x46); }
  i32_ne() { return this.op(0x47); }
  i32_lt_s() { return this.op(0x48); }
  i32_lt_u() { return this.op(0x49); }
  i32_gt_s() { return this.op(0x4a); }
  i32_gt_u() { return this.op(0x4b); }
  i32_le_s() { return this.op(0x4c); }
  i32_le_u() { return this.op(0x4d); }
  i32_ge_s() { return this.op(0x4e); }
  i32_ge_u() { return this.op(0x4f); }
  i32_add() { return this.op(0x6a); }
  i32_sub() { return this.op(0x6b); }
  i32_mul() { return this.op(0x6c); }
  i32_div_s() { return this.op(0x6d); }
  i32_div_u() { return this.op(0x6e); }
  i32_rem_u() { return this.op(0x70); }
  i32_and() { return this.op(0x71); }
  i32_or() { return this.op(0x72); }
  i32_xor() { return this.op(0x73); }
  i32_shl() { return this.op(0x74); }
  i32_shr_s() { return this.op(0x75); }
  i32_shr_u() { return this.op(0x76); }
  i32_rotl() { return this.op(0x77); }

  // memory
  i32_load(align = 2, offset = 0) { return this.op(0x28).u32(align).u32(offset); }
  i32_load8_s(align = 0, offset = 0) { return this.op(0x2c).u32(align).u32(offset); }
  i32_load8_u(align = 0, offset = 0) { return this.op(0x2d).u32(align).u32(offset); }
  i32_load16_s(align = 1, offset = 0) { return this.op(0x2e).u32(align).u32(offset); }
  i32_load16_u(align = 1, offset = 0) { return this.op(0x2f).u32(align).u32(offset); }
  i32_extend8_s() { return this.op(0xc0); }
  i32_extend16_s() { return this.op(0xc1); }
  i32_store(align = 2, offset = 0) { return this.op(0x36).u32(align).u32(offset); }
  i32_store8(align = 0, offset = 0) { return this.op(0x3a).u32(align).u32(offset); }
  i32_store16(align = 1, offset = 0) { return this.op(0x3b).u32(align).u32(offset); }

  // i64 ops
  i64_eqz() { return this.op(0x50); }
  i64_eq() { return this.op(0x51); }
  i64_ne() { return this.op(0x52); }
  i64_lt_s() { return this.op(0x53); }
  i64_lt_u() { return this.op(0x54); }
  i64_gt_s() { return this.op(0x55); }
  i64_gt_u() { return this.op(0x56); }
  i64_le_s() { return this.op(0x57); }
  i64_le_u() { return this.op(0x58); }
  i64_ge_s() { return this.op(0x59); }
  i64_ge_u() { return this.op(0x5a); }
  i64_add() { return this.op(0x7c); }
  i64_sub() { return this.op(0x7d); }
  i64_mul() { return this.op(0x7e); }
  i64_and() { return this.op(0x83); }
  i64_or() { return this.op(0x84); }
  i64_xor() { return this.op(0x85); }
  i64_shl() { return this.op(0x86); }
  i64_shr_s() { return this.op(0x87); }
  i64_shr_u() { return this.op(0x88); }
  i32_wrap_i64() { return this.op(0xa7); }
  i64_extend_i32_s() { return this.op(0xac); }
  i64_extend_i32_u() { return this.op(0xad); }

  i64_load(align = 3, offset = 0) { return this.op(0x29).u32(align).u32(offset); }
  i64_load8_u(align = 0, offset = 0) { return this.op(0x31).u32(align).u32(offset); }
  i64_load16_u(align = 1, offset = 0) { return this.op(0x33).u32(align).u32(offset); }
  i64_load32_u(align = 2, offset = 0) { return this.op(0x35).u32(align).u32(offset); }
  i64_load32_s(align = 2, offset = 0) { return this.op(0x34).u32(align).u32(offset); }
  i64_store(align = 3, offset = 0) { return this.op(0x37).u32(align).u32(offset); }
  i64_store8(align = 0, offset = 0) { return this.op(0x3c).u32(align).u32(offset); }
  i64_store16(align = 1, offset = 0) { return this.op(0x3d).u32(align).u32(offset); }
  i64_store32(align = 2, offset = 0) { return this.op(0x3e).u32(align).u32(offset); }

  bytes() { return new Uint8Array(this.code); }
}

/** Signed LEB128 for i64 immediates. */
export function leb128s64(v) {
  let n = typeof v === "bigint" ? v : BigInt(v);
  const out = [];
  for (;;) {
    let b = Number(n & 0x7fn);
    n >>= 7n;
    if ((n === 0n && (b & 0x40) === 0) || (n === -1n && (b & 0x40) !== 0)) {
      out.push(b);
      break;
    }
    out.push(b | 0x80);
  }
  return out;
}

function section(id, bodyBytes) {
  return [id, ...leb128u(bodyBytes.length), ...bodyBytes];
}

function vec(entries) {
  return [...leb128u(entries.length), ...entries.flat()];
}

/**
 * Build a module:
 * imports: memory, host_import(eip)->i32, spill_base (mut i32 global)
 * export run() -> i32  (next eip; 0 means halt)
 *
 * Locals: 0..7 = eax..edi, 8 = eflags, 9 = eip, 10+ temps, SPILL_BASE
 * Spill base is a host-owned WASM global so guest stores cannot corrupt it.
 */
export function buildBlockModule(codeBodyEmitter, { localCount }) {
  // type section: 0: ()->i32  (run), 1: (i32)->i32 (host_import)
  const types = [];
  types.push(0x60, ...leb128u(0), ...leb128u(1), 0x7f); // ()->i32
  types.push(0x60, ...leb128u(1), 0x7f, ...leb128u(1), 0x7f); // (i32)->i32

  // import section: env.memory, env.host_import, env.spill_base
  const imp = [];
  const env = [...new TextEncoder().encode("env")];
  const memName = [...new TextEncoder().encode("memory")];
  const hostName = [...new TextEncoder().encode("host_import")];
  const spillName = [...new TextEncoder().encode("spill_base")];
  // memory import
  imp.push(...leb128u(env.length), ...env, ...leb128u(memName.length), ...memName, 0x02, 0x00, ...leb128u(1));
  // func import type 1
  imp.push(...leb128u(env.length), ...env, ...leb128u(hostName.length), ...hostName, 0x00, ...leb128u(1));
  // mutable i32 global — spill base (not in guest RAM)
  imp.push(...leb128u(env.length), ...env, ...leb128u(spillName.length), ...spillName, 0x03, 0x7f, 0x01);

  // function section: 1 function type 0
  const funcs = [...leb128u(1), ...leb128u(0)];

  // export section: run -> func 1 (0=host_import, 1=run)
  const runName = [...new TextEncoder().encode("run")];
  const exports = [...leb128u(1), ...leb128u(runName.length), ...runName, 0x00, ...leb128u(1)];

  // code section
  const body = new WasmEmitter();
  // locals: declare localCount i32s (includes eax..eip + temps)
  // We declare all as one group of i32
  body.u32(1); // one local grouping
  body.u32(localCount);
  body.op(0x7f); // i32

  // prologue: load spill base from imported global, then regs from that region
  body.global_get(0);
  body.local_set(SPILL_BASE);
  for (let i = 0; i < 10; i++) {
    body.local_get(SPILL_BASE);
    if (i) {
      body.i32_const(i * 4);
      body.i32_add();
    }
    body.i32_load(2, 0);
    body.local_set(i);
  }

  codeBodyEmitter(body, { hostImportFunc: 0 });

  // epilogue should store regs + return eip — emitter must do that before return
  body.end();

  const bodyBytes = body.bytes();
  const funcBody = [...leb128u(bodyBytes.length), ...bodyBytes];
  const codeSec = [...leb128u(1), ...funcBody];

  const bytes = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, [...leb128u(2), ...types]),
    ...section(2, [...leb128u(3), ...imp]),
    ...section(3, funcs),
    ...section(7, exports),
    ...section(10, codeSec),
  ]);
  return bytes;
}

export const REG = { EAX: 0, ECX: 1, EDX: 2, EBX: 3, ESP: 4, EBP: 5, ESI: 6, EDI: 7, EFLAGS: 8, EIP: 9 };
export const TEMP0 = 10;
export const TEMP1 = 11;
export const TEMP2 = 12;
export const TEMP3 = 13;
/** Back-edge trip budget — must not be clobbered by TEMP* during the block body. */
export const LOOP_TRIP = 14;
/** Runtime spill base loaded from env.spill_base global — keeps cache valid across grow. */
export const SPILL_BASE = 15;
export const LOCAL_COUNT = 16;

/** x86-64 JIT locals: rax..r15, rflags, rip, temps — all i64 */
export const REG64 = {
  RAX: 0, RCX: 1, RDX: 2, RBX: 3, RSP: 4, RBP: 5, RSI: 6, RDI: 7,
  R8: 8, R9: 9, R10: 10, R11: 11, R12: 12, R13: 13, R14: 14, R15: 15,
  RFLAGS: 16, RIP: 17,
};
export const T64_0 = 18;
export const T64_1 = 19;
export const T64_2 = 20;
export const T64_3 = 21;
export const LOCAL_COUNT_64 = 22;

/**
 * Build a 64-bit JIT block module.
 * export run() -> i64  (next rip; 0 = halt)
 * Locals 0..15 = rax..r15, 16 = rflags, 17 = rip (mirrored at regBase as i64s)
 */
export function buildBlockModule64(codeBodyEmitter, { regBase, localCount, guestBase }) {
  const types = [];
  types.push(0x60, ...leb128u(0), ...leb128u(1), 0x7e); // ()->i64
  types.push(0x60, ...leb128u(1), 0x7e, ...leb128u(1), 0x7f); // (i64)->i32

  const imp = [];
  const env = [...new TextEncoder().encode("env")];
  const memName = [...new TextEncoder().encode("memory")];
  const hostName = [...new TextEncoder().encode("host_import")];
  imp.push(...leb128u(env.length), ...env, ...leb128u(memName.length), ...memName, 0x02, 0x00, ...leb128u(1));
  imp.push(...leb128u(env.length), ...env, ...leb128u(hostName.length), ...hostName, 0x00, ...leb128u(1));

  const funcs = [...leb128u(1), ...leb128u(0)];
  const runName = [...new TextEncoder().encode("run")];
  const exports = [...leb128u(1), ...leb128u(runName.length), ...runName, 0x00, ...leb128u(1)];

  const body = new WasmEmitter();
  body.u32(1);
  body.u32(localCount);
  body.op(0x7e); // i64

  for (let i = 0; i < 18; i++) {
    body.i32_const(regBase + i * 8);
    body.i64_load(3, 0);
    body.local_set(i);
  }

  codeBodyEmitter(body, { regBase, guestBase, hostImportFunc: 0 });
  body.end();

  const bodyBytes = body.bytes();
  const funcBody = [...leb128u(bodyBytes.length), ...bodyBytes];
  const codeSec = [...leb128u(1), ...funcBody];

  return new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...section(1, [...leb128u(2), ...types]),
    ...section(2, [...leb128u(2), ...imp]),
    ...section(3, funcs),
    ...section(7, exports),
    ...section(10, codeSec),
  ]);
}
