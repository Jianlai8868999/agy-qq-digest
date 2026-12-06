import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { createRuntime, normalizeSettings, sanitizeSettingsForClient } from '../sidecars/qq_digest/server.mjs';
import { createQqDigestMcpConfig, dispatchQqDigestRoute } from '../mcp/mcp-server.mjs';

function makeTempRuntime(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-qq-digest-srv-'));
  const rt = createRuntime({
    dataDir,
    onebotOptions: {
      initialBackoffMs: 60_000,
      maxBackoffMs: 60_000,
    },
    napcatOptions: {
      webuiConfigPath: path.join(dataDir, 'missing-webui.json'),
      autoStartScriptPath: path.join(dataDir, 'missing-autostart.vbs'),
      launchWaitMs: 50,
      forceRestartWaitMs: 50,
      spawnLauncher: () => {
        throw new Error('Test must never spawn external NapCat launcher');
      },
      fetchImpl: async () => {
        const err = new Error('ECONNREFUSED');
        err.code = 'ECONNREFUSED';
        throw err;
      },
    },
  });
  t.after(async () => {
    await rt.stop();
    fs.rmSync(dataDir, { recursive: true, force: true });
  });
  return { dataDir, rt };
}

test('server: sanitizeSettingsForClient redacts all secrets and validates loopback NapCat WebUI URL', () => {
  const normalized = normalizeSettings(
    {
      onebot: { wsUrl: 'ws://127.0.0.1:3001', httpUrl: 'http://127.0.0.1:3000', accessToken: 'ob-secret-123' },
      llm: { baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test-secret-456', model: 'gpt-4o-mini' },
      napcat: { webuiUrl: 'http://127.0.0.1:6099', targetUin: '123456789', webuiToken: 'nc-secret-789' },
      groups: [{ groupId: '123456789', name: 'Test', enabled: true }],
    },
    undefined,
    { strictValidation: true }
  );

  const clientView = sanitizeSettingsForClient(normalized);
  assert.equal(clientView.secretFlags.hasAccessToken, true);
  assert.equal(clientView.secretFlags.hasApiKey, true);
  assert.equal(clientView.secretFlags.hasWebuiToken, true);
  assert.equal(clientView.settings.onebot.accessToken, '');
  assert.equal(clientView.settings.llm.apiKey, '');
  assert.equal(clientView.settings.napcat.webuiToken, '');
  assert.equal(clientView.settings.napcat.targetUin, '123456789');

  const serialized = JSON.stringify(clientView);
  assert.equal(serialized.includes('ob-secret-123'), false);
  assert.equal(serialized.includes('sk-test-secret-456'), false);
  assert.equal(serialized.includes('nc-secret-789'), false);

  assert.throws(
    () =>
      normalizeSettings(
        { napcat: { webuiUrl: 'http://192.168.1.50:6099' } },
        undefined,
        { strictValidation: true }
      ),
    /仅限本机回环/
  );
});

test('server: standalone server enforces CSRF + Origin validation and serves redacted /api/state', async (t) => {
  const { rt } = makeTempRuntime(t);
  await rt.updateSettings({
    onebot: { accessToken: 'secret-onebot-tok' },
    llm: { apiKey: 'secret-llm-key' },
    napcat: { webuiToken: 'secret-webui-tok', targetUin: '123456789' },
  });

  const handle = await rt.startStandaloneServer({ host: '127.0.0.1', port: 0 });
  t.after(() => handle.close());

  const htmlRes = await fetch(handle.url);
  assert.equal(htmlRes.status, 200);
  const htmlText = await htmlRes.text();
  assert.ok(htmlText.includes('Optical Sanctuary'));

  const preloadRes = await fetch(`${handle.url}preload.js`);
  assert.equal(preloadRes.status, 200);
  assert.equal(preloadRes.headers.get('cross-origin-resource-policy'), 'same-origin');
  const preloadJs = await preloadRes.text();
  assert.ok(preloadJs.includes('X-Sidecar-CSRF'));

  // Cross-site XSSI attempt on /preload.js -> 403
  const xssiPreload = await fetch(`${handle.url}preload.js`, {
    headers: { 'Sec-Fetch-Site': 'cross-site' },
  });
  assert.equal(xssiPreload.status, 403);

  // Missing CSRF token -> 403
  const missingCsrf = await fetch(`${handle.url}api/state`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(missingCsrf.status, 403);

  // Non-loopback Origin -> 403 even with valid CSRF token
  const badOrigin = await fetch(`${handle.url}api/state`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: 'https://evil.example.com',
      'X-Sidecar-CSRF': handle.csrfToken,
    },
    body: '{}',
  });
  assert.equal(badOrigin.status, 403);

  // GET on POST-only API route -> 405
  const wrongMethod = await fetch(`${handle.url}api/state`, { method: 'GET' });
  assert.equal(wrongMethod.status, 405);

  // Valid POST with CSRF token and loopback Origin -> 200 and zero secret leakage
  const okRes = await fetch(`${handle.url}api/state`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Origin: `http://127.0.0.1:${handle.port}`,
      'X-Sidecar-CSRF': handle.csrfToken,
    },
    body: '{}',
  });
  assert.equal(okRes.status, 200);
  const rawJson = await okRes.text();
  const payload = JSON.parse(rawJson);
  assert.equal(payload.ok, true);
  assert.equal(payload.hasAccessToken, true);
  assert.equal(payload.hasApiKey, true);
  assert.equal(payload.hasWebuiToken, true);
  assert.equal(rawJson.includes('secret-onebot-tok'), false);
  assert.equal(rawJson.includes('secret-llm-key'), false);
  assert.equal(rawJson.includes('secret-webui-tok'), false);

  // NapCat restart route returns clean JSON even when script is missing
  const ncRestart = await fetch(`${handle.url}api/napcat/restart`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Sidecar-CSRF': handle.csrfToken,
    },
    body: '{}',
  });
  assert.equal(ncRestart.status, 200);
  const ncRestartJson = await ncRestart.json();
  assert.equal(ncRestartJson.ok, false);
  assert.match(ncRestartJson.error, /启动脚本/);
});

test('server: index.html DOM IDs and inline script compile cleanly with zero native popups', () => {
  const htmlPath = path.resolve(import.meta.dirname, '..', 'sidecars', 'qq_digest', 'index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const scriptMatches = [...html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)];
  assert.equal(scriptMatches.length, 1);

  const script = scriptMatches[0][1];
  new vm.Script(script, { filename: 'index.html' });

  // Verify every static $('id') lookup in inline JS matches a declared element id in HTML
  const declaredIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const referencedIds = [...new Set([...script.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]))];
  assert.ok(referencedIds.length >= 60);
  for (const id of referencedIds) {
    assert.ok(declaredIds.has(id), `Missing DOM element id="${id}" referenced in inline script`);
  }

  // Ensure no blocking browser dialogs exist
  assert.equal(/\b(?:window\.)?(?:alert|confirm|prompt)\s*\(/.test(script), false);
});

test('mcp-server: gracefully imports and routes even without agy-workbench-dock installed', async () => {
  const cfg = createQqDigestMcpConfig();
  assert.equal(cfg.pluginId, 'agy-qq-digest');
  const liveOnly = await dispatchQqDigestRoute('/api/napcat/launch', {}, { skipIpc: true });
  assert.equal(liveOnly.ok, false);
  assert.match(liveOnly.error, /Sidecar|standalone/);
});
