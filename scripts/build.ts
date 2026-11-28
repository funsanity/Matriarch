/** 构建两个单文件可执行程序到 output/：matriarch-server（内嵌后台网页）与 matriarch（员工端，内嵌本地网页）。 */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dir, '..');
const out = join(root, 'output');
mkdirSync(out, { recursive: true });

const targets = [
  { entry: 'apps/server/src/main.ts', outfile: 'matriarch-server' },
  { entry: 'apps/client/src/cli.ts', outfile: 'matriarch' },
];

for (const t of targets) {
  const file = join(out, t.outfile);
  rmSync(file, { force: true });
  const proc = Bun.spawnSync([process.execPath, 'build', '--compile', '--minify', join(root, t.entry), '--outfile', file], { cwd: root, stdout: 'inherit', stderr: 'inherit' });
  if (proc.exitCode !== 0) {
    console.error(`构建失败：${t.entry}`);
    process.exit(proc.exitCode ?? 1);
  }
}

writeFileSync(join(out, 'README.txt'), `Matriarch 构建产物

matriarch-server   服务端（API + 后台网页）
  环境变量：MATRIARCH_DATA（数据目录，默认 ./data）、MATRIARCH_PORT（默认 8741）、MATRIARCH_PUBLIC_URL
  首次启动后用 admin / 7410 登录后台，并立即修改密码。

matriarch          员工端（命令行、MCP、hook、本地网页）
  matriarch login --server <地址> --name <账号>      人类登录
  matriarch install claude|codex --as <档案名> --project <项目代码>   在仓库内接入 Agent 工具（只写项目级配置）
  matriarch ui                                       打开本地网页（仅 127.0.0.1）
  matriarch help                                     全部命令
  员工端数据目录：MATRIARCH_HOME（默认 ~/.matriarch）
`);
console.log(`已构建：${targets.map((t) => join('output', t.outfile)).join('、')}`);
