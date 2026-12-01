import type { Database } from 'bun:sqlite';
import type { Context } from 'hono';
import { can } from '@matriarch/shared/permissions';
import type { Id, Memory } from '@matriarch/shared/types';
import type { AppEnv } from '../app';
import { getProject, publicProjectId } from '../catalog/projects';
import { httpError } from '../http/errors';
import { memoryFromRow } from '../memories/store';
import { COLUMNS, statusLabel, type RowCells } from './columns';
import { sheetName, writeWorkbook, type SheetData } from './xlsx';

export function requireHumanAdmin(c: Context<AppEnv>): void {
  const m = c.get('member');
  if (m.kind !== 'human' || !can(m, 'admin.settings', null)) httpError(403, 'FORBIDDEN', '只有人类管理员可以导入导出知识库');
}

/**
 * 适用版本单元格的一行：`包名 版本范围`；版本范围为空时只写包名；包名本身含空白时用 Tab 分隔包名与版本范围，
 * 导入时按第一个 Tab 拆分，没有 Tab 再按第一段空白拆分（见 import.ts parseAppliesToLine）。
 */
export function appliesToLine(a: { pkg: string; range: string }): string {
  if (!a.range) return a.pkg;
  return /\s/.test(a.pkg) ? `${a.pkg}\t${a.range}` : `${a.pkg} ${a.range}`;
}

export function memoryToCells(db: Database, m: Memory, projectCode: string, lang: 'zh' | 'en' = 'zh'): RowCells {
  const typeName = (db.query('select name from memory_types where id = ?').get(m.typeId) as any)?.name ?? '';
  const langNames = m.languageIds.map((id) => (db.query('select name from languages where id = ?').get(id) as any)?.name).filter(Boolean);
  const author = (db.query('select name from members where id = ?').get(m.authorId) as any)?.name ?? '';
  return {
    id: m.id,
    project: projectCode,
    version: String(m.version),
    status: statusLabel(m.status, lang),
    type: typeName,
    languages: langNames.join('\n'),
    tags: m.tags.join('\n'),
    title: m.title,
    summary: m.summary,
    problem: m.body.problem ?? '',
    cause: m.body.cause ?? '',
    attempts: m.body.attempts ?? '',
    solution: m.body.solution ?? '',
    verification: m.body.verification ?? '',
    limits: m.body.limits ?? '',
    files: m.triggers.files.join('\n'),
    errorSignatures: m.triggers.errorSignatures.join('\n'),
    keywords: m.triggers.keywords.join('\n'),
    appliesTo: m.appliesTo.map(appliesToLine).join('\n'),
    evidence: JSON.stringify(m.evidence ?? []),
    checkRule: m.checkRule ? JSON.stringify(m.checkRule) : '',
    expiresAt: m.expiresAt ?? '',
    author,
    updatedAt: m.updatedAt,
  };
}

export async function exportWorkbook(
  db: Database,
  opts: { projectIds: Id[]; includePublic: boolean; lang: 'zh' | 'en' },
): Promise<Uint8Array> {
  const ids = [...opts.projectIds];
  if (opts.includePublic) {
    const pub = publicProjectId(db);
    if (!ids.includes(pub)) ids.push(pub);
  }
  const used = new Set<string>();
  const header = COLUMNS.map((c) => c[opts.lang]);
  const sheets: SheetData[] = [];
  for (const id of ids) {
    const p = getProject(db, id);
    if (!p) continue;
    const rows = (db
      .query("select * from memories where project_id = ? and status in ('active','pending','expired') order by updated_at desc, id")
      .all(id) as any[]).map(memoryFromRow);
    sheets.push({
      name: sheetName(p.code, used),
      header,
      rows: rows.map((m) => {
        const cells = memoryToCells(db, m, p.code, opts.lang);
        return COLUMNS.map((c) => cells[c.key] ?? '');
      }),
    });
  }
  return writeWorkbook(sheets);
}
