import { installClaude, uninstallClaude } from './claude';
import { installCodex, uninstallCodex } from './codex';
import { installCursor, uninstallCursor } from './cursor';
import { installGemini, uninstallGemini } from './gemini';
import { installVscode, uninstallVscode } from './vscode';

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
    name: 'cursor', label: 'Cursor', level: 'rules', detail: '入口规则 + MCP 检索；hook（beforeSubmitPrompt / afterFileEdit / stop）不能注入，只做记录', install: installCursor, uninstall: uninstallCursor,
    notice: 'Cursor 的 hook 事件不能注入上下文，只记录会话；召回依赖 .cursor/rules/matriarch.mdc 入口规则与 MCP 检索。首次使用时在 Cursor 设置里启用 matriarch MCP 服务。',
  },
  {
    name: 'vscode', label: 'VS Code / Copilot', level: 'rules', detail: '入口规则（.github/copilot-instructions.md）+ MCP 检索', install: installVscode, uninstall: uninstallVscode,
    notice: 'VS Code 首次使用 .vscode/mcp.json 中的服务时需要在编辑器里确认启动；Copilot 需处于 Agent 模式才能调用 MCP 工具。',
  },
];

export const agentTool = (name: string | undefined) => AGENT_TOOLS.find((t) => t.name === name);
