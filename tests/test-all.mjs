import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { startBridgeServer } from '../bridge/nro-bridge.mjs';
import { runCli } from '../cli/nro-res.mjs';
import { startLocalAppServer } from '../cli/serve.mjs';
import {
  DEFAULT_VERSIONS,
  NroPuller,
  NroReader,
  NroSession,
  NroWriter,
  StorePaths,
  cleanFileName,
  createWebSocketTransport,
  generateImgByNameList,
  normalizeOptions,
  resolveServerTarget,
  versionNumber,
} from '../shared/nro-protocol.js';
import { buildZip, buildZipParts, readZip } from '../shared/zip.js';
import { SAMPLE_PNG, startMockNroServer, startMockWsNroServer } from './mock-nro-server.mjs';

function testProtocolPrimitives() {
  const w = new NroWriter()
    .byte(255)
    .bool(true)
    .short(-123)
    .int(0x12345678)
    .utf('Ngọc Rồng Online \0 ✓');
  const r = new NroReader(w.data());
  assert.equal(r.byte(), 255);
  assert.equal(r.bool(), true);
  assert.equal(r.short(), -123);
  assert.equal(r.int(), 0x12345678);
  assert.equal(r.utf(), 'Ngọc Rồng Online \0 ✓');
  assert.equal(r.left, 0);

  assert.equal(versionNumber('Pc platform xxx|2.4.7'), 247);
  assert.equal(versionNumber('2.7.9'), 279);
  assert.equal(cleanFileName('ui/logo:1?'), 'ui ; logo_1_');
  assert.equal(cleanFileName('CON.png'), '_CON.png');
  assert.equal(cleanFileName('COM1'), '_COM1');
  assert.equal(StorePaths.mobFrame(12), 'Monster/frameHT_NEWBOSS_12');
  assert.equal(StorePaths.mobImage(2, 12, 1), 'Monster/x2/Image/ImageMonster_12_1.png');

  assert.ok(DEFAULT_VERSIONS.includes('Pc platform xxx|2.6.7'));
  const names = generateImgByNameList(['z_custom', 'mount_0'], true);
  assert.ok(names.includes('mount_0_0'));
  assert.ok(names.includes('mount_100'));
  assert.ok(names.includes('aura_off'));
  assert.ok(names.includes('aura_on_2'));
  assert.ok(names.includes('aura_104_0'));
  assert.ok(names.includes('aura_120_2'));
  assert.ok(names.includes('set_eff_50_2'));
  assert.ok(names.includes('hat_sau_40_2'));
  assert.ok(names.includes('Skills_70_4_8'));
  assert.ok(names.includes('z_custom'));
  // Ensure ordinal sorting
  for (let i = 1; i < names.length; i++) {
    assert.ok(names[i - 1] < names[i], `Ordinal sort check failed at ${i}`);
  }

  const bangAlias = resolveServerTarget('game.nrobang.xyz', 14445);
  assert.equal(bangAlias.kind, 'ws');
  assert.equal(bangAlias.url, 'wss://nrobang.xyz/game-ws');
  assert.equal(bangAlias.port, 443);
  assert.equal(bangAlias.aliasFrom, 'game.nrobang.xyz');

  const bangRoot = resolveServerTarget('nrobang.xyz', 443);
  assert.equal(bangRoot.kind, 'ws');
  assert.equal(bangRoot.url, 'wss://nrobang.xyz/game-ws');

  const directWs = resolveServerTarget('wss://nrobang.xyz/game-ws', 14445);
  assert.equal(directWs.kind, 'ws');
  assert.equal(directWs.url, 'wss://nrobang.xyz/game-ws');
  assert.equal(directWs.aliasFrom, null);

  const tcpTarget = resolveServerTarget('127.0.0.1', 14445);
  assert.equal(tcpTarget.kind, 'tcp');
  assert.equal(tcpTarget.url, null);

  const wsOpts = normalizeOptions({ host: 'game.nrobang.xyz', port: 14445 });
  assert.equal(wsOpts.sendDelay, 22);
  assert.equal(wsOpts.sequentialZooms, true);

  const tcpOpts = normalizeOptions({ host: '127.0.0.1', port: 14445 });
  assert.equal(tcpOpts.sendDelay, 0);
  assert.equal(tcpOpts.sequentialZooms, false);

  console.log('✓ Protocol primitives, aliases, & WS options passed');
}

function testFragmentedSessionStream() {
  let onDataCb;
  let onCloseCb;
  const writes = [];
  const transport = {
    write(u8) {
      writes.push(Buffer.from(u8));
    },
    close() {},
    onData(cb) {
      onDataCb = cb;
    },
    onClose(cb) {
      onCloseCb = cb;
    },
    onError() {},
  };

  const session = new NroSession(transport);
  const rawKey = Uint8Array.from([0x5a, 0x33, 0x19, 0xfe]);
  // Build CMD -27 key packet (unencrypted)
  const keyBody = new Uint8Array(1 + rawKey.length);
  keyBody[0] = rawKey.length;
  for (let i = 0; i < rawKey.length; i++) {
    keyBody[1 + i] = i === 0 ? rawKey[0] : rawKey[i] ^ rawKey[i - 1];
  }
  const keyFrame = Buffer.concat([
    Buffer.from([(-27) & 0xff, (keyBody.length >> 8) & 0xff, keyBody.length & 0xff]),
    Buffer.from(keyBody),
  ]);

  // Build encrypted Big CMD -67 packet immediately following keyFrame in same stream
  let encIdx = 0;
  const enc = (b) => {
    const out = (b ^ rawKey[encIdx]) & 0xff;
    encIdx = (encIdx + 1) % rawKey.length;
    return out;
  };
  const iconPayload = new NroWriter().int(42).int(SAMPLE_PNG.length).raw(SAMPLE_PNG).data();
  const len = iconPayload.length;
  const bigFrame = Buffer.allocUnsafe(4 + len);
  bigFrame[0] = enc((-67) & 0xff);
  bigFrame[1] = enc(((len & 0xff) - 128) & 0xff);
  bigFrame[2] = enc((((len >> 8) & 0xff) - 128) & 0xff);
  bigFrame[3] = enc((((len >> 16) & 0xff) - 128) & 0xff);
  for (let i = 0; i < len; i++) {
    bigFrame[4 + i] = enc(iconPayload[i]);
  }

  // Feed 1 byte at a time across both packets!
  const combined = Buffer.concat([keyFrame, bigFrame]);
  for (let i = 0; i < combined.length; i++) {
    onDataCb(combined.subarray(i, i + 1));
  }

  const m1 = session.takeNow();
  assert.equal(m1.command, -27);
  assert.equal(session.hasKey, true);

  const m2 = session.takeNow();
  assert.equal(m2.command, -67);
  const r2 = m2.reader();
  assert.equal(r2.int(), 42);
  assert.deepEqual(r2.bytes(r2.int()), SAMPLE_PNG);
  if (onCloseCb) onCloseCb();
  console.log('✓ Streaming 1-byte fragmented + Big packet XOR decoding passed');
}

async function testZipRoundTrip() {
  const entries = [
    { path: 'x1/icon/1.png', data: SAMPLE_PNG },
    {
      path: 'Monster/x1/Data/DataMonster_2_0',
      data: new TextEncoder().encode('repeat-repeat-repeat-monster-data-1234567890'.repeat(10)),
    },
    { path: 'x1/ImgSources/ui ; logo_✓.png', data: SAMPLE_PNG },
  ];
  const zipBytes = await buildZip(entries, { compress: true });
  const parsed = await readZip(zipBytes);
  assert.equal(parsed.length, 3);
  assert.equal(parsed[0].path, 'x1/icon/1.png');
  assert.deepEqual(parsed[0].data, SAMPLE_PNG);
  assert.equal(parsed[1].method, 8); // DataMonster compressed via Deflate
  assert.deepEqual(parsed[1].data, entries[1].data);
  assert.equal(parsed[2].path, 'x1/ImgSources/ui ; logo_✓.png');
  console.log('✓ ZIP build & parse round-trip (Store + Deflate + UTF-8) passed');
}

async function testCliPullAgainstMockServer() {
  const { server, port } = await startMockNroServer({
    requireAccount: true,
    validUser: 'nrouser',
    validPass: 'nropass',
    dropAfterFirstIcon: true, // Also exercises auto-reconnect + resume!
  });

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nro-cli-test-'));
  const outDir = path.join(tmpDir, 'res');
  const zipFile = path.join(tmpDir, 'out.zip');
  const summaryFile = path.join(tmpDir, 'summary.md');

  try {
    const code = await runCli(
      [
        '--host',
        '127.0.0.1',
        '--port',
        String(port),
        '--mode',
        'account',
        '--user',
        'nrouser',
        '--pass',
        'nropass',
        '--zooms',
        '1,2',
        '--types',
        'ImgSources,ImgByName,Icon,BgItem,Effect,Mob',
        '--ranges',
        'icon:0-4,bgItem:1-2,effect:5-5,mob:2-2',
        '--img-names',
        'mount_0_0,Skills_1_1_1,custom_hero',
        '--advanced',
        'version=Pc platform xxx|2.4.7,sessions=1,reconnect=1,reconnectwait=1,window=8,timeout=600',
        '--out',
        outDir,
        '--zip',
        zipFile,
        '--summary',
        summaryFile,
      ],
      { ...process.env }
    );
    assert.equal(code, 0);

    // Verify expected files on disk
    const icon1 = await fs.readFile(path.join(outDir, 'x1/icon/1.png'));
    assert.deepEqual(new Uint8Array(icon1), SAMPLE_PNG);
    const icon4 = await fs.readFile(path.join(outDir, 'x2/icon/4.png'));
    assert.deepEqual(new Uint8Array(icon4), SAMPLE_PNG);
    const imgSrc = await fs.readFile(path.join(outDir, 'x1/ImgSources/ui ; logo_test.png'));
    assert.deepEqual(new Uint8Array(imgSrc), SAMPLE_PNG);
    const customHero = await fs.readFile(path.join(outDir, 'x1/ImgByName/custom_hero_0.png'));
    assert.deepEqual(new Uint8Array(customHero), SAMPLE_PNG);
    const bg2 = await fs.readFile(path.join(outDir, 'x1/bgItem/2.png'));
    assert.deepEqual(new Uint8Array(bg2), SAMPLE_PNG);
    const eff5 = await fs.readFile(path.join(outDir, 'x1/effect/5.png'));
    assert.deepEqual(new Uint8Array(eff5), SAMPLE_PNG);
    const mobFrame = await fs.readFile(path.join(outDir, 'Monster/frameHT_NEWBOSS_2'));
    assert.deepEqual(new Uint8Array(mobFrame), new Uint8Array([99, 88, 77]));
    const mobData = await fs.readFile(path.join(outDir, 'Monster/x2/Data/DataMonster_2_0'));
    assert.deepEqual(new Uint8Array(mobData), new Uint8Array([10, 20, 30, 40]));
    const mobImg = await fs.readFile(path.join(outDir, 'Monster/x2/Image/ImageMonster_2_0.png'));
    assert.deepEqual(new Uint8Array(mobImg), SAMPLE_PNG);

    // Verify missing ID 3 was NOT created
    await assert.rejects(fs.access(path.join(outDir, 'x1/icon/3.png')));

    // Verify ZIP output
    const zipBuf = await fs.readFile(zipFile);
    const zipEntries = await readZip(zipBuf);
    assert.ok(zipEntries.some((e) => e.path === 'x1/icon/0.png'));
    assert.ok(zipEntries.some((e) => e.path === 'Monster/x1/Image/ImageMonster_2_0.png'));

    const summary = await fs.readFile(summaryFile, 'utf8');
    assert.ok(summary.includes('Kết quả Kéo Res NRO'));
    console.log('✓ CLI end-to-end pull + reconnect + ZIP packaging passed');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
    server.close();
  }
}

/**
 * Minimal Node RFC 6455 WebSocket client to test the WS-to-TCP Bridge end-to-end.
 */
function connectRawWsClient(port, origin = 'https://qwertrang9-max.github.io') {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const secKey = crypto.randomBytes(16).toString('base64');
    let upgraded = false;
    let buf = Buffer.alloc(0);
    const textListeners = [];
    const binListeners = [];
    const closeListeners = [];

    const sendFrame = (opcode, payload) => {
      const mask = crypto.randomBytes(4);
      const data = Buffer.from(payload);
      let head;
      if (data.length < 126) {
        head = Buffer.allocUnsafe(2);
        head[0] = 0x80 | opcode;
        head[1] = 0x80 | data.length;
      } else {
        head = Buffer.allocUnsafe(4);
        head[0] = 0x80 | opcode;
        head[1] = 0x80 | 126;
        head.writeUInt16BE(data.length, 2);
      }
      const masked = Buffer.allocUnsafe(data.length);
      for (let i = 0; i < data.length; i++) masked[i] = data[i] ^ mask[i & 3];
      socket.write(Buffer.concat([head, mask, masked]));
    };

    const clientObj = {
      sendText: (t) => sendFrame(0x1, Buffer.from(t, 'utf8')),
      sendBinary: (u8) => sendFrame(0x2, u8),
      close: () => socket.destroy(),
      onText: (cb) => textListeners.push(cb),
      onBinary: (cb) => binListeners.push(cb),
      onClose: (cb) => closeListeners.push(cb),
    };

    socket.on('connect', () => {
      socket.write(
        [
          'GET / HTTP/1.1',
          `Host: 127.0.0.1:${port}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          `Origin: ${origin}`,
          `Sec-WebSocket-Key: ${secKey}`,
          'Sec-WebSocket-Version: 13',
          '\r\n',
        ].join('\r\n')
      );
    });

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      if (!upgraded) {
        const idx = buf.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const headStr = buf.subarray(0, idx).toString('utf8');
        if (!headStr.startsWith('HTTP/1.1 101')) {
          reject(new Error(`WebSocket upgrade failed: ${headStr}`));
          socket.destroy();
          return;
        }
        upgraded = true;
        buf = buf.subarray(idx + 4);
        resolve(clientObj);
      }
      while (upgraded && buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        let len = buf[1] & 0x7f;
        let off = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          off = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          off = 10;
        }
        if (buf.length < off + len) return;
        const payload = buf.subarray(off, off + len);
        buf = buf.subarray(off + len);
        if (opcode === 0x1) textListeners.forEach((cb) => cb(payload.toString('utf8')));
        else if (opcode === 0x2) binListeners.forEach((cb) => cb(new Uint8Array(payload)));
        else if (opcode === 0x8) {
          closeListeners.forEach((cb) => cb());
          socket.destroy();
        }
      }
    });
    socket.on('error', reject);
    socket.on('close', () => closeListeners.forEach((cb) => cb()));
  });
}

async function testBridgeEndToEnd() {
  const { server: nroServer, port: nroPort } = await startMockNroServer({ requireAccount: false });
  const bridgeServer = await startBridgeServer({ port: 0, quiet: true });
  const bridgePort = bridgeServer.address().port;

  try {
    // Reject disallowed third-party origin
    await assert.rejects(connectRawWsClient(bridgePort, 'https://evil-site.example.com'));

    const createBridgeTransport = (host, port, timeout) =>
      new Promise((resolve, reject) => {
        connectRawWsClient(bridgePort, 'https://qwertrang9-max.github.io')
          .then((ws) => {
            const dataH = [];
            const closeH = [];
            const errH = [];
            ws.onText((txt) => {
              const m = JSON.parse(txt);
              if (m.type === 'connected') {
                resolve({
                  write: (u8) => ws.sendBinary(u8),
                  close: () => ws.close(),
                  onData: (cb) => dataH.push(cb),
                  onClose: (cb) => closeH.push(cb),
                  onError: (cb) => errH.push(cb),
                });
              } else if (m.type === 'error') {
                reject(new Error(m.message));
              } else if (m.type === 'closed') {
                closeH.forEach((cb) => cb());
              }
            });
            ws.onBinary((u8) => dataH.forEach((cb) => cb(u8)));
            ws.onClose(() => closeH.forEach((cb) => cb()));
            ws.sendText(JSON.stringify({ type: 'connect', host, port, timeout }));
          })
          .catch(reject);
      });

    const saved = new Map();
    const puller = new NroPuller({
      options: normalizeOptions({
        host: '127.0.0.1',
        port: nroPort,
        zooms: [true, false, false, false],
        imgSources: true,
        imgByName: false,
        icon: true,
        bgItem: false,
        effect: false,
        mob: false,
        iconFrom: 0,
        iconTo: 2,
        timeout: 400,
      }),
      zoom: 1,
      part: 0,
      parts: 1,
      createTransport: createBridgeTransport,
      onSave: async ({ path: p, data }) => saved.set(p, data),
    });

    await puller.run();
    assert.equal(saved.size, 5); // 2 ImgSources + 3 Icons (0,1,2)
    assert.deepEqual(saved.get('x1/icon/2.png'), SAMPLE_PNG);
    console.log('✓ WebSocket-to-TCP Bridge E2E pull + Origin check passed');
  } finally {
    bridgeServer.closeAllConnections?.();
    bridgeServer.close();
    nroServer.close();
  }
}

async function testLocalAppServer() {
  const appServer = await startLocalAppServer({ port: 0, quiet: true });
  const port = appServer.address().port;
  const opts = { headers: { Connection: 'close' } };
  try {
    const resHome = await fetch(`http://127.0.0.1:${port}/`, opts);
    assert.equal(resHome.status, 200);
    const html = await resHome.text();
    assert.ok(html.includes('NRO Res Tool'));

    const resProto = await fetch(`http://127.0.0.1:${port}/shared/nro-protocol.js`, opts);
    assert.equal(resProto.status, 200);

    const resTraversal = await fetch(`http://127.0.0.1:${port}/../etc/passwd`, opts);
    assert.equal(resTraversal.status, 404);

    const resSecret = await fetch(`http://127.0.0.1:${port}/package.json`, opts);
    assert.equal(resSecret.status, 404);

    console.log('✓ Local App Server static allowlist & traversal protection passed');
  } finally {
    appServer.closeAllConnections?.();
    appServer.close();
  }
}

async function testZip64RoundTrip() {
  const count = 65540;
  const payload = new Uint8Array([1, 2, 3, 4]);
  const entries = new Array(count);
  for (let i = 0; i < count; i++) {
    entries[i] = { path: `x4/icon/${i}.png`, data: payload };
  }
  const zipBuf = await buildZip(entries, { level: 0 });
  const view = new DataView(zipBuf.buffer, zipBuf.byteOffset, zipBuf.byteLength);
  let hasZip64Eocd = false;
  for (let i = zipBuf.length - 56; i >= 0; i--) {
    if (view.getUint32(i, true) === 0x06064b50) {
      hasZip64Eocd = true;
      break;
    }
  }
  assert.ok(hasZip64Eocd, 'ZIP64 EOCD record (0x06064b50) expected for >65535 entries');

  const parsed = await readZip(zipBuf);
  assert.equal(parsed.length, count);
  assert.equal(parsed[0].path, 'x4/icon/0.png');
  assert.equal(parsed[count - 1].path, `x4/icon/${count - 1}.png`);
  assert.deepEqual(parsed[count - 1].data, payload);
  console.log(`✓ ZIP64 build & parse round-trip (${count} entries) passed`);
}

async function testSvBangQuirksAndWebSocketEndToEnd() {
  const { server, port, wsUrl } = await startMockWsNroServer({
    requireAccount: false,
    mobQuirkBang: true,
  });
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'nro-ws-test-'));
  const outDir = path.join(tmpDir, 'res');
  const zipFile = path.join(tmpDir, 'out.zip');

  try {
    // 1) Direct createWebSocketTransport + NroPuller against 1-byte Mob quirk under v2.4.7
    const saved = new Map();
    const logs = [];
    let lastProgress = null;
    const directMob02 = new NroPuller({
      options: normalizeOptions({
        host: wsUrl,
        port,
        version: 'Pc platform xxx|2.4.7',
        zooms: [true, false, false, false],
        imgSources: false,
        imgByName: false,
        icon: false,
        bgItem: false,
        effect: false,
        mob: true,
        mobFrom: 0,
        mobTo: 2,
        window: 32,
        timeout: 800,
        sendDelay: 1,
      }),
      zoom: 1,
      part: 0,
      parts: 1,
      createTransport: (host, p, timeoutMs) => {
        const target = resolveServerTarget(host, p);
        return createWebSocketTransport(target.url, timeoutMs, globalThis.WebSocket);
      },
      onSave: async ({ path: p, data }) => saved.set(p, data),
      onLog: (m) => logs.push(m),
      onProgress: (info) => {
        lastProgress = info;
      },
    });
    await directMob02.run();
    assert.equal(lastProgress?.failed, 0, `Expected 0 failed mobs, logs: ${logs.join('; ')}`);
    assert.deepEqual(saved.get('Monster/x1/Data/DataMonster_0_0'), new Uint8Array([10, 20, 30, 0]));
    assert.deepEqual(saved.get('Monster/x1/Data/DataMonster_1_0'), new Uint8Array([10, 20, 30, 1]));
    assert.deepEqual(saved.get('Monster/x1/Data/DataMonster_2_0'), new Uint8Array([10, 20, 30, 40]));
    assert.deepEqual(saved.get('Monster/frameHT_NEWBOSS_2'), new Uint8Array([99, 88, 77]));

    // 2) Mob 94 omitting trailing frame flag byte
    const directMob94 = new NroPuller({
      options: normalizeOptions({
        host: wsUrl,
        port,
        version: 'Pc platform xxx|2.4.7',
        zooms: [true, false, false, false],
        imgSources: false,
        imgByName: false,
        icon: false,
        bgItem: false,
        effect: false,
        mob: true,
        mobFrom: 94,
        mobTo: 94,
        window: 8,
        timeout: 800,
        sendDelay: 1,
      }),
      zoom: 1,
      part: 0,
      parts: 1,
      createTransport: (host, p, timeoutMs) => {
        const target = resolveServerTarget(host, p);
        return createWebSocketTransport(target.url, timeoutMs, globalThis.WebSocket);
      },
      onSave: async ({ path: p, data }) => saved.set(p, data),
      onLog: (m) => logs.push(m),
      onProgress: (info) => {
        lastProgress = info;
      },
    });
    await directMob94.run();
    assert.equal(lastProgress?.failed, 0, `Expected 0 failed on mob 94, logs: ${logs.join('; ')}`);
    assert.deepEqual(saved.get('Monster/x1/Data/DataMonster_94_0'), new Uint8Array([10, 20, 30, 94]));
    assert.deepEqual(saved.get('Monster/x1/Image/ImageMonster_94_0.png'), SAMPLE_PNG);
    assert.equal(saved.has('Monster/frameHT_NEWBOSS_94'), false);

    // 3) CLI WebSocket end-to-end with sequential=1 across x1 & x4
    const code = await runCli(
      [
        '--host',
        wsUrl,
        '--port',
        String(port),
        '--mode',
        'session',
        '--zooms',
        '1,4',
        '--types',
        'ImgSources,Icon,BgItem,Mob',
        '--ranges',
        'icon:0-2,bgItem:1-2,mob:94-94',
        '--advanced',
        'version=Pc platform xxx|2.4.7,sessions=1,reconnect=1,reconnectwait=1,window=32,timeout=800,senddelay=1,sequential=1',
        '--out',
        outDir,
        '--zip',
        zipFile,
      ],
      { ...process.env }
    );
    assert.equal(code, 0);
    assert.deepEqual(new Uint8Array(await fs.readFile(path.join(outDir, 'x4/icon/2.png'))), SAMPLE_PNG);
    assert.deepEqual(
      new Uint8Array(await fs.readFile(path.join(outDir, 'Monster/x4/Image/ImageMonster_94_0.png'))),
      SAMPLE_PNG
    );
    const zipEntries = await readZip(await fs.readFile(zipFile));
    assert.ok(zipEntries.some((e) => e.path === 'Monster/x4/Data/DataMonster_94_0'));
    console.log('✓ Direct WebSocket + SV Bang 1-byte Mob & missing-frame quirks + CLI WS E2E passed');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
    server.close();
  }
}

async function testBridgeWsToWsProxy() {
  const { server: wsNroServer, port: wsNroPort, wsUrl } = await startMockWsNroServer({
    requireAccount: false,
    mobQuirkBang: true,
  });
  const bridgeServer = await startBridgeServer({ port: 0, quiet: true });
  const bridgePort = bridgeServer.address().port;

  try {
    const createBridgeTransport = (host, port, timeout) =>
      new Promise((resolve, reject) => {
        connectRawWsClient(bridgePort, 'https://qwertrang9-max.github.io')
          .then((ws) => {
            const dataH = [];
            const closeH = [];
            const errH = [];
            ws.onText((txt) => {
              const m = JSON.parse(txt);
              if (m.type === 'connected') {
                resolve({
                  write: (u8) => ws.sendBinary(u8),
                  close: () => ws.close(),
                  onData: (cb) => dataH.push(cb),
                  onClose: (cb) => closeH.push(cb),
                  onError: (cb) => errH.push(cb),
                });
              } else if (m.type === 'error') {
                reject(new Error(m.message));
              } else if (m.type === 'closed') {
                closeH.forEach((cb) => cb());
              }
            });
            ws.onBinary((u8) => dataH.forEach((cb) => cb(u8)));
            ws.onClose(() => closeH.forEach((cb) => cb()));
            ws.sendText(JSON.stringify({ type: 'connect', host, port, timeout }));
          })
          .catch(reject);
      });

    const saved = new Map();
    const puller = new NroPuller({
      options: normalizeOptions({
        host: wsUrl,
        port: wsNroPort,
        version: 'Pc platform xxx|2.4.7',
        zooms: [true, false, false, false],
        imgSources: false,
        imgByName: false,
        icon: true,
        bgItem: false,
        effect: false,
        mob: true,
        iconFrom: 0,
        iconTo: 2,
        mobFrom: 0,
        mobTo: 2,
        timeout: 800,
        sendDelay: 1,
      }),
      zoom: 1,
      part: 0,
      parts: 1,
      createTransport: createBridgeTransport,
      onSave: async ({ path: p, data }) => saved.set(p, data),
    });

    await puller.run();
    assert.deepEqual(saved.get('x1/icon/2.png'), SAMPLE_PNG);
    assert.deepEqual(saved.get('Monster/x1/Data/DataMonster_2_0'), new Uint8Array([10, 20, 30, 40]));
    console.log('✓ WebSocket-to-WebSocket Bridge proxy E2E passed');
  } finally {
    bridgeServer.closeAllConnections?.();
    bridgeServer.close();
    wsNroServer.close();
  }
}

async function testResilienceRecoveryAndSentinelFilter() {
  const { server, port, wsUrl } = await startMockWsNroServer({
    requireAccount: false,
    dummyImgByName: true,
    dropOnceBgItemId: 2,
    dropFirstImgSourcesEnd: true,
  });

  try {
    const saved = new Map();
    const logs = [];
    const puller = new NroPuller({
      options: normalizeOptions({
        host: wsUrl,
        port,
        zooms: [true, false, false, false],
        imgSources: true,
        imgByName: true,
        namesAll: false,
        names: ['aura_104_0', 'missing_dummy_1', 'missing_dummy_2'],
        icon: false,
        bgItem: true,
        bgItemFrom: 1,
        bgItemTo: 2,
        effect: false,
        mob: false,
        timeout: 500,
        reconnectWait: 1,
        sendDelay: 1,
      }),
      zoom: 1,
      part: 0,
      parts: 1,
      createTransport: (host, p, timeoutMs) =>
        createWebSocketTransport(resolveServerTarget(host, p).url, timeoutMs, globalThis.WebSocket),
      onSave: async ({ path: p, data }) => saved.set(p, data),
      onLog: (m) => logs.push(m),
    });

    await puller.run();
    assert.deepEqual(saved.get('x1/ImgSources/ui ; logo_test.png'), SAMPLE_PNG);
    assert.deepEqual(saved.get('x1/ImgSources/panel_bg.png'), SAMPLE_PNG);
    assert.deepEqual(saved.get('x1/ImgByName/aura_104_0_4.png'), SAMPLE_PNG);
    assert.equal(saved.has('x1/ImgByName/missing_dummy_1_1.png'), false);
    assert.equal(saved.has('x1/ImgByName/missing_dummy_2_1.png'), false);
    assert.deepEqual(saved.get('x1/bgItem/1.png'), SAMPLE_PNG);
    assert.deepEqual(saved.get('x1/bgItem/2.png'), SAMPLE_PNG);
    assert.equal(puller.stats.saved, 5, `Expected 5 saved files (no ImgSources duplicate count), got ${puller.stats.saved}, logs=${logs.join('; ')}`);
    assert.equal(puller.stats.missing, 2, `Expected 2 dummy missing items, got ${puller.stats.missing}`);
    assert.equal(puller.stats.failed, 0);

    // Also verify buildZipParts chunk assembly matches readZip
    const { parts, totalSize } = await buildZipParts(
      [{ path: 'x1/bgItem/2.png', data: SAMPLE_PNG }],
      { compress: false }
    );
    const merged = Buffer.concat(parts.map((c) => Buffer.from(c)));
    assert.equal(merged.length, totalSize);
    const readBack = await readZip(new Uint8Array(merged));
    assert.equal(readBack.length, 1);
    assert.deepEqual(readBack[0].data, SAMPLE_PNG);
    console.log('✓ Resilience recovery (ImgSources EOF retry, ImgByName sentinel filter, neighbor-drop recovery, buildZipParts) passed');
  } finally {
    server.close();
  }
}

async function main() {
  testProtocolPrimitives();
  testFragmentedSessionStream();
  await testZipRoundTrip();
  await testZip64RoundTrip();
  await testCliPullAgainstMockServer();
  await testBridgeEndToEnd();
  await testSvBangQuirksAndWebSocketEndToEnd();
  await testBridgeWsToWsProxy();
  await testResilienceRecoveryAndSentinelFilter();
  await testLocalAppServer();
  console.log('\nAll tests passed!');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
