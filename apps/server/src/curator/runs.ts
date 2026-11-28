import type { Database } from 'bun:sqlite';
import type { Id, ReviewRun, ReviewRunKind, ReviewRunSummary, ReviewScope } from '@matriarch/shared/types';
import { json, newId } from '../db';

export const EMPTY_SUMMARY: ReviewRunSummary = { reviewed: 0, suggestions: {}, applied: 0, dropped: 0, netReduction: 0, potentialReduction: 0, modelCalls: 0 };

export function runFromRow(r: any): ReviewRun {
  return {
    id: r.id,
    kind: r.kind,
    scope: json.parse(r.scope, {}),
    status: r.status,
    estimate: r.estimate,
    summary: { ...EMPTY_SUMMARY, ...json.parse(r.summary, {}) },
    startedBy: r.started_by ?? null,
    startedAt: r.started_at,
    finishedAt: r.finished_at ?? null,
    error: r.error ?? null,
  };
}

export function getRun(db: Database, id: Id): ReviewRun | null {
  const r = db.query('select * from review_runs where id = ?').get(id);
  return r ? runFromRow(r) : null;
}

export function createRun(
  db: Database,
  kind: ReviewRunKind,
  scope: ReviewScope,
  startedBy: Id | null,
  estimate: number,
  now: Date,
  opts: { status?: ReviewRun['status']; memoryId?: Id } = {},
): ReviewRun {
  const id = newId();
  db.run(
    'insert into review_runs(id, kind, scope, status, estimate, summary, started_by, started_at, memory_id) values (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [id, kind, JSON.stringify(scope), opts.status ?? 'running', estimate, JSON.stringify(EMPTY_SUMMARY), startedBy, now.toISOString(), opts.memoryId ?? null],
  );
  return getRun(db, id)!;
}

export function finishRun(db: Database, id: Id, summary: ReviewRunSummary, now: Date, error: string | null = null): ReviewRun {
  db.run('update review_runs set status = ?, summary = ?, finished_at = ?, error = ? where id = ?', [
    error ? 'failed' : 'done', JSON.stringify(summary), now.toISOString(), error, id,
  ]);
  return getRun(db, id)!;
}
