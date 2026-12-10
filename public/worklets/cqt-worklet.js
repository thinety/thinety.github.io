// Keep this file in `public/` so it is served as a raw ES module instead of
// being rewritten by Vite/Astro's main-thread HMR machinery.
import "./textdecoder-shim.js";
import { initSync, CqtEngine } from "../pkg/wasm_cqt.js";

class CqtProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const { wasmBytes, sampleRate } = options.processorOptions;

    // Instantiate synchronously from bytes pre-fetched by the main thread.
    // AudioWorkletGlobalScope has no `fetch`, so the glue cannot load the wasm
    // file by itself.
    const wasm = initSync({ module: wasmBytes });
    this.wasmMemory = wasm.memory;

    // A0 (27.5 Hz) through C8: all 88 standard piano keys.
    // 36 CQT bins/octave (3 per semitone), 512-sample hop.
    this.engine = new CqtEngine(sampleRate, 27.5, 88, 36, 512);
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0]) return true;

    const ready = this.engine.push_samples(input[0]);

    if (ready) {
      const ptr = this.engine.notes_ptr();
      const len = this.engine.notes_len();
      const view = new Float32Array(this.wasmMemory.buffer, ptr, len);

      // Keep every message independent: the wasm buffer is reused in place.
      this.port.postMessage(new Float32Array(view));
    }

    return true;
  }
}

registerProcessor("cqt-processor", CqtProcessor);
