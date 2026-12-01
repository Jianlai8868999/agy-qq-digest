import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import test from 'node:test';
import { createOneBotClient, parseOneBotMessage, scoreDealSignal } from '../sidecars/qq_digest/onebot.mjs';

function encodeClientFrame(opcode, text) {
  const payload = Buffer.from(text, 'utf8');
  const mask = crypto.randomBytes(4);
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | payload.length;
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  }
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i += 1) {
    masked[i] ^= mask[i & 3];
  }
  return Buffer.concat([header, mask, masked]);
}

function encodeServerFrame(opcode, text) {
  const payload = Buffer.from(text, 'utf8');
  let header;
  if (payload.length < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = payload.length;
  } else {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  }
  return Buffer.concat([header, payload]);
}

function startMockOneBotServer(t, { expectedToken = '' } = {}) {
  const sockets = new Set();
  const receivedFrames = [];
  const server = http.createServer((req, res) => {
    if (expectedToken && req.headers.authorization !== `Bearer ${expectedToken}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ retcode: 1401, status: 'failed' }));
      return;
    }
    if (req.url === '/get_login_info') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ retcode: 0, status: 'ok', data: { user_id: 100000000, nickname: 'BotUser' } }));
      return;
    }
    if (req.url === '/get_group_list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        retcode: 0,
        status: 'ok',
        data: [{ group_id: 123456789, group_name: 'Mock Group', member_count: 50 }],
      }));
      return;
    }
    if (req.url === '/get_group_msg_history') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        retcode: 0,
        status: 'ok',
        data: {
          messages: [
            {
              message_id: 9001,
              group_id: 123456789,
              user_id: 10001,
              sender: { nickname: 'Tester' },
              message: [{ type: 'text', data: { text: '开源工具发布 https://github.com/example/repo' } }],
              time: Math.floor(Date.now() / 1000),
            },
          ],
        },
      }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const authOk =
      !expectedToken ||
      req.headers.authorization === `Bearer ${expectedToken}` ||
      u.searchParams.get('access_token') === expectedToken;
    if (!authOk) {
      socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }
    const key = req.headers['sec-websocket-key'];
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
    );
    sockets.add(socket);
    socket.on('data', (buf) => {
      receivedFrames.push(buf.toString('utf8'));
    });
    socket.on('error', () => sockets.delete(socket));
    socket.on('close', () => sockets.delete(socket));
  });

  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      t.after(async () => {
        for (const s of sockets) s.destroy();
        server.closeAllConnections?.();
        await new Promise((r) => server.close(() => r()));
      });
      resolve({
        port,
        wsUrl: `ws://127.0.0.1:${port}`,
        httpUrl: `http://127.0.0.1:${port}`,
        broadcast(obj) {
          const frame = encodeServerFrame(0x1, JSON.stringify(obj));
          for (const s of sockets) s.write(frame);
        },
        receivedFrames,
      });
    });
    server.on('error', reject);
  });
}

test('onebot: parseOneBotMessage parses CQ codes, JSON cards, and filters noise', () => {
  const noise = parseOneBotMessage('[CQ:image,file=a.png,url=https://gchat.qpic.cn/gchatpic_new/123.jpg]');
  assert.equal(noise.isNoise, true);
  assert.equal(noise.cleanText, '');

  const filler = parseOneBotMessage('666');
  assert.equal(filler.isNoise, true);

  const card = parseOneBotMessage([
    {
      type: 'json',
      data: {
        data: JSON.stringify({
          meta: { detail_1: { title: 'Open Tool', desc: 'Great utility', qqdocurl: 'https://github.com/example/tool' } },
        }),
      },
    },
  ]);
  assert.equal(card.isNoise, false);
  assert.ok(card.urls.includes('https://github.com/example/tool'));

  const signal = scoreDealSignal(card.cleanText, card.urls, ['开源', '福利']);
  assert.equal(signal.isDeal, true);
  assert.ok(signal.dealTags.includes('链接分享'));
});

test('onebot: forward WS + HTTP whitelist ingestion ignores non-whitelisted and private messages', async (t) => {
  const mock = await startMockOneBotServer(t, { expectedToken: 'secret-tok' });
  const ingested = [];

  const client = createOneBotClient({
    getSettings: () => ({
      onebot: {
        wsUrl: mock.wsUrl,
        httpUrl: mock.httpUrl,
        accessToken: 'secret-tok',
        reverseWsEnabled: false,
      },
      dealKeywords: ['开源', '福利'],
      groups: [{ groupId: '123456789', name: 'Watched', enabled: true }],
    }),
    onGroupMessage: (msg) => {
      ingested.push(msg);
      return { inserted: true };
    },
  });

  t.after(() => client.stop());

  let connected = false;
  await client.start();
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (client.getStatus().wsConnected) {
      connected = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(connected, true);

  // Send 1 private message, 1 non-whitelisted group message, and 1 whitelisted group message
  mock.broadcast({ post_type: 'message', message_type: 'private', user_id: 999, message: 'private secret' });
  mock.broadcast({ post_type: 'message', message_type: 'group', group_id: 987654321, user_id: 999, message: 'other group' });
  mock.broadcast({
    post_type: 'message',
    message_type: 'group',
    group_id: 123456789,
    message_id: 555,
    user_id: 10001,
    sender: { nickname: 'Alice' },
    message: '开源神价福利 https://github.com/example/deal',
    time: Math.floor(Date.now() / 1000),
  });

  await new Promise((r) => setTimeout(r, 150));
  assert.equal(ingested.length, 1);
  assert.equal(ingested[0].groupId, '123456789');
  assert.equal(ingested[0].isDeal, true);

  const hist = await client.fetchGroupHistory('123456789', 20);
  assert.equal(hist.ok, true);
  assert.equal(hist.fetched, 1);
  assert.equal(hist.inserted, 1);
});

test('onebot: reverse WS enforces Bearer auth and ingests frames cleanly', async (t) => {
  const ingested = [];
  const client = createOneBotClient({
    getSettings: () => ({
      onebot: {
        wsUrl: '',
        httpUrl: '',
        accessToken: 'rev-secret',
        reverseWsEnabled: true,
        reverseWsPort: 0,
      },
      dealKeywords: ['限免'],
      groups: [{ groupId: '123456789', enabled: true }],
    }),
    onGroupMessage: (msg) => {
      ingested.push(msg);
      return { inserted: true };
    },
  });

  t.after(() => client.stop());
  await client.start();
  const st = client.getStatus();
  assert.equal(st.reverseWsListening, true);
  assert.ok(st.reverseWsPort > 0);

  // Unauthorized upgrade should fail
  const badRes = await fetch(`http://127.0.0.1:${st.reverseWsPort}/onebot/v11/ws`);
  assert.equal(badRes.status, 426);

  // Unauthorized upgrade without token should return 401
  const net = await import('node:net');
  const unauthResp = await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port: st.reverseWsPort }, () => {
      const key = crypto.randomBytes(16).toString('base64');
      sock.write(
        [
          'GET /onebot/v11/ws HTTP/1.1',
          `Host: 127.0.0.1:${st.reverseWsPort}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Version: 13',
          `Sec-WebSocket-Key: ${key}`,
          '\r\n',
        ].join('\r\n')
      );
    });
    let raw = '';
    sock.on('data', (c) => {
      raw += c.toString('utf8');
      if (raw.includes('\r\n\r\n')) {
        sock.destroy();
        resolve(raw);
      }
    });
    sock.on('error', reject);
  });
  assert.match(unauthResp, /^HTTP\/1\.1 401 Unauthorized/m);

  // Connect raw TCP upgrade with valid Bearer token
  await new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port: st.reverseWsPort }, () => {
      const key = crypto.randomBytes(16).toString('base64');
      sock.write(
        [
          'GET /onebot/v11/ws HTTP/1.1',
          `Host: 127.0.0.1:${st.reverseWsPort}`,
          'Upgrade: websocket',
          'Connection: Upgrade',
          'Sec-WebSocket-Version: 13',
          `Sec-WebSocket-Key: ${key}`,
          'Authorization: Bearer rev-secret',
          'X-Self-ID: 100000000',
          '\r\n',
        ].join('\r\n')
      );
    });
    t.after(() => sock.destroy());
    let upgraded = false;
    sock.on('data', (chunk) => {
      const s = chunk.toString('utf8');
      if (!upgraded && s.includes('101 Switching Protocols')) {
        upgraded = true;
        sock.write(
          encodeClientFrame(
            0x1,
            JSON.stringify({
              post_type: 'message',
              message_type: 'group',
              group_id: 123456789,
              message_id: 777,
              user_id: 10002,
              sender: { nickname: 'Bob' },
              message: '限时限免工具来了',
            })
          )
        );
        setTimeout(() => {
          sock.destroy();
          resolve();
        }, 120);
      }
    });
    sock.on('error', reject);
  });

  assert.equal(ingested.length, 1);
  assert.equal(ingested[0].dealTags.includes('限免'), true);
});

test('onebot: heartbeat watchdog probes stale connection and reconnect retains fast probe', async (t) => {
  const mock = await startMockOneBotServer(t);
  const client = createOneBotClient({
    getSettings: () => ({
      onebot: { wsUrl: mock.wsUrl, httpUrl: mock.httpUrl, accessToken: '' },
      groups: [{ groupId: '123456789', enabled: true }],
    }),
    heartbeatCheckMs: 40,
    heartbeatStaleMs: 80,
    heartbeatProbeTimeoutMs: 60,
    fastProbeIntervalMs: 60,
    fastProbeMaxMs: 1200,
    initialBackoffMs: 5000,
    maxBackoffMs: 10_000,
  });

  t.after(() => client.stop());
  await client.start();

  for (let i = 0; i < 40 && !client.getStatus().wsConnected; i += 1) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(client.getStatus().wsConnected, true);

  // Wait for heartbeat watchdog to fire get_status and drop unresponsive connection
  for (let i = 0; i < 30 && client.getStatus().wsConnected; i += 1) {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(client.getStatus().wsConnected, false);
  assert.match(client.getStatus().lastError, /心跳/);

  // Explicit reconnect() should recover cleanly
  await client.reconnect();
  for (let i = 0; i < 40 && !client.getStatus().wsConnected; i += 1) {
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.equal(client.getStatus().wsConnected, true);
});
