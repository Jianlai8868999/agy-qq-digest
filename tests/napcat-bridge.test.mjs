import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import test from 'node:test';
import { buildSanitizedChildEnv, createNapCatBridge } from '../sidecars/qq_digest/napcat-bridge.mjs';
import { renderQrSvgDataUrl } from '../sidecars/qq_digest/qr-svg.mjs';

const VALID_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

function startMockNapCatWebui(t, { token = 'webui-secret-tok', handler }) {
  const expectedHash = crypto.createHash('sha256').update(`${token}.napcat`, 'utf8').digest('hex');
  const calls = { auth: 0, check: 0, refresh: 0, qrcode: 0, quick: 0 };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {}

    if (req.url === '/webui/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html>Mock NapCat WebUI</html>');
      return;
    }

    if (req.url === '/api/auth/login') {
      calls.auth += 1;
      const out = handler('auth', body, { expectedHash, calls, req });
      res.writeHead(out.status ?? 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out.body));
      return;
    }

    if (req.url === '/api/QQLogin/CheckLoginStatus') calls.check += 1;
    if (req.url === '/api/QQLogin/RefreshQRcode') calls.refresh += 1;
    if (req.url === '/api/QQLogin/GetQQLoginQrcode') calls.qrcode += 1;
    if (req.url === '/api/QQLogin/SetQuickLogin') calls.quick += 1;

    const out = handler(req.url, body, { expectedHash, calls, req });
    res.writeHead(out?.status ?? 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out?.body ?? { code: 0, data: {} }));
  });

  return new Promise((resolve, reject) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      t.after(() => new Promise((r) => server.close(() => r())));
      resolve({ port, webuiUrl: `http://127.0.0.1:${port}/webui`, calls });
    });
    server.on('error', reject);
  });
}

test('napcat-bridge: buildSanitizedChildEnv strips ELECTRON_RUN_AS_NODE, NODE_OPTIONS, and VSCODE_*', () => {
  const clean = buildSanitizedChildEnv({
    PATH: '/usr/bin',
    SystemRoot: 'C:\\Windows',
    ELECTRON_RUN_AS_NODE: '1',
    ELECTRON_NO_ATTACH_CONSOLE: '1',
    VSCODE_IPC_HOOK: '\\\\.\\pipe\\test',
    NODE_OPTIONS: '--max-old-space-size=4096',
    NODE_PATH: '/opt/sidecar',
    CHROME_CRASHPAD_PIPE_NAME: '\\\\.\\pipe\\crashpad',
    NAPCAT_CUSTOM: 'keep-me',
  });
  assert.equal(clean.PATH, '/usr/bin');
  assert.equal(clean.NAPCAT_CUSTOM, 'keep-me');
  assert.equal('ELECTRON_RUN_AS_NODE' in clean, false);
  assert.equal('ELECTRON_NO_ATTACH_CONSOLE' in clean, false);
  assert.equal('VSCODE_IPC_HOOK' in clean, false);
  assert.equal('NODE_OPTIONS' in clean, false);
  assert.equal('NODE_PATH' in clean, false);
  assert.equal('CHROME_CRASHPAD_PIPE_NAME' in clean, false);
});

test('napcat-bridge: renderQrSvgDataUrl generates crisp SVG data URL for short URLs and empty on overflow', () => {
  const dataUrl = renderQrSvgDataUrl('https://ui.ptlogin2.qq.com/ssl/qr?k=example');
  assert.ok(dataUrl.startsWith('data:image/svg+xml;base64,'));
  const svg = Buffer.from(dataUrl.slice('data:image/svg+xml;base64,'.length), 'base64').toString('utf8');
  assert.ok(svg.includes('<svg') && svg.includes('<path d="M'));
  assert.equal(renderQrSvgDataUrl(''), '');
  assert.equal(renderQrSvgDataUrl('x'.repeat(2000)), '');
});

test('napcat-bridge: caches Credential, enforces 429 rate-limit cooldown, and never leaks tokens', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nc-auth-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const cfgPath = path.join(tmpDir, 'webui.json');
  const secretTok = 'SuperSecretWebuiToken_XYZ';
  fs.writeFileSync(cfgPath, JSON.stringify({ port: 6099, token: secretTok }), 'utf8');

  let mode = 'ok';
  const mock = await startMockNapCatWebui(t, {
    token: secretTok,
    handler(route, body, { expectedHash, req }) {
      if (route === 'auth') {
        if (mode === 'ratelimit') {
          return { status: 429, body: { code: -1, message: 'Too many login requests (rate limit)' } };
        }
        assert.equal(body.hash, expectedHash);
        return { body: { code: 0, data: { Credential: 'Cred_NeverLeak_ABC' } } };
      }
      assert.equal(req.headers.authorization, 'Bearer Cred_NeverLeak_ABC');
      if (route === '/api/QQLogin/CheckLoginStatus') {
        return { body: { code: 0, data: { isLogin: true, isOffline: false } } };
      }
      return { body: { code: 0, data: [] } };
    },
  });

  const bridge = createNapCatBridge({
    webuiConfigPath: cfgPath,
    webuiUrl: mock.webuiUrl,
    isOneBotConnected: () => false,
  });

  // First & second status calls should share cached Credential (auth called once)
  const s1 = await bridge.getStatus({ force: true });
  const s2 = await bridge.getStatus({ force: true });
  assert.equal(s1.state, 'onebot_pending');
  assert.equal(s2.state, 'onebot_pending');
  assert.equal(mock.calls.auth, 1);
  assert.equal(JSON.stringify(s1).includes(secretTok), false);
  assert.equal(JSON.stringify(s1).includes('Cred_NeverLeak_ABC'), false);

  // Separate bridge hitting 429 should enter cooldown and avoid hammering /api/auth/login
  mode = 'ratelimit';
  const bridgeRl = createNapCatBridge({
    webuiConfigPath: cfgPath,
    webuiUrl: mock.webuiUrl,
    isOneBotConnected: () => false,
  });
  const rl1 = await bridgeRl.getStatus({ force: true });
  const rl2 = await bridgeRl.getStatus({ force: true });
  assert.equal(rl1.state, 'auth_error');
  assert.equal(rl2.state, 'auth_error');
  assert.match(rl2.error, /冷却/);
  assert.equal(mock.calls.auth, 2);
});

test('napcat-bridge: rejects stale QR PNG, propagates RefreshQRcode error, and renders SVG fallback', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nc-qr-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const cfgPath = path.join(tmpDir, 'webui.json');
  const qrPath = path.join(tmpDir, 'qrcode.png');
  fs.writeFileSync(cfgPath, JSON.stringify({ port: 6099, token: 'tok-qr' }), 'utf8');
  fs.writeFileSync(qrPath, VALID_PNG_BYTES);
  // Make PNG 10 minutes old (expired beyond 3-minute default)
  const tenMinAgo = new Date(Date.now() - 10 * 60_000);
  fs.utimesSync(qrPath, tenMinAgo, tenMinAgo);

  let refreshMode = 'fail';
  const mock = await startMockNapCatWebui(t, {
    token: 'tok-qr',
    handler(route) {
      if (route === 'auth') return { body: { code: 0, data: { Credential: 'Cred_QR' } } };
      if (route === '/api/QQLogin/CheckLoginStatus') {
        return {
          body: {
            code: 0,
            data: {
              isLogin: false,
              isOffline: true,
              loginError: '登录态已失效，请重新登录',
              qrcodeurl: 'https://ui.ptlogin2.qq.com/ssl/qr?k=fresh_svg_fallback',
            },
          },
        };
      }
      if (route === '/api/QQLogin/RefreshQRcode') {
        if (refreshMode === 'fail') {
          return { body: { code: -1, message: 'RefreshQRcode failed: upstream busy' } };
        }
        return { body: { code: 0, data: null } };
      }
      if (route === '/api/QQLogin/GetQQLoginQrcode') {
        return { body: { code: 0, data: { qrcode: 'https://ui.ptlogin2.qq.com/ssl/qr?k=fresh_svg_fallback' } } };
      }
      return { body: { code: 0, data: [] } };
    },
  });

  const bridge = createNapCatBridge({
    webuiConfigPath: cfgPath,
    qrcodePngPath: qrPath,
    webuiUrl: mock.webuiUrl,
    sleepImpl: async () => {},
  });

  // 1. When refresh fails, MUST NOT serve the stale disk PNG and MUST propagate the error
  const failRes = await bridge.getQrCode({ refresh: true });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.imageDataUrl, '');
  assert.match(failRes.error, /RefreshQRcode failed/);

  // 2. When PNG is stale and no refresh error, falls back cleanly to local SVG QR
  refreshMode = 'ok';
  const svgRes = await bridge.getQrCode({ refresh: false });
  assert.equal(svgRes.ok, true);
  assert.equal(svgRes.imageSource, 'svg');
  assert.ok(svgRes.imageDataUrl.startsWith('data:image/svg+xml;base64,'));
});

test('napcat-bridge: launchNapCat detects zombie skip warnings and passes /restart for VBS', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nc-launch-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const cfgPath = path.join(tmpDir, 'NapCat.Shell', 'config', 'webui.json');
  const scriptPath = path.join(tmpDir, 'NapCat-AutoStart.vbs');
  const autoLogPath = path.join(tmpDir, 'NapCat.Shell', 'logs', 'autostart.log');
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.mkdirSync(path.dirname(autoLogPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({ port: 6099, token: 'tok-launch' }), 'utf8');
  fs.writeFileSync(scriptPath, "' mock vbs\n", 'utf8');
  fs.writeFileSync(autoLogPath, '[2026-12-01 21:00:00] Skip launch: isolated NapCat instance already running.\n', 'utf8');

  const spawned = [];
  let nowTick = 1_700_000_000_000;
  const offlineFetch = async () => {
    const err = new Error('connect ECONNREFUSED');
    err.code = 'ECONNREFUSED';
    throw err;
  };

  const bridge = createNapCatBridge({
    webuiConfigPath: cfgPath,
    autoStartScriptPath: scriptPath,
    webuiUrl: 'http://127.0.0.1:65432/webui',
    launchWaitMs: 2500,
    forceRestartWaitMs: 2500,
    fetchImpl: offlineFetch,
    spawnLauncher: (target, args) => {
      spawned.push({ target, args });
    },
    sleepImpl: async (ms) => {
      nowTick += ms;
    },
    nowFn: () => nowTick,
  });

  const zRes = await bridge.launchNapCat({ forceRestart: false });
  assert.equal(zRes.ok, false);
  assert.equal(zRes.zombieDetected, true);
  assert.equal(spawned.length, 1);
  assert.deepEqual(spawned[0].args, []);

  const rRes = await bridge.launchNapCat({ forceRestart: true });
  assert.equal(rRes.ok, false);
  assert.deepEqual(spawned[1].args, ['/restart']);
});

test('napcat-bridge: guardian halts immediately when ticket is expired', async (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-nc-guard-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const cfgPath = path.join(tmpDir, 'webui.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ port: 6099, token: 'tok-guard', autoLoginQQ: '123456789' }), 'utf8');

  const mock = await startMockNapCatWebui(t, {
    token: 'tok-guard',
    handler(route) {
      if (route === 'auth') return { body: { code: 0, data: { Credential: 'Cred_G' } } };
      if (route === '/api/QQLogin/CheckLoginStatus') {
        return {
          body: {
            code: 0,
            data: { isLogin: false, isOffline: true, loginError: '登录态已失效，请扫码登录' },
          },
        };
      }
      return { body: { code: 0, data: [] } };
    },
  });

  const bridge = createNapCatBridge({
    webuiConfigPath: cfgPath,
    webuiUrl: mock.webuiUrl,
  });

  const ql = await bridge.triggerQuickLogin('123456789');
  assert.equal(ql.ok, false);
  assert.equal(ql.ticketExpired, true);
  assert.equal(ql.status.guardian.state, 'halted_ticket_expired');
  assert.equal(mock.calls.quick, 0);
});
