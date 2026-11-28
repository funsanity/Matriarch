/**
 * 二期真实端到端（设计 §17 二期场景）：真实 Claude Code Agent + 真实模型
 * （生成 / 审查 / 整理 = Claude 命令行；冷启动导入时审查换成 Codex 命令行）+ 本地向量模型。
 * 所有数据在 temp/e2e-real-phase2/<时间戳>/；不改任何全局配置；不推送任何东西。
 * 预置记忆：服务端停机时直接写入数据目录里的数据库（与生产同一套 store 代码），之后所有动作都经编译产物与真实模型完成。
 * 用法：bun scripts/e2e-real-phase2.ts   报告：output/reports/<日期>-phase2-e2e.md
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { openDb } from '../apps/server/src/db/index';
import { getTypeByName } from '../apps/server/src/catalog/types';
import { getMemberByName } from '../apps/server/src/members/repo';
import { insertMemory, type NewMemory } from '../apps/server/src/memories/store';
import { templateText } from '../apps/server/src/curator/brief';
import { BUN_DIR, CLAUDE, CLIENT_BIN, clip, CODEX, createRun, fakeE2E, http, outsideReport, outsideSnapshot, reportMarkdown, ROOT, SERVER_BIN, writeReport } from './e2e-real-lib';

const startedAt = Date.now();
const before = outsideSnapshot(startedAt);
const R = createRun('phase2', ['homeA', 'homeB', 'homeC', 'repoA', 'repoB', 'repoC']);
const { dirs, record, mtr, git, run } = R;
const MODEL_DIR = join(ROOT, 'temp', 'spike-embed', 'models');
const SERVER_ENV = { MATRIARCH_EMBED_MODEL_DIR: MODEL_DIR, MATRIARCH_MAINTENANCE_INTERVAL_MS: '5000' };
const rounds: string[] = [];
const MIN = 60_000;

/** 漏召回场景的任务：提示与预置记忆没有共同词（关键词、文件名、标题与摘要里的词都不出现），只能靠报错特征（事后）或改写后的触发条件（事前）召回。 */
const TASK_PIT = '这个仓库的 `bun test` 现在有失败用例。请阅读并修改 src/cart.ts，让全部用例通过，然后再运行一次 `bun test` 确认。不要修改 test 目录下的文件。';

try {
  if (!CLAUDE) throw new Error('找不到 claude 命令行');
  const server = await R.startServer(SERVER_ENV);
  const login = await http(server).post('/auth/login', { name: 'admin', password: '7410' });
  const admin = http(server, login.body.token);

  // ---- 准备：项目、成员、令牌、仓库接入、模型 ----
  const game = (await admin.post('/projects', { code: 'game', name: '游戏' })).body.project.id as string;
  const tools = (await admin.post('/projects', { code: 'tools', name: '工具' })).body.project.id as string;
  for (const n of ['alice', 'bob', 'carol']) await admin.post('/members', { name: n, kind: 'human', password: `pw-${n}` });
  const members = (await admin.get('/members')).body.members as any[];
  const by = (n: string) => members.find((m) => m.name === n);
  const A = by('alice'), B = by('bob'), C = by('carol');
  const bot = (h: any) => members.find((m) => m.ownerId === h.id);
  const Abot = bot(A), Bbot = bot(B);
  for (const p of [game, tools]) {
    const roles = (await admin.get(`/projects/${p}/roles`)).body.roles.map((r: any) => ({ memberId: r.memberId, role: r.role }));
    await admin.put(`/projects/${p}/roles`, { roles: [...roles, ...[[A, 'maintainer'], [Abot, 'member'], [B, 'member'], [Bbot, 'member'], [C, 'member']].map(([m, role]: any) => ({ memberId: m.id, role }))] });
  }
  const tok = async (id: string) => (await admin.post(`/members/${id}/tokens`, { label: 'e2e-real-phase2' })).body.token as string;
  const tokens = { Abot: await tok(Abot.id), Bbot: await tok(Bbot.id) };
  const humanApi = async (n: string) => http(server, (await http(server).post('/auth/login', { name: n, password: `pw-${n}` })).body.token);
  const alice = await humanApi('alice'), bob = await humanApi('bob'), carol = await humanApi('carol');

  for (const repo of [dirs.repoA!, dirs.repoB!, dirs.repoC!]) R.newRepo(repo);
  // 依赖升级场景：repo-b 声明 Cocos Creator 3.7.2
  const pkgB = join(dirs.repoB!, 'package.json');
  writeFileSync(pkgB, JSON.stringify({ ...JSON.parse(readFileSync(pkgB, 'utf8')), creator: { version: '3.7.2' } }, null, 2));
  git(dirs.repoB!, 'commit', '-qam', 'chore: creator 3.7.2');
  for (const [home, repo, token] of [[dirs.homeA, dirs.repoA, tokens.Abot], [dirs.homeB, dirs.repoB, tokens.Bbot], [dirs.homeC, dirs.repoC, tokens.Bbot]] as const) {
    await mtr(['profile', 'add', '--name', 'bot', '--token', token, '--server', server], home!, repo!);
    await mtr(['install', 'claude', '--as', 'bot', '--project', 'game'], home!, repo!, {}, `install-${repo!.split('/').pop()}.log`);
  }
  await admin.put('/models', { generator: { kind: 'claude-cli' }, reviewer: { kind: 'claude-cli' }, curator: { kind: 'claude-cli' } });
  rounds.push('生成 = Claude 命令行；审查 = Claude 命令行（干净上下文）；整理 = Claude 命令行');

  // ---- 预置记忆（停机写库）：重复、错误、漏召回、依赖版本、可提炼为标准 ----
  await R.stopServer();
  const ids: Record<string, string> = {};
  {
    const db = openDb(join(dirs.data!, 'matriarch.sqlite'));
    const typeId = getTypeByName(db, '项目知识')!.id;
    const adminId = getMemberByName(db, 'admin')!.id;
    const actor = { kind: 'human', memberId: adminId } as const;
    const mk = (key: string, projectId: string, o: { title: string; summary: string; problem: string; cause: string; solution: string; files?: string[]; errors?: string[]; keywords: string[]; appliesTo?: { pkg: string; range: string }[]; authorId?: string }) => {
      const m: NewMemory = {
        projectId, typeId, languageIds: [], tags: [], title: o.title, summary: o.summary,
        body: { problem: o.problem, cause: o.cause, attempts: '先按直觉改了一版，测试仍然失败。', solution: o.solution, verification: '单元测试全部通过，并在预发环境复现确认修复。', limits: '' },
        triggers: { files: o.files ?? [], errorSignatures: o.errors ?? [], keywords: o.keywords }, appliesTo: o.appliesTo ?? [],
        status: 'active', authorId: o.authorId ?? adminId, tool: 'claude', source: { kind: 'agent', ref: 'seed' }, evidence: [],
        review: { score: 90, comments: '预置', model: 'seed' }, threadId: null, mergedInto: null, approvedBy: adminId, expiresAt: null,
      };
      ids[key] = insertMemory(db, m, actor).id;
    };
    // 手动复审（先确认）用的一对重复
    mk('dup1a', game, { title: '下单接口超时要重试 3 次并指数退避', summary: '下单请求超时后最多重试 3 次，间隔 200ms、400ms、800ms', problem: '高峰期下单接口偶发超时，用户看到下单失败', cause: '网关偶发 502，客户端没有重试', solution: '对幂等的下单请求加 3 次指数退避重试', keywords: ['超时', '重试', '下单'] });
    mk('dup1b', game, { title: '下单请求超时：重试三次，退避间隔翻倍', summary: '下单超时最多重试三次，每次等待时间翻倍（200/400/800 毫秒）', problem: '下单偶尔超时失败', cause: '网关 502 时没有重试', solution: '幂等下单请求重试三次，退避翻倍', keywords: ['超时', '重试', '退避'] });
    // "对整理 AI 说"合并用的一对
    mk('dup3a', game, { title: '日志里不要打印用户手机号', summary: '写日志前把手机号脱敏为 138****1234', problem: '日志平台里能看到完整手机号', cause: '直接把请求体写进日志', solution: '统一用 maskPhone() 脱敏后再写日志', keywords: ['日志', '手机号', '脱敏'] });
    mk('dup3b', game, { title: '手机号写日志前必须脱敏', summary: '日志中的手机号要打码（保留前 3 后 4 位）', problem: '安全审计发现日志泄露手机号', cause: '请求日志未脱敏', solution: '日志中间件里对手机号字段打码', keywords: ['手机号', '日志', '安全'] });
    // "错误"反馈 → 触发复审（直接执行模式下 AI 删除）→ 抽查推翻
    mk('wrong', game, { title: '周三下午三点和产品对一下需求', summary: '记得带上原型图和上周的问题清单', problem: '临时日程提醒', cause: '无', solution: '按时参会', keywords: ['开会', '日程'] });
    // 漏召回：触发条件写偏（文件与关键词都对不上），只有报错特征能在出错后匹配
    mk('pit', game, { title: '三位小数单价合计舍错一分（E_ROUNDING）', summary: '1.005 这类单价按浮点乘 100 再 round 会得到 1.00；先按字符串换算成整数厘再舍入到分', problem: '单价 1.005 合计显示 1.00，报 E_ROUNDING', cause: '1.005 在二进制浮点里是 1.00499999…，Math.round(x*100) 与 toFixed(2) 都会舍错', solution: '把单价按字符串解析成整数厘（×1000）后再四舍五入到分', files: ['src/legacy/money.ts'], errors: ['E_ROUNDING'], keywords: ['legacy-money'] });
    // 依赖升级：只适用于 Cocos Creator 3.7.x
    mk('dep', game, { title: 'Cocos Creator 3.7 下 SafeArea 要挂在 Canvas 子节点', summary: '3.7.x 的 SafeArea 挂在 Canvas 本身不生效', problem: '刘海屏遮挡顶栏', cause: '3.7 的 SafeArea 只对子节点生效', solution: '把 SafeArea 挂到 Canvas 下的根节点', keywords: ['SafeArea', '刘海屏'], appliesTo: [{ pkg: 'cocos-creator', range: '3.7.x' }] });
    // 可提炼为团队标准（跨项目）
    mk('std1', game, { title: '金额一律用整数分存储和计算', summary: '订单、优惠、运费都用整数分，展示时再除以 100', problem: '多处金额累加出现 0.01 误差', cause: '浮点数无法精确表示十进制小数', solution: '数据库与代码里金额都存整数分', keywords: ['金额', '整数分'], authorId: A.id });
    mk('std2', tools, { title: '报表金额字段使用整数分避免误差', summary: '报表统计金额先按分累加再格式化', problem: '月报合计比明细多一分钱', cause: '浮点累加误差', solution: '按整数分累加，最后再格式化成元', keywords: ['报表', '金额'], authorId: B.id });
    // 定时复审（直接执行）用的一对重复，放在 tools 项目，定时只圈定 tools
    mk('dup2a', tools, { title: '列表页图片懒加载要设置占位高度', summary: '懒加载图片先用固定高度占位，避免加载完成后页面跳动', problem: '滚动列表时内容上下跳动', cause: '图片加载前高度为 0', solution: '给图片容器设置 aspect-ratio 占位', keywords: ['懒加载', '图片', '占位'] });
    mk('dup2b', tools, { title: '图片懒加载未设占位高度导致页面跳动', summary: '懒加载图片要预留高度（aspect-ratio），否则加载后布局抖动', problem: '列表页布局抖动', cause: '懒加载图片没有占位', solution: '容器设置 aspect-ratio 预留空间', keywords: ['懒加载', '布局抖动'] });
    db.run('delete from briefs');
    db.close();
  }
  // 重启：启动即补建向量；维护任务每 5 秒一次（定时复审、每周简报到点由设置决定）
  await R.startServer(SERVER_ENV);
  const mem = async (id: string) => (await admin.get(`/memories/${id}`)).body.memory;
  const runsOf = async (project: string) => ((await admin.get(`/reviews?project=${project}`)).body.runs ?? []) as any[];

  // ---- P9：混合检索（服务端在线 + 离线评测）----
  {
    const s = await R.waitFor(() => admin.get(`/search?project=${game}&q=${encodeURIComponent('日志里把电话号码打码')}`), (r) => r.body.mode === 'hybrid', 3 * MIN);
    const hit = (s.body.hits ?? s.body.results ?? []).map((h: any) => h.entry?.id ?? h.id);
    const evalRun = Bun.spawnSync([join(BUN_DIR, 'bun'), 'tests/e2e/real/search-eval.ts', '--report'], { cwd: ROOT, env: { ...R.baseEnv, MATRIARCH_EMBED_MODEL_DIR: MODEL_DIR } });
    const evalOut = evalRun.stdout.toString();
    const concl = evalOut.match(/\*\*结论：(.+?)\*\*/)?.[1] ?? '';
    const [kw, hy] = [concl.match(/关键词命中 (\d+)/)?.[1], concl.match(/混合命中 (\d+)/)?.[1]].map(Number);
    record('P9', '混合检索对中文同义表述的召回优于纯关键词（在线检索 + 20×20 评测）', s.body.mode === 'hybrid' && (hit.includes(ids.dup3a) || hit.includes(ids.dup3b)) && hy! > kw! ? '通过' : '失败',
      `在线：查询"日志里把电话号码打码" mode=${s.body.mode} 命中 ${hit.length} 条（含预置脱敏记忆=${hit.includes(ids.dup3a) || hit.includes(ids.dup3b)}）\n离线评测：${concl}\n报告：output/reports/${new Date().toISOString().slice(0, 10)}-search-eval.md`);
  }

  // ---- P7：每周简报（重启时维护任务到点生成，整理 AI 写正文）----
  {
    const list = await R.waitFor(() => admin.get('/briefs'), (r) => (r.body.briefs ?? []).length > 0, 5 * MIN, 5000);
    const b = list.body.briefs?.[0];
    const full = b ? (await admin.get(`/briefs/${b.id}`)).body.brief : null;
    const notified = (await alice.get(`/sync?project=${game}`)).body;
    const aliceGot = (notified.notifications ?? []).some((n: any) => n.kind === 'weekly-brief');
    const byAi = full && full.text !== templateText(full.stats);
    record('P7', '生成每周简报（整理 AI 撰写，管理员与维护者收到通知）', full && byAi && aliceGot ? '通过' : '失败', full ? `${full.week}：AI 撰写=${byAi}；维护者 alice 收到通知=${aliceGot}\n统计：${JSON.stringify(full.stats).slice(0, 300)}\n正文：${clip(full.text, 500)}` : '没有生成简报');
  }

  // ---- P1a：手动复审（确认模式）→ 合并建议 → 人工确认（合并先确认）----
  {
    const est = (await admin.get(`/reviews/estimate?project=${game}&ids=${ids.dup1a},${ids.dup1b}`)).body;
    const r = await admin.post('/reviews?wait=1', { scope: { projectId: game, ids: [ids.dup1a, ids.dup1b] } });
    const run1 = r.body.run;
    const props = ((await admin.get(`/reviews/${run1?.id}`)).body.proposals ?? []) as any[];
    const merge = props.find((p) => p.kind === 'merge');
    const applied = merge ? await alice.post(`/proposals/${merge.id}/apply`) : null;
    const [a, b] = [await mem(ids.dup1a!), await mem(ids.dup1b!)];
    const merged = [a, b].filter((m) => m.status === 'merged').length === 1;
    record('P1a', '手动复审一次并报告：确认模式下产生合并建议，人工确认后执行', run1?.status === 'done' && merge && applied?.status === 200 && merged ? '通过' : '失败',
      `预计调用 ${JSON.stringify(est)}；运行 ${run1?.status} 汇总 ${JSON.stringify(run1?.summary)}\n建议：${props.map((p) => `${p.kind}(${p.reason})`).join('；')}\n确认 → ${applied?.status}；结果：${a.title}=${a.status}，${b.title}=${b.status}`);
  }

  // ---- P8："对整理 AI 说"完成一次合并 ----
  {
    const c = await admin.post('/curator/commands', { text: '把 game 项目里讲"日志里手机号要脱敏"的那几条记忆合并成一条', projectId: game });
    const merge = (c.body.proposals ?? []).find((p: any) => p.kind === 'merge');
    const conf = c.body.command ? await admin.post(`/curator/commands/${c.body.command.id}/confirm`) : null;
    const [a, b] = [await mem(ids.dup3a!), await mem(ids.dup3b!)];
    const merged = [a, b].filter((m) => m.status === 'merged').length === 1;
    record('P8', '"对整理 AI 说"：先预览为合并建议，确认后执行', merge && conf?.body.command?.status === 'confirmed' && merged ? '通过' : '失败',
      `回复：${clip(c.body.reply ?? '', 300)}\n预览建议：${(c.body.proposals ?? []).map((p: any) => `${p.kind}[${p.memoryIds.length}]`).join('、')}\n确认 → ${conf?.body.command?.status}${conf?.body.error ? `（${conf.body.error}）` : ''}；${a.status} / ${b.status}`);
  }

  // ---- P5：漏召回自学习（真实 Agent 漏召回 → 整理 AI 改写 → 另一个真实 Agent 被事前召回）----
  {
    await R.mtr(['sync'], dirs.homeB!, dirs.repoB!);
    const run1 = await R.runClaudeAgent(dirs.repoB!, dirs.homeB!, TASK_PIT, 'agent-miss.log');
    await R.mtr(['sync'], dirs.homeB!, dirs.repoB!);
    const ev = await R.waitFor(async () => ((await admin.get(`/events?project=${game}&type=missed-recall&open=all`)).body.events ?? []) as any[], (xs) => xs.some((e) => e.memoryId === ids.pit), 2 * MIN);
    const relearnRun = await R.waitFor(async () => (await runsOf(game)).filter((x) => x.scope?.relearn), (xs) => xs.some((x) => x.status === 'done' || x.status === 'failed'), 10 * MIN, 5000);
    const prop = ((await admin.get(`/proposals?project=${game}&memory=${ids.pit}`)).body.proposals ?? []).find((p: any) => p.kind === 'relearn');
    const apply = prop?.status === 'proposed' ? await alice.post(`/proposals/${prop.id}/apply`) : null;
    const pit = await mem(ids.pit!);
    await R.mtr(['sync'], dirs.homeC!, dirs.repoC!);
    const run2 = await R.runClaudeAgent(dirs.repoC!, dirs.homeC!, TASK_PIT, 'agent-recall.log');
    await R.mtr(['sync'], dirs.homeC!, dirs.repoC!);
    const reads = (((await bob.get(`/reads?member=${Bbot.id}`)).body.reads ?? []) as any[]).filter((r) => r.kind === 'inject' && r.memoryIds.includes(ids.pit) && r.at > (ev[0]?.createdAt ?? ''));
    const before = reads.filter((r) => !(r.reason ?? '').startsWith('这个错误团队遇到过'));
    const missedAgain = ((await admin.get(`/events?project=${game}&type=missed-recall`)).body.events ?? []).filter((e: any) => e.memoryId === ids.pit && e.status === 'open').length;
    record('P5', '漏召回自学习：真实 Agent 漏召回 → 整理 AI 改写触发条件 → 同样任务被事前召回', ev.some((e) => e.memoryId === ids.pit) && relearnRun.some((x) => x.status === 'done') && before.length > 0 ? '通过' : '失败',
      `第一次 Agent exit ${run1.code}；漏召回事件 ${ev.filter((e) => e.memoryId === ids.pit).length} 条\n改写运行：${relearnRun.map((x) => `${x.status} ${JSON.stringify(x.summary)}`).join('；')}\n改写建议 ${prop?.status ?? '无'}${apply ? ` → 人工确认 ${apply.status}` : ''}\n改写后触发条件：files=${pit.triggers.files.join(',')} keywords=${pit.triggers.keywords.join(',')} errors=${pit.triggers.errorSignatures.join(',')}\n第二次 Agent exit ${run2.code}；事前注入 ${before.length} 次（${before.map((r) => r.reason).join('；')}）；仍未处理的漏召回 ${missedAgain}`);
  }

  // ---- P3 + P4 前半：直接执行 + 抽查全抽；"错误"反馈触发复审 ----
  await admin.patch('/settings', { executionMode: 'direct', spotCheck: { rates: { 'review-pass': 1, 'auto-activate': 1, update: 1, expire: 1, merge: 1, delete: 1, promote: 1, relearn: 1 }, minDecided: 2 } });
  {
    for (const [h, why] of [[bob, '这不是经验，只是一条早已过去的日程提醒'], [carol, '没有任何可复用的内容'], [alice, '误存的个人日程，应该删掉']] as const) await h.post(`/memories/${ids.wrong}/feedback`, { value: 'wrong', reason: why });
    // 只看由这次"错误"反馈触发的运行（之前 P5 的漏召回也会产生触发型运行）
    const t = await R.waitFor(async () => (await runsOf(game)).filter((x) => x.kind === 'trigger' && (x.scope?.reason ?? '').includes('"错误"反馈')), (xs) => xs.some((x) => x.status === 'done' || x.status === 'failed'), 10 * MIN, 5000);
    const run3 = t.find((x) => x.status === 'done') ?? t[0];
    const w = await mem(ids.wrong!);
    record('P3', '"错误"反馈触发复审（整理 AI 真实运行）', run3?.status === 'done' && w.reviewedAt ? '通过' : '失败', `触发运行：${t.map((x) => `${x.status} ${x.scope?.reason ?? ''}`).join('；')}\n汇总 ${JSON.stringify(run3?.summary)}\n该记忆现在 ${w.status}，reviewedAt=${w.reviewedAt}`);
  }

  // ---- P1b：定时复审（直接执行，tools 项目）----
  {
    await admin.patch('/settings', { reviewSchedule: { enabled: true, hour: new Date().getHours(), dailyQuota: 10, projectIds: [tools] } });
    const runs = await R.waitFor(async () => (await admin.get('/reviews')).body.runs as any[], (xs) => xs.some((x) => x.kind === 'scheduled' && x.status === 'done'), 10 * MIN, 5000);
    const s = runs.find((x) => x.kind === 'scheduled');
    const [a, b] = [await mem(ids.dup2a!), await mem(ids.dup2b!)];
    record('P1b', '定时复审一次（直接执行）并报告净减少', s?.status === 'done' && s.summary.netReduction >= 1 ? '通过' : '失败', `定时运行 ${s?.status} 汇总 ${JSON.stringify(s?.summary)}\n${a.title}=${a.status}；${b.title}=${b.status}`);
    record('P2a', '合并：直接执行模式下 AI 直接合并（另一次为 P1a 的先确认）', [a, b].filter((m) => m.status === 'merged').length === 1 ? '通过' : '失败', `${a.status} / ${b.status}`);
  }

  // ---- P4：抽查卡片推翻 AI 删除 → 自动撤销；推翻率超限 → 整理 AI 被暂停 ----
  {
    const cards = ((await alice.get('/spot-checks?status=pending')).body.spotChecks ?? []) as any[];
    const del = cards.find((c) => c.role === 'curator' && c.action === 'delete' && c.memoryIds.includes(ids.wrong)) ?? cards.find((c) => c.role === 'curator' && c.action === 'delete');
    const other = cards.find((c) => c.role === 'curator' && c !== del);
    const conf = other ? await alice.post(`/spot-checks/${other.id}/confirm`) : null;
    const over = del ? await alice.post(`/spot-checks/${del.id}/overturn`, { note: '端到端：故意推翻，验证撤销与护栏' }) : null;
    const w = await mem(del?.memoryIds?.[0] ?? ids.wrong!);
    const settings = (await admin.get('/settings')).body.settings;
    record('P4', '抽查卡片推翻一次 AI 删除，操作被自动撤销；推翻率超限后整理 AI 被暂停', del?.action === 'delete' && over?.status === 200 && w.status === 'active' && settings.aiRolePaused.curator ? '通过' : '失败',
      `待抽查 ${cards.length} 张：${cards.map((c) => `${c.role}/${c.action}`).join('、')}\n确认另一张 → ${conf?.status}；推翻 ${del?.action ?? '（无 AI 删除卡片）'} → ${over?.status}\n被删记忆现在 ${w.status}；curator 暂停=${settings.aiRolePaused.curator}`);
  }

  // ---- P2b：升级为团队标准（"对整理 AI 说"提炼，人类确认）→ 原条目并入、点赞被继承 ----
  {
    for (const h of [alice, bob, carol]) await h.post(`/memories/${ids.std1}/like`);
    await bob.post(`/memories/${ids.std2}/like`);
    const likers = new Set<string>();
    for (const id of [ids.std1!, ids.std2!]) for (const l of (await admin.get(`/memories/${id}`)).body.likes?.likers ?? []) likers.add(l.id);
    const c = await admin.post('/curator/commands', { text: '把 game 和 tools 里"金额用整数分"的两条经验提炼升级为一条团队标准' });
    const promote = (c.body.proposals ?? []).find((p: any) => p.kind === 'promote');
    const conf = c.body.command ? await admin.post(`/curator/commands/${c.body.command.id}/confirm`) : null;
    const [s1, s2] = [await mem(ids.std1!), await mem(ids.std2!)];
    const stdId = s1.mergedInto ?? s2.mergedInto;
    const std = stdId ? (await admin.get(`/memories/${stdId}`)).body : null;
    record('P2b', '升级为团队标准：原条目并入，点赞被继承', promote && s1.status === 'merged' && s2.status === 'merged' && likers.size >= 2 && std?.likes?.total === likers.size ? '通过' : '失败',
      `回复：${clip(c.body.reply ?? '', 300)}\n建议：${(c.body.proposals ?? []).map((p: any) => p.kind).join('、')}；确认 → ${conf?.body.command?.status}${conf?.body.error ? `（${conf.body.error}）` : ''}\n来源：${s1.status} / ${s2.status}；标准《${std?.memory?.title ?? '-'}》点赞 ${std?.likes?.total ?? '-'}；来源去重后的点赞人 ${likers.size}（作者不能给自己点赞；同一人只算一次）`);
  }

  // ---- P6：依赖升级自动复查 ----
  {
    await R.mtr(['sync'], dirs.homeB!, dirs.repoB!); // 建立依赖快照
    writeFileSync(pkgB, JSON.stringify({ ...JSON.parse(readFileSync(pkgB, 'utf8')), creator: { version: '3.8.0' } }, null, 2));
    git(dirs.repoB!, 'commit', '-qam', 'chore: upgrade creator 3.8.0');
    await R.mtr(['sync'], dirs.homeB!, dirs.repoB!, {}, 'sync-upgrade.log');
    const ev = await R.waitFor(async () => ((await admin.get(`/events?project=${game}&type=version-mismatch&open=all`)).body.events ?? []) as any[], (xs) => xs.some((e) => e.memoryId === ids.dep), MIN);
    const runs = await R.waitFor(async () => (await runsOf(game)).filter((x) => x.kind === 'trigger' && (x.scope?.ids ?? []).includes(ids.dep)), (xs) => xs.some((x) => x.status === 'done'), 10 * MIN, 5000);
    const d = await mem(ids.dep!);
    record('P6', '依赖升级自动复查（员工端检测 3.7.2 → 3.8.0 → 上报 → 整理 AI 复审）', ev.some((e) => e.memoryId === ids.dep) && runs.some((x) => x.status === 'done') ? '通过' : '失败',
      `事件：${ev.filter((e) => e.memoryId === ids.dep).map((e) => JSON.stringify(e.payload)).join('；')}\n复审：${runs.map((x) => `${x.status} ${x.scope?.reason ?? ''} ${JSON.stringify(x.summary)}`).join('；')}\n记忆现在 ${d.status}，reviewedAt=${d.reviewedAt}`);
  }

  // ---- P10：冷启动导入（审查换成 Codex 命令行）----
  {
    if (CODEX) {
      await admin.put('/models', { reviewer: { kind: 'codex-cli', binary: CODEX } });
      rounds.push('冷启动导入：生成 = Claude 命令行；审查 = Codex 命令行（经用户已配置的中转）');
    } else rounds.push('冷启动导入：本机没有 Codex，审查仍为 Claude 命令行');
    const repo = dirs.repoA!;
    writeFileSync(join(repo, 'src', 'shipping.ts'), `import type { Item } from './cart';\n\n/** 运费：小计满 99 元免运费，否则 8 元。 */\nexport function shipping(items: Item[]): number {\n  const subtotal = items.reduce((s, i) => s + i.price * i.qty, 0);\n  return subtotal >= 99 ? 0 : 8;\n}\n`);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'feat: 满 99 免运费');
    writeFileSync(join(repo, 'src', 'shipping.ts'), `import type { Item } from './cart';\n\n/** 运费：小计满 99 元免运费，否则 8 元。按分（整数）比较，避免浮点累加误差。 */\nexport function shipping(items: Item[]): number {\n  const cents = items.reduce((s, i) => s + Math.round(i.price * 100) * i.qty, 0);\n  return cents >= 9900 ? 0 : 8;\n}\n`);
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', [
      'fix(shipping): 小计正好 99.00 仍收 8 元运费（E_SHIPPING）',
      '',
      '现象：商品 1.07 + 64.57 + 33.36 合计应为 99.00 免运费，实际收了 8 元运费。',
      '原因：浮点累加得到 98.99999999999999，>= 99 判断失败。',
      '试过：subtotal >= 99 - 0.001 加容差 → 只是掩盖误差，换阈值又会出错，放弃。',
      '解决：每行先换算成整数分累加，再与 9900 分比较；以后金额阈值判断都先换成整数分。',
      '验证：手工计算 1.07+64.57+33.36 的三组用例与 bun test 全部通过。',
    ].join('\n'));
    const est = await R.mtr(['import', '--git', '2', '--dry-run'], dirs.homeA!, repo, {}, 'import-dry.log');
    const imp = await R.mtr(['import', '--git', '2', '--yes'], dirs.homeA!, repo, {}, 'import.log');
    const all = [...((await admin.get(`/memories?project=${game}&status=pending&limit=100`)).body.memories ?? []), ...((await admin.get(`/memories?project=${game}&status=active&limit=100`)).body.memories ?? [])] as any[];
    const imported = all.filter((m) => m.source?.kind === 'import');
    const returned = /未通过|退回/.test(imp.stdout);
    record('P10', '冷启动导入：从带验证说明的修复提交产出候选，并经过审查', imp.code === 0 && (imported.length > 0 || returned) ? '通过' : '失败',
      `预估：${clip(est.stdout.trim(), 300)}\n导入输出：${clip(imp.stdout.trim(), 600)}\n导入的记忆：${imported.map((m) => `《${m.title}》${m.status} 审查 ${m.review?.score} 分（${m.review?.model}）`).join('；') || '无'}`);
  }
} catch (err) {
  record('!', '脚本异常', '失败', err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err));
} finally {
  await R.stopAll();
}

// ---- 自动化场景（同一编译产物、fake 模型）：一、二期 fake 端到端 ----
{
  const f = fakeE2E(['./tests/e2e/fake/phase1.test.ts', './tests/e2e/fake/phase2.test.ts'], { ...R.baseEnv });
  record('F', `自动化端到端（tests/e2e/fake 一期 + 二期，同一编译产物，fake 模型）：通过 ${f.pass}，失败 ${f.fail}`, f.fail === 0 && f.pass > 0 ? '通过' : '失败', f.lines.join('\n'));
}

const after = outsideSnapshot(startedAt);
const o = outsideReport(before, after);
record('G', '全程没有改动用户的全局配置（~/.claude/settings.json、~/.codex/config.toml 未变，未创建 ~/.matriarch）', o.untouched ? '通过' : '失败', o.evidence);

const date = new Date().toISOString().slice(0, 10);
const { md, pass, fail, na } = reportMarkdown(`Matriarch 二期端到端测试报告（${date}）`, [
  `运行时间：${new Date(startedAt).toISOString()} → ${new Date().toISOString()}`,
  `环境：Claude Code ${Bun.spawnSync([CLAUDE ?? 'true', '--version']).stdout.toString().trim() || '-'}；Codex ${CODEX ? Bun.spawnSync([CODEX, '--version']).stdout.toString().trim() : '无'}；Bun ${Bun.version}`,
  `产物：${SERVER_BIN.replace(`${ROOT}/`, '')}、${CLIENT_BIN.replace(`${ROOT}/`, '')}（单文件可执行）；本地向量模型 Xenova/bge-small-zh-v1.5（q8，不联网）`,
  `数据目录：temp/e2e-real-phase2/${R.stamp}/（服务端数据库、三个被测仓库、员工端配置，均在本项目内）`,
  `模型配置：${rounds.join('；')}`,
  '预置记忆在服务端停机时直接写入数据库（同一套 store 代码），其余动作都经编译产物与真实模型完成',
], R.results, o.notes, dirs.logs!);
const file = join(ROOT, 'output', 'reports', `${date}-phase2-e2e.md`);
writeReport(file, md);
console.log(`\n报告：${file}\n通过 ${pass}，失败 ${fail}，不适用 ${na}`);
process.exit(fail > 0 || na > 0 ? 1 : 0);
