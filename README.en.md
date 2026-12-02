<p align="center"><img src="assets/logo/matriarch-logo-256.png" width="128" alt="Matriarch"></p>

<h1 align="center">Matriarch</h1>

<p align="center"><code>Agent = Loop(Model, Harness, Context)</code></p>

<p align="center"><b>A shared team knowledge base for people and AI agents: problems and proven fixes are captured automatically, shared across the team, and delivered whenever the same problem comes up again.</b></p>

<p align="center"><a href="README.md">简体中文</a> · English</p>

---

Every agent is such a loop, and a team runs many of them at once: one per person, one per session. Everyone uses much the same models and harnesses; what differs is the context, and each loop's context is isolated. A problem your teammate's agent solved last week is unknown to yours, so the team investigates and solves the same problem again and again.

Matriarch supplies the shared team context. An elephant herd is led by its matriarch, who remembers where the water is and where the danger lies. Matriarch does the same for teams that code with AI tools (Claude Code, Codex, Gemini CLI, Qoder, Trae, WorkBuddy, Cursor and others):

- When a teammate's agent solves a problem, the system distills a memory from the **code change and the agent session**, recording the problem, cause, fix and how it was verified.
- The memory goes through an **independent AI review with a clean context**. Only memories that score at least 85 (configurable) are shared.
- The next day, **the moment your agent is about to edit that file, or hits the same error**, the memory appears in front of it.
- This reuse is counted on the value dashboard under "Times reused", and the system keeps curating the memory store so it **gets smaller, not bigger**.

Everything runs on your own network: one server with an admin console, and one client per team member. All data lives in a single SQLite file, so a backup is a copy. From a personal knowledge base to a shared memory store for a 500-person team, it is the same system: Matriarch is designed for teams of 1–500 people (see [Capacity benchmark](#capacity-benchmark)), and works for a single person too, where one member plus several agents form a personal knowledge base of problems and solutions. For teams larger than about 60, raise the daily AI call limit under **Settings** in the admin console (200 generator and 200 reviewer calls per day by default).

The admin console and client UI are bilingual (Chinese by default, English available). Command-line messages are in Chinese.

<p align="center"><a href="assets/demo/matriarch-demo.mp4"><img src="assets/demo/matriarch-demo-preview.webp" width="860" alt="Matriarch demo animation"></a></p>
<p align="center"><sub>Highlights only. <a href="assets/demo/matriarch-demo.mp4">Watch the full 62-second demo video</a></sub></p>

<p align="center">If Matriarch helps you or your team, please consider giving it a ⭐ Star — it keeps us going.</p>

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
- [Retrieval techniques compared](#retrieval-techniques-compared)
- [Capacity benchmark](#capacity-benchmark)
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
| No idea whether it helps | No metrics | **Times reused**, **missed-recall** detection, value dashboard |
| Recall stays inaccurate | Manual tuning | **Missed-recall learning**: the curator AI rewrites summary, keywords and error signatures |
| AI management can't be trusted | No governance, or humans review everything | Clean-context review, human spot checks, overturn = undo, automatic pause when the overturn rate is too high |
| "Why am I seeing this?" | Results only | Every recall comes with a **reason**: "you are editing TopBar.ts", "the error matches this memory" |

### Where it fits in an agent system

In `Loop(Model, Harness, Context)`, the model is the LLM, the harness is what drives it, and the context is what it sees on each turn. When agents are composed into larger systems, every added layer of agents adds another loop. Whether the system works depends on whether that extra layer crowds out or dilutes the context each agent actually needs.

Matriarch handles only the Context part, specifically the part that spans sessions and teammates:

- **Keeps your model and harness**: it plugs in through each tool's own hooks and MCP, so Claude Code, Codex and the rest work as usual;
- **Injects on demand instead of all at once**: only when the agent is about to edit a file or hits an error, and only summaries, by default at most 3 per injection and 12 per session; the agent fetches the full text when it needs it (see [Token cost](#token-cost));
- **Context gets sharper over time**: AI review gates what gets in, curation aims for a net reduction, and missed recalls improve the recall conditions. As the team and the number of agents grow, each agent still gets a small, precise context.

## How it works

```mermaid
%%{init: {"flowchart": {"wrappingWidth": 760}}}%%
flowchart BT
    AGENT["<b>Agent tools</b><br/>Claude Code · Codex · Gemini CLI · Qoder · DeepSeek Harness<br/>Trae · WorkBuddy · Pi · Cursor · VS Code Copilot"]
    CLIENT["<b>Client (each team member's machine)</b><br/>matriarch: command line<br/>matriarch mcp: MCP server for agents<br/>matriarch hook: contextual recall, end-of-session reminder<br/>matriarch ui: local web UI (127.0.0.1 only)<br/>local recall index · personal memories · evidence checks"]
    CI["<b>CI</b><br/>uploads diffs only"]
    SERVER["<b>Server (one machine on your LAN)</b><br/>HTTP API + admin console (Chinese / English)<br/>Pipeline: generator AI → clean-context reviewer AI → approve or return by type policy<br/>Curation: health score → merge / delete / update / promote → human spot checks<br/>Hybrid search: keywords (SQLite FTS5) + local embedding model, optional local reranker (data stays on your network)<br/>SQLite (single source of truth) —one-way push→ Git mirror of memories (optional)"]
    AGENT -- "MCP / hooks<br/>project-level config only" --> CLIENT
    CLIENT -- "HTTP<br/>recall index sync, notification polling" --> SERVER
    CI -- "submit-diff<br/>CI fallback" --> SERVER
```

The life of a memory:

1. **Capture**: an agent calls `capture_memory`, or a person creates one from the local web UI or the CLI from uncommitted changes, a commit or a commit range, optionally attaching the agent session. CI can also submit merged diffs as a fallback.
2. **Generate**: the generator AI only produces candidates for **solved** problems. It also extracts triggers (related files, error signatures, keywords) and applicable versions. A memory with an empty "verification" field cannot be shared.
3. **Review**: the reviewer AI runs as a separate call that cannot see the generation process, and scores 0–100. A problem that is not solved, or has no verifiable evidence, fails outright, and no human approval can override that.
4. **Route**: below the bar, the candidate returns to its author, who can keep it as a local-only personal memory. Above it, the memory goes to pending review or straight to active, depending on the type's policy. Authors can never approve their own memories.
5. **Recall**: clients sync a recall index that has no bodies. At session start, before a file edit and on a command failure, hooks match locally and inject summaries; when a prompt is sent, server-side semantic search adds results (this can be turned off). Agents fetch the full text only when they need it.
6. **Feedback and curation**: agents report "useful / not useful / wrong". Low-health memories enter review, the curator AI proposes merges, deletions, updates and promotions to team standards, and humans spot-check.

## Features

**Memories**
- Multiple projects, plus a shared public knowledge base readable by everyone.
- Four default types: project knowledge, team standard, temporary and personal.
- Per type, you can set the review threshold, the approval mode (human / any member with approval rights / auto-activate when the bar is met) and expiry.
- Body sections: problem, cause, **trial-and-error path**, solution, **verification (required)** and limitations.
- Every edit creates a version you can roll back to. Repeated experiences of the same problem are linked into an "issue thread".
- Likes (humans only), favorites (a human's favorites also apply to the agents they own; each favorite has a push period of 1 / 3 / 7 days or long-term, 7 days by default, and stays in the favorites list after it expires) and rankings.
- Recycle bin: deletions can be restored. Items are purged automatically after a retention period (15 days by default, configurable).

**Recall**
- Contextual recall:
  - At session start, inject favorites that are being pushed.
  - On a prompt, match by keywords and by server-side semantic search.
  - Before an edit, match by file path.
  - On an error, match by error signature.
- Two-tier injection: "confirmed" matches come with title and summary; "possibly related" ones are listed by title only, and the agent decides whether to open them.
- Active search: `search_memory` returns only summaries and reasons; `get_memory` returns the full text.
- Search tiers: low / medium / high. Admins set a cap per member; members choose within it. Optional local reranker.
- Source labels: entries from the current project rank first; entries from the public knowledge base are labeled `（公共）` (public).
- Budgets:
  - A memory is injected at most once per session.
  - Each injection and each session have item caps.
  - Full-text reads are capped in length and count.
- On full-text reads the client checks that evidence files still exist and that dependency versions match. It flags "evidence invalid" or "version may not apply" when they don't.

**Self-curation and AI governance**
- Health score (0–100), built from review assessment, usage and feedback, times reused, evidence status and freshness, with adjustable weights.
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
- Notifications: clients poll every 30 seconds by default (adjustable from 5 to 3600 seconds under **Settings** in the admin console), or use WebSocket. A weekly brief goes to admins and maintainers.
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

Most of the size is `clients/`: each client is a single self-contained executable, so team members' computers need no extra dependencies. Do not delete `clients/`, or team members cannot use the one-line install (the **Member install** card in the console shows those platforms as "missing"). If your team only uses some operating systems, you can delete the files for the platforms you don't need. The installer copies the server, `onnxruntime/` and `clients/` into the install directory, so you can delete the unpacked folder once installation finishes (unless you used `--prefix` to install into that folder itself).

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
- The generic commands at the top of the **Member install** card: no account included; the installer asks for it. Handy for posting in a team channel.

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

### Import / export

The admin console can export the knowledge base to an Excel file for bulk editing in a spreadsheet, and the same file can be used to move the knowledge base from one server to another.

**What is exported**

- Choose the projects to export; each project gets its own sheet. The public library is optional.
- Memories with the status Active, Pending or Expired are included, with their current content only. History, favorites, likes, feedback and similar records are not part of the file.

**Import rules**

- Every import is previewed first and runs only after confirmation. The preview lists rows to add, change, skip, or fix, and any conflicts.
- Import only adds and changes; it never deletes. Rows removed from the sheet leave the corresponding memories untouched.
- A conflict means the memory was changed in the system after the export. Conflicting rows are skipped by default, with an option to overwrite them with the sheet. Rows that changed after the preview was made are always skipped.
- Migration: a row with an ID that does not exist on the target server is added as a new memory that keeps its original ID and the status in the sheet; its version starts at 1.
- Projects, memory types and languages named in the sheet but missing on the target server can be created automatically.
- The whole import runs in a single transaction; if any row fails, everything is rolled back.
- Once committed, the changes behave like a manual edit and reach clients, search and the Git mirror.

**Permissions and limits**

- Only human admins can export and import.
- A file may be up to 20 MB and 10,000 rows. For reference, 10,000 new memories take about 0.5 s to preview and about 1 s to apply in tests.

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
  - Home: how often your agent was reminded and reused a memory this week
  - Capture, project memories, my memories, favorites, personal memories, search
  - Agent reads: a per-session timeline with recall reasons
  - Rule hits, inbox
  - Settings: search tier for yourself and the agents you own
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
| Session start | Favorites that are being pushed (see [Favorites and push period](#favorites-and-push-period)), plus a note that the project uses team memory | Favorite (pushed until 12-07) / Favorite (long-term) |
| You send a prompt | Locally: keywords and file names in the prompt, plus local full-text search. On the server: prompt semantic search (on by default, see [Prompt semantic search](#prompt-semantic-search)) | Prompt mentions "…" / Semantic: similarity 0.72 |
| Before a file edit | Files a memory is linked to (globs supported) | You are editing `src/…` |
| A command fails | The error output against known error signatures | The team has seen this error: … |
| After a file edit | Check rules attached to memories: if the edited file reintroduces a known problem, the guardrail goes first | — |
| Session end | The session failed first and was fixed later | Reminds the agent to record it with `capture_memory`, once verified |

An injection looks like this:

```text
[Matriarch] "TopBar flickers on refresh" — summary… (recalled because: you are editing src/TopBar.tsx) Use get_memory M123 for the full text
[Matriarch] Possibly related: "Top bar hidden by the notch" (M087) / "Rounding error in amounts" (public) (M015) — use get_memory when needed
```

Injected text is in Chinese, like other command-line messages; the lines above are translated for illustration.

- **Summaries only**: when the agent decides a memory is relevant, it reads the full text with `get_memory`. On a full-text read the client checks that evidence files still exist and dependency versions match, and flags "evidence invalid" or "version may not apply" when they don't.
- **Two-tier injection**: each injection has two parts.
  - **Confirmed matches**: title and summary, at most 3 per injection, counted toward the per-session cap. These are favorites being pushed, file-path matches before an edit, error-signature matches, prompt matches on a title or keyword, and server-side results with semantic similarity ≥ 0.6.
  - **Possibly related**: one line listing titles and ids only, at most 3 entries by default (0–5 under **Settings → Recall budget → Maybe-related entries**; 0 turns it off). These are prompt matches on the summary only, results with similarity between 0.5 and 0.6, server-side results with keyword scores only, and confirmed matches beyond the per-injection cap. This line does not count toward the per-session cap and is not logged as a read; the agent opens an entry with `get_memory` when it needs to.
  - A memory appears in the "possibly related" line at most once per session; if it later qualifies as a confirmed match, it is still injected in full.
- **Order**: favorites being pushed > confirmed matches > possibly related. Within a tier, entries from the current project come first; entries from the public knowledge base are labeled `（公共）` (public).
- **Local matching, no slowdown**: the client incrementally syncs the recall index from the server and keeps it in the member's local data directory (`~/.matriarch/cache/<project>/recall.json`). The index holds titles, summaries and triggers only: no memory bodies, and nothing is written into the project repository. Local matching is rule-based (file paths, error signatures, keywords) and calls no model; prompts are additionally matched by server-side semantic search (can be turned off), which runs in parallel with local matching. Each hook has a 1.2-second budget; if it runs out, the hook is skipped and the agent carries on.
- **Bounded volume**: by default at most 3 confirmed matches per injection and 12 per session, and each memory is injected at most once per session. Admins can change this under **Settings → Recall budget**.
- **Easy to switch off**: `matriarch pause` stops injection and logging on this machine; `matriarch resume` turns it back on.

Which moments a tool supports is listed in the table under [Agent tool integration](#agent-tool-integration): Gemini CLI, DeepSeek Harness, WorkBuddy and Pi recall **after** a file edit; the hooks of Cursor and VS Code Copilot cannot inject context, so they rely on the two channels below.

### 2. Agent-initiated search (MCP)

The entry rule tells the agent to check favorites with `list_favorites` before a task, search with `search_memory`, and call `get_memory` only for relevant entries. Server-side search is hybrid (keywords plus vectors), so it finds memories that contextual recall did not match; results from the public knowledge base are labeled `（公共）` (public). At the medium and high tiers, queries are first split into sub-queries; at the high tier, `search_memory` also accepts several queries at once. See [Search tiers](#search-tiers).

### 3. Feedback and capture

After using a memory, the agent reports "useful / not useful / wrong" with `feedback_memory`, which feeds the health score. Once a problem is solved and verified, it submits the new experience with `capture_memory`, which then goes through generation and review.

### Favorites and push period

On top of automatic matching, members can favorite knowledge they have confirmed as relevant (usually something they found by searching) to make sure the agent sees it. When favoriting, choose how long it is actively pushed: **1 day / 3 days / 7 days / long-term**, 7 days by default.

- **While pushing**: injected at session start (at most 3 in full, the rest listed in the "possibly related" line); prompt matching uses looser rules than for other entries, so a favorite matches when any of its keywords, file names, error signatures or title fragments appears in the prompt, and a server-side semantic similarity of ≥ 0.5 counts as a confirmed match; at every moment it ranks ahead of other entries.
- **After it expires**: it stays in the favorites list, marked "Expired", is no longer pushed, and is matched like any other entry. You can set a new push period at any time to resume pushing, or remove the favorite.
- **Where to set it**: the favorite button in the client's local web UI and in the admin console, and the **Favorites** page (which shows "Pushing · N days left", "Long-term" or "Expired" and lets you change it). Agents use the `days` parameter of `favorite_memory` (7 by default, `0` for long-term); `list_favorites` shows each entry's push period.
- A human's favorites also apply to the agents they own. Favorites created before the upgrade are treated as long-term, so their behavior does not change.

### Prompt semantic search

The same problem is often described in different words. So when a prompt is sent, the client runs its local rule matching and, at the same time, sends the prompt to **your team's own server** for semantic search: a hybrid of keyword search and the local embedding model over active memories in the current project and the public knowledge base. The results are merged with the local matches and de-duplicated.

- **On by default**: admins can turn it off under **Settings → Retrieval → Prompt semantic search** in the console (human admins only). When it is off, prompts are not uploaded and only local matching is used.
- **Not stored**: the prompt is sent in the request body and truncated to 2,000 characters; the server discards it after searching and does not write it to logs, the database or the audit log. The search uses the server's local embedding model, calls no LLM, and the data stays on your network.
- **No slowdown**: the client waits at most 600 ms (and never past the hook's remaining budget). On timeout, when offline or on any error, it uses local results only and reports nothing.
- **Prompts only**: matching before a file edit and on a command failure stays local.
- If the server has no embedding model installed, only keyword search is available, and server-side results are then always treated as "possibly related".
- One more point: when a session ends and the client concludes that a relevant memory was not recalled (a missed recall), the report includes the session's first 3 prompts and is stored on the server, so the curator AI can rewrite that memory's triggers. This is an existing mechanism, separate from prompt semantic search.

### Search tiers

The search tier decides how much work server-side search does and how much the agent takes part. Every member (agents included) has a tier:

| Tier | What it does | What it costs |
|---|---|---|
| Low (default) | Local rule matching plus prompt semantic search (single query), as described above | No extra tokens; one hybrid search on the server per prompt |
| Medium | The server splits the prompt and `search_memory` queries by deterministic rules into up to 5 sub-queries (the full text, longer sentences, error-like lines, file names and code identifiers), searches each, and fuses the results; candidates grow from 10 to 20 | Server CPU only, no tokens; the agent's tool descriptions are identical to the low tier |
| High | Everything in medium, plus `search_memory` accepts several queries at once (`queries`, up to 4: the original wording, the raw error, module or file names), and the tool description tells the agent to rephrase and search once more when results are not relevant | About 150 more characters of tool description per agent session, plus the agent's extra search calls |

- **Who sets it**: admins set a **Search tier cap** for each member under **Members & roles**. New members get the cap from **Settings → Retrieval → Default tier cap for new members** (low by default). Members choose their own tier within the cap on the **Settings** page of the client's local web UI. When an admin lowers a cap, a tier above it drops to the cap automatically.
- **Agents**: both cap and tier default to **Follow owner**. Admins can give an agent its own cap (for example, the high tier for an agent used in CI); the owner can pick a tier for it within that cap on the **Settings** page of the local web UI.
- **When it takes effect**: in the next new session; the tier stays fixed within a session. The server applies the requester's effective tier and caps anything above the limit.
- **Rerank (separate switch)**: **Settings → Retrieval → Rerank**, off by default, human admins only. When on, it applies to medium- and high-tier searches (never to the low tier): the local cross-encoder `Xenova/bge-reranker-base` (q8) rescores the top 20 fused results. The deadline is 1.5 s for `search_memory` and 250 ms for prompt search; past it, reranking is skipped for that request. The reranker is not downloaded at install time: place the model files in `<data dir>/models/Xenova/bge-reranker-base/`, or set `MATRIARCH_EMBED_DOWNLOAD=1` to let the server download it. The settings page shows the model status and where to put it; without the model, the existing ranking is used.

### Token cost

Matriarch adds only a small amount of text to a member's agent context. Matching, distillation and review consume none of the member's agent tokens. The table below is an estimate with default settings; exact token counts vary slightly with each model's tokenizer.

| Item | When | Size (defaults) |
|---|---|---|
| MCP tool descriptions | Loaded by the agent tool at the start of each session | Members' 9 tools: about 3,600 characters, roughly 1,000–1,500 tokens; maintainers and admins also load management tools, about 7,000 characters in total |
| Entry rule | A short block in `AGENTS.md`, `CLAUDE.md` and similar files | About 160 characters |
| Contextual recall | A one-line summary per matched memory | About 150–250 characters each; at most 3 per injection and 12 per session |
| Possibly related | One extra line when there are possibly related entries | About 150 characters per injection, titles only; at most 3 entries by default, not counted toward the per-session cap |
| High search tier | Loaded with the tool descriptions at session start when the tier is high | About 150 more characters of tool description per agent session; none at the low and medium tiers |
| Full text | When the agent calls `get_memory` for a relevant memory | Up to 4,000 characters per body, at most 8 reads per session; nothing if the agent does not read |
| Capture | `capture_memory` after a problem is solved and verified | The agent writes a summary (up to 8,000 characters); the code change is read from Git by the client, not passed through the agent |

What does not consume the member's agent tokens:

- **Recall matching**: hooks run rule-based matching on the local index and call no model; prompt semantic search, medium-tier splitting and reranking run on the server with local models and call no LLM.
- **Generation, review and curation**: done on the server with the models the admin sets in [Model configuration](#model-configuration). The cost goes to the team's model quota and is capped by the daily call limits.

To cut usage further, lower the per-injection count, per-session count, possibly related count, full-text reads and full-text length under **Settings → Recall budget** in the console, or pause injection on a machine with `matriarch pause`.

### Checking recall

- **Agent reads** in the console: which memories were injected, when, and why.
- **`matriarch doctor`** on a team member's computer: checks sign-in, the agent identity, and each tool's integration.

## Retrieval techniques compared

### The recall pipeline

1. **Local rules** (client hook): match file paths (before an edit), error signatures (on a command failure), and keywords and file names (on a prompt) against the local recall index. Favorites being pushed come first and use looser prompt matching. No network, no model calls.
2. **Server-side hybrid search** (prompts only, on by default): SQLite FTS5 keyword search plus semantic search with the local embedding model `bge-small-zh-v1.5`, merged with RRF (reciprocal rank fusion), then ranked by quality, pushed favorites, current-project preference (× 1.1) and other factors. Runs in parallel with step 1; the client waits at most 600 ms.
3. **Medium tier: sub-query splitting**: the prompt is split by deterministic rules into up to 5 sub-queries, each searched and then fused with RRF, giving 20 candidates. No model calls.
4. **Optional: reranking**: when the admin turns it on and the model is in place, the local cross-encoder `bge-reranker-base` rescores the top 20 fused results; the prompt path has a 250 ms deadline and skips reranking past it.
5. **Two-tier injection**: by match type and similarity, results become "confirmed matches" (title and summary) or "possibly related" (titles and ids only) and are injected into the agent's context.
6. **The agent reads on demand**: once the agent judges an entry relevant, it reads the full text with `get_memory`; at the high tier it can also call `search_memory` with several queries and search again with different wording when results are not relevant.

### Compared with classic RAG and agentic RAG

| Aspect | Classic RAG | Agentic RAG | Matriarch |
|---|---|---|---|
| Who decides when to retrieve | The system, before every request | The agent decides when and how often | All tiers: hooks recall automatically at session start, on prompts, before edits and on errors, and the agent can call `search_memory` at any time; the high tier also prompts the agent to search further |
| Where queries come from | The user's original wording | Queries rewritten by the model, often several | Low: the prompt as written, file paths, error output; medium: plus rule-based sub-queries (up to 5); high: plus several queries from the agent (up to 4) |
| Who judges relevance | Retrieval similarity; the generating model reads every retrieved chunk | The agent (an LLM) evaluates the results | All tiers: local rules and similarity thresholds separate "confirmed" from "possibly related"; the agent sees titles and summaries and decides whether to read the full text |
| Iterative retrieval | No | Yes, several rounds until satisfied | Low and medium: a single search; high: one more round with rephrased queries when results are not relevant |
| Reranking | Depends on the implementation | Depends on the implementation | Optional local cross-encoder, applied to medium and high tiers once the admin turns it on |
| Context added at write time | Usually raw text split into chunks | Usually raw text split into chunks | All tiers: the generator AI distills problem, cause, fix and verification, and produces triggers (related files, error signatures, 5–12 keywords in Chinese, English and everyday phrasing) |
| Feedback loop | Usually none | Usually none | All tiers: agents report useful / not useful / wrong, which feeds the health score; missed recalls drive the curator AI to rewrite triggers |
| Token cost per retrieval | All retrieved chunks enter the context | Every rewrite, judgment and retrieval round consumes model tokens | Retrieval itself costs no tokens; injections carry only summaries (about 150–250 characters each) and the possibly-related title line (about 150 characters); the high tier adds about 150 characters of tool description per session, plus the agent's extra searches |
| Latency | One retrieval | Grows with the number of rounds and model calls | Local rules take milliseconds; server-side search in the evaluation below takes about 3 ms at low and medium tiers and about 57 ms with reranking; the hook's remote call is capped at 600 ms and falls back to local matching |

### Design trade-offs

- **Clear signals go to local rules**: file paths, error signatures and keywords are explicit signals, matched locally with no tokens and no network.
- **Fuzzy meaning goes to server-side search and the agent's judgment**: when the same problem is described in different words, the server's local embedding model finds it; uncertain results appear only as "possibly related" titles, and the agent decides whether to read them.
- **No LLM calls on the hook path**: hooks have a 1.2-second budget, and any failure produces no output and never blocks the agent; server-side search uses small local models, and data stays on your network.
- **Cost grows only when chosen**: the medium tier adds server CPU only; only the high tier adds about 150 characters to the agent's context. Splitting and reranking target larger memory stores and long prompts that cover several topics, and admins can enable them per member.

### Hit rate by tier

Evaluation method:

- **Evaluation set**: 20 memories and 33 queries. 31 have an expected answer (20 paraphrases, 3 exact terms, 8 long prompts); 2 are unrelated to every memory.
- **Models**: embedding model `bge-small-zh-v1.5` (q8), reranker `bge-reranker-base` (q8).
- **Criterion**: a Top-K hit means the expected memory appears in the first K merged results. Merged results list local hits first, then server results (de-duplicated, with server results below 0.5 similarity dropped as the client does).
- **Measurement**: in-process, with no network. "Before" is the client's behavior before this change, using local rules only.

| Configuration | Top-1 | Top-3 | Top-5 | Results for unrelated queries (2 queries) | Average search time |
|---|---|---|---|---|---|
| Before (local rules only) | 7/31 (23%) | 7/31 (23%) | 7/31 (23%) | 0 | — |
| Low tier | 23/31 (74%) | 29/31 (94%) | 29/31 (94%) | 0 | 3 ms |
| Medium tier (splitting) | 22/31 (71%) | 29/31 (94%) | 29/31 (94%) | 0 | 3 ms |
| Medium tier + rerank | 21/31 (68%) | 29/31 (94%) | 29/31 (94%) | 0 | 57 ms |

By query category:

| Configuration | Paraphrase Top-1 | Paraphrase Top-3 | Exact term Top-1 | Exact term Top-3 | Long prompt Top-1 | Long prompt Top-3 |
|---|---|---|---|---|---|---|
| Before (local rules only) | 2/20 | 2/20 | 3/3 | 3/3 | 2/8 | 2/8 |
| Low tier | 15/20 | 18/20 | 3/3 | 3/3 | 5/8 | 8/8 |
| Medium tier (splitting) | 15/20 | 18/20 | 3/3 | 3/3 | 4/8 | 8/8 |
| Medium tier + rerank | 13/20 | 18/20 | 3/3 | 3/3 | 5/8 | 8/8 |

Under the hook's default injection budget (at most 3 confirmed matches and 3 possibly related entries), the share of queries whose expected memory appears in the injected text is 7/31 (23%) before the change and 29/31 (94%) at the low tier, the medium tier, and the medium tier with reranking; neither unrelated query injected anything in any configuration.

Notes on the results:

- The low tier alone raises Top-3 from 23% to 94%; the gain comes from server-side semantic search covering paraphrases and long prompts.
- On this 20-memory set, the medium tier and medium tier + rerank have the same Top-3 as the low tier (94%) and a slightly lower Top-1 (71% and 68%). Splitting and reranking are designed for larger memory stores and long prompts covering several topics, so the default tier is low, and admins can enable the others per member.
- Times are in-process server search times and exclude the HTTP round trip and hook process startup. The hook's remote call is capped at 600 ms and falls back to local matching.
- The high tier is agent-driven (multiple queries and rephrased re-searches), and its effect depends on how a live agent behaves in a session, so it is not in the tables above. It lets the agent search again with different wording on top of the medium tier, which suits teams that want agents to search more actively and tools whose hooks cannot inject context and rely on `search_memory` (Cursor, VS Code Copilot).

## Capacity benchmark

How many people one server can support depends mainly on the hourly maintenance job. It recomputes the health score of every memory and purges expired read records on the server's main thread; while it runs, console, client sync and push requests wait. The table below generates data at each team size and measures how long each operation takes.

Test conditions:

- **Version and machine**: v0.3.2 on an Apple M2 Pro with 16 GB of memory. Functions were called inside the server process, with no network round trip. The machine had other load during the test, so sizes measured more than once are shown as ranges.
- **Data volume**: 10 memories per person; 30 read records per person per working day (recall injections and full reads), kept for 90 days; 20 notifications per person per working day, accumulated for a year.

| People | Memories | Read records | Database size | Hourly maintenance (server wait) | Daily review selection | Ranking page | Home page stats |
|---|---|---|---|---|---|---|---|
| 30 | 300 | 57K | 45 MB | 0.11 s | 0.08 s | 18 ms | 7 ms |
| 60 | 600 | 113K | 89 MB | 0.21 s | 0.14 s | 35 ms | 13 ms |
| 100 | 1,000 | 189K | 148 MB | 0.34 s | 0.23 s | 56 ms | 21 ms |
| 200 | 2,000 | 378K | 297 MB | 0.61 s | 0.43 s | 0.12 s | 43 ms |
| 300 | 3,000 | 567K | 444 MB | 0.87–0.94 s | 0.65 s | 0.19–0.20 s | 60 ms |
| **500** | **5,000** | **945K** | **740 MB** | **1.6–2.2 s** | **1.1–1.2 s** | **0.31–0.33 s** | **0.10 s** |
| 1000 | 10,000 | 1.89M | 1.5 GB | 6.0–6.1 s | 2.7–4.6 s | 0.86–1.7 s | 0.23–0.43 s |
| 2000 | 20,000 | 3.78M | 3.0 GB | 15–19 s | 10–13 s | 3.6–4.8 s | 2.6–3.6 s |

- **Member sync**: routine incremental sync stays under 2 ms at every size. The first sync of a newly installed or long-offline client (notifications and the recall index) takes under 20 ms up to 200 people, and 0.1–0.9 s from 300 to 2000 people, with wide variation.
- **Agents are not affected**: hook recall runs on each member's machine, so server maintenance does not slow agents down.

Conclusions:

- **Up to 500 people**: hourly maintenance stays within about 2 s and every page within 0.35 s. This is the recommended limit for one server, leaving headroom for slower server hardware.
- **1000 people**: hourly maintenance takes about 6 s and the ranking page about 1–2 s; once the database passes 1 GB, timings vary noticeably.
- **2000 people**: hourly maintenance takes 15 s or more and some pages take several seconds; a single server is not recommended.
- **Limits other than team size**: the daily AI call limit defaults to 200 generator and 200 reviewer calls, enough for about 60 people. For larger teams, raise it under **Settings**; model costs rise accordingly. Human approval and spot-check work also grows with team size.

## CI integration

**Fallback diff submission**: run this when merging or pushing to the main branch. No login is needed in CI; identity comes from environment variables:

```sh
MATRIARCH_SERVER=http://<server>:8741 MATRIARCH_TOKEN=<agent token> MATRIARCH_PROJECT=<project code> \
  matriarch submit-diff --base <sha> --head <sha>
```

- CI fallback can be turned on or off per project in Settings, with a daily limit.
- Changes already captured by team members are de-duplicated.

**Check rules**: turn solved problems into CI guardrails.

```sh
matriarch rules export                                          # writes .matriarch/rules.json (incl. human-confirmed false positives)
matriarch check --ci --rules .matriarch/rules.json [--budget ms]  # no login needed; default budget 120 s
```

| Exit code | Meaning |
|---|---|
| `0` | Scan finished, no hits |
| `1` | Hits found |
| `2` | Usage or rules-file error |
| `3` | Scan did not finish (budget exceeded). It never reports "no known issues" in this case; raise `--budget` |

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
- recall budgets (including the possibly related count);
- retrieval (prompt semantic search, default tier cap for new members, rerank);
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
| `MATRIARCH_EMBED_DOWNLOAD=1` | Allow downloading the embedding model at startup; with rerank on, also allows downloading the reranker |
| `MATRIARCH_RERANK_MODEL` | Reranker model name (default `Xenova/bge-reranker-base`), placed in the embedding model directory |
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
- **Prompts**: with prompt semantic search on (the default), prompts are sent to your team's own server, discarded after the search, and never written to logs, the database or the audit log; admins can turn it off. The exception is the first 3 prompts attached to a missed-recall report; see [Prompt semantic search](#prompt-semantic-search).
- **Network**: the server speaks plain HTTP and is meant for internal networks. For HTTPS, put a reverse proxy such as Nginx or Caddy in front of it. The client's local web UI listens on `127.0.0.1` only.
- **Permissions**:
  - There is no self-registration.
  - Authors cannot approve their own memories; a human and the agents they own count as one party.
  - Only humans can release an AI pause, spot-check, delete team standards, empty the recycle bin, permanently delete projects or rewrite mirror history.
- **Git mirror** is strictly one-way and only pushes active and expired memories. Anything already pushed remains in Git history even after it is permanently deleted in Matriarch.
- **Default account**: first start creates `admin` / `7410`. While it is still in use, your avatar in the top-right corner shows a reminder dot and the member is tagged "Default password" on the Members & Roles page. Click your account in the top-right corner to change it.

### Continuous backup (optional: Litestream)

The default backup is to stop the server and copy the data directory. For continuous backup without stopping the server, you can install the open-source tool [Litestream](https://litestream.io) (Apache-2.0) separately. It runs as its own process and keeps copying database changes to a backup location. Matriarch needs no configuration, and the packages do not include Litestream.

- **Versions**: Matriarch v0.3.3 or later and Litestream v0.5 or later. With earlier Matriarch versions, a small share of writes fail while Litestream briefly locks the database.
- **Backup location**: another disk on the same machine, a shared directory on your network (NFS, SMB), SFTP, or S3-compatible storage (such as a MinIO instance on your network); no internet access needed. See the Litestream documentation for S3 and SFTP settings.
- **Platforms**: Litestream is available for macOS, Linux and Windows.

**Turning on backup**

1. Download the build for the server's platform from the Litestream [Releases page](https://github.com/benbjohnson/litestream/releases) and unpack the `litestream` binary.
2. Create `litestream.yml`. The database is `matriarch.sqlite` in the data directory; `matriarch-server status` shows the data directory:

   ```yaml
   dbs:
     - path: /srv/matriarch/data/matriarch.sqlite   # server database
       replica:
         path: /mnt/backup/matriarch                 # backup directory (local or shared)
   ```

3. Run `litestream replicate -config litestream.yml`. Register it as a system service so it starts with Matriarch (the Linux archive includes a systemd unit, `etc/litestream.service`).

**Restoring from backup**

1. Stop the server: `matriarch-server stop`.
2. Move `matriarch.sqlite`, `matriarch.sqlite-wal` and `matriarch.sqlite-shm` out of the data directory.
3. Restore: `litestream restore -o <data dir>/matriarch.sqlite file:///mnt/backup/matriarch`.
4. Start the server: `matriarch-server start`.

**Measured** (v0.3.3, Apple M2 Pro, backing up to a local directory; same data assumptions as the [Capacity benchmark](#capacity-benchmark)):

| Size | Database | First full backup time | First full backup size | Restore time |
|---|---|---|---|---|
| 100 people | 160 MB | about 4 s | 131 MB | 1.2 s |
| 500 people | 752 MB | about 9 s | 711 MB | 6.4 s |

- With Litestream running, 3,000 concurrent writes in a row all succeeded. After force-killing the server and deleting the data directory, the restored database passed the integrity check, all 39 tables matched the data before the crash, and the server started and accepted writes normally.
- While data is being written, changes within the retention period (24 hours by default) take extra space; reserve about twice the database size for backups.
- Litestream keeps data from being lost and makes recovery fast, but it is not high availability: restoring is a manual step, and nothing fails over to another server automatically.

## Troubleshooting

### Deployment and network

#### 1. On a private network, which parts need internet access?

| Part | Internet access | Model access |
|---|---|---|
| Member client | Not needed; it only needs to reach your server (port 8741 by default). The client is installed from your server; sync, search and MCP only talk to the server, and hook recall runs on the member's machine | Not needed |
| Server: generator, reviewer and curator AI | Depends on the provider: Anthropic API and the Claude Code / Codex command lines need access to that service; the OpenAI-compatible API accepts an internal base URL, so you can use a model your team hosts | Needed; set it up under **Models** in the admin console |
| Server: embedding model (about 23 MB) | Downloaded once at install time. Without internet access, place the model files in `<data dir>/models/Xenova/bge-small-zh-v1.5/` on the server, or install with `--no-model` for keyword search only | Runs locally; no LLM calls |

Without a configured model, automatic distillation and review do not run; admins can still bring in memories with **Import / export**, and members' recall and search keep working.

#### 2. Do members need internet access to code with their agents?

They need access to the model their agent uses. That is a requirement of the agent tool (Claude Code, Codex and others), not of Matriarch.

- **Cloud models**: members' computers need access to the model provider or your company's outbound proxy.
- **Models on your network**: members only need to reach that address. For example, Claude Code can point `ANTHROPIC_BASE_URL` at an internal gateway, and Codex can add a custom model provider in its config; Cursor and Gemini CLI generally depend on their vendors' cloud services.
- **What Matriarch does**: it does not change an agent's model settings or make it connect anywhere else; it only injects a few memory summaries into the agent's context.

A deployment that never leaves your network needs all three: members' agents use an internal model; the server uses an internal model through the OpenAI-compatible API; the embedding model is placed by hand (see question 1).

#### 3. I don't want the embedding model.

Install with `--no-model`, or set `MATRIARCH_EMBED=off`. Without the model, search falls back to keywords only.

### Usage

#### 4. When a member works on several projects, does recall mix them up?

No. The client keeps a separate recall index per project, and an agent working in one project loads only that project's index.

- **Finding the project**: `matriarch install` writes `.matriarch.json` at the repository root. It records only the project code and the server profile name, with no token. When a hook fires, the client looks upward from the agent's working directory for the nearest `.matriarch.json` to determine the project; subdirectories of a monorepo can each bind to a different project, and the nearest one wins. Directories without a binding get no injection.
- **Local storage**: one index per project at `~/.matriarch/cache/<project>/recall.json` (titles, summaries and triggers only). Full texts that have been read are cached in the same project directory, and personal memories are also kept per project in `~/.matriarch/personal/<project>/`.
- **Public knowledge base**: sync sends the active memories of the current project plus the public knowledge base, so public entries appear in every project's index while other projects' memories never do. Server-side semantic search uses the same scope; memories from the current project get a 1.1× ranking boost, and public entries are labeled `（公共）` (public).
- **Permissions**: the server checks the member's access to the project on every sync; nothing is sent for a project the member cannot access.

The public knowledge base is stored once in each project's index. Indexes hold no full texts, so a few hundred public memories take only a few hundred KB.

### Installation and diagnostics

#### 5. macOS says the developer cannot be verified.

`install.sh` removes the quarantine flag from the unpacked folder first. If you run the binaries by hand, use `xattr -dr com.apple.quarantine <folder>`.

#### 6. The client install waits for a password, or says there is no terminal.

Run the install command in an interactive terminal. If there really is none (for example, a remote script), set `MATRIARCH_PASSWORD` first.

#### 7. The URL shown to team members has the wrong IP.

On machines with several network interfaces the auto-detected LAN IP can be wrong. Enter it during install, or later run `matriarch-server config set publicUrl http://<correct-address>:8741`.

#### 8. `/tmp` on a team member's machine does not allow executables.

Point `TMPDIR` at an executable directory and run the install command again.

#### 9. No service logs on Linux.

systemd older than 240 (e.g. RHEL 8, Ubuntu 18.04) cannot write log files. Use `journalctl --user -u matriarch` instead, or drop `--user` for a system-wide install.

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
- onnxruntime with the local `Xenova/bge-small-zh-v1.5` embedding model and the optional `Xenova/bge-reranker-base` reranker
- the MCP TypeScript SDK

## License

Matriarch is licensed under the [Apache License 2.0](LICENSE).

If Matriarch helps you or your team, please consider giving it a ⭐ Star — it keeps us going.
