import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createDigestStore } from '../sidecars/qq_digest/store.mjs';

function makeTempDb(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-qq-digest-store-'));
  const dbPath = path.join(dir, 'messages.db');
  const store = createDigestStore(dbPath);
  t.after(() => {
    try {
      store.close();
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, dbPath, store };
}

test('store: deduplicates messages by messageId and fallback tuple', (t) => {
  const { store } = makeTempDb(t);
  const now = Date.now();

  const r1 = store.insertMessage({
    groupId: '123456789',
    groupName: 'Test Group',
    messageId: 'msg-001',
    senderId: '10001',
    senderName: 'Alice',
    cleanText: 'Limited deal https://example.com/deal',
    urls: ['https://example.com/deal'],
    isDeal: true,
    dealTags: ['链接分享'],
    timestampMs: now - 5000,
  });
  assert.equal(r1.inserted, true);

  const rDupId = store.insertMessage({
    groupId: '123456789',
    groupName: 'Test Group',
    messageId: 'msg-001',
    senderId: '10001',
    senderName: 'Alice',
    cleanText: 'Limited deal https://example.com/deal',
    timestampMs: now - 5000,
  });
  assert.equal(rDupId.inserted, false);

  const rNoId1 = store.insertMessage({
    groupId: '123456789',
    senderId: '10002',
    cleanText: 'Same message without id',
    timestampMs: now - 3000,
  });
  const rNoId2 = store.insertMessage({
    groupId: '123456789',
    senderId: '10002',
    cleanText: 'Same message without id',
    timestampMs: now - 3000,
  });
  assert.equal(rNoId1.inserted, true);
  assert.equal(rNoId2.inserted, false);
});

test('store: LIKE wildcard escaping in listDeals prevents false matches', (t) => {
  const { store } = makeTempDb(t);
  const now = Date.now();

  store.insertMessage({
    groupId: '123456789',
    groupName: 'Deal Group',
    messageId: 'm1',
    senderId: '10001',
    senderName: 'Bob',
    cleanText: 'Save 50% with coupon code',
    isDeal: true,
    dealTags: ['优惠券'],
    timestampMs: now - 2000,
  });
  store.insertMessage({
    groupId: '123456789',
    groupName: 'Deal Group',
    messageId: 'm2',
    senderId: '10002',
    senderName: 'Carol',
    cleanText: 'Open source tool release v2.0',
    isDeal: true,
    dealTags: ['开源'],
    timestampMs: now - 1000,
  });

  const pctMatches = store.listDeals({ query: '50%' });
  assert.equal(pctMatches.total, 1);
  assert.equal(pctMatches.items[0].senderName, 'Bob');

  const underscoreMatches = store.listDeals({ query: '_' });
  assert.equal(underscoreMatches.total, 0);
});

test('store: digest lifecycle, retention pruning, and clearMessages', (t) => {
  const { store } = makeTempDb(t);
  const now = Date.now();

  store.upsertGroup({ groupId: '123456789', name: 'Tech Group', memberCount: 42 });
  store.upsertGroup({ groupId: '123456789', name: 'Tech Group Renamed' });
  const groups = store.listGroups();
  assert.equal(groups.length, 1);
  assert.equal(groups[0].name, 'Tech Group Renamed');
  assert.equal(groups[0].memberCount, 42);

  store.insertMessage({
    groupId: '123456789',
    messageId: 'old-1',
    senderId: '1',
    cleanText: 'Old message from 30 days ago',
    timestampMs: now - 30 * 86_400_000,
  });
  store.insertMessage({
    groupId: '123456789',
    messageId: 'new-1',
    senderId: '2',
    cleanText: 'Fresh message today',
    timestampMs: now - 60_000,
  });

  const pruned = store.pruneOld(14);
  assert.equal(pruned.deletedMessages, 1);

  const windowMsgs = store.getMessagesWindow({ groupId: '123456789', sinceMs: 0, untilMs: now + 1000 });
  assert.equal(windowMsgs.length, 1);
  assert.equal(windowMsgs[0].cleanText, 'Fresh message today');

  const d1 = store.saveDigest({
    groupId: '123456789',
    groupName: 'Tech Group Renamed',
    sinceMs: now - 3600_000,
    untilMs: now - 10_000,
    messageCount: 1,
    markdown: '### Summary\n- item',
    status: 'ok',
  });
  assert.ok(d1.id > 0);
  assert.equal(store.getLastDigestUntilMs('123456789'), now - 10_000);

  const list = store.listDigests({ groupId: '123456789' });
  assert.equal(list.total, 1);
  assert.equal(store.deleteDigest(d1.id).deleted, true);
  assert.equal(store.listDigests({ groupId: '123456789' }).total, 0);

  const cleared = store.clearMessages({ groupId: '123456789' });
  assert.equal(cleared.deleted, 1);
  assert.equal(store.getStats().totalMessages, 0);
});
