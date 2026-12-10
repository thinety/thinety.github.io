// `AudioWorkletGlobalScope` does not expose the Encoding API
// (`TextDecoder` / `TextEncoder`) in all browsers, but wasm-bindgen's glue
// instantiates a `TextDecoder` at module-evaluation time. Install a small
// UTF-8-only fallback before `../pkg/wasm_cqt.js` is evaluated.
//
// This module must be imported before the wasm-bindgen module in
// `cqt-worklet.js`; ES module dependencies evaluate in source order.

if (typeof globalThis.TextDecoder === "undefined") {
  class AudioWorkletTextDecoder {
    constructor() {
      this.encoding = "utf-8";
      this.fatal = false;
      this.ignoreBOM = false;
    }

    decode(input) {
      if (input === undefined) return "";

      let bytes;
      if (input instanceof Uint8Array) {
        bytes = input;
      } else if (ArrayBuffer.isView(input)) {
        bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      } else {
        bytes = new Uint8Array(input);
      }

      let out = "";
      let i = 0;

      // Skip a UTF-8 byte-order mark.
      if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
        i = 3;
      }

      while (i < bytes.length) {
        const b0 = bytes[i++];

        if (b0 < 0x80) {
          out += String.fromCharCode(b0);
        } else if (b0 < 0xe0 && i < bytes.length) {
          out += String.fromCharCode(((b0 & 0x1f) << 6) | (bytes[i++] & 0x3f));
        } else if (b0 < 0xf0 && i + 1 < bytes.length) {
          out += String.fromCharCode(
            ((b0 & 0x0f) << 12) | ((bytes[i++] & 0x3f) << 6) | (bytes[i++] & 0x3f),
          );
        } else if (b0 < 0xf8 && i + 2 < bytes.length) {
          let codePoint =
            ((b0 & 0x07) << 18) |
            ((bytes[i++] & 0x3f) << 12) |
            ((bytes[i++] & 0x3f) << 6) |
            (bytes[i++] & 0x3f);
          codePoint -= 0x10000;
          out += String.fromCharCode(0xd800 + (codePoint >> 10), 0xdc00 + (codePoint & 0x3ff));
        } else {
          out += "\ufffd";
        }
      }

      return out;
    }
  }

  Object.defineProperty(globalThis, "TextDecoder", {
    value: AudioWorkletTextDecoder,
    configurable: true,
    writable: true,
  });
}

if (typeof globalThis.TextEncoder === "undefined") {
  class AudioWorkletTextEncoder {
    constructor() {
      this.encoding = "utf-8";
    }

    encode(input = "") {
      const text = String(input);
      const bytes = [];

      for (let i = 0; i < text.length; i++) {
        let codePoint = text.codePointAt(i);
        if (codePoint > 0xffff) i++;

        if (codePoint < 0x80) {
          bytes.push(codePoint);
        } else if (codePoint < 0x800) {
          bytes.push(0xc0 | (codePoint >> 6), 0x80 | (codePoint & 0x3f));
        } else if (codePoint < 0x10000) {
          bytes.push(
            0xe0 | (codePoint >> 12),
            0x80 | ((codePoint >> 6) & 0x3f),
            0x80 | (codePoint & 0x3f),
          );
        } else {
          bytes.push(
            0xf0 | (codePoint >> 18),
            0x80 | ((codePoint >> 12) & 0x3f),
            0x80 | ((codePoint >> 6) & 0x3f),
            0x80 | (codePoint & 0x3f),
          );
        }
      }

      return new Uint8Array(bytes);
    }
  }

  Object.defineProperty(globalThis, "TextEncoder", {
    value: AudioWorkletTextEncoder,
    configurable: true,
    writable: true,
  });
}
