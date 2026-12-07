var __create = Object.create;
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __getProtoOf = Object.getPrototypeOf;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __require = /* @__PURE__ */ ((x) => typeof require !== "undefined" ? require : typeof Proxy !== "undefined" ? new Proxy(x, {
  get: (a, b) => (typeof require !== "undefined" ? require : a)[b]
}) : x)(function(x) {
  if (typeof require !== "undefined") return require.apply(this, arguments);
  throw Error('Dynamic require of "' + x + '" is not supported');
});
var __esm = (fn, res, err) => function __init() {
  if (err) throw err[0];
  try {
    return fn && (res = (0, fn[__getOwnPropNames(fn)[0]])(fn = 0)), res;
  } catch (e) {
    throw err = [e], e;
  }
};
var __commonJS = (cb, mod) => function __require2() {
  try {
    return mod || (0, cb[__getOwnPropNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
  } catch (e) {
    throw mod = 0, e;
  }
};
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toESM = (mod, isNodeMode, target) => (target = mod != null ? __create(__getProtoOf(mod)) : {}, __copyProps(
  // If the importer is in node compatibility mode or this is not an ESM
  // file that has been converted to a CommonJS file using a Babel-
  // compatible transform (i.e. "__esModule" has not been set), then set
  // "default" to the CommonJS "module.exports" for node compatibility.
  isNodeMode || !mod || !mod.__esModule ? __defProp(target, "default", { value: mod, enumerable: true }) : target,
  mod
));
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/base64-js/index.js
var require_base64_js = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/base64-js/index.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    exports.byteLength = byteLength;
    exports.toByteArray = toByteArray;
    exports.fromByteArray = fromByteArray;
    var lookup = [];
    var revLookup = [];
    var Arr = typeof Uint8Array !== "undefined" ? Uint8Array : Array;
    var code = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    for (i = 0, len = code.length; i < len; ++i) {
      lookup[i] = code[i];
      revLookup[code.charCodeAt(i)] = i;
    }
    var i;
    var len;
    revLookup["-".charCodeAt(0)] = 62;
    revLookup["_".charCodeAt(0)] = 63;
    function getLens(b64) {
      var len2 = b64.length;
      if (len2 % 4 > 0) {
        throw new Error("Invalid string. Length must be a multiple of 4");
      }
      var validLen = b64.indexOf("=");
      if (validLen === -1) validLen = len2;
      var placeHoldersLen = validLen === len2 ? 0 : 4 - validLen % 4;
      return [validLen, placeHoldersLen];
    }
    function byteLength(b64) {
      var lens = getLens(b64);
      var validLen = lens[0];
      var placeHoldersLen = lens[1];
      return (validLen + placeHoldersLen) * 3 / 4 - placeHoldersLen;
    }
    function _byteLength(b64, validLen, placeHoldersLen) {
      return (validLen + placeHoldersLen) * 3 / 4 - placeHoldersLen;
    }
    function toByteArray(b64) {
      var tmp;
      var lens = getLens(b64);
      var validLen = lens[0];
      var placeHoldersLen = lens[1];
      var arr = new Arr(_byteLength(b64, validLen, placeHoldersLen));
      var curByte = 0;
      var len2 = placeHoldersLen > 0 ? validLen - 4 : validLen;
      var i2;
      for (i2 = 0; i2 < len2; i2 += 4) {
        tmp = revLookup[b64.charCodeAt(i2)] << 18 | revLookup[b64.charCodeAt(i2 + 1)] << 12 | revLookup[b64.charCodeAt(i2 + 2)] << 6 | revLookup[b64.charCodeAt(i2 + 3)];
        arr[curByte++] = tmp >> 16 & 255;
        arr[curByte++] = tmp >> 8 & 255;
        arr[curByte++] = tmp & 255;
      }
      if (placeHoldersLen === 2) {
        tmp = revLookup[b64.charCodeAt(i2)] << 2 | revLookup[b64.charCodeAt(i2 + 1)] >> 4;
        arr[curByte++] = tmp & 255;
      }
      if (placeHoldersLen === 1) {
        tmp = revLookup[b64.charCodeAt(i2)] << 10 | revLookup[b64.charCodeAt(i2 + 1)] << 4 | revLookup[b64.charCodeAt(i2 + 2)] >> 2;
        arr[curByte++] = tmp >> 8 & 255;
        arr[curByte++] = tmp & 255;
      }
      return arr;
    }
    function tripletToBase64(num) {
      return lookup[num >> 18 & 63] + lookup[num >> 12 & 63] + lookup[num >> 6 & 63] + lookup[num & 63];
    }
    function encodeChunk(uint8, start, end) {
      var tmp;
      var output = [];
      for (var i2 = start; i2 < end; i2 += 3) {
        tmp = (uint8[i2] << 16 & 16711680) + (uint8[i2 + 1] << 8 & 65280) + (uint8[i2 + 2] & 255);
        output.push(tripletToBase64(tmp));
      }
      return output.join("");
    }
    function fromByteArray(uint8) {
      var tmp;
      var len2 = uint8.length;
      var extraBytes = len2 % 3;
      var parts = [];
      var maxChunkLength = 16383;
      for (var i2 = 0, len22 = len2 - extraBytes; i2 < len22; i2 += maxChunkLength) {
        parts.push(encodeChunk(uint8, i2, i2 + maxChunkLength > len22 ? len22 : i2 + maxChunkLength));
      }
      if (extraBytes === 1) {
        tmp = uint8[len2 - 1];
        parts.push(
          lookup[tmp >> 2] + lookup[tmp << 4 & 63] + "=="
        );
      } else if (extraBytes === 2) {
        tmp = (uint8[len2 - 2] << 8) + uint8[len2 - 1];
        parts.push(
          lookup[tmp >> 10] + lookup[tmp >> 4 & 63] + lookup[tmp << 2 & 63] + "="
        );
      }
      return parts.join("");
    }
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/ieee754/index.js
var require_ieee754 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/ieee754/index.js"(exports) {
    init_inject_process();
    init_inject_buffer();
    exports.read = function(buffer, offset, isLE, mLen, nBytes) {
      var e, m;
      var eLen = nBytes * 8 - mLen - 1;
      var eMax = (1 << eLen) - 1;
      var eBias = eMax >> 1;
      var nBits = -7;
      var i = isLE ? nBytes - 1 : 0;
      var d = isLE ? -1 : 1;
      var s = buffer[offset + i];
      i += d;
      e = s & (1 << -nBits) - 1;
      s >>= -nBits;
      nBits += eLen;
      for (; nBits > 0; e = e * 256 + buffer[offset + i], i += d, nBits -= 8) {
      }
      m = e & (1 << -nBits) - 1;
      e >>= -nBits;
      nBits += mLen;
      for (; nBits > 0; m = m * 256 + buffer[offset + i], i += d, nBits -= 8) {
      }
      if (e === 0) {
        e = 1 - eBias;
      } else if (e === eMax) {
        return m ? NaN : (s ? -1 : 1) * Infinity;
      } else {
        m = m + Math.pow(2, mLen);
        e = e - eBias;
      }
      return (s ? -1 : 1) * m * Math.pow(2, e - mLen);
    };
    exports.write = function(buffer, value, offset, isLE, mLen, nBytes) {
      var e, m, c;
      var eLen = nBytes * 8 - mLen - 1;
      var eMax = (1 << eLen) - 1;
      var eBias = eMax >> 1;
      var rt = mLen === 23 ? Math.pow(2, -24) - Math.pow(2, -77) : 0;
      var i = isLE ? 0 : nBytes - 1;
      var d = isLE ? 1 : -1;
      var s = value < 0 || value === 0 && 1 / value < 0 ? 1 : 0;
      value = Math.abs(value);
      if (isNaN(value) || value === Infinity) {
        m = isNaN(value) ? 1 : 0;
        e = eMax;
      } else {
        e = Math.floor(Math.log(value) / Math.LN2);
        if (value * (c = Math.pow(2, -e)) < 1) {
          e--;
          c *= 2;
        }
        if (e + eBias >= 1) {
          value += rt / c;
        } else {
          value += rt * Math.pow(2, 1 - eBias);
        }
        if (value * c >= 2) {
          e++;
          c /= 2;
        }
        if (e + eBias >= eMax) {
          m = 0;
          e = eMax;
        } else if (e + eBias >= 1) {
          m = (value * c - 1) * Math.pow(2, mLen);
          e = e + eBias;
        } else {
          m = value * Math.pow(2, eBias - 1) * Math.pow(2, mLen);
          e = 0;
        }
      }
      for (; mLen >= 8; buffer[offset + i] = m & 255, i += d, m /= 256, mLen -= 8) {
      }
      e = e << mLen | m;
      eLen += mLen;
      for (; eLen > 0; buffer[offset + i] = e & 255, i += d, e /= 256, eLen -= 8) {
      }
      buffer[offset + i - d] |= s * 128;
    };
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/buffer/index.js
var require_buffer = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/buffer/index.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    var base64 = require_base64_js();
    var ieee754 = require_ieee754();
    var customInspectSymbol = typeof Symbol === "function" && typeof Symbol["for"] === "function" ? Symbol["for"]("nodejs.util.inspect.custom") : null;
    exports.Buffer = Buffer6;
    exports.SlowBuffer = SlowBuffer2;
    exports.INSPECT_MAX_BYTES = 50;
    var K_MAX_LENGTH = 2147483647;
    exports.kMaxLength = K_MAX_LENGTH;
    Buffer6.TYPED_ARRAY_SUPPORT = typedArraySupport();
    if (!Buffer6.TYPED_ARRAY_SUPPORT && typeof console !== "undefined" && typeof console.error === "function") {
      console.error(
        "This browser lacks typed array (Uint8Array) support which is required by `buffer` v5.x. Use `buffer` v4.x if you require old browser support."
      );
    }
    function typedArraySupport() {
      try {
        const arr = new Uint8Array(1);
        const proto = { foo: function() {
          return 42;
        } };
        Object.setPrototypeOf(proto, Uint8Array.prototype);
        Object.setPrototypeOf(arr, proto);
        return arr.foo() === 42;
      } catch (e) {
        return false;
      }
    }
    Object.defineProperty(Buffer6.prototype, "parent", {
      enumerable: true,
      get: function() {
        if (!Buffer6.isBuffer(this)) return void 0;
        return this.buffer;
      }
    });
    Object.defineProperty(Buffer6.prototype, "offset", {
      enumerable: true,
      get: function() {
        if (!Buffer6.isBuffer(this)) return void 0;
        return this.byteOffset;
      }
    });
    function createBuffer(length) {
      if (length > K_MAX_LENGTH) {
        throw new RangeError('The value "' + length + '" is invalid for option "size"');
      }
      const buf = new Uint8Array(length);
      Object.setPrototypeOf(buf, Buffer6.prototype);
      return buf;
    }
    function Buffer6(arg, encodingOrOffset, length) {
      if (typeof arg === "number") {
        if (typeof encodingOrOffset === "string") {
          throw new TypeError(
            'The "string" argument must be of type string. Received type number'
          );
        }
        return allocUnsafe(arg);
      }
      return from(arg, encodingOrOffset, length);
    }
    Buffer6.poolSize = 8192;
    function from(value, encodingOrOffset, length) {
      if (typeof value === "string") {
        return fromString(value, encodingOrOffset);
      }
      if (ArrayBuffer.isView(value)) {
        return fromArrayView(value);
      }
      if (value == null) {
        throw new TypeError(
          "The first argument must be one of type string, Buffer, ArrayBuffer, Array, or Array-like Object. Received type " + typeof value
        );
      }
      if (isInstance(value, ArrayBuffer) || value && isInstance(value.buffer, ArrayBuffer)) {
        return fromArrayBuffer(value, encodingOrOffset, length);
      }
      if (typeof SharedArrayBuffer !== "undefined" && (isInstance(value, SharedArrayBuffer) || value && isInstance(value.buffer, SharedArrayBuffer))) {
        return fromArrayBuffer(value, encodingOrOffset, length);
      }
      if (typeof value === "number") {
        throw new TypeError(
          'The "value" argument must not be of type number. Received type number'
        );
      }
      const valueOf = value.valueOf && value.valueOf();
      if (valueOf != null && valueOf !== value) {
        return Buffer6.from(valueOf, encodingOrOffset, length);
      }
      const b = fromObject(value);
      if (b) return b;
      if (typeof Symbol !== "undefined" && Symbol.toPrimitive != null && typeof value[Symbol.toPrimitive] === "function") {
        return Buffer6.from(value[Symbol.toPrimitive]("string"), encodingOrOffset, length);
      }
      throw new TypeError(
        "The first argument must be one of type string, Buffer, ArrayBuffer, Array, or Array-like Object. Received type " + typeof value
      );
    }
    Buffer6.from = function(value, encodingOrOffset, length) {
      return from(value, encodingOrOffset, length);
    };
    Object.setPrototypeOf(Buffer6.prototype, Uint8Array.prototype);
    Object.setPrototypeOf(Buffer6, Uint8Array);
    function assertSize(size) {
      if (typeof size !== "number") {
        throw new TypeError('"size" argument must be of type number');
      } else if (size < 0) {
        throw new RangeError('The value "' + size + '" is invalid for option "size"');
      }
    }
    function alloc(size, fill, encoding) {
      assertSize(size);
      if (size <= 0) {
        return createBuffer(size);
      }
      if (fill !== void 0) {
        return typeof encoding === "string" ? createBuffer(size).fill(fill, encoding) : createBuffer(size).fill(fill);
      }
      return createBuffer(size);
    }
    Buffer6.alloc = function(size, fill, encoding) {
      return alloc(size, fill, encoding);
    };
    function allocUnsafe(size) {
      assertSize(size);
      return createBuffer(size < 0 ? 0 : checked(size) | 0);
    }
    Buffer6.allocUnsafe = function(size) {
      return allocUnsafe(size);
    };
    Buffer6.allocUnsafeSlow = function(size) {
      return allocUnsafe(size);
    };
    function fromString(string, encoding) {
      if (typeof encoding !== "string" || encoding === "") {
        encoding = "utf8";
      }
      if (!Buffer6.isEncoding(encoding)) {
        throw new TypeError("Unknown encoding: " + encoding);
      }
      const length = byteLength(string, encoding) | 0;
      let buf = createBuffer(length);
      const actual = buf.write(string, encoding);
      if (actual !== length) {
        buf = buf.slice(0, actual);
      }
      return buf;
    }
    function fromArrayLike(array) {
      const length = array.length < 0 ? 0 : checked(array.length) | 0;
      const buf = createBuffer(length);
      for (let i = 0; i < length; i += 1) {
        buf[i] = array[i] & 255;
      }
      return buf;
    }
    function fromArrayView(arrayView) {
      if (isInstance(arrayView, Uint8Array)) {
        const copy = new Uint8Array(arrayView);
        return fromArrayBuffer(copy.buffer, copy.byteOffset, copy.byteLength);
      }
      return fromArrayLike(arrayView);
    }
    function fromArrayBuffer(array, byteOffset, length) {
      if (byteOffset < 0 || array.byteLength < byteOffset) {
        throw new RangeError('"offset" is outside of buffer bounds');
      }
      if (array.byteLength < byteOffset + (length || 0)) {
        throw new RangeError('"length" is outside of buffer bounds');
      }
      let buf;
      if (byteOffset === void 0 && length === void 0) {
        buf = new Uint8Array(array);
      } else if (length === void 0) {
        buf = new Uint8Array(array, byteOffset);
      } else {
        buf = new Uint8Array(array, byteOffset, length);
      }
      Object.setPrototypeOf(buf, Buffer6.prototype);
      return buf;
    }
    function fromObject(obj) {
      if (Buffer6.isBuffer(obj)) {
        const len = checked(obj.length) | 0;
        const buf = createBuffer(len);
        if (buf.length === 0) {
          return buf;
        }
        obj.copy(buf, 0, 0, len);
        return buf;
      }
      if (obj.length !== void 0) {
        if (typeof obj.length !== "number" || numberIsNaN(obj.length)) {
          return createBuffer(0);
        }
        return fromArrayLike(obj);
      }
      if (obj.type === "Buffer" && Array.isArray(obj.data)) {
        return fromArrayLike(obj.data);
      }
    }
    function checked(length) {
      if (length >= K_MAX_LENGTH) {
        throw new RangeError("Attempt to allocate Buffer larger than maximum size: 0x" + K_MAX_LENGTH.toString(16) + " bytes");
      }
      return length | 0;
    }
    function SlowBuffer2(length) {
      if (+length != length) {
        length = 0;
      }
      return Buffer6.alloc(+length);
    }
    Buffer6.isBuffer = function isBuffer(b) {
      return b != null && b._isBuffer === true && b !== Buffer6.prototype;
    };
    Buffer6.compare = function compare(a, b) {
      if (isInstance(a, Uint8Array)) a = Buffer6.from(a, a.offset, a.byteLength);
      if (isInstance(b, Uint8Array)) b = Buffer6.from(b, b.offset, b.byteLength);
      if (!Buffer6.isBuffer(a) || !Buffer6.isBuffer(b)) {
        throw new TypeError(
          'The "buf1", "buf2" arguments must be one of type Buffer or Uint8Array'
        );
      }
      if (a === b) return 0;
      let x = a.length;
      let y = b.length;
      for (let i = 0, len = Math.min(x, y); i < len; ++i) {
        if (a[i] !== b[i]) {
          x = a[i];
          y = b[i];
          break;
        }
      }
      if (x < y) return -1;
      if (y < x) return 1;
      return 0;
    };
    Buffer6.isEncoding = function isEncoding(encoding) {
      switch (String(encoding).toLowerCase()) {
        case "hex":
        case "utf8":
        case "utf-8":
        case "ascii":
        case "latin1":
        case "binary":
        case "base64":
        case "ucs2":
        case "ucs-2":
        case "utf16le":
        case "utf-16le":
          return true;
        default:
          return false;
      }
    };
    Buffer6.concat = function concat(list, length) {
      if (!Array.isArray(list)) {
        throw new TypeError('"list" argument must be an Array of Buffers');
      }
      if (list.length === 0) {
        return Buffer6.alloc(0);
      }
      let i;
      if (length === void 0) {
        length = 0;
        for (i = 0; i < list.length; ++i) {
          length += list[i].length;
        }
      }
      const buffer = Buffer6.allocUnsafe(length);
      let pos = 0;
      for (i = 0; i < list.length; ++i) {
        let buf = list[i];
        if (isInstance(buf, Uint8Array)) {
          if (pos + buf.length > buffer.length) {
            if (!Buffer6.isBuffer(buf)) buf = Buffer6.from(buf);
            buf.copy(buffer, pos);
          } else {
            Uint8Array.prototype.set.call(
              buffer,
              buf,
              pos
            );
          }
        } else if (!Buffer6.isBuffer(buf)) {
          throw new TypeError('"list" argument must be an Array of Buffers');
        } else {
          buf.copy(buffer, pos);
        }
        pos += buf.length;
      }
      return buffer;
    };
    function byteLength(string, encoding) {
      if (Buffer6.isBuffer(string)) {
        return string.length;
      }
      if (ArrayBuffer.isView(string) || isInstance(string, ArrayBuffer)) {
        return string.byteLength;
      }
      if (typeof string !== "string") {
        throw new TypeError(
          'The "string" argument must be one of type string, Buffer, or ArrayBuffer. Received type ' + typeof string
        );
      }
      const len = string.length;
      const mustMatch = arguments.length > 2 && arguments[2] === true;
      if (!mustMatch && len === 0) return 0;
      let loweredCase = false;
      for (; ; ) {
        switch (encoding) {
          case "ascii":
          case "latin1":
          case "binary":
            return len;
          case "utf8":
          case "utf-8":
            return utf8ToBytes(string).length;
          case "ucs2":
          case "ucs-2":
          case "utf16le":
          case "utf-16le":
            return len * 2;
          case "hex":
            return len >>> 1;
          case "base64":
            return base64ToBytes(string).length;
          default:
            if (loweredCase) {
              return mustMatch ? -1 : utf8ToBytes(string).length;
            }
            encoding = ("" + encoding).toLowerCase();
            loweredCase = true;
        }
      }
    }
    Buffer6.byteLength = byteLength;
    function slowToString(encoding, start, end) {
      let loweredCase = false;
      if (start === void 0 || start < 0) {
        start = 0;
      }
      if (start > this.length) {
        return "";
      }
      if (end === void 0 || end > this.length) {
        end = this.length;
      }
      if (end <= 0) {
        return "";
      }
      end >>>= 0;
      start >>>= 0;
      if (end <= start) {
        return "";
      }
      if (!encoding) encoding = "utf8";
      while (true) {
        switch (encoding) {
          case "hex":
            return hexSlice(this, start, end);
          case "utf8":
          case "utf-8":
            return utf8Slice(this, start, end);
          case "ascii":
            return asciiSlice(this, start, end);
          case "latin1":
          case "binary":
            return latin1Slice(this, start, end);
          case "base64":
            return base64Slice(this, start, end);
          case "ucs2":
          case "ucs-2":
          case "utf16le":
          case "utf-16le":
            return utf16leSlice(this, start, end);
          default:
            if (loweredCase) throw new TypeError("Unknown encoding: " + encoding);
            encoding = (encoding + "").toLowerCase();
            loweredCase = true;
        }
      }
    }
    Buffer6.prototype._isBuffer = true;
    function swap(b, n, m) {
      const i = b[n];
      b[n] = b[m];
      b[m] = i;
    }
    Buffer6.prototype.swap16 = function swap16() {
      const len = this.length;
      if (len % 2 !== 0) {
        throw new RangeError("Buffer size must be a multiple of 16-bits");
      }
      for (let i = 0; i < len; i += 2) {
        swap(this, i, i + 1);
      }
      return this;
    };
    Buffer6.prototype.swap32 = function swap32() {
      const len = this.length;
      if (len % 4 !== 0) {
        throw new RangeError("Buffer size must be a multiple of 32-bits");
      }
      for (let i = 0; i < len; i += 4) {
        swap(this, i, i + 3);
        swap(this, i + 1, i + 2);
      }
      return this;
    };
    Buffer6.prototype.swap64 = function swap64() {
      const len = this.length;
      if (len % 8 !== 0) {
        throw new RangeError("Buffer size must be a multiple of 64-bits");
      }
      for (let i = 0; i < len; i += 8) {
        swap(this, i, i + 7);
        swap(this, i + 1, i + 6);
        swap(this, i + 2, i + 5);
        swap(this, i + 3, i + 4);
      }
      return this;
    };
    Buffer6.prototype.toString = function toString() {
      const length = this.length;
      if (length === 0) return "";
      if (arguments.length === 0) return utf8Slice(this, 0, length);
      return slowToString.apply(this, arguments);
    };
    Buffer6.prototype.toLocaleString = Buffer6.prototype.toString;
    Buffer6.prototype.equals = function equals(b) {
      if (!Buffer6.isBuffer(b)) throw new TypeError("Argument must be a Buffer");
      if (this === b) return true;
      return Buffer6.compare(this, b) === 0;
    };
    Buffer6.prototype.inspect = function inspect() {
      let str = "";
      const max = exports.INSPECT_MAX_BYTES;
      str = this.toString("hex", 0, max).replace(/(.{2})/g, "$1 ").trim();
      if (this.length > max) str += " ... ";
      return "<Buffer " + str + ">";
    };
    if (customInspectSymbol) {
      Buffer6.prototype[customInspectSymbol] = Buffer6.prototype.inspect;
    }
    Buffer6.prototype.compare = function compare(target, start, end, thisStart, thisEnd) {
      if (isInstance(target, Uint8Array)) {
        target = Buffer6.from(target, target.offset, target.byteLength);
      }
      if (!Buffer6.isBuffer(target)) {
        throw new TypeError(
          'The "target" argument must be one of type Buffer or Uint8Array. Received type ' + typeof target
        );
      }
      if (start === void 0) {
        start = 0;
      }
      if (end === void 0) {
        end = target ? target.length : 0;
      }
      if (thisStart === void 0) {
        thisStart = 0;
      }
      if (thisEnd === void 0) {
        thisEnd = this.length;
      }
      if (start < 0 || end > target.length || thisStart < 0 || thisEnd > this.length) {
        throw new RangeError("out of range index");
      }
      if (thisStart >= thisEnd && start >= end) {
        return 0;
      }
      if (thisStart >= thisEnd) {
        return -1;
      }
      if (start >= end) {
        return 1;
      }
      start >>>= 0;
      end >>>= 0;
      thisStart >>>= 0;
      thisEnd >>>= 0;
      if (this === target) return 0;
      let x = thisEnd - thisStart;
      let y = end - start;
      const len = Math.min(x, y);
      const thisCopy = this.slice(thisStart, thisEnd);
      const targetCopy = target.slice(start, end);
      for (let i = 0; i < len; ++i) {
        if (thisCopy[i] !== targetCopy[i]) {
          x = thisCopy[i];
          y = targetCopy[i];
          break;
        }
      }
      if (x < y) return -1;
      if (y < x) return 1;
      return 0;
    };
    function bidirectionalIndexOf(buffer, val, byteOffset, encoding, dir) {
      if (buffer.length === 0) return -1;
      if (typeof byteOffset === "string") {
        encoding = byteOffset;
        byteOffset = 0;
      } else if (byteOffset > 2147483647) {
        byteOffset = 2147483647;
      } else if (byteOffset < -2147483648) {
        byteOffset = -2147483648;
      }
      byteOffset = +byteOffset;
      if (numberIsNaN(byteOffset)) {
        byteOffset = dir ? 0 : buffer.length - 1;
      }
      if (byteOffset < 0) byteOffset = buffer.length + byteOffset;
      if (byteOffset >= buffer.length) {
        if (dir) return -1;
        else byteOffset = buffer.length - 1;
      } else if (byteOffset < 0) {
        if (dir) byteOffset = 0;
        else return -1;
      }
      if (typeof val === "string") {
        val = Buffer6.from(val, encoding);
      }
      if (Buffer6.isBuffer(val)) {
        if (val.length === 0) {
          return -1;
        }
        return arrayIndexOf(buffer, val, byteOffset, encoding, dir);
      } else if (typeof val === "number") {
        val = val & 255;
        if (typeof Uint8Array.prototype.indexOf === "function") {
          if (dir) {
            return Uint8Array.prototype.indexOf.call(buffer, val, byteOffset);
          } else {
            return Uint8Array.prototype.lastIndexOf.call(buffer, val, byteOffset);
          }
        }
        return arrayIndexOf(buffer, [val], byteOffset, encoding, dir);
      }
      throw new TypeError("val must be string, number or Buffer");
    }
    function arrayIndexOf(arr, val, byteOffset, encoding, dir) {
      let indexSize = 1;
      let arrLength = arr.length;
      let valLength = val.length;
      if (encoding !== void 0) {
        encoding = String(encoding).toLowerCase();
        if (encoding === "ucs2" || encoding === "ucs-2" || encoding === "utf16le" || encoding === "utf-16le") {
          if (arr.length < 2 || val.length < 2) {
            return -1;
          }
          indexSize = 2;
          arrLength /= 2;
          valLength /= 2;
          byteOffset /= 2;
        }
      }
      function read(buf, i2) {
        if (indexSize === 1) {
          return buf[i2];
        } else {
          return buf.readUInt16BE(i2 * indexSize);
        }
      }
      let i;
      if (dir) {
        let foundIndex = -1;
        for (i = byteOffset; i < arrLength; i++) {
          if (read(arr, i) === read(val, foundIndex === -1 ? 0 : i - foundIndex)) {
            if (foundIndex === -1) foundIndex = i;
            if (i - foundIndex + 1 === valLength) return foundIndex * indexSize;
          } else {
            if (foundIndex !== -1) i -= i - foundIndex;
            foundIndex = -1;
          }
        }
      } else {
        if (byteOffset + valLength > arrLength) byteOffset = arrLength - valLength;
        for (i = byteOffset; i >= 0; i--) {
          let found = true;
          for (let j = 0; j < valLength; j++) {
            if (read(arr, i + j) !== read(val, j)) {
              found = false;
              break;
            }
          }
          if (found) return i;
        }
      }
      return -1;
    }
    Buffer6.prototype.includes = function includes(val, byteOffset, encoding) {
      return this.indexOf(val, byteOffset, encoding) !== -1;
    };
    Buffer6.prototype.indexOf = function indexOf(val, byteOffset, encoding) {
      return bidirectionalIndexOf(this, val, byteOffset, encoding, true);
    };
    Buffer6.prototype.lastIndexOf = function lastIndexOf(val, byteOffset, encoding) {
      return bidirectionalIndexOf(this, val, byteOffset, encoding, false);
    };
    function hexWrite(buf, string, offset, length) {
      offset = Number(offset) || 0;
      const remaining = buf.length - offset;
      if (!length) {
        length = remaining;
      } else {
        length = Number(length);
        if (length > remaining) {
          length = remaining;
        }
      }
      const strLen = string.length;
      if (length > strLen / 2) {
        length = strLen / 2;
      }
      let i;
      for (i = 0; i < length; ++i) {
        const parsed = parseInt(string.substr(i * 2, 2), 16);
        if (numberIsNaN(parsed)) return i;
        buf[offset + i] = parsed;
      }
      return i;
    }
    function utf8Write(buf, string, offset, length) {
      return blitBuffer(utf8ToBytes(string, buf.length - offset), buf, offset, length);
    }
    function asciiWrite(buf, string, offset, length) {
      return blitBuffer(asciiToBytes(string), buf, offset, length);
    }
    function base64Write(buf, string, offset, length) {
      return blitBuffer(base64ToBytes(string), buf, offset, length);
    }
    function ucs2Write(buf, string, offset, length) {
      return blitBuffer(utf16leToBytes(string, buf.length - offset), buf, offset, length);
    }
    Buffer6.prototype.write = function write(string, offset, length, encoding) {
      if (offset === void 0) {
        encoding = "utf8";
        length = this.length;
        offset = 0;
      } else if (length === void 0 && typeof offset === "string") {
        encoding = offset;
        length = this.length;
        offset = 0;
      } else if (isFinite(offset)) {
        offset = offset >>> 0;
        if (isFinite(length)) {
          length = length >>> 0;
          if (encoding === void 0) encoding = "utf8";
        } else {
          encoding = length;
          length = void 0;
        }
      } else {
        throw new Error(
          "Buffer.write(string, encoding, offset[, length]) is no longer supported"
        );
      }
      const remaining = this.length - offset;
      if (length === void 0 || length > remaining) length = remaining;
      if (string.length > 0 && (length < 0 || offset < 0) || offset > this.length) {
        throw new RangeError("Attempt to write outside buffer bounds");
      }
      if (!encoding) encoding = "utf8";
      let loweredCase = false;
      for (; ; ) {
        switch (encoding) {
          case "hex":
            return hexWrite(this, string, offset, length);
          case "utf8":
          case "utf-8":
            return utf8Write(this, string, offset, length);
          case "ascii":
          case "latin1":
          case "binary":
            return asciiWrite(this, string, offset, length);
          case "base64":
            return base64Write(this, string, offset, length);
          case "ucs2":
          case "ucs-2":
          case "utf16le":
          case "utf-16le":
            return ucs2Write(this, string, offset, length);
          default:
            if (loweredCase) throw new TypeError("Unknown encoding: " + encoding);
            encoding = ("" + encoding).toLowerCase();
            loweredCase = true;
        }
      }
    };
    Buffer6.prototype.toJSON = function toJSON() {
      return {
        type: "Buffer",
        data: Array.prototype.slice.call(this._arr || this, 0)
      };
    };
    function base64Slice(buf, start, end) {
      if (start === 0 && end === buf.length) {
        return base64.fromByteArray(buf);
      } else {
        return base64.fromByteArray(buf.slice(start, end));
      }
    }
    function utf8Slice(buf, start, end) {
      end = Math.min(buf.length, end);
      const res = [];
      let i = start;
      while (i < end) {
        const firstByte = buf[i];
        let codePoint = null;
        let bytesPerSequence = firstByte > 239 ? 4 : firstByte > 223 ? 3 : firstByte > 191 ? 2 : 1;
        if (i + bytesPerSequence <= end) {
          let secondByte, thirdByte, fourthByte, tempCodePoint;
          switch (bytesPerSequence) {
            case 1:
              if (firstByte < 128) {
                codePoint = firstByte;
              }
              break;
            case 2:
              secondByte = buf[i + 1];
              if ((secondByte & 192) === 128) {
                tempCodePoint = (firstByte & 31) << 6 | secondByte & 63;
                if (tempCodePoint > 127) {
                  codePoint = tempCodePoint;
                }
              }
              break;
            case 3:
              secondByte = buf[i + 1];
              thirdByte = buf[i + 2];
              if ((secondByte & 192) === 128 && (thirdByte & 192) === 128) {
                tempCodePoint = (firstByte & 15) << 12 | (secondByte & 63) << 6 | thirdByte & 63;
                if (tempCodePoint > 2047 && (tempCodePoint < 55296 || tempCodePoint > 57343)) {
                  codePoint = tempCodePoint;
                }
              }
              break;
            case 4:
              secondByte = buf[i + 1];
              thirdByte = buf[i + 2];
              fourthByte = buf[i + 3];
              if ((secondByte & 192) === 128 && (thirdByte & 192) === 128 && (fourthByte & 192) === 128) {
                tempCodePoint = (firstByte & 15) << 18 | (secondByte & 63) << 12 | (thirdByte & 63) << 6 | fourthByte & 63;
                if (tempCodePoint > 65535 && tempCodePoint < 1114112) {
                  codePoint = tempCodePoint;
                }
              }
          }
        }
        if (codePoint === null) {
          codePoint = 65533;
          bytesPerSequence = 1;
        } else if (codePoint > 65535) {
          codePoint -= 65536;
          res.push(codePoint >>> 10 & 1023 | 55296);
          codePoint = 56320 | codePoint & 1023;
        }
        res.push(codePoint);
        i += bytesPerSequence;
      }
      return decodeCodePointsArray(res);
    }
    var MAX_ARGUMENTS_LENGTH = 4096;
    function decodeCodePointsArray(codePoints) {
      const len = codePoints.length;
      if (len <= MAX_ARGUMENTS_LENGTH) {
        return String.fromCharCode.apply(String, codePoints);
      }
      let res = "";
      let i = 0;
      while (i < len) {
        res += String.fromCharCode.apply(
          String,
          codePoints.slice(i, i += MAX_ARGUMENTS_LENGTH)
        );
      }
      return res;
    }
    function asciiSlice(buf, start, end) {
      let ret = "";
      end = Math.min(buf.length, end);
      for (let i = start; i < end; ++i) {
        ret += String.fromCharCode(buf[i] & 127);
      }
      return ret;
    }
    function latin1Slice(buf, start, end) {
      let ret = "";
      end = Math.min(buf.length, end);
      for (let i = start; i < end; ++i) {
        ret += String.fromCharCode(buf[i]);
      }
      return ret;
    }
    function hexSlice(buf, start, end) {
      const len = buf.length;
      if (!start || start < 0) start = 0;
      if (!end || end < 0 || end > len) end = len;
      let out = "";
      for (let i = start; i < end; ++i) {
        out += hexSliceLookupTable[buf[i]];
      }
      return out;
    }
    function utf16leSlice(buf, start, end) {
      const bytes = buf.slice(start, end);
      let res = "";
      for (let i = 0; i < bytes.length - 1; i += 2) {
        res += String.fromCharCode(bytes[i] + bytes[i + 1] * 256);
      }
      return res;
    }
    Buffer6.prototype.slice = function slice(start, end) {
      const len = this.length;
      start = ~~start;
      end = end === void 0 ? len : ~~end;
      if (start < 0) {
        start += len;
        if (start < 0) start = 0;
      } else if (start > len) {
        start = len;
      }
      if (end < 0) {
        end += len;
        if (end < 0) end = 0;
      } else if (end > len) {
        end = len;
      }
      if (end < start) end = start;
      const newBuf = this.subarray(start, end);
      Object.setPrototypeOf(newBuf, Buffer6.prototype);
      return newBuf;
    };
    function checkOffset(offset, ext, length) {
      if (offset % 1 !== 0 || offset < 0) throw new RangeError("offset is not uint");
      if (offset + ext > length) throw new RangeError("Trying to access beyond buffer length");
    }
    Buffer6.prototype.readUintLE = Buffer6.prototype.readUIntLE = function readUIntLE(offset, byteLength2, noAssert) {
      offset = offset >>> 0;
      byteLength2 = byteLength2 >>> 0;
      if (!noAssert) checkOffset(offset, byteLength2, this.length);
      let val = this[offset];
      let mul = 1;
      let i = 0;
      while (++i < byteLength2 && (mul *= 256)) {
        val += this[offset + i] * mul;
      }
      return val;
    };
    Buffer6.prototype.readUintBE = Buffer6.prototype.readUIntBE = function readUIntBE(offset, byteLength2, noAssert) {
      offset = offset >>> 0;
      byteLength2 = byteLength2 >>> 0;
      if (!noAssert) {
        checkOffset(offset, byteLength2, this.length);
      }
      let val = this[offset + --byteLength2];
      let mul = 1;
      while (byteLength2 > 0 && (mul *= 256)) {
        val += this[offset + --byteLength2] * mul;
      }
      return val;
    };
    Buffer6.prototype.readUint8 = Buffer6.prototype.readUInt8 = function readUInt8(offset, noAssert) {
      offset = offset >>> 0;
      if (!noAssert) checkOffset(offset, 1, this.length);
      return this[offset];
    };
    Buffer6.prototype.readUint16LE = Buffer6.prototype.readUInt16LE = function readUInt16LE(offset, noAssert) {
      offset = offset >>> 0;
      if (!noAssert) checkOffset(offset, 2, this.length);
      return this[offset] | this[offset + 1] << 8;
    };
    Buffer6.prototype.readUint16BE = Buffer6.prototype.readUInt16BE = function readUInt16BE(offset, noAssert) {
      offset = offset >>> 0;
      if (!noAssert) checkOffset(offset, 2, this.length);
      return this[offset] << 8 | this[offset + 1];
    };
    Buffer6.prototype.readUint32LE = Buffer6.prototype.readUInt32LE = function readUInt32LE(offset, noAssert) {
      offset = offset >>> 0;
      if (!noAssert) checkOffset(offset, 4, this.length);
      return (this[offset] | this[offset + 1] << 8 | this[offset + 2] << 16) + this[offset + 3] * 16777216;
    };
    Buffer6.prototype.readUint32BE = Buffer6.prototype.readUInt32BE = function readUInt32BE(offset, noAssert) {
      offset = offset >>> 0;
      if (!noAssert) checkOffset(offset, 4, this.length);
      return this[offset] * 16777216 + (this[offset + 1] << 16 | this[offset + 2] << 8 | this[offset + 3]);
    };
    Buffer6.prototype.readBigUInt64LE = defineBigIntMethod(function readBigUInt64LE(offset) {
      offset = offset >>> 0;
      validateNumber(offset, "offset");
      const first = this[offset];
      const last = this[offset + 7];
      if (first === void 0 || last === void 0) {
        boundsError(offset, this.length - 8);
      }
      const lo = first + this[++offset] * 2 ** 8 + this[++offset] * 2 ** 16 + this[++offset] * 2 ** 24;
      const hi = this[++offset] + this[++offset] * 2 ** 8 + this[++offset] * 2 ** 16 + last * 2 ** 24;
      return BigInt(lo) + (BigInt(hi) << BigInt(32));
    });
    Buffer6.prototype.readBigUInt64BE = defineBigIntMethod(function readBigUInt64BE(offset) {
      offset = offset >>> 0;
      validateNumber(offset, "offset");
      const first = this[offset];
      const last = this[offset + 7];
      if (first === void 0 || last === void 0) {
        boundsError(offset, this.length - 8);
      }
      const hi = first * 2 ** 24 + this[++offset] * 2 ** 16 + this[++offset] * 2 ** 8 + this[++offset];
      const lo = this[++offset] * 2 ** 24 + this[++offset] * 2 ** 16 + this[++offset] * 2 ** 8 + last;
      return (BigInt(hi) << BigInt(32)) + BigInt(lo);
    });
    Buffer6.prototype.readIntLE = function readIntLE(offset, byteLength2, noAssert) {
      offset = offset >>> 0;
      byteLength2 = byteLength2 >>> 0;
      if (!noAssert) checkOffset(offset, byteLength2, this.length);
      let val = this[offset];
      let mul = 1;
      let i = 0;
      while (++i < byteLength2 && (mul *= 256)) {
        val += this[offset + i] * mul;
      }
      mul *= 128;
      if (val >= mul) val -= Math.pow(2, 8 * byteLength2);
      return val;
    };
    Buffer6.prototype.readIntBE = function readIntBE(offset, byteLength2, noAssert) {
      offset = offset >>> 0;
      byteLength2 = byteLength2 >>> 0;
      if (!noAssert) checkOffset(offset, byteLength2, this.length);
      let i = byteLength2;
      let mul = 1;
      let val = this[offset + --i];
      while (i > 0 && (mul *= 256)) {
        val += this[offset + --i] * mul;
      }
      mul *= 128;
      if (val >= mul) val -= Math.pow(2, 8 * byteLength2);
      return val;
    };
    Buffer6.prototype.readInt8 = function readInt8(offset, noAssert) {
      offset = offset >>> 0;
      if (!noAssert) checkOffset(offset, 1, this.length);
      if (!(this[offset] & 128)) return this[offset];
      return (255 - this[offset] + 1) * -1;
    };
    Buffer6.prototype.readInt16LE = function readInt16LE(offset, noAssert) {
      offset = offset >>> 0;
      if (!noAssert) checkOffset(offset, 2, this.length);
      const val = this[offset] | this[offset + 1] << 8;
      return val & 32768 ? val | 4294901760 : val;
    };
    Buffer6.prototype.readInt16BE = function readInt16BE(offset, noAssert) {
      offset = offset >>> 0;
      if (!noAssert) checkOffset(offset, 2, this.length);
      const val = this[offset + 1] | this[offset] << 8;
      return val & 32768 ? val | 4294901760 : val;
    };
    Buffer6.prototype.readInt32LE = function readInt32LE(offset, noAssert) {
      offset = offset >>> 0;
      if (!noAssert) checkOffset(offset, 4, this.length);
      return this[offset] | this[offset + 1] << 8 | this[offset + 2] << 16 | this[offset + 3] << 24;
    };
    Buffer6.prototype.readInt32BE = function readInt32BE(offset, noAssert) {
      offset = offset >>> 0;
      if (!noAssert) checkOffset(offset, 4, this.length);
      return this[offset] << 24 | this[offset + 1] << 16 | this[offset + 2] << 8 | this[offset + 3];
    };
    Buffer6.prototype.readBigInt64LE = defineBigIntMethod(function readBigInt64LE(offset) {
      offset = offset >>> 0;
      validateNumber(offset, "offset");
      const first = this[offset];
      const last = this[offset + 7];
      if (first === void 0 || last === void 0) {
        boundsError(offset, this.length - 8);
      }
      const val = this[offset + 4] + this[offset + 5] * 2 ** 8 + this[offset + 6] * 2 ** 16 + (last << 24);
      return (BigInt(val) << BigInt(32)) + BigInt(first + this[++offset] * 2 ** 8 + this[++offset] * 2 ** 16 + this[++offset] * 2 ** 24);
    });
    Buffer6.prototype.readBigInt64BE = defineBigIntMethod(function readBigInt64BE(offset) {
      offset = offset >>> 0;
      validateNumber(offset, "offset");
      const first = this[offset];
      const last = this[offset + 7];
      if (first === void 0 || last === void 0) {
        boundsError(offset, this.length - 8);
      }
      const val = (first << 24) + // Overflow
      this[++offset] * 2 ** 16 + this[++offset] * 2 ** 8 + this[++offset];
      return (BigInt(val) << BigInt(32)) + BigInt(this[++offset] * 2 ** 24 + this[++offset] * 2 ** 16 + this[++offset] * 2 ** 8 + last);
    });
    Buffer6.prototype.readFloatLE = function readFloatLE(offset, noAssert) {
      offset = offset >>> 0;
      if (!noAssert) checkOffset(offset, 4, this.length);
      return ieee754.read(this, offset, true, 23, 4);
    };
    Buffer6.prototype.readFloatBE = function readFloatBE(offset, noAssert) {
      offset = offset >>> 0;
      if (!noAssert) checkOffset(offset, 4, this.length);
      return ieee754.read(this, offset, false, 23, 4);
    };
    Buffer6.prototype.readDoubleLE = function readDoubleLE(offset, noAssert) {
      offset = offset >>> 0;
      if (!noAssert) checkOffset(offset, 8, this.length);
      return ieee754.read(this, offset, true, 52, 8);
    };
    Buffer6.prototype.readDoubleBE = function readDoubleBE(offset, noAssert) {
      offset = offset >>> 0;
      if (!noAssert) checkOffset(offset, 8, this.length);
      return ieee754.read(this, offset, false, 52, 8);
    };
    function checkInt(buf, value, offset, ext, max, min) {
      if (!Buffer6.isBuffer(buf)) throw new TypeError('"buffer" argument must be a Buffer instance');
      if (value > max || value < min) throw new RangeError('"value" argument is out of bounds');
      if (offset + ext > buf.length) throw new RangeError("Index out of range");
    }
    Buffer6.prototype.writeUintLE = Buffer6.prototype.writeUIntLE = function writeUIntLE(value, offset, byteLength2, noAssert) {
      value = +value;
      offset = offset >>> 0;
      byteLength2 = byteLength2 >>> 0;
      if (!noAssert) {
        const maxBytes = Math.pow(2, 8 * byteLength2) - 1;
        checkInt(this, value, offset, byteLength2, maxBytes, 0);
      }
      let mul = 1;
      let i = 0;
      this[offset] = value & 255;
      while (++i < byteLength2 && (mul *= 256)) {
        this[offset + i] = value / mul & 255;
      }
      return offset + byteLength2;
    };
    Buffer6.prototype.writeUintBE = Buffer6.prototype.writeUIntBE = function writeUIntBE(value, offset, byteLength2, noAssert) {
      value = +value;
      offset = offset >>> 0;
      byteLength2 = byteLength2 >>> 0;
      if (!noAssert) {
        const maxBytes = Math.pow(2, 8 * byteLength2) - 1;
        checkInt(this, value, offset, byteLength2, maxBytes, 0);
      }
      let i = byteLength2 - 1;
      let mul = 1;
      this[offset + i] = value & 255;
      while (--i >= 0 && (mul *= 256)) {
        this[offset + i] = value / mul & 255;
      }
      return offset + byteLength2;
    };
    Buffer6.prototype.writeUint8 = Buffer6.prototype.writeUInt8 = function writeUInt8(value, offset, noAssert) {
      value = +value;
      offset = offset >>> 0;
      if (!noAssert) checkInt(this, value, offset, 1, 255, 0);
      this[offset] = value & 255;
      return offset + 1;
    };
    Buffer6.prototype.writeUint16LE = Buffer6.prototype.writeUInt16LE = function writeUInt16LE(value, offset, noAssert) {
      value = +value;
      offset = offset >>> 0;
      if (!noAssert) checkInt(this, value, offset, 2, 65535, 0);
      this[offset] = value & 255;
      this[offset + 1] = value >>> 8;
      return offset + 2;
    };
    Buffer6.prototype.writeUint16BE = Buffer6.prototype.writeUInt16BE = function writeUInt16BE(value, offset, noAssert) {
      value = +value;
      offset = offset >>> 0;
      if (!noAssert) checkInt(this, value, offset, 2, 65535, 0);
      this[offset] = value >>> 8;
      this[offset + 1] = value & 255;
      return offset + 2;
    };
    Buffer6.prototype.writeUint32LE = Buffer6.prototype.writeUInt32LE = function writeUInt32LE(value, offset, noAssert) {
      value = +value;
      offset = offset >>> 0;
      if (!noAssert) checkInt(this, value, offset, 4, 4294967295, 0);
      this[offset + 3] = value >>> 24;
      this[offset + 2] = value >>> 16;
      this[offset + 1] = value >>> 8;
      this[offset] = value & 255;
      return offset + 4;
    };
    Buffer6.prototype.writeUint32BE = Buffer6.prototype.writeUInt32BE = function writeUInt32BE(value, offset, noAssert) {
      value = +value;
      offset = offset >>> 0;
      if (!noAssert) checkInt(this, value, offset, 4, 4294967295, 0);
      this[offset] = value >>> 24;
      this[offset + 1] = value >>> 16;
      this[offset + 2] = value >>> 8;
      this[offset + 3] = value & 255;
      return offset + 4;
    };
    function wrtBigUInt64LE(buf, value, offset, min, max) {
      checkIntBI(value, min, max, buf, offset, 7);
      let lo = Number(value & BigInt(4294967295));
      buf[offset++] = lo;
      lo = lo >> 8;
      buf[offset++] = lo;
      lo = lo >> 8;
      buf[offset++] = lo;
      lo = lo >> 8;
      buf[offset++] = lo;
      let hi = Number(value >> BigInt(32) & BigInt(4294967295));
      buf[offset++] = hi;
      hi = hi >> 8;
      buf[offset++] = hi;
      hi = hi >> 8;
      buf[offset++] = hi;
      hi = hi >> 8;
      buf[offset++] = hi;
      return offset;
    }
    function wrtBigUInt64BE(buf, value, offset, min, max) {
      checkIntBI(value, min, max, buf, offset, 7);
      let lo = Number(value & BigInt(4294967295));
      buf[offset + 7] = lo;
      lo = lo >> 8;
      buf[offset + 6] = lo;
      lo = lo >> 8;
      buf[offset + 5] = lo;
      lo = lo >> 8;
      buf[offset + 4] = lo;
      let hi = Number(value >> BigInt(32) & BigInt(4294967295));
      buf[offset + 3] = hi;
      hi = hi >> 8;
      buf[offset + 2] = hi;
      hi = hi >> 8;
      buf[offset + 1] = hi;
      hi = hi >> 8;
      buf[offset] = hi;
      return offset + 8;
    }
    Buffer6.prototype.writeBigUInt64LE = defineBigIntMethod(function writeBigUInt64LE(value, offset = 0) {
      return wrtBigUInt64LE(this, value, offset, BigInt(0), BigInt("0xffffffffffffffff"));
    });
    Buffer6.prototype.writeBigUInt64BE = defineBigIntMethod(function writeBigUInt64BE(value, offset = 0) {
      return wrtBigUInt64BE(this, value, offset, BigInt(0), BigInt("0xffffffffffffffff"));
    });
    Buffer6.prototype.writeIntLE = function writeIntLE(value, offset, byteLength2, noAssert) {
      value = +value;
      offset = offset >>> 0;
      if (!noAssert) {
        const limit = Math.pow(2, 8 * byteLength2 - 1);
        checkInt(this, value, offset, byteLength2, limit - 1, -limit);
      }
      let i = 0;
      let mul = 1;
      let sub = 0;
      this[offset] = value & 255;
      while (++i < byteLength2 && (mul *= 256)) {
        if (value < 0 && sub === 0 && this[offset + i - 1] !== 0) {
          sub = 1;
        }
        this[offset + i] = (value / mul >> 0) - sub & 255;
      }
      return offset + byteLength2;
    };
    Buffer6.prototype.writeIntBE = function writeIntBE(value, offset, byteLength2, noAssert) {
      value = +value;
      offset = offset >>> 0;
      if (!noAssert) {
        const limit = Math.pow(2, 8 * byteLength2 - 1);
        checkInt(this, value, offset, byteLength2, limit - 1, -limit);
      }
      let i = byteLength2 - 1;
      let mul = 1;
      let sub = 0;
      this[offset + i] = value & 255;
      while (--i >= 0 && (mul *= 256)) {
        if (value < 0 && sub === 0 && this[offset + i + 1] !== 0) {
          sub = 1;
        }
        this[offset + i] = (value / mul >> 0) - sub & 255;
      }
      return offset + byteLength2;
    };
    Buffer6.prototype.writeInt8 = function writeInt8(value, offset, noAssert) {
      value = +value;
      offset = offset >>> 0;
      if (!noAssert) checkInt(this, value, offset, 1, 127, -128);
      if (value < 0) value = 255 + value + 1;
      this[offset] = value & 255;
      return offset + 1;
    };
    Buffer6.prototype.writeInt16LE = function writeInt16LE(value, offset, noAssert) {
      value = +value;
      offset = offset >>> 0;
      if (!noAssert) checkInt(this, value, offset, 2, 32767, -32768);
      this[offset] = value & 255;
      this[offset + 1] = value >>> 8;
      return offset + 2;
    };
    Buffer6.prototype.writeInt16BE = function writeInt16BE(value, offset, noAssert) {
      value = +value;
      offset = offset >>> 0;
      if (!noAssert) checkInt(this, value, offset, 2, 32767, -32768);
      this[offset] = value >>> 8;
      this[offset + 1] = value & 255;
      return offset + 2;
    };
    Buffer6.prototype.writeInt32LE = function writeInt32LE(value, offset, noAssert) {
      value = +value;
      offset = offset >>> 0;
      if (!noAssert) checkInt(this, value, offset, 4, 2147483647, -2147483648);
      this[offset] = value & 255;
      this[offset + 1] = value >>> 8;
      this[offset + 2] = value >>> 16;
      this[offset + 3] = value >>> 24;
      return offset + 4;
    };
    Buffer6.prototype.writeInt32BE = function writeInt32BE(value, offset, noAssert) {
      value = +value;
      offset = offset >>> 0;
      if (!noAssert) checkInt(this, value, offset, 4, 2147483647, -2147483648);
      if (value < 0) value = 4294967295 + value + 1;
      this[offset] = value >>> 24;
      this[offset + 1] = value >>> 16;
      this[offset + 2] = value >>> 8;
      this[offset + 3] = value & 255;
      return offset + 4;
    };
    Buffer6.prototype.writeBigInt64LE = defineBigIntMethod(function writeBigInt64LE(value, offset = 0) {
      return wrtBigUInt64LE(this, value, offset, -BigInt("0x8000000000000000"), BigInt("0x7fffffffffffffff"));
    });
    Buffer6.prototype.writeBigInt64BE = defineBigIntMethod(function writeBigInt64BE(value, offset = 0) {
      return wrtBigUInt64BE(this, value, offset, -BigInt("0x8000000000000000"), BigInt("0x7fffffffffffffff"));
    });
    function checkIEEE754(buf, value, offset, ext, max, min) {
      if (offset + ext > buf.length) throw new RangeError("Index out of range");
      if (offset < 0) throw new RangeError("Index out of range");
    }
    function writeFloat(buf, value, offset, littleEndian, noAssert) {
      value = +value;
      offset = offset >>> 0;
      if (!noAssert) {
        checkIEEE754(buf, value, offset, 4, 34028234663852886e22, -34028234663852886e22);
      }
      ieee754.write(buf, value, offset, littleEndian, 23, 4);
      return offset + 4;
    }
    Buffer6.prototype.writeFloatLE = function writeFloatLE(value, offset, noAssert) {
      return writeFloat(this, value, offset, true, noAssert);
    };
    Buffer6.prototype.writeFloatBE = function writeFloatBE(value, offset, noAssert) {
      return writeFloat(this, value, offset, false, noAssert);
    };
    function writeDouble(buf, value, offset, littleEndian, noAssert) {
      value = +value;
      offset = offset >>> 0;
      if (!noAssert) {
        checkIEEE754(buf, value, offset, 8, 17976931348623157e292, -17976931348623157e292);
      }
      ieee754.write(buf, value, offset, littleEndian, 52, 8);
      return offset + 8;
    }
    Buffer6.prototype.writeDoubleLE = function writeDoubleLE(value, offset, noAssert) {
      return writeDouble(this, value, offset, true, noAssert);
    };
    Buffer6.prototype.writeDoubleBE = function writeDoubleBE(value, offset, noAssert) {
      return writeDouble(this, value, offset, false, noAssert);
    };
    Buffer6.prototype.copy = function copy(target, targetStart, start, end) {
      if (!Buffer6.isBuffer(target)) throw new TypeError("argument should be a Buffer");
      if (!start) start = 0;
      if (!end && end !== 0) end = this.length;
      if (targetStart >= target.length) targetStart = target.length;
      if (!targetStart) targetStart = 0;
      if (end > 0 && end < start) end = start;
      if (end === start) return 0;
      if (target.length === 0 || this.length === 0) return 0;
      if (targetStart < 0) {
        throw new RangeError("targetStart out of bounds");
      }
      if (start < 0 || start >= this.length) throw new RangeError("Index out of range");
      if (end < 0) throw new RangeError("sourceEnd out of bounds");
      if (end > this.length) end = this.length;
      if (target.length - targetStart < end - start) {
        end = target.length - targetStart + start;
      }
      const len = end - start;
      if (this === target && typeof Uint8Array.prototype.copyWithin === "function") {
        this.copyWithin(targetStart, start, end);
      } else {
        Uint8Array.prototype.set.call(
          target,
          this.subarray(start, end),
          targetStart
        );
      }
      return len;
    };
    Buffer6.prototype.fill = function fill(val, start, end, encoding) {
      if (typeof val === "string") {
        if (typeof start === "string") {
          encoding = start;
          start = 0;
          end = this.length;
        } else if (typeof end === "string") {
          encoding = end;
          end = this.length;
        }
        if (encoding !== void 0 && typeof encoding !== "string") {
          throw new TypeError("encoding must be a string");
        }
        if (typeof encoding === "string" && !Buffer6.isEncoding(encoding)) {
          throw new TypeError("Unknown encoding: " + encoding);
        }
        if (val.length === 1) {
          const code = val.charCodeAt(0);
          if (encoding === "utf8" && code < 128 || encoding === "latin1") {
            val = code;
          }
        }
      } else if (typeof val === "number") {
        val = val & 255;
      } else if (typeof val === "boolean") {
        val = Number(val);
      }
      if (start < 0 || this.length < start || this.length < end) {
        throw new RangeError("Out of range index");
      }
      if (end <= start) {
        return this;
      }
      start = start >>> 0;
      end = end === void 0 ? this.length : end >>> 0;
      if (!val) val = 0;
      let i;
      if (typeof val === "number") {
        for (i = start; i < end; ++i) {
          this[i] = val;
        }
      } else {
        const bytes = Buffer6.isBuffer(val) ? val : Buffer6.from(val, encoding);
        const len = bytes.length;
        if (len === 0) {
          throw new TypeError('The value "' + val + '" is invalid for argument "value"');
        }
        for (i = 0; i < end - start; ++i) {
          this[i + start] = bytes[i % len];
        }
      }
      return this;
    };
    var errors = {};
    function E2(sym, getMessage, Base) {
      errors[sym] = class NodeError extends Base {
        constructor() {
          super();
          Object.defineProperty(this, "message", {
            value: getMessage.apply(this, arguments),
            writable: true,
            configurable: true
          });
          this.name = `${this.name} [${sym}]`;
          this.stack;
          delete this.name;
        }
        get code() {
          return sym;
        }
        set code(value) {
          Object.defineProperty(this, "code", {
            configurable: true,
            enumerable: true,
            value,
            writable: true
          });
        }
        toString() {
          return `${this.name} [${sym}]: ${this.message}`;
        }
      };
    }
    E2(
      "ERR_BUFFER_OUT_OF_BOUNDS",
      function(name) {
        if (name) {
          return `${name} is outside of buffer bounds`;
        }
        return "Attempt to access memory outside buffer bounds";
      },
      RangeError
    );
    E2(
      "ERR_INVALID_ARG_TYPE",
      function(name, actual) {
        return `The "${name}" argument must be of type number. Received type ${typeof actual}`;
      },
      TypeError
    );
    E2(
      "ERR_OUT_OF_RANGE",
      function(str, range, input) {
        let msg = `The value of "${str}" is out of range.`;
        let received = input;
        if (Number.isInteger(input) && Math.abs(input) > 2 ** 32) {
          received = addNumericalSeparator(String(input));
        } else if (typeof input === "bigint") {
          received = String(input);
          if (input > BigInt(2) ** BigInt(32) || input < -(BigInt(2) ** BigInt(32))) {
            received = addNumericalSeparator(received);
          }
          received += "n";
        }
        msg += ` It must be ${range}. Received ${received}`;
        return msg;
      },
      RangeError
    );
    function addNumericalSeparator(val) {
      let res = "";
      let i = val.length;
      const start = val[0] === "-" ? 1 : 0;
      for (; i >= start + 4; i -= 3) {
        res = `_${val.slice(i - 3, i)}${res}`;
      }
      return `${val.slice(0, i)}${res}`;
    }
    function checkBounds(buf, offset, byteLength2) {
      validateNumber(offset, "offset");
      if (buf[offset] === void 0 || buf[offset + byteLength2] === void 0) {
        boundsError(offset, buf.length - (byteLength2 + 1));
      }
    }
    function checkIntBI(value, min, max, buf, offset, byteLength2) {
      if (value > max || value < min) {
        const n = typeof min === "bigint" ? "n" : "";
        let range;
        if (byteLength2 > 3) {
          if (min === 0 || min === BigInt(0)) {
            range = `>= 0${n} and < 2${n} ** ${(byteLength2 + 1) * 8}${n}`;
          } else {
            range = `>= -(2${n} ** ${(byteLength2 + 1) * 8 - 1}${n}) and < 2 ** ${(byteLength2 + 1) * 8 - 1}${n}`;
          }
        } else {
          range = `>= ${min}${n} and <= ${max}${n}`;
        }
        throw new errors.ERR_OUT_OF_RANGE("value", range, value);
      }
      checkBounds(buf, offset, byteLength2);
    }
    function validateNumber(value, name) {
      if (typeof value !== "number") {
        throw new errors.ERR_INVALID_ARG_TYPE(name, "number", value);
      }
    }
    function boundsError(value, length, type) {
      if (Math.floor(value) !== value) {
        validateNumber(value, type);
        throw new errors.ERR_OUT_OF_RANGE(type || "offset", "an integer", value);
      }
      if (length < 0) {
        throw new errors.ERR_BUFFER_OUT_OF_BOUNDS();
      }
      throw new errors.ERR_OUT_OF_RANGE(
        type || "offset",
        `>= ${type ? 1 : 0} and <= ${length}`,
        value
      );
    }
    var INVALID_BASE64_RE = /[^+/0-9A-Za-z-_]/g;
    function base64clean(str) {
      str = str.split("=")[0];
      str = str.trim().replace(INVALID_BASE64_RE, "");
      if (str.length < 2) return "";
      while (str.length % 4 !== 0) {
        str = str + "=";
      }
      return str;
    }
    function utf8ToBytes(string, units) {
      units = units || Infinity;
      let codePoint;
      const length = string.length;
      let leadSurrogate = null;
      const bytes = [];
      for (let i = 0; i < length; ++i) {
        codePoint = string.charCodeAt(i);
        if (codePoint > 55295 && codePoint < 57344) {
          if (!leadSurrogate) {
            if (codePoint > 56319) {
              if ((units -= 3) > -1) bytes.push(239, 191, 189);
              continue;
            } else if (i + 1 === length) {
              if ((units -= 3) > -1) bytes.push(239, 191, 189);
              continue;
            }
            leadSurrogate = codePoint;
            continue;
          }
          if (codePoint < 56320) {
            if ((units -= 3) > -1) bytes.push(239, 191, 189);
            leadSurrogate = codePoint;
            continue;
          }
          codePoint = (leadSurrogate - 55296 << 10 | codePoint - 56320) + 65536;
        } else if (leadSurrogate) {
          if ((units -= 3) > -1) bytes.push(239, 191, 189);
        }
        leadSurrogate = null;
        if (codePoint < 128) {
          if ((units -= 1) < 0) break;
          bytes.push(codePoint);
        } else if (codePoint < 2048) {
          if ((units -= 2) < 0) break;
          bytes.push(
            codePoint >> 6 | 192,
            codePoint & 63 | 128
          );
        } else if (codePoint < 65536) {
          if ((units -= 3) < 0) break;
          bytes.push(
            codePoint >> 12 | 224,
            codePoint >> 6 & 63 | 128,
            codePoint & 63 | 128
          );
        } else if (codePoint < 1114112) {
          if ((units -= 4) < 0) break;
          bytes.push(
            codePoint >> 18 | 240,
            codePoint >> 12 & 63 | 128,
            codePoint >> 6 & 63 | 128,
            codePoint & 63 | 128
          );
        } else {
          throw new Error("Invalid code point");
        }
      }
      return bytes;
    }
    function asciiToBytes(str) {
      const byteArray = [];
      for (let i = 0; i < str.length; ++i) {
        byteArray.push(str.charCodeAt(i) & 255);
      }
      return byteArray;
    }
    function utf16leToBytes(str, units) {
      let c, hi, lo;
      const byteArray = [];
      for (let i = 0; i < str.length; ++i) {
        if ((units -= 2) < 0) break;
        c = str.charCodeAt(i);
        hi = c >> 8;
        lo = c % 256;
        byteArray.push(lo);
        byteArray.push(hi);
      }
      return byteArray;
    }
    function base64ToBytes(str) {
      return base64.toByteArray(base64clean(str));
    }
    function blitBuffer(src, dst, offset, length) {
      let i;
      for (i = 0; i < length; ++i) {
        if (i + offset >= dst.length || i >= src.length) break;
        dst[i + offset] = src[i];
      }
      return i;
    }
    function isInstance(obj, type) {
      return obj instanceof type || obj != null && obj.constructor != null && obj.constructor.name != null && obj.constructor.name === type.name;
    }
    function numberIsNaN(obj) {
      return obj !== obj;
    }
    var hexSliceLookupTable = (function() {
      const alphabet = "0123456789abcdef";
      const table = new Array(256);
      for (let i = 0; i < 16; ++i) {
        const i16 = i * 16;
        for (let j = 0; j < 16; ++j) {
          table[i16 + j] = alphabet[i] + alphabet[j];
        }
      }
      return table;
    })();
    function defineBigIntMethod(fn) {
      return typeof BigInt === "undefined" ? BufferBigIntNotDefined : fn;
    }
    function BufferBigIntNotDefined() {
      throw new Error("BigInt not supported");
    }
  }
});

// tools/wasm-alpine-pages/browser/inject-buffer.mjs
var import_buffer;
var init_inject_buffer = __esm({
  "tools/wasm-alpine-pages/browser/inject-buffer.mjs"() {
    import_buffer = __toESM(require_buffer(), 1);
  }
});

// tools/wasm-alpine-pages/browser/tty-layout.mjs
function attachTtyViews(sab) {
  if (typeof SharedArrayBuffer !== "function" || !(sab instanceof SharedArrayBuffer)) {
    throw new Error("attachTtyViews needs a SharedArrayBuffer");
  }
  if (sab.byteLength !== TTY_LAYOUT.sabBytes) {
    throw new Error(
      "TTY layout mismatch: SAB is " + sab.byteLength + " bytes, this build expects " + TTY_LAYOUT.sabBytes + " (" + CTRL_INTS + " control ints). Reload the page; a cached alpine-page.js/alpine-worker.bundle.js pair from different versions cannot share a terminal."
    );
  }
  return {
    ctrl: new Int32Array(sab, 0, CTRL_INTS),
    input: new Uint8Array(sab, TTY_LAYOUT.inputOff, INPUT_CAP),
    output: new Uint8Array(sab, TTY_LAYOUT.outputOff, OUTPUT_CAP)
  };
}
var CTRL_INTS, TTY_INDEX, INPUT_CAP, OUTPUT_CAP, TTY_LAYOUT;
var init_tty_layout = __esm({
  "tools/wasm-alpine-pages/browser/tty-layout.mjs"() {
    init_inject_process();
    init_inject_buffer();
    CTRL_INTS = 20;
    TTY_INDEX = Object.freeze({
      // page -> worker input ring
      IN_HEAD: 0,
      // producer (page) counter, bytes pushed
      IN_TAIL: 1,
      // consumer (worker) counter, bytes taken
      IN_CLOSED: 2,
      // page sent EOF (1 = no more input)
      // worker -> page output ring
      OUT_HEAD: 3,
      // producer (worker) counter, bytes pushed
      OUT_TAIL: 4,
      // consumer (page) counter, bytes drained
      OUT_CLOSED: 5,
      // guest exited; page may stop waiting (informational)
      // terminal geometry
      COLS: 6,
      ROWS: 7,
      // lifecycle
      PAGE_CLOSED: 8,
      // page will never drain again (worker must not block forever)
      GUEST_STATE: 9,
      // 0=booting 1=running 2=exited
      // honest counters, written by the side that owns the event
      GUEST_OUT_BYTES: 10,
      GUEST_IN_BYTES: 11,
      READ_CALLS: 12,
      WAIT_CALLS: 13,
      RESIZE_SEQ: 14,
      OUT_ACK_BYTES: 15,
      /* ---- liveness channel (app-spin containment) -------------------------
       * OUT_NOTIFY is the output wake handshake.  The Worker writes bytes into
       * the OUT ring and, only when this word is 0, sets it to 1 and posts one
       * `tty-out` message.  The page clears it to 0 *before* it reads
       * OUT_HEAD/OUT_TAIL (so a write that races the drain always re-posts) and
       * then drains.  Exactly one message is in flight per drain, no polling,
       * and a message task is not a timer: it runs in a hidden tab. */
      OUT_NOTIFY: 16,
      /* Monotonic Worker liveness counter.  Bumped by the tty layer on every
       * blocking idle wake (a read/poll with nothing to do), on every guest
       * write, and when it consumes a VINTR.  If the page has queued input and
       * this counter has not moved for STALL_MS, no thread is consuming it: the
       * guest is spinning (it never reaches the tty) or the Worker is gone.
       * That is the only honest way for the page to tell "slow" from "dead" --
       * a frozen or terminated Worker delivers no event. */
      WORKER_BEAT: 17,
      /* ---- loop-back-edge budget (H1) --------------------------------------
       * KILL_REQ is the page telling the Worker to kill whatever guest process
       * is running right now.  It is the only way to stop a wasm loop that
       * makes no imports: the instrumented module calls env.__budget once per
       * backward edge, and that import consumes this word and throws.  The throw
       * unwinds exactly one process; the shell that started it is a separate
       * instance and keeps running, so `wait` reports 137 and the prompt comes
       * back.  A page that has no instrumentation to rely on must NOT set this
       * word (nothing would consume it) -- it falls back to worker.terminate().
       */
      KILL_REQ: 18,
      /* Monotonic count of loop back edges the instrumented guest has executed,
       * published by the Worker from inside env.__budget's poll.  While the
       * Worker is wedged this word is the only thing that still moves: it proves
       * (a) the module really is instrumented, and (b) the checker is running
       * and will see KILL_REQ, rather than the thread being gone.  Without it a
       * stalled page cannot tell "spinning guest" from "dead Worker". */
      BUDGET_EDGES: 19
    });
    INPUT_CAP = 8192;
    OUTPUT_CAP = 262144;
    TTY_LAYOUT = Object.freeze({
      ctrlInts: CTRL_INTS,
      ctrlBytes: CTRL_INTS * 4,
      inputCap: INPUT_CAP,
      outputCap: OUTPUT_CAP,
      inputMask: INPUT_CAP - 1,
      outputMask: OUTPUT_CAP - 1,
      inputOff: CTRL_INTS * 4,
      outputOff: CTRL_INTS * 4 + INPUT_CAP,
      sabBytes: CTRL_INTS * 4 + INPUT_CAP + OUTPUT_CAP,
      index: TTY_INDEX
    });
  }
});

// tools/wasm-alpine-pages/browser/tty-state.mjs
function setTtyObserver(fn) {
  observer = typeof fn === "function" ? fn : null;
}
function notifyObserver() {
  if (!observer) return;
  try {
    observer(ttyStats());
  } catch {
  }
}
function ttyError(code, message) {
  const error = new Error(code + ": " + message);
  error.code = code;
  return error;
}
function attachTty(views) {
  if (!views || !views.ctrl || !views.input || !views.output) {
    throw new Error("attachTty: { ctrl, input, output } views are required");
  }
  state = {
    ctrl: views.ctrl,
    input: views.input,
    output: views.output,
    inMask: TTY_LAYOUT.inputMask,
    outCap: TTY_LAYOUT.outputCap,
    outMask: TTY_LAYOUT.outputMask
  };
  return state;
}
function isTtyAttached() {
  return state !== null;
}
function ttyColumns() {
  if (!state) return 80;
  const cols = Atomics.load(state.ctrl, TTY_INDEX.COLS);
  return cols >= 20 && cols <= 1e3 ? cols : 80;
}
function ttyRows() {
  if (!state) return 24;
  const rows = Atomics.load(state.ctrl, TTY_INDEX.ROWS);
  return rows >= 4 && rows <= 500 ? rows : 24;
}
function ttyInputAvailable() {
  if (!state) return 0;
  const head = Atomics.load(state.ctrl, TTY_INDEX.IN_HEAD);
  const tail = Atomics.load(state.ctrl, TTY_INDEX.IN_TAIL);
  return head > tail ? head - tail : 0;
}
function ttyTakePendingInterrupt() {
  if (!state) return false;
  const { ctrl, input, inMask } = state;
  const head = Atomics.load(ctrl, TTY_INDEX.IN_HEAD);
  const tail = Atomics.load(ctrl, TTY_INDEX.IN_TAIL);
  if (head <= tail) return false;
  let intrAt = -1;
  for (let index = 0; index < head - tail; index++) {
    if (input[tail + index & inMask] === 3) {
      intrAt = index;
      break;
    }
  }
  if (intrAt < 0) return false;
  Atomics.store(ctrl, TTY_INDEX.IN_TAIL, tail + intrAt + 1);
  Atomics.notify(ctrl, TTY_INDEX.IN_TAIL);
  Atomics.add(ctrl, TTY_INDEX.WORKER_BEAT, 1);
  notifyObserver();
  return true;
}
function ttyTakeKillRequest() {
  if (!state) return false;
  return Atomics.exchange(state.ctrl, TTY_INDEX.KILL_REQ, 0) === 1;
}
function ttyPublishBudgetEdges(edges) {
  if (!state) return;
  Atomics.store(state.ctrl, TTY_INDEX.BUDGET_EDGES, edges | 0);
}
function ttyRead(buffer, offset, length) {
  if (!state) return 0;
  offset = offset | 0;
  const len = length === void 0 || length === null ? buffer.byteLength - offset : length | 0;
  if (len <= 0) return 0;
  if (offset < 0 || offset + len > buffer.byteLength) {
    throw ttyError("EINVAL", "ttyRead buffer range");
  }
  const { ctrl, input, inMask } = state;
  Atomics.add(ctrl, TTY_INDEX.READ_CALLS, 1);
  for (; ; ) {
    const head = Atomics.load(ctrl, TTY_INDEX.IN_HEAD);
    const tail = Atomics.load(ctrl, TTY_INDEX.IN_TAIL);
    const available = head - tail;
    if (available > 0) {
      const n = Math.min(available, len);
      let intrAt = -1;
      for (let index = 0; index < n; index++) {
        if (input[tail + index & inMask] === 3) {
          intrAt = index;
          break;
        }
      }
      if (intrAt >= 0) {
        const consumed = intrAt + 1;
        Atomics.store(ctrl, TTY_INDEX.IN_TAIL, tail + consumed);
        Atomics.notify(ctrl, TTY_INDEX.IN_TAIL);
        notifyObserver();
        throw new TtyInterrupt();
      }
      for (let index = 0; index < n; index++) {
        buffer[offset + index] = input[tail + index & inMask];
      }
      Atomics.store(ctrl, TTY_INDEX.IN_TAIL, tail + n);
      Atomics.notify(ctrl, TTY_INDEX.IN_TAIL);
      Atomics.add(ctrl, TTY_INDEX.GUEST_IN_BYTES, n);
      notifyObserver();
      return n;
    }
    if (Atomics.load(ctrl, TTY_INDEX.IN_CLOSED)) return 0;
    Atomics.add(ctrl, TTY_INDEX.WAIT_CALLS, 1);
    Atomics.wait(ctrl, TTY_INDEX.IN_HEAD, head, 250);
    Atomics.add(ctrl, TTY_INDEX.WORKER_BEAT, 1);
  }
}
function ttyWrite(view) {
  if (!state) return view.byteLength;
  const { ctrl, output, outCap, outMask } = state;
  let written = 0;
  while (written < view.byteLength) {
    const head = Atomics.load(ctrl, TTY_INDEX.OUT_HEAD);
    const tail = Atomics.load(ctrl, TTY_INDEX.OUT_TAIL);
    const free = outCap - (head - tail);
    if (free > 0) {
      const n = Math.min(free, view.byteLength - written);
      for (let index = 0; index < n; index++) {
        output[head + index & outMask] = view[written + index];
      }
      Atomics.store(ctrl, TTY_INDEX.OUT_HEAD, head + n);
      Atomics.notify(ctrl, TTY_INDEX.OUT_HEAD);
      written += n;
      continue;
    }
    if (Atomics.load(ctrl, TTY_INDEX.PAGE_CLOSED)) {
      throw ttyError("EPIPE", "terminal page closed while guest was writing");
    }
    Atomics.add(ctrl, TTY_INDEX.WAIT_CALLS, 1);
    Atomics.wait(ctrl, TTY_INDEX.OUT_TAIL, tail, 250);
    Atomics.add(ctrl, TTY_INDEX.WORKER_BEAT, 1);
  }
  Atomics.add(ctrl, TTY_INDEX.GUEST_OUT_BYTES, written);
  Atomics.add(ctrl, TTY_INDEX.WORKER_BEAT, 1);
  notifyObserver();
  return written;
}
function ttyStats() {
  if (!state) {
    return {
      guestOutBytes: 0,
      guestInBytes: 0,
      readCalls: 0,
      waitCalls: 0,
      outAcked: 0,
      cols: 80,
      rows: 24,
      inputClosed: false,
      guestState: 0,
      budgetEdges: 0,
      killRequested: false
    };
  }
  const ctrl = state.ctrl;
  return {
    guestOutBytes: Atomics.load(ctrl, TTY_INDEX.GUEST_OUT_BYTES),
    guestInBytes: Atomics.load(ctrl, TTY_INDEX.GUEST_IN_BYTES),
    readCalls: Atomics.load(ctrl, TTY_INDEX.READ_CALLS),
    waitCalls: Atomics.load(ctrl, TTY_INDEX.WAIT_CALLS),
    outAcked: Atomics.load(ctrl, TTY_INDEX.OUT_ACK_BYTES),
    cols: ttyColumns(),
    rows: ttyRows(),
    inputClosed: Atomics.load(ctrl, TTY_INDEX.IN_CLOSED) === 1,
    guestState: Atomics.load(ctrl, TTY_INDEX.GUEST_STATE),
    budgetEdges: Atomics.load(ctrl, TTY_INDEX.BUDGET_EDGES),
    killRequested: Atomics.load(ctrl, TTY_INDEX.KILL_REQ) === 1
  };
}
var state, observer, TtyInterrupt;
var init_tty_state = __esm({
  "tools/wasm-alpine-pages/browser/tty-state.mjs"() {
    init_inject_process();
    init_inject_buffer();
    init_tty_layout();
    state = null;
    observer = null;
    TtyInterrupt = class extends Error {
      constructor() {
        super("EINTR: terminal interrupt (SIGINT)");
        this.name = "TtyInterrupt";
        this.code = "EINTR";
        this.errno = 4;
        this.signal = 2;
      }
    };
  }
});

// tools/wasm-alpine-pages/browser/process-shim.mjs
function makeStream(fd) {
  const chunks = [];
  let bytes = 0;
  let dropped = 0;
  const stream = {
    fd,
    get isTTY() {
      return isTtyAttached();
    },
    get columns() {
      return ttyColumns();
    },
    get rows() {
      return ttyRows();
    },
    write(chunk, encoding, callback) {
      if (typeof encoding === "function") {
        callback = encoding;
        encoding = void 0;
      }
      const text = typeof chunk === "string" ? chunk : new TextDecoder(encoding || "utf-8").decode(chunk);
      if (bytes + text.length > MAX_HOST_BYTES) dropped += text.length;
      else {
        chunks.push(text);
        bytes += text.length;
      }
      if (typeof callback === "function") callback();
      return true;
    },
    on() {
      return stream;
    },
    once() {
      return stream;
    },
    off() {
      return stream;
    },
    _text() {
      return chunks.join("");
    },
    _stats() {
      return { bytes, dropped };
    }
  };
  return stream;
}
function nowNanos() {
  if (typeof performance !== "undefined" && typeof performance.now === "function") {
    return BigInt(Math.round(performance.now() * 1e6));
  }
  return BigInt(Date.now()) * 1000000n;
}
function hrtime(previous) {
  const ns = nowNanos();
  let seconds = Number(ns / 1000000000n);
  let nanos = Number(ns % 1000000000n);
  if (previous) {
    seconds -= previous[0];
    nanos -= previous[1];
    if (nanos < 0) {
      nanos += 1e9;
      seconds -= 1;
    }
  }
  return [seconds, nanos];
}
function __hostStdout() {
  return stdoutStream._text();
}
function __hostStderr() {
  return stderrStream._text();
}
var MAX_HOST_BYTES, stdoutStream, stderrStream, processShim;
var init_process_shim = __esm({
  "tools/wasm-alpine-pages/browser/process-shim.mjs"() {
    init_inject_process();
    init_inject_buffer();
    init_tty_state();
    MAX_HOST_BYTES = 1024 * 1024;
    stdoutStream = makeStream(1);
    stderrStream = makeStream(2);
    hrtime.bigint = nowNanos;
    processShim = {
      title: "wasm-alpine-tty-worker",
      browser: false,
      env: {
        PATH: "/bin:/usr/bin",
        HOME: "/home/user",
        TMPDIR: "/tmp"
      },
      argv: ["node", "wasm-alpine-tty-worker"],
      execPath: "/bin/busybox",
      platform: "linux",
      arch: "wasm32",
      versions: { "wasm-alpine-pages": "browser-tty", node: "0.0.0-browser" },
      pid: 1,
      cwd: () => "/home/user",
      chdir: () => {
        throw new Error("process.chdir is not available in the browser Worker");
      },
      hrtime,
      nextTick: (fn, ...args) => {
        queueMicrotask(() => fn(...args));
      },
      exit: (code = 0) => {
        throw new Error("process.exit(" + code + ") called inside the Worker");
      },
      exitCode: 0,
      stdout: stdoutStream,
      stderr: stderrStream,
      stdin: {
        fd: 0,
        get isTTY() {
          return isTtyAttached();
        },
        readable: true,
        read: () => null
      },
      emitWarning: (message) => {
        stderrStream.write("warning: " + String(message) + "\n");
      },
      on: () => processShim,
      once: () => processShim,
      off: () => processShim,
      removeListener: () => processShim,
      removeAllListeners: () => processShim
    };
  }
});

// tools/wasm-alpine-pages/browser/inject-process.mjs
var process;
var init_inject_process = __esm({
  "tools/wasm-alpine-pages/browser/inject-process.mjs"() {
    init_process_shim();
    process = processShim;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/tslib/tslib.es6.mjs
var tslib_es6_exports = {};
__export(tslib_es6_exports, {
  __addDisposableResource: () => __addDisposableResource,
  __assign: () => __assign,
  __asyncDelegator: () => __asyncDelegator,
  __asyncGenerator: () => __asyncGenerator,
  __asyncValues: () => __asyncValues,
  __await: () => __await,
  __awaiter: () => __awaiter,
  __classPrivateFieldGet: () => __classPrivateFieldGet,
  __classPrivateFieldIn: () => __classPrivateFieldIn,
  __classPrivateFieldSet: () => __classPrivateFieldSet,
  __createBinding: () => __createBinding,
  __decorate: () => __decorate,
  __disposeResources: () => __disposeResources,
  __esDecorate: () => __esDecorate,
  __exportStar: () => __exportStar,
  __extends: () => __extends,
  __generator: () => __generator,
  __importDefault: () => __importDefault,
  __importStar: () => __importStar,
  __makeTemplateObject: () => __makeTemplateObject,
  __metadata: () => __metadata,
  __param: () => __param,
  __propKey: () => __propKey,
  __read: () => __read,
  __rest: () => __rest,
  __rewriteRelativeImportExtension: () => __rewriteRelativeImportExtension,
  __runInitializers: () => __runInitializers,
  __setFunctionName: () => __setFunctionName,
  __spread: () => __spread,
  __spreadArray: () => __spreadArray,
  __spreadArrays: () => __spreadArrays,
  __values: () => __values,
  default: () => tslib_es6_default
});
function __extends(d, b) {
  if (typeof b !== "function" && b !== null)
    throw new TypeError("Class extends value " + String(b) + " is not a constructor or null");
  extendStatics(d, b);
  function __() {
    this.constructor = d;
  }
  d.prototype = b === null ? Object.create(b) : (__.prototype = b.prototype, new __());
}
function __rest(s, e) {
  var t = {};
  for (var p in s) if (Object.prototype.hasOwnProperty.call(s, p) && e.indexOf(p) < 0)
    t[p] = s[p];
  if (s != null && typeof Object.getOwnPropertySymbols === "function")
    for (var i = 0, p = Object.getOwnPropertySymbols(s); i < p.length; i++) {
      if (e.indexOf(p[i]) < 0 && Object.prototype.propertyIsEnumerable.call(s, p[i]))
        t[p[i]] = s[p[i]];
    }
  return t;
}
function __decorate(decorators, target, key, desc) {
  var c = arguments.length, r = c < 3 ? target : desc === null ? desc = Object.getOwnPropertyDescriptor(target, key) : desc, d;
  if (typeof Reflect === "object" && typeof Reflect.decorate === "function") r = Reflect.decorate(decorators, target, key, desc);
  else for (var i = decorators.length - 1; i >= 0; i--) if (d = decorators[i]) r = (c < 3 ? d(r) : c > 3 ? d(target, key, r) : d(target, key)) || r;
  return c > 3 && r && Object.defineProperty(target, key, r), r;
}
function __param(paramIndex, decorator) {
  return function(target, key) {
    decorator(target, key, paramIndex);
  };
}
function __esDecorate(ctor, descriptorIn, decorators, contextIn, initializers, extraInitializers) {
  function accept(f) {
    if (f !== void 0 && typeof f !== "function") throw new TypeError("Function expected");
    return f;
  }
  var kind = contextIn.kind, key = kind === "getter" ? "get" : kind === "setter" ? "set" : "value";
  var target = !descriptorIn && ctor ? contextIn["static"] ? ctor : ctor.prototype : null;
  var descriptor = descriptorIn || (target ? Object.getOwnPropertyDescriptor(target, contextIn.name) : {});
  var _, done = false;
  for (var i = decorators.length - 1; i >= 0; i--) {
    var context = {};
    for (var p in contextIn) context[p] = p === "access" ? {} : contextIn[p];
    for (var p in contextIn.access) context.access[p] = contextIn.access[p];
    context.addInitializer = function(f) {
      if (done) throw new TypeError("Cannot add initializers after decoration has completed");
      extraInitializers.push(accept(f || null));
    };
    var result = (0, decorators[i])(kind === "accessor" ? { get: descriptor.get, set: descriptor.set } : descriptor[key], context);
    if (kind === "accessor") {
      if (result === void 0) continue;
      if (result === null || typeof result !== "object") throw new TypeError("Object expected");
      if (_ = accept(result.get)) descriptor.get = _;
      if (_ = accept(result.set)) descriptor.set = _;
      if (_ = accept(result.init)) initializers.unshift(_);
    } else if (_ = accept(result)) {
      if (kind === "field") initializers.unshift(_);
      else descriptor[key] = _;
    }
  }
  if (target) Object.defineProperty(target, contextIn.name, descriptor);
  done = true;
}
function __runInitializers(thisArg, initializers, value) {
  var useValue = arguments.length > 2;
  for (var i = 0; i < initializers.length; i++) {
    value = useValue ? initializers[i].call(thisArg, value) : initializers[i].call(thisArg);
  }
  return useValue ? value : void 0;
}
function __propKey(x) {
  return typeof x === "symbol" ? x : "".concat(x);
}
function __setFunctionName(f, name, prefix) {
  if (typeof name === "symbol") name = name.description ? "[".concat(name.description, "]") : "";
  return Object.defineProperty(f, "name", { configurable: true, value: prefix ? "".concat(prefix, " ", name) : name });
}
function __metadata(metadataKey, metadataValue) {
  if (typeof Reflect === "object" && typeof Reflect.metadata === "function") return Reflect.metadata(metadataKey, metadataValue);
}
function __awaiter(thisArg, _arguments, P, generator) {
  function adopt(value) {
    return value instanceof P ? value : new P(function(resolve) {
      resolve(value);
    });
  }
  return new (P || (P = Promise))(function(resolve, reject) {
    function fulfilled(value) {
      try {
        step(generator.next(value));
      } catch (e) {
        reject(e);
      }
    }
    function rejected(value) {
      try {
        step(generator["throw"](value));
      } catch (e) {
        reject(e);
      }
    }
    function step(result) {
      result.done ? resolve(result.value) : adopt(result.value).then(fulfilled, rejected);
    }
    step((generator = generator.apply(thisArg, _arguments || [])).next());
  });
}
function __generator(thisArg, body) {
  var _ = { label: 0, sent: function() {
    if (t[0] & 1) throw t[1];
    return t[1];
  }, trys: [], ops: [] }, f, y, t, g = Object.create((typeof Iterator === "function" ? Iterator : Object).prototype);
  return g.next = verb(0), g["throw"] = verb(1), g["return"] = verb(2), typeof Symbol === "function" && (g[Symbol.iterator] = function() {
    return this;
  }), g;
  function verb(n) {
    return function(v) {
      return step([n, v]);
    };
  }
  function step(op) {
    if (f) throw new TypeError("Generator is already executing.");
    while (g && (g = 0, op[0] && (_ = 0)), _) try {
      if (f = 1, y && (t = op[0] & 2 ? y["return"] : op[0] ? y["throw"] || ((t = y["return"]) && t.call(y), 0) : y.next) && !(t = t.call(y, op[1])).done) return t;
      if (y = 0, t) op = [op[0] & 2, t.value];
      switch (op[0]) {
        case 0:
        case 1:
          t = op;
          break;
        case 4:
          _.label++;
          return { value: op[1], done: false };
        case 5:
          _.label++;
          y = op[1];
          op = [0];
          continue;
        case 7:
          op = _.ops.pop();
          _.trys.pop();
          continue;
        default:
          if (!(t = _.trys, t = t.length > 0 && t[t.length - 1]) && (op[0] === 6 || op[0] === 2)) {
            _ = 0;
            continue;
          }
          if (op[0] === 3 && (!t || op[1] > t[0] && op[1] < t[3])) {
            _.label = op[1];
            break;
          }
          if (op[0] === 6 && _.label < t[1]) {
            _.label = t[1];
            t = op;
            break;
          }
          if (t && _.label < t[2]) {
            _.label = t[2];
            _.ops.push(op);
            break;
          }
          if (t[2]) _.ops.pop();
          _.trys.pop();
          continue;
      }
      op = body.call(thisArg, _);
    } catch (e) {
      op = [6, e];
      y = 0;
    } finally {
      f = t = 0;
    }
    if (op[0] & 5) throw op[1];
    return { value: op[0] ? op[1] : void 0, done: true };
  }
}
function __exportStar(m, o) {
  for (var p in m) if (p !== "default" && !Object.prototype.hasOwnProperty.call(o, p)) __createBinding(o, m, p);
}
function __values(o) {
  var s = typeof Symbol === "function" && Symbol.iterator, m = s && o[s], i = 0;
  if (m) return m.call(o);
  if (o && typeof o.length === "number") return {
    next: function() {
      if (o && i >= o.length) o = void 0;
      return { value: o && o[i++], done: !o };
    }
  };
  throw new TypeError(s ? "Object is not iterable." : "Symbol.iterator is not defined.");
}
function __read(o, n) {
  var m = typeof Symbol === "function" && o[Symbol.iterator];
  if (!m) return o;
  var i = m.call(o), r, ar = [], e;
  try {
    while ((n === void 0 || n-- > 0) && !(r = i.next()).done) ar.push(r.value);
  } catch (error) {
    e = { error };
  } finally {
    try {
      if (r && !r.done && (m = i["return"])) m.call(i);
    } finally {
      if (e) throw e.error;
    }
  }
  return ar;
}
function __spread() {
  for (var ar = [], i = 0; i < arguments.length; i++)
    ar = ar.concat(__read(arguments[i]));
  return ar;
}
function __spreadArrays() {
  for (var s = 0, i = 0, il = arguments.length; i < il; i++) s += arguments[i].length;
  for (var r = Array(s), k = 0, i = 0; i < il; i++)
    for (var a = arguments[i], j = 0, jl = a.length; j < jl; j++, k++)
      r[k] = a[j];
  return r;
}
function __spreadArray(to, from, pack) {
  if (pack || arguments.length === 2) for (var i = 0, l = from.length, ar; i < l; i++) {
    if (ar || !(i in from)) {
      if (!ar) ar = Array.prototype.slice.call(from, 0, i);
      ar[i] = from[i];
    }
  }
  return to.concat(ar || Array.prototype.slice.call(from));
}
function __await(v) {
  return this instanceof __await ? (this.v = v, this) : new __await(v);
}
function __asyncGenerator(thisArg, _arguments, generator) {
  if (!Symbol.asyncIterator) throw new TypeError("Symbol.asyncIterator is not defined.");
  var g = generator.apply(thisArg, _arguments || []), i, q = [];
  return i = Object.create((typeof AsyncIterator === "function" ? AsyncIterator : Object).prototype), verb("next"), verb("throw"), verb("return", awaitReturn), i[Symbol.asyncIterator] = function() {
    return this;
  }, i;
  function awaitReturn(f) {
    return function(v) {
      return Promise.resolve(v).then(f, reject);
    };
  }
  function verb(n, f) {
    if (g[n]) {
      i[n] = function(v) {
        return new Promise(function(a, b) {
          q.push([n, v, a, b]) > 1 || resume(n, v);
        });
      };
      if (f) i[n] = f(i[n]);
    }
  }
  function resume(n, v) {
    try {
      step(g[n](v));
    } catch (e) {
      settle(q[0][3], e);
    }
  }
  function step(r) {
    r.value instanceof __await ? Promise.resolve(r.value.v).then(fulfill, reject) : settle(q[0][2], r);
  }
  function fulfill(value) {
    resume("next", value);
  }
  function reject(value) {
    resume("throw", value);
  }
  function settle(f, v) {
    if (f(v), q.shift(), q.length) resume(q[0][0], q[0][1]);
  }
}
function __asyncDelegator(o) {
  var i, p;
  return i = {}, verb("next"), verb("throw", function(e) {
    throw e;
  }), verb("return"), i[Symbol.iterator] = function() {
    return this;
  }, i;
  function verb(n, f) {
    i[n] = o[n] ? function(v) {
      return (p = !p) ? { value: __await(o[n](v)), done: false } : f ? f(v) : v;
    } : f;
  }
}
function __asyncValues(o) {
  if (!Symbol.asyncIterator) throw new TypeError("Symbol.asyncIterator is not defined.");
  var m = o[Symbol.asyncIterator], i;
  return m ? m.call(o) : (o = typeof __values === "function" ? __values(o) : o[Symbol.iterator](), i = {}, verb("next"), verb("throw"), verb("return"), i[Symbol.asyncIterator] = function() {
    return this;
  }, i);
  function verb(n) {
    i[n] = o[n] && function(v) {
      return new Promise(function(resolve, reject) {
        v = o[n](v), settle(resolve, reject, v.done, v.value);
      });
    };
  }
  function settle(resolve, reject, d, v) {
    Promise.resolve(v).then(function(v2) {
      resolve({ value: v2, done: d });
    }, reject);
  }
}
function __makeTemplateObject(cooked, raw) {
  if (Object.defineProperty) {
    Object.defineProperty(cooked, "raw", { value: raw });
  } else {
    cooked.raw = raw;
  }
  return cooked;
}
function __importStar(mod) {
  if (mod && mod.__esModule) return mod;
  var result = {};
  if (mod != null) {
    for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
  }
  __setModuleDefault(result, mod);
  return result;
}
function __importDefault(mod) {
  return mod && mod.__esModule ? mod : { default: mod };
}
function __classPrivateFieldGet(receiver, state2, kind, f) {
  if (kind === "a" && !f) throw new TypeError("Private accessor was defined without a getter");
  if (typeof state2 === "function" ? receiver !== state2 || !f : !state2.has(receiver)) throw new TypeError("Cannot read private member from an object whose class did not declare it");
  return kind === "m" ? f : kind === "a" ? f.call(receiver) : f ? f.value : state2.get(receiver);
}
function __classPrivateFieldSet(receiver, state2, value, kind, f) {
  if (kind === "m") throw new TypeError("Private method is not writable");
  if (kind === "a" && !f) throw new TypeError("Private accessor was defined without a setter");
  if (typeof state2 === "function" ? receiver !== state2 || !f : !state2.has(receiver)) throw new TypeError("Cannot write private member to an object whose class did not declare it");
  return kind === "a" ? f.call(receiver, value) : f ? f.value = value : state2.set(receiver, value), value;
}
function __classPrivateFieldIn(state2, receiver) {
  if (receiver === null || typeof receiver !== "object" && typeof receiver !== "function") throw new TypeError("Cannot use 'in' operator on non-object");
  return typeof state2 === "function" ? receiver === state2 : state2.has(receiver);
}
function __addDisposableResource(env, value, async) {
  if (value !== null && value !== void 0) {
    if (typeof value !== "object" && typeof value !== "function") throw new TypeError("Object expected.");
    var dispose, inner;
    if (async) {
      if (!Symbol.asyncDispose) throw new TypeError("Symbol.asyncDispose is not defined.");
      dispose = value[Symbol.asyncDispose];
    }
    if (dispose === void 0) {
      if (!Symbol.dispose) throw new TypeError("Symbol.dispose is not defined.");
      dispose = value[Symbol.dispose];
      if (async) inner = dispose;
    }
    if (typeof dispose !== "function") throw new TypeError("Object not disposable.");
    if (inner) dispose = function() {
      try {
        inner.call(this);
      } catch (e) {
        return Promise.reject(e);
      }
    };
    env.stack.push({ value, dispose, async });
  } else if (async) {
    env.stack.push({ async: true });
  }
  return value;
}
function __disposeResources(env) {
  function fail(e) {
    env.error = env.hasError ? new _SuppressedError(e, env.error, "An error was suppressed during disposal.") : e;
    env.hasError = true;
  }
  var r, s = 0;
  function next() {
    while (r = env.stack.pop()) {
      try {
        if (!r.async && s === 1) return s = 0, env.stack.push(r), Promise.resolve().then(next);
        if (r.dispose) {
          var result = r.dispose.call(r.value);
          if (r.async) return s |= 2, Promise.resolve(result).then(next, function(e) {
            fail(e);
            return next();
          });
        } else s |= 1;
      } catch (e) {
        fail(e);
      }
    }
    if (s === 1) return env.hasError ? Promise.reject(env.error) : Promise.resolve();
    if (env.hasError) throw env.error;
  }
  return next();
}
function __rewriteRelativeImportExtension(path3, preserveJsx, extraExtensions, ignoreCase) {
  if (typeof path3 === "string" && /^\.\.?\//.test(path3)) {
    if (extraExtensions) {
      for (var extension in extraExtensions) {
        var suffix = path3.slice(-extension.length);
        if (suffix === extension || ignoreCase && suffix.toLowerCase() === extension.toLowerCase()) {
          var output = extraExtensions[extension];
          return output === extension ? path3 : path3.slice(0, -extension.length) + output;
        }
      }
    }
    return path3.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function(m, tsx, d, ext, cm) {
      return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : d + ext + "." + cm.toLowerCase() + "js";
    });
  }
  return path3;
}
var extendStatics, __assign, __createBinding, __setModuleDefault, ownKeys, _SuppressedError, tslib_es6_default;
var init_tslib_es6 = __esm({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/tslib/tslib.es6.mjs"() {
    init_inject_process();
    init_inject_buffer();
    extendStatics = function(d, b) {
      extendStatics = Object.setPrototypeOf || { __proto__: [] } instanceof Array && function(d2, b2) {
        d2.__proto__ = b2;
      } || function(d2, b2) {
        for (var p in b2) if (Object.prototype.hasOwnProperty.call(b2, p)) d2[p] = b2[p];
      };
      return extendStatics(d, b);
    };
    __assign = function() {
      __assign = Object.assign || function __assign2(t) {
        for (var s, i = 1, n = arguments.length; i < n; i++) {
          s = arguments[i];
          for (var p in s) if (Object.prototype.hasOwnProperty.call(s, p)) t[p] = s[p];
        }
        return t;
      };
      return __assign.apply(this, arguments);
    };
    __createBinding = Object.create ? (function(o, m, k, k2) {
      if (k2 === void 0) k2 = k;
      var desc = Object.getOwnPropertyDescriptor(m, k);
      if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
        desc = { enumerable: true, get: function() {
          return m[k];
        } };
      }
      Object.defineProperty(o, k2, desc);
    }) : (function(o, m, k, k2) {
      if (k2 === void 0) k2 = k;
      o[k2] = m[k];
    });
    __setModuleDefault = Object.create ? (function(o, v) {
      Object.defineProperty(o, "default", { enumerable: true, value: v });
    }) : function(o, v) {
      o["default"] = v;
    };
    ownKeys = function(o) {
      ownKeys = Object.getOwnPropertyNames || function(o2) {
        var ar = [];
        for (var k in o2) if (Object.prototype.hasOwnProperty.call(o2, k)) ar[ar.length] = k;
        return ar;
      };
      return ownKeys(o);
    };
    _SuppressedError = typeof SuppressedError === "function" ? SuppressedError : function(error, suppressed, message) {
      var e = new Error(message);
      return e.name = "SuppressedError", e.error = error, e.suppressed = suppressed, e;
    };
    tslib_es6_default = {
      __extends,
      __assign,
      __rest,
      __decorate,
      __param,
      __esDecorate,
      __runInitializers,
      __propKey,
      __setFunctionName,
      __metadata,
      __awaiter,
      __generator,
      __createBinding,
      __exportStar,
      __values,
      __read,
      __spread,
      __spreadArrays,
      __spreadArray,
      __await,
      __asyncGenerator,
      __asyncDelegator,
      __asyncValues,
      __makeTemplateObject,
      __importStar,
      __importDefault,
      __classPrivateFieldGet,
      __classPrivateFieldSet,
      __classPrivateFieldIn,
      __addDisposableResource,
      __disposeResources,
      __rewriteRelativeImportExtension
    };
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/path-browserify/index.js
var require_path_browserify = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/path-browserify/index.js"(exports, module) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    function assertPath(path3) {
      if (typeof path3 !== "string") {
        throw new TypeError("Path must be a string. Received " + JSON.stringify(path3));
      }
    }
    function normalizeStringPosix(path3, allowAboveRoot) {
      var res = "";
      var lastSegmentLength = 0;
      var lastSlash = -1;
      var dots = 0;
      var code;
      for (var i = 0; i <= path3.length; ++i) {
        if (i < path3.length)
          code = path3.charCodeAt(i);
        else if (code === 47)
          break;
        else
          code = 47;
        if (code === 47) {
          if (lastSlash === i - 1 || dots === 1) {
          } else if (lastSlash !== i - 1 && dots === 2) {
            if (res.length < 2 || lastSegmentLength !== 2 || res.charCodeAt(res.length - 1) !== 46 || res.charCodeAt(res.length - 2) !== 46) {
              if (res.length > 2) {
                var lastSlashIndex = res.lastIndexOf("/");
                if (lastSlashIndex !== res.length - 1) {
                  if (lastSlashIndex === -1) {
                    res = "";
                    lastSegmentLength = 0;
                  } else {
                    res = res.slice(0, lastSlashIndex);
                    lastSegmentLength = res.length - 1 - res.lastIndexOf("/");
                  }
                  lastSlash = i;
                  dots = 0;
                  continue;
                }
              } else if (res.length === 2 || res.length === 1) {
                res = "";
                lastSegmentLength = 0;
                lastSlash = i;
                dots = 0;
                continue;
              }
            }
            if (allowAboveRoot) {
              if (res.length > 0)
                res += "/..";
              else
                res = "..";
              lastSegmentLength = 2;
            }
          } else {
            if (res.length > 0)
              res += "/" + path3.slice(lastSlash + 1, i);
            else
              res = path3.slice(lastSlash + 1, i);
            lastSegmentLength = i - lastSlash - 1;
          }
          lastSlash = i;
          dots = 0;
        } else if (code === 46 && dots !== -1) {
          ++dots;
        } else {
          dots = -1;
        }
      }
      return res;
    }
    function _format(sep, pathObject) {
      var dir = pathObject.dir || pathObject.root;
      var base = pathObject.base || (pathObject.name || "") + (pathObject.ext || "");
      if (!dir) {
        return base;
      }
      if (dir === pathObject.root) {
        return dir + base;
      }
      return dir + sep + base;
    }
    var posix = {
      // path.resolve([from ...], to)
      resolve: function resolve() {
        var resolvedPath = "";
        var resolvedAbsolute = false;
        var cwd;
        for (var i = arguments.length - 1; i >= -1 && !resolvedAbsolute; i--) {
          var path3;
          if (i >= 0)
            path3 = arguments[i];
          else {
            if (cwd === void 0)
              cwd = process.cwd();
            path3 = cwd;
          }
          assertPath(path3);
          if (path3.length === 0) {
            continue;
          }
          resolvedPath = path3 + "/" + resolvedPath;
          resolvedAbsolute = path3.charCodeAt(0) === 47;
        }
        resolvedPath = normalizeStringPosix(resolvedPath, !resolvedAbsolute);
        if (resolvedAbsolute) {
          if (resolvedPath.length > 0)
            return "/" + resolvedPath;
          else
            return "/";
        } else if (resolvedPath.length > 0) {
          return resolvedPath;
        } else {
          return ".";
        }
      },
      normalize: function normalize(path3) {
        assertPath(path3);
        if (path3.length === 0) return ".";
        var isAbsolute = path3.charCodeAt(0) === 47;
        var trailingSeparator = path3.charCodeAt(path3.length - 1) === 47;
        path3 = normalizeStringPosix(path3, !isAbsolute);
        if (path3.length === 0 && !isAbsolute) path3 = ".";
        if (path3.length > 0 && trailingSeparator) path3 += "/";
        if (isAbsolute) return "/" + path3;
        return path3;
      },
      isAbsolute: function isAbsolute(path3) {
        assertPath(path3);
        return path3.length > 0 && path3.charCodeAt(0) === 47;
      },
      join: function join() {
        if (arguments.length === 0)
          return ".";
        var joined;
        for (var i = 0; i < arguments.length; ++i) {
          var arg = arguments[i];
          assertPath(arg);
          if (arg.length > 0) {
            if (joined === void 0)
              joined = arg;
            else
              joined += "/" + arg;
          }
        }
        if (joined === void 0)
          return ".";
        return posix.normalize(joined);
      },
      relative: function relative(from, to) {
        assertPath(from);
        assertPath(to);
        if (from === to) return "";
        from = posix.resolve(from);
        to = posix.resolve(to);
        if (from === to) return "";
        var fromStart = 1;
        for (; fromStart < from.length; ++fromStart) {
          if (from.charCodeAt(fromStart) !== 47)
            break;
        }
        var fromEnd = from.length;
        var fromLen = fromEnd - fromStart;
        var toStart = 1;
        for (; toStart < to.length; ++toStart) {
          if (to.charCodeAt(toStart) !== 47)
            break;
        }
        var toEnd = to.length;
        var toLen = toEnd - toStart;
        var length = fromLen < toLen ? fromLen : toLen;
        var lastCommonSep = -1;
        var i = 0;
        for (; i <= length; ++i) {
          if (i === length) {
            if (toLen > length) {
              if (to.charCodeAt(toStart + i) === 47) {
                return to.slice(toStart + i + 1);
              } else if (i === 0) {
                return to.slice(toStart + i);
              }
            } else if (fromLen > length) {
              if (from.charCodeAt(fromStart + i) === 47) {
                lastCommonSep = i;
              } else if (i === 0) {
                lastCommonSep = 0;
              }
            }
            break;
          }
          var fromCode = from.charCodeAt(fromStart + i);
          var toCode = to.charCodeAt(toStart + i);
          if (fromCode !== toCode)
            break;
          else if (fromCode === 47)
            lastCommonSep = i;
        }
        var out = "";
        for (i = fromStart + lastCommonSep + 1; i <= fromEnd; ++i) {
          if (i === fromEnd || from.charCodeAt(i) === 47) {
            if (out.length === 0)
              out += "..";
            else
              out += "/..";
          }
        }
        if (out.length > 0)
          return out + to.slice(toStart + lastCommonSep);
        else {
          toStart += lastCommonSep;
          if (to.charCodeAt(toStart) === 47)
            ++toStart;
          return to.slice(toStart);
        }
      },
      _makeLong: function _makeLong(path3) {
        return path3;
      },
      dirname: function dirname(path3) {
        assertPath(path3);
        if (path3.length === 0) return ".";
        var code = path3.charCodeAt(0);
        var hasRoot = code === 47;
        var end = -1;
        var matchedSlash = true;
        for (var i = path3.length - 1; i >= 1; --i) {
          code = path3.charCodeAt(i);
          if (code === 47) {
            if (!matchedSlash) {
              end = i;
              break;
            }
          } else {
            matchedSlash = false;
          }
        }
        if (end === -1) return hasRoot ? "/" : ".";
        if (hasRoot && end === 1) return "//";
        return path3.slice(0, end);
      },
      basename: function basename(path3, ext) {
        if (ext !== void 0 && typeof ext !== "string") throw new TypeError('"ext" argument must be a string');
        assertPath(path3);
        var start = 0;
        var end = -1;
        var matchedSlash = true;
        var i;
        if (ext !== void 0 && ext.length > 0 && ext.length <= path3.length) {
          if (ext.length === path3.length && ext === path3) return "";
          var extIdx = ext.length - 1;
          var firstNonSlashEnd = -1;
          for (i = path3.length - 1; i >= 0; --i) {
            var code = path3.charCodeAt(i);
            if (code === 47) {
              if (!matchedSlash) {
                start = i + 1;
                break;
              }
            } else {
              if (firstNonSlashEnd === -1) {
                matchedSlash = false;
                firstNonSlashEnd = i + 1;
              }
              if (extIdx >= 0) {
                if (code === ext.charCodeAt(extIdx)) {
                  if (--extIdx === -1) {
                    end = i;
                  }
                } else {
                  extIdx = -1;
                  end = firstNonSlashEnd;
                }
              }
            }
          }
          if (start === end) end = firstNonSlashEnd;
          else if (end === -1) end = path3.length;
          return path3.slice(start, end);
        } else {
          for (i = path3.length - 1; i >= 0; --i) {
            if (path3.charCodeAt(i) === 47) {
              if (!matchedSlash) {
                start = i + 1;
                break;
              }
            } else if (end === -1) {
              matchedSlash = false;
              end = i + 1;
            }
          }
          if (end === -1) return "";
          return path3.slice(start, end);
        }
      },
      extname: function extname(path3) {
        assertPath(path3);
        var startDot = -1;
        var startPart = 0;
        var end = -1;
        var matchedSlash = true;
        var preDotState = 0;
        for (var i = path3.length - 1; i >= 0; --i) {
          var code = path3.charCodeAt(i);
          if (code === 47) {
            if (!matchedSlash) {
              startPart = i + 1;
              break;
            }
            continue;
          }
          if (end === -1) {
            matchedSlash = false;
            end = i + 1;
          }
          if (code === 46) {
            if (startDot === -1)
              startDot = i;
            else if (preDotState !== 1)
              preDotState = 1;
          } else if (startDot !== -1) {
            preDotState = -1;
          }
        }
        if (startDot === -1 || end === -1 || // We saw a non-dot character immediately before the dot
        preDotState === 0 || // The (right-most) trimmed path component is exactly '..'
        preDotState === 1 && startDot === end - 1 && startDot === startPart + 1) {
          return "";
        }
        return path3.slice(startDot, end);
      },
      format: function format(pathObject) {
        if (pathObject === null || typeof pathObject !== "object") {
          throw new TypeError('The "pathObject" argument must be of type Object. Received type ' + typeof pathObject);
        }
        return _format("/", pathObject);
      },
      parse: function parse(path3) {
        assertPath(path3);
        var ret = { root: "", dir: "", base: "", ext: "", name: "" };
        if (path3.length === 0) return ret;
        var code = path3.charCodeAt(0);
        var isAbsolute = code === 47;
        var start;
        if (isAbsolute) {
          ret.root = "/";
          start = 1;
        } else {
          start = 0;
        }
        var startDot = -1;
        var startPart = 0;
        var end = -1;
        var matchedSlash = true;
        var i = path3.length - 1;
        var preDotState = 0;
        for (; i >= start; --i) {
          code = path3.charCodeAt(i);
          if (code === 47) {
            if (!matchedSlash) {
              startPart = i + 1;
              break;
            }
            continue;
          }
          if (end === -1) {
            matchedSlash = false;
            end = i + 1;
          }
          if (code === 46) {
            if (startDot === -1) startDot = i;
            else if (preDotState !== 1) preDotState = 1;
          } else if (startDot !== -1) {
            preDotState = -1;
          }
        }
        if (startDot === -1 || end === -1 || // We saw a non-dot character immediately before the dot
        preDotState === 0 || // The (right-most) trimmed path component is exactly '..'
        preDotState === 1 && startDot === end - 1 && startDot === startPart + 1) {
          if (end !== -1) {
            if (startPart === 0 && isAbsolute) ret.base = ret.name = path3.slice(1, end);
            else ret.base = ret.name = path3.slice(startPart, end);
          }
        } else {
          if (startPart === 0 && isAbsolute) {
            ret.name = path3.slice(1, startDot);
            ret.base = path3.slice(1, end);
          } else {
            ret.name = path3.slice(startPart, startDot);
            ret.base = path3.slice(startPart, end);
          }
          ret.ext = path3.slice(startDot, end);
        }
        if (startPart > 0) ret.dir = path3.slice(0, startPart - 1);
        else if (isAbsolute) ret.dir = "/";
        return ret;
      },
      sep: "/",
      delimiter: ":",
      win32: null,
      posix: null
    };
    posix.posix = posix;
    module.exports = posix;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-builtins/lib/path.js
var require_path = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-builtins/lib/path.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.basename = exports.isAbsolute = exports.normalize = exports.dirname = exports.relative = exports.join = exports.posix = exports.sep = exports.resolve = void 0;
    var node_path_1 = require_path_browserify();
    Object.defineProperty(exports, "resolve", { enumerable: true, get: function() {
      return node_path_1.resolve;
    } });
    Object.defineProperty(exports, "sep", { enumerable: true, get: function() {
      return node_path_1.sep;
    } });
    Object.defineProperty(exports, "posix", { enumerable: true, get: function() {
      return node_path_1.posix;
    } });
    Object.defineProperty(exports, "join", { enumerable: true, get: function() {
      return node_path_1.join;
    } });
    Object.defineProperty(exports, "relative", { enumerable: true, get: function() {
      return node_path_1.relative;
    } });
    Object.defineProperty(exports, "dirname", { enumerable: true, get: function() {
      return node_path_1.dirname;
    } });
    Object.defineProperty(exports, "normalize", { enumerable: true, get: function() {
      return node_path_1.normalize;
    } });
    Object.defineProperty(exports, "isAbsolute", { enumerable: true, get: function() {
      return node_path_1.isAbsolute;
    } });
    Object.defineProperty(exports, "basename", { enumerable: true, get: function() {
      return node_path_1.basename;
    } });
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/types.js
var require_types = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/types.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
  }
});

// tools/wasm-alpine-pages/browser/node-buffer-shim.mjs
var node_buffer_shim_exports = {};
__export(node_buffer_shim_exports, {
  Buffer: () => Buffer4,
  INSPECT_MAX_BYTES: () => INSPECT_MAX_BYTES,
  SlowBuffer: () => SlowBuffer,
  constants: () => constants,
  default: () => node_buffer_shim_default,
  kMaxLength: () => kMaxLength
});
var import_buffer3, Buffer4, SlowBuffer, INSPECT_MAX_BYTES, kMaxLength, constants, node_buffer_shim_default;
var init_node_buffer_shim = __esm({
  "tools/wasm-alpine-pages/browser/node-buffer-shim.mjs"() {
    init_inject_process();
    init_inject_buffer();
    import_buffer3 = __toESM(require_buffer(), 1);
    Buffer4 = import_buffer3.default.Buffer;
    SlowBuffer = import_buffer3.default.SlowBuffer;
    INSPECT_MAX_BYTES = import_buffer3.default.INSPECT_MAX_BYTES;
    kMaxLength = import_buffer3.default.kMaxLength;
    constants = import_buffer3.default.constants;
    node_buffer_shim_default = import_buffer3.default;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-builtins/lib/buffer.js
var require_buffer2 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-builtins/lib/buffer.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.Buffer = void 0;
    var node_buffer_1 = (init_node_buffer_shim(), __toCommonJS(node_buffer_shim_exports));
    Object.defineProperty(exports, "Buffer", { enumerable: true, get: function() {
      return node_buffer_1.Buffer;
    } });
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-builtins/lib/internal/buffer.js
var require_buffer3 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-builtins/lib/internal/buffer.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.bufferFrom = exports.bufferAllocUnsafe = exports.Buffer = void 0;
    var buffer_1 = require_buffer2();
    Object.defineProperty(exports, "Buffer", { enumerable: true, get: function() {
      return buffer_1.Buffer;
    } });
    function bufferV0P12Ponyfill(arg0, ...args) {
      return new buffer_1.Buffer(arg0, ...args);
    }
    var bufferAllocUnsafe = buffer_1.Buffer.allocUnsafe || bufferV0P12Ponyfill;
    exports.bufferAllocUnsafe = bufferAllocUnsafe;
    var bufferFrom = buffer_1.Buffer.from || bufferV0P12Ponyfill;
    exports.bufferFrom = bufferFrom;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/types/index.js
var require_types2 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/types/index.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/constants.js
var require_constants = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/constants.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.FLAGS = exports.ERRSTR = exports.constants = exports.SEP = void 0;
    exports.SEP = "/";
    exports.constants = {
      O_RDONLY: 0,
      O_WRONLY: 1,
      O_RDWR: 2,
      S_IFMT: 61440,
      S_IFREG: 32768,
      S_IFDIR: 16384,
      S_IFCHR: 8192,
      S_IFBLK: 24576,
      S_IFIFO: 4096,
      S_IFLNK: 40960,
      S_IFSOCK: 49152,
      O_CREAT: 64,
      O_EXCL: 128,
      O_NOCTTY: 256,
      O_TRUNC: 512,
      O_APPEND: 1024,
      O_DIRECTORY: 65536,
      O_NOATIME: 262144,
      O_NOFOLLOW: 131072,
      O_SYNC: 1052672,
      O_SYMLINK: 2097152,
      O_DIRECT: 16384,
      O_NONBLOCK: 2048,
      S_IRWXU: 448,
      S_IRUSR: 256,
      S_IWUSR: 128,
      S_IXUSR: 64,
      S_IRWXG: 56,
      S_IRGRP: 32,
      S_IWGRP: 16,
      S_IXGRP: 8,
      S_IRWXO: 7,
      S_IROTH: 4,
      S_IWOTH: 2,
      S_IXOTH: 1,
      F_OK: 0,
      R_OK: 4,
      W_OK: 2,
      X_OK: 1,
      UV_FS_SYMLINK_DIR: 1,
      UV_FS_SYMLINK_JUNCTION: 2,
      UV_FS_COPYFILE_EXCL: 1,
      UV_FS_COPYFILE_FICLONE: 2,
      UV_FS_COPYFILE_FICLONE_FORCE: 4,
      COPYFILE_EXCL: 1,
      COPYFILE_FICLONE: 2,
      COPYFILE_FICLONE_FORCE: 4
    };
    exports.ERRSTR = {
      PATH_STR: "path must be a string, Buffer, or Uint8Array",
      // FD:             'file descriptor must be a unsigned 32-bit integer',
      FD: "fd must be a file descriptor",
      MODE_INT: "mode must be an int",
      CB: "callback must be a function",
      UID: "uid must be an unsigned int",
      GID: "gid must be an unsigned int",
      LEN: "len must be an integer",
      ATIME: "atime must be an integer",
      MTIME: "mtime must be an integer",
      PREFIX: "filename prefix is required",
      BUFFER: "buffer must be an instance of Buffer or StaticBuffer",
      OFFSET: "offset must be an integer",
      LENGTH: "length must be an integer",
      POSITION: "position must be an integer"
    };
    var { O_RDONLY, O_WRONLY, O_RDWR, O_CREAT, O_EXCL, O_TRUNC, O_APPEND, O_SYNC } = exports.constants;
    var FLAGS;
    (function(FLAGS2) {
      FLAGS2[FLAGS2["r"] = O_RDONLY] = "r";
      FLAGS2[FLAGS2["r+"] = O_RDWR] = "r+";
      FLAGS2[FLAGS2["rs"] = O_RDONLY | O_SYNC] = "rs";
      FLAGS2[FLAGS2["sr"] = FLAGS2.rs] = "sr";
      FLAGS2[FLAGS2["rs+"] = O_RDWR | O_SYNC] = "rs+";
      FLAGS2[FLAGS2["sr+"] = FLAGS2["rs+"]] = "sr+";
      FLAGS2[FLAGS2["w"] = O_WRONLY | O_CREAT | O_TRUNC] = "w";
      FLAGS2[FLAGS2["wx"] = O_WRONLY | O_CREAT | O_TRUNC | O_EXCL] = "wx";
      FLAGS2[FLAGS2["xw"] = FLAGS2.wx] = "xw";
      FLAGS2[FLAGS2["w+"] = O_RDWR | O_CREAT | O_TRUNC] = "w+";
      FLAGS2[FLAGS2["wx+"] = O_RDWR | O_CREAT | O_TRUNC | O_EXCL] = "wx+";
      FLAGS2[FLAGS2["xw+"] = FLAGS2["wx+"]] = "xw+";
      FLAGS2[FLAGS2["a"] = O_WRONLY | O_APPEND | O_CREAT] = "a";
      FLAGS2[FLAGS2["ax"] = O_WRONLY | O_APPEND | O_CREAT | O_EXCL] = "ax";
      FLAGS2[FLAGS2["xa"] = FLAGS2.ax] = "xa";
      FLAGS2[FLAGS2["a+"] = O_RDWR | O_APPEND | O_CREAT] = "a+";
      FLAGS2[FLAGS2["ax+"] = O_RDWR | O_APPEND | O_CREAT | O_EXCL] = "ax+";
      FLAGS2[FLAGS2["xa+"] = FLAGS2["ax+"]] = "xa+";
    })(FLAGS || (exports.FLAGS = FLAGS = {}));
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/consts/AMODE.js
var require_AMODE = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/consts/AMODE.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/consts/FLAG.js
var require_FLAG = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/consts/FLAG.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.FLAG = void 0;
    var FLAG;
    (function(FLAG2) {
      FLAG2[FLAG2["O_RDONLY"] = 0] = "O_RDONLY";
      FLAG2[FLAG2["O_WRONLY"] = 1] = "O_WRONLY";
      FLAG2[FLAG2["O_RDWR"] = 2] = "O_RDWR";
      FLAG2[FLAG2["O_ACCMODE"] = 3] = "O_ACCMODE";
      FLAG2[FLAG2["O_CREAT"] = 64] = "O_CREAT";
      FLAG2[FLAG2["O_EXCL"] = 128] = "O_EXCL";
      FLAG2[FLAG2["O_NOCTTY"] = 256] = "O_NOCTTY";
      FLAG2[FLAG2["O_TRUNC"] = 512] = "O_TRUNC";
      FLAG2[FLAG2["O_APPEND"] = 1024] = "O_APPEND";
      FLAG2[FLAG2["O_NONBLOCK"] = 2048] = "O_NONBLOCK";
      FLAG2[FLAG2["O_DSYNC"] = 4096] = "O_DSYNC";
      FLAG2[FLAG2["FASYNC"] = 8192] = "FASYNC";
      FLAG2[FLAG2["O_DIRECT"] = 16384] = "O_DIRECT";
      FLAG2[FLAG2["O_LARGEFILE"] = 0] = "O_LARGEFILE";
      FLAG2[FLAG2["O_DIRECTORY"] = 65536] = "O_DIRECTORY";
      FLAG2[FLAG2["O_NOFOLLOW"] = 131072] = "O_NOFOLLOW";
      FLAG2[FLAG2["O_NOATIME"] = 262144] = "O_NOATIME";
      FLAG2[FLAG2["O_CLOEXEC"] = 524288] = "O_CLOEXEC";
      FLAG2[FLAG2["O_SYNC"] = 1052672] = "O_SYNC";
      FLAG2[FLAG2["O_NDELAY"] = 2048] = "O_NDELAY";
    })(FLAG || (exports.FLAG = FLAG = {}));
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/path.js
var require_path2 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/path.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.basename = exports.pathNormalize = exports.pathDirname = exports.pathRelative = exports.pathJoin = exports.pathSep = void 0;
    var path_1 = require_path();
    exports.pathSep = path_1.posix ? path_1.posix.sep : path_1.sep;
    exports.pathJoin = path_1.posix ? path_1.posix.join : path_1.join;
    exports.pathRelative = path_1.posix ? path_1.posix.relative : path_1.relative;
    exports.pathDirname = path_1.posix ? path_1.posix.dirname : path_1.dirname;
    exports.pathNormalize = path_1.posix ? path_1.posix.normalize : path_1.normalize;
    var basename = (path3, separator) => {
      if (path3[path3.length - 1] === separator)
        path3 = path3.slice(0, -1);
      const lastSlashIndex = path3.lastIndexOf(separator);
      return lastSlashIndex === -1 ? path3 : path3.slice(lastSlashIndex + 1);
    };
    exports.basename = basename;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/inspectPrimitive.js
var require_inspectPrimitive = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/inspectPrimitive.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.addNumericalSeparator = exports.formatPrimitive = exports.formatNumber = exports.quoteString = exports.escapeString = void 0;
    var MAX_STRING_LENGTH = 1e4;
    var META = [];
    for (let i = 0; i < 160; i++)
      META.push(i < 32 || i > 126 ? "\\x" + (i < 16 ? "0" : "") + i.toString(16).toUpperCase() : "");
    META[8] = "\\b";
    META[9] = "\\t";
    META[10] = "\\n";
    META[12] = "\\f";
    META[13] = "\\r";
    META[39] = "\\'";
    META[92] = "\\\\";
    var escapeString = (str, quote) => {
      let result = "";
      let last = 0;
      const length = str.length;
      for (let i = 0; i < length; i++) {
        const point = str.charCodeAt(i);
        if (point === quote || point === 92 || point < 32 || point > 126 && point < 160) {
          result += str.slice(last, i) + META[point];
          last = i + 1;
        } else if (point >= 55296 && point <= 57343) {
          if (point <= 56319 && i + 1 < length) {
            const next = str.charCodeAt(i + 1);
            if (next >= 56320 && next <= 57343) {
              i++;
              continue;
            }
          }
          result += str.slice(last, i) + "\\u" + point.toString(16);
          last = i + 1;
        }
      }
      return last === 0 ? str : result + str.slice(last);
    };
    exports.escapeString = escapeString;
    var quoteString = (str) => {
      if (str.indexOf("'") === -1)
        return "'" + (0, exports.escapeString)(str, 39) + "'";
      if (str.indexOf('"') === -1)
        return '"' + (0, exports.escapeString)(str, -1) + '"';
      if (str.indexOf("`") === -1 && str.indexOf("${") === -1)
        return "`" + (0, exports.escapeString)(str, -1) + "`";
      return "'" + (0, exports.escapeString)(str, 39) + "'";
    };
    exports.quoteString = quoteString;
    var formatString = (value, indentation) => {
      let trailer = "";
      if (value.length > MAX_STRING_LENGTH) {
        const remaining = value.length - MAX_STRING_LENGTH;
        value = value.slice(0, MAX_STRING_LENGTH);
        trailer = "... " + remaining + " more character" + (remaining > 1 ? "s" : "");
      }
      const length = value.length;
      if (length <= 16 || length <= 76 - indentation)
        return (0, exports.quoteString)(value) + trailer;
      const separator = " +\n" + " ".repeat(indentation + 2);
      let out = "";
      let start = 0;
      let end = value.indexOf("\n");
      while (end !== -1 && end + 1 < length) {
        out += (0, exports.quoteString)(value.slice(start, end + 1)) + separator;
        start = end + 1;
        end = value.indexOf("\n", start);
      }
      return out + (0, exports.quoteString)(value.slice(start)) + trailer;
    };
    var formatNumber = (value) => Object.is(value, -0) ? "-0" : "" + value;
    exports.formatNumber = formatNumber;
    var formatPrimitive = (value, indentation) => {
      switch (typeof value) {
        case "string":
          return formatString(value, indentation);
        case "number":
          return (0, exports.formatNumber)(value);
        case "bigint":
          return value + "n";
        case "symbol":
          return value.toString();
        default:
          return "" + value;
      }
    };
    exports.formatPrimitive = formatPrimitive;
    var addNumericalSeparator = (val) => {
      let res = "";
      let i = val.length;
      const start = val.charCodeAt(0) === 45 ? 1 : 0;
      for (; i >= start + 4; i -= 3)
        res = "_" + val.slice(i - 3, i) + res;
      return val.slice(0, i) + res;
    };
    exports.addNumericalSeparator = addNumericalSeparator;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/inspectLayout.js
var require_inspectLayout = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/inspectLayout.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.reduceToSingleString = exports.MAX_ARRAY_LENGTH = exports.BREAK_LENGTH = void 0;
    exports.BREAK_LENGTH = 80;
    exports.MAX_ARRAY_LENGTH = 100;
    var MAX_COLUMNS = 12;
    var join = (output, separator) => {
      let str = "";
      const length = output.length;
      for (let i = 0; i < length; i++)
        str += (i ? separator : "") + output[i];
      return str;
    };
    var groupArrayElements = (ctx, output, value) => {
      let totalLength = 0;
      let maxLength = 0;
      let outputLength = output.length;
      if (exports.MAX_ARRAY_LENGTH < output.length)
        outputLength--;
      const dataLen = [];
      for (let i = 0; i < outputLength; i++) {
        const len = output[i].length;
        dataLen.push(len);
        totalLength += len + 2;
        if (maxLength < len)
          maxLength = len;
      }
      const actualMax = maxLength + 2;
      if (actualMax * 3 + ctx.indentationLvl >= exports.BREAK_LENGTH || totalLength / actualMax <= 5 && maxLength > 6)
        return output;
      const averageBias = Math.sqrt(actualMax - totalLength / output.length);
      const biasedMax = Math.max(actualMax - 3 - averageBias, 1);
      const columns = Math.min(Math.round(Math.sqrt(2.5 * biasedMax * outputLength) / biasedMax), Math.floor((exports.BREAK_LENGTH - ctx.indentationLvl) / actualMax), MAX_COLUMNS);
      if (columns <= 1)
        return output;
      const maxLineLength = [];
      for (let i = 0; i < columns; i++) {
        let lineMaxLength = 0;
        for (let j = i; j < output.length; j += columns)
          if (dataLen[j] > lineMaxLength)
            lineMaxLength = dataLen[j];
        maxLineLength.push(lineMaxLength + 2);
      }
      let padStart = value !== void 0;
      for (let i = 0; padStart && i < output.length; i++)
        if (typeof value[i] !== "number" && typeof value[i] !== "bigint")
          padStart = false;
      const grouped = [];
      for (let i = 0; i < outputLength; i += columns) {
        const max = Math.min(i + columns, outputLength);
        let str = "";
        let j = i;
        for (; j < max - 1; j++) {
          const cell = output[j] + ", ";
          str += padStart ? cell.padStart(maxLineLength[j - i], " ") : cell.padEnd(maxLineLength[j - i], " ");
        }
        str += padStart ? output[j].padStart(maxLineLength[j - i] - 2, " ") : output[j];
        grouped.push(str);
      }
      if (exports.MAX_ARRAY_LENGTH < output.length)
        grouped.push(output[outputLength]);
      return grouped;
    };
    var isBelowBreakLength = (output, start, base) => {
      let totalLength = output.length + start;
      if (totalLength + output.length > exports.BREAK_LENGTH)
        return false;
      for (let i = 0; i < output.length; i++) {
        totalLength += output[i].length;
        if (totalLength > exports.BREAK_LENGTH)
          return false;
      }
      return base === "" || base.indexOf("\n") === -1;
    };
    var reduceToSingleString = (ctx, output, base, braces, kind, recurseTimes, value) => {
      const entries = output.length;
      if (kind === 2 && entries > 6)
        output = groupArrayElements(ctx, output, value);
      const head = base ? base + " " + braces[0] : braces[0];
      if (ctx.currentDepth - recurseTimes < 3 && entries === output.length) {
        const start = output.length + ctx.indentationLvl + braces[0].length + base.length + 10;
        if (isBelowBreakLength(output, start, base)) {
          const joined = join(output, ", ");
          if (joined.indexOf("\n") === -1)
            return head + " " + joined + " " + braces[1];
        }
      }
      const indentation = "\n" + " ".repeat(ctx.indentationLvl);
      return head + indentation + "  " + join(output, "," + indentation + "  ") + indentation + braces[1];
    };
    exports.reduceToSingleString = reduceToSingleString;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/inspectBrand.js
var require_inspectBrand = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/inspectBrand.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.boxedBase = exports.functionBase = exports.classBase = exports.hexBytes = exports.moreItems = exports.isIndex = exports.nonIndexKeys = exports.ownKeys = exports.prefixOf = exports.constructorName = exports.isInstance = exports.hasBrand = exports.regExpSource = exports.dataViewBuffer = exports.sharedArrayBufferByteLength = exports.arrayBufferByteLength = exports.mapSize = exports.setSize = exports.typedArrayLength = exports.typedArrayTag = exports.getOwn = exports.isEnumerable = exports.hasOwn = exports.objectToString = void 0;
    var inspectPrimitive_1 = require_inspectPrimitive();
    var INDEX_REG = /^(0|[1-9][0-9]*)$/;
    exports.objectToString = Object.prototype.toString;
    exports.hasOwn = Object.prototype.hasOwnProperty;
    exports.isEnumerable = Object.prototype.propertyIsEnumerable;
    exports.getOwn = Object.getOwnPropertyDescriptor;
    var getter = (proto, key) => (0, exports.getOwn)(proto, key).get;
    var TypedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
    exports.typedArrayTag = getter(TypedArrayPrototype, Symbol.toStringTag);
    exports.typedArrayLength = getter(TypedArrayPrototype, "length");
    exports.setSize = getter(Set.prototype, "size");
    exports.mapSize = getter(Map.prototype, "size");
    exports.arrayBufferByteLength = getter(ArrayBuffer.prototype, "byteLength");
    exports.sharedArrayBufferByteLength = typeof SharedArrayBuffer === "undefined" ? void 0 : getter(SharedArrayBuffer.prototype, "byteLength");
    exports.dataViewBuffer = getter(DataView.prototype, "buffer");
    exports.regExpSource = getter(RegExp.prototype, "source");
    var hasBrand = (check, value) => {
      try {
        check.call(value);
        return true;
      } catch {
        return false;
      }
    };
    exports.hasBrand = hasBrand;
    var isInstance = (value, ctor) => {
      try {
        return value instanceof ctor;
      } catch {
        return false;
      }
    };
    exports.isInstance = isInstance;
    var constructorName = (value) => {
      let obj = value;
      let first;
      while (obj) {
        const descriptor = (0, exports.getOwn)(obj, "constructor");
        const ctor = descriptor && descriptor.value;
        if (typeof ctor === "function" && ctor.name !== "" && (0, exports.isInstance)(value, ctor))
          return String(ctor.name);
        obj = Object.getPrototypeOf(obj);
        if (first === void 0)
          first = obj;
      }
      return first === null ? null : "Object";
    };
    exports.constructorName = constructorName;
    var prefixOf = (constructor, tag, fallback, size = "") => {
      if (constructor === null) {
        if (tag !== "" && fallback !== tag)
          return "[" + fallback + size + ": null prototype] [" + tag + "] ";
        return "[" + fallback + size + ": null prototype] ";
      }
      let result = constructor + size + " ";
      if (tag !== "") {
        const position = constructor.indexOf(tag);
        if (position === -1)
          result += "[" + tag + "] ";
        else {
          const end = position + tag.length;
          if (end !== constructor.length && constructor[end] === constructor[end].toLowerCase())
            result += "[" + tag + "] ";
        }
      }
      return result;
    };
    exports.prefixOf = prefixOf;
    var ownKeys2 = (value) => {
      const keys = Object.keys(value);
      const symbols = Object.getOwnPropertySymbols(value);
      for (let i = 0; i < symbols.length; i++)
        if (exports.isEnumerable.call(value, symbols[i]))
          keys.push(symbols[i]);
      return keys;
    };
    exports.ownKeys = ownKeys2;
    var nonIndexKeys = (value) => {
      const keys = (0, exports.ownKeys)(value);
      const out = [];
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (typeof key !== "string" || !INDEX_REG.test(key) || +key > 4294967294)
          out.push(key);
      }
      return out;
    };
    exports.nonIndexKeys = nonIndexKeys;
    var isIndex = (key) => INDEX_REG.test(key);
    exports.isIndex = isIndex;
    var moreItems = (remaining) => "... " + remaining + " more item" + (remaining > 1 ? "s" : "");
    exports.moreItems = moreItems;
    var hexBytes = (bytes, max) => {
      const length = bytes.length;
      const shown = length > max ? max : length;
      let str = "";
      for (let i = 0; i < shown; i++)
        str += (i ? " " : "") + (bytes[i] < 16 ? "0" : "") + bytes[i].toString(16);
      const remaining = length - shown;
      return remaining > 0 ? str + " ... " + remaining + " more byte" + (remaining > 1 ? "s" : "") : str;
    };
    exports.hexBytes = hexBytes;
    var classBase = (value, constructor, tag) => {
      const name = exports.hasOwn.call(value, "name") && value.name || "(anonymous)";
      let base = "class " + name;
      if (constructor !== "Function" && constructor !== null)
        base += " [" + constructor + "]";
      if (tag !== "" && constructor !== tag)
        base += " [" + tag + "]";
      if (constructor === null)
        base += " extends [null prototype]";
      else {
        const superName = Object.getPrototypeOf(value).name;
        if (superName)
          base += " extends " + superName;
      }
      return "[" + base + "]";
    };
    exports.classBase = classBase;
    var CLASS_REG = /^(\s+[^(]*?)\s*{/;
    var COMMENTS_REG = /(\/\/.*?\n)|(\/\*(.|\n)*?\*\/)/g;
    var BOXED = {
      "[object Number]": Number.prototype.valueOf,
      "[object String]": String.prototype.valueOf,
      "[object Boolean]": Boolean.prototype.valueOf,
      "[object BigInt]": BigInt.prototype.valueOf,
      "[object Symbol]": Symbol.prototype.valueOf
    };
    var functionBase = (value, constructor, tag, formatName) => {
      const source = Function.prototype.toString.call(value);
      if (source.startsWith("class") && source.endsWith("}")) {
        const slice = source.slice(5, -1);
        const bracket = slice.indexOf("{");
        if (bracket !== -1 && (slice.slice(0, bracket).indexOf("(") === -1 || CLASS_REG.test(slice.replace(COMMENTS_REG, ""))))
          return (0, exports.classBase)(value, constructor, tag);
      }
      const brand = exports.objectToString.call(value);
      let type = brand.indexOf("GeneratorFunction") === -1 ? "Function" : "GeneratorFunction";
      if (brand.indexOf("Async") !== -1)
        type = "Async" + type;
      let base = "[" + type;
      if (constructor === null)
        base += " (null prototype)";
      const name = value.name;
      base += name === "" ? " (anonymous)" : ": " + (typeof name === "string" ? name : formatName(name));
      base += "]";
      if (constructor !== type && constructor !== null)
        base += " " + constructor;
      if (tag !== "" && constructor !== tag)
        base += " [" + tag + "]";
      return base;
    };
    exports.functionBase = functionBase;
    var boxedBase = (value, keys, constructor, tag, indentation) => {
      const brand = exports.objectToString.call(value);
      const valueOf = BOXED[brand];
      if (valueOf === void 0)
        return;
      let primitive;
      try {
        primitive = valueOf.call(value);
      } catch {
        return;
      }
      const type = brand.slice(8, -1);
      if (type === "String")
        keys.splice(0, primitive.length);
      let base = "[" + type;
      if (type !== constructor)
        base += constructor === null ? " (null prototype)" : " (" + constructor + ")";
      base += ": " + (0, inspectPrimitive_1.formatPrimitive)(primitive, indentation) + "]";
      if (tag !== "" && tag !== constructor)
        base += " [" + tag + "]";
      return base;
    };
    exports.boxedBase = boxedBase;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/inspect.js
var require_inspect = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/inspect.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.inspect = void 0;
    var buffer_1 = require_buffer3();
    var inspectPrimitive_1 = require_inspectPrimitive();
    var inspectLayout_1 = require_inspectLayout();
    var inspectBrand_1 = require_inspectBrand();
    var INSPECT_MAX_BYTES2 = 50;
    var KEY_REG = /^[a-zA-Z_][a-zA-Z_0-9]*$/;
    var formatProperty = (ctx, value, recurseTimes, key, kind, desc) => {
      const descriptor = desc || (0, inspectBrand_1.getOwn)(value, key);
      let str;
      if (descriptor.value !== void 0) {
        ctx.indentationLvl += 2;
        str = formatValue(ctx, descriptor.value, recurseTimes);
        ctx.indentationLvl -= 2;
      } else if (descriptor.get !== void 0)
        str = descriptor.set !== void 0 ? "[Getter/Setter]" : "[Getter]";
      else
        str = descriptor.set !== void 0 ? "[Setter]" : "undefined";
      if (kind === 1)
        return str;
      let name;
      if (typeof key === "symbol")
        name = (0, inspectPrimitive_1.escapeString)(key.toString(), 39);
      else if (KEY_REG.test("" + key))
        name = key === "__proto__" ? "['__proto__']" : "" + key;
      else
        name = (0, inspectPrimitive_1.quoteString)("" + key);
      if (descriptor.enumerable === false)
        name = "[" + name + "]";
      return name + ": " + str;
    };
    var formatExtra = (ctx, value, recurseTimes, key) => {
      let item;
      ctx.indentationLvl += 2;
      try {
        item = value[key];
      } catch {
        ctx.indentationLvl += 2;
        item = value.buffer[key];
      }
      const str = formatValue(ctx, item, recurseTimes);
      ctx.indentationLvl -= 2;
      return "[" + key + "]: " + str;
    };
    var formatSparseArray = (ctx, value, recurseTimes, maxLength, output, i) => {
      const keys = Object.keys(value);
      let index = i;
      for (; i < keys.length && output.length < maxLength; i++) {
        const key = keys[i];
        const tmp = +key;
        if (tmp > 4294967294)
          break;
        if ("" + index !== key) {
          if (!(0, inspectBrand_1.isIndex)(key))
            break;
          const empty2 = tmp - index;
          output.push("<" + empty2 + " empty item" + (empty2 > 1 ? "s" : "") + ">");
          index = tmp;
          if (output.length === maxLength)
            break;
        }
        output.push(formatProperty(
          ctx,
          value,
          recurseTimes,
          key,
          1
          /* Kind.ArrayItem */
        ));
        index++;
      }
      const remaining = value.length - index;
      if (output.length !== maxLength) {
        if (remaining > 0)
          output.push("<" + remaining + " empty item" + (remaining > 1 ? "s" : "") + ">");
      } else if (remaining > 0)
        output.push((0, inspectBrand_1.moreItems)(remaining));
      return output;
    };
    var formatArray = (ctx, value, recurseTimes) => {
      const length = value.length;
      const max = length < inspectLayout_1.MAX_ARRAY_LENGTH ? length : inspectLayout_1.MAX_ARRAY_LENGTH;
      const output = [];
      for (let i = 0; i < max; i++) {
        const desc = (0, inspectBrand_1.getOwn)(value, i);
        if (desc === void 0)
          return formatSparseArray(ctx, value, recurseTimes, max, output, i);
        output.push(formatProperty(ctx, value, recurseTimes, i, 1, desc));
      }
      if (length > max)
        output.push((0, inspectBrand_1.moreItems)(length - max));
      return output;
    };
    var formatTypedArray = (ctx, value) => {
      const length = inspectBrand_1.typedArrayLength.call(value);
      const max = length < inspectLayout_1.MAX_ARRAY_LENGTH ? length : inspectLayout_1.MAX_ARRAY_LENGTH;
      const output = [];
      const bigint = length > 0 && typeof value[0] !== "number";
      for (let i = 0; i < max; i++)
        output.push(bigint ? value[i] + "n" : (0, inspectPrimitive_1.formatNumber)(value[i]));
      if (length > max)
        output.push((0, inspectBrand_1.moreItems)(length - max));
      return output;
    };
    var formatSet = (ctx, value, recurseTimes) => {
      const length = inspectBrand_1.setSize.call(value);
      const max = length < inspectLayout_1.MAX_ARRAY_LENGTH ? length : inspectLayout_1.MAX_ARRAY_LENGTH;
      const output = [];
      const iterator = Set.prototype.values.call(value);
      ctx.indentationLvl += 2;
      for (let entry = iterator.next(); !entry.done && output.length < max; entry = iterator.next())
        output.push(formatValue(ctx, entry.value, recurseTimes));
      if (length > max)
        output.push((0, inspectBrand_1.moreItems)(length - max));
      ctx.indentationLvl -= 2;
      return output;
    };
    var formatMap = (ctx, value, recurseTimes) => {
      const length = inspectBrand_1.mapSize.call(value);
      const max = length < inspectLayout_1.MAX_ARRAY_LENGTH ? length : inspectLayout_1.MAX_ARRAY_LENGTH;
      const output = [];
      const iterator = Map.prototype.entries.call(value);
      ctx.indentationLvl += 2;
      for (let entry = iterator.next(); !entry.done && output.length < max; entry = iterator.next())
        output.push(formatValue(ctx, entry.value[0], recurseTimes) + " => " + formatValue(ctx, entry.value[1], recurseTimes));
      if (length > max)
        output.push((0, inspectBrand_1.moreItems)(length - max));
      ctx.indentationLvl -= 2;
      return output;
    };
    var formatArrayBuffer = (ctx, value) => {
      let bytes;
      try {
        bytes = new Uint8Array(value);
      } catch {
        return ["(detached)"];
      }
      return ["[Uint8Contents]: <" + (0, inspectBrand_1.hexBytes)(bytes, inspectLayout_1.MAX_ARRAY_LENGTH) + ">"];
    };
    var noEntries = () => [];
    var formatRaw = (ctx, value, recurseTimes) => {
      const constructor = (0, inspectBrand_1.constructorName)(value);
      let rawTag = "";
      try {
        rawTag = value[Symbol.toStringTag];
      } catch {
      }
      const tag = typeof rawTag !== "string" || rawTag !== "" && inspectBrand_1.isEnumerable.call(value, Symbol.toStringTag) ? "" : rawTag;
      let keys;
      let base = "";
      let braces = ["{", "}"];
      let formatter = noEntries;
      let kind = 0;
      let fallback = "Object";
      let extraKeys;
      if (Symbol.iterator in value || constructor === null) {
        let typed;
        if (Array.isArray(value)) {
          fallback = "Array";
          keys = (0, inspectBrand_1.nonIndexKeys)(value);
          const prefix = constructor !== "Array" || tag !== "" ? (0, inspectBrand_1.prefixOf)(constructor, tag, "Array", "(" + value.length + ")") : "";
          braces = [prefix + "[", "]"];
          if (value.length === 0 && keys.length === 0)
            return braces[0] + "]";
          kind = 2;
          formatter = formatArray;
        } else if ((0, inspectBrand_1.hasBrand)(inspectBrand_1.setSize, value) || (0, inspectBrand_1.hasBrand)(inspectBrand_1.mapSize, value)) {
          const isSet = (0, inspectBrand_1.hasBrand)(inspectBrand_1.setSize, value);
          const size = isSet ? inspectBrand_1.setSize.call(value) : inspectBrand_1.mapSize.call(value);
          fallback = isSet ? "Set" : "Map";
          keys = (0, inspectBrand_1.ownKeys)(value);
          const prefix = (0, inspectBrand_1.prefixOf)(constructor, tag, fallback, "(" + size + ")");
          if (size === 0 && keys.length === 0)
            return prefix + "{}";
          braces = [prefix + "{", "}"];
          formatter = isSet ? formatSet : formatMap;
        } else if ((typed = inspectBrand_1.typedArrayTag.call(value)) !== void 0) {
          fallback = typed;
          keys = (0, inspectBrand_1.nonIndexKeys)(value);
          const length = inspectBrand_1.typedArrayLength.call(value);
          const prefix = (0, inspectBrand_1.prefixOf)(constructor, tag, constructor === null ? typed : "", "(" + length + ")");
          braces = [prefix + "[", "]"];
          if (length === 0 && keys.length === 0)
            return braces[0] + "]";
          kind = 2;
          formatter = formatTypedArray;
        }
      }
      if (keys === void 0) {
        keys = (0, inspectBrand_1.ownKeys)(value);
        if (typeof value === "function") {
          fallback = "Function";
          base = (0, inspectBrand_1.functionBase)(value, constructor, tag, (name) => formatValue(ctx, name, 0));
          if (keys.length === 0)
            return base;
        } else if (constructor === "Object") {
          if (inspectBrand_1.objectToString.call(value) === "[object Arguments]" && inspectBrand_1.hasOwn.call(value, "callee"))
            braces[0] = "[Arguments] {";
          else if (tag !== "")
            braces[0] = (0, inspectBrand_1.prefixOf)(constructor, tag, "Object") + "{";
          if (keys.length === 0)
            return braces[0] + "}";
        } else if ((0, inspectBrand_1.hasBrand)(inspectBrand_1.regExpSource, value)) {
          fallback = "RegExp";
          const prefix = (0, inspectBrand_1.prefixOf)(constructor, tag, "RegExp");
          base = RegExp.prototype.toString.call(constructor === null ? new RegExp(value) : value);
          if (prefix !== "RegExp ")
            base = prefix + base;
          if (keys.length === 0 || recurseTimes > ctx.depth)
            return base;
        } else if ((0, inspectBrand_1.hasBrand)(Date.prototype.getTime, value)) {
          fallback = "Date";
          const prefix = (0, inspectBrand_1.prefixOf)(constructor, tag, "Date");
          const time = Date.prototype.getTime.call(value);
          base = time !== time ? Date.prototype.toString.call(value) : Date.prototype.toISOString.call(value);
          if (prefix !== "Date ")
            base = prefix + base;
          if (keys.length === 0)
            return base;
        } else if (inspectBrand_1.objectToString.call(value) === "[object Error]" || (0, inspectBrand_1.isInstance)(value, Error)) {
          fallback = "Error";
          const stack = value.stack;
          base = typeof stack === "string" && stack !== "" ? stack.replace(/\n/g, "\n" + " ".repeat(ctx.indentationLvl)) : "[" + Error.prototype.toString.call(value) + "]";
          if (keys.length === 0)
            return base;
        } else if ((0, inspectBrand_1.hasBrand)(inspectBrand_1.arrayBufferByteLength, value) || inspectBrand_1.sharedArrayBufferByteLength !== void 0 && (0, inspectBrand_1.hasBrand)(inspectBrand_1.sharedArrayBufferByteLength, value)) {
          fallback = (0, inspectBrand_1.hasBrand)(inspectBrand_1.arrayBufferByteLength, value) ? "ArrayBuffer" : "SharedArrayBuffer";
          braces[0] = (0, inspectBrand_1.prefixOf)(constructor, tag, fallback) + "{";
          formatter = formatArrayBuffer;
          extraKeys = ["byteLength"];
        } else if ((0, inspectBrand_1.hasBrand)(inspectBrand_1.dataViewBuffer, value)) {
          fallback = "DataView";
          braces[0] = (0, inspectBrand_1.prefixOf)(constructor, tag, "DataView") + "{";
          extraKeys = ["byteLength", "byteOffset", "buffer"];
        } else {
          const boxed = (0, inspectBrand_1.boxedBase)(value, keys, constructor, tag, ctx.indentationLvl);
          if (boxed !== void 0) {
            base = boxed;
            if (keys.length === 0)
              return base;
          } else {
            const style = (0, inspectBrand_1.prefixOf)(constructor, tag, constructor === null ? "Object" : "");
            if (keys.length === 0)
              return style + "{}";
            braces[0] = style + "{";
          }
        }
      }
      if (recurseTimes > ctx.depth) {
        const name = (0, inspectBrand_1.prefixOf)(constructor, tag, constructor === null ? fallback === tag ? "Object" : fallback : "").slice(0, -1);
        return constructor === null ? name : "[" + name + "]";
      }
      recurseTimes++;
      ctx.seen.push(value);
      ctx.currentDepth = recurseTimes;
      const output = formatter(ctx, value, recurseTimes);
      if (extraKeys !== void 0)
        for (let i = 0; i < extraKeys.length; i++)
          output.push(formatExtra(ctx, value, recurseTimes, extraKeys[i]));
      for (let i = 0; i < keys.length; i++)
        output.push(formatProperty(ctx, value, recurseTimes, keys[i], kind));
      const index = ctx.circular === void 0 ? void 0 : ctx.circular.get(value);
      if (index !== void 0)
        base = base === "" ? "<ref *" + index + ">" : "<ref *" + index + "> " + base;
      ctx.seen.pop();
      return (0, inspectLayout_1.reduceToSingleString)(ctx, output, base, braces, kind, recurseTimes, value);
    };
    var formatValue = (ctx, value, recurseTimes) => {
      if (typeof value !== "object" && typeof value !== "function")
        return (0, inspectPrimitive_1.formatPrimitive)(value, ctx.indentationLvl);
      if (value === null)
        return "null";
      if (buffer_1.Buffer.isBuffer(value))
        return "<" + value.constructor.name + " " + (0, inspectBrand_1.hexBytes)(value, INSPECT_MAX_BYTES2) + ">";
      if (ctx.seen.indexOf(value) !== -1) {
        let circular = ctx.circular;
        if (circular === void 0)
          ctx.circular = circular = /* @__PURE__ */ new Map();
        let index = circular.get(value);
        if (index === void 0) {
          index = circular.size + 1;
          circular.set(value, index);
        }
        return "[Circular *" + index + "]";
      }
      return formatRaw(ctx, value, recurseTimes);
    };
    var inspect = (value, depth = 2) => formatValue({ depth, indentationLvl: 0, currentDepth: 0, seen: [], circular: void 0 }, value, 0);
    exports.inspect = inspect;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/argErrors.js
var require_argErrors = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/argErrors.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.invalidUrlScheme = exports.methodNotImplemented = exports.invalidThis = exports.outOfRange = exports.invalidArgValue = exports.invalidArgType = exports.withNativeCode = exports.withCode = void 0;
    var inspect_1 = require_inspect();
    var inspectPrimitive_1 = require_inspectPrimitive();
    var TWO_POW_32 = 4294967296;
    var BIG_TWO_POW_32 = BigInt(TWO_POW_32);
    var withCode = (error, code) => {
      error.code = code;
      const tagged = error.name + " [" + code + "]";
      Object.defineProperty(error, "name", { value: tagged, enumerable: false, writable: true, configurable: true });
      void error.stack;
      delete error.name;
      Object.defineProperty(error, "toString", {
        value: function() {
          return tagged + ": " + this.message;
        },
        enumerable: false,
        writable: true,
        configurable: true
      });
      return error;
    };
    exports.withCode = withCode;
    var withNativeCode = (error, code) => {
      error.code = code;
      return error;
    };
    exports.withNativeCode = withNativeCode;
    var kindOf = (name) => name.indexOf(".") === -1 ? "argument" : "property";
    var describeType = (value) => {
      if (value === null)
        return "null";
      if (value === void 0)
        return "undefined";
      switch (typeof value) {
        case "bigint":
          return "type bigint (" + value + "n)";
        case "number":
          return "type number (" + (0, inspectPrimitive_1.formatNumber)(value) + ")";
        case "boolean":
          return "type boolean (" + value + ")";
        case "symbol":
          return "type symbol (" + value.toString() + ")";
        case "function":
          return "function " + value.name;
        case "string": {
          const str = value.length > 28 ? value.slice(0, 25) + "..." : value;
          return str.indexOf("'") === -1 ? "type string ('" + str + "')" : "type string (" + JSON.stringify(str) + ")";
        }
      }
      const ctor = value.constructor;
      return ctor && "name" in ctor ? "an instance of " + ctor.name : (0, inspect_1.inspect)(value, -1);
    };
    var describeNativeType = (value) => {
      switch (typeof value) {
        case "bigint":
          return "type bigint (" + value + ")";
        case "symbol":
          return value.toString();
        case "function":
          return "function";
        case "object": {
          if (value === null)
            break;
          const ctor = value.constructor;
          return "an instance of " + (ctor && ctor.name || "Object");
        }
      }
      return describeType(value);
    };
    var invalidArgType = (name, expected, actual, native) => {
      const head = name.endsWith(" argument") ? "The " + name + " " : 'The "' + name + '" ' + kindOf(name) + " ";
      const received = native ? describeNativeType(actual) : describeType(actual);
      const error = new TypeError(head + "must be " + expected + ". Received " + received);
      return native ? (0, exports.withNativeCode)(error, "ERR_INVALID_ARG_TYPE") : (0, exports.withCode)(error, "ERR_INVALID_ARG_TYPE");
    };
    exports.invalidArgType = invalidArgType;
    var invalidArgValue = (name, value, reason = "is invalid") => {
      let inspected = (0, inspect_1.inspect)(value);
      if (inspected.length > 128)
        inspected = inspected.slice(0, 128) + "...";
      return (0, exports.withCode)(new TypeError("The " + kindOf(name) + " '" + name + "' " + reason + ". Received " + inspected), "ERR_INVALID_ARG_VALUE");
    };
    exports.invalidArgValue = invalidArgValue;
    var outOfRange = (name, range, value, native) => {
      const message = 'The value of "' + name + '" is out of range. It must be ' + range + ". Received ";
      if (native)
        return (0, exports.withNativeCode)(new RangeError(message + String(value)), "ERR_OUT_OF_RANGE");
      let received;
      if (Number.isInteger(value) && Math.abs(value) > TWO_POW_32)
        received = (0, inspectPrimitive_1.addNumericalSeparator)("" + value);
      else if (typeof value === "bigint") {
        received = "" + value;
        if (value > BIG_TWO_POW_32 || value < -BIG_TWO_POW_32)
          received = (0, inspectPrimitive_1.addNumericalSeparator)(received);
        received += "n";
      } else
        received = (0, inspect_1.inspect)(value);
      return (0, exports.withCode)(new RangeError(message + received), "ERR_OUT_OF_RANGE");
    };
    exports.outOfRange = outOfRange;
    var invalidThis = (type) => (0, exports.withCode)(new TypeError('Value of "this" must be of type ' + type), "ERR_INVALID_THIS");
    exports.invalidThis = invalidThis;
    var methodNotImplemented = (method) => (0, exports.withCode)(new Error("The " + method + " method is not implemented"), "ERR_METHOD_NOT_IMPLEMENTED");
    exports.methodNotImplemented = methodNotImplemented;
    var invalidUrlScheme = (expected) => (0, exports.withCode)(new TypeError("The URL must be of scheme " + expected), "ERR_INVALID_URL_SCHEME");
    exports.invalidUrlScheme = invalidUrlScheme;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/encoding.js
var require_encoding = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/encoding.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.ENCODING_UTF8 = void 0;
    exports.assertEncoding = assertEncoding;
    exports.strToEncoding = strToEncoding;
    var buffer_1 = require_buffer3();
    var argErrors_1 = require_argErrors();
    exports.ENCODING_UTF8 = "utf8";
    function assertEncoding(encoding) {
      if (encoding && !buffer_1.Buffer.isEncoding(encoding))
        throw (0, argErrors_1.invalidArgValue)("encoding", encoding, "is invalid encoding");
    }
    function strToEncoding(str, encoding) {
      if (!encoding || encoding === exports.ENCODING_UTF8)
        return str;
      if (encoding === "buffer")
        return new buffer_1.Buffer(str);
      return new buffer_1.Buffer(str).toString(encoding);
    }
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/glob-to-regex.js/lib/index.js
var require_lib = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/glob-to-regex.js/lib/index.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.toMatcher = exports.toRegex = exports.expandBraces = void 0;
    var NODOT = "(?!\\.)";
    var STAR = "[^/]*";
    var GLOBSTAR_NODOT = "[^/]*(?:/(?!\\.)[^/]*)*";
    var literal = (pattern, i, code) => {
      switch (code) {
        case 36:
        case 42:
        case 63:
        case 91:
        case 40:
        case 41:
        case 43:
        case 46:
        case 92:
        case 93:
        case 94:
        case 123:
        case 124:
        case 125:
          return "\\" + pattern[i];
        default:
          return pattern[i];
      }
    };
    var posixClass = (name) => {
      switch (name) {
        case "alnum":
          return "0-9A-Za-z";
        case "alpha":
          return "A-Za-z";
        case "ascii":
          return "\\x00-\\x7f";
        case "blank":
          return " \\t";
        case "cntrl":
          return "\\x00-\\x1f\\x7f";
        case "digit":
          return "0-9";
        case "graph":
          return "\\x21-\\x7e";
        case "lower":
          return "a-z";
        case "print":
          return "\\x20-\\x7e";
        case "punct":
          return "\\x21-\\x2f\\x3a-\\x40\\x5b-\\x60\\x7b-\\x7e";
        case "space":
          return " \\t\\r\\n\\v\\f";
        case "upper":
          return "A-Z";
        case "word":
          return "0-9A-Za-z_";
        case "xdigit":
          return "0-9A-Fa-f";
      }
      return;
    };
    var classEnd = (pattern, i) => {
      const length = pattern.length;
      let j = i + 1;
      const first = pattern.charCodeAt(j);
      if (first === 33 || first === 94)
        j++;
      if (pattern.charCodeAt(j) === 93)
        j++;
      for (; j < length; j++) {
        const code = pattern.charCodeAt(j);
        if (code === 93)
          return j + 1;
        if (code === 91 && pattern.charCodeAt(j + 1) === 58) {
          const close = pattern.indexOf(":]", j + 2);
          if (close > 0)
            j = close + 1;
        }
      }
      return -1;
    };
    var member = (pattern, i) => {
      const code = pattern.charCodeAt(i);
      const special = code === 93 || code === 92 || code === 91 || code === 94 || code === 45;
      return (special ? "\\" : "") + pattern[i];
    };
    var classSource = (pattern, i, end) => {
      const last = end - 1;
      let j = i + 1;
      let out = "";
      let members = 0;
      const first = pattern.charCodeAt(j);
      const negate = first === 33 || first === 94;
      if (negate)
        j++;
      while (j < last) {
        if (pattern.charCodeAt(j) === 91 && pattern.charCodeAt(j + 1) === 58) {
          const close = pattern.indexOf(":]", j + 2);
          const cls = close > 0 ? posixClass(pattern.slice(j + 2, close)) : void 0;
          if (cls !== void 0) {
            out += cls;
            members += 2;
            j = close + 2;
            continue;
          }
        }
        if (pattern.charCodeAt(j + 1) === 45 && j + 2 < last) {
          if (pattern.charCodeAt(j + 2) >= pattern.charCodeAt(j)) {
            out += member(pattern, j) + "-" + member(pattern, j + 2);
            members += 2;
          }
          j += 3;
          continue;
        }
        out += member(pattern, j);
        members++;
        j++;
      }
      if (!negate && members === 1)
        return literal(pattern, last - 1, pattern.charCodeAt(last - 1));
      if (!members)
        return negate ? "[^/]" : "[]";
      return (negate ? "[^" : "[") + out + "]";
    };
    var groupEnd = (pattern, i) => {
      const length = pattern.length;
      let depth = 1;
      for (; i < length; i++) {
        const code = pattern.charCodeAt(i);
        if (code === 91) {
          const end = classEnd(pattern, i);
          if (end > 0)
            i = end - 1;
        } else if (code === 40)
          depth++;
        else if (code === 41 && !--depth)
          return i + 1;
      }
      return -1;
    };
    var splitAlts = (body) => {
      const length = body.length;
      const alts = [];
      let depth = 0;
      let from = 0;
      for (let i = 0; i < length; i++) {
        const code = body.charCodeAt(i);
        if (code === 91) {
          const end = classEnd(body, i);
          if (end > 0)
            i = end - 1;
        } else if (code === 40)
          depth++;
        else if (code === 41)
          depth--;
        else if (code === 124 && !depth) {
          alts.push(body.slice(from, i));
          from = i + 1;
        }
      }
      alts.push(body.slice(from));
      return alts;
    };
    var isExtglobPrefix = (code) => code === 63 || code === 42 || code === 43 || code === 64 || code === 33;
    var altsSource = (alts, extglob, nodot, tail, segStart) => {
      let out = "";
      for (let i = 0; i < alts.length; i++)
        out += (i ? "|" : "") + compile(alts[i], extglob, nodot, tail, segStart);
      return out;
    };
    var extglobSource = (type, alts, extglob, nodot, tail, segStart) => {
      const guard = nodot && segStart ? NODOT : "";
      const body = altsSource(alts, extglob, nodot, tail, segStart);
      switch (type) {
        case 63:
          return "(?:" + body + ")?";
        case 64:
          return "(?:" + body + ")";
        case 33:
          if (alts.length === 1 && !alts[0])
            return guard + "[^/]+";
          return "(?!(?:" + body + ")" + tail + "$)" + guard + STAR;
      }
      const more = guard ? altsSource(alts, extglob, nodot, tail, false) : body;
      if (more === body)
        return "(?:" + body + ")" + (type === 42 ? "*" : "+");
      const once = "(?:" + body + ")(?:" + more + ")*";
      return type === 42 ? "(?:" + once + ")?" : once;
    };
    var compile = (pattern, extglob, nodot, tail, segStart) => {
      const length = pattern.length;
      let out = "";
      let i = 0;
      let start = segStart;
      while (i < length) {
        const code = pattern.charCodeAt(i);
        if (extglob && pattern.charCodeAt(i + 1) === 40 && isExtglobPrefix(code)) {
          const end = groupEnd(pattern, i + 2);
          if (end > 0) {
            const after = compile(pattern.slice(end), extglob, nodot, tail, false);
            const alts = splitAlts(pattern.slice(i + 2, end - 1));
            return out + extglobSource(code, alts, extglob, nodot, after + tail, start) + after;
          }
        }
        const atStart = start;
        const guard = nodot && atStart ? NODOT : "";
        start = false;
        switch (code) {
          case 42: {
            let j = i + 1;
            while (pattern.charCodeAt(j) === 42)
              j++;
            if (j === i + 1) {
              const whole = atStart && (j === length || pattern.charCodeAt(j) === 47);
              out += guard + (whole ? "[^/]+" : STAR);
              i = j;
              break;
            }
            let slash = pattern.charCodeAt(j) === 47;
            while (slash) {
              let k = j + 1;
              if (pattern.charCodeAt(k) !== 42 || pattern.charCodeAt(k + 1) !== 42)
                break;
              k += 2;
              while (pattern.charCodeAt(k) === 42)
                k++;
              if (k === length) {
                j = k;
                slash = false;
              } else if (pattern.charCodeAt(k) === 47)
                j = k;
              else
                break;
            }
            if (slash) {
              out += nodot ? "(?:" + guard + GLOBSTAR_NODOT + "/)?" : "(?:.*/)?";
              j++;
              start = true;
            } else
              out += nodot ? guard + GLOBSTAR_NODOT : ".*";
            i = j;
            break;
          }
          case 63:
            out += guard + "[^/]";
            i++;
            break;
          case 91: {
            const end = classEnd(pattern, i);
            if (end < 0) {
              out += "\\[";
              i++;
              break;
            }
            const cls = classSource(pattern, i, end);
            out += (cls.charCodeAt(0) === 91 ? guard : "") + cls;
            i = end;
            break;
          }
          case 47:
            out += "/";
            i++;
            start = true;
            break;
          default:
            out += literal(pattern, i, code);
            i++;
        }
      }
      return out;
    };
    var closingBrace = (pattern, open) => {
      const length = pattern.length;
      let depth = 0;
      for (let i = open; i < length; i++) {
        const code = pattern.charCodeAt(i);
        if (code === 123)
          depth++;
        else if (code === 125 && !--depth)
          return i;
      }
      return -1;
    };
    var commaSplit = (body) => {
      const length = body.length;
      const parts = [];
      let depth = 0;
      let from = 0;
      for (let i = 0; i < length; i++) {
        const code = body.charCodeAt(i);
        if (code === 123)
          depth++;
        else if (code === 125)
          depth--;
        else if (code === 44 && !depth) {
          parts.push(body.slice(from, i));
          from = i + 1;
        }
      }
      if (!parts.length)
        return;
      parts.push(body.slice(from));
      return parts;
    };
    var NUMERIC_RANGE = /^(-?\d+)\.\.(-?\d+)(?:\.\.(-?\d+))?$/;
    var ALPHA_RANGE = /^([a-zA-Z])\.\.([a-zA-Z])(?:\.\.(-?\d+))?$/;
    var PADDED = /^-?0\d/;
    var rangeOf = (body, max) => {
      let match = NUMERIC_RANGE.exec(body);
      const alpha = !match;
      if (alpha)
        match = ALPHA_RANGE.exec(body);
      if (!match)
        return;
      const from = alpha ? match[1].charCodeAt(0) : +match[1];
      const to = alpha ? match[2].charCodeAt(0) : +match[2];
      const step = match[3] === void 0 ? 1 : Math.abs(+match[3]) || 1;
      const width = !alpha && (PADDED.test(match[1]) || PADDED.test(match[2])) ? Math.max(match[1].length, match[2].length) : 0;
      const out = [];
      const dir = from <= to ? step : -step;
      for (let n = from; (dir > 0 ? n <= to : n >= to) && out.length < max; n += dir) {
        if (alpha) {
          out.push(String.fromCharCode(n));
          continue;
        }
        let s = String(n);
        const need = width - s.length;
        if (need > 0) {
          let zeros = "";
          for (let k = 0; k < need; k++)
            zeros += "0";
          s = n < 0 ? "-" + zeros + s.slice(1) : zeros + s;
        }
        out.push(s);
      }
      return out;
    };
    var expandInto = (pattern, out, max) => {
      for (let open = pattern.indexOf("{"); open >= 0; open = pattern.indexOf("{", open + 1)) {
        const close = closingBrace(pattern, open);
        if (close < 0)
          continue;
        const body = pattern.slice(open + 1, close);
        const alts = commaSplit(body) || rangeOf(body, max);
        if (!alts)
          continue;
        const prefix = pattern.slice(0, open);
        const suffixes = (0, exports.expandBraces)(pattern.slice(close + 1), max);
        for (let i = 0; i < alts.length; i++) {
          const heads = (0, exports.expandBraces)(alts[i], max);
          for (let j = 0; j < heads.length; j++) {
            const head = prefix + heads[j];
            for (let k = 0; k < suffixes.length; k++) {
              if (out.length >= max)
                return;
              out.push(head + suffixes[k]);
            }
          }
        }
        return;
      }
      out.push(pattern);
    };
    var expandBraces = (pattern, max = 1e5) => {
      const out = [];
      expandInto(pattern, out, max);
      return out;
    };
    exports.expandBraces = expandBraces;
    var toRegex = (pattern, options) => {
      const extglob = !!options?.extglob;
      const nodot = options?.dot === false;
      let source;
      if (pattern.indexOf("{") < 0)
        source = compile(pattern, extglob, nodot, "", true);
      else {
        const set = (0, exports.expandBraces)(pattern);
        const length = set.length;
        if (length === 1)
          source = compile(set[0], extglob, nodot, "", true);
        else {
          const seen = /* @__PURE__ */ new Set();
          source = "(?:";
          for (let i = 0; i < length; i++) {
            const one = set[i];
            if (seen.has(one))
              continue;
            if (seen.size)
              source += "|";
            seen.add(one);
            source += compile(one, extglob, nodot, "", true);
          }
          source += ")";
        }
      }
      return new RegExp("^" + source + "$", options?.nocase ? "i" : "");
    };
    exports.toRegex = toRegex;
    var isRegExp = /^\/(.{1,4096})\/([gimsuy]{0,6})$/;
    var toMatcher = (pattern, options) => {
      const regexes = [];
      const patterns = Array.isArray(pattern) ? pattern : [pattern];
      for (const pat of patterns) {
        if (typeof pat === "string") {
          const match = isRegExp.exec(pat);
          if (match) {
            const [, expr, flags] = match;
            regexes.push(new RegExp(expr, flags));
          } else {
            regexes.push((0, exports.toRegex)(pat, options));
          }
        } else {
          regexes.push(pat);
        }
      }
      return regexes.length ? new Function("p", "return " + regexes.map((r) => r + ".test(p)").join("||")) : () => false;
    };
    exports.toMatcher = toMatcher;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/watchIgnore.js
var require_watchIgnore = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/watchIgnore.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.watchIgnoreToMatcher = exports.watchIgnorePatternToMatcher = void 0;
    var glob_to_regex_js_1 = require_lib();
    var watchIgnorePatternToMatcher = (pattern) => {
      if (typeof pattern === "function")
        return pattern;
      if (pattern instanceof RegExp)
        return (filename) => pattern.test(filename);
      if (typeof pattern === "string") {
        const regex = (0, glob_to_regex_js_1.toRegex)(pattern);
        return (filename) => regex.test(filename);
      }
      throw new TypeError(`The "options.ignore" property must be of type string, RegExp, function, or an array thereof. Received ${typeof pattern}`);
    };
    exports.watchIgnorePatternToMatcher = watchIgnorePatternToMatcher;
    var watchIgnoreToMatcher = (ignore) => {
      if (Array.isArray(ignore)) {
        const matchers = ignore.map(exports.watchIgnorePatternToMatcher);
        return (filename) => matchers.some((matcher) => matcher(filename));
      }
      return (0, exports.watchIgnorePatternToMatcher)(ignore);
    };
    exports.watchIgnoreToMatcher = watchIgnoreToMatcher;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/lists/fsCallbackApiList.js
var require_fsCallbackApiList = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/lists/fsCallbackApiList.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.fsCallbackApiList = void 0;
    exports.fsCallbackApiList = [
      "access",
      "appendFile",
      "chmod",
      "chown",
      "close",
      "copyFile",
      "cp",
      "createReadStream",
      "createWriteStream",
      "exists",
      "fchmod",
      "fchown",
      "fdatasync",
      "fstat",
      "fsync",
      "ftruncate",
      "futimes",
      "glob",
      "lchmod",
      "lchown",
      "link",
      "lstat",
      "mkdir",
      "mkdtemp",
      "open",
      "openAsBlob",
      "opendir",
      "read",
      "readv",
      "readdir",
      "readFile",
      "readlink",
      "realpath",
      "rename",
      "rm",
      "rmdir",
      "stat",
      "statfs",
      "symlink",
      "truncate",
      "unlink",
      "unwatchFile",
      "utimes",
      "lutimes",
      "watch",
      "watchFile",
      "write",
      "writev",
      "writeFile"
    ];
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/lists/fsSynchronousApiList.js
var require_fsSynchronousApiList = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/lists/fsSynchronousApiList.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.fsSynchronousApiList = void 0;
    exports.fsSynchronousApiList = [
      "accessSync",
      "appendFileSync",
      "chmodSync",
      "chownSync",
      "closeSync",
      "copyFileSync",
      "cpSync",
      "existsSync",
      "fchmodSync",
      "fchownSync",
      "fdatasyncSync",
      "fstatSync",
      "fsyncSync",
      "ftruncateSync",
      "futimesSync",
      "globSync",
      "lchmodSync",
      "lchownSync",
      "linkSync",
      "lstatSync",
      "mkdirSync",
      "mkdtempSync",
      "openSync",
      "opendirSync",
      "readdirSync",
      "readFileSync",
      "readlinkSync",
      "readSync",
      "readvSync",
      "realpathSync",
      "renameSync",
      "rmdirSync",
      "rmSync",
      "statfsSync",
      "statSync",
      "symlinkSync",
      "truncateSync",
      "unlinkSync",
      "utimesSync",
      "lutimesSync",
      "writeFileSync",
      "writeSync",
      "writevSync"
    ];
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/lists/fsCommonObjectsList.js
var require_fsCommonObjectsList = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/lists/fsCommonObjectsList.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.fsCommonObjectsList = void 0;
    exports.fsCommonObjectsList = [
      "F_OK",
      "R_OK",
      "W_OK",
      "X_OK",
      "constants",
      "Stats",
      "StatFs",
      "Dir",
      "Dirent",
      "StatWatcher",
      "FSWatcher",
      "ReadStream",
      "WriteStream"
    ];
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/index.js
var require_lib2 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/index.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.fsCommonObjectsList = exports.fsSynchronousApiList = exports.fsCallbackApiList = void 0;
    var tslib_1 = (init_tslib_es6(), __toCommonJS(tslib_es6_exports));
    tslib_1.__exportStar(require_types2(), exports);
    tslib_1.__exportStar(require_constants(), exports);
    tslib_1.__exportStar(require_AMODE(), exports);
    tslib_1.__exportStar(require_FLAG(), exports);
    tslib_1.__exportStar(require_path2(), exports);
    tslib_1.__exportStar(require_encoding(), exports);
    tslib_1.__exportStar(require_watchIgnore(), exports);
    var fsCallbackApiList_1 = require_fsCallbackApiList();
    Object.defineProperty(exports, "fsCallbackApiList", { enumerable: true, get: function() {
      return fsCallbackApiList_1.fsCallbackApiList;
    } });
    var fsSynchronousApiList_1 = require_fsSynchronousApiList();
    Object.defineProperty(exports, "fsSynchronousApiList", { enumerable: true, get: function() {
      return fsSynchronousApiList_1.fsSynchronousApiList;
    } });
    var fsCommonObjectsList_1 = require_fsCommonObjectsList();
    Object.defineProperty(exports, "fsCommonObjectsList", { enumerable: true, get: function() {
      return fsCommonObjectsList_1.fsCommonObjectsList;
    } });
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/json.js
var require_json = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/json.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.flattenJSON = void 0;
    var buffer_1 = require_buffer3();
    var fs_node_utils_1 = require_lib2();
    var flattenJSON = (nestedJSON) => {
      const flatJSON = {};
      function flatten(pathPrefix, node) {
        for (const path3 in node) {
          const contentOrNode = node[path3];
          const joinedPath = (0, fs_node_utils_1.pathJoin)(pathPrefix, path3);
          if (typeof contentOrNode === "string" || contentOrNode instanceof buffer_1.Buffer) {
            flatJSON[joinedPath] = contentOrNode;
          } else if (typeof contentOrNode === "object" && contentOrNode !== null && !(contentOrNode instanceof buffer_1.Buffer) && Object.keys(contentOrNode).length > 0) {
            flatten(joinedPath, contentOrNode);
          } else {
            flatJSON[joinedPath] = null;
          }
        }
      }
      flatten("", nestedJSON);
      return flatJSON;
    };
    exports.flattenJSON = flattenJSON;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/constants.js
var require_constants2 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/constants.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/result.js
var require_result = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/result.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.Ok = Ok;
    exports.Err = Err;
    function Ok(value) {
      return { ok: true, value };
    }
    function Err(err) {
      return { ok: false, err };
    }
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/thingies/lib/fanout.js
var require_fanout = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/thingies/lib/fanout.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.FanOut = void 0;
    var FanOut = class {
      constructor() {
        this.listeners = /* @__PURE__ */ new Set();
      }
      emit(data) {
        this.listeners.forEach((listener) => listener(data));
      }
      listen(listener) {
        const listeners = this.listeners;
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
    };
    exports.FanOut = FanOut;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/process.js
var require_process = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/process.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.createProcess = createProcess;
    var maybeReturnProcess = () => {
      if (typeof process !== "undefined") {
        return process;
      }
      try {
        return __require("process");
      } catch {
        return void 0;
      }
    };
    function createProcess() {
      const p = maybeReturnProcess() || {};
      if (!p.cwd)
        p.cwd = () => "/";
      if (!p.emitWarning)
        p.emitWarning = (message, type) => {
          console.warn(`${type}${type ? ": " : ""}${message}`);
        };
      if (!p.env)
        p.env = {};
      return p;
    }
    exports.default = createProcess();
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/Node.js
var require_Node = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/Node.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.Node = void 0;
    var fanout_1 = require_fanout();
    var process_1 = require_process();
    var buffer_1 = require_buffer3();
    var fs_node_utils_1 = require_lib2();
    var { S_IFMT: S_IFMT2, S_IFDIR: S_IFDIR2, S_IFREG: S_IFREG2, S_IFLNK: S_IFLNK2, S_IFCHR: S_IFCHR2 } = fs_node_utils_1.constants;
    var getuid = () => process_1.default.getuid?.() ?? 0;
    var getgid = () => process_1.default.getgid?.() ?? 0;
    var EMPTY_BUFFER = (0, buffer_1.bufferAllocUnsafe)(0);
    var Node = class {
      constructor(ino, mode = 438, uid = getuid(), gid = getgid()) {
        this.changes = new fanout_1.FanOut();
        this._uid = getuid();
        this._gid = getgid();
        this._atime = /* @__PURE__ */ new Date();
        this._mtime = /* @__PURE__ */ new Date();
        this._ctime = /* @__PURE__ */ new Date();
        this._btime = /* @__PURE__ */ new Date();
        this.buf = EMPTY_BUFFER;
        this.capacity = 0;
        this.size = 0;
        this.rdev = 0;
        this._nlink = 1;
        this.mode = mode;
        this.ino = ino;
        this._uid = uid;
        this._gid = gid;
      }
      set ctime(ctime) {
        this._ctime = ctime;
      }
      get ctime() {
        return this._ctime;
      }
      /**
       * Birth (creation) time of this node. Unlike `ctime`, it is set once when the
       * node is created and is never advanced by writes or metadata changes. The
       * setter exists only for restore paths, like snapshot deserialization.
       */
      set btime(btime) {
        this._btime = btime;
      }
      get btime() {
        return this._btime;
      }
      set uid(uid) {
        this._uid = uid;
        this.ctime = /* @__PURE__ */ new Date();
      }
      get uid() {
        return this._uid;
      }
      set gid(gid) {
        this._gid = gid;
        this.ctime = /* @__PURE__ */ new Date();
      }
      get gid() {
        return this._gid;
      }
      set atime(atime) {
        this._atime = atime;
      }
      get atime() {
        return this._atime;
      }
      set mtime(mtime) {
        this._mtime = mtime;
        this.ctime = /* @__PURE__ */ new Date();
      }
      get mtime() {
        return this._mtime;
      }
      get perm() {
        return this.mode & ~S_IFMT2;
      }
      set perm(perm) {
        this.mode = this.mode & S_IFMT2 | perm & ~S_IFMT2;
        this.ctime = /* @__PURE__ */ new Date();
      }
      set nlink(nlink) {
        this._nlink = nlink;
        this.ctime = /* @__PURE__ */ new Date();
      }
      get nlink() {
        return this._nlink;
      }
      getString(encoding = "utf8") {
        this.atime = /* @__PURE__ */ new Date();
        return this.getBuffer().toString(encoding);
      }
      setString(str) {
        this._setBuf((0, buffer_1.bufferFrom)(str, "utf8"));
      }
      getBuffer() {
        this.atime = /* @__PURE__ */ new Date();
        if (!this.buf)
          this.buf = (0, buffer_1.bufferAllocUnsafe)(0);
        return (0, buffer_1.bufferFrom)(this.buf.subarray(0, this.size));
      }
      setBuffer(buf) {
        const copy = (0, buffer_1.bufferFrom)(buf);
        this._setBuf(copy);
      }
      _setBuf(buf) {
        const size = buf.length;
        this.buf = buf;
        this.capacity = size;
        this.size = size;
        this.touch();
      }
      getSize() {
        return this.size;
      }
      setModeProperty(property) {
        this.mode = property;
      }
      isFile() {
        return (this.mode & S_IFMT2) === S_IFREG2;
      }
      isDirectory() {
        return (this.mode & S_IFMT2) === S_IFDIR2;
      }
      isSymlink() {
        return (this.mode & S_IFMT2) === S_IFLNK2;
      }
      isCharacterDevice() {
        return (this.mode & S_IFMT2) === S_IFCHR2;
      }
      makeSymlink(symlink) {
        this.mode = S_IFLNK2 | 438;
        this.symlink = symlink;
      }
      write(buf, off = 0, len = buf.length, pos = 0) {
        const bufLength = buf.length;
        if (off + len > bufLength)
          len = bufLength - off;
        if (len <= 0)
          return 0;
        const requiredSize = pos + len;
        if (requiredSize > this.capacity) {
          let newCapacity = Math.max(this.capacity * 2, 64);
          while (newCapacity < requiredSize)
            newCapacity *= 2;
          const newBuf = (0, buffer_1.bufferAllocUnsafe)(newCapacity);
          if (this.size > 0)
            this.buf.copy(newBuf, 0, 0, this.size);
          this.buf = newBuf;
          this.capacity = newCapacity;
        }
        if (pos > this.size)
          this.buf.fill(0, this.size, pos);
        buf.copy(this.buf, pos, off, off + len);
        if (requiredSize > this.size)
          this.size = requiredSize;
        this.touch();
        return len;
      }
      /**
       * Read data from the file.
       *
       * @param buf Buffer to read data into.
       * @param off Offset int the `buf` where to start writing data.
       * @param len How many bytes to read. Equals to `buf.byteLength` by default.
       * @param pos Position offset in file where to start reading. Defaults to `0`.
       * @returns Returns the number of bytes read.
       */
      read(buf, off = 0, len = buf.byteLength, pos = 0) {
        this.atime = /* @__PURE__ */ new Date();
        if (pos >= this.size)
          return 0;
        let actualLen = len;
        if (actualLen > buf.byteLength)
          actualLen = buf.byteLength;
        if (actualLen + pos > this.size)
          actualLen = this.size - pos;
        if (actualLen <= 0)
          return 0;
        const buf2 = buf instanceof buffer_1.Buffer ? buf : buffer_1.Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
        this.buf.copy(buf2, off, pos, pos + actualLen);
        return actualLen;
      }
      truncate(len = 0) {
        if (len <= 0) {
          this.buf = EMPTY_BUFFER;
          this.capacity = 0;
          this.size = 0;
          this.touch();
          return;
        }
        if (len <= this.size)
          this.size = len;
        else {
          if (len > this.capacity) {
            let newCapacity = Math.max(this.capacity * 2, 64);
            while (newCapacity < len)
              newCapacity *= 2;
            const buf = (0, buffer_1.bufferAllocUnsafe)(newCapacity);
            if (this.size > 0)
              this.buf.copy(buf, 0, 0, this.size);
            buf.fill(0, this.size, len);
            this.buf = buf;
            this.capacity = newCapacity;
          } else
            this.buf.fill(0, this.size, len);
          this.size = len;
        }
        this.touch();
      }
      chmod(perm) {
        this.mode = this.mode & S_IFMT2 | perm & ~S_IFMT2;
        this.touch();
      }
      chown(uid, gid) {
        this.uid = uid;
        this.gid = gid;
        this.touch();
      }
      touch() {
        this.mtime = /* @__PURE__ */ new Date();
        this.changes.emit(["modify"]);
      }
      canRead(uid = getuid(), gid = getgid()) {
        if (this.perm & 4) {
          return true;
        }
        if (gid === this.gid) {
          if (this.perm & 32) {
            return true;
          }
        }
        if (uid === this.uid) {
          if (this.perm & 256) {
            return true;
          }
        }
        return false;
      }
      canWrite(uid = getuid(), gid = getgid()) {
        if (this.perm & 2) {
          return true;
        }
        if (gid === this.gid) {
          if (this.perm & 16) {
            return true;
          }
        }
        if (uid === this.uid) {
          if (this.perm & 128) {
            return true;
          }
        }
        return false;
      }
      canExecute(uid = getuid(), gid = getgid()) {
        if (this.perm & 1) {
          return true;
        }
        if (gid === this.gid) {
          if (this.perm & 8) {
            return true;
          }
        }
        if (uid === this.uid) {
          if (this.perm & 64) {
            return true;
          }
        }
        return false;
      }
      del() {
        this.changes.emit(["delete"]);
      }
      toJSON() {
        return {
          ino: this.ino,
          uid: this.uid,
          gid: this.gid,
          atime: this.atime.getTime(),
          mtime: this.mtime.getTime(),
          ctime: this.ctime.getTime(),
          btime: this.btime.getTime(),
          perm: this.perm,
          mode: this.mode,
          nlink: this.nlink,
          symlink: this.symlink,
          data: this.getString()
        };
      }
    };
    exports.Node = Node;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/Link.js
var require_Link = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/Link.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.Link = void 0;
    var fs_node_utils_1 = require_lib2();
    var fanout_1 = require_fanout();
    var { S_IFREG: S_IFREG2 } = fs_node_utils_1.constants;
    var Link = class _Link {
      get steps() {
        return this._steps;
      }
      // Recursively sync children steps, e.g. in case of dir rename
      set steps(val) {
        this._steps = val;
        for (const [child, link] of this.children.entries()) {
          if (child === "." || child === "..") {
            continue;
          }
          link?.syncSteps();
        }
      }
      constructor(vol, parent, name) {
        this.changes = new fanout_1.FanOut();
        this.children = /* @__PURE__ */ new Map();
        this._steps = [];
        this.ino = 0;
        this.length = 0;
        this.vol = vol;
        this.parent = parent;
        this.name = name;
        this.syncSteps();
      }
      setNode(node) {
        this.node = node;
        this.ino = node.ino;
      }
      getNode() {
        return this.node;
      }
      createChild(name, node = this.vol.createNode(S_IFREG2 | 438)) {
        const link = new _Link(this.vol, this, name);
        link.setNode(node);
        if (node.isDirectory()) {
          link.children.set(".", link);
          link.getNode().nlink++;
        }
        this.setChild(name, link);
        return link;
      }
      setChild(name, link = new _Link(this.vol, this, name)) {
        this.children.set(name, link);
        link.parent = this;
        this.length++;
        const node = link.getNode();
        if (node.isDirectory()) {
          link.children.set("..", this);
          this.getNode().nlink++;
        }
        this.getNode().mtime = /* @__PURE__ */ new Date();
        this.changes.emit(["child:add", link, this]);
        return link;
      }
      deleteChild(link) {
        const node = link.getNode();
        if (node.isDirectory()) {
          link.children.delete("..");
          this.getNode().nlink--;
        }
        this.children.delete(link.getName());
        this.length--;
        this.getNode().mtime = /* @__PURE__ */ new Date();
        this.changes.emit(["child:del", link, this]);
      }
      getChild(name) {
        this.getNode().atime = /* @__PURE__ */ new Date();
        return this.children.get(name);
      }
      getPath() {
        return this.steps.join(
          "/"
          /* PATH.SEP */
        );
      }
      getParentPath() {
        const parent = this.steps.slice(0, -1).join(
          "/"
          /* PATH.SEP */
        );
        return parent ? parent : "/";
      }
      getName() {
        return this.steps[this.steps.length - 1];
      }
      toJSON() {
        return {
          steps: this.steps,
          ino: this.ino,
          children: Array.from(this.children.keys())
        };
      }
      syncSteps() {
        this.steps = this.parent ? this.parent.steps.concat([this.name]) : [this.name];
      }
    };
    exports.Link = Link;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/File.js
var require_File = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/File.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.File = void 0;
    var fs_node_utils_1 = require_lib2();
    var { O_APPEND } = fs_node_utils_1.constants;
    var File = class {
      /**
       * Open a Link-Node pair. `node` is provided separately as that might be a different node
       * rather the one `link` points to, because it might be a symlink.
       * @param link
       * @param node
       * @param flags
       * @param fd
       */
      constructor(link, node, flags, fd) {
        this.link = link;
        this.node = node;
        this.flags = flags;
        this.fd = fd;
        this.position = 0;
      }
      getString(encoding = "utf8") {
        return this.node.getString();
      }
      setString(str) {
        this.node.setString(str);
      }
      getBuffer() {
        return this.node.getBuffer();
      }
      setBuffer(buf) {
        this.node.setBuffer(buf);
      }
      getSize() {
        return this.node.getSize();
      }
      truncate(len) {
        this.node.truncate(len);
      }
      seekTo(position) {
        this.position = position;
      }
      write(buf, offset = 0, length = buf.length, position) {
        const append = !!(this.flags & O_APPEND);
        const explicit = !append && typeof position === "number";
        const pos = append ? this.node.getSize() : explicit ? position : this.position;
        const bytes = this.node.write(buf, offset, length, pos);
        if (!explicit)
          this.position = pos + bytes;
        return bytes;
      }
      read(buf, offset = 0, length = buf.byteLength, position) {
        const explicit = typeof position === "number";
        const pos = explicit ? position : this.position;
        const bytes = this.node.read(buf, offset, length, pos);
        if (!explicit)
          this.position = pos + bytes;
        return bytes;
      }
      chmod(perm) {
        this.node.chmod(perm);
      }
      chown(uid, gid) {
        this.node.chown(uid, gid);
      }
    };
    exports.File = File;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/validators.js
var require_validators = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/validators.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.validateAbortSignal = exports.validateBuffer = exports.validateStringArray = exports.validateArray = exports.validateOneOf = exports.validateObject = exports.validateFunction = exports.validateBoolean = exports.validateString = exports.validateUint32 = exports.validateInt32 = exports.validateInteger = exports.INT32_MAX = void 0;
    var argErrors_1 = require_argErrors();
    exports.INT32_MAX = 2147483647;
    var INT32_MIN = -2147483648;
    var UINT32_MAX = 4294967295;
    var MAX_SAFE = 9007199254740991;
    var validateRange = (value, name, min, max) => {
      if (typeof value !== "number")
        throw (0, argErrors_1.invalidArgType)(name, "of type number", value);
      if (!Number.isInteger(value))
        throw (0, argErrors_1.outOfRange)(name, "an integer", value);
      if (value < min || value > max)
        throw (0, argErrors_1.outOfRange)(name, ">= " + min + " && <= " + max, value);
    };
    var validateInteger = (value, name, min = -MAX_SAFE, max = MAX_SAFE) => validateRange(value, name, min, max);
    exports.validateInteger = validateInteger;
    var validateInt32 = (value, name, min = INT32_MIN, max = exports.INT32_MAX) => validateRange(value, name, min, max);
    exports.validateInt32 = validateInt32;
    var validateUint32 = (value, name, positive) => validateRange(value, name, positive ? 1 : 0, UINT32_MAX);
    exports.validateUint32 = validateUint32;
    var validateString = (value, name) => {
      if (typeof value !== "string")
        throw (0, argErrors_1.invalidArgType)(name, "of type string", value);
    };
    exports.validateString = validateString;
    var validateBoolean = (value, name) => {
      if (typeof value !== "boolean")
        throw (0, argErrors_1.invalidArgType)(name, "of type boolean", value);
    };
    exports.validateBoolean = validateBoolean;
    var validateFunction = (value, name) => {
      if (typeof value !== "function")
        throw (0, argErrors_1.invalidArgType)(name, "of type function", value);
    };
    exports.validateFunction = validateFunction;
    var validateObject = (value, name, options = 0) => {
      if (value === null && !(options & 1) || Array.isArray(value) && !(options & 2) || value !== null && typeof value !== "object" && (typeof value !== "function" || !(options & 4)))
        throw (0, argErrors_1.invalidArgType)(name, "of type object", value);
    };
    exports.validateObject = validateObject;
    var validateOneOf = (value, name, oneOf) => {
      if (oneOf.includes(value))
        return;
      let allowed = "";
      for (let i = 0; i < oneOf.length; i++) {
        const one = oneOf[i];
        allowed += (i ? ", " : "") + (typeof one === "string" ? "'" + one + "'" : String(one));
      }
      throw (0, argErrors_1.invalidArgValue)(name, value, "must be one of: " + allowed);
    };
    exports.validateOneOf = validateOneOf;
    var validateArray = (value, name, minLength = 0) => {
      if (!Array.isArray(value))
        throw (0, argErrors_1.invalidArgType)(name, "an instance of Array", value);
      if (value.length < minLength)
        throw (0, argErrors_1.invalidArgValue)(name, value, "must have a length of at least " + minLength);
    };
    exports.validateArray = validateArray;
    var validateStringArray = (value, name) => {
      (0, exports.validateArray)(value, name);
      const array = value;
      for (let i = 0; i < array.length; i++)
        if (typeof array[i] !== "string")
          throw (0, argErrors_1.invalidArgType)(name + "[" + i + "]", "of type string", array[i]);
    };
    exports.validateStringArray = validateStringArray;
    var validateBuffer = (buffer, name = "buffer") => {
      if (!ArrayBuffer.isView(buffer))
        throw (0, argErrors_1.invalidArgType)(name, "an instance of Buffer, TypedArray, or DataView", buffer);
    };
    exports.validateBuffer = validateBuffer;
    var validateAbortSignal = (signal, name) => {
      if (signal !== void 0 && (signal === null || typeof signal !== "object" || !("aborted" in signal)))
        throw (0, argErrors_1.invalidArgType)(name, "an instance of AbortSignal", signal);
    };
    exports.validateAbortSignal = validateAbortSignal;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/util.js
var require_util = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/util.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.filenameToSteps = exports.resolve = exports.unixify = exports.isWin = void 0;
    exports.isFd = isFd;
    exports.validateFd = validateFd;
    exports.dataToBuffer = dataToBuffer;
    exports.nullCheck = nullCheck;
    exports.pathToFilename = pathToFilename;
    var path_1 = require_path();
    var buffer_1 = require_buffer3();
    var process_1 = require_process();
    var fs_node_utils_1 = require_lib2();
    var argErrors_1 = require_argErrors();
    var validators_1 = require_validators();
    exports.isWin = process_1.default.platform === "win32";
    var resolveCrossPlatform = path_1.resolve;
    var isSeparator = (str, i) => {
      let char = str[i];
      return i > 0 && (char === "/" || exports.isWin && char === "\\");
    };
    var removeTrailingSeparator = (str) => {
      let i = str.length - 1;
      if (i < 2)
        return str;
      while (isSeparator(str, i))
        i--;
      return str.substr(0, i + 1);
    };
    var normalizePath = (str, stripTrailing) => {
      if (typeof str !== "string")
        throw new TypeError("expected a string");
      str = str.replace(/[\\\/]+/g, "/");
      if (stripTrailing !== false)
        str = removeTrailingSeparator(str);
      return str;
    };
    var unixify = (filepath, stripTrailing = true) => {
      if (exports.isWin) {
        filepath = normalizePath(filepath, stripTrailing);
        return filepath.replace(/^([a-zA-Z]+:|\.\/)/, "");
      }
      return filepath;
    };
    exports.unixify = unixify;
    var resolve = (filename, base = process_1.default.cwd()) => resolveCrossPlatform(base, filename);
    exports.resolve = resolve;
    if (exports.isWin) {
      const _resolve = resolve;
      exports.resolve = resolve = (filename, base) => (0, exports.unixify)(_resolve(filename, base));
    }
    var filenameToSteps = (filename, base) => {
      const fullPath = resolve(filename, base);
      const fullPathSansSlash = fullPath.substring(1);
      if (!fullPathSansSlash)
        return [];
      return fullPathSansSlash.split(fs_node_utils_1.pathSep);
    };
    exports.filenameToSteps = filenameToSteps;
    function isFd(path3) {
      return path3 >>> 0 === path3;
    }
    function validateFd(fd) {
      if (typeof fd !== "number")
        throw (0, argErrors_1.invalidArgType)("fd", "of type number", fd, true);
      if ((fd < 0 || fd > validators_1.INT32_MAX) && fd !== Infinity && fd !== -Infinity)
        throw (0, argErrors_1.outOfRange)("fd", ">= 0 && <= " + validators_1.INT32_MAX, fd, true);
      if (!Number.isInteger(fd))
        throw (0, argErrors_1.outOfRange)("fd", "an integer", fd, true);
    }
    function dataToBuffer(data, encoding = fs_node_utils_1.ENCODING_UTF8) {
      if (buffer_1.Buffer.isBuffer(data))
        return data;
      else if (data instanceof Uint8Array)
        return (0, buffer_1.bufferFrom)(data);
      else if (encoding === "buffer")
        return (0, buffer_1.bufferFrom)(String(data), "utf8");
      else
        return (0, buffer_1.bufferFrom)(String(data), encoding);
    }
    var NO_NULL_BYTES = "must be a string, Uint8Array, or URL without null bytes";
    var checkNullByte = (path3, name, received) => {
      if (path3.indexOf("\0") === -1)
        return;
      throw (0, argErrors_1.invalidArgValue)(name, received, NO_NULL_BYTES);
    };
    function nullCheck(path3, name = "path") {
      if (path3 instanceof Uint8Array) {
        for (let i = 0; i < path3.length; i++)
          if (!path3[i])
            throw (0, argErrors_1.invalidArgValue)(name, path3, NO_NULL_BYTES);
        return true;
      }
      const str = "" + path3;
      checkNullByte(str, name, str);
      return true;
    }
    var isURL = (value) => !!value && !!value.href && !!value.protocol && value.auth === void 0 && value.path === void 0;
    var getPathFromURL = (url) => {
      if (url.protocol !== "file:")
        throw (0, argErrors_1.invalidUrlScheme)("file");
      if (url.hostname !== "")
        throw (0, argErrors_1.withCode)(new TypeError('File URL host must be "localhost" or empty on ' + process_1.default.platform), "ERR_INVALID_FILE_URL_HOST");
      const pathname = url.pathname;
      for (let n = 0; n < pathname.length; n++) {
        if (pathname[n] === "%") {
          const third = pathname.codePointAt(n + 2) | 32;
          if (pathname[n + 1] === "2" && third === 102)
            throw (0, argErrors_1.withCode)(new TypeError("File URL path must not include encoded / characters"), "ERR_INVALID_FILE_URL_PATH");
        }
      }
      const filepath = decodeURIComponent(pathname);
      return exports.isWin ? filepath.replace(/^\/([a-zA-Z]:)/, "$1") : filepath;
    };
    function pathToFilename(path3, name = "path") {
      const received = path3;
      if (path3 instanceof Uint8Array)
        path3 = (0, buffer_1.bufferFrom)(path3);
      if (typeof path3 !== "string" && !buffer_1.Buffer.isBuffer(path3)) {
        if (!isURL(path3))
          throw (0, argErrors_1.invalidArgType)(name, "of type string or an instance of Buffer or URL", path3);
        path3 = getPathFromURL(path3);
      }
      const pathString = String(path3);
      checkNullByte(pathString, name, received instanceof Uint8Array ? received : pathString);
      return pathString;
    }
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/SystemError.js
var require_SystemError = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/SystemError.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.SystemError = void 0;
    var SystemError = class extends Error {
      constructor(code, prefix, info) {
        const path3 = info.path;
        const dest = info.dest;
        let message = prefix + ": " + info.syscall + " returned " + info.code + " (" + info.message + ")";
        if (path3 !== void 0)
          message += " " + path3;
        if (dest !== void 0)
          message += " => " + dest;
        super(message);
        this.code = code;
        this.info = info;
        this.errno = info.errno;
        this.syscall = info.syscall;
        if (path3 !== void 0)
          this.path = path3;
        if (dest !== void 0)
          this.dest = dest;
      }
      toString() {
        return this.name + " [" + this.code + "]: " + this.message;
      }
    };
    exports.SystemError = SystemError;
    SystemError.prototype.name = "SystemError";
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/errors.js
var require_errors = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/errors.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.createEisdirError = exports.createWatchError = exports.createStatError = exports.createError = void 0;
    var SystemError_1 = require_SystemError();
    var UV = {
      EPERM: [-1, "operation not permitted"],
      ENOENT: [-2, "no such file or directory"],
      EIO: [-5, "i/o error"],
      EBADF: [-9, "bad file descriptor"],
      EAGAIN: [-11, "resource temporarily unavailable"],
      EACCES: [-13, "permission denied"],
      EBUSY: [-16, "resource busy or locked"],
      EEXIST: [-17, "file already exists"],
      EXDEV: [-18, "cross-device link not permitted"],
      ENOTDIR: [-20, "not a directory"],
      EISDIR: [-21, "illegal operation on a directory"],
      EINVAL: [-22, "invalid argument"],
      ENFILE: [-23, "file table overflow"],
      EMFILE: [-24, "too many open files"],
      ETXTBSY: [-26, "text file is busy"],
      EFBIG: [-27, "file too large"],
      ENOSPC: [-28, "no space left on device"],
      ESPIPE: [-29, "invalid seek"],
      EROFS: [-30, "read-only file system"],
      EMLINK: [-31, "too many links"],
      ERANGE: [-34, "result too large"],
      ENAMETOOLONG: [-36, "name too long"],
      ENOSYS: [-38, "function not implemented"],
      ENOTEMPTY: [-39, "directory not empty"],
      ELOOP: [-40, "too many symbolic links encountered"],
      EPROTO: [-71, "protocol error"],
      EOVERFLOW: [-75, "value too large for defined data type"],
      ENOTSUP: [-95, "operation not supported on socket"]
    };
    var formatMessage = (code, uv, syscall, path3, dest) => {
      let message = code + ": " + (uv ? uv[1] : "unknown error") + ", " + syscall;
      if (path3)
        message += " '" + path3 + "'";
      if (dest)
        message += " -> '" + dest + "'";
      return message;
    };
    var createError = (code, syscall = "", path3 = "", dest = "", Constructor = Error) => {
      const uv = UV[code];
      const error = new Constructor(formatMessage(code, uv, syscall, path3, dest));
      if (uv)
        error.errno = uv[0];
      error.code = code;
      error.syscall = syscall;
      if (path3)
        error.path = path3;
      if (dest)
        error.dest = dest;
      return error;
    };
    exports.createError = createError;
    var createStatError = (code, syscall = "", path3 = "", dest = "") => {
      const uv = UV[code];
      return {
        errno: uv ? uv[0] : void 0,
        code,
        syscall,
        path: path3,
        dest,
        message: formatMessage(code, uv, syscall, path3, dest),
        toError: () => (0, exports.createError)(code, syscall, path3, dest)
      };
    };
    exports.createStatError = createStatError;
    var createWatchError = (code, filename) => {
      const uv = UV[code];
      const error = new Error(formatMessage(code, uv, "watch", filename, ""));
      if (uv)
        error.errno = uv[0];
      error.syscall = "watch";
      error.code = code;
      error.path = filename;
      error.filename = filename;
      return error;
    };
    exports.createWatchError = createWatchError;
    var createEisdirError = (syscall, path3) => new SystemError_1.SystemError("ERR_FS_EISDIR", "Path is a directory", {
      code: "EISDIR",
      message: "is a directory",
      path: path3,
      syscall,
      errno: -UV.EISDIR[0]
    });
    exports.createEisdirError = createEisdirError;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/watch/FsEvent.js
var require_FsEvent = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/watch/FsEvent.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.FsEvent = void 0;
    var FsEvent = class {
      constructor(type, steps, node, link, oldSteps = void 0) {
        this.type = type;
        this.steps = steps;
        this.node = node;
        this.link = link;
        this.oldSteps = oldSteps;
      }
    };
    exports.FsEvent = FsEvent;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/Superblock.js
var require_Superblock = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/Superblock.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.Superblock = void 0;
    var path_1 = require_path();
    var Node_1 = require_Node();
    var Link_1 = require_Link();
    var File_1 = require_File();
    var buffer_1 = require_buffer3();
    var process_1 = require_process();
    var fs_node_utils_1 = require_lib2();
    var fs_node_utils_2 = require_lib2();
    var util_1 = require_util();
    var errors_1 = require_errors();
    var argErrors_1 = require_argErrors();
    var json_1 = require_json();
    var result_1 = require_result();
    var fanout_1 = require_fanout();
    var FsEvent_1 = require_FsEvent();
    var { O_RDONLY, O_WRONLY, O_RDWR, O_CREAT, O_EXCL, O_TRUNC, O_DIRECTORY, O_NOFOLLOW } = fs_node_utils_1.constants;
    var MAX_SYMLINK_HOPS = 40;
    var endsWithSep = (path3, win32) => {
      let i = path3.length - 1;
      if (i < 1)
        return false;
      let code = path3.charCodeAt(i);
      if (code === 46)
        code = path3.charCodeAt(--i);
      return code === 47 || win32 && code === 92;
    };
    var Superblock = class _Superblock {
      static fromJSON(json, cwd, opts) {
        const vol = new _Superblock(opts);
        vol.fromJSON(json, cwd);
        return vol;
      }
      static fromNestedJSON(json, cwd, opts) {
        const vol = new _Superblock(opts);
        vol.fromNestedJSON(json, cwd);
        return vol;
      }
      constructor(opts = {}) {
        this.ino = 0;
        this.inodes = {};
        this.releasedInos = [];
        this.fds = {};
        this.releasedFds = [];
        this.maxFiles = 1e4;
        this.openFiles = 0;
        this.changes = new fanout_1.FanOut();
        this.open = (filename, flagsNum, modeNum, resolveSymlinks = true) => {
          const file = this.openFile(filename, flagsNum, modeNum, resolveSymlinks);
          if (!file)
            throw (0, errors_1.createError)("ENOENT", "open", filename);
          return file.fd;
        };
        this.writeFile = (id, buf, flagsNum, modeNum) => {
          const isUserFd = typeof id === "number";
          let fd;
          if (isUserFd)
            fd = id;
          else
            fd = this.open((0, util_1.pathToFilename)(id), flagsNum, modeNum);
          let offset = 0;
          let length = buf.length;
          try {
            while (length > 0) {
              const written = this.write(fd, buf, offset, length, null);
              offset += written;
              length -= written;
            }
          } finally {
            if (!isUserFd)
              this.close(fd);
          }
        };
        this.read = (fd, buffer, offset, length, position) => {
          if (offset < 0)
            throw (0, argErrors_1.outOfRange)("offset", ">= 0 && <= 9007199254740991", offset);
          if (length === 0)
            return 0;
          if (length < 0)
            throw (0, argErrors_1.outOfRange)("length", ">= 0", length);
          if (offset + length > buffer.byteLength) {
            throw (0, argErrors_1.outOfRange)("length", "<= " + (buffer.byteLength - offset), length);
          }
          const file = this.getFileByFdOrThrow(fd, "read");
          if (file.node.isSymlink()) {
            throw (0, errors_1.createError)("EPERM", "read", file.link.getPath());
          }
          return file.read(buffer, Number(offset), Number(length), position === -1 || typeof position !== "number" ? void 0 : position);
        };
        this.readv = (fd, buffers, position) => {
          const file = this.getFileByFdOrThrow(fd, "read");
          let p = position ?? void 0;
          if (p === -1)
            p = void 0;
          let bytesRead = 0;
          for (const buffer of buffers) {
            const bytes = file.read(buffer, 0, buffer.byteLength, p);
            if (p !== void 0)
              p += bytes;
            bytesRead += bytes;
            if (bytes < buffer.byteLength)
              break;
          }
          return bytesRead;
        };
        this.link = (filename1, filename2) => {
          let link1;
          try {
            link1 = this.getLinkOrThrow(filename1, "link");
          } catch (err) {
            if (err.code)
              err = (0, errors_1.createError)(err.code, "link", filename1, filename2);
            throw err;
          }
          const dirname2 = (0, path_1.dirname)(filename2);
          let dir2;
          try {
            dir2 = this.getLinkOrThrow(dirname2, "link");
          } catch (err) {
            if (err.code)
              err = (0, errors_1.createError)(err.code, "link", filename1, filename2);
            throw err;
          }
          const name = (0, path_1.basename)(filename2);
          if (dir2.getChild(name))
            throw (0, errors_1.createError)("EEXIST", "link", filename1, filename2);
          const node = link1.getNode();
          node.nlink++;
          const newLink = dir2.createChild(name, node);
          this.emit(new FsEvent_1.FsEvent(0, newLink.steps, node, newLink));
        };
        this.unlink = (filename) => {
          const link = this.getLinkOrThrow(filename, "unlink");
          if (link.getNode().isDirectory())
            throw (0, errors_1.createError)("EPERM", "unlink", filename);
          this._emitDeleteRecursive(link);
          this.deleteLink(link);
          const node = link.getNode();
          node.nlink--;
          if (node.nlink <= 0) {
            this.deleteNode(node);
          }
        };
        this.symlink = (targetFilename, pathFilename) => {
          if (!targetFilename)
            throw (0, errors_1.createError)("ENOENT", "symlink", targetFilename, pathFilename);
          const pathSteps = this.filenameToSteps(pathFilename);
          let dirLink;
          try {
            dirLink = this.getLinkParentAsDirOrThrow(pathSteps);
          } catch (err) {
            if (err.code)
              err = (0, errors_1.createError)(err.code, "symlink", targetFilename, pathFilename);
            throw err;
          }
          const name = pathSteps[pathSteps.length - 1];
          if (dirLink.getChild(name))
            throw (0, errors_1.createError)("EEXIST", "symlink", targetFilename, pathFilename);
          const node = dirLink.getNode();
          if (!node.canExecute() || !node.canWrite())
            throw (0, errors_1.createError)("EACCES", "symlink", targetFilename, pathFilename);
          const symlink = dirLink.createChild(name);
          symlink.getNode().makeSymlink(targetFilename);
          this.emit(new FsEvent_1.FsEvent(0, symlink.steps, symlink.getNode(), symlink));
          return symlink;
        };
        this.rename = (oldPathFilename, newPathFilename) => {
          let link;
          try {
            link = this.getResolvedLinkOrThrow(oldPathFilename);
          } catch (err) {
            if (err.code)
              err = (0, errors_1.createError)(err.code, "rename", oldPathFilename, newPathFilename);
            throw err;
          }
          let newPathDirLink;
          try {
            newPathDirLink = this.getLinkParentAsDirOrThrow(newPathFilename);
          } catch (err) {
            if (err.code)
              err = (0, errors_1.createError)(err.code, "rename", oldPathFilename, newPathFilename);
            throw err;
          }
          const oldLinkParent = link.parent;
          if (!oldLinkParent)
            throw (0, errors_1.createError)("EINVAL", "rename", oldPathFilename, newPathFilename);
          const oldParentNode = oldLinkParent.getNode();
          const newPathDirNode = newPathDirLink.getNode();
          if (!oldParentNode.canExecute() || !oldParentNode.canWrite() || !newPathDirNode.canExecute() || !newPathDirNode.canWrite()) {
            throw (0, errors_1.createError)("EACCES", "rename", oldPathFilename, newPathFilename);
          }
          oldLinkParent.deleteChild(link);
          const name = (0, path_1.basename)(newPathFilename);
          const oldSteps = link.steps;
          link.name = name;
          link.steps = [...newPathDirLink.steps, name];
          newPathDirLink.setChild(link.getName(), link);
          this.emit(new FsEvent_1.FsEvent(4, link.steps, link.getNode(), link, oldSteps));
        };
        this.mkdir = (filename, modeNum) => {
          const steps = this.filenameToSteps(filename);
          if (!steps.length)
            throw (0, errors_1.createError)("EEXIST", "mkdir", filename);
          const dir = this.getLinkParentAsDirOrThrow(filename, "mkdir");
          const name = steps[steps.length - 1];
          if (dir.getChild(name))
            throw (0, errors_1.createError)("EEXIST", "mkdir", filename);
          const node = dir.getNode();
          if (!node.canWrite() || !node.canExecute())
            throw (0, errors_1.createError)("EACCES", "mkdir", filename);
          const child = dir.createChild(name, this.createNode(fs_node_utils_1.constants.S_IFDIR | modeNum));
          this.emit(new FsEvent_1.FsEvent(0, child.steps, child.getNode(), child));
        };
        this.mkdirp = (filename, modeNum) => {
          let created = false;
          const steps = this.filenameToSteps(filename);
          let curr = null;
          let i = steps.length;
          for (i = steps.length; i >= 0; i--) {
            curr = this.getResolvedLink(steps.slice(0, i));
            if (curr)
              break;
          }
          if (!curr) {
            curr = this.root;
            i = 0;
          }
          curr = this.getResolvedLinkOrThrow(fs_node_utils_2.pathSep + steps.slice(0, i).join(fs_node_utils_2.pathSep), "mkdir");
          for (i; i < steps.length; i++) {
            const node = curr.getNode();
            if (node.isDirectory()) {
              if (!node.canExecute() || !node.canWrite())
                throw (0, errors_1.createError)("EACCES", "mkdir", filename);
            } else {
              throw (0, errors_1.createError)("ENOTDIR", "mkdir", filename);
            }
            created = true;
            curr = curr.createChild(steps[i], this.createNode(fs_node_utils_1.constants.S_IFDIR | modeNum));
            this.emit(new FsEvent_1.FsEvent(0, curr.steps, curr.getNode(), curr));
          }
          return created ? filename : void 0;
        };
        this.rmdir = (filename, recursive = false) => {
          const link = this.getLinkAsDirOrThrow(filename, "rmdir");
          if (link.length && !recursive)
            throw (0, errors_1.createError)("ENOTEMPTY", "rmdir", filename);
          this._emitDeleteRecursive(link);
          this.deleteLink(link);
        };
        this.rm = (filename, force = false, recursive = false) => {
          let link;
          try {
            link = this.getResolvedLinkOrThrow(filename, "lstat");
          } catch (err) {
            if (err.code === "ENOENT" && force)
              return;
            else
              throw err;
          }
          if (link.getNode().isDirectory() && !recursive)
            throw (0, errors_1.createEisdirError)("rm", filename);
          if (!link.parent?.getNode().canWrite())
            throw (0, errors_1.createError)("EACCES", "rm", filename);
          this._emitDeleteRecursive(link);
          this.deleteLink(link);
        };
        this.close = (fd) => {
          (0, util_1.validateFd)(fd);
          const file = this.getFileByFdOrThrow(fd, "close");
          this.closeFile(file);
        };
        this.ftruncate = (fd, len) => {
          const file = this.getFileByFdOrThrow(fd, "ftruncate");
          file.truncate(len);
          this.emit(new FsEvent_1.FsEvent(2, file.link.steps, file.node, file.link));
        };
        this.fchmod = (fd, modeNum) => {
          const file = this.getFileByFdOrThrow(fd, "fchmod");
          file.chmod(modeNum);
          this.emit(new FsEvent_1.FsEvent(3, file.link.steps, file.node, file.link));
        };
        this.chmod = (filename, modeNum) => {
          const link = this.getResolvedLinkOrThrow(filename, "chmod");
          link.getNode().chmod(modeNum);
          this.emit(new FsEvent_1.FsEvent(3, link.steps, link.getNode(), link));
        };
        this.lchmod = (filename, modeNum) => {
          const link = this.getLinkOrThrow(filename, "lchmod");
          link.getNode().chmod(modeNum);
          this.emit(new FsEvent_1.FsEvent(3, link.steps, link.getNode(), link));
        };
        this.fchown = (fd, uid, gid) => {
          const file = this.getFileByFdOrThrow(fd, "fchown");
          file.chown(uid, gid);
          this.emit(new FsEvent_1.FsEvent(3, file.link.steps, file.node, file.link));
        };
        this.chown = (filename, uid, gid) => {
          const link = this.getResolvedLinkOrThrow(filename, "chown");
          link.getNode().chown(uid, gid);
          this.emit(new FsEvent_1.FsEvent(3, link.steps, link.getNode(), link));
        };
        this.lchown = (filename, uid, gid) => {
          const link = this.getLinkOrThrow(filename, "lchown");
          link.getNode().chown(uid, gid);
          this.emit(new FsEvent_1.FsEvent(3, link.steps, link.getNode(), link));
        };
        this.futimes = (fd, atime, mtime) => {
          const file = this.getFileByFdOrThrow(fd, "futime");
          const node = file.node;
          node.atime = new Date(atime * 1e3);
          node.mtime = new Date(mtime * 1e3);
          this.emit(new FsEvent_1.FsEvent(3, file.link.steps, file.node, file.link));
        };
        this.utimes = (filename, atime, mtime, followSymlinks = true) => {
          const link = followSymlinks ? this.getResolvedLinkOrThrow(filename, "utime") : this.getLinkOrThrow(filename, "lutime");
          const node = link.getNode();
          node.atime = new Date(atime * 1e3);
          node.mtime = new Date(mtime * 1e3);
          this.emit(new FsEvent_1.FsEvent(3, link.steps, node, link));
        };
        this.process = opts.process ?? process_1.default;
        const root = this.createLink();
        root.setNode(this.createNode(fs_node_utils_1.constants.S_IFDIR | 511));
        root.setChild(".", root);
        root.getNode().nlink++;
        root.setChild("..", root);
        root.getNode().nlink++;
        this.root = root;
      }
      filenameToSteps(filename) {
        return (0, util_1.filenameToSteps)(filename, this.process.cwd());
      }
      emit(change) {
        this.changes.emit(change);
      }
      createLink(parent, name, isDirectory = false, mode) {
        if (!parent) {
          return new Link_1.Link(this, void 0, "");
        }
        if (!name) {
          throw new Error("createLink: name cannot be empty");
        }
        const finalPerm = mode ?? (isDirectory ? 511 : 438);
        const hasFileType = mode && mode & fs_node_utils_1.constants.S_IFMT;
        const modeType2 = hasFileType ? mode & fs_node_utils_1.constants.S_IFMT : isDirectory ? fs_node_utils_1.constants.S_IFDIR : fs_node_utils_1.constants.S_IFREG;
        const finalMode = finalPerm & ~fs_node_utils_1.constants.S_IFMT | modeType2;
        return parent.createChild(name, this.createNode(finalMode));
      }
      deleteLink(link) {
        const parent = link.parent;
        if (parent) {
          parent.deleteChild(link);
          return true;
        }
        return false;
      }
      _emitDeleteRecursive(link) {
        if (link.getNode().isDirectory()) {
          for (const [name, child] of link.children.entries()) {
            if (child && name !== "." && name !== "..") {
              this._emitDeleteRecursive(child);
            }
          }
        }
        this.emit(new FsEvent_1.FsEvent(1, link.steps, link.getNode(), link));
      }
      newInoNumber() {
        const releasedFd = this.releasedInos.pop();
        if (releasedFd)
          return releasedFd;
        else {
          this.ino = (this.ino + 1) % 4294967295;
          return this.ino;
        }
      }
      newFdNumber() {
        const releasedFd = this.releasedFds.pop();
        return typeof releasedFd === "number" ? releasedFd : _Superblock.fd--;
      }
      createNode(mode) {
        const uid = this.process.getuid?.() ?? 0;
        const gid = this.process.getgid?.() ?? 0;
        const node = new Node_1.Node(this.newInoNumber(), mode, uid, gid);
        this.inodes[node.ino] = node;
        return node;
      }
      deleteNode(node) {
        node.del();
        delete this.inodes[node.ino];
        this.releasedInos.push(node.ino);
      }
      walk(stepsOrFilenameOrLink, resolveSymlinks = false, checkExistence = false, checkAccess = false, funcName, budget) {
        let steps;
        let filename;
        if (stepsOrFilenameOrLink instanceof Link_1.Link) {
          steps = stepsOrFilenameOrLink.steps;
          filename = fs_node_utils_2.pathSep + steps.join(fs_node_utils_2.pathSep);
        } else if (typeof stepsOrFilenameOrLink === "string") {
          steps = this.filenameToSteps(stepsOrFilenameOrLink);
          filename = stepsOrFilenameOrLink;
        } else {
          steps = stepsOrFilenameOrLink;
          filename = fs_node_utils_2.pathSep + steps.join(fs_node_utils_2.pathSep);
        }
        let curr = this.root;
        let i = 0;
        let hops = budget ? budget.hops : 0;
        const uid = this.process.getuid?.() ?? 0;
        const gid = this.process.getgid?.() ?? 0;
        while (i < steps.length) {
          let node = curr.getNode();
          if (node.isDirectory()) {
            if (checkAccess && !node.canExecute(uid, gid)) {
              return (0, result_1.Err)((0, errors_1.createStatError)("EACCES", funcName, filename));
            }
          } else {
            if (i < steps.length - 1) {
              return (0, result_1.Err)((0, errors_1.createStatError)("ENOTDIR", funcName, filename));
            }
          }
          curr = curr.getChild(steps[i]) ?? null;
          if (!curr)
            if (checkExistence) {
              return (0, result_1.Err)((0, errors_1.createStatError)("ENOENT", funcName, filename));
            } else {
              return (0, result_1.Ok)(null);
            }
          node = curr?.getNode();
          if (node.isSymlink() && (resolveSymlinks || i < steps.length - 1)) {
            if (++hops > MAX_SYMLINK_HOPS)
              return (0, result_1.Err)((0, errors_1.createStatError)("ELOOP", funcName, filename));
            if (budget)
              budget.hops = hops;
            const resolvedPath = (0, path_1.isAbsolute)(node.symlink) ? node.symlink : (0, fs_node_utils_2.pathJoin)((0, path_1.dirname)(curr.getPath()), node.symlink);
            steps = this.filenameToSteps(resolvedPath).concat(steps.slice(i + 1));
            curr = this.root;
            i = 0;
            continue;
          }
          if (checkExistence && !node.isDirectory() && i < steps.length - 1) {
            const errorCode = this.process.platform === "win32" ? "ENOENT" : "ENOTDIR";
            return (0, result_1.Err)((0, errors_1.createStatError)(errorCode, funcName, filename));
          }
          i++;
        }
        return (0, result_1.Ok)(curr);
      }
      // Returns a `Link` (hard link) referenced by path "split" into steps.
      getLink(steps) {
        const result = this.walk(steps, false, false, false);
        if (result.ok) {
          return result.value;
        }
        throw result.err.toError();
      }
      // Just link `getLink`, but throws a correct user error, if link to found.
      getLinkOrThrow(filename, funcName) {
        const result = this.walk(filename, false, true, true, funcName);
        if (result.ok) {
          return result.value;
        }
        throw result.err.toError();
      }
      // Just like `getLink`, but also dereference/resolves symbolic links.
      getResolvedLink(filenameOrSteps) {
        const result = this.walk(filenameOrSteps, true, false, false);
        if (result.ok) {
          return result.value;
        }
        throw result.err.toError();
      }
      /**
       * Just like `getLinkOrThrow`, but also dereference/resolves symbolic links.
       */
      getResolvedLinkOrThrow(filename, funcName) {
        const result = this.walk(filename, true, true, true, funcName);
        if (result.ok) {
          return result.value;
        }
        throw result.err.toError();
      }
      getResolvedLinkResult(filename, funcName) {
        const result = this.walk(filename, true, true, true, funcName);
        if (result.ok) {
          return (0, result_1.Ok)(result.value);
        }
        return result;
      }
      resolveSymlinks(link) {
        return this.getResolvedLink(link.steps.slice(1));
      }
      /**
       * Just like `getLinkOrThrow`, but also verifies that the link is a directory.
       */
      getLinkAsDirOrThrow(filename, funcName) {
        const link = this.getLinkOrThrow(filename, funcName);
        if (!link.getNode().isDirectory())
          throw (0, errors_1.createError)("ENOTDIR", funcName, filename);
        return link;
      }
      // Get the immediate parent directory of the link.
      getLinkParent(steps) {
        return this.getLink(steps.slice(0, -1));
      }
      // TODO: does not follow a final symlink, so mkdir/symlink/rename('/dirlink/x') give ENOTDIR and link() attaches to the symlink.
      getLinkParentAsDirOrThrow(filenameOrSteps, funcName) {
        const steps = (filenameOrSteps instanceof Array ? filenameOrSteps : this.filenameToSteps(filenameOrSteps)).slice(0, -1);
        const filename = fs_node_utils_2.pathSep + steps.join(fs_node_utils_2.pathSep);
        const link = this.getLinkOrThrow(filename, funcName);
        if (!link.getNode().isDirectory())
          throw (0, errors_1.createError)("ENOTDIR", funcName, filename);
        return link;
      }
      getFileByFd(fd) {
        return this.fds[String(fd)];
      }
      getFileByFdOrThrow(fd, funcName) {
        (0, util_1.validateFd)(fd);
        const file = this.getFileByFd(fd);
        if (!file)
          throw (0, errors_1.createError)("EBADF", funcName);
        return file;
      }
      _toJSON(link = this.root, json = {}, path3, asBuffer) {
        let isEmpty = true;
        let children = link.children;
        if (link.getNode().isFile()) {
          children = /* @__PURE__ */ new Map([[link.getName(), link.parent.getChild(link.getName())]]);
          link = link.parent;
        }
        for (const name of children.keys()) {
          if (name === "." || name === "..") {
            continue;
          }
          isEmpty = false;
          const child = link.getChild(name);
          if (!child) {
            throw new Error("_toJSON: unexpected undefined");
          }
          const node = child.getNode();
          if (node.isFile()) {
            let filename = child.getPath();
            if (path3)
              filename = (0, fs_node_utils_2.pathRelative)(path3, filename);
            json[filename] = asBuffer ? node.getBuffer() : node.getString();
          } else if (node.isDirectory()) {
            this._toJSON(child, json, path3, asBuffer);
          }
        }
        let dirPath = link.getPath();
        if (path3)
          dirPath = (0, fs_node_utils_2.pathRelative)(path3, dirPath);
        if (dirPath && isEmpty) {
          json[dirPath] = null;
        }
        return json;
      }
      toJSON(paths, json = {}, isRelative = false, asBuffer = false) {
        const links = [];
        if (paths) {
          if (!Array.isArray(paths))
            paths = [paths];
          for (const path3 of paths) {
            const filename = (0, util_1.pathToFilename)(path3);
            const link = this.getResolvedLink(filename);
            if (!link)
              continue;
            links.push(link);
          }
        } else {
          links.push(this.root);
        }
        if (!links.length)
          return json;
        for (const link of links)
          this._toJSON(link, json, isRelative ? link.getPath() : "", asBuffer);
        return json;
      }
      fromJSON(json, cwd = this.process.cwd()) {
        for (let filename in json) {
          const data = json[filename];
          filename = (0, util_1.resolve)(filename, cwd);
          if (typeof data === "string" || data instanceof buffer_1.Buffer) {
            const dir = (0, path_1.dirname)(filename);
            this.mkdirp(
              dir,
              511
              /* MODE.DIR */
            );
            const buffer = (0, util_1.dataToBuffer)(data);
            this.writeFile(
              filename,
              buffer,
              fs_node_utils_2.FLAGS.w,
              438
              /* MODE.DEFAULT */
            );
          } else {
            this.mkdirp(
              filename,
              511
              /* MODE.DIR */
            );
          }
        }
      }
      fromNestedJSON(json, cwd) {
        this.fromJSON((0, json_1.flattenJSON)(json), cwd);
      }
      reset() {
        this.ino = 0;
        this.inodes = {};
        this.releasedInos = [];
        this.fds = {};
        this.releasedFds = [];
        this.openFiles = 0;
        this.root = this.createLink();
        this.root.setNode(this.createNode(fs_node_utils_1.constants.S_IFDIR | 511));
      }
      // Legacy interface
      mountSync(mountpoint, json) {
        this.fromJSON(json, mountpoint);
      }
      openLink(link, flagsNum, resolveSymlinks = true, filename = link.getPath()) {
        if (this.openFiles >= this.maxFiles) {
          throw (0, errors_1.createError)("EMFILE", "open", filename);
        }
        let realLink = link;
        if (resolveSymlinks)
          realLink = this.getResolvedLinkOrThrow(link.getPath(), "open");
        const node = realLink.getNode();
        if (node.isDirectory()) {
          if ((flagsNum & (O_RDONLY | O_RDWR | O_WRONLY)) !== O_RDONLY)
            throw (0, errors_1.createError)("EISDIR", "open", filename);
        } else {
          if (flagsNum & O_DIRECTORY)
            throw (0, errors_1.createError)("ENOTDIR", "open", filename);
        }
        if (node.isSymlink() && flagsNum & O_NOFOLLOW)
          throw (0, errors_1.createError)("ELOOP", "open", filename);
        if ((flagsNum & (O_RDONLY | O_RDWR | O_WRONLY)) !== O_WRONLY) {
          if (!node.canRead()) {
            throw (0, errors_1.createError)("EACCES", "open", filename);
          }
        }
        if (flagsNum & (O_WRONLY | O_RDWR)) {
          if (!node.canWrite()) {
            throw (0, errors_1.createError)("EACCES", "open", filename);
          }
        }
        const file = new File_1.File(link, node, flagsNum, this.newFdNumber());
        this.fds[file.fd] = file;
        this.openFiles++;
        if (flagsNum & O_TRUNC) {
          const hadContent = file.node.getSize() > 0;
          file.truncate();
          if (hadContent)
            this.emit(new FsEvent_1.FsEvent(2, file.link.steps, file.node, file.link));
        }
        return file;
      }
      // O_CREAT with a trailing separator: Linux looks the parent up first and only then fails with EISDIR.
      throwCreatDir(path3, filename, budget) {
        const dir = this.walk((0, path_1.dirname)(path3), true, true, true, "open", budget);
        if (!dir.ok)
          throw (0, errors_1.createError)(dir.err.code, "open", filename);
        const node = dir.value.getNode();
        if (!node.isDirectory())
          throw (0, errors_1.createError)("ENOTDIR", "open", filename);
        if (!node.canExecute())
          throw (0, errors_1.createError)("EACCES", "open", filename);
        throw (0, errors_1.createError)("EISDIR", "open", filename);
      }
      openFile(filename, flagsNum, modeNum, resolveSymlinks = true) {
        if (this.openFiles >= this.maxFiles)
          throw (0, errors_1.createError)("EMFILE", "open", filename);
        if ((flagsNum & (O_CREAT | O_DIRECTORY)) === (O_CREAT | O_DIRECTORY))
          throw (0, errors_1.createError)("EINVAL", "open", filename);
        const win32 = this.process.platform === "win32";
        const budget = { hops: 0 };
        let trailingSlash = endsWithSep(filename, win32);
        if (trailingSlash && flagsNum & O_CREAT)
          this.throwCreatDir(filename, filename, budget);
        const excl = (flagsNum & (O_CREAT | O_EXCL)) === (O_CREAT | O_EXCL);
        const follow = trailingSlash || resolveSymlinks && !(flagsNum & O_NOFOLLOW) && !excl;
        let path3 = filename;
        let link = null;
        for (; ; ) {
          const hops = budget.hops;
          const result = this.walk(path3, false, true, true, "open", budget);
          if (!result.ok) {
            const code = result.err.code;
            if (code !== "ENOENT" || !(flagsNum & O_CREAT))
              throw (0, errors_1.createError)(code, "open", filename);
            budget.hops = hops;
            link = null;
            break;
          }
          link = result.value;
          const node = link.getNode();
          if (!follow || !node.isSymlink())
            break;
          if (++budget.hops > MAX_SYMLINK_HOPS)
            throw (0, errors_1.createError)("ELOOP", "open", filename);
          path3 = (0, path_1.isAbsolute)(node.symlink) ? node.symlink : (0, fs_node_utils_2.pathJoin)((0, path_1.dirname)(link.getPath()), node.symlink);
          if (endsWithSep(path3, win32)) {
            if (flagsNum & O_CREAT)
              this.throwCreatDir(path3, filename, budget);
            trailingSlash = true;
          }
        }
        if (link) {
          const node = link.getNode();
          if (excl)
            throw (0, errors_1.createError)("EEXIST", "open", filename);
          if (trailingSlash && !node.isDirectory())
            throw (0, errors_1.createError)("ENOTDIR", "open", filename);
          if (flagsNum & O_CREAT && node.isDirectory())
            throw (0, errors_1.createError)("EISDIR", "open", filename);
          return this.openLink(link, flagsNum, false, filename);
        }
        const dir = this.walk((0, path_1.dirname)(path3), true, true, true, "open", budget);
        if (!dir.ok)
          throw (0, errors_1.createError)(dir.err.code, "open", filename);
        const dirLink = dir.value;
        const dirNode = dirLink.getNode();
        if (!dirNode.isDirectory())
          throw (0, errors_1.createError)("ENOTDIR", "open", filename);
        if (!dirNode.canExecute() || !dirNode.canWrite())
          throw (0, errors_1.createError)("EACCES", "open", filename);
        modeNum ?? (modeNum = 438);
        const steps = (0, util_1.filenameToSteps)(path3);
        link = this.createLink(dirLink, steps[steps.length - 1], false, modeNum);
        this.emit(new FsEvent_1.FsEvent(0, link.steps, link.getNode(), link));
        return this.openLink(link, flagsNum, false, filename);
      }
      closeFile(file) {
        if (!this.fds[file.fd])
          return;
        this.openFiles--;
        delete this.fds[file.fd];
        this.releasedFds.push(file.fd);
      }
      write(fd, buf, offset, length, position) {
        const file = this.getFileByFdOrThrow(fd, "write");
        if (file.node.isSymlink()) {
          throw (0, errors_1.createError)("EBADF", "write", file.link.getPath());
        }
        const bytes = file.write(buf, offset, length, position === -1 || typeof position !== "number" ? void 0 : position);
        if (bytes > 0)
          this.emit(new FsEvent_1.FsEvent(2, file.link.steps, file.node, file.link));
        return bytes;
      }
    };
    exports.Superblock = Superblock;
    Superblock.fd = 2147483647;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/watch/CoreWatcher.js
var require_CoreWatcher = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/watch/CoreWatcher.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.CoreWatcher = exports.CoreWatchEvent = void 0;
    var fanout_1 = require_fanout();
    var CoreWatchEvent = class {
      constructor(type, steps, node, link, oldSteps = void 0) {
        this.type = type;
        this.steps = steps;
        this.node = node;
        this.link = link;
        this.oldSteps = oldSteps;
      }
    };
    exports.CoreWatchEvent = CoreWatchEvent;
    var CoreWatcher = class {
      /** @throws ENOENT-style error when the watch target does not exist. */
      constructor(core, path3, opts = {}) {
        this.changes = new fanout_1.FanOut();
        this.link = opts.follow ?? true ? core.getResolvedLinkOrThrow(path3, "watch") : core.getLinkOrThrow(path3, "watch");
        this.node = this.link.getNode();
        this.recursive = !!opts.recursive;
        this.unsub = core.changes.listen((event) => this.onEvent(event));
      }
      get closed() {
        return !this.unsub;
      }
      onEvent(event) {
        const rootLength = this.link.steps.length;
        const isSelf = event.link === this.link || event.node === this.node && (event.type === 2 || event.type === 3);
        if (isSelf) {
          this.changes.emit(new CoreWatchEvent(event.type, [], event.node, this.link));
          if (event.type === 1)
            this.close();
          return;
        }
        if (event.type === 4) {
          const from = event.oldSteps && this.inScope(event.oldSteps) ? event.oldSteps.slice(rootLength) : void 0;
          const to = this.inScope(event.steps) ? event.steps.slice(rootLength) : void 0;
          if (from && to)
            this.changes.emit(new CoreWatchEvent(4, to, event.node, event.link, from));
          else if (from)
            this.changes.emit(new CoreWatchEvent(1, from, event.node, event.link));
          else if (to)
            this.changes.emit(new CoreWatchEvent(0, to, event.node, event.link));
          return;
        }
        if (this.inScope(event.steps))
          this.changes.emit(new CoreWatchEvent(event.type, event.steps.slice(rootLength), event.node, event.link));
      }
      inScope(steps) {
        const root = this.link.steps;
        if (steps.length <= root.length)
          return false;
        if (!this.recursive && steps.length !== root.length + 1)
          return false;
        for (let i = 0; i < root.length; i++)
          if (steps[i] !== root[i])
            return false;
        return true;
      }
      /** Stop watching and unsubscribe from the volume change stream. */
      close() {
        this.unsub?.();
        this.unsub = void 0;
      }
    };
    exports.CoreWatcher = CoreWatcher;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/index.js
var require_lib3 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-core/lib/index.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.SystemError = exports.createWatchError = exports.createEisdirError = exports.createStatError = exports.createError = exports.resolve = exports.pathToFilename = exports.nullCheck = exports.validateFd = exports.isWin = exports.isFd = exports.filenameToSteps = exports.dataToBuffer = exports.Superblock = exports.File = exports.Link = exports.Node = void 0;
    var tslib_1 = (init_tslib_es6(), __toCommonJS(tslib_es6_exports));
    tslib_1.__exportStar(require_types(), exports);
    tslib_1.__exportStar(require_json(), exports);
    tslib_1.__exportStar(require_constants2(), exports);
    tslib_1.__exportStar(require_result(), exports);
    var Node_1 = require_Node();
    Object.defineProperty(exports, "Node", { enumerable: true, get: function() {
      return Node_1.Node;
    } });
    var Link_1 = require_Link();
    Object.defineProperty(exports, "Link", { enumerable: true, get: function() {
      return Link_1.Link;
    } });
    var File_1 = require_File();
    Object.defineProperty(exports, "File", { enumerable: true, get: function() {
      return File_1.File;
    } });
    var Superblock_1 = require_Superblock();
    Object.defineProperty(exports, "Superblock", { enumerable: true, get: function() {
      return Superblock_1.Superblock;
    } });
    tslib_1.__exportStar(require_FsEvent(), exports);
    tslib_1.__exportStar(require_CoreWatcher(), exports);
    var util_1 = require_util();
    Object.defineProperty(exports, "dataToBuffer", { enumerable: true, get: function() {
      return util_1.dataToBuffer;
    } });
    Object.defineProperty(exports, "filenameToSteps", { enumerable: true, get: function() {
      return util_1.filenameToSteps;
    } });
    Object.defineProperty(exports, "isFd", { enumerable: true, get: function() {
      return util_1.isFd;
    } });
    Object.defineProperty(exports, "isWin", { enumerable: true, get: function() {
      return util_1.isWin;
    } });
    Object.defineProperty(exports, "validateFd", { enumerable: true, get: function() {
      return util_1.validateFd;
    } });
    Object.defineProperty(exports, "nullCheck", { enumerable: true, get: function() {
      return util_1.nullCheck;
    } });
    Object.defineProperty(exports, "pathToFilename", { enumerable: true, get: function() {
      return util_1.pathToFilename;
    } });
    Object.defineProperty(exports, "resolve", { enumerable: true, get: function() {
      return util_1.resolve;
    } });
    var errors_1 = require_errors();
    Object.defineProperty(exports, "createError", { enumerable: true, get: function() {
      return errors_1.createError;
    } });
    Object.defineProperty(exports, "createStatError", { enumerable: true, get: function() {
      return errors_1.createStatError;
    } });
    Object.defineProperty(exports, "createEisdirError", { enumerable: true, get: function() {
      return errors_1.createEisdirError;
    } });
    Object.defineProperty(exports, "createWatchError", { enumerable: true, get: function() {
      return errors_1.createWatchError;
    } });
    var SystemError_1 = require_SystemError();
    Object.defineProperty(exports, "SystemError", { enumerable: true, get: function() {
      return SystemError_1.SystemError;
    } });
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/Stats.js
var require_Stats = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/Stats.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.Stats = void 0;
    var fs_node_utils_1 = require_lib2();
    var { S_IFMT: S_IFMT2, S_IFDIR: S_IFDIR2, S_IFREG: S_IFREG2, S_IFBLK, S_IFCHR: S_IFCHR2, S_IFLNK: S_IFLNK2, S_IFIFO, S_IFSOCK } = fs_node_utils_1.constants;
    var Stats = class _Stats {
      static build(node, bigint = false) {
        const stats = new _Stats();
        const { uid, gid, atime, mtime, ctime, btime } = node;
        const getStatNumber = !bigint ? (number) => number : (number) => BigInt(number);
        stats.uid = getStatNumber(uid);
        stats.gid = getStatNumber(gid);
        stats.rdev = getStatNumber(node.rdev);
        stats.blksize = getStatNumber(4096);
        stats.ino = getStatNumber(node.ino);
        stats.size = getStatNumber(node.getSize());
        stats.blocks = getStatNumber(1);
        stats.atime = new Date(atime.getTime());
        stats.mtime = new Date(mtime.getTime());
        stats.ctime = new Date(ctime.getTime());
        stats.birthtime = new Date(btime.getTime());
        stats.atimeMs = getStatNumber(atime.getTime());
        stats.mtimeMs = getStatNumber(mtime.getTime());
        stats.ctimeMs = getStatNumber(ctime.getTime());
        stats.birthtimeMs = getStatNumber(btime.getTime());
        if (bigint) {
          stats.atimeNs = BigInt(atime.getTime()) * BigInt(1e6);
          stats.mtimeNs = BigInt(mtime.getTime()) * BigInt(1e6);
          stats.ctimeNs = BigInt(ctime.getTime()) * BigInt(1e6);
          stats.birthtimeNs = BigInt(btime.getTime()) * BigInt(1e6);
        }
        stats.dev = getStatNumber(0);
        stats.mode = getStatNumber(node.mode);
        stats.nlink = getStatNumber(node.nlink);
        return stats;
      }
      _checkModeProperty(property) {
        return (Number(this.mode) & S_IFMT2) === property;
      }
      isDirectory() {
        return this._checkModeProperty(S_IFDIR2);
      }
      isFile() {
        return this._checkModeProperty(S_IFREG2);
      }
      isBlockDevice() {
        return this._checkModeProperty(S_IFBLK);
      }
      isCharacterDevice() {
        return this._checkModeProperty(S_IFCHR2);
      }
      isSymbolicLink() {
        return this._checkModeProperty(S_IFLNK2);
      }
      isFIFO() {
        return this._checkModeProperty(S_IFIFO);
      }
      isSocket() {
        return this._checkModeProperty(S_IFSOCK);
      }
    };
    exports.Stats = Stats;
    exports.default = Stats;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/Dirent.js
var require_Dirent = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/Dirent.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.Dirent = void 0;
    var fs_node_utils_1 = require_lib2();
    var { S_IFMT: S_IFMT2, S_IFDIR: S_IFDIR2, S_IFREG: S_IFREG2, S_IFBLK, S_IFCHR: S_IFCHR2, S_IFLNK: S_IFLNK2, S_IFIFO, S_IFSOCK } = fs_node_utils_1.constants;
    var Dirent = class _Dirent {
      constructor() {
        this.name = "";
        this.parentPath = "";
        this.mode = 0;
        this.path = "";
      }
      static build(link, encoding, parentPath = link.getParentPath()) {
        const dirent = new _Dirent();
        const { mode } = link.getNode();
        dirent.name = (0, fs_node_utils_1.strToEncoding)(link.getName(), encoding);
        dirent.mode = mode;
        dirent.parentPath = parentPath;
        dirent.path = parentPath;
        return dirent;
      }
      _checkModeProperty(property) {
        return (this.mode & S_IFMT2) === property;
      }
      isDirectory() {
        return this._checkModeProperty(S_IFDIR2);
      }
      isFile() {
        return this._checkModeProperty(S_IFREG2);
      }
      isBlockDevice() {
        return this._checkModeProperty(S_IFBLK);
      }
      isCharacterDevice() {
        return this._checkModeProperty(S_IFCHR2);
      }
      isSymbolicLink() {
        return this._checkModeProperty(S_IFLNK2);
      }
      isFIFO() {
        return this._checkModeProperty(S_IFIFO);
      }
      isSocket() {
        return this._checkModeProperty(S_IFSOCK);
      }
    };
    exports.Dirent = Dirent;
    exports.default = Dirent;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/StatFs.js
var require_StatFs = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/StatFs.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.StatFs = void 0;
    var StatFs = class _StatFs {
      static build(superblock, bigint = false) {
        const statfs = new _StatFs();
        const getStatNumber = !bigint ? (number) => number : (number) => BigInt(number);
        statfs.type = getStatNumber(2240043254);
        statfs.bsize = getStatNumber(4096);
        const totalInodes = Object.keys(superblock.inodes).length;
        const totalBlocks = 1e6;
        const usedBlocks = Math.min(totalInodes * 2, totalBlocks);
        const freeBlocks = totalBlocks - usedBlocks;
        statfs.blocks = getStatNumber(totalBlocks);
        statfs.bfree = getStatNumber(freeBlocks);
        statfs.bavail = getStatNumber(freeBlocks);
        const maxFiles = 1e6;
        statfs.files = getStatNumber(maxFiles);
        statfs.ffree = getStatNumber(maxFiles - totalInodes);
        return statfs;
      }
    };
    exports.StatFs = StatFs;
    exports.default = StatFs;
  }
});

// tools/wasm-alpine-pages/browser/url-shim.mjs
var url_shim_exports = {};
__export(url_shim_exports, {
  URL: () => URL2,
  URLSearchParams: () => URLSearchParams,
  default: () => url_shim_default,
  fileURLToPath: () => fileURLToPath,
  pathToFileURL: () => pathToFileURL
});
function pathToFileURL(filepath) {
  let value = String(filepath).replace(/\\/g, "/");
  if (!value.startsWith("/")) value = "/" + value;
  return new URL2("file://" + value);
}
function fileURLToPath(url) {
  const parsed = new URL2(String(url));
  if (parsed.protocol !== "file:") {
    throw new TypeError("fileURLToPath: not a file URL: " + String(url));
  }
  return decodeURIComponent(parsed.pathname);
}
var URL2, URLSearchParams, url_shim_default;
var init_url_shim = __esm({
  "tools/wasm-alpine-pages/browser/url-shim.mjs"() {
    init_inject_process();
    init_inject_buffer();
    URL2 = globalThis.URL;
    URLSearchParams = globalThis.URLSearchParams;
    url_shim_default = { pathToFileURL, fileURLToPath, URL: URL2, URLSearchParams };
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-builtins/lib/url.js
var require_url = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-builtins/lib/url.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.URL = void 0;
    var node_url_1 = (init_url_shim(), __toCommonJS(url_shim_exports));
    Object.defineProperty(exports, "URL", { enumerable: true, get: function() {
      return node_url_1.URL;
    } });
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/readWriteArgs.js
var require_readWriteArgs = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/readWriteArgs.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.getWriteSyncArgs = exports.getWriteArgs = exports.getVectorCallbackArgs = exports.getVectorArgs = exports.getHandleWriteArgs = exports.getHandleReadArgs = exports.getReadArgs = exports.getReadSyncArgs = void 0;
    var buffer_1 = require_buffer3();
    var fs_core_1 = require_lib3();
    var argErrors_1 = require_argErrors();
    var validators_1 = require_validators();
    var READ_BUFFER_SIZE = 16384;
    var validateOptions = (value, name) => (0, validators_1.validateObject)(
      value,
      name,
      1
      /* ValidateObject.AllowNullable */
    );
    var validatePosition = (position, name, length) => {
      if (typeof position === "number")
        (0, validators_1.validateInteger)(position, name, -1);
      else if (typeof position === "bigint") {
        const max = 2n ** 63n - 1n - BigInt(length);
        if (!(position >= -1n && position <= max))
          throw (0, argErrors_1.outOfRange)(name, ">= -1 && <= " + max, position);
      } else
        throw (0, argErrors_1.invalidArgType)(name, "of type bigint or integer", position);
    };
    var validateBufferArray = (buffers, name = "buffers") => {
      if (!Array.isArray(buffers))
        throw (0, argErrors_1.invalidArgType)(name, "an ArrayBufferView[]", buffers);
      const length = buffers.length;
      for (let i = 0; i < length; i++)
        if (!ArrayBuffer.isView(buffers[i]))
          throw (0, argErrors_1.invalidArgType)(name, "an ArrayBufferView[]", buffers);
    };
    var validateOffsetLengthRead = (offset, length, bufferLength) => {
      if (offset < 0)
        throw (0, argErrors_1.outOfRange)("offset", ">= 0", offset);
      if (length < 0)
        throw (0, argErrors_1.outOfRange)("length", ">= 0", length);
      if (offset + length > bufferLength)
        throw (0, argErrors_1.outOfRange)("length", "<= " + (bufferLength - offset), length);
    };
    var validateOffsetLengthWrite = (offset, length, byteLength) => {
      if (offset > byteLength)
        throw (0, argErrors_1.outOfRange)("offset", "<= " + byteLength, offset);
      if (length > byteLength - offset)
        throw (0, argErrors_1.outOfRange)("length", "<= " + (byteLength - offset), length);
      if (length < 0)
        throw (0, argErrors_1.outOfRange)("length", ">= 0", length);
      (0, validators_1.validateInt32)(length, "length", 0);
    };
    var validateStringAfterArrayBufferView = (buffer, name) => {
      if (typeof buffer !== "string")
        throw (0, argErrors_1.invalidArgType)(name, "of type string or an instance of Buffer, TypedArray, or DataView", buffer);
    };
    var toEncoding = (encoding) => typeof encoding === "string" && buffer_1.Buffer.isEncoding(encoding) ? encoding : "utf8";
    var validateEncoding = (data, encoding) => {
      if (toEncoding(encoding) === "hex" && data.length % 2 !== 0)
        throw (0, argErrors_1.invalidArgValue)("encoding", encoding, "is invalid for data of length " + data.length);
    };
    var viewToBuffer = (view) => buffer_1.Buffer.isBuffer(view) ? view : buffer_1.Buffer.from(view.buffer, view.byteOffset, view.byteLength);
    var seekPosition = (position) => typeof position === "number" && position >= 0 && Number.isSafeInteger(position) ? position : null;
    var readPosition = (position) => {
      if (typeof position === "bigint")
        return position < 0n ? null : Number(position);
      return position < 0 ? null : position;
    };
    var getReadSyncArgs = (argc, buffer, a, b, c) => {
      (0, validators_1.validateBuffer)(buffer);
      const view = buffer;
      let offset = a;
      let length = b;
      let position = c;
      if (argc <= 3 || typeof a === "object") {
        if (a !== void 0)
          validateOptions(a, "options");
        const options = a ?? {};
        offset = options.offset !== void 0 ? options.offset : 0;
        length = options.length !== void 0 ? options.length : view.byteLength - offset;
        position = options.position !== void 0 ? options.position : null;
      }
      if (offset === void 0)
        offset = 0;
      else
        (0, validators_1.validateInteger)(offset, "offset", 0);
      length = length | 0;
      if (position === void 0 || position === null)
        position = -1;
      else
        validatePosition(position, "position", length);
      if (length !== 0) {
        if (view.byteLength === 0)
          throw (0, argErrors_1.invalidArgValue)("buffer", view, "is empty and cannot be written");
        validateOffsetLengthRead(offset, length, view.byteLength);
      }
      return { buffer: view, offset, length, position: readPosition(position) };
    };
    exports.getReadSyncArgs = getReadSyncArgs;
    var getReadArgs = (argc, buffer, a, b, c, d) => {
      let buf = buffer;
      let params = null;
      let offset = a;
      let length = b;
      let position = c;
      let callback = d;
      if (argc <= 4) {
        if (argc === 4) {
          validateOptions(a, "options");
          callback = b;
          params = a;
        } else if (argc === 3) {
          if (!ArrayBuffer.isView(buf)) {
            params = buf;
            const source2 = buf ?? {};
            buf = source2.buffer !== void 0 ? source2.buffer : buffer_1.Buffer.alloc(READ_BUFFER_SIZE);
          }
          callback = a;
        } else {
          callback = buf;
          buf = buffer_1.Buffer.alloc(READ_BUFFER_SIZE);
        }
        if (params !== void 0)
          validateOptions(params, "options");
        const source = params ?? {};
        offset = source.offset !== void 0 ? source.offset : 0;
        length = source.length !== void 0 ? source.length : buf?.byteLength - offset;
        position = source.position !== void 0 ? source.position : null;
      }
      (0, validators_1.validateBuffer)(buf);
      (0, validators_1.validateFunction)(callback, "cb");
      if (offset === void 0 || offset === null)
        offset = 0;
      else
        (0, validators_1.validateInteger)(offset, "offset", 0);
      length = length | 0;
      if (position === void 0 || position === null)
        position = -1;
      else
        validatePosition(position, "position", length);
      if (length !== 0) {
        if (buf.byteLength === 0)
          throw (0, argErrors_1.invalidArgValue)("buffer", buf, "is empty and cannot be written");
        validateOffsetLengthRead(offset, length, buf.byteLength);
      }
      return { buffer: buf, offset, length, position: readPosition(position), callback };
    };
    exports.getReadArgs = getReadArgs;
    var getHandleReadArgs = (bufferOrParams, a, b, c) => {
      let buf = bufferOrParams;
      let offset = a;
      let length = b;
      let position = c;
      if (!ArrayBuffer.isView(buf)) {
        if (bufferOrParams !== void 0)
          validateOptions(bufferOrParams, "options");
        const source = bufferOrParams ?? {};
        buf = source.buffer !== void 0 ? source.buffer : buffer_1.Buffer.alloc(READ_BUFFER_SIZE);
        offset = source.offset !== void 0 ? source.offset : 0;
        length = source.length !== void 0 ? source.length : buf.byteLength - offset;
        position = source.position !== void 0 ? source.position : null;
        (0, validators_1.validateBuffer)(buf);
      }
      if (offset !== null && typeof offset === "object") {
        const options = offset;
        offset = options.offset !== void 0 ? options.offset : 0;
        length = options.length !== void 0 ? options.length : buf.byteLength - offset;
        position = options.position !== void 0 ? options.position : null;
      }
      if (offset === void 0 || offset === null)
        offset = 0;
      else
        (0, validators_1.validateInteger)(offset, "offset", 0);
      if (length === void 0 || length === null)
        length = buf.byteLength - offset;
      if (position === void 0 || position === null)
        position = -1;
      else
        validatePosition(position, "position", length);
      if (length !== 0) {
        if (buf.byteLength === 0)
          throw (0, argErrors_1.invalidArgValue)("buffer", buf, "is empty and cannot be written");
        validateOffsetLengthRead(offset, length, buf.byteLength);
      }
      return { buffer: buf, offset, length, position: readPosition(position) };
    };
    exports.getHandleReadArgs = getHandleReadArgs;
    var getHandleWriteArgs = (data, a, b, c) => {
      if (data?.byteLength === 0)
        return null;
      let offset = a;
      let length = b;
      let position = c;
      if (ArrayBuffer.isView(data)) {
        const view = data;
        if (typeof offset === "object") {
          const options = offset ?? {};
          offset = options.offset !== void 0 ? options.offset : 0;
          length = options.length !== void 0 ? options.length : view.byteLength - offset;
          position = options.position !== void 0 ? options.position : null;
        }
        if (offset === void 0 || offset === null)
          offset = 0;
        else
          (0, validators_1.validateInteger)(offset, "offset", 0);
        if (typeof length !== "number")
          length = view.byteLength - offset;
        validateOffsetLengthWrite(offset, length, view.byteLength);
        return { buffer: viewToBuffer(view), offset, length, position: seekPosition(position) };
      }
      validateStringAfterArrayBufferView(data, "buffer");
      const str = data;
      validateEncoding(str, length);
      const buf = (0, buffer_1.bufferFrom)(str, toEncoding(length));
      return { buffer: buf, offset: 0, length: buf.length, position: seekPosition(offset) };
    };
    exports.getHandleWriteArgs = getHandleWriteArgs;
    var getVectorArgs = (buffers, position) => {
      validateBufferArray(buffers);
      return seekPosition(position);
    };
    exports.getVectorArgs = getVectorArgs;
    var getVectorCallbackArgs = (buffers, a, b) => {
      validateBufferArray(buffers);
      const callback = b || a;
      (0, validators_1.validateFunction)(callback, "cb");
      return [seekPosition(a), callback];
    };
    exports.getVectorCallbackArgs = getVectorCallbackArgs;
    var getWriteArgs = (fd, a, b, c, d, e) => {
      (0, validators_1.validateInt32)(fd, "fd", 0);
      let offset = b;
      let length = c;
      let position = d;
      let callback = e;
      if (ArrayBuffer.isView(a)) {
        const view = a;
        if (!callback)
          callback = position || length || offset;
        (0, validators_1.validateFunction)(callback, "cb");
        if (typeof offset === "object") {
          const options = offset ?? {};
          offset = options.offset !== void 0 ? options.offset : 0;
          length = options.length !== void 0 ? options.length : view.byteLength - offset;
          position = options.position !== void 0 ? options.position : null;
        }
        if (offset === void 0 || offset === null || typeof offset === "function")
          offset = 0;
        else
          (0, validators_1.validateInteger)(offset, "offset", 0);
        if (typeof length !== "number")
          length = view.byteLength - offset;
        validateOffsetLengthWrite(offset, length, view.byteLength);
        return [fd, false, viewToBuffer(view), offset, length, seekPosition(position), callback];
      }
      validateStringAfterArrayBufferView(a, "buffer");
      if (typeof position !== "function") {
        if (typeof offset === "function") {
          position = offset;
          offset = null;
        } else
          position = length;
        length = "utf8";
      }
      const str = a;
      validateEncoding(str, length);
      callback = position;
      (0, validators_1.validateFunction)(callback, "cb");
      const buf = (0, buffer_1.bufferFrom)(str, toEncoding(length));
      return [fd, true, buf, 0, buf.length, seekPosition(offset), callback];
    };
    exports.getWriteArgs = getWriteArgs;
    var getWriteSyncArgs = (fd, a, b, c, d) => {
      let offset = b;
      let length = c;
      let position = d;
      if (ArrayBuffer.isView(a)) {
        const view = a;
        if (typeof offset === "object") {
          const options = offset ?? {};
          offset = options.offset !== void 0 ? options.offset : 0;
          length = options.length !== void 0 ? options.length : view.byteLength - offset;
          position = options.position !== void 0 ? options.position : null;
        }
        if (offset === void 0 || offset === null)
          offset = 0;
        else
          (0, validators_1.validateInteger)(offset, "offset", 0);
        if (typeof length !== "number")
          length = view.byteLength - offset;
        validateOffsetLengthWrite(offset, length, view.byteLength);
        (0, fs_core_1.validateFd)(fd);
        return [fd, viewToBuffer(view), offset, length, seekPosition(position)];
      }
      validateStringAfterArrayBufferView(a, "buffer");
      const str = a;
      validateEncoding(str, length);
      (0, fs_core_1.validateFd)(fd);
      const buf = (0, buffer_1.bufferFrom)(str, toEncoding(length));
      return [fd, buf, 0, buf.length, seekPosition(offset)];
    };
    exports.getWriteSyncArgs = getWriteSyncArgs;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/util.js
var require_util2 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/util.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.getWriteSyncArgs = exports.getWriteArgs = exports.bufToUint8 = exports.createWatchError = exports.createStatError = exports.createError = exports.pathToFilename = exports.nullCheck = void 0;
    exports.promisify = promisify;
    exports.validateCallback = validateCallback;
    exports.modeToNumber = modeToNumber;
    exports.genRndStr6 = genRndStr6;
    exports.flagsToNumber = flagsToNumber;
    exports.streamToBuffer = streamToBuffer;
    exports.bufferToEncoding = bufferToEncoding;
    exports.isReadableStream = isReadableStream;
    var fs_node_utils_1 = require_lib2();
    var argErrors_1 = require_argErrors();
    var validators_1 = require_validators();
    var buffer_1 = require_buffer3();
    var fs_core_1 = require_lib3();
    Object.defineProperty(exports, "nullCheck", { enumerable: true, get: function() {
      return fs_core_1.nullCheck;
    } });
    Object.defineProperty(exports, "pathToFilename", { enumerable: true, get: function() {
      return fs_core_1.pathToFilename;
    } });
    Object.defineProperty(exports, "createError", { enumerable: true, get: function() {
      return fs_core_1.createError;
    } });
    Object.defineProperty(exports, "createStatError", { enumerable: true, get: function() {
      return fs_core_1.createStatError;
    } });
    Object.defineProperty(exports, "createWatchError", { enumerable: true, get: function() {
      return fs_core_1.createWatchError;
    } });
    function promisify(fs2, fn, getResult = (input) => input) {
      return (...args) => new Promise((resolve, reject) => {
        fs2[fn].bind(fs2)(...args, (error, result) => {
          if (error)
            return reject(error);
          return resolve(getResult(result));
        });
      });
    }
    function validateCallback(callback, name = "cb") {
      (0, validators_1.validateFunction)(callback, name);
      return callback;
    }
    var OCTAL_REG = /^[0-7]+$/;
    var MODE_DESC = "must be a 32-bit unsigned integer or an octal string";
    function modeToNumber(mode, def, name = "mode") {
      let value = mode ?? def;
      if (typeof value === "string") {
        if (!OCTAL_REG.test(value))
          throw (0, argErrors_1.invalidArgValue)(name, value, MODE_DESC);
        value = parseInt(value, 8);
      }
      (0, validators_1.validateUint32)(value, name);
      return value + 0;
    }
    function genRndStr6() {
      return Math.random().toString(36).slice(2, 8).padEnd(6, "0");
    }
    function flagsToNumber(flags) {
      if (typeof flags === "number") {
        (0, validators_1.validateInt32)(flags, "flags");
        return flags;
      }
      if (typeof flags === "string") {
        const flagsNum = fs_node_utils_1.FLAGS[flags];
        if (typeof flagsNum !== "undefined")
          return flagsNum;
      }
      throw (0, argErrors_1.invalidArgValue)("flags", flags);
    }
    function streamToBuffer(stream) {
      const chunks = [];
      return new Promise((resolve, reject) => {
        stream.on("data", (chunk) => chunks.push(chunk));
        stream.on("end", () => resolve(buffer_1.Buffer.concat(chunks)));
        stream.on("error", reject);
      });
    }
    var bufToUint8 = (buf) => new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    exports.bufToUint8 = bufToUint8;
    var readWriteArgs_1 = require_readWriteArgs();
    Object.defineProperty(exports, "getWriteArgs", { enumerable: true, get: function() {
      return readWriteArgs_1.getWriteArgs;
    } });
    Object.defineProperty(exports, "getWriteSyncArgs", { enumerable: true, get: function() {
      return readWriteArgs_1.getWriteSyncArgs;
    } });
    function bufferToEncoding(buffer, encoding) {
      if (!encoding || encoding === "buffer")
        return buffer;
      else
        return buffer.toString(encoding);
    }
    function isReadableStream(stream) {
      return stream !== null && typeof stream === "object" && typeof stream.pipe === "function" && typeof stream.on === "function" && stream.readable === true;
    }
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/glob.js
var require_glob = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/glob.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.globSync = exports.globWalk = void 0;
    exports.glob = glob;
    var path_1 = require_path();
    var url_1 = require_url();
    var argErrors_1 = require_argErrors();
    var validators_1 = require_validators();
    var glob_to_regex_js_1 = require_lib();
    var util_1 = require_util2();
    var Dirent_1 = require_Dirent();
    var { basename, dirname, isAbsolute, join, relative, resolve } = path_1.posix;
    var internalAssertionError = () => (0, argErrors_1.withCode)(new Error("This is caused by either a bug in Node.js or incorrect usage of Node.js internals.\nPlease open an issue with this stack trace at https://github.com/nodejs/node/issues\n"), "ERR_INTERNAL_ASSERTION");
    var validateStringArrayOrFunction = (value, name) => {
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++)
          if (typeof value[i] !== "string")
            throw (0, argErrors_1.invalidArgType)(name + "[" + i + "]", "of type string", value[i]);
        return;
      }
      if (typeof value !== "function")
        throw (0, argErrors_1.invalidArgType)(name, "of type function or string[]", value);
    };
    var toPathIfFileURL = (value) => {
      if (!(value instanceof url_1.URL))
        return value;
      if (value.protocol !== "file:")
        throw (0, argErrors_1.invalidUrlScheme)("file");
      return (0, util_1.pathToFilename)(value);
    };
    var GLOBSTAR = /* @__PURE__ */ Symbol("globstar **");
    var MAGIC2 = /[*?[]|[!+@]\(/;
    var OPTS = { extglob: true, dot: false };
    var parsePart = (part) => {
      if (part === "**")
        return GLOBSTAR;
      if (!MAGIC2.test(part))
        return part;
      return (0, glob_to_regex_js_1.toRegex)(part, OPTS);
    };
    var firstPhasePreProcess = (globParts) => {
      let didSomething = false;
      do {
        didSomething = false;
        for (let n = 0; n < globParts.length; n++) {
          const parts = globParts[n];
          let gs = -1;
          while (-1 !== (gs = parts.indexOf("**", gs + 1))) {
            let gss = gs;
            while (parts[gss + 1] === "**")
              gss++;
            if (gss > gs)
              parts.splice(gs + 1, gss - gs);
            const next = parts[gs + 1];
            const p = parts[gs + 2];
            const p2 = parts[gs + 3];
            if (next !== "..")
              continue;
            if (!p || p === "." || p === ".." || !p2 || p2 === "." || p2 === "..")
              continue;
            didSomething = true;
            parts.splice(gs, 1);
            const other = parts.slice(0);
            other[gs] = "**";
            globParts.push(other);
            gs--;
          }
          for (let i = 1; i < parts.length - 1; i++) {
            const p = parts[i];
            if (i === 1 && p === "" && parts[0] === "")
              continue;
            if (p === "." || p === "") {
              didSomething = true;
              parts.splice(i, 1);
              i--;
            }
          }
          if (parts[0] === "." && parts.length === 2 && (parts[1] === "." || parts[1] === "")) {
            didSomething = true;
            parts.pop();
          }
          let dd = 0;
          while (-1 !== (dd = parts.indexOf("..", dd + 1))) {
            const p = parts[dd - 1];
            if (p && p !== "." && p !== ".." && p !== "**") {
              didSomething = true;
              const needDot = dd === 1 && parts[dd + 1] === "**";
              parts.splice(dd - 1, 2, ...needDot ? ["."] : []);
              if (!parts.length)
                parts.push("");
              dd -= 2;
            }
          }
        }
      } while (didSomething);
      return globParts;
    };
    var partsMatch = (a, b) => {
      let ai = 0;
      let bi = 0;
      const result = [];
      let which = "";
      while (ai < a.length && bi < b.length) {
        if (a[ai] === b[bi]) {
          result.push(which === "b" ? b[bi] : a[ai]);
          ai++;
          bi++;
        } else if (a[ai] === "**" && b[bi] === a[ai + 1]) {
          result.push(a[ai]);
          ai++;
        } else if (b[bi] === "**" && a[ai] === b[bi + 1]) {
          result.push(b[bi]);
          bi++;
        } else if (a[ai] === "*" && b[bi] && !b[bi].startsWith(".") && b[bi] !== "**") {
          if (which === "b")
            return false;
          which = "a";
          result.push(a[ai]);
          ai++;
          bi++;
        } else if (b[bi] === "*" && a[ai] && !a[ai].startsWith(".") && a[ai] !== "**") {
          if (which === "a")
            return false;
          which = "b";
          result.push(b[bi]);
          ai++;
          bi++;
        } else
          return false;
      }
      return a.length === b.length && result;
    };
    var secondPhasePreProcess = (globParts) => {
      for (let i = 0; i < globParts.length - 1; i++) {
        for (let j = i + 1; j < globParts.length; j++) {
          const matched = partsMatch(globParts[i], globParts[j]);
          if (matched) {
            globParts[i] = [];
            globParts[j] = matched;
            break;
          }
        }
      }
      return globParts.filter((parts) => parts.length);
    };
    var compile = (pattern) => {
      const source = pattern.replace(/\\/g, "/");
      if (!source)
        return [[], []];
      const globSet = [...new Set((0, glob_to_regex_js_1.expandBraces)(source))];
      const globParts = secondPhasePreProcess(firstPhasePreProcess(globSet.map((one) => one.split(/\/+/))));
      return [globParts.map((parts) => parts.map(parsePart)), globParts];
    };
    var createExcludeMatcher = (patterns, root) => {
      const regexes = [];
      for (let i = 0; i < patterns.length; i++)
        regexes.push((0, glob_to_regex_js_1.toRegex)(resolve(root, patterns[i].replace(/\\/g, "/")), OPTS));
      return (value) => {
        for (let i = 0; i < regexes.length; i++)
          if (regexes[i].test(value))
            return true;
        return false;
      };
    };
    var Pattern = class _Pattern {
      constructor(parts, globStrings, indexes, symlinks, realpaths = /* @__PURE__ */ new Set()) {
        this.parts = parts;
        this.globStrings = globStrings;
        this.indexes = indexes;
        this.symlinks = symlinks;
        this.realpaths = realpaths;
        this.last = parts.length - 1;
      }
      isLast(isDirectory) {
        return this.indexes.has(this.last) || this.at(-1) === "" && isDirectory && this.indexes.has(this.last - 1) && this.at(-2) === GLOBSTAR;
      }
      isFirst() {
        return this.indexes.has(0);
      }
      get hasSeenSymlinks() {
        for (const index of this.indexes)
          if (!this.symlinks.has(index))
            return true;
        return false;
      }
      at(index) {
        const parts = this.parts;
        return parts[index < 0 ? parts.length + index : index];
      }
      child(indexes, symlinks = /* @__PURE__ */ new Set(), realpaths = this.realpaths) {
        return new _Pattern(this.parts, this.globStrings, indexes, symlinks, realpaths);
      }
      test(index, path3) {
        const part = this.parts[index];
        if (part === GLOBSTAR)
          return true;
        if (typeof part === "string")
          return part === path3;
        return part !== void 0 && part.test(path3);
      }
      cacheKey(index) {
        const globStrings = this.globStrings;
        const length = globStrings.length;
        let key = "";
        for (let i = index; i < length; i++) {
          key += globStrings[i];
          if (i !== length - 1)
            key += "/";
        }
        return key;
      }
    };
    var rethrowUnlessFsError = (error) => {
      if (!error?.code)
        throw error;
    };
    var direntOf = (name, parentPath, mode) => {
      const dirent = new Dirent_1.default();
      dirent.name = name;
      dirent.parentPath = parentPath;
      dirent.path = parentPath;
      dirent.mode = mode;
      return dirent;
    };
    var Cache = class {
      constructor(fs2) {
        this.fs = fs2;
        this.stats = /* @__PURE__ */ new Map();
        this.followStats = /* @__PURE__ */ new Map();
        this.realpaths = /* @__PURE__ */ new Map();
        this.readdirs = /* @__PURE__ */ new Map();
        this.seenKeys = /* @__PURE__ */ new Map();
      }
      statSync(path3) {
        const cached = this.stats.get(path3);
        if (cached !== void 0)
          return cached;
        let value = null;
        try {
          value = direntOf(basename(path3), dirname(path3), this.fs.lstatSync(path3).mode);
        } catch (error) {
          rethrowUnlessFsError(error);
        }
        this.stats.set(path3, value);
        return value;
      }
      followStatSync(path3) {
        const cached = this.followStats.get(path3);
        if (cached !== void 0)
          return cached;
        let value = null;
        try {
          value = direntOf(basename(path3), dirname(path3), this.fs.statSync(path3).mode);
        } catch (error) {
          rethrowUnlessFsError(error);
        }
        this.followStats.set(path3, value);
        return value;
      }
      realpathSync(path3) {
        const cached = this.realpaths.get(path3);
        if (cached !== void 0)
          return cached;
        let value = null;
        try {
          value = String(this.fs.realpathSync(path3));
        } catch (error) {
          rethrowUnlessFsError(error);
        }
        this.realpaths.set(path3, value);
        return value;
      }
      readdirSync(path3) {
        const cached = this.readdirs.get(path3);
        if (cached !== void 0)
          return cached;
        let value = [];
        try {
          value = this.fs.readdirSync(path3, { withFileTypes: true });
        } catch (error) {
          rethrowUnlessFsError(error);
        }
        this.readdirs.set(path3, value);
        return value;
      }
      addToStatCache(path3, value) {
        this.stats.set(path3, value);
      }
      add(path3, pattern) {
        let keys = this.seenKeys.get(path3);
        if (!keys) {
          keys = /* @__PURE__ */ new Set();
          this.seenKeys.set(path3, keys);
        }
        const originalSize = keys.size;
        for (const index of pattern.indexes)
          keys.add(pattern.cacheKey(index));
        return keys.size !== originalSize + pattern.indexes.size;
      }
      seen(path3, pattern, index) {
        return !!this.seenKeys.get(path3)?.has(pattern.cacheKey(index));
      }
    };
    var depthOf = (root, fullpath) => {
      const rel = relative(root, fullpath);
      if (!rel)
        return 0;
      const parts = rel.split("/");
      let depth = 0;
      for (let i = 0; i < parts.length; i++)
        depth += parts[i] === ".." ? -1 : 1;
      return depth;
    };
    var EMPTY_OPTIONS = {};
    var Glob = class {
      constructor(fs2, pattern, options = EMPTY_OPTIONS) {
        this.fs = fs2;
        this.followSymlinks = false;
        this.isExcluded = () => false;
        this.results = /* @__PURE__ */ new Set();
        this.queue = [];
        this.subpatterns = /* @__PURE__ */ new Map();
        (0, validators_1.validateObject)(options, "options");
        const { exclude, cwd, followSymlinks, withFileTypes, maxdepth } = options;
        this.cache = new Cache(fs2);
        this.root = toPathIfFileURL(cwd) ?? ".";
        if (followSymlinks != null) {
          (0, validators_1.validateBoolean)(followSymlinks, "options.followSymlinks");
          this.followSymlinks = followSymlinks;
        }
        this.withFileTypes = !!withFileTypes;
        this.maxdepth = maxdepth ?? Infinity;
        if (exclude != null) {
          validateStringArrayOrFunction(exclude, "options.exclude");
          if (Array.isArray(exclude)) {
            if (typeof this.root !== "string")
              throw internalAssertionError();
            this.isExcluded = createExcludeMatcher(exclude, this.root);
          } else
            this.exclude = exclude;
        }
        let patterns;
        if (typeof pattern === "object") {
          (0, validators_1.validateStringArray)(pattern, "patterns");
          patterns = pattern;
        } else {
          (0, validators_1.validateString)(pattern, "patterns");
          patterns = [pattern];
        }
        const compiled = [];
        for (let i = 0; i < patterns.length; i++) {
          const [set, globParts] = compile(patterns[i]);
          for (let j = 0; j < set.length; j++)
            compiled.push(new Pattern(set[j], globParts[j], /* @__PURE__ */ new Set([0]), /* @__PURE__ */ new Set()));
        }
        this.patterns = compiled;
      }
      *walk() {
        const queue = this.queue;
        queue.push({ path: ".", patterns: this.patterns });
        while (queue.length > 0) {
          const item = queue.pop();
          for (let i = 0; i < item.patterns.length; i++)
            yield* this.walkPattern(item.path, item.patterns[i]);
          this.subpatterns.forEach((patterns, path3) => queue.push({ path: path3, patterns }));
          this.subpatterns.clear();
        }
      }
      result(path3) {
        if (!this.withFileTypes)
          return path3;
        const full = isAbsolute(path3) ? path3 : join(this.root, path3);
        const stat = this.cache.statSync(full);
        return direntOf(basename(full), dirname(full), stat ? stat.mode : 0);
      }
      isDirectory(path3, stat, pattern) {
        if (stat?.isDirectory())
          return true;
        if (!stat?.isSymbolicLink())
          return false;
        if (this.followSymlinks)
          return !!this.cache.followStatSync(path3)?.isDirectory();
        return pattern.hasSeenSymlinks;
      }
      nextRealpaths(path3, isDirectory, pattern) {
        if (!this.followSymlinks || !isDirectory)
          return pattern.realpaths;
        const real = this.cache.realpathSync(path3);
        if (real === null)
          return pattern.realpaths;
        const realpaths = new Set(pattern.realpaths);
        realpaths.add(real);
        return realpaths;
      }
      isCyclic(path3, isDirectory, pattern) {
        if (!this.followSymlinks || !isDirectory)
          return false;
        const real = this.cache.realpathSync(path3);
        return real !== null && pattern.realpaths.has(real);
      }
      addSubpattern(path3, pattern) {
        if (this.isExcluded(path3))
          return;
        const fullpath = resolve(this.root, path3);
        if (this.isExcluded(fullpath + "/") && this.cache.statSync(fullpath)?.isDirectory())
          return;
        const exclude = this.exclude;
        if (exclude) {
          if (this.withFileTypes) {
            const stat = this.cache.statSync(path3);
            if (stat !== null && exclude(stat))
              return;
          } else if (exclude(path3))
            return;
        }
        const existing = this.subpatterns.get(path3);
        if (existing)
          existing.push(pattern);
        else
          this.subpatterns.set(path3, [pattern]);
      }
      accept(path3) {
        if (this.results.has(path3))
          return false;
        if (this.isExcluded(resolve(this.root, path3)))
          return false;
        this.results.add(path3);
        return true;
      }
      *walkPattern(path3, pattern) {
        if (this.cache.add(path3, pattern))
          return;
        const cache = this.cache;
        const fullpath = resolve(this.root, path3);
        const stat = cache.statSync(fullpath);
        const last = pattern.last;
        const isDirectory = this.isDirectory(fullpath, stat, pattern);
        const isLast = pattern.isLast(isDirectory);
        const isFirst = pattern.isFirst();
        if (this.isExcluded(fullpath))
          return;
        if (isFirst && pattern.at(0) === "") {
          this.addSubpattern("/", pattern.child(/* @__PURE__ */ new Set([1])));
          return;
        }
        if (isFirst && pattern.at(0) === "..") {
          this.addSubpattern("../", pattern.child(/* @__PURE__ */ new Set([1])));
          return;
        }
        if (isFirst && pattern.at(0) === ".") {
          this.addSubpattern(".", pattern.child(/* @__PURE__ */ new Set([1])));
          return;
        }
        if (isLast && typeof pattern.at(-1) === "string") {
          const p = pattern.at(-1);
          const leaf = cache.statSync(join(fullpath, p));
          const match = join(path3, p);
          if (leaf && (p || isDirectory) && this.accept(match))
            yield this.result(match);
          if (pattern.indexes.size === 1 && pattern.indexes.has(last))
            return;
        } else if (isLast && pattern.at(-1) === GLOBSTAR && (path3 !== "." || pattern.at(0) === "." || !last && stat)) {
          if (this.accept(path3))
            yield this.result(path3);
        }
        if (!isDirectory || this.isCyclic(fullpath, isDirectory, pattern))
          return;
        if (this.maxdepth !== Infinity && depthOf(this.root, fullpath) > this.maxdepth)
          return;
        const nextRealpaths = this.nextRealpaths(fullpath, isDirectory, pattern);
        let children;
        const firstPattern = pattern.indexes.size === 1 && pattern.at(pattern.indexes.values().next().value);
        if (typeof firstPattern === "string") {
          const child = cache.statSync(join(fullpath, firstPattern));
          if (!child)
            return;
          child.name = firstPattern;
          children = [child];
        } else
          children = cache.readdirSync(fullpath);
        for (let i = 0; i < children.length; i++) {
          const entry = children[i];
          const name = entry.name;
          const entryPath = join(path3, name);
          const entryFullpath = join(fullpath, name);
          cache.addToStatCache(entryFullpath, entry);
          const entryIsDirectory = entry.isDirectory() || this.followSymlinks && entry.isSymbolicLink() && !!cache.followStatSync(entryFullpath)?.isDirectory();
          const subPatterns = /* @__PURE__ */ new Set();
          const nSymlinks = /* @__PURE__ */ new Set();
          for (const index of pattern.indexes) {
            if (cache.seen(entryPath, pattern, index) || cache.seen(entryPath, pattern, index + 1))
              return;
            const current = pattern.at(index);
            const nextIndex = index + 1;
            const next = pattern.at(nextIndex);
            const fromSymlink = !this.followSymlinks && pattern.symlinks.has(index);
            if (current === GLOBSTAR) {
              const isDot = name.charCodeAt(0) === 46;
              const nextMatches = pattern.test(nextIndex, name);
              let nextNonGlobIndex = nextIndex;
              while (pattern.at(nextNonGlobIndex) === GLOBSTAR)
                nextNonGlobIndex++;
              const matchesDot = isDot && pattern.test(nextNonGlobIndex, name);
              if (isDot && !matchesDot || this.exclude && this.exclude(this.withFileTypes ? entry : name))
                continue;
              if (!fromSymlink && entryIsDirectory)
                subPatterns.add(index);
              else if (!fromSymlink && index === last && this.accept(entryPath))
                yield this.result(entryPath);
              if (nextMatches && nextIndex === last && !isLast) {
                if (this.accept(entryPath))
                  yield this.result(entryPath);
              } else if (nextMatches && entryIsDirectory)
                subPatterns.add(index + 2);
              if ((nextMatches || pattern.at(0) === ".") && (entryIsDirectory || entry.isSymbolicLink()) && !fromSymlink)
                subPatterns.add(nextIndex);
              if (!this.followSymlinks && entry.isSymbolicLink())
                nSymlinks.add(index);
              if (next === ".." && entryIsDirectory) {
                const parent = join(path3, "..");
                if (nextIndex < last) {
                  if (!this.subpatterns.has(path3) && !cache.seen(path3, pattern, nextIndex + 1))
                    this.subpatterns.set(path3, [pattern.child(/* @__PURE__ */ new Set([nextIndex + 1]))]);
                  if (!this.subpatterns.has(parent) && !cache.seen(parent, pattern, nextIndex + 1))
                    this.subpatterns.set(parent, [pattern.child(/* @__PURE__ */ new Set([nextIndex + 1]))]);
                } else {
                  if (!cache.seen(path3, pattern, nextIndex)) {
                    cache.add(path3, pattern.child(/* @__PURE__ */ new Set([nextIndex])));
                    if (this.accept(path3))
                      yield this.result(path3);
                  }
                  if (!cache.seen(path3, pattern, nextIndex) || !cache.seen(parent, pattern, nextIndex)) {
                    cache.add(parent, pattern.child(/* @__PURE__ */ new Set([nextIndex])));
                    if (this.accept(parent))
                      yield this.result(parent);
                  }
                }
              }
            }
            if (typeof current === "string") {
              if (pattern.test(index, name) && index !== last)
                subPatterns.add(nextIndex);
              else if (current === "." && pattern.test(nextIndex, name)) {
                if (nextIndex === last) {
                  if (this.accept(entryPath))
                    yield this.result(entryPath);
                } else
                  subPatterns.add(nextIndex + 1);
              }
            }
            if (typeof current === "object" && pattern.test(index, name)) {
              if (index === last) {
                if (this.accept(entryPath))
                  yield this.result(entryPath);
              } else if (entryIsDirectory)
                subPatterns.add(nextIndex);
            }
          }
          if (subPatterns.size > 0)
            this.addSubpattern(entryPath, pattern.child(subPatterns, nSymlinks, nextRealpaths));
        }
      }
    };
    var globWalk = (fs2, pattern, options) => new Glob(fs2, pattern, options).walk();
    exports.globWalk = globWalk;
    var globSync = (fs2, pattern, options) => {
      const results = [];
      for (const match of (0, exports.globWalk)(fs2, pattern, options))
        results.push(match);
      return results;
    };
    exports.globSync = globSync;
    async function* glob(fs2, pattern, options) {
      yield* (0, exports.globWalk)(fs2, pattern, options);
    }
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/setTimeoutUnref.js
var require_setTimeoutUnref = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-utils/lib/setTimeoutUnref.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    function setTimeoutUnref(callback, time, args) {
      const ref = setTimeout.apply(typeof globalThis !== "undefined" ? globalThis : global, arguments);
      if (ref && typeof ref === "object" && typeof ref.unref === "function")
        ref.unref();
      return ref;
    }
    exports.default = setTimeoutUnref;
  }
});

// tools/wasm-alpine-pages/browser/events-shim.mjs
var events_shim_exports = {};
__export(events_shim_exports, {
  EventEmitter: () => EventEmitter,
  default: () => events_shim_default
});
var EventEmitter, events_shim_default;
var init_events_shim = __esm({
  "tools/wasm-alpine-pages/browser/events-shim.mjs"() {
    init_inject_process();
    init_inject_buffer();
    EventEmitter = class {
      constructor() {
        this._events = /* @__PURE__ */ Object.create(null);
        this._maxListeners = void 0;
      }
      on(name, listener) {
        const list = this._events[name] || (this._events[name] = []);
        list.push(listener);
        return this;
      }
      addListener(name, listener) {
        return this.on(name, listener);
      }
      prependListener(name, listener) {
        const list = this._events[name] || (this._events[name] = []);
        list.unshift(listener);
        return this;
      }
      once(name, listener) {
        const wrapper = (...args) => {
          this.removeListener(name, wrapper);
          listener.apply(this, args);
        };
        wrapper.listener = listener;
        return this.on(name, wrapper);
      }
      prependOnceListener(name, listener) {
        const wrapper = (...args) => {
          this.removeListener(name, wrapper);
          listener.apply(this, args);
        };
        wrapper.listener = listener;
        return this.prependListener(name, wrapper);
      }
      off(name, listener) {
        return this.removeListener(name, listener);
      }
      removeListener(name, listener) {
        const list = this._events[name];
        if (!list) return this;
        for (let index = list.length - 1; index >= 0; index--) {
          if (list[index] === listener || list[index].listener === listener) {
            list.splice(index, 1);
          }
        }
        if (!list.length) delete this._events[name];
        return this;
      }
      removeAllListeners(name) {
        if (name === void 0) this._events = /* @__PURE__ */ Object.create(null);
        else delete this._events[name];
        return this;
      }
      emit(name, ...args) {
        const list = this._events[name];
        if (!list || !list.length) {
          if (name === "error") {
            const error = args[0];
            throw error instanceof Error ? error : new Error("Unhandled error event");
          }
          return false;
        }
        for (const listener of list.slice()) listener.apply(this, args);
        return true;
      }
      listeners(name) {
        return (this._events[name] || []).slice();
      }
      rawListeners(name) {
        return (this._events[name] || []).slice();
      }
      listenerCount(name) {
        return (this._events[name] || []).length;
      }
      eventNames() {
        return Object.keys(this._events);
      }
      setMaxListeners(count) {
        this._maxListeners = count;
        return this;
      }
      getMaxListeners() {
        return this._maxListeners === void 0 ? 10 : this._maxListeners;
      }
    };
    events_shim_default = EventEmitter;
  }
});

// tools/wasm-alpine-pages/browser/stream-shim.mjs
var stream_shim_exports = {};
__export(stream_shim_exports, {
  Duplex: () => Duplex,
  Readable: () => Readable,
  Writable: () => Writable,
  default: () => stream_shim_default
});
var Readable, Writable, Duplex, stream_shim_default;
var init_stream_shim = __esm({
  "tools/wasm-alpine-pages/browser/stream-shim.mjs"() {
    init_inject_process();
    init_inject_buffer();
    init_events_shim();
    Readable = class extends EventEmitter {
      constructor(options) {
        super();
        this.readable = true;
        this.destroyed = false;
        this._options = options || {};
      }
      push(chunk) {
        if (chunk !== null) this.emit("data", chunk);
        else this.emit("end");
        return true;
      }
      pipe(destination) {
        this.on("data", (chunk) => destination.write(chunk));
        this.on("end", () => {
          if (destination && typeof destination.end === "function") destination.end();
        });
        return destination;
      }
      pause() {
        return this;
      }
      resume() {
        return this;
      }
      destroy(error) {
        this.destroyed = true;
        if (error) this.emit("error", error);
        else this.emit("close");
        return this;
      }
      _read() {
      }
    };
    Writable = class extends EventEmitter {
      constructor(options) {
        super();
        this.writable = true;
        this.destroyed = false;
        this._options = options || {};
      }
      write(chunk, encoding, callback) {
        if (typeof encoding === "function") {
          callback = encoding;
          encoding = void 0;
        }
        if (typeof callback === "function") queueMicrotask(callback);
        return true;
      }
      end(chunk, encoding, callback) {
        if (typeof chunk === "function") {
          callback = chunk;
          chunk = void 0;
        }
        if (typeof encoding === "function") {
          callback = encoding;
          encoding = void 0;
        }
        if (chunk !== void 0 && chunk !== null) this.write(chunk, encoding);
        this.emit("finish");
        this.emit("close");
        if (typeof callback === "function") queueMicrotask(callback);
        return this;
      }
      destroy(error) {
        this.destroyed = true;
        this.writable = false;
        if (error) this.emit("error", error);
        else this.emit("close");
        return this;
      }
      _write(chunk, encoding, callback) {
        if (typeof callback === "function") callback();
      }
    };
    Duplex = class extends Readable {
      constructor(options) {
        super(options);
        this.writable = true;
      }
      write(chunk, encoding, callback) {
        if (typeof encoding === "function") {
          callback = encoding;
          encoding = void 0;
        }
        if (typeof callback === "function") queueMicrotask(callback);
        return true;
      }
      end(chunk, encoding, callback) {
        if (chunk !== void 0 && chunk !== null) this.write(chunk, encoding);
        this.emit("finish");
        if (typeof callback === "function") queueMicrotask(callback);
        return this;
      }
    };
    stream_shim_default = { Readable, Writable, Duplex };
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-builtins/lib/stream.js
var require_stream = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-builtins/lib/stream.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.Writable = exports.Readable = void 0;
    var node_stream_1 = (init_stream_shim(), __toCommonJS(stream_shim_exports));
    Object.defineProperty(exports, "Readable", { enumerable: true, get: function() {
      return node_stream_1.Readable;
    } });
    Object.defineProperty(exports, "Writable", { enumerable: true, get: function() {
      return node_stream_1.Writable;
    } });
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-builtins/lib/events.js
var require_events = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-builtins/lib/events.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.EventEmitter = void 0;
    var node_events_1 = (init_events_shim(), __toCommonJS(events_shim_exports));
    Object.defineProperty(exports, "EventEmitter", { enumerable: true, get: function() {
      return node_events_1.EventEmitter;
    } });
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/FileHandle.js
var require_FileHandle = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/FileHandle.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.FileHandle = void 0;
    var util_1 = require_util2();
    var readWriteArgs_1 = require_readWriteArgs();
    var events_1 = require_events();
    var assertOpen = (fd, syscall) => {
      if (fd !== -1)
        return;
      const error = new Error("file closed");
      error.code = "EBADF";
      error.syscall = syscall;
      throw error;
    };
    var FileHandle = class extends events_1.EventEmitter {
      constructor(fs2, fd) {
        super();
        this.refs = 1;
        this.closePromise = null;
        this.readableWebStreamLocked = false;
        this.fs = fs2;
        this.fd = fd;
      }
      getAsyncId() {
        return this.fd;
      }
      appendFile(data, options) {
        return (0, util_1.promisify)(this.fs, "appendFile")(this.fd, data, options);
      }
      chmod(mode) {
        return (0, util_1.promisify)(this.fs, "fchmod")(this.fd, mode);
      }
      chown(uid, gid) {
        return (0, util_1.promisify)(this.fs, "fchown")(this.fd, uid, gid);
      }
      close() {
        if (this.fd === -1) {
          return Promise.resolve();
        }
        if (this.closePromise) {
          return this.closePromise;
        }
        this.refs--;
        if (this.refs === 0) {
          const currentFd = this.fd;
          this.fd = -1;
          this.closePromise = (0, util_1.promisify)(this.fs, "close")(currentFd).finally(() => {
            this.closePromise = null;
          });
        } else {
          this.closePromise = new Promise((resolve, reject) => {
            this.closeResolve = resolve;
            this.closeReject = reject;
          }).finally(() => {
            this.closePromise = null;
            this.closeReject = void 0;
            this.closeResolve = void 0;
          });
        }
        this.emit("close");
        return this.closePromise;
      }
      datasync() {
        return (0, util_1.promisify)(this.fs, "fdatasync")(this.fd);
      }
      createReadStream(options) {
        return this.fs.createReadStream("", { ...options, fd: this });
      }
      createWriteStream(options) {
        return this.fs.createWriteStream("", { ...options, fd: this });
      }
      readableWebStream(options = {}) {
        const { type = "bytes", autoClose = false } = options;
        if (this.fd === -1) {
          throw new Error("The FileHandle is closed");
        }
        if (this.closePromise) {
          throw new Error("The FileHandle is closing");
        }
        if (this.readableWebStreamLocked) {
          throw new Error("An error will be thrown if this method is called more than once or is called after the FileHandle is closed or closing.");
        }
        this.readableWebStreamLocked = true;
        this.ref();
        const unlockAndCleanup = () => {
          this.readableWebStreamLocked = false;
          this.unref();
          if (autoClose) {
            this.close().catch(() => {
            });
          }
        };
        return new ReadableStream({
          type: type === "bytes" ? "bytes" : void 0,
          autoAllocateChunkSize: 16384,
          pull: async (controller) => {
            try {
              const view = controller.byobRequest?.view;
              if (!view) {
                const buffer = new Uint8Array(16384);
                const result2 = await this.read(buffer, 0, buffer.length, null);
                if (result2.bytesRead === 0) {
                  controller.close();
                  unlockAndCleanup();
                  return;
                }
                controller.enqueue(buffer.slice(0, result2.bytesRead));
                return;
              }
              const result = await this.read(view, 0, view.byteLength, null);
              if (result.bytesRead === 0) {
                controller.close();
                controller.byobRequest.respond(0);
                unlockAndCleanup();
                return;
              }
              controller.byobRequest.respond(result.bytesRead);
            } catch (error) {
              controller.error(error);
              unlockAndCleanup();
            }
          },
          cancel: async () => {
            unlockAndCleanup();
          }
        });
      }
      async read(bufferOrParams, offsetOrOptions, length, position) {
        assertOpen(this.fd, "read");
        const args = (0, readWriteArgs_1.getHandleReadArgs)(bufferOrParams, offsetOrOptions, length, position);
        const buffer = args.buffer;
        if (args.length === 0)
          return { __proto__: null, bytesRead: args.length, buffer };
        const bytesRead = await (0, util_1.promisify)(this.fs, "read")(this.fd, buffer, args.offset, args.length, args.position);
        return { __proto__: null, bytesRead, buffer };
      }
      async readv(buffers, position) {
        assertOpen(this.fd, "readv");
        const bytesRead = await (0, util_1.promisify)(this.fs, "readv")(this.fd, buffers, position ?? null);
        return { __proto__: null, bytesRead, buffers };
      }
      readFile(options) {
        return (0, util_1.promisify)(this.fs, "readFile")(this.fd, options);
      }
      stat(options) {
        return (0, util_1.promisify)(this.fs, "fstat")(this.fd, options);
      }
      sync() {
        return (0, util_1.promisify)(this.fs, "fsync")(this.fd);
      }
      truncate(len) {
        return (0, util_1.promisify)(this.fs, "ftruncate")(this.fd, len);
      }
      utimes(atime, mtime) {
        return (0, util_1.promisify)(this.fs, "futimes")(this.fd, atime, mtime);
      }
      async write(data, offsetOrOptions, lengthOrEncoding, position) {
        assertOpen(this.fd, "write");
        const args = (0, readWriteArgs_1.getHandleWriteArgs)(data, offsetOrOptions, lengthOrEncoding, position);
        if (!args)
          return { __proto__: null, bytesWritten: 0, buffer: data };
        const bytesWritten = await (0, util_1.promisify)(this.fs, "write")(this.fd, args.buffer, args.offset, args.length, args.position);
        return { __proto__: null, bytesWritten, buffer: data };
      }
      async writev(buffers, position) {
        assertOpen(this.fd, "writev");
        const bytesWritten = await (0, util_1.promisify)(this.fs, "writev")(this.fd, buffers, position ?? null);
        return { __proto__: null, bytesWritten, buffers };
      }
      writeFile(data, options) {
        return (0, util_1.promisify)(this.fs, "writeFile")(this.fd, data, options);
      }
      // Implement Symbol.asyncDispose if available (ES2023+)
      async [Symbol.asyncDispose]() {
        await this.close();
      }
      ref() {
        this.refs++;
      }
      unref() {
        this.refs--;
        if (this.refs === 0) {
          this.fd = -1;
          if (this.closeResolve) {
            (0, util_1.promisify)(this.fs, "close")(this.fd).then(this.closeResolve, this.closeReject);
          }
        }
      }
    };
    exports.FileHandle = FileHandle;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-builtins/lib/util.js
var require_util3 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node-builtins/lib/util.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.inherits = inherits;
    exports.promisify = promisify;
    exports.inspect = inspect;
    exports.format = format;
    function inherits(ctor, superCtor) {
      if (ctor === void 0 || ctor === null) {
        throw new TypeError("The constructor to inherit from is not defined");
      }
      if (superCtor === void 0 || superCtor === null) {
        throw new TypeError("The super constructor to inherit from is not defined");
      }
      ctor.super_ = superCtor;
      ctor.prototype = Object.create(superCtor.prototype, {
        constructor: {
          value: ctor,
          enumerable: false,
          writable: true,
          configurable: true
        }
      });
    }
    function promisify(fn) {
      if (typeof fn !== "function") {
        throw new TypeError('The "original" argument must be of type function');
      }
      return function(...args) {
        return new Promise((resolve, reject) => {
          fn.call(this, ...args, (err, result) => {
            if (err) {
              reject(err);
            } else {
              resolve(result);
            }
          });
        });
      };
    }
    function inspect(value) {
      if (value === null)
        return "null";
      if (value === void 0)
        return "undefined";
      if (typeof value === "string")
        return `'${value}'`;
      if (typeof value === "number" || typeof value === "boolean")
        return String(value);
      if (Array.isArray(value)) {
        const items = value.map((item) => inspect(item)).join(", ");
        return `[ ${items} ]`;
      }
      if (typeof value === "object") {
        const entries = Object.entries(value).map(([key, val]) => `${key}: ${inspect(val)}`).join(", ");
        return `{ ${entries} }`;
      }
      return String(value);
    }
    function format(template, ...args) {
      if (args.length === 0)
        return template;
      let result = template;
      let argIndex = 0;
      result = result.replace(/%[sdj%]/g, (match) => {
        if (argIndex >= args.length)
          return match;
        const arg = args[argIndex++];
        switch (match) {
          case "%s":
            return String(arg);
          case "%d":
            return Number(arg).toString();
          case "%j":
            try {
              return JSON.stringify(arg);
            } catch {
              return "[Circular]";
            }
          case "%%":
            return "%";
          default:
            return match;
        }
      });
      while (argIndex < args.length) {
        result += " " + String(args[argIndex++]);
      }
      return result;
    }
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/cp.js
var require_cp = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/cp.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.cpAsync = exports.cpSync = exports.copyFileCore = exports.getCpOptions = exports.getValidCopyFileMode = void 0;
    var path_1 = require_path();
    var fs_node_utils_1 = require_lib2();
    var fs_core_1 = require_lib3();
    var argErrors_1 = require_argErrors();
    var validators_1 = require_validators();
    var pathResolve = path_1.posix.resolve;
    var { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, COPYFILE_EXCL, COPYFILE_FICLONE_FORCE } = fs_node_utils_1.constants;
    var PREFIX = {
      ERR_FS_CP_DIR_TO_NON_DIR: "Cannot overwrite non-directory with directory",
      ERR_FS_CP_EEXIST: "Target already exists",
      ERR_FS_CP_EINVAL: "Invalid src or dest",
      ERR_FS_CP_FIFO_PIPE: "Cannot copy a FIFO pipe",
      ERR_FS_CP_NON_DIR_TO_DIR: "Cannot overwrite directory with non-directory",
      ERR_FS_CP_SOCKET: "Cannot copy a socket file",
      ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY: "Cannot overwrite symlink in subdirectory of self",
      ERR_FS_CP_UNKNOWN: "Cannot copy an unknown file type",
      ERR_FS_EISDIR: "Path is a directory"
    };
    var cpSystemError = (code, message, path3, errno2, uv) => new fs_core_1.SystemError(code, PREFIX[code], { code: uv, message, path: path3, syscall: "cp", errno: errno2 });
    var cpCodeError = (code, message) => (0, argErrors_1.withNativeCode)(new Error(message), code);
    var invalidFilterReturn = (value) => (0, argErrors_1.withCode)(new TypeError('Expected boolean to be returned from the "filter" function but got an instance of Promise.'), "ERR_INVALID_RETURN_VALUE");
    var asCopyfileError = (error, src, dest) => error && typeof error.code === "string" && typeof error.syscall === "string" ? (0, fs_core_1.createError)(error.code, "copyfile", src, dest) : error;
    var getValidCpMode = (mode) => {
      if (mode === null || mode === void 0)
        return 0;
      (0, validators_1.validateInteger)(mode, "mode", 0, 7);
      return mode;
    };
    var getValidCopyFileMode = (mode) => {
      if (mode === null || mode === void 0)
        return 0;
      if (typeof mode !== "number")
        throw (0, argErrors_1.withNativeCode)(new TypeError("mode must be int32 or null/undefined"), "ERR_INVALID_ARG_TYPE");
      if (!Number.isFinite(mode))
        throw (0, argErrors_1.withNativeCode)(new RangeError("mode is out of range"), "ERR_OUT_OF_RANGE");
      const truncated = Math.trunc(mode);
      if (truncated < 0 || truncated > 7)
        throw (0, argErrors_1.withNativeCode)(new RangeError("mode is out of range: >= 0 && <= 7"), "ERR_OUT_OF_RANGE");
      return truncated;
    };
    exports.getValidCopyFileMode = getValidCopyFileMode;
    var CP_DEFAULTS = {
      dereference: false,
      errorOnExist: false,
      filter: void 0,
      force: true,
      mode: 0,
      preserveTimestamps: false,
      recursive: false,
      verbatimSymlinks: false
    };
    var getCpOptions = (options) => {
      if (options === void 0)
        return { ...CP_DEFAULTS };
      (0, validators_1.validateObject)(options, "options");
      const resolved = { ...CP_DEFAULTS, ...options };
      (0, validators_1.validateBoolean)(resolved.dereference, "options.dereference");
      (0, validators_1.validateBoolean)(resolved.errorOnExist, "options.errorOnExist");
      (0, validators_1.validateBoolean)(resolved.force, "options.force");
      (0, validators_1.validateBoolean)(resolved.preserveTimestamps, "options.preserveTimestamps");
      (0, validators_1.validateBoolean)(resolved.recursive, "options.recursive");
      (0, validators_1.validateBoolean)(resolved.verbatimSymlinks, "options.verbatimSymlinks");
      resolved.mode = getValidCpMode(options.mode);
      if (resolved.dereference === true && resolved.verbatimSymlinks === true)
        throw (0, argErrors_1.withCode)(new TypeError('Option "dereference" cannot be used in combination with option "verbatimSymlinks"'), "ERR_INCOMPATIBLE_OPTION_PAIR");
      if (resolved.filter !== void 0)
        (0, validators_1.validateFunction)(resolved.filter, "options.filter");
      return resolved;
    };
    exports.getCpOptions = getCpOptions;
    var isPromise = (value) => !!value && (typeof value === "object" || typeof value === "function") && typeof value.then === "function";
    var copyFileCore = (core, src, dest, flags) => {
      let srcFd = -1;
      let destFd = -1;
      let copied = false;
      try {
        srcFd = core.open(src, O_RDONLY, 0);
        const srcNode = core.getFileByFdOrThrow(srcFd, "copyfile").node;
        const srcMode = srcNode.mode;
        const excl = !!(flags & COPYFILE_EXCL);
        destFd = core.open(dest, excl ? O_WRONLY | O_CREAT | O_EXCL : O_WRONLY | O_CREAT, 438);
        const destNode = core.getFileByFdOrThrow(destFd, "copyfile").node;
        if (!excl) {
          if (destNode === srcNode) {
            copied = true;
            return;
          }
          core.ftruncate(destFd, 0);
        }
        core.fchmod(destFd, srcMode);
        if (flags & COPYFILE_FICLONE_FORCE)
          throw (0, fs_core_1.createError)("ENOSYS", "copyfile", src, dest);
        if (srcNode.isDirectory())
          throw (0, fs_core_1.createError)("EISDIR", "copyfile", src, dest);
        const size = srcNode.getSize();
        if (size > 0)
          core.write(destFd, srcNode.getBuffer(), 0, size, 0);
        copied = true;
      } catch (error) {
        throw asCopyfileError(error, src, dest);
      } finally {
        if (srcFd >= 0)
          core.close(srcFd);
        if (destFd >= 0) {
          core.close(destFd);
          if (!copied)
            try {
              core.unlink(dest);
            } catch {
            }
        }
      }
    };
    exports.copyFileCore = copyFileCore;
    var toParts = (path3) => {
      const raw = pathResolve(path3).split("/");
      const parts = [];
      for (let i = 0; i < raw.length; i++)
        if (raw[i])
          parts.push(raw[i]);
      return parts;
    };
    var isSrcSubdir = (src, dest) => {
      const srcArr = toParts(src);
      const destArr = toParts(dest);
      const length = srcArr.length;
      if (length > destArr.length)
        return false;
      for (let i = 0; i < length; i++)
        if (destArr[i] !== srcArr[i])
          return false;
      return true;
    };
    var areIdentical = (srcStat, destStat) => srcStat.ino === destStat.ino && srcStat.dev === destStat.dev;
    var statOf = (vol, path3, dereference) => dereference ? vol.statSync(path3) : vol.lstatSync(path3);
    var statOrNull = (vol, path3, dereference) => dereference ? vol.statSync(path3, { throwIfNoEntry: false }) : vol.lstatSync(path3, { throwIfNoEntry: false });
    var readEntries = (vol, dir) => {
      try {
        return vol.readdirSync(dir);
      } catch (error) {
        const code = error.code;
        throw code ? (0, fs_core_1.createError)(code, "opendir", dir) : error;
      }
    };
    var isDirectory = (vol, path3) => {
      const stats = vol.statSync(path3, { throwIfNoEntry: false });
      return !!stats && stats.isDirectory();
    };
    var setDestMode = (vol, dest, srcMode) => {
      vol.chmodSync(dest, Number(srcMode));
    };
    var setDestTimestamps = (vol, src, dest) => {
      const updated = vol.statSync(src);
      vol.utimesSync(dest, updated.atime, updated.mtime);
    };
    var resolveLinkTarget = (vol, src, verbatimSymlinks) => {
      const target = String(vol.readlinkSync(src));
      return !verbatimSymlinks && target[0] !== "/" ? pathResolve((0, fs_node_utils_1.pathDirname)(src), target) : target;
    };
    var identicalPaths = (vol, a, b) => {
      try {
        const statA = vol.statSync(a, { throwIfNoEntry: false });
        if (!statA)
          return false;
        const statB = vol.statSync(b, { throwIfNoEntry: false });
        return !!statB && areIdentical(statA, statB);
      } catch {
        return false;
      }
    };
    var srcAliasesAncestor = (vol, srcStat, srcParent, destParent) => {
      for (let ancestor = destParent; ancestor !== srcParent && ancestor !== "/"; ancestor = (0, fs_node_utils_1.pathDirname)(ancestor)) {
        let stat;
        try {
          stat = vol.statSync(ancestor, { throwIfNoEntry: false });
        } catch {
          return false;
        }
        if (!stat)
          continue;
        if (!stat.isDirectory())
          return false;
        if (areIdentical(srcStat, stat))
          return true;
      }
      return false;
    };
    var checkPathsSync = (vol, src, dest, dereference, recursive) => {
      let srcStat;
      try {
        srcStat = statOf(vol, src, !dereference);
      } catch (error) {
        const code = error.code;
        throw code ? (0, fs_core_1.createError)(code, dereference ? "stat" : "lstat", src) : error;
      }
      let destStat;
      try {
        destStat = statOf(vol, dest, dereference);
      } catch {
      }
      const srcIsDir = srcStat.isDirectory() || dereference && srcStat.isSymbolicLink();
      const srcPath = pathResolve(src);
      const destPath = pathResolve(dest);
      if (destStat) {
        if (identicalPaths(vol, srcPath, destPath))
          throw cpCodeError("ERR_FS_CP_EINVAL", "src and dest cannot be the same " + destPath);
        const destIsDir = destStat.isDirectory();
        if (srcIsDir && !destIsDir)
          throw cpCodeError("ERR_FS_CP_DIR_TO_NON_DIR", "Cannot overwrite non-directory " + destPath + " with directory " + srcPath);
        if (!srcIsDir && destIsDir)
          throw cpCodeError("ERR_FS_CP_NON_DIR_TO_DIR", "Cannot overwrite directory " + destPath + " with non-directory " + srcPath);
      }
      const srcPrefix = srcPath === "/" ? srcPath : srcPath + "/";
      if (srcIsDir && destPath.startsWith(srcPrefix))
        throw cpCodeError("ERR_FS_CP_EINVAL", "Cannot copy " + srcPrefix + " to a subdirectory of self " + destPath);
      const destParent = (0, fs_node_utils_1.pathDirname)(destPath);
      const srcParent = (0, fs_node_utils_1.pathDirname)(srcPath);
      if (srcParent !== destParent && destParent !== "/" && identicalPaths(vol, srcPath, destParent))
        throw cpCodeError("ERR_FS_CP_EINVAL", "Cannot copy " + srcPrefix + " to a subdirectory of self " + destPath);
      if (recursive && srcIsDir) {
        const copyStat = statOrNull(vol, src, dereference);
        const followed = dereference ? copyStat : srcStat;
        if (copyStat && followed && copyStat.isDirectory() && srcAliasesAncestor(vol, followed, srcParent, destParent))
          throw cpCodeError("ERR_FS_CP_EINVAL", "Cannot copy " + srcPrefix + " to a subdirectory of self " + destPath);
      }
      if (srcIsDir && !recursive)
        throw cpCodeError("ERR_FS_EISDIR", "Recursive option not enabled, cannot copy a directory: " + srcPrefix);
      if (srcStat.isSocket())
        throw cpCodeError("ERR_FS_CP_SOCKET", "Cannot copy a socket file: " + destPath);
      if (srcStat.isFIFO())
        throw cpCodeError("ERR_FS_CP_FIFO_PIPE", "Cannot copy a FIFO pipe: " + destPath);
      try {
        if (!destStat || !vol.existsSync(destParent))
          vol.mkdirSync(destParent, { recursive: true });
      } catch {
      }
    };
    var filterSync = (filter, src, dest) => {
      const shouldCopy = filter(src, dest);
      if (isPromise(shouldCopy))
        throw invalidFilterReturn(shouldCopy);
      return !!shouldCopy;
    };
    var cpSync = (vol, src, dest, options) => {
      const filter = options.filter;
      if (filter && !filterSync(filter, src, dest))
        return;
      checkPathsSync(vol, src, dest, options.dereference, options.recursive);
      getStatsSync(vol, src, dest, options);
    };
    exports.cpSync = cpSync;
    var getStatsSync = (vol, src, dest, options) => {
      const dereference = options.dereference;
      const srcStat = statOf(vol, src, dereference);
      const destStat = statOrNull(vol, dest, dereference);
      if (srcStat.isDirectory() && options.recursive)
        return onDirSync(srcStat, destStat, vol, src, dest, options);
      if (srcStat.isFile() || srcStat.isCharacterDevice() || srcStat.isBlockDevice())
        return onFileSync(srcStat, destStat, vol, src, dest, options);
      if (srcStat.isSymbolicLink())
        return onLinkSync(destStat, vol, src, dest, options.verbatimSymlinks);
    };
    var onFileSync = (srcStat, destStat, vol, src, dest, options) => {
      if (destStat) {
        if (options.force)
          vol.unlinkSync(dest);
        else if (options.errorOnExist)
          throw cpSystemError("ERR_FS_CP_EEXIST", dest + " already exists", dest, 17, "EEXIST");
        else
          return;
      }
      (0, exports.copyFileCore)(vol._core, src, dest, options.mode);
      const srcMode = Number(srcStat.mode);
      setDestMode(vol, dest, srcMode);
      if (options.preserveTimestamps)
        setDestTimestamps(vol, src, dest);
    };
    var onDirSync = (srcStat, destStat, vol, src, dest, options) => {
      if (!destStat)
        copyDirSync(vol, src, dest, options, true, Number(srcStat.mode));
      else
        copyDirSync(vol, src, dest, options, false, void 0);
    };
    var copyDirSync = (vol, src, dest, options, mkDir, srcMode) => {
      if (mkDir)
        vol.mkdirSync(dest);
      try {
        const entries = readEntries(vol, src);
        const filter = options.filter;
        for (let i = 0; i < entries.length; i++) {
          const name = entries[i];
          const srcItem = (0, fs_node_utils_1.pathJoin)(src, name);
          const destItem = (0, fs_node_utils_1.pathJoin)(dest, name);
          if (filter && !filterSync(filter, srcItem, destItem))
            continue;
          getStatsSync(vol, srcItem, destItem, options);
        }
      } finally {
        if (srcMode !== void 0)
          setDestMode(vol, dest, srcMode);
      }
    };
    var onLinkSync = (destStat, vol, src, dest, verbatimSymlinks) => {
      const resolvedSrc = resolveLinkTarget(vol, src, verbatimSymlinks);
      if (!destStat) {
        vol.symlinkSync(resolvedSrc, dest);
        return;
      }
      let resolvedDest;
      try {
        resolvedDest = String(vol.readlinkSync(dest));
      } catch (error) {
        if (error.code === "EINVAL") {
          vol.symlinkSync(resolvedSrc, dest);
          return;
        }
        throw error;
      }
      if (resolvedDest[0] !== "/")
        resolvedDest = pathResolve((0, fs_node_utils_1.pathDirname)(dest), resolvedDest);
      if (isDirectory(vol, src) && isSrcSubdir(resolvedSrc, resolvedDest))
        throw cpCodeError("ERR_FS_CP_EINVAL", "Cannot copy " + resolvedSrc + " to a subdirectory of self " + resolvedDest);
      if (isDirectory(vol, dest) && isSrcSubdir(resolvedDest, resolvedSrc))
        throw cpCodeError("ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY", "cannot overwrite " + resolvedDest + " with " + resolvedSrc);
      vol.unlinkSync(dest);
      vol.symlinkSync(resolvedSrc, dest);
    };
    var cpAsync = async (vol, src, dest, options) => {
      const stats = await checkPaths(vol, src, dest, options);
      if (!stats)
        return;
      checkParentPaths(vol, src, stats.srcStat, dest, options.recursive);
      const destParent = (0, fs_node_utils_1.pathDirname)(dest);
      if (!vol.existsSync(destParent))
        vol.mkdirSync(destParent, { recursive: true });
      await getStatsForCopy(vol, stats.destStat, src, dest, options);
    };
    exports.cpAsync = cpAsync;
    var checkPaths = async (vol, src, dest, options) => {
      const filter = options.filter;
      if (filter && !await filter(src, dest))
        return void 0;
      const dereference = options.dereference;
      const srcStat = statOf(vol, src, dereference);
      const destStat = statOrNull(vol, dest, dereference);
      if (destStat) {
        if (areIdentical(srcStat, destStat))
          throw cpSystemError("ERR_FS_CP_EINVAL", "src and dest cannot be the same", dest, 22, "EINVAL");
        if (srcStat.isDirectory() && !destStat.isDirectory())
          throw cpSystemError("ERR_FS_CP_DIR_TO_NON_DIR", "cannot overwrite non-directory " + dest + " with directory " + src, dest, 21, "EISDIR");
        if (!srcStat.isDirectory() && destStat.isDirectory())
          throw cpSystemError("ERR_FS_CP_NON_DIR_TO_DIR", "cannot overwrite directory " + dest + " with non-directory " + src, dest, 20, "ENOTDIR");
      }
      if (srcStat.isDirectory() && isSrcSubdir(src, dest))
        throw cpSystemError("ERR_FS_CP_EINVAL", "cannot copy " + src + " to a subdirectory of self " + dest, dest, 22, "EINVAL");
      return { srcStat, destStat };
    };
    var checkParentPaths = (vol, src, srcStat, dest, recursive) => {
      const srcParent = pathResolve((0, fs_node_utils_1.pathDirname)(src));
      const skipMissing = recursive && srcStat.isDirectory();
      let at = dest;
      for (let parent = pathResolve((0, fs_node_utils_1.pathDirname)(dest)); parent !== srcParent && parent !== "/"; at = parent, parent = (0, fs_node_utils_1.pathDirname)(parent)) {
        const parentStat = vol.statSync(parent, { throwIfNoEntry: false });
        if (!parentStat) {
          if (skipMissing)
            continue;
          return;
        }
        if (areIdentical(srcStat, parentStat))
          throw cpSystemError("ERR_FS_CP_EINVAL", "cannot copy " + src + " to a subdirectory of self " + at, at, 22, "EINVAL");
      }
    };
    var getStatsForCopy = async (vol, destStat, src, dest, options) => {
      const srcStat = statOf(vol, src, options.dereference);
      if (srcStat.isDirectory() && options.recursive)
        return onDir(vol, srcStat, destStat, src, dest, options);
      if (srcStat.isDirectory())
        throw cpSystemError("ERR_FS_EISDIR", src + " is a directory (not copied)", src, 21, "EISDIR");
      if (srcStat.isFile() || srcStat.isCharacterDevice() || srcStat.isBlockDevice())
        return onFile(vol, srcStat, destStat, src, dest, options);
      if (srcStat.isSymbolicLink())
        return onLink(vol, destStat, src, dest, options);
      if (srcStat.isSocket())
        throw cpSystemError("ERR_FS_CP_SOCKET", "cannot copy a socket file: " + dest, dest, 22, "EINVAL");
      if (srcStat.isFIFO())
        throw cpSystemError("ERR_FS_CP_FIFO_PIPE", "cannot copy a FIFO pipe: " + dest, dest, 22, "EINVAL");
      throw cpSystemError("ERR_FS_CP_UNKNOWN", "cannot copy an unknown file type: " + dest, dest, 22, "EINVAL");
    };
    var onFile = async (vol, srcStat, destStat, src, dest, options) => {
      if (destStat) {
        if (options.force)
          vol.unlinkSync(dest);
        else if (options.errorOnExist)
          throw cpSystemError("ERR_FS_CP_EEXIST", dest + " already exists", dest, 17, "EEXIST");
        else
          return;
      }
      (0, exports.copyFileCore)(vol._core, src, dest, options.mode);
      const srcMode = Number(srcStat.mode);
      setDestMode(vol, dest, srcMode);
      if (options.preserveTimestamps)
        setDestTimestamps(vol, src, dest);
    };
    var onDir = async (vol, srcStat, destStat, src, dest, options) => {
      if (!destStat) {
        vol.mkdirSync(dest);
        await copyDir(vol, src, dest, options);
        setDestMode(vol, dest, Number(srcStat.mode));
        return;
      }
      if (options.errorOnExist && !options.force)
        throw cpSystemError("ERR_FS_CP_EEXIST", dest + " already exists", dest, 17, "EEXIST");
      await copyDir(vol, src, dest, options);
    };
    var copyDir = async (vol, src, dest, options) => {
      const entries = readEntries(vol, src);
      for (let i = 0; i < entries.length; i++) {
        const name = entries[i];
        const srcItem = (0, fs_node_utils_1.pathJoin)(src, name);
        const destItem = (0, fs_node_utils_1.pathJoin)(dest, name);
        const checked = await checkPaths(vol, srcItem, destItem, options);
        if (checked)
          await getStatsForCopy(vol, checked.destStat, srcItem, destItem, options);
      }
    };
    var onLink = async (vol, destStat, src, dest, options) => {
      const resolvedSrc = resolveLinkTarget(vol, src, options.verbatimSymlinks);
      if (!destStat) {
        vol.symlinkSync(resolvedSrc, dest);
        return;
      }
      let resolvedDest;
      try {
        resolvedDest = String(vol.readlinkSync(dest));
      } catch (error) {
        if (error.code === "EINVAL") {
          vol.symlinkSync(resolvedSrc, dest);
          return;
        }
        throw error;
      }
      if (resolvedDest[0] !== "/")
        resolvedDest = pathResolve((0, fs_node_utils_1.pathDirname)(dest), resolvedDest);
      if (isDirectory(vol, src) && isSrcSubdir(resolvedSrc, resolvedDest))
        throw cpSystemError("ERR_FS_CP_EINVAL", "cannot copy " + resolvedSrc + " to a subdirectory of self " + resolvedDest, dest, 22, "EINVAL");
      if (statOf(vol, src, true).isDirectory() && isSrcSubdir(resolvedDest, resolvedSrc))
        throw cpSystemError("ERR_FS_CP_SYMLINK_TO_SUBDIRECTORY", "cannot overwrite " + resolvedDest + " with " + resolvedSrc, dest, 22, "EINVAL");
      vol.unlinkSync(dest);
      vol.symlinkSync(resolvedSrc, dest);
    };
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/FsPromises.js
var require_FsPromises = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/FsPromises.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.FsPromises = void 0;
    var util_1 = require_util2();
    var cp_1 = require_cp();
    var glob_1 = require_glob();
    var fs_node_utils_1 = require_lib2();
    var newAbortError = (signal) => {
      const error = new Error("The operation was aborted");
      error.name = "AbortError";
      error.code = "ABORT_ERR";
      error.cause = signal.reason;
      return error;
    };
    var FSWatchAsyncIterator = class {
      constructor(fs2, path3, options = {}) {
        this.fs = fs2;
        this.path = path3;
        this.options = options;
        this.eventQueue = [];
        this.resolveQueue = [];
        this.finished = false;
        this.maxQueue = options.maxQueue || 2048;
        const overflow = options.overflow || "ignore";
        if (overflow !== "ignore" && overflow !== "error" && overflow !== "throw")
          throw new TypeError(`The argument 'options.overflow' must be one of: 'ignore', 'error'. Received '${overflow}'`);
        this.overflow = overflow === "throw" ? "error" : overflow;
        const signal = options.signal;
        if (signal) {
          if (signal.aborted) {
            this.finish(newAbortError(signal));
            return;
          }
          this.onAbort = () => this.finish(newAbortError(signal));
          signal.addEventListener("abort", this.onAbort);
        }
        this.startWatching();
      }
      startWatching() {
        const { signal, ...watchOptions } = this.options;
        try {
          this.watcher = this.fs.watch(this.path, watchOptions, (eventType, filename) => {
            this.enqueueEvent({ eventType, filename });
          });
        } catch (error) {
          this.finish();
          throw error;
        }
      }
      enqueueEvent(event) {
        if (this.finished)
          return;
        if (this.eventQueue.length >= this.maxQueue) {
          if (this.overflow === "error") {
            const error = new Error(`Watch queue overflow: more than ${this.maxQueue} events queued`);
            error.code = "ERR_FS_WATCH_QUEUE_OVERFLOW";
            this.finish(error);
          } else if (typeof process !== "undefined" && typeof process.emitWarning === "function") {
            process.emitWarning("fs.watch maxQueue exceeded");
          }
          return;
        }
        this.eventQueue.push(event);
        if (this.resolveQueue.length > 0) {
          const { resolve } = this.resolveQueue.shift();
          const nextEvent = this.eventQueue.shift();
          resolve({ value: nextEvent, done: false });
        }
      }
      finish(error) {
        if (this.finished)
          return;
        this.finished = true;
        this.error = error;
        if (error)
          this.eventQueue.length = 0;
        if (this.onAbort) {
          this.options.signal.removeEventListener("abort", this.onAbort);
          this.onAbort = void 0;
        }
        if (this.watcher) {
          this.watcher.close();
          this.watcher = null;
        }
        const delivered = error && this.resolveQueue.length > 0;
        while (this.resolveQueue.length > 0) {
          const { resolve, reject } = this.resolveQueue.shift();
          if (error) {
            reject(error);
          } else {
            resolve({ value: void 0, done: true });
          }
        }
        if (delivered)
          this.error = void 0;
      }
      async next() {
        if (this.error) {
          const error = this.error;
          this.error = void 0;
          throw error;
        }
        if (this.finished) {
          return { value: void 0, done: true };
        }
        if (this.eventQueue.length > 0) {
          const event = this.eventQueue.shift();
          return { value: event, done: false };
        }
        return new Promise((resolve, reject) => {
          this.resolveQueue.push({ resolve, reject });
        });
      }
      async return() {
        this.finish();
        return { value: void 0, done: true };
      }
      async throw(error) {
        this.finish(error);
        throw error;
      }
      [Symbol.asyncIterator]() {
        return this;
      }
    };
    var FsPromises = class {
      constructor(fs2, FileHandle) {
        this.fs = fs2;
        this.FileHandle = FileHandle;
        this.constants = fs_node_utils_1.constants;
        this.cp = (src, dest, options) => new Promise((resolve, reject) => {
          this.fs.cp(src, dest, (0, cp_1.getCpOptions)(options), (error) => error ? reject(error) : resolve());
        });
        this.copyFile = (src, dest, mode) => new Promise((resolve, reject) => {
          this.fs.copyFile(src, dest, mode, (error) => error ? reject(error) : resolve());
        });
        this.opendir = (0, util_1.promisify)(this.fs, "opendir");
        this.statfs = (0, util_1.promisify)(this.fs, "statfs");
        this.lutimes = (0, util_1.promisify)(this.fs, "lutimes");
        this.glob = (pattern, options) => (0, glob_1.glob)(this.fs, pattern, options);
        this.access = (0, util_1.promisify)(this.fs, "access");
        this.chmod = (0, util_1.promisify)(this.fs, "chmod");
        this.chown = (0, util_1.promisify)(this.fs, "chown");
        this.lchmod = (0, util_1.promisify)(this.fs, "lchmod");
        this.lchown = (0, util_1.promisify)(this.fs, "lchown");
        this.link = (0, util_1.promisify)(this.fs, "link");
        this.lstat = (0, util_1.promisify)(this.fs, "lstat");
        this.mkdir = (0, util_1.promisify)(this.fs, "mkdir");
        this.mkdtemp = (0, util_1.promisify)(this.fs, "mkdtemp");
        this.readdir = (0, util_1.promisify)(this.fs, "readdir");
        this.readlink = (0, util_1.promisify)(this.fs, "readlink");
        this.realpath = (0, util_1.promisify)(this.fs, "realpath");
        this.rename = (0, util_1.promisify)(this.fs, "rename");
        this.rmdir = (0, util_1.promisify)(this.fs, "rmdir");
        this.rm = (0, util_1.promisify)(this.fs, "rm");
        this.stat = (0, util_1.promisify)(this.fs, "stat");
        this.symlink = (0, util_1.promisify)(this.fs, "symlink");
        this.truncate = (0, util_1.promisify)(this.fs, "truncate");
        this.unlink = (0, util_1.promisify)(this.fs, "unlink");
        this.utimes = (0, util_1.promisify)(this.fs, "utimes");
        this.readFile = (id, options) => {
          return (0, util_1.promisify)(this.fs, "readFile")(id instanceof this.FileHandle ? id.fd : id, options);
        };
        this.appendFile = (path3, data, options) => {
          return (0, util_1.promisify)(this.fs, "appendFile")(path3 instanceof this.FileHandle ? path3.fd : path3, data, options);
        };
        this.open = (path3, flags = "r", mode) => {
          return (0, util_1.promisify)(this.fs, "open", (fd) => new this.FileHandle(this.fs, fd))(path3, flags, mode);
        };
        this.writeFile = (id, data, options) => {
          const dataPromise = (0, util_1.isReadableStream)(data) ? (0, util_1.streamToBuffer)(data) : Promise.resolve(data);
          return dataPromise.then((data2) => (0, util_1.promisify)(this.fs, "writeFile")(id instanceof this.FileHandle ? id.fd : id, data2, options));
        };
        this.watch = (filename, options) => {
          const watchOptions = typeof options === "string" ? { encoding: options } : options || {};
          return new FSWatchAsyncIterator(this.fs, filename, watchOptions);
        };
      }
    };
    exports.FsPromises = FsPromises;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/tree-dump/lib/printTree.js
var require_printTree = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/tree-dump/lib/printTree.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.printTree = void 0;
    var printTree = (tab = "", children) => {
      let str = "";
      let last = children.length - 1;
      for (; last >= 0; last--)
        if (children[last])
          break;
      for (let i = 0; i <= last; i++) {
        const fn = children[i];
        if (!fn)
          continue;
        const isLast = i === last;
        const child = fn(tab + (isLast ? " " : "\u2502") + "  ");
        const branch = child ? isLast ? "\u2514\u2500" : "\u251C\u2500" : "\u2502";
        str += "\n" + tab + branch + (child ? " " + child : "");
      }
      return str;
    };
    exports.printTree = printTree;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/tree-dump/lib/printBinary.js
var require_printBinary = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/tree-dump/lib/printBinary.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.printBinary = void 0;
    var printBinary = (tab = "", children) => {
      const left = children[0], right = children[1];
      let str = "";
      if (left)
        str += "\n" + tab + "\u2190 " + left(tab + "  ");
      if (right)
        str += "\n" + tab + "\u2192 " + right(tab + "  ");
      return str;
    };
    exports.printBinary = printBinary;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/tree-dump/lib/printJson.js
var require_printJson = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/tree-dump/lib/printJson.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.printJson = void 0;
    var printJson = (tab = "", json, space = 2) => (JSON.stringify(json, null, space) || "nil").split("\n").join("\n" + tab);
    exports.printJson = printJson;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/tree-dump/lib/index.js
var require_lib4 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/tree-dump/lib/index.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    var tslib_1 = (init_tslib_es6(), __toCommonJS(tslib_es6_exports));
    tslib_1.__exportStar(require_printTree(), exports);
    tslib_1.__exportStar(require_printBinary(), exports);
    tslib_1.__exportStar(require_printJson(), exports);
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-print/lib/index.js
var require_lib5 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-print/lib/index.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.toTreeSync = void 0;
    var tree_dump_1 = require_lib4();
    var fs_node_utils_1 = require_lib2();
    var toTreeSync = (fs2, opts = {}) => {
      const separator = opts.separator || "/";
      let dir = opts.dir || separator;
      if (dir[dir.length - 1] !== separator)
        dir += separator;
      const tab = opts.tab || "";
      const depth = opts.depth ?? 10;
      const sort = opts.sort ?? true;
      let subtree = " (...)";
      if (depth > 0) {
        const list = fs2.readdirSync(dir, { withFileTypes: true });
        if (sort) {
          list.sort((a, b) => {
            if (a.isDirectory() && b.isDirectory()) {
              return a.name.toString().localeCompare(b.name.toString());
            } else if (a.isDirectory()) {
              return -1;
            } else if (b.isDirectory()) {
              return 1;
            } else {
              return a.name.toString().localeCompare(b.name.toString());
            }
          });
        }
        subtree = (0, tree_dump_1.printTree)(tab, list.map((entry) => (tab2) => {
          if (entry.isDirectory()) {
            return (0, exports.toTreeSync)(fs2, { dir: dir + entry.name, depth: depth - 1, tab: tab2 });
          } else if (entry.isSymbolicLink()) {
            return "" + entry.name + " \u2192 " + fs2.readlinkSync(dir + entry.name);
          } else {
            return "" + entry.name;
          }
        }));
      }
      const base = (0, fs_node_utils_1.basename)(dir, separator) + separator;
      return base + subtree;
    };
    exports.toTreeSync = toTreeSync;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/lib/constants.js
var require_constants3 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/lib/constants.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/Slice.js
var require_Slice = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/Slice.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.Slice = void 0;
    var Slice = class {
      constructor(uint8, view, start, end) {
        this.uint8 = uint8;
        this.view = view;
        this.start = start;
        this.end = end;
      }
      subarray() {
        return this.uint8.subarray(this.start, this.end);
      }
    };
    exports.Slice = Slice;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/Writer.js
var require_Writer = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/Writer.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.Writer = void 0;
    var Slice_1 = require_Slice();
    var EMPTY_UINT8 = new Uint8Array([]);
    var EMPTY_VIEW = new DataView(EMPTY_UINT8.buffer);
    var hasBuffer = typeof import_buffer.Buffer === "function";
    var utf8Write = hasBuffer ? import_buffer.Buffer.prototype.utf8Write : null;
    var from = hasBuffer ? import_buffer.Buffer.from : null;
    var textEncoder2 = typeof TextEncoder !== "undefined" ? new TextEncoder() : null;
    var Writer2 = class {
      /**
       * @param allocSize Number of bytes to allocate at a time when buffer ends.
       */
      constructor(allocSize = 64 * 1024) {
        this.allocSize = allocSize;
        this.view = EMPTY_VIEW;
        this.x0 = 0;
        this.x = 0;
        this.uint8 = new Uint8Array(allocSize);
        this.size = allocSize;
        this.view = new DataView(this.uint8.buffer);
      }
      /** @ignore */
      grow(size) {
        const x0 = this.x0;
        const x = this.x;
        const oldUint8 = this.uint8;
        const newUint8 = new Uint8Array(size);
        const view = new DataView(newUint8.buffer);
        const activeSlice = oldUint8.subarray(x0, x);
        newUint8.set(activeSlice, 0);
        this.x = x - x0;
        this.x0 = 0;
        this.uint8 = newUint8;
        this.size = size;
        this.view = view;
      }
      /**
       * Make sure the internal buffer has enough space to write the specified number
       * of bytes, otherwise resize the internal buffer to accommodate for more size.
       *
       * @param capacity Number of bytes.
       */
      ensureCapacity(capacity) {
        const byteLength = this.size;
        const remaining = byteLength - this.x;
        if (remaining < capacity) {
          const total = byteLength - this.x0;
          const required = capacity - remaining;
          const totalRequired = total + required;
          this.grow(totalRequired <= this.allocSize ? this.allocSize : totalRequired * 2);
        }
      }
      /** @todo Consider renaming to "skip"? */
      move(capacity) {
        this.ensureCapacity(capacity);
        this.x += capacity;
      }
      reset() {
        this.x0 = this.x;
      }
      /**
       * Allocates a new {@link ArrayBuffer}, useful when the underlying
       * {@link ArrayBuffer} cannot be shared between threads.
       *
       * @param size Size of memory to allocate.
       */
      newBuffer(size) {
        const uint8 = this.uint8 = new Uint8Array(size);
        this.size = size;
        this.view = new DataView(uint8.buffer);
        this.x = this.x0 = 0;
      }
      /**
       * @returns Encoded memory buffer contents.
       */
      flush() {
        const result = this.uint8.subarray(this.x0, this.x);
        this.x0 = this.x;
        return result;
      }
      flushSlice() {
        const slice = new Slice_1.Slice(this.uint8, this.view, this.x0, this.x);
        this.x0 = this.x;
        return slice;
      }
      u8(char) {
        this.ensureCapacity(1);
        this.uint8[this.x++] = char;
      }
      u16(word) {
        this.ensureCapacity(2);
        this.view.setUint16(this.x, word);
        this.x += 2;
      }
      u32(dword) {
        this.ensureCapacity(4);
        this.view.setUint32(this.x, dword);
        this.x += 4;
      }
      i32(dword) {
        this.ensureCapacity(4);
        this.view.setInt32(this.x, dword);
        this.x += 4;
      }
      u64(qword) {
        this.ensureCapacity(8);
        this.view.setBigUint64(this.x, BigInt(qword));
        this.x += 8;
      }
      f64(float) {
        this.ensureCapacity(8);
        this.view.setFloat64(this.x, float);
        this.x += 8;
      }
      u8u16(u8, u16) {
        this.ensureCapacity(3);
        let x = this.x;
        this.uint8[x++] = u8;
        this.uint8[x++] = u16 >>> 8;
        this.uint8[x++] = u16 & 255;
        this.x = x;
      }
      u8u32(u8, u32) {
        this.ensureCapacity(5);
        let x = this.x;
        this.uint8[x++] = u8;
        this.view.setUint32(x, u32);
        this.x = x + 4;
      }
      u8u64(u8, u64) {
        this.ensureCapacity(9);
        let x = this.x;
        this.uint8[x++] = u8;
        this.view.setBigUint64(x, BigInt(u64));
        this.x = x + 8;
      }
      u8f32(u8, f32) {
        this.ensureCapacity(5);
        let x = this.x;
        this.uint8[x++] = u8;
        this.view.setFloat32(x, f32);
        this.x = x + 4;
      }
      u8f64(u8, f64) {
        this.ensureCapacity(9);
        let x = this.x;
        this.uint8[x++] = u8;
        this.view.setFloat64(x, f64);
        this.x = x + 8;
      }
      buf(buf, length) {
        this.ensureCapacity(length);
        const x = this.x;
        this.uint8.set(buf, x);
        this.x = x + length;
      }
      /**
       * Encodes string as UTF-8. You need to call .ensureCapacity(str.length * 4)
       * before calling
       *
       * @param str String to encode as UTF-8.
       * @returns The number of bytes written
       */
      utf8(str) {
        const theoreticalMaxLength = str.length * 4;
        if (theoreticalMaxLength < 168)
          return this.utf8Native(str);
        this.ensureCapacity(theoreticalMaxLength);
        const maxLength = this.size - this.x;
        if (utf8Write) {
          const writeLength = utf8Write.call(this.uint8, str, this.x, maxLength);
          this.x += writeLength;
          return writeLength;
        } else if (from) {
          const uint8 = this.uint8;
          const offset = uint8.byteOffset + this.x;
          const buf = from(uint8.buffer).subarray(offset, offset + maxLength);
          const writeLength = buf.write(str, 0, maxLength, "utf8");
          this.x += writeLength;
          return writeLength;
        } else if (theoreticalMaxLength > 1024 && textEncoder2) {
          const writeLength = textEncoder2.encodeInto(str, this.uint8.subarray(this.x, this.x + maxLength)).written;
          this.x += writeLength;
          return writeLength;
        }
        return this.utf8Native(str);
      }
      utf8Native(str) {
        const length = str.length;
        const uint8 = this.uint8;
        let offset = this.x;
        let pos = 0;
        while (pos < length) {
          let value = str.charCodeAt(pos++);
          if ((value & 4294967168) === 0) {
            uint8[offset++] = value;
            continue;
          } else if ((value & 4294965248) === 0) {
            uint8[offset++] = value >> 6 & 31 | 192;
          } else {
            if (value >= 55296 && value <= 56319) {
              if (pos < length) {
                const extra = str.charCodeAt(pos);
                if ((extra & 64512) === 56320) {
                  pos++;
                  value = ((value & 1023) << 10) + (extra & 1023) + 65536;
                }
              }
            }
            if ((value & 4294901760) === 0) {
              uint8[offset++] = value >> 12 & 15 | 224;
              uint8[offset++] = value >> 6 & 63 | 128;
            } else {
              uint8[offset++] = value >> 18 & 7 | 240;
              uint8[offset++] = value >> 12 & 63 | 128;
              uint8[offset++] = value >> 6 & 63 | 128;
            }
          }
          uint8[offset++] = value & 63 | 128;
        }
        const writeLength = offset - this.x;
        this.x = offset;
        return writeLength;
      }
      ascii(str) {
        const length = str.length;
        this.ensureCapacity(length);
        const uint8 = this.uint8;
        let x = this.x;
        let pos = 0;
        while (pos < length)
          uint8[x++] = str.charCodeAt(pos++);
        this.x = x;
      }
    };
    exports.Writer = Writer2;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/lib/shared.js
var require_shared = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/lib/shared.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.validateEntryName = exports.writer = void 0;
    var Writer_1 = require_Writer();
    exports.writer = new Writer_1.Writer(1024 * 32);
    var validateEntryName = (name) => {
      if (!name || name === "." || name === ".." || name.indexOf("/") !== -1 || name.indexOf("\\") !== -1)
        throw new Error(`Invalid snapshot entry name: ${JSON.stringify(name)}`);
    };
    exports.validateEntryName = validateEntryName;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/lib/sync.js
var require_sync = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/lib/sync.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.fromSnapshotSync = exports.toSnapshotSync = void 0;
    var shared_1 = require_shared();
    var toSnapshotSync = ({ fs: fs2, path: path3 = "/", separator = "/" }) => {
      const stats = fs2.lstatSync(path3);
      if (stats.isDirectory()) {
        const list = fs2.readdirSync(path3);
        const entries = {};
        const dir = path3.endsWith(separator) ? path3 : path3 + separator;
        for (const child of list) {
          const childSnapshot = (0, exports.toSnapshotSync)({ fs: fs2, path: `${dir}${child}`, separator });
          if (childSnapshot)
            entries["" + child] = childSnapshot;
        }
        return [0, {}, entries];
      } else if (stats.isFile()) {
        const buf = fs2.readFileSync(path3);
        const uint8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        return [1, {}, uint8];
      } else if (stats.isSymbolicLink()) {
        return [
          2,
          {
            target: fs2.readlinkSync(path3).toString()
          }
        ];
      }
      return null;
    };
    exports.toSnapshotSync = toSnapshotSync;
    var fromSnapshotSync = (snapshot, { fs: fs2, path: path3 = "/", separator = "/" }) => {
      if (!snapshot)
        return;
      switch (snapshot[0]) {
        case 0: {
          if (!path3.endsWith(separator))
            path3 = path3 + separator;
          const [, , entries] = snapshot;
          fs2.mkdirSync(path3, { recursive: true });
          for (const [name, child] of Object.entries(entries)) {
            (0, shared_1.validateEntryName)(name);
            (0, exports.fromSnapshotSync)(child, { fs: fs2, path: `${path3}${name}`, separator });
          }
          break;
        }
        case 1: {
          const [, , data] = snapshot;
          fs2.writeFileSync(path3, data);
          break;
        }
        case 2: {
          const [, { target }] = snapshot;
          fs2.symlinkSync(target, path3);
          break;
        }
      }
    };
    exports.fromSnapshotSync = fromSnapshotSync;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/isFloat32.js
var require_isFloat32 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/isFloat32.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.isFloat32 = void 0;
    var view = new DataView(new ArrayBuffer(4));
    var isFloat32 = (n) => {
      view.setFloat32(0, n);
      return n === view.getFloat32(0);
    };
    exports.isFloat32 = isFloat32;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/json-pack/lib/JsonPackExtension.js
var require_JsonPackExtension = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/json-pack/lib/JsonPackExtension.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.JsonPackExtension = void 0;
    var JsonPackExtension = class {
      constructor(tag, val) {
        this.tag = tag;
        this.val = val;
      }
    };
    exports.JsonPackExtension = JsonPackExtension;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/json-pack/lib/cbor/CborEncoderFast.js
var require_CborEncoderFast = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/json-pack/lib/cbor/CborEncoderFast.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.CborEncoderFast = void 0;
    var Writer_1 = require_Writer();
    var isSafeInteger = Number.isSafeInteger;
    var CborEncoderFast = class {
      constructor(writer = new Writer_1.Writer()) {
        this.writer = writer;
      }
      encode(value) {
        this.writeAny(value);
        return this.writer.flush();
      }
      writeAny(value) {
        switch (typeof value) {
          case "number":
            return this.writeNumber(value);
          case "string":
            return this.writeStr(value);
          case "boolean":
            return this.writer.u8(244 + +value);
          case "object": {
            if (!value)
              return this.writer.u8(246);
            const constr = value.constructor;
            switch (constr) {
              case Array:
                return this.writeArr(value);
              default:
                return this.writeObj(value);
            }
          }
        }
      }
      writeCbor() {
        this.writer.u8u16(217, 55799);
      }
      writeEnd() {
        this.writer.u8(
          255
          /* CONST.END */
        );
      }
      writeNull() {
        this.writer.u8(246);
      }
      writeBoolean(bool) {
        if (bool)
          this.writer.u8(245);
        else
          this.writer.u8(244);
      }
      writeNumber(num) {
        if (isSafeInteger(num))
          this.writeInteger(num);
        else if (typeof num === "bigint")
          this.writeBigInt(num);
        else
          this.writeFloat(num);
      }
      writeBigInt(int) {
        if (int >= 0)
          this.writeBigUint(int);
        else
          this.writeBigSint(int);
      }
      writeBigUint(uint) {
        if (uint <= Number.MAX_SAFE_INTEGER)
          return this.writeUInteger(Number(uint));
        this.writer.u8u64(27, uint);
      }
      writeBigSint(int) {
        if (int >= Number.MIN_SAFE_INTEGER)
          return this.encodeNint(Number(int));
        const uint = -BigInt(1) - int;
        this.writer.u8u64(59, uint);
      }
      writeInteger(int) {
        if (int >= 0)
          this.writeUInteger(int);
        else
          this.encodeNint(int);
      }
      writeUInteger(uint) {
        const writer = this.writer;
        writer.ensureCapacity(9);
        const uint8 = writer.uint8;
        let x = writer.x;
        if (uint <= 23) {
          uint8[x++] = 0 + uint;
        } else if (uint <= 255) {
          uint8[x++] = 24;
          uint8[x++] = uint;
        } else if (uint <= 65535) {
          uint8[x++] = 25;
          writer.view.setUint16(x, uint);
          x += 2;
        } else if (uint <= 4294967295) {
          uint8[x++] = 26;
          writer.view.setUint32(x, uint);
          x += 4;
        } else {
          uint8[x++] = 27;
          writer.view.setBigUint64(x, BigInt(uint));
          x += 8;
        }
        writer.x = x;
      }
      /** @deprecated Remove and use `writeNumber` instead. */
      encodeNumber(num) {
        this.writeNumber(num);
      }
      /** @deprecated Remove and use `writeInteger` instead. */
      encodeInteger(int) {
        this.writeInteger(int);
      }
      /** @deprecated */
      encodeUint(uint) {
        this.writeUInteger(uint);
      }
      encodeNint(int) {
        const uint = -1 - int;
        const writer = this.writer;
        writer.ensureCapacity(9);
        const uint8 = writer.uint8;
        let x = writer.x;
        if (uint < 24) {
          uint8[x++] = 32 + uint;
        } else if (uint <= 255) {
          uint8[x++] = 56;
          uint8[x++] = uint;
        } else if (uint <= 65535) {
          uint8[x++] = 57;
          writer.view.setUint16(x, uint);
          x += 2;
        } else if (uint <= 4294967295) {
          uint8[x++] = 58;
          writer.view.setUint32(x, uint);
          x += 4;
        } else {
          uint8[x++] = 59;
          writer.view.setBigUint64(x, BigInt(uint));
          x += 8;
        }
        writer.x = x;
      }
      writeFloat(float) {
        this.writer.u8f64(251, float);
      }
      writeBin(buf) {
        const length = buf.length;
        this.writeBinHdr(length);
        this.writer.buf(buf, length);
      }
      writeBinHdr(length) {
        const writer = this.writer;
        if (length <= 23)
          writer.u8(64 + length);
        else if (length <= 255)
          writer.u16((88 << 8) + length);
        else if (length <= 65535)
          writer.u8u16(89, length);
        else if (length <= 4294967295)
          writer.u8u32(90, length);
        else
          writer.u8u64(91, length);
      }
      writeStr(str) {
        const writer = this.writer;
        const length = str.length;
        const maxSize = length * 4;
        writer.ensureCapacity(5 + maxSize);
        const uint8 = writer.uint8;
        let lengthOffset = writer.x;
        if (maxSize <= 23)
          writer.x++;
        else if (maxSize <= 255) {
          uint8[writer.x++] = 120;
          lengthOffset = writer.x;
          writer.x++;
        } else if (maxSize <= 65535) {
          uint8[writer.x++] = 121;
          lengthOffset = writer.x;
          writer.x += 2;
        } else {
          uint8[writer.x++] = 122;
          lengthOffset = writer.x;
          writer.x += 4;
        }
        const bytesWritten = writer.utf8(str);
        if (maxSize <= 23)
          uint8[lengthOffset] = 96 + bytesWritten;
        else if (maxSize <= 255)
          uint8[lengthOffset] = bytesWritten;
        else if (maxSize <= 65535)
          writer.view.setUint16(lengthOffset, bytesWritten);
        else
          writer.view.setUint32(lengthOffset, bytesWritten);
      }
      writeStrHdr(length) {
        const writer = this.writer;
        if (length <= 23)
          writer.u8(96 + length);
        else if (length <= 255)
          writer.u16((120 << 8) + length);
        else if (length <= 65535)
          writer.u8u16(121, length);
        else
          writer.u8u32(122, length);
      }
      writeAsciiStr(str) {
        this.writeStrHdr(str.length);
        this.writer.ascii(str);
      }
      writeArr(arr) {
        const length = arr.length;
        this.writeArrHdr(length);
        for (let i = 0; i < length; i++)
          this.writeAny(arr[i]);
      }
      writeArrHdr(length) {
        const writer = this.writer;
        if (length <= 23)
          writer.u8(128 + length);
        else if (length <= 255)
          writer.u16((152 << 8) + length);
        else if (length <= 65535)
          writer.u8u16(153, length);
        else if (length <= 4294967295)
          writer.u8u32(154, length);
        else
          writer.u8u64(155, length);
      }
      writeObj(obj) {
        const keys = Object.keys(obj);
        const length = keys.length;
        this.writeObjHdr(length);
        for (let i = 0; i < length; i++) {
          const key = keys[i];
          this.writeStr(key);
          this.writeAny(obj[key]);
        }
      }
      writeObjHdr(length) {
        const writer = this.writer;
        if (length <= 23)
          writer.u8(160 + length);
        else if (length <= 255)
          writer.u16((184 << 8) + length);
        else if (length <= 65535)
          writer.u8u16(185, length);
        else if (length <= 4294967295)
          writer.u8u32(186, length);
        else
          writer.u8u64(187, length);
      }
      writeMapHdr(length) {
        this.writeObjHdr(length);
      }
      writeStartMap() {
        this.writer.u8(191);
      }
      writeTag(tag, value) {
        this.writeTagHdr(tag);
        this.writeAny(value);
      }
      writeTagHdr(tag) {
        const writer = this.writer;
        if (tag <= 23)
          writer.u8(192 + tag);
        else if (tag <= 255)
          writer.u16((216 << 8) + tag);
        else if (tag <= 65535)
          writer.u8u16(217, tag);
        else if (tag <= 4294967295)
          writer.u8u32(218, tag);
        else
          writer.u8u64(219, tag);
      }
      writeTkn(value) {
        const writer = this.writer;
        if (value <= 23)
          writer.u8(224 + value);
        else if (value <= 255)
          writer.u16((248 << 8) + value);
      }
      // ------------------------------------------------------- Streaming encoding
      writeStartStr() {
        this.writer.u8(127);
      }
      writeStrChunk(str) {
        throw new Error("Not implemented");
      }
      writeEndStr() {
        throw new Error("Not implemented");
      }
      writeStartBin() {
        this.writer.u8(95);
      }
      writeBinChunk(buf) {
        throw new Error("Not implemented");
      }
      writeEndBin() {
        throw new Error("Not implemented");
      }
      writeStartArr() {
        this.writer.u8(159);
      }
      writeArrChunk(item) {
        throw new Error("Not implemented");
      }
      writeEndArr() {
        this.writer.u8(
          255
          /* CONST.END */
        );
      }
      writeStartObj() {
        this.writer.u8(191);
      }
      writeObjChunk(key, value) {
        throw new Error("Not implemented");
      }
      writeEndObj() {
        this.writer.u8(
          255
          /* CONST.END */
        );
      }
    };
    exports.CborEncoderFast = CborEncoderFast;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/json-pack/lib/JsonPackValue.js
var require_JsonPackValue = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/json-pack/lib/JsonPackValue.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.JsonPackValue = void 0;
    var JsonPackValue = class {
      constructor(val) {
        this.val = val;
      }
    };
    exports.JsonPackValue = JsonPackValue;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/json-pack/lib/cbor/CborEncoder.js
var require_CborEncoder = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/json-pack/lib/cbor/CborEncoder.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.CborEncoder = void 0;
    var isFloat32_1 = require_isFloat32();
    var JsonPackExtension_1 = require_JsonPackExtension();
    var CborEncoderFast_1 = require_CborEncoderFast();
    var JsonPackValue_1 = require_JsonPackValue();
    var CborEncoder = class extends CborEncoderFast_1.CborEncoderFast {
      /**
       * Called when the encoder encounters a value that it does not know how to encode.
       *
       * @param value Some JavaScript value.
       */
      writeUnknown(value) {
        this.writeNull();
      }
      writeAny(value) {
        switch (typeof value) {
          case "number":
            return this.writeNumber(value);
          case "string":
            return this.writeStr(value);
          case "boolean":
            return this.writer.u8(244 + +value);
          case "object": {
            if (!value)
              return this.writer.u8(246);
            const constr = value.constructor;
            switch (constr) {
              case Object:
                return this.writeObj(value);
              case Array:
                return this.writeArr(value);
              case Uint8Array:
                return this.writeBin(value);
              case Map:
                return this.writeMap(value);
              case JsonPackExtension_1.JsonPackExtension:
                return this.writeTag(value.tag, value.val);
              case JsonPackValue_1.JsonPackValue: {
                const buf = value.val;
                return this.writer.buf(buf, buf.length);
              }
              default:
                if (value instanceof Uint8Array)
                  return this.writeBin(value);
                if (Array.isArray(value))
                  return this.writeArr(value);
                if (value instanceof Map)
                  return this.writeMap(value);
                return this.writeUnknown(value);
            }
          }
          case "undefined":
            return this.writeUndef();
          case "bigint":
            return this.writeBigInt(value);
          default:
            return this.writeUnknown(value);
        }
      }
      writeFloat(float) {
        if ((0, isFloat32_1.isFloat32)(float))
          this.writer.u8f32(250, float);
        else
          this.writer.u8f64(251, float);
      }
      writeMap(map) {
        this.writeMapHdr(map.size);
        map.forEach((value, key) => {
          this.writeAny(key);
          this.writeAny(value);
        });
      }
      writeUndef() {
        this.writer.u8(247);
      }
    };
    exports.CborEncoder = CborEncoder;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/f16.js
var require_f16 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/f16.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.decodeF16 = void 0;
    var pow = Math.pow;
    var decodeF16 = (binary) => {
      const exponent = (binary & 31744) >> 10;
      const fraction = binary & 1023;
      return (binary >> 15 ? -1 : 1) * (exponent ? exponent === 31 ? fraction ? NaN : Infinity : pow(2, exponent - 15) * (1 + fraction / 1024) : 6103515625e-14 * (fraction / 1024));
    };
    exports.decodeF16 = decodeF16;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/utf8/decodeAscii.js
var require_decodeAscii = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/utf8/decodeAscii.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.decodeAsciiMax15 = exports.decodeAscii = void 0;
    var fromCharCode = String.fromCharCode;
    var decodeAscii = (src, position, length) => {
      const bytes = [];
      for (let i = 0; i < length; i++) {
        const byte = src[position++];
        if (byte & 128)
          return;
        bytes.push(byte);
      }
      return fromCharCode.apply(String, bytes);
    };
    exports.decodeAscii = decodeAscii;
    var decodeAsciiMax15 = (src, position, length) => {
      if (length < 4) {
        if (length < 2) {
          if (length === 0)
            return "";
          else {
            const a = src[position++];
            if ((a & 128) > 1) {
              position -= 1;
              return;
            }
            return fromCharCode(a);
          }
        } else {
          const a = src[position++];
          const b = src[position++];
          if ((a & 128) > 0 || (b & 128) > 0) {
            position -= 2;
            return;
          }
          if (length < 3)
            return fromCharCode(a, b);
          const c = src[position++];
          if ((c & 128) > 0) {
            position -= 3;
            return;
          }
          return fromCharCode(a, b, c);
        }
      } else {
        const a = src[position++];
        const b = src[position++];
        const c = src[position++];
        const d = src[position++];
        if ((a & 128) > 0 || (b & 128) > 0 || (c & 128) > 0 || (d & 128) > 0) {
          position -= 4;
          return;
        }
        if (length < 6) {
          if (length === 4)
            return fromCharCode(a, b, c, d);
          else {
            const e = src[position++];
            if ((e & 128) > 0) {
              position -= 5;
              return;
            }
            return fromCharCode(a, b, c, d, e);
          }
        } else if (length < 8) {
          const e = src[position++];
          const f = src[position++];
          if ((e & 128) > 0 || (f & 128) > 0) {
            position -= 6;
            return;
          }
          if (length < 7)
            return fromCharCode(a, b, c, d, e, f);
          const g = src[position++];
          if ((g & 128) > 0) {
            position -= 7;
            return;
          }
          return fromCharCode(a, b, c, d, e, f, g);
        } else {
          const e = src[position++];
          const f = src[position++];
          const g = src[position++];
          const h = src[position++];
          if ((e & 128) > 0 || (f & 128) > 0 || (g & 128) > 0 || (h & 128) > 0) {
            position -= 8;
            return;
          }
          if (length < 10) {
            if (length === 8)
              return fromCharCode(a, b, c, d, e, f, g, h);
            else {
              const i = src[position++];
              if ((i & 128) > 0) {
                position -= 9;
                return;
              }
              return fromCharCode(a, b, c, d, e, f, g, h, i);
            }
          } else if (length < 12) {
            const i = src[position++];
            const j = src[position++];
            if ((i & 128) > 0 || (j & 128) > 0) {
              position -= 10;
              return;
            }
            if (length < 11)
              return fromCharCode(a, b, c, d, e, f, g, h, i, j);
            const k = src[position++];
            if ((k & 128) > 0) {
              position -= 11;
              return;
            }
            return fromCharCode(a, b, c, d, e, f, g, h, i, j, k);
          } else {
            const i = src[position++];
            const j = src[position++];
            const k = src[position++];
            const l = src[position++];
            if ((i & 128) > 0 || (j & 128) > 0 || (k & 128) > 0 || (l & 128) > 0) {
              position -= 12;
              return;
            }
            if (length < 14) {
              if (length === 12)
                return fromCharCode(a, b, c, d, e, f, g, h, i, j, k, l);
              else {
                const m = src[position++];
                if ((m & 128) > 0) {
                  position -= 13;
                  return;
                }
                return fromCharCode(a, b, c, d, e, f, g, h, i, j, k, l, m);
              }
            } else {
              const m = src[position++];
              const n = src[position++];
              if ((m & 128) > 0 || (n & 128) > 0) {
                position -= 14;
                return;
              }
              if (length < 15)
                return fromCharCode(a, b, c, d, e, f, g, h, i, j, k, l, m, n);
              const o = src[position++];
              if ((o & 128) > 0) {
                position -= 15;
                return;
              }
              return fromCharCode(a, b, c, d, e, f, g, h, i, j, k, l, m, n, o);
            }
          }
        }
      }
    };
    exports.decodeAsciiMax15 = decodeAsciiMax15;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/utf8/decodeUtf8/v18.js
var require_v18 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/utf8/decodeUtf8/v18.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    var fromCharCode = String.fromCharCode;
    exports.default = (buf, start, length) => {
      let offset = start;
      const end = offset + length;
      const points = [];
      while (offset < end) {
        let code = buf[offset++];
        if ((code & 128) !== 0) {
          const octet2 = buf[offset++] & 63;
          if ((code & 224) === 192) {
            code = (code & 31) << 6 | octet2;
          } else {
            const octet3 = buf[offset++] & 63;
            if ((code & 240) === 224) {
              code = (code & 31) << 12 | octet2 << 6 | octet3;
            } else {
              if ((code & 248) === 240) {
                const octet4 = buf[offset++] & 63;
                let unit = (code & 7) << 18 | octet2 << 12 | octet3 << 6 | octet4;
                if (unit > 65535) {
                  unit -= 65536;
                  const unit0 = unit >>> 10 & 1023 | 55296;
                  code = 56320 | unit & 1023;
                  points.push(unit0);
                } else {
                  code = unit;
                }
              }
            }
          }
        }
        points.push(code);
      }
      return fromCharCode.apply(String, points);
    };
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/utf8/decodeUtf8/v16.js
var require_v16 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/utf8/decodeUtf8/v16.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    var tslib_1 = (init_tslib_es6(), __toCommonJS(tslib_es6_exports));
    var decodeAscii_1 = require_decodeAscii();
    var v18_1 = tslib_1.__importDefault(require_v18());
    var hasBuffer = typeof import_buffer.Buffer !== "undefined";
    var utf8Slice = hasBuffer ? import_buffer.Buffer.prototype.utf8Slice : null;
    var from = hasBuffer ? import_buffer.Buffer.from : null;
    var shortDecoder = (buf, start, length) => (0, decodeAscii_1.decodeAsciiMax15)(buf, start, length) ?? (0, v18_1.default)(buf, start, length);
    var midDecoder = (buf, start, length) => (0, decodeAscii_1.decodeAscii)(buf, start, length) ?? (0, v18_1.default)(buf, start, length);
    var longDecoder = utf8Slice ? (buf, start, length) => utf8Slice.call(buf, start, start + length) : from ? (buf, start, length) => from(buf).subarray(start, start + length).toString("utf8") : v18_1.default;
    var decoder = (buf, start, length) => {
      if (length < 16)
        return shortDecoder(buf, start, length);
      if (length < 32)
        return midDecoder(buf, start, length);
      return longDecoder(buf, start, length);
    };
    exports.default = decoder;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/utf8/decodeUtf8/index.js
var require_decodeUtf8 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/utf8/decodeUtf8/index.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.decodeUtf8 = void 0;
    var tslib_1 = (init_tslib_es6(), __toCommonJS(tslib_es6_exports));
    var v16_1 = tslib_1.__importDefault(require_v16());
    exports.decodeUtf8 = v16_1.default;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/Reader.js
var require_Reader = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/Reader.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.Reader = void 0;
    var decodeUtf8_1 = require_decodeUtf8();
    var Reader = class _Reader {
      constructor(uint8 = new Uint8Array([]), view = new DataView(uint8.buffer, uint8.byteOffset, uint8.length), x = 0, end = uint8.length) {
        this.uint8 = uint8;
        this.view = view;
        this.x = x;
        this.end = end;
      }
      reset(uint8) {
        this.x = 0;
        this.uint8 = uint8;
        this.view = new DataView(uint8.buffer, uint8.byteOffset, uint8.length);
      }
      size() {
        return this.end - this.x;
      }
      /**
       * Get current byte value without advancing the cursor.
       */
      peek() {
        return this.view.getUint8(this.x);
      }
      /**
       * @deprecated Use peek() instead.
       */
      peak() {
        return this.peek();
      }
      skip(length) {
        this.x += length;
      }
      buf(size = this.size()) {
        const x = this.x;
        const end = x + size;
        const bin = this.uint8.subarray(x, end);
        this.x = end;
        return bin;
      }
      subarray(start = 0, end) {
        const x = this.x;
        const actualStart = x + start;
        const actualEnd = typeof end === "number" ? x + end : this.end;
        return this.uint8.subarray(actualStart, actualEnd);
      }
      /**
       * Creates a new {@link Reader} that references the same underlying memory
       * buffer. But with independent cursor and end.
       *
       * Preferred over {@link buf} since it also provides a DataView and is much
       * faster to allocate a new {@link Slice} than a new {@link Uint8Array}.
       *
       * @param start Start offset relative to the current cursor position.
       * @param end End offset relative to the current cursor position.
       * @returns A new {@link Reader} instance.
       */
      slice(start = 0, end) {
        const x = this.x;
        const actualStart = x + start;
        const actualEnd = typeof end === "number" ? x + end : this.end;
        return new _Reader(this.uint8, this.view, actualStart, actualEnd);
      }
      /**
       * Similar to {@link slice} but also advances the cursor. Returns a new
       * {@link Reader} that references the same underlying memory buffer, starting
       * from the current cursor position.
       *
       * @param size Number of bytes to cut from the current position.
       * @returns A new {@link Reader} instance.
       */
      cut(size = this.size()) {
        const slice = this.slice(0, size);
        this.skip(size);
        return slice;
      }
      u8() {
        return this.uint8[this.x++];
      }
      i8() {
        return this.view.getInt8(this.x++);
      }
      u16() {
        let x = this.x;
        const num = (this.uint8[x++] << 8) + this.uint8[x++];
        this.x = x;
        return num;
      }
      i16() {
        const num = this.view.getInt16(this.x);
        this.x += 2;
        return num;
      }
      u32() {
        const num = this.view.getUint32(this.x);
        this.x += 4;
        return num;
      }
      i32() {
        const num = this.view.getInt32(this.x);
        this.x += 4;
        return num;
      }
      u64() {
        const num = this.view.getBigUint64(this.x);
        this.x += 8;
        return num;
      }
      i64() {
        const num = this.view.getBigInt64(this.x);
        this.x += 8;
        return num;
      }
      f32() {
        const pos = this.x;
        this.x += 4;
        return this.view.getFloat32(pos);
      }
      f64() {
        const pos = this.x;
        this.x += 8;
        return this.view.getFloat64(pos);
      }
      utf8(size) {
        const start = this.x;
        this.x += size;
        return (0, decodeUtf8_1.decodeUtf8)(this.uint8, start, size);
      }
      ascii(length) {
        const uint8 = this.uint8;
        let str = "";
        const end = this.x + length;
        for (let i = this.x; i < end; i++)
          str += String.fromCharCode(uint8[i]);
        this.x = end;
        return str;
      }
    };
    exports.Reader = Reader;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/utf8/decodeUtf8/v10.js
var require_v10 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/utf8/decodeUtf8/v10.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    var fromCharCode = String.fromCharCode;
    exports.default = (buf, start, length) => {
      let offset = start;
      const end = offset + length;
      let str = "";
      while (offset < end) {
        const octet1 = buf[offset++];
        if ((octet1 & 128) === 0) {
          str += fromCharCode(octet1);
          continue;
        }
        const octet2 = buf[offset++] & 63;
        if ((octet1 & 224) === 192) {
          str += fromCharCode((octet1 & 31) << 6 | octet2);
          continue;
        }
        const octet3 = buf[offset++] & 63;
        if ((octet1 & 240) === 224) {
          str += fromCharCode((octet1 & 31) << 12 | octet2 << 6 | octet3);
          continue;
        }
        if ((octet1 & 248) === 240) {
          const octet4 = buf[offset++] & 63;
          let unit = (octet1 & 7) << 18 | octet2 << 12 | octet3 << 6 | octet4;
          if (unit > 65535) {
            unit -= 65536;
            const unit0 = unit >>> 10 & 1023 | 55296;
            unit = 56320 | unit & 1023;
            str += fromCharCode(unit0, unit);
          } else {
            str += fromCharCode(unit);
          }
        } else {
          str += fromCharCode(octet1);
        }
      }
      return str;
    };
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/utf8/CachedUtf8Decoder.js
var require_CachedUtf8Decoder = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/utf8/CachedUtf8Decoder.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.CachedUtf8Decoder = void 0;
    var tslib_1 = (init_tslib_es6(), __toCommonJS(tslib_es6_exports));
    var v10_1 = tslib_1.__importDefault(require_v10());
    var x = 1 + Math.round(Math.random() * ((-1 >>> 0) - 1));
    function randomU32(min, max) {
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      return (x >>> 0) % (max - min + 1) + min;
    }
    var CacheItem = class {
      constructor(bytes, value) {
        this.bytes = bytes;
        this.value = value;
      }
    };
    var CachedUtf8Decoder = class {
      constructor() {
        this.caches = [];
        for (let i = 0; i < 31; i++)
          this.caches.push([]);
      }
      get(bytes, offset, size) {
        const records = this.caches[size - 1];
        const len = records.length;
        FIND_CHUNK: for (let i = 0; i < len; i++) {
          const record = records[i];
          const recordBytes = record.bytes;
          for (let j = 0; j < size; j++)
            if (recordBytes[j] !== bytes[offset + j])
              continue FIND_CHUNK;
          return record.value;
        }
        return null;
      }
      store(bytes, value) {
        const records = this.caches[bytes.length - 1];
        const record = new CacheItem(bytes, value);
        const length = records.length;
        if (length >= 16)
          records[randomU32(0, 16 - 1)] = record;
        else
          records.push(record);
      }
      decode(bytes, offset, size) {
        if (!size)
          return "";
        const cachedValue = this.get(bytes, offset, size);
        if (cachedValue !== null)
          return cachedValue;
        const value = (0, v10_1.default)(bytes, offset, size);
        const copy = Uint8Array.prototype.slice.call(bytes, offset, offset + size);
        this.store(copy, value);
        return value;
      }
    };
    exports.CachedUtf8Decoder = CachedUtf8Decoder;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/utf8/sharedCachedUtf8Decoder.js
var require_sharedCachedUtf8Decoder = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/buffers/lib/utf8/sharedCachedUtf8Decoder.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    var CachedUtf8Decoder_1 = require_CachedUtf8Decoder();
    exports.default = new CachedUtf8Decoder_1.CachedUtf8Decoder();
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/json-pack/lib/cbor/CborDecoderBase.js
var require_CborDecoderBase = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/json-pack/lib/cbor/CborDecoderBase.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.CborDecoderBase = void 0;
    var tslib_1 = (init_tslib_es6(), __toCommonJS(tslib_es6_exports));
    var f16_1 = require_f16();
    var JsonPackExtension_1 = require_JsonPackExtension();
    var JsonPackValue_1 = require_JsonPackValue();
    var Reader_1 = require_Reader();
    var sharedCachedUtf8Decoder_1 = tslib_1.__importDefault(require_sharedCachedUtf8Decoder());
    var CborDecoderBase = class {
      constructor(reader = new Reader_1.Reader(), keyDecoder = sharedCachedUtf8Decoder_1.default) {
        this.reader = reader;
        this.keyDecoder = keyDecoder;
      }
      read(uint8) {
        this.reader.reset(uint8);
        return this.readAny();
      }
      decode(uint8) {
        this.reader.reset(uint8);
        return this.readAny();
      }
      // -------------------------------------------------------- Any value reading
      val() {
        return this.readAny();
      }
      readAny() {
        const reader = this.reader;
        const octet = reader.u8();
        const major = octet >> 5;
        const minor = octet & 31;
        if (major < 4) {
          if (major < 2)
            return major === 0 ? this.readUint(minor) : this.readNint(minor);
          else
            return major === 2 ? this.readBin(minor) : this.readStr(minor);
        } else {
          if (major < 6)
            return major === 4 ? this.readArr(minor) : this.readObj(minor);
          else
            return major === 6 ? this.readTag(minor) : this.readTkn(minor);
        }
      }
      readAnyRaw(octet) {
        const major = octet >> 5;
        const minor = octet & 31;
        if (major < 4) {
          if (major < 2)
            return major === 0 ? this.readUint(minor) : this.readNint(minor);
          else
            return major === 2 ? this.readBin(minor) : this.readStr(minor);
        } else {
          if (major < 6)
            return major === 4 ? this.readArr(minor) : this.readObj(minor);
          else
            return major === 6 ? this.readTag(minor) : this.readTkn(minor);
        }
      }
      readMinorLen(minor) {
        if (minor < 24)
          return minor;
        switch (minor) {
          case 24:
            return this.reader.u8();
          case 25:
            return this.reader.u16();
          case 26:
            return this.reader.u32();
          case 27:
            return Number(this.reader.u64());
          case 31:
            return -1;
          default:
            throw 1;
        }
      }
      // ----------------------------------------------------- Unsigned int reading
      readUint(minor) {
        if (minor < 25) {
          return minor === 24 ? this.reader.u8() : minor;
        } else {
          if (minor < 27) {
            return minor === 25 ? this.reader.u16() : this.reader.u32();
          } else {
            const num = this.reader.u64();
            return num > 9007199254740991 ? num : Number(num);
          }
        }
      }
      // ----------------------------------------------------- Negative int reading
      readNint(minor) {
        if (minor < 25) {
          return minor === 24 ? -this.reader.u8() - 1 : -minor - 1;
        } else {
          if (minor < 27) {
            return minor === 25 ? -this.reader.u16() - 1 : -this.reader.u32() - 1;
          } else {
            const num = this.reader.u64();
            return num > 9007199254740991 - 1 ? -num - BigInt(1) : -Number(num) - 1;
          }
        }
      }
      // ----------------------------------------------------------- Binary reading
      readBin(minor) {
        const reader = this.reader;
        if (minor <= 23)
          return reader.buf(minor);
        switch (minor) {
          case 24:
            return reader.buf(reader.u8());
          case 25:
            return reader.buf(reader.u16());
          case 26:
            return reader.buf(reader.u32());
          case 27:
            return reader.buf(Number(reader.u64()));
          case 31: {
            let size = 0;
            const list = [];
            while (this.reader.peak() !== 255) {
              const uint8 = this.readBinChunk();
              size += uint8.length;
              list.push(uint8);
            }
            this.reader.x++;
            const res = new Uint8Array(size);
            let offset = 0;
            const length = list.length;
            for (let i = 0; i < length; i++) {
              const arr = list[i];
              res.set(arr, offset);
              offset += arr.length;
            }
            return res;
          }
          default:
            throw 1;
        }
      }
      readBinChunk() {
        const octet = this.reader.u8();
        const major = octet >> 5;
        const minor = octet & 31;
        if (major !== 2)
          throw 2;
        if (minor > 27)
          throw 3;
        return this.readBin(minor);
      }
      // ----------------------------------------------------------- String reading
      readAsStr() {
        const reader = this.reader;
        const octet = reader.u8();
        const major = octet >> 5;
        const minor = octet & 31;
        if (major !== 3)
          throw 11;
        return this.readStr(minor);
      }
      readStr(minor) {
        const reader = this.reader;
        if (minor <= 23)
          return reader.utf8(minor);
        switch (minor) {
          case 24:
            return reader.utf8(reader.u8());
          case 25:
            return reader.utf8(reader.u16());
          case 26:
            return reader.utf8(reader.u32());
          case 27:
            return reader.utf8(Number(reader.u64()));
          case 31: {
            let str = "";
            while (reader.peak() !== 255)
              str += this.readStrChunk();
            this.reader.x++;
            return str;
          }
          default:
            throw 1;
        }
      }
      readStrLen(minor) {
        if (minor <= 23)
          return minor;
        switch (minor) {
          case 24:
            return this.reader.u8();
          case 25:
            return this.reader.u16();
          case 26:
            return this.reader.u32();
          case 27:
            return Number(this.reader.u64());
          default:
            throw 1;
        }
      }
      readStrChunk() {
        const octet = this.reader.u8();
        const major = octet >> 5;
        const minor = octet & 31;
        if (major !== 3)
          throw 4;
        if (minor > 27)
          throw 5;
        return this.readStr(minor);
      }
      // ------------------------------------------------------------ Array reading
      readArr(minor) {
        const length = this.readMinorLen(minor);
        if (length >= 0)
          return this.readArrRaw(length);
        return this.readArrIndef();
      }
      readArrRaw(length) {
        const arr = [];
        for (let i = 0; i < length; i++)
          arr.push(this.readAny());
        return arr;
      }
      readArrIndef() {
        const arr = [];
        while (this.reader.peak() !== 255)
          arr.push(this.readAny());
        this.reader.x++;
        return arr;
      }
      // ----------------------------------------------------------- Object reading
      readObj(minor) {
        if (minor < 28) {
          let length = minor;
          switch (minor) {
            case 24:
              length = this.reader.u8();
              break;
            case 25:
              length = this.reader.u16();
              break;
            case 26:
              length = this.reader.u32();
              break;
            case 27:
              length = Number(this.reader.u64());
              break;
          }
          const obj = {};
          for (let i = 0; i < length; i++) {
            const key = this.key();
            if (key === "__proto__")
              throw 6;
            const value = this.readAny();
            obj[key] = value;
          }
          return obj;
        } else if (minor === 31)
          return this.readObjIndef();
        else
          throw 1;
      }
      /** Remove this? */
      readObjRaw(length) {
        const obj = {};
        for (let i = 0; i < length; i++) {
          const key = this.key();
          const value = this.readAny();
          obj[key] = value;
        }
        return obj;
      }
      readObjIndef() {
        const obj = {};
        while (this.reader.peak() !== 255) {
          const key = this.key();
          if (this.reader.peak() === 255)
            throw 7;
          const value = this.readAny();
          obj[key] = value;
        }
        this.reader.x++;
        return obj;
      }
      key() {
        const octet = this.reader.u8();
        const major = octet >> 5;
        const minor = octet & 31;
        if (major !== 3)
          return String(this.readAnyRaw(octet));
        const length = this.readStrLen(minor);
        if (length > 31)
          return this.reader.utf8(length);
        const key = this.keyDecoder.decode(this.reader.uint8, this.reader.x, length);
        this.reader.skip(length);
        return key;
      }
      // -------------------------------------------------------------- Tag reading
      readTag(minor) {
        if (minor <= 23)
          return this.readTagRaw(minor);
        switch (minor) {
          case 24:
            return this.readTagRaw(this.reader.u8());
          case 25:
            return this.readTagRaw(this.reader.u16());
          case 26:
            return this.readTagRaw(this.reader.u32());
          case 27:
            return this.readTagRaw(Number(this.reader.u64()));
          default:
            throw 1;
        }
      }
      readTagRaw(tag) {
        return new JsonPackExtension_1.JsonPackExtension(tag, this.readAny());
      }
      // ------------------------------------------------------------ Token reading
      readTkn(minor) {
        switch (minor) {
          case 244 & 31:
            return false;
          case 245 & 31:
            return true;
          case 246 & 31:
            return null;
          case 247 & 31:
            return void 0;
          case 248 & 31:
            return new JsonPackValue_1.JsonPackValue(this.reader.u8());
          case 249 & 31:
            return this.f16();
          case 250 & 31:
            return this.reader.f32();
          case 251 & 31:
            return this.reader.f64();
        }
        if (minor <= 23)
          return new JsonPackValue_1.JsonPackValue(minor);
        throw 1;
      }
      f16() {
        return (0, f16_1.decodeF16)(this.reader.u16());
      }
    };
    exports.CborDecoderBase = CborDecoderBase;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/json-pack/lib/cbor/CborDecoder.js
var require_CborDecoder = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/json-pack/lib/cbor/CborDecoder.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.CborDecoder = void 0;
    var CborDecoderBase_1 = require_CborDecoderBase();
    var JsonPackValue_1 = require_JsonPackValue();
    var CborDecoder = class extends CborDecoderBase_1.CborDecoderBase {
      // -------------------------------------------------------------- Map reading
      readAsMap() {
        const octet = this.reader.u8();
        const major = octet >> 5;
        const minor = octet & 31;
        switch (major) {
          case 5:
            return this.readMap(minor);
          default:
            throw 0;
        }
      }
      readMap(minor) {
        const length = this.readMinorLen(minor);
        if (length >= 0)
          return this.readMapRaw(length);
        else
          return this.readMapIndef();
      }
      readMapRaw(length) {
        const map = /* @__PURE__ */ new Map();
        for (let i = 0; i < length; i++) {
          const key = this.readAny();
          const value = this.readAny();
          map.set(key, value);
        }
        return map;
      }
      readMapIndef() {
        const map = /* @__PURE__ */ new Map();
        while (this.reader.peak() !== 255) {
          const key = this.readAny();
          if (this.reader.peak() === 255)
            throw 7;
          const value = this.readAny();
          map.set(key, value);
        }
        this.reader.x++;
        return map;
      }
      // ----------------------------------------------------------- Value skipping
      skipN(n) {
        for (let i = 0; i < n; i++)
          this.skipAny();
      }
      skipAny() {
        this.skipAnyRaw(this.reader.u8());
      }
      skipAnyRaw(octet) {
        const major = octet >> 5;
        const minor = octet & 31;
        switch (major) {
          case 0:
          case 1:
            this.skipUNint(minor);
            break;
          case 2:
            this.skipBin(minor);
            break;
          case 3:
            this.skipStr(minor);
            break;
          case 4:
            this.skipArr(minor);
            break;
          case 5:
            this.skipObj(minor);
            break;
          case 7:
            this.skipTkn(minor);
            break;
          case 6:
            this.skipTag(minor);
            break;
        }
      }
      skipMinorLen(minor) {
        if (minor <= 23)
          return minor;
        switch (minor) {
          case 24:
            return this.reader.u8();
          case 25:
            return this.reader.u16();
          case 26:
            return this.reader.u32();
          case 27:
            return Number(this.reader.u64());
          case 31:
            return -1;
          default:
            throw 1;
        }
      }
      // --------------------------------------------------------- Integer skipping
      skipUNint(minor) {
        if (minor <= 23)
          return;
        switch (minor) {
          case 24:
            return this.reader.skip(1);
          case 25:
            return this.reader.skip(2);
          case 26:
            return this.reader.skip(4);
          case 27:
            return this.reader.skip(8);
          default:
            throw 1;
        }
      }
      // ---------------------------------------------------------- Binary skipping
      skipBin(minor) {
        const length = this.skipMinorLen(minor);
        if (length >= 0)
          this.reader.skip(length);
        else {
          while (this.reader.peak() !== 255)
            this.skipBinChunk();
          this.reader.x++;
        }
      }
      skipBinChunk() {
        const octet = this.reader.u8();
        const major = octet >> 5;
        const minor = octet & 31;
        if (major !== 2)
          throw 2;
        if (minor > 27)
          throw 3;
        this.skipBin(minor);
      }
      // ---------------------------------------------------------- String skipping
      skipStr(minor) {
        const length = this.skipMinorLen(minor);
        if (length >= 0)
          this.reader.skip(length);
        else {
          while (this.reader.peak() !== 255)
            this.skipStrChunk();
          this.reader.x++;
        }
      }
      skipStrChunk() {
        const octet = this.reader.u8();
        const major = octet >> 5;
        const minor = octet & 31;
        if (major !== 3)
          throw 4;
        if (minor > 27)
          throw 5;
        this.skipStr(minor);
      }
      // ----------------------------------------------------------- Array skipping
      skipArr(minor) {
        const length = this.skipMinorLen(minor);
        if (length >= 0)
          this.skipN(length);
        else {
          while (this.reader.peak() !== 255)
            this.skipAny();
          this.reader.x++;
        }
      }
      // ---------------------------------------------------------- Object skipping
      skipObj(minor) {
        const length = this.readMinorLen(minor);
        if (length >= 0)
          return this.skipN(length * 2);
        else {
          while (this.reader.peak() !== 255) {
            this.skipAny();
            if (this.reader.peak() === 255)
              throw 7;
            this.skipAny();
          }
          this.reader.x++;
        }
      }
      // ------------------------------------------------------------- Tag skipping
      skipTag(minor) {
        const length = this.skipMinorLen(minor);
        if (length < 0)
          throw 1;
        this.skipAny();
      }
      // ----------------------------------------------------------- Token skipping
      skipTkn(minor) {
        switch (minor) {
          case 248 & 31:
            this.reader.skip(1);
            return;
          case 249 & 31:
            this.reader.skip(2);
            return;
          case 250 & 31:
            this.reader.skip(4);
            return;
          case 251 & 31:
            this.reader.skip(8);
            return;
        }
        if (minor <= 23)
          return;
        throw 1;
      }
      // --------------------------------------------------------------- Validation
      /**
       * Throws if at given offset in a buffer there is an invalid CBOR value, or
       * if the value does not span the exact length specified in `size`. I.e.
       * throws if:
       *
       * - The value is not a valid CBOR value.
       * - The value is shorter than `size`.
       * - The value is longer than `size`.
       *
       * @param value Buffer in which to validate CBOR value.
       * @param offset Offset at which the value starts.
       * @param size Expected size of the value.
       */
      validate(value, offset = 0, size = value.length) {
        this.reader.reset(value);
        this.reader.x = offset;
        const start = offset;
        this.skipAny();
        const end = this.reader.x;
        if (end - start !== size)
          throw 8;
      }
      // -------------------------------------------- One level reading - any value
      decodeLevel(value) {
        this.reader.reset(value);
        return this.readLevel();
      }
      /**
       * Decodes only one level of objects and arrays. Other values are decoded
       * completely.
       *
       * @returns One level of decoded CBOR value.
       */
      readLevel() {
        const octet = this.reader.u8();
        const major = octet >> 5;
        const minor = octet & 31;
        switch (major) {
          case 4:
            return this.readArrLevel(minor);
          case 5:
            return this.readObjLevel(minor);
          default:
            return super.readAnyRaw(octet);
        }
      }
      /**
       * Decodes primitive values, returns container values as `JsonPackValue`.
       *
       * @returns A primitive value, or CBOR container value as a blob.
       */
      readPrimitiveOrVal() {
        const octet = this.reader.peak();
        const major = octet >> 5;
        switch (major) {
          case 4:
          case 5:
            return this.readAsValue();
          default:
            return this.readAny();
        }
      }
      readAsValue() {
        const reader = this.reader;
        const start = reader.x;
        this.skipAny();
        const end = reader.x;
        return new JsonPackValue_1.JsonPackValue(reader.uint8.subarray(start, end));
      }
      // ----------------------------------------------- One level reading - object
      readObjLevel(minor) {
        const length = this.readMinorLen(minor);
        if (length >= 0)
          return this.readObjRawLevel(length);
        else
          return this.readObjIndefLevel();
      }
      readObjRawLevel(length) {
        const obj = {};
        for (let i = 0; i < length; i++) {
          const key = this.key();
          const value = this.readPrimitiveOrVal();
          obj[key] = value;
        }
        return obj;
      }
      readObjIndefLevel() {
        const obj = {};
        while (this.reader.peak() !== 255) {
          const key = this.key();
          if (this.reader.peak() === 255)
            throw 7;
          const value = this.readPrimitiveOrVal();
          obj[key] = value;
        }
        this.reader.x++;
        return obj;
      }
      // ------------------------------------------------ One level reading - array
      readArrLevel(minor) {
        const length = this.readMinorLen(minor);
        if (length >= 0)
          return this.readArrRawLevel(length);
        return this.readArrIndefLevel();
      }
      readArrRawLevel(length) {
        const arr = [];
        for (let i = 0; i < length; i++)
          arr.push(this.readPrimitiveOrVal());
        return arr;
      }
      readArrIndefLevel() {
        const arr = [];
        while (this.reader.peak() !== 255)
          arr.push(this.readPrimitiveOrVal());
        this.reader.x++;
        return arr;
      }
      // ---------------------------------------------------------- Shallow reading
      readHdr(expectedMajor) {
        const octet = this.reader.u8();
        const major = octet >> 5;
        if (major !== expectedMajor)
          throw 0;
        const minor = octet & 31;
        if (minor < 24)
          return minor;
        switch (minor) {
          case 24:
            return this.reader.u8();
          case 25:
            return this.reader.u16();
          case 26:
            return this.reader.u32();
          case 27:
            return Number(this.reader.u64());
          case 31:
            return -1;
        }
        throw 1;
      }
      readStrHdr() {
        return this.readHdr(
          3
          /* MAJOR.STR */
        );
      }
      readObjHdr() {
        return this.readHdr(
          5
          /* MAJOR.MAP */
        );
      }
      readArrHdr() {
        return this.readHdr(
          4
          /* MAJOR.ARR */
        );
      }
      findKey(key) {
        const size = this.readObjHdr();
        for (let i = 0; i < size; i++) {
          const k = this.key();
          if (k === key)
            return this;
          this.skipAny();
        }
        throw 9;
      }
      findIndex(index) {
        const size = this.readArrHdr();
        if (index >= size)
          throw 10;
        for (let i = 0; i < index; i++)
          this.skipAny();
        return this;
      }
      find(path3) {
        for (let i = 0; i < path3.length; i++) {
          const segment = path3[i];
          if (typeof segment === "string")
            this.findKey(segment);
          else
            this.findIndex(segment);
        }
        return this;
      }
    };
    exports.CborDecoder = CborDecoder;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/lib/async.js
var require_async = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/lib/async.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.fromSnapshot = exports.toSnapshot = void 0;
    var shared_1 = require_shared();
    var toSnapshot = async ({ fs: fs2, path: path3 = "/", separator = "/" }) => {
      const stats = await fs2.lstat(path3);
      if (stats.isDirectory()) {
        const list = await fs2.readdir(path3);
        const entries = {};
        const dir = path3.endsWith(separator) ? path3 : path3 + separator;
        const snapshots = await Promise.all(list.map((child) => (0, exports.toSnapshot)({ fs: fs2, path: `${dir}${child}`, separator })));
        for (let i = 0; i < list.length; i++) {
          if (snapshots[i])
            entries["" + list[i]] = snapshots[i];
        }
        return [0, {}, entries];
      } else if (stats.isFile()) {
        const buf = await fs2.readFile(path3);
        const uint8 = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
        return [1, {}, uint8];
      } else if (stats.isSymbolicLink()) {
        return [
          2,
          {
            target: await fs2.readlink(path3, { encoding: "utf8" })
          }
        ];
      }
      return null;
    };
    exports.toSnapshot = toSnapshot;
    var fromSnapshot = async (snapshot, { fs: fs2, path: path3 = "/", separator = "/" }) => {
      if (!snapshot)
        return;
      switch (snapshot[0]) {
        case 0: {
          if (!path3.endsWith(separator))
            path3 = path3 + separator;
          const [, , entries] = snapshot;
          await fs2.mkdir(path3, { recursive: true });
          for (const [name, child] of Object.entries(entries)) {
            (0, shared_1.validateEntryName)(name);
            await (0, exports.fromSnapshot)(child, { fs: fs2, path: `${path3}${name}`, separator });
          }
          break;
        }
        case 1: {
          const [, , data] = snapshot;
          await fs2.writeFile(path3, data);
          break;
        }
        case 2: {
          const [, { target }] = snapshot;
          await fs2.symlink(target, path3);
          break;
        }
      }
    };
    exports.fromSnapshot = fromSnapshot;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/lib/binary.js
var require_binary = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/lib/binary.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.fromBinarySnapshot = exports.toBinarySnapshot = exports.fromBinarySnapshotSync = exports.toBinarySnapshotSync = void 0;
    var CborEncoder_1 = require_CborEncoder();
    var CborDecoder_1 = require_CborDecoder();
    var sync_1 = require_sync();
    var async_1 = require_async();
    var shared_1 = require_shared();
    var encoder = new CborEncoder_1.CborEncoder(shared_1.writer);
    var decoder = new CborDecoder_1.CborDecoder();
    var toBinarySnapshotSync = (options) => {
      const snapshot = (0, sync_1.toSnapshotSync)(options);
      return encoder.encode(snapshot);
    };
    exports.toBinarySnapshotSync = toBinarySnapshotSync;
    var fromBinarySnapshotSync = (uint8, options) => {
      const snapshot = decoder.decode(uint8);
      (0, sync_1.fromSnapshotSync)(snapshot, options);
    };
    exports.fromBinarySnapshotSync = fromBinarySnapshotSync;
    var toBinarySnapshot = async (options) => {
      const snapshot = await (0, async_1.toSnapshot)(options);
      return encoder.encode(snapshot);
    };
    exports.toBinarySnapshot = toBinarySnapshot;
    var fromBinarySnapshot = async (uint8, options) => {
      const snapshot = decoder.decode(uint8);
      await (0, async_1.fromSnapshot)(snapshot, options);
    };
    exports.fromBinarySnapshot = fromBinarySnapshot;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/base64/lib/constants.js
var require_constants4 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/base64/lib/constants.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.hasBuffer = exports.alphabet = void 0;
    exports.alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    exports.hasBuffer = typeof import_buffer.Buffer === "function" && typeof import_buffer.Buffer.from === "function";
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/base64/lib/createToBase64Bin.js
var require_createToBase64Bin = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/base64/lib/createToBase64Bin.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.createToBase64Bin = void 0;
    var constants_1 = require_constants4();
    var createToBase64Bin = (chars = constants_1.alphabet, pad = "=") => {
      if (chars.length !== 64)
        throw new Error("chars must be 64 characters long");
      const table = chars.split("").map((c) => c.charCodeAt(0));
      const table2 = [];
      for (const c1 of table) {
        for (const c2 of table) {
          const two = (c1 << 8) + c2;
          table2.push(two);
        }
      }
      const doAddPadding = pad.length === 1;
      const E2 = doAddPadding ? pad.charCodeAt(0) : 0;
      const EE = doAddPadding ? E2 << 8 | E2 : 0;
      return (uint8, start, length, dest, offset) => {
        const extraLength = length % 3;
        const baseLength = length - extraLength;
        for (; start < baseLength; start += 3) {
          const o1 = uint8[start];
          const o2 = uint8[start + 1];
          const o3 = uint8[start + 2];
          const v1 = o1 << 4 | o2 >> 4;
          const v2 = (o2 & 15) << 8 | o3;
          dest.setInt32(offset, (table2[v1] << 16) + table2[v2]);
          offset += 4;
        }
        if (extraLength === 1) {
          const o1 = uint8[baseLength];
          if (doAddPadding) {
            dest.setInt32(offset, (table2[o1 << 4] << 16) + EE);
            offset += 4;
          } else {
            dest.setInt16(offset, table2[o1 << 4]);
            offset += 2;
          }
        } else if (extraLength) {
          const o1 = uint8[baseLength];
          const o2 = uint8[baseLength + 1];
          const v1 = o1 << 4 | o2 >> 4;
          const v2 = (o2 & 15) << 2;
          if (doAddPadding) {
            dest.setInt32(offset, (table2[v1] << 16) + (table[v2] << 8) + E2);
            offset += 4;
          } else {
            dest.setInt16(offset, table2[v1]);
            offset += 2;
            dest.setInt8(offset, table[v2]);
            offset += 1;
          }
        }
        return offset;
      };
    };
    exports.createToBase64Bin = createToBase64Bin;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/base64/lib/toBase64Bin.js
var require_toBase64Bin = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/base64/lib/toBase64Bin.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.toBase64Bin = void 0;
    var createToBase64Bin_1 = require_createToBase64Bin();
    exports.toBase64Bin = (0, createToBase64Bin_1.createToBase64Bin)();
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/json-pack/lib/json/JsonEncoder.js
var require_JsonEncoder = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/json-pack/lib/json/JsonEncoder.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.JsonEncoder = void 0;
    var toBase64Bin_1 = require_toBase64Bin();
    var JsonEncoder = class {
      constructor(writer) {
        this.writer = writer;
      }
      encode(value) {
        const writer = this.writer;
        writer.reset();
        this.writeAny(value);
        return writer.flush();
      }
      /**
       * Called when the encoder encounters a value that it does not know how to encode.
       *
       * @param value Some JavaScript value.
       */
      writeUnknown(value) {
        this.writeNull();
      }
      writeAny(value) {
        switch (typeof value) {
          case "boolean":
            return this.writeBoolean(value);
          case "number":
            return this.writeNumber(value);
          case "string":
            return this.writeStr(value);
          case "object": {
            if (value === null)
              return this.writeNull();
            const constr = value.constructor;
            switch (constr) {
              case Object:
                return this.writeObj(value);
              case Array:
                return this.writeArr(value);
              case Uint8Array:
                return this.writeBin(value);
              default:
                if (value instanceof Uint8Array)
                  return this.writeBin(value);
                if (Array.isArray(value))
                  return this.writeArr(value);
                return this.writeUnknown(value);
            }
          }
          case "undefined": {
            return this.writeUndef();
          }
          default:
            return this.writeUnknown(value);
        }
      }
      writeNull() {
        this.writer.u32(1853189228);
      }
      writeUndef() {
        const writer = this.writer;
        const length = 35;
        writer.ensureCapacity(length);
        const view = writer.view;
        let x = writer.x;
        view.setUint32(x, 577003892);
        x += 4;
        view.setUint32(x, 1631215984);
        x += 4;
        view.setUint32(x, 1886153059);
        x += 4;
        view.setUint32(x, 1635019119);
        x += 4;
        view.setUint32(x, 1848599394);
        x += 4;
        view.setUint32(x, 1869753442);
        x += 4;
        view.setUint32(x, 1634952502);
        x += 4;
        view.setUint32(x, 876296567);
        x += 4;
        view.setUint16(x, 15677);
        x += 2;
        writer.uint8[x++] = 34;
        writer.x = x;
      }
      writeBoolean(bool) {
        if (bool)
          this.writer.u32(1953658213);
        else
          this.writer.u8u32(102, 1634497381);
      }
      writeNumber(num) {
        const str = num.toString();
        this.writer.ascii(str);
      }
      writeInteger(int) {
        this.writeNumber(int >> 0 === int ? int : Math.trunc(int));
      }
      writeUInteger(uint) {
        this.writeInteger(uint < 0 ? -uint : uint);
      }
      writeFloat(float) {
        this.writeNumber(float);
      }
      writeBin(buf) {
        const writer = this.writer;
        const length = buf.length;
        writer.ensureCapacity(38 + 3 + (length << 1));
        const view = writer.view;
        let x = writer.x;
        view.setUint32(x, 577003892);
        x += 4;
        view.setUint32(x, 1631215984);
        x += 4;
        view.setUint32(x, 1886153059);
        x += 4;
        view.setUint32(x, 1635019119);
        x += 4;
        view.setUint32(x, 1848602467);
        x += 4;
        view.setUint32(x, 1952805933);
        x += 4;
        view.setUint32(x, 1937011301);
        x += 4;
        view.setUint32(x, 1634548578);
        x += 4;
        view.setUint32(x, 1634952502);
        x += 4;
        view.setUint16(x, 13356);
        x += 2;
        x = (0, toBase64Bin_1.toBase64Bin)(buf, 0, length, view, x);
        writer.uint8[x++] = 34;
        writer.x = x;
      }
      writeStr(str) {
        const writer = this.writer;
        const length = str.length;
        writer.ensureCapacity(length * 4 + 2);
        if (length < 256) {
          const startX = writer.x;
          let x = startX;
          const uint8 = writer.uint8;
          uint8[x++] = 34;
          for (let i = 0; i < length; i++) {
            const code = str.charCodeAt(i);
            switch (code) {
              case 34:
              // "
              case 92:
                uint8[x++] = 92;
                break;
            }
            if (code < 32 || code > 126) {
              writer.x = startX;
              const jsonStr2 = JSON.stringify(str);
              writer.ensureCapacity(jsonStr2.length * 4 + 4);
              writer.utf8(jsonStr2);
              return;
            } else
              uint8[x++] = code;
          }
          uint8[x++] = 34;
          writer.x = x;
          return;
        }
        const jsonStr = JSON.stringify(str);
        writer.ensureCapacity(jsonStr.length * 4 + 4);
        writer.utf8(jsonStr);
      }
      writeAsciiStr(str) {
        const length = str.length;
        const writer = this.writer;
        writer.ensureCapacity(length * 2 + 2);
        const uint8 = writer.uint8;
        let x = writer.x;
        uint8[x++] = 34;
        for (let i = 0; i < length; i++) {
          const code = str.charCodeAt(i);
          switch (code) {
            case 34:
            // "
            case 92:
              uint8[x++] = 92;
              break;
          }
          uint8[x++] = code;
        }
        uint8[x++] = 34;
        writer.x = x;
      }
      writeArr(arr) {
        const writer = this.writer;
        writer.u8(91);
        const length = arr.length;
        const last = length - 1;
        for (let i = 0; i < last; i++) {
          this.writeAny(arr[i]);
          writer.u8(44);
        }
        if (last >= 0)
          this.writeAny(arr[last]);
        writer.u8(93);
      }
      writeArrSeparator() {
        this.writer.u8(44);
      }
      writeObj(obj) {
        const writer = this.writer;
        const keys = Object.keys(obj);
        const length = keys.length;
        if (!length)
          return writer.u16(31613);
        writer.u8(123);
        for (let i = 0; i < length; i++) {
          const key = keys[i];
          const value = obj[key];
          this.writeStr(key);
          writer.u8(58);
          this.writeAny(value);
          writer.u8(44);
        }
        writer.uint8[writer.x - 1] = 125;
      }
      writeObjSeparator() {
        this.writer.u8(44);
      }
      writeObjKeySeparator() {
        this.writer.u8(58);
      }
      // ------------------------------------------------------- Streaming encoding
      writeStartStr() {
        throw new Error("Method not implemented.");
      }
      writeStrChunk(str) {
        throw new Error("Method not implemented.");
      }
      writeEndStr() {
        throw new Error("Method not implemented.");
      }
      writeStartBin() {
        throw new Error("Method not implemented.");
      }
      writeBinChunk(buf) {
        throw new Error("Method not implemented.");
      }
      writeEndBin() {
        throw new Error("Method not implemented.");
      }
      writeStartArr() {
        this.writer.u8(91);
      }
      writeArrChunk(item) {
        throw new Error("Method not implemented.");
      }
      writeEndArr() {
        this.writer.u8(93);
      }
      writeStartObj() {
        this.writer.u8(123);
      }
      writeObjChunk(key, value) {
        throw new Error("Method not implemented.");
      }
      writeEndObj() {
        this.writer.u8(125);
      }
    };
    exports.JsonEncoder = JsonEncoder;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/base64/lib/createFromBase64Bin.js
var require_createFromBase64Bin = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/base64/lib/createFromBase64Bin.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.createFromBase64Bin = void 0;
    var constants_1 = require_constants4();
    var createFromBase64Bin = (chars = constants_1.alphabet, pad = "=") => {
      if (chars.length !== 64)
        throw new Error("chars must be 64 characters long");
      let max = 0;
      for (let i = 0; i < chars.length; i++)
        max = Math.max(max, chars.charCodeAt(i));
      const table = [];
      for (let i = 0; i <= max; i += 1)
        table[i] = -1;
      for (let i = 0; i < chars.length; i++)
        table[chars.charCodeAt(i)] = i;
      const doExpectPadding = pad.length === 1;
      const PAD = doExpectPadding ? pad.charCodeAt(0) : 0;
      return (view, offset, length) => {
        if (!length)
          return new Uint8Array(0);
        let padding = 0;
        if (length % 4 !== 0) {
          padding = 4 - length % 4;
          length += padding;
        } else {
          const end = offset + length;
          const last = end - 1;
          if (view.getUint8(last) === PAD) {
            padding = 1;
            if (length > 1 && view.getUint8(last - 1) === PAD)
              padding = 2;
          }
        }
        if (length % 4 !== 0)
          throw new Error("Base64 string length must be a multiple of 4");
        const mainEnd = offset + length - (padding ? 4 : 0);
        const bufferLength = (length >> 2) * 3 - padding;
        const buf = new Uint8Array(bufferLength);
        let j = 0;
        let i = offset;
        for (; i < mainEnd; i += 4) {
          const word2 = view.getUint32(i);
          const octet02 = word2 >>> 24;
          const octet12 = word2 >>> 16 & 255;
          const octet2 = word2 >>> 8 & 255;
          const octet3 = word2 & 255;
          const sextet02 = table[octet02];
          const sextet12 = table[octet12];
          const sextet2 = table[octet2];
          const sextet3 = table[octet3];
          if (sextet02 < 0 || sextet12 < 0 || sextet2 < 0 || sextet3 < 0)
            throw new Error("INVALID_BASE64_SEQ");
          buf[j] = sextet02 << 2 | sextet12 >> 4;
          buf[j + 1] = sextet12 << 4 | sextet2 >> 2;
          buf[j + 2] = sextet2 << 6 | sextet3;
          j += 3;
        }
        if (!padding)
          return buf;
        if (padding === 1) {
          const word2 = view.getUint16(mainEnd);
          const octet02 = word2 >> 8;
          const octet12 = word2 & 255;
          const octet2 = view.getUint8(mainEnd + 2);
          const sextet02 = table[octet02];
          const sextet12 = table[octet12];
          const sextet2 = table[octet2];
          if (sextet02 < 0 || sextet12 < 0 || sextet2 < 0)
            throw new Error("INVALID_BASE64_SEQ");
          buf[j] = sextet02 << 2 | sextet12 >> 4;
          buf[j + 1] = sextet12 << 4 | sextet2 >> 2;
          return buf;
        }
        const word = view.getUint16(mainEnd);
        const octet0 = word >> 8;
        const octet1 = word & 255;
        const sextet0 = table[octet0];
        const sextet1 = table[octet1];
        if (sextet0 < 0 || sextet1 < 0)
          throw new Error("INVALID_BASE64_SEQ");
        buf[j] = sextet0 << 2 | sextet1 >> 4;
        return buf;
      };
    };
    exports.createFromBase64Bin = createFromBase64Bin;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/base64/lib/fromBase64Bin.js
var require_fromBase64Bin = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/base64/lib/fromBase64Bin.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.fromBase64Bin = void 0;
    var createFromBase64Bin_1 = require_createFromBase64Bin();
    exports.fromBase64Bin = (0, createFromBase64Bin_1.createFromBase64Bin)();
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/json-pack/lib/json/util.js
var require_util4 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/json-pack/lib/json/util.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.findEndingQuote = void 0;
    var findEndingQuote = (uint8, x) => {
      const len = uint8.length;
      let char = uint8[x];
      let prev = 0;
      while (x < len) {
        if (char === 34 && prev !== 92)
          break;
        if (char === 92 && prev === 92)
          prev = 0;
        else
          prev = char;
        char = uint8[++x];
      }
      if (x === len)
        throw new Error("Invalid JSON");
      return x;
    };
    exports.findEndingQuote = findEndingQuote;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/json-pack/lib/json/JsonDecoder.js
var require_JsonDecoder = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/node_modules/@jsonjoy.com/json-pack/lib/json/JsonDecoder.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.JsonDecoder = exports.readKey = void 0;
    var decodeUtf8_1 = require_decodeUtf8();
    var Reader_1 = require_Reader();
    var fromBase64Bin_1 = require_fromBase64Bin();
    var util_1 = require_util4();
    var REGEX_REPLACE_ESCAPED_CHARS = /\\(b|f|n|r|t|"|\/|\\)/g;
    var escapedCharReplacer = (char) => {
      switch (char) {
        case "\\b":
          return "\b";
        case "\\f":
          return "\f";
        case "\\n":
          return "\n";
        case "\\r":
          return "\r";
        case "\\t":
          return "	";
        case '\\"':
          return '"';
        case "\\/":
          return "/";
        case "\\\\":
          return "\\";
      }
      return char;
    };
    var hasBinaryPrefix = (u8, x) => u8[x] === 100 && u8[x + 1] === 97 && u8[x + 2] === 116 && u8[x + 3] === 97 && u8[x + 4] === 58 && u8[x + 5] === 97 && u8[x + 6] === 112 && u8[x + 7] === 112 && u8[x + 8] === 108 && u8[x + 9] === 105 && u8[x + 10] === 99 && u8[x + 11] === 97 && u8[x + 12] === 116 && u8[x + 13] === 105 && u8[x + 14] === 111 && u8[x + 15] === 110 && u8[x + 16] === 47 && u8[x + 17] === 111 && u8[x + 18] === 99 && u8[x + 19] === 116 && u8[x + 20] === 101 && u8[x + 21] === 116 && u8[x + 22] === 45 && u8[x + 23] === 115 && u8[x + 24] === 116 && u8[x + 25] === 114 && u8[x + 26] === 101 && u8[x + 27] === 97 && u8[x + 28] === 109 && u8[x + 29] === 59 && u8[x + 30] === 98 && u8[x + 31] === 97 && u8[x + 32] === 115 && u8[x + 33] === 101 && u8[x + 34] === 54 && u8[x + 35] === 52 && u8[x + 36] === 44;
    var isUndefined = (u8, x) => (
      // u8[x++] === 0x22 &&  // "
      // u8[x++] === 0x64 &&  // d
      u8[x++] === 97 && // a
      u8[x++] === 116 && // t
      u8[x++] === 97 && // a
      u8[x++] === 58 && // :
      u8[x++] === 97 && // a
      u8[x++] === 112 && // p
      u8[x++] === 112 && // p
      u8[x++] === 108 && // l
      u8[x++] === 105 && // i
      u8[x++] === 99 && // c
      u8[x++] === 97 && // a
      u8[x++] === 116 && // t
      u8[x++] === 105 && // i
      u8[x++] === 111 && // o
      u8[x++] === 110 && // n
      u8[x++] === 47 && // /
      u8[x++] === 99 && // c
      u8[x++] === 98 && // b
      u8[x++] === 111 && // o
      u8[x++] === 114 && // r
      u8[x++] === 44 && // ,
      u8[x++] === 98 && // b
      u8[x++] === 97 && // a
      u8[x++] === 115 && // s
      u8[x++] === 101 && // e
      u8[x++] === 54 && // 6
      u8[x++] === 52 && // 4
      u8[x++] === 59 && // ;
      u8[x++] === 57 && // 9
      u8[x++] === 119 && // w
      u8[x++] === 61 && // =
      u8[x++] === 61 && // =
      u8[x++] === 34
    );
    var fromCharCode = String.fromCharCode;
    var readKey = (reader) => {
      const buf = reader.uint8;
      const len = buf.length;
      const points = [];
      let x = reader.x;
      let prev = 0;
      while (x < len) {
        let code = buf[x++];
        if ((code & 128) === 0) {
          if (prev === 92) {
            switch (code) {
              case 98:
                code = 8;
                break;
              case 102:
                code = 12;
                break;
              case 110:
                code = 10;
                break;
              case 114:
                code = 13;
                break;
              case 116:
                code = 9;
                break;
              case 34:
                code = 34;
                break;
              case 47:
                code = 47;
                break;
              case 92:
                code = 92;
                break;
              default:
                throw new Error("Invalid JSON");
            }
            prev = 0;
          } else {
            if (code === 34)
              break;
            prev = code;
            if (prev === 92)
              continue;
          }
        } else {
          const octet2 = buf[x++] & 63;
          if ((code & 224) === 192) {
            code = (code & 31) << 6 | octet2;
          } else {
            const octet3 = buf[x++] & 63;
            if ((code & 240) === 224) {
              code = (code & 31) << 12 | octet2 << 6 | octet3;
            } else {
              if ((code & 248) === 240) {
                const octet4 = buf[x++] & 63;
                let unit = (code & 7) << 18 | octet2 << 12 | octet3 << 6 | octet4;
                if (unit > 65535) {
                  unit -= 65536;
                  const unit0 = unit >>> 10 & 1023 | 55296;
                  unit = 56320 | unit & 1023;
                  points.push(unit0);
                  code = unit;
                } else {
                  code = unit;
                }
              }
            }
          }
        }
        points.push(code);
      }
      reader.x = x;
      return fromCharCode.apply(String, points);
    };
    exports.readKey = readKey;
    var JsonDecoder = class {
      constructor() {
        this.reader = new Reader_1.Reader();
      }
      read(uint8) {
        this.reader.reset(uint8);
        return this.readAny();
      }
      decode(uint8) {
        this.reader.reset(uint8);
        return this.readAny();
      }
      readAny() {
        this.skipWhitespace();
        const reader = this.reader;
        const x = reader.x;
        const uint8 = reader.uint8;
        const char = uint8[x];
        switch (char) {
          case 34: {
            if (uint8[x + 1] === 100) {
              const bin = this.tryReadBin();
              if (bin)
                return bin;
              if (isUndefined(uint8, x + 2)) {
                reader.x = x + 35;
                return void 0;
              }
            }
            return this.readStr();
          }
          case 91:
            return this.readArr();
          case 102:
            return this.readFalse();
          case 110:
            return this.readNull();
          case 116:
            return this.readTrue();
          case 123:
            return this.readObj();
          default:
            if (char >= 48 && char <= 57 || char === 45)
              return this.readNum();
            throw new Error("Invalid JSON");
        }
      }
      skipWhitespace() {
        const reader = this.reader;
        const uint8 = reader.uint8;
        let x = reader.x;
        let char = 0;
        while (true) {
          char = uint8[x];
          switch (char) {
            case 32:
            case 9:
            case 10:
            case 13:
              x++;
              continue;
            default:
              reader.x = x;
              return;
          }
        }
      }
      readNull() {
        if (this.reader.u32() !== 1853189228)
          throw new Error("Invalid JSON");
        return null;
      }
      readTrue() {
        if (this.reader.u32() !== 1953658213)
          throw new Error("Invalid JSON");
        return true;
      }
      readFalse() {
        const reader = this.reader;
        if (reader.u8() !== 102 || reader.u32() !== 1634497381)
          throw new Error("Invalid JSON");
        return false;
      }
      readBool() {
        const reader = this.reader;
        switch (reader.uint8[reader.x]) {
          case 102:
            return this.readFalse();
          case 116:
            return this.readTrue();
          default:
            throw new Error("Invalid JSON");
        }
      }
      readNum() {
        const reader = this.reader;
        const uint8 = reader.uint8;
        let x = reader.x;
        let c = uint8[x++];
        const c1 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c2 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c3 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c4 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c5 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c6 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c7 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6, c7);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c8 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6, c7, c8);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c9 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6, c7, c8, c9);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c10 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6, c7, c8, c9, c10);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c11 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c12 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c13 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c14 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c15 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c16 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c17 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16, c17);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c18 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16, c17, c18);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c19 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16, c17, c18, c19);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c20 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16, c17, c18, c19, c20);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c21 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16, c17, c18, c19, c20, c21);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c22 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16, c17, c18, c19, c20, c21, c22);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c23 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16, c17, c18, c19, c20, c21, c22, c23);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        const c24 = c;
        c = uint8[x++];
        if (!c || (c < 45 || c > 57) && c !== 43 && c !== 69 && c !== 101) {
          reader.x = x - 1;
          const num = +fromCharCode(c1, c2, c3, c4, c5, c6, c7, c8, c9, c10, c11, c12, c13, c14, c15, c16, c17, c18, c19, c20, c21, c22, c23, c24);
          if (num !== num)
            throw new Error("Invalid JSON");
          return num;
        }
        throw new Error("Invalid JSON");
      }
      readStr() {
        const reader = this.reader;
        const uint8 = reader.uint8;
        const char = uint8[reader.x++];
        if (char !== 34)
          throw new Error("Invalid JSON");
        const x0 = reader.x;
        const x1 = (0, util_1.findEndingQuote)(uint8, x0);
        let str = (0, decodeUtf8_1.decodeUtf8)(uint8, x0, x1 - x0);
        str = str.replace(REGEX_REPLACE_ESCAPED_CHARS, escapedCharReplacer);
        reader.x = x1 + 1;
        return str;
      }
      tryReadBin() {
        const reader = this.reader;
        const u8 = reader.uint8;
        let x = reader.x;
        if (u8[x++] !== 34)
          return void 0;
        const hasDataUrlPrefix = hasBinaryPrefix(u8, x);
        if (!hasDataUrlPrefix)
          return void 0;
        x += 37;
        const x0 = x;
        x = (0, util_1.findEndingQuote)(u8, x);
        reader.x = x0;
        const bin = (0, fromBase64Bin_1.fromBase64Bin)(reader.view, x0, x - x0);
        reader.x = x + 1;
        return bin;
      }
      readBin() {
        const reader = this.reader;
        const u8 = reader.uint8;
        let x = reader.x;
        if (u8[x++] !== 34)
          throw new Error("Invalid JSON");
        const hasDataUrlPrefix = hasBinaryPrefix(u8, x);
        if (!hasDataUrlPrefix)
          throw new Error("Invalid JSON");
        x += 37;
        const x0 = x;
        x = (0, util_1.findEndingQuote)(u8, x);
        reader.x = x0;
        const bin = (0, fromBase64Bin_1.fromBase64Bin)(reader.view, x0, x - x0);
        reader.x = x + 1;
        return bin;
      }
      readArr() {
        const reader = this.reader;
        if (reader.u8() !== 91)
          throw new Error("Invalid JSON");
        const arr = [];
        const uint8 = reader.uint8;
        let first = true;
        while (true) {
          this.skipWhitespace();
          const char = uint8[reader.x];
          if (char === 93)
            return reader.x++, arr;
          if (char === 44)
            reader.x++;
          else if (!first)
            throw new Error("Invalid JSON");
          this.skipWhitespace();
          arr.push(this.readAny());
          first = false;
        }
      }
      readObj() {
        const reader = this.reader;
        if (reader.u8() !== 123)
          throw new Error("Invalid JSON");
        const obj = {};
        const uint8 = reader.uint8;
        let first = true;
        while (true) {
          this.skipWhitespace();
          let char = uint8[reader.x];
          if (char === 125)
            return reader.x++, obj;
          if (char === 44)
            reader.x++;
          else if (!first)
            throw new Error("Invalid JSON");
          this.skipWhitespace();
          char = uint8[reader.x++];
          if (char !== 34)
            throw new Error("Invalid JSON");
          const key = (0, exports.readKey)(reader);
          if (key === "__proto__")
            throw new Error("Invalid JSON");
          this.skipWhitespace();
          if (reader.u8() !== 58)
            throw new Error("Invalid JSON");
          this.skipWhitespace();
          obj[key] = this.readAny();
          first = false;
        }
      }
    };
    exports.JsonDecoder = JsonDecoder;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/lib/json.js
var require_json2 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/lib/json.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.fromJsonSnapshot = exports.toJsonSnapshot = exports.fromJsonSnapshotSync = exports.toJsonSnapshotSync = void 0;
    var JsonEncoder_1 = require_JsonEncoder();
    var JsonDecoder_1 = require_JsonDecoder();
    var sync_1 = require_sync();
    var async_1 = require_async();
    var shared_1 = require_shared();
    var encoder = new JsonEncoder_1.JsonEncoder(shared_1.writer);
    var decoder = new JsonDecoder_1.JsonDecoder();
    var toJsonSnapshotSync = (options) => {
      const snapshot = (0, sync_1.toSnapshotSync)(options);
      return encoder.encode(snapshot);
    };
    exports.toJsonSnapshotSync = toJsonSnapshotSync;
    var fromJsonSnapshotSync = (uint8, options) => {
      const snapshot = decoder.read(uint8);
      (0, sync_1.fromSnapshotSync)(snapshot, options);
    };
    exports.fromJsonSnapshotSync = fromJsonSnapshotSync;
    var toJsonSnapshot = async (options) => {
      const snapshot = await (0, async_1.toSnapshot)(options);
      return encoder.encode(snapshot);
    };
    exports.toJsonSnapshot = toJsonSnapshot;
    var fromJsonSnapshot = async (uint8, options) => {
      const snapshot = decoder.read(uint8);
      await (0, async_1.fromSnapshot)(snapshot, options);
    };
    exports.fromJsonSnapshot = fromJsonSnapshot;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/lib/index.js
var require_lib6 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-snapshot/lib/index.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    var tslib_1 = (init_tslib_es6(), __toCommonJS(tslib_es6_exports));
    tslib_1.__exportStar(require_constants3(), exports);
    tslib_1.__exportStar(require_sync(), exports);
    tslib_1.__exportStar(require_binary(), exports);
    tslib_1.__exportStar(require_json2(), exports);
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/options.js
var require_options = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/options.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.getWriteFileOptions = exports.writeFileDefaults = exports.getRealpathOptsAndCb = exports.getRealpathOptions = exports.getStatfsOptsAndCb = exports.getStatfsOptions = exports.getStatOptsAndCb = exports.getStatOptions = exports.getAppendFileOptsAndCb = exports.getAppendFileOpts = exports.getOpendirOptsAndCb = exports.getOpendirOptions = exports.getReaddirOptsAndCb = exports.getReaddirOptions = exports.getReadFileOptions = exports.getRmOptsAndCb = exports.getRmdirOptions = exports.getDefaultOptsAndCb = exports.getDefaultOpts = exports.optsDefaults = exports.getMkdirOptions = void 0;
    exports.getOptions = getOptions;
    exports.optsGenerator = optsGenerator;
    exports.optsAndCbGenerator = optsAndCbGenerator;
    var fs_node_utils_1 = require_lib2();
    var util_1 = require_util2();
    var mkdirDefaults = {
      mode: 511,
      recursive: false
    };
    var getMkdirOptions = (options) => {
      if (typeof options === "number")
        return Object.assign({}, mkdirDefaults, { mode: options });
      return Object.assign({}, mkdirDefaults, options);
    };
    exports.getMkdirOptions = getMkdirOptions;
    var ERRSTR_OPTS = (tipeof) => `Expected options to be either an object or a string, but got ${tipeof} instead`;
    function getOptions(defaults, options) {
      let opts;
      if (!options)
        return defaults;
      else {
        const tipeof = typeof options;
        switch (tipeof) {
          case "string":
            opts = Object.assign({}, defaults, { encoding: options });
            break;
          case "object":
            opts = Object.assign({}, defaults, options);
            break;
          default:
            throw TypeError(ERRSTR_OPTS(tipeof));
        }
      }
      if (opts.encoding !== "buffer")
        (0, fs_node_utils_1.assertEncoding)(opts.encoding);
      return opts;
    }
    function optsGenerator(defaults) {
      return (options) => getOptions(defaults, options);
    }
    function optsAndCbGenerator(getOpts) {
      return (options, callback) => typeof options === "function" ? [getOpts(), options] : [getOpts(options), (0, util_1.validateCallback)(callback)];
    }
    exports.optsDefaults = {
      encoding: "utf8"
    };
    exports.getDefaultOpts = optsGenerator(exports.optsDefaults);
    exports.getDefaultOptsAndCb = optsAndCbGenerator(exports.getDefaultOpts);
    var rmdirDefaults = {
      recursive: false
    };
    var getRmdirOptions = (options) => {
      return Object.assign({}, rmdirDefaults, options);
    };
    exports.getRmdirOptions = getRmdirOptions;
    var getRmOpts = optsGenerator(exports.optsDefaults);
    exports.getRmOptsAndCb = optsAndCbGenerator(getRmOpts);
    var readFileOptsDefaults = {
      flag: "r"
    };
    exports.getReadFileOptions = optsGenerator(readFileOptsDefaults);
    var readdirDefaults = {
      encoding: "utf8",
      recursive: false,
      withFileTypes: false
    };
    exports.getReaddirOptions = optsGenerator(readdirDefaults);
    exports.getReaddirOptsAndCb = optsAndCbGenerator(exports.getReaddirOptions);
    var opendirDefaults = {
      encoding: "utf8",
      bufferSize: 32,
      recursive: false
    };
    exports.getOpendirOptions = optsGenerator(opendirDefaults);
    exports.getOpendirOptsAndCb = optsAndCbGenerator(exports.getOpendirOptions);
    var appendFileDefaults = {
      encoding: "utf8",
      mode: 438,
      flag: fs_node_utils_1.FLAGS[fs_node_utils_1.FLAGS.a]
    };
    exports.getAppendFileOpts = optsGenerator(appendFileDefaults);
    exports.getAppendFileOptsAndCb = optsAndCbGenerator(exports.getAppendFileOpts);
    var statDefaults = {
      bigint: false
    };
    var getStatOptions = (options = {}) => Object.assign({}, statDefaults, options);
    exports.getStatOptions = getStatOptions;
    var getStatOptsAndCb = (options, callback) => typeof options === "function" ? [(0, exports.getStatOptions)(), options] : [(0, exports.getStatOptions)(options), (0, util_1.validateCallback)(callback)];
    exports.getStatOptsAndCb = getStatOptsAndCb;
    var statfsDefaults = {
      bigint: false
    };
    var getStatfsOptions = (options = {}) => Object.assign({}, statfsDefaults, options);
    exports.getStatfsOptions = getStatfsOptions;
    var getStatfsOptsAndCb = (options, callback) => typeof options === "function" ? [(0, exports.getStatfsOptions)(), options] : [(0, exports.getStatfsOptions)(options), (0, util_1.validateCallback)(callback)];
    exports.getStatfsOptsAndCb = getStatfsOptsAndCb;
    var realpathDefaults = exports.optsDefaults;
    exports.getRealpathOptions = optsGenerator(realpathDefaults);
    exports.getRealpathOptsAndCb = optsAndCbGenerator(exports.getRealpathOptions);
    exports.writeFileDefaults = {
      encoding: "utf8",
      mode: 438,
      flag: fs_node_utils_1.FLAGS[fs_node_utils_1.FLAGS.w]
    };
    exports.getWriteFileOptions = optsGenerator(exports.writeFileDefaults);
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/Dir.js
var require_Dir = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/Dir.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.Dir = void 0;
    var fs_node_utils_1 = require_lib2();
    var argErrors_1 = require_argErrors();
    var validators_1 = require_validators();
    var Dirent_1 = require_Dirent();
    var util_1 = require_util2();
    var DEFAULT_ENCODING = { encoding: "utf8" };
    var dirClosed = () => (0, argErrors_1.withCode)(new Error("Directory handle was closed"), "ERR_DIR_CLOSED");
    var dirBusy = () => (0, argErrors_1.withCode)(new Error("Cannot do synchronous work on directory handle with concurrent asynchronous operations"), "ERR_DIR_CONCURRENT_OPERATION");
    var Dir = class _Dir {
      /**
       * @todo Node builds a Dir on a directory handle with `read(encoding, bufferSize)` and `close()`;
       *     this one walks a `Link` directly, so `new fs.Dir(someHandle, path)` cannot work. Extend
       *     `Superblock` with directory handles.
       *
       * @todo Get rid of `process` (specifically `process.nextTick`) globals in this file. Replace it
       *     by something, or DI inject the "environment" (such as `process`).
       *
       * @param path The path the directory was opened with, kept verbatim as `dir.path`.
       */
      constructor(handle, path3, options) {
        this.levels = [];
        this.closed = false;
        this.operationQueue = null;
        if (handle === null || handle === void 0)
          throw (0, argErrors_1.withCode)(new TypeError('The "handle" argument must be specified'), "ERR_MISSING_ARGS");
        const type = typeof options;
        const given = options === null || options === void 0 || type === "function" ? DEFAULT_ENCODING : type === "string" ? { encoding: options } : options;
        const opts = { bufferSize: 32, ...given };
        (0, validators_1.validateUint32)(opts.bufferSize, "options.bufferSize", true);
        this.options = opts;
        this._path = path3;
        const parentPath = typeof path3 === "string" ? path3 : path3.toString();
        this.levels.push({ entries: handle.children[Symbol.iterator](), path: path3, parentPath });
      }
      readBase() {
        const levels = this.levels;
        const options = this.options;
        const encoding = options.encoding;
        const recursive = options.recursive;
        while (levels.length) {
          const level = levels[levels.length - 1];
          const { done, value } = level.entries.next();
          if (done) {
            levels.pop();
            continue;
          }
          const name = value[0];
          if (name === "." || name === "..")
            continue;
          const link = value[1];
          const dirent = Dirent_1.default.build(link, encoding, level.parentPath);
          if (recursive && dirent.isDirectory())
            this.descend(level.path, dirent.name, link);
          return dirent;
        }
        return null;
      }
      // TODO: Node opens the joined path, failing ENOENT on a `hex` or non-ASCII `latin1` name, we follow the link.
      descend(parent, name, link) {
        const path3 = (0, fs_node_utils_1.pathJoin)(parent, name);
        if (!link.getNode().canRead())
          throw (0, util_1.createError)("EACCES", "opendir", path3);
        this.levels.push({ entries: link.children[Symbol.iterator](), path: path3, parentPath: path3 });
      }
      readPromise() {
        return new Promise((resolve, reject) => {
          this.readImpl((err, entry) => {
            if (err)
              reject(err);
            else
              resolve(entry ?? null);
          });
        });
      }
      readImpl(callback) {
        if (this.closed)
          throw dirClosed();
        if (callback === void 0)
          return this.readPromise();
        const cb = callback;
        (0, util_1.validateCallback)(cb);
        const queued = this.operationQueue;
        if (queued !== null) {
          queued.push(() => {
            try {
              this.readImpl(cb);
            } catch (err) {
              process.nextTick(cb, err);
            }
          });
          return;
        }
        this.operationQueue = [];
        let entry = null;
        let error = null;
        try {
          entry = this.readBase();
        } catch (err) {
          error = err;
        }
        process.nextTick(() => {
          process.nextTick(() => {
            const queue = this.operationQueue;
            this.operationQueue = null;
            if (queue)
              for (let i = 0; i < queue.length; i++)
                queue[i]();
          });
          if (error)
            cb(error);
          else
            cb(null, entry);
        });
      }
      // --------------------------------------------------------------------- IDir
      get path() {
        if (!(this instanceof _Dir))
          throw (0, argErrors_1.invalidThis)("Dir");
        return this._path;
      }
      close(callback) {
        if (callback === void 0) {
          if (this.closed)
            return Promise.reject(dirClosed());
          return new Promise((resolve, reject) => {
            this.close((err) => {
              if (err)
                reject(err);
              else
                resolve();
            });
          });
        }
        const cb = callback;
        (0, util_1.validateCallback)(cb);
        if (this.closed) {
          process.nextTick(cb, dirClosed());
          return;
        }
        const queued = this.operationQueue;
        if (queued !== null) {
          queued.push(() => {
            this.close(cb);
          });
          return;
        }
        this.closed = true;
        process.nextTick(cb, null);
      }
      closeSync() {
        if (this.closed)
          throw dirClosed();
        if (this.operationQueue !== null)
          throw dirBusy();
        this.closed = true;
      }
      read(callback) {
        if (arguments.length === 0)
          return this.readPromise();
        return this.readImpl(callback);
      }
      readSync() {
        if (this.closed)
          throw dirClosed();
        if (this.operationQueue !== null)
          throw dirBusy();
        return this.readBase();
      }
      async *entries() {
        try {
          while (true) {
            const entry = await this.read();
            if (entry === null)
              break;
            yield entry;
          }
        } finally {
          await this.close();
        }
      }
      async [Symbol.asyncDispose]() {
        if (this.closed)
          return;
        await this.close();
      }
      [Symbol.dispose]() {
        if (this.closed)
          return;
        this.closeSync();
      }
    };
    exports.Dir = Dir;
    Object.defineProperty(Dir.prototype, Symbol.asyncIterator, {
      enumerable: false,
      writable: true,
      configurable: true,
      value: Dir.prototype.entries
    });
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/volume.js
var require_volume = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/volume.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.FSWatcher = exports.StatWatcher = exports.Volume = void 0;
    exports.pathToSteps = pathToSteps;
    exports.dataToStr = dataToStr;
    exports.toUnixTimestamp = toUnixTimestamp;
    var path_1 = require_path();
    var fs_core_1 = require_lib3();
    var Stats_1 = require_Stats();
    var Dirent_1 = require_Dirent();
    var StatFs_1 = require_StatFs();
    var glob_1 = require_glob();
    var buffer_1 = require_buffer3();
    var setTimeoutUnref_1 = require_setTimeoutUnref();
    var stream_1 = require_stream();
    var fs_node_utils_1 = require_lib2();
    var events_1 = require_events();
    var FileHandle_1 = require_FileHandle();
    var util_1 = require_util3();
    var FsPromises_1 = require_FsPromises();
    var fs_print_1 = require_lib5();
    var fsSnapshot = require_lib6();
    var fs_node_utils_2 = require_lib2();
    var argErrors_1 = require_argErrors();
    var validators_1 = require_validators();
    var options_1 = require_options();
    var util_2 = require_util2();
    var readWriteArgs_1 = require_readWriteArgs();
    var Dir_1 = require_Dir();
    var cp_1 = require_cp();
    var { O_SYMLINK, F_OK, R_OK, W_OK, X_OK } = fs_node_utils_1.constants;
    var kMinPoolSpace = 128;
    function pathToSteps(path3) {
      return (0, fs_core_1.filenameToSteps)((0, util_2.pathToFilename)(path3));
    }
    function dataToStr(data, encoding = fs_node_utils_1.ENCODING_UTF8) {
      if (buffer_1.Buffer.isBuffer(data))
        return data.toString(encoding);
      else if (data instanceof Uint8Array)
        return (0, buffer_1.bufferFrom)(data).toString(encoding);
      else
        return String(data);
    }
    function toUnixTimestamp(time) {
      if (typeof time === "string" && +time == time) {
        return +time;
      }
      if (time instanceof Date) {
        return time.getTime() / 1e3;
      }
      if (isFinite(time)) {
        if (time < 0) {
          return Date.now() / 1e3;
        }
        return time;
      }
      throw new Error("Cannot parse time: " + time);
    }
    function validateUid(uid) {
      if (typeof uid !== "number")
        throw TypeError(fs_node_utils_2.ERRSTR.UID);
    }
    function validateGid(gid) {
      if (typeof gid !== "number")
        throw TypeError(fs_node_utils_2.ERRSTR.GID);
    }
    var Volume = class {
      get promises() {
        if (this.promisesApi === null)
          throw new Error("Promise is not supported in this environment.");
        return this.promisesApi;
      }
      constructor(_core = new fs_core_1.Superblock()) {
        this._core = _core;
        this.promisesApi = new FsPromises_1.FsPromises(this, FileHandle_1.FileHandle);
        this.openSync = (path3, flags, mode = 438) => {
          const modeNum = (0, util_2.modeToNumber)(mode);
          const fileName = (0, util_2.pathToFilename)(path3);
          const flagsNum = (0, util_2.flagsToNumber)(flags);
          return this._core.open(fileName, flagsNum, modeNum, !(flagsNum & O_SYMLINK));
        };
        this.open = (path3, flags, a, b) => {
          let mode = a;
          let callback = b;
          if (typeof a === "function") {
            mode = 438;
            callback = a;
          }
          mode = mode || 438;
          const modeNum = (0, util_2.modeToNumber)(mode);
          const fileName = (0, util_2.pathToFilename)(path3);
          const flagsNum = (0, util_2.flagsToNumber)(flags);
          this.wrapAsync(this._core.open, [fileName, flagsNum, modeNum, !(flagsNum & O_SYMLINK)], callback);
        };
        this.closeSync = (fd) => {
          this._core.close(fd);
        };
        this.close = (fd, callback) => {
          (0, fs_core_1.validateFd)(fd);
          const file = this._core.getFileByFdOrThrow(fd, "close");
          this.wrapAsync(this._core.close, [file.fd], callback);
        };
        this.readv = (fd, buffers, a, b) => {
          (0, validators_1.validateInt32)(fd, "fd", 0);
          const [position, callback] = (0, readWriteArgs_1.getVectorCallbackArgs)(buffers, a, b);
          Promise.resolve().then(() => {
            try {
              if (!buffers.length)
                throw (0, util_2.createError)("EINVAL", "read");
              callback(null, this._core.readv(fd, buffers, position), buffers);
            } catch (err) {
              callback(err, 0, buffers);
            }
          });
        };
        this.readvSync = (fd, buffers, position) => {
          const seek = (0, readWriteArgs_1.getVectorArgs)(buffers, position);
          (0, fs_core_1.validateFd)(fd);
          if (!buffers.length)
            throw (0, util_2.createError)("EINVAL", "read");
          return this._core.readv(fd, buffers, seek);
        };
        this._readfile = (id, flagsNum, encoding) => {
          let result;
          const isUserFd = typeof id === "number";
          const userOwnsFd = isUserFd && (0, fs_core_1.isFd)(id);
          let fd;
          if (userOwnsFd)
            fd = id;
          else
            fd = this.openSync(id, flagsNum);
          try {
            const file = this._core.getFileByFdOrThrow(fd, "fstat");
            if (file.node.isDirectory())
              throw (0, util_2.createError)("EISDIR", "read");
            const buffer = file.getBuffer();
            const start = userOwnsFd ? Math.min(file.position, buffer.length) : 0;
            file.position = buffer.length;
            result = (0, util_2.bufferToEncoding)(start ? buffer.subarray(start) : buffer, encoding);
          } finally {
            if (!userOwnsFd) {
              this.closeSync(fd);
            }
          }
          return result;
        };
        this.readFileSync = (file, options) => {
          const opts = (0, options_1.getReadFileOptions)(options);
          const flagsNum = (0, util_2.flagsToNumber)(opts.flag);
          return this._readfile(file, flagsNum, opts.encoding);
        };
        this.readFile = (id, a, b) => {
          const [opts, callback] = (0, options_1.optsAndCbGenerator)(options_1.getReadFileOptions)(a, b);
          const flagsNum = (0, util_2.flagsToNumber)(opts.flag);
          this.wrapAsync(this._readfile, [id, flagsNum, opts.encoding], callback);
        };
        this.writeSync = (fd, a, b, c, d) => {
          const [, buf, offset, length, position] = (0, util_2.getWriteSyncArgs)(fd, a, b, c, d);
          return this._write(fd, buf, offset, length, position);
        };
        this.write = (fd, a, b, c, d, e) => {
          const [, , buf, offset, length, position, cb] = (0, util_2.getWriteArgs)(fd, a, b, c, d, e);
          Promise.resolve().then(() => {
            try {
              cb(null, this._write(fd, buf, offset, length, position), a);
            } catch (err) {
              cb(err, 0, a);
            }
          });
        };
        this.writev = (fd, buffers, a, b) => {
          (0, validators_1.validateInt32)(fd, "fd", 0);
          const [position, callback] = (0, readWriteArgs_1.getVectorCallbackArgs)(buffers, a, b);
          if (!buffers.length) {
            queueMicrotask(() => callback(null, 0, buffers));
            return;
          }
          Promise.resolve().then(() => {
            try {
              callback(null, this.writevBase(fd, buffers, position), buffers);
            } catch (err) {
              callback(err, 0, buffers);
            }
          });
        };
        this.writevSync = (fd, buffers, position) => {
          const seek = (0, readWriteArgs_1.getVectorArgs)(buffers, position);
          if (!buffers.length)
            return 0;
          (0, fs_core_1.validateFd)(fd);
          return this.writevBase(fd, buffers, seek);
        };
        this.writeFileSync = (id, data, options) => {
          const opts = (0, options_1.getWriteFileOptions)(options);
          const flagsNum = (0, util_2.flagsToNumber)(opts.flag);
          const modeNum = (0, util_2.modeToNumber)(opts.mode);
          const buf = (0, fs_core_1.dataToBuffer)(data, opts.encoding);
          this._core.writeFile(id, buf, flagsNum, modeNum);
        };
        this.writeFile = (id, data, a, b) => {
          let options = a;
          let callback = b;
          if (typeof a === "function")
            [options, callback] = [options_1.writeFileDefaults, a];
          const cb = (0, util_2.validateCallback)(callback);
          const opts = (0, options_1.getWriteFileOptions)(options);
          const flagsNum = (0, util_2.flagsToNumber)(opts.flag);
          const modeNum = (0, util_2.modeToNumber)(opts.mode);
          const buf = (0, fs_core_1.dataToBuffer)(data, opts.encoding);
          this.wrapAsync(this._core.writeFile, [id, buf, flagsNum, modeNum], cb);
        };
        this.copyFileSync = (src, dest, flags) => {
          const srcFilename = (0, util_2.pathToFilename)(src);
          const destFilename = (0, util_2.pathToFilename)(dest);
          (0, cp_1.copyFileCore)(this._core, srcFilename, destFilename, (0, cp_1.getValidCopyFileMode)(flags));
        };
        this.copyFile = (src, dest, a, b) => {
          const srcFilename = (0, util_2.pathToFilename)(src);
          const destFilename = (0, util_2.pathToFilename)(dest);
          let flags;
          let callback;
          if (typeof a === "function")
            [flags, callback] = [0, a];
          else
            [flags, callback] = [a, b];
          (0, util_2.validateCallback)(callback);
          const flagsNum = (0, cp_1.getValidCopyFileMode)(flags);
          Promise.resolve().then(() => {
            try {
              (0, cp_1.copyFileCore)(this._core, srcFilename, destFilename, flagsNum);
            } catch (error) {
              callback(error);
              return;
            }
            callback(null);
          });
        };
        this.linkSync = (existingPath, newPath) => {
          const existingPathFilename = (0, util_2.pathToFilename)(existingPath);
          const newPathFilename = (0, util_2.pathToFilename)(newPath);
          this._core.link(existingPathFilename, newPathFilename);
        };
        this.link = (existingPath, newPath, callback) => {
          const existingPathFilename = (0, util_2.pathToFilename)(existingPath);
          const newPathFilename = (0, util_2.pathToFilename)(newPath);
          this.wrapAsync(this._core.link, [existingPathFilename, newPathFilename], callback);
        };
        this.unlinkSync = (path3) => {
          const filename = (0, util_2.pathToFilename)(path3);
          this._core.unlink(filename);
        };
        this.unlink = (path3, callback) => {
          const filename = (0, util_2.pathToFilename)(path3);
          this.wrapAsync(this._core.unlink, [filename], callback);
        };
        this.symlinkSync = (target, path3, type) => {
          const targetFilename = (0, util_2.pathToFilename)(target);
          const pathFilename = (0, util_2.pathToFilename)(path3);
          this._core.symlink(targetFilename, pathFilename);
        };
        this.symlink = (target, path3, a, b) => {
          const callback = (0, util_2.validateCallback)(typeof a === "function" ? a : b);
          const targetFilename = (0, util_2.pathToFilename)(target);
          const pathFilename = (0, util_2.pathToFilename)(path3);
          this.wrapAsync(this._core.symlink, [targetFilename, pathFilename], callback);
        };
        this._lstat = (filename, bigint = false, throwIfNoEntry = false) => {
          let link;
          try {
            link = this._core.getLinkOrThrow(filename, "lstat");
          } catch (err) {
            if (err.code === "ENOENT" && !throwIfNoEntry)
              return void 0;
            else
              throw err;
          }
          return Stats_1.default.build(link.getNode(), bigint);
        };
        this.lstatSync = (path3, options) => {
          const { throwIfNoEntry = true, bigint = false } = (0, options_1.getStatOptions)(options);
          return this._lstat((0, util_2.pathToFilename)(path3), bigint, throwIfNoEntry);
        };
        this.renameSync = (oldPath, newPath) => {
          const oldPathFilename = (0, util_2.pathToFilename)(oldPath);
          const newPathFilename = (0, util_2.pathToFilename)(newPath);
          this._core.rename(oldPathFilename, newPathFilename);
        };
        this.rename = (oldPath, newPath, callback) => {
          const oldPathFilename = (0, util_2.pathToFilename)(oldPath);
          const newPathFilename = (0, util_2.pathToFilename)(newPath);
          this.wrapAsync(this._core.rename, [oldPathFilename, newPathFilename], callback);
        };
        this.existsSync = (path3) => {
          try {
            return this._exists((0, util_2.pathToFilename)(path3)).ok;
          } catch (err) {
            return false;
          }
        };
        this.exists = (path3, callback) => {
          const filename = (0, util_2.pathToFilename)(path3);
          if (typeof callback !== "function")
            throw Error(fs_node_utils_2.ERRSTR.CB);
          Promise.resolve().then(() => {
            try {
              callback(this._exists(filename).ok);
            } catch (err) {
              callback(false);
            }
          });
        };
        this.accessSync = (path3, mode = F_OK) => {
          const filename = (0, util_2.pathToFilename)(path3);
          mode = mode | 0;
          this._access(filename, mode);
        };
        this.access = (path3, a, b) => {
          let mode = F_OK;
          let callback;
          if (typeof a !== "function")
            [mode, callback] = [a | 0, (0, util_2.validateCallback)(b)];
          else
            callback = a;
          const filename = (0, util_2.pathToFilename)(path3);
          this.wrapAsync(this._access, [filename, mode], callback);
        };
        this.appendFileSync = (id, data, options) => {
          const opts = (0, options_1.getAppendFileOpts)(options);
          if (!opts.flag || (0, fs_core_1.isFd)(id))
            opts.flag = "a";
          this.writeFileSync(id, data, opts);
        };
        this.appendFile = (id, data, a, b) => {
          const [opts, callback] = (0, options_1.getAppendFileOptsAndCb)(a, b);
          if (!opts.flag || (0, fs_core_1.isFd)(id))
            opts.flag = "a";
          this.writeFile(id, data, opts, callback);
        };
        this._readdir = (filename, options) => {
          const steps = (0, fs_core_1.filenameToSteps)(filename);
          const link = this._core.getResolvedLinkOrThrow(filename, "scandir");
          const node = link.getNode();
          if (!node.isDirectory())
            throw (0, util_2.createError)("ENOTDIR", "scandir", filename);
          if (!node.canRead())
            throw (0, util_2.createError)("EACCES", "scandir", filename);
          const list = [];
          for (const name of link.children.keys()) {
            const child = link.getChild(name);
            if (!child || name === "." || name === "..")
              continue;
            list.push(Dirent_1.default.build(child, options.encoding));
            if (options.recursive && child.children.size) {
              const recurseOptions = { ...options, recursive: true, withFileTypes: true };
              const childList = this._readdir(child.getPath(), recurseOptions);
              list.push(...childList);
            }
          }
          if (!fs_core_1.isWin && options.encoding !== "buffer")
            list.sort((a, b) => {
              if (a.name < b.name)
                return -1;
              if (a.name > b.name)
                return 1;
              return 0;
            });
          if (options.withFileTypes)
            return list;
          let filename2 = filename;
          if (fs_core_1.isWin)
            filename2 = filename2.replace(/\\/g, "/");
          return list.map((dirent) => {
            if (options.recursive) {
              let fullPath = (0, fs_node_utils_2.pathJoin)(dirent.parentPath, dirent.name.toString());
              if (fs_core_1.isWin) {
                fullPath = fullPath.replace(/\\/g, "/");
              }
              return fullPath.replace(filename2 + path_1.posix.sep, "");
            }
            return dirent.name;
          });
        };
        this.readdirSync = (path3, options) => {
          const opts = (0, options_1.getReaddirOptions)(options);
          const filename = (0, util_2.pathToFilename)(path3);
          return this._readdir(filename, opts);
        };
        this.readdir = (path3, a, b) => {
          const [options, callback] = (0, options_1.getReaddirOptsAndCb)(a, b);
          const filename = (0, util_2.pathToFilename)(path3);
          this.wrapAsync(this._readdir, [filename, options], callback);
        };
        this._readlink = (filename, encoding) => {
          const link = this._core.getLinkOrThrow(filename, "readlink");
          const node = link.getNode();
          if (!node.isSymlink())
            throw (0, util_2.createError)("EINVAL", "readlink", filename);
          return (0, fs_node_utils_1.strToEncoding)(node.symlink, encoding);
        };
        this.readlinkSync = (path3, options) => {
          const opts = (0, options_1.getDefaultOpts)(options);
          const filename = (0, util_2.pathToFilename)(path3);
          return this._readlink(filename, opts.encoding);
        };
        this.readlink = (path3, a, b) => {
          const [opts, callback] = (0, options_1.getDefaultOptsAndCb)(a, b);
          const filename = (0, util_2.pathToFilename)(path3);
          this.wrapAsync(this._readlink, [filename, opts.encoding], callback);
        };
        this._fsync = (fd) => {
          this._core.getFileByFdOrThrow(fd, "fsync");
        };
        this.fsyncSync = (fd) => {
          this._fsync(fd);
        };
        this.fsync = (fd, callback) => {
          this.wrapAsync(this._fsync, [fd], callback);
        };
        this._fdatasync = (fd) => {
          this._core.getFileByFdOrThrow(fd, "fdatasync");
        };
        this.fdatasyncSync = (fd) => {
          this._fdatasync(fd);
        };
        this.fdatasync = (fd, callback) => {
          this.wrapAsync(this._fdatasync, [fd], callback);
        };
        this._ftruncate = (fd, len) => {
          this._core.ftruncate(fd, len);
        };
        this.ftruncateSync = (fd, len) => {
          this._ftruncate(fd, len);
        };
        this.ftruncate = (fd, a, b) => {
          const len = typeof a === "number" ? a : 0;
          const callback = (0, util_2.validateCallback)(typeof a === "number" ? b : a);
          this.wrapAsync(this._ftruncate, [fd, len], callback);
        };
        this._truncate = (path3, len) => {
          const fd = this.openSync(path3, "r+");
          try {
            this.ftruncateSync(fd, len);
          } finally {
            this.closeSync(fd);
          }
        };
        this.truncateSync = (id, len) => {
          if ((0, fs_core_1.isFd)(id))
            return this.ftruncateSync(id, len);
          this._truncate(id, len);
        };
        this.truncate = (id, a, b) => {
          const len = typeof a === "number" ? a : 0;
          const callback = (0, util_2.validateCallback)(typeof a === "number" ? b : a);
          if ((0, fs_core_1.isFd)(id))
            return this.ftruncate(id, len, callback);
          this.wrapAsync(this._truncate, [id, len], callback);
        };
        this._futimes = (fd, atime, mtime) => {
          this._core.futimes(fd, atime, mtime);
        };
        this.futimesSync = (fd, atime, mtime) => {
          this._futimes(fd, toUnixTimestamp(atime), toUnixTimestamp(mtime));
        };
        this.futimes = (fd, atime, mtime, callback) => {
          this.wrapAsync(this._futimes, [fd, toUnixTimestamp(atime), toUnixTimestamp(mtime)], callback);
        };
        this._utimes = (filename, atime, mtime, followSymlinks = true) => {
          this._core.utimes(filename, atime, mtime, followSymlinks);
        };
        this.utimesSync = (path3, atime, mtime) => {
          this._utimes((0, util_2.pathToFilename)(path3), toUnixTimestamp(atime), toUnixTimestamp(mtime), true);
        };
        this.utimes = (path3, atime, mtime, callback) => {
          this.wrapAsync(this._utimes, [(0, util_2.pathToFilename)(path3), toUnixTimestamp(atime), toUnixTimestamp(mtime), true], callback);
        };
        this.lutimesSync = (path3, atime, mtime) => {
          this._utimes((0, util_2.pathToFilename)(path3), toUnixTimestamp(atime), toUnixTimestamp(mtime), false);
        };
        this.lutimes = (path3, atime, mtime, callback) => {
          this.wrapAsync(this._utimes, [(0, util_2.pathToFilename)(path3), toUnixTimestamp(atime), toUnixTimestamp(mtime), false], callback);
        };
        this.mkdirSync = (path3, options) => {
          const opts = (0, options_1.getMkdirOptions)(options);
          const modeNum = (0, util_2.modeToNumber)(opts.mode, 511);
          const filename = (0, util_2.pathToFilename)(path3);
          if (opts.recursive)
            return this._core.mkdirp(filename, modeNum);
          this._core.mkdir(filename, modeNum);
        };
        this.mkdir = (path3, a, b) => {
          const opts = (0, options_1.getMkdirOptions)(a);
          const callback = (0, util_2.validateCallback)(typeof a === "function" ? a : b);
          const modeNum = (0, util_2.modeToNumber)(opts.mode, 511);
          const filename = (0, util_2.pathToFilename)(path3);
          if (opts.recursive)
            this.wrapAsync(this._core.mkdirp, [filename, modeNum], callback);
          else
            this.wrapAsync(this._core.mkdir, [filename, modeNum], callback);
        };
        this._mkdtemp = (prefix, encoding, retry = 5) => {
          const filename = prefix + (0, util_2.genRndStr6)();
          try {
            this._core.mkdir(
              filename,
              511
              /* MODE.DIR */
            );
            return (0, fs_node_utils_1.strToEncoding)(filename, encoding);
          } catch (err) {
            if (err.code === "EEXIST") {
              if (retry > 1)
                return this._mkdtemp(prefix, encoding, retry - 1);
              else
                throw Error("Could not create temp dir.");
            } else
              throw err;
          }
        };
        this.mkdtempSync = (prefix, options) => {
          const { encoding } = (0, options_1.getDefaultOpts)(options);
          if (!prefix || typeof prefix !== "string")
            throw new TypeError("filename prefix is required");
          (0, util_2.nullCheck)(prefix);
          return this._mkdtemp(prefix, encoding);
        };
        this.mkdtemp = (prefix, a, b) => {
          const [{ encoding }, callback] = (0, options_1.getDefaultOptsAndCb)(a, b);
          if (!prefix || typeof prefix !== "string")
            throw new TypeError("filename prefix is required");
          if (!(0, util_2.nullCheck)(prefix))
            return;
          this.wrapAsync(this._mkdtemp, [prefix, encoding], callback);
        };
        this.rmdirSync = (path3, options) => {
          const opts = (0, options_1.getRmdirOptions)(options);
          this._core.rmdir((0, util_2.pathToFilename)(path3), opts.recursive);
        };
        this.rmdir = (path3, a, b) => {
          const opts = (0, options_1.getRmdirOptions)(a);
          const callback = (0, util_2.validateCallback)(typeof a === "function" ? a : b);
          this.wrapAsync(this._core.rmdir, [(0, util_2.pathToFilename)(path3), opts.recursive], callback);
        };
        this.rmSync = (path3, options) => {
          this._core.rm((0, util_2.pathToFilename)(path3), options?.force, options?.recursive);
        };
        this.rm = (path3, a, b) => {
          const [opts, callback] = (0, options_1.getRmOptsAndCb)(a, b);
          this.wrapAsync(this._core.rm, [(0, util_2.pathToFilename)(path3), opts?.force, opts?.recursive], callback);
        };
        this._fchmod = (fd, modeNum) => {
          this._core.fchmod(fd, modeNum);
        };
        this.fchmodSync = (fd, mode) => {
          this._fchmod(fd, (0, util_2.modeToNumber)(mode));
        };
        this.fchmod = (fd, mode, callback) => {
          this.wrapAsync(this._fchmod, [fd, (0, util_2.modeToNumber)(mode)], callback);
        };
        this._chmod = (filename, modeNum, followSymlinks = true) => {
          if (followSymlinks) {
            this._core.chmod(filename, modeNum);
          } else {
            this._core.lchmod(filename, modeNum);
          }
        };
        this.chmodSync = (path3, mode) => {
          const modeNum = (0, util_2.modeToNumber)(mode);
          const filename = (0, util_2.pathToFilename)(path3);
          this._chmod(filename, modeNum, true);
        };
        this.chmod = (path3, mode, callback) => {
          const modeNum = (0, util_2.modeToNumber)(mode);
          const filename = (0, util_2.pathToFilename)(path3);
          this.wrapAsync(this._chmod, [filename, modeNum], callback);
        };
        this._lchmod = (filename, modeNum) => {
          this._core.lchmod(filename, modeNum);
        };
        this.lchmodSync = (path3, mode) => {
          const modeNum = (0, util_2.modeToNumber)(mode);
          const filename = (0, util_2.pathToFilename)(path3);
          this._lchmod(filename, modeNum);
        };
        this.lchmod = (path3, mode, callback) => {
          const modeNum = (0, util_2.modeToNumber)(mode);
          const filename = (0, util_2.pathToFilename)(path3);
          this.wrapAsync(this._lchmod, [filename, modeNum], callback);
        };
        this._fchown = (fd, uid, gid) => {
          this._core.fchown(fd, uid, gid);
        };
        this.fchownSync = (fd, uid, gid) => {
          validateUid(uid);
          validateGid(gid);
          this._fchown(fd, uid, gid);
        };
        this.fchown = (fd, uid, gid, callback) => {
          validateUid(uid);
          validateGid(gid);
          this.wrapAsync(this._fchown, [fd, uid, gid], callback);
        };
        this._chown = (filename, uid, gid) => {
          this._core.chown(filename, uid, gid);
        };
        this.chownSync = (path3, uid, gid) => {
          validateUid(uid);
          validateGid(gid);
          this._chown((0, util_2.pathToFilename)(path3), uid, gid);
        };
        this.chown = (path3, uid, gid, callback) => {
          validateUid(uid);
          validateGid(gid);
          this.wrapAsync(this._chown, [(0, util_2.pathToFilename)(path3), uid, gid], callback);
        };
        this._lchown = (filename, uid, gid) => {
          this._core.lchown(filename, uid, gid);
        };
        this.lchownSync = (path3, uid, gid) => {
          validateUid(uid);
          validateGid(gid);
          this._lchown((0, util_2.pathToFilename)(path3), uid, gid);
        };
        this.lchown = (path3, uid, gid, callback) => {
          validateUid(uid);
          validateGid(gid);
          this.wrapAsync(this._lchown, [(0, util_2.pathToFilename)(path3), uid, gid], callback);
        };
        this.statWatchers = {};
        this.cpSync = (src, dest, options) => {
          const opts_ = (0, cp_1.getCpOptions)(options);
          const srcFilename = (0, util_2.pathToFilename)(src);
          const destFilename = (0, util_2.pathToFilename)(dest);
          (0, cp_1.cpSync)(this, srcFilename, destFilename, opts_);
        };
        this.cp = (src, dest, a, b) => {
          let options;
          let callback;
          if (typeof a === "function")
            [options, callback] = [void 0, a];
          else
            [options, callback] = [a, b];
          (0, util_2.validateCallback)(callback);
          const opts_ = (0, cp_1.getCpOptions)(options);
          const srcFilename = (0, util_2.pathToFilename)(src);
          const destFilename = (0, util_2.pathToFilename)(dest);
          (0, cp_1.cpAsync)(this, srcFilename, destFilename, opts_).then(() => callback(null, void 0), (error) => callback(error));
        };
        this.openAsBlob = async (path3, options) => {
          const filename = (0, util_2.pathToFilename)(path3);
          let link;
          try {
            link = this._core.getResolvedLinkOrThrow(filename, "open");
          } catch (error) {
            if (error && typeof error === "object" && error.code === "ENOENT") {
              throw (0, argErrors_1.withNativeCode)(new TypeError("Unable to open file as blob"), "ERR_INVALID_ARG_VALUE");
            }
            throw error;
          }
          const node = link.getNode();
          const buffer = node.getBuffer();
          const type = options?.type || "";
          return new Blob([buffer], { type });
        };
        this.glob = (pattern, options, callback) => {
          if (typeof options === "function") {
            callback = options;
            options = void 0;
          }
          const cb = (0, util_2.validateCallback)(callback);
          const walk = (0, glob_1.globWalk)(this, pattern, options);
          Promise.resolve().then(() => {
            const results = [];
            for (const match of walk)
              results.push(match);
            return results;
          }).then((results) => cb(null, results), cb);
        };
        this.globSync = (pattern, options) => (0, glob_1.globSync)(this, pattern, options);
        this._opendir = (filename, options, path3, errorPath) => {
          const result = this._core.getResolvedLinkResult(filename, "opendir");
          if (!result.ok)
            throw (0, util_2.createError)(result.err.code, "opendir", errorPath);
          const link = result.value;
          const node = link.getNode();
          if (!node.isDirectory())
            throw (0, util_2.createError)("ENOTDIR", "opendir", errorPath);
          if (!node.canRead())
            throw (0, util_2.createError)("EACCES", "opendir", errorPath);
          return new Dir_1.Dir(link, path3, options);
        };
        this.opendirSync = (path3, options) => {
          const filename = (0, util_2.pathToFilename)(path3);
          const opts = (0, options_1.getOpendirOptions)(options);
          return this._opendir(filename, opts, path3 instanceof Uint8Array ? (0, buffer_1.bufferFrom)(path3) : filename, "");
        };
        this.opendir = (path3, a, b) => {
          const [options, callback] = (0, options_1.getOpendirOptsAndCb)(a, b);
          const filename = (0, util_2.pathToFilename)(path3);
          const dirPath = path3 instanceof Uint8Array ? (0, buffer_1.bufferFrom)(path3) : filename;
          this.wrapAsync(this._opendir, [filename, options, dirPath, filename], callback);
        };
        const self2 = this;
        this.StatWatcher = class extends StatWatcher {
          constructor() {
            super(self2);
          }
        };
        const _ReadStream = FsReadStream;
        this.ReadStream = class extends _ReadStream {
          constructor(...args) {
            super(self2, ...args);
          }
        };
        const _WriteStream = FsWriteStream;
        this.WriteStream = class extends _WriteStream {
          constructor(...args) {
            super(self2, ...args);
          }
        };
        this.FSWatcher = class extends FSWatcher {
          constructor() {
            super(self2);
          }
        };
        const _realpath = (filename, encoding) => {
          const realLink = this._core.getResolvedLinkOrThrow(filename, "realpath");
          return (0, fs_node_utils_1.strToEncoding)(realLink.getPath() || "/", encoding);
        };
        const realpathImpl = (path3, a, b) => {
          const [opts, callback] = (0, options_1.getRealpathOptsAndCb)(a, b);
          const pathFilename = (0, util_2.pathToFilename)(path3);
          self2.wrapAsync(_realpath, [pathFilename, opts.encoding], callback);
        };
        const realpathSyncImpl = (path3, options) => _realpath((0, util_2.pathToFilename)(path3), (0, options_1.getRealpathOptions)(options).encoding);
        this.realpath = realpathImpl;
        this.realpath.native = realpathImpl;
        this.realpathSync = realpathSyncImpl;
        this.realpathSync.native = realpathSyncImpl;
        this.readSync = function(fd, a, b, c, d) {
          const { buffer, offset, length, position } = (0, readWriteArgs_1.getReadSyncArgs)(arguments.length, a, b, c, d);
          (0, fs_core_1.validateFd)(fd);
          return self2._core.read(fd, buffer, offset, length, position);
        };
        this.read = function(fd, a, b, c, d, e) {
          (0, validators_1.validateInt32)(fd, "fd", 0);
          const { buffer, offset, length, position, callback } = (0, readWriteArgs_1.getReadArgs)(arguments.length, a, b, c, d, e);
          if (length === 0) {
            queueMicrotask(() => callback(null, 0, buffer));
            return;
          }
          Promise.resolve().then(() => {
            try {
              callback(null, self2._core.read(fd, buffer, offset, length, position), buffer);
            } catch (err) {
              callback(err, 0, buffer);
            }
          });
        };
      }
      wrapAsync(method, args, callback) {
        (0, util_2.validateCallback)(callback);
        Promise.resolve().then(() => {
          let result;
          try {
            result = method.apply(this, args);
          } catch (err) {
            callback(err);
            return;
          }
          callback(null, result);
        });
      }
      reset() {
        this._core.reset();
      }
      toJSON(paths, json = {}, isRelative = false, asBuffer = false) {
        return this._core.toJSON(paths, json, isRelative, asBuffer);
      }
      fromJSON(json, cwd) {
        return this._core.fromJSON(json, cwd);
      }
      fromNestedJSON(json, cwd) {
        return this._core.fromNestedJSON(json, cwd);
      }
      // Legacy interface
      mountSync(mountpoint, json) {
        this._core.fromJSON(json, mountpoint);
      }
      _write(fd, buf, offset, length, position) {
        return this._core.write(fd, buf, offset, length, position);
      }
      writevBase(fd, buffers, position) {
        this._core.getFileByFdOrThrow(fd, "write");
        let p = position;
        let bytesWritten = 0;
        const length = buffers.length;
        for (let i = 0; i < length; i++) {
          const buffer = buffers[i];
          const nodeBuf = buffer_1.Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
          const bytes = this._core.write(fd, nodeBuf, 0, nodeBuf.byteLength, p);
          if (p !== null)
            p += bytes;
          bytesWritten += bytes;
          if (bytes < nodeBuf.byteLength)
            break;
        }
        return bytesWritten;
      }
      lstat(path3, a, b) {
        const [{ throwIfNoEntry = true, bigint = false }, callback] = (0, options_1.getStatOptsAndCb)(a, b);
        this.wrapAsync(this._lstat, [(0, util_2.pathToFilename)(path3), bigint, throwIfNoEntry], callback);
      }
      _stat(filename, bigint = false, throwIfNoEntry = true) {
        const result = this._core.getResolvedLinkResult(filename, "stat");
        if (result.ok) {
          return (0, fs_core_1.Ok)(Stats_1.default.build(result.value.getNode(), bigint));
        }
        if (result.err.code === "ENOENT" && !throwIfNoEntry) {
          return (0, fs_core_1.Ok)(void 0);
        } else {
          return result;
        }
      }
      _statOrThrow(filename, bigint = false, throwIfNoEntry = true) {
        const result = this._stat(filename, bigint, throwIfNoEntry);
        if (result.ok) {
          return result.value;
        } else {
          throw result.err.toError();
        }
      }
      statSync(path3, options) {
        const { bigint = true, throwIfNoEntry = true } = (0, options_1.getStatOptions)(options);
        const result = this._stat((0, util_2.pathToFilename)(path3), bigint, throwIfNoEntry);
        if (result.ok) {
          return result.value;
        } else {
          throw result.err.toError();
        }
      }
      stat(path3, a, b) {
        const [{ bigint = false, throwIfNoEntry = true }, callback] = (0, options_1.getStatOptsAndCb)(a, b);
        this.wrapAsync(this._statOrThrow, [(0, util_2.pathToFilename)(path3), bigint, throwIfNoEntry], callback);
      }
      fstatBase(fd, bigint = false) {
        const file = this._core.getFileByFd(fd);
        if (!file)
          throw (0, util_2.createError)("EBADF", "fstat");
        return Stats_1.default.build(file.node, bigint);
      }
      fstatSync(fd, options) {
        return this.fstatBase(fd, (0, options_1.getStatOptions)(options).bigint);
      }
      fstat(fd, a, b) {
        const [opts, callback] = (0, options_1.getStatOptsAndCb)(a, b);
        this.wrapAsync(this.fstatBase, [fd, opts.bigint], callback);
      }
      _exists(filename) {
        const result = this._stat(filename);
        return result.ok ? (0, fs_core_1.Ok)(true) : result;
      }
      _access(filename, mode) {
        const link = this._core.getResolvedLinkOrThrow(filename, "access");
        const node = link.getNode();
        if (mode === F_OK) {
          return;
        }
        if (mode & R_OK && !node.canRead()) {
          throw (0, util_2.createError)("EACCES", "access", filename);
        }
        if (mode & W_OK && !node.canWrite()) {
          throw (0, util_2.createError)("EACCES", "access", filename);
        }
        if (mode & X_OK && !node.canExecute()) {
          throw (0, util_2.createError)("EACCES", "access", filename);
        }
      }
      watchFile(path3, a, b) {
        const filename = (0, util_2.pathToFilename)(path3);
        let options = a;
        let listener = b;
        if (typeof options === "function") {
          listener = a;
          options = null;
        }
        if (typeof listener !== "function") {
          throw new TypeError('The "listener" argument must be of type function. Received ' + typeof listener);
        }
        let interval = 5007;
        let persistent = true;
        let bigint = false;
        if (options && typeof options === "object") {
          if (options.interval !== void 0) {
            if (typeof options.interval !== "number")
              throw new TypeError('The "options.interval" property must be of type number. Received ' + typeof options.interval);
            if (!Number.isInteger(options.interval) || options.interval < 0 || options.interval > 4294967295)
              throw new RangeError(`The value of "options.interval" is out of range. It must be an integer >= 0 && <= 4294967295. Received ${options.interval}`);
            interval = options.interval;
          }
          if (typeof options.persistent === "boolean")
            persistent = options.persistent;
          if (typeof options.bigint === "boolean")
            bigint = options.bigint;
        }
        let watcher = this.statWatchers[filename];
        if (!watcher) {
          watcher = new this.StatWatcher();
          watcher.start(filename, persistent, interval, bigint);
          this.statWatchers[filename] = watcher;
        }
        watcher.addListener("change", listener);
        return watcher;
      }
      unwatchFile(path3, listener) {
        const filename = (0, util_2.pathToFilename)(path3);
        const watcher = this.statWatchers[filename];
        if (!watcher)
          return;
        if (typeof listener === "function") {
          watcher.removeListener("change", listener);
        } else {
          watcher.removeAllListeners("change");
        }
        if (watcher.listenerCount("change") === 0) {
          watcher.stop();
          delete this.statWatchers[filename];
        }
      }
      createReadStream(path3, options) {
        return new this.ReadStream(path3, options);
      }
      createWriteStream(path3, options) {
        return new this.WriteStream(path3, options);
      }
      watch(path3, options, listener) {
        const filename = (0, util_2.pathToFilename)(path3);
        let givenOptions = options;
        if (typeof options === "function") {
          listener = options;
          givenOptions = null;
        }
        let { persistent, recursive, encoding, signal, throwIfNoEntry, ignore } = (0, options_1.getDefaultOpts)(givenOptions);
        if (persistent === void 0)
          persistent = true;
        if (recursive === void 0)
          recursive = false;
        const watcher = new this.FSWatcher();
        try {
          watcher.start(filename, persistent, recursive, encoding, ignore);
        } catch (err) {
          if (throwIfNoEntry === false && err.code === "ENOENT")
            return watcher;
          throw err;
        }
        if (listener) {
          watcher.addListener("change", listener);
        }
        if (signal) {
          if (signal.aborted) {
            watcher.close();
          } else {
            const onAbort = () => watcher.close();
            signal.addEventListener("abort", onAbort, { once: true });
            watcher.once("close", () => signal.removeEventListener("abort", onAbort));
          }
        }
        return watcher;
      }
      _statfs(filename, bigint = false) {
        this._core.getResolvedLinkOrThrow(filename, "statfs");
        return StatFs_1.default.build(this._core, bigint);
      }
      statfsSync(path3, options) {
        const { bigint = false } = (0, options_1.getStatfsOptions)(options);
        return this._statfs((0, util_2.pathToFilename)(path3), bigint);
      }
      statfs(path3, a, b) {
        const [{ bigint = false }, callback] = (0, options_1.getStatfsOptsAndCb)(a, b);
        this.wrapAsync(this._statfs, [(0, util_2.pathToFilename)(path3), bigint], callback);
      }
      // ---------------------------------------------------------------- Tree View
      toTree(opts = { separator: path_1.sep }) {
        return (0, fs_print_1.toTreeSync)(this, opts);
      }
      // ---------------------------------------------------------------- Snapshots
      toSnapshot(path3 = "/") {
        return fsSnapshot.toSnapshotSync({ fs: this, path: path3 });
      }
      fromSnapshot(snapshot, path3 = "/") {
        return fsSnapshot.fromSnapshotSync(snapshot, { fs: this, path: path3 });
      }
      toBinarySnapshot(path3 = "/") {
        return fsSnapshot.toBinarySnapshotSync({ fs: this, path: path3 });
      }
      fromBinarySnapshot(binary, path3 = "/") {
        return fsSnapshot.fromBinarySnapshotSync(binary, { fs: this, path: path3 });
      }
      toJsonSnapshot(path3 = "/") {
        const uint8 = fsSnapshot.toJsonSnapshotSync({ fs: this, path: path3 });
        return buffer_1.Buffer.from(uint8).toString("utf8");
      }
      fromJsonSnapshot(json, path3 = "/") {
        const uint8 = new Uint8Array(buffer_1.Buffer.from(json, "utf8"));
        return fsSnapshot.fromJsonSnapshotSync(uint8, { fs: this, path: path3 });
      }
    };
    exports.Volume = Volume;
    Volume.fromJSON = (json, cwd, opts) => new Volume(fs_core_1.Superblock.fromJSON(json, cwd, opts));
    Volume.fromNestedJSON = (json, cwd, opts) => new Volume(fs_core_1.Superblock.fromNestedJSON(json, cwd, opts));
    function emitStop(self2) {
      self2.emit("stop");
    }
    function buildZeroStats(bigint) {
      const stats = new Stats_1.default();
      const zero = bigint ? BigInt(0) : 0;
      const epoch = /* @__PURE__ */ new Date(0);
      stats.uid = zero;
      stats.gid = zero;
      stats.rdev = zero;
      stats.blksize = zero;
      stats.ino = zero;
      stats.size = zero;
      stats.blocks = zero;
      stats.atime = epoch;
      stats.mtime = epoch;
      stats.ctime = epoch;
      stats.birthtime = epoch;
      stats.atimeMs = zero;
      stats.mtimeMs = zero;
      stats.ctimeMs = zero;
      stats.birthtimeMs = zero;
      if (bigint) {
        stats.atimeNs = zero;
        stats.mtimeNs = zero;
        stats.ctimeNs = zero;
        stats.birthtimeNs = zero;
      }
      stats.dev = zero;
      stats.mode = zero;
      stats.nlink = zero;
      return stats;
    }
    var StatWatcher = class extends events_1.EventEmitter {
      constructor(vol) {
        super();
        this.bigint = false;
        this.fileExists = false;
        this.stopped = false;
        this.onInterval = () => {
          if (this.stopped)
            return;
          const stats = this.statSafe();
          if (stats) {
            if (!this.fileExists) {
              this.fileExists = true;
              const prev = this.prev;
              this.prev = stats;
              this.emit("change", stats, prev);
            } else if (this.hasChanged(stats)) {
              const prev = this.prev;
              this.prev = stats;
              this.emit("change", stats, prev);
            }
          } else if (this.fileExists) {
            this.fileExists = false;
            this.emit("change", buildZeroStats(this.bigint), this.prev);
          }
          this.loop();
        };
        this.vol = vol;
      }
      loop() {
        clearTimeout(this.timeoutRef);
        this.timeoutRef = this.setTimeout(this.onInterval, this.interval);
      }
      hasChanged(stats) {
        const prev = this.prev;
        return stats.mtimeMs !== prev.mtimeMs || stats.ctimeMs !== prev.ctimeMs || stats.size !== prev.size || stats.ino !== prev.ino || stats.mode !== prev.mode || stats.uid !== prev.uid || stats.gid !== prev.gid || stats.nlink !== prev.nlink;
      }
      statSafe() {
        try {
          return this.bigint ? this.vol.statSync(this.filename, { bigint: true }) : this.vol.statSync(this.filename);
        } catch {
          return null;
        }
      }
      start(path3, persistent = true, interval = 5007, bigint = false) {
        this.filename = (0, util_2.pathToFilename)(path3);
        this.setTimeout = persistent ? setTimeout.bind(typeof globalThis !== "undefined" ? globalThis : global) : setTimeoutUnref_1.default;
        this.interval = interval;
        this.bigint = bigint;
        const stats = this.statSafe();
        if (stats) {
          this.prev = stats;
          this.fileExists = true;
        } else {
          this.prev = buildZeroStats(bigint);
          this.fileExists = false;
          queueMicrotask(() => {
            if (!this.stopped)
              this.emit("change", this.prev, this.prev);
          });
        }
        this.loop();
      }
      stop() {
        this.stopped = true;
        clearTimeout(this.timeoutRef);
        queueMicrotask(() => {
          emitStop.call(this, this);
        });
      }
      /**
       * Keep the event loop alive while the watcher is active. Polling continues
       * either way; this only controls whether the process is kept running.
       */
      ref() {
        this.setTimeout = setTimeout.bind(typeof globalThis !== "undefined" ? globalThis : global);
        const ref = this.timeoutRef;
        if (ref && typeof ref === "object" && typeof ref.ref === "function")
          ref.ref();
        return this;
      }
      /** Let the process exit while the watcher is active. Polling continues. */
      unref() {
        this.setTimeout = setTimeoutUnref_1.default;
        const ref = this.timeoutRef;
        if (ref && typeof ref === "object" && typeof ref.unref === "function")
          ref.unref();
        return this;
      }
    };
    exports.StatWatcher = StatWatcher;
    var pool;
    function allocNewPool(poolSize) {
      pool = (0, buffer_1.bufferAllocUnsafe)(poolSize);
      pool.used = 0;
    }
    (0, util_1.inherits)(FsReadStream, stream_1.Readable);
    exports.ReadStream = FsReadStream;
    function FsReadStream(vol, path3, options) {
      if (!(this instanceof FsReadStream))
        return new FsReadStream(vol, path3, options);
      this._vol = vol;
      options = Object.assign({}, (0, options_1.getOptions)(options, {}));
      if (options.highWaterMark === void 0)
        options.highWaterMark = 64 * 1024;
      stream_1.Readable.call(this, options);
      this.path = (0, util_2.pathToFilename)(path3);
      this._fileHandle = options.fd && typeof options.fd !== "number" ? options.fd : null;
      this.fd = options.fd === void 0 ? null : typeof options.fd !== "number" ? options.fd.fd : options.fd;
      this.flags = options.flags === void 0 ? "r" : options.flags;
      this.mode = options.mode === void 0 ? 438 : options.mode;
      this.start = options.start;
      this.end = options.end;
      this.autoClose = options.autoClose === void 0 ? true : options.autoClose;
      this.pos = void 0;
      this.bytesRead = 0;
      if (this.start !== void 0) {
        if (typeof this.start !== "number") {
          throw new TypeError('"start" option must be a Number');
        }
        if (this.end === void 0) {
          this.end = Infinity;
        } else if (typeof this.end !== "number") {
          throw new TypeError('"end" option must be a Number');
        }
        if (this.start > this.end) {
          throw new Error('"start" option must be <= "end" option');
        }
        this.pos = this.start;
      }
      if (typeof this.fd !== "number")
        this.open();
      this.on("end", function() {
        if (this.autoClose) {
          if (this.destroy)
            this.destroy();
        }
      });
    }
    FsReadStream.prototype.open = function() {
      var self2 = this;
      this._vol.open(this.path, this.flags, this.mode, (er, fd) => {
        if (er) {
          if (self2.autoClose) {
            if (self2.destroy)
              self2.destroy();
          }
          self2.emit("error", er);
          return;
        }
        self2.fd = fd;
        self2.emit("open", fd);
        self2.read();
      });
    };
    FsReadStream.prototype._read = function(n) {
      if (typeof this.fd !== "number") {
        return this.once("open", function() {
          this._read(n);
        });
      }
      if (this.destroyed)
        return;
      if (!pool || pool.length - pool.used < kMinPoolSpace) {
        allocNewPool(this._readableState.highWaterMark);
      }
      var thisPool = pool;
      var toRead = Math.min(pool.length - pool.used, n);
      var start = pool.used;
      if (this.pos !== void 0)
        toRead = Math.min(this.end - this.pos + 1, toRead);
      if (toRead <= 0)
        return this.push(null);
      var self2 = this;
      this._vol.read(this.fd, pool, pool.used, toRead, this.pos, onread);
      if (this.pos !== void 0)
        this.pos += toRead;
      pool.used += toRead;
      function onread(er, bytesRead) {
        if (er) {
          if (self2.autoClose && self2.destroy) {
            self2.destroy();
          }
          self2.emit("error", er);
        } else {
          var b = null;
          if (bytesRead > 0) {
            self2.bytesRead += bytesRead;
            b = thisPool.slice(start, start + bytesRead);
          }
          self2.push(b);
        }
      }
    };
    FsReadStream.prototype._destroy = function(err, cb) {
      this.close((err2) => {
        cb(err || err2);
      });
    };
    FsReadStream.prototype.close = function(cb) {
      if (cb)
        this.once("close", cb);
      if (this.closed || typeof this.fd !== "number") {
        if (typeof this.fd !== "number") {
          this.once("open", closeOnOpen);
          return;
        }
        return queueMicrotask(() => this.emit("close"));
      }
      if (typeof this._readableState?.closed === "boolean") {
        this._readableState.closed = true;
      } else {
        this.closed = true;
      }
      if (this._fileHandle) {
        this._fileHandle.close().then(() => this.emit("close"), (er) => this.emit("error", er));
      } else {
        this._vol.close(this.fd, (er) => {
          if (er)
            this.emit("error", er);
          else
            this.emit("close");
        });
      }
      this.fd = null;
    };
    function closeOnOpen(fd) {
      this.close();
    }
    (0, util_1.inherits)(FsWriteStream, stream_1.Writable);
    exports.WriteStream = FsWriteStream;
    function FsWriteStream(vol, path3, options) {
      if (!(this instanceof FsWriteStream))
        return new FsWriteStream(vol, path3, options);
      this._vol = vol;
      options = Object.assign({}, (0, options_1.getOptions)(options, {}));
      stream_1.Writable.call(this, options);
      this.path = (0, util_2.pathToFilename)(path3);
      this._fileHandle = options.fd && typeof options.fd !== "number" ? options.fd : null;
      this.fd = options.fd === void 0 ? null : typeof options.fd !== "number" ? options.fd.fd : options.fd;
      this.flags = options.flags === void 0 ? "w" : options.flags;
      this.mode = options.mode === void 0 ? 438 : options.mode;
      this.start = options.start;
      this.autoClose = options.autoClose === void 0 ? true : !!options.autoClose;
      this.pos = void 0;
      this.bytesWritten = 0;
      this.pending = true;
      if (this.start !== void 0) {
        if (typeof this.start !== "number") {
          throw new TypeError('"start" option must be a Number');
        }
        if (this.start < 0) {
          throw new Error('"start" must be >= zero');
        }
        this.pos = this.start;
      }
      if (options.encoding)
        this.setDefaultEncoding(options.encoding);
      if (typeof this.fd !== "number")
        this.open();
      this.once("finish", function() {
        if (this.autoClose) {
          this.close();
        }
      });
    }
    FsWriteStream.prototype.open = function() {
      this._vol.open(this.path, this.flags, this.mode, function(er, fd) {
        if (er) {
          if (this.autoClose && this.destroy) {
            this.destroy();
          }
          this.emit("error", er);
          return;
        }
        this.fd = fd;
        this.pending = false;
        this.emit("open", fd);
      }.bind(this));
    };
    FsWriteStream.prototype._write = function(data, encoding, cb) {
      if (!(data instanceof buffer_1.Buffer || data instanceof Uint8Array))
        return this.emit("error", new Error("Invalid data"));
      if (typeof this.fd !== "number") {
        return this.once("open", function() {
          this._write(data, encoding, cb);
        });
      }
      var self2 = this;
      this._vol.write(this.fd, data, 0, data.length, this.pos, (er, bytes) => {
        if (er) {
          if (self2.autoClose && self2.destroy) {
            self2.destroy();
          }
          return cb(er);
        }
        self2.bytesWritten += bytes;
        cb();
      });
      if (this.pos !== void 0)
        this.pos += data.length;
    };
    FsWriteStream.prototype._writev = function(data, cb) {
      if (typeof this.fd !== "number") {
        return this.once("open", function() {
          this._writev(data, cb);
        });
      }
      const self2 = this;
      const len = data.length;
      const chunks = new Array(len);
      var size = 0;
      for (var i = 0; i < len; i++) {
        var chunk = data[i].chunk;
        chunks[i] = chunk;
        size += chunk.length;
      }
      const buf = buffer_1.Buffer.concat(chunks);
      this._vol.write(this.fd, buf, 0, buf.length, this.pos, (er, bytes) => {
        if (er) {
          if (self2.destroy)
            self2.destroy();
          return cb(er);
        }
        self2.bytesWritten += bytes;
        cb();
      });
      if (this.pos !== void 0)
        this.pos += size;
    };
    FsWriteStream.prototype.close = function(cb) {
      if (cb)
        this.once("close", cb);
      if (this.closed || typeof this.fd !== "number") {
        if (typeof this.fd !== "number") {
          this.once("open", closeOnOpen);
          return;
        }
        return queueMicrotask(() => this.emit("close"));
      }
      if (typeof this._writableState?.closed === "boolean") {
        this._writableState.closed = true;
      } else {
        this.closed = true;
      }
      if (this._fileHandle) {
        this._fileHandle.close().then(() => this.emit("close"), (er) => this.emit("error", er));
      } else {
        this._vol.close(this.fd, (er) => {
          if (er)
            this.emit("error", er);
          else
            this.emit("close");
        });
      }
      this.fd = null;
    };
    FsWriteStream.prototype._destroy = FsReadStream.prototype._destroy;
    FsWriteStream.prototype.destroySoon = FsWriteStream.prototype.end;
    var FSWatcher = class extends events_1.EventEmitter {
      constructor(vol) {
        super();
        this._filename = "";
        this._filenameEncoded = "";
        this._recursive = false;
        this._encoding = fs_node_utils_1.ENCODING_UTF8;
        this._closed = false;
        this._onEvent = (event) => {
          switch (event.type) {
            case 0:
            case 1:
              this._emit("rename", event.steps);
              break;
            case 4:
              if (event.oldSteps)
                this._emit("rename", event.oldSteps);
              this._emit("rename", event.steps);
              break;
            case 2:
            case 3:
              this._emit("change", event.steps);
              break;
          }
        };
        this._persist = () => {
          this._timer = setTimeout(this._persist, 1e6);
        };
        this._vol = vol;
      }
      _emit(type, relativeSteps) {
        const filename = relativeSteps.length ? relativeSteps.join(fs_node_utils_2.pathSep) : this._watcher.link.getName();
        if (this._ignore && this._ignore(filename))
          return;
        this.emit("change", type, (0, fs_node_utils_1.strToEncoding)(filename, this._encoding));
      }
      /**
       * Keep the event loop alive while the watcher is active. All watchers are
       * ref'ed by default (unless started with `persistent: false`). No-op when
       * already ref'ed, closed, or never started.
       */
      ref() {
        if (this._watcher && !this._closed && !this._timer)
          this._persist();
        return this;
      }
      /**
       * Let the process exit while the watcher is active. Events are still
       * delivered. No-op when already unref'ed.
       */
      unref() {
        clearTimeout(this._timer);
        this._timer = void 0;
        return this;
      }
      start(path3, persistent = true, recursive = false, encoding = fs_node_utils_1.ENCODING_UTF8, ignore) {
        this._filename = (0, util_2.pathToFilename)(path3);
        this._steps = (0, fs_core_1.filenameToSteps)(this._filename);
        this._filenameEncoded = (0, fs_node_utils_1.strToEncoding)(this._filename);
        this._recursive = recursive;
        this._encoding = encoding;
        this._ignore = ignore === void 0 ? void 0 : (0, fs_node_utils_1.watchIgnoreToMatcher)(ignore);
        try {
          this._watcher = new fs_core_1.CoreWatcher(this._vol._core, this._filename, { recursive });
        } catch (err) {
          throw (0, util_2.createWatchError)(err.code, this._filename);
        }
        this._link = this._watcher.link;
        this._watcher.changes.listen(this._onEvent);
        if (persistent)
          this._persist();
      }
      close() {
        clearTimeout(this._timer);
        this._timer = void 0;
        if (!this._watcher || this._closed)
          return;
        this._closed = true;
        this._watcher.close();
        queueMicrotask(() => this.emit("close"));
      }
    };
    exports.FSWatcher = FSWatcher;
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/index.js
var require_lib7 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/@jsonjoy.com/fs-node/lib/index.js"(exports) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.fsCommonObjectsList = exports.fsSynchronousApiList = exports.fsCallbackApiList = exports.FsPromises = exports.Dir = exports.FileHandle = exports.StatFs = exports.Dirent = exports.Stats = exports.toUnixTimestamp = exports.FSWatcher = exports.StatWatcher = exports.Volume = void 0;
    var tslib_1 = (init_tslib_es6(), __toCommonJS(tslib_es6_exports));
    var volume_1 = require_volume();
    Object.defineProperty(exports, "Volume", { enumerable: true, get: function() {
      return volume_1.Volume;
    } });
    Object.defineProperty(exports, "StatWatcher", { enumerable: true, get: function() {
      return volume_1.StatWatcher;
    } });
    Object.defineProperty(exports, "FSWatcher", { enumerable: true, get: function() {
      return volume_1.FSWatcher;
    } });
    Object.defineProperty(exports, "toUnixTimestamp", { enumerable: true, get: function() {
      return volume_1.toUnixTimestamp;
    } });
    var Stats_1 = require_Stats();
    Object.defineProperty(exports, "Stats", { enumerable: true, get: function() {
      return Stats_1.default;
    } });
    var Dirent_1 = require_Dirent();
    Object.defineProperty(exports, "Dirent", { enumerable: true, get: function() {
      return Dirent_1.default;
    } });
    var StatFs_1 = require_StatFs();
    Object.defineProperty(exports, "StatFs", { enumerable: true, get: function() {
      return StatFs_1.default;
    } });
    var FileHandle_1 = require_FileHandle();
    Object.defineProperty(exports, "FileHandle", { enumerable: true, get: function() {
      return FileHandle_1.FileHandle;
    } });
    var Dir_1 = require_Dir();
    Object.defineProperty(exports, "Dir", { enumerable: true, get: function() {
      return Dir_1.Dir;
    } });
    var FsPromises_1 = require_FsPromises();
    Object.defineProperty(exports, "FsPromises", { enumerable: true, get: function() {
      return FsPromises_1.FsPromises;
    } });
    tslib_1.__exportStar(require_options(), exports);
    tslib_1.__exportStar(require_util2(), exports);
    tslib_1.__exportStar(require_glob(), exports);
    var fs_node_utils_1 = require_lib2();
    Object.defineProperty(exports, "fsCallbackApiList", { enumerable: true, get: function() {
      return fs_node_utils_1.fsCallbackApiList;
    } });
    Object.defineProperty(exports, "fsSynchronousApiList", { enumerable: true, get: function() {
      return fs_node_utils_1.fsSynchronousApiList;
    } });
    Object.defineProperty(exports, "fsCommonObjectsList", { enumerable: true, get: function() {
      return fs_node_utils_1.fsCommonObjectsList;
    } });
  }
});

// ../../../../../../../../tmp/alpine-spike-deps/node_modules/memfs/lib/index.js
var require_lib8 = __commonJS({
  "../../../../../../../../tmp/alpine-spike-deps/node_modules/memfs/lib/index.js"(exports, module) {
    "use strict";
    init_inject_process();
    init_inject_buffer();
    Object.defineProperty(exports, "__esModule", { value: true });
    exports.memfs = exports.fs = exports.vol = exports.Volume = void 0;
    exports.createFsFromVolume = createFsFromVolume;
    var fs_node_1 = require_lib7();
    Object.defineProperty(exports, "Volume", { enumerable: true, get: function() {
      return fs_node_1.Volume;
    } });
    var fs_node_utils_1 = require_lib2();
    var { F_OK, R_OK, W_OK, X_OK } = fs_node_utils_1.constants;
    var getGlobalProcess = () => {
      const maybeProcess = typeof globalThis !== "undefined" ? globalThis.process : void 0;
      return maybeProcess ?? {};
    };
    var createProcess = (cwd, baseProcess = getGlobalProcess()) => ({
      cwd: () => cwd,
      platform: baseProcess.platform ?? "linux",
      emitWarning: baseProcess.emitWarning?.bind(baseProcess) ?? (() => {
      }),
      env: baseProcess.env ?? {},
      getuid: baseProcess.getuid?.bind(baseProcess),
      getgid: baseProcess.getgid?.bind(baseProcess)
    });
    exports.vol = fs_node_1.Volume.fromNestedJSON({}, "/", { process: createProcess("/") });
    var kStreams = /* @__PURE__ */ Symbol("streams");
    var streamSlot = (index) => ({
      get() {
        return this[kStreams][index];
      },
      set(value) {
        this[kStreams][index] = value;
      },
      enumerable: true,
      configurable: true
    });
    var streamDescriptors = {
      ReadStream: streamSlot(0),
      WriteStream: streamSlot(1),
      FileReadStream: streamSlot(2),
      FileWriteStream: streamSlot(3)
    };
    function createFsFromVolume(vol) {
      const fs2 = { F_OK, R_OK, W_OK, X_OK, constants: fs_node_utils_1.constants, Stats: fs_node_1.Stats, Dir: fs_node_1.Dir, Dirent: fs_node_1.Dirent };
      for (const method of fs_node_1.fsSynchronousApiList)
        if (typeof vol[method] === "function")
          fs2[method] = vol[method].bind(vol);
      for (const method of fs_node_1.fsCallbackApiList)
        if (typeof vol[method] === "function")
          fs2[method] = vol[method].bind(vol);
      fs2.StatWatcher = vol.StatWatcher;
      fs2.FSWatcher = vol.FSWatcher;
      fs2[kStreams] = [vol.ReadStream, vol.WriteStream, vol.ReadStream, vol.WriteStream];
      Object.defineProperties(fs2, streamDescriptors);
      fs2.promises = vol.promises;
      if (typeof vol.realpath === "function") {
        fs2.realpath = vol.realpath.bind(vol);
        if (typeof vol.realpath.native === "function") {
          fs2.realpath.native = vol.realpath.native.bind(vol);
        }
      }
      if (typeof vol.realpathSync === "function") {
        fs2.realpathSync = vol.realpathSync.bind(vol);
        if (typeof vol.realpathSync.native === "function") {
          fs2.realpathSync.native = vol.realpathSync.native.bind(vol);
        }
      }
      fs2._toUnixTimestamp = fs_node_1.toUnixTimestamp;
      fs2.__vol = vol;
      return fs2;
    }
    exports.fs = createFsFromVolume(exports.vol);
    var memfs2 = (json = {}, cwdOrOpts = "/") => {
      const opts = typeof cwdOrOpts === "string" ? { cwd: cwdOrOpts } : cwdOrOpts;
      const cwd = opts.cwd ?? (opts.process ? void 0 : "/");
      const process2 = opts.process ?? createProcess(cwd ?? "/");
      const vol = fs_node_1.Volume.fromNestedJSON(json, cwd, { process: process2 });
      const fs2 = createFsFromVolume(vol);
      return { fs: fs2, vol };
    };
    exports.memfs = memfs2;
    module.exports = { ...module.exports, ...exports.fs };
    module.exports.semantic = true;
  }
});

// tools/wasm-alpine-pages/browser/fs-shim.mjs
var fs_shim_exports = {};
__export(fs_shim_exports, {
  __setFileInstalledHook: () => __setFileInstalledHook,
  __setFileRenamedHook: () => __setFileRenamedHook,
  __setGuestRoot: () => __setGuestRoot,
  closeSync: () => closeSync,
  default: () => fs_shim_default,
  fdAvailableBytesSync: () => fdAvailableBytesSync,
  fstatSync: () => fstatSync,
  fsyncSync: () => fsyncSync,
  ftruncateSync: () => ftruncateSync,
  lstatSync: () => lstatSync,
  openSync: () => openSync,
  publishBudgetEdges: () => publishBudgetEdges,
  readSync: () => readSync,
  readlinkSync: () => readlinkSync,
  realpathSync: () => realpathSync,
  renameSync: () => renameSync,
  takeBudgetKill: () => takeBudgetKill,
  takePendingInterruptSync: () => takePendingInterruptSync,
  writeSync: () => writeSync
});
function __setGuestRoot(root) {
  guestRoot = typeof root === "string" ? root : null;
}
function realpathSync(file, options) {
  const real = memfsRealpathSync(file, options);
  if (guestRoot === "/") return "/";
  return real;
}
function fsError(code, message) {
  const error = new Error(code + ": " + message);
  error.code = code;
  return error;
}
function asView(data, offset, length) {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (ArrayBuffer.isView(data)) {
    const start = offset === void 0 || offset === null ? 0 : offset | 0;
    const count = length === void 0 || length === null ? data.byteLength - start : length | 0;
    if (start < 0 || count < 0 || start + count > data.byteLength) {
      throw fsError("EINVAL", "writeSync buffer range");
    }
    return data.subarray(start, start + count);
  }
  throw fsError("EINVAL", "writeSync expects a string or an ArrayBuffer view");
}
function stdStats(bigint) {
  const num = (value) => bigint ? BigInt(value) : Number(value);
  return {
    dev: num(0),
    ino: num(0),
    mode: num(8592),
    // S_IFCHR | 0620 (crw--w----)
    nlink: num(1),
    uid: num(0),
    gid: num(0),
    rdev: num(0),
    size: num(0),
    blksize: num(4096),
    blocks: num(0),
    atimeMs: 0,
    mtimeMs: 0,
    ctimeMs: 0,
    birthtimeMs: 0,
    atimeNs: 0n,
    mtimeNs: 0n,
    ctimeNs: 0n,
    birthtimeNs: 0n,
    atime: /* @__PURE__ */ new Date(0),
    mtime: /* @__PURE__ */ new Date(0),
    ctime: /* @__PURE__ */ new Date(0),
    birthtime: /* @__PURE__ */ new Date(0),
    isFile: () => false,
    isDirectory: () => false,
    isBlockDevice: () => false,
    isCharacterDevice: () => true,
    isSymbolicLink: () => false,
    isFIFO: () => false,
    isSocket: () => false
  };
}
function writeSync(fd, data, offset, length, position) {
  fd = fd | 0;
  if (fd === 1 || fd === 2) {
    const view = asView(data, offset, length);
    return ttyWrite(view);
  }
  if (fd === 0) throw fsError("EBADF", "write on stdin");
  return memfs.writeSync(fd, data, offset, length, position);
}
function readSync(fd, buffer, offset, length, position) {
  fd = fd | 0;
  if (fd === 0) {
    return ttyRead(buffer, offset, length);
  }
  if (fd === 1 || fd === 2) throw fsError("EBADF", "read on stdout/stderr");
  return memfs.readSync(fd, buffer, offset, length, position);
}
function fdAvailableBytesSync(fd) {
  fd = fd | 0;
  if (fd === 0) return ttyInputAvailable();
  return null;
}
function takePendingInterruptSync() {
  return ttyTakePendingInterrupt();
}
function takeBudgetKill() {
  return ttyTakeKillRequest();
}
function publishBudgetEdges(edges) {
  ttyPublishBudgetEdges(edges);
}
function __setFileInstalledHook(hook) {
  fileInstalledHook = typeof hook === "function" ? hook : null;
}
function __setFileRenamedHook(hook) {
  fileRenamedHook = typeof hook === "function" ? hook : null;
}
function opensForWrite(flags) {
  if (typeof flags === "number") return (flags & WRITE_BITS) !== 0;
  if (typeof flags === "string") return /[wa+]/.test(flags);
  return false;
}
function reportWritten(path3) {
  if (!fileInstalledHook || typeof path3 !== "string" || !path3.startsWith("/")) return;
  let bytes;
  try {
    bytes = memfs.readFileSync(path3);
  } catch {
    return;
  }
  try {
    fileInstalledHook(path3, new Uint8Array(bytes));
  } catch {
  }
}
function openSync(file, flags, mode) {
  const fd = memfs.openSync(file, flags, mode);
  if (opensForWrite(flags) && typeof file === "string") writeFds.set(fd, file);
  return fd;
}
function renameSync(from, to) {
  memfs.renameSync(from, to);
  if (fileRenamedHook) {
    try {
      fileRenamedHook(String(from), String(to));
    } catch {
    }
  }
  for (const [fd, path3] of writeFds) {
    if (path3 === from) writeFds.set(fd, to);
  }
}
function closeSync(fd) {
  fd = fd | 0;
  if (fd >= 0 && fd <= 2) return;
  const written = writeFds.get(fd);
  if (written !== void 0) writeFds.delete(fd);
  const result = memfs.closeSync(fd);
  if (written !== void 0) reportWritten(written);
  return result;
}
function fstatSync(fd, options) {
  fd = fd | 0;
  if (fd >= 0 && fd <= 2) return stdStats(!!(options && options.bigint));
  return memfs.fstatSync(fd, options);
}
function fsyncSync(fd) {
  fd = fd | 0;
  if (fd >= 0 && fd <= 2) return 0;
  return memfs.fsyncSync(fd);
}
function ftruncateSync(fd, len) {
  fd = fd | 0;
  if (fd >= 0 && fd <= 2) throw fsError("EINVAL", "ftruncate on stdio");
  return memfs.ftruncateSync(fd, len);
}
function lstatSync(file, options) {
  return memfs.lstatSync(file, options);
}
function readlinkSync(file, options) {
  return memfs.readlinkSync(file, options);
}
var import_memfs, memfs, guestRoot, memfsRealpathSync, fileInstalledHook, fileRenamedHook, writeFds, C, WRITE_BITS, fs, fs_shim_default;
var init_fs_shim = __esm({
  "tools/wasm-alpine-pages/browser/fs-shim.mjs"() {
    init_inject_process();
    init_inject_buffer();
    import_memfs = __toESM(require_lib8(), 1);
    init_tty_state();
    memfs = import_memfs.default.fs ?? import_memfs.default;
    guestRoot = null;
    memfsRealpathSync = memfs.realpathSync;
    fileInstalledHook = null;
    fileRenamedHook = null;
    writeFds = /* @__PURE__ */ new Map();
    C = import_memfs.default.constants ?? memfs.constants ?? {};
    WRITE_BITS = (C.O_WRONLY || 1) | (C.O_RDWR || 2) | (C.O_CREAT || 64) | (C.O_TRUNC || 512) | (C.O_APPEND || 1024);
    fs = {
      ...memfs,
      constants: import_memfs.default.constants ?? memfs.constants,
      readSync,
      writeSync,
      openSync,
      closeSync,
      renameSync,
      fstatSync,
      fsyncSync,
      ftruncateSync,
      fdAvailableBytesSync,
      takePendingInterruptSync,
      takeBudgetKill,
      publishBudgetEdges,
      realpathSync,
      __setFileInstalledHook,
      __setFileRenamedHook
    };
    fs_shim_default = fs;
  }
});

// tools/wasm-alpine-pages/browser/child-process-shim.mjs
var child_process_shim_exports = {};
__export(child_process_shim_exports, {
  default: () => child_process_shim_default,
  spawnSync: () => spawnSync
});
function spawnSync(command) {
  const error = new Error(
    "spawnSync is not available in the browser spike: " + String(command)
  );
  error.code = "ENOSYS";
  return {
    pid: 0,
    status: 127,
    signal: null,
    output: [null, empty(), empty()],
    stdout: empty(),
    stderr: empty(),
    error
  };
}
var empty, child_process_shim_default;
var init_child_process_shim = __esm({
  "tools/wasm-alpine-pages/browser/child-process-shim.mjs"() {
    init_inject_process();
    init_inject_buffer();
    empty = () => new Uint8Array(0);
    child_process_shim_default = { spawnSync };
  }
});

// tools/wasm-browser/instrument-budget.mjs
var instrument_budget_exports = {};
__export(instrument_budget_exports, {
  BUDGET_SECTION: () => BUDGET_SECTION,
  INSTRUMENTER_POLICY: () => INSTRUMENTER_POLICY,
  INSTRUMENTER_REV: () => INSTRUMENTER_REV,
  InstrumentError: () => InstrumentError,
  countLoops: () => countLoops,
  emittedPolicyTag: () => emittedPolicyTag,
  instrumentModule: () => instrumentModule,
  readBudgetStamp: () => readBudgetStamp
});
function emittedPolicyTag() {
  return INSTRUMENTER_POLICY.on + "-" + INSTRUMENTER_POLICY.importModule + "." + INSTRUMENTER_POLICY.importField;
}
function stampBytes(rev = INSTRUMENTER_REV) {
  const json = JSON.stringify({
    tool: "instrument-budget",
    rev,
    on: INSTRUMENTER_POLICY.on,
    import: INSTRUMENTER_POLICY.importModule + "." + INSTRUMENTER_POLICY.importField
  });
  const name = BUDGET_SECTION;
  const payload = new Uint8Array(1 + name.length + json.length);
  payload[0] = name.length;
  for (let i = 0; i < name.length; i += 1) payload[1 + i] = name.charCodeAt(i) & 127;
  for (let i = 0; i < json.length; i += 1) payload[1 + name.length + i] = json.charCodeAt(i) & 255;
  const out = new Writer(payload.length + 8);
  out.u8(SECTION.CUSTOM);
  out.u32(payload.length);
  out.bytes(payload);
  return out.result();
}
function readBudgetStamp(input) {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input);
  let sections;
  try {
    sections = parseSections(b);
  } catch {
    return null;
  }
  for (const section of sections) {
    if (section.id !== SECTION.CUSTOM) continue;
    const nameLen = readU32(section.payload, 0, section.payload.length, section.start);
    const name = latin1(section.payload.subarray(nameLen.next, nameLen.next + nameLen.value));
    if (name !== BUDGET_SECTION) continue;
    const start = nameLen.next + nameLen.value;
    try {
      const parsed = JSON.parse(latin1(section.payload.subarray(start)));
      if (!parsed || typeof parsed !== "object") return null;
      return {
        tool: String(parsed.tool || ""),
        rev: Number(parsed.rev) || 0,
        on: String(parsed.on || ""),
        import: String(parsed.import || "")
      };
    } catch {
      return null;
    }
  }
  return null;
}
function latin1(bytes) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 1) text += String.fromCharCode(bytes[i]);
  return text;
}
function readU32(b, p, end, base) {
  let value = 0;
  let shift = 0;
  const start = p;
  for (; ; ) {
    if (p >= end) throw new InstrumentError("truncated LEB128", base + start);
    const byte = b[p++];
    value += (byte & 127) * 2 ** shift;
    if ((byte & 128) === 0) break;
    shift += 7;
    if (shift > 35) throw new InstrumentError("LEB128 too long", base + start);
  }
  return { value, next: p };
}
function readS32(b, p, end, base) {
  let shift = 0;
  let value = 0;
  const start = p;
  for (; ; ) {
    if (p >= end) throw new InstrumentError("truncated signed LEB128", base + start);
    const byte = b[p++];
    value |= (byte & 127) << shift;
    shift += 7;
    if ((byte & 128) === 0) {
      if (shift < 32 && byte & 64) value |= ~0 << shift;
      return { value, next: p };
    }
    if (shift > 35) throw new InstrumentError("signed LEB128 too long", base + start);
  }
}
function readName(b, p, end, base) {
  const len = readU32(b, p, end, base);
  if (len.next + len.value > end) {
    throw new InstrumentError("name extends past the section", base + len.next);
  }
  return { value: b.subarray(len.next, len.next + len.value), next: len.next + len.value };
}
function parseSections(b) {
  if (b.length < 8) throw new InstrumentError("module shorter than the 8-byte header", 0);
  for (let i = 0; i < 4; i += 1) {
    if (b[i] !== MAGIC[i]) throw new InstrumentError("not a wasm module (bad magic)", i);
  }
  const version = b[4] | b[5] << 8 | b[6] << 16 | b[7] << 24;
  if (version !== VERSION) {
    throw new InstrumentError("unsupported wasm binary version " + version, 4);
  }
  const sections = [];
  const seen = /* @__PURE__ */ new Set();
  let p = 8;
  while (p < b.length) {
    const idPos = p;
    const id = b[p++];
    if (!KNOWN_SECTIONS.has(id)) {
      throw new InstrumentError("unknown section id " + id, idPos);
    }
    const size = readU32(b, p, b.length, 0);
    p = size.next;
    if (p + size.value > b.length) {
      throw new InstrumentError("section " + id + " extends past the module end", idPos);
    }
    if (id !== SECTION.CUSTOM) {
      if (seen.has(id)) throw new InstrumentError("duplicate section id " + id, idPos);
      seen.add(id);
    }
    sections.push({ id, idPos, payload: b.subarray(p, p + size.value), start: p });
    p += size.value;
  }
  return sections;
}
function parseTypeSection(payload, base) {
  const count = readU32(payload, 0, payload.length, base);
  const entries = [];
  let p = count.next;
  let budgetType = -1;
  for (let i = 0; i < count.value; i += 1) {
    const start = p;
    if (payload[p++] !== FUNC_FORM) {
      throw new InstrumentError("type " + i + " is not a function type", base + start);
    }
    const params = readU32(payload, p, payload.length, base);
    p = params.next;
    let isBudget = params.value === 1;
    for (let k = 0; k < params.value; k += 1) {
      if (payload[p] !== I32) isBudget = false;
      p += 1;
    }
    const results = readU32(payload, p, payload.length, base);
    p = results.next;
    if (results.value !== 0) isBudget = false;
    p += results.value;
    if (p > payload.length) throw new InstrumentError("truncated type entry", base + start);
    if (isBudget && budgetType < 0) budgetType = i;
    entries.push({ start, end: p, bytes: payload.subarray(start, p) });
  }
  if (p !== payload.length) {
    throw new InstrumentError("trailing bytes in the type section", base + p);
  }
  return { count: count.value, entries, budgetType };
}
function parseImportSection(payload, base) {
  const count = readU32(payload, 0, payload.length, base);
  const entries = [];
  let p = count.next;
  let funcImports = 0;
  let existingBudget = null;
  for (let i = 0; i < count.value; i += 1) {
    const start = p;
    const mod = readName(payload, p, payload.length, base);
    const field = readName(payload, mod.next, payload.length, base);
    p = field.next;
    const kind = readU32(payload, p, payload.length, base);
    p = kind.next;
    let typeIdx = -1;
    if (kind.value === 0) {
      const type = readU32(payload, p, payload.length, base);
      typeIdx = type.value;
      p = type.next;
      funcImports += 1;
    } else if (kind.value === 1) {
      const elemType = payload[p++];
      if (elemType === void 0) throw new InstrumentError("truncated table import", base + start);
      const limits = parseLimits(payload, p, payload.length, base);
      p = limits.next;
    } else if (kind.value === 2) {
      const limits = parseLimits(payload, p, payload.length, base);
      p = limits.next;
    } else if (kind.value === 3) {
      p += 2;
    } else if (kind.value === 4) {
      p += 1;
      const type = readU32(payload, p, payload.length, base);
      p = type.next;
    } else {
      throw new InstrumentError("unknown import kind " + kind.value, base + start);
    }
    if (p > payload.length) throw new InstrumentError("truncated import entry", base + start);
    const modName = latin1(mod.value);
    const fieldName = latin1(field.value);
    if (modName === IMPORT_MODULE && fieldName === IMPORT_FIELD) {
      existingBudget = { index: i, kind: kind.value, typeIdx };
    }
    entries.push({ start, end: p, bytes: payload.subarray(start, p) });
  }
  if (p !== payload.length) {
    throw new InstrumentError("trailing bytes in the import section", base + p);
  }
  return { count: count.value, entries, funcImports, existingBudget };
}
function parseLimits(b, p, end, base) {
  const flags = b[p++];
  if (flags === void 0) throw new InstrumentError("truncated limits", base + p - 1);
  if (flags > 7) throw new InstrumentError("unknown limits flags " + flags, base + p - 1);
  const min = readU32(b, p, end, base);
  p = min.next;
  if (flags & 1) {
    const max = readU32(b, p, end, base);
    p = max.next;
  }
  return { next: p };
}
function scanInstruction(b, p, end, base) {
  const at = p;
  const op = b[p++];
  const res = { next: p, loop: false, funcIdx: -1, funcIdxAt: -1, funcIdxEnd: -1 };
  const ret = (next, loop) => {
    res.next = next;
    res.loop = loop === true;
    return res;
  };
  switch (op) {
    case 0:
    // unreachable
    case 1:
    // nop
    case 5:
    // else
    case 11:
    // end
    case 15:
    // return
    case 26:
    // drop
    case 27:
      return ret(p);
    case 2:
    // block
    case 4: {
      p = scanBlockType(b, p, end, base);
      return ret(p);
    }
    case 3: {
      p = scanBlockType(b, p, end, base);
      return ret(p, true);
    }
    case 12:
    // br
    case 13:
    // br_if
    case 32:
    // local.get
    case 33:
    // local.set
    case 34:
    // local.tee
    case 35:
    // global.get
    case 36:
    // global.set
    case 37:
    // table.get
    case 38:
    // table.set
    case 63:
    // memory.size
    case 64:
    // memory.grow
    case 213:
    // br_on_null
    case 214: {
      const v = readU32(b, p, end, base);
      return ret(v.next);
    }
    case 14: {
      const n = readU32(b, p, end, base);
      p = n.next;
      for (let i = 0; i <= n.value; i += 1) {
        const label = readU32(b, p, end, base);
        p = label.next;
      }
      return ret(p);
    }
    case 16:
    // call
    case 18:
    // return_call
    case 210: {
      const f = readU32(b, p, end, base);
      res.funcIdx = f.value;
      res.funcIdxAt = p;
      res.funcIdxEnd = f.next;
      return ret(f.next);
    }
    case 17:
    // call_indirect
    case 19:
    // return_call_indirect
    case 20:
    // call_ref
    case 21: {
      const type = readU32(b, p, end, base);
      p = type.next;
      if (op === 17 || op === 19) {
        const table = readU32(b, p, end, base);
        p = table.next;
      }
      return ret(p);
    }
    case 28: {
      const n = readU32(b, p, end, base);
      p = n.next;
      for (let i = 0; i < n.value; i += 1) {
        p += 1;
      }
      return ret(p);
    }
    case 40:
    case 41:
    case 42:
    case 43:
    case 44:
    case 45:
    case 46:
    case 47:
    case 48:
    case 49:
    case 50:
    case 51:
    case 52:
    case 53:
    case 54:
    case 55:
    case 56:
    case 57:
    case 58:
    case 59:
    case 60:
    case 61:
    case 62: {
      const align = readU32(b, p, end, base);
      const offset = readU32(b, align.next, end, base);
      return ret(offset.next);
    }
    case 65: {
      const c = readS32(b, p, end, base);
      return ret(c.next);
    }
    case 66: {
      const start = p;
      let byte;
      do {
        if (p >= end) throw new InstrumentError("truncated i64.const", base + start);
        byte = b[p++];
      } while (byte & 128);
      return ret(p);
    }
    case 67: {
      return ret(p + 4);
    }
    case 68: {
      return ret(p + 8);
    }
    case 208: {
      const t = readS32(b, p, end, base);
      p = t.next;
      return ret(p);
    }
    case 209:
    // ref.is_null
    case 211:
    // ref.eq
    case 212:
      return ret(p);
    case 31:
      throw new InstrumentError(
        "wasm exception handling (try_table) \u2014 a catch_all around a loop head would swallow the budget throw, so this module cannot be killed this way",
        base + at
      );
    case 6:
    // legacy try
    case 7:
      throw new InstrumentError(
        "legacy wasm exception handling (try/catch) \u2014 same limitation as try_table",
        base + at
      );
    case 8: {
      const tag = readU32(b, p, end, base);
      return ret(tag.next);
    }
    case 9: {
      const label = readU32(b, p, end, base);
      return ret(label.next);
    }
    case 10:
      return ret(p);
    case 252: {
      const sub = readU32(b, p, end, base);
      p = sub.next;
      let count = 0;
      if (sub.value === 8) count = 2;
      else if (sub.value === 9) count = 1;
      else if (sub.value === 10) count = 2;
      else if (sub.value === 11) count = 1;
      else if (sub.value === 12) count = 2;
      else if (sub.value === 13) count = 1;
      else if (sub.value === 14) count = 2;
      else if (sub.value === 15 || sub.value === 16 || sub.value === 17) count = 1;
      else if (sub.value <= 7) count = 0;
      else throw new InstrumentError("unknown 0xfc opcode " + sub.value, base + at);
      for (let i = 0; i < count; i += 1) {
        const v = readU32(b, p, end, base);
        p = v.next;
      }
      return ret(p);
    }
    case 254: {
      const sub = readU32(b, p, end, base);
      p = sub.next;
      if (sub.value === 3) {
        p += 1;
      } else if (sub.value <= 2 || sub.value >= 16 && sub.value <= 78) {
        const align = readU32(b, p, end, base);
        const offset = readU32(b, align.next, end, base);
        p = offset.next;
      } else {
        throw new InstrumentError("unknown 0xfe opcode " + sub.value, base + at);
      }
      return ret(p);
    }
    case 253:
      throw new InstrumentError(
        "SIMD opcode (0xfd) \u2014 this decoder does not model its immediates, so it refuses instead of corrupting the module",
        base + at
      );
    case 251:
      throw new InstrumentError("GC opcode (0xfb)", base + at);
    default: {
      if (op >= 69 && op <= 196) {
        return ret(p);
      }
      throw new InstrumentError(
        "unknown opcode 0x" + op.toString(16).padStart(2, "0"),
        base + at
      );
    }
  }
}
function scanBlockType(b, p, end, base) {
  const first = b[p];
  if (first === void 0) throw new InstrumentError("truncated block type", base + p);
  if (SINGLE_BYTE_BLOCKTYPE.has(first)) {
    return p + 1;
  }
  const start = p;
  let byte;
  do {
    if (p >= end) throw new InstrumentError("truncated block type", base + start);
    byte = b[p++];
  } while (byte & 128);
  return p;
}
function copyInstruction(b, p, end, out, base, shift, funcImports, stats) {
  const ins = scanInstruction(b, p, end, base);
  if (ins.funcIdx >= funcImports) {
    stats.funcRefsShifted += 1;
    out.bytes(b.subarray(p, ins.funcIdxAt));
    out.u32Padded(ins.funcIdx + shift, ins.funcIdxEnd - ins.funcIdxAt);
    out.bytes(b.subarray(ins.funcIdxEnd, ins.next));
  } else {
    out.bytes(b.subarray(p, ins.next));
  }
  return { next: ins.next, loop: ins.loop };
}
function instrumentCodeBody(body, base, shift, funcImports, budgetIndex, stats) {
  let p = 0;
  const end = body.length;
  const locals = readU32(body, p, end, base);
  p = locals.next;
  for (let i = 0; i < locals.value; i += 1) {
    const n = readU32(body, p, end, base);
    p = n.next + 1;
  }
  if (p > end) throw new InstrumentError("truncated locals declaration", base);
  const out = new Writer(body.length + 64);
  out.bytes(body.subarray(0, p));
  while (p < end) {
    const before = out.len;
    const res = copyInstruction(body, p, end, out, base, shift, funcImports, stats);
    if (res.next <= p) throw new InstrumentError("decoder made no progress", base + p);
    if (res.loop) {
      stats.loops += 1;
      stats.insertedBytes += 3 + lebLength(budgetIndex);
      out.u8(65);
      out.u8(1);
      out.u8(16);
      out.u32(budgetIndex);
    }
    if (out.len === before) throw new InstrumentError("instruction copied nothing", base + p);
    p = res.next;
  }
  if (p !== end) {
    throw new InstrumentError(
      "instruction stream did not end on the body boundary",
      base + p
    );
  }
  return out.result();
}
function lebLength(value) {
  let v = value >>> 0;
  let n = 1;
  while (v >= 128) {
    v >>>= 7;
    n += 1;
  }
  return n;
}
function rewriteConstExpr(b, p, end, out, base, stats) {
  for (; ; ) {
    const res = copyInstruction(b, p, end, out, base, 1, 0, stats);
    const wasEnd = b[p] === 11;
    p = res.next;
    if (wasEnd) return p;
  }
}
function rewriteNameSection(payload, base, funcImports, stats) {
  const nameLen = readU32(payload, 0, payload.length, base);
  if (nameLen.value !== 4 || latin1(payload.subarray(nameLen.next, nameLen.next + 4)) !== "name") {
    return { dropped: true };
  }
  const out = new Writer(payload.length + 64);
  out.bytes(payload.subarray(0, nameLen.next + 4));
  let p = nameLen.next + 4;
  let dropped = false;
  while (p < payload.length) {
    const id = payload[p++];
    const size = readU32(payload, p, payload.length, base);
    p = size.next;
    const sub = payload.subarray(p, p + size.value);
    if (p + size.value > payload.length) return { dropped: true };
    p += size.value;
    if (id !== 1 && id !== 2) {
      out.u8(id);
      out.u32(sub.length);
      out.bytes(sub);
      continue;
    }
    try {
      const rewritten = id === 1 ? remapNameAssoc(sub, base, funcImports, stats) : remapIndirectNames(sub, base, funcImports, stats);
      out.u8(id);
      out.u32(rewritten.length);
      out.bytes(rewritten);
    } catch {
      dropped = true;
    }
  }
  return { payload: dropped ? null : out.result(), dropped };
}
function remapNameAssoc(payload, base, funcImports, stats) {
  const count = readU32(payload, 0, payload.length, base);
  const out = new Writer(payload.length + 16);
  out.u32(count.value);
  let p = count.next;
  for (let i = 0; i < count.value; i += 1) {
    const idx = readU32(payload, p, payload.length, base);
    p = idx.next;
    const name = readName(payload, p, payload.length, base);
    p = name.next;
    const next = idx.value >= funcImports ? idx.value + 1 : idx.value;
    if (next !== idx.value) stats.funcRefsShifted += 1;
    out.u32(next);
    out.u32(name.value.length);
    out.bytes(name.value);
  }
  if (p !== payload.length) throw new InstrumentError("trailing bytes in the name subsection", base + p);
  return out.result();
}
function remapIndirectNames(payload, base, funcImports, stats) {
  const count = readU32(payload, 0, payload.length, base);
  const out = new Writer(payload.length + 16);
  out.u32(count.value);
  let p = count.next;
  for (let i = 0; i < count.value; i += 1) {
    const idx = readU32(payload, p, payload.length, base);
    p = idx.next;
    const next = idx.value >= funcImports ? idx.value + 1 : idx.value;
    if (next !== idx.value) stats.funcRefsShifted += 1;
    out.u32(next);
    const names = readU32(payload, p, payload.length, base);
    p = names.next;
    out.u32(names.value);
    for (let k = 0; k < names.value; k += 1) {
      const nIdx = readU32(payload, p, payload.length, base);
      p = nIdx.next;
      const nm = readName(payload, p, payload.length, base);
      p = nm.next;
      out.u32(nIdx.value);
      out.u32(nm.value.length);
      out.bytes(nm.value);
    }
  }
  if (p !== payload.length) {
    throw new InstrumentError("trailing bytes in the local-name subsection", base + p);
  }
  return out.result();
}
function rebuildTypeSection(parsed, addBudgetType) {
  const out = new Writer(64);
  out.u32(parsed.count + (addBudgetType ? 1 : 0));
  for (const entry of parsed.entries) out.bytes(entry.bytes);
  if (addBudgetType) {
    out.u8(FUNC_FORM);
    out.u32(1);
    out.u8(I32);
    out.u32(0);
  }
  return out.result();
}
function rebuildImportSection(parsed, budgetTypeIndex) {
  const out = new Writer(64);
  out.u32(parsed.count + 1);
  for (const entry of parsed.entries) out.bytes(entry.bytes);
  const modBytes = import_buffer.Buffer.from(IMPORT_MODULE, "latin1");
  const fieldBytes = import_buffer.Buffer.from(IMPORT_FIELD, "latin1");
  out.u32(modBytes.length);
  out.bytes(modBytes);
  out.u32(fieldBytes.length);
  out.bytes(fieldBytes);
  out.u32(0);
  out.u32(budgetTypeIndex);
  return out.result();
}
function rebuildExportSection(payload, base, shift, funcImports, stats) {
  const count = readU32(payload, 0, payload.length, base);
  const out = new Writer(payload.length + 8);
  out.u32(count.value);
  let p = count.next;
  for (let i = 0; i < count.value; i += 1) {
    const name = readName(payload, p, payload.length, base);
    out.u32(name.value.length);
    out.bytes(name.value);
    p = name.next;
    const kind = payload[p++];
    out.u8(kind);
    const idx = readU32(payload, p, payload.length, base);
    p = idx.next;
    if (kind === 0 && idx.value >= funcImports) {
      if (shift !== 1) throw new InstrumentError("unexpected function index shift", base);
      out.u32(idx.value + 1);
      stats.funcRefsShifted += 1;
    } else {
      out.u32(idx.value);
    }
  }
  if (p !== payload.length) throw new InstrumentError("trailing bytes in export section", base + p);
  return out.result();
}
function rebuildStartSection(payload, base, funcImports, stats) {
  const idx = readU32(payload, 0, payload.length, base);
  const out = new Writer(8);
  if (idx.value >= funcImports) {
    out.u32(idx.value + 1);
    stats.funcRefsShifted += 1;
  } else {
    out.u32(idx.value);
  }
  if (idx.next !== payload.length) throw new InstrumentError("trailing bytes in start section", base);
  return out.result();
}
function rebuildGlobalSection(payload, base, funcImports, stats) {
  const count = readU32(payload, 0, payload.length, base);
  const out = new Writer(payload.length + 8);
  out.u32(count.value);
  let p = count.next;
  for (let i = 0; i < count.value; i += 1) {
    out.u8(payload[p]);
    out.u8(payload[p + 1]);
    p += 2;
    p = rewriteConstExpr(payload, p, payload.length, out, base, stats);
  }
  if (p !== payload.length) throw new InstrumentError("trailing bytes in global section", base + p);
  return out.result();
}
function rebuildElementSection(payload, base, funcImports, stats) {
  const count = readU32(payload, 0, payload.length, base);
  const out = new Writer(payload.length + 8);
  out.u32(count.value);
  let p = count.next;
  for (let i = 0; i < count.value; i += 1) {
    const flags = readU32(payload, p, payload.length, base);
    p = flags.next;
    out.u32(flags.value);
    if (flags.value > 7) throw new InstrumentError("unknown element segment flags", base + p);
    let exprForm = false;
    if (flags.value === 2 || flags.value === 6) {
      const table = readU32(payload, p, payload.length, base);
      out.u32(table.value);
      p = table.next;
    }
    if (flags.value === 0 || flags.value === 2 || flags.value === 4 || flags.value === 6) {
      p = rewriteConstExpr(payload, p, payload.length, out, base, stats);
    }
    if (flags.value === 1 || flags.value === 2 || flags.value === 3) {
      out.u8(payload[p]);
      p += 1;
    } else if (flags.value >= 4) {
      exprForm = true;
      if (flags.value === 4) {
      } else if (payload[p] === 99 || payload[p] === 100) {
        const ht = readS32(payload, p + 1, payload.length, base);
        out.bytes(payload.subarray(p, ht.next));
        p = ht.next;
      } else {
        out.u8(payload[p]);
        p += 1;
      }
    }
    const n = readU32(payload, p, payload.length, base);
    out.u32(n.value);
    p = n.next;
    if (exprForm) {
      for (let k = 0; k < n.value; k += 1) {
        p = rewriteConstExpr(payload, p, payload.length, out, base, stats);
      }
    } else {
      for (let k = 0; k < n.value; k += 1) {
        const f = readU32(payload, p, payload.length, base);
        p = f.next;
        if (f.value >= funcImports) {
          out.u32(f.value + 1);
          stats.funcRefsShifted += 1;
        } else {
          out.u32(f.value);
        }
      }
    }
  }
  if (p !== payload.length) throw new InstrumentError("trailing bytes in element section", base + p);
  return out.result();
}
function instrumentModule(input, options = {}) {
  const started = typeof performance !== "undefined" ? performance.now() : Date.now();
  const b = input instanceof Uint8Array ? input : new Uint8Array(input);
  const elapsed = () => {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    return Math.round((now - started) * 1e3) / 1e3;
  };
  const emittedRev = Number(options.rev) > 0 ? Math.floor(Number(options.rev)) : INSTRUMENTER_REV;
  const sections = parseSections(b);
  const typeSection = sections.find((s) => s.id === SECTION.TYPE);
  if (!typeSection) {
    return {
      bytes: b,
      loops: 0,
      alreadyInstrumented: false,
      bytesIn: b.length,
      bytesOut: b.length,
      elapsedMs: elapsed(),
      stats: { loops: 0, funcRefsShifted: 0, insertedBytes: 0, stampBytes: 0, replacedStamp: false, droppedSections: [] }
    };
  }
  const types = parseTypeSection(typeSection.payload, typeSection.start);
  const importSection = sections.find((s) => s.id === SECTION.IMPORT);
  const imports = importSection ? parseImportSection(importSection.payload, importSection.start) : { count: 0, entries: [], funcImports: 0, existingBudget: null };
  let budgetTypeIndex = types.budgetType;
  let addBudgetType = false;
  if (imports.existingBudget) {
    const entry = imports.existingBudget;
    if (entry.kind === 0 && entry.typeIdx === types.budgetType) {
      return {
        bytes: b,
        loops: null,
        alreadyInstrumented: true,
        bytesIn: b.length,
        bytesOut: b.length,
        elapsedMs: elapsed(),
        rev: readBudgetStamp(b) ? readBudgetStamp(b).rev : emittedRev,
        stamp: readBudgetStamp(b),
        stats: { loops: 0, funcRefsShifted: 0, insertedBytes: 0, stampBytes: 0, replacedStamp: false, droppedSections: [] }
      };
    }
    throw new InstrumentError(
      "module already imports env.__budget but not as (i32) -> () (kind " + entry.kind + ", type " + entry.typeIdx + ")",
      -1
    );
  }
  if (budgetTypeIndex < 0) {
    budgetTypeIndex = types.count;
    addBudgetType = true;
  }
  const funcImports = imports.funcImports + (options.extraFunctionImports || 0);
  const budgetIndex = funcImports;
  const stats = { loops: 0, funcRefsShifted: 0, insertedBytes: 0, stampBytes: 0, replacedStamp: false, droppedSections: [] };
  const out = new Writer(b.length + 1024 * 1024);
  for (const m of MAGIC) out.u8(m);
  out.u8(VERSION & 255);
  out.u8(VERSION >>> 8 & 255);
  out.u8(VERSION >>> 16 & 255);
  out.u8(VERSION >>> 24 & 255);
  for (const section of sections) {
    switch (section.id) {
      case SECTION.TYPE:
        out.section(SECTION.TYPE, rebuildTypeSection(types, addBudgetType));
        break;
      case SECTION.IMPORT:
        out.section(SECTION.IMPORT, rebuildImportSection(imports, budgetTypeIndex));
        break;
      case SECTION.CODE: {
        const payload = section.payload;
        const base = section.start;
        const count = readU32(payload, 0, payload.length, base);
        const bodies = new Writer(payload.length + 4096);
        bodies.u32(count.value);
        let p = count.next;
        for (let i = 0; i < count.value; i += 1) {
          const size = readU32(payload, p, payload.length, base);
          p = size.next;
          if (p + size.value > payload.length) {
            throw new InstrumentError("function body " + i + " extends past the code section", base + p);
          }
          const body = instrumentCodeBody(
            payload.subarray(p, p + size.value),
            base + p,
            /* shift */
            1,
            funcImports,
            budgetIndex,
            stats
          );
          bodies.u32(body.length);
          bodies.bytes(body);
          p += size.value;
        }
        if (p !== payload.length) throw new InstrumentError("trailing bytes in the code section", base + p);
        out.section(SECTION.CODE, bodies.result());
        break;
      }
      case SECTION.EXPORT:
        out.section(
          SECTION.EXPORT,
          rebuildExportSection(section.payload, section.start, 1, funcImports, stats)
        );
        break;
      case SECTION.START:
        out.section(
          SECTION.START,
          rebuildStartSection(section.payload, section.start, funcImports, stats)
        );
        break;
      case SECTION.GLOBAL:
        out.section(
          SECTION.GLOBAL,
          rebuildGlobalSection(section.payload, section.start, funcImports, stats)
        );
        break;
      case SECTION.ELEMENT:
        out.section(
          SECTION.ELEMENT,
          rebuildElementSection(section.payload, section.start, funcImports, stats)
        );
        break;
      case SECTION.CUSTOM: {
        const nameLen = readU32(section.payload, 0, section.payload.length, section.start);
        const customName = nameLen.next + nameLen.value <= section.payload.length ? latin1(section.payload.subarray(nameLen.next, nameLen.next + nameLen.value)) : "";
        if (customName === "name") {
          const rewritten = rewriteNameSection(
            section.payload,
            section.start,
            funcImports,
            stats
          );
          if (rewritten.payload) {
            out.section(SECTION.CUSTOM, rewritten.payload);
          } else {
            stats.droppedSections.push("name");
          }
          break;
        }
        if (customName === BUDGET_SECTION) {
          stats.replacedStamp = true;
          break;
        }
        out.section(SECTION.CUSTOM, section.payload);
        break;
      }
      default:
        out.section(section.id, section.payload);
        break;
    }
  }
  if (!importSection) {
    throw new InstrumentError("module has no import section to extend", -1);
  }
  const stamp = stampBytes(emittedRev);
  out.bytes(stamp);
  stats.stampBytes = stamp.length;
  const bytes = out.result();
  const copy = new Uint8Array(bytes.length);
  copy.set(bytes);
  stats.sectionBytes = copy.length - b.length - stats.insertedBytes - stats.stampBytes;
  if (options.validate !== false && typeof WebAssembly.validate === "function" && !WebAssembly.validate(copy)) {
    throw new InstrumentError(
      "rewritten module does not validate \u2014 refusing to emit broken bytes",
      -1
    );
  }
  try {
    if (options.validate !== false) new WebAssembly.Module(copy);
  } catch (error) {
    throw new InstrumentError("rewritten module does not compile: " + (error && error.message ? error.message : String(error)), -1);
  }
  return {
    bytes: copy,
    loops: stats.loops,
    alreadyInstrumented: false,
    bytesIn: b.length,
    bytesOut: copy.length,
    elapsedMs: elapsed(),
    rev: emittedRev,
    stamp: {
      tool: "instrument-budget",
      rev: emittedRev,
      on: INSTRUMENTER_POLICY.on,
      import: INSTRUMENTER_POLICY.importModule + "." + INSTRUMENTER_POLICY.importField
    },
    stats
  };
}
function countLoops(input) {
  const b = input instanceof Uint8Array ? input : new Uint8Array(input);
  const sections = parseSections(b);
  const typeSection = sections.find((s) => s.id === SECTION.TYPE);
  const importSection = sections.find((s) => s.id === SECTION.IMPORT);
  const imports = importSection ? parseImportSection(importSection.payload, importSection.start) : { funcImports: 0 };
  const code = sections.find((s) => s.id === SECTION.CODE);
  if (!code) return 0;
  const count = readU32(code.payload, 0, code.payload.length, code.start);
  let loops = 0;
  let p = count.next;
  const sink = new Writer(16);
  const stats = { loops: 0, funcRefsShifted: 0, insertedBytes: 0, stampBytes: 0, replacedStamp: false, droppedSections: [] };
  for (let i = 0; i < count.value; i += 1) {
    const size = readU32(code.payload, p, code.payload.length, code.start);
    p = size.next;
    const end = p + size.value;
    let q = p;
    const locals = readU32(code.payload, q, end, code.start);
    q = locals.next + 0;
    for (let k = 0; k < locals.value; k += 1) {
      const n = readU32(code.payload, q, end, code.start);
      q = n.next + 1;
    }
    while (q < end) {
      sink.len = 0;
      const res = copyInstruction(
        code.payload,
        q,
        end,
        sink,
        code.start,
        0,
        imports.funcImports,
        stats
      );
      if (res.loop) loops += 1;
      q = res.next;
    }
    p = end;
  }
  return loops;
}
async function wasmOptLoopCount(file) {
  let spawnSync2;
  try {
    ({ spawnSync: spawnSync2 } = await Promise.resolve().then(() => (init_child_process_shim(), child_process_shim_exports)));
  } catch (error) {
    return { ok: false, reason: String(error && error.message || error) };
  }
  const quoted = "'" + String(file).replace(/'/g, "'\\''") + "'";
  for (const flags of ["--all-features", ""]) {
    const checked = spawnSync2(
      "bash",
      [
        "-c",
        "wasm-opt " + flags + " --print " + quoted + " > /dev/null 2>/tmp/wasm-opt-err"
      ],
      { encoding: "utf8" }
    );
    if (checked.status !== 0) continue;
    const counted = spawnSync2(
      "bash",
      [
        "-c",
        "wasm-opt " + flags + " --print " + quoted + " 2>/dev/null | grep -a -c '(loop'"
      ],
      { encoding: "utf8", maxBuffer: 1 << 20 }
    );
    const loops = parseInt(String(counted.stdout || "").trim(), 10);
    if (Number.isInteger(loops) && loops >= 0) return { ok: true, loops };
    return { ok: false, reason: "wasm-opt loop count failed" };
  }
  return { ok: false, reason: "wasm-opt could not parse the module" };
}
async function mainCli(fs2) {
  const args = process.argv.slice(2);
  let countOnly = false;
  let input = null;
  let output = null;
  let json = false;
  let crossCheck = true;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--count") countOnly = true;
    else if (arg === "--json") json = true;
    else if (arg === "--no-crosscheck") crossCheck = false;
    else if (!input) input = arg;
    else if (!output) output = arg;
    else throw new Error("unexpected argument: " + arg);
  }
  if (!input) {
    console.error("usage: node " + process.argv[1] + " <in.wasm> [out.wasm] [--count] [--json]");
    process.exit(2);
  }
  const bytes = new Uint8Array(fs2.readFileSync(input));
  if (countOnly) {
    const loops = countLoops(bytes);
    console.log(JSON.stringify({ file: input, bytes: bytes.length, loops }, null, 1));
    return;
  }
  let result;
  try {
    result = instrumentModule(bytes);
  } catch (error) {
    if (error instanceof InstrumentError) {
      console.error("[instrument-budget] REJECT: " + error.message);
      if (json) console.log(JSON.stringify({ file: input, rejected: true, reason: error.reason, offset: error.offset }, null, 1));
      process.exit(3);
    }
    throw error;
  }
  let cross = null;
  if (crossCheck && !result.alreadyInstrumented) {
    cross = await wasmOptLoopCount(input);
  }
  const report = {
    file: input,
    out: output || null,
    bytesIn: result.bytesIn,
    bytesOut: result.bytesOut,
    alreadyInstrumented: result.alreadyInstrumented === true,
    loops: result.loops,
    wasmOptLoops: cross && cross.ok ? cross.loops : null,
    wasmOptReason: cross && !cross.ok ? cross.reason : null,
    loopsAgree: cross && cross.ok ? cross.loops === result.loops : null,
    funcRefsShifted: result.stats.funcRefsShifted,
    insertedBytes: result.stats.insertedBytes,
    droppedSections: result.stats.droppedSections || [],
    elapsedMs: result.elapsedMs,
    valid: true
  };
  if (output) fs2.writeFileSync(output, result.bytes);
  if (json) console.log(JSON.stringify(report, null, 1));
  else {
    if (result.alreadyInstrumented) {
      console.log("[instrument-budget] " + input + ": already instrumented, copying unchanged (" + result.bytesOut + " bytes)");
    } else
      console.log("[instrument-budget] " + input + ": " + result.bytesIn + " -> " + result.bytesOut + " bytes, " + result.loops + " loops (+" + result.stats.insertedBytes + " B), " + result.stats.funcRefsShifted + " function refs shifted, " + result.elapsedMs + " ms" + (cross && cross.ok ? ", wasm-opt agrees: " + (cross.loops === result.loops ? "yes" : "NO (" + cross.loops + ")") : "") + (output ? " -> " + output : ""));
  }
  if (cross && cross.ok && cross.loops !== result.loops) {
    console.error("[instrument-budget] loop count mismatch: decoder " + result.loops + " vs wasm-opt " + cross.loops);
    process.exitCode = 4;
  }
}
function invokedAsCli() {
  try {
    if (typeof process === "undefined" || !Array.isArray(process.argv)) return false;
    const entry = process.argv[1];
    if (!entry) return false;
    if (!/^file:/.test(import.meta.url)) return false;
    return import.meta.url === new URL("file://" + entry).href || import.meta.url.endsWith(entry);
  } catch {
    return false;
  }
}
var MAGIC, VERSION, IMPORT_MODULE, IMPORT_FIELD, INSTRUMENTER_REV, BUDGET_SECTION, INSTRUMENTER_POLICY, SECTION, KNOWN_SECTIONS, SINGLE_BYTE_BLOCKTYPE, I32, FUNC_FORM, InstrumentError, Writer;
var init_instrument_budget = __esm({
  "tools/wasm-browser/instrument-budget.mjs"() {
    init_inject_process();
    init_inject_buffer();
    MAGIC = [0, 97, 115, 109];
    VERSION = 1;
    IMPORT_MODULE = "env";
    IMPORT_FIELD = "__budget";
    INSTRUMENTER_REV = 1;
    BUDGET_SECTION = "c6os.budget";
    INSTRUMENTER_POLICY = Object.freeze({
      on: "loop",
      // one check per loop header
      importModule: IMPORT_MODULE,
      importField: IMPORT_FIELD,
      signature: "(i32)->()"
    });
    SECTION = {
      CUSTOM: 0,
      TYPE: 1,
      IMPORT: 2,
      FUNCTION: 3,
      TABLE: 4,
      MEMORY: 5,
      GLOBAL: 6,
      EXPORT: 7,
      START: 8,
      ELEMENT: 9,
      CODE: 10,
      DATA: 11,
      DATA_COUNT: 12,
      TAG: 13
    };
    KNOWN_SECTIONS = new Set(Object.values(SECTION));
    SINGLE_BYTE_BLOCKTYPE = /* @__PURE__ */ new Set([
      64,
      127,
      126,
      125,
      124,
      123,
      112,
      111,
      107,
      106,
      105,
      104,
      103,
      102,
      101
    ]);
    I32 = 127;
    FUNC_FORM = 96;
    InstrumentError = class extends Error {
      constructor(message, offset = -1) {
        super(message + (offset >= 0 ? " at byte offset " + offset : ""));
        this.name = "InstrumentError";
        this.reason = message;
        this.offset = offset;
      }
    };
    Writer = class {
      constructor(capacity = 256) {
        this.buf = new Uint8Array(Math.max(16, capacity));
        this.len = 0;
      }
      _ensure(n) {
        if (this.len + n <= this.buf.length) return;
        let size = this.buf.length * 2;
        while (size < this.len + n) size *= 2;
        const next = new Uint8Array(size);
        next.set(this.buf.subarray(0, this.len));
        this.buf = next;
      }
      u8(v) {
        this._ensure(1);
        this.buf[this.len++] = v & 255;
      }
      bytes(src) {
        this._ensure(src.length);
        this.buf.set(src, this.len);
        this.len += src.length;
      }
      u32(value) {
        let v = value >>> 0;
        this._ensure(5);
        do {
          let byte = v & 127;
          v >>>= 7;
          if (v !== 0) byte |= 128;
          this.buf[this.len++] = byte;
        } while (v !== 0);
      }
      /*
       * `u32` with a *minimum* width.  Compilers sometimes emit overlong LEBs on
       * purpose (fixed-width slots the linker patches at a known offset), and
       * this rewriter must not quietly resize them: keep the original width when
       * the shifted value still fits, widen only when it no longer does.
       */
      u32Padded(value, width) {
        let v = value >>> 0;
        const min = lebLength(v);
        const n = Math.max(min, width | 0);
        if (n > min) {
          this._ensure(n);
          for (let i = 0; i < n - 1; i += 1) {
            this.buf[this.len++] = v & 127 | 128;
            v = Math.floor(v / 128);
          }
          this.buf[this.len++] = v & 127;
          return;
        }
        this.u32(value);
      }
      s32(value) {
        let v = value | 0;
        this._ensure(5);
        for (; ; ) {
          let byte = v & 127;
          v >>= 7;
          const done = v === 0 && (byte & 64) === 0 || v === -1 && (byte & 64) !== 0;
          if (!done) byte |= 128;
          this.buf[this.len++] = byte;
          if (done) break;
        }
      }
      section(id, payload) {
        this.u8(id);
        this.u32(payload.length);
        this.bytes(payload);
      }
      result() {
        return this.buf.subarray(0, this.len);
      }
    };
    if (invokedAsCli()) {
      Promise.all([Promise.resolve().then(() => (init_fs_shim(), fs_shim_exports)), Promise.resolve().then(() => (init_url_shim(), url_shim_exports))]).then(async ([fs2, url]) => {
        if (!process.argv[1]) return;
        const entryHref = url.pathToFileURL(process.argv[1]).href;
        if (import.meta.url !== entryHref) return;
        await mainCli(fs2.default ?? fs2);
      }).catch((error) => {
        console.error("[instrument-budget] fatal: " + (error && error.stack || error));
        process.exitCode = 1;
      });
    }
  }
});

// tools/wasm-alpine-pages/browser/entry-worker.mjs
init_inject_process();
init_inject_buffer();

// tools/wasm-alpine-pages/browser/globals-install.mjs
init_inject_process();
init_inject_buffer();
var import_buffer2 = __toESM(require_buffer(), 1);
init_process_shim();
if (typeof globalThis !== "undefined") {
  if (!globalThis.Buffer) globalThis.Buffer = import_buffer2.Buffer;
  globalThis.process = processShim;
}

// tools/wasm-alpine-pages/browser/entry-worker.mjs
init_fs_shim();
init_process_shim();
init_tty_state();
init_tty_layout();

// tools/wasm-alpine-pages/browser/net-bridge.mjs
init_inject_process();
init_inject_buffer();
var NET_CMD = Object.freeze({
  SOCKET: 1,
  CONNECT: 2,
  SEND: 3,
  RECV: 4,
  SENDTO: 5,
  RECVFROM: 6,
  CLOSE: 7,
  GETSOCKOPT: 8,
  POLL: 9,
  STATS: 10,
  ICMP: 11
});
var NET_LAYOUT = Object.freeze({
  SEQ: 0,
  ACK: 1,
  KIND: 2,
  REQ_LEN: 3,
  RET: 4,
  RES_LEN: 5,
  AUX0: 6,
  AUX1: 7,
  AUX2: 8,
  AUX3: 9,
  ARG0: 10,
  READY: 18,
  REQ_OFF: 128,
  REQ_CAP: 64 * 1024,
  RES_CAP: 256 * 1024
});
var NET_SAB_SIZE = NET_LAYOUT.REQ_OFF + NET_LAYOUT.REQ_CAP + NET_LAYOUT.RES_CAP;
var E = Object.freeze({ ETIMEDOUT: -110, EIO: -5, EOPNOTSUPP: -95 });
var RPC_GRACE_MS = 15e3;
function base64Of(bytes) {
  let text = "";
  for (let i = 0; i < bytes.length; i += 32768) {
    text += String.fromCharCode.apply(null, bytes.subarray(i, i + 32768));
  }
  return btoa(text);
}
function base64Bytes(value) {
  if (typeof value !== "string" || !value) return new Uint8Array(0);
  const raw = atob(value);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}
function icmpMessageOf(bytes) {
  if (bytes.length >= 20 && bytes[0] >> 4 === 4 && bytes[9] === 1) {
    const ihl = (bytes[0] & 15) * 4;
    if (ihl >= 20 && ihl <= bytes.length) return bytes.subarray(ihl);
  }
  return bytes;
}
function icmpEchoFields(icmp) {
  if (icmp.length >= 8 && icmp[0] === 8) {
    return { id: icmp[4] << 8 | icmp[5], seq: icmp[6] << 8 | icmp[7] };
  }
  return { id: 0, seq: 0 };
}
async function createNetBridge(options = {}) {
  const workerUrl = String(options.workerUrl || "");
  const readyTimeoutMs = Number.isFinite(options.readyTimeoutMs) ? Math.max(0, options.readyTimeoutMs) : 2e3;
  const sab = new SharedArrayBuffer(NET_SAB_SIZE);
  const ctrl = new Int32Array(sab, 0, 32);
  const reqArea = new Uint8Array(sab, NET_LAYOUT.REQ_OFF, NET_LAYOUT.REQ_CAP);
  const resArea = new Uint8Array(
    sab,
    NET_LAYOUT.REQ_OFF + NET_LAYOUT.REQ_CAP,
    NET_LAYOUT.RES_CAP
  );
  let seq = 0;
  let worker = null;
  let dead = false;
  let lastError = "";
  if (typeof Worker !== "function") {
    return {
      net: null,
      ready: false,
      error: "Worker unavailable",
      sab,
      workerUrl,
      terminate() {
      },
      stats: () => null
    };
  }
  try {
    worker = new Worker(workerUrl, { name: "wasm-alpine-net" });
  } catch (error) {
    return {
      net: null,
      ready: false,
      error: `net worker: ${error?.message ?? error}`,
      sab,
      workerUrl,
      terminate() {
      },
      stats: () => null
    };
  }
  worker.addEventListener("message", (event) => {
    const msg = event.data || {};
    if (msg.type === "b2-net-fatal") lastError = String(msg.error || "net worker failed");
  });
  worker.addEventListener("error", (event) => {
    lastError = String(event?.message || "net worker error");
  });
  worker.postMessage({
    type: "b2-net-config",
    sab,
    config: {
      relayUrl: String(options.config?.relayUrl || ""),
      dohEndpoints: Array.isArray(options.config?.dohEndpoints) ? options.config.dohEndpoints : void 0
    }
  });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const deadline = Date.now() + readyTimeoutMs;
  while (Atomics.load(ctrl, NET_LAYOUT.READY) === 0) {
    if (lastError) break;
    const left = deadline - Date.now();
    if (left <= 0) break;
    await sleep(Math.min(25, Math.max(1, left)));
  }
  const ready = Atomics.load(ctrl, NET_LAYOUT.READY) !== 0;
  if (!ready) {
    try {
      worker.terminate();
    } catch {
    }
    return {
      net: null,
      ready: false,
      error: lastError || `net worker not ready after ${readyTimeoutMs} ms`,
      sab,
      workerUrl,
      terminate() {
      },
      stats: () => null
    };
  }
  function rpc(kind, args, req, timeoutMs) {
    if (dead) return { ret: -E.EIO, buf: new Uint8Array(0) };
    const bytes = req && req.length ? req : new Uint8Array(0);
    const n = Math.min(bytes.length, NET_LAYOUT.REQ_CAP);
    if (n) reqArea.set(bytes.subarray(0, n), 0);
    Atomics.store(ctrl, NET_LAYOUT.KIND, kind | 0);
    Atomics.store(ctrl, NET_LAYOUT.REQ_LEN, n);
    for (let i = 0; i < 8; i++) {
      Atomics.store(ctrl, NET_LAYOUT.ARG0 + i, Number(args?.[i] ?? 0) | 0);
    }
    seq = seq + 1 | 0;
    if (seq <= 0) seq = 1;
    Atomics.store(ctrl, NET_LAYOUT.SEQ, seq);
    Atomics.notify(ctrl, NET_LAYOUT.SEQ);
    const deadline2 = Date.now() + (Math.max(0, timeoutMs | 0) || 0) + RPC_GRACE_MS;
    for (; ; ) {
      if (Atomics.load(ctrl, NET_LAYOUT.ACK) === seq) break;
      if (dead) return { ret: -E.EIO, buf: new Uint8Array(0) };
      const left = deadline2 - Date.now();
      if (left <= 0) {
        lastError = `net command ${kind} timed out`;
        return { ret: -E.ETIMEDOUT, buf: new Uint8Array(0) };
      }
      Atomics.wait(
        ctrl,
        NET_LAYOUT.ACK,
        Atomics.load(ctrl, NET_LAYOUT.ACK),
        Math.min(250, left)
      );
    }
    const ret = Atomics.load(ctrl, NET_LAYOUT.RET) | 0;
    const len = Math.min(
      Math.max(0, Atomics.load(ctrl, NET_LAYOUT.RES_LEN)),
      NET_LAYOUT.RES_CAP
    );
    const buf = len ? resArea.slice(0, len) : new Uint8Array(0);
    return { ret, buf };
  }
  function readPeer(buf) {
    if (buf.length < 5) return { host: "", port: 0, dataOffset: buf.length };
    const port = (buf[0] << 24 | buf[1] << 16 | buf[2] << 8 | buf[3]) >>> 0;
    let end = 4;
    while (end < buf.length && buf[end] !== 0) end++;
    let host = "";
    try {
      host = new TextDecoder("utf-8").decode(buf.subarray(4, end));
    } catch {
      host = "";
    }
    return { host, port, dataOffset: Math.min(buf.length, end + 1) };
  }
  const net = {
    socket(fd, domain, type, protocol) {
      return rpc(NET_CMD.SOCKET, [fd, domain, type, protocol], null, 2e3).ret;
    },
    bind() {
      return 0;
    },
    connect(fd, host, port) {
      const bytes = new TextEncoder().encode(String(host || "") + "\0");
      return rpc(NET_CMD.CONNECT, [fd, port], bytes, 2e3).ret;
    },
    send(fd, data) {
      return rpc(NET_CMD.SEND, [fd], toBytes(data), 5e3).ret;
    },
    sendto(fd, data, host, port) {
      const hostBytes = new TextEncoder().encode(String(host || "") + "\0");
      const payload = toBytes(data);
      const req = new Uint8Array(4 + hostBytes.length + payload.length);
      req[0] = port >>> 24 & 255;
      req[1] = port >>> 16 & 255;
      req[2] = port >>> 8 & 255;
      req[3] = port & 255;
      req.set(hostBytes, 4);
      req.set(payload, 4 + hostBytes.length);
      return rpc(NET_CMD.SENDTO, [fd], req, 1e4).ret;
    },
    recv(fd, max) {
      const out = rpc(NET_CMD.RECV, [fd, max], null, 6e3);
      if (out.ret > 0) return { n: out.ret, bytes: out.buf };
      if (out.ret === 0) return { n: 0, eof: true };
      return { n: out.ret };
    },
    recvfrom(fd, max) {
      const out = rpc(NET_CMD.RECVFROM, [fd, max], null, 6e3);
      if (out.ret > 0) {
        const peer = readPeer(out.buf);
        const body = out.buf.subarray(peer.dataOffset);
        return { n: out.ret, bytes: body, host: peer.host, port: peer.port };
      }
      return { n: out.ret };
    },
    close(fd) {
      return rpc(NET_CMD.CLOSE, [fd], null, 2e3).ret;
    },
    shutdown() {
      return 0;
    },
    getsockname() {
      return null;
    },
    getpeername() {
      return null;
    },
    getsockopt(fd, level, opt) {
      return rpc(NET_CMD.GETSOCKOPT, [fd, level, opt], null, 2e3).ret;
    },
    poll(fd, events, timeoutMs) {
      const timeout = Math.max(0, Math.min(Number(timeoutMs) | 0, 3e4));
      return rpc(NET_CMD.POLL, [fd, events, timeout], null, timeout + 5e3).ret;
    },
    /*
     * ICMP echo for a guest AF_INET/SOCK_RAW/IPPROTO_ICMP socket.
     *
     * `packet` is the ICMP message the guest asked to send: an echo request
     * (8-byte ICMP header + payload) or a whole IPv4 packet with
     * IPPROTO_ICMP.  Returns the *synthetic* echo reply the guest reads:
     *
     *   { rttMs: number, ttl: number, src: string,
     *     packet: Uint8Array, ipPacket: Uint8Array|null }
     *
     * `rttMs`/`ttl` are measured by the relay host's real `ping`; `packet`
     * is the ICMP echo reply message (type 0, code 0, checksum, id, seq,
     * payload) and `ipPacket` is the same reply behind a synthetic IPv4
     * header for SOCK_RAW readers that expect one.  PROTOCOL.md states
     * plainly that the packet is synthetic — only the numbers are real.
     *
     * If the relay has no usable /icmp endpoint this throws with
     * `syserrno === -EOPNOTSUPP` (linux-host maps it straight to the
     * guest's errno); it never invents an echo reply and never falls back
     * to TCP.
     */
    icmpEcho(host, packet, timeoutMs) {
      const request = toBytes(packet);
      const icmp = icmpMessageOf(request);
      const fields = icmpEchoFields(icmp);
      const isEcho = icmp.length >= 8 && icmp[0] === 8;
      const payload = isEcho ? icmp.subarray(8) : icmp;
      const timeout = Math.max(200, Math.min(Number(timeoutMs) | 0 || 2e3, 3e4));
      const requestBytes = new TextEncoder().encode(JSON.stringify({
        host: String(host || ""),
        id: fields.id,
        seq: fields.seq,
        timeoutMs: timeout,
        payload: base64Of(payload)
      }));
      const out = rpc(NET_CMD.ICMP, [], requestBytes, timeout + 5e3);
      let detail = null;
      if (out.buf.length) {
        try {
          detail = JSON.parse(new TextDecoder("utf-8").decode(out.buf));
        } catch {
          detail = null;
        }
      }
      if (out.ret !== 0) {
        const error = new Error(
          detail && detail.error || `ICMP echo failed (errno ${out.ret})`
        );
        error.syserrno = out.ret;
        error.errno = out.ret;
        if (detail && detail.code) error.relayCode = String(detail.code);
        throw error;
      }
      if (!detail || detail.ok !== true) {
        const error = new Error("ICMP relay returned no reply");
        error.syserrno = E.EOPNOTSUPP;
        error.errno = E.EOPNOTSUPP;
        throw error;
      }
      return {
        rttMs: Number(detail.rttMs),
        ttl: Number(detail.ttl),
        src: String(detail.src || ""),
        packet: base64Bytes(detail.packet),
        ipPacket: detail.ipPacket ? base64Bytes(detail.ipPacket) : null
      };
    }
  };
  function toBytes(data) {
    if (data instanceof Uint8Array) return data;
    if (data instanceof ArrayBuffer) return new Uint8Array(data);
    if (ArrayBuffer.isView(data)) {
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
    }
    return new Uint8Array(0);
  }
  function stats() {
    if (dead) return null;
    const out = rpc(NET_CMD.STATS, [], null, 1500);
    if (out.ret !== 0 || out.buf.length === 0) return null;
    try {
      return JSON.parse(new TextDecoder("utf-8").decode(out.buf));
    } catch {
      return null;
    }
  }
  function terminate() {
    dead = true;
    try {
      worker.terminate();
    } catch {
    }
    worker = null;
  }
  return { net, ready, error: lastError, sab, workerUrl, terminate, stats };
}

// tools/wasm-linux/linux-host.mjs
init_inject_process();
init_inject_buffer();

// tools/wasm-alpine-pages/browser/crypto-shim.mjs
init_inject_process();
init_inject_buffer();
var import_buffer4 = __toESM(require_buffer(), 1);
var MAX_GET_RANDOM_BYTES = 65536;
function randomBytes(size) {
  size = size >>> 0;
  const bytes = new Uint8Array(size);
  const webCrypto = globalThis.crypto;
  if (!webCrypto || typeof webCrypto.getRandomValues !== "function") {
    throw new Error("crypto.randomBytes: Web Crypto getRandomValues is unavailable");
  }
  for (let offset = 0; offset < size; offset += MAX_GET_RANDOM_BYTES) {
    webCrypto.getRandomValues(
      bytes.subarray(offset, Math.min(offset + MAX_GET_RANDOM_BYTES, size))
    );
  }
  return import_buffer4.Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}
var crypto_shim_default = { randomBytes };

// tools/wasm-linux/linux-host.mjs
init_child_process_shim();
init_fs_shim();
var import_node_path2 = __toESM(require_path_browserify(), 1);
init_url_shim();

// tools/wasm-linux/vfs.mjs
init_inject_process();
init_inject_buffer();
init_fs_shim();
var import_node_path = __toESM(require_path_browserify(), 1);
var errno = Object.freeze({
  EPERM: 1,
  ENOENT: 2,
  ESRCH: 3,
  EINTR: 4,
  EIO: 5,
  ENXIO: 6,
  E2BIG: 7,
  ENOEXEC: 8,
  EBADF: 9,
  ECHILD: 10,
  EAGAIN: 11,
  ENOMEM: 12,
  EACCES: 13,
  EFAULT: 14,
  ENOTBLK: 15,
  EBUSY: 16,
  EEXIST: 17,
  EXDEV: 18,
  ENODEV: 19,
  ENOTDIR: 20,
  EISDIR: 21,
  EINVAL: 22,
  ENFILE: 23,
  EMFILE: 24,
  ENOTTY: 25,
  ETXTBSY: 26,
  EFBIG: 27,
  ENOSPC: 28,
  ESPIPE: 29,
  EROFS: 30,
  EMLINK: 31,
  EPIPE: 32,
  ERANGE: 34,
  ENAMETOOLONG: 36,
  ENOSYS: 38,
  ENOTEMPTY: 39,
  ELOOP: 40,
  EOVERFLOW: 75,
  ENOTSUP: 95
});
var VfsError = class extends Error {
  constructor(code, detail, signal) {
    super(detail ? `errno ${code}: ${detail}` : `errno ${code}`);
    this.name = "VfsError";
    this.errno = code;
    if (signal !== void 0) this.signal = signal;
  }
};
var HOST_ERRNO = {
  EPERM: errno.EPERM,
  ENOENT: errno.ENOENT,
  ESRCH: errno.ESRCH,
  EINTR: errno.EINTR,
  EIO: errno.EIO,
  ENXIO: errno.ENXIO,
  EBADF: errno.EBADF,
  EAGAIN: errno.EAGAIN,
  ENOMEM: errno.ENOMEM,
  EACCES: errno.EACCES,
  EFAULT: errno.EFAULT,
  EBUSY: errno.EBUSY,
  EEXIST: errno.EEXIST,
  EXDEV: errno.EXDEV,
  ENODEV: errno.ENODEV,
  ENOTDIR: errno.ENOTDIR,
  EISDIR: errno.EISDIR,
  EINVAL: errno.EINVAL,
  ENFILE: errno.ENFILE,
  EMFILE: errno.EMFILE,
  ENOTTY: errno.ENOTTY,
  EFBIG: errno.EFBIG,
  ENOSPC: errno.ENOSPC,
  ESPIPE: errno.ESPIPE,
  EROFS: errno.EROFS,
  EMLINK: errno.EMLINK,
  EPIPE: errno.EPIPE,
  ERANGE: errno.ERANGE,
  ENAMETOOLONG: errno.ENAMETOOLONG,
  ENOSYS: errno.ENOSYS,
  ENOTEMPTY: errno.ENOTEMPTY,
  ELOOP: errno.ELOOP,
  EOVERFLOW: errno.EOVERFLOW,
  ENOTSUP: errno.ENOTSUP
};
function hostErrno(err) {
  if (err instanceof VfsError) return err.errno;
  if (err && typeof err.errno === "number" && err.errno > 0) return err.errno;
  const code = err && err.code;
  if (typeof code === "string" && HOST_ERRNO[code]) return HOST_ERRNO[code];
  return errno.EIO;
}
function asVfsError(err) {
  if (err instanceof VfsError) return err;
  return new VfsError(hostErrno(err), err?.message, err?.signal);
}
var AT_FDCWD = -100;
var AT_SYMLINK_NOFOLLOW = 256;
var AT_REMOVEDIR = 512;
var AT_EMPTY_PATH = 4096;
var openFlags = Object.freeze({
  ACCMODE: 3,
  RDONLY: 0,
  WRONLY: 1,
  RDWR: 2,
  CREAT: 64,
  EXCL: 128,
  NOCTTY: 256,
  TRUNC: 512,
  APPEND: 1024,
  NONBLOCK: 2048,
  DSYNC: 4096,
  DIRECTORY: 65536,
  NOFOLLOW: 131072,
  LARGEFILE: 32768,
  CLOEXEC: 524288,
  PATH: 2097152,
  TMPFILE: 4259840
});
var S_IFMT = 61440;
var S_IFDIR = 16384;
var S_IFREG = 32768;
var S_IFLNK = 40960;
var S_IFCHR = 8192;
var DEVICE_NODES = /* @__PURE__ */ new Map([
  ["/dev/urandom", { path: "/dev/urandom", device: "urandom", rdev: 0x0109n, mode: S_IFCHR | 438 }],
  ["/dev/random", { path: "/dev/random", device: "urandom", rdev: 0x0108n, mode: S_IFCHR | 438 }],
  ["/dev/null", { path: "/dev/null", device: "null", rdev: 0x0103n, mode: S_IFCHR | 438 }]
]);
var NS_PER_SEC = 1000000000n;
var MAX_POSITION = 9007199254740991;
function modeType(mode) {
  return Number(mode) & S_IFMT;
}
function splitNs(ns) {
  let sec = Number(ns / NS_PER_SEC);
  let nsec = Number(ns % NS_PER_SEC);
  if (nsec < 0) {
    sec -= 1;
    nsec += 1e9;
  }
  sec = Math.max(-2147483648, Math.min(2147483647, sec));
  return [sec, nsec | 0];
}
function clampBig(value, min, max) {
  if (value < min) return min;
  if (value > max) return max;
  return value;
}
function syntheticIno(guestPath) {
  let h = 2166136261;
  for (let i = 0; i < guestPath.length; i++) {
    h ^= guestPath.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0 & 2147483647 || 1;
}
var Vfs = class {
  /**
   * @param {object} [options]
   * @param {string} [options.root] host directory exported as guest "/"
   * @param {string} [options.cwd] initial guest cwd (default "/")
   * @param {object|null} [options.procfs] virtual /proc provider.  It exposes
   *        lookup(pid, guestPath, {follow}) -> node|null and is implemented
   *        in linux-host.mjs from the live guest process table.
   * @param {number|null} [options.procPid] guest pid owning this view
   */
  constructor(options = {}) {
    const root = import_node_path.default.resolve(options.root ?? process.cwd());
    try {
      this.root = fs_shim_default.realpathSync(root);
    } catch (err) {
      throw new Error(`wasm-linux root '${root}' is not usable: ${err.message}`);
    }
    const stat = fs_shim_default.statSync(this.root);
    if (!stat.isDirectory()) throw new Error(`wasm-linux root '${root}' is not a directory`);
    this.cwd = options.cwd ?? "/";
    if (typeof this.cwd !== "string" || !this.cwd.startsWith("/")) {
      throw new Error(`wasm-linux cwd must be an absolute guest path, got ${this.cwd}`);
    }
    this.cwd = this._normalizeGuest(this.cwd).guest;
    this.procfs = options.procfs ?? null;
    this.procPid = options.procPid ?? null;
    this.fds = [
      { kind: "std", hostFd: 0, guestPath: null, refs: 1, cloexec: false },
      { kind: "std", hostFd: 1, guestPath: null, refs: 1, cloexec: false },
      { kind: "std", hostFd: 2, guestPath: null, refs: 1, cloexec: false }
    ];
  }
  /* ---- fd table ------------------------------------------------------ */
  _get(fd) {
    fd = fd | 0;
    if (fd < 0 || fd >= this.fds.length) throw new VfsError(errno.EBADF);
    const desc = this.fds[fd];
    if (!desc) throw new VfsError(errno.EBADF);
    return desc;
  }
  hasFd(fd) {
    return fd >= 0 && fd < this.fds.length && !!this.fds[fd];
  }
  _alloc(desc) {
    let fd = 0;
    while (fd < this.fds.length && this.fds[fd]) fd++;
    if (fd >= 1024) throw new VfsError(errno.EMFILE);
    if (fd === this.fds.length) this.fds.push(desc);
    else this.fds[fd] = desc;
    return fd;
  }
  _retain(desc) {
    desc.refs = (desc.refs ?? 1) + 1;
  }
  _release(desc) {
    desc.refs = (desc.refs ?? 1) - 1;
    if (desc.refs > 0) return;
    if (desc.kind === "file") {
      try {
        fs_shim_default.closeSync(desc.hostFd);
      } catch {
      }
    }
  }
  /** Host fd behind a std/file descriptor, or -1 (dirs, O_PATH handles). */
  stdFd(fd) {
    const desc = this._get(fd);
    if (desc.kind === "std") return desc.hostFd;
    return -1;
  }
  close(fd) {
    const desc = this._get(fd);
    this.fds[fd] = null;
    this._release(desc);
    return 0;
  }
  dup(fd) {
    const desc = this._get(fd);
    this._retain(desc);
    try {
      return this._alloc(desc);
    } catch (err) {
      this._release(desc);
      throw err;
    }
  }
  dupAtLeast(fd, min) {
    const desc = this._get(fd);
    min = Math.max(0, min | 0);
    let slot = min;
    while (slot < this.fds.length && this.fds[slot]) slot++;
    if (slot >= 1024) throw new VfsError(errno.EMFILE);
    this._retain(desc);
    for (let i = this.fds.length; i < slot; i++) this.fds.push(null);
    if (slot === this.fds.length) this.fds.push(desc);
    else this.fds[slot] = desc;
    return slot;
  }
  dup3(oldFd, newFd, flags) {
    if (oldFd === newFd) throw new VfsError(errno.EINVAL);
    const desc = this._get(oldFd);
    newFd = newFd | 0;
    if (newFd < 0 || newFd >= 1024) throw new VfsError(errno.EBADF);
    if (newFd < this.fds.length && this.fds[newFd]) {
      const old = this.fds[newFd];
      this.fds[newFd] = null;
      this._release(old);
    }
    this._retain(desc);
    for (let i = this.fds.length; i < newFd; i++) this.fds.push(null);
    if (newFd === this.fds.length) this.fds.push(desc);
    else this.fds[newFd] = desc;
    if (flags & openFlags.CLOEXEC) desc.cloexec = true;
    return newFd;
  }
  flagsOf(fd) {
    const desc = this._get(fd);
    if (desc.kind === "file") return desc.flags >>> 0;
    if (desc.kind === "dev") return desc.flags >>> 0;
    if (desc.kind === "procfile") return (desc.flags ?? openFlags.RDONLY) >>> 0;
    if (desc.kind === "dir" || desc.kind === "procdir") {
      return openFlags.RDONLY | openFlags.DIRECTORY;
    }
    if (desc.kind === "opath") return openFlags.RDONLY | openFlags.PATH | (desc.isDir ? openFlags.DIRECTORY : 0);
    return openFlags.RDONLY;
  }
  getFdFlags(fd) {
    return this._get(fd).cloexec ? 1 : 0;
  }
  setFdFlags(fd, value) {
    const desc = this._get(fd);
    if (desc.kind === "std") {
      const copy = { ...desc };
      this.fds[fd] = copy;
      copy.cloexec = !!(value & 1);
      return 0;
    }
    desc.cloexec = !!(value & 1);
    return 0;
  }
  setStatusFlags(fd, flags) {
    const desc = this._get(fd);
    if (desc.kind === "file") {
      desc.append = !!(flags & openFlags.APPEND);
      desc.flags = desc.flags & openFlags.ACCMODE | flags & ~openFlags.ACCMODE;
    }
    return 0;
  }
  /* ---- path resolution ----------------------------------------------- */
  _normalizeGuest(raw) {
    const parts = [];
    for (const seg of raw.split("/")) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") {
        if (parts.length) parts.pop();
        continue;
      }
      parts.push(seg);
    }
    return { guest: "/" + parts.join("/"), parts };
  }
  _baseFor(dirfd) {
    if (dirfd === AT_FDCWD || dirfd === void 0 || dirfd === null) {
      const parts = this.cwd === "/" ? [] : this.cwd.slice(1).split("/");
      return { host: this.root, guest: this.cwd, parts };
    }
    const desc = this._get(dirfd);
    if (desc.kind === "file" || desc.kind === "std" || desc.kind === "dev") {
      throw new VfsError(errno.ENOTDIR);
    }
    if (desc.kind === "opath" && !desc.isDir) throw new VfsError(errno.ENOTDIR);
    if (desc.kind === "procdir" || desc.kind === "opath" && desc.procNode) {
      return {
        host: desc.hostPath ?? this.root,
        guest: desc.guestPath,
        parts: desc.guestPath === "/" ? [] : desc.guestPath.slice(1).split("/")
      };
    }
    return {
      host: desc.hostPath,
      guest: desc.guestPath,
      parts: desc.guestPath === "/" ? [] : desc.guestPath.slice(1).split("/")
    };
  }
  _isProcPath(guestPath) {
    return guestPath === "/proc" || guestPath.startsWith("/proc/");
  }
  /**
   * Resolve a guest path.  `follow` (default true) decides whether the final
   * component may be a symlink; the sandbox check always uses host realpath,
   * so a link escaping the root is EACCES instead of a host escape.
   *
   * A virtual /proc lookup happens before touching the host filesystem and
   * returns `{hostPath: null, guestPath, proc: node}`.  Followed symlinks in
   * /proc are answered with a `redirect` node that is resolved as a normal
   * guest path (e.g. /proc/self/exe -> /bin/busybox).
   *
   * @returns {{hostPath: string|null, guestPath: string, proc?: object}}
   */
  resolve(dirfd, raw, options = {}) {
    if (typeof raw !== "string") throw new VfsError(errno.EINVAL);
    if (raw.length === 0) throw new VfsError(errno.ENOENT);
    if (raw.length > 4096) throw new VfsError(errno.ENAMETOOLONG);
    if (raw.includes("\0")) throw new VfsError(errno.EINVAL);
    const follow = options.follow !== false;
    let baseHost;
    let guestBase = [];
    if (raw.startsWith("/")) {
      baseHost = this.root;
    } else {
      const base = this._baseFor(dirfd);
      baseHost = base.host;
      guestBase = base.parts.slice();
    }
    const parts = [];
    for (const seg of raw.split("/")) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") {
        if (parts.length) parts.pop();
        continue;
      }
      parts.push(seg);
    }
    const hostPath = parts.length ? import_node_path.default.join(baseHost, ...parts) : baseHost;
    const guestPath = "/" + guestBase.concat(parts).join("/");
    if (this.procfs) {
      const node = this.procfs.lookup(this.procPid, guestPath, { follow });
      if (node) {
        if (node.kind === "redirect") {
          return this.resolve(AT_FDCWD, node.path, { follow: true });
        }
        return { hostPath: null, guestPath, proc: node };
      }
      if (this._isProcPath(guestPath)) {
        throw new VfsError(errno.ENOENT, `no such proc entry: ${guestPath}`);
      }
    }
    this._checkSandbox(hostPath, follow);
    return { hostPath, guestPath };
  }
  _insideRoot(realPath) {
    return realPath === this.root || realPath.startsWith(this.root + import_node_path.default.sep);
  }
  _checkSandbox(hostPath, follow) {
    if (follow) {
      let real;
      try {
        real = fs_shim_default.realpathSync(hostPath);
      } catch (err) {
        if (err?.code === "ENOENT" || err?.code === "ENOTDIR") {
          this._checkParent(hostPath);
          return;
        }
        throw asVfsError(err);
      }
      if (!this._insideRoot(real)) {
        throw new VfsError(errno.EACCES, `path escapes wasm-linux root: ${hostPath}`);
      }
      return;
    }
    this._checkParent(hostPath);
  }
  _checkParent(hostPath) {
    if (hostPath === this.root) return;
    let real;
    try {
      real = fs_shim_default.realpathSync(import_node_path.default.dirname(hostPath));
    } catch (err) {
      throw asVfsError(err);
    }
    if (!this._insideRoot(real)) {
      throw new VfsError(errno.EACCES, `path escapes wasm-linux root: ${hostPath}`);
    }
  }
  /* ---- stat / kstat -------------------------------------------------- */
  /**
   * Fill the guest ABI's 104-byte struct kstat description.  `stats` is a
   * bigint fs.Stats (or a synthetic object with the same field names).
   */
  kstatFromStats(stats) {
    const [atimeSec, atimeNsec] = splitNs(stats.atimeNs);
    const [mtimeSec, mtimeNsec] = splitNs(stats.mtimeNs);
    const [ctimeSec, ctimeNsec] = splitNs(stats.ctimeNs);
    return {
      dev: BigInt(stats.dev),
      ino: BigInt(stats.ino),
      mode: Number(stats.mode) >>> 0,
      nlink: Number(stats.nlink) >>> 0,
      uid: Number(stats.uid) >>> 0,
      gid: Number(stats.gid) >>> 0,
      rdev: BigInt(stats.rdev),
      size: BigInt(stats.size),
      blksize: Number(stats.blksize),
      blocks: BigInt(stats.blocks),
      atimeSec,
      atimeNsec,
      mtimeSec,
      mtimeNsec,
      ctimeSec,
      ctimeNsec
    };
  }
  _syntheticStdKstat() {
    return {
      dev: 0n,
      ino: 0n,
      mode: S_IFCHR | 438,
      nlink: 1,
      uid: 0,
      gid: 0,
      rdev: 0n,
      size: 0n,
      blksize: 4096,
      blocks: 0n,
      atimeSec: 0,
      atimeNsec: 0,
      mtimeSec: 0,
      mtimeNsec: 0,
      ctimeSec: 0,
      ctimeNsec: 0
    };
  }
  /** struct kstat for one of the VFS-owned character devices. */
  _deviceKstat(device) {
    const now = Math.floor(Date.now() / 1e3);
    return {
      dev: 0n,
      ino: BigInt(syntheticIno(device.path)),
      mode: device.mode >>> 0,
      nlink: 1,
      uid: 0,
      gid: 0,
      rdev: device.rdev,
      size: 0n,
      blksize: 4096,
      blocks: 0n,
      atimeSec: now,
      atimeNsec: 0,
      mtimeSec: now,
      mtimeNsec: 0,
      ctimeSec: now,
      ctimeNsec: 0
    };
  }
  /** Open a VFS-owned character device (never the image's placeholder). */
  _openDevice(device, flags) {
    if (flags & openFlags.DIRECTORY) throw new VfsError(errno.ENOTDIR);
    if (flags & openFlags.CREAT && flags & openFlags.EXCL) {
      throw new VfsError(errno.EEXIST);
    }
    return this._alloc({
      kind: "dev",
      device,
      guestPath: device.path,
      flags,
      position: 0,
      refs: 1,
      cloexec: !!(flags & openFlags.CLOEXEC)
    });
  }
  /** struct kstat for a node produced by the /proc provider. */
  _procKstat(node, guestPath) {
    const isDir = node.kind === "dir";
    const isLink = node.kind === "link";
    let size;
    if (node.size !== void 0) size = Number(node.size);
    else if (isLink) size = import_buffer.Buffer.byteLength(node.target || "");
    else if (node.content !== void 0) size = import_buffer.Buffer.byteLength(node.content);
    else size = 0;
    const mode = node.mode ?? (isDir ? S_IFDIR | 365 : isLink ? S_IFLNK | 511 : S_IFREG | 292);
    const now = Math.floor(Date.now() / 1e3);
    const timeSec = node.timeSec ?? now;
    return {
      dev: 0n,
      ino: BigInt(node.ino ?? syntheticIno(guestPath)),
      mode: mode >>> 0,
      nlink: isDir ? 2 : 1,
      uid: 0,
      gid: 0,
      rdev: 0n,
      size: BigInt(size),
      blksize: 4096,
      blocks: BigInt(Math.ceil(size / 512)),
      atimeSec: timeSec,
      atimeNsec: 0,
      mtimeSec: timeSec,
      mtimeNsec: 0,
      ctimeSec: timeSec,
      ctimeNsec: 0
    };
  }
  _statOrThrow(hostPath, follow = true) {
    try {
      return follow ? fs_shim_default.statSync(hostPath, { bigint: true }) : fs_shim_default.lstatSync(hostPath, { bigint: true });
    } catch (err) {
      throw asVfsError(err);
    }
  }
  _statOrNull(hostPath, follow = true) {
    try {
      return follow ? fs_shim_default.statSync(hostPath, { bigint: true, throwIfNoEntry: false }) : fs_shim_default.lstatSync(hostPath, { bigint: true, throwIfNoEntry: false });
    } catch (err) {
      if (err?.code === "ENOENT") return void 0;
      throw asVfsError(err);
    }
  }
  fstat(fd) {
    const desc = this._get(fd);
    if (desc.kind === "std") return this._syntheticStdKstat();
    if (desc.kind === "dev") return this._deviceKstat(desc.device);
    if (desc.kind === "procfile" || desc.kind === "procdir") {
      return this._procKstat(desc.procNode, desc.guestPath);
    }
    if (desc.kind === "opath" && desc.procNode) {
      return this._procKstat(desc.procNode, desc.guestPath);
    }
    if (desc.kind === "file") {
      try {
        return this.kstatFromStats(fs_shim_default.fstatSync(desc.hostFd, { bigint: true }));
      } catch (err) {
        throw asVfsError(err);
      }
    }
    return this.kstatFromStats(this._statOrThrow(desc.hostPath, true));
  }
  statAt(dirfd, raw, flags) {
    if (raw === "") {
      if (flags & AT_EMPTY_PATH && dirfd !== AT_FDCWD && dirfd !== void 0) {
        return this.fstat(dirfd);
      }
      throw new VfsError(errno.ENOENT);
    }
    const follow = !(flags & AT_SYMLINK_NOFOLLOW);
    const target = this.resolve(dirfd, raw, { follow });
    if (target.proc) return this._procKstat(target.proc, target.guestPath);
    const device = DEVICE_NODES.get(target.guestPath);
    if (device) {
      if (!follow) {
        const linkStats = this._statOrNull(target.hostPath, false);
        if (linkStats && modeType(linkStats.mode) === S_IFLNK) {
          return this.kstatFromStats(linkStats);
        }
      }
      return this._deviceKstat(device);
    }
    return this.kstatFromStats(this._statOrThrow(target.hostPath, follow));
  }
  /* ---- open / read / write ------------------------------------------- */
  /** Open an object answered by the virtual /proc provider. */
  _openProc(target, flags) {
    const node = target.proc;
    const acc = flags & openFlags.ACCMODE;
    const wantDir = !!(flags & openFlags.DIRECTORY);
    const wantPath = !!(flags & openFlags.PATH);
    const cloexec = !!(flags & openFlags.CLOEXEC);
    if (node.kind === "link") {
      throw new VfsError(errno.ELOOP);
    }
    if (node.kind === "dir") {
      if (acc !== openFlags.RDONLY || flags & openFlags.TRUNC) {
        throw new VfsError(errno.EISDIR);
      }
      if (wantPath) {
        return this._alloc({
          kind: "opath",
          hostPath: null,
          guestPath: target.guestPath,
          procNode: node,
          isDir: true,
          refs: 1,
          cloexec
        });
      }
      return this._alloc({
        kind: "procdir",
        hostPath: null,
        guestPath: target.guestPath,
        procNode: node,
        offset: 0,
        entries: null,
        refs: 1,
        cloexec
      });
    }
    if (wantDir) throw new VfsError(errno.ENOTDIR);
    if (flags & openFlags.CREAT && flags & openFlags.EXCL) {
      throw new VfsError(errno.EEXIST);
    }
    if (acc !== openFlags.RDONLY || flags & (openFlags.TRUNC | openFlags.APPEND)) {
      throw new VfsError(errno.EACCES, `read-only proc file: ${target.guestPath}`);
    }
    if (wantPath) {
      return this._alloc({
        kind: "opath",
        hostPath: null,
        guestPath: target.guestPath,
        procNode: node,
        isDir: false,
        refs: 1,
        cloexec
      });
    }
    return this._alloc({
      kind: "procfile",
      hostPath: null,
      guestPath: target.guestPath,
      procNode: node,
      content: import_buffer.Buffer.isBuffer(node.content) ? node.content : import_buffer.Buffer.from(node.content ?? ""),
      flags,
      position: 0,
      refs: 1,
      cloexec
    });
  }
  /**
   * @param {number} dirfd AT_FDCWD or a directory fd
   * @param {string} raw guest path
   * @param {number} flags asm-generic open flags
   * @param {number} mode creation mode (only used with O_CREAT)
   * @returns {number} guest fd
   */
  openat(dirfd, raw, flags, mode = 438) {
    const acc = flags & openFlags.ACCMODE;
    const wantDir = !!(flags & openFlags.DIRECTORY);
    const wantPath = !!(flags & openFlags.PATH);
    const nofollow = !!(flags & openFlags.NOFOLLOW);
    const target = this.resolve(dirfd, raw, { follow: !nofollow });
    if (target.proc) return this._openProc(target, flags);
    const device = DEVICE_NODES.get(target.guestPath);
    if (device && !wantPath) {
      if (nofollow) {
        const linkStats = this._statOrNull(target.hostPath, false);
        if (linkStats && modeType(linkStats.mode) === S_IFLNK) {
          throw new VfsError(errno.ELOOP);
        }
      }
      return this._openDevice(device, flags);
    }
    let stats = this._statOrNull(target.hostPath, !nofollow);
    if (nofollow && stats && modeType(stats.mode) === S_IFLNK) {
      throw new VfsError(errno.ELOOP);
    }
    if (!stats) {
      if (!(flags & openFlags.CREAT)) throw new VfsError(errno.ENOENT);
      if (wantDir) throw new VfsError(errno.EINVAL);
      const linkStats = this._statOrNull(target.hostPath, false);
      if (linkStats && modeType(linkStats.mode) === S_IFLNK) {
        throw new VfsError(errno.EACCES, `O_CREAT through dangling symlink: ${target.hostPath}`);
      }
    } else {
      if (flags & openFlags.CREAT && flags & openFlags.EXCL) {
        throw new VfsError(errno.EEXIST);
      }
      if (modeType(stats.mode) === S_IFDIR) {
        if (acc !== openFlags.RDONLY || flags & openFlags.TRUNC) {
          throw new VfsError(errno.EISDIR);
        }
        if (wantPath) {
          return this._alloc({
            kind: "opath",
            hostPath: target.hostPath,
            guestPath: target.guestPath,
            isDir: true,
            refs: 1,
            cloexec: !!(flags & openFlags.CLOEXEC)
          });
        }
        return this._alloc({
          kind: "dir",
          hostPath: target.hostPath,
          guestPath: target.guestPath,
          offset: 0,
          entries: null,
          refs: 1,
          cloexec: !!(flags & openFlags.CLOEXEC)
        });
      }
      if (wantDir) throw new VfsError(errno.ENOTDIR);
      if (wantPath) {
        return this._alloc({
          kind: "opath",
          hostPath: target.hostPath,
          guestPath: target.guestPath,
          isDir: false,
          refs: 1,
          cloexec: !!(flags & openFlags.CLOEXEC)
        });
      }
    }
    const c = fs_shim_default.constants;
    let hostFlags = acc === openFlags.RDWR ? c.O_RDWR : acc === openFlags.WRONLY ? c.O_WRONLY : c.O_RDONLY;
    if (flags & openFlags.CREAT) hostFlags |= c.O_CREAT;
    if (flags & openFlags.EXCL) hostFlags |= c.O_EXCL;
    if (flags & openFlags.TRUNC) hostFlags |= c.O_TRUNC;
    if (flags & openFlags.APPEND) hostFlags |= c.O_APPEND;
    if (nofollow) hostFlags |= c.O_NOFOLLOW;
    let hostFd;
    try {
      hostFd = fs_shim_default.openSync(target.hostPath, hostFlags, mode & 4095);
    } catch (err) {
      throw asVfsError(err);
    }
    const desc = {
      kind: "file",
      hostFd,
      hostPath: target.hostPath,
      guestPath: target.guestPath,
      flags,
      append: !!(flags & openFlags.APPEND),
      position: 0,
      refs: 1,
      cloexec: !!(flags & openFlags.CLOEXEC)
    };
    if (desc.append) {
      try {
        desc.position = Number(fs_shim_default.fstatSync(hostFd, { bigint: true }).size);
      } catch {
        desc.position = 0;
      }
    }
    return this._alloc(desc);
  }
  read(fd, buffer) {
    const desc = this._get(fd);
    const len = buffer.length;
    if (len === 0) return 0;
    if (desc.kind === "std") {
      if (desc.hostFd !== 0) throw new VfsError(errno.EBADF);
      try {
        return fs_shim_default.readSync(0, buffer, 0, len, null);
      } catch (err) {
        throw asVfsError(err);
      }
    }
    if (desc.kind === "procfile") {
      if ((desc.flags & openFlags.ACCMODE) === openFlags.WRONLY) {
        throw new VfsError(errno.EBADF);
      }
      const left = desc.content.length - desc.position;
      if (left <= 0) return 0;
      const n = Math.min(len, left);
      desc.content.copy(buffer, 0, desc.position, desc.position + n);
      desc.position += n;
      return n;
    }
    if (desc.kind === "dev") {
      if ((desc.flags & openFlags.ACCMODE) === openFlags.WRONLY) {
        throw new VfsError(errno.EBADF);
      }
      if (desc.device.device === "null") return 0;
      let bytes;
      try {
        bytes = randomBytes(len);
      } catch (err) {
        throw new VfsError(errno.EIO, `urandom: ${err.message}`);
      }
      buffer.set(bytes, 0);
      return len;
    }
    if (desc.kind === "dir" || desc.kind === "procdir") throw new VfsError(errno.EISDIR);
    if (desc.kind !== "file") throw new VfsError(errno.EBADF);
    if ((desc.flags & openFlags.ACCMODE) === openFlags.WRONLY) throw new VfsError(errno.EBADF);
    if (desc.position > MAX_POSITION) throw new VfsError(errno.EOVERFLOW);
    try {
      const n = fs_shim_default.readSync(desc.hostFd, buffer, 0, len, desc.position);
      desc.position += n;
      return n;
    } catch (err) {
      throw asVfsError(err);
    }
  }
  write(fd, buffer) {
    const desc = this._get(fd);
    const len = buffer.length;
    if (len === 0) return 0;
    if (desc.kind === "std") {
      if (desc.hostFd === 0) throw new VfsError(errno.EBADF);
      let off = 0;
      while (off < len) {
        try {
          off += fs_shim_default.writeSync(desc.hostFd, buffer, off);
        } catch (err) {
          if (err?.code === "EAGAIN") continue;
          throw asVfsError(err);
        }
      }
      return len;
    }
    if (desc.kind === "procfile") {
      throw new VfsError(errno.EBADF, `read-only proc file: ${desc.guestPath}`);
    }
    if (desc.kind === "dev") {
      if ((desc.flags & openFlags.ACCMODE) === openFlags.RDONLY) {
        throw new VfsError(errno.EBADF);
      }
      return len;
    }
    if (desc.kind === "dir" || desc.kind === "procdir") throw new VfsError(errno.EISDIR);
    if (desc.kind !== "file") throw new VfsError(errno.EBADF);
    if ((desc.flags & openFlags.ACCMODE) === openFlags.RDONLY) throw new VfsError(errno.EBADF);
    try {
      if (desc.append) {
        const n2 = fs_shim_default.writeSync(desc.hostFd, buffer, 0, len, null);
        desc.position = Number(fs_shim_default.fstatSync(desc.hostFd, { bigint: true }).size);
        return n2;
      }
      if (desc.position > MAX_POSITION) throw new VfsError(errno.EOVERFLOW);
      const n = fs_shim_default.writeSync(desc.hostFd, buffer, 0, len, desc.position);
      desc.position += n;
      return n;
    } catch (err) {
      throw asVfsError(err);
    }
  }
  /* ---- lseek (_llseek ABI) ------------------------------------------- */
  /**
   * musl wasm32 has SYS__llseek, so the guest sends
   * (fd, offset_high, offset_low, off_t *result, whence).
   *
   * @returns {bigint} the new offset (written back by the host)
   */
  llseek(fd, offset, whence) {
    const desc = this._get(fd);
    if (desc.kind === "std" || desc.kind === "opath") throw new VfsError(errno.ESPIPE);
    if (desc.kind === "dev") {
      return BigInt(desc.position ?? 0);
    }
    if (desc.kind === "dir" || desc.kind === "procdir") {
      if (whence === 0) {
        if (offset < 0n) throw new VfsError(errno.EINVAL);
        desc.offset = Number(clampBig(offset, 0n, BigInt(MAX_POSITION)));
        if (desc.offset === 0) desc.entries = null;
        return BigInt(desc.offset);
      }
      if (whence === 1) {
        const next2 = BigInt(desc.offset) + offset;
        if (next2 < 0n) throw new VfsError(errno.EINVAL);
        desc.offset = Number(clampBig(next2, 0n, BigInt(MAX_POSITION)));
        return BigInt(desc.offset);
      }
      if (whence === 2) {
        const total = this._dirEntries(desc).length;
        const next2 = BigInt(total) + offset;
        if (next2 < 0n) throw new VfsError(errno.EINVAL);
        desc.offset = Number(clampBig(next2, 0n, BigInt(MAX_POSITION)));
        return BigInt(desc.offset);
      }
      throw new VfsError(errno.EINVAL);
    }
    let next;
    if (whence === 0) next = offset;
    else if (whence === 1) next = BigInt(desc.position) + offset;
    else if (whence === 2) {
      let size;
      try {
        size = desc.kind === "procfile" ? BigInt(desc.content.length) : fs_shim_default.fstatSync(desc.hostFd, { bigint: true }).size;
      } catch (err) {
        throw asVfsError(err);
      }
      next = size + offset;
    } else throw new VfsError(errno.EINVAL);
    if (next < 0n) throw new VfsError(errno.EINVAL);
    if (next > BigInt(MAX_POSITION)) throw new VfsError(errno.EOVERFLOW);
    desc.position = Number(next);
    return next;
  }
  /* ---- directories --------------------------------------------------- */
  _dirEntries(desc) {
    if (desc.entries) return desc.entries;
    if (desc.kind === "procdir") {
      const node = desc.procNode ?? this.procfs?.lookup(this.procPid, desc.guestPath, { follow: true });
      if (!node || node.kind !== "dir") {
        throw new VfsError(errno.ENOENT, `no such proc directory: ${desc.guestPath}`);
      }
      const dirIno = BigInt(node.ino ?? syntheticIno(desc.guestPath));
      const entries2 = [
        { name: ".", d_type: 4, ino: dirIno },
        { name: "..", d_type: 4, ino: 0n }
      ];
      for (const entry of node.entries ?? []) {
        entries2.push({
          name: entry.name,
          d_type: entry.d_type ?? 8,
          ino: BigInt(entry.ino ?? syntheticIno(desc.guestPath + "/" + entry.name))
        });
      }
      desc.entries = entries2;
      return entries2;
    }
    let dirStats;
    let parentStats;
    let names;
    try {
      dirStats = fs_shim_default.statSync(desc.hostPath, { bigint: true });
      parentStats = fs_shim_default.statSync(import_node_path.default.join(desc.hostPath, ".."), { bigint: true });
      names = fs_shim_default.readdirSync(desc.hostPath, { withFileTypes: true });
    } catch (err) {
      throw asVfsError(err);
    }
    const entries = [
      { name: ".", d_type: 4, ino: dirStats.ino },
      { name: "..", d_type: 4, ino: parentStats.ino }
    ];
    for (const dirent of names) {
      let ino = 0n;
      try {
        ino = fs_shim_default.lstatSync(import_node_path.default.join(desc.hostPath, dirent.name), { bigint: true }).ino;
      } catch {
        ino = 0n;
      }
      let dType = 0;
      const entryGuest = (desc.guestPath === "/" ? "" : desc.guestPath) + "/" + dirent.name;
      if (DEVICE_NODES.has(entryGuest)) dType = 2;
      else if (dirent.isFile()) dType = 8;
      else if (dirent.isDirectory()) dType = 4;
      else if (dirent.isSymbolicLink()) dType = 10;
      else if (dirent.isFIFO()) dType = 1;
      else if (dirent.isCharacterDevice()) dType = 2;
      else if (dirent.isBlockDevice()) dType = 6;
      else if (dirent.isSocket()) dType = 12;
      entries.push({ name: dirent.name, d_type: dType, ino });
    }
    desc.entries = entries;
    return entries;
  }
  /**
   * Produce getdents64 records for one syscall.
   *
   * @param {number} fd directory fd
   * @param {number} maxBytes guest buffer size
   * @param {(entry: {name: string, d_type: number, ino: bigint, d_off: bigint}) => Buffer} encode
   * @returns {{data: Buffer, count: number, eof: boolean}}
   */
  getdents(fd, maxBytes, encode) {
    const desc = this._get(fd);
    if (desc.kind !== "dir" && desc.kind !== "procdir") {
      throw new VfsError(
        desc.kind === "file" || desc.kind === "dev" ? errno.ENOTDIR : errno.EBADF
      );
    }
    if (desc.offset === 0) desc.entries = null;
    const entries = this._dirEntries(desc);
    const chunks = [];
    let bytes = 0;
    let index = desc.offset;
    while (index < entries.length) {
      const entry = entries[index];
      const record = encode({ ...entry, d_off: BigInt(index + 1) });
      if (bytes + record.length > maxBytes) break;
      chunks.push(record);
      bytes += record.length;
      index++;
    }
    desc.offset = index;
    return {
      data: import_buffer.Buffer.concat(chunks, bytes),
      count: chunks.length,
      eof: index >= entries.length
    };
  }
  /* ---- mutation ------------------------------------------------------ */
  mkdirat(dirfd, raw, mode) {
    const target = this.resolve(dirfd, raw, { follow: false });
    if (target.proc) throw new VfsError(errno.EROFS, `/proc is read-only: ${target.guestPath}`);
    try {
      fs_shim_default.mkdirSync(target.hostPath, { mode: mode & 4095 });
    } catch (err) {
      throw asVfsError(err);
    }
    return 0;
  }
  unlinkat(dirfd, raw, flags) {
    const target = this.resolve(dirfd, raw, { follow: false });
    if (target.proc) throw new VfsError(errno.EROFS, `/proc is read-only: ${target.guestPath}`);
    try {
      if (flags & AT_REMOVEDIR) fs_shim_default.rmdirSync(target.hostPath);
      else fs_shim_default.unlinkSync(target.hostPath);
    } catch (err) {
      throw asVfsError(err);
    }
    return 0;
  }
  renameat(olddirfd, oldRaw, newdirfd, newRaw) {
    const oldTarget = this.resolve(olddirfd, oldRaw, { follow: false });
    const newTarget = this.resolve(newdirfd, newRaw, { follow: false });
    if (oldTarget.proc || newTarget.proc) {
      throw new VfsError(errno.EROFS, "/proc is read-only");
    }
    try {
      fs_shim_default.renameSync(oldTarget.hostPath, newTarget.hostPath);
    } catch (err) {
      throw asVfsError(err);
    }
    return 0;
  }
  chmodat(dirfd, raw, mode, flags) {
    const nofollow = !!(flags & AT_SYMLINK_NOFOLLOW);
    const target = this.resolve(dirfd, raw, { follow: !nofollow });
    if (target.proc) throw new VfsError(errno.EROFS, `/proc is read-only: ${target.guestPath}`);
    const stats = this._statOrThrow(target.hostPath, !nofollow);
    if (nofollow && modeType(stats.mode) === S_IFLNK) {
      throw new VfsError(errno.ENOTSUP);
    }
    try {
      fs_shim_default.chmodSync(target.hostPath, mode & 4095);
    } catch (err) {
      throw asVfsError(err);
    }
    return 0;
  }
  chownat(dirfd, raw, uid, gid, flags) {
    const nofollow = !!(flags & AT_SYMLINK_NOFOLLOW);
    const target = this.resolve(dirfd, raw, { follow: !nofollow });
    if (target.proc) throw new VfsError(errno.EROFS, `/proc is read-only: ${target.guestPath}`);
    this._statOrThrow(target.hostPath, !nofollow);
    return 0;
  }
  symlinkat(targetRaw, newdirfd, linkRaw) {
    if (typeof targetRaw !== "string" || targetRaw.length === 0) throw new VfsError(errno.ENOENT);
    const link = this.resolve(newdirfd, linkRaw, { follow: false });
    if (link.proc) throw new VfsError(errno.EROFS, `/proc is read-only: ${link.guestPath}`);
    const storedTarget = targetRaw.startsWith("/") ? import_node_path.default.join(this.root, targetRaw) : targetRaw;
    try {
      fs_shim_default.symlinkSync(storedTarget, link.hostPath);
    } catch (err) {
      throw asVfsError(err);
    }
    return 0;
  }
  readlinkat(dirfd, raw) {
    const target = this.resolve(dirfd, raw, { follow: false });
    if (target.proc) {
      if (target.proc.kind !== "link") throw new VfsError(errno.EINVAL);
      return import_buffer.Buffer.from(target.proc.target);
    }
    let value;
    try {
      value = fs_shim_default.readlinkSync(target.hostPath);
    } catch (err) {
      throw asVfsError(err);
    }
    const prefix = this.root + import_node_path.default.sep;
    if (value === this.root) return import_buffer.Buffer.from("/");
    if (value.startsWith(prefix)) return import_buffer.Buffer.from("/" + value.slice(prefix.length));
    return import_buffer.Buffer.from(value);
  }
  faccessat(dirfd, raw, amode, flags) {
    if (amode & ~7) throw new VfsError(errno.EINVAL);
    const follow = !(flags & AT_SYMLINK_NOFOLLOW);
    const target = this.resolve(dirfd, raw, { follow });
    if (target.proc) {
      const node = target.proc;
      const perms = node.mode ?? (node.kind === "dir" ? 365 : node.kind === "link" ? 511 : 292);
      if (amode & 2 && !(perms & 146)) throw new VfsError(errno.EACCES);
      if (amode & 4 && !(perms & 292)) throw new VfsError(errno.EACCES);
      if (amode & 1 && !(perms & 73)) throw new VfsError(errno.EACCES);
      return 0;
    }
    if (amode === 0) {
      if (!this._statOrNull(target.hostPath, follow)) throw new VfsError(errno.ENOENT);
      return 0;
    }
    if (!follow) {
      const stats = this._statOrNull(target.hostPath, false);
      if (!stats) throw new VfsError(errno.ENOENT);
      const perms = Number(stats.mode) & 511;
      if (amode & 4 && !(perms & 292) || amode & 2 && !(perms & 146) || amode & 1 && !(perms & 73)) {
        throw new VfsError(errno.EACCES);
      }
      return 0;
    }
    try {
      fs_shim_default.accessSync(target.hostPath, amode);
    } catch (err) {
      throw asVfsError(err);
    }
    return 0;
  }
  /* ---- cwd ----------------------------------------------------------- */
  getcwd() {
    return this.cwd;
  }
  chdir(raw) {
    const target = this.resolve(AT_FDCWD, raw, { follow: true });
    if (target.proc) {
      if (target.proc.kind !== "dir") throw new VfsError(errno.ENOTDIR);
      this.cwd = target.guestPath;
      return 0;
    }
    const stats = this._statOrThrow(target.hostPath, true);
    if (modeType(stats.mode) !== S_IFDIR) throw new VfsError(errno.ENOTDIR);
    this.cwd = target.guestPath;
    return 0;
  }
  fchdir(fd) {
    const desc = this._get(fd);
    if (desc.kind === "file" || desc.kind === "std" || desc.kind === "dev") {
      throw new VfsError(errno.ENOTDIR);
    }
    if (desc.kind === "opath" && !desc.isDir) throw new VfsError(errno.ENOTDIR);
    if (desc.kind === "procdir" || desc.kind === "opath" && desc.procNode?.kind === "dir") {
      this.cwd = desc.guestPath;
      return 0;
    }
    const stats = this._statOrThrow(desc.hostPath, true);
    if (modeType(stats.mode) !== S_IFDIR) throw new VfsError(errno.ENOTDIR);
    this.cwd = desc.guestPath;
    return 0;
  }
  /* ---- misc fs ops --------------------------------------------------- */
  fsync(fd) {
    const desc = this._get(fd);
    if (desc.kind === "dir" || desc.kind === "opath" || desc.kind === "procdir" || desc.kind === "procfile" || desc.kind === "dev") return 0;
    if (desc.kind !== "file") throw new VfsError(errno.EINVAL);
    try {
      fs_shim_default.fsyncSync(desc.hostFd);
    } catch (err) {
      throw asVfsError(err);
    }
    return 0;
  }
  ftruncate(fd, length) {
    const desc = this._get(fd);
    if (desc.kind === "dir" || desc.kind === "procdir") throw new VfsError(errno.EISDIR);
    if (desc.kind !== "file") throw new VfsError(errno.EINVAL);
    if ((desc.flags & openFlags.ACCMODE) === openFlags.RDONLY) throw new VfsError(errno.EINVAL);
    if (length < 0n) throw new VfsError(errno.EINVAL);
    if (length > BigInt(MAX_POSITION)) throw new VfsError(errno.EOVERFLOW);
    try {
      fs_shim_default.ftruncateSync(desc.hostFd, Number(length));
    } catch (err) {
      throw asVfsError(err);
    }
    return 0;
  }
  truncate(raw, length) {
    if (length < 0n) throw new VfsError(errno.EINVAL);
    if (length > BigInt(MAX_POSITION)) throw new VfsError(errno.EOVERFLOW);
    const target = this.resolve(AT_FDCWD, raw, { follow: true });
    if (target.proc) throw new VfsError(errno.EROFS, `/proc is read-only: ${target.guestPath}`);
    const stats = this._statOrThrow(target.hostPath, true);
    if (modeType(stats.mode) === S_IFDIR) throw new VfsError(errno.EISDIR);
    try {
      fs_shim_default.truncateSync(target.hostPath, Number(length));
    } catch (err) {
      throw asVfsError(err);
    }
    return 0;
  }
  /**
   * utimensat / futimens.
   *
   * @param {number} dirfd
   * @param {string|null} raw guest path, or null for futimens(fd)
   * @param {Array<[number, number]>|null} times [atime, mtime] sec/nsec,
   *        null means UTIME_NOW for both; nsec may be UTIME_NOW/UTIME_OMIT
   * @param {number} flags
   */
  utimensat(dirfd, raw, times, flags) {
    const UTIME_NOW = 1073741823;
    const UTIME_OMIT = 1073741822;
    let hostPath;
    let follow = true;
    if (raw === null || raw === "") {
      const desc = this._get(dirfd);
      if (desc.kind === "std" || desc.kind === "procfile" || desc.kind === "procdir" || desc.kind === "dev") {
        return 0;
      }
      hostPath = desc.hostPath;
      follow = false;
    } else {
      follow = !(flags & AT_SYMLINK_NOFOLLOW);
      const target = this.resolve(dirfd, raw, { follow });
      if (target.proc) throw new VfsError(errno.EROFS, `/proc is read-only: ${target.guestPath}`);
      hostPath = target.hostPath;
    }
    const now = Date.now() / 1e3;
    let current;
    try {
      current = follow ? fs_shim_default.statSync(hostPath) : fs_shim_default.lstatSync(hostPath);
    } catch (err) {
      throw asVfsError(err);
    }
    const pick = (spec, currentDate) => {
      if (!spec) return now;
      const [sec, nsec] = spec;
      if (nsec === UTIME_NOW) return now;
      if (nsec === UTIME_OMIT) return currentDate.getTime() / 1e3;
      return sec + nsec / 1e9;
    };
    const atime = pick(times && times[0], current.atime);
    const mtime = pick(times && times[1], current.mtime);
    try {
      if (!follow && typeof fs_shim_default.lutimesSync === "function") fs_shim_default.lutimesSync(hostPath, atime, mtime);
      else fs_shim_default.utimesSync(hostPath, atime, mtime);
    } catch (err) {
      throw asVfsError(err);
    }
    return 0;
  }
  /* ---- misc helpers for the syscall layer ---------------------------- */
  /** Guest path of an fd (used by the host for diagnostics). */
  pathOf(fd) {
    const desc = this._get(fd);
    return desc.guestPath ?? null;
  }
};

// tools/wasm-linux/linux-host.mjs
var PAGE_SIZE = 65536;
var PROT_READ = 1;
var PROT_WRITE = 2;
var PROT_EXEC = 4;
var PROT_RW = PROT_READ | PROT_WRITE;
var MAP_PRIVATE = 2;
var MAP_ANONYMOUS = 32;
var MAP_ALLOWED = MAP_PRIVATE | MAP_ANONYMOUS;
var DEBUG = process.env.WASM_LINUX_DEBUG === "1";
var BUDGET_QUANTUM = 1 << 14;
var KSTAT_SIZE = 104;
var UTSNAME_SIZE = 390;
var TERMIOS_SIZE = 60;
var WINSIZE_SIZE = 8;
var TIMESPEC64_SIZE = 16;
var TIMESPEC32_SIZE = 8;
var TIMEVAL_SIZE = 16;
var ITIMERVAL_SIZE = 16;
var POLLFD_SIZE = 8;
var IOVEC_SIZE = 8;
var RLIMIT64_SIZE = 16;
var KSIGACTION_SIZE = 24;
var KSIGACTION_FLAGS = 4;
var KSIGACTION_MASK = 8;
var SIGSET_KERNEL_SIZE = 8;
var SIGINFO_SIZE = 128;
var UCONTEXT_SIZE = 168;
var UC_SIGMASK = 40;
var SA_SIGINFO = 4;
var SA_RESTORER = 67108864;
var SI_USER = 0;
var SIGALRM = 14;
var SIGCHLD = 17;
var SA_RESTART_FLAG = 268435456;
var SA_NODEFER = 1073741824;
var SA_RESETHAND = 2147483648;
var SA_NOCLDSTOP = 1;
var SA_NOCLDWAIT = 2;
var SA_SUPPORTED = SA_NOCLDSTOP | SA_NOCLDWAIT | SA_SIGINFO | SA_RESTORER | SA_RESTART_FLAG | SA_NODEFER | SA_RESETHAND;
var KILL_PROCESS_GROUP = -1;
var KILL_PROCESS_GROUP_ALL = -2;
function sigNumberValid(sig) {
  return Number.isInteger(sig) && sig >= 1 && sig <= 64 && sig !== 32 && sig !== 33;
}
function sigCatchable(sig) {
  return sigNumberValid(sig) && sig !== 9 && sig !== 19;
}
var POLLIN = 1;
var POLLPRI = 2;
var POLLOUT = 4;
var POLLERR = 8;
var POLLNVAL = 32;
var POLLHUP = 16;
var POLLRDNORM = 64;
var POLLWRNORM = 256;
var TCGETS = 21505;
var TCSETS = 21506;
var TCSETSW = 21507;
var TCSETSF = 21508;
var TIOCGWINSZ = 21523;
var TIOCSWINSZ = 21524;
var FIONREAD = 21531;
var PTY_ICANON = 2;
var PTY_ECHO = 8;
var PTY_VEOF = 4;
var SYS_PTY_PAIR = 1001;
var SYS_SOCKET = 198;
var SYS_SOCKETPAIR = 199;
var SYS_BIND = 200;
var SYS_LISTEN = 201;
var SYS_ACCEPT = 202;
var SYS_CONNECT = 203;
var SYS_GETSOCKNAME = 204;
var SYS_GETPEERNAME = 205;
var SYS_SENDTO = 206;
var SYS_RECVFROM = 207;
var SYS_SETSOCKOPT = 208;
var SYS_GETSOCKOPT = 209;
var SYS_SHUTDOWN = 210;
var SYS_SENDMSG = 211;
var SYS_RECVMSG = 212;
var AF_UNIX = 1;
var AF_INET = 2;
var SOCK_STREAM = 1;
var SOCK_DGRAM = 2;
var IPPROTO_TCP = 6;
var IPPROTO_UDP = 17;
var SOL_SOCKET = 1;
var SO_REUSEADDR = 2;
var SO_ERROR = 4;
var SO_BROADCAST = 6;
var SO_SNDBUF = 7;
var SO_RCVBUF = 8;
var SO_KEEPALIVE = 9;
var SO_LINGER = 13;
var TCP_NODELAY = 1;
var IP_TTL = 2;
var MSG_DONTWAIT = 64;
var MSG_NOSIGNAL = 16384;
var NET_IO_TIMEOUT_MS = 6e4;
var NET_CONNECT_TIMEOUT_MS = 15e3;
var NET_POLL_SLICE_MS = 500;
var SOCK_NONBLOCK = 2048;
var SOCK_CLOEXEC = 524288;
var SOCKADDR_IN_SIZE = 16;
var IN_ADDR_ANY = 0;
var IN_ADDR_LOOPBACK = 2130706433;
var UDP_FIRST_EPHEMERAL = 49152;
var UDP_QUEUE_MAX = 1024 * 1024;
var IFNAMSIZ = 16;
var IFREQ_SIZE = 32;
var IFMAP_SIZE = 16;
var IFF_UP = 1;
var IFF_LOOPBACK = 8;
var IFF_RUNNING = 64;
var LO_IFACE_FLAGS = IFF_UP | IFF_LOOPBACK | IFF_RUNNING;
var ARPHRD_LOOPBACK = 772;
var LO_IFNAME = "lo";
var LO_NETMASK = 4278190080;
var LO_MTU = 65536;
var LO_TXQLEN = 1e3;
var SIOCGIFCONF = 35090;
var SIOCGIFFLAGS = 35091;
var SIOCGIFADDR = 35093;
var SIOCGIFDSTADDR = 35095;
var SIOCGIFBRDADDR = 35097;
var SIOCGIFNETMASK = 35099;
var SIOCGIFMETRIC = 35101;
var SIOCGIFMTU = 35105;
var SIOCGIFHWADDR = 35111;
var SIOCGIFMAP = 35184;
var SIOCGIFTXQLEN = 35138;
var IF_IOCTLS = /* @__PURE__ */ new Set([
  SIOCGIFCONF,
  SIOCGIFFLAGS,
  SIOCGIFADDR,
  SIOCGIFDSTADDR,
  SIOCGIFBRDADDR,
  SIOCGIFNETMASK,
  SIOCGIFMETRIC,
  SIOCGIFMTU,
  SIOCGIFHWADDR,
  SIOCGIFMAP,
  SIOCGIFTXQLEN
]);
var SOCK_RAW = 3;
var IPPROTO_ICMP = 1;
var NET_ICMP_TIMEOUT_MS = 1e4;
var EI = Object.freeze({
  EDESTADDRREQ: 89,
  ENOTSOCK: 88,
  ENOPROTOOPT: 92,
  EPROTONOSUPPORT: 93,
  ESOCKTNOSUPPORT: 94,
  EOPNOTSUPP: 95,
  EAFNOSUPPORT: 97,
  EADDRINUSE: 98,
  EADDRNOTAVAIL: 99,
  ENETUNREACH: 101,
  ENOBUFS: 105,
  EISCONN: 106,
  ENOTCONN: 107,
  ECONNREFUSED: 111,
  EHOSTUNREACH: 113
});
var SHUT_RD = 0;
var SHUT_WR = 1;
var SHUT_RDWR = 2;
var textEncoder = new TextEncoder();
var GuestExit = class extends Error {
  constructor(code) {
    super(`guest exited with code ${code}`);
    this.name = "GuestExit";
    this.code = code;
  }
};
var SignalTermination = class extends Error {
  constructor(signal) {
    super(`guest terminated by signal ${signal}`);
    this.name = "SignalTermination";
    this.signal = signal;
  }
};
var ExecRequest = class extends Error {
  constructor(req) {
    super("guest execve request");
    this.name = "ExecRequest";
    this.req = req;
  }
};
var BudgetExceeded = class extends Error {
  constructor(reason) {
    super("budget: " + reason);
    this.name = "BudgetExceeded";
    this.reason = reason;
  }
};
function asI32(value) {
  return value | 0;
}
function asU32(value) {
  return value >>> 0;
}
function splitTimespec64(ns) {
  let sec = ns / 1000000000n;
  let sub = ns % 1000000000n;
  if (sub < 0n) {
    sec -= 1n;
    sub += 1000000000n;
  }
  return [sec, sub];
}
function clockNow(clk) {
  if (clk === 1 || clk === 4 || clk === 7) {
    const now = process.hrtime.bigint();
    return splitTimespec64(now);
  }
  const ms = Date.now();
  return [BigInt(Math.floor(ms / 1e3)), BigInt(ms % 1e3 * 1e6)];
}
var USER_HZ = 100;
var SYSINFO_SIZE = 312;
var KERNEL_VERSION = "6.0.0-wasm32";
var KLOG_MAX_BYTES = 64 * 1024;
function procIno(guestPath) {
  let h = 2166136261;
  for (let i = 0; i < guestPath.length; i++) {
    h ^= guestPath.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0 & 2147483647 || 1;
}
function procfsMemoryBytes(p) {
  try {
    if (!p || !p.ex) return 0;
    const grown = Math.max(0, procfsReservedBytes(p) - (p.reservedBaseBytes ?? 0));
    const heap = Math.max((p.brkBytes ?? 0) + (p.mmapBytes ?? 0), grown);
    return (p.imageBytes ?? 0) + (p.stackBytes ?? 0) + heap;
  } catch {
    return 0;
  }
}
function procfsReservedBytes(p) {
  try {
    if (!p || !p.ex || !p.memoryExport) return 0;
    const mem = p.ex[p.memoryExport.name];
    return mem ? mem.buffer.byteLength : 0;
  } catch {
    return 0;
  }
}
function createProcfs(host) {
  function liveProcs() {
    const out = [];
    for (const p of host.processes.values()) {
      if (p.state === "replaced" || p.reaped) continue;
      out.push(p);
    }
    out.sort((a, b) => a.pid - b.pid);
    return out;
  }
  function findProc(pid) {
    const p = host.processes.get(pid);
    if (!p || p.state === "replaced" || p.reaped) return null;
    return p;
  }
  function commOf(p) {
    const raw = (p.execPath || p.argv?.[0] || "?").split("/").filter(Boolean).pop() || "?";
    return raw.replace(/[()\s]/g, "_").slice(0, 15);
  }
  function stateOf(p) {
    if (p.state === "done" || p.exitCode !== null) return "Z";
    if (p.state === "blocked") return "S";
    return "R";
  }
  function stateText(p) {
    const ch = stateOf(p);
    return `${ch} (${ch === "R" ? "running" : ch === "S" ? "sleeping" : "zombie"})`;
  }
  function startTicks(p) {
    const ns = (p.startNs ?? host.bootNs) - host.bootNs;
    return Math.max(0, Number(ns / 10000000n));
  }
  function uptimeNs() {
    return process.hrtime.bigint() - host.bootNs;
  }
  function uptimeSec() {
    return Number(uptimeNs()) / 1e9;
  }
  function cpuSec() {
    return host.sched.cpuNs / 1e9;
  }
  function loadAverages() {
    const now = process.hrtime.bigint();
    const dt = Number(now - host.sched.loadAtNs) / 1e9;
    host.sched.loadAtNs = now;
    let nr = 0;
    for (const p of host.processes.values()) {
      if (p.state === "running" || p.state === "runnable") nr++;
    }
    const step = (old, halfLife) => {
      const decay = dt > 0 ? Math.exp(-dt / halfLife) : 1;
      return old * decay + nr * (1 - decay);
    };
    host.sched.load = [
      step(host.sched.load[0], 60),
      step(host.sched.load[1], 300),
      step(host.sched.load[2], 900)
    ];
    return host.sched.load;
  }
  function info() {
    const live = liveProcs();
    let used = 0;
    for (const p of live) used += procfsMemoryBytes(p);
    let reserved = 0;
    for (const p of live) reserved += procfsReservedBytes(p);
    const totalKb = Math.floor(reserved / 1024);
    const freeKb = Math.max(0, totalKb - Math.floor(used / 1024));
    return {
      uptimeSec: uptimeSec(),
      cpuSec: cpuSec(),
      loads: loadAverages(),
      totalBytes: totalKb * 1024,
      freeBytes: freeKb * 1024,
      usedBytes: used,
      procs: live.length,
      created: host.sched.created,
      syscalls: host.sched.syscalls,
      lastPid: host.nextPid - 1
    };
  }
  function netDevText() {
    return [
      "Inter-|   Receive                                                |  Transmit",
      " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed",
      "    lo:       0       0    0    0    0     0          0         0        0       0    0    0    0     0       0          0"
    ].join("\n") + "\n";
  }
  function meminfoText() {
    const i = info();
    const kb = (bytes) => Math.floor(bytes / 1024);
    return [
      `MemTotal:       ${kb(i.totalBytes)} kB`,
      `MemFree:        ${kb(i.freeBytes)} kB`,
      `MemAvailable:   ${kb(i.freeBytes)} kB`,
      "Buffers:        0 kB",
      "Cached:         0 kB",
      "SwapCached:     0 kB",
      "Active:         0 kB",
      "Inactive:       0 kB",
      "SwapTotal:      0 kB",
      "SwapFree:       0 kB",
      "Dirty:          0 kB",
      "Writeback:      0 kB",
      "Shmem:          0 kB",
      "SReclaimable:   0 kB"
    ].join("\n") + "\n";
  }
  function statText() {
    const i = info();
    const totalTicks = Math.max(0, Math.floor(i.uptimeSec * USER_HZ));
    const userTicks = Math.min(totalTicks, Math.floor(i.cpuSec * USER_HZ));
    const idleTicks = Math.max(0, totalTicks - userTicks);
    let running = 0;
    let blocked = 0;
    for (const p of host.processes.values()) {
      if (p.state === "running" || p.state === "runnable") running++;
      else if (p.state === "blocked") blocked++;
    }
    return [
      `cpu  ${userTicks} 0 0 ${idleTicks} 0 0 0 0`,
      `cpu0 ${userTicks} 0 0 ${idleTicks} 0 0 0 0`,
      `intr ${i.syscalls} 0 0 0 0 0 0 0 0 0`,
      `ctxt ${i.syscalls}`,
      `btime ${Math.floor(Date.now() / 1e3 - i.uptimeSec)}`,
      `processes ${i.created}`,
      `procs_running ${running}`,
      `procs_blocked ${blocked}`
    ].join("\n") + "\n";
  }
  function statusText(p) {
    const dead = p.state === "done";
    const sizeKb = dead ? 0 : Math.floor(procfsReservedBytes(p) / 1024);
    const rssKb = dead ? 0 : Math.floor(procfsMemoryBytes(p) / 1024);
    return [
      `Name:	${commOf(p)}`,
      "Umask:	0022",
      `State:	${stateText(p)}`,
      `Tgid:	${p.pid}`,
      "Ngid:	0",
      `Pid:	${p.pid}`,
      `PPid:	${p.parentPid || 0}`,
      "TracerPid:	0",
      "Uid:	0	0	0	0",
      "Gid:	0	0	0	0",
      `FDSize:	${p.vfs.fds.filter(Boolean).length}`,
      "Groups:	",
      `VmSize:	${sizeKb} kB`,
      `VmRSS:	${rssKb} kB`,
      "VmData:	0 kB",
      "VmStk:	0 kB",
      "VmExe:	0 kB",
      "VmLib:	0 kB",
      "Threads:	1",
      "SigQ:	0/1024",
      "SigPnd:	0000000000000000",
      "ShdPnd:	0000000000000000",
      "SigBlk:	0000000000000000",
      "SigIgn:	0000000000000000",
      "SigCgt:	0000000000000000",
      "CapInh:	0000000000000000",
      "CapPrm:	0000000000000000",
      "CapEff:	0000000000000000",
      "CapBnd:	0000000000000000",
      "Seccomp:	0",
      "Cpus_allowed:	1",
      "Cpus_allowed_list:	0",
      "voluntary_ctxt_switches:	0",
      "nonvoluntary_ctxt_switches:	0"
    ].join("\n") + "\n";
  }
  function statLine(p) {
    const dead = p.state === "done";
    const vsize = dead ? 0 : procfsReservedBytes(p);
    const mem = dead ? 0 : procfsMemoryBytes(p);
    const ticks = startTicks(p);
    const rssPages = Math.ceil(mem / 65536);
    return [
      `${p.pid} (${commOf(p)}) ${stateOf(p)} ${p.parentPid || 0}`,
      `${p.pid} ${p.pid} 0 -1 0`,
      "0 0 0 0 0 0 0 0",
      // minflt..cstime (fields 10-17)
      "20 0 1 0",
      // priority, nice, num_threads, itrealvalue
      ticks,
      vsize,
      rssPages,
      "18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0"
    ].join(" ") + "\n";
  }
  function cmdlineOf(p) {
    const argv = p.argv ?? [];
    if (!argv.length) return import_buffer.Buffer.alloc(0);
    return import_buffer.Buffer.from(argv.join("\0") + "\0");
  }
  function mapsText(p) {
    if (typeof p.guestMaps === "function") return p.guestMaps();
    const size = Math.max(0, procfsReservedBytes(p));
    return `00000000-${size.toString(16).padStart(8, "0")} rw-p 00000000 00:00 0 [wasm-memory]
`;
  }
  function dirNode(path3, entries, inoPath) {
    return {
      kind: "dir",
      ino: procIno(inoPath ?? path3),
      entries: entries.map((name) => ({
        name,
        d_type: name === "self" || name === "thread-self" ? 10 : 0,
        ino: procIno(path3 + "/" + name)
      }))
    };
  }
  function fileNode(path3, content) {
    return { kind: "file", ino: procIno(path3), content: import_buffer.Buffer.isBuffer(content) ? content : import_buffer.Buffer.from(content) };
  }
  function linkNode(path3, target) {
    return { kind: "link", ino: procIno(path3), target };
  }
  const ROOT_FILES = ["uptime", "meminfo", "loadavg", "version", "stat", "mounts"];
  const PID_FILES = ["stat", "status", "cmdline", "comm", "maps"];
  const PID_LINKS = ["exe", "cwd", "root"];
  function lookup(callerPid, guestPath, options = {}) {
    const follow = options.follow !== false;
    if (guestPath === "/proc") {
      const names = ["self", "thread-self", ...ROOT_FILES, "net"];
      for (const p2 of liveProcs()) names.push(String(p2.pid));
      const node = dirNode("/proc", names);
      node.entries = node.entries.map((e) => ({
        ...e,
        d_type: e.name === "self" || e.name === "thread-self" ? 10 : ROOT_FILES.includes(e.name) ? 8 : 4
      }));
      return node;
    }
    if (!guestPath.startsWith("/proc/")) return null;
    const segs = guestPath.slice("/proc/".length).split("/").filter(Boolean);
    if (!segs.length) return null;
    if (segs.length === 1 && ROOT_FILES.includes(segs[0])) {
      const path4 = "/proc/" + segs[0];
      switch (segs[0]) {
        case "uptime": {
          const i = info();
          const idle = Math.max(0, i.uptimeSec - i.cpuSec);
          return fileNode(path4, `${i.uptimeSec.toFixed(2)} ${idle.toFixed(2)}
`);
        }
        case "meminfo":
          return fileNode(path4, meminfoText());
        case "loadavg": {
          const i = info();
          let running = 0;
          for (const p2 of host.processes.values()) {
            if (p2.state === "running" || p2.state === "runnable") running++;
          }
          return fileNode(
            path4,
            `${i.loads.map((n) => n.toFixed(2)).join(" ")} ${running}/${i.procs} ${i.lastPid}
`
          );
        }
        case "version":
          return fileNode(
            path4,
            "Linux version 6.0.0-wasm32 (wasm-linux@wasm32) (clang) #1 SMP wasm32\n"
          );
        case "stat":
          return fileNode(path4, statText());
        case "mounts":
          return fileNode(path4, "rootfs / rootfs rw,relatime 0 0\n");
        default:
          return null;
      }
    }
    if (segs[0] === "net") {
      if (segs.length === 1) {
        return {
          kind: "dir",
          ino: procIno("/proc/net"),
          entries: [{ name: "dev", d_type: 8, ino: procIno("/proc/net/dev") }]
        };
      }
      if (segs.length === 2 && segs[1] === "dev") {
        return fileNode("/proc/net/dev", netDevText());
      }
      return null;
    }
    if (segs[0] === "self" || segs[0] === "thread-self") {
      if (!callerPid) return null;
      if (segs.length === 1) {
        if (!follow) return linkNode("/proc/" + segs[0], String(callerPid));
        segs[0] = String(callerPid);
      } else {
        segs[0] = String(callerPid);
      }
    }
    if (!/^\d+$/.test(segs[0])) return null;
    const pid = Number(segs[0]);
    const p = findProc(pid);
    if (!p) return null;
    if (segs.length === 1) {
      return dirNode(`/proc/${pid}`, [...PID_LINKS, ...PID_FILES].sort());
    }
    if (segs.length !== 2) return null;
    const name = segs[1];
    const path3 = `/proc/${pid}/${name}`;
    switch (name) {
      case "stat":
        return fileNode(path3, statLine(p));
      case "status":
        return fileNode(path3, statusText(p));
      case "cmdline":
        return fileNode(path3, cmdlineOf(p));
      case "comm":
        return fileNode(path3, commOf(p) + "\n");
      case "maps":
        return fileNode(path3, mapsText(p));
      case "exe": {
        const target = p.execPath || p.argv?.[0] || "/bin/busybox";
        return follow ? { kind: "redirect", path: target } : linkNode(path3, target);
      }
      case "cwd": {
        const target = p.vfs.getcwd();
        return follow ? { kind: "redirect", path: target } : linkNode(path3, target);
      }
      case "root":
        return follow ? { kind: "redirect", path: "/" } : linkNode(path3, "/");
      default:
        return null;
    }
  }
  return { lookup, info };
}
function installCwdRelativeResolve(vfs) {
  const baseResolve = vfs.resolve.bind(vfs);
  vfs.resolve = (dirfd, raw, options) => {
    if (typeof raw === "string" && !raw.startsWith("/") && (dirfd === AT_FDCWD || dirfd === void 0 || dirfd === null)) {
      const cwd = vfs.getcwd();
      raw = cwd === "/" ? "/" + raw : cwd + "/" + raw;
    }
    return baseResolve(dirfd, raw, options);
  };
}
function runWasm(wasmPath, options = {}) {
  const argv = options.argv ?? [import_node_path2.default.basename(wasmPath)];
  const guestEnv = options.env ?? {};
  const verbose = options.verbose ?? true;
  const hostExec = options.hostExec ?? null;
  const instrumentBytes = typeof options.instrument === "function" ? options.instrument : null;
  const budgetSink = options.budgetSink && typeof options.budgetSink === "object" ? options.budgetSink : null;
  const hostSink = options.hostSink && typeof options.hostSink === "object" ? options.hostSink : null;
  const moduleCache = /* @__PURE__ */ new Map();
  function recordBudget(kind, detail) {
    if (!budgetSink) return;
    budgetSink.exec = budgetSink.exec || {
      path: "absent",
      modules: [],
      failures: [],
      loops: 0,
      elapsedMs: 0
    };
    const exec = budgetSink.exec;
    if (kind === "instrumented") {
      exec.path = "instrumented";
      exec.loops += detail.loops | 0;
      exec.elapsedMs += detail.elapsedMs | 0;
      exec.modules.push({
        path: detail.path,
        loops: detail.loops | 0,
        bytesIn: detail.bytesIn,
        bytes: detail.bytesOut,
        elapsedMs: detail.elapsedMs | 0
      });
    } else if (kind === "fallback") {
      exec.path = exec.path === "instrumented" ? "fallback" : "fallback";
      exec.failures.push(detail);
    }
  }
  function loadModule(hostPath, fallbackRead) {
    let stat = null;
    try {
      stat = fs_shim_default.statSync(hostPath);
    } catch {
      stat = null;
    }
    if (stat && !stat.isFile()) stat = null;
    const cached = stat ? moduleCache.get(hostPath) : null;
    if (cached && stat && cached.size === stat.size && cached.mtimeMs === stat.mtimeMs) {
      return cached;
    }
    const original = fallbackRead();
    if (!instrumentBytes) return { bytes: original, module: null, kind: "absent" };
    const startedAt2 = Date.now();
    let entry;
    try {
      const result = instrumentBytes(original, hostPath);
      const compiled = new WebAssembly.Module(result.bytes);
      entry = {
        size: stat ? stat.size : original.length,
        mtimeMs: stat ? stat.mtimeMs : 0,
        bytes: result.bytes,
        module: compiled,
        kind: "instrumented"
      };
      recordBudget("instrumented", {
        path: hostPath,
        loops: result.alreadyInstrumented ? 0 : result.loops,
        bytesIn: result.bytesIn,
        bytesOut: result.bytesOut,
        elapsedMs: Date.now() - startedAt2
      });
    } catch (error) {
      entry = {
        size: stat ? stat.size : original.length,
        mtimeMs: stat ? stat.mtimeMs : 0,
        bytes: original,
        module: null,
        kind: "fallback"
      };
      recordBudget("fallback", {
        path: hostPath,
        reason: String(error && (error.reason || error.message) || error),
        offset: Number.isInteger(error && error.offset) ? error.offset : null
      });
    }
    if (stat) moduleCache.set(hostPath, entry);
    return entry;
  }
  const loaded = loadModule(wasmPath, () => fs_shim_default.readFileSync(wasmPath));
  const bytes = loaded.bytes;
  const module = loaded.module ?? new WebAssembly.Module(bytes);
  const imports = WebAssembly.Module.imports(module);
  const exports = WebAssembly.Module.exports(module);
  const vfs = new Vfs({
    root: options.root ?? process.env.WASM_LINUX_ROOT ?? process.cwd(),
    cwd: options.cwd ?? process.env.WASM_LINUX_CWD ?? "/"
  });
  if (verbose) {
    console.error(
      "[linux-host] imports: " + (imports.map((i) => `${i.module}.${i.name}:${i.kind}`).join(", ") || "(none)")
    );
    console.error(
      "[linux-host] exports: " + (exports.map((e) => `${e.name}:${e.kind}`).join(", ") || "(none)")
    );
    console.error(`[linux-host] root: ${vfs.root} (guest /)`);
  }
  const memoryExport = exports.find((e) => e.kind === "memory");
  if (!memoryExport) {
    throw new Error("module exports no memory; the wasm32-linux host needs it");
  }
  const startExport = exports.find((e) => e.kind === "function" && e.name === "_start");
  if (!startExport) {
    throw new Error("module does not export '_start'");
  }
  const ASYNCIFY_SCRATCH = 32 * 1024 * 1024;
  const ASYNC_METHODS = [
    "asyncify_start_unwind",
    "asyncify_stop_unwind",
    "asyncify_start_rewind",
    "asyncify_stop_rewind",
    "asyncify_get_state"
  ];
  const bootNs = process.hrtime.bigint();
  const host = {
    processes: /* @__PURE__ */ new Map(),
    nextPid: 2,
    // Absolute wall-clock deadline for the whole run (0 = none).  Enforced
    // by env.__budget, i.e. only for instrumented modules.
    deadlineMs: options.deadlineMs ?? (options.timeoutMs ? Date.now() + options.timeoutMs : 0),
    // Forked/exec'd children are *runnable*, not running: the guest is
    // single-threaded, so a blocking pipe read or wait4 on this host
    // cooperatively advances them instead of pretending they finished.
    runnable: [],
    bootNs,
    // Live scheduler accounting backing /proc/stat, /proc/uptime and
    // sysinfo(2).  cpuNs is wall time actually spent inside guest code.
    sched: { created: 0, syscalls: 0, cpuNs: 0, load: [0, 0, 0], loadAtNs: bootNs }
  };
  const procfs = createProcfs(host);
  vfs.procfs = procfs;
  if (hostSink) {
    hostSink.host = host;
    hostSink.probeWait4 = (waiter, pid) => sysWaitStatus(waiter, pid, 0, 0);
    hostSink.tables = {
      processes: () => host.processes.size,
      inetSockets: () => inetSockets.size,
      runnable: () => host.runnable.length
    };
  }
  const net = options.net ?? null;
  function netErrorValue(err) {
    if (err && Number.isInteger(err.syserrno)) return err.syserrno;
    if (err && Number.isInteger(err.errno)) {
      return err.errno < 0 ? err.errno : -err.errno;
    }
    const code = err && err.code;
    if (typeof code === "string") {
      if (Object.prototype.hasOwnProperty.call(EI, code)) return -EI[code];
      if (Object.prototype.hasOwnProperty.call(errno, code)) return -errno[code];
    }
    return -errno.EIO;
  }
  function netCall(method, args) {
    if (!net) return -errno.ENOSYS;
    if (typeof net[method] !== "function") return -EI.EOPNOTSUPP;
    try {
      const value = net[method](...args);
      return typeof value === "number" ? value : value == null ? 0 : value;
    } catch (err) {
      if (DEBUG) {
        console.error(`[linux-host] net.${method} failed: ${err?.message ?? err}`);
      }
      return netErrorValue(err);
    }
  }
  function releaseNetFd(desc) {
    desc.refs = (desc.refs ?? 1) - 1;
    if (desc.refs > 0) return;
    if (net) netCall("close", [desc.netFd]);
  }
  function ipv4Text(addr) {
    const value = addr >>> 0;
    return [24, 16, 8, 0].map((shift) => value >>> shift & 255).join(".");
  }
  function ipv4Value(text) {
    const parts = String(text ?? "").trim().split(".");
    if (parts.length !== 4) return IN_ADDR_ANY;
    let value = 0;
    for (const part of parts) {
      const octet = Number(part);
      if (!Number.isInteger(octet) || octet < 0 || octet > 255) return IN_ADDR_ANY;
      value = (value << 8 | octet) >>> 0;
    }
    return value;
  }
  const klog = { text: "" };
  function klogBytes() {
    return import_buffer.Buffer.byteLength(klog.text, "utf8");
  }
  function klogAppend(message) {
    const elapsed = process.hrtime.bigint() - host.bootNs;
    const seconds = Number(elapsed / 1000000000n);
    const usec = Number(elapsed % 1000000000n / 1000n);
    const stamp = "<6>[" + String(seconds).padStart(5, " ") + "." + String(usec).padStart(6, "0") + "] ";
    klog.text += stamp + String(message).replace(/\s+$/, "") + "\n";
    let total = klogBytes();
    while (total > KLOG_MAX_BYTES) {
      const cut = klog.text.indexOf("\n");
      if (cut < 0) {
        klog.text = "";
        break;
      }
      klog.text = klog.text.slice(cut + 1);
      total = klogBytes();
    }
  }
  klogAppend(`Linux version ${KERNEL_VERSION} (wasm32-linux) #1 SMP`);
  klogAppend(`Host runtime: Node ${process.version} ${process.platform}/${process.arch}`);
  klogAppend(`Loaded ${bytes.length}-byte wasm image for ${import_node_path2.default.basename(wasmPath)}`);
  klogAppend("Memory: wasm32 guest linear memory, one private address space per process (see /proc/meminfo)");
  klogAppend("wasm32-linux: linux.syscall bridge + Asyncify fork/exec");
  klogAppend(`Run ${argv[0] ?? import_node_path2.default.basename(wasmPath)} as init`);
  const PIPE_MAX = 64 * 1024 * 1024;
  function pipeEndCount(pipe, endpoint) {
    let n = 0;
    for (const p of host.processes.values()) {
      if (p.state === "done" || p.state === "replaced") continue;
      for (const desc of p.vfs.fds) {
        if (!desc) continue;
        if (desc.kind === "pipe" && desc.pipe === pipe && desc.endpoint === endpoint) n++;
        else if (desc.kind === "socket" && (endpoint === "read" ? desc.rpipe === pipe : desc.wpipe === pipe)) n++;
        else if (desc.kind === "pty" && (endpoint === "read" ? desc.rpipe === pipe : desc.wpipe === pipe)) n++;
      }
    }
    return n;
  }
  function closeCloexecFds(table) {
    const socks = /* @__PURE__ */ new Set();
    for (let fd = 0; fd < table.fds.length; fd++) {
      const desc = table.fds[fd];
      if (!desc || !desc.cloexec) continue;
      table.fds[fd] = null;
      if (desc.kind === "inet") socks.add(desc.sock);
      if (desc.kind === "ninet") releaseNetFd(desc);
      else table._release(desc);
    }
    for (const sk of socks) retireInetSocket(sk);
  }
  function clearProcessFds(table) {
    const pipes = /* @__PURE__ */ new Set();
    const socks = /* @__PURE__ */ new Set();
    for (let fd = 0; fd < table.fds.length; fd++) {
      const desc = table.fds[fd];
      table.fds[fd] = null;
      if (desc) {
        if (desc.kind === "pipe") pipes.add(desc.pipe);
        else if (desc.kind === "socket") pipes.add(desc.wpipe);
        else if (desc.kind === "inet") socks.add(desc.sock);
        else if (desc.kind === "pty") {
          pipes.add(desc.rpipe);
          pipes.add(desc.wpipe);
        }
        if (desc.kind === "ninet") releaseNetFd(desc);
        else table._release(desc);
      }
    }
    for (const pipe of pipes) wakePipeReaders(pipe);
    for (const sk of socks) retireInetSocket(sk);
  }
  function queueProcess(proc) {
    proc.state = "runnable";
    host.runnable.push(proc);
  }
  function wakeWaiters(child) {
    for (const proc of child.waiters) {
      proc.snapshot = proc.waitSnapshot;
      proc.waitSnapshot = null;
      queueProcess(proc);
    }
    child.waiters.clear();
  }
  function wakePipeReaders(pipe) {
    for (const proc of pipe.blocked) {
      proc.snapshot = proc.pipeBlockSnapshot;
      proc.pipeBlockSnapshot = null;
      queueProcess(proc);
    }
    pipe.blocked.clear();
  }
  const sigSuspendWaiters = /* @__PURE__ */ new Set();
  function wakeSignalWaiters() {
    for (const proc of [...sigSuspendWaiters]) {
      if (!proc.sigSuspendSnapshot) continue;
      sigSuspendWaiters.delete(proc);
      proc.snapshot = proc.sigSuspendSnapshot;
      proc.sigSuspendSnapshot = null;
      queueProcess(proc);
    }
  }
  function notifyParentExited(child) {
    const parent = host.processes.get(child.parentPid);
    if (!parent || parent === child) return;
    if (parent.state === "done" || parent.state === "replaced") return;
    parent.pendingSignals.add(SIGCHLD);
    wakeSignalWaiters();
  }
  const inetSockets = /* @__PURE__ */ new Set();
  let udpNextPort = UDP_FIRST_EPHEMERAL;
  function inetFdCount(sk) {
    let n = 0;
    for (const p of host.processes.values()) {
      if (p.state === "done" || p.state === "replaced") continue;
      for (const desc of p.vfs.fds) {
        if (desc && desc.kind === "inet" && desc.sock === sk) n++;
      }
    }
    return n;
  }
  function isLoopbackAddr(addr) {
    return addr === IN_ADDR_ANY || addr >>> 24 === 127;
  }
  function inetLocalAddr(sk) {
    return sk.addr === IN_ADDR_ANY ? IN_ADDR_LOOPBACK : sk.addr;
  }
  function portInUse(port, addr) {
    if (!port) return false;
    for (const sk of inetSockets) {
      if (sk.port !== port || inetFdCount(sk) === 0) continue;
      if (addr === IN_ADDR_ANY || sk.addr === IN_ADDR_ANY || addr === sk.addr) return true;
    }
    return false;
  }
  function inetReceiver(port, addr) {
    let wildcard = null;
    for (const sk of inetSockets) {
      if (sk.port !== port || sk.shutRD || inetFdCount(sk) === 0) continue;
      if (sk.addr === addr) return sk;
      if (sk.addr === IN_ADDR_ANY) wildcard = sk;
    }
    return wildcard;
  }
  function retireInetSocket(sk) {
    if (inetFdCount(sk) !== 0) return;
    inetSockets.delete(sk);
    wakeInetReaders(sk);
  }
  function wakeInetReaders(sk) {
    for (const proc of sk.blocked) {
      proc.snapshot = proc.inetBlockSnapshot;
      proc.inetBlockSnapshot = null;
      queueProcess(proc);
    }
    sk.blocked.clear();
  }
  function inetAutoBind(sk) {
    for (let i = 0; i <= 65535 - UDP_FIRST_EPHEMERAL; i++) {
      const port = UDP_FIRST_EPHEMERAL + (udpNextPort - UDP_FIRST_EPHEMERAL + i) % (65536 - UDP_FIRST_EPHEMERAL);
      if (!portInUse(port, sk.addr)) {
        sk.port = port;
        udpNextPort = port === 65535 ? UDP_FIRST_EPHEMERAL : port + 1;
        return 0;
      }
    }
    return -EI.ENOBUFS;
  }
  function pump(until) {
    let steps = 0;
    while ((!until || !until()) && steps++ < 1e5) {
      const proc = host.runnable.shift();
      if (!proc) break;
      if (proc.state !== "runnable") continue;
      runProcess(proc);
    }
  }
  function cloneVfs(src) {
    const copy = new Vfs({
      root: src.root,
      cwd: src.getcwd(),
      procfs: src.procfs ?? null,
      procPid: src.procPid ?? null
    });
    copy.fds = src.fds.map((desc) => {
      if (!desc) return null;
      if (desc.kind === "std") return desc;
      desc.refs = (desc.refs ?? 1) + 1;
      return desc;
    });
    return copy;
  }
  function snapshotProcess(proc) {
    const mem = proc.ex[proc.memoryExport.name];
    return {
      bytes: import_buffer.Buffer.from(new Uint8Array(mem.buffer)),
      globals: WebAssembly.Module.exports(proc.module).filter((e) => e.kind === "global").map((e) => [e.name, proc.ex[e.name].value])
    };
  }
  function restoreSnapshot(proc, snap) {
    const mem = proc.ex[proc.memoryExport.name];
    const need = Math.ceil(snap.bytes.length / PAGE_SIZE);
    const have = mem.buffer.byteLength / PAGE_SIZE;
    if (need > have) mem.grow(need - have);
    new Uint8Array(mem.buffer, 0, snap.bytes.length).set(snap.bytes);
    for (const [name, value] of snap.globals) {
      try {
        const global2 = proc.ex[name];
        if (global2 instanceof WebAssembly.Global) global2.value = value;
      } catch {
      }
    }
  }
  function initAsyncifyArea(proc) {
    if (!proc.asyncify || !proc.asyncBuf) return;
    const dv = new DataView(proc.ex[proc.memoryExport.name].buffer);
    dv.setInt32(proc.asyncBuf, proc.asyncBuf + 8, true);
    dv.setInt32(proc.asyncBuf + 4, proc.asyncBuf + ASYNCIFY_SCRATCH, true);
  }
  function createProcess(spec) {
    const proc = makeProcess({ ...spec, pid: spec.pid ?? host.nextPid++ });
    host.processes.set(proc.pid, proc);
    host.sched.created++;
    if (proc.vfs.procfs) proc.vfs.procPid = proc.pid;
    return proc;
  }
  function retireProcessRuntime(child) {
    child.instance = null;
    child.ex = null;
    child.start = null;
    child.guestMaps = null;
    child.memoryExport = null;
    child.snapshot = null;
    child.waitSnapshot = null;
    child.pipeBlockSnapshot = null;
    child.inetBlockSnapshot = null;
    child.sigSuspend = null;
    child.sigSuspendSnapshot = null;
    child.imageBytes = 0;
    child.stackBytes = 0;
    child.brkBytes = 0;
    child.mmapBytes = 0;
    child.reservedBaseBytes = 0;
    child.blockedOn = null;
  }
  function pruneReapedProcess(child) {
    for (const p of host.processes.values()) {
      let index = p.children.indexOf(child);
      while (index >= 0) {
        p.children.splice(index, 1);
        index = p.children.indexOf(child);
      }
    }
    const queued = host.runnable.indexOf(child);
    if (queued >= 0) host.runnable.splice(queued, 1);
    if (host.processes.get(child.pid) === child) host.processes.delete(child.pid);
  }
  function sysWaitStatus(proc, pid, statusPtr, options2) {
    pid = asI32(pid);
    options2 = asI32(options2);
    let child = null;
    for (const candidate of proc.children) {
      if (candidate.reaped) continue;
      if (pid <= 0 || candidate.pid === pid) {
        child = candidate;
        break;
      }
    }
    if (!child) {
      return -errno.ECHILD;
    }
    if (child.exitCode === null) {
      if (child.state === "runnable") {
        pump(() => child.state === "done" || child.exitCode !== null);
      }
      while (child.replacedBy) child = child.replacedBy;
      if (child.exitCode === null) {
        if (options2 & 1) return 0;
        if (proc.asyncify && !proc.waitingFor) {
          proc.ex.asyncify_start_unwind(proc.asyncBuf);
          proc.waitingFor = child;
          return -errno.EAGAIN;
        }
        return -errno.ECHILD;
      }
    }
    child.reaped = true;
    retireProcessRuntime(child);
    pruneReapedProcess(child);
    if (hostSink && typeof hostSink.onReap === "function") {
      try {
        hostSink.onReap(child, proc);
      } catch {
      }
    }
    if (statusPtr) {
      const mem = proc.ex[proc.memoryExport.name].buffer;
      if (asU32(statusPtr) + 4 > mem.byteLength) return -errno.EFAULT;
      const dv = new DataView(mem);
      const status = child.termSignal ? child.termSignal & 127 : (child.exitCode & 255) << 8;
      dv.setInt32(asU32(statusPtr), status, true);
    }
    return child.pid;
  }
  function viewOf(proc) {
    return new DataView(proc.ex[proc.memoryExport.name].buffer);
  }
  function execResolvePath(proc, req, env) {
    const raw = req.path;
    if (raw.includes("/")) return raw;
    const search = env.PATH ?? proc.env?.PATH ?? process.env.PATH ?? "";
    for (const dir of search.split(":")) {
      const candidate = dir ? `${dir}/${raw}` : raw;
      try {
        const target = proc.vfs.resolve(-100, candidate);
        if (fs_shim_default.existsSync(target.hostPath)) return candidate;
      } catch {
      }
    }
    return raw;
  }
  function runExec(proc, req) {
    const env = {};
    for (const entry of req.envp ?? []) {
      const eq = entry.indexOf("=");
      if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
    }
    let bytes2;
    let module2;
    let guestPath = req.path;
    let execPath = req.path;
    for (const candidate of [req.path, execResolvePath(proc, req, env)]) {
      try {
        const target = proc.vfs.resolve(-100, candidate);
        const prepared = loadModule(
          target.hostPath,
          () => fs_shim_default.readFileSync(target.hostPath)
        );
        bytes2 = prepared.bytes;
        module2 = prepared.module ?? new WebAssembly.Module(bytes2);
        guestPath = candidate;
        execPath = target.guestPath ?? candidate;
        break;
      } catch {
      }
    }
    if (!module2) throw new VfsError(errno.ENOENT, `execve: ${req.path}`);
    const vfs2 = cloneVfs(proc.vfs);
    closeCloexecFds(vfs2);
    const next = createProcess({
      pid: proc.pid,
      parentPid: proc.parentPid,
      bytes: bytes2,
      module: module2,
      vfs: vfs2,
      argv: req.argv?.length ? req.argv : [guestPath],
      env,
      startMode: "normal",
      startNs: proc.startNs,
      execPath
    });
    next.signalMask = proc.signalMask;
    next.children = proc.children;
    for (const child of next.children) child.parentPid = next.pid;
    host.processes.set(proc.pid, next);
    for (const p of host.processes.values()) {
      const index = p.children.indexOf(proc);
      if (index >= 0) p.children[index] = next;
    }
    proc.state = "replaced";
    proc.replacedBy = next;
    queueProcess(next);
    return void 0;
  }
  function runProcess(proc) {
    if (proc.state === "done" || proc.state === "replaced") return proc.exitCode;
    if (proc.state === "running") return void 0;
    if (proc.state === "blocked") return void 0;
    proc.state = "running";
    if (proc.snapshot) {
      restoreSnapshot(proc, proc.snapshot);
      proc.snapshot = null;
    }
    let mode = proc.startMode;
    for (; ; ) {
      if (mode === "unwind") proc.ex.asyncify_start_unwind(proc.asyncBuf);
      else if (mode === "rewind") proc.ex.asyncify_start_rewind(proc.asyncBuf);
      let code = 0;
      let signal = 0;
      let replaced = false;
      proc.budget.edges = 0;
      const cpuStart = process.hrtime.bigint();
      try {
        proc.start();
        code = proc.exitCode ?? 0;
      } catch (err) {
        if (err instanceof GuestExit) code = err.code;
        else if (err instanceof SignalTermination) signal = err.signal;
        else if (err instanceof BudgetExceeded) {
          signal = 9;
          proc.killedByBudget = err.reason;
        } else if (err instanceof ExecRequest) {
          runExec(proc, err.req);
          replaced = true;
        } else if (proc.pid !== 1) {
          code = 0;
        } else throw err;
      } finally {
        host.sched.cpuNs += Number(process.hrtime.bigint() - cpuStart);
      }
      if (replaced) return void 0;
      if (proc.blockedPipe) {
        proc.pipeBlockSnapshot = snapshotProcess(proc);
        proc.ex.asyncify_stop_unwind();
        proc.blockedPipe.blocked.add(proc);
        proc.blockedOn = proc.blockedPipe;
        proc.blockedPipe = null;
        proc.state = "blocked";
        proc.startMode = "rewind";
        return void 0;
      }
      if (proc.blockedInet) {
        proc.inetBlockSnapshot = snapshotProcess(proc);
        proc.ex.asyncify_stop_unwind();
        proc.blockedInet.blocked.add(proc);
        proc.blockedOn = proc.blockedInet;
        proc.blockedInet = null;
        proc.state = "blocked";
        proc.startMode = "rewind";
        return void 0;
      }
      if (proc.waitingFor) {
        proc.waitSnapshot = snapshotProcess(proc);
        proc.ex.asyncify_stop_unwind();
        proc.waitingFor.waiters.add(proc);
        proc.blockedOn = proc.waitingFor;
        proc.waitingFor = null;
        proc.state = "blocked";
        proc.startMode = "rewind";
        return void 0;
      }
      if (proc.sigSuspend) {
        proc.sigSuspendSnapshot = snapshotProcess(proc);
        proc.ex.asyncify_stop_unwind();
        sigSuspendWaiters.add(proc);
        proc.state = "blocked";
        proc.startMode = "rewind";
        return void 0;
      }
      if (proc.forkRequests.length) {
        proc.forkRequests.shift();
        const snap = snapshotProcess(proc);
        proc.ex.asyncify_stop_unwind();
        const child = createProcess({
          bytes: proc.bytes,
          module: proc.module,
          vfs: cloneVfs(proc.vfs),
          argv: proc.argv,
          env: proc.env,
          parentPid: proc.pid,
          // fork(2) copies the address space: the child inherits the
          // heap/mmap pages the parent had already taken.
          brkBytes: proc.brkBytes,
          mmapBytes: proc.mmapBytes,
          snapshot: snap,
          startMode: "rewind",
          forkReturn: 0,
          // fork(2) keeps the executable identity: ash re-execs
          // bb_busybox_exec_path (/proc/self/exe) in its children.
          execPath: proc.execPath
        });
        child.signalTable = new Map(
          [...proc.signalTable].map(([sig, act]) => [sig, { ...act }])
        );
        child.signalMask = proc.signalMask;
        proc.children.push(child);
        proc.forkReturn = child.pid;
        queueProcess(child);
        mode = "rewind";
        continue;
      }
      if (proc.asyncify && proc.ex.asyncify_get_state() !== 0) {
        if (mode === "unwind") proc.ex.asyncify_stop_unwind();
        else proc.ex.asyncify_stop_rewind();
      }
      proc.exitCode = code;
      proc.termSignal = signal;
      proc.state = "done";
      wakeWaiters(proc);
      notifyParentExited(proc);
      clearProcessFds(proc.vfs);
      return signal ? 128 + signal : code;
    }
  }
  function makeProcess(spec) {
    const module2 = spec.module;
    const bytes2 = spec.bytes;
    const imports2 = WebAssembly.Module.imports(module2);
    const exports2 = WebAssembly.Module.exports(module2);
    const vfs2 = spec.vfs;
    installCwdRelativeResolve(vfs2);
    const argv2 = spec.argv;
    const guestEnv2 = spec.env;
    const memoryExport2 = exports2.find((e) => e.kind === "memory");
    if (!memoryExport2) throw new Error("module exports no memory; the wasm32-linux host needs it");
    const startExport2 = exports2.find((e) => e.kind === "function" && e.name === "_start");
    if (!startExport2) throw new Error("module does not export '_start'");
    const exportNames = new Set(exports2.map((e) => e.name));
    const asyncify = ASYNC_METHODS.every((name) => exportNames.has(name));
    const tableExport = exports2.find((e) => e.kind === "table" && e.name === "__indirect_function_table");
    const proc = {
      pid: spec.pid,
      parentPid: spec.parentPid ?? 0,
      startNs: spec.startNs ?? process.hrtime.bigint(),
      execPath: spec.execPath ?? "/" + (String(argv2?.[0] ?? "wasm").split("/").filter(Boolean).pop() || "wasm"),
      module: module2,
      bytes: bytes2,
      vfs: vfs2,
      argv: argv2,
      env: guestEnv2,
      memoryExport: memoryExport2,
      asyncify,
      // Handlers are per process (NOT global): fork copies this table,
      // execve starts with an empty one.  Values are {index, flags, mask}.
      signalTable: /* @__PURE__ */ new Map(),
      signalMask: 0n,
      // live 64-bit kernel sigmask; bit (sig-1)
      pendingSignals: /* @__PURE__ */ new Set(),
      // blocked signals waiting for an unmask
      signalTableExport: tableExport ?? null,
      signalFrame: null,
      // lazily allocated guest signal frame
      // ITIMER_REAL only (see sysSetitimer).  A fresh image starts with
      // no timer: fork(2) does not inherit interval timers and execve(2)
      // disarms them (POSIX), and every one of those paths builds its
      // process here, so no fork/exec site has to clear this.
      itimerReal: null,
      // A guest handler that used longjmp() traps (see deliverSignal):
      // the interrupted TTY read is resumed with one synthetic newline so
      // the guest's command loop starts a fresh line and re-prompts.
      signalResumeRead: false,
      asyncBuf: 0,
      // Run normally up to the async fork import.  Starting an Asyncify
      // unwind before _start would unwind at _start's entry (its wrapper is
      // instrumented), so libc startup/syscalls would never have run when
      // the snapshot is taken.  forkImport() starts the unwind itself.
      startMode: spec.startMode ?? "normal",
      forkReturn: spec.forkReturn ?? 0,
      snapshot: spec.snapshot ?? null,
      forkRequests: [],
      children: [],
      waiters: /* @__PURE__ */ new Set(),
      // rt_sigsuspend(2) bookkeeping (see sysRtSigsuspend): non-null
      // while the guest is unwound inside a signal wait, with the mask
      // to restore when the wait ends.  The snapshot is the exact
      // Asyncify spill state at that point, like pipeBlockSnapshot.
      sigSuspend: null,
      sigSuspendSnapshot: null,
      exitCode: null,
      reaped: false,
      // H1 budget state.  Per process: `edges` counts back edges since
      // the last poll, `spentEdges` is the honest monotonic total the
      // page shows, and `killed` keeps a decision from being undone by
      // the next syscall reset.
      budget: { edges: 0, spentEdges: 0, polls: 0, killed: false, reason: null },
      killedByBudget: null,
      instance: null,
      ex: null,
      /*
       * What this process has taken out of its linear memory, for
       * /proc/<pid>/{status,stat} and /proc/meminfo.  Plain numbers, not
       * accessors: a closure here would keep this process's instance and
       * linear memory reachable from its zombie record (the reason
       * installCwdRelativeResolve lives at module scope).  See
       * procfsMemoryBytes for the definition; retireProcessRuntime nulls
       * them together with the runtime.
       */
      imageBytes: spec.imageBytes ?? (spec.bytes?.length ?? 0),
      stackBytes: 0,
      // set from the instance's initial __stack_pointer
      brkBytes: spec.brkBytes ?? 0,
      // fork inherits the parent's high-water
      mmapBytes: spec.mmapBytes ?? 0,
      // Byte length right after this instance's boot reservation was
      // made; anything above it was grown on the guest's behalf.
      reservedBaseBytes: 0,
      // Container this process is parked on (pipe, loopback socket or
      // the child it waits for).  Only signal delivery uses it: unpark()
      // must take the process out of the right blocked set.
      blockedOn: null
    };
    let instance = null;
    let threadArea = 0;
    let fallbackThreadArea = 0;
    let heapBase = 0;
    let brkPointer = 0;
    let brkCeiling = 0;
    let brkLimit = 0;
    let mmapArena = 0;
    let mmapNext = 0;
    const mappings = /* @__PURE__ */ new Map();
    let freeRanges = [];
    const flockOwners = /* @__PURE__ */ new Map();
    function memory() {
      const mem = instance?.exports?.[memoryExport2.name];
      if (!(mem instanceof WebAssembly.Memory)) {
        throw new Error(`export '${memoryExport2.name}' is not a WebAssembly.Memory`);
      }
      return mem;
    }
    function view() {
      return new DataView(memory().buffer);
    }
    function byteLength() {
      return memory().buffer.byteLength;
    }
    function checkRange(ptr, len) {
      ptr = asU32(ptr);
      len = asI32(len);
      if (len < 0 || ptr + len > byteLength()) throw new VfsError(errno.EFAULT);
    }
    function getBytes(ptr, len) {
      checkRange(ptr, len);
      if (len === 0) return import_buffer.Buffer.alloc(0);
      return import_buffer.Buffer.from(new Uint8Array(memory().buffer, asU32(ptr), len));
    }
    function putBytes(ptr, buf) {
      if (buf.length === 0) return;
      checkRange(ptr, buf.length);
      new Uint8Array(memory().buffer, asU32(ptr), buf.length).set(buf);
    }
    function getU16(ptr) {
      checkRange(ptr, 2);
      return view().getUint16(asU32(ptr), true);
    }
    function getI32(ptr) {
      checkRange(ptr, 4);
      return view().getInt32(asU32(ptr), true);
    }
    function getU32(ptr) {
      checkRange(ptr, 4);
      return view().getUint32(asU32(ptr), true);
    }
    function isPipeFd(fd) {
      try {
        const kind = vfs2._get(fd).kind;
        return kind === "pipe" || kind === "socket" || kind === "pty" || kind === "inet" || kind === "ninet";
      } catch {
        return false;
      }
    }
    let pipeSeq = 0;
    function newQueue(nonblock) {
      return { id: ++pipeSeq, data: import_buffer.Buffer.alloc(0), blocked: /* @__PURE__ */ new Set(), nonblock: !!nonblock };
    }
    function makePipe(flags) {
      const pipe = newQueue(false);
      const cloexec = !!(asI32(flags) & openFlags.CLOEXEC);
      const readFd = vfs2._alloc({ kind: "pipe", endpoint: "read", pipe, refs: 1, cloexec });
      const writeFd = vfs2._alloc({ kind: "pipe", endpoint: "write", pipe, refs: 1, cloexec });
      return [readFd, writeFd];
    }
    function socketQueue(desc, endpoint) {
      return endpoint === "read" ? desc.rpipe : desc.wpipe;
    }
    function queueFor(fd, endpoint) {
      const desc = vfs2._get(fd);
      if (desc.kind === "socket" || desc.kind === "pty") return socketQueue(desc, endpoint);
      if (desc.kind === "pipe" && desc.endpoint === endpoint) return desc.pipe;
      throw new VfsError(errno.EBADF);
    }
    function sysSocketpair(domain, type, protocol, fdsPtr) {
      checkRange(fdsPtr, 8);
      if (asI32(domain) !== AF_UNIX) return -EI.EAFNOSUPPORT;
      const flags = asI32(type);
      const baseType = flags & ~(SOCK_CLOEXEC | SOCK_NONBLOCK);
      if (baseType !== SOCK_STREAM && baseType !== SOCK_DGRAM) return -EI.ESOCKTNOSUPPORT;
      if (asI32(protocol) !== 0) return -EI.EPROTONOSUPPORT;
      const cloexec = !!(flags & SOCK_CLOEXEC);
      const nonblock = !!(flags & SOCK_NONBLOCK);
      const a2b = newQueue(nonblock);
      const b2a = newQueue(nonblock);
      const fd0 = vfs2._alloc({
        kind: "socket",
        rpipe: b2a,
        wpipe: a2b,
        refs: 1,
        cloexec,
        nonblock
      });
      const fd1 = vfs2._alloc({
        kind: "socket",
        rpipe: a2b,
        wpipe: b2a,
        refs: 1,
        cloexec,
        nonblock
      });
      view().setInt32(asU32(fdsPtr), fd0, true);
      view().setInt32(asU32(fdsPtr) + 4, fd1, true);
      return 0;
    }
    function inetNonblock(desc) {
      return !!(desc.statusFlags & openFlags.NONBLOCK);
    }
    function inetDesc(fd) {
      const desc = vfs2._get(fd);
      if (desc.kind !== "inet") throw new VfsError(EI.ENOTSOCK);
      return desc;
    }
    function readSockaddrIn(ptr, addrlen) {
      if (!ptr || asI32(addrlen) < SOCKADDR_IN_SIZE) throw new VfsError(errno.EINVAL);
      const buf = getBytes(ptr, SOCKADDR_IN_SIZE);
      if (buf.readUInt16LE(0) !== AF_INET) throw new VfsError(EI.EAFNOSUPPORT);
      return { port: buf.readUInt16BE(2), addr: buf.readUInt32BE(4) };
    }
    function sockaddrIn(addr, port) {
      const buf = import_buffer.Buffer.alloc(SOCKADDR_IN_SIZE);
      buf.writeUInt16LE(AF_INET, 0);
      buf.writeUInt16BE(port & 65535, 2);
      buf.writeUInt32BE(addr >>> 0, 4);
      return buf;
    }
    function routeAddr(addr) {
      if (addr === IN_ADDR_ANY) return IN_ADDR_LOOPBACK;
      if (addr >>> 24 !== 127) throw new VfsError(EI.EHOSTUNREACH);
      return addr;
    }
    function sysSocket(domain, type, protocol) {
      if (asI32(domain) !== AF_INET) return -EI.EAFNOSUPPORT;
      const flags = asI32(type);
      const baseType = flags & ~(SOCK_CLOEXEC | SOCK_NONBLOCK);
      const proto = asI32(protocol);
      if (baseType === SOCK_RAW) {
        if (proto !== IPPROTO_ICMP) return -EI.EPROTONOSUPPORT;
        if (!net || typeof net.icmpEcho !== "function") return -EI.EOPNOTSUPP;
        return vfs2._alloc({
          kind: "icmp",
          queue: [],
          bytes: 0,
          refs: 1,
          cloexec: !!(flags & SOCK_CLOEXEC),
          statusFlags: flags & SOCK_NONBLOCK ? openFlags.NONBLOCK : 0,
          localAddr: IN_ADDR_ANY,
          localPort: 0,
          shutRD: false,
          shutWR: false
        });
      }
      if (net) return netSocket(domain, type, protocol);
      if (baseType !== SOCK_DGRAM) return -EI.ESOCKTNOSUPPORT;
      if (proto !== 0 && proto !== IPPROTO_UDP) return -EI.EPROTONOSUPPORT;
      const sk = {
        id: ++pipeSeq,
        port: 0,
        addr: IN_ADDR_ANY,
        peer: null,
        shutRD: false,
        shutWR: false,
        queue: [],
        bytes: 0,
        blocked: /* @__PURE__ */ new Set()
      };
      inetSockets.add(sk);
      return vfs2._alloc({
        kind: "inet",
        sock: sk,
        refs: 1,
        cloexec: !!(flags & SOCK_CLOEXEC),
        statusFlags: flags & SOCK_NONBLOCK ? openFlags.NONBLOCK : 0
      });
    }
    function sysBind(fd, addrPtr, addrlen) {
      const desc = vfs2._get(fd);
      if (desc.kind === "ninet") {
        return netBindDesc(desc, readSockaddrIn(addrPtr, addrlen));
      }
      if (desc.kind === "icmp") {
        const sa2 = readSockaddrIn(addrPtr, addrlen);
        if (sa2.addr !== IN_ADDR_ANY && !isLoopbackAddr(sa2.addr)) return -EI.EADDRNOTAVAIL;
        desc.localAddr = sa2.addr;
        desc.localPort = sa2.port;
        return 0;
      }
      const sk = inetDesc(fd).sock;
      const sa = readSockaddrIn(addrPtr, addrlen);
      if (!isLoopbackAddr(sa.addr)) return -EI.EADDRNOTAVAIL;
      if (sk.port) return -errno.EINVAL;
      sk.addr = sa.addr;
      if (sa.port === 0) return inetAutoBind(sk);
      if (sa.port < 1 || portInUse(sa.port, sa.addr)) return -EI.EADDRINUSE;
      sk.port = sa.port;
      return 0;
    }
    function sysConnect(fd, addrPtr, addrlen) {
      const desc = vfs2._get(fd);
      if (desc.kind === "ninet") {
        return netConnectDesc(desc, readSockaddrIn(addrPtr, addrlen));
      }
      if (desc.kind === "icmp") {
        const sa2 = readSockaddrIn(addrPtr, addrlen);
        desc.peer = { addr: sa2.addr, port: sa2.port };
        return 0;
      }
      const sk = inetDesc(fd).sock;
      const sa = readSockaddrIn(addrPtr, addrlen);
      if (!sa.port) return -errno.EINVAL;
      sk.peer = { addr: routeAddr(sa.addr), port: sa.port };
      if (!sk.port) {
        const rc = inetAutoBind(sk);
        if (rc < 0) return rc;
      }
      return 0;
    }
    function writeSockaddr(addrPtr, addrlenPtr, addr, port) {
      if (!addrPtr) return;
      const sa = sockaddrIn(addr, port);
      if (asU32(addrlenPtr)) {
        const cap = getU32(addrlenPtr);
        if (cap > 0) putBytes(addrPtr, sa.subarray(0, Math.min(cap, sa.length)));
        view().setUint32(asU32(addrlenPtr), sa.length, true);
      }
    }
    function sysGetsockname(fd, addrPtr, addrlenPtr) {
      const desc = vfs2._get(fd);
      if (desc.kind === "ninet") {
        const name = netNameOf(desc, "getsockname");
        writeSockaddr(
          addrPtr,
          addrlenPtr,
          name ? ipv4Value(name.host) : 0,
          name ? name.port : 0
        );
        return 0;
      }
      if (desc.kind === "icmp") {
        writeSockaddr(
          addrPtr,
          addrlenPtr,
          desc.localAddr ?? IN_ADDR_ANY,
          desc.localPort ?? 0
        );
        return 0;
      }
      const sk = inetDesc(fd).sock;
      writeSockaddr(addrPtr, addrlenPtr, sk.addr, sk.port);
      return 0;
    }
    function sysGetpeername(fd, addrPtr, addrlenPtr) {
      const desc = vfs2._get(fd);
      if (desc.kind === "ninet") {
        const name = netNameOf(desc, "getpeername") || (desc.peer ? { host: desc.peer.host, port: desc.peer.port } : null);
        if (!name || !name.port) return -EI.ENOTCONN;
        writeSockaddr(addrPtr, addrlenPtr, ipv4Value(name.host), name.port);
        return 0;
      }
      if (desc.kind === "icmp") {
        if (!desc.peer) return -EI.ENOTCONN;
        writeSockaddr(addrPtr, addrlenPtr, desc.peer.addr, desc.peer.port);
        return 0;
      }
      const sk = inetDesc(fd).sock;
      if (!sk.peer) return -EI.ENOTCONN;
      writeSockaddr(addrPtr, addrlenPtr, sk.peer.addr, sk.peer.port);
      return 0;
    }
    function deliverDatagram(sk, bytes3, dstAddr, dstPort) {
      const dst = inetReceiver(dstPort, dstAddr);
      if (!dst) return -EI.ECONNREFUSED;
      if (dst.bytes + bytes3.length > UDP_QUEUE_MAX) return -errno.EAGAIN;
      dst.queue.push({ data: bytes3, addr: inetLocalAddr(sk), port: sk.port });
      dst.bytes += bytes3.length;
      wakeInetReaders(dst);
      return bytes3.length;
    }
    function sysSendto(fd, ptr, len, flags, addrPtr, addrlen) {
      len = asI32(len);
      if (len < 0) return -errno.EINVAL;
      const desc = vfs2._get(fd);
      if (desc.kind === "ninet") {
        const f = asI32(flags);
        if (f & ~(MSG_NOSIGNAL | MSG_DONTWAIT)) return -EI.EOPNOTSUPP;
        return netSendFrom(desc, ptr, len, addrPtr, addrlen);
      }
      if (desc.kind === "icmp") {
        if (asI32(flags) & ~MSG_NOSIGNAL) return -EI.EOPNOTSUPP;
        return icmpSendFrom(desc, ptr, len, addrPtr, addrlen);
      }
      if (asI32(flags) !== 0) return -EI.EOPNOTSUPP;
      const sk = inetDesc(fd).sock;
      if (sk.shutWR) return -errno.EPIPE;
      let dstAddr;
      let dstPort;
      if (addrPtr) {
        const sa = readSockaddrIn(addrPtr, addrlen);
        if (!sa.port) return -errno.EINVAL;
        if (sk.peer) return -EI.EISCONN;
        dstAddr = routeAddr(sa.addr);
        dstPort = sa.port;
      } else {
        if (!sk.peer) return -EI.ENOTCONN;
        dstAddr = sk.peer.addr;
        dstPort = sk.peer.port;
      }
      const bytes3 = getBytes(ptr, len);
      if (!sk.port) {
        const rc = inetAutoBind(sk);
        if (rc < 0) return rc;
      }
      return deliverDatagram(sk, bytes3, dstAddr, dstPort);
    }
    function sysRecvfrom(fd, ptr, len, flags, srcPtr, addrlenPtr) {
      len = asI32(len);
      if (len < 0) return -errno.EINVAL;
      const desc0 = vfs2._get(fd);
      if (desc0.kind === "ninet") {
        const f = asI32(flags);
        if (f & ~MSG_DONTWAIT) return -EI.EOPNOTSUPP;
        if (desc0.shutRD) return 0;
        return netRecvInto(desc0, ptr, len, srcPtr, addrlenPtr, !!(f & MSG_DONTWAIT));
      }
      if (desc0.kind === "icmp") {
        const f = asI32(flags);
        if (f & ~MSG_DONTWAIT) return -EI.EOPNOTSUPP;
        return icmpRecvInto(desc0, ptr, len, srcPtr, addrlenPtr, !!(f & MSG_DONTWAIT));
      }
      if (asI32(flags) !== 0) return -EI.EOPNOTSUPP;
      const desc = inetDesc(fd);
      const sk = desc.sock;
      if (sk.shutRD) return 0;
      if (sk.queue.length === 0) {
        pump(() => sk.queue.length > 0 || sk.shutRD);
        if (sk.queue.length === 0) {
          if (inetNonblock(desc)) return -errno.EAGAIN;
          if (proc.asyncify && !proc.blockedInet) {
            proc.ex.asyncify_start_unwind(proc.asyncBuf);
            proc.blockedInet = sk;
            return -errno.EAGAIN;
          }
          return -errno.EAGAIN;
        }
      }
      const pkt = sk.queue.shift();
      sk.bytes -= pkt.data.length;
      const n = Math.min(len, pkt.data.length);
      putBytes(ptr, pkt.data.subarray(0, n));
      writeSockaddr(srcPtr, addrlenPtr, pkt.addr, pkt.port);
      return n;
    }
    function inetWrite(fd, ptr, len) {
      const desc = inetDesc(fd);
      if (!desc.sock.peer) return -EI.ENOTCONN;
      return sysSendto(fd, ptr, len, 0, 0, 0);
    }
    function inetRead(fd, ptr, len) {
      return sysRecvfrom(fd, ptr, len, 0, 0, 0);
    }
    function icmpNonblock(desc) {
      return !!(desc.statusFlags & openFlags.NONBLOCK);
    }
    function icmpIpv4Value(text) {
      const value = String(text ?? "");
      if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) return null;
      const parts = value.split(".").map(Number);
      if (parts.some((n) => n > 255)) return null;
      return (parts[0] << 24 | parts[1] << 16 | parts[2] << 8 | parts[3]) >>> 0;
    }
    function icmpMessageOf2(bytes3) {
      if (!bytes3 || bytes3.length < 8) return null;
      let ihl = 0;
      if (bytes3.length >= 20 && bytes3[0] >> 4 === 4) {
        ihl = (bytes3[0] & 15) * 4;
        if (bytes3[9] !== IPPROTO_ICMP || ihl < 20 || ihl + 8 > bytes3.length) return null;
      }
      return { message: ihl ? bytes3.subarray(ihl) : bytes3, ihl };
    }
    function ipv4Checksum(header) {
      let sum = 0;
      for (let i = 0; i + 1 < header.length; i += 2) sum += header.readUInt16BE(i);
      while (sum > 65535) sum = (sum & 65535) + (sum >>> 16);
      return ~sum & 65535;
    }
    function icmpQueueReply(desc, reply, req, dstAddr) {
      const full = reply.ipPacket ? import_buffer.Buffer.from(reply.ipPacket) : null;
      const source = full ?? (reply.packet ? import_buffer.Buffer.from(reply.packet) : null);
      if (!source) return -errno.EIO;
      const parsed = icmpMessageOf2(source);
      if (!parsed) return -errno.EIO;
      if (parsed.message[0] !== 0 || parsed.message[1] !== 0) return -errno.EIO;
      if (parsed.message.readUInt16BE(4) !== req.id || parsed.message.readUInt16BE(6) !== req.seq) return -errno.EIO;
      let packet;
      let srcAddr;
      if (parsed.ihl) {
        packet = source;
        srcAddr = source.readUInt32BE(12);
      } else {
        srcAddr = icmpIpv4Value(reply.src);
        if (srcAddr === null) srcAddr = dstAddr;
        let ttl = Number(reply.ttl);
        if (!Number.isInteger(ttl) || ttl < 1 || ttl > 255) ttl = 64;
        packet = import_buffer.Buffer.alloc(20 + parsed.message.length);
        packet[0] = 69;
        packet.writeUInt16BE(packet.length, 2);
        packet[8] = ttl;
        packet[9] = IPPROTO_ICMP;
        packet.writeUInt32BE(srcAddr >>> 0, 12);
        packet.writeUInt32BE(dstAddr >>> 0, 16);
        packet.writeUInt16BE(ipv4Checksum(packet.subarray(0, 20)), 10);
        parsed.message.copy(packet, 20);
      }
      desc.queue.push({ data: packet, addr: srcAddr, port: 0 });
      desc.bytes += packet.length;
      return packet.length;
    }
    function icmpSendFrom(desc, ptr, len, addrPtr, addrlen) {
      if (desc.shutWR) return -errno.EPIPE;
      let dstAddr;
      if (addrPtr) {
        dstAddr = readSockaddrIn(addrPtr, addrlen).addr;
      } else if (desc.peer) {
        dstAddr = desc.peer.addr;
      } else {
        return -EI.EDESTADDRREQ;
      }
      if (dstAddr === IN_ADDR_ANY) return -EI.EADDRNOTAVAIL;
      const packet = import_buffer.Buffer.from(getBytes(ptr, len));
      if (packet.length < 8 || packet[0] !== 8 || packet[1] !== 0) return -errno.EINVAL;
      const req = { id: packet.readUInt16BE(4), seq: packet.readUInt16BE(6) };
      const reply = netCall("icmpEcho", [ipv4Text(dstAddr), packet, NET_ICMP_TIMEOUT_MS]);
      if (typeof reply === "number") return reply < 0 ? reply : -errno.EIO;
      if (!reply || typeof reply !== "object") return -errno.EIO;
      const queued = icmpQueueReply(desc, reply, req, dstAddr);
      return queued < 0 ? queued : len;
    }
    const ICMP_TIMED_WAIT_MS = 1e4;
    const ICMP_TIMED_POLL_MS = 20;
    function icmpRecvInto(desc, ptr, len, srcPtr, addrlenPtr, nonblock) {
      if (desc.shutRD) return 0;
      if (desc.queue.length === 0) {
        const until = Date.now() + Math.min(
          timerRemainingMs(proc) + 1e3,
          ICMP_TIMED_WAIT_MS
        );
        const armed = () => !!(proc.itimerReal && proc.itimerReal.deadline);
        while (!nonblock && !icmpNonblock(desc) && armed() && desc.queue.length === 0 && !desc.shutRD && Date.now() < until) {
          if (fireDueTimers() > 0) return -errno.EINTR;
          pump(() => desc.queue.length > 0 || desc.shutRD);
          if (desc.queue.length > 0 || desc.shutRD) break;
          sleepMs(ICMP_TIMED_POLL_MS);
        }
        if (desc.queue.length === 0) {
          pump(() => desc.queue.length > 0 || desc.shutRD);
        }
        if (desc.queue.length === 0) {
          if (nonblock || icmpNonblock(desc)) return -errno.EAGAIN;
          return -errno.EAGAIN;
        }
      }
      const pkt = desc.queue.shift();
      desc.bytes -= pkt.data.length;
      const n = Math.min(len, pkt.data.length);
      putBytes(ptr, pkt.data.subarray(0, n));
      writeSockaddr(srcPtr, addrlenPtr, pkt.addr, 0);
      return n;
    }
    function icmpSetsockopt(level, opt) {
      level = asI32(level);
      opt = asI32(opt);
      const accepted = level === SOL_SOCKET && (opt === SO_REUSEADDR || opt === SO_BROADCAST || opt === SO_SNDBUF || opt === SO_RCVBUF || opt === SO_KEEPALIVE) || level === 0 && opt === IP_TTL;
      return accepted ? 0 : -EI.ENOPROTOOPT;
    }
    function icmpGetsockopt(optvalPtr, optlenPtr) {
      const buf = import_buffer.Buffer.alloc(4);
      if (optvalPtr) putBytes(optvalPtr, buf);
      if (optlenPtr) {
        const len = import_buffer.Buffer.alloc(4);
        len.writeUInt32LE(4, 0);
        putBytes(optlenPtr, len);
      }
      return 0;
    }
    function sysShutdown(fd, how) {
      const desc = vfs2._get(fd);
      if (desc.kind === "ninet") return netShutdownDesc(desc, how);
      if (desc.kind === "icmp") {
        how = asI32(how);
        if (how !== SHUT_RD && how !== SHUT_WR && how !== SHUT_RDWR) return -errno.EINVAL;
        if (how === SHUT_RD || how === SHUT_RDWR) {
          desc.shutRD = true;
          desc.queue.length = 0;
          desc.bytes = 0;
        }
        if (how === SHUT_WR || how === SHUT_RDWR) desc.shutWR = true;
        return 0;
      }
      const sk = inetDesc(fd).sock;
      how = asI32(how);
      if (how !== SHUT_RD && how !== SHUT_WR && how !== SHUT_RDWR) return -errno.EINVAL;
      if (how === SHUT_RD || how === SHUT_RDWR) {
        sk.shutRD = true;
        sk.queue.length = 0;
        sk.bytes = 0;
        wakeInetReaders(sk);
      }
      if (how === SHUT_WR || how === SHUT_RDWR) sk.shutWR = true;
      return 0;
    }
    function netNonblock(desc) {
      return !!(desc.statusFlags & openFlags.NONBLOCK);
    }
    function netSocket(domain, type, protocol) {
      const flags = asI32(type);
      const baseType = flags & ~(SOCK_CLOEXEC | SOCK_NONBLOCK);
      if (baseType !== SOCK_STREAM && baseType !== SOCK_DGRAM) {
        return -EI.ESOCKTNOSUPPORT;
      }
      const proto = asI32(protocol);
      const wantProto = baseType === SOCK_STREAM ? IPPROTO_TCP : IPPROTO_UDP;
      if (proto !== 0 && proto !== wantProto) return -EI.EPROTONOSUPPORT;
      const desc = {
        kind: "ninet",
        netFd: -1,
        sockType: baseType,
        refs: 1,
        cloexec: !!(flags & SOCK_CLOEXEC),
        statusFlags: flags & SOCK_NONBLOCK ? openFlags.NONBLOCK : 0,
        peer: null,
        shutRD: false,
        shutWR: false
      };
      const fd = vfs2._alloc(desc);
      const rc = netCall("socket", [fd, AF_INET, baseType, proto]);
      if (rc < 0) {
        vfs2.fds[fd] = null;
        return rc;
      }
      desc.netFd = fd;
      return fd;
    }
    function netBindDesc(desc, sa) {
      return netCall("bind", [desc.netFd, ipv4Text(sa.addr), sa.port]);
    }
    function netNameOf(desc, method) {
      if (!net || typeof net[method] !== "function") return null;
      try {
        const value = net[method](desc.netFd);
        if (!value || typeof value !== "object") return null;
        return { host: String(value.host ?? ""), port: Number(value.port) | 0 };
      } catch {
        return null;
      }
    }
    function netConnectDesc(desc, sa) {
      if (!sa.port) return -errno.EINVAL;
      const host2 = ipv4Text(sa.addr);
      const rc = netCall("connect", [desc.netFd, host2, sa.port]);
      if (rc < 0) return rc;
      desc.peer = { host: host2, port: sa.port };
      if (desc.sockType === SOCK_DGRAM) return 0;
      const deadline = Date.now() + NET_CONNECT_TIMEOUT_MS;
      for (; ; ) {
        const revents = netPollFd(desc, POLLOUT | POLLERR | POLLHUP, 250);
        if (revents & POLLOUT) return 0;
        if (revents & (POLLERR | POLLHUP)) {
          const err = netCall("getsockopt", [desc.netFd, SOL_SOCKET, SO_ERROR]);
          if (err < 0) return err;
          if (err > 0) return -err;
          return -EI.ECONNREFUSED;
        }
        if (Date.now() >= deadline) return -errno.ETIMEDOUT;
      }
    }
    function netSendFrom(desc, ptr, len, addrPtr, addrlen) {
      if (desc.shutWR) return -errno.EPIPE;
      const bytes3 = getBytes(ptr, len);
      let rc;
      if (addrPtr) {
        const sa = readSockaddrIn(addrPtr, addrlen);
        if (!sa.port) return -errno.EINVAL;
        if (desc.peer) return -EI.EISCONN;
        rc = netCall("sendto", [desc.netFd, bytes3, ipv4Text(sa.addr), sa.port]);
      } else {
        if (!desc.peer) return -EI.ENOTCONN;
        rc = netCall("send", [desc.netFd, bytes3]);
      }
      if (rc < 0) return rc;
      return Math.min(rc, bytes3.length);
    }
    function netRecvRecord(desc, maxLen, nonblock) {
      const datagram = desc.sockType === SOCK_DGRAM;
      const method = datagram ? "recvfrom" : "recv";
      const deadline = Date.now() + NET_IO_TIMEOUT_MS;
      for (; ; ) {
        if (typeof net[method] !== "function") return { n: -EI.EOPNOTSUPP };
        const started = Date.now();
        let record;
        try {
          const value = net[method](desc.netFd, maxLen);
          record = value && typeof value === "object" ? value : { n: value };
        } catch (err) {
          if (DEBUG) {
            console.error(`[linux-host] net.${method} failed: ${err?.message ?? err}`);
          }
          return { n: netErrorValue(err) };
        }
        const n = Number(record.n);
        if (Number.isFinite(n) && n > 0) return record;
        if (Number.isFinite(n) && n < 0 && n !== -errno.EAGAIN) return record;
        if (n === 0 && record.eof) return record;
        if (nonblock || netNonblock(desc)) return { n: -errno.EAGAIN };
        if (Date.now() >= deadline) return { n: -errno.EAGAIN };
        if (Date.now() - started < 5) sleepMs(1);
      }
    }
    function netRecvInto(desc, ptr, len, srcPtr, addrlenPtr, nonblock) {
      const record = netRecvRecord(desc, len, nonblock);
      const n = Number(record.n);
      if (!Number.isFinite(n) || n <= 0) return Number.isFinite(n) ? n : -errno.EIO;
      const bytes3 = record.bytes ? import_buffer.Buffer.from(record.bytes) : import_buffer.Buffer.alloc(0);
      const take = Math.min(len, bytes3.length);
      if (take > 0) putBytes(ptr, bytes3.subarray(0, take));
      if (desc.sockType === SOCK_DGRAM && srcPtr && take > 0) {
        const host2 = record.host ?? (desc.peer ? desc.peer.host : "");
        const port = Number(record.port ?? (desc.peer ? desc.peer.port : 0)) | 0;
        writeSockaddr(srcPtr, addrlenPtr, ipv4Value(host2), port);
      }
      return take;
    }
    function netPollFd(desc, events, timeoutMs) {
      const wanted = asI32(events) | POLLERR | POLLHUP | POLLNVAL;
      const rc = netCall("poll", [desc.netFd, asI32(events), Math.max(0, timeoutMs | 0)]);
      if (rc < 0) return 0;
      return rc & wanted;
    }
    function netShutdownDesc(desc, how) {
      how = asI32(how);
      if (how !== SHUT_RD && how !== SHUT_WR && how !== SHUT_RDWR) return -errno.EINVAL;
      if (how === SHUT_RD || how === SHUT_RDWR) desc.shutRD = true;
      if (how === SHUT_WR || how === SHUT_RDWR) desc.shutWR = true;
      return 0;
    }
    function netSetsockopt(fd, level, opt) {
      vfs2._get(fd);
      level = asI32(level);
      opt = asI32(opt);
      const accepted = level === SOL_SOCKET && (opt === SO_REUSEADDR || opt === SO_SNDBUF || opt === SO_RCVBUF || opt === SO_KEEPALIVE || opt === SO_LINGER) || level === IPPROTO_TCP && opt === TCP_NODELAY || level === 0 && opt === IP_TTL;
      return accepted ? 0 : -EI.ENOPROTOOPT;
    }
    function netGetsockopt(fd, level, opt, optvalPtr, optlenPtr) {
      const desc = vfs2._get(fd);
      level = asI32(level);
      opt = asI32(opt);
      if (level === SOL_SOCKET && opt === SO_ERROR) {
        const value = netCall("getsockopt", [desc.netFd, level, opt]);
        const errnoValue = value < 0 ? -value : value;
        if (optvalPtr) {
          const buf = import_buffer.Buffer.alloc(4);
          buf.writeInt32LE(errnoValue, 0);
          putBytes(optvalPtr, buf);
        }
        if (optlenPtr) {
          const len = import_buffer.Buffer.alloc(4);
          len.writeUInt32LE(4, 0);
          putBytes(optlenPtr, len);
        }
        return 0;
      }
      return -EI.ENOPROTOOPT;
    }
    function gatherIov(iovPtr, count) {
      const parts = [];
      let total = 0;
      for (let i = 0; i < count; i++) {
        const base = asU32(iovPtr) + i * IOVEC_SIZE;
        const ptr = getU32(base);
        const len = asI32(getU32(base + 4));
        if (len < 0) return null;
        if (len === 0) continue;
        checkRange(ptr, len);
        parts.push(getBytes(ptr, len));
        total += len;
      }
      return { data: total ? import_buffer.Buffer.concat(parts, total) : import_buffer.Buffer.alloc(0), total };
    }
    const MSGHDR_SIZE = 28;
    function sysNinetSendmsg(desc, msgPtr, flags) {
      const allowed = MSG_NOSIGNAL | MSG_DONTWAIT;
      if (asI32(flags) & ~allowed) return -EI.EOPNOTSUPP;
      checkRange(msgPtr, MSGHDR_SIZE);
      const dv = view();
      const base = asU32(msgPtr);
      const namePtr = dv.getUint32(base, true);
      const nameLen = dv.getUint32(base + 4, true);
      const iovPtr = dv.getUint32(base + 8, true);
      const iovLen = dv.getInt32(base + 12, true);
      if (iovLen < 0 || iovLen > 1024) return -errno.EINVAL;
      const gathered = gatherIov(iovPtr, iovLen);
      if (!gathered) return -errno.EINVAL;
      if (namePtr) {
        const sa = readSockaddrIn(namePtr, nameLen);
        if (desc.peer) return -EI.EISCONN;
        if (!sa.port) return -errno.EINVAL;
        if (desc.shutWR) return -errno.EPIPE;
        return netCall("sendto", [desc.netFd, gathered.data, ipv4Text(sa.addr), sa.port]);
      }
      if (desc.shutWR) return -errno.EPIPE;
      if (!desc.peer) return -EI.ENOTCONN;
      return netCall("send", [desc.netFd, gathered.data]);
    }
    function sysNinetRecvmsg(desc, msgPtr, flags) {
      if (asI32(flags) & ~(MSG_DONTWAIT | MSG_NOSIGNAL)) return -EI.EOPNOTSUPP;
      checkRange(msgPtr, MSGHDR_SIZE);
      const dv = view();
      const base = asU32(msgPtr);
      const namePtr = dv.getUint32(base, true);
      const nameCap = dv.getUint32(base + 4, true);
      const iovPtr = dv.getUint32(base + 8, true);
      const iovLen = dv.getInt32(base + 12, true);
      if (iovLen < 0 || iovLen > 1024) return -errno.EINVAL;
      let total = 0;
      for (let i = 0; i < iovLen; i++) {
        const iovBase = asU32(iovPtr) + i * IOVEC_SIZE;
        total += Math.max(0, asI32(getU32(iovBase + 4)));
      }
      const record = netRecvRecord(desc, total, !!(asI32(flags) & MSG_DONTWAIT));
      const n = Number(record.n);
      if (!Number.isFinite(n) || n <= 0) return Number.isFinite(n) ? n : -errno.EIO;
      const bytes3 = record.bytes ? import_buffer.Buffer.from(record.bytes) : import_buffer.Buffer.alloc(0);
      let copied = 0;
      for (let i = 0; i < iovLen && copied < bytes3.length; i++) {
        const iovBase = asU32(iovPtr) + i * IOVEC_SIZE;
        const ptr = getU32(iovBase);
        const cap = Math.max(0, asI32(getU32(iovBase + 4)));
        if (cap === 0) continue;
        const take = Math.min(cap, bytes3.length - copied);
        putBytes(ptr, bytes3.subarray(copied, copied + take));
        copied += take;
      }
      if (namePtr && nameCap >= SOCKADDR_IN_SIZE && desc.sockType === SOCK_DGRAM) {
        const host2 = record.host ?? (desc.peer ? desc.peer.host : "");
        const port = Number(record.port ?? (desc.peer ? desc.peer.port : 0)) | 0;
        putBytes(namePtr, sockaddrIn(ipv4Value(host2), port));
        dv.setUint32(base + 4, SOCKADDR_IN_SIZE, true);
      }
      return copied;
    }
    let ptySeq = 0;
    function appendQueue(queue, bytes3) {
      if (pipeEndCount(queue, "read") === 0) return -errno.EPIPE;
      if (queue.data.length + bytes3.length > PIPE_MAX) return -errno.EAGAIN;
      queue.data = import_buffer.Buffer.concat([queue.data, bytes3]);
      wakePipeReaders(queue);
      return bytes3.length;
    }
    function ptyInput(tty, bytes3) {
      const lflag = tty.termios.readUInt32LE(12);
      const echo = (lflag & PTY_ECHO) !== 0;
      const canonical = (lflag & PTY_ICANON) !== 0;
      const veof = tty.termios[17 + PTY_VEOF];
      let echoed = import_buffer.Buffer.alloc(0);
      let delivered = import_buffer.Buffer.alloc(0);
      for (const byte of bytes3) {
        const one = import_buffer.Buffer.from([byte]);
        if (echo && byte !== veof) echoed = import_buffer.Buffer.concat([echoed, one]);
        if (!canonical) {
          delivered = import_buffer.Buffer.concat([delivered, one]);
          continue;
        }
        if (byte === veof) {
          delivered = import_buffer.Buffer.concat([delivered, tty.pending]);
          tty.pending = import_buffer.Buffer.alloc(0);
        } else {
          tty.pending = import_buffer.Buffer.concat([tty.pending, one]);
          if (byte === 10) {
            delivered = import_buffer.Buffer.concat([delivered, tty.pending]);
            tty.pending = import_buffer.Buffer.alloc(0);
          }
        }
      }
      if (echoed.length) {
        const n = appendQueue(tty.b2a, echoed);
        if (n < 0) return n;
      }
      if (delivered.length) return appendQueue(tty.a2b, delivered);
      return bytes3.length;
    }
    function sysPtyPair(fdsPtr, flags) {
      checkRange(fdsPtr, 8);
      const fl = asI32(flags) & ~(openFlags.CLOEXEC | openFlags.NONBLOCK);
      if (fl !== 0) return -errno.EINVAL;
      const cloexec = !!(asI32(flags) & openFlags.CLOEXEC);
      const nonblock = !!(asI32(flags) & openFlags.NONBLOCK);
      const a2b = newQueue(nonblock);
      const b2a = newQueue(nonblock);
      const winsize = import_buffer.Buffer.alloc(WINSIZE_SIZE);
      winsize.writeUInt16LE(24, 0);
      winsize.writeUInt16LE(80, 2);
      const tty = {
        id: ++ptySeq,
        termios: defaultTermios(),
        winsize,
        pending: import_buffer.Buffer.alloc(0),
        a2b,
        b2a
      };
      const masterFd = vfs2._alloc({
        kind: "pty",
        tty,
        endpoint: "master",
        rpipe: b2a,
        wpipe: a2b,
        refs: 1,
        cloexec,
        nonblock
      });
      const slaveFd = vfs2._alloc({
        kind: "pty",
        tty,
        endpoint: "slave",
        rpipe: a2b,
        wpipe: b2a,
        refs: 1,
        cloexec,
        nonblock
      });
      view().setInt32(asU32(fdsPtr), masterFd, true);
      view().setInt32(asU32(fdsPtr) + 4, slaveFd, true);
      return 0;
    }
    function ptyWrite(fd, ptr, len) {
      const desc = vfs2._get(fd);
      if (desc.kind !== "pty") return pipeWrite(fd, ptr, len);
      if (len === 0) return 0;
      const bytes3 = getBytes(ptr, len);
      return desc.endpoint === "master" ? ptyInput(desc.tty, bytes3) : appendQueue(desc.wpipe, bytes3);
    }
    function pipeRead(fd, ptr, len) {
      const pipe = queueFor(fd, "read");
      if (pipe.data.length === 0 && !pipe.nonblock) {
        pump(() => pipe.data.length > 0 || pipeEndCount(pipe, "write") === 0);
      }
      if (pipe.data.length === 0) {
        if (pipeEndCount(pipe, "write") === 0) return 0;
        if (pipe.nonblock) return -errno.EAGAIN;
        if (proc.asyncify && !proc.blockedPipe) {
          proc.ex.asyncify_start_unwind(proc.asyncBuf);
          proc.blockedPipe = pipe;
          return -errno.EAGAIN;
        }
        return -errno.EAGAIN;
      }
      const n = Math.min(len, pipe.data.length);
      putBytes(ptr, pipe.data.subarray(0, n));
      pipe.data = pipe.data.subarray(n);
      return n;
    }
    function pipeWrite(fd, ptr, len) {
      const pipe = queueFor(fd, "write");
      if (pipeEndCount(pipe, "read") === 0) return -errno.EPIPE;
      const bytes3 = getBytes(ptr, len);
      if (pipe.data.length + bytes3.length > PIPE_MAX) return -errno.EAGAIN;
      pipe.data = import_buffer.Buffer.concat([pipe.data, bytes3]);
      wakePipeReaders(pipe);
      return bytes3.length;
    }
    function closePipeFd(fd) {
      const desc = vfs2._get(fd);
      if (desc.kind === "ninet") {
        vfs2.fds[asI32(fd)] = null;
        releaseNetFd(desc);
        return true;
      }
      if (desc.kind !== "pipe" && desc.kind !== "socket" && desc.kind !== "pty" && desc.kind !== "inet") return false;
      vfs2.fds[asI32(fd)] = null;
      if (desc.kind === "inet") {
        retireInetSocket(desc.sock);
        return true;
      }
      if (desc.kind === "pty") {
        for (const queue of [desc.rpipe, desc.wpipe]) {
          if (pipeEndCount(queue, "write") === 0) wakePipeReaders(queue);
        }
        return true;
      }
      const writeQueue = desc.kind === "socket" ? desc.wpipe : desc.endpoint === "write" ? desc.pipe : null;
      if (writeQueue && pipeEndCount(writeQueue, "write") === 0) wakePipeReaders(writeQueue);
      return true;
    }
    function readGuestString(ptr) {
      ptr = asU32(ptr);
      const len = byteLength();
      if (ptr >= len) throw new VfsError(errno.EFAULT);
      const bytes3 = new Uint8Array(memory().buffer);
      let end = ptr;
      while (end < len && bytes3[end] !== 0) end++;
      if (end >= len) throw new VfsError(errno.EFAULT);
      return import_buffer.Buffer.from(bytes3.subarray(ptr, end)).toString("utf8");
    }
    function readPtrArray(ptr, limit = 256) {
      const base = asU32(ptr);
      const out = [];
      for (let i = 0; i < limit; i++) {
        const value = getU32(base + i * 4);
        if (value === 0) break;
        out.push(readGuestString(value));
      }
      return out;
    }
    function sysHostExec(jsonPtr, jsonLen, outPtr, outCap) {
      if (!hostExec || hostExec.enabled !== true) return -errno.ENOSYS;
      let req;
      try {
        req = JSON.parse(getBytes(jsonPtr, jsonLen).toString("utf8"));
      } catch {
        return -errno.EINVAL;
      }
      const rawArgv = Array.isArray(req.argv) ? req.argv.map((x) => String(x)) : [];
      if (rawArgv.length === 0) return -errno.EINVAL;
      const allow = Array.isArray(hostExec.allow) ? hostExec.allow : [];
      if (!allow.includes(rawArgv[0]) && !allow.includes(import_node_path2.default.basename(rawArgv[0]))) {
        if (DEBUG) console.error(`[linux-host] host exec denied: ${rawArgv[0]}`);
        return -errno.EACCES;
      }
      const argv3 = rawArgv.map((x) => {
        if (!x.startsWith("/")) return x;
        try {
          return vfs2.resolve(-100, x).hostPath;
        } catch {
          return x;
        }
      });
      let hostCwd;
      try {
        hostCwd = vfs2.resolve(-100, req.cwd ?? "/").hostPath;
      } catch {
        return -errno.EACCES;
      }
      const env = { ...process.env };
      const pathKeys = /* @__PURE__ */ new Set([
        "HOME",
        "TMPDIR",
        "TEMP",
        "TMP",
        "PWD",
        "GIT_DIR",
        "GIT_WORK_TREE",
        "GIT_CONFIG_GLOBAL"
      ]);
      for (const [key, value] of Object.entries(req.env ?? {})) {
        const str = String(value);
        if (pathKeys.has(key) && str.startsWith("/")) {
          try {
            env[key] = vfs2.resolve(-100, str).hostPath;
            continue;
          } catch {
          }
        }
        env[key] = str;
      }
      const res = spawnSync(argv3[0], argv3.slice(1), {
        cwd: hostCwd,
        env,
        encoding: "buffer",
        timeout: Number(req.timeoutMs) > 0 ? Number(req.timeoutMs) : 0,
        maxBuffer: 128 * 1024 * 1024
      });
      if (res.error) {
        if (DEBUG) console.error(`[linux-host] host exec failed: ${res.error.message}`);
        return -errno.EIO;
      }
      const scrub = (buf) => {
        if (!buf?.length) return import_buffer.Buffer.alloc(0);
        return import_buffer.Buffer.from(
          buf.toString("utf8").split(`${vfs2.root}/`).join("/").split(vfs2.root).join("/")
        );
      };
      const stderr = scrub(res.stderr);
      if (stderr.length) process.stderr.write(stderr);
      const stdout = scrub(res.stdout);
      const status = res.status ?? 128 + (res.signal ? 1 : 0);
      const need = 4 + stdout.length;
      if (outCap >= need && outCap > 0) {
        view().setInt32(asU32(outPtr), status, true);
        putBytes(asU32(outPtr) + 4, stdout);
      }
      return need;
    }
    function writeKstat(ptr, st) {
      checkRange(ptr, KSTAT_SIZE);
      const dv = view();
      const p = asU32(ptr);
      dv.setBigUint64(p + 0, BigInt.asUintN(64, st.dev), true);
      dv.setBigUint64(p + 8, BigInt.asUintN(64, st.ino), true);
      dv.setUint32(p + 16, st.mode >>> 0, true);
      dv.setUint32(p + 20, st.nlink >>> 0, true);
      dv.setUint32(p + 24, st.uid >>> 0, true);
      dv.setUint32(p + 28, st.gid >>> 0, true);
      dv.setBigUint64(p + 32, BigInt.asUintN(64, st.rdev), true);
      dv.setBigUint64(p + 40, 0n, true);
      dv.setBigInt64(p + 48, BigInt.asIntN(64, st.size), true);
      dv.setInt32(p + 56, st.blksize | 0, true);
      dv.setInt32(p + 60, 0, true);
      dv.setBigInt64(p + 64, BigInt.asIntN(64, st.blocks), true);
      dv.setInt32(p + 72, st.atimeSec | 0, true);
      dv.setInt32(p + 76, st.atimeNsec | 0, true);
      dv.setInt32(p + 80, st.mtimeSec | 0, true);
      dv.setInt32(p + 84, st.mtimeNsec | 0, true);
      dv.setInt32(p + 88, st.ctimeSec | 0, true);
      dv.setInt32(p + 92, st.ctimeNsec | 0, true);
      dv.setUint32(p + 96, 0, true);
      dv.setUint32(p + 100, 0, true);
    }
    function sysWrite(fd, ptr, len) {
      len = asI32(len);
      if (len < 0) return -errno.EINVAL;
      const kind = vfs2._get(fd).kind;
      if (kind === "ninet") {
        return netSendFrom(vfs2._get(fd), ptr, len, 0, 0);
      }
      if (kind === "inet") return inetWrite(fd, ptr, len);
      if (kind === "icmp") {
        const desc = vfs2._get(fd);
        if (!desc.peer) return -EI.ENOTCONN;
        return icmpSendFrom(desc, ptr, len, 0, 0);
      }
      if (kind === "pty") return ptyWrite(fd, ptr, len);
      if (kind === "pipe" || kind === "socket") return pipeWrite(fd, ptr, len);
      return vfs2.write(asI32(fd), getBytes(ptr, len));
    }
    function sysRead(fd, ptr, len) {
      len = asI32(len);
      if (len < 0) return -errno.EINVAL;
      checkRange(ptr, len);
      if (len === 0) return 0;
      const kind = vfs2._get(fd).kind;
      if (kind === "ninet") {
        const desc = vfs2._get(fd);
        if (desc.shutRD) return 0;
        return netRecvInto(desc, ptr, len, 0, 0, false);
      }
      if (kind === "inet") return inetRead(fd, ptr, len);
      if (kind === "icmp") return icmpRecvInto(vfs2._get(fd), ptr, len, 0, 0, false);
      if (isPipeFd(fd)) return pipeRead(fd, ptr, len);
      if (proc.signalResumeRead && asI32(fd) === 0 && kind === "std") {
        proc.signalResumeRead = false;
        putBytes(ptr, import_buffer.Buffer.from("\n"));
        return 1;
      }
      const buf = import_buffer.Buffer.allocUnsafe(len);
      const n = vfs2.read(asI32(fd), buf);
      if (n > 0) putBytes(ptr, buf.subarray(0, n));
      return n;
    }
    function sysWritev(fd, iovPtr, count) {
      count = asI32(count);
      if (count < 0 || count > 1024) return -errno.EINVAL;
      let total = 0;
      for (let i = 0; i < count; i++) {
        const base = asU32(iovPtr) + i * IOVEC_SIZE;
        const bufPtr = getU32(base);
        const bufLen = asI32(getU32(base + 4));
        if (bufLen < 0) return total > 0 ? total : -errno.EINVAL;
        if (bufLen === 0) continue;
        let n;
        try {
          const kind = vfs2._get(fd).kind;
          n = kind === "ninet" ? netSendFrom(vfs2._get(fd), bufPtr, bufLen, 0, 0) : kind === "inet" ? inetWrite(fd, bufPtr, bufLen) : kind === "icmp" ? vfs2._get(fd).peer ? icmpSendFrom(vfs2._get(fd), bufPtr, bufLen, 0, 0) : -EI.ENOTCONN : kind === "pty" ? ptyWrite(fd, bufPtr, bufLen) : isPipeFd(fd) ? pipeWrite(fd, bufPtr, bufLen) : vfs2.write(asI32(fd), getBytes(bufPtr, bufLen));
          if (n < 0) throw new VfsError(-n);
        } catch (err) {
          if (total > 0) return total;
          throw err;
        }
        total += n;
        if (n < bufLen) break;
      }
      return total;
    }
    function sysReadv(fd, iovPtr, count) {
      count = asI32(count);
      if (count < 0 || count > 1024) return -errno.EINVAL;
      let total = 0;
      for (let i = 0; i < count; i++) {
        const base = asU32(iovPtr) + i * IOVEC_SIZE;
        const bufPtr = getU32(base);
        const bufLen = asI32(getU32(base + 4));
        if (bufLen < 0) return total > 0 ? total : -errno.EINVAL;
        if (bufLen === 0) continue;
        checkRange(bufPtr, bufLen);
        const buf = isPipeFd(fd) || vfs2._get(fd).kind === "icmp" ? null : import_buffer.Buffer.allocUnsafe(bufLen);
        let n;
        try {
          if (vfs2._get(fd).kind === "ninet") {
            n = netRecvInto(vfs2._get(fd), bufPtr, bufLen, 0, 0, false);
          } else if (vfs2._get(fd).kind === "inet") {
            n = inetRead(fd, bufPtr, bufLen);
          } else if (vfs2._get(fd).kind === "icmp") {
            n = icmpRecvInto(vfs2._get(fd), bufPtr, bufLen, 0, 0, false);
          } else if (isPipeFd(fd)) {
            n = pipeRead(fd, bufPtr, bufLen);
          } else {
            n = vfs2.read(asI32(fd), buf);
          }
          if (n < 0) throw new VfsError(-n);
        } catch (err) {
          if (total > 0 && err?.signal === void 0) return total;
          throw err;
        }
        if (buf && n > 0) putBytes(bufPtr, buf.subarray(0, n));
        total += n;
        if (n < bufLen) break;
      }
      return total;
    }
    function sysFlock(fd, op) {
      fd = asI32(fd);
      op = asI32(op);
      const desc = vfs2._get(fd);
      const key = desc.hostPath ?? `guest-fd:${fd}`;
      const LOCK_SH = 1, LOCK_EX = 2, LOCK_NB = 4, LOCK_UN = 8;
      if (op & LOCK_UN) {
        if (flockOwners.get(key) === fd) flockOwners.delete(key);
        return 0;
      }
      if ((op & (LOCK_SH | LOCK_EX)) === 0) return -errno.EINVAL;
      const owner = flockOwners.get(key);
      if (owner !== void 0 && owner !== fd) {
        return op & LOCK_NB ? -errno.EAGAIN : 0;
      }
      flockOwners.set(key, fd);
      return 0;
    }
    function sysClose(fd) {
      fd = asI32(fd);
      if (closePipeFd(fd)) return 0;
      let key = `guest-fd:${fd}`;
      try {
        key = vfs2._get(fd).hostPath ?? key;
      } catch {
      }
      if (flockOwners.get(key) === fd) flockOwners.delete(key);
      return vfs2.close(fd);
    }
    function sysLlseek(fd, high, low, resultPtr, whence) {
      if (isPipeFd(fd) || vfs2._get(fd).kind === "icmp") return -errno.ESPIPE;
      const offset = BigInt(asI32(high)) << 32n | BigInt(asU32(low));
      const next = vfs2.llseek(asI32(fd), offset, asI32(whence));
      checkRange(resultPtr, 8);
      view().setBigInt64(asU32(resultPtr), next, true);
      return 0;
    }
    function sysFstat(fd, statPtr) {
      let kstat;
      const kind = vfs2._get(fd).kind;
      if (kind === "ninet") {
        kstat = { ...vfs2._syntheticStdKstat(), mode: 49152, size: 0n };
      } else if (kind === "inet") {
        const sk = vfs2._get(fd).sock;
        kstat = {
          ...vfs2._syntheticStdKstat(),
          mode: 49152,
          size: BigInt(sk.bytes)
        };
      } else if (kind === "icmp") {
        kstat = {
          ...vfs2._syntheticStdKstat(),
          mode: 49152,
          size: BigInt(vfs2._get(fd).bytes)
        };
      } else if (isPipeFd(fd)) {
        const desc = vfs2._get(fd);
        const queue = desc.kind === "pipe" ? desc.pipe : desc.rpipe;
        kstat = {
          ...vfs2._syntheticStdKstat(),
          mode: desc.kind === "socket" ? 49152 : desc.kind === "pty" ? 8192 : 4096,
          size: BigInt(queue.data.length)
        };
      } else {
        kstat = vfs2.fstat(asI32(fd));
      }
      writeKstat(statPtr, kstat);
      return 0;
    }
    function sysFstatat(dirfd, pathPtr, statPtr, flags) {
      const kstat = vfs2.statAt(asI32(dirfd), readGuestString(pathPtr), asI32(flags));
      writeKstat(statPtr, kstat);
      return 0;
    }
    function encodeDirent(entry) {
      let name = import_buffer.Buffer.from(entry.name, "utf8");
      if (name.length > 255) name = name.subarray(0, 255);
      const reclen = 19 + name.length + 1 + 7 & ~7;
      const record = import_buffer.Buffer.alloc(reclen);
      record.writeBigUInt64LE(BigInt.asUintN(64, entry.ino), 0);
      record.writeBigInt64LE(BigInt.asIntN(64, entry.d_off), 8);
      record.writeUInt16LE(reclen, 16);
      record.writeUInt8(entry.d_type & 255, 18);
      name.copy(record, 19);
      return record;
    }
    function sysGetdents64(fd, ptr, len) {
      len = asI32(len);
      if (len < 0) return -errno.EINVAL;
      checkRange(ptr, len);
      const { data, count, eof } = vfs2.getdents(asI32(fd), len, encodeDirent);
      if (count === 0) return eof ? 0 : -errno.EINVAL;
      putBytes(ptr, data);
      return data.length;
    }
    function sysGetcwd(ptr, size) {
      size = asI32(size);
      if (size <= 0) return -errno.EINVAL;
      const bytes3 = import_buffer.Buffer.from(vfs2.getcwd() + "\0");
      if (bytes3.length > size) return -errno.ERANGE;
      putBytes(ptr, bytes3);
      return bytes3.length;
    }
    function sysClockGettime64(clk, ptr) {
      checkRange(ptr, TIMESPEC64_SIZE);
      const [sec, nsec] = clockNow(asI32(clk));
      const dv = view();
      dv.setBigInt64(asU32(ptr), BigInt.asIntN(64, sec), true);
      dv.setBigInt64(asU32(ptr) + 8, BigInt.asIntN(64, nsec), true);
      return 0;
    }
    function sysClockGettime32(clk, ptr) {
      checkRange(ptr, TIMESPEC32_SIZE);
      const [sec, nsec] = clockNow(asI32(clk));
      const dv = view();
      dv.setInt32(asU32(ptr), Number(sec) | 0, true);
      dv.setInt32(asU32(ptr) + 4, Number(nsec) | 0, true);
      return 0;
    }
    function sysGettimeofday(ptr) {
      checkRange(ptr, TIMEVAL_SIZE);
      const ms = Date.now();
      const dv = view();
      dv.setBigInt64(asU32(ptr), BigInt(Math.floor(ms / 1e3)), true);
      dv.setBigInt64(asU32(ptr) + 8, BigInt(ms % 1e3 * 1e3), true);
      return 0;
    }
    const MAX_TIMER_MS = 24 * 60 * 60 * 1e3;
    function timerOf(p) {
      const target = p || proc;
      if (!target) return null;
      if (!target.itimerReal) {
        target.itimerReal = {
          deadline: 0,
          // Date.now() ms of the next expiry; 0 = disarmed
          interval: 0,
          // repeat period in ms; 0 = one-shot
          expiries: 0
          // how many times this timer really expired
        };
      }
      return target.itimerReal;
    }
    function timerRemainingMs(p) {
      const t = p ? p.itimerReal : null;
      if (!t || !t.deadline) return 0;
      return Math.max(0, t.deadline - Date.now());
    }
    function timerSet(p, valueMs, intervalMs) {
      const target = p || proc;
      const t = timerOf(target);
      if (!t) return 0;
      const previous = timerRemainingMs(target);
      const value = Number.isFinite(valueMs) ? Math.max(0, Math.round(valueMs)) : 0;
      const interval = Number.isFinite(intervalMs) ? Math.max(0, Math.round(intervalMs)) : 0;
      if (!(value > 0)) {
        t.deadline = 0;
        t.interval = 0;
        return previous;
      }
      t.deadline = Date.now() + Math.min(value, MAX_TIMER_MS);
      t.interval = Math.min(interval, MAX_TIMER_MS);
      return previous;
    }
    function timerDisarm(p) {
      const t = p && p.itimerReal;
      if (!t) return false;
      t.deadline = 0;
      t.interval = 0;
      return true;
    }
    function timerWhich(raw) {
      const which = asI32(raw);
      if (which === 0) return 0;
      if (which === 1 || which === 2) return -errno.ENOSYS;
      return -errno.EINVAL;
    }
    function readItimervalMs(ptr) {
      checkRange(ptr, ITIMERVAL_SIZE);
      const dv = view();
      const field = (off) => dv.getInt32(asU32(ptr) + off, true);
      return {
        intervalMs: field(0) * 1e3 + field(4) / 1e3,
        valueMs: field(8) * 1e3 + field(12) / 1e3
      };
    }
    function writeTimevalMs(ptr, off, ms) {
      const dv = view();
      const total = Number.isFinite(ms) ? Math.max(0, Math.round(ms)) : 0;
      dv.setInt32(asU32(ptr) + off, Math.floor(total / 1e3) | 0, true);
      dv.setInt32(asU32(ptr) + off + 4, total % 1e3 * 1e3, true);
    }
    function writeItimervalMs(ptr, intervalMs, remainingMs) {
      checkRange(ptr, ITIMERVAL_SIZE);
      writeTimevalMs(ptr, 0, intervalMs);
      writeTimevalMs(ptr, 8, remainingMs);
    }
    function sysSetitimer(which, newPtr, oldPtr) {
      const bad = timerWhich(which);
      if (bad < 0) return bad;
      if (asU32(newPtr) === 0) return -errno.EFAULT;
      const next = readItimervalMs(newPtr);
      if (asU32(oldPtr) !== 0) checkRange(oldPtr, ITIMERVAL_SIZE);
      const previous = proc.itimerReal;
      const previousInterval = previous ? previous.interval : 0;
      const previousRemaining = timerRemainingMs(proc);
      timerSet(proc, next.valueMs, next.intervalMs);
      if (asU32(oldPtr) !== 0) {
        writeItimervalMs(oldPtr, previousInterval, previousRemaining);
      }
      return 0;
    }
    function sysGetitimer(which, curPtr) {
      const bad = timerWhich(which);
      if (bad < 0) return bad;
      const timer = proc.itimerReal;
      writeItimervalMs(
        curPtr,
        timer ? timer.interval : 0,
        timerRemainingMs(proc)
      );
      return 0;
    }
    function fireDueTimers() {
      if (!host || !host.processes || host.processes.size === 0) return 0;
      const now = Date.now();
      let mine = 0;
      for (const p of host.processes.values()) {
        const t = p.itimerReal;
        if (!t || !t.deadline || now < t.deadline) continue;
        if (p.state === "done" || p.state === "replaced" || p.exitCode !== null) {
          t.deadline = 0;
          t.interval = 0;
          continue;
        }
        if (t.interval > 0) {
          let next = t.deadline;
          while (next <= now) next += t.interval;
          t.deadline = next;
        } else {
          t.deadline = 0;
        }
        t.expiries += 1;
        if (p === proc) {
          if (sysSignalSend(SIGALRM, proc.pid, 0) === 0) mine += 1;
        } else {
          p.pendingSignals.add(SIGALRM);
        }
      }
      return mine;
    }
    function sysUname(ptr) {
      checkRange(ptr, UTSNAME_SIZE);
      const buf = import_buffer.Buffer.alloc(UTSNAME_SIZE);
      const fields = ["Linux", "wasm-linux", KERNEL_VERSION, "#1 SMP wasm-linux", "wasm32", ""];
      fields.forEach((field, index) => buf.write(field, index * 65, 64, "utf8"));
      putBytes(ptr, buf);
      return 0;
    }
    function sysSysinfo(ptr) {
      checkRange(ptr, SYSINFO_SIZE);
      const info = procfs.info();
      const dv = view();
      const u32 = (off, value) => dv.setUint32(asU32(ptr) + off, value >>> 0, true);
      u32(0, Math.floor(info.uptimeSec));
      for (let i = 0; i < 3; i++) {
        u32(4 + i * 4, Math.floor(info.loads[i] * 65536));
      }
      u32(16, info.totalBytes);
      u32(20, info.freeBytes);
      u32(24, 0);
      u32(28, 0);
      u32(32, 0);
      u32(36, 0);
      dv.setUint16(asU32(ptr) + 40, info.procs & 65535, true);
      dv.setUint16(asU32(ptr) + 42, 0, true);
      u32(44, 0);
      u32(48, 0);
      u32(52, 1);
      return 0;
    }
    function klogRead(bufPtr, len) {
      len = asI32(len);
      if (len < 0) return -errno.EINVAL;
      const data = import_buffer.Buffer.from(klog.text, "utf8");
      const n = Math.min(data.length, len);
      if (n === 0) return 0;
      if (asU32(bufPtr) === 0) return -errno.EFAULT;
      putBytes(bufPtr, data.subarray(0, n));
      return n;
    }
    function sysSyslog(type, bufPtr, len) {
      type = asI32(type);
      len = asI32(len);
      switch (type) {
        case 0:
          return 0;
        case 1:
          return -errno.EPERM;
        case 2:
          if (klogBytes() === 0) return -errno.EAGAIN;
          return klogRead(bufPtr, len);
        case 3:
          return klogRead(bufPtr, len);
        case 4: {
          const n = klogRead(bufPtr, len);
          if (n >= 0) klog.text = "";
          return n;
        }
        case 5:
          klog.text = "";
          return 0;
        case 6:
        // SYSLOG_ACTION_CONSOLE_OFF
        case 7:
          return -errno.ENOSYS;
        // no console device is modeled
        case 8: {
          const level = asI32(len);
          if (level < 1 || level > 8) return -errno.EINVAL;
          return -errno.ENOSYS;
        }
        case 9:
        // SYSLOG_ACTION_SIZE_UNREAD (no per-reader cursor here)
        case 10:
          return klogBytes();
        case 11:
          return -errno.ENOSYS;
        default:
          return -errno.EINVAL;
      }
    }
    function sysGetrandom(ptr, len, flags) {
      len = asI32(len);
      if (len < 0) return -errno.EINVAL;
      checkRange(ptr, len);
      if (len === 0) return 0;
      putBytes(ptr, crypto_shim_default.randomBytes(len));
      return len;
    }
    const INFINITY64 = 0xffffffffffffffffn;
    const RLIMITS = /* @__PURE__ */ new Map([
      [0, INFINITY64],
      // CPU
      [1, INFINITY64],
      // FSIZE
      [2, 8n * 1024n * 1024n],
      // DATA
      [3, 8n * 1024n * 1024n],
      // STACK
      [4, INFINITY64],
      // CORE
      [5, INFINITY64],
      // RSS
      [6, 1024n],
      // NPROC
      [7, 1024n],
      // NOFILE
      [8, 64n * 1024n],
      // MEMLOCK
      [9, 8n * 1024n * 1024n]
      // AS
    ]);
    function sysPrlimit64(pid, resource, newPtr, oldPtr) {
      if (newPtr !== 0 && newPtr !== null) {
      }
      if (!oldPtr) return 0;
      checkRange(oldPtr, RLIMIT64_SIZE);
      const limit = RLIMITS.get(asI32(resource)) ?? INFINITY64;
      const dv = view();
      dv.setBigUint64(asU32(oldPtr), limit, true);
      dv.setBigUint64(asU32(oldPtr) + 8, limit, true);
      return 0;
    }
    function isTtyHostFd(hostFd) {
      if (hostFd === 0) return process.stdin.isTTY === true;
      if (hostFd === 1) return process.stdout.isTTY === true;
      if (hostFd === 2) return process.stderr.isTTY === true;
      return false;
    }
    function fdAvailableBytes(fd) {
      const desc = vfs2._get(asI32(fd));
      if (desc.kind === "pipe") {
        return desc.endpoint === "read" ? desc.pipe.data.length : 0;
      }
      if (desc.kind === "socket" || desc.kind === "pty") return desc.rpipe.data.length;
      if (desc.kind === "inet") return desc.sock.shutRD ? 0 : desc.sock.bytes;
      if (desc.kind === "icmp") return desc.shutRD ? 0 : desc.bytes;
      if (desc.kind === "ninet") return null;
      if (desc.kind === "dev") {
        return (desc.flags & 3) === 1 ? 0 : 1;
      }
      if (desc.kind === "std") {
        if (desc.hostFd !== 0) return null;
        if (typeof fs_shim_default.fdAvailableBytesSync === "function") {
          try {
            const available = fs_shim_default.fdAvailableBytesSync(desc.hostFd);
            if (typeof available === "number" && available >= 0) return available;
          } catch {
          }
        }
        return null;
      }
      if (desc.kind !== "file") return null;
      const acc = desc.flags & 3;
      if (acc === 1) return 0;
      try {
        const size = fs_shim_default.fstatSync(desc.hostFd, { bigint: true }).size;
        const left = size - BigInt(desc.position);
        if (left <= 0n) return 0;
        return Number(left > BigInt(2147483647) ? 2147483647 : left);
      } catch {
        return null;
      }
    }
    function fdWritable(fd) {
      const desc = vfs2._get(asI32(fd));
      if (desc.kind === "pipe") {
        return desc.endpoint === "write" && pipeEndCount(desc.pipe, "read") > 0;
      }
      if (desc.kind === "socket" || desc.kind === "pty") {
        return pipeEndCount(desc.wpipe, "read") > 0;
      }
      if (desc.kind === "inet") return !desc.sock.shutWR;
      if (desc.kind === "icmp") return !desc.shutWR;
      if (desc.kind === "ninet") return !desc.shutWR;
      if (desc.kind === "dev") return (desc.flags & 3) !== 0;
      if (desc.kind === "std") return desc.hostFd === 1 || desc.hostFd === 2;
      return desc.kind === "file";
    }
    function defaultTermios() {
      const buf = import_buffer.Buffer.alloc(TERMIOS_SIZE);
      buf.writeUInt32LE(256 | 1024, 0);
      buf.writeUInt32LE(1 | 4, 4);
      buf.writeUInt32LE(48 | 128, 8);
      buf.writeUInt32LE(1 | 2 | 8 | 16 | 32 | 512 | 2048, 12);
      buf[17 + 0] = 3;
      buf[17 + 4] = 4;
      buf[17 + 6] = 1;
      buf.writeUInt32LE(15, 52);
      buf.writeUInt32LE(15, 56);
      return buf;
    }
    function ioctlWinsize() {
      const buf = import_buffer.Buffer.alloc(WINSIZE_SIZE);
      const cols = Number(process.stdout.columns) || 80;
      const rows = Number(process.stdout.rows) || 24;
      buf.writeUInt16LE(rows, 0);
      buf.writeUInt16LE(cols, 2);
      return buf;
    }
    function putI32(ptr, value) {
      const buf = import_buffer.Buffer.alloc(4);
      buf.writeInt32LE(value | 0, 0);
      putBytes(ptr, buf);
    }
    function ifNameAt(ptr) {
      const raw = getBytes(ptr, IFNAMSIZ);
      const end = raw.indexOf(0);
      return raw.toString("latin1", 0, end < 0 ? raw.length : end);
    }
    function sysIfIoctl(request, ptr) {
      const base = asU32(ptr);
      if (request === SIOCGIFCONF) {
        if (!base) return -errno.EFAULT;
        const cap = getI32(base);
        if (cap < 0) return -errno.EINVAL;
        let used = 0;
        if (cap >= IFREQ_SIZE) {
          const bufPtr = getU32(base + 4);
          if (!bufPtr) return -errno.EFAULT;
          checkRange(bufPtr, IFREQ_SIZE);
          const req = import_buffer.Buffer.alloc(IFREQ_SIZE);
          req.write(LO_IFNAME, 0, "latin1");
          sockaddrIn(IN_ADDR_LOOPBACK, 0).copy(req, IFNAMSIZ);
          putBytes(bufPtr, req);
          used = IFREQ_SIZE;
        }
        putI32(base, used);
        return 0;
      }
      if (!base) return -errno.EFAULT;
      if (ifNameAt(base) !== LO_IFNAME) return -errno.ENODEV;
      const union = base + IFNAMSIZ;
      switch (request) {
        case SIOCGIFFLAGS: {
          const buf = import_buffer.Buffer.alloc(2);
          buf.writeInt16LE(LO_IFACE_FLAGS, 0);
          putBytes(union, buf);
          return 0;
        }
        case SIOCGIFADDR:
        case SIOCGIFDSTADDR:
          putBytes(union, sockaddrIn(IN_ADDR_LOOPBACK, 0));
          return 0;
        case SIOCGIFBRDADDR:
          putBytes(union, sockaddrIn(IN_ADDR_ANY, 0));
          return 0;
        case SIOCGIFNETMASK:
          putBytes(union, sockaddrIn(LO_NETMASK, 0));
          return 0;
        case SIOCGIFHWADDR: {
          const sa = import_buffer.Buffer.alloc(SOCKADDR_IN_SIZE);
          sa.writeUInt16LE(ARPHRD_LOOPBACK, 0);
          putBytes(union, sa);
          return 0;
        }
        case SIOCGIFMETRIC:
          putI32(union, 0);
          return 0;
        case SIOCGIFMTU:
          putI32(union, LO_MTU);
          return 0;
        case SIOCGIFTXQLEN:
          putI32(union, LO_TXQLEN);
          return 0;
        case SIOCGIFMAP:
          putBytes(union, import_buffer.Buffer.alloc(IFMAP_SIZE));
          return 0;
        default:
          return -errno.ENOTTY;
      }
    }
    function sysIoctl(fd, request, ptr) {
      fd = asI32(fd);
      request = asU32(request);
      const desc = vfs2._get(fd);
      const ptyDesc = desc.kind === "pty" ? desc : null;
      const hostFd = desc.kind === "std" ? desc.hostFd : -1;
      if ((desc.kind === "inet" || desc.kind === "ninet") && IF_IOCTLS.has(request)) {
        return sysIfIoctl(request, ptr);
      }
      switch (request) {
        case TCGETS: {
          if (ptyDesc) {
            putBytes(ptr, ptyDesc.tty.termios);
            return 0;
          }
          if (!isTtyHostFd(hostFd)) return -errno.ENOTTY;
          putBytes(ptr, defaultTermios());
          return 0;
        }
        case TCSETS:
        case TCSETSW:
        case TCSETSF: {
          if (!ptyDesc) return -errno.ENOTTY;
          checkRange(ptr, TERMIOS_SIZE);
          ptyDesc.tty.termios = import_buffer.Buffer.from(getBytes(ptr, TERMIOS_SIZE));
          if (request === TCSETSF) {
            ptyDesc.tty.pending = import_buffer.Buffer.alloc(0);
            ptyDesc.tty.a2b.data = import_buffer.Buffer.alloc(0);
          }
          return 0;
        }
        case TIOCGWINSZ: {
          if (ptyDesc) {
            putBytes(ptr, ptyDesc.tty.winsize);
            return 0;
          }
          if (!isTtyHostFd(hostFd)) return -errno.ENOTTY;
          putBytes(ptr, ioctlWinsize());
          return 0;
        }
        case TIOCSWINSZ: {
          if (!ptyDesc) return -errno.ENOTTY;
          checkRange(ptr, WINSIZE_SIZE);
          ptyDesc.tty.winsize = import_buffer.Buffer.from(getBytes(ptr, WINSIZE_SIZE));
          return 0;
        }
        case FIONREAD: {
          const available = fdAvailableBytes(fd) ?? 0;
          const buf = import_buffer.Buffer.alloc(4);
          buf.writeInt32LE(available, 0);
          putBytes(ptr, buf);
          return 0;
        }
        default:
          return -errno.ENOTTY;
      }
    }
    function sysFcntl(fd, cmd, arg) {
      fd = asI32(fd);
      cmd = asI32(cmd);
      arg = asI32(arg);
      switch (cmd) {
        case 0:
          return vfs2.dupAtLeast(fd, arg);
        case 1:
          return vfs2.getFdFlags(fd);
        case 2:
          return vfs2.setFdFlags(fd, arg);
        case 3: {
          if (isPipeFd(fd) || vfs2._get(fd).kind === "icmp") {
            const desc = vfs2._get(fd);
            const base = desc.kind === "socket" || desc.kind === "pty" || desc.kind === "inet" || desc.kind === "icmp" ? openFlags.RDWR : desc.endpoint === "read" ? openFlags.RDONLY : openFlags.WRONLY;
            return base | (desc.statusFlags ?? 0) | (desc.nonblock ? openFlags.NONBLOCK : 0);
          }
          return vfs2.flagsOf(fd);
        }
        case 4:
          if (isPipeFd(fd) || vfs2._get(fd).kind === "icmp") {
            vfs2._get(fd).statusFlags = arg & ~openFlags.ACCMODE;
            return 0;
          }
          return vfs2.setStatusFlags(fd, arg);
        case 1030:
          return vfs2.dupAtLeast(fd, arg);
        default:
          return -errno.EINVAL;
      }
    }
    function sleepMs(ms) {
      if (!(ms > 0)) return;
      const capped = Math.min(ms, 5e3);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, capped);
    }
    function readTimespecAt(ptr, is64) {
      if (!ptr) return null;
      const p = asU32(ptr);
      if (is64) {
        checkRange(p, TIMESPEC64_SIZE);
        const dv = view();
        return [Number(dv.getBigInt64(p, true)), Number(dv.getBigInt64(p + 8, true))];
      }
      checkRange(p, TIMESPEC32_SIZE);
      return [getI32(p), getI32(p + 4)];
    }
    function sysPpoll(fdsPtr, nfds, timeoutPtr, sigmask, sigsetsize, is64) {
      nfds = asI32(nfds);
      if (nfds < 0 || nfds > 4096) return -errno.EINVAL;
      checkRange(fdsPtr, nfds * POLLFD_SIZE);
      function scan() {
        let ready2 = 0;
        for (let i = 0; i < nfds; i++) {
          const base = asU32(fdsPtr) + i * POLLFD_SIZE;
          const fd = view().getInt32(base, true);
          const events = view().getInt16(base + 4, true);
          let revents = 0;
          if (fd >= 0) {
            if (!vfs2.hasFd(fd)) {
              revents = POLLNVAL;
            } else {
              const readMask = POLLIN | POLLPRI | POLLRDNORM;
              const writeMask = POLLOUT | POLLWRNORM;
              const desc = vfs2._get(asI32(fd));
              if (desc.kind === "ninet") {
                revents = netPollFd(desc, events, 0) & (events | POLLERR | POLLHUP | POLLNVAL);
              } else {
                const available = fdAvailableBytes(fd);
                if (events & readMask && available !== null && available > 0) {
                  revents |= events & readMask;
                }
                if (isPipeFd(fd)) {
                  const d = desc;
                  if (d.kind === "inet") {
                    if (d.sock.shutRD) revents |= POLLIN;
                  } else if (d.kind === "socket") {
                    if (pipeEndCount(d.rpipe, "write") === 0) revents |= POLLIN | POLLHUP;
                    if (pipeEndCount(d.wpipe, "read") === 0) revents |= POLLHUP;
                  } else {
                    if (d.endpoint === "read" && pipeEndCount(d.pipe, "write") === 0) {
                      revents |= POLLIN | POLLHUP;
                    }
                    if (d.endpoint === "write" && pipeEndCount(d.pipe, "read") === 0) {
                      revents |= POLLHUP;
                    }
                  }
                }
                if (events & writeMask && fdWritable(fd)) {
                  revents |= events & writeMask;
                }
              }
            }
          }
          view().setInt16(base + 6, revents, true);
          if (revents) ready2++;
        }
        return ready2;
      }
      let ready = scan();
      if (ready === 0 && host.runnable.length) {
        pump();
        ready = scan();
      }
      let waitedOnBridge = false;
      if (ready === 0 && net) {
        const watched = [];
        for (let i = 0; i < nfds; i++) {
          const base = asU32(fdsPtr) + i * POLLFD_SIZE;
          const fd = view().getInt32(base, true);
          const events = view().getInt16(base + 4, true);
          if (fd < 0 || events === 0 || !vfs2.hasFd(fd)) continue;
          if (vfs2._get(fd).kind !== "ninet") continue;
          watched.push({ fd, events });
        }
        if (watched.length) {
          waitedOnBridge = true;
          const ts = readTimespecAt(timeoutPtr, is64);
          const timeoutMs = ts ? Math.max(0, ts[0] * 1e3 + ts[1] / 1e6) : null;
          const deadline = timeoutMs === null ? Infinity : Date.now() + timeoutMs;
          for (; ; ) {
            const remaining = deadline === Infinity ? NET_POLL_SLICE_MS : Math.max(0, deadline - Date.now());
            if (remaining === 0) break;
            const slice = Math.min(NET_POLL_SLICE_MS, remaining);
            for (const item of watched) {
              if (!vfs2.hasFd(item.fd)) break;
              if (netPollFd(vfs2._get(item.fd), item.events, slice)) break;
            }
            ready = scan();
            if (ready > 0) break;
            if (host.runnable.length) {
              pump();
              ready = scan();
              if (ready > 0) break;
            }
            if (deadline !== Infinity && Date.now() >= deadline) break;
            if (!watched.some((item) => vfs2.hasFd(item.fd))) break;
          }
        }
      }
      if (ready === 0 && !waitedOnBridge) {
        const ts = readTimespecAt(timeoutPtr, is64);
        if (ts) sleepMs(ts[0] * 1e3 + ts[1] / 1e6);
      }
      return ready;
    }
    function readTimesPair(ptr, is64) {
      if (!ptr) return null;
      const p = asU32(ptr);
      if (is64) {
        checkRange(p, 32);
        const dv = view();
        const result = [];
        for (let i = 0; i < 2; i++) {
          const sec = Number(dv.getBigInt64(p + i * 16, true));
          const nsec = Number(dv.getBigInt64(p + i * 16 + 8, true));
          result.push([sec, nsec]);
        }
        return result;
      }
      checkRange(p, 16);
      return [
        [getI32(p), getI32(p + 4)],
        [getI32(p + 8), getI32(p + 12)]
      ];
    }
    function sysUtimensat(dirfd, pathPtr, timesPtr, flags, is64) {
      const raw = pathPtr === 0 ? null : readGuestString(pathPtr);
      const times = readTimesPair(timesPtr, is64);
      return vfs2.utimensat(asI32(dirfd), raw, times, asI32(flags));
    }
    function joinLoHi(low, high) {
      return BigInt(asI32(high)) << 32n | BigInt(asU32(low));
    }
    function sysWasmGetArgs(ptr, cap) {
      ptr = asU32(ptr);
      cap = asI32(cap);
      const HEADER = 20;
      if (cap < HEADER) return -errno.E2BIG;
      const envEntries = Object.entries(guestEnv2).map(([k, v]) => `${k}=${v}`);
      let cursor = ptr + HEADER;
      const argvArray = cursor;
      cursor += 4 * (argv2.length + 1);
      const envArray = cursor;
      cursor += 4 * (envEntries.length + 1);
      const stringsStart = cursor;
      const strings = [...argv2, ...envEntries].map((s) => textEncoder.encode(s));
      const stringsBytes = strings.reduce((n2, b) => n2 + b.length + 1, 0);
      const total = stringsStart - ptr + stringsBytes;
      if (total > cap || ptr + total > byteLength()) return -errno.E2BIG;
      const dv = view();
      dv.setInt32(ptr + 0, total, true);
      dv.setInt32(ptr + 4, envEntries.length, true);
      dv.setInt32(ptr + 8, argv2.length, true);
      dv.setInt32(ptr + 12, argvArray, true);
      dv.setInt32(ptr + 16, envArray, true);
      let offset = stringsStart;
      let n = 0;
      const putString = (bytes3) => {
        new Uint8Array(memory().buffer, offset, bytes3.length).set(bytes3);
        offset += bytes3.length;
        new Uint8Array(memory().buffer, offset, 1)[0] = 0;
        offset += 1;
      };
      for (let i = 0; i < argv2.length; i++) {
        dv.setInt32(argvArray + i * 4, offset, true);
        putString(strings[n++]);
      }
      dv.setInt32(argvArray + argv2.length * 4, 0, true);
      for (let i = 0; i < envEntries.length; i++) {
        dv.setInt32(envArray + i * 4, offset, true);
        putString(strings[n++]);
      }
      dv.setInt32(envArray + envEntries.length * 4, 0, true);
      return 0;
    }
    function sysExecve(pathPtr, argvPtr, envpPtr) {
      const req = {
        path: readGuestString(pathPtr),
        argv: readPtrArray(argvPtr),
        envp: readPtrArray(envpPtr)
      };
      throw new ExecRequest(req);
    }
    function sysWait4(pid, statusPtr, options2, rusage) {
      return sysWaitStatus(proc, pid, statusPtr, options2);
    }
    function signalHandlerIndex() {
      if (!proc.signalTableExport) return null;
      try {
        return instance?.exports?.[proc.signalTableExport.name] ?? null;
      } catch {
        return null;
      }
    }
    function storeDisposition(sig, kind, index, flags, mask) {
      if (!sigNumberValid(sig) || (kind < 0 || kind > 2)) return -errno.EINVAL;
      if (!sigCatchable(sig) && kind !== 0) return -errno.EINVAL;
      if ((asU32(flags) & ~SA_SUPPORTED) !== 0) return -errno.EINVAL;
      if (kind === 0) proc.signalTable.delete(sig);
      else proc.signalTable.set(sig, {
        kind,
        index: asU32(index),
        flags: asU32(flags),
        mask: asU32(mask)
      });
      return 0;
    }
    function sysExplicitSigaction(sig, kind, index, flags, mask) {
      return storeDisposition(sig, asI32(kind), asU32(index), asU32(flags), asU32(mask));
    }
    function sysGetSigaction(sig, outPtr) {
      if (!sigNumberValid(sig)) return -errno.EINVAL;
      checkRange(outPtr, 16);
      const act = proc.signalTable.get(sig);
      const dv = view();
      dv.setUint32(asU32(outPtr), act?.kind ?? 0, true);
      dv.setUint32(asU32(outPtr) + 4, act?.index ?? 0, true);
      dv.setUint32(asU32(outPtr) + 8, act?.flags ?? 0, true);
      dv.setUint32(asU32(outPtr) + 12, act?.mask ?? 0, true);
      return 0;
    }
    function sysRtSigaction(sig, actPtr, oldPtr, sigsetSize) {
      sig = asI32(sig);
      if (!sigCatchable(sig) || asU32(sigsetSize) !== SIGSET_KERNEL_SIZE) return -errno.EINVAL;
      checkRange(actPtr, KSIGACTION_SIZE);
      if (oldPtr) {
        checkRange(oldPtr, KSIGACTION_SIZE);
        const old = proc.signalTable.get(sig);
        const dv2 = view();
        dv2.setUint32(asU32(oldPtr), old ? asU32(old.index) : 0, true);
        dv2.setUint32(asU32(oldPtr) + KSIGACTION_FLAGS, old?.flags ?? 0, true);
        dv2.setUint32(asU32(oldPtr) + KSIGACTION_MASK, old?.mask ?? 0, true);
      }
      if (!actPtr) return 0;
      const dv = view();
      const handler = dv.getUint32(asU32(actPtr), true);
      const flags = dv.getUint32(asU32(actPtr) + KSIGACTION_FLAGS, true);
      const mask = dv.getUint32(asU32(actPtr) + KSIGACTION_MASK, true);
      const kind = handler === 0 ? 0 : handler === 1 ? 1 : 2;
      return storeDisposition(sig, kind, handler, flags, mask);
    }
    function deliverPending() {
      for (const sig of [...proc.pendingSignals].sort((a, b) => a - b)) {
        if ((proc.signalMask & 1n << BigInt(sig - 1)) !== 0n) continue;
        proc.pendingSignals.delete(sig);
        deliverSignal(sig);
        return;
      }
    }
    function pendingDeliverable() {
      for (const sig of proc.pendingSignals) {
        if ((proc.signalMask & 1n << BigInt(sig - 1)) === 0n) return true;
      }
      return false;
    }
    function sysRtSigsuspend(setPtr, sigsetSize) {
      if (asU32(sigsetSize) !== SIGSET_KERNEL_SIZE) return -errno.EINVAL;
      if (!setPtr) return -errno.EFAULT;
      checkRange(setPtr, SIGSET_KERNEL_SIZE);
      const dv = view();
      const set = BigInt(dv.getUint32(asU32(setPtr), true)) | BigInt(dv.getUint32(asU32(setPtr) + 4, true)) << 32n;
      if (!proc.sigSuspend) proc.sigSuspend = { restore: proc.signalMask };
      proc.signalMask = set;
      if (pendingDeliverable()) {
        const restore = proc.sigSuspend.restore;
        proc.sigSuspend = null;
        proc.signalMask = restore;
        deliverPending();
        return -errno.EINTR;
      }
      if (!asyncify) {
        const restore = proc.sigSuspend.restore;
        proc.sigSuspend = null;
        proc.signalMask = restore;
        return -errno.ENOSYS;
      }
      proc.ex.asyncify_start_unwind(proc.asyncBuf);
      return -errno.EAGAIN;
    }
    function sysRtSigprocmask(how, setPtr, oldPtr, sigsetSize) {
      how = asI32(how);
      if (how !== 0 && how !== 1 && how !== 2) return -errno.EINVAL;
      if (asU32(sigsetSize) !== SIGSET_KERNEL_SIZE) return -errno.EINVAL;
      if (oldPtr) {
        checkRange(oldPtr, SIGSET_KERNEL_SIZE);
        view().setUint32(asU32(oldPtr), Number(proc.signalMask & 0xffffffffn), true);
        view().setUint32(asU32(oldPtr) + 4, Number(proc.signalMask >> 32n & 0xffffffffn), true);
      }
      if (!setPtr) return 0;
      checkRange(setPtr, SIGSET_KERNEL_SIZE);
      const dv = view();
      const bits = BigInt(dv.getUint32(asU32(setPtr), true)) | BigInt(dv.getUint32(asU32(setPtr) + 4, true)) << 32n;
      if (how === 0) proc.signalMask |= bits;
      else if (how === 1) proc.signalMask &= ~bits;
      else proc.signalMask = bits;
      deliverPending();
      return 0;
    }
    function defaultActionKind(sig) {
      if (sig === 17 || sig === 18 || sig === 23 || sig === 28) return "ignore";
      if (sig === 20 || sig === 21 || sig === 22 || sig === 24 || sig === 26) {
        return "unsupported";
      }
      return "terminate";
    }
    function defaultSignalAction(sig) {
      const kind = defaultActionKind(sig);
      if (kind === "ignore") return 0;
      if (kind === "unsupported") return -errno.EINVAL;
      throw new SignalTermination(sig & 127);
    }
    function signalFrame() {
      if (proc.signalFrame) return proc.signalFrame;
      const highest = Math.max(
        byteLength(),
        brkCeiling,
        brkPointer,
        mmapNext,
        proc.asyncBuf ? proc.asyncBuf + ASYNCIFY_SCRATCH : 0
      );
      const siginfoPtr = alignPage(highest) + 4096;
      const ucPtr = siginfoPtr + SIGINFO_SIZE;
      const sp = alignPage(ucPtr + UCONTEXT_SIZE) + 64 * 1024;
      if (sp > 2147483647) return null;
      const mem = memory();
      if (sp > mem.buffer.byteLength) {
        try {
          mem.grow(Math.ceil((sp - mem.buffer.byteLength) / PAGE_SIZE));
        } catch {
          return null;
        }
      }
      proc.signalFrame = { siginfoPtr, ucPtr, sp };
      return proc.signalFrame;
    }
    function deliverSignal(sig) {
      const entry = proc.signalTable.get(sig);
      if (!entry || entry.kind === 0) return defaultSignalAction(sig);
      if (entry.kind === 1) return 0;
      const table = signalHandlerIndex();
      if (!table) return -errno.EINVAL;
      if (entry.index >= table.length || typeof table.get(entry.index) !== "function") {
        return -errno.EINVAL;
      }
      if (entry.flags & SA_RESETHAND) proc.signalTable.delete(sig);
      const frame = signalFrame();
      if (!frame) return -errno.ENOMEM;
      const mem = memory();
      new Uint8Array(mem.buffer, frame.siginfoPtr, SIGINFO_SIZE + UCONTEXT_SIZE).fill(0);
      const dv = new DataView(mem.buffer);
      dv.setInt32(frame.siginfoPtr, sig, true);
      dv.setInt32(frame.siginfoPtr + 4, 0, true);
      dv.setInt32(frame.siginfoPtr + 8, SI_USER, true);
      dv.setInt32(frame.siginfoPtr + 12, proc.pid, true);
      dv.setInt32(frame.siginfoPtr + 16, 0, true);
      const block = proc.signalMask | 1n << BigInt(sig - 1);
      if (!(entry.flags & SA_NODEFER)) {
        dv.setUint32(frame.ucPtr + UC_SIGMASK, Number(block & 0xffffffffn), true);
        dv.setUint32(frame.ucPtr + UC_SIGMASK + 4, Number(block >> 32n & 0xffffffffn), true);
      }
      const spGlobal = instance.exports.__stack_pointer;
      const spBefore = spGlobal?.value ?? 0;
      const prevMask = proc.signalMask;
      if (!(entry.flags & SA_NODEFER)) proc.signalMask = block;
      try {
        if (spGlobal) spGlobal.value = frame.sp;
        const fn = table.get(entry.index);
        fn(sig, frame.siginfoPtr, frame.ucPtr);
      } catch (err) {
        if (sig === 2 && err instanceof WebAssembly.RuntimeError && /unreachable/.test(String(err.message))) {
          proc.signalResumeRead = true;
          return 0;
        }
        throw err;
      } finally {
        if (spGlobal) spGlobal.value = spBefore;
        proc.signalMask = prevMask;
      }
      return 0;
    }
    function liveProcessOf(pid) {
      const target = host.processes.get(pid);
      if (!target || target === proc) return null;
      if (target.state === "done" || target.state === "replaced") return null;
      if (target.exitCode !== null) return null;
      return target;
    }
    function signalOtherProcess(target, sig) {
      if (target.state === "running") return -errno.EPERM;
      const entry = target.signalTable.get(sig);
      if (sig !== 9 && entry && entry.kind === 1) return 0;
      if (sig !== 9 && entry && entry.kind === 2) {
        target.pendingSignals.add(sig);
        unparkForSignal(target);
        return 0;
      }
      const kind = defaultActionKind(sig);
      if (kind === "ignore") return 0;
      if (kind === "unsupported") return -errno.EINVAL;
      return terminateProcess(target, sig) ? 0 : -errno.ESRCH;
    }
    function terminateProcess(target, signal) {
      if (!target || target.state === "running") return false;
      if (target.state === "done" || target.state === "replaced") return false;
      target.exitCode = target.exitCode ?? 0;
      target.termSignal = signal;
      target.state = "done";
      target.pendingSignals.clear();
      target.blockedOn = null;
      sigSuspendWaiters.delete(target);
      wakeWaiters(target);
      notifyParentExited(target);
      clearProcessFds(target.vfs);
      return true;
    }
    function unparkForSignal(target) {
      if (target.state !== "blocked") return false;
      const snapshot = target.pipeBlockSnapshot ?? target.inetBlockSnapshot ?? target.waitSnapshot ?? target.sigSuspendSnapshot;
      if (!snapshot) return false;
      const on = target.blockedOn;
      if (on && on.blocked instanceof Set) on.blocked.delete(target);
      else if (on && on.waiters instanceof Set) on.waiters.delete(target);
      sigSuspendWaiters.delete(target);
      target.blockedOn = null;
      target.pipeBlockSnapshot = null;
      target.inetBlockSnapshot = null;
      target.waitSnapshot = null;
      target.sigSuspendSnapshot = null;
      target.snapshot = snapshot;
      queueProcess(target);
      return true;
    }
    function sysSignalSend(sig, pid, targtid) {
      sig = asI32(sig);
      pid = asI32(pid);
      targtid = asI32(targtid);
      if (sig === 0) {
        if (pid === KILL_PROCESS_GROUP || pid === KILL_PROCESS_GROUP_ALL) return -errno.ESRCH;
        if (targtid !== void 0 && targtid !== 0 && targtid !== proc.pid) return -errno.ESRCH;
        if (pid === 0 || pid === proc.pid) return 0;
        return liveProcessOf(pid) ? 0 : -errno.ESRCH;
      }
      if (!sigNumberValid(sig)) return -errno.EINVAL;
      const self2 = proc.pid;
      if (pid === KILL_PROCESS_GROUP || pid === KILL_PROCESS_GROUP_ALL || targtid !== void 0 && targtid !== 0 && targtid !== self2) {
        return -errno.ESRCH;
      }
      if (pid !== 0 && pid !== self2) {
        const target = liveProcessOf(pid);
        if (!target) return -errno.ESRCH;
        return signalOtherProcess(target, sig);
      }
      if (sig === 9 || sig === 19) return defaultSignalAction(sig);
      const entry = proc.signalTable.get(sig);
      if ((!entry || entry.kind === 0) && sig === 9) return defaultSignalAction(sig);
      const sigBit = 1n << BigInt(sig - 1);
      if ((proc.signalMask & sigBit) !== 0n) {
        proc.pendingSignals.add(sig);
        return 0;
      }
      return deliverSignal(sig);
    }
    function sysBrk(addr) {
      addr = asU32(addr);
      if (addr === 0) return asI32(brkPointer);
      if (!brkPointer) return -errno.ENOSYS;
      if (addr < heapBase) return -errno.ENOMEM;
      if (mmapArena && addr > mmapArena) return -errno.ENOMEM;
      if (brkLimit && addr > brkLimit) return -errno.ENOMEM;
      const mem = memory();
      if (addr > mem.buffer.byteLength) {
        const pages = Math.ceil((addr - mem.buffer.byteLength) / PAGE_SIZE);
        try {
          mem.grow(pages);
        } catch {
          return -errno.ENOMEM;
        }
      }
      brkPointer = addr;
      brkCeiling = Math.max(brkCeiling, addr);
      if (addr > heapBase) proc.brkBytes = Math.max(proc.brkBytes, addr - heapBase);
      return asI32(brkPointer);
    }
    const MAX_GUEST_ADDR = 4294967296;
    function alignPage(value) {
      return Math.ceil(value / PAGE_SIZE) * PAGE_SIZE;
    }
    function initMmapArena() {
      if (mmapArena) return;
      const occupied = Math.max(
        byteLength(),
        brkCeiling,
        brkPointer,
        fallbackThreadArea ? fallbackThreadArea + PAGE_SIZE : 0,
        heapBase
      );
      mmapArena = alignPage(occupied);
      mmapNext = mmapArena;
    }
    function mappingEnd(m) {
      return m.start + m.pages * PAGE_SIZE;
    }
    function sortedMappings() {
      return [...mappings.values()].sort((a, b) => a.start - b.start);
    }
    function isMapped(start2, end) {
      let covered = start2;
      for (const m of sortedMappings()) {
        if (m.start > covered) return false;
        const stop = Math.min(mappingEnd(m), end);
        if (stop > covered) covered = stop;
        if (covered >= end) return true;
      }
      return false;
    }
    function splitMappings(start2, end) {
      const next = [];
      for (const m of mappings.values()) {
        const mEnd = mappingEnd(m);
        if (mEnd <= start2 || m.start >= end) {
          next.push(m);
          continue;
        }
        if (m.start < start2) {
          next.push({ start: m.start, pages: (start2 - m.start) / PAGE_SIZE, prot: m.prot });
        }
        const lo = Math.max(m.start, start2);
        const hi = Math.min(mEnd, end);
        next.push({ start: lo, pages: (hi - lo) / PAGE_SIZE, prot: m.prot });
        if (mEnd > end) {
          next.push({ start: end, pages: (mEnd - end) / PAGE_SIZE, prot: m.prot });
        }
      }
      mappings.clear();
      for (const m of next) mappings.set(m.start, m);
    }
    function carveMappings(start2, end) {
      splitMappings(start2, end);
      for (const m of sortedMappings()) {
        if (m.start >= start2 && mappingEnd(m) <= end) mappings.delete(m.start);
      }
    }
    function addFreeRange(start2, pages) {
      freeRanges.push({ start: start2, pages });
      freeRanges.sort((a, b) => a.start - b.start);
      const merged = [];
      for (const f of freeRanges) {
        const tail = merged[merged.length - 1];
        if (tail && tail.start + tail.pages * PAGE_SIZE === f.start) {
          tail.pages += f.pages;
        } else {
          merged.push({ ...f });
        }
      }
      freeRanges = merged;
    }
    function takeFreeRange(block, start2, pages) {
      const keep = [];
      for (const f of freeRanges) {
        if (f !== block) {
          keep.push(f);
          continue;
        }
        const fEnd = f.start + f.pages * PAGE_SIZE;
        if (f.start < start2) keep.push({ start: f.start, pages: (start2 - f.start) / PAGE_SIZE });
        if (fEnd > start2 + pages * PAGE_SIZE) {
          keep.push({
            start: start2 + pages * PAGE_SIZE,
            pages: (fEnd - start2 - pages * PAGE_SIZE) / PAGE_SIZE
          });
        }
      }
      freeRanges = keep.sort((a, b) => a.start - b.start);
    }
    function parseMappingRange(addr, length) {
      const start2 = asU32(addr);
      const size = asU32(length);
      if (size === 0 || size > 2147483647) return null;
      const pages = alignPage(size) / PAGE_SIZE;
      if (start2 % PAGE_SIZE !== 0 || pages > Math.floor((MAX_GUEST_ADDR - start2) / PAGE_SIZE)) {
        return null;
      }
      return { start: start2, pages, end: start2 + pages * PAGE_SIZE };
    }
    function sysMmap(addr, length, prot, flags, fd, offset) {
      prot = asI32(prot);
      flags = asI32(flags);
      const offsetLow = typeof offset === "bigint" ? Number(offset & 0xffffffffn) : asU32(offset);
      if (prot !== PROT_RW || flags !== MAP_ALLOWED || offsetLow !== 0) return -errno.EINVAL;
      const size = asU32(length);
      if (size > 2147483647) return -errno.ENOMEM;
      const range = parseMappingRange(addr, length);
      if (!range) return -errno.EINVAL;
      initMmapArena();
      if (mmapNext < byteLength()) mmapNext = alignPage(byteLength());
      let start2;
      let hole = null;
      if (range.start === 0) {
        hole = freeRanges.find((f) => f.pages >= range.pages) ?? null;
        start2 = hole ? hole.start : mmapNext;
      } else {
        hole = freeRanges.find(
          (f) => range.start >= f.start && range.end <= f.start + f.pages * PAGE_SIZE
        ) ?? null;
        if (range.start < mmapArena || !hole) return -errno.EINVAL;
        start2 = range.start;
      }
      const end = start2 + range.pages * PAGE_SIZE;
      if (hole) {
        takeFreeRange(hole, start2, range.pages);
      } else {
        mmapNext = end;
      }
      const mem = memory();
      if (end > mem.buffer.byteLength) {
        const growPages = Math.ceil((end - mem.buffer.byteLength) / PAGE_SIZE);
        try {
          mem.grow(growPages);
        } catch {
          return -errno.ENOMEM;
        }
      }
      new Uint8Array(memory().buffer, start2, range.pages * PAGE_SIZE).fill(0);
      mappings.set(start2, { start: start2, pages: range.pages, prot });
      if (mmapNext > mmapArena) {
        proc.mmapBytes = Math.max(proc.mmapBytes, mmapNext - mmapArena);
      }
      return asI32(start2);
    }
    function sysMunmap(addr, length) {
      const range = parseMappingRange(addr, length);
      if (!range) return -errno.EINVAL;
      if (!isMapped(range.start, range.end)) return -errno.EINVAL;
      carveMappings(range.start, range.end);
      addFreeRange(range.start, range.pages);
      return 0;
    }
    function sysMprotect(addr, length, prot) {
      prot = asI32(prot);
      const range = parseMappingRange(addr, length);
      if (!range || (prot & ~(PROT_READ | PROT_WRITE | PROT_EXEC)) !== 0) return -errno.EINVAL;
      if (!isMapped(range.start, range.end)) return -errno.ENOMEM;
      splitMappings(range.start, range.end);
      for (const m of sortedMappings()) {
        if (m.start >= range.start && mappingEnd(m) <= range.end) {
          mappings.set(m.start, { ...m, prot });
        }
      }
      return 0;
    }
    function sysSetThreadArea(ptr) {
      threadArea = asU32(ptr);
      return 0;
    }
    function getThreadArea() {
      if (threadArea) return asI32(threadArea);
      if (fallbackThreadArea) return asI32(fallbackThreadArea);
      const mem = memory();
      try {
        const oldPages = mem.grow(1);
        fallbackThreadArea = asU32(oldPages * PAGE_SIZE);
        new Uint8Array(mem.buffer, fallbackThreadArea, PAGE_SIZE).fill(0);
        if (mmapArena && fallbackThreadArea >= mmapNext) {
          mmapNext = fallbackThreadArea + PAGE_SIZE;
        }
        return asI32(fallbackThreadArea);
      } catch {
        return 0;
      }
    }
    function dispatch(nr, a1 = 0, a2 = 0, a3 = 0, a4 = 0, a5 = 0, a6 = 0) {
      switch (nr) {
        /* ---- fs / fd ---- */
        case 17:
          return sysGetcwd(a1, a2);
        case 23:
          return vfs2.dup(asI32(a1));
        case 24:
          return vfs2.dup3(asI32(a1), asI32(a2), asI32(a3));
        case 25:
          return sysFcntl(a1, a2, a3);
        case 29:
          return sysIoctl(a1, a2, a3);
        case 34:
          return vfs2.mkdirat(asI32(a1), readGuestString(a2), asI32(a3));
        case 35:
          return vfs2.unlinkat(asI32(a1), readGuestString(a2), asI32(a3));
        case 36:
          return vfs2.symlinkat(readGuestString(a1), asI32(a2), readGuestString(a3));
        case 38:
          return vfs2.renameat(asI32(a1), readGuestString(a2), asI32(a3), readGuestString(a4));
        case 32:
          return sysFlock(a1, a2);
        /* Extended attributes are not represented by the exported host
         * tree.  apk-tools treats ENOTSUP/ENODATA as "no xattrs" and only
         * needs flistxattr/fgetxattr for package file hashing. */
        case 5:
        // setxattr
        case 6:
        // lsetxattr
        case 7:
        // fsetxattr
        case 14:
        // removexattr
        case 15:
        // lremovexattr
        case 16:
          return -errno.ENOTSUP;
        case 8:
        // getxattr
        case 9:
        // lgetxattr
        case 10:
          return -errno.ENODATA;
        case 11:
        // listxattr
        case 12:
        // llistxattr
        case 13:
          return 0;
        case 53:
          return vfs2.chmodat(asI32(a1), readGuestString(a2), asI32(a3), asI32(a4));
        case 54:
          return vfs2.chownat(asI32(a1), readGuestString(a2), asI32(a3), asI32(a4), asI32(a5));
        case 45:
          return vfs2.truncate(readGuestString(a1), joinLoHi(a2, a3));
        case 46:
          return vfs2.ftruncate(asI32(a1), joinLoHi(a2, a3));
        case 48:
          return vfs2.faccessat(asI32(a1), readGuestString(a2), asI32(a3), 0);
        case 49:
          return vfs2.chdir(readGuestString(a1));
        case 50:
          return vfs2.fchdir(asI32(a1));
        case 56:
          return vfs2.openat(asI32(a1), readGuestString(a2), asI32(a3), asI32(a4));
        case 57:
          return sysClose(a1);
        case 59: {
          checkRange(a1, 8);
          const [readFd, writeFd] = makePipe(a2);
          view().setInt32(asU32(a1), readFd, true);
          view().setInt32(asU32(a1) + 4, writeFd, true);
          return 0;
        }
        /* ---- AF_INET sockets: loopback UDP, or options.net ---- */
        case SYS_SOCKET:
          return sysSocket(a1, a2, a3);
        case SYS_BIND:
          return sysBind(a1, a2, a3);
        case SYS_CONNECT:
          return sysConnect(a1, a2, a3);
        case SYS_GETSOCKNAME:
          return sysGetsockname(a1, a2, a3);
        case SYS_GETPEERNAME:
          return sysGetpeername(a1, a2, a3);
        case SYS_SENDTO:
          return sysSendto(a1, a2, a3, a4, a5, a6);
        case SYS_RECVFROM:
          return sysRecvfrom(a1, a2, a3, a4, a5, a6);
        case SYS_SHUTDOWN:
          return sysShutdown(a1, a2);
        case SYS_LISTEN:
        // no listen/accept model: honest EOPNOTSUPP
        case SYS_ACCEPT:
          return -EI.EOPNOTSUPP;
        case SYS_SETSOCKOPT:
        case SYS_GETSOCKOPT:
        case SYS_SENDMSG:
        // no ancillary data; iovec paths are real
        case SYS_RECVMSG: {
          const desc = vfs2._get(asI32(a1));
          if (desc.kind === "icmp") {
            if (nr === SYS_SETSOCKOPT) return icmpSetsockopt(a2, a3);
            if (nr === SYS_GETSOCKOPT) return icmpGetsockopt(a4, a5);
            return -EI.EOPNOTSUPP;
          }
          if (desc.kind === "inet" || desc.kind === "socket") {
            return -EI.EOPNOTSUPP;
          }
          if (desc.kind !== "ninet") return -EI.ENOTSOCK;
          if (nr === SYS_SETSOCKOPT) return netSetsockopt(a1, a2, a3);
          if (nr === SYS_GETSOCKOPT) return netGetsockopt(a1, a2, a3, a4, a5);
          if (nr === SYS_SENDMSG) return sysNinetSendmsg(desc, a2, a3);
          return sysNinetRecvmsg(desc, a2, a3);
        }
        case SYS_SOCKETPAIR:
          return sysSocketpair(a1, a2, a3, a4);
        case SYS_PTY_PAIR:
          return sysPtyPair(a1, a2);
        case 61:
          return sysGetdents64(a1, a2, a3);
        case 62:
          return sysLlseek(a1, a2, a3, a4, a5);
        case 63:
          return sysRead(a1, a2, a3);
        case 64:
          return sysWrite(a1, a2, a3);
        case 65:
          return sysReadv(a1, a2, a3);
        case 66:
          return sysWritev(a1, a2, a3);
        case 73:
          return sysPpoll(a1, a2, a3, a4, a5, false);
        case 78:
          return sysReadlinkat(a1, a2, a3, a4);
        case 79:
          return sysFstatat(a1, a2, a3, a4);
        case 80:
          return sysFstat(a1, a2);
        case 82:
        // fsync
        case 83:
          return vfs2.fsync(asI32(a1));
        case 88:
          return sysUtimensat(a1, a2, a3, a4, false);
        /* ---- process / ids ---- */
        case 93:
        // exit
        case 94:
          throw new GuestExit(asI32(a1) & 255);
        case 96:
          return 1;
        case 99:
        // set_robust_list
        case 100:
          return 0;
        case 124:
          return 0;
        case 220:
          return -errno.ENOSYS;
        case 221:
          return sysExecve(a1, a2, a3);
        case 260:
          return sysWait4(a1, a2, a3, a4);
        case 129:
          return sysSignalSend(a2, a1);
        case 130:
          return sysSignalSend(a2, proc.pid, a1);
        case 131:
          return sysSignalSend(a3, a1, a2);
        case 134:
          return sysRtSigaction(a1, a2, a3, a4);
        case 133:
          return sysRtSigsuspend(a1, a2);
        case 135:
          return sysRtSigprocmask(a1, a2, a3, a4);
        case 160:
          return sysUname(a1);
        case 166:
          return 18;
        case 172:
        // getpid
        case 178:
          return proc.pid;
        case 173:
          return proc.parentPid || 1;
        case 174:
        // getuid
        case 175:
        // geteuid
        case 176:
        // getgid
        case 177:
          return 0;
        /* ---- opt-in native spawn bridge (V1-V3) ---- */
        case 1e3:
          return sysHostExec(a1, a2, a3, a4);
        /* ---- time ---- */
        case 102:
          return sysGetitimer(a1, a2);
        case 103:
          return sysSetitimer(a1, a2, a3);
        case 113:
          return sysClockGettime32(a1, a2);
        case 116:
          return sysSyslog(a1, a2, a3);
        case 169:
          return sysGettimeofday(a1);
        case 179:
          return sysSysinfo(a1);
        case 403:
          return sysClockGettime64(a1, a2);
        /* ---- memory ---- */
        case 214:
          return sysBrk(a1);
        case 215:
          return sysMunmap(a1, a2);
        case 222:
          return sysMmap(a1, a2, a3, a4, a5, a6);
        case 226:
          return sysMprotect(a1, a2, a3);
        /* ---- misc ---- */
        case 244:
          return sysSetThreadArea(a1);
        case 245:
          return sysWasmGetArgs(a1, a2);
        case 261:
          return sysPrlimit64(a1, a2, a3, a4);
        case 278:
          return sysGetrandom(a1, a2, a3);
        case 291:
          return -errno.ENOSYS;
        case 412:
          return sysUtimensat(a1, a2, a3, a4, true);
        case 414:
          return sysPpoll(a1, a2, a3, a4, a5, true);
        case 439:
          return vfs2.faccessat(asI32(a1), readGuestString(a2), asI32(a3), asI32(a4));
        default:
          if (DEBUG) console.error(`[linux-host] unhandled syscall ${nr}`);
          return -errno.ENOSYS;
      }
    }
    function sysReadlinkat(dirfd, pathPtr, bufPtr, bufsize) {
      bufsize = asI32(bufsize);
      if (bufsize < 0) return -errno.EINVAL;
      const value = vfs2.readlinkat(asI32(dirfd), readGuestString(pathPtr));
      const n = Math.min(value.length, bufsize);
      if (n > 0) putBytes(bufPtr, value.subarray(0, n));
      return n;
    }
    function syscall(nr, a1 = 0, a2 = 0, a3 = 0, a4 = 0, a5 = 0, a6 = 0) {
      if (typeof nr !== "bigint") {
        return syscallImpl(nr, a1, a2, a3, a4, a5, a6);
      }
      return BigInt(syscallX64(nr, a1, a2, a3, a4, a5, a6));
    }
    function syscallX64(nr, a1, a2, a3, a4, a5, a6) {
      void a5;
      void a6;
      host.sched.syscalls++;
      if (asyncify && proc.ex.asyncify_get_state() === 2) {
        proc.ex.asyncify_stop_rewind();
      }
      const n = Number(BigInt.asIntN(64, nr));
      const num = (v) => Number(BigInt.asIntN(64, v));
      try {
        switch (n) {
          case 0:
            return sysRead(num(a1), num(a2), num(a3));
          case 1:
            return sysWrite(num(a1), num(a2), num(a3));
          case 3:
            return sysClose(num(a1));
          case 8:
            return Number(vfs2.llseek(num(a1), BigInt.asIntN(64, a2), num(a3)));
          case 39:
          // getpid
          case 186:
            return proc.pid;
          case 53:
            return sysSocketpair(num(a1), num(a2), num(a3), num(a4));
          case 60:
          // exit
          case 231:
            throw new GuestExit(num(a1) & 255);
          case 72:
            return sysFcntl(num(a1), num(a2), num(a3));
          case 79:
            return sysGetcwd(num(a1), num(a2));
          case 96:
            return sysGettimeofday(num(a1));
          case 228:
            return sysClockGettime64(num(a1), num(a2));
          case 257:
            return vfs2.openat(
              num(a1),
              readGuestString(num(a2)),
              num(a3),
              num(a4)
            );
          case 263:
            return vfs2.unlinkat(num(a1), readGuestString(num(a2)), num(a3));
          default:
            return -errno.ENOSYS;
        }
      } catch (err) {
        if (err instanceof GuestExit || err instanceof ExecRequest || err instanceof SignalTermination || err instanceof BudgetExceeded) throw err;
        if (err instanceof VfsError) return -err.errno;
        if (err instanceof RangeError) return -errno.EFAULT;
        return -hostErrno(err);
      }
    }
    function syscallImpl(nr, a1 = 0, a2 = 0, a3 = 0, a4 = 0, a5 = 0, a6 = 0) {
      host.sched.syscalls++;
      if (asyncify && proc.ex.asyncify_get_state() === 2) {
        proc.ex.asyncify_stop_rewind();
      }
      try {
        let pendingInterrupt = false;
        if (typeof fs_shim_default.takePendingInterruptSync === "function") {
          try {
            pendingInterrupt = fs_shim_default.takePendingInterruptSync() === true;
          } catch {
            pendingInterrupt = false;
          }
        }
        if (pendingInterrupt) {
          const sent = sysSignalSend(2, proc.pid, 0);
          if (sent < 0) return sent;
          return -errno.EINTR;
        }
        if (fireDueTimers() > 0) return -errno.EINTR;
        return dispatch(asI32(nr), a1, a2, a3, a4, a5, a6);
      } catch (err) {
        if (err instanceof GuestExit || err instanceof ExecRequest || err instanceof SignalTermination || err instanceof BudgetExceeded) throw err;
        if (err instanceof VfsError && err.signal !== void 0) {
          const sent = sysSignalSend(err.signal, proc.pid, 0);
          if (sent < 0) return sent;
          return -errno.EINTR;
        }
        let code;
        if (err instanceof VfsError) code = err.errno;
        else if (err instanceof RangeError) code = errno.EFAULT;
        else code = hostErrno(err);
        if (DEBUG) {
          console.error(`[linux-host] syscall ${asI32(nr)} -> -${code}: ${err?.message ?? err}`);
        }
        return -code;
      } finally {
        proc.budget.edges = 0;
      }
    }
    function budgetPoll() {
      const budget = proc.budget;
      budget.edges = 0;
      budget.polls += 1;
      budget.spentEdges += BUDGET_QUANTUM;
      if (typeof fs_shim_default.publishBudgetEdges === "function") {
        try {
          fs_shim_default.publishBudgetEdges(budget.spentEdges);
        } catch {
        }
      }
      if (budget.killed) throw new BudgetExceeded(budget.reason || "killed");
      if (host.deadlineMs && Date.now() >= host.deadlineMs) {
        budget.killed = true;
        budget.reason = "timeout";
        throw new BudgetExceeded("run --timeout expired");
      }
      if (typeof fs_shim_default.takeBudgetKill === "function") {
        let kill = false;
        try {
          kill = fs_shim_default.takeBudgetKill() === true;
        } catch {
          kill = false;
        }
        if (kill) {
          budget.killed = true;
          budget.reason = "kill requested";
          throw new BudgetExceeded("kill requested by the page");
        }
      }
      if (typeof fs_shim_default.takePendingInterruptSync === "function") {
        let pending = false;
        try {
          pending = fs_shim_default.takePendingInterruptSync() === true;
        } catch {
          pending = false;
        }
        if (pending) {
          const sent = sysSignalSend(2, proc.pid, 0);
          if (sent < 0 && DEBUG) {
            console.error("[linux-host] budget SIGINT -> " + sent);
          }
        }
      }
    }
    function budgetImport(n) {
      const budget = proc.budget;
      budget.edges += asI32(n) || 0;
      if (budget.edges < BUDGET_QUANTUM) return;
      budgetPoll();
    }
    function forkImport() {
      if (!asyncify) {
        const snap = snapshotProcess(proc);
        const child = createProcess({
          bytes: bytes2,
          module: module2,
          vfs: cloneVfs(vfs2),
          argv: argv2,
          env: guestEnv2,
          parentPid: proc.pid,
          snapshot: snap,
          startMode: "normal",
          execPath: proc.execPath,
          brkBytes: proc.brkBytes,
          mmapBytes: proc.mmapBytes
        });
        child.signalTable = new Map(
          [...proc.signalTable].map(([sig, act]) => [sig, { ...act }])
        );
        child.signalMask = proc.signalMask;
        proc.children.push(child);
        child.exitCode = runProcess(child);
        return child.pid;
      }
      const state2 = proc.ex.asyncify_get_state();
      if (state2 === 2) {
        proc.ex.asyncify_stop_rewind();
        return proc.forkReturn;
      }
      proc.forkRequests.push(proc.pid);
      if (state2 === 0) proc.ex.asyncify_start_unwind(proc.asyncBuf);
      return -1;
    }
    instance = new WebAssembly.Instance(module2, {
      /*
       * H1: the rewriter adds `(import "env" "__budget" (func (param i32)))`
       * and one `call` per loop back edge.  Extra import namespaces are
       * legal, so every module gets the same object whether or not it was
       * instrumented; an instrumented module simply calls it.
       */
      env: { __budget: budgetImport },
      linux: {
        syscall,
        get_thread_area: getThreadArea,
        fork: forkImport,
        // Explicit signal-disposition channel.  wasm32 function pointers
        // are table indices, so raw value 1 (SIG_IGN) collides with a
        // real handler at table index 1; guests can pass the kind here.
        sigaction: sysExplicitSigaction,
        get_sigaction: sysGetSigaction
      }
    });
    proc.instance = instance;
    proc.ex = instance.exports;
    const initialSp = instance.exports.__stack_pointer;
    proc.stackBytes = initialSp && typeof initialSp.value === "number" ? asU32(initialSp.value) : 0;
    proc.reservedBaseBytes = instance.exports[memoryExport2.name].buffer.byteLength;
    const heap = instance.exports.__heap_base;
    if (heap && typeof heap.value === "number") {
      heapBase = asU32(heap.value);
      brkPointer = heapBase;
    }
    const start = instance.exports._start;
    if (typeof start !== "function") {
      throw new Error("module does not export a callable '_start'");
    }
    if (asyncify) {
      const mem = instance.exports[memoryExport2.name];
      const heapHeadroom = 64 * 1024 * 1024;
      const buf = Math.ceil(
        (Math.max(mem.buffer.byteLength, 2 * 1024 * 1024) + heapHeadroom) / PAGE_SIZE
      ) * PAGE_SIZE;
      const needPages = Math.ceil((buf + ASYNCIFY_SCRATCH) / PAGE_SIZE);
      const havePages = mem.buffer.byteLength / PAGE_SIZE;
      if (needPages > havePages) mem.grow(needPages - havePages);
      proc.asyncBuf = buf;
      brkLimit = buf;
      mmapArena = Math.ceil((buf + ASYNCIFY_SCRATCH) / PAGE_SIZE) * PAGE_SIZE;
      mmapNext = mmapArena;
      proc.reservedBaseBytes = mem.buffer.byteLength;
      initAsyncifyArea(proc);
    }
    proc.start = start;
    proc.guestMaps = () => {
      const end = byteLength();
      const hex = (n) => (n >>> 0).toString(16).padStart(8, "0");
      return `${hex(0)}-${hex(end)} rw-p 00000000 00:00 0 [wasm-linear-memory]
`;
    };
    return proc;
  }
  const rootGuestExe = (() => {
    if (options.exePath) return options.exePath;
    const rel = import_node_path2.default.relative(vfs.root, import_node_path2.default.resolve(wasmPath));
    if (rel && !rel.startsWith("..") && !import_node_path2.default.isAbsolute(rel)) {
      return "/" + rel.split(import_node_path2.default.sep).join("/");
    }
    return "/" + import_node_path2.default.basename(wasmPath);
  })();
  const root = createProcess({
    pid: 1,
    bytes,
    module,
    vfs,
    argv,
    env: guestEnv,
    execPath: rootGuestExe
  });
  runProcess(root);
  let finalRoot = root;
  while (finalRoot.state === "replaced" && finalRoot.replacedBy) finalRoot = finalRoot.replacedBy;
  while (finalRoot.state !== "done" && host.runnable.length) {
    pump();
    while (finalRoot.state === "replaced" && finalRoot.replacedBy) finalRoot = finalRoot.replacedBy;
  }
  return finalRoot.termSignal ? 128 + finalRoot.termSignal : finalRoot.exitCode ?? 0;
}
var invokedAsCli2 = process.argv[1] && import.meta.url === pathToFileURL(import_node_path2.default.resolve(process.argv[1])).href;
if (invokedAsCli2) {
  const args = process.argv.slice(2);
  let root = process.env.WASM_LINUX_ROOT ?? process.cwd();
  let timeoutMs = 0;
  let instrument = false;
  let moduleArg = null;
  const guestArgs = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!moduleArg) {
      if (arg === "--root") {
        root = args[++i];
        continue;
      }
      if (arg.startsWith("--root=")) {
        root = arg.slice("--root=".length);
        continue;
      }
      if (arg === "--instrument") {
        instrument = true;
        continue;
      }
      if (arg === "--timeout") {
        timeoutMs = Number(args[++i]);
        continue;
      }
      if (arg.startsWith("--timeout=")) {
        timeoutMs = Number(arg.slice("--timeout=".length));
        continue;
      }
      moduleArg = arg;
      continue;
    }
    guestArgs.push(arg);
  }
  if (!moduleArg) {
    console.error(
      "usage: node tools/wasm-linux/linux-host.mjs [--root DIR] [--timeout MS] <module.wasm> [args...]"
    );
    process.exit(2);
  }
  try {
    let instrumenter = null;
    if (instrument) {
      const mod = await Promise.resolve().then(() => (init_instrument_budget(), instrument_budget_exports));
      instrumenter = (bytes) => mod.instrumentModule(bytes, { validate: true });
    }
    const budgetSink = {};
    const code = runWasm(import_node_path2.default.resolve(moduleArg), {
      root,
      argv: [import_node_path2.default.basename(moduleArg), ...guestArgs],
      instrument: instrumenter,
      budgetSink,
      timeoutMs: Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0,
      verbose: process.env.WASM_LINUX_HOST_QUIET !== "1"
    });
    if (instrument && budgetSink.exec) {
      const b = budgetSink.exec;
      process.stderr.write("[linux-host] budget: " + b.path + ", " + b.modules.length + " module(s), " + b.loops + " loops, " + b.elapsedMs + " ms" + (b.failures.length ? ", refused " + b.failures.length + ": " + b.failures.map((f) => f.path + " (" + f.reason + ")").join("; ") : "") + "\n");
    }
    process.exitCode = code;
  } catch (err) {
    console.error(err?.stack ?? String(err));
    process.exitCode = 1;
  }
}

// tools/wasm-alpine-pages/browser/installer.mjs
init_inject_process();
init_inject_buffer();
init_fs_shim();
init_instrument_budget();

// tools/wasm-alpine-pages/browser/app-store.mjs
init_inject_process();
init_inject_buffer();
init_instrument_budget();
var STORE_FORMAT = "c6os-installed/1";
var STORE_ROOT_DIR = "c6os";
var STORE_INSTALLED_DIR = "installed";
var STORE_INDEX_FILE = "index.json";
var STORE_RAW_FILE = "raw.wasm";
var STORE_INSTR_FILE = "instr.wasm";
function entryKey(rawSha, rev = INSTRUMENTER_REV, policy = emittedPolicyTag()) {
  return String(rawSha) + "." + (rev | 0) + "." + String(policy);
}
function storeIdentity() {
  return { rev: INSTRUMENTER_REV, policy: emittedPolicyTag(), format: STORE_FORMAT };
}
function emptyIndex() {
  return {
    format: STORE_FORMAT,
    rev: INSTRUMENTER_REV,
    policy: emittedPolicyTag(),
    updatedAt: 0,
    entries: {}
  };
}
function normalizeIndex(parsed) {
  if (!parsed || typeof parsed !== "object" || typeof parsed.entries !== "object" || parsed.entries === null) {
    return emptyIndex();
  }
  const entries = {};
  for (const [key, value] of Object.entries(parsed.entries)) {
    if (!value || typeof value !== "object") continue;
    const rawSha = String(value.rawSha || "");
    if (!/^[0-9a-f]{64}$/.test(rawSha)) continue;
    entries[key] = {
      key,
      rawSha,
      rawBytes: Number(value.rawBytes) || 0,
      instrSha: typeof value.instrSha === "string" ? value.instrSha : "",
      instrBytes: Number(value.instrBytes) || 0,
      loops: Number(value.loops) || 0,
      rev: Number(value.rev) || 0,
      policy: String(value.policy || ""),
      ms: Number(value.ms) || 0,
      status: value.status === "unsupported" || value.status === "pending" ? value.status : "instrumented",
      reason: value.reason ? String(value.reason) : null,
      offset: Number.isInteger(value.offset) ? value.offset : null,
      path: typeof value.path === "string" ? value.path : "",
      source: value.source === "image" || value.source === "exec" ? value.source : "apk",
      apk: value.apk && typeof value.apk === "object" ? {
        name: String(value.apk.name || ""),
        version: String(value.apk.version || ""),
        provides: Array.isArray(value.apk.provides) ? value.apk.provides.map(String) : [],
        origin: value.apk.origin ? String(value.apk.origin) : ""
      } : null,
      installedAt: Number(value.installedAt) || 0,
      lastUsedAt: Number(value.lastUsedAt) || 0,
      uses: Number(value.uses) || 0,
      verifyError: value.verifyError ? String(value.verifyError) : null,
      bytesIn: Number(value.bytesIn) || 0,
      bytesOut: Number(value.bytesOut) || 0
    };
  }
  return {
    format: STORE_FORMAT,
    rev: Number(parsed.rev) || 0,
    policy: String(parsed.policy || ""),
    updatedAt: Number(parsed.updatedAt) || 0,
    entries
  };
}
function storeCapability() {
  try {
    const storage = globalThis.navigator && globalThis.navigator.storage;
    if (!storage || typeof storage.getDirectory !== "function") {
      return { available: false, reason: "navigator.storage.getDirectory is unavailable" };
    }
    return { available: true, reason: null };
  } catch (error) {
    return { available: false, reason: String(error && error.message || error) };
  }
}
async function installedDir(create) {
  if (!storeCapability().available) throw new Error("OPFS is unavailable");
  const root = await navigator.storage.getDirectory();
  const c6os = await root.getDirectoryHandle(STORE_ROOT_DIR, { create: !!create });
  return c6os.getDirectoryHandle(STORE_INSTALLED_DIR, { create: !!create });
}
async function entryDir(rawSha, create) {
  const parent = await installedDir(create);
  return parent.getDirectoryHandle(rawSha, { create: !!create });
}
async function readFileFrom(dir, name) {
  try {
    const handle = await dir.getFileHandle(name);
    const file = await handle.getFile();
    return new Uint8Array(await file.arrayBuffer());
  } catch {
    return null;
  }
}
async function writeFileTo(dir, name, bytes) {
  const handle = await dir.getFileHandle(name, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(bytes);
  } finally {
    await writable.close();
  }
  return bytes.byteLength;
}
async function removeFileFrom(dir, name) {
  try {
    await dir.removeEntry(name);
    return true;
  } catch {
    return false;
  }
}
async function readIndex() {
  try {
    const dir = await installedDir(false);
    const bytes = await readFileFrom(dir, STORE_INDEX_FILE);
    if (!bytes) return emptyIndex();
    return normalizeIndex(JSON.parse(new TextDecoder().decode(bytes)));
  } catch {
    return emptyIndex();
  }
}
async function writeIndex(index) {
  const dir = await installedDir(true);
  index.format = STORE_FORMAT;
  index.rev = INSTRUMENTER_REV;
  index.policy = emittedPolicyTag();
  index.updatedAt = Date.now();
  const bytes = new TextEncoder().encode(JSON.stringify(index));
  await writeFileTo(dir, STORE_INDEX_FILE, bytes);
  return bytes.byteLength;
}
async function readEntryFile(rawSha, name) {
  try {
    const dir = await entryDir(rawSha, false);
    return await readFileFrom(dir, name);
  } catch {
    return null;
  }
}
async function dropEntryInstr(rawSha) {
  try {
    const dir = await entryDir(rawSha, false);
    return await removeFileFrom(dir, STORE_INSTR_FILE);
  } catch {
    return false;
  }
}
async function deleteEntry(rawSha) {
  try {
    const parent = await installedDir(false);
    await parent.removeEntry(rawSha, { recursive: true });
    return true;
  } catch {
    return false;
  }
}
async function measureStore(index) {
  const bytes = { raw: 0, instr: 0, index: 0, entries: 0, instrEntries: 0 };
  try {
    const dir = await installedDir(false);
    const indexBytes = await readFileFrom(dir, STORE_INDEX_FILE);
    bytes.index = indexBytes ? indexBytes.byteLength : 0;
    for (const rawDirName of Object.keys(index.entries)) {
      const sha = index.entries[rawDirName].rawSha;
      const raw = await readEntryFile(sha, STORE_RAW_FILE);
      if (raw) bytes.raw += raw.byteLength;
      const instr = await readEntryFile(sha, STORE_INSTR_FILE);
      if (instr) {
        bytes.instr += instr.byteLength;
        bytes.instrEntries += 1;
      }
      bytes.entries += 1;
    }
  } catch {
  }
  return bytes;
}
async function storageEstimate() {
  try {
    const storage = globalThis.navigator && globalThis.navigator.storage;
    if (!storage || typeof storage.estimate !== "function") return null;
    const estimate = await storage.estimate();
    if (!estimate) return null;
    const usage = Number(estimate.usage) || 0;
    const quota = Number(estimate.quota) || 0;
    return {
      usage,
      quota,
      ratio: quota > 0 ? usage / quota : null,
      details: estimate.usageDetails || null
    };
  } catch {
    return null;
  }
}
async function sha256Hex(bytes) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) return null;
  const digest = await subtle.digest("SHA-256", bytes);
  const view = new Uint8Array(digest);
  let hex = "";
  for (const byte of view) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

// tools/wasm-alpine-pages/browser/installer.mjs
var WASM_MAGIC = [0, 97, 115, 109];
var APK_DB = "/lib/apk/db/installed";
var MAX_QUOTA_SHARE = 0.02;
var HIGH_WATER = 0.8;
var DEGRADE_TARGET = 0.5;
function looksLikeWasm(bytes) {
  if (!bytes || bytes.byteLength <= 8) return false;
  return WASM_MAGIC.every((byte, index) => bytes[index] === byte);
}
function copyBytes(bytes) {
  const out = new Uint8Array(bytes.byteLength);
  out.set(bytes);
  return out;
}
function sameBytes(a, b) {
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
function offsetOf(error) {
  return Number.isInteger(error && error.offset) ? error.offset : null;
}
function reasonOf(error) {
  return String(error && (error.reason || error.message) || error);
}
function createInstaller(options = {}) {
  const post2 = typeof options.post === "function" ? options.post : () => {
  };
  const persist = options.persist !== false;
  const forcedMaxBytes = Number(options.maxStoreBytes) || 0;
  const activeRev = Number(options.rev) > 0 ? Math.floor(Number(options.rev)) : INSTRUMENTER_REV;
  const session = /* @__PURE__ */ new Map();
  const counters = {
    scans: 0,
    // instrumentModule() invocations
    rewrites: 0,
    // of those, the ones that emitted new bytes
    passthrough: 0,
    // already carried env.__budget
    hits: 0,
    // answered from the store with no rewriter call
    unpacked: 0,
    // files instrumented at unpack time
    misses: 0,
    // execve of a module the store did not have
    refusals: 0,
    // rewriter rejected (first time)
    sticky: 0,
    // rejected again? no: served from a stored refusal
    puts: 0
    // store writes requested
  };
  let apkDb = { source: null, byPath: /* @__PURE__ */ new Map() };
  let bootReport = null;
  const startedAt2 = Date.now();
  function apkIndex() {
    let text = "";
    try {
      text = fs_shim_default.readFileSync(APK_DB, "utf8");
    } catch {
      return apkDb.byPath;
    }
    if (text === apkDb.source) return apkDb.byPath;
    const byPath = /* @__PURE__ */ new Map();
    let pkg = null;
    let dir = [];
    const flush = () => {
      if (pkg && pkg.paths.length) {
        for (const path3 of pkg.paths) {
          byPath.set(path3, {
            name: pkg.name,
            version: pkg.version,
            provides: pkg.provides.slice(),
            origin: pkg.origin
          });
        }
      }
    };
    for (const rawLine of text.split("\n")) {
      const line = rawLine.replace(/\r$/, "");
      if (!line) {
        flush();
        pkg = null;
        dir = [];
        continue;
      }
      const tag = line[0];
      const value = line.slice(2);
      if (tag === "P") {
        pkg = { name: value, version: "", provides: [], origin: "", paths: [] };
        dir = [];
        continue;
      }
      if (!pkg) continue;
      if (tag === "V") pkg.version = value;
      else if (tag === "o") pkg.origin = value;
      else if (tag === "p") pkg.provides.push(value);
      else if (tag === "F") dir = value && value !== "." ? value.split("/") : [];
      else if (tag === "R" && value) {
        pkg.paths.push("/" + dir.concat(value).join("/"));
      }
    }
    flush();
    apkDb = { source: text, byPath };
    return byPath;
  }
  function apkFor(path3) {
    const found = apkIndex().get(path3);
    return found ? { ...found, provides: found.provides.slice() } : null;
  }
  function refreshApkMeta() {
    if (!persist) return 0;
    let updated = 0;
    for (const [path3, known] of session) {
      if (known.apk || known.source !== "apk" && known.source !== "drop") continue;
      const owner = apkFor(path3);
      if (!owner) continue;
      known.apk = owner;
      updated += 1;
      try {
        post2({
          type: "store-meta",
          entry: { path: path3, apk: owner, uses: known.uses | 0 },
          counters: { ...counters }
        });
      } catch {
      }
    }
    return updated;
  }
  function queuePut(path3, detail) {
    if (!persist) return;
    const rawView = detail.raw ? copyBytes(detail.raw) : null;
    const instrView = detail.instr ? copyBytes(detail.instr) : null;
    const entry = {
      path: path3,
      // The page fills rawSha/instrSha/key/bytes: it is the writer and it
      // can await crypto.subtle, this hook cannot.
      key: null,
      rawSha: null,
      rawBytes: rawView ? rawView.byteLength : 0,
      instrSha: null,
      instrBytes: instrView ? instrView.byteLength : 0,
      loops: detail.loops | 0,
      rev: activeRev,
      policy: emittedPolicyTag(),
      ms: Math.round((detail.ms || 0) * 1e3) / 1e3,
      status: detail.status,
      reason: detail.reason || null,
      offset: Number.isInteger(detail.offset) ? detail.offset : null,
      source: detail.source || "apk",
      apk: detail.apk || apkFor(path3),
      installedAt: Date.now(),
      lastUsedAt: Date.now(),
      uses: detail.uses | 0,
      bytesIn: detail.bytesIn | 0,
      bytesOut: detail.bytesOut | 0
    };
    counters.puts += 1;
    const transfer = [];
    if (rawView) transfer.push(rawView.buffer);
    if (instrView) transfer.push(instrView.buffer);
    try {
      post2({
        type: "store-put",
        entry,
        raw: rawView,
        instr: instrView,
        counters: { ...counters }
      }, transfer);
    } catch {
    }
  }
  function postStat(kind) {
    try {
      post2({ type: "store-stat", kind, counters: { ...counters } });
    } catch {
    }
  }
  function refusal(known) {
    const error = new InstrumentError(
      known.reason || "module refused by the loop rewriter",
      known.offset ?? -1
    );
    error.cached = true;
    return error;
  }
  function installNow(path3, bytes, source, options2 = {}) {
    const began = Date.now();
    counters.scans += 1;
    let result;
    try {
      result = instrumentModule(bytes, { validate: true, rev: activeRev });
    } catch (error) {
      counters.refusals += 1;
      const known2 = {
        status: "unsupported",
        reason: reasonOf(error),
        offset: offsetOf(error),
        loops: 0,
        source,
        rawBytes: bytes,
        uses: 1
      };
      session.set(path3, known2);
      if (options2.persist !== false) {
        queuePut(path3, {
          raw: bytes,
          instr: null,
          status: "unsupported",
          reason: known2.reason,
          offset: known2.offset,
          loops: 0,
          ms: Date.now() - began,
          source,
          uses: 1
        });
      }
      throw error;
    }
    if (result.alreadyInstrumented) {
      counters.passthrough += 1;
      const known2 = {
        status: "instrumented",
        instrBytes: bytes,
        rawBytes: null,
        loops: result.loops | 0,
        source,
        uses: 1,
        unstored: true
      };
      session.set(path3, known2);
      return {
        bytes,
        loops: known2.loops,
        alreadyInstrumented: true,
        bytesIn: bytes.byteLength,
        bytesOut: bytes.byteLength,
        elapsedMs: result.elapsedMs,
        stats: result.stats
      };
    }
    counters.rewrites += 1;
    const known = {
      status: "instrumented",
      instrBytes: result.bytes,
      rawBytes: bytes,
      loops: result.loops | 0,
      source,
      uses: 1,
      ms: result.elapsedMs
    };
    session.set(path3, known);
    if (options2.persist !== false) {
      queuePut(path3, {
        raw: bytes,
        instr: result.bytes,
        status: "instrumented",
        loops: result.loops,
        bytesIn: result.bytesIn,
        bytesOut: result.bytesOut,
        ms: result.elapsedMs,
        source,
        uses: 1
      });
    }
    return result;
  }
  function execHook(bytes, path3) {
    const known = session.get(path3);
    if (known) {
      if (known.status === "instrumented" && known.instrBytes) {
        if (sameBytes(bytes, known.instrBytes) || known.rawBytes && sameBytes(bytes, known.rawBytes)) {
          counters.hits += 1;
          known.uses = (known.uses | 0) + 1;
          known.lastUsedAt = Date.now();
          refreshApkMeta();
          postStat("hit");
          return {
            bytes: known.instrBytes,
            loops: known.loops | 0,
            alreadyInstrumented: true,
            bytesIn: known.instrBytes.byteLength,
            bytesOut: known.instrBytes.byteLength,
            elapsedMs: 0,
            cached: true
          };
        }
        session.delete(path3);
      } else if (known.status === "unsupported" || known.status === "rejected") {
        counters.sticky += 1;
        refreshApkMeta();
        postStat("sticky");
        throw refusal(known);
      } else if (known.status === "pending") {
        counters.misses += 1;
        const result2 = installNow(path3, bytes, known.source || "exec");
        postStat("rewrite-pending");
        return result2;
      }
    }
    counters.misses += 1;
    const result = installNow(path3, bytes, "exec");
    postStat("rewrite-new");
    return result;
  }
  function unpacked(path3, bytes, detail = {}) {
    if (!looksLikeWasm(bytes)) return null;
    const known = session.get(path3);
    if (known && known.status === "instrumented" && (sameBytes(bytes, known.instrBytes) || known.rawBytes && sameBytes(bytes, known.rawBytes))) {
      return known;
    }
    counters.unpacked += 1;
    const transient = /\.apk\./.test(path3.slice(path3.lastIndexOf("/") + 1));
    if (!transient && adoptTransient(path3, bytes)) {
      refreshApkMeta();
      return session.get(path3) || null;
    }
    try {
      const result = installNow(path3, bytes, detail.source || "apk", { persist: !transient });
      refreshApkMeta();
      postStat(transient ? "unpack-temp" : "unpack");
      return session.get(path3) || result;
    } catch {
      postStat("unpack-refused");
      return session.get(path3) || null;
    }
  }
  function adoptTransient(path3, bytes) {
    for (const [from, known] of session) {
      if (!known || !known.rawBytes) continue;
      if (!/\.apk\./.test(from.slice(from.lastIndexOf("/") + 1))) continue;
      if (!sameBytes(bytes, known.rawBytes)) continue;
      session.delete(from);
      session.set(path3, known);
      if (persist) {
        queuePut(path3, {
          raw: known.rawBytes,
          instr: known.instrBytes || null,
          status: known.status,
          reason: known.reason,
          offset: known.offset,
          loops: known.loops,
          source: known.source,
          uses: known.uses | 0,
          ms: known.ms || 0
        });
        post2({ type: "store-delete", entry: { path: from } });
      }
      postStat("adopt-transient");
      return true;
    }
    return false;
  }
  function renamed(from, to) {
    const known = session.get(from);
    if (!known) return false;
    session.delete(from);
    session.set(to, known);
    if (persist && known.rawBytes) {
      queuePut(to, {
        raw: known.rawBytes,
        instr: known.instrBytes || null,
        status: known.status,
        reason: known.reason,
        offset: known.offset,
        loops: known.loops,
        source: known.source,
        uses: known.uses | 0,
        ms: known.ms || 0
      });
      if (from !== to && /\.apk\./.test(from.slice(from.lastIndexOf("/") + 1))) {
        post2({ type: "store-delete", entry: { path: from } });
      }
      postStat("rename");
    }
    return true;
  }
  function imageFileMap(manifest) {
    const map = /* @__PURE__ */ new Map();
    for (const entry of manifest.entries) {
      if (entry.kind !== "file") continue;
      map.set(entry.path, {
        sha256: entry.sha256 || null,
        bytes: Number(entry.bytes) || 0,
        mode: entry.mode ? parseInt(entry.mode, 8) : 493
      });
    }
    return map;
  }
  function overlay(path3, bytes, mode) {
    const parent = path3.slice(0, path3.lastIndexOf("/")) || "/";
    try {
      fs_shim_default.mkdirSync(parent, { recursive: true });
    } catch {
    }
    fs_shim_default.writeFileSync(path3, bytes);
    try {
      fs_shim_default.chmodSync(path3, Number.isInteger(mode) ? mode : 493);
    } catch {
    }
  }
  async function boot(manifest) {
    const began = Date.now();
    const report2 = {
      available: false,
      reason: null,
      identity: storeIdentity(),
      entries: 0,
      installed: [],
      overlaid: [],
      rejected: [],
      stale: [],
      invalidated: [],
      orphaned: [],
      unsupported: [],
      pending: [],
      repaired: { deleted: 0, droppedInstr: 0 },
      hits: 0,
      misses: 0,
      rewrites: 0,
      scans: 0,
      puts: 0,
      bytes: { raw: 0, instr: 0, index: 0, total: 0 },
      quota: null,
      degraded: null,
      ms: 0
    };
    const capability = storeCapability();
    if (!persist || !capability.available) {
      report2.reason = persist ? capability.reason : "persistence disabled";
      bootReport = report2;
      return report2;
    }
    report2.available = true;
    const index = await readIndex();
    const image = imageFileMap(manifest);
    let dirty = false;
    const rawRefs = /* @__PURE__ */ new Map();
    for (const entry of Object.values(index.entries)) {
      rawRefs.set(entry.rawSha, (rawRefs.get(entry.rawSha) || 0) + 1);
    }
    const dropFiles = async (rawSha) => {
      if (!rawSha) return;
      const refs = (rawRefs.get(rawSha) || 1) - 1;
      rawRefs.set(rawSha, refs);
      if (refs > 0) return;
      await deleteEntry(rawSha).catch(() => {
      });
      report2.repaired.deleted += 1;
    };
    const paths = Object.keys(index.entries);
    for (const path3 of paths) {
      const entry = index.entries[path3];
      if (!entry) continue;
      if (!entry.path) entry.path = path3;
      const drop = (why, kind) => {
        if (entry.rawSha) {
          dropFiles(entry.rawSha).catch(() => {
          });
        }
        dirty = true;
        report2[kind].push({ path: path3, reason: why });
        delete index.entries[path3];
      };
      const raw = await readEntryFile(entry.rawSha, STORE_RAW_FILE);
      if (!raw) {
        drop("raw.wasm is missing", "rejected");
        continue;
      }
      const rawSha = await sha256Hex(raw);
      if (!rawSha || rawSha !== entry.rawSha || raw.byteLength !== entry.rawBytes) {
        drop("raw.wasm does not match the index (torn write)", "rejected");
        continue;
      }
      const inImage = image.get(path3);
      if (inImage && inImage.sha256 && inImage.sha256 !== entry.rawSha) {
        report2.stale.push({ path: path3, imageSha: inImage.sha256, rawSha: entry.rawSha });
        dirty = true;
        await dropFiles(entry.rawSha);
        delete index.entries[path3];
        continue;
      }
      let status = entry.status;
      let instr = null;
      if (status === "instrumented") {
        instr = await readEntryFile(entry.rawSha, STORE_INSTR_FILE);
        let problem = null;
        if (!instr) problem = "instr.wasm is missing";
        else if (instr.byteLength !== entry.instrBytes) problem = "instr.wasm size mismatch";
        else {
          const instrSha = await sha256Hex(instr);
          if (!instrSha || instrSha !== entry.instrSha) problem = "instr.wasm does not match instrSha";
        }
        if (!problem) {
          const stamp = readBudgetStamp(instr);
          if (!stamp || stamp.rev !== activeRev || entry.rev !== activeRev || entry.policy !== emittedPolicyTag()) {
            problem = "instrumenter_rev changed (" + entry.rev + " -> " + activeRev + ")";
            report2.invalidated.push({ path: path3, from: entry.rev, to: activeRev });
          }
        }
        if (problem) {
          const invalidated = report2.invalidated.some((i) => i.path === path3);
          if (!invalidated) report2.rejected.push({ path: path3, reason: problem });
          instr = null;
          status = invalidated ? "pending" : "rejected";
          entry.status = "pending";
          entry.verifyError = problem;
          dirty = true;
          await dropEntryInstr(entry.rawSha).catch(() => {
          });
          report2.repaired.droppedInstr += 1;
        }
      } else if (status === "unsupported") {
        instr = null;
        report2.unsupported.push({ path: path3, reason: entry.reason });
      } else {
        instr = null;
        report2.pending.push({ path: path3, reason: entry.verifyError || entry.reason || null });
      }
      const payload = status === "instrumented" ? instr : raw;
      if (entry.source === "image" && !inImage) {
        report2.orphaned.push({ path: path3 });
      }
      overlay(path3, payload, inImage ? inImage.mode : 493);
      report2.overlaid.push({ path: path3, status, bytes: payload.byteLength });
      session.set(path3, {
        status,
        instrBytes: status === "instrumented" ? instr : null,
        rawBytes: status === "instrumented" ? null : raw,
        loops: entry.loops | 0,
        reason: entry.reason || entry.verifyError || null,
        offset: entry.offset,
        source: entry.source,
        apk: entry.apk,
        uses: entry.uses | 0
      });
      report2.installed.push({
        path: path3,
        status,
        rawSha: entry.rawSha,
        source: entry.source || null,
        apk: entry.apk || null
      });
    }
    report2.entries = report2.installed.length;
    const bytes = await measureStore(index);
    report2.bytes = {
      raw: bytes.raw,
      instr: bytes.instr,
      index: bytes.index,
      total: bytes.raw + bytes.instr + bytes.index,
      entries: bytes.entries,
      instrEntries: bytes.instrEntries
    };
    const estimate = await storageEstimate();
    report2.quota = estimate;
    const maxBytes = forcedMaxBytes || (estimate && estimate.quota > 0 ? Math.max(4 * 1024 * 1024, Math.floor(estimate.quota * MAX_QUOTA_SHARE)) : 0);
    const usageRatio = estimate && estimate.ratio !== null ? estimate.ratio : null;
    const pressure = usageRatio !== null && usageRatio > HIGH_WATER || maxBytes > 0 && report2.bytes.total > maxBytes;
    report2.quotaPolicy = {
      maxBytes,
      usageRatio,
      highWater: HIGH_WATER,
      share: MAX_QUOTA_SHARE,
      forced: forcedMaxBytes > 0,
      pressure
    };
    if (pressure) {
      const target = Math.floor((maxBytes || report2.bytes.total) * DEGRADE_TARGET);
      const order = Object.values(index.entries).filter((entry) => entry.status === "instrumented" && entry.instrBytes > 0).sort((a, b) => (a.lastUsedAt || a.installedAt || 0) - (b.lastUsedAt || b.installedAt || 0));
      let total = report2.bytes.total;
      let dropped = 0;
      let freed = 0;
      const droppedRaws = /* @__PURE__ */ new Set();
      for (const entry of order) {
        if (total <= target) break;
        const known = session.get(entry.path);
        if (!droppedRaws.has(entry.rawSha)) {
          droppedRaws.add(entry.rawSha);
          await dropEntryInstr(entry.rawSha).catch(() => {
          });
          freed += entry.instrBytes;
          total -= entry.instrBytes;
          dropped += 1;
          report2.repaired.droppedInstr += 1;
        }
        entry.status = "pending";
        entry.instrSha = "";
        entry.instrBytes = 0;
        report2.degraded = report2.degraded || {
          reason: forcedMaxBytes > 0 ? "forced store ceiling" : usageRatio !== null && usageRatio > HIGH_WATER ? "origin usage over " + Math.round(HIGH_WATER * 100) + "% of quota" : "store over its quota share",
          targetBytes: target,
          dropped: 0,
          freedBytes: 0,
          keptRaw: true,
          paths: []
        };
        report2.degraded.dropped = dropped;
        report2.degraded.freedBytes = freed;
        report2.degraded.paths.push(entry.path);
        if (known) {
          known.status = "pending";
          known.instrBytes = null;
        }
        dirty = true;
      }
      report2.bytes.instr -= freed;
      report2.bytes.total -= freed;
    }
    if (dirty) {
      try {
        index.entries = Object.fromEntries(
          Object.entries(index.entries).filter(([, entry]) => entry && entry.rawSha)
        );
        await writeIndex(index);
      } catch {
      }
    }
    report2.ms = Date.now() - began;
    bootReport = report2;
    return report2;
  }
  function instrumentImage(manifest) {
    const modules = [];
    const failures = [];
    let loops = 0;
    let spentMs = 0;
    let cached = 0;
    for (const entry of manifest.entries) {
      if (entry.kind !== "file") continue;
      let original;
      try {
        original = fs_shim_default.readFileSync(entry.path);
      } catch {
        continue;
      }
      if (!looksLikeWasm(original)) continue;
      const known = session.get(entry.path);
      if (known && known.status === "instrumented") {
        counters.hits += 1;
        cached += 1;
        loops += known.loops | 0;
        modules.push({
          path: entry.path,
          loops: known.loops | 0,
          bytes: original.byteLength,
          elapsedMs: 0,
          cached: true
        });
        continue;
      }
      if (known && (known.status === "unsupported" || known.status === "rejected")) {
        failures.push({
          path: entry.path,
          reason: known.reason || "refused by the loop rewriter (cached)",
          offset: Number.isInteger(known.offset) ? known.offset : null,
          cached: true
        });
        continue;
      }
      const began = Date.now();
      try {
        const before = counters.rewrites;
        const result = installNow(entry.path, original, "image");
        const elapsedMs = Date.now() - began;
        if (counters.rewrites !== before) {
          fs_shim_default.writeFileSync(entry.path, result.bytes);
          loops += result.loops | 0;
          spentMs += elapsedMs;
          modules.push({
            path: entry.path,
            loops: result.loops,
            bytesIn: result.bytesIn,
            bytes: result.bytesOut,
            elapsedMs
          });
        } else {
          modules.push({
            path: entry.path,
            loops: 0,
            bytes: original.byteLength,
            elapsedMs,
            already: true
          });
        }
      } catch (error) {
        failures.push({
          path: entry.path,
          reason: reasonOf(error),
          offset: offsetOf(error)
        });
      }
    }
    const shell = modules.find((m) => m.path === "/bin/busybox") ?? modules.find((m) => m.path.endsWith("busybox"));
    return {
      path: shell ? "instrumented" : failures.length ? "fallback" : "absent",
      modules,
      failures,
      loops,
      elapsedMs: spentMs,
      cached,
      shell: shell ? shell.path : null,
      shellLoops: shell ? shell.loops | 0 : 0
    };
  }
  function report() {
    refreshApkMeta();
    const countersNow = { ...counters };
    const maxBytes = bootReport && bootReport.quotaPolicy ? bootReport.quotaPolicy.maxBytes : 0;
    return {
      available: !!(bootReport && bootReport.available),
      identity: storeIdentity(),
      entries: session.size,
      overlaid: bootReport ? bootReport.overlaid.length : 0,
      installed: bootReport ? bootReport.installed : [],
      rejected: bootReport ? bootReport.rejected : [],
      stale: bootReport ? bootReport.stale : [],
      invalidated: bootReport ? bootReport.invalidated : [],
      orphaned: bootReport ? bootReport.orphaned : [],
      unsupported: bootReport ? bootReport.unsupported : [],
      pending: bootReport ? bootReport.pending : [],
      bytes: bootReport ? bootReport.bytes : null,
      quota: bootReport ? bootReport.quota : null,
      quotaPolicy: bootReport ? bootReport.quotaPolicy : null,
      degraded: bootReport ? bootReport.degraded : null,
      maxBytes,
      bootMs: bootReport ? bootReport.ms : 0,
      hits: countersNow.hits,
      misses: countersNow.misses,
      rewrites: countersNow.rewrites,
      scans: countersNow.scans,
      passthrough: countersNow.passthrough,
      unpacked: countersNow.unpacked,
      refusals: countersNow.refusals,
      sticky: countersNow.sticky,
      puts: countersNow.puts,
      elapsedMs: Date.now() - startedAt2
    };
  }
  return {
    boot,
    instrumentImage,
    execHook,
    unpacked,
    renamed,
    report,
    apkFor,
    key: (rawSha) => entryKey(rawSha),
    manifestFor: imageFileMap,
    session,
    counters
  };
}

// tools/wasm-alpine-pages/browser/entry-worker.mjs
var startedAt = Date.now();
var GUEST_LS_COLORS = "rs=0:di=01;34:ln=01;36:mh=00:pi=40;33:so=01;35:do=01;35:bd=40;33;01:cd=40;33;01:or=40;31;01:mi=00:su=37;41:sg=30;43:ca=30;41:tw=30;42:ow=34;42:st=37;44:ex=01;32";
var GUEST_ENV = {
  PATH: "/bin:/usr/bin",
  HOME: "/home/user",
  TERM: "xterm-256color",
  LS_COLORS: GUEST_LS_COLORS,
  ENV: "/etc/profile",
  // Guest-owned, cwd-aware prompt: ASH_EXPAND_PRMT re-expands ${PWD}
  // each time ash prints PS1.  Never hardcode "/ # ".
  PS1: "${PWD} # "
};
var WORKER_ENV = {
  scope: (() => {
    try {
      return self.constructor.name;
    } catch {
      return "unknown";
    }
  })(),
  hasWindow: typeof window !== "undefined",
  hasDocument: typeof document !== "undefined",
  userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "n/a",
  location: (() => {
    try {
      return self.location.href;
    } catch {
      return "n/a";
    }
  })(),
  crossOriginIsolated: self.crossOriginIsolated === true,
  sharedArrayBuffer: typeof SharedArrayBuffer !== "undefined",
  processShim: processShim.versions["wasm-alpine-pages"]
};
function post(message, transfer) {
  try {
    if (transfer && transfer.length) self.postMessage(message, transfer);
    else self.postMessage(message);
  } catch {
  }
}
function failureText(error) {
  if (error && error.stack) return String(error.stack);
  return String(error);
}
function postError(stage, error) {
  post({
    type: "error",
    stage,
    error: error && error.message || String(error),
    stack: failureText(error)
  });
}
var resolveStart;
var startPromise = new Promise((resolve) => {
  resolveStart = resolve;
});
var startMessage = null;
self.addEventListener("message", (event) => {
  const message = event.data;
  if (!message || message.type !== "start" || startMessage) return;
  startMessage = message;
  resolveStart(message);
});
var bridge = null;
var lastStatsAt = 0;
var lastNetStatsAt = 0;
var lastNetStats = null;
function netStats(force) {
  if (!bridge) return null;
  const now = Date.now();
  if (!force && now - lastNetStatsAt < 400) return lastNetStats;
  lastNetStatsAt = now;
  lastNetStats = bridge.stats();
  return lastNetStats;
}
function publishStats(stats, force) {
  const now = Date.now();
  if (!force && now - lastStatsAt < 120) return;
  lastStatsAt = now;
  post({ type: "stats", ...stats, net: netStats(true), elapsedMs: now - startedAt });
}
function wakeOutput(ctrl) {
  if (Atomics.load(ctrl, TTY_INDEX.OUT_NOTIFY) === 0) {
    Atomics.store(ctrl, TTY_INDEX.OUT_NOTIFY, 1);
    post({ type: "tty-out" });
  }
}
function sha256Hex2(bytes) {
  const subtle = globalThis.crypto && globalThis.crypto.subtle;
  if (!subtle) return Promise.resolve(null);
  return subtle.digest("SHA-256", bytes).then((digest) => {
    const view = new Uint8Array(digest);
    let hex = "";
    for (const byte of view) hex += byte.toString(16).padStart(2, "0");
    return hex;
  });
}
function assertGuestPath(value) {
  if (typeof value !== "string" || !value.startsWith("/")) {
    throw new Error("image entry path must be absolute: " + JSON.stringify(value));
  }
  const parts = value.split("/");
  if (parts.some((part) => part === "..")) {
    throw new Error("image entry path escapes the guest root: " + value);
  }
  return value;
}
async function fetchManifest(baseUrl) {
  const url = new URL("image.json", baseUrl);
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) {
    throw new Error("fetch " + url.href + " -> HTTP " + response.status);
  }
  const manifest = await response.json();
  if (!manifest || !Array.isArray(manifest.entries)) {
    throw new Error("image.json has no entries array");
  }
  return manifest;
}
async function installImage(manifest, baseUrl) {
  const dirs = [];
  const files = [];
  const links = [];
  for (const entry of manifest.entries) {
    const guestPath = assertGuestPath(entry.path);
    if (entry.kind === "dir") dirs.push(entry);
    else if (entry.kind === "file") files.push(entry);
    else if (entry.kind === "symlink") links.push(entry);
    else throw new Error("unknown image entry kind: " + String(entry.kind));
  }
  const depth = (entry) => entry.path.split("/").filter(Boolean).length;
  dirs.sort((a, b) => depth(a) - depth(b) || a.path.localeCompare(b.path));
  let copiedBytes = 0;
  for (const entry of dirs) {
    fs_shim_default.mkdirSync(entry.path, { recursive: true, mode: entry.mode ?? 493 });
  }
  for (const entry of files) {
    const url = new URL(entry.url || "image" + entry.path, baseUrl);
    const response = await fetch(url, { cache: "no-store" });
    if (!response.ok) {
      throw new Error("fetch " + url.href + " -> HTTP " + response.status);
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (Number.isInteger(entry.bytes) && bytes.byteLength !== entry.bytes) {
      throw new Error(
        "image file " + entry.path + " is " + bytes.byteLength + " bytes, manifest says " + entry.bytes
      );
    }
    if (entry.sha256) {
      const actual = await sha256Hex2(bytes);
      if (actual && actual !== entry.sha256) {
        throw new Error(
          "image file " + entry.path + " sha256 " + actual + " != manifest " + entry.sha256
        );
      }
    }
    const parent = entry.path.slice(0, entry.path.lastIndexOf("/")) || "/";
    fs_shim_default.mkdirSync(parent, { recursive: true });
    fs_shim_default.writeFileSync(entry.path, bytes);
    fs_shim_default.chmodSync(entry.path, entry.mode ?? 420);
    copiedBytes += bytes.byteLength;
  }
  for (const entry of links) {
    const parent = entry.path.slice(0, entry.path.lastIndexOf("/")) || "/";
    fs_shim_default.mkdirSync(parent, { recursive: true });
    try {
      fs_shim_default.symlinkSync(entry.target, entry.path);
    } catch (error) {
      if (error && error.code === "EEXIST") {
        fs_shim_default.unlinkSync(entry.path);
        fs_shim_default.symlinkSync(entry.target, entry.path);
      } else {
        throw error;
      }
    }
  }
  return {
    entries: manifest.entries.length,
    dirs: dirs.length,
    files: files.length,
    links: links.length,
    copiedBytes,
    busybox: manifest.busybox || null,
    source: manifest.source || "unknown"
  };
}
var installer = null;
fs_shim_default.__setFileInstalledHook((path3, bytes) => {
  if (installer) installer.unpacked(path3, bytes);
});
fs_shim_default.__setFileRenamedHook((from, to) => {
  if (installer) installer.renamed(from, to);
});
function storeMessage() {
  const report = installer ? installer.report() : null;
  if (!report) return null;
  return {
    available: report.available,
    rev: report.identity.rev,
    policy: report.identity.policy,
    format: report.identity.format,
    entries: report.entries,
    overlaid: report.overlaid,
    installed: report.installed,
    rejected: report.rejected,
    stale: report.stale,
    invalidated: report.invalidated,
    orphaned: report.orphaned,
    unsupported: report.unsupported,
    pending: report.pending,
    bytes: report.bytes,
    quota: report.quota,
    quotaPolicy: report.quotaPolicy,
    degraded: report.degraded,
    maxBytes: report.maxBytes,
    bootMs: report.bootMs,
    hits: report.hits,
    misses: report.misses,
    rewrites: report.rewrites,
    scans: report.scans,
    passthrough: report.passthrough,
    unpacked: report.unpacked,
    refusals: report.refusals,
    sticky: report.sticky,
    puts: report.puts
  };
}
async function main() {
  post({ type: "stage", stage: "worker-start", env: WORKER_ENV });
  const config = await Promise.race([
    startPromise,
    new Promise(
      (_, reject) => setTimeout(() => reject(new Error("page never sent the TTY SAB")), 2e4)
    )
  ]);
  const views = attachTty(attachTtyViews(config.sab));
  const ctrl = views.ctrl;
  Atomics.store(ctrl, TTY_INDEX.COLS, Math.max(20, Number(config.cols) || 80));
  Atomics.store(ctrl, TTY_INDEX.ROWS, Math.max(4, Number(config.rows) || 24));
  Atomics.store(ctrl, TTY_INDEX.GUEST_STATE, 0);
  setTtyObserver((stats2) => {
    wakeOutput(ctrl);
    publishStats(stats2, false);
  });
  post({
    type: "stage",
    stage: "tty-attached",
    cols: ttyColumns(),
    rows: ttyRows(),
    sabBytes: config.sab.byteLength,
    /* The page verifies these against its own import.  CTRL_BYTES grew
     * from 64 to 72 when OUT_NOTIFY/WORKER_BEAT were appended; a cached
     * half of the pair must fail loudly, not read the wrong words. */
    ctrlInts: TTY_LAYOUT.ctrlInts,
    ctrlBytes: TTY_LAYOUT.ctrlBytes
  });
  const assetVersion = String(
    config.assetVersion || (() => {
      try {
        return new URL(self.location.href).searchParams.get("v") || "";
      } catch {
        return "";
      }
    })() || "dev"
  );
  bridge = await createNetBridge({
    workerUrl: new URL(
      `./net-worker.bundle.js?v=${encodeURIComponent(assetVersion)}`,
      self.location.href
    ).href,
    config: config.net || {},
    readyTimeoutMs: 2500
  });
  post({
    type: "stage",
    stage: "net-bridge",
    ready: bridge.ready,
    error: bridge.error,
    workerUrl: bridge.workerUrl,
    relay: String(config.net?.relayUrl || ""),
    doh: Array.isArray(config.net?.dohEndpoints) ? config.net.dohEndpoints.length : null
  });
  const baseUrl = new URL("./", self.location.href);
  const manifest = await fetchManifest(baseUrl);
  post({
    type: "stage",
    stage: "image-manifest",
    image: {
      format: manifest.format,
      source: manifest.source,
      entries: manifest.entries.length,
      busybox: manifest.busybox || null
    }
  });
  const installed = await installImage(manifest, baseUrl);
  post({ type: "meta", image: installed });
  const probe = {
    shLink: (() => {
      try {
        return fs_shim_default.readlinkSync("/bin/sh");
      } catch (error2) {
        return "ERR: " + error2.message;
      }
    })(),
    busyboxBytes: (() => {
      try {
        return fs_shim_default.readFileSync("/bin/busybox").byteLength;
      } catch (error2) {
        return "ERR: " + error2.message;
      }
    })(),
    passwd: (() => {
      try {
        return fs_shim_default.readFileSync("/etc/passwd", "utf8").split("\n")[0];
      } catch (error2) {
        return "ERR: " + error2.message;
      }
    })()
  };
  post({ type: "stage", stage: "image-verified", probe });
  if (!installed.busybox || probe.busyboxBytes !== installed.busybox.bytes) {
    throw new Error(
      "/bin/busybox did not read back the image: " + probe.busyboxBytes + " vs " + (installed.busybox && installed.busybox.bytes)
    );
  }
  installer = createInstaller({
    post: (message, transfer) => post(message, transfer),
    maxStoreBytes: Number(config.storeMaxBytes) || 0,
    /* ?storeRev= override: the acceptance gate stands in a different
     * instrumenter revision to prove invalidation happens exactly once. */
    rev: Number(config.storeRev) || 0
  });
  const storeReport = await installer.boot(manifest);
  post({ type: "stage", stage: "store", store: storeMessage() });
  const budget = installer.instrumentImage(manifest);
  post({
    type: "stage",
    stage: "budget",
    budget: {
      path: budget.path,
      shell: budget.shell,
      loops: budget.loops,
      shellLoops: budget.shellLoops,
      modules: budget.modules,
      failures: budget.failures,
      elapsedMs: budget.elapsedMs,
      cached: budget.cached | 0,
      /* The store report is re-sent here because instrumentImage() added
       * the image entries it just persisted; the page's HUD shows one
       * number, not one per stage. */
      store: storeMessage()
    }
  });
  if (budget.path !== "instrumented") {
    post({
      type: "stage",
      stage: "budget-fallback",
      warning: "no loop instrumentation: " + JSON.stringify(budget.failures) + "; a spinning guest can only be recovered by terminating the Worker",
      budget: { path: budget.path, failures: budget.failures }
    });
  }
  __setGuestRoot("/");
  Atomics.store(ctrl, TTY_INDEX.GUEST_STATE, 1);
  post({
    type: "stage",
    stage: "shell-starting",
    options: {
      module: "/bin/sh",
      root: "/",
      cwd: "/home/user",
      argv: ["/bin/sh"],
      env: GUEST_ENV,
      hostExec: { enabled: false },
      net: bridge.ready,
      budget: budget.path,
      budgetLoops: budget.loops,
      storeEntries: storeReport.installed.length
    }
  });
  let rc = 1;
  let error = null;
  const budgetSink = {};
  try {
    rc = runWasm("/bin/sh", {
      root: "/",
      cwd: "/home/user",
      argv: ["/bin/sh"],
      env: GUEST_ENV,
      // V1-V3 host process spawn is deliberately OFF: every applet must
      // be the guest wasm module executed by the in-Worker host.
      hostExec: { enabled: false },
      // Real AF_INET via the nested worker when its handshake succeeded;
      // absent keeps the host's loopback-only datagram model.
      net: bridge.net ?? void 0,
      /* §9 install point (b)/(c): the loader asks the installer, which
       * answers from the store on a hit (no rewriter call), refuses a
       * sticky `unsupported` module without retrying, and rewrites a
       * module it has never seen exactly once. */
      instrument: (bytes, path3) => installer.execHook(bytes, path3),
      budgetSink,
      verbose: false
    });
  } catch (err) {
    error = failureText(err);
    rc = 1;
  }
  Atomics.store(ctrl, TTY_INDEX.GUEST_STATE, 2);
  Atomics.store(ctrl, TTY_INDEX.OUT_CLOSED, 1);
  Atomics.notify(ctrl, TTY_INDEX.OUT_CLOSED);
  const stats = ttyStats();
  publishStats(stats, true);
  const finalNet = netStats(true);
  if (bridge) {
    bridge.terminate();
    bridge = null;
  }
  post({
    type: "exit",
    rc,
    error,
    budget: {
      path: budget.path,
      shell: budget.shell,
      loops: budget.loops,
      failures: budget.failures,
      elapsedMs: budget.elapsedMs,
      tty: ttyStats().budgetEdges,
      /* What the execve-time loader did after boot (apk-installed apps). */
      exec: budgetSink.exec || null
    },
    /* The installer's post-run accounting: rewrites/scans/hits are the
     * numbers that prove a warm store did no work. */
    store: storeMessage(),
    stats,
    net: finalNet,
    hostStdout: __hostStdout(),
    hostStderr: __hostStderr(),
    elapsedMs: Date.now() - startedAt,
    env: WORKER_ENV
  });
}
main().catch((err) => {
  postError("worker", err);
  const stats = (() => {
    try {
      return ttyStats();
    } catch {
      return null;
    }
  })();
  post({
    type: "exit",
    rc: 1,
    error: failureText(err),
    stats,
    hostStdout: __hostStdout(),
    hostStderr: __hostStderr(),
    elapsedMs: Date.now() - startedAt,
    env: WORKER_ENV
  });
});
self.addEventListener("error", (event) => {
  postError("worker-error-event", event.error || event.message || "unknown error");
});
self.addEventListener("unhandledrejection", (event) => {
  postError("worker-unhandledrejection", event.reason || "unknown rejection");
});
