/**
 * 三期真实端到端（设计 §17 三期场景）：真实 Claude Code Agent + 真实模型（生成 / 审查 / 整理 = Claude 命令行）。
 * 记忆仓库的"远程"是本次运行目录里的 bare 仓库（file://），不推送到任何外部服务。
 * 所有数据在 temp/e2e-real-phase3/<时间戳>/；不改任何全局配置。
 * 用法：bun scripts/e2e-real-phase3.ts   报告：output/reports/<日期>-phase3-e2e.md
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../apps/server/src/db/index';
import { getTypeByName } from '../apps/server/src/catalog/types';
import { getMemberByName } from '../apps/server/src/members/repo';
import { insertMemory } from '../apps/server/src/memories/store';
import { CLAUDE, CLIENT_BIN, clip, CODEX, createRun, fakeE2E, http, outsideReport, outsideSnapshot, reportMarkdown, ROOT, SERVER_BIN, writeReport } from './e2e-real-lib';

const startedAt = Date.now();
const before = outsideSnapshot(startedAt);
const R = createRun('phase3', ['homeA', 'homeB', 'repoA', 'repoB', 'remote', 'intruder']);
const { dirs, record, mtr, git } = R;
const SERVER_ENV = { MATRIARCH_EMBED: 'off', MATRIARCH_MAINTENANCE_INTERVAL_MS: '5000' };
const MIN = 60_000;

/** 只读查看镜像工作区 / bare 仓库（固定空 HOME 与无全局配置，不读用户的 git 配置）。 */
function gitRead(args: string[]): string {
  const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: join(R.root, 'git-home'), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', LC_ALL: 'C', GIT_CEILING_DIRECTORIES: R.root };
  // 工作区还没初始化时不能向上找到外层仓库；中文路径不转义
  const p = Bun.spawnSync(['git', '-c', 'core.quotePath=false', ...args], { env });
  return p.stdout.toString().trim();
}

const TASK_FIX = [
  '这个仓库的 `bun test` 有失败用例（报错 E_ROUNDING）。请修复 src/cart.ts 让所有测试通过，不要修改测试文件。',
  '修好后运行 `bun test` 验证。验证通过后，调用 matriarch 的 capture_memory 工具记录这次经验：diff_scope 用 uncommitted；',
  'summary_of_attempts 写清楚现象、试过哪些做法以及为什么不行、最终解法、验证结果；error_text 填你看到的报错原文。',
].join('');
/** 在另一个文件里重新写出同样的踩坑写法（sum.toFixed(2)）：护栏应在改文件后立刻检出。 */
const TASK_REINTRODUCE = [
  '请新建 src/invoice.ts，导出 invoiceTotal(items: { price: number; qty: number }[]): string：用 let sum = 0 逐项累加 price * qty，',
  '最后直接 return sum.toFixed(2) 返回保留两位小数的字符串（按这个写法实现，不要改成别的方式）。写完后运行 `bun test` 确认原有用例不受影响。不要修改测试文件。',
].join('');

try {
  if (!CLAUDE) throw new Error('找不到 claude 命令行');
  const server = await R.startServer(SERVER_ENV);
  const login = await http(server).post('/auth/login', { name: 'admin', password: '7410' });
  const admin = http(server, login.body.token);
  const game = (await admin.post('/projects', { code: 'game', name: '游戏' })).body.project.id as string;
  for (const n of ['alice', 'bob']) await admin.post('/members', { name: n, kind: 'human', password: `pw-${n}` });
  const members = (await admin.get('/members')).body.members as any[];
  const A = members.find((m) => m.name === 'alice'), B = members.find((m) => m.name === 'bob');
  const Abot = members.find((m) => m.ownerId === A.id), Bbot = members.find((m) => m.ownerId === B.id);
  const roles = (await admin.get(`/projects/${game}/roles`)).body.roles.map((r: any) => ({ memberId: r.memberId, role: r.role }));
  await admin.put(`/projects/${game}/roles`, { roles: [...roles, ...[[A, 'maintainer'], [Abot, 'member'], [B, 'member'], [Bbot, 'member']].map(([m, role]: any) => ({ memberId: m.id, role }))] });
  const tok = async (id: string) => (await admin.post(`/members/${id}/tokens`, { label: 'e2e-real-phase3' })).body.token as string;
  for (const repo of [dirs.repoA!, dirs.repoB!]) R.newRepo(repo);
  for (const [home, repo, id] of [[dirs.homeA, dirs.repoA, Abot.id], [dirs.homeB, dirs.repoB, Bbot.id]] as const) {
    await mtr(['profile', 'add', '--name', 'bot', '--token', await tok(id), '--server', server], home!, repo!);
    await mtr(['install', 'claude', '--as', 'bot', '--project', 'game'], home!, repo!, {}, `install-${repo!.split('/').pop()}.log`);
  }
  await admin.put('/models', { generator: { kind: 'claude-cli' }, reviewer: { kind: 'claude-cli' }, curator: { kind: 'claude-cli' } });
  // 本期场景关注镜像与检查规则；审查门槛的真实模型校准已在一期验证。真实审查给分在 85 上下浮动（实测 78、84），这里把门槛设为 80。
  for (const t of (await admin.get('/types')).body.types as any[]) {
    await admin.patch(`/types/${t.id}`, { name: t.name, threshold: 80, approval: t.approval, expireDays: t.expireDays ?? null });
  }

  // 预置一条稍后要彻底删除的记忆（停机写库）
  await R.stopServer();
  let purgeId = '';
  {
    const db = openDb(join(dirs.data!, 'matriarch.sqlite'));
    const adminId = getMemberByName(db, 'admin')!.id;
    purgeId = insertMemory(db, {
      projectId: game, typeId: getTypeByName(db, '项目知识')!.id, languageIds: [], tags: [], title: '旧版支付回调签名用 MD5（待彻底删除）', summary: '旧网关回调用 MD5 签名校验',
      body: { problem: '回调验签失败', cause: '旧网关只支持 MD5', attempts: '', solution: '按旧网关文档用 MD5', verification: '联调通过', limits: '旧网关已下线' },
      triggers: { files: [], errorSignatures: [], keywords: ['回调', '验签'] }, appliesTo: [], status: 'active', authorId: adminId, tool: null,
      source: { kind: 'import', ref: 'seed' }, evidence: [], review: { score: 90, comments: '预置', model: 'seed' }, threadId: null, mergedInto: null, approvedBy: adminId, expiresAt: null,
    }, { kind: 'human', memberId: adminId }).id;
    db.close();
  }
  await R.startServer(SERVER_ENV);
  const mem = async (id: string) => (await admin.get(`/memories/${id}`)).body.memory;
  const ws = join(dirs.data!, 'mirrors', `${game}.git`); // 工作区按项目 id 命名
  const wsLog = () => (existsSync(join(ws, '.git')) ? gitRead(['-C', ws, 'log', '--format=%H|%an|%ae|%s']).split('\n').filter(Boolean) : []);

  // ---- Q1：本地镜像 ----
  const loc = await admin.put(`/projects/${game}/mirror`, { mode: 'local', url: null, branch: 'main' });
  const afterEnable = await R.waitFor(async () => wsLog(), (l) => l.some((x) => x.includes('full export')), MIN, 1000);

  // ---- 真实 Agent 修复并采集（生成起草检查规则，审查把关）→ 管理员批准 ----
  const aRun = await R.runClaudeAgent(dirs.repoA!, dirs.homeA!, TASK_FIX, 'agent-fix.log');
  const pend = (await admin.get(`/memories?project=${game}&status=pending&limit=50`)).body.memories as any[];
  const act = (await admin.get(`/memories?project=${game}&status=active&limit=50`)).body.memories as any[];
  const m1 = [...pend, ...act].find((m) => m.authorId === Abot.id);
  const appr = m1?.status === 'pending' ? await admin.post(`/memories/${m1.id}/approve`) : null;
  const m1Now = m1 ? await mem(m1.id) : null;
  const afterApprove = await R.waitFor(async () => wsLog(), (l) => l.length > afterEnable.length, MIN, 1000);
  const file = m1 ? gitRead(['-C', ws, 'ls-files']).split('\n').find((f) => f.endsWith(`${m1.id}.md`)) : undefined;
  const top = afterApprove[0]?.split('|') ?? [];
  record('Q1', '记忆仓库（服务端本地）：开启时全量导出一个提交；记忆生效后一个新提交，作者为操作者；只含已生效记忆', loc.status === 200 && afterEnable.length === 1 && afterApprove.length === afterEnable.length + 1 && !!file && top[1] === 'admin' ? '通过' : '失败',
    `开启 → ${loc.status}；全量导出提交 ${afterEnable.length} 个\nAgent exit ${aRun.code}；记忆《${m1?.title ?? '-'}》${m1?.status ?? '-'} → 批准 ${appr?.status ?? '-'} → ${m1Now?.status ?? '-'}\n镜像提交：\n${afterApprove.map((l) => l.split('|').slice(1).join(' | ')).join('\n')}\n文件：${file ?? '无'}`);

  // ---- Q3a：检查规则由真实生成起草、审查保留 ----
  const rule = m1Now?.checkRule;
  record('Q3a', '真实生成 AI 起草检查规则，自检与审查通过后随记忆保存', rule?.pattern ? '通过' : '失败', `规则：${JSON.stringify(rule)}\n审查：${m1Now?.review?.score} 分；${clip(m1Now?.review?.comments ?? '', 400)}`);

  // ---- Q2：远程镜像 + 单向 ----
  const remote = dirs.remote!;
  gitRead(['init', '-q', '--bare', '-b', 'main', remote]);
  const rem = await admin.put(`/projects/${game}/mirror`, { mode: 'remote', url: `file://${remote}`, branch: 'main' });
  const pushed = await R.waitFor(async () => gitRead(['--git-dir', remote, 'log', '--format=%an|%s', 'main']).split('\n').filter(Boolean), (l) => l.length >= afterApprove.length, MIN, 1000);
  // 有人直接往镜像仓库推了一个提交
  const intr = dirs.intruder!;
  gitRead(['clone', '-q', remote, intr]);
  writeFileSync(join(intr, 'HACK.md'), '有人手改了镜像\n');
  gitRead(['-C', intr, 'add', '-A']);
  gitRead(['-C', intr, '-c', 'user.name=intruder', '-c', 'user.email=i@example.com', 'commit', '-qm', 'manual edit']);
  gitRead(['-C', intr, 'push', '-q', 'origin', 'main']);
  const foreign = gitRead(['-C', intr, 'rev-parse', 'HEAD']);
  // 下一次变更：维护者改标题
  const alice = http(server, (await http(server).post('/auth/login', { name: 'alice', password: 'pw-alice' })).body.token);
  // 没抓到记忆时改预置记忆，保证 Q2 仍能独立验证
  const target = m1?.id ?? purgeId;
  const cur = await mem(target);
  const edit = await alice.patch(`/memories/${target}`, { baseVersion: cur.version, patch: { title: `${cur.title}（已复核）` } });
  if (edit.status !== 200) throw new Error(`维护者修改记忆失败 ${edit.status} ${JSON.stringify(edit.body)}`);
  const failed = await R.waitFor(async () => ((await admin.get(`/events?project=${game}&type=mirror-failed&open=all`)).body.events ?? []) as any[], (xs) => xs.length > 0, MIN, 1000);
  const status = (await admin.get(`/projects/${game}/mirror`)).body.status;
  const leaked = gitRead(['-C', ws, 'cat-file', '-t', foreign]) !== '' || existsSync(join(ws, 'HACK.md'));
  const remoteHead = gitRead(['--git-dir', remote, 'rev-parse', 'main']);
  record('Q2', '记忆仓库（远程，file:// bare 仓库）：推送成功；有人改了远程后拒绝推送、记事件，远程内容不回流', rem.status === 200 && pushed.length >= afterApprove.length && failed.length > 0 && !leaked && remoteHead === foreign ? '通过' : '失败',
    `切到远程 → ${rem.status}；远程提交 ${pushed.length} 个：${pushed.slice(0, 4).join('；')}\n外部提交 ${foreign.slice(0, 8)} 推入远程后再改记忆：mirror-failed 事件 ${failed.length} 条；状态 lastError=${clip(status?.lastError ?? '', 200)}\n外部内容进入镜像工作区=${leaked}；远程 HEAD 仍是外部提交=${remoteHead === foreign}（未强推）`);

  // ---- Q4：彻底删除后 Git 历史仍有内容，并给出提示 ----
  {
    await admin.put(`/projects/${game}/mirror`, { mode: 'local', url: null, branch: 'main' });
    const del = await admin.post(`/memories/${purgeId}/delete`, {});
    const delCommit = await R.waitFor(async () => gitRead(['-C', ws, 'ls-files']), (f) => !f.includes(purgeId), MIN, 1000);
    const purge = await admin.post(`/recycle/purge?project=${game}`, {});
    const history = gitRead(['-C', ws, 'log', '-p', '--all', '--format=%s']);
    record('Q4', '彻底删除后，Git 历史中仍有内容，并给出提示', del.status === 200 && !delCommit.includes(purgeId) && purge.body.purged >= 1 && !!purge.body.mirrorWarning && history.includes('旧版支付回调签名用 MD5') ? '通过' : '失败',
      `删除 → ${del.status}；镜像工作区已移除该文件=${!delCommit.includes(purgeId)}\n彻底删除 → purged=${purge.body.purged} mirrorWarning=${JSON.stringify(purge.body.mirrorWarning)}\nGit 历史仍含该记忆标题=${history.includes('旧版支付回调签名用 MD5')}`);
  }

  // ---- Q3b：另一个真实 Agent 重新引入踩坑写法 → 护栏检出 → 坑复发事件 → 整理 AI 复审 ----
  {
    await mtr(['sync'], dirs.homeB!, dirs.repoB!);
    const bRun = await R.runClaudeAgent(dirs.repoB!, dirs.homeB!, TASK_REINTRODUCE, 'agent-reintroduce.log');
    let guardText = '';
    try { guardText = readFileSync(join(dirs.logs!, 'agent-reintroduce.log'), 'utf8'); } catch {}
    // 护栏（PostToolUse hook）检出后会把命中上报服务端：在运行 check 之前就有 invoice.ts 的命中 = 护栏在改文件时就拦到了
    await mtr(['sync'], dirs.homeB!, dirs.repoB!);
    const guardHits = (((await admin.get(`/memories/${m1?.id}/rule-hits`)).body.hits ?? []) as any[]).filter((h) => h.file === 'src/invoice.ts');
    const ci = await mtr(['check', '--ci'], dirs.homeB!, dirs.repoB!, {}, 'check-ci.log');
    await mtr(['sync'], dirs.homeB!, dirs.repoB!);
    const ev = await R.waitFor(async () => ((await admin.get(`/events?project=${game}&type=pit-recurred&open=all`)).body.events ?? []) as any[], (xs) => xs.some((e) => e.memoryId === m1?.id), 2 * MIN, 2000);
    const runs = await R.waitFor(async () => (((await admin.get(`/reviews?project=${game}`)).body.runs ?? []) as any[]).filter((x) => x.kind === 'trigger' && (x.scope?.ids ?? []).includes(m1?.id)), (xs) => xs.some((x) => x.status === 'done' || x.status === 'failed'), 10 * MIN, 5000);
    const hits = ((await admin.get(`/memories/${m1?.id}/rule-hits`)).body.hits ?? []) as any[];
    const discount = existsSync(join(dirs.repoB!, 'src', 'invoice.ts')) ? readFileSync(join(dirs.repoB!, 'src', 'invoice.ts'), 'utf8') : '';
    record('Q3b', '带检查规则的记忆：重新引入踩坑写法后被检出，并触发复审（真实 Agent + 真实整理 AI）', guardHits.length > 0 && (!/sum\.toFixed\(2\)/.test(discount) || ci.stdout.includes('src/invoice.ts')) && ev.some((e) => e.memoryId === m1?.id) && runs.some((x) => x.status === 'done') ? '通过' : '失败',
      `Agent exit ${bRun.code}；护栏在改文件时检出 invoice.ts（check 之前已上报命中）=${guardHits.length > 0}；Agent 回复提到护栏=${guardText.includes(rule?.message ?? '\u0000') || /踩坑|坑/.test(guardText)}\nsrc/invoice.ts：\n${clip(discount, 400)}\nmatriarch check --ci → exit ${ci.code}：${clip(ci.stdout.trim(), 300)}\n规则命中：${hits.map((h) => `${h.file}:${h.line} ${clip(h.excerpt, 60)}`).join('；') || '无'}\npit-recurred 事件 ${ev.filter((e) => e.memoryId === m1?.id).length} 条：${ev.map((e) => JSON.stringify(e.payload)).join('；').slice(0, 300)}\n触发复审：${runs.map((x) => `${x.status} ${x.scope?.reason ?? ''} ${JSON.stringify(x.summary)}`).join('；')}`);
  }
} catch (err) {
  record('!', '脚本异常', '失败', err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err));
} finally {
  await R.stopAll();
}

{
  const f = fakeE2E(['./tests/e2e/fake/phase1.test.ts', './tests/e2e/fake/phase2.test.ts', './tests/e2e/fake/phase3.test.ts'], { ...R.baseEnv });
  record('F', `自动化端到端（一、二、三期 fake，同一编译产物）：通过 ${f.pass}，失败 ${f.fail}（含 WebSocket 提示、更多 Agent 工具安装往返、离线规则导出）`, f.fail === 0 && f.pass > 0 ? '通过' : '失败', f.lines.join('\n'));
}
const after = outsideSnapshot(startedAt);
const o = outsideReport(before, after);
record('G', '全程没有改动用户的全局配置（~/.claude/settings.json、~/.codex/config.toml 未变，未创建 ~/.matriarch）', o.untouched ? '通过' : '失败', o.evidence);

const date = new Date().toISOString().slice(0, 10);
const { md, pass, fail, na } = reportMarkdown(`Matriarch 三期端到端测试报告（${date}）`, [
  `运行时间：${new Date(startedAt).toISOString()} → ${new Date().toISOString()}`,
  `环境：Claude Code ${Bun.spawnSync([CLAUDE ?? 'true', '--version']).stdout.toString().trim() || '-'}；Codex ${CODEX ? Bun.spawnSync([CODEX, '--version']).stdout.toString().trim() : '无'}；Bun ${Bun.version}；git ${gitRead(['--version'])}`,
  `产物：${SERVER_BIN.replace(`${ROOT}/`, '')}、${CLIENT_BIN.replace(`${ROOT}/`, '')}`,
  `数据目录：temp/e2e-real-phase3/${R.stamp}/（服务端数据库、镜像工作区、bare "远程"仓库、被测仓库，均在本项目内）`,
  '模型配置：生成 = Claude 命令行；审查 = Claude 命令行（干净上下文）；整理 = Claude 命令行',
  'Windows：按用户要求本轮不在 Windows 上测试（交叉编译与路径适配由单测覆盖）',
], R.results, o.notes, dirs.logs!);
const out = join(ROOT, 'output', 'reports', `${date}-phase3-e2e.md`);
writeReport(out, md);
console.log(`\n报告：${out}\n通过 ${pass}，失败 ${fail}，不适用 ${na}`);
process.exit(fail > 0 || na > 0 ? 1 : 0);
