# Matriarch 维护说明（给 AI Agent 与人类维护者）

团队 Agent 共享记忆系统。服务端（API + 管理后台 + 记忆流水线）+ 员工端（`matriarch` 命令行 / MCP / hook / 本地网页）。

## 目录
- `apps/shared`：领域类型、权限、纯逻辑（触发匹配、diff 指纹、会话判定）、UI 组件、i18n
- `apps/server`：服务端（Hono + bun:sqlite），后台网页在 `apps/server/web`
- `apps/client`：员工端，本地网页在 `apps/client/web`
- `scripts/`：安装 Bun、构建、端到端脚本
- `tests/e2e/`：端到端测试
- `output/`：构建产物（不提交）；测试报告在 `output/reports/`（提交）
- `config/`：示例配置；`temp/`：临时与测试数据（不提交）；`assets/`：logo

## 命令
Bun 只装在项目内：`bash scripts/setup-bun.sh`，之后 `export PATH="$PWD/temp/tools/bun:$PATH"`。
- 安装依赖：`bun install`
- 测试：`bun test`（单个包：`bun test apps/server`）
- 类型检查：`bun run typecheck`
- 构建：`bun run build`（产物到 `output/`）；Windows 交叉编译：`bun scripts/build.ts --target windows`（产物到 `output/windows/`，本轮未在 Windows 上实测）

## 不可破坏的规则
- 未解决、未验证的内容不能成为共享记忆；"已解决且有可核实验证依据"是硬性前提，任何入口、任何批准方式都不能绕过。
- 所有默认记忆类型审查门槛 85。
- "验证结果"为空或仅为"未验证 / 无 / none / n/a / unverified"时视为缺失：前端"共享"不可用，服务端返回 422 `VERIFICATION_REQUIRED`。
- 审查必须是干净上下文：审查调用不得包含生成过程、会话原文。
- 作者不能批准自己的记忆；人类与其负责的 Agent 是同一责任方。
- 点赞、解除 AI 暂停、清空回收站、删除"团队标准"只能由人类执行。
- 个人记忆内容永不发送到服务端；会话原文不上传、不保存。
- 记忆 Git 仓库只能由服务端单向推送，不接受反向修改。
- 员工端 hook 永不阻塞 Agent：异常、超时（1500 ms）、离线时一律静默退出 0。
- 员工端安装只写项目级配置，绝不写用户主目录（`~/.claude`、`~/.codex` 等）。
- 测试数据只放 `temp/`；测试中调用 Claude 必须带 `--no-session-persistence`，调用 Codex 必须带 `--ephemeral`；不得读取或输出密钥。
- 所有界面文案走 i18n，中英文键必须一一对应。
