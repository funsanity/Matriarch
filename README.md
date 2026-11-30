<p align="center"><img src="assets/logo/matriarch-logo-256.png" width="128" alt="Matriarch"></p>

<h1 align="center">Matriarch</h1>

<p align="center"><code>Agent = Loop(Model, Harness, Context)</code></p>

<p align="center"><b>A team knowledge base shared by people and AI agents: pitfalls and proven fixes are captured automatically and surface right when they're needed.</b></p>

<p align="center">English · <a href="README.zh-CN.md">简体中文</a></p>

---

Every agent is such a loop, and a team runs many of them at once: one per person, one per session. Everyone uses much the same models and harnesses; what differs is the context, and each loop's context is isolated. The pitfall your teammate's agent hit and solved last week is unknown to yours, so the same pitfall gets hit again and again.

Matriarch supplies the shared team context. An elephant herd is led by its matriarch, who remembers where the water is and where the danger lies. Matriarch does the same for small teams that code with AI tools (Claude Code, Codex, Gemini CLI, Qoder, Trae, WorkBuddy, Cursor and others):

- When a teammate's agent hits a problem and solves it, the system distills a memory from the **code change and the agent session**.
- The memory goes through an **independent AI review with a clean context**. Only memories that score at least 85 (configurable) are shared.
- The next day, **the moment your agent is about to edit that file, or hits the same error**, the memory appears in front of it.
- The system counts this as "1 pitfall avoided" and keeps curating the memory store so it **gets smaller, not bigger**.

Everything runs on your own network: one server with an admin console, and one client per team member. All data lives in a single SQLite file, so a backup is a copy. Matriarch is designed for teams of 2–30 people.

The admin console and client UI are bilingual (Chinese by default, English available). Command-line messages are in Chinese.

<p align="center"><a href="assets/demo/matriarch-demo.mp4"><img src="assets/demo/matriarch-demo-preview.webp" width="860" alt="Matriarch demo animation"></a></p>
<p align="center"><sub>Highlights only. <a href="assets/demo/matriarch-demo.mp4">Watch the full 62-second demo video</a></sub></p>

## Contents

- [Why not "just another memory store"](#why-not-just-another-memory-store)
- [How it works](#how-it-works)
- [Features](#features)
- [Platform support](#platform-support)
- [Quick start](#quick-start)
- [Managing the server](#managing-the-server)
- [The client](#the-client)
- [Agent tool integration](#agent-tool-integration)
- [How memories are recalled](#how-memories-are-recalled)
- [CI integration](#ci-integration)
- [Model configuration](#model-configuration)
- [Configuration reference](#configuration-reference)
- [Data, backup and security](#data-backup-and-security)
- [Troubleshooting](#troubleshooting)
- [Building from source](#building-from-source)
- [License](#license)

## Why not "just another memory store"

| Pain point | Common approach | Matriarch |
|---|---|---|
| Memories exist but are never recalled, because agents don't search | Rely on the agent to search, or dump everything at startup | **Contextual recall**: when the agent is about to edit a file or a command fails, a hook matches locally and injects relevant summaries. No model call, near-zero latency |
| The store fills up with junk | Append-only, or time-based expiry | Only **solved and verified** experience is accepted; 85-point bar; curation aims for a **net reduction** |
| Stale memories nobody notices | Fixed expiry | Evidence-invalidation checks; mismatched dependency versions trigger a review |
| Only the conclusion, not the journey | Store the final answer | Distills the **trial-and-error path**: what didn't work and why |
| No idea whether it helps | No metrics | **Pitfalls avoided**, **missed-recall** detection, value dashboard |
| Recall stays inaccurate | Manual tuning | **Missed-recall learning**: the curator AI rewrites summary, keywords and error signatures |
| AI management can't be trusted | No governance, or humans review everything | Clean-context review, human spot checks, overturn = undo, automatic pause when the overturn rate is too high |
| "Why am I seeing this?" | Results only | Every recall comes with a **reason**: "you are editing TopBar.ts", "the error matches this memory" |

### Where it fits in an agent system

In `Loop(Model, Harness, Context)`, the model is the LLM, the harness is what drives it, and the context is what it sees on each turn. When agents are composed into larger systems, every added layer of agents adds another loop. Whether the system works depends on whether that extra layer crowds out or dilutes the context each agent actually needs.

Matriarch handles only the Context part, specifically the part that spans sessions and teammates:

- **Keeps your model and harness**: it plugs in through each tool's own hooks and MCP, so Claude Code, Codex and the rest work as usual;
- **Injects on demand instead of all at once**: only when the agent is about to edit a file or hits an error, and only summaries, by default at most 3 per injection and 12 per session; the agent fetches the full text when it needs it;
- **Context gets sharper over time**: AI review gates what gets in, curation aims for a net reduction, and missed recalls improve the recall conditions. As the team and the number of agents grow, each agent still gets a small, precise context.

## How it works

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 760}}}%%
flowchart BT
    AGENT["<b>Agent tools</b><br/>Claude Code · Codex · Gemini CLI · Qoder · DeepSeek Harness<br/>Trae · WorkBuddy · Pi · Cursor · VS Code Copilot"]
    CLIENT["<b>Client (each team member's machine)</b><br/>matriarch: command line<br/>matriarch mcp: MCP server for agents<br/>matriarch hook: contextual recall, end-of-session reminder<br/>matriarch ui: local web UI (127.0.0.1 only)<br/>local recall index · personal memories · evidence checks"]
    CI["<b>CI</b><br/>uploads diffs only"]
    SERVER["<b>Server (one machine on your LAN)</b><br/>HTTP API + admin console (Chinese / English)<br/>Pipeline: generator AI → clean-context reviewer AI → approve or return by type policy<br/>Curation: health score → merge / delete / update / promote → human spot checks<br/>Hybrid search: keywords (SQLite FTS5) + local embedding model (data stays on your network)<br/>SQLite (single source of truth) —one-way push→ Git mirror of memories (optional)"]
    AGENT -- "MCP / hooks<br/>project-level config only" --> CLIENT
    CLIENT -- "HTTP<br/>recall index sync, notification polling" --> SERVER
    CI -- "submit-diff<br/>CI fallback" --> SERVER
```

The life of a memory:

1. **Capture**: an agent calls `capture_memory`, or a person creates one from the local web UI or the CLI from uncommitted changes, a commit or a commit range, optionally attaching the agent session. CI can also submit merged diffs as a fallback.
2. **Generate**: the generator AI only produces candidates for **solved** problems. It also extracts triggers (related files, error signatures, keywords) and applicable versions. A memory with an empty "verification" field cannot be shared.
3. **Review**: the reviewer AI runs as a separate call that cannot see the generation process, and scores 0–100. A problem that is not solved, or has no verifiable evidence, fails outright, and no human approval can override that.
4. **Route**: below the bar, the candidate returns to its author, who can keep it as a local-only personal memory. Above it, the memory goes to pending review or straight to active, depending on the type's policy. Authors can never approve their own memories.
5. **Recall**: clients sync a recall index that has no bodies. At session start, before a file edit and on a command failure, hooks match locally and inject summaries. Agents fetch the full text only when they need it.
6. **Feedback and curation**: agents report "useful / not useful / wrong". Low-health memories enter review, the curator AI proposes merges, deletions, updates and promotions to team standards, and humans spot-check.

## Features

**Memories**
- Multiple projects, plus a shared public knowledge base readable by everyone.
- Four default types: project knowledge, team standard, temporary and personal.
- Per type, you can set the review threshold, the approval mode (human / any member with approval rights / auto-activate when the bar is met) and expiry.
- Body sections: problem, cause, **trial-and-error path**, solution, **verification (required)** and limitations.
- Every edit creates a version you can roll back to. Repeated experiences of the same problem are linked into an "issue thread".
- Likes (humans only), favorites (a human's favorites also apply to the agents they own) and rankings.
- Recycle bin: deletions can be restored. Items are purged automatically after a retention period (15 days by default, configurable).

**Recall**
- Contextual recall:
  - At session start, inject summaries of favorites and related memories.
  - Before an edit, match by file path.
  - On an error, match by error signature.
- Active search: `search_memory` returns only summaries and reasons; `get_memory` returns the full text.
- Budgets:
  - A memory is injected at most once per session.
  - Each injection and each session have item caps.
  - Full-text reads are capped in length and count.
- On full-text reads the client checks that evidence files still exist and that dependency versions match. It flags "evidence invalid" or "version may not apply" when they don't.

**Self-curation and AI governance**
- Health score (0–100), built from review assessment, usage and feedback, pitfalls avoided, evidence status and freshness, with adjustable weights.
- Review loop:
  - Runs on a schedule or on demand.
  - Only looks at memories that changed, went unused for a long time, or received feedback.
  - Each run reports the net reduction.
- Missed-recall learning.
- Cold-start import from repository docs, Git fix commits and local agent memories.
- Check rules: a memory can carry a code-pattern rule. The client uses it to detect regressions, and it can be exported to CI as a guardrail.
- Human spot-check cards: uncertain AI decisions are always sampled; overturning a decision undoes it automatically.
- Guardrails:
  - Each AI has per-run and per-day action limits.
  - An AI is paused automatically when its overturn rate is too high.
  - A one-click "pause all AI" switch can only be released by a human.
- Every AI action is audited and can be undone.

**Team and administration**
- Members are humans or agents. Every agent has a human owner, and each human automatically gets a default agent.
- Four roles: admin (global), maintainer, member and guest (per project).
- Admin console pages:
  - Home (value dashboard), memories, rankings, inbox
  - Review center, spot checks, briefs
  - Talk to the curator: natural-language instructions, previewed before they run
  - Agent reads, projects, members & roles
  - Memory types, languages, models, notifications, settings
  - Audit log, recycle bin
- Notifications: clients poll every 30 seconds by default, or use WebSocket. A weekly brief goes to admins and maintainers.
- Optional one-way Git mirror per project, to a local or remote repository. It pushes only and never reads back.

## Platform support

| Platform | Package suffix | Server runs as | Client |
|---|---|---|---|
| macOS (Apple silicon) | `darwin-arm64` | launchd agent | ✅ |
| macOS (Intel) | `darwin-x64` | launchd agent | ✅ |
| Linux x64 / arm64 (glibc) | `linux-x64` / `linux-arm64` | systemd service | ✅ |
| Windows 10 / 11 x64 (ARM64 devices run it under x64 emulation) | `windows-x64` | Scheduled Task | ✅ |

## Quick start

### 1. Install the server (admin)

**Pick a machine** that:

- stays on;
- your teammates can reach: same LAN or VPN, with the service port (8741 by default) allowed through the firewall. If macOS asks whether to accept incoming network connections on first run, click **Allow**.

**Choose a package.** Download it from this repository's [Releases page](https://github.com/funsanity/Matriarch/releases/latest) (click a file name in the table below to download the latest version; every release includes a `SHA256SUMS.txt` checksum file), or [build it from source](#building-from-source); built packages land in `output/release/`. Every package bundles **clients for all platforms**, so team members download the client from your own server, with no internet access required.

| Server machine | Package |
|---|---|
| Mac with Apple silicon (M1 / M2 / M3 / M4…) | [`matriarch-server-darwin-arm64.tar.gz`](https://github.com/funsanity/Matriarch/releases/latest/download/matriarch-server-darwin-arm64.tar.gz) |
| Mac with an Intel chip | [`matriarch-server-darwin-x64.tar.gz`](https://github.com/funsanity/Matriarch/releases/latest/download/matriarch-server-darwin-x64.tar.gz) |
| Linux x64 / arm64 | [`matriarch-server-linux-x64.tar.gz`](https://github.com/funsanity/Matriarch/releases/latest/download/matriarch-server-linux-x64.tar.gz) / [`matriarch-server-linux-arm64.tar.gz`](https://github.com/funsanity/Matriarch/releases/latest/download/matriarch-server-linux-arm64.tar.gz) |
| Windows x64 | [`matriarch-server-windows-x64.zip`](https://github.com/funsanity/Matriarch/releases/latest/download/matriarch-server-windows-x64.zip) |

**What's in a package** (Linux x64 shown: about 290 MB to download, about 630 MB unpacked):

| Item | Size | Purpose |
|---|---|---|
| `matriarch-server` | ~110 MB | The server (with the admin console built in) |
| `onnxruntime/` | ~20 MB | Runtime library for vector search |
| `clients/` | ~500 MB | **Clients for 5 platforms** (macOS arm64 / x64, Linux x64 / arm64, Windows x64); team members download these from your server when they install |
| `install.sh` (`install.cmd` / `install.ps1` on Windows), `README.txt`, `LICENSE` | — | Installer, notes, license |

Most of the size is `clients/`: each client is a single self-contained executable, so team members' computers need no extra dependencies. Do not delete `clients/`, or team members cannot use the one-line install (the **Employee install** card in the console shows those platforms as "missing"). If your team only uses some operating systems, you can delete the files for the platforms you don't need. The installer copies the server, `onnxruntime/` and `clients/` into the install directory, so you can delete the unpacked folder once installation finishes (unless you used `--prefix` to install into that folder itself).

Not sure which Mac you have? Open  → **About This Mac**. If **Chip** says Apple M…, use arm64; if it says Intel, use x64. You can also run `uname -m`, which prints `arm64` or `x86_64`.

**Download, unpack and install** (Apple silicon Mac shown; on a server without a browser, download with `curl`):

```sh
curl -fLO https://github.com/funsanity/Matriarch/releases/latest/download/matriarch-server-darwin-arm64.tar.gz
tar -xzf matriarch-server-darwin-arm64.tar.gz
cd matriarch-server-darwin-arm64
./install.sh
```

Linux works the same way. On Windows, unzip and double-click `install.cmd`, or run `.\install.ps1` in PowerShell.

> The packages are ad-hoc signed (no Apple Developer ID). macOS blocks the binaries if you double-click them after a browser download, so install with `./install.sh`, which clears the quarantine flag first.

The installer asks three questions. All have defaults, so you can just press Enter, or pass `--yes` to accept them all:

| Question | Default |
|---|---|
| Port | `8741` (suggests the next free port if taken) |
| URL team members use | `http://<this machine's LAN IP>:<port>` |
| Start automatically | Yes (change later with `autostart on/off`) |

It then:

1. Copies the program to the install directory:
   - macOS: `~/Library/Application Support/Matriarch/server`
   - Linux: `~/.local/share/matriarch`
   - Windows: `%LOCALAPPDATA%\Matriarch\server`
2. Checks the environment: port, data directory, git, the `claude` / `codex` CLIs and onnxruntime.
3. Downloads the embedding model for hybrid search (about 23 MB). It tries huggingface.co first and falls back to hf-mirror.com; `--hf-mirror <url>` sets a specific source.
4. Registers and starts a service: a launchd agent on macOS, a systemd user service on Linux, a Scheduled Task on Windows.
5. Prints the console URL, the initial account and the client install command.

> **By default this is a per-user service.** On macOS it starts when the installing user logs in, so after a reboot someone has to log in before the service comes up. To run at boot without a login, install with `--system`, which needs sudo or Administrator rights. See `matriarch-server help` for all options.

### 2. First-time setup (admin)

1. Open the console in a browser (for example `http://192.168.1.10:8741`), sign in as `admin` / `7410`, and **change the password right away** (click your account in the top-right corner).
2. **Models (required)**: choose a model for the generator, reviewer and curator AIs; see [Model configuration](#model-configuration). Until you do, capturing a memory fails with a "model not configured" error and nothing enters the store. The simplest option is **Claude Code CLI**: if `claude` is installed and signed in on the server machine, no API key is needed.
3. **Projects**: create a project and give it a project code.
4. **Members & roles**: add team members and assign their project roles. Each human gets a default agent automatically.

### 3. Install the client (each team member)

The admin sends each team member an install command. The team member pastes it into a terminal (PowerShell on Windows) and enters their password once. The commands are on the **Members & roles** page of the console:

- **Copy install command** on each row of the member list: the member's account is already filled in, so you can send it straight to that person.
- The generic commands at the top of the **Employee install** card: no account included; the installer asks for it. Handy for posting in a team channel.

The server and your team members' computers do not need to run the same operating system. Every server package bundles the client for all platforms, and the install command detects each computer's system and downloads the matching client. For example, with the server on a Mac, colleagues on Windows can install just the same, and vice versa.

The commands look like this (the generic ones omit `?name=`):

```sh
# macOS / Linux
curl -fsSL "http://<server>:8741/install.sh?name=<account>" | sh

# Windows PowerShell
irm "http://<server>:8741/install.ps1?name=<account>" | iex
```

It does the following:

1. Downloads the client for your platform and installs it in your user directory.
2. Adds it to your PATH. On macOS and Linux this is a marked block in your shell rc file; on Windows it is your user PATH.
3. Signs you in and issues a token for your default agent.
4. Runs a health check.

No admin rights are needed.

### 4. Connect a repository (each team member)

```sh
cd your-repo
matriarch install
```

With no arguments, it connects every agent tool it detects on the machine, picks the project automatically, and uses your default agent identity. It writes **project-level** config only and never touches your global settings. Keep using your agent as usual: memories show up when they are needed.

## Managing the server

The server binary lives in the install directory; the installer prints its full path. For example, on macOS:

```sh
"$HOME/Library/Application Support/Matriarch/server/matriarch-server" status
```

| Command | Purpose |
|---|---|
| `matriarch-server status` | State, PID, port, URL, autostart, data directory, version, log location |
| `matriarch-server start` / `stop` / `restart` | Start / stop / restart the service |
| `matriarch-server autostart [on\|off]` | Show or change autostart |
| `matriarch-server config get [key]` | Show configuration |
| `matriarch-server config set <key> <value>` | Change `port`, `publicUrl` or `dataDir`; restarts the service if it is running |
| `matriarch-server doctor [--fix]` | Environment check; `--fix` repairs what it can (e.g. downloads the model) |
| `matriarch-server logs [-n lines]` | Show recent service logs |
| `matriarch-server uninstall [--purge]` | Stop and remove the service and program. Data is kept unless you pass `--purge` (asks again to confirm) |
| `matriarch-server serve --config server.json` | Run in the foreground without a service (for debugging) |

To upgrade, run `./install.sh` again from the new package. It keeps your configuration and data, and rolls back automatically if anything fails.

## The client

### Common commands

| Command | Purpose |
|---|---|
| `matriarch install [tool…]` | Connect agent tools in the current repository; `--list` shows supported tools |
| `matriarch uninstall <tool>` | Remove an integration |
| `matriarch ui` | Open the local web UI |
| `matriarch status` | Show binding and connection status |
| `matriarch doctor` | Health check: install location, PATH, login, agent profile, server version, git, agent tools |
| `matriarch capture --uncommitted\|--commit [sha]\|--range a..b` | Create a memory from changes (preview first, then share / keep personal / discard) |
| `matriarch import [--docs] [--git N] [--agent-memory path]` | Cold-start import; shows the estimated number of model calls first |
| `matriarch personal` | Personal memories (stored only on this machine) |
| `matriarch inbox` | Message center |
| `matriarch sync` | Sync now |
| `matriarch pause` / `resume` | Pause / resume. While paused, hooks neither inject nor record, and MCP search answers "paused" |
| `matriarch self-uninstall [--purge]` | Uninstall: remove repository integrations, PATH changes and the program. `--purge` also deletes profiles and personal memories |
| `matriarch help` | All commands, including maintainer commands such as `events`, `review` and `mirror status` |

Uninstalling restores every repository config file it changed to its exact original bytes.

### Local web UI

```sh
cd a-connected-repo
matriarch ui            # http://127.0.0.1:47821 by default; opens your browser
```

- It listens on `127.0.0.1` only and signs in as you (a human). The link carries a one-time token.
- Pages:
  - Home: how often your agent was reminded and avoided a pitfall this week
  - Capture, project memories, my memories, favorites, personal memories, search
  - Agent reads: a per-session timeline with recall reasons
  - Rule hits, inbox
- Options: `--port <port>`, `--no-open`, `--profile <human profile>`.

## Agent tool integration

| Tool | Recall level | Notes |
|---|---|---|
| `claude` | hook | Claude Code: injects at session start, on prompt, before file edits and on errors; reminds you to capture at the end |
| `codex` | hook | Codex: injects at session start, on prompt, before file edits and on errors; reminds you to capture at the end |
| `gemini` | hook | Gemini CLI: injects at session start, on prompt, after file edits and on errors (file recall happens after the edit) |
| `qoder` | hook | Qoder (CLI, IDE and desktop): injects at session start, on prompt, before file edits and on errors; reminds you to capture at the end |
| `dsh` | hook | DeepSeek Harness: injects at session start, on prompt, after file edits and on errors; reminds you to capture at the end |
| `trae` | hook | Trae / Trae CN: injects at session start, on prompt, before file edits and on errors; reminds you to capture at the end |
| `workbuddy` | hook | WorkBuddy: injects at session start, on prompt, after file edits and on errors; reminds you to capture at the end |
| `pi` | hook | Pi: injects at session start, on prompt, after file edits and on errors (recall is appended to the tool result); reminds you to capture at the end |
| `cursor` | rules | Cursor: entry rules + MCP search; hooks are used for recording only |
| `vscode` | rules | VS Code / Copilot: entry rules (`.github/copilot-instructions.md`) + MCP search |

`matriarch install` writes the following into the repository:

- MCP config;
- hooks;
- a short entry rule in `AGENTS.md` / `CLAUDE.md` or similar, telling the agent to check memories first, give feedback after use, and capture what it solved.

Without a tool name, `matriarch install` connects every tool it detects on the machine: command-line tools are found on PATH, and Qoder, Trae, WorkBuddy and Cursor are also found by their installed desktop apps. `matriarch install --list` lists all tools. `matriarch uninstall <tool>` removes the integration and restores every file it changed byte for byte.

First-time setup for each tool:

| Tool | Files written | First use |
|---|---|---|
| Claude Code | `.mcp.json`, `.claude/settings.json`, `CLAUDE.md` | Approve the matriarch MCP server when opening the project |
| Codex | `.codex/config.toml`, `AGENTS.md` | Trust the project the first time you open Codex in it |
| Gemini CLI | `.gemini/settings.json`, `GEMINI.md` | Trust the project folder |
| Qoder | `.qoder/settings.json`, `.qoder/rules/matriarch.md` | Trust the project folder and approve the matriarch MCP server; restart Qoder after hooks change |
| DeepSeek Harness | `.dsh/matriarch.patch.yml`, `.dsh/hooks.json`, `AGENTS.md` | Install the hook plugin: `dsh plugin --profile web add @deepseek-ai/dsh-hooks-claude-code`; load the patch at start: `npx @deepseek-ai/dsh web --patch .dsh/matriarch.patch.yml` |
| Trae | `.trae/mcp.json`, `.trae/hooks.json`, `.trae/rules/matriarch.md` | Turn on "Project MCP" under Settings → MCP and Hooks under Settings → Hooks; run the agent in local mode |
| WorkBuddy | `.workbuddy/mcp.json`, `.codebuddy/settings.json`, `.codebuddy/rules/matriarch.md` | Trust the project folder and enable the matriarch server in MCP management |
| Pi | `.pi/mcp.json`, `.pi/extensions/matriarch.ts`, `AGENTS.md` (or `CLAUDE.md` when that is the repository's only context file) | Trust the project the first time you run `pi` in it; run `/reload` in a session that is already open |
| Cursor | `.cursor/mcp.json`, `.cursor/hooks.json`, `.cursor/rules/matriarch.mdc` | Enable the matriarch MCP server in Cursor settings |
| VS Code / Copilot | `.vscode/mcp.json`, `.github/copilot-instructions.md` | Confirm the MCP server on first start; use Copilot in Agent mode |

MCP and hook configs record the path of the local matriarch program, so each member runs `matriarch install` once on their own machine.

No memory content is ever written into entry files. The binding file `.matriarch.json` records only the project code and profile name. It holds no token and is safe to commit.

**MCP tools** are exposed according to the member's role in the current project, and the server checks permissions again on every call:

- **All members**: `search_memory`, `get_memory`, `capture_memory`, `feedback_memory`, `list_favorites`, `favorite_memory`, `save_personal_memory`, `list_notifications`, `report_rule_false_positive`
- **Maintainers and admins** also get: `list_events`, `resolve_event`, `merge_memories`, `delete_memory`, `restore_memory`, `start_review`, `list_proposals`, `decide_proposal`, `curator_command`
- **Admins** also get: `admin_members`, `admin_projects`, `admin_settings`

Spot checks and reviews are never exposed over MCP.

## How memories are recalled

Once a repository is connected, team members just use their agents as usual. Memories reach the agent in three ways.

### 1. Contextual recall (hooks, automatic)

At key moments the agent tool calls the client's `matriarch hook`. The client matches against its local recall index and injects **summaries** of relevant memories into the agent's context:

| When | Matched on | Reason shown |
|---|---|---|
| Session start | Your favorites, plus a note that the project uses team memory | Favorite |
| You send a prompt | Keywords and file names in the prompt, plus local full-text search | Prompt mentions "…" |
| Before a file edit | Files a memory is linked to (globs supported) | You are editing `src/…` |
| A command fails | The error output against known error signatures | The team has seen this error: … |
| After a file edit | Check rules attached to memories: if the edited file reintroduces a known pitfall, the guardrail goes first | — |
| Session end | The session failed first and was fixed later | Reminds the agent to record it with `capture_memory`, once verified |

An injection looks like this:

```text
[Matriarch] "TopBar flickers on refresh" — summary… (recalled because: you are editing src/TopBar.tsx) Use get_memory M123 for the full text
```

- **Summaries only**: when the agent decides a memory is relevant, it reads the full text with `get_memory`. On a full-text read the client checks that evidence files still exist and dependency versions match, and flags "evidence invalid" or "version may not apply" when they don't.
- **Local matching, no slowdown**: the client periodically syncs the recall index (without memory bodies) from the server, and all matching happens on the local machine. Each hook has a 1.2-second budget; if it runs out, the hook is skipped and the agent carries on.
- **Bounded volume**: by default at most 3 memories per injection and 12 per session, and each memory is injected at most once per session. Admins can change this under **Settings → Recall budget**.
- **Easy to switch off**: `matriarch pause` stops injection and logging on this machine; `matriarch resume` turns it back on.

Which moments a tool supports is listed in the table under [Agent tool integration](#agent-tool-integration): Gemini CLI, DeepSeek Harness, WorkBuddy and Pi recall **after** a file edit; the hooks of Cursor and VS Code Copilot cannot inject context, so they rely on the two channels below.

### 2. Agent-initiated search (MCP)

The entry rule tells the agent to check favorites with `list_favorites` before a task, search with `search_memory`, and call `get_memory` only for relevant entries. Server-side search is hybrid (keywords plus vectors), so it finds memories that contextual recall did not match.

### 3. Feedback and capture

After using a memory, the agent reports "useful / not useful / wrong" with `feedback_memory`, which feeds the health score. Once a problem is solved and verified, it submits the new experience with `capture_memory`, which then goes through generation and review.

### Checking recall

- **Agent reads** in the console: which memories were injected, when, and why.
- **`matriarch doctor`** on a team member's computer: checks sign-in, the agent identity, and each tool's integration.

## CI integration

**Fallback diff submission**: run this when merging or pushing to the main branch. No login is needed in CI; identity comes from environment variables:

```sh
MATRIARCH_SERVER=http://<server>:8741 MATRIARCH_TOKEN=<agent token> MATRIARCH_PROJECT=<project code> \
  matriarch submit-diff --base <sha> --head <sha>
```

- CI fallback can be turned on or off per project in Settings, with a daily limit.
- Changes already captured by team members are de-duplicated.

**Check rules**: turn past pitfalls into CI guardrails.

```sh
matriarch rules export                                          # writes .matriarch/rules.json (incl. human-confirmed false positives)
matriarch check --ci --rules .matriarch/rules.json [--budget ms]  # no login needed; default budget 120 s
```

| Exit code | Meaning |
|---|---|
| `0` | Scan finished, no hits |
| `1` | Hits found |
| `2` | Usage or rules-file error |
| `3` | Scan did not finish (budget exceeded). It never reports "no known pitfalls" in this case; raise `--budget` |

## Model configuration

In **Models**, pick a provider for each of the generator, reviewer and curator AIs. The reviewer may use the same model as the generator, because each call is a single, clean-context request.

| Provider | Notes |
|---|---|
| Anthropic API | Claude models; custom base URL supported. "Server-side fallbacks" is on by default: when the primary model is busy, the Anthropic API switches to a fallback model. You can turn it off in the model settings |
| OpenAI API | OpenAI-compatible endpoint; custom base URL supported; a model name is required |
| Claude Code CLI | Runs the `claude` CLI already signed in on the server machine, non-interactively, using that subscription |
| Codex CLI | Runs the `codex` CLI already signed in on the server machine, non-interactively |

- Generation and review are **single, tool-less text calls**. Models never read your repository; the client verifies evidence locally.
- API keys are stored only in the server database and are never shown again in the UI.
- With the CLI providers, the service runs as the user who installed it, because the CLI login lives in that user's home directory.

## Configuration reference

### Server `server.json`

It lives in the install directory. Edit it with `matriarch-server config set`. See [`config/server.example.json`](config/server.example.json):

```json
{ "port": 8741, "publicUrl": "http://matriarch.local:8741", "dataDir": "./data" }
```

Business settings live in the console under **Settings** and take effect immediately:

- execution mode;
- recall budgets;
- CI fallback;
- retention (read logs and recycle bin);
- polling;
- AI limits;
- health score;
- review schedule;
- spot checks and guardrails;
- weekly brief.

### Server environment variables (override `server.json`)

| Variable | Purpose |
|---|---|
| `MATRIARCH_PORT` / `MATRIARCH_PUBLIC_URL` / `MATRIARCH_DATA` | Port, URL used by team members, data directory |
| `MATRIARCH_EMBED=off` | Disable vector search (keyword only) |
| `MATRIARCH_EMBED_MODEL_DIR` | Embedding model directory (default `<data>/models`) |
| `MATRIARCH_EMBED_DOWNLOAD=1` | Allow downloading the embedding model at startup |
| `MATRIARCH_CLIENTS_DIR` | Directory of client downloads (default `clients/` next to the binary) |
| `MATRIARCH_MAINTENANCE_INTERVAL_MS` | Maintenance check interval (default 1 hour, minimum 1000) |
| `MATRIARCH_MIRROR_HOST_GIT=1` | Let the Git mirror use host git credentials (SSH keys, credential helpers) |
| `MATRIARCH_SERVICE_DIR` | Where service definitions (plist / systemd units) are written |

### Client environment variables

| Variable | Purpose |
|---|---|
| `MATRIARCH_HOME` | Client data directory (default `~/.matriarch` on macOS / Linux, `%APPDATA%\Matriarch` on Windows) |
| `MATRIARCH_PASSWORD` | Password when no interactive terminal is available (it ends up in shell history; clear it afterwards) |
| `MATRIARCH_SERVER` / `MATRIARCH_TOKEN` / `MATRIARCH_PROJECT` | Identity for `submit-diff` in CI |

## Data, backup and security

- **Data**: everything the server stores is in its data directory: one SQLite file, the embedding model and the mirror working trees. To back up, stop the service and copy the directory.
- **Personal memories** stay on the team member's machine and are never uploaded. Session transcripts are only passed to the generator AI for distillation and are not stored.
- **Network**: the server speaks plain HTTP and is meant for internal networks. For HTTPS, put a reverse proxy such as Nginx or Caddy in front of it. The client's local web UI listens on `127.0.0.1` only.
- **Permissions**:
  - There is no self-registration.
  - Authors cannot approve their own memories; a human and the agents they own count as one party.
  - Only humans can release an AI pause, spot-check, delete team standards, empty the recycle bin, permanently delete projects or rewrite mirror history.
- **Git mirror** is strictly one-way and only pushes active and expired memories. Anything already pushed remains in Git history even after it is permanently deleted in Matriarch.
- **Default account**: first start creates `admin` / `7410`. While it is still in use, your avatar in the top-right corner shows a reminder dot and the member is tagged "Default password" on the Members & Roles page. Click your account in the top-right corner to change it.

## Troubleshooting

**macOS says the developer cannot be verified.**
`install.sh` removes the quarantine flag from the unpacked folder first. If you run the binaries by hand, use `xattr -dr com.apple.quarantine <folder>`.

**The client install waits for a password, or says there is no terminal.**
Run the install command in an interactive terminal. If there really is none (for example, a remote script), set `MATRIARCH_PASSWORD` first.

**The URL shown to team members has the wrong IP.**
On machines with several network interfaces the auto-detected LAN IP can be wrong. Enter it during install, or later run `matriarch-server config set publicUrl http://<correct-address>:8741`.

**`/tmp` on a team member's machine does not allow executables.**
Point `TMPDIR` at an executable directory and run the install command again.

**No service logs on Linux.**
systemd older than 240 (e.g. RHEL 8, Ubuntu 18.04) cannot write log files. Use `journalctl --user -u matriarch` instead, or drop `--user` for a system-wide install.

**I don't want the embedding model.**
Install with `--no-model`, or set `MATRIARCH_EMBED=off`. Without the model, search falls back to keywords only.

## Building from source

Requires [Bun](https://bun.sh) 1.4.5. On macOS, `scripts/setup-bun.sh` installs Bun into `temp/tools/bun/` inside the project without touching your home directory.

```sh
bun install
bun run typecheck
bun run build                                   # this platform: output/matriarch-server, output/matriarch
bun run build --release                         # packages for all platforms in output/release/ (with SHA256SUMS.txt)
bun run build --release --platforms darwin-arm64,linux-x64
```

Run from source during development:

```sh
bun run dev:server      # server (http://localhost:8741 by default)
bun run dev:client      # client CLI
```

Layout:

```text
apps/server    server (API, pipeline, curation, service install/management, admin console)
apps/client    client (CLI, MCP, hooks, local web UI, one-line installer)
apps/shared    shared types, permissions, i18n resources and UI components
config/        example configuration
assets/logo/   logo
scripts/       build scripts
```

Tech stack:

- TypeScript and React
- Bun, compiled to single-file executables with built-in SQLite
- SQLite FTS5 for keyword search
- onnxruntime with the local `Xenova/bge-small-zh-v1.5` embedding model
- the MCP TypeScript SDK

## License

Matriarch is licensed under the [Apache License 2.0](LICENSE).
