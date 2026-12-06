import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import {
  MAX_PACKET_SIZE,
  NroMessage,
  NroReader,
  NroWriter,
  isBigCommand,
  toSByte,
  versionNumber,
} from '../shared/nro-protocol.js';

// Minimal valid 1x1 transparent PNG
export const SAMPLE_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

export function scramblePngReversedPrefix(png = SAMPLE_PNG, prefixLen = 51) {
  const out = new Uint8Array(png.length);
  const rev = Math.min(png.length, prefixLen);
  for (let i = 0; i < rev; i++) {
    out[i] = png[rev - 1 - i];
  }
  if (rev < png.length) {
    out.set(png.subarray(rev), rev);
  }
  return out;
}

export function scramblePngJ2meXor(png = SAMPLE_PNG) {
  const xorKey = [0xea, 0x02, 0x0c, 0x04, 0x05, 0x02, 0xf6];
  const out = new Uint8Array(png.length);
  for (let i = 0; i < png.length; i++) {
    out[i] = png[i] ^ xorKey[i % 7];
  }
  return out;
}

/**
 * Mock NRO Game Server implementing TeaMobi / NroResTool protocol for testing.
 */
export function startMockNroServer({
  requireAccount = false,
  validUser = 'tester',
  validPass = 'secret123',
  allowGuest = false,
  silentGuest = false,
  requireCreateChar = false,
  loginCooldownOnce = false,
  sendPreLoginHandshake = false,
  duplicateImgSourceOverwrite = false,
  guestUser = 'user_ao_999',
  guestPass = 'a',
  reversePngPrefixLen = 0,
  forceEffectLoopByte = null,
  dropAfterFirstIcon = false,
  mobQuirkBang = false,
  dummyImgByName = false,
  dropOnceBgItemId = -1,
  dropFirstImgSourcesEnd = false,
} = {}) {
  let droppedOnce = false;
  let droppedBgOnce = false;
  let droppedImgSourcesOnce = false;
  let guestCreatedCount = 0;
  let charCreated = !requireCreateChar;
  let rejectedFirstCharName = false;
  let loginSuccessCount = 0;
  let sentCooldownOnce = false;
  const activeSockets = new Set();
  const wirePng =
    reversePngPrefixLen > 0
      ? scramblePngReversedPrefix(SAMPLE_PNG, reversePngPrefixLen)
      : SAMPLE_PNG;

  const server = net.createServer((socket) => {
    activeSockets.add(socket);
    socket.on('close', () => activeSockets.delete(socket));
    socket.setNoDelay(true);
    let key = null;
    let hasKey = false;
    let readIdx = 0;
    let writeIdx = 0;
    let versionInt = 247;
    let authUserOk = !requireAccount;
    let loggedIn = !requireAccount && charCreated;

    let buf = Buffer.alloc(0);

    const decode = (b) => {
      const res = (b ^ key[readIdx]) & 0xff;
      readIdx = (readIdx + 1) % key.length;
      return res;
    };

    const encode = (b) => {
      const res = (b ^ key[writeIdx]) & 0xff;
      writeIdx = (writeIdx + 1) % key.length;
      return res;
    };

    const sendMsg = (cmd, payload) => {
      const data = payload ? Buffer.from(payload) : Buffer.alloc(0);
      const signedCmd = toSByte(cmd);
      const big = hasKey && isBigCommand(signedCmd);
      const header = Buffer.allocUnsafe(big ? 4 : 3);
      header[0] = hasKey ? encode(signedCmd & 0xff) : signedCmd & 0xff;

      if (big) {
        const len = data.length;
        const b0 = ((len & 0xff) - 128) & 0xff;
        const b1 = (((len >> 8) & 0xff) - 128) & 0xff;
        const b2 = (((len >> 16) & 0xff) - 128) & 0xff;
        header[1] = encode(b0);
        header[2] = encode(b1);
        header[3] = encode(b2);
      } else {
        const b0 = (data.length >> 8) & 0xff;
        const b1 = data.length & 0xff;
        header[1] = hasKey ? encode(b0) : b0;
        header[2] = hasKey ? encode(b1) : b1;
      }

      const body = Buffer.allocUnsafe(data.length);
      for (let i = 0; i < data.length; i++) {
        body[i] = hasKey ? encode(data[i]) : data[i];
      }
      socket.write(Buffer.concat([header, body]));
    };

    const handleMsg = (msg) => {
      if (msg.command === -27) {
        const rawKey = crypto.randomBytes(12);
        const packet = Buffer.allocUnsafe(1 + rawKey.length);
        packet[0] = rawKey.length;
        for (let i = 0; i < rawKey.length; i++) {
          packet[1 + i] = i === 0 ? rawKey[0] : rawKey[i] ^ rawKey[i - 1];
        }
        sendMsg(-27, packet);
        key = rawKey;
        hasKey = true;
        readIdx = 0;
        writeIdx = 0;
        return;
      }

      if (msg.command === -29) {
        const r = msg.reader();
        const sub = r.byte();
        if (sub === 2) {
          r.byte();
          r.byte(); // zoom
          r.bool();
          r.int();
          r.int();
          r.bool();
          r.bool();
          const ver = r.utf();
          versionInt = versionNumber(ver);
          if (sendPreLoginHandshake) {
            sendMsg(-74, new NroWriter().byte(1).int(225).data());
            sendMsg(
              -29,
              new NroWriter()
                .byte(2)
                .utf('MockSV:127.0.0.1:14447:0,0,0')
                .data()
            );
          }
        } else if (sub === 1) {
          if (allowGuest) {
            guestCreatedCount++;
            sendMsg(-29, new NroWriter().byte(0).utf(guestUser).utf(guestPass).data());
          } else if (!silentGuest) {
            sendMsg(-26, new NroWriter().utf('Server không mở đăng ký chơi mới').data());
          }
        } else if (sub === 0) {
          const user = r.utf();
          const pass = r.utf();
          const ver = r.utf();
          const loginType = r.left > 0 ? r.byte() : 0;
          versionInt = versionNumber(ver);
          const normalOk = user === validUser && pass === validPass;
          const guestOk = allowGuest && loginType === 1 && user === guestUser && pass === guestPass;
          if (normalOk || guestOk) {
            if (loginCooldownOnce && loginSuccessCount >= 1 && !sentCooldownOnce) {
              sentCooldownOnce = true;
              sendMsg(-26, new NroWriter().utf('Vui lòng chờ 2s').data());
              setTimeout(() => socket.destroy(), 10);
              return;
            }
            loginSuccessCount++;
            authUserOk = true;
            if (!charCreated) {
              sendMsg(2, null); // CREATE_PLAYER
            } else {
              loggedIn = true;
              sendMsg(-29, new NroWriter().byte(1).data());
            }
          } else {
            sendMsg(-26, new NroWriter().utf('Sai tài khoản hoặc mật khẩu').data());
          }
        }
        return;
      }

      if (msg.command === -28 && authUserOk && !charCreated) {
        const r = msg.reader();
        const sub = r.byte();
        if (sub === 2) {
          const charName = r.utf();
          const gender = r.byte();
          const hair = r.byte();
          if (!rejectedFirstCharName) {
            rejectedFirstCharName = true;
            sendMsg(-26, new NroWriter().utf('Tên nhân vật đã tồn tại').data());
            return;
          }
          if (/^[a-z0-9]{5,10}$/.test(charName) && gender === 0 && hair === 64) {
            charCreated = true;
            loggedIn = true;
            sendMsg(-24, new Uint8Array([1, 2, 3, 4]));
          } else {
            sendMsg(-26, new NroWriter().utf('Tên hoặc tóc không hợp lệ').data());
          }
        }
        return;
      }

      if (msg.command === -38) {
        return;
      }

      if (!loggedIn) return;

      if (msg.command === -74) {
        const r = msg.reader();
        const sub = r.byte();
        if (sub === 2) {
          sendMsg(
            -74,
            new NroWriter()
              .byte(2)
              .utf('ui/logo_test')
              .int(wirePng.length)
              .raw(wirePng)
              .data()
          );
          if (dropFirstImgSourcesEnd && !droppedImgSourcesOnce) {
            droppedImgSourcesOnce = true;
            setTimeout(() => socket.destroy(), 10);
            return;
          }
          if (duplicateImgSourceOverwrite) {
            const staleBytes = new Uint8Array([1, 2, 3, 4]);
            sendMsg(
              -74,
              new NroWriter()
                .byte(2)
                .utf('panel_bg')
                .int(staleBytes.length)
                .raw(staleBytes)
                .data()
            );
          }
          sendMsg(
            -74,
            new NroWriter()
              .byte(2)
              .utf('panel_bg')
              .int(wirePng.length)
              .raw(wirePng)
              .data()
          );
          sendMsg(-74, new NroWriter().byte(3).data());
        }
        return;
      }

      if (msg.command === 66) {
        const name = msg.reader().utf();
        if (
          name === 'mount_0_0' ||
          name === 'Skills_1_1_1' ||
          name === 'custom_hero' ||
          name === 'aura_104_0'
        ) {
          sendMsg(
            66,
            new NroWriter()
              .utf(name)
              .byte(name === 'aura_104_0' ? 4 : 0)
              .int(wirePng.length)
              .raw(wirePng)
              .data()
          );
        } else if (dummyImgByName) {
          const dummyPng = new Uint8Array([
            0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12,
          ]);
          sendMsg(
            66,
            new NroWriter().utf(name).byte(1).int(dummyPng.length).raw(dummyPng).data()
          );
        }
        return;
      }

      if (msg.command === -67) {
        const id = msg.reader().int();
        if (dropAfterFirstIcon && !droppedOnce && id === 1) {
          droppedOnce = true;
          socket.destroy();
          return;
        }
        if (id >= 0 && id <= 4 && id !== 3) {
          sendMsg(
            -67,
            new NroWriter().int(id).int(wirePng.length).raw(wirePng).data()
          );
        }
        return;
      }

      if (msg.command === -32) {
        const id = msg.reader().ushort();
        if (id >= 1 && id <= 2) {
          if (id === dropOnceBgItemId && !droppedBgOnce) {
            droppedBgOnce = true;
            return;
          }
          sendMsg(
            -32,
            new NroWriter().short(id).int(wirePng.length).raw(wirePng).data()
          );
        }
        return;
      }

      if (msg.command === -66) {
        const id = msg.reader().ushort();
        if (id === 5) {
          const w = new NroWriter().short(id).int(3).raw(new Uint8Array([1, 2, 3]));
          const includeLoop =
            forceEffectLoopByte !== null ? Boolean(forceEffectLoopByte) : versionInt >= 218;
          if (includeLoop) w.byte(0);
          w.int(wirePng.length).raw(wirePng);
          sendMsg(-66, w.data());
        }
        return;
      }

      if (msg.command === 11) {
        const r = msg.reader();
        const useShort = !mobQuirkBang && versionInt >= 244;
        const id = useShort ? r.ushort() : r.byte();
        if (id === 2 || (mobQuirkBang && (id === 0 || id === 1 || id === 94))) {
          const mobData = new Uint8Array([10, 20, 30, id === 2 ? 40 : id & 0xff]);
          const frameData = new Uint8Array([99, 88, 77]);
          const w = new NroWriter();
          if (useShort) w.short(id);
          else w.byte(id);
          w.byte(0)
            .int(mobData.length)
            .raw(mobData)
            .int(wirePng.length)
            .raw(wirePng);
          if (!(mobQuirkBang && id === 94)) {
            w.byte(1).raw(frameData);
          }
          sendMsg(11, w.data());
        }
      }
    };

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 3) {
        const peekCmd = hasKey ? (buf[0] ^ key[readIdx]) & 0xff : buf[0];
        const peekLenHi = hasKey ? (buf[1] ^ key[(readIdx + 1) % key.length]) & 0xff : buf[1];
        const peekLenLo = hasKey ? (buf[2] ^ key[(readIdx + 2) % key.length]) & 0xff : buf[2];
        const len = (peekLenHi << 8) | peekLenLo;
        if (len < 0 || len > MAX_PACKET_SIZE) {
          socket.destroy();
          return;
        }
        if (buf.length < 3 + len) return;

        // Commit readIndex
        if (hasKey) {
          decode(buf[0]);
          decode(buf[1]);
          decode(buf[2]);
        }
        const payload = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) {
          payload[i] = hasKey ? decode(buf[3 + i]) : buf[3 + i];
        }
        const cmd = toSByte(peekCmd);
        buf = buf.subarray(3 + len);
        handleMsg(new NroMessage(cmd, payload));
      }
    });
  });

  const origClose = server.close.bind(server);
  server.close = (cb) => {
    for (const s of activeSockets) {
      s.destroy();
    }
    activeSockets.clear();
    return origClose(cb);
  };

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, port: addr.port, getGuestCreatedCount: () => guestCreatedCount });
    });
  });
}

function writeWsServerFrame(socket, opcode, data) {
  if (socket.destroyed) return;
  const buf = Buffer.from(data);
  const len = buf.length;
  let head;
  if (len < 126) {
    head = Buffer.allocUnsafe(2);
    head[0] = 0x80 | (opcode & 0x0f);
    head[1] = len;
  } else if (len < 65536) {
    head = Buffer.allocUnsafe(4);
    head[0] = 0x80 | (opcode & 0x0f);
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.allocUnsafe(10);
    head[0] = 0x80 | (opcode & 0x0f);
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  socket.write(Buffer.concat([head, buf]));
}

export async function startMockWsNroServer(opts = {}) {
  const { server: tcpServer, port: tcpPort } = await startMockNroServer(opts);
  const sockets = new Set();

  const httpServer = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end('WebSocket upgrade required');
  });

  httpServer.on('upgrade', (req, wsSocket, head) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      wsSocket.destroy();
      return;
    }
    sockets.add(wsSocket);
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    wsSocket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '\r\n',
      ].join('\r\n')
    );

    const tcpSocket = net.connect(tcpPort, '127.0.0.1');
    tcpSocket.setNoDelay(true);
    let tcpOpen = false;
    const pendingToTcp = [];

    tcpSocket.on('connect', () => {
      tcpOpen = true;
      for (const chunk of pendingToTcp) tcpSocket.write(chunk);
      pendingToTcp.length = 0;
    });

    tcpSocket.on('data', (chunk) => {
      writeWsServerFrame(wsSocket, 0x2, chunk);
    });

    tcpSocket.on('close', () => {
      if (!wsSocket.destroyed) {
        try {
          writeWsServerFrame(wsSocket, 0x8, Buffer.alloc(0));
        } catch {
          // ignore
        }
        wsSocket.destroy();
      }
    });

    tcpSocket.on('error', () => {
      wsSocket.destroy();
    });

    let wsBuf = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
    wsSocket.on('data', (chunk) => {
      wsBuf = Buffer.concat([wsBuf, chunk]);
      while (wsBuf.length >= 2) {
        const opcode = wsBuf[0] & 0x0f;
        const masked = (wsBuf[1] & 0x80) !== 0;
        let len = wsBuf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (wsBuf.length < 4) return;
          len = wsBuf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (wsBuf.length < 10) return;
          len = Number(wsBuf.readBigUInt64BE(2));
          off = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (wsBuf.length < off + maskLen + len) return;
        const payload = Buffer.from(wsBuf.subarray(off + maskLen, off + maskLen + len));
        if (masked) {
          const mask = wsBuf.subarray(off, off + 4);
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        }
        wsBuf = wsBuf.subarray(off + maskLen + len);

        if (opcode === 0x8) {
          tcpSocket.destroy();
          wsSocket.destroy();
          return;
        }
        if (opcode === 0x9) {
          writeWsServerFrame(wsSocket, 0x0a, payload);
          continue;
        }
        if (opcode === 0x2 || opcode === 0x0) {
          if (tcpOpen) tcpSocket.write(payload);
          else pendingToTcp.push(payload);
        }
      }
    });

    wsSocket.on('close', () => {
      sockets.delete(wsSocket);
      tcpSocket.destroy();
    });
    wsSocket.on('error', () => {
      sockets.delete(wsSocket);
      tcpSocket.destroy();
    });
  });

  const origClose = httpServer.close.bind(httpServer);
  httpServer.close = (cb) => {
    for (const s of sockets) s.destroy();
    sockets.clear();
    tcpServer.close();
    return origClose(cb);
  };

  return new Promise((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => {
      const addr = httpServer.address();
      resolve({
        server: httpServer,
        port: addr.port,
        wsUrl: `ws://127.0.0.1:${addr.port}/game-ws`,
      });
    });
  });
}
