import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRuntime } from '../sidecars/qq_digest/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DIST_HTML_PATH = path.join(__dirname, 'dist', 'app.html');
const DATA_DIR = process.env.AGY_QQ_DIGEST_DATA_DIR
  ? path.resolve(process.env.AGY_QQ_DIGEST_DATA_DIR)
  : path.join(os.homedir(), '.gemini', 'config', 'agy-qq-digest');
const IPC_DIR = path.join(DATA_DIR, 'mcp-ipc');

let fallbackRuntime = null;
let cachedWorkbenchModules = null;

async function loadWorkbenchModules() {
  if (cachedWorkbenchModules) return cachedWorkbenchModules;
  const ipcPath = path.resolve(__dirname, '..', '..', 'agy-workbench-dock', 'lib', 'mcp-ipc.mjs');
  const appServerPath = path.resolve(__dirname, '..', '..', 'agy-workbench-dock', 'lib', 'mcp-app-server.mjs');
  let callSidecarIpc = null;
  let startSidecarMcpAppServer = null;

  try {
    if (fs.existsSync(ipcPath)) {
      const ipcMod = await import('../../agy-workbench-dock/lib/mcp-ipc.mjs');
      if (typeof ipcMod?.callSidecarIpc === 'function') {
        callSidecarIpc = ipcMod.callSidecarIpc;
      }
    }
  } catch {
    callSidecarIpc = null;
  }

  try {
    if (fs.existsSync(appServerPath)) {
      const appMod = await import('../../agy-workbench-dock/lib/mcp-app-server.mjs');
      if (typeof appMod?.startSidecarMcpAppServer === 'function') {
        startSidecarMcpAppServer = appMod.startSidecarMcpAppServer;
      }
    }
  } catch {
    startSidecarMcpAppServer = null;
  }

  cachedWorkbenchModules = {
    available: Boolean(callSidecarIpc && startSidecarMcpAppServer),
    callSidecarIpc,
    startSidecarMcpAppServer,
  };
  return cachedWorkbenchModules;
}

function getFallbackRuntime() {
  if (!fallbackRuntime) {
    fallbackRuntime = createRuntime({ dataDir: DATA_DIR });
  }
  return fallbackRuntime;
}

const LONG_TIMEOUT_ROUTES = new Set([
  '/api/digest/run',
  '/api/onebot/backfill',
  '/api/onebot/groups',
  '/api/onebot/test',
  '/api/onebot/reconnect',
  '/api/llm/test',
  '/api/napcat/qrcode',
  '/api/napcat/quick-login',
  '/api/napcat/launch',
  '/api/napcat/restart',
]);

const LIVE_SIDECAR_ONLY_ROUTES = new Set([
  '/api/onebot/reconnect',
  '/api/onebot/groups',
  '/api/onebot/backfill',
  '/api/napcat/launch',
  '/api/napcat/restart',
  '/api/napcat/qrcode',
  '/api/napcat/quick-login',
]);

export async function dispatchQqDigestRoute(pathname, data = {}, opts = {}) {
  const timeoutMs = LONG_TIMEOUT_ROUTES.has(pathname) ? 60_000 : 10_000;
  const { callSidecarIpc } = await loadWorkbenchModules();
  if (typeof callSidecarIpc === 'function' && opts?.skipIpc !== true) {
    const ipcRes = await callSidecarIpc(IPC_DIR, pathname, data, { timeoutMs });
    if (ipcRes.available) {
      if (ipcRes.ok) return ipcRes.payload;
      return { ok: false, status: 500, error: ipcRes.error || 'QQ Digest Sidecar IPC failed' };
    }
  }
  if (LIVE_SIDECAR_ONLY_ROUTES.has(pathname)) {
    return {
      ok: false,
      error: 'QQ Digest Sidecar 守护进程当前未运行，实时 OneBot / NapCat 操作请先启动 Sidecar 或独立模式 (--standalone)',
    };
  }
  const rt = getFallbackRuntime();
  const fn = rt.api[pathname];
  if (!fn) return { ok: false, status: 404, error: `Unknown route: ${pathname}` };
  return fn(data);
}

export function createQqDigestMcpConfig() {
  return {
    pluginId: 'agy-qq-digest',
    serverName: 'agy-qq-digest',
    version: '2.0.0',
    displayTitle: 'QQ 群干货雷达 · QQ Digest',
    description: 'OneBot v11 / NapCat QQ 群聊实时监控、羊毛干货关键词雷达、历史补录与 AI 自动日报汇总控制台。',
    openToolName: 'open_qq_digest',
    apiToolName: 'app_api',
    distHtmlPath: DIST_HTML_PATH,
    initialRoute: '/api/state',
    initialMethod: 'POST',
    dispatchRoute: dispatchQqDigestRoute,
    formatSummary(snap) {
      const ob = snap?.onebot || {};
      const stats = snap?.stats || {};
      return `已连接 QQ 群干货雷达（OneBot ${ob.wsConnected ? '在线' : '离线'} · 累计消息 ${stats.totalMessages ?? 0} 条 · 24h 干货 ${stats.deals24h ?? 0} 条）。`;
    },
  };
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();

if (isMain) {
  const { startSidecarMcpAppServer } = await loadWorkbenchModules();
  if (typeof startSidecarMcpAppServer !== 'function') {
    console.error(
      '[agy-qq-digest] Optional companion plugin "agy-workbench-dock" is not installed; MCP App server cannot start. Use Antigravity Sidecar Aux Pane or run `node sidecars/qq_digest/server.mjs --standalone` instead.'
    );
    process.exit(1);
  }
  await startSidecarMcpAppServer(createQqDigestMcpConfig(), {
    onShutdown: async () => {
      await fallbackRuntime?.stop?.();
    },
  });
}
