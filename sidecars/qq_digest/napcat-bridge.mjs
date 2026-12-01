import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { renderQrSvgDataUrl } from './qr-svg.mjs';

const DEFAULT_CREDENTIAL_TTL_MS = 45 * 60 * 1000;
const DEFAULT_STATUS_CACHE_TTL_MS = 4000;
const DEFAULT_QUICKLOGIN_CACHE_TTL_MS = 30_000;
const DEFAULT_GUARDIAN_BACKOFFS_MS = [30_000, 60_000, 120_000];
const DEFAULT_GUARDIAN_POLL_MS = 15_000;
const DEFAULT_HTTP_TIMEOUT_MS = 4500;
const DEFAULT_LONG_HTTP_TIMEOUT_MS = 12_000;
const DEFAULT_AUTH_COOLDOWN_MS = 15_000;
const DEFAULT_RATELIMIT_COOLDOWN_MS = 65_000;
const DEFAULT_LAUNCH_WAIT_MS = 12_000;
const DEFAULT_FORCE_RESTART_WAIT_MS = 15_000;
const DEFAULT_QRCODE_MAX_AGE_MS = 3 * 60 * 1000;
const MAX_QRCODE_PNG_BYTES = 512 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const TICKET_EXPIRED_RE =
  /登录态已失效|重新登录|登录已过期|登录过期|已失效|ticket.*expir|token.*expir|not.*quick/i;
const UNAUTHORIZED_RE =
  /unauthorized|invalid.*credential|credential.*expir|token.*invalid|auth.*fail|incorrect.*token|token.*mismatch|未授权|鉴权失败|登录验证|密钥.*错误|密码.*错误|校验失败/i;
const RATE_LIMIT_RE = /rate\s*limit|too\s*many|频繁|限流|locked/i;

function isLoopbackHost(hostname) {
  const h = String(hostname || '').trim().toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

function normalizeWebuiUrl(rawUrl, fallbackPort = 6099) {
  const text = String(rawUrl || '').trim();
  if (!text) {
    return `http://127.0.0.1:${fallbackPort}/webui`;
  }
  try {
    const parsed = new URL(text);
    if (!['http:', 'https:'].includes(parsed.protocol) || !isLoopbackHost(parsed.hostname)) {
      return `http://127.0.0.1:${fallbackPort}/webui`;
    }
    const base = `${parsed.protocol}//${parsed.host}`;
    return parsed.pathname && parsed.pathname !== '/' ? `${base}${parsed.pathname}` : `${base}/webui`;
  } catch {
    return `http://127.0.0.1:${fallbackPort}/webui`;
  }
}

function extractBaseApiUrl(webuiUrl) {
  try {
    const parsed = new URL(webuiUrl);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return 'http://127.0.0.1:6099';
  }
}

function isOfflineNetworkError(err) {
  const code = String(err?.code || err?.cause?.code || '').toUpperCase();
  return (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'EHOSTUNREACH' ||
    code === 'ENETUNREACH' ||
    code === 'ECONNRESET' ||
    code === 'EPIPE'
  );
}

function isTimeoutError(err) {
  const name = String(err?.name || '');
  const code = String(err?.code || err?.cause?.code || '').toUpperCase();
  return name === 'TimeoutError' || name === 'AbortError' || code === 'UND_ERR_CONNECT_TIMEOUT';
}

/**
 * Removes Electron / Node bootstrap variables inherited from the IDE host
 * so spawned NapCat/QQ launchers never enter Node-only mode.
 */
export function buildSanitizedChildEnv(baseEnv = process.env) {
  const clean = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (v === undefined) continue;
    if (/^ELECTRON_/i.test(k)) continue;
    if (/^VSCODE_/i.test(k)) continue;
    if (/^NODE_(OPTIONS|PATH|EXTRA_CA_CERTS|INSPECT|DEBUG)$/i.test(k)) continue;
    if (/^CHROME_CRASHPAD_PIPE_NAME$/i.test(k)) continue;
    clean[k] = v;
  }
  return clean;
}

export function defaultSpawnLauncher(scriptPath, args = []) {
  const target = String(scriptPath || '').trim();
  const extraArgs = Array.isArray(args) ? args.map((a) => String(a)) : [];
  const ext = path.extname(target).toLowerCase();
  const cleanEnv = buildSanitizedChildEnv(process.env);

  let cmd = target;
  let spawnArgs = extraArgs;
  if (ext === '.vbs') {
    cmd = 'wscript.exe';
    spawnArgs = [target, ...extraArgs];
  } else if (ext === '.bat' || ext === '.cmd') {
    cmd = process.env.COMSPEC || 'cmd.exe';
    spawnArgs = ['/c', target, ...extraArgs];
  } else if (ext === '.ps1') {
    cmd = 'powershell.exe';
    spawnArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', target, ...extraArgs];
  } else if (ext === '.sh' && process.platform !== 'win32') {
    cmd = 'sh';
    spawnArgs = [target, ...extraArgs];
  }

  const child = spawn(cmd, spawnArgs, {
    cwd: path.dirname(target),
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: cleanEnv,
  });
  child.unref();
  return child;
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getWebuiConfigCandidates(explicitPath) {
  const candidates = [];
  const push = (p) => {
    const clean = String(p || '').trim();
    if (clean && !candidates.includes(clean)) candidates.push(clean);
  };
  push(explicitPath);
  push(process.env.NAPCAT_WEBUI_CONFIG_PATH || process.env.NAPCAT_WEBUI_CONFIG);
  if (process.env.NAPCAT_HOME) {
    push(path.join(process.env.NAPCAT_HOME, 'NapCat.Shell', 'config', 'webui.json'));
    push(path.join(process.env.NAPCAT_HOME, 'config', 'webui.json'));
  }
  const homeDir = os.homedir();
  if (homeDir) {
    push(path.join(homeDir, 'NapCat', 'NapCat.Shell', 'config', 'webui.json'));
    push(path.join(homeDir, '.config', 'NapCat', 'config', 'webui.json'));
  }
  if (process.platform === 'win32') {
    for (const drive of ['C:', 'D:', 'E:', 'F:']) {
      push(path.join(drive + '\\', 'NapCat', 'NapCat.Shell', 'config', 'webui.json'));
    }
  }
  return candidates;
}

function getAutoStartCandidates(explicitPath, resolvedWebuiConfigPath) {
  const candidates = [];
  const push = (p) => {
    const clean = String(p || '').trim();
    if (clean && !candidates.includes(clean)) candidates.push(clean);
  };
  push(explicitPath);
  push(process.env.NAPCAT_AUTOSTART_SCRIPT_PATH || process.env.NAPCAT_AUTOSTART_SCRIPT);
  if (process.env.NAPCAT_HOME) {
    for (const name of ['NapCat-AutoStart.vbs', 'launcher.bat', 'napcat.bat', 'start.sh']) {
      push(path.join(process.env.NAPCAT_HOME, name));
    }
  }
  if (resolvedWebuiConfigPath) {
    const shellDir = path.dirname(path.dirname(resolvedWebuiConfigPath));
    const rootDir = path.dirname(shellDir);
    for (const dir of [rootDir, shellDir]) {
      for (const name of ['NapCat-AutoStart.vbs', 'launcher.bat', 'napcat.bat', 'start.sh']) {
        push(path.join(dir, name));
      }
    }
  }
  if (process.platform === 'win32') {
    for (const drive of ['C:', 'D:', 'E:', 'F:']) {
      push(path.join(drive + '\\', 'NapCat', 'NapCat-AutoStart.vbs'));
    }
  }
  return candidates;
}

function inferNapcatDirectories(resolvedWebuiConfigPath, resolvedAutoStartPath) {
  let shellDir = '';
  if (resolvedWebuiConfigPath) {
    const cfgDir = path.dirname(resolvedWebuiConfigPath);
    shellDir = path.basename(cfgDir).toLowerCase() === 'config' ? path.dirname(cfgDir) : cfgDir;
  } else if (resolvedAutoStartPath) {
    const autoDir = path.dirname(resolvedAutoStartPath);
    const maybeShell = path.join(autoDir, 'NapCat.Shell');
    shellDir = fs.existsSync(maybeShell) ? maybeShell : autoDir;
  }
  return {
    shellDir,
    rootDir: shellDir ? path.dirname(shellDir) : (resolvedAutoStartPath ? path.dirname(resolvedAutoStartPath) : ''),
  };
}

function parseAutoStartSkipWarning(scriptPath, nowMs) {
  if (!scriptPath) return '';
  const dir = path.dirname(scriptPath);
  const candidates = [
    path.join(dir, 'napcat-autostart.log'),
    path.join(dir, 'NapCat.Shell', 'logs', 'autostart.log'),
  ];
  for (const logPath of candidates) {
    try {
      const stat = fs.statSync(logPath);
      if (nowMs - stat.mtimeMs > 60_000 || stat.size > 1024 * 1024) continue;
      const text = fs.readFileSync(logPath, 'utf8');
      const lines = text.split(/\r?\n/).filter(Boolean).slice(-12);
      for (let i = lines.length - 1; i >= 0; i--) {
        if (/Skip launch/i.test(lines[i])) return lines[i].trim();
      }
    } catch {
      continue;
    }
  }
  return '';
}

export function createNapCatBridge({
  webuiConfigPath = '',
  qrcodePngPath = '',
  autoStartScriptPath = '',
  webuiUrl = '',
  defaultUin = '',
  getNapCatConfig = null,
  credentialTtlMs = DEFAULT_CREDENTIAL_TTL_MS,
  statusCacheTtlMs = DEFAULT_STATUS_CACHE_TTL_MS,
  quickLoginCacheTtlMs = DEFAULT_QUICKLOGIN_CACHE_TTL_MS,
  guardianBackoffsMs = DEFAULT_GUARDIAN_BACKOFFS_MS,
  guardianPollIntervalMs = DEFAULT_GUARDIAN_POLL_MS,
  httpTimeoutMs = DEFAULT_HTTP_TIMEOUT_MS,
  longHttpTimeoutMs = DEFAULT_LONG_HTTP_TIMEOUT_MS,
  launchWaitMs = DEFAULT_LAUNCH_WAIT_MS,
  forceRestartWaitMs = DEFAULT_FORCE_RESTART_WAIT_MS,
  qrcodeMaxAgeMs = DEFAULT_QRCODE_MAX_AGE_MS,
  isOneBotConnected = () => false,
  onLoginDetected = null,
  fetchImpl = globalThis.fetch,
  spawnLauncher = defaultSpawnLauncher,
  sleepImpl = defaultSleep,
  nowFn = () => Date.now(),
} = {}) {
  let cachedCredential = '';
  let credentialExpiresAt = 0;
  let lastAuthTokenHash = '';
  let authCooldownUntil = 0;
  let lastAuthError = '';
  let inFlightStatusPromise = null;
  let inFlightAuthPromise = null;
  let guardianTimer = null;
  let guardianTicking = false;
  let guardianHaltedReason = '';
  let guardianAttempts = 0;
  let guardianLastAttemptAt = 0;
  let guardianNextAllowedAt = 0;
  let lastQuickLoginAt = 0;
  let cachedQuickLoginUins = [];

  function resolveSettingsOverlay() {
    if (typeof getNapCatConfig !== 'function') return {};
    try {
      const cfg = getNapCatConfig();
      return cfg && typeof cfg === 'object' ? cfg : {};
    } catch {
      return {};
    }
  }

  function resolveWebuiConfigPath(overlay) {
    const explicit = String(overlay.webuiConfigPath || webuiConfigPath || '').trim();
    if (explicit) {
      return explicit;
    }
    const candidates = getWebuiConfigCandidates('');
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        // Ignore stat error and continue probing candidates
      }
    }
    return String(candidates[0] || '').trim();
  }

  function resolveAutoStartPath(overlay, resolvedConfigPath) {
    const explicit = String(overlay.autoStartScriptPath || autoStartScriptPath || '').trim();
    if (explicit) {
      return explicit;
    }
    const candidates = getAutoStartCandidates('', resolvedConfigPath);
    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        // Ignore stat error and continue probing candidates
      }
    }
    return '';
  }

  function readWebuiConfigSafe() {
    const overlay = resolveSettingsOverlay();
    const resolvedConfigPath = resolveWebuiConfigPath(overlay);
    const resolvedAutoStart = resolveAutoStartPath(overlay, resolvedConfigPath);
    const dirs = inferNapcatDirectories(resolvedConfigPath, resolvedAutoStart);

    const configuredUrl = String(overlay.webuiUrl || webuiUrl || process.env.NAPCAT_WEBUI_URL || '').trim();
    const configuredUin = String(overlay.targetUin || defaultUin || process.env.NAPCAT_TARGET_UIN || '').trim();
    const configuredToken = String(overlay.webuiToken || process.env.NAPCAT_WEBUI_TOKEN || '').trim();

    let filePort = 6099;
    let fileToken = '';
    let autoLoginQQ = configuredUin;
    let configAvailable = false;
    let configError = '';

    if (resolvedConfigPath) {
      try {
        if (fs.existsSync(resolvedConfigPath)) {
          const raw = fs.readFileSync(resolvedConfigPath, 'utf8');
          const parsed = JSON.parse(raw);
          configAvailable = true;
          const p = Number(parsed?.port);
          if (Number.isInteger(p) && p >= 1 && p <= 65535) {
            filePort = p;
          }
          if (typeof parsed?.token === 'string' && parsed.token.trim()) {
            fileToken = parsed.token.trim();
          }
          if (!autoLoginQQ && parsed?.autoLoginQQ) {
            autoLoginQQ = String(parsed.autoLoginQQ).trim();
          }
        }
      } catch (err) {
        configError = err?.message || '读取 NapCat webui.json 失败';
      }
    }

    const effectiveWebuiUrl = normalizeWebuiUrl(configuredUrl, filePort);
    const effectiveToken = configuredToken || fileToken;

    if (!effectiveToken && !configAvailable && !configError) {
      configError = resolvedConfigPath
        ? `未找到 NapCat webui.json (${path.basename(resolvedConfigPath)})，且未配置 WebUI Token`
        : '未配置 NapCat WebUI 地址或 Token';
    }

    const resolvedQrPng =
      String(qrcodePngPath || process.env.NAPCAT_QRCODE_PNG_PATH || '').trim() ||
      (dirs.shellDir ? path.join(dirs.shellDir, 'cache', 'qrcode.png') : '');

    return {
      ok: Boolean(effectiveToken || effectiveWebuiUrl),
      configAvailable,
      error: configError,
      port: filePort,
      token: effectiveToken,
      autoLoginQQ,
      webuiUrl: effectiveWebuiUrl,
      baseApiUrl: extractBaseApiUrl(effectiveWebuiUrl),
      webuiConfigPath: resolvedConfigPath,
      autoStartScriptPath: resolvedAutoStart,
      qrcodePngPath: resolvedQrPng,
      shellDir: dirs.shellDir,
      rootDir: dirs.rootDir,
    };
  }

  let statusSnapshot = {
    checkedAt: 0,
    webuiReachable: false,
    webuiUrl: 'http://127.0.0.1:6099/webui',
    targetUin: '',
    isLogin: false,
    isOffline: true,
    qrLoginAccepted: false,
    loginPhase: 'unknown',
    state: 'unknown',
    loginError: '',
    error: '',
    quickLoginAvailable: false,
    quickLoginUins: [],
    qrcodeUrl: '',
    qrcodeUpdatedAt: 0,
    guardian: {
      state: 'idle',
      attempts: 0,
      maxAttempts: guardianBackoffsMs.length,
      lastAttemptAt: 0,
      nextRetryAt: 0,
      haltedReason: '',
    },
  };

  function getGuardianPublicState() {
    let state = 'idle';
    if (guardianHaltedReason === 'ticket_expired') {
      state = 'halted_ticket_expired';
    } else if (guardianHaltedReason === 'max_retries') {
      state = 'halted_max_retries';
    } else if (guardianHaltedReason === 'paused_scanning') {
      state = 'paused_scanning';
    } else if (!isOneBotConnected()) {
      state = guardianAttempts > 0 ? 'retrying' : 'watching';
    }
    return {
      state,
      attempts: guardianAttempts,
      maxAttempts: guardianBackoffsMs.length,
      lastAttemptAt: guardianLastAttemptAt,
      nextRetryAt: guardianNextAllowedAt,
      haltedReason: guardianHaltedReason,
    };
  }

  function invalidateCredential() {
    cachedCredential = '';
    credentialExpiresAt = 0;
  }

  function buildCredentialPayload(token) {
    const hashHex = crypto
      .createHash('sha256')
      .update(`${token}.napcat`, 'utf8')
      .digest('hex');
    return { hashHex };
  }

  async function authenticate(cfg, forceRefresh = false) {
    const now = nowFn();
    const token = String(cfg?.token || '');
    const tokenDigest = token
      ? crypto.createHash('sha256').update(token, 'utf8').digest('hex').slice(0, 12)
      : '';

    if (tokenDigest && tokenDigest !== lastAuthTokenHash) {
      lastAuthTokenHash = tokenDigest;
      invalidateCredential();
      // Reset non-rate-limit cooldown when user changed token
      if (!RATE_LIMIT_RE.test(lastAuthError)) {
        authCooldownUntil = 0;
        lastAuthError = '';
      }
    }

    if (!forceRefresh && cachedCredential && now < credentialExpiresAt - 10_000) {
      return { ok: true, credential: cachedCredential, reachable: true };
    }
    if (now < authCooldownUntil) {
      return {
        ok: false,
        reachable: true,
        rateLimited: RATE_LIMIT_RE.test(lastAuthError),
        authError: true,
        error: lastAuthError || 'NapCat WebUI 登录冷却保护中，请稍后再试',
      };
    }
    if (!token) {
      return {
        ok: false,
        reachable: false,
        authError: true,
        error: cfg.error || '未找到 NapCat WebUI Token，请在「连接与模型」设置中填写或检查 webui.json 路径',
      };
    }
    if (inFlightAuthPromise) {
      return inFlightAuthPromise;
    }

    inFlightAuthPromise = (async () => {
      try {
        const { hashHex } = buildCredentialPayload(token);
        const res = await fetchImpl(`${cfg.baseApiUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ hash: hashHex }),
          signal: AbortSignal.timeout(httpTimeoutMs),
        });
        const text = await res.text();
        let json = null;
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
        const msg = String(json?.message || '');
        if (!res.ok || Number(json?.code) !== 0 || !json?.data?.Credential) {
          const isRateLimited = res.status === 429 || RATE_LIMIT_RE.test(msg);
          const cooldownMs = isRateLimited ? DEFAULT_RATELIMIT_COOLDOWN_MS : DEFAULT_AUTH_COOLDOWN_MS;
          const cleanErr = isRateLimited
            ? 'NapCat WebUI 触发登录限流（已启用 65s 冷却保护）'
            : msg || `NapCat WebUI 鉴权失败 (HTTP ${res.status})`;
          authCooldownUntil = nowFn() + cooldownMs;
          lastAuthError = cleanErr;
          invalidateCredential();
          return {
            ok: false,
            reachable: true,
            rateLimited: isRateLimited,
            authError: true,
            error: cleanErr,
          };
        }
        cachedCredential = String(json.data.Credential);
        credentialExpiresAt = nowFn() + credentialTtlMs;
        lastAuthError = '';
        authCooldownUntil = 0;
        return { ok: true, credential: cachedCredential, reachable: true };
      } catch (err) {
        const isTimeout = isTimeoutError(err);
        const offline = isOfflineNetworkError(err) || !isTimeout;
        if (!offline) {
          authCooldownUntil = nowFn() + DEFAULT_AUTH_COOLDOWN_MS;
          lastAuthError = 'NapCat WebUI 鉴权响应超时';
        }
        return {
          ok: false,
          reachable: !offline,
          timedOut: isTimeout,
          authError: !offline,
          error: isTimeout
            ? 'NapCat WebUI 登录请求超时'
            : 'NapCat WebUI 未运行或端口未监听',
        };
      } finally {
        inFlightAuthPromise = null;
      }
    })();

    return inFlightAuthPromise;
  }

  async function callNapCatApi(endpoint, body = undefined, { allowReauth = true, timeoutMs = httpTimeoutMs } = {}) {
    const cfg = readWebuiConfigSafe();
    const auth = await authenticate(cfg, false);
    if (!auth.ok) {
      return {
        ok: false,
        reachable: Boolean(auth.reachable),
        timedOut: Boolean(auth.timedOut),
        authError: Boolean(auth.authError),
        rateLimited: Boolean(auth.rateLimited),
        error: auth.error,
        cfg,
      };
    }

    const doRequest = async (credential) => {
      const headers = { Authorization: `Bearer ${credential}` };
      const init = {
        method: 'POST',
        headers,
        signal: AbortSignal.timeout(timeoutMs),
      };
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(body);
      }
      const res = await fetchImpl(`${cfg.baseApiUrl}${endpoint}`, init);
      const rawText = await res.text();
      let json = null;
      try {
        json = JSON.parse(rawText);
      } catch {
        json = null;
      }
      return { res, json, rawText };
    };

    try {
      let { res, json } = await doRequest(auth.credential);
      const msg = String(json?.message || '');
      const httpUnauthorized = res.status === 401 || res.status === 403;
      if (allowReauth && (httpUnauthorized || UNAUTHORIZED_RE.test(msg))) {
        invalidateCredential();
        const reauth = await authenticate(cfg, true);
        if (!reauth.ok) {
          return {
            ok: false,
            reachable: Boolean(reauth.reachable),
            authError: Boolean(reauth.authError),
            rateLimited: Boolean(reauth.rateLimited),
            error: reauth.error,
            cfg,
          };
        }
        ({ res, json } = await doRequest(reauth.credential));
      }

      const finalMsg = String(json?.message || '');
      if (!res.ok || Number(json?.code) !== 0) {
        const isUnauthorized =
          res.status === 401 || res.status === 403 || UNAUTHORIZED_RE.test(finalMsg);
        return {
          ok: false,
          reachable: true,
          authError: isUnauthorized,
          error: finalMsg || `NapCat API 返回错误 (HTTP ${res.status})`,
          data: json?.data ?? null,
          cfg,
        };
      }

      return {
        ok: true,
        reachable: true,
        data: json.data ?? null,
        message: finalMsg,
        cfg,
      };
    } catch (err) {
      const isTimeout = isTimeoutError(err);
      const offline = isOfflineNetworkError(err) || (!isTimeout && timeoutMs <= httpTimeoutMs);
      return {
        ok: false,
        reachable: !offline,
        timedOut: isTimeout,
        error: isTimeout
          ? `NapCat 接口响应超时 (${Math.round(timeoutMs / 1000)}s)`
          : err?.message || '连接 NapCat WebUI 失败',
        cfg,
      };
    }
  }

  async function probeWebuiReachableQuick(cfg) {
    try {
      const res = await fetchImpl(`${cfg.baseApiUrl}/webui/`, {
        method: 'GET',
        signal: AbortSignal.timeout(1500),
      });
      return res.status > 0;
    } catch (err) {
      return isTimeoutError(err);
    }
  }

  function extractQuickLoginUins(rawData) {
    const out = [];
    const pushUin = (val) => {
      if (!val) return;
      if (typeof val === 'string' || typeof val === 'number') {
        const s = String(val).trim();
        if (/^\d{5,15}$/.test(s) && !out.includes(s)) out.push(s);
        return;
      }
      if (typeof val === 'object') {
        const cand = val.uin ?? val.Uin ?? val.qq ?? val.account;
        if (cand) pushUin(cand);
      }
    };

    if (Array.isArray(rawData)) {
      for (const item of rawData) pushUin(item);
    } else if (rawData && typeof rawData === 'object') {
      for (const key of ['uinList', 'list', 'accounts', 'quickLoginList']) {
        if (Array.isArray(rawData[key])) {
          for (const item of rawData[key]) pushUin(item);
        }
      }
      if (out.length === 0) {
        for (const v of Object.values(rawData)) {
          if (Array.isArray(v)) {
            for (const item of v) pushUin(item);
          }
        }
      }
    }
    return out;
  }

  function readLocalQrcodePng(pngPath, maxAgeMs = qrcodeMaxAgeMs) {
    if (!pngPath) {
      return { available: false, expired: false, dataUrl: '', updatedAt: 0 };
    }
    try {
      const stat = fs.statSync(pngPath);
      if (!stat.isFile() || stat.size < 64 || stat.size > MAX_QRCODE_PNG_BYTES) {
        return { available: false, expired: false, dataUrl: '', updatedAt: 0 };
      }
      const buf = fs.readFileSync(pngPath);
      if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
        return { available: false, expired: false, dataUrl: '', updatedAt: 0 };
      }
      const ageMs = nowFn() - stat.mtimeMs;
      const expired = Number.isFinite(maxAgeMs) && maxAgeMs > 0 && ageMs > maxAgeMs;
      return {
        available: true,
        expired,
        dataUrl: `data:image/png;base64,${buf.toString('base64')}`,
        updatedAt: Math.round(stat.mtimeMs),
      };
    } catch {
      return { available: false, expired: false, dataUrl: '', updatedAt: 0 };
    }
  }

  function classifyDisconnectedState({ loginError, qrLoginAccepted, quickLoginAvailable, authError }) {
    if (authError) {
      return { state: 'auth_error', loginPhase: 'auth_error' };
    }
    if (qrLoginAccepted) {
      return { state: 'qr_scanned', loginPhase: 'qrcode_scanned' };
    }
    if (quickLoginAvailable) {
      return { state: 'quick_login_ready', loginPhase: 'quick_ready' };
    }
    if (TICKET_EXPIRED_RE.test(loginError || '')) {
      return { state: 'ticket_expired', loginPhase: 'ticket_expired' };
    }
    return { state: 'need_login', loginPhase: 'need_qrcode' };
  }

  async function fetchFreshStatus({ includeQuickLogin = true } = {}) {
    const cfg = readWebuiConfigSafe();
    const checkedAt = nowFn();
    const checkRes = await callNapCatApi('/api/QQLogin/CheckLoginStatus');

    if (!checkRes.ok && !checkRes.reachable) {
      let portListeningWithoutToken = false;
      if (!cfg.token) {
        portListeningWithoutToken = await probeWebuiReachableQuick(cfg);
      }
      statusSnapshot = {
        ...statusSnapshot,
        checkedAt,
        webuiReachable: portListeningWithoutToken,
        webuiUrl: cfg.webuiUrl,
        targetUin: cfg.autoLoginQQ,
        isLogin: false,
        isOffline: !portListeningWithoutToken,
        qrLoginAccepted: false,
        loginPhase: portListeningWithoutToken ? 'auth_error' : 'offline',
        state: portListeningWithoutToken ? 'auth_error' : 'napcat_offline',
        loginError: '',
        error: portListeningWithoutToken
          ? (cfg.error || '检测到 NapCat WebUI 在线，但未配置 WebUI Token，请补充 Token 或 webui.json 路径')
          : (checkRes.error || 'NapCat WebUI 未运行或端口未监听'),
        quickLoginAvailable: false,
        quickLoginUins: [],
        guardian: getGuardianPublicState(),
      };
      return statusSnapshot;
    }

    if (!checkRes.ok && checkRes.reachable) {
      const isAuthErr = Boolean(checkRes.authError || UNAUTHORIZED_RE.test(checkRes.error || ''));
      statusSnapshot = {
        ...statusSnapshot,
        checkedAt,
        webuiReachable: true,
        webuiUrl: cfg.webuiUrl,
        targetUin: cfg.autoLoginQQ,
        isLogin: false,
        isOffline: false,
        qrLoginAccepted: false,
        loginPhase: isAuthErr ? 'auth_error' : 'error',
        state: isAuthErr ? 'auth_error' : 'need_login',
        loginError: '',
        error: checkRes.error || 'NapCat 状态查询异常',
        quickLoginAvailable: false,
        quickLoginUins: [],
        guardian: getGuardianPublicState(),
      };
      return statusSnapshot;
    }

    const d = checkRes.data || {};
    const isLogin = Boolean(d.isLogin);
    const isOffline = d.isOffline === undefined ? !isLogin : Boolean(d.isOffline);
    const loginError = String(d.loginError || '').trim();
    const qrcodeUrl = String(d.qrcodeurl || d.qrcodeUrl || '').trim();
    const pngInfo = readLocalQrcodePng(cfg.qrcodePngPath);

    let qrLoginAccepted = Boolean(
      !isLogin &&
        (qrcodeUrl.toLowerCase().includes('scanned') ||
          /已扫码|确认登录|手机确认|waiting.*confirm/i.test(loginError))
    );

    let quickLoginUins = cachedQuickLoginUins;
    const shouldQueryQuick =
      !isLogin &&
      includeQuickLogin &&
      (nowFn() - lastQuickLoginAt > quickLoginCacheTtlMs || lastQuickLoginAt === 0);

    if (isLogin) {
      quickLoginUins = [];
      cachedQuickLoginUins = [];
    } else if (shouldQueryQuick) {
      const [q1, q2] = await Promise.all([
        callNapCatApi('/api/QQLogin/GetQuickLoginList'),
        callNapCatApi('/api/QQLogin/GetQuickLoginListNew'),
      ]);
      if (q1.ok || q2.ok) {
        const merged = [
          ...extractQuickLoginUins(q1.ok ? q1.data : null),
          ...extractQuickLoginUins(q2.ok ? q2.data : null),
        ];
        quickLoginUins = Array.from(new Set(merged));
        cachedQuickLoginUins = quickLoginUins;
        lastQuickLoginAt = nowFn();
      }
    }

    if (!isLogin && !qrLoginAccepted && /已扫码|请确认/.test(loginError)) {
      qrLoginAccepted = true;
    }

    const quickLoginAvailable = !isLogin && quickLoginUins.length > 0;
    const targetUin = cfg.autoLoginQQ || quickLoginUins[0] || '';

    let state;
    let loginPhase;
    if (isLogin) {
      state = isOneBotConnected() ? 'connected' : 'onebot_pending';
      loginPhase = 'logged_in';
      guardianAttempts = 0;
      guardianHaltedReason = '';
      guardianNextAllowedAt = 0;
    } else {
      ({ state, loginPhase } = classifyDisconnectedState({
        loginError,
        qrLoginAccepted,
        quickLoginAvailable,
        authError: false,
      }));
    }

    statusSnapshot = {
      checkedAt,
      webuiReachable: true,
      webuiUrl: cfg.webuiUrl,
      targetUin,
      isLogin,
      isOffline,
      qrLoginAccepted,
      loginPhase,
      state,
      loginError,
      error: '',
      quickLoginAvailable,
      quickLoginUins,
      qrcodeUrl,
      qrcodeUpdatedAt: pngInfo.updatedAt,
      guardian: getGuardianPublicState(),
    };

    if (isLogin && typeof onLoginDetected === 'function') {
      try {
        onLoginDetected(statusSnapshot);
      } catch {
        // Ignore callback error
      }
    }
    return statusSnapshot;
  }

  async function refreshStatus({ force = false, includeQuickLogin = true } = {}) {
    const now = nowFn();
    if (!force && statusSnapshot.checkedAt > 0 && now - statusSnapshot.checkedAt < statusCacheTtlMs) {
      return {
        ...statusSnapshot,
        state:
          statusSnapshot.isLogin && isOneBotConnected()
            ? 'connected'
            : statusSnapshot.isLogin
              ? 'onebot_pending'
              : statusSnapshot.state,
        guardian: getGuardianPublicState(),
      };
    }
    if (inFlightStatusPromise) {
      return inFlightStatusPromise;
    }
    inFlightStatusPromise = fetchFreshStatus({ includeQuickLogin }).finally(() => {
      inFlightStatusPromise = null;
    });
    return inFlightStatusPromise;
  }

  function getCachedStatus() {
    return {
      ...statusSnapshot,
      state:
        statusSnapshot.isLogin && isOneBotConnected()
          ? 'connected'
          : statusSnapshot.isLogin
            ? 'onebot_pending'
            : statusSnapshot.state,
      guardian: getGuardianPublicState(),
    };
  }

  async function triggerQuickLogin(uinOverride = '') {
    const fresh = await refreshStatus({ force: true, includeQuickLogin: true });
    if (!fresh.webuiReachable) {
      return { ok: false, error: fresh.error || 'NapCat WebUI 未启动', status: fresh };
    }
    if (fresh.isLogin) {
      return { ok: true, alreadyLoggedIn: true, status: fresh };
    }

    const targetUin = String(uinOverride || fresh.targetUin || '').trim();
    if (!targetUin) {
      return { ok: false, error: '未配置或检测到目标 QQ 号，无法快捷登录', status: fresh };
    }
    if (!fresh.quickLoginAvailable) {
      if (fresh.state === 'ticket_expired') {
        guardianHaltedReason = 'ticket_expired';
      }
      return {
        ok: false,
        ticketExpired: fresh.state === 'ticket_expired',
        error:
          fresh.loginError ||
          `账号 ${targetUin} 不在当前快捷登录列表（票据可能已失效），请改用扫码登录`,
        status: getCachedStatus(),
      };
    }

    guardianLastAttemptAt = nowFn();
    guardianAttempts += 1;
    const setRes = await callNapCatApi(
      '/api/QQLogin/SetQuickLogin',
      { uin: targetUin },
      { timeoutMs: longHttpTimeoutMs }
    );
    const updated = await refreshStatus({ force: true, includeQuickLogin: true });

    if (!setRes.ok) {
      if (TICKET_EXPIRED_RE.test(setRes.error || updated.loginError || '')) {
        guardianHaltedReason = 'ticket_expired';
      }
      return {
        ok: false,
        error: setRes.error || updated.loginError || '快捷登录请求被拒绝',
        status: updated,
      };
    }

    return {
      ok: true,
      status: updated,
      message: updated.isLogin
        ? '快捷登录成功，正在连接 OneBot…'
        : '已发送快捷登录请求，请在手机 QQ 确认或等待 2-3 秒状态刷新',
    };
  }

  async function getQrCode({ refresh = false } = {}) {
    const cfg = readWebuiConfigSafe();
    const beforeStat = readLocalQrcodePng(cfg.qrcodePngPath, Infinity);
    const beforeMtime = beforeStat.updatedAt || 0;
    const refreshStartedAt = nowFn();

    const preStatus = await refreshStatus({ force: true, includeQuickLogin: false });
    if (!preStatus.webuiReachable) {
      return {
        ok: false,
        refreshed: false,
        isLogin: false,
        imageSource: 'none',
        imageDataUrl: '',
        qrcodeUrl: '',
        error: preStatus.error || 'NapCat WebUI 未启动',
        status: preStatus,
      };
    }
    if (preStatus.isLogin) {
      return {
        ok: true,
        refreshed: false,
        isLogin: true,
        imageSource: 'none',
        imageDataUrl: '',
        qrcodeUrl: '',
        error: '',
        status: preStatus,
      };
    }
    if (preStatus.state === 'auth_error') {
      return {
        ok: false,
        refreshed: false,
        isLogin: false,
        imageSource: 'none',
        imageDataUrl: '',
        qrcodeUrl: '',
        error: preStatus.error || 'NapCat WebUI 鉴权失败，请检查 Token 配置',
        status: preStatus,
      };
    }

    let refreshFailed = false;
    let refreshError = '';
    if (refresh) {
      const refRes = await callNapCatApi('/api/QQLogin/RefreshQRcode', undefined, {
        timeoutMs: longHttpTimeoutMs,
      });
      if (!refRes.ok) {
        refreshFailed = true;
        refreshError = refRes.error || '刷新二维码失败';
      }
    }

    const qrRes = await callNapCatApi('/api/QQLogin/GetQQLoginQrcode', undefined, {
      timeoutMs: Math.min(longHttpTimeoutMs, 8000),
    });

    const latestStatus = await refreshStatus({ force: true, includeQuickLogin: false });
    if (latestStatus.isLogin) {
      return {
        ok: true,
        refreshed: Boolean(refresh && !refreshFailed),
        isLogin: true,
        imageSource: 'none',
        imageDataUrl: '',
        qrcodeUrl: '',
        error: '',
        status: latestStatus,
      };
    }

    const qrData = qrRes.ok && qrRes.data && typeof qrRes.data === 'object' ? qrRes.data : {};
    const qrcodeUrl = String(
      qrData.qrcode || qrData.qrCode || qrData.url || latestStatus.qrcodeUrl || ''
    ).trim();

    if (refresh && !refreshFailed) {
      // Wait briefly for NapCat to flush cache/qrcode.png if no direct qrcodeUrl was returned yet
      for (let i = 0; i < 6; i++) {
        const probe = readLocalQrcodePng(cfg.qrcodePngPath, qrcodeMaxAgeMs);
        if (probe.available && probe.updatedAt > beforeMtime) break;
        if (qrcodeUrl && i >= 1) break;
        await sleepImpl(200);
      }
    }

    const png = readLocalQrcodePng(cfg.qrcodePngPath, qrcodeMaxAgeMs);
    const pngIsFresh = png.available && !png.expired && (!refresh || png.updatedAt >= refreshStartedAt - 1500 || png.updatedAt > beforeMtime);

    let imageDataUrl = '';
    let imageSource = 'none';
    let imageUpdatedAt = 0;
    let error = refreshFailed ? refreshError : '';

    if (refreshFailed) {
      // Do NOT hide a RefreshQRcode failure behind an old disk PNG
      imageDataUrl = '';
      imageSource = 'none';
    } else if (pngIsFresh) {
      imageDataUrl = png.dataUrl;
      imageSource = 'png';
      imageUpdatedAt = png.updatedAt;
    } else if (qrcodeUrl && !latestStatus.qrLoginAccepted) {
      const svgUrl = renderQrSvgDataUrl(qrcodeUrl);
      if (svgUrl) {
        imageDataUrl = svgUrl;
        imageSource = 'svg';
        imageUpdatedAt = nowFn();
      }
    } else if (!png.available && !qrRes.ok) {
      error = qrRes.error || '未能从 NapCat 获取二维码';
    } else if (png.available && png.expired && !qrcodeUrl) {
      error = '本地二维码缓存已过期，请点击「刷新二维码」重新生成';
    }

    const ok = !refreshFailed && Boolean(imageDataUrl || latestStatus.qrLoginAccepted);
    if (!ok && !error) {
      error =
        refreshError ||
        (!qrRes.ok ? qrRes.error : '') ||
        latestStatus.error ||
        latestStatus.loginError ||
        '尚未获取到有效二维码，请点击「刷新二维码」重试';
    }

    return {
      ok,
      refreshed: Boolean(refresh && !refreshFailed),
      isLogin: Boolean(latestStatus.isLogin),
      qrLoginAccepted: Boolean(latestStatus.qrLoginAccepted),
      loginPhase: latestStatus.loginPhase,
      qrcodeUrl,
      imageSource,
      imageDataUrl,
      imageUpdatedAt,
      error,
      status: latestStatus,
    };
  }

  async function launchNapCat({ forceRestart = false } = {}) {
    const cfg = readWebuiConfigSafe();
    if (!forceRestart) {
      const current = await refreshStatus({ force: true, includeQuickLogin: false });
      if (current.webuiReachable) {
        return {
          ok: true,
          alreadyRunning: true,
          launched: false,
          status: current,
        };
      }
    }

    const scriptPath = cfg.autoStartScriptPath;
    if (!scriptPath || !fs.existsSync(scriptPath)) {
      return {
        ok: false,
        launched: false,
        error: scriptPath
          ? `未找到 NapCat 启动脚本: ${scriptPath}`
          : '未找到 NapCat 启动脚本，请在「连接与模型」设置中配置 autoStartScriptPath',
        status: getCachedStatus(),
      };
    }

    const isVbs = /\.vbs$/i.test(scriptPath);
    const launchArgs = forceRestart && isVbs ? ['/restart'] : [];

    try {
      spawnLauncher(scriptPath, launchArgs);
    } catch (err) {
      return {
        ok: false,
        launched: false,
        error: `拉起 NapCat 脚本失败: ${err?.message || err}`,
        status: getCachedStatus(),
      };
    }

    const maxWait = forceRestart ? forceRestartWaitMs : launchWaitMs;
    const deadline = nowFn() + maxWait;
    let readyStatus = null;

    while (nowFn() < deadline) {
      await sleepImpl(1000);
      const reachable = await probeWebuiReachableQuick(cfg);
      if (reachable) {
        readyStatus = await refreshStatus({ force: true, includeQuickLogin: true });
        if (readyStatus.webuiReachable) {
          return {
            ok: true,
            alreadyRunning: false,
            launched: true,
            restarted: Boolean(forceRestart),
            status: readyStatus,
            message: forceRestart
              ? 'NapCat 重启成功，WebUI 已重新就绪'
              : 'NapCat 已静默启动并就绪',
          };
        }
      }
    }

    const finalStatus = readyStatus || (await refreshStatus({ force: true, includeQuickLogin: false }));
    const skipLine = parseAutoStartSkipWarning(scriptPath, nowFn());
    const zombieDetected = !finalStatus.webuiReachable && (Boolean(skipLine) || !forceRestart);

    return {
      ok: false,
      launched: true,
      restarted: Boolean(forceRestart),
      zombieDetected,
      status: finalStatus,
      error: zombieDetected
        ? '已触发启动脚本，但等待超时后 NapCat WebUI 仍未监听（可能存在无头僵尸进程或被单实例拦截），请点击「重启恢复 NapCat」清理后重试'
        : `已触发启动脚本，但 ${Math.round(maxWait / 1000)} 秒内 NapCat WebUI 仍未响应，请查看 NapCat 日志`,
    };
  }

  async function runGuardianTick() {
    if (guardianTicking || isOneBotConnected()) return;
    guardianTicking = true;
    try {
      const status = await refreshStatus({ force: true, includeQuickLogin: true });
      if (!status.webuiReachable || status.isLogin || status.state === 'auth_error') {
        return;
      }
      if (status.qrLoginAccepted) {
        guardianHaltedReason = 'paused_scanning';
        return;
      }
      if (guardianHaltedReason === 'paused_scanning') {
        guardianHaltedReason = '';
      }
      if (status.state === 'ticket_expired') {
        guardianHaltedReason = 'ticket_expired';
        return;
      }
      if (!status.quickLoginAvailable) {
        return;
      }
      if (guardianHaltedReason === 'ticket_expired' || guardianHaltedReason === 'max_retries') {
        return;
      }
      if (guardianAttempts >= guardianBackoffsMs.length) {
        guardianHaltedReason = 'max_retries';
        return;
      }
      const now = nowFn();
      if (now < guardianNextAllowedAt) {
        return;
      }
      const delay = guardianBackoffsMs[Math.min(guardianAttempts, guardianBackoffsMs.length - 1)];
      guardianNextAllowedAt = now + delay;
      await triggerQuickLogin(status.targetUin);
    } finally {
      guardianTicking = false;
    }
  }

  function startGuardian() {
    if (guardianTimer) return;
    guardianTimer = setInterval(() => {
      void runGuardianTick();
    }, guardianPollIntervalMs);
    guardianTimer.unref?.();
    void runGuardianTick();
  }

  function stopGuardian() {
    if (guardianTimer) {
      clearInterval(guardianTimer);
      guardianTimer = null;
    }
  }

  function notifyOneBotConnected() {
    guardianAttempts = 0;
    guardianHaltedReason = '';
    guardianNextAllowedAt = 0;
    statusSnapshot = {
      ...statusSnapshot,
      state: 'connected',
      guardian: getGuardianPublicState(),
    };
  }

  function notifyOneBotDisconnected() {
    if (guardianHaltedReason === 'paused_scanning') {
      guardianHaltedReason = '';
    }
    void refreshStatus({ force: true, includeQuickLogin: true });
  }

  return {
    getStatus: refreshStatus,
    getCachedStatus,
    getSnapshot: getCachedStatus,
    refreshStatus,
    triggerQuickLogin,
    getQrCode,
    launchNapCat,
    start: startGuardian,
    stop: stopGuardian,
    startGuardian,
    stopGuardian,
    notifyOneBotConnected,
    notifyOneBotDisconnected,
  };
}
