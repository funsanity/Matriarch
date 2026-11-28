import type { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Id, Memory, MemoryStatus, MirrorConfig, MirrorMode, MirrorStatus } from '@matriarch/shared/types';
import { audit, onAudit, type Actor } from '../audit/log';
import { getProject } from '../catalog/projects';
import { getType } from '../catalog/types';
import { raiseEvent } from '../events/service';
import { httpError } from '../http/errors';
import { getMember } from '../members/repo';
import { getMemory, getSnapshot, memoryFromRow } from '../memories/store';
import { gitEnv, runGit } from './git';
import { mirrorPath, renderMemory } from './render';
import { enqueueFor, markDone, markFailed, pendingCount, pendingItems, readMirrorConfig, type MirrorAt, type MirrorItem } from './queue';

export interface MirrorDeps {
  db: Database;
  now: () => Date;
  /** 镜像根目录（`<数据目录>/mirrors`）；每项目一个工作区，见 mirrorWorkspaceDir。 */
  dir: string;
  /** 远程推送使用主机 HOME 与全局 git 配置（凭据助手）；默认隔离。 */
  useHostGitConfig?: boolean;
}

/**
 * 项目的镜像工作区：`<镜像根目录>/<项目 id>.git`。按 id 而不是项目代码命名：
 * 代码区分大小写（Game 与 game 是两个项目），而 macOS / Windows 默认文件系统不区分大小写，
 * 用代码会让两个项目共用一个工作区（互删文件、把一个项目的记忆推到另一个项目的远程）。
 */
export function mirrorWorkspaceDir(dir: string, project: { id: Id }): string {
  return join(dir, `${project.id}.git`);
}

/** 只有这两种状态的记忆会出现在镜像里。 */
const MIRRORED = new Set<MemoryStatus>(['active', 'expired']);
const MODES: MirrorMode[] = ['off', 'local', 'remote'];
const SERVER_IDENT = { name: 'Matriarch', email: 'server@matriarch.local' };

// ---------- 配置 ----------

const BRANCH_RE = /^(?![-/.])(?!.*\.\.)(?!.*\/\/)(?!.*[/.]$)(?!.*\.lock$)[A-Za-z0-9._/-]{1,100}$/;
const SECRET_QUERY = /(token|password|passwd|pwd|secret|key|auth|sig)/i;

/** URL 里带凭据（user:pass@、https 的 token@、查询串里的令牌）一律拒绝：系统不保存密码或令牌。 */
function assertNoCredentials(url: string): void {
  const bad = (why: string) => httpError(422, 'VALIDATION', `镜像地址不能包含凭据（${why}）；请使用服务端主机自己的 git 凭据`);
  if (/[\s\u0000-\u001f]/.test(url) || url.startsWith('-')) httpError(422, 'VALIDATION', '镜像地址格式不正确');
  const scp = /^([^@/:]+)@([^/:]+):(?!\/\/)/.exec(url);
  if (scp) {
    if (scp[1]!.includes(':')) bad('用户名:密码');
    return; // git@host:owner/repo.git
  }
  if (url.startsWith('/')) return; // 主机上的绝对路径
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    httpError(422, 'VALIDATION', '镜像地址格式不正确');
  }
  if (!['https:', 'http:', 'ssh:', 'git:', 'file:'].includes(u.protocol)) httpError(422, 'VALIDATION', `不支持的镜像地址协议：${u.protocol}`);
  if (u.password) bad('用户名:密码');
  if (u.username && (u.protocol === 'https:' || u.protocol === 'http:')) bad('地址中的用户名或令牌');
  for (const k of u.searchParams.keys()) if (SECRET_QUERY.test(k)) bad(`查询参数 ${k}`);
}

/** 校验并规范化镜像配置；不合法时 422。 */
export function validateMirrorConfig(input: { mode: MirrorMode; url?: string | null; branch?: string | null }): MirrorConfig {
  if (!MODES.includes(input.mode)) httpError(422, 'VALIDATION', `镜像模式只能是 ${MODES.join(' / ')}`);
  const branch = (input.branch ?? 'main').trim() || 'main';
  if (!BRANCH_RE.test(branch)) httpError(422, 'VALIDATION', `分支名不合法：${branch}`);
  if (input.mode !== 'remote') return { mode: input.mode, url: null, branch };
  const url = (input.url ?? '').trim();
  if (!url) httpError(422, 'VALIDATION', '远程镜像需要填写仓库地址');
  if (url.length > 500) httpError(422, 'VALIDATION', '镜像地址过长');
  assertNoCredentials(url);
  return { mode: 'remote', url, branch };
}

export const getMirrorConfig = readMirrorConfig;

/**
 * 设置项目镜像。开启（local / remote）时入队一次全量导出：工作区与数据库对齐为一个提交，
 * 已一致时不产生提交（重复开启无空提交）。关闭时丢弃未完成的队列项（再开启时全量导出补齐）。
 */
export function enableMirror(db: Database, projectId: Id, cfg: MirrorConfig, actor: Actor, now: Date = new Date()): MirrorConfig {
  const p = getProject(db, projectId);
  if (!p || p.deletedAt) httpError(404, 'NOT_FOUND');
  const next = validateMirrorConfig(cfg);
  const before = readMirrorConfig(db, projectId);
  db.transaction(() => {
    db.run('update projects set mirror = ? where id = ?', [JSON.stringify(next), projectId]);
    if (before.url !== next.url || before.branch !== next.branch || before.mode !== next.mode) {
      // 推送目标变了：下一次 drain 需要重新推送一次
      db.run('update mirror_state set last_push_at = null where project_id = ?', [projectId]);
    }
    if (next.mode === 'off') {
      db.run('delete from mirror_queue where project_id = ? and done_at is null', [projectId]);
      db.run('update mirror_state set last_error = null where project_id = ?', [projectId]);
      resolveFailureEvent(db, projectId, 'mirror off', now);
    }
    audit(db, { actor, action: 'mirror:config', target: projectId, before, after: next }, now);
    if (next.mode !== 'off') enqueueFor(db, projectId, null, 'full', actor, now);
  })();
  return next;
}

/** 重新全量同步（工作区被人动过或类型改名后）；镜像关闭时 409。 */
export function resyncMirror(db: Database, projectId: Id, actor: Actor, now: Date = new Date()): void {
  const p = getProject(db, projectId);
  if (!p || p.deletedAt) httpError(404, 'NOT_FOUND');
  if (readMirrorConfig(db, projectId).mode === 'off') httpError(409, 'CONFLICT', '镜像未开启');
  enqueueFor(db, projectId, null, 'full', actor, now);
}

interface StateRow { last_commit: string | null; last_push_at: string | null; last_error: string | null }

function stateOf(db: Database, projectId: Id): StateRow {
  return (db.query('select last_commit, last_push_at, last_error from mirror_state where project_id = ?').get(projectId) as StateRow | null)
    ?? { last_commit: null, last_push_at: null, last_error: null };
}

function setState(db: Database, projectId: Id, patch: Partial<StateRow>): void {
  const cur = stateOf(db, projectId);
  const n = { ...cur, ...patch };
  db.run(
    `insert into mirror_state(project_id, last_commit, last_push_at, last_error) values (?, ?, ?, ?)
     on conflict(project_id) do update set last_commit = excluded.last_commit, last_push_at = excluded.last_push_at, last_error = excluded.last_error`,
    [projectId, n.last_commit, n.last_push_at, n.last_error],
  );
}

export function mirrorStatus(db: Database, projectId: Id): MirrorStatus {
  const st = stateOf(db, projectId);
  return {
    mode: readMirrorConfig(db, projectId).mode,
    lastCommit: st.last_commit,
    lastPushAt: st.last_push_at,
    lastError: st.last_error,
    pending: pendingCount(db, projectId),
  };
}

/** 项目是否开启了镜像（彻底删除时返回 mirrorWarning 用）。 */
export function mirrorEnabled(db: Database, projectId: Id): boolean {
  return readMirrorConfig(db, projectId).mode !== 'off';
}

// ---------- 入队 ----------

/**
 * 记忆变更 → 入队。挂在审计上：每次记忆变更都写审计并带操作者（包括 onMemoryChanged 不发出的
 * 退回待审核、静默状态变更、已过期记忆的修改）。只在可能影响镜像时入队：当前或变更前状态属于 active / expired。
 */
export function wireMirror(db: Database): void {
  onAudit(db, (e) => {
    const r = db.query('select project_id, status from memories where id = ?').get(e.target) as { project_id: Id; status: MemoryStatus } | null;
    if (!r) return;
    const prev = (e.before as { status?: MemoryStatus } | null)?.status;
    const now = MIRRORED.has(r.status);
    if (!now && !(prev && MIRRORED.has(prev))) return;
    enqueueFor(db, r.project_id, e.target, now ? 'upsert' : 'remove', e.actor, new Date(e.at));
  });
}

// ---------- 执行 ----------

function identOf(db: Database, actor: Actor): { name: string; email: string } {
  if (actor.kind === 'system-ai') return { name: `Matriarch ${actor.role} AI`, email: `${actor.role}@matriarch.local` };
  const name = (getMember(db, actor.memberId)?.name ?? actor.memberId).replace(/[<>\n\r]/g, '').trim() || actor.memberId;
  return { name, email: `${actor.memberId}@matriarch.local` };
}

function renderFor(db: Database, m: Memory): { path: string; content: string } {
  const typeName = getType(db, m.typeId)?.name ?? m.typeId;
  const authorName = getMember(db, m.authorId)?.name ?? m.authorId;
  return { path: mirrorPath(m, typeName), content: renderMemory(m, { typeName, authorName }) };
}

/** 工作区里所有记忆文件（`<类型>/<x>.md`，相对路径）。 */
function listMd(ws: string): string[] {
  const out: string[] = [];
  for (const d of readdirSync(ws)) {
    if (d === '.git') continue;
    const full = join(ws, d);
    if (!statSync(full).isDirectory()) continue;
    for (const f of readdirSync(full)) if (f.endsWith('.md')) out.push(`${d}/${f}`);
  }
  return out;
}

function removeFile(ws: string, rel: string): void {
  rmSync(join(ws, rel), { force: true });
  const d = dirname(join(ws, rel));
  try {
    if (readdirSync(d).length === 0) rmdirSync(d);
  } catch {
    // 目录不存在或非空：忽略
  }
}

function writeFile(ws: string, rel: string, content: string): void {
  const full = join(ws, rel);
  mkdirSync(dirname(full), { recursive: true });
  if (existsSync(full) && readFileSync(full, 'utf8') === content) return;
  writeFileSync(full, content);
}

/**
 * 记忆在入队那一刻的样子：内容取该版本的快照（没有快照但当前就是该版本时用当前行），状态取入队时记录的
 * （状态变更不升版本）。快照与当前行都没有该版本时返回 null。
 */
function memoryAt(db: Database, id: Id, at: MirrorAt, cur: Memory | null): Memory | null {
  const snap = getSnapshot(db, id, at.version) ?? (cur && cur.version === at.version ? cur : null);
  if (!snap) return null;
  // 删除类型并迁移时直接改 type_id、不升版本：快照里的类型已不存在时用当前类型
  const typeId = !cur || getType(db, snap.typeId) ? snap.typeId : cur.typeId;
  return { ...snap, typeId, status: at.status };
}

/**
 * 把一项写进工作区，返回提交说明。每项按入队时记录的版本与状态渲染（不是当前状态）：
 * 人改了 X、紧接着整理 AI 又改了 X，两项各自产生一个提交，作者与内容一一对应。
 * 没有记录（旧队列项）时按当前状态。
 */
function applyItem(db: Database, ws: string, projectId: Id, item: MirrorItem): string {
  if (item.op === 'full') {
    const rows = item.manifest
      ? item.manifest.map((e) => memoryAt(db, e.id, e, getMemory(db, e.id))).filter((m): m is Memory => !!m && m.projectId === projectId)
      : (db.query("select * from memories where project_id = ? and status in ('active', 'expired') order by created_at, id").all(projectId) as any[]).map(memoryFromRow);
    const want = new Map(rows.map((m) => {
      const r = renderFor(db, m);
      return [r.path, r.content] as const;
    }));
    for (const rel of listMd(ws)) if (!want.has(rel)) removeFile(ws, rel);
    for (const [rel, content] of want) writeFile(ws, rel, content);
    return `sync: full export (${want.size} memories)`;
  }
  const id = item.memoryId!;
  const cur = getMemory(db, id);
  const at = item.at;
  const m = at ? memoryAt(db, id, at, cur) : cur;
  // 该版本已不存在（记忆已被彻底删除）：不动工作区；文件由之后的删除项移除
  if (at && !m && MIRRORED.has(at.status)) return `skip: ${id} v${at.version}`;
  const existing = listMd(ws).filter((rel) => rel.endsWith(`/${id}.md`));
  const want = m && m.projectId === projectId && MIRRORED.has(m.status) ? renderFor(db, m) : null;
  for (const rel of existing) if (rel !== want?.path) removeFile(ws, rel);
  if (want) writeFile(ws, want.path, want.content);
  const label = m ?? cur;
  const title = label ? `${label.title} (${id})` : id;
  const status = at?.status ?? label?.status;
  if (!want) return `remove: ${title}${status ? ` [${status}]` : ' [purged]'}`;
  return `${existing.includes(want.path) ? 'update' : 'add'}: ${title} [${m!.status} v${m!.version}]`;
}

async function git(ws: string, args: string[], env: Record<string, string>): Promise<string> {
  const r = await runGit(ws, args, env);
  if (r.code !== 0) throw new Error(`git ${args[0]} 失败：${(r.stderr || r.stdout).trim().slice(0, 500)}`);
  return r.stdout.trim();
}

async function ensureRepo(ws: string, branch: string, env: Record<string, string>): Promise<void> {
  if (existsSync(join(ws, '.git'))) return;
  mkdirSync(ws, { recursive: true });
  await git(ws, ['init', '-q', '-b', branch], env);
}

/** 有变化时提交一次（作者 = 操作者），返回是否产生了提交。 */
async function commitIfChanged(db: Database, ws: string, item: MirrorItem, message: string, env: Record<string, string>): Promise<boolean> {
  // 只暂存记忆文件（`<类型>/<id>.md`）：工作区里别人手放的文件永远不会被提交进镜像
  const add = await runGit(ws, ['add', '-A', '--', ':(glob)*/*.md'], env);
  if (add.code !== 0) {
    if (/did not match any files/.test(add.stderr)) return false; // 工作区与索引里都没有记忆文件
    throw new Error(`git add 失败：${add.stderr.trim().slice(0, 500)}`);
  }
  if ((await runGit(ws, ['diff', '--cached', '--quiet'], env)).code === 0) return false;
  const who = identOf(db, item.actor);
  await git(ws, ['commit', '-q', '--no-verify', '-m', message], {
    ...env,
    GIT_AUTHOR_NAME: who.name,
    GIT_AUTHOR_EMAIL: who.email,
    GIT_AUTHOR_DATE: item.createdAt,
    GIT_COMMITTER_NAME: SERVER_IDENT.name,
    GIT_COMMITTER_EMAIL: SERVER_IDENT.email,
  });
  return true;
}

function failureKey(projectId: Id): string {
  return `mirror-failed:${projectId}`;
}

function recordFailure(db: Database, projectId: Id, error: string, now: Date, extra: Record<string, unknown> = {}): void {
  setState(db, projectId, { last_error: error });
  raiseEvent(db, { type: 'mirror-failed', projectId, payload: { error, ...extra }, dedupeKey: failureKey(projectId) }, now);
}

function resolveFailureEvent(db: Database, projectId: Id, resolution: string, now: Date): void {
  db.run("update events set status = 'resolved', resolution = ?, resolved_at = ? where dedupe_key = ? and status = 'open'", [
    resolution, now.toISOString(), failureKey(projectId),
  ]);
}

/** 严格单向推送：只 push，不 fetch / pull / merge / 强推。远程有别人的提交（非快进）时拒绝并报错。 */
async function push(deps: MirrorDeps, ws: string, cfg: MirrorConfig, projectId: Id, env: Record<string, string>): Promise<void> {
  const { db } = deps;
  const r = await runGit(ws, ['push', '--porcelain', cfg.url!, `HEAD:refs/heads/${cfg.branch}`], env);
  const now = deps.now();
  if (r.code === 0) {
    setState(db, projectId, { last_push_at: now.toISOString(), last_error: null });
    resolveFailureEvent(db, projectId, 'auto: push succeeded', now);
    return;
  }
  const detail = (r.stderr || r.stdout).trim().slice(-500);
  const nonFf = /non-fast-forward|fetch first|\[rejected\]|rejected/i.test(detail);
  const error = nonFf
    ? `推送被拒绝：远程分支 ${cfg.branch} 有不是 Matriarch 推送的提交（非快进）。镜像严格单向，不会拉取、合并或强推；本地提交已保留，请人类在远程仓库处理后等待自动重试。\n${detail}`
    : `推送失败：${detail}`;
  recordFailure(db, projectId, error, now, { url: cfg.url, branch: cfg.branch, nonFastForward: nonFf });
}

async function drainProject(deps: MirrorDeps, projectId: Id): Promise<number> {
  const { db } = deps;
  const p = getProject(db, projectId);
  const cfg = readMirrorConfig(db, projectId);
  if (!p || p.deletedAt || cfg.mode === 'off') return 0;
  const items = pendingItems(db, projectId);
  const st = stateOf(db, projectId);
  const needPush = cfg.mode === 'remote' && !!st.last_commit && (!!st.last_error || !st.last_push_at);
  if (items.length === 0 && !needPush && !(cfg.mode === 'local' && st.last_error)) return 0;

  const home = join(deps.dir, '.home');
  mkdirSync(home, { recursive: true });
  const env = gitEnv(home, { useHostConfig: deps.useHostGitConfig });
  const ws = mirrorWorkspaceDir(deps.dir, p);
  let commits = 0;
  try {
    await ensureRepo(ws, cfg.branch, env);
  } catch (err) {
    recordFailure(db, projectId, (err as Error).message, deps.now());
    return 0;
  }
  for (const item of items) {
    try {
      const message = applyItem(db, ws, projectId, item);
      if (await commitIfChanged(db, ws, item, message, env)) {
        commits++;
        setState(db, projectId, { last_commit: await git(ws, ['rev-parse', 'HEAD'], env) });
      }
      markDone(db, item.id, deps.now());
    } catch (err) {
      // 保持顺序：这一项失败就停下，等下次（每小时）从这一项重试
      const msg = (err as Error).message;
      markFailed(db, item.id, msg);
      recordFailure(db, projectId, msg, deps.now(), { itemId: item.id });
      return commits;
    }
  }
  if (cfg.mode === 'remote') {
    const s = stateOf(db, projectId);
    if (s.last_commit && (commits > 0 || s.last_error || !s.last_push_at)) await push(deps, ws, cfg, projectId, env);
  } else if (stateOf(db, projectId).last_error) {
    setState(db, projectId, { last_error: null });
    resolveFailureEvent(db, projectId, 'auto: mirror recovered', deps.now());
  }
  return commits;
}

const chains = new WeakMap<Database, Map<Id, Promise<number>>>();

/** 同一项目的 drain 串行执行（排在前一次之后）。 */
function serial(db: Database, projectId: Id, fn: () => Promise<number>): Promise<number> {
  let m = chains.get(db);
  if (!m) chains.set(db, (m = new Map()));
  const prev = m.get(projectId) ?? Promise.resolve(0);
  const next = prev.catch(() => 0).then(fn);
  m.set(projectId, next);
  const cleanup = () => {
    if (m!.get(projectId) === next) m!.delete(projectId);
  };
  next.then(cleanup, cleanup);
  return next;
}

/** 处理所有开启镜像的项目的队列（每项目串行，一项一提交）并按需推送；返回新提交数。 */
export async function drainMirror(deps: MirrorDeps): Promise<number> {
  const ids = (deps.db.query("select id from projects where deleted_at is null and json_extract(mirror, '$.mode') in ('local', 'remote')").all() as { id: Id }[]).map((r) => r.id);
  const counts = await Promise.all(ids.map((id) => serial(deps.db, id, () => drainProject(deps, id))));
  return counts.reduce((a, b) => a + b, 0);
}
