/**
 * `btoa`, `atob`, `TextEncoder` and `TextDecoder` for the QuickJS sandbox, which ships none of
 * them, so the same tool code (e.g. building a base64url mail payload) runs here as on Deno and
 * workerd. Semantics follow the WHATWG specs: `btoa` takes Latin-1 and throws
 * `InvalidCharacterError` above U+00FF; the codecs are UTF-8 only.
 */
export const WEB_ENCODING_GLOBALS_SOURCE = String.raw`(() => {
  "use strict";
  const define = (name, value) => {
    if (typeof globalThis[name] !== "undefined") return;
    Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: false });
  };
  const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const invalidCharacter = (message) => {
    const error = new Error(message);
    error.name = "InvalidCharacterError";
    return error;
  };
  const requireArgument = (name, count) => {
    if (count === 0) throw new TypeError(name + ": 1 argument required, but only 0 present.");
  };

  define("btoa", function btoa(data) {
    requireArgument("btoa", arguments.length);
    const input = String(data);
    let output = "";
    for (let i = 0; i < input.length; i += 3) {
      const a = input.charCodeAt(i);
      const b = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      const c = i + 2 < input.length ? input.charCodeAt(i + 2) : 0;
      if (a > 0xff || b > 0xff || c > 0xff) {
        throw invalidCharacter("The string to be encoded contains characters outside of the Latin1 range.");
      }
      const bits = (a << 16) | (b << 8) | c;
      output += ALPHABET[(bits >> 18) & 63] + ALPHABET[(bits >> 12) & 63];
      output += i + 1 < input.length ? ALPHABET[(bits >> 6) & 63] : "=";
      output += i + 2 < input.length ? ALPHABET[bits & 63] : "=";
    }
    return output;
  });

  define("atob", function atob(data) {
    requireArgument("atob", arguments.length);
    let input = String(data).replace(/[\t\n\f\r ]/g, "");
    if (input.length % 4 === 0) input = input.replace(/==?$/, "");
    if (input.length % 4 === 1 || /[^A-Za-z0-9+/]/.test(input)) {
      throw invalidCharacter("The string to be decoded is not correctly encoded.");
    }
    let output = "";
    let buffer = 0;
    let bits = 0;
    for (let i = 0; i < input.length; i++) {
      buffer = (buffer << 6) | ALPHABET.indexOf(input[i]);
      bits += 6;
      if (bits >= 8) {
        bits -= 8;
        output += String.fromCharCode((buffer >> bits) & 0xff);
        buffer &= (1 << bits) - 1;
      }
    }
    return output;
  });

  const UTF8_LABELS = ["utf-8", "utf8", "unicode-1-1-utf-8"];

  const utf8Bytes = (code) => {
    if (code < 0x80) return [code];
    if (code < 0x800) return [0xc0 | (code >> 6), 0x80 | (code & 63)];
    if (code < 0x10000) return [0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63)];
    return [0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63)];
  };
  // Each code point with the number of UTF-16 units it took; lone surrogates become U+FFFD.
  const codePoints = function* (text) {
    for (let i = 0; i < text.length; i++) {
      let code = text.charCodeAt(i);
      let units = 1;
      if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
          units = 2;
          i++;
        }
      }
      if (code >= 0xd800 && code <= 0xdfff) code = 0xfffd;
      yield [code, units];
    }
  };

  class TextEncoder {
    get encoding() {
      return "utf-8";
    }
    encode(input = "") {
      const bytes = [];
      for (const [code] of codePoints(String(input))) bytes.push(...utf8Bytes(code));
      return new Uint8Array(bytes);
    }
    encodeInto(source, destination) {
      if (!(destination instanceof Uint8Array)) {
        throw new TypeError("TextEncoder.encodeInto: destination must be a Uint8Array.");
      }
      let read = 0;
      let written = 0;
      for (const [code, units] of codePoints(String(source))) {
        const bytes = utf8Bytes(code);
        if (written + bytes.length > destination.length) break;
        destination.set(bytes, written);
        written += bytes.length;
        read += units;
      }
      return { read, written };
    }
  }

  class TextDecoder {
    constructor(label = "utf-8", options = {}) {
      if (!UTF8_LABELS.includes(String(label).trim().toLowerCase())) {
        throw new RangeError("TextDecoder: only utf-8 is supported, got " + String(label) + ".");
      }
      this.fatal = Boolean(options && options.fatal);
      this.ignoreBOM = Boolean(options && options.ignoreBOM);
      this.pending = [];
      this.started = false;
    }
    get encoding() {
      return "utf-8";
    }
    decode(input, options = {}) {
      let chunk;
      if (input === undefined) chunk = new Uint8Array(0);
      else if (input instanceof ArrayBuffer) chunk = new Uint8Array(input);
      else if (ArrayBuffer.isView(input)) chunk = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
      else throw new TypeError("TextDecoder.decode: input must be an ArrayBuffer or ArrayBufferView.");
      const stream = Boolean(options && options.stream);
      const bytes = this.pending.length > 0 ? Uint8Array.from([...this.pending, ...chunk]) : chunk;
      this.pending = [];
      let output = "";
      let i = 0;
      if (!this.started) {
        // With stream, a BOM split across chunks waits for the rest of its bytes.
        if (stream && !this.ignoreBOM && bytes.length < 3 && [0xef, 0xbb, 0xbf].slice(0, bytes.length).every((byte, index) => bytes[index] === byte)) {
          this.pending = Array.from(bytes);
          return "";
        }
        if (!this.ignoreBOM && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
        this.started = bytes.length > 0;
      }
      const replace = () => {
        if (this.fatal) throw new TypeError("TextDecoder.decode: the encoded data was not valid utf-8.");
        output += "\uFFFD";
      };
      while (i < bytes.length) {
        const lead = bytes[i];
        if (lead < 0x80) {
          output += String.fromCharCode(lead);
          i++;
          continue;
        }
        let needed;
        let code;
        let lower = 0x80;
        let upper = 0xbf;
        if (lead >= 0xc2 && lead <= 0xdf) { needed = 1; code = lead & 0x1f; }
        else if (lead >= 0xe0 && lead <= 0xef) {
          needed = 2; code = lead & 0x0f;
          if (lead === 0xe0) lower = 0xa0;
          if (lead === 0xed) upper = 0x9f;
        } else if (lead >= 0xf0 && lead <= 0xf4) {
          needed = 3; code = lead & 0x07;
          if (lead === 0xf0) lower = 0x90;
          if (lead === 0xf4) upper = 0x8f;
        } else {
          replace();
          i++;
          continue;
        }
        let consumed = 1;
        while (consumed <= needed) {
          const byte = bytes[i + consumed];
          if (byte === undefined || byte < lower || byte > upper) break;
          code = (code << 6) | (byte & 0x3f);
          lower = 0x80;
          upper = 0xbf;
          consumed++;
        }
        if (consumed <= needed) {
          if (stream && i + consumed === bytes.length) {
            this.pending = Array.from(bytes.subarray(i));
            break;
          }
          replace();
          i += consumed;
          continue;
        }
        output += String.fromCodePoint(code);
        i += consumed;
      }
      if (!stream) this.started = false;
      return output;
    }
  }

  define("TextEncoder", TextEncoder);
  define("TextDecoder", TextDecoder);
})();`;
