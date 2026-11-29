/** 环境检查（安装时、doctor、首次启动时共用）。所有外部探测都可注入，便于测试。 */
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEFAULT_EMBED_MODEL } from '../search/embed';
import { modelPresent } from './model';
import type { Os } from './types';

export type CheckLevel = 'ok' | 'warn' | 'fail';

export interface CheckResult {
  id: 'port' | 'data' | 'git' | 'model-cli' | 'onnxruntime' | 'model';
  level: CheckLevel;
  title: string;
  detail: string;
  fix?: string;
  /** doctor --fix 能自动修复（目前只有向量模型下载）。 */
  fixable?: boolean;
}

export interface DoctorInput {
  os: Os;
  /** 省略则不检查端口（服务启动时自己会绑定）。 */
  port?: number;
  dataDir: string;
  modelDir: string;
  /** 服务进程将使用的 PATH（server.json 的 env.PATH）。 */
  pathEnv: string;
  /** 服务端可执行文件所在目录（onnxruntime/ 应在这里）。 */
  binDir: string;
  /** 用 bun 运行源码：onnxruntime 来自 node_modules。 */
  devMode: boolean;
  /** --no-model：不下载模型。 */
  skipModel?: boolean;
  /** 管理命令的完整路径，用于修复建议。 */
  command?: string;
}

export interface DoctorProbes {
  which(cmd: string, pathEnv: string): string | null;
  portFree(port: number): Promise<boolean>;
  matriarchOnPort(port: number): Promise<boolean>;
}

export const realProbes = (alive: (port: number) => Promise<boolean>, portFree: (port: number) => Promise<boolean>): DoctorProbes => ({
  which: (cmd, pathEnv) => Bun.which(cmd, { PATH: pathEnv }),
  portFree,
  matriarchOnPort: alive,
});

function ortLibrary(os: Os, name: string): boolean {
  if (os === 'darwin') return /^libonnxruntime\.\d[\d.]*\.dylib$/.test(name);
  if (os === 'win32') return name === 'onnxruntime.dll';
  return name === 'libonnxruntime.so.1';
}

function dirWritable(dir: string): string | null {
  try {
    mkdirSync(dir, { recursive: true });
    const probe = join(dir, `.write-test-${process.pid}`);
    writeFileSync(probe, 'ok');
    rmSync(probe, { force: true });
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

export async function runChecks(input: DoctorInput, probes: DoctorProbes): Promise<CheckResult[]> {
  const cmd = input.command ?? 'matriarch-server';
  const out: CheckResult[] = [];

  if (input.port !== undefined) {
    const title = `端口 ${input.port}`;
    if (await probes.portFree(input.port)) out.push({ id: 'port', level: 'ok', title, detail: '可用' });
    else if (await probes.matriarchOnPort(input.port)) out.push({ id: 'port', level: 'ok', title, detail: 'Matriarch 服务端正在此端口运行' });
    else
      out.push({
        id: 'port',
        level: 'fail',
        title,
        detail: '已被其他程序占用',
        fix: `换一个端口：${cmd} config set port <端口>（安装时用 --port <端口>）`,
      });
  }

  const werr = dirWritable(input.dataDir);
  out.push(
    werr
      ? { id: 'data', level: 'fail', title: '数据目录', detail: `${input.dataDir} 不可写（${werr}）`, fix: '检查目录权限，或换一个目录：--data <目录>' }
      : { id: 'data', level: 'ok', title: '数据目录', detail: `${input.dataDir} 可写` },
  );

  const git = probes.which('git', input.pathEnv);
  out.push(
    git
      ? { id: 'git', level: 'ok', title: 'Git', detail: git }
      : {
          id: 'git',
          level: 'warn',
          title: 'Git',
          detail: '未找到 git：只有「记忆 Git 镜像」功能需要，其他功能不受影响',
          fix: '安装 git 后重新运行 install（让服务记住新的 PATH），或用 config 修改 server.json 里的 env.PATH 后重启服务',
        },
  );

  const clis = ['claude', 'codex'].map((c) => [c, probes.which(c, input.pathEnv)] as const).filter(([, p]) => p);
  out.push(
    clis.length > 0
      ? { id: 'model-cli', level: 'ok', title: '模型 CLI', detail: clis.map(([c, p]) => `${c}（${p}）`).join('、') }
      : {
          id: 'model-cli',
          level: 'warn',
          title: '模型 CLI',
          detail: '服务进程的 PATH 里找不到 claude 或 codex：AI 生成记忆、审查、整理复审都调用后台「模型」页配置的 CLI',
          fix:
            '在本机安装并登录 Claude Code（claude）或 Codex（codex），然后重新运行 install（让服务记住新的 PATH）；' +
            '用 sudo 安装系统级服务时请用 sudo env PATH="$PATH" 保留你的 PATH；也可以在后台「模型」页改用 API 方式',
        },
  );

  if (input.devMode) {
    out.push({ id: 'onnxruntime', level: 'ok', title: 'onnxruntime', detail: '开发模式（使用 node_modules 里的 onnxruntime）' });
  } else {
    const dir = join(input.binDir, 'onnxruntime');
    const lib = existsSync(dir) ? readdirSync(dir).find((n) => ortLibrary(input.os, n)) : undefined;
    out.push(
      lib
        ? { id: 'onnxruntime', level: 'ok', title: 'onnxruntime', detail: join(dir, lib) }
        : {
            id: 'onnxruntime',
            level: 'warn',
            title: 'onnxruntime',
            detail: `${dir} 里没有 onnxruntime 动态库：语义检索不可用，检索退回纯关键词`,
            fix: '用完整的服务端安装包重新安装（安装包里的 onnxruntime/ 目录须与 matriarch-server 放在一起）',
          },
    );
  }

  const modelPath = join(input.modelDir, DEFAULT_EMBED_MODEL);
  if (modelPresent(input.modelDir)) out.push({ id: 'model', level: 'ok', title: '向量模型', detail: modelPath });
  else if (input.skipModel)
    out.push({
      id: 'model',
      level: 'warn',
      title: '向量模型',
      detail: '已跳过下载（--no-model）：检索使用纯关键词',
      fix: `需要语义检索时运行：${cmd} doctor --fix`,
    });
  else
    out.push({
      id: 'model',
      level: 'warn',
      title: '向量模型',
      detail: `未找到 ${modelPath}：检索暂用纯关键词`,
      fix: `运行 ${cmd} doctor --fix 下载（国内网络可加 --hf-mirror https://hf-mirror.com），下载后重启服务`,
      fixable: true,
    });

  return out;
}

const ICON: Record<CheckLevel, string> = { ok: '✓', warn: '⚠', fail: '✗' };

export function formatChecks(results: CheckResult[]): string {
  const lines = ['环境检查：'];
  for (const r of results) {
    lines.push(`  ${ICON[r.level]} ${r.title}：${r.detail}`);
    if (r.level !== 'ok' && r.fix) lines.push(`      修复：${r.fix}`);
  }
  const fails = results.filter((r) => r.level === 'fail').length;
  const warns = results.filter((r) => r.level === 'warn').length;
  lines.push(fails ? `  共 ${fails} 项未通过、${warns} 项警告` : warns ? `  通过（${warns} 项警告，不影响启动）` : '  全部通过');
  return lines.join('\n');
}
