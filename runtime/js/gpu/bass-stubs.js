/**
 * Host stubs for BASS.dll — PopCap loads OGG via BASS_StreamCreateFile /
 * BASS_SampleLoad. Emulating the real DLL dies inside codecs / DSound;
 * these stubs return success and unique handles so LoadingThreadProc can finish.
 */

export function createBassStubs(runner) {
  let nextHandle = 0xb0000001;
  const channels = new Map(); // handle → { path, kind, source, gain, loop }
  let lastError = 0; // BASS_OK
  const BASS_OK = 0;
  /** @type {AudioContext | null} */
  let audioCtx = null;
  const bufferCache = new Map(); // path → AudioBuffer

  function ret(nArgs, value) {
    return { value: value | 0, stdcall: nArgs };
  }

  function arg(cpu, i) {
    return cpu.readU32((cpu.esp + 4 + i * 4) >>> 0) >>> 0;
  }

  function readPath(cpu, ptr, memFlag) {
    if (!ptr) return "";
    if (memFlag) return `[mem:0x${ptr.toString(16)}]`;
    // ANSI path (PvZ uses char*)
    let s = "";
    for (let i = 0; i < 512; i++) {
      const c = cpu.readU8(ptr + i);
      if (!c) break;
      s += String.fromCharCode(c);
    }
    return s;
  }

  function ensureAudio() {
    if (audioCtx) return audioCtx;
    if (globalThis.__nxwAudioCtx) {
      audioCtx = globalThis.__nxwAudioCtx;
      return audioCtx;
    }
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) return null;
    audioCtx = new AC();
    globalThis.__nxwAudioCtx = audioCtx;
    return audioCtx;
  }

  function normBassPath(path) {
    return String(path || "")
      .replace(/\\/g, "/")
      .replace(/^(\.\/)+/, "")
      .toLowerCase();
  }

  function resolveSoundBytes(path) {
    const fs = runner.fs;
    if (!fs?.files || !path) return null;
    const p = normBassPath(path);
    const base = p.replace(/^.*\//, "sounds/").replace(/\.(mo3|wav|mp3|ogg)$/i, "");
    const candidates = [
      p,
      p.startsWith("sounds/") ? p : `sounds/${p}`,
      p.replace(/^.*\//, "sounds/"),
      // Host-converted theme: sounds/mainmusic.mo3 → sounds/mainmusic.ogg
      `${base}.ogg`,
      p.replace(/\.mo3$/i, ".ogg"),
      p.replace(/\.wav$/i, ".ogg"),
    ];
    for (const c of candidates) {
      const hit = fs.files.get(c) || fs.resolve?.(c);
      if (hit && hit.length > 64) {
        // Prefer OGG over MO3 when both exist.
        if (/\.mo3$/i.test(c) && (fs.files.get(`${base}.ogg`) || fs.resolve?.(`${base}.ogg`))) {
          const ogg = fs.files.get(`${base}.ogg`) || fs.resolve(`${base}.ogg`);
          if (ogg?.length > 64) return { path: `${base}.ogg`, bytes: ogg };
        }
        return { path: c, bytes: hit };
      }
    }
    return null;
  }

  async function decodePath(path) {
    const key = normBassPath(path);
    if (bufferCache.has(key)) return bufferCache.get(key);
    const ctx = ensureAudio();
    if (!ctx) return null;
    const resolved = resolveSoundBytes(path);
    if (!resolved) return null;
    // Browser can decode OGG/WAV/MP3; MO3 needs a real BASS/OpenMPT decoder.
    if (/\.mo3$/i.test(resolved.path)) {
      if (!runner._bassMo3Logged) {
        runner._bassMo3Logged = true;
        runner.writeConsole?.(
          `[bass] ${resolved.path} is MO3 — Web Audio cannot decode it; SFX/OGG still play\n`
        );
      }
      return null;
    }
    try {
      const copy = resolved.bytes.buffer.slice(
        resolved.bytes.byteOffset,
        resolved.bytes.byteOffset + resolved.bytes.byteLength
      );
      const buf = await ctx.decodeAudioData(copy);
      bufferCache.set(key, buf);
      return buf;
    } catch (e) {
      runner.writeConsole?.(`[bass] decode failed ${resolved.path}: ${e?.message || e}\n`);
      return null;
    }
  }

  function stopChannel(ch) {
    try {
      ch?.source?.stop?.();
    } catch {
      /* already stopped */
    }
    ch.source = null;
  }

  async function playChannel(handle, restart) {
    const ch = channels.get(handle);
    if (!ch) return;
    const ctx = ensureAudio();
    if (!ctx) return;
    if (ctx.state === "suspended") {
      try {
        await ctx.resume();
      } catch {
        /* autoplay gate */
      }
    }
    const buf = await decodePath(ch.path);
    if (!buf) return;
    stopChannel(ch);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = !!ch.loop || ch.kind === "music" || /\.mo3$/i.test(ch.path || "");
    const gain = ctx.createGain();
    gain.gain.value = ch.volume != null ? ch.volume : 1;
    src.connect(gain);
    gain.connect(ctx.destination);
    ch.source = src;
    ch.gain = gain;
    try {
      src.start(0);
      if (!runner._bassPlayLogged) {
        runner._bassPlayLogged = true;
        runner.writeConsole?.(`[bass] playing ${ch.path}\n`);
      }
    } catch (e) {
      runner.writeConsole?.(`[bass] play failed: ${e?.message || e}\n`);
    }
  }

  function allocHandle(kind, path) {
    const h = nextHandle++;
    channels.set(h, { kind, path, source: null, gain: null, loop: kind === "music", volume: 1 });
    lastError = BASS_OK;
    return h;
  }

  const handlers = {
    BASS_Init: (cpu) => {
      // BOOL BASS_Init(int device, DWORD freq, DWORD flags, HWND win, GUID*)
      lastError = BASS_OK;
      if (!runner._bassInitLogged) {
        runner._bassInitLogged = true;
        runner.writeConsole?.("[bass] BASS_Init OK (host stub)\n");
      }
      return ret(5, 1);
    },
    BASS_Free: () => {
      channels.clear();
      lastError = BASS_OK;
      return ret(0, 1);
    },
    BASS_GetVersion: () => ret(0, 0x02040000),
    BASS_SetConfig: () => {
      lastError = BASS_OK;
      return ret(2, 1);
    },
    BASS_GetConfig: () => {
      lastError = BASS_OK;
      return ret(1, 0);
    },
    BASS_SetVolume: () => {
      lastError = BASS_OK;
      return ret(1, 1);
    },
    /** Old BASS 1.x API still probed by PopCap — wrong stdcall arity triggers GS failure. */
    BASS_SetGlobalVolumes: () => {
      lastError = BASS_OK;
      return ret(3, 1);
    },
    BASS_GetGlobalVolumes: () => {
      lastError = BASS_OK;
      return ret(3, 1);
    },
    BASS_GetVolume: () => {
      lastError = BASS_OK;
      return ret(0, 10000);
    },
    BASS_Start: () => {
      lastError = BASS_OK;
      return ret(0, 1);
    },
    BASS_Stop: () => {
      lastError = BASS_OK;
      return ret(0, 1);
    },
    BASS_Pause: () => {
      lastError = BASS_OK;
      return ret(0, 1);
    },
    BASS_GetInfo: (cpu) => {
      const p = arg(cpu, 0);
      if (p) {
        // BASS_INFO — zero then set size/flags roughly
        for (let i = 0; i < 64; i++) cpu.writeU8(p + i, 0);
        cpu.writeU32(p, 64);
        cpu.writeU32(p + 4, 44100);
      }
      lastError = BASS_OK;
      return ret(1, 1);
    },
    BASS_ErrorGetCode: () => ret(0, lastError),

    BASS_StreamCreateFile: (cpu) => {
      // HSTREAM BASS_StreamCreateFile(BOOL mem, void* file, QWORD off, QWORD len, DWORD flags)
      const memFlag = arg(cpu, 0);
      const file = arg(cpu, 1);
      const path = readPath(cpu, file, memFlag);
      const h = allocHandle("stream", path);
      if (!runner._bassStreamLogged) {
        runner._bassStreamLogged = true;
        runner.writeConsole?.(`[bass] StreamCreateFile ${path || "(mem)"} → 0x${h.toString(16)}\n`);
      }
      return ret(7, h); // mem + file + offset(lo/hi) + length(lo/hi) + flags = 7 dwords on x86? 
      // Actually QWORD is 2 dwords each: mem, file, off_lo, off_hi, len_lo, len_hi, flags = 7
    },
    BASS_StreamCreate: (cpu) => {
      const h = allocHandle("stream", "user");
      return ret(4, h);
    },
    BASS_StreamCreateURL: (cpu) => {
      const h = allocHandle("stream", readPath(cpu, arg(cpu, 0), 0));
      return ret(5, h);
    },
    BASS_StreamCreateFileUser: (cpu) => {
      const h = allocHandle("stream", "user");
      return ret(4, h);
    },
    BASS_StreamFree: (cpu) => {
      channels.delete(arg(cpu, 0));
      lastError = BASS_OK;
      return ret(1, 1);
    },
    BASS_StreamGetFilePosition: () => {
      lastError = BASS_OK;
      return ret(2, 0);
    },
    BASS_StreamGetTags: () => {
      lastError = BASS_OK;
      return ret(2, 0);
    },

    BASS_SampleLoad: (cpu) => {
      // HSAMPLE BASS_SampleLoad(BOOL mem, void* file, QWORD offset, DWORD length, DWORD max, DWORD flags)
      const memFlag = arg(cpu, 0);
      const file = arg(cpu, 1);
      const path = readPath(cpu, file, memFlag);
      const h = allocHandle("sample", path);
      if ((channels.size & 0x3f) === 1) {
        runner.writeConsole?.(`[bass] SampleLoad ${path || "(mem)"} → 0x${h.toString(16)}\n`);
      }
      return ret(7, h); // mem, file, off_lo, off_hi, length, max, flags
    },
    BASS_SampleCreate: (cpu) => {
      const h = allocHandle("sample", "create");
      return ret(5, h);
    },
    BASS_SampleCreateDone: (cpu) => {
      lastError = BASS_OK;
      return ret(1, arg(cpu, 0) || allocHandle("sample", "done"));
    },
    BASS_SampleFree: (cpu) => {
      channels.delete(arg(cpu, 0));
      lastError = BASS_OK;
      return ret(1, 1);
    },
    BASS_SampleGetChannel: (cpu) => {
      const sample = channels.get(arg(cpu, 0));
      const h = allocHandle("channel", sample?.path || `from-${arg(cpu, 0).toString(16)}`);
      return ret(2, h);
    },
    BASS_SampleGetInfo: () => {
      lastError = BASS_OK;
      return ret(2, 1);
    },
    BASS_SampleSetInfo: () => {
      lastError = BASS_OK;
      return ret(2, 1);
    },
    BASS_SampleStop: () => {
      lastError = BASS_OK;
      return ret(1, 1);
    },

    BASS_MusicLoad: (cpu) => {
      const h = allocHandle("music", readPath(cpu, arg(cpu, 1), arg(cpu, 0)));
      return ret(6, h);
    },
    BASS_MusicFree: (cpu) => {
      channels.delete(arg(cpu, 0));
      return ret(1, 1);
    },
    BASS_MusicGetName: () => ret(1, 0),
    BASS_MusicGetOrders: () => ret(1, 0),
    BASS_MusicGetOrderPosition: () => ret(1, 0),
    BASS_MusicGetAttribute: () => ret(2, 0),
    BASS_MusicSetAttribute: () => ret(3, 1),

    BASS_ChannelPlay: (cpu) => {
      const handle = arg(cpu, 0);
      const restart = arg(cpu, 1);
      lastError = BASS_OK;
      // Fire-and-forget host decode/play (autoplay may delay until user click).
      playChannel(handle, restart).catch(() => {});
      return ret(2, 1);
    },
    BASS_ChannelStop: (cpu) => {
      stopChannel(channels.get(arg(cpu, 0)));
      lastError = BASS_OK;
      return ret(1, 1);
    },
    BASS_ChannelPause: (cpu) => {
      const ch = channels.get(arg(cpu, 0));
      if (ch?.gain && audioCtx) {
        try {
          ch.gain.gain.value = 0;
        } catch {
          /* ignore */
        }
      } else stopChannel(ch);
      lastError = BASS_OK;
      return ret(1, 1);
    },
    BASS_ChannelIsActive: (cpu) => {
      const ch = channels.get(arg(cpu, 0));
      lastError = BASS_OK;
      // 1 = BASS_ACTIVE_PLAYING, 0 = STOPPED
      return ret(1, ch?.source ? 1 : 0);
    },
    BASS_ChannelPreBuf: () => {
      lastError = BASS_OK;
      return ret(2, 1);
    },
    BASS_ChannelSetAttributes: () => {
      lastError = BASS_OK;
      return ret(4, 1);
    },
    BASS_ChannelGetAttributes: () => {
      lastError = BASS_OK;
      return ret(4, 1);
    },
    BASS_ChannelSetPosition: () => {
      lastError = BASS_OK;
      return ret(3, 1);
    },
    BASS_ChannelGetPosition: () => {
      lastError = BASS_OK;
      return ret(2, 0);
    },
    BASS_ChannelGetLength: () => {
      lastError = BASS_OK;
      return ret(2, 44100 * 4);
    },
    BASS_ChannelSetFlags: () => {
      lastError = BASS_OK;
      return ret(3, 1);
    },
    BASS_ChannelSlideAttributes: () => {
      lastError = BASS_OK;
      return ret(5, 1);
    },
    BASS_ChannelIsSliding: () => {
      lastError = BASS_OK;
      return ret(2, 0);
    },
    BASS_ChannelGetLevel: () => {
      lastError = BASS_OK;
      return ret(1, 0);
    },
    BASS_ChannelSetSync: (cpu) => {
      const h = allocHandle("sync", "sync");
      return ret(5, h);
    },
    BASS_ChannelRemoveSync: () => {
      lastError = BASS_OK;
      return ret(2, 1);
    },
    BASS_ChannelGetData: () => {
      lastError = BASS_OK;
      return ret(3, 0);
    },
    BASS_ChannelBytes2Seconds: () => {
      lastError = BASS_OK;
      return ret(2, 0); // float return — approx 0
    },
    BASS_ChannelSeconds2Bytes: () => {
      lastError = BASS_OK;
      return ret(2, 0);
    },
    BASS_ChannelGetInfo: () => {
      lastError = BASS_OK;
      return ret(2, 1);
    },
    BASS_ChannelGetDevice: () => {
      lastError = BASS_OK;
      return ret(1, 0);
    },
    BASS_ChannelSetFX: (cpu) => {
      const h = allocHandle("fx", "fx");
      return ret(3, h);
    },
    BASS_ChannelRemoveFX: () => {
      lastError = BASS_OK;
      return ret(2, 1);
    },
    BASS_FXSetParameters: () => {
      lastError = BASS_OK;
      return ret(2, 1);
    },
    BASS_FXGetParameters: () => {
      lastError = BASS_OK;
      return ret(2, 1);
    },
    BASS_Update: () => {
      lastError = BASS_OK;
      return ret(1, 1);
    },
    BASS_GetCPU: () => ret(0, 0),
    BASS_GetDevice: () => ret(0, 0),
    BASS_SetDevice: () => ret(1, 1),
    BASS_GetDeviceDescription: () => ret(1, 0),
    BASS_GetDSoundObject: () => ret(1, 0),
    BASS_PluginLoad: () => ret(2, 0),
    BASS_PluginFree: () => ret(1, 1),
    BASS_Apply3D: () => ret(0, 0),
    BASS_Set3DFactors: () => ret(3, 1),
    BASS_Get3DFactors: () => ret(3, 1),
    BASS_Set3DPosition: () => ret(3, 1),
    BASS_Get3DPosition: () => ret(3, 1),
    BASS_SetEAXParameters: () => ret(4, 1),
    BASS_GetEAXParameters: () => ret(4, 1),
    BASS_ChannelSet3DAttributes: () => ret(6, 1),
    BASS_ChannelGet3DAttributes: () => ret(6, 1),
    BASS_ChannelSet3DPosition: () => ret(4, 1),
    BASS_ChannelGet3DPosition: () => ret(4, 1),
    BASS_ChannelSetEAXMix: () => ret(2, 1),
    BASS_ChannelGetEAXMix: () => ret(2, 1),
    BASS_ChannelSetDSP: (cpu) => ret(4, allocHandle("dsp", "dsp")),
    BASS_ChannelRemoveDSP: () => ret(2, 1),
    BASS_ChannelSetLink: () => ret(2, 1),
    BASS_ChannelRemoveLink: () => ret(2, 1),
    BASS_RecordInit: () => ret(1, 0),
    BASS_RecordFree: () => ret(0, 1),
    BASS_RecordGetDevice: () => ret(0, -1),
    BASS_RecordGetDeviceDescription: () => ret(1, 0),
    BASS_RecordGetInfo: () => ret(1, 0),
    BASS_RecordGetInput: () => ret(1, -1),
    BASS_RecordGetInputName: () => ret(1, 0),
    BASS_RecordSetDevice: () => ret(1, 0),
    BASS_RecordSetInput: () => ret(2, 0),
    BASS_RecordStart: () => ret(4, 0),
  };

  function wrap(name, fn) {
    return (cpu) => {
      if (name.includes("Load") || name.includes("Stream") || name.includes("Sample") || name === "BASS_Init") {
        /* already logged inside those handlers */
      } else if (!runner._bassCallQuiet) {
        // silence hot Channel* spam after first few
      }
      return fn(cpu);
    };
  }

  const wrapped = {};
  for (const [name, fn] of Object.entries(handlers)) {
    wrapped[name] = wrap(name, fn);
  }

  function resolve(_dll, fn) {
    const name = String(fn);
    if (wrapped[name]) return wrapped[name];
    if (name.startsWith("BASS_") || name === "_") {
      return () => {
        lastError = BASS_OK;
        return ret(4, 1);
      };
    }
    return null;
  }

  return { resolve, handlers: wrapped };
}
