<p align="center"><img src="assets/logo/matriarch-logo-256.png" width="128" alt="Matriarch"></p>

# Matriarch

团队 Agent 共享记忆系统：一个成员踩过的坑，全团队（人和 Agent）不再踩。

## 快速开始

**服务端一键安装**：下载并解压对应系统的安装包 `matriarch-server-<平台>`（`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64`、`windows-x64`），在解压目录里运行：

- macOS / Linux：`./install.sh`
- Windows：双击 `install.cmd`（或在 PowerShell 里运行 `.\install.ps1`）

按提示回车（端口、员工访问地址、是否开机自启都有默认值；加 `--yes` 全部用默认值）。安装程序会检查环境、下载向量模型、注册系统服务并启动，最后打印后台地址、初始账号 `admin / 7410` 和员工安装命令。

**员工一键安装**：管理后台 →「成员与角色」→「员工安装」卡片里复制命令，粘贴到终端回车，输入一次密码：

```sh
curl -fsSL "http://<服务端地址>:8741/install.sh?name=<账号>" | sh        # macOS / Linux
irm "http://<服务端地址>:8741/install.ps1?name=<账号>" | iex             # Windows PowerShell
```

然后在自己的仓库里运行 `matriarch install`（自动接入检测到的 Agent 工具）。

**停止**：服务端 `matriarch-server stop`（程序在安装目录里，安装结束时会打印各命令的完整路径）（`start` / `restart` / `status`，开机自启 `matriarch-server autostart on|off`）；员工端 `matriarch pause`（恢复 `matriarch resume`）。

**卸载**：服务端 `matriarch-server uninstall`（加 `--purge` 同时删除数据）；员工端 `matriarch self-uninstall`。

详细说明见安装包里的 `README.txt`。从源码构建：`bun run build`（本机），`bun run build --release [--platforms darwin-arm64,linux-x64,…]`（全部平台的安装包，产物在 `output/release/`）。

## CI 检查规则

`matriarch rules export` 导出本项目的检查规则（含人类确认过的误报位置，CI 会跳过同一处）；CI 里运行
`matriarch check --ci --rules .matriarch/rules.json [--budget <毫秒>]`（不需要登录，默认预算 120 秒）。

退出码：`0` 扫完且无命中；`1` 有命中；`2` 用法或规则文件错误；`3` 没扫完（超出预算）——没扫完时绝不会输出"未发现已知的坑"，请加大 `--budget`。
