import { parseOneBotMessage } from './onebot.mjs';

const MAX_SINGLE_PROMPT_CHARS = 28_000;
const CHUNK_TARGET_CHARS = 24_000;
const MAX_SINGLE_MESSAGE_CHARS = 4_000;
const LLM_TIMEOUT_MS = 180_000;
const TEST_LLM_TIMEOUT_MS = 30_000;

export function normalizeChatCompletionsUrl(baseUrl) {
  const raw = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  if (!raw) {
    throw new Error('模型接口 Base URL 不能为空');
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`模型接口 Base URL 格式无效: ${raw}`);
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('模型接口 Base URL 仅支持 http:// 或 https:// 协议');
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(cleanPath)) {
    parsed.pathname = cleanPath;
  } else if (!cleanPath || cleanPath === '/') {
    parsed.pathname = '/v1/chat/completions';
  } else {
    parsed.pathname = `${cleanPath}/chat/completions`;
  }

  return parsed.toString();
}

function stripReasoningBlocks(text) {
  if (typeof text !== 'string' || !text) return '';
  const stripped = text.replace(/<think>[\s\S]*?<\/think>/gi, '').trim();
  return stripped || text.trim();
}

function extractChatContent(payload) {
  const choice = Array.isArray(payload?.choices) ? payload.choices[0] : null;
  if (!choice) {
    if (typeof payload?.output_text === 'string' && payload.output_text.trim()) {
      return stripReasoningBlocks(payload.output_text);
    }
    return '';
  }

  const msg = choice.message ?? choice.delta ?? choice;
  const content = msg?.content ?? choice.text ?? '';
  if (typeof content === 'string') {
    return stripReasoningBlocks(content);
  }
  if (Array.isArray(content)) {
    const joined = content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object' && part.type !== 'thinking') {
          return String(part.text ?? part.content ?? '');
        }
        return '';
      })
      .join('');
    return stripReasoningBlocks(joined);
  }
  return '';
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatLocalTimeHm(tsMs) {
  const d = new Date(tsMs);
  if (Number.isNaN(d.getTime())) return '--:--';
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function formatRangeLabel(sinceMs, untilMs) {
  return `${formatLocalTimeHm(sinceMs)} ~ ${formatLocalTimeHm(untilMs)}`;
}

function parseDailyTimeHm(raw) {
  const s = typeof raw === 'string' ? raw.trim() : '';
  const m = s.match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return { hh: 21, mm: 0 };
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return { hh: 21, mm: 0 };
  }
  return { hh, mm };
}

function computeNextDailyRunMs(dailyTimeStr, nowMs = Date.now()) {
  const { hh, mm } = parseDailyTimeHm(dailyTimeStr);
  const next = new Date(nowMs);
  next.setHours(hh, mm, 0, 0);
  if (next.getTime() <= nowMs + 1000) {
    next.setDate(next.getDate() + 1);
  }
  return next.getTime();
}

function formatMessageLine(msg) {
  const timeStr = formatLocalTimeHm(msg.timestampMs);
  const sender = String(msg.senderName || msg.senderId || '群友').replace(/[\r\n]+/g, ' ').trim();
  const tagBadge = Array.isArray(msg.dealTags) && msg.dealTags.length > 0
    ? ` [命中:${msg.dealTags.join('/')}]`
    : '';
  let body = String(msg.cleanText || '').trim();
  if (body.length > MAX_SINGLE_MESSAGE_CHARS) {
    body = `${body.slice(0, MAX_SINGLE_MESSAGE_CHARS)}...[长消息截断]`;
  }
  const missingUrls = Array.isArray(msg.urls)
    ? msg.urls.filter((u) => u && !body.includes(u))
    : [];
  const urlSuffix = missingUrls.length > 0 ? ` 链接: ${missingUrls.join(' ')}` : '';
  return `[${timeStr}] ${sender}${tagBadge}: ${body}${urlSuffix}`;
}

function splitLinesIntoChunks(lines, maxChars = CHUNK_TARGET_CHARS) {
  const chunks = [];
  let current = [];
  let currentLen = 0;

  for (const line of lines) {
    const lineLen = line.length + 1;
    if (current.length > 0 && currentLen + lineLen > maxChars) {
      chunks.push(current.join('\n'));
      current = [line];
      currentLen = lineLen;
    } else {
      current.push(line);
      currentLen += lineLen;
    }
  }
  if (current.length > 0) {
    chunks.push(current.join('\n'));
  }
  return chunks;
}

function buildFinalSystemPrompt(focusPrompt = '') {
  const extra = String(focusPrompt ?? '').trim();
  const lines = [
    '你是专业的中文 QQ 群聊信息提炼、吹水速览与羊毛雷达助手。请根据提供的真实群聊记录，输出结构清晰、紧凑准确的中文 Markdown 日报。',
    '',
    '必须严格按以下 4 个三级标题顺序输出（标题文字与 Emoji 保持完全一致）：',
    '### 🎁 羊毛与福利',
    '### 💡 高价值干货与工具',
    '### 💬 群友吹水与热聊速览',
    '### ⏭️ 统计与噪音过滤',
    '',
    '核心铁律（必须遵守）：',
    '1. 严禁编造或猜测群里未出现过的链接、价格、优惠券码、活动时间或发言结论！',
    '2. 凡是群友真实发出的有价值链接（http:// 或 https://），必须在对应条目中原样完整保留，方便直接点击。',
    '3. 若「🎁 羊毛与福利」或「💡 高价值干货与工具」在本时段确实没有相关内容，请在该标题下直接写“- 本时段暂无相关内容”，绝不凑数。',
    '4. 「💬 群友吹水与热聊速览」板块必须始终总结群友聊天内容，绝不能空白或只写“仅零星闲聊/未形成有效信息”。即使本时段没有任何羊毛或技术干货，也必须把群友的闲聊、吹水、吐槽、玩梗、吃瓜或讨论按话题归类成 2~8 条精炼要点（`- **话题主题**：简述前因后果、主要吐槽/玩梗/观点或结论（涉及群友：xxx）`），让用户不用进 QQ 翻记录就能快速掌握大家在聊什么。',
    '5. 在「### ⏭️ 统计与噪音过滤」中如实列出传入的有效消息条数、参与人数、羊毛/干货信号命中数及已过滤的水群噪音条数。',
  ];
  if (extra) {
    lines.push('', `用户额外重点关注方向：${extra}`);
  }
  return lines.join('\n');
}

function extractEnabledGroupsFromSettings(settings) {
  const raw = settings?.groups ?? settings?.watchedGroups ?? [];
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const g of raw) {
    if (!g) continue;
    if (typeof g === 'string' || typeof g === 'number') {
      const gid = String(g).trim();
      if (gid && !seen.has(gid)) {
        seen.add(gid);
        out.push({ groupId: gid, name: gid, enabled: true });
      }
      continue;
    }
    if (typeof g === 'object') {
      const gid = String(g.groupId ?? g.group_id ?? g.id ?? '').trim();
      if (!gid || seen.has(gid)) continue;
      seen.add(gid);
      out.push({
        groupId: gid,
        name: String(g.remark || g.name || g.groupName || '').trim(),
        enabled: g.enabled !== false,
      });
    }
  }
  return out;
}

export function createDigestScheduler({ getSettings, store } = {}) {
  let running = false;
  let started = false;
  let scheduled = false;
  let timer = null;
  let nextRunAt = null;
  let lastRunAt = null;
  let lastError = '';

  function readSettingsSafe() {
    const s = (typeof getSettings === 'function' ? getSettings() : null) || {};
    const llm = s.llm && typeof s.llm === 'object' ? s.llm : {};
    const schedule = s.schedule && typeof s.schedule === 'object' ? s.schedule : {};

    const intervalMinutes = Math.max(5, Math.trunc(Number(schedule.intervalMinutes) || 60));
    const minMessages = Math.max(1, Math.trunc(Number(schedule.minMessages) || 8));
    const lookbackMinutes = Math.max(5, Math.trunc(Number(schedule.lookbackMinutes) || 360));
    const retentionDays = Math.max(
      1,
      Math.trunc(Number(schedule.retentionDays ?? s.retentionDays) || 14)
    );

    return {
      raw: s,
      llm: {
        baseUrl: String(llm.baseUrl ?? '').trim(),
        apiKey: String(llm.apiKey ?? '').trim(),
        model: String(llm.model ?? '').trim(),
        reasoningEffort: String(llm.reasoningEffort ?? llm.reasoning_effort ?? '').trim().toLowerCase(),
        focusPrompt: String(
          llm.focusPrompt ?? llm.customPrompt ?? llm.extraPrompt ?? s.focusPrompt ?? ''
        ).trim(),
      },
      schedule: {
        enabled: Boolean(schedule.enabled),
        mode: schedule.mode === 'daily' ? 'daily' : 'interval',
        intervalMinutes,
        dailyTime: String(schedule.dailyTime ?? schedule.time ?? '21:00').trim(),
        minMessages,
        lookbackMinutes,
        retentionDays,
      },
      groups: extractEnabledGroupsFromSettings(s),
    };
  }

  async function requestChatCompletion(llmCfg, messages, { timeoutMs = LLM_TIMEOUT_MS, maxTokens } = {}) {
    const endpoint = normalizeChatCompletionsUrl(llmCfg.baseUrl);
    const model = String(llmCfg.model ?? '').trim();
    if (!model) {
      throw new Error('模型名称 (Model) 不能为空');
    }

    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (llmCfg.apiKey) {
      headers.Authorization = `Bearer ${llmCfg.apiKey}`;
    }

    const body = {
      model,
      messages,
      temperature: 0.2,
      stream: false,
    };
    const effort = String(llmCfg.reasoningEffort ?? llmCfg.reasoning_effort ?? '').trim().toLowerCase();
    if (effort && ['low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) {
      body.reasoning_effort = effort;
    }
    if (Number.isFinite(maxTokens) && maxTokens > 0) {
      body.max_tokens = Math.trunc(maxTokens);
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });

    const rawText = await res.text();
    let data = null;
    try {
      data = rawText ? JSON.parse(rawText) : null;
    } catch {
      data = null;
    }

    if (!res.ok) {
      const apiErr =
        data?.error?.message ||
        (typeof data?.error === 'string' ? data.error : '') ||
        data?.message ||
        rawText.slice(0, 200) ||
        `HTTP ${res.status}`;
      throw new Error(`模型接口请求失败 (${res.status}): ${apiErr}`);
    }

    const content = extractChatContent(data);
    if (!content) {
      throw new Error('模型接口返回内容为空，请检查模型名称与网关兼容性');
    }

    return {
      content,
      resolvedModel: String(data?.model || model),
    };
  }

  async function summarizeGroupTranscript({
    llmCfg,
    groupName,
    groupId,
    sinceMs,
    untilMs,
    lines,
    messageCount,
    participantCount,
    dealCount,
    skippedNoiseCount,
  }) {
    const rangeStr = formatRangeLabel(sinceMs, untilMs);
    const statsHeader = [
      `群聊名称：${groupName} (${groupId})`,
      `统计时段：${rangeStr}`,
      `有效消息：${messageCount} 条 | 参与发言：${participantCount} 人 | 命中羊毛/干货信号：${dealCount} 条 | 已过滤水群噪音：${skippedNoiseCount} 条`,
    ].join('\n');

    const fullTranscript = lines.join('\n');
    const systemPrompt = buildFinalSystemPrompt(llmCfg.focusPrompt);

    if (fullTranscript.length <= MAX_SINGLE_PROMPT_CHARS) {
      const userPrompt = `${statsHeader}\n\n以下是按时间排序的群聊记录原文：\n---\n${fullTranscript}\n---\n请严格基于以上真实记录生成 4 段结构化日报。`;
      return requestChatCompletion(llmCfg, [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ]);
    }

    const chunks = splitLinesIntoChunks(lines, CHUNK_TARGET_CHARS);
    const partialNotes = [];

    for (let i = 0; i < chunks.length; i += 1) {
      const chunkSys = [
        '你是严谨的群聊分段信息提取助手。请提取当前分片中的所有：',
        '1) 羊毛/优惠/神价/福利（原样保留所有价格、条件与 http/https 链接）；',
        '2) 技术干货/开源项目/工具/文档分享（原样保留所有链接）；',
        '3) 群友吹水、闲聊、吐槽、吃瓜与讨论的主要话题（即使没有羊毛或技术干货，也要按话题简述大家在聊什么、主要观点/玩梗及参与群友）。',
        '严禁编造任何未出现的链接或事实，输出紧凑的中文要点。',
      ].join('\n');

      const chunkUser = `${statsHeader}\n当前为第 ${i + 1} / ${chunks.length} 段记录：\n---\n${chunks[i]}\n---`;
      const stepRes = await requestChatCompletion(llmCfg, [
        { role: 'system', content: chunkSys },
        { role: 'user', content: chunkUser },
      ]);
      partialNotes.push(`【第 ${i + 1}/${chunks.length} 段提炼】\n${stepRes.content}`);
    }

    const mergeUserPrompt = [
      statsHeader,
      '',
      `原始聊天记录较长，已分为 ${chunks.length} 段完成初步提炼，各段要点如下：`,
      '---',
      partialNotes.join('\n\n'),
      '---',
      '请将以上各段真实提炼结果去重合并，生成最终的 4 段结构化中文 Markdown 日报（原样保留所有真实 URL，即使无羊毛/干货也必须在第三板块按话题总结群友吹水与热聊内容，严禁编造）。',
    ].join('\n');

    return requestChatCompletion(llmCfg, [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: mergeUserPrompt },
    ]);
  }

  function resolveLastDigestUntil(groupId) {
    if (typeof store?.getLastDigestUntilMs === 'function') {
      return store.getLastDigestUntilMs(groupId);
    }
    if (typeof store?.listDigests === 'function') {
      const res = store.listDigests({ groupId, limit: 15, offset: 0 });
      const items = Array.isArray(res?.items) ? res.items : [];
      const found = items.find((d) => d.status === 'ok' && Number(d.untilMs) > 0);
      return found ? Number(found.untilMs) : null;
    }
    return null;
  }

  function resolveTargetGroups(cfg, requestedGroupId) {
    const reqGid = String(requestedGroupId ?? 'all').trim();
    const dbGroups = typeof store?.listGroups === 'function' ? store.listGroups() : [];
    const dbNameMap = new Map(dbGroups.map((g) => [String(g.groupId), String(g.name || '')]));

    if (reqGid && reqGid !== 'all') {
      const matched = cfg.groups.find((g) => g.groupId === reqGid);
      const name = matched?.name || dbNameMap.get(reqGid) || `群 ${reqGid}`;
      return [{ groupId: reqGid, name }];
    }

    return cfg.groups
      .filter((g) => g.enabled)
      .map((g) => ({
        groupId: g.groupId,
        name: g.name || dbNameMap.get(g.groupId) || `群 ${g.groupId}`,
      }));
  }

  async function runDigestNow({ groupId = 'all', lookbackMinutes } = {}, internalOpts = {}) {
    if (running) {
      return { ok: false, error: '已有汇总任务正在运行' };
    }

    running = true;
    const isScheduled = Boolean(internalOpts?.isScheduled);
    const reqGroupId = String(groupId ?? 'all').trim() || 'all';

    try {
      const cfg = readSettingsSafe();

      try {
        store?.pruneOld?.(cfg.schedule.retentionDays);
      } catch {
        // Ignore prune error
      }

      if (!cfg.llm.baseUrl || !cfg.llm.model) {
        const msg = '请先在「连接与模型」中配置模型接口 Base URL 与 Model 名称';
        lastError = msg;
        return {
          ok: false,
          error: msg,
          digests: [],
          skippedGroups: [],
          errors: [msg],
        };
      }

      try {
        normalizeChatCompletionsUrl(cfg.llm.baseUrl);
      } catch (err) {
        const msg = err?.message || String(err);
        lastError = msg;
        return {
          ok: false,
          error: msg,
          digests: [],
          skippedGroups: [],
          errors: [msg],
        };
      }

      const targets = resolveTargetGroups(cfg, reqGroupId);
      if (targets.length === 0) {
        const msg = '尚未启用任何监控群聊，请先在「指定群聊」中添加并开启群聊';
        return {
          ok: false,
          error: msg,
          digests: [],
          skippedGroups: [],
          errors: [msg],
        };
      }

      const minRequired = !isScheduled ? 1 : cfg.schedule.minMessages;
      const hasExplicitLookback =
        lookbackMinutes !== undefined &&
        lookbackMinutes !== null &&
        lookbackMinutes !== '' &&
        Number.isFinite(Number(lookbackMinutes)) &&
        Number(lookbackMinutes) > 0;

      const createdDigests = [];
      const skippedGroups = [];
      const errors = [];
      const nowMs = Date.now();

      for (const target of targets) {
        let sinceMs;
        let usedIncrementalSince = false;
        let prevUntil = null;
        if (hasExplicitLookback) {
          sinceMs = nowMs - Math.max(5, Math.trunc(Number(lookbackMinutes))) * 60_000;
        } else {
          prevUntil = resolveLastDigestUntil(target.groupId);
          if (prevUntil && prevUntil > 0 && prevUntil < nowMs) {
            sinceMs = prevUntil + 1;
            usedIncrementalSince = true;
          } else {
            sinceMs = nowMs - cfg.schedule.lookbackMinutes * 60_000;
          }
        }

        const rawWindow = store.getMessagesWindow({
          groupId: target.groupId,
          sinceMs,
          untilMs: nowMs,
          limit: 1200,
        });

        const validMessages = [];
        let skippedNoiseCount = 0;

        for (const m of rawWindow) {
          const text = String(m.cleanText ?? '').trim();
          if (!text) {
            skippedNoiseCount += 1;
            continue;
          }
          const hasUrls = Array.isArray(m.urls) && m.urls.length > 0;
          if (!m.isDeal && !hasUrls) {
            const check = parseOneBotMessage(text);
            if (check.isNoise) {
              skippedNoiseCount += 1;
              continue;
            }
          }
          validMessages.push(m);
        }

        if (validMessages.length < minRequired) {
          const offlineSuffix = internalOpts?.onebotConnected === false
            ? '（当前 OneBot 未连接，无法接收新消息）'
            : '';
          let reason;
          if (rawWindow.length === 0 && usedIncrementalSince && prevUntil) {
            reason = `自上次日报（截至 ${formatLocalTimeHm(prevUntil)}）后暂无新群聊消息${offlineSuffix}；如需重跑历史记录，可在上方切换「最近 6 小时 / 24 小时」`;
          } else if (rawWindow.length === 0) {
            reason = `所选时段内暂无群聊消息${offlineSuffix}`;
          } else {
            reason = `时段内共 ${rawWindow.length} 条消息，过滤纯表情/水群噪音 ${skippedNoiseCount} 条后有效消息 ${validMessages.length} 条（少于最少汇总阈值 ${minRequired} 条）`;
          }
          skippedGroups.push({
            groupId: target.groupId,
            groupName: target.name,
            messageCount: validMessages.length,
            validCount: validMessages.length,
            skippedNoiseCount,
            minRequired,
            reason,
          });
          continue;
        }

        const participants = new Set();
        let dealCount = 0;
        let maxMsgTs = 0;
        const lines = [];

        for (const m of validMessages) {
          const pKey = String(m.senderId || m.senderName || '').trim();
          if (pKey) participants.add(pKey);
          if (m.isDeal) dealCount += 1;
          if (Number(m.timestampMs) > maxMsgTs) {
            maxMsgTs = Number(m.timestampMs);
          }
          lines.push(formatMessageLine(m));
        }

        const effectiveSinceMs = Math.min(sinceMs, Number(validMessages[0]?.timestampMs ?? sinceMs));
        const effectiveUntilMs = maxMsgTs > 0 ? maxMsgTs : nowMs;
        const title = `${target.name} · 群聊日报 (${formatRangeLabel(effectiveSinceMs, effectiveUntilMs)})`;

        try {
          const { content, resolvedModel } = await summarizeGroupTranscript({
            llmCfg: cfg.llm,
            groupName: target.name,
            groupId: target.groupId,
            sinceMs: effectiveSinceMs,
            untilMs: effectiveUntilMs,
            lines,
            messageCount: validMessages.length,
            participantCount: participants.size,
            dealCount,
            skippedNoiseCount,
          });

          const saved = store.saveDigest({
            groupId: target.groupId,
            groupName: target.name,
            sinceMs: effectiveSinceMs,
            untilMs: effectiveUntilMs,
            messageCount: validMessages.length,
            participantCount: participants.size,
            dealCount,
            skippedNoiseCount,
            model: resolvedModel,
            title,
            markdown: content,
            status: 'ok',
            error: '',
          });

          createdDigests.push({
            id: saved.id,
            groupId: target.groupId,
            groupName: target.name,
            sinceMs: effectiveSinceMs,
            untilMs: effectiveUntilMs,
            messageCount: validMessages.length,
            participantCount: participants.size,
            dealCount,
            skippedNoiseCount,
            model: resolvedModel,
            title,
            markdown: content,
            status: 'ok',
            error: '',
            createdTs: Date.now(),
          });
        } catch (err) {
          const errMsg = err?.message || String(err);
          errors.push(`${target.name}: ${errMsg}`);
          lastError = errMsg;
          try {
            store.saveDigest({
              groupId: target.groupId,
              groupName: target.name,
              sinceMs: effectiveSinceMs,
              untilMs: effectiveUntilMs,
              messageCount: validMessages.length,
              participantCount: participants.size,
              dealCount,
              skippedNoiseCount,
              model: cfg.llm.model,
              title: `${target.name} · 汇总失败`,
              markdown: `### ⚠️ 汇总生成失败\n\n- 错误详情：${errMsg}`,
              status: 'error',
              error: errMsg,
            });
          } catch {
            // Ignore secondary DB save error
          }
        }
      }

      lastRunAt = Date.now();
      if (errors.length === 0) {
        lastError = '';
      }

      const ok = errors.length === 0;
      let message = '';
      if (createdDigests.length > 0) {
        message = `已生成 ${createdDigests.length} 份群聊汇总日报`;
        if (skippedGroups.length > 0) {
          message += `（跳过消息不足群聊 ${skippedGroups.length} 个）`;
        }
      } else if (skippedGroups.length > 0 && errors.length === 0) {
        message = skippedGroups.map((s) => `${s.groupName}: ${s.reason}`).join('；');
      } else if (errors.length > 0) {
        message = errors.join('；');
      }

      return {
        ok,
        generatedCount: createdDigests.length,
        digests: createdDigests,
        skippedGroups,
        errors,
        error: errors[0] || '',
        message,
      };
    } finally {
      running = false;
    }
  }

  async function testLlm(overrideLlmCfg) {
    const baseCfg = readSettingsSafe().llm;
    const merged = overrideLlmCfg && typeof overrideLlmCfg === 'object'
      ? {
          ...baseCfg,
          ...overrideLlmCfg,
          apiKey:
            overrideLlmCfg.apiKey !== undefined
              ? String(overrideLlmCfg.apiKey ?? '').trim()
              : baseCfg.apiKey,
        }
      : baseCfg;

    const modelName = String(merged.model ?? '').trim();
    const t0 = Date.now();

    try {
      if (!merged.baseUrl) {
        throw new Error('请先填写模型接口 Base URL');
      }
      if (!modelName) {
        throw new Error('请先填写模型名称 (Model)');
      }

      const { content, resolvedModel } = await requestChatCompletion(
        merged,
        [
          {
            role: 'user',
            content: '这是一次连通性自检，请直接回复“连接正常”四个字，不要附加多余解释。',
          },
        ],
        { timeoutMs: TEST_LLM_TIMEOUT_MS, maxTokens: 1024 }
      );

      return {
        ok: true,
        model: resolvedModel,
        latencyMs: Date.now() - t0,
        replyPreview: content.replace(/\s+/g, ' ').trim().slice(0, 120),
        error: '',
      };
    } catch (err) {
      return {
        ok: false,
        model: modelName,
        latencyMs: Date.now() - t0,
        replyPreview: '',
        error: err?.message || String(err),
      };
    }
  }

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    scheduled = false;
    nextRunAt = null;
  }

  function resolveLastScheduleAnchorMs(cfg) {
    let maxTs = Number(lastRunAt) || 0;
    if (typeof store?.listDigests === 'function') {
      try {
        const res = store.listDigests({ groupId: 'all', limit: 20, offset: 0 });
        const items = Array.isArray(res?.items) ? res.items : [];
        const enabledIds = new Set(
          (cfg?.groups || []).filter((g) => g.enabled).map((g) => String(g.groupId))
        );
        for (const d of items) {
          if (d.status !== 'ok') continue;
          if (enabledIds.size > 0 && d.groupId && d.groupId !== 'all' && !enabledIds.has(String(d.groupId))) {
            continue;
          }
          const ts = Number(d.createdTs) || 0;
          if (ts > maxTs) maxTs = ts;
        }
      } catch {
        // Ignore transient DB read error
      }
    }
    return maxTs;
  }

  function armNextSchedule() {
    clearTimer();
    if (!started) return;

    const cfg = readSettingsSafe();
    if (!cfg.schedule.enabled) {
      return;
    }

    const now = Date.now();
    let targetTs;
    if (cfg.schedule.mode === 'daily') {
      targetTs = computeNextDailyRunMs(cfg.schedule.dailyTime, now);
    } else {
      const intervalMs = cfg.schedule.intervalMinutes * 60_000;
      const anchorTs = resolveLastScheduleAnchorMs(cfg);
      if (anchorTs > 0) {
        targetTs = Math.max(now + 45_000, anchorTs + intervalMs);
      } else {
        targetTs = now + intervalMs;
      }
    }

    const delayMs = Math.max(1000, targetTs - now);
    scheduled = true;
    nextRunAt = now + delayMs;

    timer = setTimeout(async () => {
      timer = null;
      if (!started) return;
      try {
        const latest = readSettingsSafe();
        try {
          store?.pruneOld?.(latest.schedule.retentionDays);
        } catch {}
        await runDigestNow({ groupId: 'all' }, { isScheduled: true });
      } catch (err) {
        lastError = err?.message || String(err);
      } finally {
        lastRunAt = Date.now();
        if (started) {
          armNextSchedule();
        }
      }
    }, delayMs);
    timer.unref?.();
  }

  function start() {
    started = true;
    try {
      const cfg = readSettingsSafe();
      if (!lastRunAt) {
        const prevTs = resolveLastScheduleAnchorMs(cfg);
        if (prevTs > 0) lastRunAt = prevTs;
      }
      store?.pruneOld?.(cfg.schedule.retentionDays);
    } catch {}
    armNextSchedule();
  }

  function stop() {
    started = false;
    clearTimer();
  }

  function reschedule() {
    if (!started) {
      started = true;
    }
    armNextSchedule();
  }

  function getStatus() {
    return {
      running,
      scheduled,
      nextRunAt,
      lastRunAt,
      lastError,
    };
  }

  return {
    runDigestNow,
    testLlm,
    start,
    stop,
    reschedule,
    getStatus,
  };
}
