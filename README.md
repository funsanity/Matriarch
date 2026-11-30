<p align="center"><img src="assets/logo/matriarch-logo-256.png" width="128" alt="Matriarch"></p>

<h1 align="center">Matriarch</h1>

<p align="center"><code>Agent = Loop(Model, Harness, Context)</code></p>

<p align="center"><b>团队知识库，员工和 Agent 共用：踩过的坑、解决经验自动沉淀，下次遇到时自动出现。</b></p>

<p align="center">简体中文 · <a href="README.en.md">English</a></p>

---

每个 Agent 都是一个这样的 Loop，而一个团队里同时运行着许多个：每位成员、每个会话各一个。模型和运行框架大家用的都差不多，差别在 Context，而这些 Loop 的 Context 彼此隔离：同事的 Agent 上周踩过并解决了的坑，你的 Agent 并不知道，于是同一个坑被反复踩。

Matriarch 补上的就是团队共享的这一份 Context。象群由年长的母象（matriarch）带领，她记得水源和危险，带着全群避开。Matriarch 为使用 AI 编程工具（Claude Code、Codex、Gemini CLI、Qoder、Trae、WorkBuddy、Cursor 等）的小团队做同一件事：

- 同事的 Agent 踩坑并解决后，系统从**代码改动和 Agent 会话**里提炼出一条记忆；
- 记忆经过**干净上下文的独立 AI 审查**，达标（默认 85 分）才能共享；
- 第二天你的 Agent **刚要改那个文件、或刚报出同样的错**，这条记忆就出现在它面前；
- 系统把这次记为"避坑 1 次"，并持续整理记忆库，让它**越整理越少**。

整套系统部署在你们自己的内网：一个服务端（带管理后台），每位员工一个员工端。数据是一个 SQLite 文件，备份时复制即可。面向 2–30 人的团队。

<p align="center"><a href="assets/demo/matriarch-demo.mp4"><img src="assets/demo/matriarch-demo-preview.webp" width="860" alt="Matriarch 演示动图"></a></p>
<p align="center"><sub>动图为精选片段，<a href="assets/demo/matriarch-demo.mp4">点击观看完整 62 秒演示视频</a></sub></p>

## 目录

- [为什么不是"又一个记忆库"](#为什么不是又一个记忆库)
- [工作原理](#工作原理)
- [功能一览](#功能一览)
- [平台支持](#平台支持)
- [快速开始](#快速开始)
- [服务端管理](#服务端管理)
- [员工端](#员工端)
- [接入 Agent 工具](#接入-agent-工具)
- [记忆如何被召回](#记忆如何被召回)
- [接入 CI](#接入-ci)
- [模型配置](#模型配置)
- [配置参考](#配置参考)
- [数据、备份与安全](#数据备份与安全)
- [常见问题](#常见问题)
- [从源码构建](#从源码构建)
- [许可证](#许可证)

## 为什么不是"又一个记忆库"

| 痛点 | 常见做法 | Matriarch |
|---|---|---|
| 记了也想不起来：Agent 不主动搜 | 靠 Agent 自觉检索，或启动时一次灌入 | **情境召回**：Agent 将要修改某个文件时、命令报错时，hook 在本地匹配并注入相关记忆的摘要，不调用模型，几乎零延迟 |
| 记忆垃圾越积越多 | 只增不减，或按时间过期 | 只收**已解决、已验证**的经验；85 分门槛；复审循环以"净减少"为目标 |
| 记忆过时没人知道 | 固定天数过期 | 证据失效检测；依赖版本不符时自动进入复审 |
| 只有结论没有过程 | 只存最终结论 | 从会话中提炼**试错过程**：哪些路不通、为什么不通 |
| 不知道到底有没有用 | 没有度量 | **避坑次数**、**漏召回**检测、价值看板 |
| 召回不准也不会变好 | 人工调整 | **漏召回自学习**：整理 AI 根据漏召回改写摘要、关键词和错误特征 |
| AI 管理不可信 | 不治理，或全靠人审 | 干净上下文审查、人类抽查、推翻即撤销、推翻率超限自动暂停 |
| 为什么给我这条？ | 只返回结果 | 每条召回都附**理由**："你正在改 TopBar.ts""报错与此记忆一致" |

### 在 Agent 体系中的位置

在 `Loop(Model, Harness, Context)` 中，Model 是模型，Harness 是驱动模型的运行框架，Context 是每一轮能看到的上下文。多个 Agent 组合成更大的体系时，每多一层 Agent 就多一层 Loop。体系是否有效，取决于新增的这一层是否挤占或稀释了每个 Agent 真正需要的上下文。

Matriarch 只负责其中的 Context，而且是跨会话、跨成员的那一部分：

- **不替换模型和运行框架**：通过各工具自带的 hook 与 MCP 接入，Claude Code、Codex 等照常工作；
- **按需注入，而非全量灌入**：只在将要修改某个文件、出现某个报错时注入相关记忆的摘要，默认单次最多 3 条、单个会话最多 12 条，全文由 Agent 需要时再取；
- **上下文越用越精**：AI 审查把关入库，复审以"净减少"为目标，漏召回反过来改进召回条件。团队人数和 Agent 数量增长时，每个 Agent 拿到的仍是少而准的上下文。

## 工作原理

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 760}}}%%
flowchart BT
    AGENT["<b>Agent 工具</b><br/>Claude Code · Codex · Gemini CLI · Qoder · DeepSeek Harness<br/>Trae · WorkBuddy · Pi · Cursor · VS Code Copilot"]
    CLIENT["<b>员工端（每位员工的电脑）</b><br/>matriarch 命令行<br/>matriarch mcp：给 Agent 用的 MCP 服务<br/>matriarch hook：情境召回、会话结束提醒<br/>matriarch ui：本地网页（仅 127.0.0.1）<br/>本地召回索引 · 个人记忆 · 证据核对"]
    CI["<b>CI</b><br/>只上传 diff"]
    SERVER["<b>服务端（内网一台机器）</b><br/>HTTP API + 管理后台网页（中文 / English）<br/>记忆流水线：生成 AI → 干净上下文审查 AI → 按类型策略批准或退回<br/>复审循环：健康分 → 合并 / 删除 / 更新 / 升级建议 → 人类抽查<br/>混合检索：关键词（SQLite FTS5）+ 本地向量模型（数据不出内网）<br/>SQLite（唯一权威数据）—单向推送→ 记忆 Git 仓库（可选）"]
    AGENT -- "MCP / hook<br/>只写项目级配置" --> CLIENT
    CLIENT -- "HTTP<br/>同步召回索引、轮询通知" --> SERVER
    CI -- "submit-diff<br/>CI 兜底" --> SERVER
```

一条记忆的生命周期：

1. **创建**：Agent 调用 `capture_memory`，或员工在本地网页 / 命令行从未提交改动、某次提交、一段提交范围创建，可附上 Agent 会话。CI 也可以在合并主分支时兜底提交 diff。
2. **生成**：生成 AI 只为**已解决**的问题生成候选，同时提取触发条件（相关文件、错误特征、关键词）和适用版本。"验证结果"为空时不能共享。
3. **审查**：审查 AI 单独调用、看不到生成过程，打 0–100 分。问题未解决或没有可核实的验证依据，直接不通过，人工批准也不能绕过。
4. **分流**：低于门槛退回作者（可存为只在本机的个人记忆）；达标后按类型策略进入待审核或直接生效。作者不能批准自己的记忆。
5. **召回**：员工端定期同步召回索引（不含正文）。会话开始、改文件前、命令报错时，hook 在本地匹配并注入摘要；Agent 需要时再读全文。
6. **反馈与整理**：Agent 回报"有用 / 没用 / 错误"；健康分低的记忆进入复审，整理 AI 提出合并、删除、更新、升级为团队标准，人类抽查。

## 功能一览

**记忆**
- 多项目，外加一个所有成员可读的公共知识库。
- 四种默认类型：项目知识、团队标准、临时记忆、个人记忆。每种类型可单独设置审查门槛、批准方式（人 / 有批准权限的成员 / 达标自动生效）和过期天数。
- 正文包括问题、原因、**试错过程**、解决方案、**验证结果（必填）**和限制。
- 每次修改生成版本，可以回滚。同一个问题的多次经历串成"问题线"。
- 点赞（仅人类）、收藏（人类的收藏自动作用于他负责的 Agent）、排行。
- 回收站：删除可恢复，超过保留天数（默认 15 天，可设置）自动彻底删除。

**召回**
- 情境召回：会话开始注入收藏和相关摘要；改文件前按文件路径召回；报错时按错误特征召回。
- 主动检索：`search_memory` 只返回摘要和召回理由，`get_memory` 读全文。
- 预算：同一条记忆一次会话只注入一次；每次注入和每次会话都有条数上限；全文读取有长度和次数上限。
- 读取全文时，员工端核对证据文件是否还在、依赖版本是否相符，并标注"证据已失效""版本可能不适用"。

**自我整理与 AI 治理**
- 健康分（0–100）：由复审评价、使用与反馈、避坑次数、证据状态和新鲜度构成，权重可调。
- 复审循环：定时或手动，只审有变化、长期未用或收到反馈的记忆；每次运行汇总净减少多少条。
- 漏召回自学习、冷启动导入（仓库文档、Git 修复提交、本地 Agent 记忆）。
- 检查规则：记忆可以附带代码模式规则，员工端用它核对坑是否复发，也可以导出给 CI 拦截。
- 人类抽查卡片：AI 拿不准的决定一定抽查；推翻即自动撤销。
- 护栏：每个 AI 有单次和每日操作上限；推翻率超限自动暂停；"一键暂停所有 AI"只能由人类解除。
- 所有 AI 操作写入审计日志，并且可以撤销。

**团队与管理**
- 成员可以是人，也可以是 Agent；Agent 必须有人类负责人。每个人类自动获得一个默认 Agent。
- 四种角色：管理员（全局）、维护者、成员、访客（项目内）。
- 管理后台页面：首页（价值看板）、记忆、排行、待处理、复审中心、抽查卡片、对整理 AI 说（自然语言下指令，先预览后执行）、简报、Agent 读取记录、项目、成员与角色、记忆类型、编程语言、模型配置、通知配置、系统设置、审计日志、回收站。
- 通知：员工端默认每 30 秒轮询，可选 WebSocket；每周简报发给管理员和维护者。
- 记忆可以单向镜像到 Git 仓库（服务端本地或远程），只推送不回读。

## 平台支持

| 平台 | 安装包后缀 | 服务端运行方式 | 员工端 |
|---|---|---|---|
| macOS（Apple 芯片） | `darwin-arm64` | launchd | ✅ |
| macOS（Intel 芯片） | `darwin-x64` | launchd | ✅ |
| Linux x64 / arm64（glibc） | `linux-x64` / `linux-arm64` | systemd | ✅ |
| Windows 10 / 11 x64（ARM64 设备通过 x64 仿真运行） | `windows-x64` | 计划任务 | ✅ |

## 快速开始

### 1. 安装服务端（管理员）

**准备一台机器**，要求：

- 长期开机；
- 同事的电脑能访问到它：同一局域网或 VPN，防火墙放行服务端口（默认 8741）。macOS 第一次运行时如果弹窗询问是否允许接入网络，点「允许」。

**选择安装包**：从本仓库的 [Releases 页面](https://github.com/funsanity/Matriarch/releases/latest)下载（点下表文件名直接下载最新版本，每个版本附带 `SHA256SUMS.txt` 校验文件），或[从源码构建](#从源码构建)，产物在 `output/release/`。每个安装包都带着**全部平台的员工端**，员工直接从你们的服务端下载，不依赖外网。

| 服务端机器 | 安装包 |
|---|---|
| Mac（Apple 芯片：M1 / M2 / M3 / M4…） | [`matriarch-server-darwin-arm64.tar.gz`](https://github.com/funsanity/Matriarch/releases/latest/download/matriarch-server-darwin-arm64.tar.gz) |
| Mac（Intel 芯片） | [`matriarch-server-darwin-x64.tar.gz`](https://github.com/funsanity/Matriarch/releases/latest/download/matriarch-server-darwin-x64.tar.gz) |
| Linux x64 / arm64 | [`matriarch-server-linux-x64.tar.gz`](https://github.com/funsanity/Matriarch/releases/latest/download/matriarch-server-linux-x64.tar.gz) / [`matriarch-server-linux-arm64.tar.gz`](https://github.com/funsanity/Matriarch/releases/latest/download/matriarch-server-linux-arm64.tar.gz) |
| Windows x64 | [`matriarch-server-windows-x64.zip`](https://github.com/funsanity/Matriarch/releases/latest/download/matriarch-server-windows-x64.zip) |

**安装包里有什么**（以 Linux x64 为例，下载约 290 MB，解压后约 630 MB）：

| 内容 | 大小 | 用途 |
|---|---|---|
| `matriarch-server` | 约 110 MB | 服务端程序（内含管理后台网页） |
| `onnxruntime/` | 约 20 MB | 向量检索用的运行库 |
| `clients/` | 约 500 MB | **5 个平台的员工端**（macOS arm64 / x64、Linux x64 / arm64、Windows x64），员工安装时从你们的服务端下载这里的文件 |
| `install.sh`（Windows 为 `install.cmd` / `install.ps1`）、`README.txt`、`LICENSE` | — | 安装脚本、说明、许可证 |

安装包体积主要来自 `clients/`：每个员工端都是自带运行环境的单文件程序，不需要员工电脑另装任何依赖。请不要删除 `clients/`，否则员工无法一键安装（后台「员工安装」卡片会显示对应平台「缺失」）。团队只用到部分系统时，可以只删掉用不到的那几个平台的文件。安装程序会把程序、`onnxruntime/` 和 `clients/` 一起复制到安装目录，安装完成后解压出来的目录可以删除（用 `--prefix` 把安装目录指定为解压目录本身时除外）。

不确定 Mac 是哪种芯片：点左上角  →「关于本机」，「芯片」一栏写 Apple M… 选 arm64，写 Intel 选 x64。也可以在终端运行 `uname -m`：输出 `arm64` 或 `x86_64`。

**下载、解压并安装**（以 Apple 芯片的 Mac 为例；没有浏览器的服务器可以直接用 `curl` 下载）：

```sh
curl -fLO https://github.com/funsanity/Matriarch/releases/latest/download/matriarch-server-darwin-arm64.tar.gz
tar -xzf matriarch-server-darwin-arm64.tar.gz
cd matriarch-server-darwin-arm64
./install.sh
```

Linux 相同。Windows 解压 zip 后双击 `install.cmd`，或在 PowerShell 里运行 `.\install.ps1`。

> 安装包使用临时签名（没有苹果开发者证书）。从浏览器下载后直接双击程序会被 macOS 拦截，请用 `./install.sh` 安装：它会先清除这个拦截标记。

安装程序会问三件事，都有默认值，直接回车即可（加 `--yes` 全部用默认值）：

| 问题 | 默认值 |
|---|---|
| 端口 | `8741`（被占用时建议下一个空闲端口） |
| 员工访问地址 | `http://<本机局域网 IP>:<端口>` |
| 开机自动启动 | 是（之后可用 `autostart on/off` 修改） |

然后它会依次：

1. 把程序复制到安装目录（macOS `~/Library/Application Support/Matriarch/server`，Linux `~/.local/share/matriarch`，Windows `%LOCALAPPDATA%\Matriarch\server`）；
2. 检查环境：端口、数据目录、git、`claude` / `codex` 命令行、onnxruntime；
3. 下载混合检索用的向量模型（约 23 MB）。先连 huggingface.co，失败自动改用 hf-mirror.com，也可以用 `--hf-mirror <地址>` 指定；
4. 注册系统服务并启动（macOS launchd、Linux systemd 用户服务、Windows 计划任务）；
5. 打印后台地址、初始账号和员工安装命令。

> **默认是用户级服务**：macOS 在安装者登录后启动，所以机器重启后要有人登录，服务才会起来。想开机就运行、不必登录，安装时加 `--system`（需要 sudo / 管理员权限）。全部选项见 `matriarch-server help`。

### 2. 初始化（管理员）

1. 浏览器打开后台（如 `http://192.168.1.10:8741`），用 `admin` / `7410` 登录，**立即修改密码**（点右上角账号）。
2. **「模型配置」（必须做）**：为生成 AI、审查 AI、整理 AI 选择模型，见[模型配置](#模型配置)。不配置的话，创建记忆会提示服务端未配置模型，经验进不了库。最省事的是选「Claude Code 命令行」：服务端机器上装好并登录了 `claude` 就能用，不用填密钥。
3. 「项目」：新建项目，填写项目代码。
4. 「成员与角色」：添加员工，并在项目里分配角色。每个人类成员会自动获得一个默认 Agent。

### 3. 安装员工端（员工）

管理员把安装命令发给员工，员工粘贴到终端（Windows 用 PowerShell）回车，输入一次密码即可。命令在后台「成员与角色」页：

- 成员列表每一行的「复制安装命令」：已预填该成员的账号，适合直接发给对应的人；
- 「员工安装」卡片上方的通用命令：不带账号，安装时会询问账号，适合发到团队群里。

服务端和员工电脑的系统不必相同：每个服务端安装包都带着全部平台的员工端，安装命令会自动识别员工电脑的系统并下载对应版本。例如服务端装在 Mac 上，Windows 同事照样可以安装；反过来也一样。

命令形如（通用命令没有 `?name=` 部分）：

```sh
# macOS / Linux
curl -fsSL "http://<服务端地址>:8741/install.sh?name=<账号>" | sh

# Windows PowerShell
irm "http://<服务端地址>:8741/install.ps1?name=<账号>" | iex
```

它会自动完成以下几件事：

1. 下载对应平台的员工端，装到用户目录；
2. 加入 PATH：只在 shell 配置里加一段带标记的内容，Windows 改用户 PATH；
3. 登录并为你的默认 Agent 签发令牌；
4. 做一次体检。

不需要管理员权限。

### 4. 接入仓库（员工）

```sh
cd 你的仓库
matriarch install
```

不带参数时，它会自动接入本机检测到的 Agent 工具，自动选择项目，并用默认 Agent 身份。只写**项目级**配置，不改你的全局配置。之后照常使用 Agent 即可：记忆会在需要的时候自己出现。

## 服务端管理

服务端程序在安装目录里，安装结束时会打印完整路径。例如 macOS 上：

```sh
"$HOME/Library/Application Support/Matriarch/server/matriarch-server" status
```

| 命令 | 作用 |
|---|---|
| `matriarch-server status` | 运行状态、PID、端口、访问地址、开机自启、数据目录、版本、日志位置 |
| `matriarch-server start` / `stop` / `restart` | 启动 / 停止 / 重启服务 |
| `matriarch-server autostart [on\|off]` | 查看或修改开机自启 |
| `matriarch-server config get [键]` | 查看配置 |
| `matriarch-server config set <键> <值>` | 修改 `port`、`publicUrl`、`dataDir`；服务在运行时会自动重启 |
| `matriarch-server doctor [--fix]` | 环境检查；`--fix` 自动修复可修复的项（如下载向量模型） |
| `matriarch-server logs [-n 行数]` | 查看最近的服务日志 |
| `matriarch-server uninstall [--purge]` | 停止并移除服务与程序；数据默认保留，`--purge` 一并删除（需再次确认） |
| `matriarch-server serve --config server.json` | 不注册服务，在前台运行（调试用） |

重装（在新版本的解压目录里再次运行 `./install.sh`）时会沿用原有配置和数据，失败会自动回滚。

## 员工端

### 常用命令

| 命令 | 作用 |
|---|---|
| `matriarch install [工具…]` | 在当前仓库接入 Agent 工具；`--list` 查看支持的工具 |
| `matriarch uninstall <工具>` | 移除接入 |
| `matriarch ui` | 打开本地网页 |
| `matriarch status` | 查看绑定与连接状态 |
| `matriarch doctor` | 体检：安装位置、PATH、登录、Agent 档案、服务端版本、git、Agent 工具 |
| `matriarch capture --uncommitted\|--commit [sha]\|--range a..b` | 从改动创建记忆（先预览，再选择共享 / 只存个人 / 丢弃） |
| `matriarch import [--docs] [--git N] [--agent-memory 路径]` | 冷启动导入，先显示预计模型调用次数 |
| `matriarch personal` | 个人记忆（只存在本机） |
| `matriarch inbox` | 消息中心 |
| `matriarch sync` | 立即同步 |
| `matriarch pause` / `resume` | 暂停 / 恢复：暂停期间 hook 不注入也不记录，MCP 检索返回"已暂停" |
| `matriarch self-uninstall [--purge]` | 卸载：移除各仓库接入、PATH 设置和程序；`--purge` 同时删除档案和个人记忆 |
| `matriarch help` | 全部命令（包括维护者用的 `events`、`review`、`mirror status` 等） |

卸载时，被改过的仓库配置文件会逐字节恢复成接入前的样子。

### 本地网页

```sh
cd 已接入的仓库
matriarch ui            # 默认 http://127.0.0.1:47821，自动打开浏览器
```

- 只监听 `127.0.0.1`，以你的人类身份登录，打开的链接自带一次性令牌。
- 页面：首页（我的 Agent 本周被提醒几次、避坑几次）、创建记忆、项目记忆、我的记忆、我的收藏、个人记忆、检索、Agent 读取记录（按会话展示，标出召回理由）、规则命中、消息中心。
- 参数：`--port <端口>`、`--no-open`、`--profile <人类档案>`。

## 接入 Agent 工具

| 工具 | 召回级别 | 说明 |
|---|---|---|
| `claude` | hook | Claude Code：会话开始 / 提示词 / 改文件前 / 报错时注入；结束时提醒记录 |
| `codex` | hook | Codex：会话开始 / 提示词 / 改文件前 / 报错时注入；结束时提醒记录 |
| `gemini` | hook | Gemini CLI：会话开始 / 提示词 / 改文件后 / 报错时注入（改文件召回在改完之后） |
| `qoder` | hook | Qoder（CLI、IDE、桌面版）：会话开始 / 提示词 / 改文件前 / 报错时注入；结束时提醒记录 |
| `dsh` | hook | DeepSeek Harness：会话开始 / 提示词 / 改文件后 / 报错时注入；结束时提醒记录 |
| `trae` | hook | Trae / Trae CN：会话开始 / 提示词 / 改文件前 / 报错时注入；结束时提醒记录 |
| `workbuddy` | hook | WorkBuddy：会话开始 / 提示词 / 改文件后 / 报错时注入；结束时提醒记录 |
| `pi` | hook | Pi：会话开始 / 提示词 / 改文件后 / 报错时注入（召回附在工具结果后）；结束时提醒记录 |
| `cursor` | rules | Cursor：入口规则 + MCP 检索；hook 只做记录 |
| `vscode` | rules | VS Code / Copilot：入口规则（`.github/copilot-instructions.md`）+ MCP 检索 |

`matriarch install` 在仓库里写入：

- MCP 配置；
- hook；
- 一段简短的入口规则（写在 `AGENTS.md` / `CLAUDE.md` 等文件里），提醒 Agent 先查记忆、用完反馈、解决问题后记录。

不写工具名时，`matriarch install` 自动接入本机检测到的工具（命令行工具按 PATH 检测，Qoder、Trae、WorkBuddy、Cursor 也按已安装的桌面应用检测）；`matriarch install --list` 列出全部工具。`matriarch uninstall <工具>` 移除接入，并把改动过的文件逐字节恢复原样。

各工具首次使用前的设置：

| 工具 | 写入的文件 | 首次使用 |
|---|---|---|
| Claude Code | `.mcp.json`、`.claude/settings.json`、`CLAUDE.md` | 打开项目时批准 matriarch MCP 服务 |
| Codex | `.codex/config.toml`、`AGENTS.md` | 首次在本项目打开 Codex 时选择信任 |
| Gemini CLI | `.gemini/settings.json`、`GEMINI.md` | 信任本项目目录 |
| Qoder | `.qoder/settings.json`、`.qoder/rules/matriarch.md` | 信任本项目目录并批准 matriarch MCP 服务；修改 hook 后重启 Qoder |
| DeepSeek Harness | `.dsh/matriarch.patch.yml`、`.dsh/hooks.json`、`AGENTS.md` | 安装 hook 插件：`dsh plugin --profile web add @deepseek-ai/dsh-hooks-claude-code`；启动时加载补丁：`npx @deepseek-ai/dsh web --patch .dsh/matriarch.patch.yml` |
| Trae | `.trae/mcp.json`、`.trae/hooks.json`、`.trae/rules/matriarch.md` | 设置 → MCP 中开启「项目级 MCP」，设置 → Hooks 中开启 Hooks；Agent 使用本地运行模式 |
| WorkBuddy | `.workbuddy/mcp.json`、`.codebuddy/settings.json`、`.codebuddy/rules/matriarch.md` | 信任本项目目录，在 MCP 管理中启用 matriarch 服务 |
| Pi | `.pi/mcp.json`、`.pi/extensions/matriarch.ts`、`AGENTS.md`（仓库只有 `CLAUDE.md` 时写入 `CLAUDE.md`） | 首次在本项目运行 `pi` 时选择信任；已在运行的会话用 `/reload` 重新加载 |
| Cursor | `.cursor/mcp.json`、`.cursor/hooks.json`、`.cursor/rules/matriarch.mdc` | 在 Cursor 设置中启用 matriarch MCP 服务 |
| VS Code / Copilot | `.vscode/mcp.json`、`.github/copilot-instructions.md` | 首次启动 MCP 服务时确认；Copilot 使用 Agent 模式 |

MCP 与 hook 配置里记录的是本机 matriarch 程序的路径，每位成员在自己的机器上运行一次 `matriarch install` 即可生成。

入口文件里不放任何记忆内容。仓库里的绑定文件 `.matriarch.json` 只记录项目代码和身份档案名，不含令牌，可以提交。

**MCP 工具**按成员在当前项目的角色暴露，服务端每次调用都会再校验权限：

- **所有成员**：`search_memory`、`get_memory`、`capture_memory`、`feedback_memory`、`list_favorites`、`favorite_memory`、`save_personal_memory`、`list_notifications`、`report_rule_false_positive`
- **维护者和管理员**：再加 `list_events`、`resolve_event`、`merge_memories`、`delete_memory`、`restore_memory`、`start_review`、`list_proposals`、`decide_proposal`、`curator_command`
- **管理员**：再加 `admin_members`、`admin_projects`、`admin_settings`

抽查和审查不通过 MCP 开放。

## 记忆如何被召回

接入后员工不需要额外操作，照常使用 Agent 即可。记忆通过三条途径出现在 Agent 面前。

### 1. 情境召回（hook，自动）

Agent 工具在关键时刻调用员工端的 `matriarch hook`。员工端在本机的召回索引里匹配，把相关记忆的**摘要**注入 Agent 的上下文：

| 时机 | 匹配依据 | 注入时附带的理由 |
|---|---|---|
| 会话开始 | 你收藏的记忆，并告诉 Agent 本项目已接入团队记忆 | 收藏 |
| 发出提示词 | 提示词里出现的关键词、相关文件名，以及本地全文检索 | 提示词提到「…」 |
| 改文件前 | 记忆登记的相关文件（支持通配符） | 你正在改 `src/…` |
| 命令报错 | 报错输出与记忆登记的错误特征 | 这个错误团队遇到过：… |
| 改文件后 | 记忆附带的检查规则：刚改的文件又出现了已知的坑时，护栏提示排在最前 | — |
| 会话结束 | 本次会话出现"先失败、后修好" | 提醒 Agent 在已验证的前提下用 `capture_memory` 记录 |

注入的内容形如：

```text
[Matriarch] 《TopBar 刷新闪烁》— 摘要…（召回理由：你正在改 src/TopBar.tsx）用 get_memory M123 查看全文
```

- **只注入摘要**：Agent 判断相关后，再用 `get_memory` 读取全文。读全文时，员工端会核对证据文件是否还在、依赖版本是否匹配，不符合时标注"证据已失效"或"版本可能不适用"。
- **本地匹配，不拖慢 Agent**：员工端定期从服务端同步召回索引（不含正文），匹配全部在本机完成。每次 hook 有 1.2 秒的时间预算，超时直接跳过，不影响 Agent 继续工作。
- **数量受控**：默认每次最多注入 3 条、每个会话最多 12 条，同一条记忆在一个会话里只注入一次。管理员可在后台「系统设置 → 召回预算」调整。
- **按需关闭**：`matriarch pause` 暂停本机的注入与记录，`matriarch resume` 恢复。

不同工具能注入的时机不同，见[接入 Agent 工具](#接入-agent-工具)的表格：Gemini CLI、DeepSeek Harness、WorkBuddy、Pi 在改文件**之后**召回；Cursor、VS Code Copilot 的 hook 不能注入上下文，召回依靠下面两条途径。

### 2. Agent 主动检索（MCP）

入口规则提醒 Agent：开始任务前先用 `list_favorites` 看收藏，再用 `search_memory` 检索，只对相关条目调用 `get_memory`。服务端检索是关键词与向量的混合检索，能找到情境召回没有命中的记忆。

### 3. 反馈与沉淀

用过的记忆，Agent 用 `feedback_memory` 回报"有用 / 没用 / 错误"，反馈计入健康分；问题解决并验证后，用 `capture_memory` 提交新经验，进入生成、审查流程。

### 查看召回效果

- **后台「Agent 读取记录」**：每次注入了哪些记忆、在什么时机、为什么注入。
- **`matriarch doctor`**：在员工电脑上检查登录、Agent 身份和各工具的接入状态。

## 接入 CI

**兜底提交 diff**：合并或推送主分支时运行，CI 里不需要登录，用环境变量提供身份：

```sh
MATRIARCH_SERVER=http://<服务端>:8741 MATRIARCH_TOKEN=<Agent 令牌> MATRIARCH_PROJECT=<项目代码> \
  matriarch submit-diff --base <sha> --head <sha>
```

- 每个项目可以在设置里开关 CI 兜底，并设置每日上限。
- 已被员工主动创建覆盖的改动会被去重跳过。

**检查规则**：把踩过的坑变成 CI 里的护栏。

```sh
matriarch rules export                                        # 导出到 .matriarch/rules.json（含人类确认过的误报位置）
matriarch check --ci --rules .matriarch/rules.json [--budget 毫秒]   # CI 里运行，不需要登录，默认预算 120 秒
```

| 退出码 | 含义 |
|---|---|
| `0` | 扫完，没有命中 |
| `1` | 有命中 |
| `2` | 用法或规则文件错误 |
| `3` | 没扫完（超出预算）。此时绝不会输出"未发现已知的坑"，请加大 `--budget` |

## 模型配置

在后台「模型配置」里，为生成 AI、审查 AI、整理 AI 分别选择一种接入方式。审查可以和生成用同一个模型，因为每次都是干净上下文的单次调用。

| 方式 | 说明 |
|---|---|
| Anthropic API | Claude 模型，可填自定义 Base URL（中转站）。默认开启「服务端自动降级」（主模型繁忙时由 Anthropic API 自动换用备用模型），可在模型配置里关闭 |
| OpenAI API | OpenAI 兼容接口，可填自定义 Base URL，需指定模型 |
| Claude Code 命令行 | 调用服务端机器上已登录的 `claude`，无交互运行，用会员额度 |
| Codex 命令行 | 调用服务端机器上已登录的 `codex`，无交互运行 |

- 生成和审查都是**无工具的单次文本调用**，模型不读仓库，证据由员工端核对。
- 密钥只存在服务端数据库里，界面上不回显。
- 用命令行方式时，服务以安装者本人的身份运行，因为命令行的登录信息在这个人的用户目录里。

## 配置参考

### 服务端 `server.json`

安装后位于安装目录里，用 `matriarch-server config set` 修改。示例见 [`config/server.example.json`](config/server.example.json)：

```json
{ "port": 8741, "publicUrl": "http://matriarch.local:8741", "dataDir": "./data" }
```

业务设置都在后台「系统设置」里修改，保存后立即生效，包括：

- 执行模式；
- 召回预算；
- CI 兜底；
- 保留期（读取明细、回收站）；
- 轮询方式；
- AI 操作上限；
- 健康分；
- 复审计划；
- 抽查与护栏；
- 每周简报。

### 服务端环境变量（覆盖 `server.json`）

| 变量 | 作用 |
|---|---|
| `MATRIARCH_PORT` / `MATRIARCH_PUBLIC_URL` / `MATRIARCH_DATA` | 端口、员工访问地址、数据目录 |
| `MATRIARCH_EMBED=off` | 关闭向量检索，只用关键词 |
| `MATRIARCH_EMBED_MODEL_DIR` | 向量模型目录（默认 `<数据目录>/models`） |
| `MATRIARCH_EMBED_DOWNLOAD=1` | 允许启动时自动下载向量模型 |
| `MATRIARCH_CLIENTS_DIR` | 员工端下载目录（默认程序旁的 `clients/`） |
| `MATRIARCH_MAINTENANCE_INTERVAL_MS` | 维护任务检查间隔（默认 1 小时，最小 1000） |
| `MATRIARCH_MIRROR_HOST_GIT=1` | Git 镜像推送时使用本机 git 凭据（SSH 密钥、credential helper） |
| `MATRIARCH_SERVICE_DIR` | 服务定义文件（plist / systemd 单元）写到哪个目录 |

### 员工端环境变量

| 变量 | 作用 |
|---|---|
| `MATRIARCH_HOME` | 员工端数据目录（默认 macOS / Linux `~/.matriarch`，Windows `%APPDATA%\Matriarch`） |
| `MATRIARCH_PASSWORD` | 没有终端可交互时提供密码（会留在 shell 历史里，用完请清除） |
| `MATRIARCH_SERVER` / `MATRIARCH_TOKEN` / `MATRIARCH_PROJECT` | CI 里 `submit-diff` 使用的身份 |

## 数据、备份与安全

- **数据**：服务端的全部数据都在数据目录里，包括一个 SQLite 文件、向量模型和镜像工作区。备份时停服后复制整个目录即可。
- **个人记忆**只存在员工本机，不上传；会话原文只交给生成 AI 提炼，不保存。
- **网络**：服务端内置的是 HTTP，建议只在内网使用。需要 HTTPS 时请在前面加一层反向代理（如 Nginx、Caddy）。员工端本地网页只监听 `127.0.0.1`。
- **权限**：
  - 不开放自助注册；
  - 作者不能批准自己的记忆，一个人和他负责的 Agent 算同一责任方；
  - 解除 AI 暂停、抽查、删除团队标准、清空回收站、彻底删除项目、改写镜像仓库历史，只能由人类执行。
- **Git 镜像**严格单向，只推送已生效和已过期的记忆。已推送的内容即使在系统里彻底删除，也还在 Git 历史里。
- **默认账号**：首次启动内置 `admin` / `7410`。仍在使用默认密码时，右上角头像带提醒点，「成员与角色」页对应成员带「默认密码」标记；点右上角账号即可修改。

## 常见问题

**macOS 提示"无法验证开发者"？**
`install.sh` 会先清除解压目录的隔离标记。如果你是手动运行程序，可以执行 `xattr -dr com.apple.quarantine <解压目录>`。

**员工端安装卡在输入密码，或提示没有终端？**
在有终端的环境里运行一键安装命令。确实没有终端时（如远程脚本），可以先设置 `MATRIARCH_PASSWORD` 再运行。

**员工访问地址的 IP 不对？**
在多网卡的机器上，自动选择的局域网 IP 可能不对。安装时手动填写，或之后运行 `matriarch-server config set publicUrl http://<正确地址>:8741`。

**员工的 `/tmp` 不允许执行程序？**
设置 `TMPDIR` 指向一个可执行的目录，再运行一键安装命令。

**Linux 上看不到服务日志？**
systemd 240 以下（如 RHEL 8、Ubuntu 18.04）不支持写入日志文件，请用 `journalctl --user -u matriarch` 查看（系统级安装去掉 `--user`）。

**不想用向量模型？**
安装时加 `--no-model`，或设置 `MATRIARCH_EMBED=off`。没有模型时自动退回纯关键词检索。

## 从源码构建

需要 [Bun](https://bun.sh) 1.4.5。在 macOS 上可以运行 `scripts/setup-bun.sh`，它会把 Bun 装到项目内的 `temp/tools/bun/`，不修改用户主目录。

```sh
bun install
bun run typecheck
bun run build                                   # 本机平台：output/matriarch-server、output/matriarch
bun run build --release                         # 全部平台的安装包：output/release/（附 SHA256SUMS.txt）
bun run build --release --platforms darwin-arm64,linux-x64
```

开发时直接运行源码：

```sh
bun run dev:server      # 服务端（默认 http://localhost:8741）
bun run dev:client      # 员工端命令行
```

目录结构：

```text
apps/server    服务端（API、流水线、复审、服务安装与管理、后台网页）
apps/client    员工端（命令行、MCP、hook、本地网页、一键安装）
apps/shared    共享类型、权限、多语言资源与界面组件
config/        示例配置
assets/logo/   Logo
scripts/       构建脚本
```

技术栈：TypeScript、Bun（编译为单文件可执行程序，内置 SQLite）、React、SQLite FTS5、onnxruntime + `Xenova/bge-small-zh-v1.5` 本地向量模型、MCP TypeScript SDK。

## 许可证

本项目以 [Apache License 2.0](LICENSE) 授权。
