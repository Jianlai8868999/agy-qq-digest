import crypto from 'node:crypto';
import http from 'node:http';
import net from 'node:net';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;

const QQ_INTERNAL_IMAGE_HOSTS = [
  'qpic.cn',
  'qlogo.cn',
  'multimedia.nt.qq.com.cn',
  'gtimg.cn',
];

const PURE_IMAGE_HOSTS = [
  ...QQ_INTERNAL_IMAGE_HOSTS,
  'imgur.com',
  'loli.net',
  'sm.ms',
  'ax1x.com',
  'imgse.com',
  'sinaimg.cn',
  'postimg.cc',
  'ibb.co',
  'pixhost.to',
  'tupian.li',
  'helloimg.com',
  'picui.cn',
  'superbed.cn',
  'hdslb.com/bfs/album',
  'alicdn.com/imgextra',
];

const STATIC_MEDIA_EXT_RE = /\.(?:jpg|jpeg|png|gif|webp|bmp|svg|ico|avif|mp4|webm|mov|mp3|wav|ogg|amr|silk)(?:[?#]|$)/i;

const URL_SCAN_RE = /https?:\/\/[^\s<>"'`\]）】\u3000-\u303f\uff00-\uffef\u4e00-\u9fff]+/gi;

const PLACEHOLDER_TOKEN_RE = /\[(?:图片|表情|动画表情|商城表情|语音|短视频|视频|戳一戳|窗口抖动|骰子|猜拳)\]/g;

const FILLER_NOISE_RE = /^(?:[哈嘿呵嘻呜啊哦噢嗯唔呃额草艹靠淦牛绝顶赞好行可中对是谢蹲哥姐佬]+|谢谢|多谢|感谢|收到|明白|了解|好的|好滴|好嘞|可以|没问题|确实|附议|同上|插眼|帮顶|路过|围观|吃瓜|打卡|签到|早|早安|晚安|牛逼|牛批|太强了|强啊|卧槽|我草|我靠|笑死|绝了|好家伙|ok|okay|kk|k|yes|yep|yeah|no|nope|lol|lmao|rofl|wtf|wow|nice|good|thx|thanks|mark|mk|cy|bd|dd|tql|yyds|xswl|nb|6+|233+|1+)[呀啊哇啦捏哦嘛呢吧呗哈~～!！?？.。…,，、\s]*$/iu;

function unescapeCq(str) {
  if (typeof str !== 'string' || !str) return '';
  return str
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&#44;/g, ',')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

function cleanCandidateUrl(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = unescapeCq(raw.trim()).replace(/[,.;:!?)'"，。；：！？）】>~]+$/g, '');
  if (!trimmed) return '';
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    if (!u.hostname || !u.hostname.includes('.')) return '';
    return u.toString();
  } catch {
    return '';
  }
}

function hostMatchesSuffix(hostname, suffixes) {
  const lower = hostname.toLowerCase();
  for (const s of suffixes) {
    if (!s.includes('/')) {
      if (lower === s || lower.endsWith(`.${s}`)) return true;
    }
  }
  return false;
}

function isQqInternalAssetUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    if (host === 'docs.qq.com' || host === 'mp.weixin.qq.com') return false;
    if (hostMatchesSuffix(host, QQ_INTERNAL_IMAGE_HOSTS)) return true;
    if ((host === 'ti.qq.com' || host === 'wpa.qq.com') && !u.pathname.includes('doc')) return true;
    return false;
  } catch {
    return true;
  }
}

function isPureImageOrMediaUrl(urlStr) {
  try {
    const u = new URL(urlStr);
    const host = u.hostname.toLowerCase();
    const fullLower = `${host}${u.pathname.toLowerCase()}`;
    if (STATIC_MEDIA_EXT_RE.test(u.pathname)) return true;
    if (hostMatchesSuffix(host, PURE_IMAGE_HOSTS)) return true;
    for (const entry of PURE_IMAGE_HOSTS) {
      if (entry.includes('/') && fullLower.includes(entry)) return true;
    }
    return false;
  } catch {
    return true;
  }
}

function extractUrlsFromText(text, bucket, skipQqInternal = false) {
  if (typeof text !== 'string' || !text) return;
  const matches = text.match(URL_SCAN_RE);
  if (!matches) return;
  for (const m of matches) {
    const cleaned = cleanCandidateUrl(m);
    if (!cleaned) continue;
    if (skipQqInternal && isQqInternalAssetUrl(cleaned)) continue;
    bucket.add(cleaned);
  }
}

function collectJsonCardInfo(obj, state, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 6) return;
  if (Array.isArray(obj)) {
    for (const item of obj.slice(0, 10)) {
      collectJsonCardInfo(item, state, depth + 1);
    }
    return;
  }

  const URL_KEYS = new Set([
    'qqdocurl',
    'jumpurl',
    'url',
    'targeturl',
    'doc_url',
    'link',
    'webviewurl',
    'contenturl',
    'originurl',
  ]);
  const IGNORE_URL_KEYS = new Set(['icon', 'preview', 'avatar', 'pic', 'picurl', 'cover', 'thumb', 'apricon']);

  for (const [k, v] of Object.entries(obj)) {
    const lk = k.toLowerCase();
    if (typeof v === 'string') {
      const sv = v.trim();
      if (!sv) continue;
      if (lk === 'title' && !state.title) {
        state.title = sv;
      } else if ((lk === 'desc' || lk === 'summary' || lk === 'description') && !state.desc) {
        state.desc = sv;
      } else if (lk === 'prompt' && !state.prompt) {
        state.prompt = sv;
      } else if (URL_KEYS.has(lk) && !IGNORE_URL_KEYS.has(lk)) {
        const u = cleanCandidateUrl(sv);
        if (u && !isQqInternalAssetUrl(u) && !STATIC_MEDIA_EXT_RE.test(u)) {
          state.urls.add(u);
        }
      }
    } else if (v && typeof v === 'object') {
      collectJsonCardInfo(v, state, depth + 1);
    }
  }
}

function parseJsonSegment(rawJsonStr, urlBucket) {
  const unescaped = unescapeCq(String(rawJsonStr ?? '')).trim();
  if (!unescaped) return '';
  try {
    const parsed = JSON.parse(unescaped);
    const state = { title: '', desc: '', prompt: '', urls: new Set() };
    if (parsed?.meta && typeof parsed.meta === 'object') {
      collectJsonCardInfo(parsed.meta, state, 1);
    }
    collectJsonCardInfo(parsed, state, 0);

    for (const u of state.urls) {
      urlBucket.add(u);
    }

    const parts = [];
    const mainTitle = state.title || state.prompt;
    if (mainTitle) {
      parts.push(mainTitle.startsWith('[') ? mainTitle : `[卡片] ${mainTitle}`);
    }
    if (state.desc && state.desc !== mainTitle) {
      parts.push(state.desc);
    }
    const firstUrl = [...state.urls][0];
    if (firstUrl && !parts.some((p) => p.includes(firstUrl))) {
      parts.push(firstUrl);
    }
    return parts.join(' - ');
  } catch {
    extractUrlsFromText(unescaped, urlBucket, true);
    return '';
  }
}

function parseXmlSegment(rawXmlStr, urlBucket) {
  const xml = unescapeCq(String(rawXmlStr ?? '')).trim();
  if (!xml) return '';
  const titleMatch = xml.match(/<title[^>]*>([^<]+)<\/title>/i) || xml.match(/\btitle="([^"]+)"/i);
  const summaryMatch = xml.match(/<summary[^>]*>([^<]+)<\/summary>/i) || xml.match(/\bbrief="([^"]+)"/i);
  const urlMatch = xml.match(/\burl="(https?:\/\/[^"]+)"/i);

  if (urlMatch?.[1]) {
    const u = cleanCandidateUrl(urlMatch[1]);
    if (u && !isQqInternalAssetUrl(u) && !STATIC_MEDIA_EXT_RE.test(u)) {
      urlBucket.add(u);
    }
  } else {
    extractUrlsFromText(xml, urlBucket, true);
  }

  const title = titleMatch?.[1]?.trim() || '';
  const summary = summaryMatch?.[1]?.trim() || '';
  if (!title && !summary) return '';
  return `[卡片] ${[title, summary].filter(Boolean).join(' - ')}`;
}

function parseCqStringToSegments(rawStr) {
  const segments = [];
  const cqRegex = /\[CQ:([a-zA-Z0-9_.-]+)((?:,[^\]]*)?)\]/g;
  let lastIdx = 0;
  let match;

  while ((match = cqRegex.exec(rawStr)) !== null) {
    if (match.index > lastIdx) {
      segments.push({
        type: 'text',
        data: { text: unescapeCq(rawStr.slice(lastIdx, match.index)) },
      });
    }
    const segType = match[1].toLowerCase();
    const paramRaw = match[2] || '';
    const data = {};
    if (paramRaw.startsWith(',')) {
      const parts = paramRaw.slice(1).split(',');
      for (const part of parts) {
        const eqIdx = part.indexOf('=');
        if (eqIdx > 0) {
          const k = part.slice(0, eqIdx).trim();
          const v = unescapeCq(part.slice(eqIdx + 1));
          data[k] = v;
        }
      }
    }
    segments.push({ type: segType, data });
    lastIdx = match.index + match[0].length;
  }

  if (lastIdx < rawStr.length) {
    segments.push({
      type: 'text',
      data: { text: unescapeCq(rawStr.slice(lastIdx)) },
    });
  }

  return segments;
}

function evaluateIsNoise(cleanText, urls) {
  if (Array.isArray(urls) && urls.some((u) => !isQqInternalAssetUrl(u))) {
    return false;
  }
  const stripped = String(cleanText ?? '')
    .replace(PLACEHOLDER_TOKEN_RE, ' ')
    .replace(/@[^\s@]{1,32}/g, ' ')
    .trim();

  if (!stripped) return true;
  if ([...stripped].length <= 1) return true;

  if (/^[\p{P}\p{S}\p{Emoji_Presentation}\p{Extended_Pictographic}\s]+$/u.test(stripped)) {
    return true;
  }

  if (/^[+-]?(?:1+|6+|0+|233+|88+|99+|555+|10086)$/.test(stripped)) {
    return true;
  }

  if (FILLER_NOISE_RE.test(stripped)) {
    return true;
  }

  return false;
}

export function parseOneBotMessage(message, rawMessage = '') {
  let segments = [];
  if (Array.isArray(message) && message.length > 0) {
    segments = message;
  } else if (typeof message === 'string' && message.trim()) {
    segments = parseCqStringToSegments(message);
  } else if (typeof rawMessage === 'string' && rawMessage.trim()) {
    segments = parseCqStringToSegments(rawMessage);
  }

  const textParts = [];
  const urlBucket = new Set();

  for (const seg of segments) {
    if (!seg || typeof seg !== 'object') continue;
    const type = String(seg.type ?? '').toLowerCase();
    const data = seg.data && typeof seg.data === 'object' ? seg.data : {};

    switch (type) {
      case 'text': {
        const t = typeof data.text === 'string' ? data.text : '';
        if (t) {
          extractUrlsFromText(t, urlBucket, false);
          textParts.push(t);
        }
        break;
      }
      case 'at': {
        const qq = String(data.qq ?? data.user_id ?? '').trim();
        const name = String(data.name ?? '').trim().replace(/^@/, '');
        if (qq === 'all') {
          textParts.push('@全体成员 ');
        } else if (name || qq) {
          textParts.push(`@${name || qq} `);
        }
        break;
      }
      case 'share': {
        const title = unescapeCq(String(data.title ?? '')).trim();
        const desc = unescapeCq(String(data.content ?? data.desc ?? '')).trim();
        const url = cleanCandidateUrl(String(data.url ?? ''));
        if (url && !isQqInternalAssetUrl(url)) {
          urlBucket.add(url);
        }
        const summary = [title, desc].filter(Boolean).join(' - ');
        if (summary || url) {
          textParts.push(`[分享] ${[summary, url].filter(Boolean).join(' ')}`);
        }
        break;
      }
      case 'json': {
        const cardText = parseJsonSegment(data.data, urlBucket);
        if (cardText) textParts.push(cardText);
        break;
      }
      case 'xml': {
        const xmlText = parseXmlSegment(data.data, urlBucket);
        if (xmlText) textParts.push(xmlText);
        break;
      }
      case 'file': {
        const fileName = unescapeCq(String(data.file ?? data.name ?? '')).trim();
        const fileUrl = cleanCandidateUrl(String(data.url ?? ''));
        if (fileUrl && !isQqInternalAssetUrl(fileUrl)) {
          urlBucket.add(fileUrl);
        }
        if (fileName) {
          textParts.push(`[文件] ${fileName}`);
        }
        break;
      }
      case 'forward': {
        if (Array.isArray(data.content) && data.content.length > 0) {
          const nestedLines = [];
          for (const node of data.content.slice(0, 30)) {
            const sub = parseOneBotMessage(
              node?.message ?? node?.content ?? '',
              node?.raw_message ?? ''
            );
            for (const u of sub.urls) urlBucket.add(u);
            if (sub.cleanText && !sub.isNoise) {
              nestedLines.push(sub.cleanText);
            }
          }
          if (nestedLines.length > 0) {
            textParts.push(`[合并转发] ${nestedLines.join(' | ')}`);
          }
        }
        break;
      }
      case 'reply':
      case 'image':
      case 'mface':
      case 'face':
      case 'record':
      case 'video':
      case 'poke':
      case 'rps':
      case 'dice':
      default:
        break;
    }
  }

  let cleanText = textParts
    .join('')
    .replace(PLACEHOLDER_TOKEN_RE, '')
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  const urls = [...urlBucket];
  const isNoise = evaluateIsNoise(cleanText, urls);

  return {
    cleanText,
    urls,
    isNoise,
  };
}

function normalizeKeywordsList(keywords) {
  if (Array.isArray(keywords)) {
    return keywords.map((k) => String(k ?? '').trim()).filter(Boolean);
  }
  if (typeof keywords === 'string' && keywords.trim()) {
    return keywords
      .split(/[,，\n\r;；]+/)
      .map((k) => k.trim())
      .filter(Boolean);
  }
  return [];
}

export function scoreDealSignal(cleanText, urls = [], keywords = []) {
  const text = String(cleanText ?? '');
  const lowerText = text.toLowerCase();

  const urlSet = new Set();
  if (Array.isArray(urls)) {
    for (const u of urls) {
      const cleaned = cleanCandidateUrl(String(u ?? ''));
      if (cleaned) urlSet.add(cleaned);
    }
  }
  extractUrlsFromText(text, urlSet, true);
  const allUrls = [...urlSet];
  const lowerUrlsJoined = allUrls.join(' ').toLowerCase();

  const kwList = normalizeKeywordsList(keywords);
  const dealTags = [];
  const seenLower = new Set();

  for (const kw of kwList) {
    const lk = kw.toLowerCase();
    if (seenLower.has(lk)) continue;
    if (lowerText.includes(lk) || lowerUrlsJoined.includes(lk)) {
      seenLower.add(lk);
      dealTags.push(kw);
    }
  }

  const hasHighValueLink = allUrls.some(
    (u) => !isQqInternalAssetUrl(u) && !isPureImageOrMediaUrl(u)
  );
  if (hasHighValueLink && !seenLower.has('链接分享')) {
    seenLower.add('链接分享');
    dealTags.push('链接分享');
  }

  return {
    isDeal: dealTags.length > 0,
    dealTags,
  };
}

function safeTokenMatch(provided, expected) {
  const a = Buffer.from(String(provided ?? ''), 'utf8');
  const b = Buffer.from(String(expected ?? ''), 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function verifyReverseWsAuth(req, parsedUrl, accessToken) {
  const token = String(accessToken ?? '').trim();
  if (!token) return true;

  const authHeader = String(req.headers['authorization'] ?? '').trim();
  if (authHeader) {
    const m = authHeader.match(/^(?:Bearer|Token)\s+(.+)$/i);
    const extracted = m ? m[1].trim() : authHeader;
    if (safeTokenMatch(extracted, token)) return true;
  }

  const queryToken = parsedUrl.searchParams.get('access_token');
  if (queryToken && safeTokenMatch(queryToken, token)) {
    return true;
  }

  return false;
}

function encodeWsServerFrame(opcode, payloadBuffer = Buffer.alloc(0)) {
  const payload = Buffer.isBuffer(payloadBuffer)
    ? payloadBuffer
    : Buffer.from(String(payloadBuffer), 'utf8');
  const len = payload.length;
  let header;

  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return Buffer.concat([header, payload]);
}

function buildWsUrlWithToken(wsUrl, accessToken) {
  const u = new URL(wsUrl);
  if (u.protocol !== 'ws:' && u.protocol !== 'wss:') {
    throw new Error('正向 WebSocket 地址必须以 ws:// 或 wss:// 开头');
  }
  const token = String(accessToken ?? '').trim();
  if (token && !u.searchParams.has('access_token')) {
    u.searchParams.set('access_token', token);
  }
  return u.toString();
}

function classifyWsConnectError(wsUrl, fallbackMsg = '正向 WebSocket 连接错误') {
  return new Promise((resolve) => {
    let parsed;
    try {
      parsed = new URL(wsUrl);
    } catch {
      resolve(fallbackMsg);
      return;
    }
    const host = parsed.hostname || '127.0.0.1';
    const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'wss:' ? 443 : 80);
    if (!Number.isInteger(port) || port <= 0 || port > 65535) {
      resolve(fallbackMsg);
      return;
    }

    let settled = false;
    const finish = (msg) => {
      if (settled) return;
      settled = true;
      resolve(msg);
    };

    let sock;
    try {
      sock = net.createConnection({ host, port });
    } catch (err) {
      finish(err?.code ? `无法连接 OneBot WS (${err.code})` : fallbackMsg);
      return;
    }
    sock.setTimeout(800);
    sock.unref?.();

    sock.once('connect', () => {
      sock.destroy();
      finish('正向 WebSocket 握手被拒（请检查路径或 Access Token）');
    });
    sock.once('error', (err) => {
      const code = err?.code || '';
      sock.destroy();
      if (code === 'ECONNREFUSED') {
        finish('无法连接 OneBot WS (ECONNREFUSED，请确认 NapCat / QQ 已登录)');
      } else {
        finish(code ? `无法连接 OneBot WS (${code})` : fallbackMsg);
      }
    });
    sock.once('timeout', () => {
      sock.destroy();
      finish(fallbackMsg);
    });
  });
}

function normalizeHttpBaseUrl(httpUrl) {
  const raw = String(httpUrl ?? '').trim();
  if (!raw) throw new Error('未配置 OneBot HTTP API 地址');
  let u;
  try {
    u = new URL(raw);
  } catch {
    throw new Error('OneBot HTTP API 地址格式无效');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('OneBot HTTP API 地址仅支持 http:// 或 https://');
  }
  u.pathname = u.pathname.replace(/\/+$/, '');
  return u;
}

function extractWatchedGroupMap(settings) {
  const map = new Map();
  const rawGroups = settings?.groups ?? settings?.watchedGroups ?? [];

  if (Array.isArray(rawGroups)) {
    for (const item of rawGroups) {
      if (item === null || item === undefined) continue;
      if (typeof item === 'string' || typeof item === 'number') {
        const gid = String(item).trim();
        if (gid) map.set(gid, { groupId: gid, name: '', enabled: true });
        continue;
      }
      if (typeof item === 'object') {
        const gid = String(item.groupId ?? item.group_id ?? item.id ?? '').trim();
        if (!gid) continue;
        const enabled = item.enabled !== false;
        const name = String(item.remark || item.name || item.groupName || '').trim();
        map.set(gid, { groupId: gid, name, enabled });
      }
    }
  } else if (rawGroups && typeof rawGroups === 'object') {
    for (const [k, v] of Object.entries(rawGroups)) {
      const gid = String(k).trim();
      if (!gid) continue;
      if (typeof v === 'boolean') {
        map.set(gid, { groupId: gid, name: '', enabled: v });
      } else if (v && typeof v === 'object') {
        map.set(gid, {
          groupId: gid,
          name: String(v.remark || v.name || '').trim(),
          enabled: v.enabled !== false,
        });
      }
    }
  }

  return map;
}

function extractDealKeywords(settings) {
  const src =
    settings?.dealKeywords ??
    settings?.keywords ??
    settings?.radar?.keywords ??
    settings?.schedule?.dealKeywords ??
    settings?.schedule?.keywords ??
    [];
  return normalizeKeywordsList(src);
}

async function decodeWsEventData(data) {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  }
  if (data && typeof data.text === 'function') {
    return await data.text();
  }
  return String(data ?? '');
}

export function createOneBotClient({
  getSettings,
  onGroupMessage,
  onGroupDiscovered,
  onConnected,
  initialBackoffMs = 2000,
  maxBackoffMs = 10_000,
  heartbeatCheckMs = 30_000,
  heartbeatStaleMs = 95_000,
  heartbeatProbeTimeoutMs = 3000,
  fastProbeIntervalMs = 400,
  fastProbeMaxMs = 15_000,
} = {}) {
  let started = false;
  let forwardWs = null;
  let wsConnected = false;
  let wsState = 'disconnected';
  let reconnectTimer = null;
  let backoffMs = initialBackoffMs;
  let connectedAt = null;
  let heartbeatTimer = null;
  let heartbeatProbeTimer = null;
  let heartbeatProbePending = false;
  let fastProbeTimer = null;
  let fastProbeDeadline = 0;
  let fastProbeBusy = false;

  let reverseServer = null;
  let reverseWsListening = false;
  let activeReversePort = 0;
  const reverseClients = new Set();

  let loginUser = '';
  let lastEventTs = null;
  let lastError = '';
  let receivedCount = 0;
  let generation = 0;

  function readOneBotConfig(overrideCfg = null) {
    const settings = (typeof getSettings === 'function' ? getSettings() : null) || {};
    const base = settings.onebot && typeof settings.onebot === 'object' ? settings.onebot : {};
    const merged = overrideCfg && typeof overrideCfg === 'object' ? { ...base, ...overrideCfg } : base;
    const portNum = Number(merged.reverseWsPort);
    const reverseWsPort = Number.isFinite(portNum) && portNum >= 0 && portNum <= 65535
      ? Math.trunc(portNum)
      : 3081;

    return {
      settings,
      enabled: merged.enabled !== false,
      wsUrl: String(merged.wsUrl ?? '').trim(),
      httpUrl: String(merged.httpUrl ?? '').trim(),
      accessToken: String(merged.accessToken ?? merged.token ?? '').trim(),
      reverseWsEnabled: Boolean(merged.reverseWsEnabled),
      reverseWsPort,
    };
  }

  function formatLoginUser(data) {
    if (!data || typeof data !== 'object') return '';
    const uid = String(data.user_id ?? data.uin ?? '').trim();
    const nick = String(data.nickname ?? data.name ?? '').trim();
    if (nick && uid) return `${nick} (${uid})`;
    return nick || uid;
  }

  async function callOneBotHttp(cfg, endpoint, params = {}) {
    const base = normalizeHttpBaseUrl(cfg.httpUrl);
    const prefix = base.pathname.replace(/\/+$/, '');
    const suffix = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
    const targetUrl = new URL(base.toString());
    targetUrl.pathname = `${prefix}${suffix}`;
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (cfg.accessToken) {
      headers.Authorization = `Bearer ${cfg.accessToken}`;
    }

    let res = await fetch(targetUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify(params || {}),
      signal: AbortSignal.timeout(10_000),
    });

    if ((res.status === 404 || res.status === 405) && Object.keys(params || {}).length === 0) {
      res = await fetch(targetUrl, {
        method: 'GET',
        headers,
        signal: AbortSignal.timeout(10_000),
      });
    }

    if (res.status === 401 || res.status === 403) {
      throw new Error(`OneBot HTTP 鉴权失败 (HTTP ${res.status})，请检查 Access Token`);
    }
    if (!res.ok) {
      throw new Error(`OneBot HTTP 请求失败 (HTTP ${res.status})`);
    }

    const payload = await res.json();
    if (
      payload &&
      typeof payload === 'object' &&
      'retcode' in payload &&
      payload.retcode !== 0 &&
      payload.status !== 'ok'
    ) {
      const reason = payload.wording || payload.message || `retcode=${payload.retcode}`;
      throw new Error(`OneBot 接口返回错误: ${reason}`);
    }

    return payload && typeof payload === 'object' && 'data' in payload ? payload.data : payload;
  }

  function buildMessagePayload(ev, settings, explicitGroupName = '') {
    const groupId = String(ev.group_id ?? ev.groupId ?? '').trim();
    const watchedMap = extractWatchedGroupMap(settings);
    const watchedEntry = watchedMap.get(groupId);
    const groupName = String(
      watchedEntry?.name || ev.group_name || ev.groupName || explicitGroupName || ''
    ).trim();

    const senderObj = ev.sender && typeof ev.sender === 'object' ? ev.sender : {};
    const senderId = String(ev.user_id ?? senderObj.user_id ?? ev.senderId ?? '').trim();
    const senderName = String(
      senderObj.card || senderObj.nickname || ev.senderName || senderId
    ).trim();
    const messageId = ev.message_id !== undefined && ev.message_id !== null
      ? String(ev.message_id).trim()
      : '';

    const rawText = typeof ev.raw_message === 'string'
      ? ev.raw_message
      : typeof ev.message === 'string'
        ? ev.message
        : JSON.stringify(ev.message ?? '');

    const parsed = parseOneBotMessage(ev.message, ev.raw_message ?? '');
    const keywords = extractDealKeywords(settings);
    const deal = parsed.isNoise
      ? { isDeal: false, dealTags: [] }
      : scoreDealSignal(parsed.cleanText, parsed.urls, keywords);

    let timestampMs = Date.now();
    const rawTime = Number(ev.time ?? ev.timestampMs);
    if (Number.isFinite(rawTime) && rawTime > 0) {
      timestampMs = rawTime < 1e11 ? Math.trunc(rawTime * 1000) : Math.trunc(rawTime);
    }

    return {
      groupId,
      groupName,
      messageId,
      senderId,
      senderName,
      rawText,
      cleanText: parsed.cleanText,
      urls: parsed.urls,
      isNoise: parsed.isNoise,
      isDeal: deal.isDeal,
      dealTags: deal.dealTags,
      timestampMs,
      post_type: 'message',
      message_type: 'group',
      group_id: ev.group_id ?? groupId,
      message_id: ev.message_id ?? messageId,
      user_id: ev.user_id ?? senderId,
      sender: senderObj,
      message: ev.message ?? rawText,
      raw_message: ev.raw_message ?? rawText,
      time: Math.floor(timestampMs / 1000),
      rawEvent: ev,
    };
  }

  async function handleOneBotJsonText(rawText) {
    if (!rawText || typeof rawText !== 'string') return;
    let ev;
    try {
      ev = JSON.parse(rawText);
    } catch {
      return;
    }
    if (!ev || typeof ev !== 'object') return;

    lastEventTs = Date.now();
    clearHeartbeatProbe();

    if (ev.echo === '__agy_hb__') {
      return;
    }

    if (ev.echo === '__agy_login_info__' && ev.data) {
      const formatted = formatLoginUser(ev.data);
      if (formatted) loginUser = formatted;
      return;
    }

    if (ev.post_type) {
      lastEventTs = Date.now();
      if (!loginUser && ev.self_id) {
        loginUser = String(ev.self_id);
      }
    }

    if (ev.post_type !== 'message' || ev.message_type !== 'group') {
      return;
    }

    const groupId = String(ev.group_id ?? '').trim();
    if (!groupId) return;

    const settings = (typeof getSettings === 'function' ? getSettings() : null) || {};
    const watchedMap = extractWatchedGroupMap(settings);
    const watched = watchedMap.get(groupId);
    if (!watched || !watched.enabled) {
      return;
    }

    receivedCount += 1;
    const payload = buildMessagePayload(ev, settings, watched.name);
    if (typeof onGroupMessage === 'function') {
      try {
        await onGroupMessage(payload);
      } catch (err) {
        lastError = `处理群消息异常: ${err?.message || String(err)}`;
      }
    }
  }

  function clearReconnectTimer() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function clearHeartbeatProbe() {
    heartbeatProbePending = false;
    if (heartbeatProbeTimer) {
      clearTimeout(heartbeatProbeTimer);
      heartbeatProbeTimer = null;
    }
  }

  function stopHeartbeatWatchdog() {
    clearHeartbeatProbe();
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
  }

  function stopFastProbe() {
    fastProbeDeadline = 0;
    fastProbeBusy = false;
    if (fastProbeTimer) {
      clearInterval(fastProbeTimer);
      fastProbeTimer = null;
    }
  }

  function probeTcpPortOnce(wsUrl, timeoutMs = 350) {
    return new Promise((resolve) => {
      let parsed;
      try {
        parsed = new URL(wsUrl);
      } catch {
        resolve(false);
        return;
      }
      const host = parsed.hostname || '127.0.0.1';
      const port = parsed.port ? Number(parsed.port) : (parsed.protocol === 'wss:' ? 443 : 80);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        resolve(false);
        return;
      }
      let settled = false;
      const done = (ok) => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      let sock;
      try {
        sock = net.createConnection({ host, port });
      } catch {
        done(false);
        return;
      }
      sock.setTimeout(Math.max(80, timeoutMs));
      sock.unref?.();
      sock.once('connect', () => {
        sock.destroy();
        done(true);
      });
      sock.once('error', () => {
        sock.destroy();
        done(false);
      });
      sock.once('timeout', () => {
        sock.destroy();
        done(false);
      });
    });
  }

  function startHeartbeatWatchdog(ws, gen) {
    stopHeartbeatWatchdog();
    if (heartbeatCheckMs <= 0 || heartbeatStaleMs <= 0) return;
    let lastTickAt = Date.now();
    heartbeatTimer = setInterval(() => {
      if (!started || !wsConnected || forwardWs !== ws || gen !== generation) {
        stopHeartbeatWatchdog();
        return;
      }
      const now = Date.now();
      const tickDelta = now - lastTickAt;
      lastTickAt = now;
      if (heartbeatProbePending) return;
      const clockJumped = tickDelta > Math.max(heartbeatCheckMs * 2, 10_000);
      const lastSeen = lastEventTs || connectedAt || 0;
      if (!clockJumped && now - lastSeen <= heartbeatStaleMs) return;

      heartbeatProbePending = true;
      try {
        ws.send(JSON.stringify({ action: 'get_status', echo: '__agy_hb__' }));
      } catch {
        lastError = 'OneBot 心跳探针发送失败，正在自动重连';
        backoffMs = Math.min(1000, initialBackoffMs);
        closeForwardWs();
        scheduleForwardReconnect(gen);
        return;
      }

      heartbeatProbeTimer = setTimeout(() => {
        heartbeatProbeTimer = null;
        if (!started || !wsConnected || forwardWs !== ws || gen !== generation || !heartbeatProbePending) {
          return;
        }
        heartbeatProbePending = false;
        lastError = 'OneBot 心跳超时（疑似休眠/半开断连），正在自动重连';
        backoffMs = Math.min(1000, initialBackoffMs);
        closeForwardWs();
        scheduleForwardReconnect(gen);
      }, heartbeatProbeTimeoutMs);
      heartbeatProbeTimer.unref?.();
    }, heartbeatCheckMs);
    heartbeatTimer.unref?.();
  }

  function closeForwardWs() {
    clearReconnectTimer();
    stopHeartbeatWatchdog();
    const ws = forwardWs;
    forwardWs = null;
    wsConnected = false;
    connectedAt = null;
    if (ws) {
      try {
        ws.close(1000, 'client_stop');
      } catch {
        // Ignore close errors
      }
    }
  }

  function scheduleForwardReconnect(gen) {
    clearReconnectTimer();
    if (!started || gen !== generation) return;
    const cfg = readOneBotConfig();
    if (!cfg.enabled || !cfg.wsUrl) {
      wsState = 'disabled';
      return;
    }
    wsState = 'reconnecting';
    const waitMs = backoffMs;
    backoffMs = Math.min(maxBackoffMs, Math.max(initialBackoffMs, backoffMs * 2));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!started || gen !== generation) return;
      connectForwardWs(gen);
    }, waitMs);
    reconnectTimer.unref?.();
  }

  function triggerFastReconnect() {
    if (!started || wsConnected) return false;
    const cfg = readOneBotConfig();
    if (!cfg.enabled || !cfg.wsUrl) return false;

    const now = Date.now();
    fastProbeDeadline = Math.max(fastProbeDeadline, now + fastProbeMaxMs);
    if (fastProbeTimer) return true;

    const gen = generation;
    const step = async () => {
      if (!started || wsConnected || gen !== generation || Date.now() > fastProbeDeadline) {
        stopFastProbe();
        return;
      }
      if (fastProbeBusy) return;
      fastProbeBusy = true;
      let reachable = false;
      try {
        reachable = await probeTcpPortOnce(cfg.wsUrl, Math.min(350, fastProbeIntervalMs));
      } finally {
        fastProbeBusy = false;
      }
      if (!started || wsConnected || gen !== generation) {
        stopFastProbe();
        return;
      }
      if (reachable) {
        stopFastProbe();
        backoffMs = initialBackoffMs;
        clearReconnectTimer();
        connectForwardWs(gen);
      }
    };

    fastProbeTimer = setInterval(() => {
      void step();
    }, fastProbeIntervalMs);
    fastProbeTimer.unref?.();
    void step();
    return true;
  }

  function connectForwardWs(gen) {
    closeForwardWs();
    const cfg = readOneBotConfig();
    if (!started || !cfg.enabled || !cfg.wsUrl) {
      wsState = cfg.wsUrl ? 'disconnected' : 'disabled';
      return;
    }

    let targetUrl;
    try {
      targetUrl = buildWsUrlWithToken(cfg.wsUrl, cfg.accessToken);
    } catch (err) {
      wsState = 'error';
      lastError = err?.message || String(err);
      return;
    }

    wsState = 'connecting';
    let ws;
    try {
      ws = cfg.accessToken
        ? new WebSocket(targetUrl, { headers: { Authorization: `Bearer ${cfg.accessToken}` } })
        : new WebSocket(targetUrl);
    } catch {
      try {
        ws = new WebSocket(targetUrl);
      } catch (err2) {
        wsState = 'error';
        lastError = `创建 WebSocket 失败: ${err2?.message || String(err2)}`;
        scheduleForwardReconnect(gen);
        return;
      }
    }

    forwardWs = ws;
    let everOpened = false;

    ws.addEventListener('open', () => {
      if (forwardWs !== ws || gen !== generation) return;
      everOpened = true;
      wsConnected = true;
      wsState = 'connected';
      connectedAt = Date.now();
      lastEventTs = connectedAt;
      backoffMs = initialBackoffMs;
      lastError = '';
      stopFastProbe();
      startHeartbeatWatchdog(ws, gen);
      try {
        ws.send(JSON.stringify({ action: 'get_login_info', echo: '__agy_login_info__' }));
      } catch {
        // Ignore optional probe error
      }
      if (typeof onConnected === 'function') {
        Promise.resolve(onConnected({ transport: 'forward_ws' })).catch(() => {});
      }
    });

    ws.addEventListener('message', (event) => {
      if (forwardWs !== ws || gen !== generation) return;
      decodeWsEventData(event.data)
        .then((txt) => handleOneBotJsonText(txt))
        .catch(() => {});
    });

    ws.addEventListener('error', (ev) => {
      if (forwardWs !== ws || gen !== generation) return;
      const code = ev?.error?.cause?.code || ev?.error?.code || '';
      const msg = code === 'ECONNREFUSED'
        ? '无法连接 OneBot WS (ECONNREFUSED，请确认 NapCat / QQ 已登录)'
        : (ev?.error?.message || ev?.message || '无法连接 OneBot WS（请确认 NapCat / QQ 已登录）');
      lastError = msg;
      if (!everOpened && !code) {
        classifyWsConnectError(targetUrl, msg)
          .then((detail) => {
            if (gen === generation && !wsConnected && detail) {
              lastError = detail;
            }
          })
          .catch(() => {});
      }
    });

    ws.addEventListener('close', () => {
      if (forwardWs !== ws) return;
      stopHeartbeatWatchdog();
      forwardWs = null;
      wsConnected = false;
      connectedAt = null;
      if (started && gen === generation) {
        scheduleForwardReconnect(gen);
      } else {
        wsState = 'disconnected';
      }
    });
  }

  function attachReverseWsSocket(req, socket, head) {
    socket.setNoDelay(true);
    reverseClients.add(socket);

    const selfId = String(req.headers['x-self-id'] ?? '').trim();
    if (selfId && !loginUser) {
      loginUser = selfId;
    }

    const clientRole = String(req.headers['x-client-role'] ?? '').trim().toLowerCase();
    if (!clientRole || clientRole === 'universal') {
      try {
        const probe = JSON.stringify({ action: 'get_login_info', echo: '__agy_login_info__' });
        socket.write(encodeWsServerFrame(0x1, Buffer.from(probe, 'utf8')));
      } catch {
        // Ignore probe write errors
      }
    }

    if (typeof onConnected === 'function') {
      Promise.resolve(onConnected({ transport: 'reverse_ws' })).catch(() => {});
    }

    let buf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let fragments = null;
    let fragmentTotalBytes = 0;

    function closeWithProtocolCode(code = 1000) {
      if (socket.destroyed) return;
      try {
        const codeBuf = Buffer.alloc(2);
        codeBuf.writeUInt16BE(code, 0);
        socket.write(encodeWsServerFrame(0x8, codeBuf));
      } catch {
        // Ignore close frame write failure
      }
      socket.end();
      setTimeout(() => {
        if (!socket.destroyed) socket.destroy();
      }, 500).unref?.();
    }

    function drainFrames() {
      while (buf.length >= 2) {
        const b0 = buf[0];
        const b1 = buf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buf.length < 4) return;
          payloadLen = buf.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buf.length < 10) return;
          const bigLen = buf.readBigUInt64BE(2);
          if (bigLen > BigInt(MAX_WS_PAYLOAD_BYTES)) {
            closeWithProtocolCode(1009);
            socket.destroy();
            return;
          }
          payloadLen = Number(bigLen);
          offset = 10;
        }

        if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
          closeWithProtocolCode(1009);
          socket.destroy();
          return;
        }

        let maskKey = null;
        if (masked) {
          if (buf.length < offset + 4) return;
          maskKey = buf.subarray(offset, offset + 4);
          offset += 4;
        }

        if (buf.length < offset + payloadLen) return;

        const payload = Buffer.from(buf.subarray(offset, offset + payloadLen));
        buf = buf.subarray(offset + payloadLen);

        if (masked && maskKey) {
          for (let i = 0; i < payload.length; i += 1) {
            payload[i] ^= maskKey[i & 3];
          }
        }

        if (opcode === 0x8) {
          closeWithProtocolCode(1000);
          return;
        }
        if (opcode === 0x9) {
          if (!socket.destroyed && socket.writable) {
            try {
              socket.write(encodeWsServerFrame(0xA, payload.subarray(0, 125)));
            } catch {
              // Ignore pong error
            }
          }
          continue;
        }
        if (opcode === 0xA) {
          lastEventTs = Date.now();
          continue;
        }

        if (opcode === 0x1 || opcode === 0x2) {
          if (fin) {
            fragments = null;
            fragmentTotalBytes = 0;
            void handleOneBotJsonText(payload.toString('utf8'));
          } else {
            fragments = [payload];
            fragmentTotalBytes = payload.length;
          }
        } else if (opcode === 0x0) {
          if (!fragments) continue;
          fragmentTotalBytes += payload.length;
          if (fragmentTotalBytes > MAX_WS_PAYLOAD_BYTES) {
            fragments = null;
            fragmentTotalBytes = 0;
            closeWithProtocolCode(1009);
            socket.destroy();
            return;
          }
          fragments.push(payload);
          if (fin) {
            const full = Buffer.concat(fragments);
            fragments = null;
            fragmentTotalBytes = 0;
            void handleOneBotJsonText(full.toString('utf8'));
          }
        }
      }
    }

    if (buf.length > 0) {
      drainFrames();
    }

    socket.on('data', (chunk) => {
      if (buf.length + chunk.length > MAX_WS_PAYLOAD_BYTES + 65536) {
        closeWithProtocolCode(1009);
        socket.destroy();
        return;
      }
      buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
      drainFrames();
    });

    socket.on('close', () => {
      reverseClients.delete(socket);
    });

    socket.on('error', () => {
      reverseClients.delete(socket);
    });
  }

  function stopReverseServer() {
    return new Promise((resolve) => {
      for (const sock of reverseClients) {
        try {
          sock.destroy();
        } catch {
          // Ignore destroy error
        }
      }
      reverseClients.clear();
      reverseWsListening = false;
      activeReversePort = 0;

      const srv = reverseServer;
      reverseServer = null;
      if (!srv) {
        resolve();
        return;
      }
      try {
        srv.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }

  function startReverseServerIfEnabled(gen) {
    return new Promise((resolve) => {
      const cfg = readOneBotConfig();
      if (!started || !cfg.enabled || !cfg.reverseWsEnabled) {
        resolve();
        return;
      }

      const srv = http.createServer((_req, res) => {
        res.writeHead(426, {
          'Content-Type': 'text/plain; charset=utf-8',
          Upgrade: 'websocket',
        });
        res.end('Upgrade Required: use ws://127.0.0.1:<port>/onebot/v11/ws');
      });

      srv.on('upgrade', (req, socket, head) => {
        let parsedUrl;
        try {
          parsedUrl = new URL(req.url || '/', 'http://127.0.0.1');
        } catch {
          socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }

        const cleanPath = parsedUrl.pathname.replace(/\/+$/, '') || '/';
        const allowedPaths = new Set([
          '/onebot/v11/ws',
          '/onebot/v11/ws/universal',
          '/onebot/v11/ws/event',
        ]);
        if (!allowedPaths.has(cleanPath)) {
          socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }

        const latestCfg = readOneBotConfig();
        if (!verifyReverseWsAuth(req, parsedUrl, latestCfg.accessToken)) {
          lastError = '反向 WebSocket 鉴权失败 (401 Unauthorized)';
          socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }

        const secKey = String(req.headers['sec-websocket-key'] ?? '').trim();
        const upgradeHeader = String(req.headers['upgrade'] ?? '').toLowerCase();
        if (!secKey || upgradeHeader !== 'websocket') {
          socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }

        const acceptKey = crypto
          .createHash('sha1')
          .update(secKey + WS_GUID)
          .digest('base64');

        socket.write(
          [
            'HTTP/1.1 101 Switching Protocols',
            'Upgrade: websocket',
            'Connection: Upgrade',
            `Sec-WebSocket-Accept: ${acceptKey}`,
            '\r\n',
          ].join('\r\n')
        );

        attachReverseWsSocket(req, socket, head);
      });

      srv.on('error', (err) => {
        if (reverseServer === srv) {
          reverseWsListening = false;
          lastError = `反向 WS 服务启动失败 (127.0.0.1:${cfg.reverseWsPort}): ${err?.message || String(err)}`;
        }
        resolve();
      });

      reverseServer = srv;
      srv.listen(cfg.reverseWsPort, '127.0.0.1', () => {
        if (gen !== generation || reverseServer !== srv) {
          try {
            srv.close();
          } catch {}
          resolve();
          return;
        }
        const addr = srv.address();
        activeReversePort = typeof addr === 'object' && addr ? addr.port : cfg.reverseWsPort;
        reverseWsListening = true;
        resolve();
      });
    });
  }

  async function start() {
    generation += 1;
    const gen = generation;
    started = true;
    backoffMs = initialBackoffMs;
    stopFastProbe();
    closeForwardWs();
    await stopReverseServer();
    if (!started || gen !== generation) return;
    connectForwardWs(gen);
    await startReverseServerIfEnabled(gen);
  }

  async function stop() {
    generation += 1;
    started = false;
    stopFastProbe();
    closeForwardWs();
    wsState = 'disconnected';
    await stopReverseServer();
  }

  async function reconnect() {
    if (!started) {
      await start();
      return;
    }
    generation += 1;
    const gen = generation;
    backoffMs = initialBackoffMs;
    stopFastProbe();
    closeForwardWs();
    await stopReverseServer();
    if (!started || gen !== generation) return;
    connectForwardWs(gen);
    await startReverseServerIfEnabled(gen);
    // Keep fast-probing when forward WS is enabled and still awaiting NapCat adapter bind
    if (started && gen === generation && !wsConnected) {
      triggerFastReconnect();
    }
  }

  function getStatus() {
    const cfg = readOneBotConfig();
    return {
      wsConnected,
      wsState,
      reverseWsListening,
      reverseWsPort: activeReversePort || cfg.reverseWsPort,
      reverseWsClients: reverseClients.size,
      loginUser,
      lastEventTs,
      lastError,
      receivedCount,
    };
  }

  async function probeWsOnce(cfg) {
    const targetUrl = buildWsUrlWithToken(cfg.wsUrl, cfg.accessToken);
    return new Promise((resolve) => {
      let settled = false;
      let discoveredUser = '';
      let ws;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (ws) {
          try {
            ws.close(1000, 'probe_done');
          } catch {}
        }
        resolve(result);
      };

      const timer = setTimeout(() => {
        finish({ ok: false, loginUser: '', error: '正向 WebSocket 连接超时 (5s)' });
      }, 5000);
      timer.unref?.();

      try {
        ws = cfg.accessToken
          ? new WebSocket(targetUrl, { headers: { Authorization: `Bearer ${cfg.accessToken}` } })
          : new WebSocket(targetUrl);
      } catch (err) {
        finish({ ok: false, loginUser: '', error: err?.message || String(err) });
        return;
      }

      ws.addEventListener('open', () => {
        try {
          ws.send(JSON.stringify({ action: 'get_login_info', echo: '__agy_probe__' }));
        } catch {}
        setTimeout(() => {
          finish({ ok: true, loginUser: discoveredUser, error: '' });
        }, 300);
      });

      ws.addEventListener('message', (ev) => {
        decodeWsEventData(ev.data)
          .then((txt) => {
            const parsed = JSON.parse(txt);
            if (parsed?.echo === '__agy_probe__' && parsed?.data) {
              discoveredUser = formatLoginUser(parsed.data);
              finish({ ok: true, loginUser: discoveredUser, error: '' });
            } else if (parsed?.self_id && !discoveredUser) {
              discoveredUser = String(parsed.self_id);
            }
          })
          .catch(() => {});
      });

      ws.addEventListener('error', (ev) => {
        const msg = ev?.error?.message || ev?.message || '正向 WebSocket 握手失败';
        finish({ ok: false, loginUser: '', error: msg });
      });

      ws.addEventListener('close', (ev) => {
        if (!settled) {
          const hint = ev?.code === 1008 || ev?.code === 4001 ? ' (请检查 Access Token)' : '';
          finish({ ok: false, loginUser: '', error: `WebSocket 连接被关闭 (code=${ev?.code ?? 0})${hint}` });
        }
      });
    });
  }

  async function testConnection(overrideOnebotCfg) {
    const cfg = readOneBotConfig(overrideOnebotCfg);
    let httpOk = false;
    let wsOk = false;
    let detectedUser = '';
    let groupCount = 0;
    const errors = [];

    if (!cfg.httpUrl && !cfg.wsUrl && !cfg.reverseWsEnabled) {
      return {
        ok: false,
        httpOk: false,
        wsOk: false,
        loginUser: '',
        groupCount: 0,
        error: '请至少配置 OneBot HTTP API 地址、正向 WS 地址或开启反向 WS',
      };
    }

    if (cfg.httpUrl) {
      try {
        const loginData = await callOneBotHttp(cfg, '/get_login_info', {});
        detectedUser = formatLoginUser(loginData);
        httpOk = true;
        try {
          const groupData = await callOneBotHttp(cfg, '/get_group_list', {});
          if (Array.isArray(groupData)) {
            groupCount = groupData.length;
          }
        } catch {
          // Keep httpOk=true if get_login_info succeeded
        }
      } catch (err) {
        errors.push(err?.message || String(err));
      }
    }

    if (cfg.wsUrl) {
      try {
        const probe = await probeWsOnce(cfg);
        wsOk = probe.ok;
        if (probe.loginUser && !detectedUser) {
          detectedUser = probe.loginUser;
        }
        if (!probe.ok && probe.error) {
          errors.push(probe.error);
        }
      } catch (err) {
        errors.push(err?.message || String(err));
      }
    } else if (cfg.reverseWsEnabled) {
      wsOk = reverseWsListening && reverseClients.size > 0;
      if (!reverseWsListening) {
        errors.push('反向 WebSocket 服务尚未监听');
      } else if (reverseClients.size === 0 && !httpOk) {
        errors.push(`反向 WS 已监听 127.0.0.1:${activeReversePort || cfg.reverseWsPort}，等待 OneBot 客户端连入`);
      }
    }

    if (detectedUser && !overrideOnebotCfg) {
      loginUser = detectedUser;
    } else if (!detectedUser && loginUser) {
      detectedUser = loginUser;
    }

    const ok = Boolean(httpOk || wsOk);
    if (wsOk && started && !wsConnected) {
      const activeCfg = readOneBotConfig();
      if (!overrideOnebotCfg || cfg.wsUrl === activeCfg.wsUrl) {
        stopFastProbe();
        backoffMs = initialBackoffMs;
        clearReconnectTimer();
        connectForwardWs(generation);
      }
    }
    return {
      ok,
      httpOk,
      wsOk,
      loginUser: detectedUser,
      groupCount,
      error: errors.join('；'),
    };
  }

  async function fetchGroupList(overrideOnebotCfg) {
    const cfg = readOneBotConfig(overrideOnebotCfg);
    try {
      const data = await callOneBotHttp(cfg, '/get_group_list', {});
      const list = Array.isArray(data) ? data : [];
      const groups = [];
      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        const gid = String(raw.group_id ?? raw.groupId ?? '').trim();
        if (!gid) continue;
        const grp = {
          groupId: gid,
          name: String(raw.group_name ?? raw.name ?? gid).trim(),
          memberCount: Math.max(0, Math.trunc(Number(raw.member_count ?? raw.memberCount ?? 0) || 0)),
        };
        groups.push(grp);
        if (typeof onGroupDiscovered === 'function') {
          try {
            await onGroupDiscovered(grp);
          } catch {
            // Ignore callback error
          }
        }
      }
      return { ok: true, groups, error: '' };
    } catch (err) {
      const msg = err?.message || String(err);
      lastError = msg;
      return { ok: false, groups: [], error: msg };
    }
  }

  async function fetchGroupHistory(groupId, count = 80) {
    const gid = String(groupId ?? '').trim();
    if (!gid) {
      return { ok: false, fetched: 0, inserted: 0, dealHits: 0, error: '群号不能为空' };
    }
    const safeCount = Math.min(200, Math.max(1, Math.trunc(Number(count) || 80)));
    const cfg = readOneBotConfig();

    try {
      const groupParam = /^\d{4,15}$/.test(gid) && Number.isSafeInteger(Number(gid))
        ? Number(gid)
        : gid;
      const data = await callOneBotHttp(cfg, '/get_group_msg_history', {
        group_id: groupParam,
        count: safeCount,
      });

      const rawList = Array.isArray(data?.messages)
        ? data.messages
        : Array.isArray(data)
          ? data
          : [];

      let fetched = 0;
      let inserted = 0;
      let dealHits = 0;

      for (const item of rawList) {
        if (!item || typeof item !== 'object') continue;
        fetched += 1;
        const ev = {
          ...item,
          post_type: 'message',
          message_type: 'group',
          group_id: item.group_id ?? gid,
        };
        const payload = buildMessagePayload(ev, cfg.settings);
        if (payload.isDeal) {
          dealHits += 1;
        }
        if (typeof onGroupMessage === 'function') {
          const res = await onGroupMessage(payload);
          if (res === true || (res && typeof res === 'object' && res.inserted === true)) {
            inserted += 1;
          }
        }
      }

      return { ok: true, fetched, inserted, dealHits, error: '' };
    } catch (err) {
      const msg = err?.message || String(err);
      lastError = msg;
      return { ok: false, fetched: 0, inserted: 0, dealHits: 0, error: msg };
    }
  }

  return {
    start,
    stop,
    reconnect,
    triggerFastReconnect,
    getStatus,
    testConnection,
    fetchGroupList,
    fetchGroupHistory,
  };
}
