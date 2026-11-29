/**
 * 真实端到端：一键安装 / 停止 / 卸载（macOS，本机真实 launchd + 真实 Claude Code）。
 * - 服务端：解压 output/release 里本机平台的安装包 → install.sh（终端问答，自启选“否”）→ 环境检查 + 真实下载向量模型
 *   → launchd 托管（plist 写在本次运行目录，MATRIARCH_SERVICE_DIR）→ 自启开关 / 停止 / 启动 / 重启 → 卸载（数据保留）。
 * - 员工端：curl … | sh 一行命令（HOME 指向本次运行目录）→ 登录 + Agent 档案 + 体检 → 仓库里 matriarch install（零参数）
 *   → 真实 Claude Code 经 MCP 调用 → pause / resume → self-uninstall → 重新安装 → uninstall.sh --purge。
 * 先运行：bun run build && bun run build --release --platforms <本机平台>
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { clientFileName, platformKey } from '../apps/shared/src/platforms';
import { CLAUDE, createRun, freePort, http, outsideReport, outsideSnapshot, reportMarkdown, ROOT, writeReport } from './e2e-real-lib';

const HOME = homedir();
const KEY = platformKey(process.platform, process.arch);
if (process.platform !== 'darwin' || !KEY) throw new Error('本脚本只在 macOS 上运行');
const R = createRun('onboarding', ['pkg', 'svc', 'emp', 'repo']);
const { dirs, record } = R;
const startedAt = Date.now();
const before = outsideSnapshot(startedAt);
const statOf = (p: string) => (existsSync(p) ? `${statSync(p).size}@${statSync(p).mtimeMs}` : 'absent');
const launchAgents = () => (existsSync(join(HOME, 'Library', 'LaunchAgents')) ? readdirSync(join(HOME, 'Library', 'LaunchAgents')).filter((n) => n.includes('matriarch')) : []);
const watch = { zshrc: statOf(join(HOME, '.zshrc')), bashrc: statOf(join(HOME, '.bashrc')), bun: statOf(join(HOME, '.bun')), agents: launchAgents().join(',') };

const uid = process.getuid!();
/** 在伪终端里运行命令：看到提示文字（argv[1]）后输入一行答案（argv[2]）。 */
const PTY_DRIVER = `import os, pty, sys, select
pat, ans, cmd = sys.argv[1].encode(), (sys.argv[2] + '\\n').encode(), sys.argv[3:]
pid, fd = pty.fork()
if pid == 0:
    os.execvp(cmd[0], cmd)
buf, answered = b'', False
while True:
    r, _, _ = select.select([fd], [], [], 900)
    if not r: break
    try: chunk = os.read(fd, 4096)
    except OSError: break
    if not chunk: break
    sys.stdout.buffer.write(chunk); sys.stdout.flush()
    buf += chunk
    if not answered and pat in buf:
        os.write(fd, ans); answered = True
_, st = os.waitpid(pid, 0)
sys.exit(os.waitstatus_to_exitcode(st))
`;
const label = `io.matriarch.e2e-${R.stamp.slice(11, 19).replace(/-/g, '')}`;
const prefix = join(R.root, 'srv');
const port = await freePort();
const url = `http://127.0.0.1:${port}`;
const serverBin = join(prefix, 'matriarch-server');
const svcEnv: Record<string, string> = { ...R.baseEnv, MATRIARCH_SERVICE_DIR: dirs.svc! };
delete svcEnv.MATRIARCH_BIN;

const sh = (cmd: string[], opts: { cwd?: string; env?: Record<string, string>; input?: string; timeoutMs?: number } = {}) => {
  const p = Bun.spawnSync(cmd, { cwd: opts.cwd ?? R.root, env: opts.env ?? svcEnv, stdin: opts.input === undefined ? 'ignore' : new TextEncoder().encode(opts.input), timeout: opts.timeoutMs ?? 120_000 });
  const out = p.stdout.toString() + p.stderr.toString();
  writeFileSync(join(dirs.logs, `${Date.now()}-${cmd.map((c) => c.split('/').pop()).join('_').slice(0, 60).replace(/[^\w.-]/g, '_')}.log`), `$ ${cmd.join(' ')}\n${out}`);
  return { code: p.exitCode ?? -1, out };
};
const alive = async () => fetch(`${url}/api/v1/install-info`).then((r) => r.ok).catch(() => false);
const waitAlive = async (want: boolean, ms = 30_000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if ((await alive()) === want) return true;
    await Bun.sleep(300);
  }
  return false;
};
const launchd = () => sh(['launchctl', 'print', `gui/${uid}/${label}`]);
const plistText = () => readFileSync(join(dirs.svc, `${label}.plist`), 'utf8');
const runAtLoad = () => /<key>RunAtLoad<\/key>\s*<(true|false)\/>/.exec(plistText())?.[1];

try {
  // ---------- O1 服务端一键安装（终端问答） ----------
  {
    const tgz = join(ROOT, 'output', 'release', `matriarch-server-${KEY}.tar.gz`);
    if (!existsSync(tgz)) throw new Error(`缺少安装包 ${tgz}，先运行 bun run build --release`);
    sh(['tar', '-xzf', tgz, '-C', dirs.pkg]);
    const pkg = join(dirs.pkg, `matriarch-server-${KEY}`);
    // 伪终端驱动（python3 pty）：install 会提问；端口与地址由参数给出，只剩“开机自动启动？”—— 看到提问后回答 n
    const driver = join(dirs.logs!, 'pty-driver.py');
    writeFileSync(driver, PTY_DRIVER);
    const r = sh(['python3', driver, '开机自动启动', 'n', join(pkg, 'install.sh'), '--prefix', prefix, '--port', String(port), '--public-url', url, '--label', label], { timeoutMs: 600_000 });
    const asked = /开机自动启动？/.test(r.out);
    const conf = JSON.parse(readFileSync(join(prefix, 'server.json'), 'utf8'));
    const model = join(prefix, 'data', 'models', 'Xenova', 'bge-small-zh-v1.5');
    const modelFiles = existsSync(model) ? readdirSync(model, { recursive: true }).map(String).filter((f) => !statSync(join(model, f)).isDirectory()) : [];
    const info = await fetch(`${url}/api/v1/install-info`).then((x) => x.json()).catch(() => null) as any;
    const avail = (info?.platforms ?? []).filter((p: any) => p.available).map((p: any) => p.key);
    const ld = launchd();
    const ok = r.code === 0 && asked && conf.autostart === false && runAtLoad() === 'false' && ld.code === 0 && /state = running/.test(ld.out)
      && modelFiles.length >= 4 && avail.length === 5 && /admin \/ 7410/.test(r.out) && r.out.includes(`curl -fsSL "${url}/install.sh`);
    record('O1', '服务端一键安装：终端问答（开机自启确认，选否）→ 环境检查 → 真实下载向量模型 → launchd 托管并启动 → 打印后台地址、初始账号、员工安装命令', ok ? '通过' : '失败',
      `install.sh exit ${r.code}；问到开机自启=${asked}；server.json autostart=${conf.autostart}；plist RunAtLoad=${runAtLoad()}\nlaunchctl print：${/state = \w+/.exec(ld.out)?.[0] ?? ld.out.slice(0, 200)}\n向量模型文件：${modelFiles.join('、')}\ninstall-info 可下载平台：${avail.join('、')}\n--- 安装输出（节选）---\n${r.out.slice(-2500)}`);
  }

  // ---------- O2 开机自启：之后可修改 ----------
  {
    const on = sh([serverBin, 'autostart', 'on']);
    const afterOn = runAtLoad();
    const st1 = sh([serverBin, 'status']);
    const off = sh([serverBin, 'autostart', 'off']);
    const afterOff = runAtLoad();
    const conf = JSON.parse(readFileSync(join(prefix, 'server.json'), 'utf8'));
    const ok = on.code === 0 && afterOn === 'true' && /开机自启[：:]\s*(开|已开启|on)/.test(st1.out) && off.code === 0 && afterOff === 'false' && conf.autostart === false && (await alive());
    record('O2', '开机自启之后可修改：autostart on → plist RunAtLoad=true、status 显示开启；autostart off → 恢复关闭；服务保持运行', ok ? '通过' : '失败',
      `on: exit ${on.code} RunAtLoad=${afterOn}\n${on.out}\nstatus:\n${st1.out}\noff: exit ${off.code} RunAtLoad=${afterOff}；server.json autostart=${conf.autostart}；服务在线=${await alive()}`);
  }

  // ---------- O3 停止 / 启动 / 重启 / 状态 ----------
  {
    const pid = () => /PID\s*(\d+)/.exec(sh([serverBin, 'status']).out)?.[1];
    const pid0 = pid();
    const stop = sh([serverBin, 'stop']);
    const down = await waitAlive(false, 15_000);
    const ldStopped = launchd().code !== 0;
    const stStopped = sh([serverBin, 'status']).out;
    const start = sh([serverBin, 'start']);
    const up = await waitAlive(true, 30_000);
    const pid1 = pid();
    const restart = sh([serverBin, 'restart']);
    const up2 = await waitAlive(true, 30_000);
    const pid2 = pid();
    const ok = stop.code === 0 && down && ldStopped && /未运行|已停止/.test(stStopped) && start.code === 0 && up && restart.code === 0 && up2 && !!pid1 && !!pid2 && pid1 !== pid2;
    record('O3', '停止 / 启动 / 重启：stop 后端口关闭、launchd 作业卸载、status 显示未运行；start 恢复；restart 换了新进程', ok ? '通过' : '失败',
      `PID 初始 ${pid0} → start 后 ${pid1} → restart 后 ${pid2}\nstop: exit ${stop.code}，端口关闭=${down}，launchd 作业已卸载=${ldStopped}\n${stop.out}\nstatus（停止时）:\n${stStopped}\nstart: exit ${start.code} 在线=${up}\nrestart: exit ${restart.code} 在线=${up2}`);
  }

  // ---------- 管理员：建项目与成员（后台网页里的同等操作，这里经 API） ----------
  const login = await http(url).post('/auth/login', { name: 'admin', password: '7410' });
  const admin = http(url, login.body.token);
  const game = (await admin.post('/projects', { code: 'game', name: '游戏' })).body.project.id as string;
  await admin.post('/members', { name: 'alice', kind: 'human', password: 'pw-alice' });
  const members = (await admin.get('/members')).body.members as any[];
  const A = members.find((m) => m.name === 'alice'), Abot = members.find((m) => m.ownerId === A.id);
  const roles = (await admin.get(`/projects/${game}/roles`)).body.roles.map((r: any) => ({ memberId: r.memberId, role: r.role }));
  await admin.put(`/projects/${game}/roles`, { roles: [...roles, { memberId: A.id, role: 'maintainer' }, { memberId: Abot.id, role: 'member' }] });

  // ---------- O4 员工一行命令安装 ----------
  const empHome = dirs.emp;
  const mHome = join(empHome, '.matriarch');
  const empBin = join(mHome, 'bin', 'matriarch');
  const empEnv: Record<string, string> = { ...svcEnv, HOME: empHome, SHELL: '/bin/zsh' };
  delete empEnv.MATRIARCH_SERVICE_DIR;
  delete empEnv.ZDOTDIR;
  const oneLiner = `curl -fsSL "${url}/install.sh?name=alice" | sh`;
  {
    const r = sh(['sh', '-c', oneLiner], { env: { ...empEnv, MATRIARCH_PASSWORD: 'pw-alice' }, timeoutMs: 300_000 });
    const same = existsSync(empBin) && Bun.hash(readFileSync(empBin)) === Bun.hash(readFileSync(join(prefix, 'clients', clientFileName(KEY))));
    const zshrc = existsSync(join(empHome, '.zshrc')) ? readFileSync(join(empHome, '.zshrc'), 'utf8') : '';
    const cfg = existsSync(join(mHome, 'config.json')) ? JSON.parse(readFileSync(join(mHome, 'config.json'), 'utf8')) : { profiles: {} };
    const profiles = Object.entries(cfg.profiles as Record<string, any>).map(([n, p]) => `${n}(${p.kind},${p.server})`);
    const ok = r.code === 0 && same && zshrc.includes('# matriarch:begin') && zshrc.includes(join(mHome, 'bin')) && cfg.profiles.me?.kind === 'human' && cfg.profiles.agent?.kind === 'agent'
      && cfg.profiles.agent?.memberId === Abot.id && /体检完成/.test(r.out) && /matriarch install/.test(r.out);
    record('O4', `员工一行命令安装（${oneLiner}）：下载本团队服务端上的员工端 → 装到用户目录并写入 PATH → 输入一次密码登录 → 自动为默认 Agent 签发令牌 → 体检 → 提示下一步`, ok ? '通过' : '失败',
      `exit ${r.code}；已安装且与服务端提供的文件一致=${same}；.zshrc 含 PATH 块=${zshrc.includes('# matriarch:begin')}\n档案：${profiles.join('、')}；agent 档案指向 alice 的默认 Agent=${cfg.profiles.agent?.memberId === Abot.id}\n--- 输出 ---\n${r.out}`);
  }

  // ---------- O5 仓库里零参数接入 ----------
  const repo = dirs.repo;
  sh(['git', 'init', '-q', '-b', 'main'], { cwd: repo, env: empEnv });
  writeFileSync(join(repo, 'README.md'), '# demo\n');
  writeFileSync(join(repo, 'CLAUDE.md'), '# 项目说明\n\n原有内容。\n');
  sh(['git', 'add', '-A'], { cwd: repo, env: empEnv });
  sh(['git', 'commit', '-qm', 'init'], { cwd: repo, env: empEnv });
  {
    const r = sh([empBin, 'install'], { cwd: repo, env: empEnv });
    const mcp = existsSync(join(repo, '.mcp.json')) ? readFileSync(join(repo, '.mcp.json'), 'utf8') : '';
    const settings = existsSync(join(repo, '.claude', 'settings.json')) ? readFileSync(join(repo, '.claude', 'settings.json'), 'utf8') : '';
    const binding = existsSync(join(repo, '.matriarch.json')) ? JSON.parse(readFileSync(join(repo, '.matriarch.json'), 'utf8')) : {};
    const ok = r.code === 0 && /claude/.test(r.out) && binding.project === 'game' && binding.profile === 'agent' && mcp.includes(empBin) && settings.includes(`${empBin} hook claude`);
    record('O5', '仓库里零参数 matriarch install：自动检测本机 Agent 工具、自动选择唯一项目 game、用 agent 档案；配置里的命令指向用户目录下的员工端', ok ? '通过' : '失败',
      `exit ${r.code}\n${r.out}\n.matriarch.json：${JSON.stringify(binding)}\n.mcp.json 指向安装的员工端=${mcp.includes(empBin)}；hook 指向安装的员工端=${settings.includes(`${empBin} hook claude`)}`);
  }

  // ---------- O6 真实 Claude Code 经安装好的员工端调用 MCP ----------
  {
    if (!CLAUDE) throw new Error('找不到 claude 命令行');
    const claudeEnv: Record<string, string> = { ...svcEnv, MATRIARCH_HOME: mHome, PATH: `${join(mHome, 'bin')}:${svcEnv.PATH}` };
    delete claudeEnv.MATRIARCH_SERVICE_DIR;
    const prompt = '请调用 matriarch 的 list_favorites 工具，然后用一句中文告诉我它返回了什么。不要做别的事。';
    const r = sh([CLAUDE, '-p', '--no-session-persistence', '--setting-sources', 'project,local', '--strict-mcp-config', '--mcp-config', join(repo, '.mcp.json'),
      '--permission-mode', 'acceptEdits', '--allowedTools', 'mcp__matriarch__list_favorites', '--output-format', 'json', prompt], { cwd: repo, env: claudeEnv, timeoutMs: 600_000 });
    let j: any = {};
    try { j = JSON.parse(r.out.slice(r.out.indexOf('{'))); } catch {}
    const reads = (await admin.get(`/reads?project=${game}`)).body;
    const hookState = existsSync(join(mHome, 'sessions')) && readdirSync(join(mHome, 'sessions')).length > 0;
    const ok = r.code === 0 && j.is_error === false && (j.permission_denials ?? []).length === 0 && /收藏|没有|空/.test(String(j.result ?? '')) && hookState;
    record('O6', '真实 Claude Code（项目级配置）经安装好的员工端：MCP 工具 list_favorites 调用成功，hook 由用户目录下的员工端执行', ok ? '通过' : '失败',
      `exit ${r.code}；is_error=${j.is_error}；权限拒绝=${JSON.stringify(j.permission_denials ?? [])}\n回答：${String(j.result ?? r.out).slice(0, 400)}\nhook 本地状态已写入员工端数据目录=${hookState}（${readdirSync(mHome).join('、')}）\nreads 接口：${JSON.stringify(reads).slice(0, 200)}`);
  }

  // ---------- O7 员工端停止：pause / resume ----------
  {
    const p = sh([empBin, 'pause'], { cwd: repo, env: empEnv });
    const st = sh([empBin, 'status'], { cwd: repo, env: empEnv });
    const hook = sh(['sh', '-c', `printf '%s' '{"session_id":"s1","prompt":"金额四舍五入怎么处理","cwd":"${repo}"}' | "${empBin}" hook claude UserPromptSubmit`], { cwd: repo, env: { ...empEnv, MATRIARCH_HOME: mHome } });
    const res = sh([empBin, 'resume'], { cwd: repo, env: empEnv });
    const st2 = sh([empBin, 'status'], { cwd: repo, env: empEnv });
    const ok = p.code === 0 && /暂停/.test(st.out) && hook.code === 0 && hook.out.trim() === '' && res.code === 0 && !/已暂停/.test(st2.out);
    record('O7', '员工端停止：matriarch pause 后 status 显示已暂停、hook 不输出任何内容；resume 恢复', ok ? '通过' : '失败',
      `pause: ${p.out}\nstatus（暂停中）:\n${st.out}\nhook 输出：「${hook.out.trim()}」exit ${hook.code}\nresume: ${res.out}\nstatus（恢复后）:\n${st2.out}`);
  }

  // ---------- O8 员工端卸载 → 重新安装 → uninstall.sh --purge ----------
  {
    const u = sh([empBin, 'self-uninstall', '--yes'], { cwd: repo, env: empEnv });
    const gitSt = sh(['git', 'status', '--porcelain'], { cwd: repo, env: empEnv }).out.trim();
    const claudeMd = readFileSync(join(repo, 'CLAUDE.md'), 'utf8');
    const binGone = !existsSync(empBin);
    const zshrcGone = !existsSync(join(empHome, '.zshrc')) || !readFileSync(join(empHome, '.zshrc'), 'utf8').includes('matriarch');
    const keptCfg = existsSync(join(mHome, 'config.json'));
    const again = sh(['sh', '-c', oneLiner], { env: { ...empEnv, MATRIARCH_PASSWORD: 'pw-alice' }, timeoutMs: 300_000 });
    const reinstalled = again.code === 0 && existsSync(empBin);
    const purge = sh(['sh', '-c', `curl -fsSL "${url}/uninstall.sh" | sh -s -- --purge --yes`], { env: { ...empEnv, PATH: `${join(mHome, 'bin')}:${empEnv.PATH}` }, timeoutMs: 120_000 });
    const purged = !existsSync(mHome);
    const ok = u.code === 0 && gitSt === '?? .matriarch.json' && claudeMd === '# 项目说明\n\n原有内容。\n' && binGone && zshrcGone && keptCfg && reinstalled && purge.code === 0 && purged;
    record('O8', '员工端卸载：self-uninstall 移除仓库接入（原文件逐字节恢复，只留项目绑定 .matriarch.json）、PATH 设置与程序，档案保留；再次一行命令安装成功；uninstall.sh --purge 彻底删除', ok ? '通过' : '失败',
      `self-uninstall: exit ${u.code}\n${u.out}\n仓库 git status：${gitSt || '干净'}；CLAUDE.md 恢复原文=${claudeMd === '# 项目说明\n\n原有内容。\n'}；程序已删=${binGone}；.zshrc 已清理=${zshrcGone}；档案保留=${keptCfg}\n重新安装 exit ${again.code}\nuninstall.sh --purge: exit ${purge.code}，数据目录已删=${purged}\n${purge.out}`);
  }

  // ---------- O9 服务端卸载（数据保留） ----------
  {
    const dataDb = join(prefix, 'data', 'matriarch.sqlite');
    const u = sh([serverBin, 'uninstall', '--yes']);
    const down = await waitAlive(false, 15_000);
    const ldGone = launchd().code !== 0;
    const plistGone = !existsSync(join(dirs.svc, `${label}.plist`));
    const binGone = !existsSync(serverBin) && !existsSync(join(prefix, 'clients')) && !existsSync(join(prefix, 'onnxruntime'));
    const kept = existsSync(dataDb);
    const ok = u.code === 0 && down && ldGone && plistGone && binGone && kept;
    record('O9', '服务端卸载：停止并移除 launchd 服务与程序文件，数据目录默认保留', ok ? '通过' : '失败',
      `exit ${u.code}；端口关闭=${down}；launchd 作业已移除=${ldGone}；plist 已删=${plistGone}；程序/clients/onnxruntime 已删=${binGone}；数据库保留=${kept}\n${u.out}`);
  }
} catch (err) {
  record('X', '脚本异常', '失败', err instanceof Error ? `${err.message}\n${err.stack}` : String(err));
} finally {
  // 兜底：确保 launchd 里没有残留本次的作业
  Bun.spawnSync(['launchctl', 'bootout', `gui/${uid}/${label}`]);
  await R.stopAll();
}

const after = outsideSnapshot(startedAt);
const o = outsideReport(before, after);
const watchAfter = { zshrc: statOf(join(HOME, '.zshrc')), bashrc: statOf(join(HOME, '.bashrc')), bun: statOf(join(HOME, '.bun')), agents: launchAgents().join(',') };
const sameWatch = JSON.stringify(watch) === JSON.stringify(watchAfter);
const leftover = Bun.spawnSync(['launchctl', 'print', `gui/${uid}/${label}`]).exitCode === 0;
record('G', '全程没有改动用户的全局配置与真实环境（~/.claude/settings.json、~/.codex/config.toml、~/.matriarch、~/.zshrc、~/.bashrc、~/.bun、~/Library/LaunchAgents 未变；launchd 无残留作业）',
  o.untouched && sameWatch && !leftover ? '通过' : '失败', `${o.evidence}\n~/.zshrc、~/.bashrc、~/.bun、LaunchAgents：${sameWatch ? '未变' : `有变化 ${JSON.stringify(watch)} → ${JSON.stringify(watchAfter)}`}\nlaunchd 残留作业：${leftover ? '有' : '无'}`);

const date = new Date().toISOString().slice(0, 10);
const file = join(ROOT, 'output', 'reports', `${date}-onboarding-e2e.md`);
writeReport(file, reportMarkdown(`Matriarch 一键安装 / 停止 / 卸载 端到端测试报告（${date}）`, [
  `运行时间：${new Date(startedAt).toISOString()} → ${new Date().toISOString()}`,
  `平台：macOS ${KEY}（本机真实 launchd；plist 写在本次运行目录，作业名 ${label}）`,
  `安装包：output/release/matriarch-server-${KEY}.tar.gz`,
  `数据目录：temp/e2e-real-onboarding/${R.stamp}/（服务端安装目录、员工 HOME、被测仓库，均在本项目内）`,
  'Linux（systemd）与 Windows（计划任务）本轮未在真实系统上运行，由单元测试覆盖生成的服务定义与命令序列',
], R.results, [...o.notes, `launchd：运行期间加载过作业 ${label}（运行时状态，不写文件到 ~/Library），结束时已移除`], dirs.logs!).md);
console.log(`报告：${file}`);
process.exit(R.results.some((r) => r.verdict !== '通过') ? 1 : 0);
