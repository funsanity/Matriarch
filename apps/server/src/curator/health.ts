import type { Database } from 'bun:sqlite';
import type { HealthParts, Id, Memory } from '@matriarch/shared/types';
import { json, nextSeq } from '../db';
import { memoryFromRow } from '../memories/store';
import { isNoisyRule, ruleStats } from '../rules/hits';
import { feedbackCounts, likesTotal } from '../social/counts';
import { getSettings, type Settings } from '../settings/store';

const DAY = 86400_000;
/** 检查规则误报多时证据项扣分。 */
export const RULE_FP_PENALTY = 30;
const clamp = (x: number) => Math.max(0, Math.min(100, x));

/** 记忆的读取时间（read_logs.memory_ids 是 JSON 数组）。 */
function readTimes(db: Database, memoryId: Id): string[] {
  return (db.query('select r.at from read_logs r, json_each(r.memory_ids) j where j.value = ?').all(memoryId) as { at: string }[]).map((r) => r.at);
}

/**
 * 一次扫描 read_logs，得到每条记忆的读取时间；给了 ids 时只收集这些记忆。
 * 批量重算用它代替逐条 readTimes，避免"记忆数 × 读取记录数"的重复扫描。
 */
function readTimesByMemory(db: Database, ids?: Id[]): Map<Id, string[]> {
  const rows = (ids
    ? db.query('select j.value id, r.at from read_logs r, json_each(r.memory_ids) j where j.value in (select value from json_each(?))').all(JSON.stringify(ids))
    : db.query('select j.value id, r.at from read_logs r, json_each(r.memory_ids) j').all()) as { id: Id; at: string }[];
  const map = new Map<Id, string[]>();
  for (const r of rows) {
    const list = map.get(r.id);
    if (list) list.push(r.at);
    else map.set(r.id, [r.at]);
  }
  return map;
}

/**
 * 健康分（0–100）= Σ 权重 × 分项：
 * - review：整理 AI 最近一次评价；没有时用入库审查分，每条"错误"反馈扣 20。
 * - usage：50 + 20·log2(1 + Σ 0.5^(读取天数/半衰期)) + 10·有用 + 15·复用 + 5·点赞 − 30·错误 − 10·没用。
 * - evidence：有未处理的证据失效事件 0；版本不符 50；否则 100。
 * - freshness：最近更新或读取在 30 天内 100，到 staleDays 线性降到 0。
 */
export function computeHealth(db: Database, m: Memory, s: Settings['health'], now: Date, reads: string[] = readTimes(db, m.id)): { score: number; parts: HealthParts } {
  const fb = feedbackCounts(db, m.id);
  const row = db.query('select curator_verdict, avoided_total from memories where id = ?').get(m.id) as { curator_verdict: string | null; avoided_total: number } | null;
  const verdict = json.parse<{ health?: number } | null>(row?.curator_verdict, null);
  const review = clamp(typeof verdict?.health === 'number' ? verdict.health : m.review.score - 20 * fb.wrong);

  const decayed = reads.reduce((sum, at) => sum + 0.5 ** (Math.max(0, now.getTime() - Date.parse(at)) / DAY / s.readHalfLifeDays), 0);
  const usage = clamp(
    50 + 20 * Math.log2(1 + decayed) + 10 * fb.useful + 15 * (row?.avoided_total ?? 0) + 5 * likesTotal(db, m.id) - 30 * fb.wrong - 10 * fb.useless,
  );

  const open = (type: string) => !!db.query("select 1 from events where memory_id = ? and type = ? and status = 'open'").get(m.id, type);
  const baseEvidence = open('evidence-invalid') ? 0 : open('version-mismatch') ? 50 : 100;
  // 三期：检查规则误报多（≥ fpMin 且率 > fpRate）→ 证据项扣 30
  const evidence = m.checkRule && isNoisyRule(ruleStats(db, m), getSettings(db).rules) ? Math.max(0, baseEvidence - RULE_FP_PENALTY) : baseEvidence;

  const last = reads.reduce((mx, a) => Math.max(mx, Date.parse(a)), Date.parse(m.updatedAt));
  const days = (now.getTime() - last) / DAY;
  const fresh = 30;
  const freshness = days <= fresh ? 100 : days >= s.staleDays ? 0 : clamp(((s.staleDays - days) / (s.staleDays - fresh)) * 100);

  const parts: HealthParts = { review: Math.round(review), usage: Math.round(usage * 10) / 10, evidence, freshness: Math.round(freshness) };
  const w = s.weights;
  const total = w.review + w.usage + w.evidence + w.freshness || 1;
  const score = Math.round((w.review * review + w.usage * usage + w.evidence * evidence + w.freshness * freshness) / total);
  return { score: clamp(score), parts };
}

/** 重算健康分并写回（默认全部 active / pending）；分数变化 ≥ 5 时推进 change_seq，让召回质量分同步。返回处理条数。 */
export function recomputeHealth(db: Database, opts: { ids?: Id[]; now?: Date } = {}): number {
  const now = opts.now ?? new Date();
  const s = getSettings(db).health;
  const rows = (opts.ids?.length
    ? db.query(`select * from memories where id in (${opts.ids.map(() => '?').join(',')})`).all(...opts.ids)
    : db.query("select * from memories where status in ('active', 'pending')").all()) as any[];
  const reads = readTimesByMemory(db, opts.ids?.length ? rows.map((r) => r.id) : undefined);
  db.transaction(() => {
    for (const r of rows) {
      const { score, parts } = computeHealth(db, memoryFromRow(r), s, now, reads.get(r.id) ?? []);
      const bump = r.health == null || Math.abs(r.health - score) >= 5;
      db.run(`update memories set health = ?, health_parts = ?${bump ? ', change_seq = ?' : ''} where id = ?`, bump
        ? [score, JSON.stringify(parts), nextSeq(db, 'memories'), r.id]
        : [score, JSON.stringify(parts), r.id]);
    }
  })();
  return rows.length;
}
