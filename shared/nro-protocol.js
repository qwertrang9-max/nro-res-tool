/**
 * Core NRO Resource Protocol Engine (Browser + Node.js compatible)
 * Ported faithfully from NroResTool.Core (Writer, Reader, Session, Puller, Store).
 */

export const DEFAULT_VERSION = 'Pc platform xxx|2.4.7';

export const DEFAULT_VERSIONS = [
  'Pc platform xxx|2.3.7',
  DEFAULT_VERSION,
  'Pc platform xxx|2.5.1',
  'Pc platform xxx|2.6.1',
  'Pc platform xxx|2.6.7',
  'Pc platform xxx|2.7.9',
];

const SERVER_WS_ALIASES = new Map([
  ['game.nrobang.xyz', 'wss://nrobang.xyz/game-ws'],
  ['nrobang.xyz', 'wss://nrobang.xyz/game-ws'],
  ['nrobang.xyz/game-ws', 'wss://nrobang.xyz/game-ws'],
]);

export function resolveServerTarget(host, port = 14445) {
  const raw = String(host ?? '').trim();
  const parsedPort = Number.parseInt(port ?? 14445, 10) || 14445;

  if (/^wss?:\/\//i.test(raw)) {
    let parsedHost = raw;
    let wsPort = parsedPort;
    try {
      const u = new URL(raw);
      parsedHost = u.hostname || raw;
      wsPort = u.port ? Number.parseInt(u.port, 10) : u.protocol === 'wss:' ? 443 : 80;
    } catch {
      // keep raw
    }
    return {
      kind: 'ws',
      url: raw,
      host: parsedHost,
      port: wsPort,
      aliasFrom: null,
    };
  }

  let cleanHost = raw;
  let effectivePort = parsedPort;
  const hostPortMatch = raw.match(/^([^/:]+):(\d+)$/);
  if (hostPortMatch) {
    cleanHost = hostPortMatch[1];
    effectivePort = Number.parseInt(hostPortMatch[2], 10) || parsedPort;
  }

  const lower = cleanHost.toLowerCase();
  const lowerRaw = raw.toLowerCase().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const aliasUrl = SERVER_WS_ALIASES.get(lower) || SERVER_WS_ALIASES.get(lowerRaw);
  if (aliasUrl) {
    let targetHost = cleanHost;
    try {
      targetHost = new URL(aliasUrl).hostname || cleanHost;
    } catch {
      // ignore
    }
    return {
      kind: 'ws',
      url: aliasUrl,
      host: targetHost,
      port: 443,
      aliasFrom: raw,
    };
  }

  return {
    kind: 'tcp',
    url: null,
    host: cleanHost,
    port: effectivePort,
    aliasFrom: null,
  };
}

export function createWebSocketTransport(wsUrl, timeoutMs = 15000, WebSocketImpl = globalThis.WebSocket) {
  if (typeof WebSocketImpl !== 'function') {
    return Promise.reject(
      new PullAbortedError('Môi trường hiện tại không hỗ trợ WebSocket.')
    );
  }
  return new Promise((resolve, reject) => {
    let ws;
    try {
      ws = new WebSocketImpl(wsUrl);
    } catch (err) {
      reject(new PullAbortedError(`URL WebSocket không hợp lệ (${wsUrl}): ${err.message}`));
      return;
    }
    ws.binaryType = 'arraybuffer';

    let settled = false;
    const dataHandlers = [];
    const closeHandlers = [];
    const errorHandlers = [];

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try {
          ws.close();
        } catch {
          // ignore
        }
        const err = new ConnectionLostError(`Kết nối WebSocket ${wsUrl} quá thời gian (${timeoutMs}ms)`);
        err.code = 'ETIMEDOUT';
        reject(err);
      }
    }, timeoutMs);

    ws.addEventListener('open', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        write(uint8) {
          if (ws.readyState === 1) {
            ws.send(uint8);
          }
        },
        close() {
          try {
            if (ws.readyState === 0 || ws.readyState === 1) {
              ws.close();
            }
          } catch {
            // ignore
          }
        },
        onData(cb) {
          dataHandlers.push(cb);
        },
        onClose(cb) {
          closeHandlers.push(cb);
        },
        onError(cb) {
          errorHandlers.push(cb);
        },
      });
    });

    ws.addEventListener('message', async (ev) => {
      try {
        let bytes = null;
        if (ev.data instanceof ArrayBuffer) {
          bytes = new Uint8Array(ev.data);
        } else if (ArrayBuffer.isView(ev.data)) {
          bytes = new Uint8Array(ev.data.buffer, ev.data.byteOffset, ev.data.byteLength);
        } else if (typeof Blob !== 'undefined' && ev.data instanceof Blob) {
          bytes = new Uint8Array(await ev.data.arrayBuffer());
        }
        if (bytes) {
          for (const cb of dataHandlers) cb(bytes);
        }
      } catch {
        // ignore malformed frame
      }
    });

    ws.addEventListener('close', () => {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(new ConnectionLostError(`Server đóng WebSocket trước khi kết nối (${wsUrl})`));
        return;
      }
      for (const cb of closeHandlers) cb();
    });

    ws.addEventListener('error', () => {
      const err = new ConnectionLostError(`Lỗi kết nối WebSocket (${wsUrl})`);
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        reject(err);
      } else {
        for (const cb of errorHandlers) cb(err);
      }
    });
  });
}

export const BIG_COMMANDS = new Set([-32, -66, 11, -67, -74, -87, 66, 12]);
export const MAX_PACKET_SIZE = 67108864; // 64 MiB

export class ConnectionLostError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConnectionLostError';
  }
}

export class PullAbortedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'PullAbortedError';
  }
}

export class PullCancelledError extends Error {
  constructor(message = 'Đã dừng theo yêu cầu') {
    super(message);
    this.name = 'PullCancelledError';
  }
}

export function isBigCommand(cmd) {
  return BIG_COMMANDS.has(toSByte(cmd));
}

export function toSByte(value) {
  return (value << 24) >> 24;
}

export function versionNumber(version) {
  const raw = String(version ?? '').trim();
  if (!raw) return 0;
  const parts = raw.split('|').map((s) => s.trim());
  const startIdx = parts.length > 1 ? 1 : 0;

  for (let i = startIdx; i < parts.length; i++) {
    const dotted = parts[i].match(/(\d+(?:\.\d+)+)/);
    if (dotted) {
      const parsed = Number.parseInt(dotted[1].replace(/\./g, ''), 10);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  for (let i = startIdx; i < parts.length; i++) {
    const plainVer = parts[i].match(/^v?(\d{3,4})$/i);
    if (plainVer) {
      const parsed = Number.parseInt(plainVer[1], 10);
      if (Number.isFinite(parsed)) return parsed;
    }
  }

  const fallback = parts[startIdx] ?? parts[0] ?? '';
  let digits = '';
  for (let i = 0; i < fallback.length; i++) {
    const c = fallback.charCodeAt(i);
    if (c >= 48 && c <= 57) {
      digits += fallback[i];
    }
  }
  const parsed = Number.parseInt(digits, 10);
  return Number.isFinite(parsed) ? parsed : 0;
}

function shortVersionLabel(version) {
  const parts = String(version ?? '')
    .split('|')
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length >= 2) return parts[1];
  return parts[0] || String(version ?? '');
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_IEND_NO_CRC = [0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44];
const PNG_IEND_CRC = [0xae, 0x42, 0x60, 0x82];
const J2ME_PNG_XOR_KEY = [0xea, 0x02, 0x0c, 0x04, 0x05, 0x02, 0xf6];

function hasPngSignature(buf) {
  if (!buf || buf.length < 8) return false;
  for (let i = 0; i < 8; i++) {
    if (buf[i] !== PNG_SIG[i]) return false;
  }
  return true;
}

function repairSplicedPngLength(buf, splicePos = 51) {
  if (!buf || buf.length < splicePos + 12) return buf;
  for (let i = 0; i < 8; i++) {
    if (buf[buf.length - 8 + i] !== PNG_IEND_NO_CRC[i]) return buf;
  }
  const leLen =
    (buf[splicePos] |
      (buf[splicePos + 1] << 8) |
      (buf[splicePos + 2] << 16) |
      (buf[splicePos + 3] << 24)) >>>
    0;
  if (leLen !== buf.length) return buf;
  const fixed = new Uint8Array(buf.length);
  fixed.set(buf.subarray(0, splicePos), 0);
  fixed.set(buf.subarray(splicePos + 4), splicePos);
  fixed.set(PNG_IEND_CRC, buf.length - 4);
  return fixed;
}

function tryUnreversePngPrefix(data, revLen) {
  if (revLen < 8 || revLen > data.length || data.length < 16) return null;
  const at = (pos) => (pos < revLen ? data[revLen - 1 - pos] : data[pos]);
  for (let i = 0; i < 8; i++) {
    if (at(i) !== PNG_SIG[i]) return null;
  }
  // Verify PNG IHDR chunk tag at bytes 12..15 ('I', 'H', 'D', 'R')
  if (at(12) !== 0x49 || at(13) !== 0x48 || at(14) !== 0x44 || at(15) !== 0x52) {
    return null;
  }
  const out = new Uint8Array(data.length);
  for (let i = 0; i < revLen; i++) {
    out[i] = data[revLen - 1 - i];
  }
  if (revLen < data.length) {
    out.set(data.subarray(revLen), revLen);
  }
  return repairSplicedPngLength(out, revLen);
}

/**
 * Automatically restores scrambled PNG payloads used by variant NRO servers/clients:
 *  1. Reversed leading bytes (e.g. first 51 bytes reversed in DPNRO02 / Girlkun variants, including 4-byte length splice, or full-buffer reversal)
 *  2. Teamobi J2ME 7-byte XOR mask ("cRBC..." header)
 */
export function normalizePngBytes(input) {
  if (!input) return input;
  const data =
    input instanceof Uint8Array
      ? input
      : ArrayBuffer.isView(input)
        ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
        : input instanceof ArrayBuffer
          ? new Uint8Array(input)
          : null;
  if (!data || data.length < 16) return data || input;
  if (hasPngSignature(data)) return repairSplicedPngLength(data, 51);

  // 1) Check reversed leading N bytes (scan first 512 bytes for reversed PNG signature 0A 1A 0A 0D 47 4E 50 89)
  const maxScan = Math.min(data.length - 8, 512);
  for (let idx = 0; idx <= maxScan; idx++) {
    if (
      data[idx] === 0x0a &&
      data[idx + 1] === 0x1a &&
      data[idx + 2] === 0x0a &&
      data[idx + 3] === 0x0d &&
      data[idx + 4] === 0x47 &&
      data[idx + 5] === 0x4e &&
      data[idx + 6] === 0x50 &&
      data[idx + 7] === 0x89
    ) {
      const restored = tryUnreversePngPrefix(data, idx + 8);
      if (restored) return restored;
    }
  }
  if (data.length - 8 > maxScan) {
    const restoredFull = tryUnreversePngPrefix(data, data.length);
    if (restoredFull) return restoredFull;
  }

  // 2) Check Teamobi J2ME 7-byte XOR mask
  let matchesXor = true;
  for (let i = 0; i < 8; i++) {
    if ((data[i] ^ J2ME_PNG_XOR_KEY[i % 7]) !== PNG_SIG[i]) {
      matchesXor = false;
      break;
    }
  }
  if (
    matchesXor &&
    (data[12] ^ J2ME_PNG_XOR_KEY[12 % 7]) === 0x49 &&
    (data[13] ^ J2ME_PNG_XOR_KEY[13 % 7]) === 0x48 &&
    (data[14] ^ J2ME_PNG_XOR_KEY[14 % 7]) === 0x44 &&
    (data[15] ^ J2ME_PNG_XOR_KEY[15 % 7]) === 0x52
  ) {
    const out = new Uint8Array(data.length);
    for (let i = 0; i < data.length; i++) {
      out[i] = data[i] ^ J2ME_PNG_XOR_KEY[i % 7];
    }
    return out;
  }

  return data;
}

export function formatHex(data, limit = 32) {
  if (!data || data.length === 0) return '(rỗng)';
  const len = Math.min(data.length, limit);
  const parts = [];
  for (let i = 0; i < len; i++) {
    parts.push(data[i].toString(16).toUpperCase().padStart(2, '0'));
  }
  return parts.join(' ');
}

export function isRetryableError(err) {
  if (!err) return false;
  if (err instanceof ConnectionLostError) return true;
  if (err.name === 'ConnectionLostError' || err.name === 'TimeoutError') return true;
  const code = err.code || '';
  return (
    code === 'ECONNRESET' ||
    code === 'ECONNREFUSED' ||
    code === 'ETIMEDOUT' ||
    code === 'EPIPE' ||
    code === 'EHOSTUNREACH'
  );
}

/**
 * Binary writer matching Java DataOutputStream / NroResTool Writer.cs
 * including Modified UTF-8 encoding.
 */
export class NroWriter {
  constructor(initialCapacity = 64) {
    this.buf = new Uint8Array(initialCapacity);
    this.len = 0;
  }

  _ensure(extra) {
    if (this.len + extra <= this.buf.length) return;
    let nextCap = this.buf.length * 2;
    while (nextCap < this.len + extra) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.len), 0);
    this.buf = next;
  }

  byte(value) {
    this._ensure(1);
    this.buf[this.len++] = value & 0xff;
    return this;
  }

  bool(value) {
    return this.byte(value ? 1 : 0);
  }

  short(value) {
    this._ensure(2);
    this.buf[this.len++] = (value >> 8) & 0xff;
    this.buf[this.len++] = value & 0xff;
    return this;
  }

  int(value) {
    this._ensure(4);
    this.buf[this.len++] = (value >>> 24) & 0xff;
    this.buf[this.len++] = (value >>> 16) & 0xff;
    this.buf[this.len++] = (value >>> 8) & 0xff;
    this.buf[this.len++] = value & 0xff;
    return this;
  }

  raw(bytes) {
    if (!bytes || bytes.length === 0) return this;
    this._ensure(bytes.length);
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
    return this;
  }

  utf(value) {
    const encoded = NroWriter.encodeModifiedUtf8(value);
    this.short(encoded.length);
    this.raw(encoded);
    return this;
  }

  data() {
    return this.buf.slice(0, this.len);
  }

  static encodeModifiedUtf8(value) {
    if (!value) return new Uint8Array(0);
    const out = [];
    for (let i = 0; i < value.length; i++) {
      const c = value.charCodeAt(i);
      if (c >= 0x0001 && c <= 0x007f) {
        out.push(c);
      } else if (c <= 0x07ff) {
        out.push(0xc0 | (c >> 6));
        out.push(0x80 | (c & 0x3f));
      } else {
        out.push(0xe0 | (c >> 12));
        out.push(0x80 | ((c >> 6) & 0x3f));
        out.push(0x80 | (c & 0x3f));
      }
    }
    return new Uint8Array(out);
  }
}

/**
 * Binary reader matching NroResTool Reader.cs
 */
export class NroReader {
  constructor(data) {
    this.data = data instanceof Uint8Array ? data : new Uint8Array(data || 0);
    this.pos = 0;
  }

  get left() {
    return this.data.length - this.pos;
  }

  byte() {
    if (this.pos >= this.data.length) {
      throw new Error('Gói tin không đủ dữ liệu');
    }
    return this.data[this.pos++] & 0xff;
  }

  sbyte() {
    return toSByte(this.byte());
  }

  bool() {
    return this.byte() !== 0;
  }

  short() {
    const b0 = this.byte();
    const b1 = this.byte();
    return ((b0 << 8) | b1) << 16 >> 16;
  }

  ushort() {
    const b0 = this.byte();
    const b1 = this.byte();
    return (b0 << 8) | b1;
  }

  int() {
    const b0 = this.byte();
    const b1 = this.byte();
    const b2 = this.byte();
    const b3 = this.byte();
    return (b0 << 24) | (b1 << 16) | (b2 << 8) | b3;
  }

  peekInt(offset = 0) {
    const idx = this.pos + offset;
    if (idx < 0 || idx + 4 > this.data.length) return -1;
    return (
      (this.data[idx] << 24) |
      (this.data[idx + 1] << 16) |
      (this.data[idx + 2] << 8) |
      this.data[idx + 3]
    );
  }

  bytes(count) {
    if (count < 0 || this.pos + count > this.data.length) {
      throw new Error(`Không đủ ${count} byte trong gói tin`);
    }
    const slice = this.data.slice(this.pos, this.pos + count);
    this.pos += count;
    return slice;
  }

  rest() {
    return this.bytes(this.left);
  }

  skip(count) {
    if (count < 0 || this.pos + count > this.data.length) {
      throw new Error(`Không đủ ${count} byte để bỏ qua`);
    }
    this.pos += count;
  }

  utf() {
    const len = this.ushort();
    const arr = this.bytes(len);
    let result = '';
    let i = 0;
    while (i < arr.length) {
      const b1 = arr[i++];
      if (b1 < 128) {
        result += String.fromCharCode(b1);
      } else if ((b1 & 0xe0) === 0xc0 && i < arr.length) {
        const b2 = arr[i++];
        result += String.fromCharCode(((b1 & 0x1f) << 6) | (b2 & 0x3f));
      } else if ((b1 & 0xf0) === 0xe0 && i + 1 < arr.length) {
        const b2 = arr[i++];
        const b3 = arr[i++];
        result += String.fromCharCode(((b1 & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f));
      } else {
        result += '?';
      }
    }
    return result;
  }
}

export class NroMessage {
  constructor(command, data) {
    this.command = toSByte(command);
    this.data = data instanceof Uint8Array ? data : new Uint8Array(data || 0);
  }

  reader() {
    return new NroReader(this.data);
  }
}

/**
 * Clean filenames & build relative resource paths matching Store.cs
 */
const RESERVED_WINDOWS_NAMES = new Set(['CON', 'PRN', 'AUX', 'NUL']);

export function cleanFileName(name) {
  if (!name) return '_';
  let out = '';
  for (let i = 0; i < name.length; i++) {
    const ch = name[i];
    const code = name.charCodeAt(i);
    if (ch === '/') {
      out += ' ; ';
    } else if (code < 32 || '\\:*?"<>|'.includes(ch)) {
      out += '_';
    } else {
      out += ch;
    }
  }
  out = out.replace(/[ .]+$/, '');
  if (!out) out = '_';
  if (out.length > 150) out = out.slice(0, 150);

  let upper = out.toUpperCase();
  const dotIdx = upper.indexOf('.');
  if (dotIdx >= 0) upper = upper.slice(0, dotIdx);
  const isReserved =
    RESERVED_WINDOWS_NAMES.has(upper) ||
    (upper.length === 4 &&
      (upper.startsWith('COM') || upper.startsWith('LPT')) &&
      upper[3] >= '1' &&
      upper[3] <= '9');
  return isReserved ? `_${out}` : out;
}

export const StorePaths = {
  imgSource(zoom, name) {
    return `x${zoom}/ImgSources/${cleanFileName(name)}.png`;
  },
  icon(zoom, id) {
    return `x${zoom}/icon/${id}.png`;
  },
  effect(zoom, id) {
    return `x${zoom}/effect/${id}.png`;
  },
  bgItem(zoom, id) {
    return `x${zoom}/bgItem/${id}.png`;
  },
  imgByName(zoom, name, frame) {
    return `x${zoom}/ImgByName/${cleanFileName(name)}_${frame}.png`;
  },
  mobImage(zoom, id, type) {
    return `Monster/x${zoom}/Image/ImageMonster_${id}_${type}.png`;
  },
  mobData(zoom, id, type) {
    return `Monster/x${zoom}/Data/DataMonster_${id}_${type}`;
  },
  mobFrame(id) {
    return `Monster/frameHT_NEWBOSS_${id}`;
  },
};

/**
 * Streaming packet decoder + XOR session cipher.
 * Safe across arbitrary TCP / WebSocket chunk boundaries.
 */
export class NroSession {
  constructor(transport) {
    this.transport = transport;
    this.key = new Uint8Array(0);
    this.readIndex = 0;
    this.writeIndex = 0;
    this.hasKey = false;
    this.version = 0;
    this.keyLength = 0;

    this._buf = new Uint8Array(65536);
    this._bufStart = 0;
    this._bufEnd = 0;
    this._state = 'CMD'; // 'CMD' | 'LEN2' | 'LEN3' | 'BODY'
    this._pendingCmd = 0;
    this._pendingSize = 0;

    this._queue = [];
    this._waiter = null;
    this._closed = false;
    this._closeReason = null;
    this.lastByteAt = Date.now();

    this.transport.onData((chunk) => this._onChunk(chunk));
    this.transport.onClose(() => this._onTransportClosed('Server đã đóng kết nối'));
    this.transport.onError((err) =>
      this._onTransportClosed(err?.message || 'Lỗi kết nối socket')
    );
  }

  get closed() {
    return this._closed;
  }

  _available() {
    return this._bufEnd - this._bufStart;
  }

  _appendBytes(chunk) {
    const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    if (bytes.length === 0) return;
    const avail = this._available();
    if (this._bufEnd + bytes.length > this._buf.length) {
      if (avail + bytes.length <= this._buf.length) {
        this._buf.copyWithin(0, this._bufStart, this._bufEnd);
        this._bufStart = 0;
        this._bufEnd = avail;
      } else {
        let nextCap = Math.max(this._buf.length * 2, avail + bytes.length);
        const next = new Uint8Array(nextCap);
        if (avail > 0) {
          next.set(this._buf.subarray(this._bufStart, this._bufEnd), 0);
        }
        this._buf = next;
        this._bufStart = 0;
        this._bufEnd = avail;
      }
    }
    this._buf.set(bytes, this._bufEnd);
    this._bufEnd += bytes.length;
  }

  _readByte() {
    const b = this._buf[this._bufStart++];
    if (this._bufStart === this._bufEnd) {
      this._bufStart = 0;
      this._bufEnd = 0;
    }
    return b & 0xff;
  }

  _readSlice(count) {
    const slice = this._buf.slice(this._bufStart, this._bufStart + count);
    this._bufStart += count;
    if (this._bufStart === this._bufEnd) {
      this._bufStart = 0;
      this._bufEnd = 0;
    }
    return slice;
  }

  _decode(value) {
    const res = (value ^ this.key[this.readIndex]) & 0xff;
    this.readIndex = (this.readIndex + 1) % this.key.length;
    return res;
  }

  _encode(value) {
    const res = (value ^ this.key[this.writeIndex]) & 0xff;
    this.writeIndex = (this.writeIndex + 1) % this.key.length;
    return res;
  }

  _nextByte() {
    const b = this._readByte();
    return this.hasKey ? this._decode(b) : b;
  }

  _onChunk(chunk) {
    if (this._closed) return;
    this.lastByteAt = Date.now();
    try {
      this._appendBytes(chunk);
      while (true) {
        if (this._state === 'CMD') {
          if (this._available() < 1) break;
          const raw = this._readByte();
          const decoded = this.hasKey ? this._decode(raw) : raw;
          this._pendingCmd = toSByte(decoded);
          this._state = isBigCommand(this._pendingCmd) ? 'LEN3' : 'LEN2';
        } else if (this._state === 'LEN2') {
          if (this._available() < 2) break;
          const b0 = this._nextByte();
          const b1 = this._nextByte();
          this._pendingSize = (b0 << 8) | b1;
          if (this._pendingSize < 0 || this._pendingSize > MAX_PACKET_SIZE) {
            throw new Error(`Gói tin sai kích thước: ${this._pendingSize}`);
          }
          this._state = 'BODY';
        } else if (this._state === 'LEN3') {
          if (this._available() < 3) break;
          const b0 = this._nextByte();
          const b1 = this._nextByte();
          const b2 = this._nextByte();
          this._pendingSize =
            ((b0 + 128) & 0xff) |
            (((b1 + 128) & 0xff) << 8) |
            (((b2 + 128) & 0xff) << 16);
          if (this._pendingSize < 0 || this._pendingSize > MAX_PACKET_SIZE) {
            throw new Error(`Gói tin sai kích thước: ${this._pendingSize}`);
          }
          this._state = 'BODY';
        } else if (this._state === 'BODY') {
          if (this._available() < this._pendingSize) break;
          const payload = this._readSlice(this._pendingSize);
          if (this.hasKey) {
            for (let i = 0; i < payload.length; i++) {
              payload[i] = this._decode(payload[i]);
            }
          }
          const msg = new NroMessage(this._pendingCmd, payload);
          this._state = 'CMD';
          // Handle key initialization immediately so subsequent frames in the same chunk decode properly
          if (!this.hasKey && msg.command === -27) {
            this._applyKeyMessage(msg);
          }
          this._enqueue(msg);
        }
      }
    } catch (err) {
      this._onTransportClosed(err?.message || 'Lỗi giải mã gói tin');
    }
  }

  _applyKeyMessage(msg) {
    const keyLen = msg.data.length > 0 ? msg.data[0] : 0;
    if (keyLen <= 0 || keyLen >= 128 || msg.data.length < keyLen + 1) {
      throw new ConnectionLostError(
        `Gói key lạ (${msg.data.length} byte): ${formatHex(msg.data)}`
      );
    }
    const key = new Uint8Array(keyLen);
    for (let i = 0; i < keyLen; i++) {
      key[i] = i === 0 ? msg.data[1] : msg.data[1 + i] ^ key[i - 1];
    }
    this.key = key;
    this.keyLength = keyLen;
    this.readIndex = 0;
    this.writeIndex = 0;
    this.hasKey = true;
  }

  _enqueue(msg) {
    if (this._waiter) {
      const waiter = this._waiter;
      this._waiter = null;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(msg);
    } else {
      this._queue.push(msg);
    }
  }

  _onTransportClosed(reason) {
    if (this._closed) return;
    this._closed = true;
    this._closeReason = reason;
    if (this._waiter) {
      const waiter = this._waiter;
      this._waiter = null;
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(null);
    }
  }

  hasQueued() {
    return this._queue.length > 0;
  }

  takeNow() {
    return this._queue.length > 0 ? this._queue.shift() : null;
  }

  take(timeoutMs) {
    if (this._queue.length > 0) {
      return Promise.resolve(this._queue.shift());
    }
    if (this._closed) {
      return Promise.resolve(null);
    }
    return new Promise((resolve) => {
      let timer = null;
      const waiter = {
        resolve,
        timer: null,
      };
      if (timeoutMs >= 0) {
        timer = setTimeout(() => {
          if (this._waiter === waiter) {
            this._waiter = null;
            resolve(null);
          }
        }, timeoutMs);
        waiter.timer = timer;
      }
      this._waiter = waiter;
    });
  }

  send(command, data) {
    if (this._closed) {
      throw new ConnectionLostError('Chưa kết nối tới server');
    }
    const payload = data ? (data instanceof Uint8Array ? data : new Uint8Array(data)) : new Uint8Array(0);
    const out = new Uint8Array(payload.length + 3);
    const cmdByte = command & 0xff;
    out[0] = this.hasKey ? this._encode(cmdByte) : cmdByte;
    const len = payload.length;
    const lenHi = (len >> 8) & 0xff;
    const lenLo = len & 0xff;
    out[1] = this.hasKey ? this._encode(lenHi) : lenHi;
    out[2] = this.hasKey ? this._encode(lenLo) : lenLo;
    for (let i = 0; i < len; i++) {
      out[3 + i] = this.hasKey ? this._encode(payload[i]) : payload[i];
    }
    try {
      this.transport.write(out);
    } catch (err) {
      throw new ConnectionLostError(`Gửi gói tin lỗi: ${err?.message || err}`);
    }
  }

  async getKey(timeoutMs = 15000) {
    this.send(-27, null);
    const deadline = Date.now() + timeoutMs;
    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new ConnectionLostError(`Server không phản hồi key (${timeoutMs}ms)`);
      }
      const msg = await this.take(remaining);
      if (!msg) {
        if (this._closed) {
          throw new ConnectionLostError(this._closeReason || 'Server đóng kết nối trước khi gửi key');
        }
        throw new ConnectionLostError(`Server không phản hồi key (${timeoutMs}ms)`);
      }
      if (msg.command !== -27) {
        throw new ConnectionLostError(`Server không gửi key (nhận CMD ${msg.command})`);
      }
      if (!this.hasKey) {
        throw new ConnectionLostError('Không khởi tạo được key từ gói -27');
      }
      return;
    }
  }

  setClientInfo(zoom, version) {
    const w = new NroWriter()
      .byte(2)
      .byte(0)
      .byte(zoom)
      .bool(false)
      .int(800)
      .int(600)
      .bool(true)
      .bool(false)
      .utf(version);
    this.send(-29, w.data());
  }

  login(user, pass, version, type = 0) {
    const w = new NroWriter()
      .byte(0)
      .utf(user)
      .utf(pass)
      .utf(version)
      .byte(type);
    this.send(-29, w.data());
  }

  loginGuest(user = '') {
    const w = new NroWriter()
      .byte(1)
      .utf(user)
      .utf('a');
    this.send(-29, w.data());
  }

  createChar(name, gender = 0, hair = 64) {
    const w = new NroWriter()
      .byte(2)
      .utf(name)
      .byte(gender)
      .byte(hair);
    this.send(-28, w.data());
  }

  finishUpdate() {
    this.send(-38, null);
  }

  close() {
    if (this._closed) return;
    this._onTransportClosed('Đã đóng kết nối');
    try {
      this.transport.close();
    } catch {
      // ignore
    }
  }
}

export function generateImgByNameList(customNames = [], namesAll = true) {
  const set = new Set();
  for (const name of customNames) {
    const trimmed = String(name ?? '').trim();
    if (trimmed.length > 0) set.add(trimmed);
  }
  if (namesAll) {
    for (const extra of ['aura_off', 'aura_off_2', 'aura_on', 'aura_on_2']) {
      set.add(extra);
    }
    for (let i = 0; i <= 100; i++) {
      set.add(`mount_${i}`);
      for (let j = 0; j <= 2; j++) {
        set.add(`mount_${i}_${j}`);
      }
    }
    for (let k = 0; k <= 120; k++) {
      for (let l = 0; l <= 2; l++) {
        set.add(`aura_${k}_${l}`);
      }
    }
    for (let k = 0; k <= 50; k++) {
      for (let l = 0; l <= 2; l++) {
        set.add(`set_eff_${k}_${l}`);
      }
    }
    for (let m = 0; m <= 40; m++) {
      for (let n = 0; n <= 2; n++) {
        set.add(`hat_sau_${m}_${n}`);
      }
    }
    for (let s = 0; s <= 70; s++) {
      for (let lvl = 0; lvl <= 4; lvl++) {
        for (let fr = 0; fr <= 8; fr++) {
          set.add(`Skills_${s}_${lvl}_${fr}`);
        }
      }
    }
    for (let b = 0; b <= 60; b++) {
      set.add(`banner_${b}`);
      set.add(`log_${b}`);
    }
  }
  const list = Array.from(set);
  // Exact ordinal sort matching C# StringComparer.Ordinal
  list.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return list;
}

function makeRange(from, to) {
  const list = [];
  const start = Math.max(0, from | 0);
  const end = to | 0;
  for (let i = start; i <= end; i++) {
    list.push(i);
  }
  return list;
}

function sliceIds(ids, part, parts) {
  if (parts <= 1 || ids.length === 0) return ids;
  const start = Math.floor((part * ids.length) / parts);
  const end = Math.floor(((part + 1) * ids.length) / parts);
  return ids.slice(start, Math.max(start, end));
}

function samplePayloads(ids, buildPayload) {
  const out = [];
  const count = Math.min(8, ids.length);
  for (let i = 0; i < count; i++) {
    const index = count > 1 ? Math.floor((i * (ids.length - 1)) / (count - 1)) : 0;
    out.push(buildPayload(ids[index]));
  }
  return out;
}

function imgByNameSamples(customNames, allNames) {
  const popular = [
    'mount_0_0', 'mount_15_0', 'mount_45_0', 'mount_80_0', 'mount_5',
    'aura_0_0', 'aura_15_0', 'aura_35_0', 'aura_50_0', 'aura_80_0', 'aura_95_0',
    'set_eff_4_0', 'set_eff_7_0', 'hat_sau_0_0', 'hat_sau_20_0',
    'Skills_1_1_1', 'Skills_5_2_3', 'Skills_10_2_0', 'Skills_24_1_0', 'Skills_25_1_0',
    'Skills_45_3_0', 'banner_0', 'log_0',
  ];
  const out = [];
  for (const name of customNames) {
    const t = String(name ?? '').trim();
    if (t.length > 0 && out.length < 24) {
      out.push(new NroWriter().utf(t).data());
    }
  }
  const set = new Set(allNames);
  for (const sample of popular) {
    if (out.length < 24 && set.has(sample)) {
      out.push(new NroWriter().utf(sample).data());
    }
  }
  if (out.length > 0) return out;
  const count = Math.min(24, allNames.length);
  for (let i = 0; i < count; i++) {
    const idx = count > 1 ? Math.floor((i * (allNames.length - 1)) / (count - 1)) : 0;
    out.push(new NroWriter().utf(allNames[idx]).data());
  }
  return out;
}

function readMessageText(msg) {
  try {
    return msg.reader().utf();
  } catch {
    return '(không đọc được)';
  }
}

export function normalizeOptions(input = {}) {
  const host = String(input.host ?? '127.0.0.1').trim();
  const port = Number.parseInt(input.port ?? 14445, 10) || 14445;
  const target = resolveServerTarget(host, port);
  const rawMode = String(input.mode ?? '').trim().toLowerCase();
  const mode =
    rawMode === 'guest' || rawMode === 'userao' || Boolean(input.byGuest)
      ? 'guest'
      : rawMode === 'account' || Boolean(input.byAccount)
        ? 'account'
        : 'session';
  const rawSendDelay = input.sendDelay ?? input.sendDelayMs;
  const sendDelay =
    rawSendDelay !== undefined && rawSendDelay !== '' && rawSendDelay !== null
      ? Math.max(0, Number.parseInt(rawSendDelay, 10) || 0)
      : target.kind === 'ws'
        ? 22
        : 0;
  const sequentialZooms =
    input.sequentialZooms !== undefined && input.sequentialZooms !== ''
      ? Boolean(input.sequentialZooms)
      : target.kind === 'ws' || mode === 'account';

  return {
    host,
    port,
    mode,
    byAccount: mode === 'account',
    byGuest: mode === 'guest',
    user: String(input.user ?? '').trim(),
    pass: String(input.pass ?? ''),
    version: String(input.version ?? DEFAULT_VERSION).trim() || DEFAULT_VERSION,
    zooms: Array.isArray(input.zooms) && input.zooms.length === 4
      ? input.zooms.map(Boolean)
      : [true, true, true, true],
    imgSources: input.imgSources !== false,
    imgByName: input.imgByName !== false,
    icon: input.icon !== false,
    bgItem: input.bgItem !== false,
    effect: input.effect !== false,
    mob: input.mob !== false,
    namesAll: input.namesAll !== false,
    names: Array.isArray(input.names) ? input.names : [],
    iconFrom: Math.max(0, Number.parseInt(input.iconFrom ?? 0, 10) || 0),
    iconTo: Math.max(0, Number.parseInt(input.iconTo ?? 18000, 10) || 0),
    bgItemFrom: Math.max(0, Number.parseInt(input.bgItemFrom ?? 0, 10) || 0),
    bgItemTo: Math.max(0, Number.parseInt(input.bgItemTo ?? 400, 10) || 0),
    effectFrom: Math.max(0, Number.parseInt(input.effectFrom ?? 0, 10) || 0),
    effectTo: Math.max(0, Number.parseInt(input.effectTo ?? 1100, 10) || 0),
    mobFrom: Math.max(0, Number.parseInt(input.mobFrom ?? 0, 10) || 0),
    mobTo: Math.max(0, Number.parseInt(input.mobTo ?? 120, 10) || 0),
    sessions: Math.max(1, Number.parseInt(input.sessions ?? 1, 10) || 1),
    window: Math.max(1, Number.parseInt(input.window ?? 48, 10) || 48),
    timeout: Math.max(500, Number.parseInt(input.timeout ?? 6000, 10) || 6000),
    sendDelay,
    sequentialZooms,
    connectTimeout: Math.max(1000, Number.parseInt(input.connectTimeout ?? 15000, 10) || 15000),
    idleTimeout: Math.max(1000, Number.parseInt(input.idleTimeout ?? 30000, 10) || 30000),
    reconnect: input.reconnect !== false,
    maxReconnect: Math.max(0, Number.parseInt(input.maxReconnect ?? 15, 10) || 0),
    reconnectWait: Math.max(1, Number.parseInt(input.reconnectWait ?? 8, 10) || 8),
    autoCreateChar: input.autoCreateChar !== false,
  };
}

const yieldLoop = () => new Promise((resolve) => setTimeout(resolve, 0));

function bytesEqual(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function isPreLoginHandshakeMsg(msg) {
  if (!msg) return false;
  if (msg.command === -74) return true;
  if (msg.command === -29 && msg.data && msg.data.length >= 1 && msg.data[0] === 2) {
    return true;
  }
  return false;
}

function parseLoginCooldownSeconds(text) {
  const s = String(text ?? '');
  if (
    !/vui lòng\s*(?:chờ|đợi)|(?:chờ|đợi)\s*\d+\s*(?:s|giây)\b|vừa thoát|đang.*đăng xuất/i.test(s)
  ) {
    return 0;
  }
  const m = s.match(/(\d+)\s*(?:s|giây)?/i);
  const parsed = m ? Number.parseInt(m[1], 10) : 10;
  return Math.min(Math.max(Number.isFinite(parsed) ? parsed : 10, 2), 45);
}

function buildCandidateCharNames(user) {
  let base = String(user ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (/^(admin|adm|gm)/.test(base)) {
    base = `nv${base}`;
  }
  if (base.length > 10) base = base.slice(0, 10);
  while (base.length < 5) base += 'x';

  const prefix = base.slice(0, 7);
  const rand3 = () => String(Math.floor(100 + Math.random() * 900));
  return [base, `${prefix}${rand3()}`, `${prefix}${rand3()}`, `nrovip${rand3()}`];
}

/**
 * Worker pulling one zoom slice (part / parts) using a pluggable transport factory.
 */
export class NroPuller {
  constructor({
    options,
    zoom,
    part = 0,
    parts = 1,
    createTransport,
    onSave,
    onLog,
    onProgress,
    isCancelled,
  }) {
    this.options = options;
    this.zoom = zoom;
    this.part = part;
    this.parts = parts;
    this.createTransport = createTransport;
    this.onSave = onSave;
    this.onLog = onLog || (() => {});
    this.onProgress = onProgress || (() => {});
    this.isCancelled = isCancelled || (() => false);

    this.version = options.version;
    this.versionInt = versionNumber(this.version);
    this.target = resolveServerTarget(options.host, options.port);
    this.isWsTarget = this.target.kind === 'ws';
    this.session = null;
    this.stats = { saved: 0, missing: 0, failed: 0 };
    this.info = { zoom, text: 'Chờ', saved: 0, missing: 0, failed: 0 };

    // Track completed phases/keys across auto-reconnects
    this.doneImgSources = false;
    this._imgSourcesSawNoEndOnce = false;
    this.doneStages = new Set();
    this.doneIdsByLabel = new Map();
    this.savedPaths = new Set();
    this._stageCanary = null;
    this._guestCreds = null;
  }

  _isAuthenticated() {
    return Boolean(this.options.byAccount || this.options.byGuest);
  }

  _checkCancelled() {
    if (this.isCancelled()) {
      if (this.session) this.session.close();
      throw new PullCancelledError();
    }
  }

  _report() {
    this.info.saved = this.stats.saved;
    this.info.missing = this.stats.missing;
    this.info.failed = this.stats.failed;
    this.onProgress({ ...this.info });
  }

  async _sleep(ms) {
    const step = 200;
    for (let elapsed = 0; elapsed < ms; elapsed += step) {
      this._checkCancelled();
      await new Promise((r) => setTimeout(r, Math.min(step, ms - elapsed)));
    }
  }

  async _open() {
    this._checkCancelled();
    const transport = await this.createTransport(
      this.options.host,
      this.options.port,
      this.options.connectTimeout
    );
    const session = new NroSession(transport);
    session.version = versionNumber(this.version);
    this.versionInt = session.version;
    try {
      await session.getKey(this.options.connectTimeout);
      session.setClientInfo(this.zoom, this.version);
      return session;
    } catch (err) {
      session.close();
      throw err;
    }
  }

  async _saveFile(path, data, category, dedup = false) {
    let isNew = true;
    if (dedup) {
      isNew = !this.savedPaths.has(path);
      this.savedPaths.add(path);
    }
    const outData = path.toLowerCase().endsWith('.png') ? normalizePngBytes(data) : data;
    await this.onSave({ path, data: outData, zoom: this.zoom, category });
    return isNew;
  }

  async _authenticateIfNeeded() {
    if (this.options.byAccount) {
      await this._login();
    } else if (this.options.byGuest) {
      await this._loginGuest();
    }
  }

  async run() {
    this.info.text = 'Bắt đầu';
    this._report();
    let retries = 0;
    try {
      while (true) {
        this._checkCancelled();
        let session = null;
        try {
          session = await this._open();
          this.session = session;
          await this._authenticateIfNeeded();
          if (this.options.imgSources && this.part === 0 && !this.doneImgSources) {
            await this._pullImgSources();
            this.doneImgSources = true;
            this.savedPaths.clear();
          }
          if (this.options.imgByName && this.part === 0 && !this.doneStages.has('ImgByName')) {
            await this._pullImgByName();
            this.doneStages.add('ImgByName');
          }
          if (this.options.icon && !this.doneStages.has('icon')) {
            await this._pullIcons();
            this.doneStages.add('icon');
          }
          if (this.options.bgItem && !this.doneStages.has('bgItem')) {
            await this._pullBgItems();
            this.doneStages.add('bgItem');
          }
          if (this.options.effect && !this.doneStages.has('effect')) {
            await this._pullEffects();
            this.doneStages.add('effect');
          }
          if (this.options.mob && !this.doneStages.has('monster')) {
            await this._pullMobs();
            this.doneStages.add('monster');
          }
          this.info.text = 'Hoàn tất';
          this.onLog(
            `Xong: lưu ${this.stats.saved} file, thiếu ${this.stats.missing} ID, lỗi ${this.stats.failed}`
          );
          break;
        } catch (err) {
          if (
            err instanceof PullCancelledError ||
            err instanceof PullAbortedError ||
            !isRetryableError(err) ||
            !this.options.reconnect ||
            retries >= this.options.maxReconnect
          ) {
            throw err;
          }
          retries++;
          this.onLog(
            `Mất kết nối (${err.message}) - kết nối lại lần ${retries}/${this.options.maxReconnect}`
          );
          await this._sleep(this.options.reconnectWait * 1000);
        } finally {
          if (this.session) {
            this.session.close();
            this.session = null;
          } else if (session) {
            session.close();
          }
        }
      }
    } catch (err) {
      if (err instanceof PullCancelledError) {
        this.info.text = 'Đã dừng';
      } else {
        this.info.text = 'Lỗi';
        this.onLog(`LỖI: ${err.message}`);
      }
      throw err;
    } finally {
      this._report();
    }
  }

  _nextVersion() {
    const idx = DEFAULT_VERSIONS.indexOf(this.version);
    if (idx < 0 || idx + 1 >= DEFAULT_VERSIONS.length) return false;
    this.version = DEFAULT_VERSIONS[idx + 1];
    this.options.version = this.version;
    return true;
  }

  async _handleLoginErrorText(text) {
    if (/phiên bản.*cũ|cập nhật/i.test(text) && this._nextVersion()) {
      const shortVer = shortVersionLabel(this.version);
      throw new ConnectionLostError(`Server yêu cầu version mới hơn, thử ${shortVer}`);
    }
    const cooldownSec = parseLoginCooldownSeconds(text);
    if (cooldownSec > 0 && this.options.reconnect) {
      const targetWaitSec = cooldownSec + 3;
      const extraMs = Math.max(0, (targetWaitSec - this.options.reconnectWait) * 1000);
      this.onLog(`Server yêu cầu chờ hồi phiên (${text}), đóng phiên & đợi ${targetWaitSec}s rồi thử lại...`);
      if (this.session) {
        this.session.close();
        this.session = null;
      }
      if (extraMs > 0) {
        await this._sleep(extraMs);
      }
      throw new ConnectionLostError(`Chờ hồi phiên đăng nhập (${text})`);
    }
    throw new PullAbortedError(`Đăng nhập thất bại: ${text}`);
  }

  async _autoCreateChar(user) {
    const candidates = buildCandidateCharNames(user);
    for (let i = 0; i < candidates.length; i++) {
      const charName = candidates[i];
      this.onLog(`Tài khoản chưa có nhân vật, đang tạo nhân vật "${charName}"...`);
      this.info.text = `Tạo NV ${charName}...`;
      this._report();
      this.session.createChar(charName, 0, 64);

      const waitStart = Date.now();
      let rejectedReason = null;
      let enteredWorld = false;
      while (Date.now() - waitStart < 4500) {
        this._checkCancelled();
        if (this.session.closed) {
          throw new ConnectionLostError('Server đóng kết nối khi tạo nhân vật');
        }
        const m = await this.session.take(200);
        if (!m) {
          if (enteredWorld) break;
          continue;
        }
        if (isPreLoginHandshakeMsg(m)) continue;
        if (m.command === -26 || m.command === -101) {
          rejectedReason = readMessageText(m);
          break;
        }
        if (m.command === 2) {
          rejectedReason = 'Server yêu cầu chọn tên nhân vật khác';
          break;
        }
        if (
          m.command === -24 ||
          m.command === -30 ||
          m.command === -42 ||
          m.command === -77 ||
          m.command === 50 ||
          m.command === -29
        ) {
          enteredWorld = true;
        }
      }

      if (enteredWorld && !rejectedReason) {
        this.onLog(`Đã tạo nhân vật "${charName}" thành công!`);
        return;
      }
      if (rejectedReason && i + 1 === candidates.length) {
        throw new PullAbortedError(`Không tạo được nhân vật tự động: ${rejectedReason}`);
      }
    }
  }

  async _performLogin(user, pass, loginType = 0) {
    const modeTag = loginType === 1 ? `Guest ${user}` : user;
    this.info.text = `Đăng nhập ${modeTag}...`;
    this._report();
    this.session.login(user, pass, this.version, loginType);

    const start1 = Date.now();
    let gotResponse = false;
    while (Date.now() - start1 < 8000) {
      this._checkCancelled();
      if (this.session.closed) {
        throw new ConnectionLostError('Server đóng kết nối khi đăng nhập');
      }
      const msg = await this.session.take(200);
      if (!msg) {
        if (gotResponse) break;
        continue;
      }
      if (isPreLoginHandshakeMsg(msg)) {
        continue;
      }
      if (msg.command === -26 || msg.command === -101) {
        await this._handleLoginErrorText(readMessageText(msg));
      }
      if (msg.command === 122) {
        throw new PullAbortedError('Tài khoản đang có phiên đăng nhập khác');
      }
      if (msg.command === 2 && this.options.autoCreateChar !== false) {
        await this._autoCreateChar(user);
        gotResponse = true;
        break;
      }
      gotResponse = true;
    }

    this.session.finishUpdate();
    const start2 = Date.now();
    while (Date.now() - start2 < 1500) {
      this._checkCancelled();
      if (this.session.closed) {
        if (this._nextVersion()) {
          const shortVer = shortVersionLabel(this.version);
          throw new ConnectionLostError(`Server từ chối version cũ, thử ${shortVer}`);
        }
        throw new ConnectionLostError('Server đóng kết nối sau khi đăng nhập');
      }
      const msg = await this.session.take(100);
      if (msg && (msg.command === -26 || msg.command === -101)) {
        await this._handleLoginErrorText(readMessageText(msg));
      }
      if (msg && msg.command === 2 && this.options.autoCreateChar !== false) {
        await this._autoCreateChar(user);
      }
    }

    const shortVer = shortVersionLabel(this.version);
    this.onLog(`Đăng nhập OK: ${modeTag} (version ${shortVer})`);
  }

  async _login() {
    await this._performLogin(this.options.user, this.options.pass, 0);
  }

  async _loginGuest() {
    if (this._guestCreds) {
      await this._performLogin(this._guestCreds.user, this._guestCreds.pass, 1);
      return;
    }

    this.info.text = 'Đăng nhập Guest (userAo)...';
    this._report();
    this.session.loginGuest(this.options.user || '');

    const start1 = Date.now();
    let gotResponse = false;
    while (Date.now() - start1 < 4500) {
      this._checkCancelled();
      if (this.session.closed) {
        if (this._nextVersion()) {
          const shortVer = shortVersionLabel(this.version);
          throw new ConnectionLostError(`Server từ chối version cũ khi tạo Guest, thử ${shortVer}`);
        }
        throw new ConnectionLostError('Server đóng kết nối khi tạo tài khoản Guest (userAo)');
      }
      const msg = await this.session.take(200);
      if (!msg) {
        if (gotResponse) break;
        continue;
      }
      if (isPreLoginHandshakeMsg(msg)) {
        continue;
      }
      if (msg.command === -29 && msg.data.length >= 3) {
        let creds = null;
        try {
          const r = msg.reader();
          const sub = r.byte();
          if ((sub === 0 || sub === 1) && r.left >= 2) {
            const genUser = r.utf();
            const genPass = r.left >= 2 ? r.utf() : '';
            if (genUser) {
              creds = { user: genUser, pass: genPass };
            }
          }
        } catch {
          creds = null;
        }
        if (creds) {
          this._guestCreds = creds;
          this.onLog(`Guest (userAo): nhận tài khoản tạm "${creds.user}"`);
          await this._performLogin(creds.user, creds.pass, 1);
          return;
        }
      }
      if (msg.command === -26 || msg.command === -101) {
        const text = readMessageText(msg);
        if (/phiên bản.*cũ|cập nhật/i.test(text) && this._nextVersion()) {
          const shortVer = shortVersionLabel(this.version);
          throw new ConnectionLostError(`Server yêu cầu version mới hơn, thử ${shortVer}`);
        }
        throw new PullAbortedError(`Chơi mới (userAo) thất bại: ${text}`);
      }
      gotResponse = true;
    }

    if (!gotResponse) {
      throw new PullAbortedError(
        'Server không phản hồi chế độ Chơi mới / Guest (userAo) — hãy dùng chế độ Session hoặc đăng nhập bằng Account.'
      );
    }
    this.session.finishUpdate();
    const start2 = Date.now();
    while (Date.now() - start2 < 1000) {
      this._checkCancelled();
      if (this.session.closed) {
        if (this._nextVersion()) {
          const shortVer = shortVersionLabel(this.version);
          throw new ConnectionLostError(`Server từ chối version cũ, thử ${shortVer}`);
        }
        throw new ConnectionLostError('Server đóng kết nối sau khi gửi userAo');
      }
      const msg = await this.session.take(100);
      if (msg && (msg.command === -26 || msg.command === -101)) {
        const text = readMessageText(msg);
        if (/phiên bản.*cũ|cập nhật/i.test(text) && this._nextVersion()) {
          const shortVer = shortVersionLabel(this.version);
          throw new ConnectionLostError(`Server yêu cầu version mới hơn, thử ${shortVer}`);
        }
        throw new PullAbortedError(`Chơi mới (userAo) thất bại: ${text}`);
      }
    }

    const shortVer = shortVersionLabel(this.version);
    this.onLog(`Đăng nhập Guest (userAo) OK (version ${shortVer})`);
  }

  async _pullImgSources() {
    this.info.text = 'ImgSources...';
    this._report();
    this.session.send(-74, new NroWriter().byte(0).data());
    this.session.send(-74, new NroWriter().byte(2).short(0).data());

    let count = 0;
    let newlySaved = 0;
    let lastActivity = Date.now();
    let receivedEnd = false;
    while (true) {
      this._checkCancelled();
      if (this.session.closed && !this.session.hasQueued()) {
        throw new ConnectionLostError('Mất kết nối khi kéo ImgSources');
      }
      const msg = await this.session.take(300);
      if (!msg) {
        const lastActive = Math.max(lastActivity, this.session.lastByteAt);
        if (Date.now() - lastActive > this.options.idleTimeout) break;
        continue;
      }
      lastActivity = Date.now();
      if (msg.command !== -74) continue;
      const r = msg.reader();
      const sub = r.byte();
      if (sub === 2) {
        const name = r.utf();
        const data = r.bytes(r.int());
        const relPath = StorePaths.imgSource(this.zoom, name);
        if (await this._saveFile(relPath, data, 'ImgSources', true)) {
          this.stats.saved++;
          newlySaved++;
        }
        count++;
        this.info.text = `ImgSources: ${this.savedPaths.size} file`;
        if (count % 8 === 0) this._report();
      } else if (sub === 3) {
        receivedEnd = true;
        break;
      }
    }
    if (!receivedEnd && (count === 0 || newlySaved > 0 || !this._imgSourcesSawNoEndOnce)) {
      this._imgSourcesSawNoEndOnce = count > 0;
      throw new ConnectionLostError(
        `ImgSources chưa nhận được gói kết thúc (mới nhận ${count} file)`
      );
    }
    const uniqueSaved = this.savedPaths.size;
    this._report();
    this.onLog(
      count > uniqueSaved
        ? `ImgSources: ${uniqueSaved} file (${count} gói, ghi đè ${count - uniqueSaved} tên trùng)`
        : `ImgSources: ${count} file`
    );
  }

  async _pullImgByName() {
    const names = generateImgByNameList(this.options.names, this.options.namesAll);
    if (names.length === 0) return;
    this.onLog(`ImgByName: thử ${names.length} tên...`);

    const sentinelName = '__nro_missing_sentinel__';
    let sentinel = null;
    const probePayloads = [
      new NroWriter().utf(sentinelName).data(),
      ...imgByNameSamples(this.options.names, names),
    ];

    const probeMsg = await this._probe(
      66,
      probePayloads,
      66,
      this._isAuthenticated() ? 6000 : this.isWsTarget ? 4500 : 2500,
      (msg) => {
        try {
          const r = msg.reader();
          const name = r.utf();
          const frame = r.byte();
          const data = r.bytes(r.int());
          if (name === sentinelName) {
            if (data.length <= 256) {
              sentinel = { frame, data };
            }
            return true;
          }
          if (sentinel && frame === sentinel.frame && bytesEqual(data, sentinel.data)) {
            return true;
          }
        } catch {
          return true;
        }
        return false;
      }
    );
    if (!probeMsg) {
      this.onLog('ImgByName: server không trả tên nào trong danh sách dò');
      this.stats.missing += names.length;
      this._report();
      return;
    }

    if (sentinel) {
      this.onLog(`ImgByName: phát hiện server trả ảnh placeholder (${sentinel.data.length}B), tự lọc bỏ`);
    }

    const index = new Map();
    const allIds = [];
    const spriteIds = [];
    const skillIds = [];
    for (let i = 0; i < names.length; i++) {
      index.set(names[i], i);
      allIds.push(i);
      if (names[i].startsWith('Skills_')) {
        skillIds.push(i);
      } else {
        spriteIds.push(i);
      }
    }

    const extractReplyId = (msg) => {
      try {
        const key = msg.reader().utf();
        return index.has(key) ? index.get(key) : -1;
      } catch {
        return -1;
      }
    };
    const saveReply = async (_id, msg) => {
      const r = msg.reader();
      const name = r.utf();
      const frame = r.byte();
      const data = r.bytes(r.int());
      if (sentinel && frame === sentinel.frame && bytesEqual(data, sentinel.data)) {
        return 'missing';
      }
      await this._saveFile(StorePaths.imgByName(this.zoom, name, frame), data, 'ImgByName');
      return 'saved';
    };
    const canaryPayload = sentinel ? new NroWriter().utf(sentinelName).data() : null;

    if (this.isWsTarget && skillIds.length >= 200 && spriteIds.length > 0) {
      await this._sendPipelined({
        ids: spriteIds,
        command: 66,
        buildPayload: (id) => new NroWriter().utf(names[id]).data(),
        replyCmd: 66,
        extractReplyId,
        saveReply,
        windowSize: Math.min(Math.max(this.options.window, 24), 32),
        timeoutMs: Math.min(Math.max(this.options.timeout, 4000), 4500),
        idleTimeoutMs: Math.min(Math.max(this.options.timeout, 4000), 4500),
        hardTimeoutMs: Math.max(this.options.timeout * 3, 30000),
        sendDelayMs: Math.min(this.options.sendDelay, 5),
        retryAdjacentDrops: true,
        label: 'ImgByName',
        initialCanaryPayload: canaryPayload,
      });
      await this._sendPipelined({
        ids: skillIds,
        command: 66,
        buildPayload: (id) => new NroWriter().utf(names[id]).data(),
        replyCmd: 66,
        extractReplyId,
        saveReply,
        windowSize: Math.max(this.options.window, 112),
        timeoutMs: Math.min(this.options.timeout, 2200),
        idleTimeoutMs: Math.min(this.options.timeout, 2200),
        hardTimeoutMs: Math.max(this.options.timeout * 3, 25000),
        sendDelayMs: Math.min(this.options.sendDelay, 3),
        label: 'ImgByName-Skills',
        initialCanaryPayload: canaryPayload,
      });
      return;
    }

    const winSize = this.isWsTarget
      ? Math.min(Math.max(this.options.window, 24), 36)
      : Math.max(this.options.window, 96);
    const idleTimeoutMs = this.isWsTarget
      ? Math.min(Math.max(this.options.timeout, 3500), 4500)
      : Math.min(this.options.timeout, 2000);
    const hardTimeoutMs = this.isWsTarget
      ? Math.max(this.options.timeout * 3, 25000)
      : Math.max(this.options.timeout, 6000);
    const sendDelayMs = this.isWsTarget ? Math.min(this.options.sendDelay, 5) : this.options.sendDelay;

    await this._sendPipelined({
      ids: allIds,
      command: 66,
      buildPayload: (id) => new NroWriter().utf(names[id]).data(),
      replyCmd: 66,
      extractReplyId,
      saveReply,
      windowSize: winSize,
      timeoutMs: idleTimeoutMs,
      idleTimeoutMs,
      hardTimeoutMs,
      sendDelayMs,
      label: 'ImgByName',
      initialCanaryPayload: canaryPayload,
    });
  }

  async _pullIcons() {
    this.info.text = 'icon...';
    this._report();
    const ids = sliceIds(makeRange(this.options.iconFrom, this.options.iconTo), this.part, this.parts);
    if (ids.length === 0) return;
    this.onLog(`icon: ${ids.length} ID`);
    const probeMsg = await this._probe(
      -67,
      samplePayloads(ids, (id) => new NroWriter().int(id).data()),
      -67,
      this._isAuthenticated() ? 6000 : this.isWsTarget ? 3500 : 2500
    );
    if (!probeMsg) {
      this.onLog('icon: server không trả dữ liệu (cần chế độ Account / Guest?)');
      this.stats.missing += ids.length;
      this._report();
      return;
    }
    let canaryPayload = null;
    try {
      const pid = probeMsg.reader().int();
      if (pid >= 0) canaryPayload = new NroWriter().int(pid).data();
    } catch {
      // ignore
    }
    const winSize = this.isWsTarget ? Math.max(this.options.window, 256) : this.options.window;
    const idleTimeoutMs = this.isWsTarget ? Math.min(this.options.timeout, 2000) : this.options.timeout;
    const hardTimeoutMs = this.isWsTarget ? Math.max(this.options.timeout, 12000) : this.options.timeout;
    const sendDelayMs = this.isWsTarget ? Math.min(this.options.sendDelay, 2) : this.options.sendDelay;
    await this._sendPipelined({
      ids,
      command: -67,
      buildPayload: (id) => new NroWriter().int(id).data(),
      replyCmd: -67,
      extractReplyId: (msg) => msg.reader().int(),
      saveReply: async (_id, msg) => {
        const r = msg.reader();
        const id2 = r.int();
        const data = r.bytes(r.int());
        await this._saveFile(StorePaths.icon(this.zoom, id2), data, 'icon');
      },
      windowSize: winSize,
      timeoutMs: idleTimeoutMs,
      idleTimeoutMs,
      hardTimeoutMs,
      sendDelayMs,
      retryAdjacentDrops: true,
      label: 'icon',
      initialCanaryPayload: canaryPayload,
    });
  }

  async _pullBgItems() {
    this.info.text = 'bgItem...';
    this._report();
    const ids = sliceIds(makeRange(this.options.bgItemFrom, this.options.bgItemTo), this.part, this.parts);
    if (ids.length === 0) return;
    this.onLog(`bgItem: ${ids.length} ID`);
    const probeMsg = await this._probe(
      -32,
      samplePayloads(ids, (id) => new NroWriter().short(id).data()),
      -32,
      this._isAuthenticated() ? 6000 : this.isWsTarget ? 4500 : 2500
    );
    if (!probeMsg) {
      this.onLog('bgItem: server không trả dữ liệu (cần chế độ Account / Guest?)');
      this.stats.missing += ids.length;
      this._report();
      return;
    }
    let canaryPayload = null;
    try {
      const pid = probeMsg.reader().ushort();
      if (pid >= 0) canaryPayload = new NroWriter().short(pid).data();
    } catch {
      // ignore
    }
    const winSize = this.isWsTarget
      ? Math.min(Math.max(this.options.window, 24), 28)
      : this.options.window;
    const idleTimeoutMs = this.isWsTarget ? Math.min(this.options.timeout, 3000) : this.options.timeout;
    const hardTimeoutMs = this.isWsTarget
      ? Math.max(this.options.timeout * 3, 25000)
      : this.options.timeout;
    const sendDelayMs = this.isWsTarget ? Math.max(this.options.sendDelay, 25) : this.options.sendDelay;
    await this._sendPipelined({
      ids,
      command: -32,
      buildPayload: (id) => new NroWriter().short(id).data(),
      replyCmd: -32,
      extractReplyId: (msg) => msg.reader().ushort(),
      saveReply: async (_id, msg) => {
        const r = msg.reader();
        const id2 = r.ushort();
        const data = r.bytes(r.int());
        await this._saveFile(StorePaths.bgItem(this.zoom, id2), data, 'bgItem');
      },
      windowSize: winSize,
      timeoutMs: idleTimeoutMs,
      idleTimeoutMs,
      hardTimeoutMs,
      sendDelayMs,
      retryAdjacentDrops: true,
      label: 'bgItem',
      initialCanaryPayload: canaryPayload,
    });
  }

  async _pullEffects() {
    this.info.text = 'effect...';
    this._report();
    const ids = sliceIds(makeRange(this.options.effectFrom, this.options.effectTo), this.part, this.parts);
    if (ids.length === 0) return;
    this.onLog(`effect: ${ids.length} ID`);
    const probeMsg = await this._probe(
      -66,
      samplePayloads(ids, (id) => new NroWriter().short(id).data()),
      -66,
      this._isAuthenticated() ? 6000 : this.isWsTarget ? 3500 : 2500
    );
    if (!probeMsg) {
      this.onLog('effect: server không trả dữ liệu (cần chế độ Account / Guest?)');
      this.stats.missing += ids.length;
      this._report();
      return;
    }
    let canaryPayload = null;
    try {
      const pid = probeMsg.reader().ushort();
      if (pid >= 0) canaryPayload = new NroWriter().short(pid).data();
    } catch {
      // ignore
    }
    const idleTimeoutMs = this.isWsTarget ? Math.min(this.options.timeout, 4500) : this.options.timeout;
    const hardTimeoutMs = this.isWsTarget ? Math.max(this.options.timeout * 2, 16000) : this.options.timeout;
    await this._sendPipelined({
      ids,
      command: -66,
      buildPayload: (id) => new NroWriter().short(id).data(),
      replyCmd: -66,
      extractReplyId: (msg) => msg.reader().ushort(),
      saveReply: async (_id, msg) => {
        const r = msg.reader();
        const id2 = r.ushort();
        r.bytes(r.int()); // skip effect metadata bytes
        const len0 = r.peekInt(0);
        const len1 = r.peekInt(1);
        if (r.left >= 4 && len0 >= 0 && 4 + len0 === r.left) {
          // Exact match without loop/type byte
        } else if (r.left >= 5 && len1 >= 0 && 5 + len1 === r.left) {
          r.byte();
        } else if (this.versionInt >= 218 && r.left >= 5) {
          r.byte();
        }
        const data = r.bytes(r.int());
        await this._saveFile(StorePaths.effect(this.zoom, id2), data, 'effect');
      },
      windowSize: this.options.window,
      timeoutMs: idleTimeoutMs,
      idleTimeoutMs,
      hardTimeoutMs,
      retryAdjacentDrops: true,
      label: 'effect',
      initialCanaryPayload: canaryPayload,
    });
  }

  _parseMobReply(msg, useShort) {
    const r = msg.reader();
    const id2 = useShort ? r.ushort() : r.byte();
    const type = r.byte();
    const dataLen = r.int();
    if (dataLen < 0 || dataLen > r.left) {
      throw new Error(`Dữ liệu mob không hợp lệ (${dataLen})`);
    }
    const dataBytes = r.bytes(dataLen);
    const imgLen = r.int();
    if (imgLen < 0 || imgLen > r.left) {
      throw new Error(`Ảnh mob không hợp lệ (${imgLen})`);
    }
    const imgBytes = r.bytes(imgLen);
    let frameBytes = null;
    if (r.left > 0 && r.byte() === 1) {
      const rest = r.rest();
      if (rest.length > 0) frameBytes = rest;
    }
    return { id2, type, dataBytes, imgBytes, frameBytes };
  }

  async _pullMobs() {
    this.info.text = 'monster...';
    this._report();
    const ids = sliceIds(makeRange(this.options.mobFrom, this.options.mobTo), this.part, this.parts);
    if (ids.length === 0) return;
    this.onLog(`Monster: ${ids.length} ID`);

    let mobUseShort = this.versionInt >= 244;
    const probeId = ids.find((x) => x > 0) ?? ids[0];
    const probeTimeout = this._isAuthenticated() ? 10000 : this.isWsTarget ? 4500 : 2500;
    const encodeMobId = (id, useShort) =>
      useShort ? new NroWriter().short(id).data() : new NroWriter().byte(id).data();

    let probeMsg = await this._probe(
      11,
      [encodeMobId(probeId, mobUseShort)],
      11,
      Math.min(probeTimeout, 2000)
    );
    if (!probeMsg && ids.length > 1) {
      probeMsg = await this._probe(
        11,
        samplePayloads(ids, (id) => encodeMobId(id, mobUseShort)),
        11,
        probeTimeout
      );
    }
    if (!probeMsg && mobUseShort) {
      const byteSamples = samplePayloads(
        ids.filter((id) => id <= 255),
        (id) => encodeMobId(id, false)
      );
      if (byteSamples.length > 0) {
        probeMsg = await this._probe(11, byteSamples, 11, probeTimeout);
        if (probeMsg) {
          mobUseShort = false;
          this.onLog(`Monster: phát hiện server dùng ID 1-byte (version ${this.versionInt})`);
        }
      }
    }

    if (!probeMsg) {
      this.onLog('Monster: server không trả dữ liệu (cần chế độ Account)');
      this.stats.missing += ids.length;
      this._report();
      return;
    }

    if (mobUseShort) {
      let shortOk = false;
      try {
        const parsed2 = this._parseMobReply(probeMsg, true);
        if (probeId === 0 || parsed2.id2 === probeId || (ids.includes(parsed2.id2) && parsed2.id2 !== 0)) {
          shortOk = true;
        }
      } catch {
        shortOk = false;
      }
      if (!shortOk) {
        let byteOk = false;
        try {
          this._parseMobReply(probeMsg, false);
          byteOk = true;
        } catch {
          byteOk = false;
        }
        if (byteOk) {
          mobUseShort = false;
          this.onLog(
            `Monster: server trả gói ID 1-byte dù client version ${this.versionInt}, tự chuyển sang ID 1-byte`
          );
          await this._sleep(150);
          while (this.session && this.session.takeNow()) {}
        }
      }
    }

    const effectiveIds = mobUseShort ? ids : ids.filter((id) => id >= 0 && id <= 255);
    if (effectiveIds.length === 0) return;

    const buildReq = (id) => encodeMobId(id, mobUseShort);
    const extractId = (msg) => this._parseMobReply(msg, mobUseShort).id2;

    let canaryPayload = null;
    try {
      const pid = extractId(probeMsg);
      if (pid >= 0) canaryPayload = buildReq(pid);
    } catch {
      // ignore
    }

    const winSize = this.isWsTarget ? Math.min(this.options.window, 20) : this.options.window;
    const idleTimeoutMs = this.isWsTarget ? Math.min(this.options.timeout, 3000) : this.options.timeout;
    const hardTimeoutMs = this.isWsTarget
      ? Math.max(this.options.timeout * 3, 25000)
      : this.options.timeout;
    const sendDelayMs = this.isWsTarget ? Math.max(this.options.sendDelay, 22) : this.options.sendDelay;

    await this._sendPipelined({
      ids: effectiveIds,
      command: 11,
      buildPayload: buildReq,
      replyCmd: 11,
      extractReplyId: extractId,
      saveReply: async (_id, msg) => {
        const { id2, type, dataBytes, imgBytes, frameBytes } = this._parseMobReply(msg, mobUseShort);
        if (frameBytes && frameBytes.length > 0) {
          await this._saveFile(StorePaths.mobFrame(id2), frameBytes, 'Monster');
        }
        if (dataBytes.length > 0) {
          await this._saveFile(StorePaths.mobData(this.zoom, id2, type), dataBytes, 'Monster');
        }
        if (imgBytes.length > 0) {
          await this._saveFile(StorePaths.mobImage(this.zoom, id2, type), imgBytes, 'Monster');
        }
      },
      windowSize: winSize,
      timeoutMs: idleTimeoutMs,
      idleTimeoutMs,
      hardTimeoutMs,
      sendDelayMs,
      retryAdjacentDrops: true,
      label: 'monster',
      initialCanaryPayload: canaryPayload,
    });
  }

  async _probe(command, payloads, replyCmd, timeoutMs, shouldIgnoreMsg = null) {
    for (const payload of payloads) {
      this.session.send(command, payload);
    }
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      this._checkCancelled();
      if (this.session.closed && !this.session.hasQueued()) {
        throw new ConnectionLostError('Mất kết nối khi kiểm tra dữ liệu');
      }
      const msg = await this.session.take(100);
      if (msg && msg.command === replyCmd) {
        if (shouldIgnoreMsg && shouldIgnoreMsg(msg)) {
          continue;
        }
        return msg;
      }
    }
    return null;
  }

  async _checkCanary(command, payload, replyCmd, onReply) {
    if (!payload || !this.session || this.session.closed) return false;
    try {
      this.session.send(command, payload);
      const dl = Date.now() + 2500;
      while (Date.now() < dl) {
        this._checkCancelled();
        if (this.session.closed && !this.session.hasQueued()) return false;
        const msg = await this.session.take(120);
        if (!msg) continue;
        if (msg.command === replyCmd) {
          if (onReply) await onReply(msg);
          return true;
        }
      }
    } catch (err) {
      if (err instanceof PullCancelledError) throw err;
      return false;
    }
    return false;
  }

  async _sendPipelined({
    ids,
    command,
    buildPayload,
    replyCmd,
    extractReplyId,
    saveReply,
    windowSize,
    timeoutMs,
    idleTimeoutMs = timeoutMs,
    hardTimeoutMs = Math.max(timeoutMs * 3, 25000),
    sendDelayMs = this.options.sendDelay,
    retryAdjacentDrops = false,
    label,
    initialCanaryPayload = null,
  }) {
    let doneSet = this.doneIdsByLabel.get(label);
    if (!doneSet) {
      doneSet = new Set();
      this.doneIdsByLabel.set(label, doneSet);
    }
    const queue = doneSet.size > 0 ? ids.filter((id) => !doneSet.has(id)) : [...ids];

    let saved = 0;
    let missing = 0;
    let failed = 0;
    let completed = 0;
    let lastReport = -1;
    let lastSendAt = 0;
    let lastProgressAt = Date.now();
    let opsSinceYield = 0;
    let recentMissed = [];
    let rateLimitRetries = 0;
    let adjacentRetried = false;
    let canaryPayload = initialCanaryPayload;
    let canarySize = Infinity;
    const savedIds = new Set();
    const missedInPass = [];
    const inFlight = new Map(); // id -> sentTimestamp

    let activeWindow = windowSize;
    let activeSendDelay = sendDelayMs;

    const handleIncoming = async (msg) => {
      if (!msg || msg.command !== replyCmd) return;
      let replyId = -1;
      try {
        replyId = extractReplyId(msg);
      } catch {
        replyId = -1;
      }
      if (replyId >= 0) {
        const isDuplicate = !inFlight.has(replyId) && doneSet.has(replyId);
        if (!isDuplicate) {
          try {
            const outcome = await saveReply(replyId, msg);
            if (outcome === 'missing') {
              missing++;
              this.stats.missing++;
              lastProgressAt = Date.now();
            } else {
              saved++;
              this.stats.saved++;
              savedIds.add(replyId);
              recentMissed = [];
              rateLimitRetries = 0;
              lastProgressAt = Date.now();
              if (!canaryPayload || msg.data.length < canarySize) {
                try {
                  canaryPayload = buildPayload(replyId);
                  canarySize = msg.data.length;
                } catch {
                  // ignore
                }
              }
            }
          } catch (err) {
            failed++;
            this.stats.failed++;
            this.onLog(`${label}: lỗi ID ${replyId} (${err.message})`);
          }
          doneSet.add(replyId);
          if (inFlight.delete(replyId)) {
            completed++;
          }
        }
      }
    };

    while (queue.length > 0 || inFlight.size > 0) {
      this._checkCancelled();
      if (this.session.closed && !this.session.hasQueued()) {
        throw new ConnectionLostError('Mất kết nối tới server');
      }

      while (inFlight.size < activeWindow && queue.length > 0) {
        const nowSend = Date.now();
        if (activeSendDelay > 0 && lastSendAt > 0 && nowSend - lastSendAt < activeSendDelay) {
          break;
        }
        const id = queue.shift();
        if (doneSet.has(id)) {
          continue;
        }
        this.session.send(command, buildPayload(id));
        lastSendAt = nowSend;
        inFlight.set(id, nowSend);
      }

      // Drain queued messages quickly, or wait briefly respecting sendDelay pacing
      let msg = this.session.takeNow();
      if (!msg) {
        let waitMs = 20;
        if (activeSendDelay > 0 && inFlight.size < activeWindow && queue.length > 0 && lastSendAt > 0) {
          waitMs = Math.min(20, Math.max(1, activeSendDelay - (Date.now() - lastSendAt)));
        }
        msg = await this.session.take(waitMs);
      }

      if (msg) {
        await handleIncoming(msg);
      }

      const now = Date.now();
      const lastByteAt = this.session ? this.session.lastByteAt : 0;
      const activeRecentAt = Math.max(lastProgressAt, lastByteAt);
      for (const [id, sentAt] of inFlight.entries()) {
        const age = now - sentAt;
        const silentSinceActive = now - Math.max(sentAt, activeRecentAt);
        if ((age >= idleTimeoutMs && silentSinceActive >= idleTimeoutMs) || age >= hardTimeoutMs) {
          inFlight.delete(id);
          doneSet.add(id);
          completed++;
          missing++;
          this.stats.missing++;
          recentMissed.push(id);
          missedInPass.push(id);
        }
      }

      const canaryThreshold = Math.max(32, activeWindow);
      if (recentMissed.length >= canaryThreshold && canaryPayload && rateLimitRetries < 6) {
        const healthy = await this._checkCanary(command, canaryPayload, replyCmd, handleIncoming);
        if (healthy) {
          recentMissed = [];
          lastProgressAt = Date.now();
        } else {
          rateLimitRetries++;
          const requeue = [...recentMissed, ...Array.from(inFlight.keys())];
          const requeueSet = new Set(requeue);
          for (const id of recentMissed) {
            if (doneSet.delete(id)) {
              missing = Math.max(0, missing - 1);
              this.stats.missing = Math.max(0, this.stats.missing - 1);
              completed = Math.max(0, completed - 1);
            }
          }
          for (let i = missedInPass.length - 1; i >= 0; i--) {
            if (requeueSet.has(missedInPass[i])) missedInPass.splice(i, 1);
          }
          inFlight.clear();
          recentMissed = [];
          for (let i = requeue.length - 1; i >= 0; i--) {
            queue.unshift(requeue[i]);
          }
          const cooldownSec = 25;
          this.onLog(
            `${label}: server tạm ngưng phản hồi (rate limit), nghỉ ${cooldownSec}s rồi thử lại ${requeue.length} mục (${rateLimitRetries}/6)...`
          );
          if (this.session) {
            this.session.close();
            this.session = null;
          }
          await this._sleep(cooldownSec * 1000);
          this.session = await this._open();
          await this._authenticateIfNeeded();
          lastSendAt = 0;
          lastProgressAt = Date.now();
          continue;
        }
      }

      // Single verification pass for suspected isolated packet drops inside dense ID regions
      if (
        queue.length === 0 &&
        inFlight.size === 0 &&
        !adjacentRetried &&
        retryAdjacentDrops &&
        savedIds.size > 0 &&
        missedInPass.length > 0
      ) {
        adjacentRetried = true;
        const smallMissSet = missedInPass.length <= 24;
        const suspects = [];
        for (const id of missedInPass) {
          const leftSaved = savedIds.has(id - 1) || savedIds.has(id - 2);
          const rightSaved = savedIds.has(id + 1) || savedIds.has(id + 2);
          if (smallMissSet ? leftSaved || rightSaved : leftSaved && rightSaved) {
            suspects.push(id);
          }
        }
        if (suspects.length > 0 && suspects.length <= 250) {
          this.onLog(`${label}: kiểm tra lại ${suspects.length} ID nghi rớt gói...`);
          for (const id of suspects) {
            if (doneSet.delete(id)) {
              missing = Math.max(0, missing - 1);
              this.stats.missing = Math.max(0, this.stats.missing - 1);
              completed = Math.max(0, completed - 1);
            }
            queue.push(id);
          }
          missedInPass.length = 0;
          recentMissed = [];
          activeWindow = Math.min(activeWindow, 32);
          activeSendDelay = Math.max(activeSendDelay * 2, 10);
          lastProgressAt = Date.now();
        }
      }

      if (now - lastReport > 400) {
        lastReport = now;
        const doneCount = Math.max(0, Math.min(ids.length, ids.length - queue.length - inFlight.size));
        this.info.text = `${label}: ${doneCount}/${ids.length}`;
        this._report();
      }

      opsSinceYield++;
      if (opsSinceYield >= 32) {
        opsSinceYield = 0;
        await yieldLoop();
      }
    }

    this._report();
    this.onLog(`${label}: lưu ${saved}, thiếu ${missing}, lỗi ${failed}`);
  }
}
