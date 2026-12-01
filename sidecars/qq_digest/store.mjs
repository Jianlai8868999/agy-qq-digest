import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function safeJsonArray(raw) {
  if (Array.isArray(raw)) return raw;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch {
    return [];
  }
}

function toStringArrayJson(arr) {
  if (!Array.isArray(arr) || arr.length === 0) return '[]';
  const cleaned = [];
  const seen = new Set();
  for (const item of arr) {
    if (item === null || item === undefined) continue;
    const s = String(item).trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    cleaned.push(s);
  }
  return JSON.stringify(cleaned);
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function escapeLikePattern(input) {
  return String(input).replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function statBytesSafe(filePath) {
  try {
    return fs.existsSync(filePath) ? fs.statSync(filePath).size : 0;
  } catch {
    return 0;
  }
}

export function createDigestStore(dbPath) {
  const resolvedPath = typeof dbPath === 'string' && dbPath.trim() ? dbPath.trim() : ':memory:';
  if (resolvedPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(resolvedPath)), { recursive: true });
  }

  const db = new DatabaseSync(resolvedPath);
  let closed = false;

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS groups (
      group_id TEXT PRIMARY KEY,
      name TEXT,
      member_count INTEGER DEFAULT 0,
      updated_ts INTEGER
    );

    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id TEXT NOT NULL,
      group_name TEXT,
      message_id TEXT,
      sender_id TEXT,
      sender_name TEXT,
      raw_text TEXT,
      clean_text TEXT NOT NULL,
      urls_json TEXT NOT NULL DEFAULT '[]',
      is_deal INTEGER NOT NULL DEFAULT 0,
      deal_tags_json TEXT NOT NULL DEFAULT '[]',
      timestamp_ms INTEGER NOT NULL,
      created_ts INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_messages_group_ts
      ON messages (group_id, timestamp_ms);

    CREATE INDEX IF NOT EXISTS idx_messages_deal_ts
      ON messages (is_deal, timestamp_ms);

    CREATE UNIQUE INDEX IF NOT EXISTS uq_messages_group_msgid
      ON messages (group_id, message_id)
      WHERE message_id IS NOT NULL AND message_id != '';

    CREATE UNIQUE INDEX IF NOT EXISTS uq_messages_group_fallback
      ON messages (group_id, sender_id, timestamp_ms, clean_text)
      WHERE message_id IS NULL OR message_id = '';

    CREATE TABLE IF NOT EXISTS digests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id TEXT NOT NULL,
      group_name TEXT,
      since_ms INTEGER,
      until_ms INTEGER,
      message_count INTEGER,
      participant_count INTEGER,
      deal_count INTEGER,
      skipped_noise_count INTEGER,
      model TEXT,
      title TEXT,
      markdown TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'ok',
      error TEXT,
      created_ts INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_digests_group_created
      ON digests (group_id, created_ts DESC);
  `);

  const stmtInsertMessage = db.prepare(`
    INSERT OR IGNORE INTO messages (
      group_id,
      group_name,
      message_id,
      sender_id,
      sender_name,
      raw_text,
      clean_text,
      urls_json,
      is_deal,
      deal_tags_json,
      timestamp_ms,
      created_ts
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const stmtEnsureGroupOnMsg = db.prepare(`
    INSERT INTO groups (group_id, name, member_count, updated_ts)
    VALUES (?, ?, 0, ?)
    ON CONFLICT(group_id) DO UPDATE SET
      name = CASE
        WHEN excluded.name IS NOT NULL AND excluded.name != '' AND (groups.name IS NULL OR groups.name = '')
        THEN excluded.name
        ELSE groups.name
      END,
      updated_ts = MAX(COALESCE(groups.updated_ts, 0), excluded.updated_ts)
  `);

  const stmtUpsertGroupWithMembers = db.prepare(`
    INSERT INTO groups (group_id, name, member_count, updated_ts)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(group_id) DO UPDATE SET
      name = CASE
        WHEN excluded.name IS NOT NULL AND excluded.name != '' THEN excluded.name
        ELSE groups.name
      END,
      member_count = excluded.member_count,
      updated_ts = excluded.updated_ts
  `);

  const stmtUpsertGroupKeepMembers = db.prepare(`
    INSERT INTO groups (group_id, name, member_count, updated_ts)
    VALUES (?, ?, 0, ?)
    ON CONFLICT(group_id) DO UPDATE SET
      name = CASE
        WHEN excluded.name IS NOT NULL AND excluded.name != '' THEN excluded.name
        ELSE groups.name
      END,
      updated_ts = excluded.updated_ts
  `);

  const stmtListGroups = db.prepare(`
    WITH all_group_ids AS (
      SELECT group_id FROM groups
      UNION
      SELECT DISTINCT group_id FROM messages
    ),
    msg_agg AS (
      SELECT
        group_id,
        MAX(NULLIF(group_name, '')) AS latest_group_name,
        COUNT(id) AS message_count,
        COALESCE(SUM(CASE WHEN is_deal = 1 THEN 1 ELSE 0 END), 0) AS deal_count,
        MAX(timestamp_ms) AS last_message_ts
      FROM messages
      GROUP BY group_id
    )
    SELECT
      ids.group_id AS groupId,
      COALESCE(NULLIF(g.name, ''), ma.latest_group_name, ids.group_id) AS name,
      COALESCE(g.member_count, 0) AS memberCount,
      COALESCE(ma.message_count, 0) AS messageCount,
      COALESCE(ma.deal_count, 0) AS dealCount,
      ma.last_message_ts AS lastMessageTs
    FROM all_group_ids ids
    LEFT JOIN groups g ON g.group_id = ids.group_id
    LEFT JOIN msg_agg ma ON ma.group_id = ids.group_id
    ORDER BY COALESCE(ma.last_message_ts, g.updated_ts, 0) DESC, ids.group_id ASC
  `);

  const stmtWindowByGroup = db.prepare(`
    SELECT * FROM (
      SELECT
        id,
        group_id AS groupId,
        group_name AS groupName,
        sender_id AS senderId,
        sender_name AS senderName,
        clean_text AS cleanText,
        urls_json AS urlsJson,
        is_deal AS isDeal,
        deal_tags_json AS dealTagsJson,
        timestamp_ms AS timestampMs
      FROM messages
      WHERE group_id = ? AND timestamp_ms >= ? AND timestamp_ms <= ?
      ORDER BY timestamp_ms DESC, id DESC
      LIMIT ?
    )
    ORDER BY timestampMs ASC, id ASC
  `);

  const stmtWindowAllGroups = db.prepare(`
    SELECT * FROM (
      SELECT
        id,
        group_id AS groupId,
        group_name AS groupName,
        sender_id AS senderId,
        sender_name AS senderName,
        clean_text AS cleanText,
        urls_json AS urlsJson,
        is_deal AS isDeal,
        deal_tags_json AS dealTagsJson,
        timestamp_ms AS timestampMs
      FROM messages
      WHERE timestamp_ms >= ? AND timestamp_ms <= ?
      ORDER BY timestamp_ms DESC, id DESC
      LIMIT ?
    )
    ORDER BY timestampMs ASC, id ASC
  `);

  const stmtSaveDigest = db.prepare(`
    INSERT INTO digests (
      group_id,
      group_name,
      since_ms,
      until_ms,
      message_count,
      participant_count,
      deal_count,
      skipped_noise_count,
      model,
      title,
      markdown,
      status,
      error,
      created_ts
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const stmtLastOkDigest = db.prepare(`
    SELECT until_ms AS untilMs
    FROM digests
    WHERE group_id = ? AND status = 'ok' AND until_ms IS NOT NULL
    ORDER BY until_ms DESC, id DESC
    LIMIT 1
  `);

  const stmtDeleteDigest = db.prepare(`DELETE FROM digests WHERE id = ?`);
  const stmtClearAllMessages = db.prepare(`DELETE FROM messages`);
  const stmtClearGroupMessages = db.prepare(`DELETE FROM messages WHERE group_id = ?`);
  const stmtPruneMessages = db.prepare(`DELETE FROM messages WHERE timestamp_ms < ?`);

  const stmtCountMessages = db.prepare(`SELECT COUNT(*) AS c FROM messages`);
  const stmtCountDeals = db.prepare(`SELECT COUNT(*) AS c FROM messages WHERE is_deal = 1`);
  const stmtCountDigests = db.prepare(`SELECT COUNT(*) AS c FROM digests`);

  function mapMessageRow(row) {
    return {
      id: Number(row.id),
      groupId: String(row.groupId ?? ''),
      groupName: String(row.groupName ?? ''),
      senderId: String(row.senderId ?? ''),
      senderName: String(row.senderName ?? ''),
      cleanText: String(row.cleanText ?? ''),
      urls: safeJsonArray(row.urlsJson),
      isDeal: Boolean(row.isDeal),
      dealTags: safeJsonArray(row.dealTagsJson),
      timestampMs: Number(row.timestampMs ?? 0),
    };
  }

  function mapDealRow(row) {
    return {
      id: Number(row.id),
      groupId: String(row.groupId ?? ''),
      groupName: String(row.groupName ?? ''),
      senderId: String(row.senderId ?? ''),
      senderName: String(row.senderName ?? ''),
      cleanText: String(row.cleanText ?? ''),
      urls: safeJsonArray(row.urlsJson),
      dealTags: safeJsonArray(row.dealTagsJson),
      timestampMs: Number(row.timestampMs ?? 0),
    };
  }

  function mapDigestRow(row) {
    return {
      id: Number(row.id),
      groupId: String(row.groupId ?? ''),
      groupName: String(row.groupName ?? ''),
      sinceMs: row.sinceMs !== null && row.sinceMs !== undefined ? Number(row.sinceMs) : null,
      untilMs: row.untilMs !== null && row.untilMs !== undefined ? Number(row.untilMs) : null,
      messageCount: Number(row.messageCount ?? 0),
      participantCount: Number(row.participantCount ?? 0),
      dealCount: Number(row.dealCount ?? 0),
      skippedNoiseCount: Number(row.skippedNoiseCount ?? 0),
      model: String(row.model ?? ''),
      title: String(row.title ?? ''),
      markdown: String(row.markdown ?? ''),
      status: String(row.status ?? 'ok'),
      error: String(row.error ?? ''),
      createdTs: Number(row.createdTs ?? 0),
    };
  }

  function insertMessage({
    groupId,
    groupName = '',
    messageId = null,
    senderId = '',
    senderName = '',
    rawText = '',
    cleanText = '',
    urls = [],
    isDeal = false,
    dealTags = [],
    timestampMs = Date.now(),
  } = {}) {
    const gid = String(groupId ?? '').trim();
    if (!gid) {
      return { inserted: false, id: null };
    }
    const gname = String(groupName ?? '').trim();
    const midRaw = messageId !== null && messageId !== undefined ? String(messageId).trim() : '';
    const mid = midRaw.length > 0 ? midRaw : null;
    const sid = String(senderId ?? '').trim();
    const sname = String(senderName ?? '').trim();
    const rtext = rawText !== null && rawText !== undefined ? String(rawText) : '';
    const ctext = cleanText !== null && cleanText !== undefined ? String(cleanText) : '';
    const urlsJson = toStringArrayJson(urls);
    const dealFlag = isDeal ? 1 : 0;
    const dealTagsJson = toStringArrayJson(dealTags);
    const tsMs = Number.isFinite(Number(timestampMs)) && Number(timestampMs) > 0
      ? Math.trunc(Number(timestampMs))
      : Date.now();
    const now = Date.now();

    const res = stmtInsertMessage.run(
      gid,
      gname,
      mid,
      sid,
      sname,
      rtext,
      ctext,
      urlsJson,
      dealFlag,
      dealTagsJson,
      tsMs,
      now
    );

    const inserted = Number(res.changes) > 0;
    if (inserted) {
      stmtEnsureGroupOnMsg.run(gid, gname, now);
    }
    return {
      inserted,
      id: inserted ? Number(res.lastInsertRowid) : null,
    };
  }

  function upsertGroup({ groupId, name = '', memberCount } = {}) {
    const gid = String(groupId ?? '').trim();
    if (!gid) return null;
    const gname = String(name ?? '').trim();
    const now = Date.now();
    if (memberCount !== undefined && memberCount !== null && Number.isFinite(Number(memberCount))) {
      const mc = Math.max(0, Math.trunc(Number(memberCount)));
      stmtUpsertGroupWithMembers.run(gid, gname, mc, now);
      return { groupId: gid, name: gname, memberCount: mc, updatedTs: now };
    }
    stmtUpsertGroupKeepMembers.run(gid, gname, now);
    return { groupId: gid, name: gname, updatedTs: now };
  }

  function listGroups() {
    const rows = stmtListGroups.all();
    return rows.map((row) => ({
      groupId: String(row.groupId ?? ''),
      name: String(row.name ?? ''),
      memberCount: Number(row.memberCount ?? 0),
      messageCount: Number(row.messageCount ?? 0),
      dealCount: Number(row.dealCount ?? 0),
      lastMessageTs: row.lastMessageTs !== null && row.lastMessageTs !== undefined
        ? Number(row.lastMessageTs)
        : null,
    }));
  }

  function listDeals({ groupId = 'all', query = '', limit = 60, offset = 0 } = {}) {
    const gid = String(groupId ?? 'all').trim();
    const q = String(query ?? '').trim();
    const safeLimit = clampInt(limit, 1, 500, 60);
    const safeOffset = clampInt(offset, 0, 1_000_000, 0);

    const clauses = ['is_deal = 1'];
    const params = [];

    if (gid && gid !== 'all') {
      clauses.push('group_id = ?');
      params.push(gid);
    }

    if (q) {
      const likePat = `%${escapeLikePattern(q)}%`;
      clauses.push(`(
        clean_text LIKE ? ESCAPE '\\'
        OR deal_tags_json LIKE ? ESCAPE '\\'
        OR sender_name LIKE ? ESCAPE '\\'
        OR group_name LIKE ? ESCAPE '\\'
        OR urls_json LIKE ? ESCAPE '\\'
      )`);
      params.push(likePat, likePat, likePat, likePat, likePat);
    }

    const whereSql = `WHERE ${clauses.join(' AND ')}`;
    const totalRow = db.prepare(`SELECT COUNT(*) AS c FROM messages ${whereSql}`).get(...params);
    const rows = db.prepare(`
      SELECT
        id,
        group_id AS groupId,
        group_name AS groupName,
        sender_id AS senderId,
        sender_name AS senderName,
        clean_text AS cleanText,
        urls_json AS urlsJson,
        deal_tags_json AS dealTagsJson,
        timestamp_ms AS timestampMs
      FROM messages
      ${whereSql}
      ORDER BY timestamp_ms DESC, id DESC
      LIMIT ? OFFSET ?
    `).all(...params, safeLimit, safeOffset);

    return {
      items: rows.map(mapDealRow),
      total: Number(totalRow?.c ?? 0),
    };
  }

  function getMessagesWindow({ groupId, sinceMs = 0, untilMs = Date.now(), limit = 600 } = {}) {
    const gid = groupId !== undefined && groupId !== null ? String(groupId).trim() : '';
    const safeSince = Number.isFinite(Number(sinceMs)) ? Math.max(0, Math.trunc(Number(sinceMs))) : 0;
    const safeUntil = Number.isFinite(Number(untilMs)) ? Math.trunc(Number(untilMs)) : Date.now();
    const safeLimit = clampInt(limit, 1, 5000, 600);

    const rows = gid && gid !== 'all'
      ? stmtWindowByGroup.all(gid, safeSince, safeUntil, safeLimit)
      : stmtWindowAllGroups.all(safeSince, safeUntil, safeLimit);

    return rows.map(mapMessageRow);
  }

  function saveDigest({
    groupId,
    groupName = '',
    sinceMs = null,
    untilMs = null,
    messageCount = 0,
    participantCount = 0,
    dealCount = 0,
    skippedNoiseCount = 0,
    model = '',
    title = '',
    markdown = '',
    status = 'ok',
    error = '',
  } = {}) {
    const gid = String(groupId ?? 'all').trim() || 'all';
    const gname = String(groupName ?? '').trim();
    const sMs = sinceMs !== null && sinceMs !== undefined && Number.isFinite(Number(sinceMs))
      ? Math.trunc(Number(sinceMs))
      : null;
    const uMs = untilMs !== null && untilMs !== undefined && Number.isFinite(Number(untilMs))
      ? Math.trunc(Number(untilMs))
      : null;
    const mCount = clampInt(messageCount, 0, 10_000_000, 0);
    const pCount = clampInt(participantCount, 0, 10_000_000, 0);
    const dCount = clampInt(dealCount, 0, 10_000_000, 0);
    const nCount = clampInt(skippedNoiseCount, 0, 10_000_000, 0);
    const modelStr = String(model ?? '').trim();
    const titleStr = String(title ?? '').trim();
    const mdStr = String(markdown ?? '');
    const statusStr = String(status ?? 'ok').trim() || 'ok';
    const errorStr = String(error ?? '');
    const now = Date.now();

    const res = stmtSaveDigest.run(
      gid,
      gname,
      sMs,
      uMs,
      mCount,
      pCount,
      dCount,
      nCount,
      modelStr,
      titleStr,
      mdStr,
      statusStr,
      errorStr,
      now
    );

    return { id: Number(res.lastInsertRowid) };
  }

  function getLastDigestUntilMs(groupId) {
    const gid = String(groupId ?? '').trim();
    if (!gid) return null;
    const row = stmtLastOkDigest.get(gid);
    return row && row.untilMs !== null && row.untilMs !== undefined ? Number(row.untilMs) : null;
  }

  function listDigests({ groupId = 'all', limit = 30, offset = 0 } = {}) {
    const gid = String(groupId ?? 'all').trim();
    const safeLimit = clampInt(limit, 1, 200, 30);
    const safeOffset = clampInt(offset, 0, 1_000_000, 0);

    const hasGroupFilter = Boolean(gid && gid !== 'all');
    const whereSql = hasGroupFilter ? 'WHERE group_id = ?' : '';
    const params = hasGroupFilter ? [gid] : [];

    const totalRow = db.prepare(`SELECT COUNT(*) AS c FROM digests ${whereSql}`).get(...params);
    const rows = db.prepare(`
      SELECT
        id,
        group_id AS groupId,
        group_name AS groupName,
        since_ms AS sinceMs,
        until_ms AS untilMs,
        message_count AS messageCount,
        participant_count AS participantCount,
        deal_count AS dealCount,
        skipped_noise_count AS skippedNoiseCount,
        model,
        title,
        markdown,
        status,
        error,
        created_ts AS createdTs
      FROM digests
      ${whereSql}
      ORDER BY created_ts DESC, id DESC
      LIMIT ? OFFSET ?
    `).all(...params, safeLimit, safeOffset);

    return {
      items: rows.map(mapDigestRow),
      total: Number(totalRow?.c ?? 0),
    };
  }

  function deleteDigest(id) {
    const numId = Number(id);
    if (!Number.isFinite(numId) || numId <= 0) {
      return { deleted: false };
    }
    const res = stmtDeleteDigest.run(Math.trunc(numId));
    return { deleted: Number(res.changes) > 0 };
  }

  function clearMessages({ groupId = 'all' } = {}) {
    const gid = String(groupId ?? 'all').trim();
    const res = !gid || gid === 'all'
      ? stmtClearAllMessages.run()
      : stmtClearGroupMessages.run(gid);
    return { deleted: Number(res.changes) };
  }

  function pruneOld(retentionDays = 14) {
    const days = clampInt(retentionDays, 1, 3650, 14);
    const cutoffMs = Date.now() - days * 86_400_000;
    const res = stmtPruneMessages.run(cutoffMs);
    return { deletedMessages: Number(res.changes) };
  }

  function getStats() {
    const totalMessages = Number(stmtCountMessages.get()?.c ?? 0);
    const totalDeals = Number(stmtCountDeals.get()?.c ?? 0);
    const totalDigests = Number(stmtCountDigests.get()?.c ?? 0);
    let dbBytes = 0;
    if (resolvedPath !== ':memory:') {
      const full = path.resolve(resolvedPath);
      dbBytes = statBytesSafe(full) + statBytesSafe(`${full}-wal`) + statBytesSafe(`${full}-shm`);
    }
    return {
      totalMessages,
      totalDeals,
      totalDigests,
      dbBytes,
    };
  }

  function close() {
    if (closed) return;
    closed = true;
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // Ignore checkpoint errors on close
    }
    db.close();
  }

  return {
    insertMessage,
    upsertGroup,
    listGroups,
    listDeals,
    getMessagesWindow,
    saveDigest,
    getLastDigestUntilMs,
    listDigests,
    deleteDigest,
    clearMessages,
    pruneOld,
    getStats,
    close,
  };
}
