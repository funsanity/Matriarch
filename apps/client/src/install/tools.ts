import { installClaude, uninstallClaude } from './claude';
import { installCodex, uninstallCodex } from './codex';
import { installCursor, uninstallCursor } from './cursor';
import { DSH_PATCH, installDsh, uninstallDsh } from './dsh';
import { installGemini, uninstallGemini } from './gemini';
import { installPi, uninstallPi } from './pi';
import { installQoder, uninstallQoder } from './qoder';
import { installTrae, uninstallTrae } from './trae';
import { installVscode, uninstallVscode } from './vscode';
import { installWorkbuddy, uninstallWorkbuddy } from './workbuddy';

/** 召回级别：hook = 能在对的时刻把记忆注入上下文；rules = 只有入口规则 + Agent 主动用 MCP 检索。 */
export type RecallLevel = 'hook' | 'rules';

export interface AgentTool {
  name: string;
  label: string;
  level: RecallLevel;
  /** 一句话说明级别依据（install --list 显示）。 */
  detail: string;
  install(repoRoot: string): string[];
  uninstall(repoRoot: string): void;
  /** 安装后的额外提示。 */
  notice?: string;
}

export const AGENT_TOOLS: AgentTool[] = [
  { name: 'claude', label: 'Claude Code', level: 'hook', detail: '会话开始 / 提示词 / 改文件前 / 报错时注入；结束时提醒记录', install: installClaude, uninstall: uninstallClaude },
  {
    name: 'codex', label: 'Codex', level: 'hook', detail: '会话开始 / 提示词 / 改文件前 / 报错时注入；结束时提醒记录', install: installCodex, uninstall: uninstallCodex,
    notice: 'Codex 只对受信任的项目加载 .codex/config.toml：首次在本项目打开 Codex 时选择信任；或单次运行时附加 .matriarch/codex-flags.txt 中的参数。',
  },
  {
    name: 'gemini', label: 'Gemini CLI', level: 'hook', detail: '会话开始 / 提示词 / 改文件后 / 报错时注入（BeforeTool 不能注入，改文件召回在 AfterTool）', install: installGemini, uninstall: uninstallGemini,
    notice: 'Gemini CLI 只对受信任的目录加载项目级 .gemini/settings.json；若所用版本需要显式开启 hooks，请在设置中开启，否则只有 GEMINI.md 入口规则生效（rules 级别）。',
  },
  {
    name: 'qoder', label: 'Qoder', level: 'hook', detail: '会话开始 / 提示词 / 改文件前 / 报错时注入；结束时提醒记录（CLI、IDE、桌面版共用 .qoder 配置）', install: installQoder, uninstall: uninstallQoder,
    notice: 'Qoder 只对受信任的目录加载项目级 .qoder/settings.json：首次在本项目使用时选择信任，并批准 matriarch MCP 服务；修改 hook 后需重启 Qoder。',
  },
  {
    name: 'dsh', label: 'DeepSeek Harness', level: 'hook', detail: '会话开始 / 提示词 / 改文件后 / 报错时注入（改文件召回在改完之后）；结束时提醒记录', install: installDsh, uninstall: uninstallDsh,
    notice: `DeepSeek Harness 启动时加上 --patch ${DSH_PATCH}，例如：npx @deepseek-ai/dsh web --patch ${DSH_PATCH}。hook 由官方插件 @deepseek-ai/dsh-hooks-claude-code 运行，首次使用前安装：dsh plugin --profile web add @deepseek-ai/dsh-hooks-claude-code。`,
  },
  {
    name: 'trae', label: 'Trae', level: 'hook', detail: '会话开始 / 提示词 / 改文件前 / 报错时注入；结束时提醒记录', install: installTrae, uninstall: uninstallTrae,
    notice: 'Trae：在设置 → MCP 中开启「项目级 MCP」，在设置 → Hooks 中开启 Hooks，然后重新打开本项目；Agent 需使用本地运行模式（沙箱模式下 hook 不运行）。',
  },
  {
    name: 'workbuddy', label: 'WorkBuddy', level: 'hook', detail: '会话开始 / 提示词 / 改文件后 / 报错时注入（改文件召回在改完之后）；结束时提醒记录', install: installWorkbuddy, uninstall: uninstallWorkbuddy,
    notice: 'WorkBuddy 只对受信任的目录加载项目级配置：首次在本项目使用时选择信任，并在 MCP 管理中启用 matriarch 服务。',
  },
  {
    name: 'pi', label: 'Pi', level: 'hook', detail: '会话开始 / 提示词 / 改文件后 / 报错时注入（改文件召回附在工具结果后）；结束时提醒记录', install: installPi, uninstall: uninstallPi,
    notice: 'Pi 只在信任本项目后加载 .pi/ 下的扩展与 MCP 配置：首次在本项目运行 pi 时选择信任；已在运行的会话用 /reload 重新加载。',
  },
  {
    name: 'cursor', label: 'Cursor', level: 'rules', detail: '入口规则 + MCP 检索；hook（beforeSubmitPrompt / afterFileEdit / stop）不能注入，只做记录', install: installCursor, uninstall: uninstallCursor,
    notice: 'Cursor 的 hook 事件不能注入上下文，只记录会话；召回依赖 .cursor/rules/matriarch.mdc 入口规则与 MCP 检索。首次使用时在 Cursor 设置里启用 matriarch MCP 服务。',
  },
  {
    name: 'vscode', label: 'VS Code / Copilot', level: 'rules', detail: '入口规则（.github/copilot-instructions.md）+ MCP 检索', install: installVscode, uninstall: uninstallVscode,
    notice: 'VS Code 首次使用 .vscode/mcp.json 中的服务时需要在编辑器里确认启动；Copilot 需处于 Agent 模式才能调用 MCP 工具。',
  },
];

export const agentTool = (name: string | undefined) => AGENT_TOOLS.find((t) => t.name === name);
