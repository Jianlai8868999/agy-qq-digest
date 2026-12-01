import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createDigestStore } from '../sidecars/qq_digest/store.mjs';
import { createDigestScheduler, normalizeChatCompletionsUrl } from '../sidecars/qq_digest/summarizer.mjs';

function startMockLlmServer(t, handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const raw = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {}
      handler(req, res, body);
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      t.after(() => new Promise((r) => server.close(() => r())));
      resolve(`http://127.0.0.1:${addr.port}/v1`);
    });
    server.on('error', reject);
  });
}

test('summarizer: normalizeChatCompletionsUrl handles variants and rejects bad schemes', () => {
  assert.equal(normalizeChatCompletionsUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080/v1/chat/completions');
  assert.equal(normalizeChatCompletionsUrl('https://api.example.com/v1/'), 'https://api.example.com/v1/chat/completions');
  assert.equal(
    normalizeChatCompletionsUrl('https://api.example.com/custom/chat/completions'),
    'https://api.example.com/custom/chat/completions'
  );
  assert.throws(() => normalizeChatCompletionsUrl(''), /不能为空/);
  assert.throws(() => normalizeChatCompletionsUrl('ftp://example.com'), /仅支持/);
});

test('summarizer: strips <think> tags, forwards reasoning_effort, and increments digest window', async (t) => {
  const requests = [];
  const baseUrl = await startMockLlmServer(t, (_req, res, body) => {
    requests.push(body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      model: body?.model || 'mock-model',
      choices: [
        {
          message: {
            content: '<think>internal reasoning</think>\n### 🎁 羊毛与福利\n- 测试优惠 https://example.com\n### 💡 高价值干货与工具\n- 本时段暂无相关内容\n### 💬 群友吹水与热聊速览\n- **测试话题**：讨论一切正常\n### ⏭️ 统计与噪音过滤\n- 有效消息 1 条',
          },
        },
      ],
    }));
  });

  const store = createDigestStore(':memory:');
  t.after(() => store.close());

  const now = Date.now();
  store.insertMessage({
    groupId: '123456789',
    groupName: 'Example Group',
    messageId: 'm-1',
    senderId: '10001',
    senderName: 'Alice',
    cleanText: 'Check out this open source release https://example.com',
    urls: ['https://example.com'],
    isDeal: true,
    dealTags: ['开源', '链接分享'],
    timestampMs: now - 10_000,
  });

  const settings = {
    llm: { baseUrl, apiKey: 'test-key', model: 'mock-gpt', reasoningEffort: 'high', focusPrompt: 'Focus on OSS' },
    schedule: { enabled: false, mode: 'interval', intervalMinutes: 60, minMessages: 1, lookbackMinutes: 120, retentionDays: 14 },
    groups: [{ groupId: '123456789', name: 'Example Group', enabled: true }],
  };

  const scheduler = createDigestScheduler({ getSettings: () => settings, store });
  const run1 = await scheduler.runDigestNow({ groupId: 'all' });
  assert.equal(run1.ok, true);
  assert.equal(run1.generatedCount, 1);
  assert.equal(run1.digests[0].markdown.includes('<think>'), false);
  assert.equal(requests[0].reasoning_effort, 'high');

  const testRes = await scheduler.testLlm();
  assert.equal(testRes.ok, true);
  assert.equal(testRes.model, 'mock-gpt');

  // Second run without new messages should incrementally skip the group
  const run2 = await scheduler.runDigestNow({ groupId: 'all' });
  assert.equal(run2.ok, true);
  assert.equal(run2.generatedCount, 0);
  assert.equal(run2.skippedGroups.length, 1);
});

test('summarizer: map-reduce chunking activates when transcript exceeds single-prompt threshold', async (t) => {
  let callCount = 0;
  const baseUrl = await startMockLlmServer(t, (_req, res) => {
    callCount += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      model: 'mock-mr',
      choices: [{ message: { content: `Chunk or merged output #${callCount}` } }],
    }));
  });

  const store = createDigestStore(':memory:');
  t.after(() => store.close());

  const now = Date.now();
  const longText = 'A'.repeat(1800);
  for (let i = 0; i < 20; i += 1) {
    store.insertMessage({
      groupId: '123456789',
      messageId: `mr-${i}`,
      senderId: String(100 + i),
      senderName: `User${i}`,
      cleanText: `Message ${i}: ${longText}`,
      timestampMs: now - (20 - i) * 1000,
    });
  }

  const scheduler = createDigestScheduler({
    getSettings: () => ({
      llm: { baseUrl, apiKey: '', model: 'mock-mr' },
      schedule: { enabled: false, minMessages: 1, lookbackMinutes: 60 },
      groups: [{ groupId: '123456789', name: 'Long Group', enabled: true }],
    }),
    store,
  });

  const res = await scheduler.runDigestNow({ groupId: '123456789' });
  assert.equal(res.ok, true);
  assert.equal(res.generatedCount, 1);
  assert.ok(callCount >= 3, `Expected map-reduce >= 3 LLM calls, got ${callCount}`);
});
