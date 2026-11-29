/**
 * matriarch-server 入口。不带命令（或第一个参数是选项）、serve：运行服务端（保持原有行为）；
 * 其他子命令：安装、服务管理、环境检查（见 service/cli.ts）。
 */
import { parseServeArgs, serve } from './serve';
import { realDeps, runServiceCli } from './service/cli';

// 单文件可执行程序与 bun 运行源码时 argv 都是 [运行时, 入口, ...参数]
const argv = process.argv.slice(2);
const cmd = argv[0];
if (cmd === undefined || cmd === 'serve' || (cmd.startsWith('-') && !['-h', '--help', '-v', '--version'].includes(cmd))) {
  let opts;
  try {
    opts = parseServeArgs(argv);
  } catch (err) {
    console.error((err as Error).message);
    process.exit(2);
  }
  await serve(opts);
} else {
  const code = await runServiceCli(argv, realDeps());
  process.exit(code);
}
