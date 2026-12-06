import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDigestStore } from './store.mjs';
import { createOneBotClient, parseOneBotMessage, scoreDealSignal } from './onebot.mjs';
import { createDigestScheduler, normalizeChatCompletionsUrl } from './summarizer.mjs';
import { createNapCatBridge } from './napcat-bridge.mjs';

async function loadMcpIpcWatcher() {
  try {
    const mod = await import('../../../agy-workbench-dock/lib/mcp-ipc.mjs');
    if (typeof mod?.startMcpIpcWatcher === 'function') {
      return mod.startMcpIpcWatcher;
    }
  } catch {
    // Optional integration when agy-workbench-dock is absent (e.g., standalone mode)
  }
  return () => () => {};
}

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HTML_PATH = path.join(__dirname, 'index.html');
const DEFAULT_DATA_DIR = process.env.AGY_QQ_DIGEST_DATA_DIR
  ? path.resolve(process.env.AGY_QQ_DIGEST_DATA_DIR)
  : path.join(os.homedir(), '.gemini', 'config', 'agy-qq-digest');
const DEFAULT_MAGPIE_GATEWAY_PATH = path.join(os.homedir(), '.config', 'magpie', 'gateway.json');

export const DEFAULT_DEAL_KEYWORDS = [
  '羊毛',
  '神价',
  '免单',
  '领券',
  '优惠券',
  '白嫖',
  '限免',
  '0元',
  '红包',
  '补贴',
  '福利',
  '内测',
  '邀请码',
  '开源',
  '发布',
];

export const DEFAULT_SETTINGS = {
  onebot: {
    wsUrl: 'ws://127.0.0.1:3001',
    httpUrl: 'http://127.0.0.1:3000',
    accessToken: '',
    reverseWsEnabled: false,
    reverseWsPort: 3011,
  },
  llm: {
    baseUrl: 'http://127.0.0.1:3425/v1',
    apiKey: '',
    model: 'gpt-4o-mini',
    reasoningEffort: '',
    focusPrompt: '',
  },
  schedule: {
    enabled: false,
    mode: 'interval',
    intervalMinutes: 180,
    dailyTime: '21:00',
    minMessages: 8,
    lookbackMinutes: 360,
    retentionDays: 14,
  },
  napcat: {
    webuiUrl: '',
    webuiConfigPath: '',
    autoStartScriptPath: '',
    targetUin: '',
    webuiToken: '',
  },
  dealKeywords: [...DEFAULT_DEAL_KEYWORDS],
  groups: [],
};

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function normalizeDailyTime(val, fallback = '21:00') {
  if (typeof val !== 'string') return fallback;
  const m = val.trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return fallback;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return fallback;
  return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
}

function normalizeKeywords(raw, fallback = DEFAULT_DEAL_KEYWORDS) {
  let list = [];
  if (Array.isArray(raw)) {
    list = raw;
  } else if (typeof raw === 'string') {
    list = raw.split(/[,，\r\n;；]+/);
  } else {
    return [...fallback];
  }
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(trimmed.slice(0, 48));
    if (out.length >= 120) break;
  }
  return out;
}

function normalizeGroups(rawGroups, fallback = []) {
  if (!Array.isArray(rawGroups)) return structuredClone(fallback);
  const seen = new Set();
  const out = [];
  for (const item of rawGroups) {
    if (typeof item === 'string' || typeof item === 'number') {
      const gid = String(item).trim();
      if (!gid || seen.has(gid)) continue;
      seen.add(gid);
      out.push({ groupId: gid, name: '', remark: '', enabled: true });
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    const gid = String(item.groupId ?? item.group_id ?? item.id ?? '').trim();
    if (!gid || seen.has(gid)) continue;
    seen.add(gid);
    out.push({
      groupId: gid,
      name: typeof (item.name ?? item.groupName) === 'string' ? String(item.name ?? item.groupName).trim().slice(0, 80) : '',
      remark: typeof item.remark === 'string' ? item.remark.trim().slice(0, 80) : '',
      enabled: item.enabled !== false,
    });
  }
  return out;
}

function isLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function validateUrlProtocol(urlStr, allowedProtocols, label) {
  if (!urlStr) return;
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error(`${label}格式无效：${urlStr}`);
  }
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw new Error(`${label}仅支持 ${allowedProtocols.join(' / ')} 协议`);
  }
}

export function normalizeSettings(raw, prev = DEFAULT_SETTINGS, options = {}) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const base = prev && typeof prev === 'object' ? prev : DEFAULT_SETTINGS;

  const srcOnebot = src.onebot && typeof src.onebot === 'object' ? src.onebot : {};
  const baseOnebot = base.onebot || DEFAULT_SETTINGS.onebot;

  const clearAccessToken = Boolean(options.clearAccessToken || src.clearAccessToken || srcOnebot.clearAccessToken);
  let accessToken = baseOnebot.accessToken || '';
  if (clearAccessToken) {
    accessToken = '';
  } else if (typeof srcOnebot.accessToken === 'string' && srcOnebot.accessToken.trim() !== '') {
    accessToken = srcOnebot.accessToken.trim();
  }

  const wsUrl = srcOnebot.wsUrl !== undefined
    ? String(srcOnebot.wsUrl ?? '').trim()
    : String(baseOnebot.wsUrl ?? DEFAULT_SETTINGS.onebot.wsUrl).trim();
  const httpUrl = srcOnebot.httpUrl !== undefined
    ? String(srcOnebot.httpUrl ?? '').trim()
    : String(baseOnebot.httpUrl ?? DEFAULT_SETTINGS.onebot.httpUrl).trim();

  if (options.strictValidation) {
    validateUrlProtocol(wsUrl, ['ws:', 'wss:'], '正向 WebSocket 地址');
    validateUrlProtocol(httpUrl, ['http:', 'https:'], 'OneBot HTTP 地址');
  }

  const reverseWsEnabled = srcOnebot.reverseWsEnabled !== undefined
    ? Boolean(srcOnebot.reverseWsEnabled)
    : Boolean(baseOnebot.reverseWsEnabled);
  const rawRevPort = srcOnebot.reverseWsPort ?? baseOnebot.reverseWsPort;
  const reverseWsPort = Number(rawRevPort) === 0
    ? 0
    : clampInt(rawRevPort, 1024, 65535, DEFAULT_SETTINGS.onebot.reverseWsPort);

  const srcLlm = src.llm && typeof src.llm === 'object' ? src.llm : {};
  const baseLlm = base.llm || DEFAULT_SETTINGS.llm;

  const clearApiKey = Boolean(options.clearApiKey || src.clearApiKey || srcLlm.clearApiKey);
  let apiKey = baseLlm.apiKey || '';
  if (clearApiKey) {
    apiKey = '';
  } else if (typeof srcLlm.apiKey === 'string' && srcLlm.apiKey.trim() !== '') {
    apiKey = srcLlm.apiKey.trim();
  }

  const baseUrl = srcLlm.baseUrl !== undefined
    ? String(srcLlm.baseUrl ?? '').trim()
    : String(baseLlm.baseUrl ?? DEFAULT_SETTINGS.llm.baseUrl).trim();
  if (options.strictValidation && baseUrl) {
    normalizeChatCompletionsUrl(baseUrl);
  }

  const model = srcLlm.model !== undefined
    ? String(srcLlm.model ?? '').trim().slice(0, 120)
    : String(baseLlm.model ?? DEFAULT_SETTINGS.llm.model).trim();

  const ALLOWED_EFFORTS = new Set(['', 'low', 'medium', 'high', 'xhigh', 'max']);
  const rawEffort = srcLlm.reasoningEffort ?? srcLlm.reasoning_effort;
  const candidateEffort = rawEffort !== undefined
    ? String(rawEffort ?? '').trim().toLowerCase()
    : String(baseLlm.reasoningEffort ?? '').trim().toLowerCase();
  const reasoningEffort = ALLOWED_EFFORTS.has(candidateEffort) ? candidateEffort : '';

  const rawFocusPrompt = srcLlm.focusPrompt ?? srcLlm.customPrompt ?? srcLlm.extraPrompt ?? src.focusPrompt;
  const focusPrompt = rawFocusPrompt !== undefined
    ? String(rawFocusPrompt ?? '').trim().slice(0, 2000)
    : String(baseLlm.focusPrompt ?? '').trim();

  const srcSchedule = src.schedule && typeof src.schedule === 'object' ? src.schedule : {};
  const baseSchedule = base.schedule || DEFAULT_SETTINGS.schedule;

  const scheduleMode = (srcSchedule.mode ?? baseSchedule.mode) === 'daily' ? 'daily' : 'interval';
  const schedule = {
    enabled: srcSchedule.enabled !== undefined ? Boolean(srcSchedule.enabled) : Boolean(baseSchedule.enabled),
    mode: scheduleMode,
    intervalMinutes: clampInt(
      srcSchedule.intervalMinutes ?? baseSchedule.intervalMinutes,
      5,
      1440,
      DEFAULT_SETTINGS.schedule.intervalMinutes
    ),
    dailyTime: normalizeDailyTime(
      srcSchedule.dailyTime ?? baseSchedule.dailyTime,
      DEFAULT_SETTINGS.schedule.dailyTime
    ),
    minMessages: clampInt(
      srcSchedule.minMessages ?? baseSchedule.minMessages,
      1,
      500,
      DEFAULT_SETTINGS.schedule.minMessages
    ),
    lookbackMinutes: clampInt(
      srcSchedule.lookbackMinutes ?? baseSchedule.lookbackMinutes,
      15,
      10080,
      DEFAULT_SETTINGS.schedule.lookbackMinutes
    ),
    retentionDays: clampInt(
      srcSchedule.retentionDays ?? src.retentionDays ?? baseSchedule.retentionDays,
      1,
      365,
      DEFAULT_SETTINGS.schedule.retentionDays
    ),
  };

  const rawKeywords = src.dealKeywords !== undefined
    ? src.dealKeywords
    : (src.keywords !== undefined ? src.keywords : undefined);
  const dealKeywords = rawKeywords !== undefined
    ? normalizeKeywords(rawKeywords, base.dealKeywords || DEFAULT_DEAL_KEYWORDS)
    : normalizeKeywords(base.dealKeywords, DEFAULT_DEAL_KEYWORDS);

  const groups = src.groups !== undefined
    ? normalizeGroups(src.groups, base.groups || [])
    : normalizeGroups(base.groups, []);

  const srcNapcat = src.napcat && typeof src.napcat === 'object' ? src.napcat : {};
  const baseNapcat = base.napcat || DEFAULT_SETTINGS.napcat;

  const clearWebuiToken = Boolean(options.clearWebuiToken || src.clearWebuiToken || srcNapcat.clearWebuiToken);
  let webuiToken = baseNapcat.webuiToken || '';
  if (clearWebuiToken) {
    webuiToken = '';
  } else if (typeof srcNapcat.webuiToken === 'string' && srcNapcat.webuiToken.trim() !== '') {
    webuiToken = srcNapcat.webuiToken.trim();
  }

  const ncWebuiUrl = srcNapcat.webuiUrl !== undefined
    ? String(srcNapcat.webuiUrl ?? '').trim().slice(0, 200)
    : String(baseNapcat.webuiUrl ?? '').trim();
  if (options.strictValidation && ncWebuiUrl) {
    validateUrlProtocol(ncWebuiUrl, ['http:', 'https:'], 'NapCat WebUI 地址');
    if (!isLoopbackHost(new URL(ncWebuiUrl).hostname)) {
      throw new Error('NapCat WebUI 地址仅限本机回环 (127.0.0.1 / localhost)');
    }
  }
  const ncWebuiConfigPath = srcNapcat.webuiConfigPath !== undefined
    ? String(srcNapcat.webuiConfigPath ?? '').trim().slice(0, 400)
    : String(baseNapcat.webuiConfigPath ?? '').trim();
  const ncAutoStartScriptPath = srcNapcat.autoStartScriptPath !== undefined
    ? String(srcNapcat.autoStartScriptPath ?? '').trim().slice(0, 400)
    : String(baseNapcat.autoStartScriptPath ?? '').trim();
  const rawUin = srcNapcat.targetUin !== undefined
    ? String(srcNapcat.targetUin ?? '').trim()
    : String(baseNapcat.targetUin ?? '').trim();
  const ncTargetUin = /^\d{5,15}$/.test(rawUin) ? rawUin : '';

  return {
    onebot: {
      wsUrl,
      httpUrl,
      accessToken,
      reverseWsEnabled,
      reverseWsPort,
    },
    llm: {
      baseUrl,
      apiKey,
      model,
      reasoningEffort,
      focusPrompt,
    },
    schedule,
    napcat: {
      webuiUrl: ncWebuiUrl,
      webuiConfigPath: ncWebuiConfigPath,
      autoStartScriptPath: ncAutoStartScriptPath,
      targetUin: ncTargetUin,
      webuiToken,
    },
    dealKeywords,
    groups,
  };
}

export function sanitizeSettingsForClient(cfg) {
  const hasAccessToken = Boolean(cfg?.onebot?.accessToken);
  const hasApiKey = Boolean(cfg?.llm?.apiKey);
  const hasWebuiToken = Boolean(cfg?.napcat?.webuiToken);
  return {
    secretFlags: {
      hasAccessToken,
      hasApiKey,
      hasWebuiToken,
    },
    settings: {
      onebot: {
        wsUrl: cfg.onebot.wsUrl,
        httpUrl: cfg.onebot.httpUrl,
        accessToken: '',
        hasAccessToken,
        reverseWsEnabled: cfg.onebot.reverseWsEnabled,
        reverseWsPort: cfg.onebot.reverseWsPort,
      },
      llm: {
        baseUrl: cfg.llm.baseUrl,
        apiKey: '',
        hasApiKey,
        model: cfg.llm.model,
        reasoningEffort: cfg.llm.reasoningEffort || '',
        focusPrompt: cfg.llm.focusPrompt,
      },
      schedule: { ...cfg.schedule },
      napcat: {
        webuiUrl: cfg.napcat?.webuiUrl || '',
        webuiConfigPath: cfg.napcat?.webuiConfigPath || '',
        autoStartScriptPath: cfg.napcat?.autoStartScriptPath || '',
        targetUin: cfg.napcat?.targetUin || '',
        webuiToken: '',
        hasWebuiToken,
      },
      dealKeywords: [...cfg.dealKeywords],
      groups: cfg.groups.map((g) => ({ ...g })),
    },
  };
}

function buildEngineSettingsView(cfg) {
  return {
    ...cfg,
    keywords: cfg.dealKeywords,
    retentionDays: cfg.schedule.retentionDays,
    focusPrompt: cfg.llm.focusPrompt,
    onebot: { ...cfg.onebot },
    llm: {
      ...cfg.llm,
      customPrompt: cfg.llm.focusPrompt,
      extraPrompt: cfg.llm.focusPrompt,
    },
    schedule: { ...cfg.schedule },
    groups: cfg.groups.map((g) => ({
      ...g,
      id: g.groupId,
      group_id: g.groupId,
    })),
  };
}

function loadSettingsFromDisk(settingsPath) {
  try {
    if (fs.existsSync(settingsPath)) {
      const raw = fs.readFileSync(settingsPath, 'utf8');
      if (raw.trim()) {
        const parsed = JSON.parse(raw);
        return normalizeSettings(parsed, DEFAULT_SETTINGS, {
          clearAccessToken: !parsed?.onebot?.accessToken,
          clearApiKey: !parsed?.llm?.apiKey,
          clearWebuiToken: !parsed?.napcat?.webuiToken,
        });
      }
    }
  } catch (err) {
    console.error('[agy-qq-digest] Failed to read settings.json, falling back to defaults:', err?.message || err);
  }
  return normalizeSettings(DEFAULT_SETTINGS, DEFAULT_SETTINGS, {
    clearAccessToken: true,
    clearApiKey: true,
    clearWebuiToken: true,
  });
}

function saveSettingsAtomic(settingsPath, cfg) {
  const dir = path.dirname(settingsPath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${settingsPath}.tmp.${process.pid}.${Date.now()}`;
  const content = JSON.stringify(cfg, null, 2) + '\n';
  fs.writeFileSync(tmpPath, content, { encoding: 'utf8', mode: 0o600 });
  try {
    fs.chmodSync(tmpPath, 0o600);
  } catch {}
  fs.renameSync(tmpPath, settingsPath);
  try {
    fs.chmodSync(settingsPath, 0o600);
  } catch {}
}

export function detectMagpieGateway(gatewayPath = DEFAULT_MAGPIE_GATEWAY_PATH) {
  try {
    if (!fs.existsSync(gatewayPath)) {
      return { ok: false, error: '未检测到本机 ~/.config/magpie/gateway.json' };
    }
    const stat = fs.lstatSync(gatewayPath);
    if (!stat.isFile()) {
      return { ok: false, error: 'gateway.json 不是常规文件' };
    }
    const raw = fs.readFileSync(gatewayPath, 'utf8');
    const parsed = JSON.parse(raw);
    const addr = typeof parsed?.addr === 'string' ? parsed.addr.trim() : '';
    if (!addr) {
      return { ok: false, error: 'gateway.json 中缺少有效的 addr 字段' };
    }
    let baseUrl;
    if (/^https?:\/\//i.test(addr)) {
      const trimmed = addr.replace(/\/+$/, '');
      baseUrl = trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`;
    } else if (addr.startsWith(':')) {
      baseUrl = `http://127.0.0.1${addr}/v1`;
    } else if (addr.startsWith('0.0.0.0:')) {
      baseUrl = `http://127.0.0.1:${addr.slice('0.0.0.0:'.length)}/v1`;
    } else {
      baseUrl = `http://${addr}/v1`;
    }
    return { ok: true, baseUrl, addr };
  } catch (err) {
    return { ok: false, error: `读取 Magpie 配置失败：${err?.message || String(err)}` };
  }
}

export function createRuntime({
  dataDir = DEFAULT_DATA_DIR,
  settingsPath,
  dbPath,
  magpieGatewayPath = DEFAULT_MAGPIE_GATEWAY_PATH,
  onebotOptions = {},
  napcatOptions = {},
} = {}) {
  const resolvedDataDir = path.resolve(dataDir);
  const resolvedSettingsPath = settingsPath ? path.resolve(settingsPath) : path.join(resolvedDataDir, 'settings.json');
  const resolvedDbPath = dbPath ? path.resolve(dbPath) : path.join(resolvedDataDir, 'messages.db');

  fs.mkdirSync(resolvedDataDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(resolvedSettingsPath), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.dirname(resolvedDbPath), { recursive: true, mode: 0o700 });

  let currentSettings = loadSettingsFromDisk(resolvedSettingsPath);
  if (!fs.existsSync(resolvedSettingsPath)) {
    try {
      saveSettingsAtomic(resolvedSettingsPath, currentSettings);
    } catch {}
  }

  let selfWriteIgnoreUntil = 0;
  const activeBackfillGroups = new Set();

  const store = createDigestStore(resolvedDbPath);

  function syncConfiguredGroupsToStore(groups) {
    for (const g of groups) {
      const displayName = g.name || g.remark;
      if (displayName) {
        try {
          store.upsertGroup({ groupId: g.groupId, name: displayName });
        } catch {}
      }
    }
  }
  syncConfiguredGroupsToStore(currentSettings.groups);

  function findConfiguredGroup(groupId) {
    const target = String(groupId || '').trim();
    return currentSettings.groups.find((g) => g.groupId === target) || null;
  }

  function isGroupAllowedForIngest(groupId) {
    const target = String(groupId || '').trim();
    if (!target) return false;
    if (activeBackfillGroups.has(target)) return true;
    const cfgGroup = findConfiguredGroup(target);
    return Boolean(cfgGroup && cfgGroup.enabled !== false);
  }

  function handleGroupDiscovered(grp) {
    const groupId = String(grp?.groupId ?? grp?.group_id ?? '').trim();
    if (!groupId) return;
    const name = String(grp?.name ?? grp?.group_name ?? '').trim();
    const memberCount = Number(grp?.memberCount ?? grp?.member_count ?? 0) || 0;
    try {
      store.upsertGroup({ groupId, name, memberCount });
    } catch {}
  }

  function handleGroupMessage(evt) {
    const groupId = String(evt?.groupId ?? evt?.group_id ?? '').trim();
    if (!isGroupAllowedForIngest(groupId)) {
      return { inserted: false, isNoise: false, isDeal: false, dealTags: [], id: null };
    }

    const cfgGroup = findConfiguredGroup(groupId);
    const rawGroupName = String(evt?.groupName ?? evt?.group_name ?? '').trim();
    if (rawGroupName) {
      try {
        store.upsertGroup({ groupId, name: rawGroupName });
      } catch {}
    }
    const groupName = cfgGroup?.remark || cfgGroup?.name || rawGroupName || `群 ${groupId}`;

    let cleanText = '';
    let urls = [];
    let isNoise = false;
    if (typeof evt?.cleanText === 'string') {
      cleanText = evt.cleanText;
      urls = Array.isArray(evt.urls) ? evt.urls : [];
      isNoise = Boolean(evt.isNoise);
    } else {
      const parsed = parseOneBotMessage(evt?.message ?? '', evt?.raw_message ?? evt?.rawText ?? '');
      cleanText = parsed.cleanText;
      urls = parsed.urls || [];
      isNoise = Boolean(parsed.isNoise);
    }

    if (isNoise || !cleanText || !cleanText.trim()) {
      return { inserted: false, isNoise: true, isDeal: false, dealTags: [], id: null };
    }

    const scored = scoreDealSignal(cleanText, urls, currentSettings.dealKeywords);
    const dealTags = [
      ...new Set([
        ...(Array.isArray(evt?.dealTags) ? evt.dealTags : []),
        ...(Array.isArray(scored?.dealTags) ? scored.dealTags : []),
      ]),
    ];
    const isDeal = Boolean(evt?.isDeal || scored?.isDeal || dealTags.length > 0);

    const messageId = evt?.messageId != null
      ? String(evt.messageId)
      : (evt?.message_id != null ? String(evt.message_id) : '');
    const senderId = evt?.senderId != null
      ? String(evt.senderId)
      : (evt?.user_id != null ? String(evt.user_id) : String(evt?.sender?.user_id ?? ''));
    const senderName = String(
      evt?.senderName || evt?.sender?.card || evt?.sender?.nickname || senderId || '群成员'
    ).trim();
    const rawText = typeof evt?.rawText === 'string'
      ? evt.rawText
      : (typeof evt?.raw_message === 'string' ? evt.raw_message : cleanText);

    let timestampMs = Date.now();
    const rawTs = Number(evt?.timestampMs ?? evt?.time ?? 0);
    if (Number.isFinite(rawTs) && rawTs > 0) {
      timestampMs = rawTs < 1e12 ? Math.round(rawTs * 1000) : Math.round(rawTs);
    }

    const insertedRes = store.insertMessage({
      groupId,
      groupName,
      messageId,
      senderId,
      senderName,
      rawText,
      cleanText,
      urls,
      isDeal,
      dealTags,
      timestampMs,
    });

    return {
      inserted: Boolean(insertedRes?.inserted),
      id: insertedRes?.id ?? null,
      isNoise: false,
      isDeal,
      dealTags,
    };
  }

  let lastAutoBackfillAt = 0;
  let autoBackfillRunning = false;
  let autoBackfillTimer = null;

  let napcat = null;

  const onebot = createOneBotClient({
    ...onebotOptions,
    getSettings: () => buildEngineSettingsView(currentSettings),
    onGroupMessage: handleGroupMessage,
    onGroupDiscovered: handleGroupDiscovered,
    onConnected: () => {
      try {
        napcat?.notifyOneBotConnected();
      } catch {}
      if (!started || stopped || autoBackfillRunning || !currentSettings.onebot.httpUrl) {
        return;
      }
      if (Date.now() - lastAutoBackfillAt < 180_000) {
        return;
      }
      autoBackfillRunning = true;
      autoBackfillTimer = setTimeout(async () => {
        autoBackfillTimer = null;
        let anySucceeded = false;
        try {
          if (!started || stopped) return;
          const enabledGroups = currentSettings.groups.filter((g) => g.enabled !== false && g.groupId);
          for (const g of enabledGroups) {
            if (!started || stopped) break;
            activeBackfillGroups.add(g.groupId);
            try {
              const bfRes = await onebot.fetchGroupHistory(g.groupId, 200);
              if (bfRes?.ok) anySucceeded = true;
            } catch {
              // Ignore transient backfill errors
            } finally {
              activeBackfillGroups.delete(g.groupId);
            }
          }
          if (anySucceeded) {
            lastAutoBackfillAt = Date.now();
          }
        } finally {
          autoBackfillRunning = false;
        }
      }, 1500);
      autoBackfillTimer.unref?.();
    },
  });

  function isOneBotOnline() {
    const obStat = onebot.getStatus();
    return Boolean(
      obStat?.wsConnected || (obStat?.reverseWsListening && Number(obStat?.reverseWsClients) > 0)
    );
  }

  napcat = createNapCatBridge({
    ...napcatOptions,
    getNapCatConfig: () => ({ ...currentSettings.napcat }),
    isOneBotConnected: () => isOneBotOnline(),
    onLoginDetected: () => {
      if (started && !stopped && !isOneBotOnline()) {
        onebot.triggerFastReconnect();
      }
    },
  });

  const scheduler = createDigestScheduler({
    getSettings: () => buildEngineSettingsView(currentSettings),
    store,
  });

  function persistSettings(nextCfg) {
    selfWriteIgnoreUntil = Date.now() + 700;
    saveSettingsAtomic(resolvedSettingsPath, nextCfg);
    selfWriteIgnoreUntil = Date.now() + 700;
  }

  function buildWatchedGroups() {
    const dbGroups = store.listGroups();
    const dbMap = new Map(dbGroups.map((g) => [String(g.groupId), g]));
    return currentSettings.groups.map((g) => {
      const db = dbMap.get(g.groupId);
      const resolvedName = g.name || db?.name || '';
      return {
        groupId: g.groupId,
        name: resolvedName,
        remark: g.remark || '',
        displayName: g.remark || resolvedName || `群 ${g.groupId}`,
        enabled: g.enabled !== false,
        memberCount: db?.memberCount ?? 0,
        messageCount: db?.messageCount ?? 0,
        dealCount: db?.dealCount ?? 0,
        lastMessageTs: db?.lastMessageTs ?? null,
      };
    });
  }

  function computeStatsWithLastMessageTs(knownGroups = store.listGroups()) {
    const base = store.getStats();
    let lastMessageTs = null;
    for (const g of knownGroups) {
      const ts = Number(g?.lastMessageTs);
      if (Number.isFinite(ts) && ts > 0 && (lastMessageTs === null || ts > lastMessageTs)) {
        lastMessageTs = ts;
      }
    }
    return {
      ...base,
      lastMessageTs,
    };
  }

  function buildStatePayload(napcatSnapshot = null) {
    const { settings, secretFlags } = sanitizeSettingsForClient(currentSettings);
    const knownGroups = store.listGroups();
    return {
      ok: true,
      settings,
      secretFlags,
      hasAccessToken: secretFlags.hasAccessToken,
      hasApiKey: secretFlags.hasApiKey,
      hasWebuiToken: secretFlags.hasWebuiToken,
      onebot: onebot.getStatus(),
      napcat: napcatSnapshot || napcat.getCachedStatus(),
      scheduler: scheduler.getStatus(),
      stats: computeStatsWithLastMessageTs(knownGroups),
      watchedGroups: buildWatchedGroups(),
      knownGroups,
    };
  }

  let started = false;
  let stopped = false;

  const handlers = {
    '/api/state': async () => {
      let nc = null;
      try {
        nc = await napcat.getStatus();
      } catch {
        nc = napcat.getCachedStatus();
      }
      return buildStatePayload(nc);
    },

    '/api/settings': async (data = {}) => {
      let nextCfg;
      try {
        nextCfg = normalizeSettings(data, currentSettings, { strictValidation: true });
      } catch (err) {
        return { ok: false, error: err?.message || '配置校验失败' };
      }

      const prevOnebotSig = JSON.stringify({
        onebot: currentSettings.onebot,
        enabledGroups: currentSettings.groups.filter((g) => g.enabled).map((g) => g.groupId).sort(),
      });
      const nextOnebotSig = JSON.stringify({
        onebot: nextCfg.onebot,
        enabledGroups: nextCfg.groups.filter((g) => g.enabled).map((g) => g.groupId).sort(),
      });
      const prevScheduleSig = JSON.stringify(currentSettings.schedule);
      const nextScheduleSig = JSON.stringify(nextCfg.schedule);

      currentSettings = nextCfg;
      persistSettings(currentSettings);
      syncConfiguredGroupsToStore(currentSettings.groups);

      if (started && prevOnebotSig !== nextOnebotSig) {
        try {
          await onebot.reconnect();
        } catch (err) {
          console.error('[agy-qq-digest] onebot.reconnect error:', err?.message || err);
        }
      }
      if (started && prevScheduleSig !== nextScheduleSig) {
        try {
          scheduler.reschedule();
        } catch (err) {
          console.error('[agy-qq-digest] scheduler.reschedule error:', err?.message || err);
        }
      }

      return buildStatePayload();
    },

    '/api/detect-magpie': async () => detectMagpieGateway(magpieGatewayPath),

    '/api/onebot/test': async (data = {}) => {
      const incoming = data && typeof data === 'object' ? (data.onebot && typeof data.onebot === 'object' ? data.onebot : data) : {};
      const clearToken = Boolean(data?.clearAccessToken || incoming?.clearAccessToken);
      const overrideCfg = {
        ...currentSettings.onebot,
        ...incoming,
        accessToken: clearToken
          ? ''
          : (typeof incoming.accessToken === 'string' && incoming.accessToken.trim() !== ''
            ? incoming.accessToken.trim()
            : currentSettings.onebot.accessToken),
      };
      try {
        validateUrlProtocol(overrideCfg.wsUrl, ['ws:', 'wss:'], '正向 WebSocket 地址');
        validateUrlProtocol(overrideCfg.httpUrl, ['http:', 'https:'], 'OneBot HTTP 地址');
        const res = await onebot.testConnection(overrideCfg);
        if (res?.ok && started && !isOneBotOnline() && overrideCfg.wsUrl === currentSettings.onebot.wsUrl) {
          onebot.triggerFastReconnect();
        }
        return { ok: Boolean(res?.ok), ...res };
      } catch (err) {
        return { ok: false, error: err?.message || '连接测试失败' };
      }
    },

    '/api/onebot/reconnect': async () => {
      try {
        await onebot.reconnect();
        const nc = await napcat.getStatus().catch(() => napcat.getCachedStatus());
        return {
          ok: true,
          onebot: onebot.getStatus(),
          napcat: nc,
        };
      } catch (err) {
        return {
          ok: false,
          error: err?.message || '重连 OneBot 失败',
          onebot: onebot.getStatus(),
          napcat: napcat.getCachedStatus(),
        };
      }
    },

    '/api/napcat/status': async (data = {}) => {
      try {
        const nc = await napcat.getStatus({ force: Boolean(data?.force) });
        if (nc.state === 'onebot_pending' && started && !stopped && !isOneBotOnline()) {
          onebot.triggerFastReconnect();
        }
        return {
          ok: true,
          napcat: nc,
          onebot: onebot.getStatus(),
          stats: computeStatsWithLastMessageTs(),
        };
      } catch (err) {
        return {
          ok: false,
          error: err?.message || '获取 NapCat 诊断状态失败',
          napcat: napcat.getCachedStatus(),
          onebot: onebot.getStatus(),
          stats: computeStatsWithLastMessageTs(),
        };
      }
    },

    '/api/napcat/quick-login': async (data = {}) => {
      try {
        const uin = typeof data?.uin === 'string' || typeof data?.uin === 'number'
          ? String(data.uin).trim()
          : '';
        const res = await napcat.triggerQuickLogin(uin);
        return {
          ok: Boolean(res?.ok),
          ...res,
          onebot: onebot.getStatus(),
        };
      } catch (err) {
        return {
          ok: false,
          error: err?.message || '触发快捷登录失败',
          onebot: onebot.getStatus(),
        };
      }
    },

    '/api/napcat/qrcode': async (data = {}) => {
      try {
        const res = await napcat.getQrCode({ refresh: Boolean(data?.refresh) });
        return {
          ok: Boolean(res?.ok),
          ...res,
          onebot: onebot.getStatus(),
        };
      } catch (err) {
        return {
          ok: false,
          error: err?.message || '获取登录二维码失败',
          onebot: onebot.getStatus(),
        };
      }
    },

    '/api/napcat/launch': async (data = {}) => {
      try {
        const res = await napcat.launchNapCat({ forceRestart: Boolean(data?.forceRestart) });
        return {
          ok: Boolean(res?.ok),
          ...res,
          onebot: onebot.getStatus(),
        };
      } catch (err) {
        return {
          ok: false,
          error: err?.message || '静默启动 NapCat 失败',
          onebot: onebot.getStatus(),
        };
      }
    },

    '/api/napcat/restart': async () => {
      try {
        const res = await napcat.launchNapCat({ forceRestart: true });
        return {
          ok: Boolean(res?.ok),
          ...res,
          onebot: onebot.getStatus(),
        };
      } catch (err) {
        return {
          ok: false,
          error: err?.message || '重启恢复 NapCat 失败',
          onebot: onebot.getStatus(),
        };
      }
    },

    '/api/onebot/groups': async (data = {}) => {
      try {
        const incoming = data && typeof data === 'object' && Object.keys(data).length > 0
          ? {
              ...currentSettings.onebot,
              ...data,
              accessToken: typeof data.accessToken === 'string' && data.accessToken.trim() !== ''
                ? data.accessToken.trim()
                : currentSettings.onebot.accessToken,
            }
          : undefined;
        const res = await onebot.fetchGroupList(incoming);
        if (!res?.ok) {
          return { ok: false, groups: [], error: res?.error || '同步群列表失败' };
        }
        const groups = Array.isArray(res.groups) ? res.groups : [];
        let namesUpdated = false;
        const nameMap = new Map();
        for (const g of groups) {
          const groupId = String(g?.groupId ?? g?.group_id ?? '').trim();
          if (!groupId) continue;
          const name = String(g?.name ?? g?.group_name ?? '').trim();
          const memberCount = Number(g?.memberCount ?? g?.member_count ?? 0) || 0;
          store.upsertGroup({ groupId, name, memberCount });
          if (name) nameMap.set(groupId, name);
        }
        for (const wg of currentSettings.groups) {
          if (!wg.name && nameMap.has(wg.groupId)) {
            wg.name = nameMap.get(wg.groupId);
            namesUpdated = true;
          }
        }
        if (namesUpdated) {
          persistSettings(currentSettings);
        }
        return {
          ok: true,
          groups: groups.map((g) => ({
            groupId: String(g.groupId ?? g.group_id ?? '').trim(),
            name: String(g.name ?? g.group_name ?? '').trim(),
            memberCount: Number(g.memberCount ?? g.member_count ?? 0) || 0,
          })),
          watchedGroups: buildWatchedGroups(),
          knownGroups: store.listGroups(),
        };
      } catch (err) {
        return { ok: false, groups: [], error: err?.message || '同步群列表异常' };
      }
    },

    '/api/onebot/backfill': async (data = {}) => {
      const groupId = String(data?.groupId ?? '').trim();
      if (!groupId) {
        return { ok: false, error: '请提供要补录的群号 groupId' };
      }
      const count = clampInt(data?.count, 1, 200, 80);
      activeBackfillGroups.add(groupId);
      try {
        const res = await onebot.fetchGroupHistory(groupId, count);
        return {
          ok: Boolean(res?.ok),
          ...res,
          stats: store.getStats(),
          watchedGroups: buildWatchedGroups(),
        };
      } catch (err) {
        return { ok: false, error: err?.message || '历史消息补录失败' };
      } finally {
        activeBackfillGroups.delete(groupId);
      }
    },

    '/api/llm/test': async (data = {}) => {
      const incoming = data && typeof data === 'object' ? (data.llm && typeof data.llm === 'object' ? data.llm : data) : {};
      const clearKey = Boolean(data?.clearApiKey || incoming?.clearApiKey);
      const overrideCfg = {
        ...currentSettings.llm,
        ...incoming,
        apiKey: clearKey
          ? ''
          : (typeof incoming.apiKey === 'string' && incoming.apiKey.trim() !== ''
            ? incoming.apiKey.trim()
            : currentSettings.llm.apiKey),
      };
      try {
        if (!overrideCfg.baseUrl?.trim()) {
          return { ok: false, error: '请先填写模型接口 Base URL' };
        }
        normalizeChatCompletionsUrl(overrideCfg.baseUrl.trim());
        const res = await scheduler.testLlm(overrideCfg);
        return { ok: Boolean(res?.ok), ...res };
      } catch (err) {
        return { ok: false, error: err?.message || '模型测试失败' };
      }
    },

    '/api/digest/run': async (data = {}) => {
      const groupId = data?.groupId ? String(data.groupId).trim() : 'all';
      const hasLookback = data?.lookbackMinutes !== undefined && data?.lookbackMinutes !== null && data?.lookbackMinutes !== '';
      const lookbackMinutes = hasLookback
        ? clampInt(data.lookbackMinutes, 5, 10080, currentSettings.schedule.lookbackMinutes)
        : undefined;
      try {
        const obStat = onebot.getStatus();
        const obOnline = Boolean(
          obStat?.wsConnected || (obStat?.reverseWsListening && Number(obStat?.reverseWsClients) > 0)
        );
        if (currentSettings.onebot.httpUrl && obOnline) {
          const targetGroups = groupId && groupId !== 'all'
            ? [{ groupId }]
            : currentSettings.groups.filter((g) => g.enabled !== false && g.groupId);
          for (const g of targetGroups) {
            activeBackfillGroups.add(g.groupId);
            try {
              await onebot.fetchGroupHistory(g.groupId, 80);
            } catch {
              // Best-effort sync before manual digest
            } finally {
              activeBackfillGroups.delete(g.groupId);
            }
          }
        }
        const res = await scheduler.runDigestNow(
          { groupId, lookbackMinutes },
          { isScheduled: false, onebotConnected: obOnline }
        );
        return {
          ok: res?.ok !== false,
          ...res,
          scheduler: scheduler.getStatus(),
          stats: store.getStats(),
          watchedGroups: buildWatchedGroups(),
        };
      } catch (err) {
        return { ok: false, error: err?.message || '执行汇总失败' };
      }
    },

    '/api/digests/list': async (data = {}) => {
      const groupId = data?.groupId ? String(data.groupId).trim() : 'all';
      const limit = clampInt(data?.limit, 1, 100, 30);
      const offset = clampInt(data?.offset, 0, 100000, 0);
      const res = store.listDigests({ groupId, limit, offset });
      return { ok: true, ...res };
    },

    '/api/digests/delete': async (data = {}) => {
      const id = Number(data?.id);
      if (!Number.isFinite(id) || id <= 0) {
        return { ok: false, error: '无效的日报 ID' };
      }
      const res = store.deleteDigest(id);
      return { ok: true, ...res, stats: store.getStats() };
    },

    '/api/deals/list': async (data = {}) => {
      const groupId = data?.groupId ? String(data.groupId).trim() : 'all';
      const query = typeof data?.query === 'string' ? data.query.trim() : '';
      const limit = clampInt(data?.limit, 1, 200, 60);
      const offset = clampInt(data?.offset, 0, 100000, 0);
      const res = store.listDeals({ groupId, query, limit, offset });
      return { ok: true, ...res };
    },

    '/api/messages/clear': async (data = {}) => {
      const groupId = data?.groupId ? String(data.groupId).trim() : 'all';
      const res = store.clearMessages({ groupId });
      return {
        ok: true,
        ...res,
        stats: store.getStats(),
        watchedGroups: buildWatchedGroups(),
      };
    },
  };

  function mountRoutes(app) {
    app.page('/', () => fs.readFileSync(HTML_PATH, 'utf8'));
    app.page('/index.html', () => fs.readFileSync(HTML_PATH, 'utf8'));
    for (const [route, fn] of Object.entries(handlers)) {
      app.api(route, async (payload) => fn(payload || {}), 'POST');
    }
    return app;
  }

  async function startPanel() {
    if (!process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN?.trim()) {
      console.error('[agy-qq-digest] ANTIGRAVITY_SIDECAR_UI_TOKEN missing; panel disabled');
      return null;
    }
    const { SidecarApp } = await import('sidecar_sdk');
    const app = new SidecarApp();
    mountRoutes(app);
    await app.run();
    return app;
  }

  function isAllowedOriginHeader(originHeader) {
    if (!originHeader) return true;
    try {
      const parsed = new URL(String(originHeader));
      if (!['http:', 'https:'].includes(parsed.protocol)) return false;
      return isLoopbackHost(parsed.hostname);
    } catch {
      return false;
    }
  }

  function isAllowedFetchSite(fetchSiteHeader) {
    if (!fetchSiteHeader) return true;
    return String(fetchSiteHeader).trim().toLowerCase() !== 'cross-site';
  }

  function safeMatchSecret(provided, expected) {
    const a = Buffer.from(String(provided ?? ''), 'utf8');
    const b = Buffer.from(String(expected ?? ''), 'utf8');
    if (a.length !== b.length || a.length === 0) return false;
    return crypto.timingSafeEqual(a, b);
  }

  async function startStandaloneServer({
    host = process.env.HOST || '127.0.0.1',
    port = Number(process.env.PORT || 3948),
  } = {}) {
    const safeHost = isLoopbackHost(host) ? host : '127.0.0.1';
    const safePort = Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 3948;
    const csrfToken = crypto.randomBytes(24).toString('hex');

    const server = http.createServer(async (req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', `http://${safeHost}`);
        const pathname = reqUrl.pathname;

        if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
          const html = fs.readFileSync(HTML_PATH, 'utf8');
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(html);
          return;
        }

        if (req.method === 'GET' && pathname === '/preload.js') {
          if (!isAllowedOriginHeader(req.headers.origin) || !isAllowedFetchSite(req.headers['sec-fetch-site'])) {
            res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Forbidden: cross-origin script load rejected' }));
            return;
          }
          res.writeHead(200, {
            'Content-Type': 'application/javascript; charset=utf-8',
            'Cache-Control': 'no-store',
            'Cross-Origin-Resource-Policy': 'same-origin',
            'X-Content-Type-Options': 'nosniff',
          });
          res.end(
            `window.sidecar = { fetch(route, opts) { const init = opts ? { ...opts } : {}; const headers = new Headers(init.headers || {}); headers.set('X-Sidecar-CSRF', ${JSON.stringify(csrfToken)}); if (init.body && !headers.has('Content-Type')) headers.set('Content-Type', 'application/json'); init.headers = headers; return fetch(route, init); } };\n`
          );
          return;
        }

        const handler = handlers[pathname];
        if (handler) {
          if (req.method !== 'POST') {
            res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
            return;
          }
          if (!isAllowedOriginHeader(req.headers.origin) || !isAllowedFetchSite(req.headers['sec-fetch-site'])) {
            res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Forbidden: non-loopback Origin rejected' }));
            return;
          }
          if (!safeMatchSecret(req.headers['x-sidecar-csrf'], csrfToken)) {
            res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: 'Forbidden: invalid or missing X-Sidecar-CSRF token' }));
            return;
          }
          const chunks = [];
          let totalBytes = 0;
          for await (const chunk of req) {
            totalBytes += chunk.length;
            if (totalBytes > 2 * 1024 * 1024) {
              res.writeHead(413, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: 'Payload too large' }));
              return;
            }
            chunks.push(chunk);
          }
          const rawBody = Buffer.concat(chunks).toString('utf8').trim();
          let body = {};
          if (rawBody) {
            try {
              body = JSON.parse(rawBody);
            } catch {
              res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: 'Invalid JSON body' }));
              return;
            }
          }
          const out = await handler(body || {});
          res.writeHead(200, {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(JSON.stringify(out));
          return;
        }

        res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: `Not Found: ${pathname}` }));
      } catch (err) {
        res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err?.message || 'Internal Server Error' }));
      }
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(safePort, safeHost, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    const actualPort = typeof addr === 'object' && addr ? addr.port : safePort;
    return {
      server,
      host: safeHost,
      port: actualPort,
      csrfToken,
      url: `http://${safeHost}:${actualPort}/`,
      close: () =>
        new Promise((resolve) => {
          try {
            server.closeAllConnections?.();
          } catch {}
          server.close(() => resolve());
        }),
    };
  }

  async function reloadExternalSettingsIfChanged() {
    if (Date.now() < selfWriteIgnoreUntil) return false;
    try {
      if (!fs.existsSync(resolvedSettingsPath)) return false;
      const raw = fs.readFileSync(resolvedSettingsPath, 'utf8');
      if (!raw.trim()) return false;
      const parsed = JSON.parse(raw);
      const next = normalizeSettings(parsed, currentSettings, {
        clearAccessToken: !parsed?.onebot?.accessToken,
        clearApiKey: !parsed?.llm?.apiKey,
        clearWebuiToken: !parsed?.napcat?.webuiToken,
      });
      if (JSON.stringify(next) === JSON.stringify(currentSettings)) return false;
      currentSettings = next;
      syncConfiguredGroupsToStore(currentSettings.groups);
      if (started) {
        await onebot.reconnect();
        scheduler.reschedule();
      }
      return true;
    } catch {
      return false;
    }
  }

  async function start() {
    if (started || stopped) return;
    started = true;
    await onebot.start();
    scheduler.start();
    napcat.start();
  }

  async function stop() {
    if (stopped) return;
    stopped = true;
    started = false;
    if (autoBackfillTimer) {
      clearTimeout(autoBackfillTimer);
      autoBackfillTimer = null;
    }
    autoBackfillRunning = false;
    try {
      napcat.stop();
    } catch {}
    try {
      scheduler.stop();
    } catch {}
    try {
      await onebot.stop();
    } catch {}
    try {
      store.close();
    } catch {}
  }

  return {
    dataDir: resolvedDataDir,
    settingsPath: resolvedSettingsPath,
    dbPath: resolvedDbPath,
    store,
    onebot,
    napcat,
    scheduler,
    api: handlers,
    mountRoutes,
    startPanel,
    startStandaloneServer,
    start,
    stop,
    reloadExternalSettingsIfChanged,
    getSettings: () => structuredClone(currentSettings),
    getState: () => buildStatePayload(),
    updateSettings: (data) => handlers['/api/settings'](data),
    ingestMessage: handleGroupMessage,
  };
}

function startLsWatchdog(lsAddr, onDead) {
  if (!lsAddr) return () => {};
  let failures = 0;
  const timer = setInterval(async () => {
    try {
      const r = await fetch(`http://${lsAddr}/healthz`, { signal: AbortSignal.timeout(2500) });
      if (r.ok) {
        failures = 0;
        return;
      }
    } catch {}
    failures++;
    if (failures >= 3) {
      clearInterval(timer);
      onDead('language server unreachable');
    }
  }, 6000);
  timer.unref?.();
  return () => clearInterval(timer);
}

function startCodeSelfReloadWatcher(onChanged, { pollMs = 1000, settleMs = 1500 } = {}) {
  const watchedFiles = [
    path.join(__dirname, 'store.mjs'),
    path.join(__dirname, 'onebot.mjs'),
    path.join(__dirname, 'qr-svg.mjs'),
    path.join(__dirname, 'napcat-bridge.mjs'),
    path.join(__dirname, 'summarizer.mjs'),
    path.join(__dirname, 'server.mjs'),
  ];
  const snapshot = () => {
    try {
      return JSON.stringify(
        watchedFiles.map((file) => {
          if (!fs.existsSync(file)) return [file, 0, 0];
          const st = fs.statSync(file);
          return [file, st.mtimeMs, st.size];
        })
      );
    } catch {
      return null;
    }
  };
  let baseline = snapshot();
  let pending = null;
  let changedAt = 0;
  const timer = setInterval(() => {
    const cur = snapshot();
    if (cur === null || cur === baseline) {
      pending = null;
      return;
    }
    if (baseline === null) {
      baseline = cur;
      return;
    }
    if (cur !== pending) {
      pending = cur;
      changedAt = Date.now();
      return;
    }
    if (Date.now() - changedAt < settleMs) return;
    clearInterval(timer);
    onChanged();
  }, pollMs);
  timer.unref?.();
  return () => clearInterval(timer);
}

function startSettingsFileWatcher(settingsPath, onExternalChange, { debounceMs = 250 } = {}) {
  let watcher = null;
  let debounceTimer = null;
  const dir = path.dirname(settingsPath);
  const targetName = path.basename(settingsPath).toLowerCase();

  const trigger = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      onExternalChange();
    }, debounceMs);
    debounceTimer.unref?.();
  };

  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    watcher = fs.watch(dir, { persistent: false }, (_eventType, filename) => {
      if (filename && String(filename).toLowerCase() !== targetName) return;
      trigger();
    });
    watcher.unref?.();
  } catch {
    watcher = null;
  }

  return () => {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    try {
      watcher?.close();
    } catch {}
    watcher = null;
  };
}

const isMain = (() => {
  try {
    return (
      Boolean(process.argv[1]) &&
      fs.realpathSync(path.resolve(process.argv[1])) ===
        fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
})();

function parseCliArgs(argv) {
  const opts = { standalone: false, port: undefined, host: undefined, dataDir: undefined };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--standalone') {
      opts.standalone = true;
    } else if (arg === '--port' && argv[i + 1] !== undefined) {
      opts.port = Number(argv[i + 1]);
      i += 1;
    } else if (arg.startsWith('--port=')) {
      opts.port = Number(arg.slice('--port='.length));
    } else if (arg === '--host' && argv[i + 1] !== undefined) {
      opts.host = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--host=')) {
      opts.host = arg.slice('--host='.length);
    } else if (arg === '--data-dir' && argv[i + 1] !== undefined) {
      opts.dataDir = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--data-dir=')) {
      opts.dataDir = arg.slice('--data-dir='.length);
    }
  }
  return opts;
}

const cliArgs = parseCliArgs(process.argv.slice(2));
const hasSidecarEnv = Boolean(
  process.env.ANTIGRAVITY_LS_ADDRESS || process.env.ANTIGRAVITY_SIDECAR_WEB_PORT
);
const isStandaloneArg = cliArgs.standalone || Boolean(process.env.PORT);

if (isMain && (hasSidecarEnv || isStandaloneArg)) {
  const runtime = createRuntime({
    ...(cliArgs.dataDir ? { dataDir: path.resolve(cliArgs.dataDir) } : {}),
  });
  await runtime.start();

  let stopping = false;
  let stopCodeWatcher = () => {};
  let stopSettingsWatcher = () => {};
  let stopWatchdog = () => {};
  let stopMcpIpc = () => {};
  let standaloneHandle = null;

  const shutdown = async (reason) => {
    if (stopping) return;
    stopping = true;
    stopMcpIpc();
    stopCodeWatcher();
    stopSettingsWatcher();
    stopWatchdog();
    console.log('[agy-qq-digest] shutting down:', reason);
    try {
      await standaloneHandle?.close().catch(() => {});
      await runtime.stop();
    } finally {
      process.exit(0);
    }
  };

  if (hasSidecarEnv) {
    const startMcpIpcWatcher = await loadMcpIpcWatcher();
    stopMcpIpc = startMcpIpcWatcher(path.join(runtime.dataDir, 'mcp-ipc'), async (route, data) => {
      const fn = runtime.api[route];
      if (!fn) return { ok: false, status: 404, error: `Unknown route: ${route}` };
      return fn(data || {});
    });
    stopCodeWatcher = startCodeSelfReloadWatcher(() => void shutdown('plugin code updated'));
    stopWatchdog = startLsWatchdog(process.env.ANTIGRAVITY_LS_ADDRESS, (reason) => void shutdown(reason));
  }

  stopSettingsWatcher = startSettingsFileWatcher(runtime.settingsPath, () => {
    void runtime.reloadExternalSettingsIfChanged();
  });

  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.once(sig, () => void shutdown(sig));
  }

  if (process.env.ANTIGRAVITY_SIDECAR_WEB_PORT) {
    await runtime.startPanel();
  } else if (isStandaloneArg) {
    standaloneHandle = await runtime.startStandaloneServer({
      ...(cliArgs.host ? { host: cliArgs.host } : {}),
      ...(cliArgs.port !== undefined && Number.isFinite(cliArgs.port) ? { port: cliArgs.port } : {}),
    });
    console.log(`[agy-qq-digest] standalone dashboard listening on ${standaloneHandle.url}`);
  }
}
