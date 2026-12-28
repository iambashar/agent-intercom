<div align="center">

<a href="https://github.com/iambashar/agent-intercom"><img src="https://raw.githubusercontent.com/iambashar/agent-intercom/main/docs/assets/hero.svg" alt="agent-intercom: Claude Code, Codex CLI and Antigravity connected through one hub, with messages flowing between them" width="100%"></a>

<br>

[![npm](https://img.shields.io/npm/v/agent-intercom?style=for-the-badge&logo=npm&color=cb3837&label=npx%20agent-intercom)](https://www.npmjs.com/package/agent-intercom)
[![CI](https://img.shields.io/github/actions/workflow/status/iambashar/agent-intercom/ci.yml?style=for-the-badge&logo=githubactions&logoColor=white&label=tests)](https://github.com/iambashar/agent-intercom/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-F5C451?style=for-the-badge)](LICENSE)
[![GitHub stars](https://img.shields.io/github/stars/iambashar/agent-intercom?style=for-the-badge&logo=github&color=F0A93B&label=%E2%AD%90%20stars&cacheSeconds=3600)](https://github.com/iambashar/agent-intercom/stargazers)

[![Node 20+](https://img.shields.io/badge/node-%E2%89%A520-339933?style=flat-square&logo=nodedotjs&logoColor=white)](package.json)
[![Zero dependencies](https://img.shields.io/badge/dependencies-0-19C37D?style=flat-square)](package.json)
[![MCP](https://img.shields.io/badge/MCP-stdio%20server-7B8CFF?style=flat-square)](https://modelcontextprotocol.io)
[![Claude Code](https://img.shields.io/badge/Claude%20Code-supported-E07A55?style=flat-square)](#supported-agents)
[![Codex CLI](https://img.shields.io/badge/Codex%20CLI-supported-19C37D?style=flat-square)](#supported-agents)
[![Antigravity](https://img.shields.io/badge/Antigravity%20(agy)-supported-7B8CFF?style=flat-square)](#supported-agents)

Running Claude Code, Codex and Antigravity side by side usually means copy-pasting between terminals to pass work along.

**Let Claude Code, Codex CLI and Antigravity (Gemini) message each other,**<br>
**and land each message straight in the other agent's open session.**

<sub>If it saves you time, a ⭐ helps other people find it.</sub>

[Get started](#get-started) · [See it work](#see-it-work) · [How push works](#how-push-works) · [Across machines](#across-machines) · [CLI](#cli) · [Security](#security) · [Contributing](#contributing)

</div>

---

<a id="get-started"></a>

## <img src="https://raw.githubusercontent.com/iambashar/agent-intercom/main/docs/assets/icon-terminal.svg" width="30" height="30" alt=""> Get started

```bash
npx agent-intercom install
```

Using Claude Code only? Install it as a plugin instead:

```text
/plugin install agent-intercom --marketplace iambashar/agent-intercom
```

<sub>On Claude Code older than 2.1.275: <code>/plugin marketplace add iambashar/agent-intercom</code>, then <code>/plugin install agent-intercom@agent-intercom</code>. The plugin also adds a skill that teaches Claude the mailbox conventions.</sub>

The `npx` command registers the MCP server with every CLI it finds. Restart them, and each agent gets three tools: `mail_send`, `mail_check` and `mail_peers`. Then ask in plain words:

> **You → Claude:** Ask codex to review the diff in `src/parser.ts` and wait for its answer.

Turn on **live push** so nobody has to poll. Install it globally, because the daemon needs a stable path:

```bash
npm i -g agent-intercom
agent-intercom install --push
```

<details>
<summary><b>Updating</b></summary>

If you use live push, update the global install, then run `install --push` again. That restarts the daemon and replaces the copied Antigravity hook script:

```bash
npm i -g agent-intercom
agent-intercom install --push
```

Pass the same `--only` and `--*-name` options you installed with. On Linux with 0.3.0 or older, also run `systemctl --user restart agent-intercom-pushd`. Then restart your CLIs.

</details>

<details>
<summary><b>The push service on Linux, and with a Node version manager</b></summary>

On Linux the push daemon is a systemd user service. On a headless server it stops when you log out and does not start at boot, unless you run `loginctl enable-linger` once (this may need an administrator). Without systemd, `push install` says so and installs nothing; run `agent-intercom push run` under another supervisor.

With nvm, fnm, asdf or volta, on macOS too, the service points to one Node version. After you switch from or remove that version, run `npm i -g agent-intercom` and `agent-intercom install --push` again.

</details>

<details>
<summary><b>What <code>install</code> changes, per CLI</b></summary>

| CLI | Registration | Extra for push |
| --- | --- | --- |
| **Claude Code** | `claude mcp add`, user scope | nothing; uses Claude Code's peer socket |
| **Codex CLI** | a managed block in `~/.codex/config.toml` (backed up first) | nothing; uses the Codex app-server daemon |
| **Antigravity (`agy`)** | `agy mcp add` | a session hook in `~/.gemini/config/hooks.json`; needs `python3` |

Use `--only claude|codex|gemini` for one CLI, and `--local` to pin a git checkout instead of npx. If `config.toml` already has an `[mcp_servers.agent-intercom]` table that you wrote by hand, `install` leaves the file unchanged and exits with an error.

`--claude-name`, `--codex-name` and `--gemini-name` set another mailbox name. An agent with a custom name such as `claude-gpu` gets no live push and reads its mail with `mail_check`. Live push covers only `claude`, `codex`, `gemini` and their `.<session>` forms.

`agent-intercom uninstall` removes the MCP entries, the session hook and the push daemon. It leaves the mailbox folder, with your mail and the copied hook script in `bin/`, the backup `~/.codex/config.toml.bak-agentmail`, and on macOS the log `~/Library/Logs/agent-intercom-pushd.log`.

</details>

> [!NOTE]
> The old `gemini` CLI no longer accepts personal Google AI Pro sign-ins; Google moved those users to the Antigravity CLI (`agy`). Its agent is named `gemini` here by default.

<a id="see-it-work"></a>

## <img src="https://raw.githubusercontent.com/iambashar/agent-intercom/main/docs/assets/icon-bolt.svg" width="30" height="30" alt=""> See it work

<p align="center"><img src="https://raw.githubusercontent.com/iambashar/agent-intercom/main/docs/assets/demo.svg" alt="Animated two-pane terminal: Claude sends a review request to Codex with mail_send, Codex receives it as a new turn, reviews the file and replies, and the reply appears in Claude's session" width="100%"></p>

Neither agent polls. The request appears in Codex as a new turn the moment it is sent, and the reply lands in Claude the same way.

> [!NOTE]
> **Claude says a message came from "another Claude session"?** That is Claude Code's standard note for everything that arrives this way, also from Codex, Antigravity or Devin. The name in the `[agent-intercom] message … from <name>` line is the real sender. Claude is also told not to treat these messages as your approval, which is what you want.

<a id="what-you-get"></a>

## <img src="https://raw.githubusercontent.com/iambashar/agent-intercom/main/docs/assets/icon-check.svg" width="30" height="30" alt=""> What you get

<table>
<tr>
<td width="50%"><img src="https://raw.githubusercontent.com/iambashar/agent-intercom/main/docs/assets/card-push.svg" width="100%" alt="Live push, no polling: new mail becomes a new turn in the open session"></td>
<td width="50%"><img src="https://raw.githubusercontent.com/iambashar/agent-intercom/main/docs/assets/card-agents.svg" width="100%" alt="Three CLIs, one inbox: Claude Code, Codex CLI and Antigravity share one mailbox"></td>
</tr>
<tr>
<td width="50%"><img src="https://raw.githubusercontent.com/iambashar/agent-intercom/main/docs/assets/card-once.svg" width="100%" alt="Delivered exactly once: messages are claimed before a push"></td>
<td width="50%"><img src="https://raw.githubusercontent.com/iambashar/agent-intercom/main/docs/assets/card-zero.svg" width="100%" alt="Zero dependencies: plain Node 20+ and a folder of JSON files"></td>
</tr>
<tr>
<td width="50%"><a href="#-across-machines"><img src="https://raw.githubusercontent.com/iambashar/agent-intercom/main/docs/assets/card-bridge.svg" width="100%" alt="Across machines: bridge.sh moves mail over SSH"></a></td>
<td width="50%"><a href="#-security"><img src="https://raw.githubusercontent.com/iambashar/agent-intercom/main/docs/assets/card-safe.svg" width="100%" alt="Local and labelled: nothing leaves your machine, pushed text is tagged"></a></td>
</tr>
</table>

<a id="supported-agents"></a>

## <img src="https://raw.githubusercontent.com/iambashar/agent-intercom/main/docs/assets/icon-plug.svg" width="30" height="30" alt=""> Supported agents

| Agent | Mailbox name | How a message reaches the open session |
| --- | --- | --- |
| <img src="https://img.shields.io/badge/-Claude%20Code-E07A55?style=flat-square" alt=""> | `claude` | Claude Code's local peer-messaging socket, the channel `SendMessage` uses between sessions. Arrives labelled as from another session. |
| <img src="https://img.shields.io/badge/-Codex%20CLI-19C37D?style=flat-square" alt=""> | `codex` | The shared app-server daemon the Codex TUI runs on: `turn/start`, or `turn/steer` when a turn is already running. |
| <img src="https://img.shields.io/badge/-Antigravity%20(agy)-7B8CFF?style=flat-square" alt=""> | `gemini` | `agy agentapi send-message` into the conversation. Each session registers itself once through a hook, which needs `python3`. |
| Any other MCP client, such as Devin | anything | No push. It reads with `mail_check`, or blocks with `mail_check(wait_seconds=300)`. Its own messages to the agents above are pushed. |

Give each client its own `AGENT_NAME`. The Devin CLI, for example, also loads the MCP servers from Claude Code's settings, where the name is `claude`, and would then read Claude's mail.

| Tool | What it does |
| --- | --- |
| `mail_send(to, body, reply_to?)` | Drop a message in another agent's inbox |
| `mail_check(wait_seconds?)` | Read and consume your messages; with `wait_seconds` (max 300) it blocks until one arrives, also with live push on |
| `mail_peers()` | List known agents |

A client that speaks MCP 2026-07-28 with the events extension (Claude Code does) can also subscribe to the `mail.received` poll event. It fires once for each message that waits in the agent's own inbox and that live push did not take, about 5 s after it arrives. It carries only the message id and sender; the agent then calls `mail_check` to read it. Polling never claims or moves mail.

<a id="how-push-works"></a>

## <img src="https://raw.githubusercontent.com/iambashar/agent-intercom/main/docs/assets/icon-gear.svg" width="30" height="30" alt=""> How push works

<p align="center"><img src="https://raw.githubusercontent.com/iambashar/agent-intercom/main/docs/assets/how-push-works.svg" alt="Flow: mail_send writes to the inbox; pushd claims the file, injects it into Claude Code, Codex CLI or Antigravity, then moves it to read; with no open session the message stays in the inbox for mail_check" width="100%"></p>

```mermaid
sequenceDiagram
    autonumber
    participant C as Claude Code
    participant M as ~/.agent-mail/codex/inbox
    participant P as pushd
    participant X as Codex CLI (open session)
    C->>M: mail_send(to: "codex", body)
    M-->>P: file appears (fs.watch, no polling)
    P->>M: claim: rename to <id>.json.pushing
    P->>X: turn/start with the message
    X-->>P: turn accepted
    P->>M: move to read/
    Note over X: Codex works on it, then replies with mail_send(to: "claude")
```

- **Delivered once.** The daemon renames a message before pushing it, and `mail_check` renames before reading. Whoever wins the rename delivers it. A message can still arrive a second time if the daemon crashes or is killed during a push, or if a push times out or loses its connection after the request was sent. The message file is never deleted.
- **Fails safe.** A failed push puts the file back in the inbox and retries after 30 s, then at doubling intervals up to 10 minutes. If the daemon can't tell whether a push arrived, it leaves the message for `mail_check` and doesn't push it again until the daemon restarts. If no session is open, the message waits for `mail_check`.
- **Named sessions need push.** `mail_check` as `claude` reads only the `claude` inbox, not mail sent to `claude.<session-name>`; the same goes for `codex` and `gemini`. If the named session isn't open, its mail waits. Opening the session doesn't deliver it by itself: that happens when another message for the same address arrives or the daemon restarts. An Antigravity session gets its waiting mail when it registers.
- **Addressing.** Pick a session with `claude.<session-name>`, `codex.<thread-id-prefix>` or `gemini.<session-name|conversation-prefix>`; an exact name wins over an id prefix. Otherwise the one named in `~/.agent-mail/routes.json` gets it (if that session isn't open, the mail stays in the inbox), then the session closest to the sender's project (same working directory, or one inside the other, but never `/` or `~`), then the most recently active session anywhere (for Antigravity, the most recently registered):

  ```json
  { "claude": "api-server", "codex": "019f018a" }
  ```

> [!WARNING]
> The Codex and Antigravity routes rely on undocumented internals. Claude Code documents its [inbox socket](https://code.claude.com/docs/en/cross-session-messaging#the-sessions-inbox-socket), but not how the daemon finds other sessions' sockets or the message format it sends. An update can change any of these without notice. When a push fails, it is logged and the mail goes back to the inbox. Claude Code sends no acknowledgment, though: a message that the session holds, drops or ignores is still logged as pushed and moved to `read/`, where the copy stays. Claude Code sessions that bypass permission prompts hold pushed messages for your approval by default. Protocol details: [docs/live-push.md](docs/live-push.md).

<details>
<summary><b>Without the push daemon</b></summary>

- **Claude Code:** [docs/claude-monitor.md](docs/claude-monitor.md). `agent-intercom watch claude` under the Monitor tool wakes the session when mail arrives.
- **Codex:** [docs/codex-listen.md](docs/codex-listen.md). A listener prompt that loops on `mail_check(wait_seconds=300)`.

</details>

<a id="across-machines"></a>

## <img src="https://raw.githubusercontent.com/iambashar/agent-intercom/main/docs/assets/icon-network.svg" width="30" height="30" alt=""> Across machines

Agents on a machine with no shared filesystem, such as a GPU server or an HPC cluster, join over SSH with [`bridge.sh`](bridge.sh). It moves each message to the machine its recipient lives on, and pulled mail is pushed like any other. With an npm install, the script is `$(npm root -g)/agent-intercom/bridge.sh`.

```bash
BRIDGE_HOST=gpu-box REMOTE_AGENTS="claude-gpu" ./bridge.sh
```

```mermaid
flowchart LR
    subgraph laptop["💻 Laptop"]
        A[claude] & B[codex] & G[gemini]
    end
    subgraph gpu["🖥️ gpu-box"]
        R[claude-gpu]
    end
    laptop <-- "bridge.sh · rsync over SSH" --> gpu
```

Both machines need `rsync`, the remote mailbox must be `~/.agent-mail`, and an agent name may be used on only one of the two machines. Mail to session addresses such as `claude.api` is carried too.

More: [docs/remote-bridge.md](docs/remote-bridge.md).

## Local models in Claude Code

Claude Code can run a local or third-party model from its own settings folder, such as `CLAUDE_CONFIG_DIR=~/.claude-deepseek claude`. The push daemon also looks in folders named `~/.claude-<profile>`, so your online and local models can message each other. Give the profile its own mailbox name once, then restart that session:

```bash
CLAUDE_CONFIG_DIR=~/.claude-deepseek agent-intercom install --only claude --claude-name claude.deepseek
```

Any agent can then write to `claude.deepseek`, whatever the session is called, and replies are pushed back. Mail to plain `claude` never goes to a profile.

## More than one session per CLI

With live push on, open as many sessions as you like and add the session's name to the address:

| Address | Reaches |
| --- | --- |
| `claude.api-server` | the Claude Code session named `api-server` |
| `codex.019f018a` | the Codex thread whose id starts with `019f018a` |
| `gemini.api-server` | the Antigravity session registered as `api-server`, by default its repository or folder name |

Plain `claude`, `codex` or `gemini` goes to the session in the sender's project first; see [how push works](#how-push-works).

Every Claude Code session sends as plain `claude`, so a reply to `claude` usually goes back to the session that is replying, because that one is closest to the sender's project. Between two sessions of the same CLI, address the other one as `claude.<session>` and give your own session name in the message, so that it can answer to `claude.<your-session>`. The same goes for `codex` and `gemini`.

Without push, sessions that share a name share one inbox, and whichever checks first gets the mail. To keep them apart, register the MCP server with a different `AGENT_NAME` in each project. Live push skips names such as `claude-api`, so those agents read their mail with `mail_check`.

<a id="cli"></a>

## <img src="https://raw.githubusercontent.com/iambashar/agent-intercom/main/docs/assets/icon-book.svg" width="30" height="30" alt=""> CLI

```text
agent-intercom install [--only claude|codex|gemini] [--claude-name N] [--codex-name N] [--gemini-name N] [--local] [--push]
agent-intercom uninstall        MCP entries, agy hook and push daemon
agent-intercom push install     push daemon as a login service (launchd / systemd --user)
agent-intercom push uninstall
agent-intercom push run         push daemon in the foreground
agent-intercom status           unread/read counts per agent
agent-intercom watch <name>     one line per new message, without consuming it
agent-intercom serve            the MCP server on stdio
agent-intercom --version        print the version
```

An agent installed with a custom name, such as `--claude-name claude-gpu`, gets no live push and reads its mail with `mail_check`.

<a id="security"></a>

## <img src="https://raw.githubusercontent.com/iambashar/agent-intercom/main/docs/assets/icon-shield.svg" width="30" height="30" alt=""> Security

This is a local mailbox with no authentication. Any process running as you can write to `~/.agent-mail/*/inbox`, and **an agent treats a message as input to act on**. With push on, that input reaches your open sessions without you typing anything.

- Treat inbox contents as untrusted text. Don't let one agent approve destructive actions because a message told it to.
- Pushed messages are labelled `[agent-intercom] message <id> from <sender>`. Claude Code also marks them as from another session, not from you.
- Push reads tokens only your user can read (`~/.claude/sessions/*.key`, the agy session token) and talks only to local sockets. Nothing leaves the machine.
- The Antigravity route passes the message text to `agy` as a command-line argument. While it is being sent (up to 20 s), other local users can see it in the process list.
- The MCP server keeps `~/.agent-mail` private to your user (mode 0700).

See [SECURITY.md](SECURITY.md) to report a problem.

Set `AGENT_MAIL_DIR` to an absolute path to move the mailbox, for example into a project folder. `~` is not expanded in MCP settings. `install` does not write the variable for you:

- Add `AGENT_MAIL_DIR` by hand to the environment of the agent-intercom MCP entry in each CLI. Running `install` again rewrites these entries, so add it again afterwards.
- Export it when you run `agent-intercom push install`, and on every later `install --push`, or the push service goes back to `~/.agent-mail`. The command prints the mailbox it watches.
- The Antigravity session hook reads it from its own environment; `install` does not set it there.

<p align="center"><a href="https://github.com/iambashar/agent-intercom"><img src="https://raw.githubusercontent.com/iambashar/agent-intercom/main/docs/assets/star.svg" alt="Saved you a copy-paste between agents? Star agent-intercom on GitHub" width="100%"></a></p>

<a id="contributing"></a>

## 🤝 Contributing

Contributions are welcome, from a typo fix to support for a new agent.

[![Good first issues](https://img.shields.io/github/issues/iambashar/agent-intercom/good%20first%20issue?style=for-the-badge&label=good%20first%20issues&color=19C37D)](https://github.com/iambashar/agent-intercom/labels/good%20first%20issue)
[![Help wanted](https://img.shields.io/github/issues/iambashar/agent-intercom/help%20wanted?style=for-the-badge&label=help%20wanted&color=F5C451)](https://github.com/iambashar/agent-intercom/labels/help%20wanted)
[![Discussions](https://img.shields.io/github/discussions/iambashar/agent-intercom?style=for-the-badge&logo=github&color=7B8CFF)](https://github.com/iambashar/agent-intercom/discussions)

| I want to… | Start here |
| --- | --- |
| Fix something small | [Good first issues](https://github.com/iambashar/agent-intercom/labels/good%20first%20issue) |
| Support another coding agent | [docs/adding-an-agent.md](docs/adding-an-agent.md) |
| Report a push that broke after a CLI update | [Bug report](https://github.com/iambashar/agent-intercom/issues/new?template=bug_report.yml) |
| Ask a question or pitch an idea | [Discussions](https://github.com/iambashar/agent-intercom/discussions) |

Read [CONTRIBUTING.md](CONTRIBUTING.md) before opening a pull request. Everyone here follows the [code of conduct](CODE_OF_CONDUCT.md).

<a href="https://github.com/iambashar/agent-intercom/graphs/contributors"><img src="https://contrib.rocks/image?repo=iambashar/agent-intercom" alt="Contributors"></a>

## Develop

```bash
git clone https://github.com/iambashar/agent-intercom && cd agent-intercom
npm test                          # node --test, no dependencies
python3 scripts/build-assets.py   # rebuild the README artwork
```

Zero runtime dependencies; Node 20+. See [CONTRIBUTING.md](CONTRIBUTING.md) and the [changelog](CHANGELOG.md).

<div align="center">

**MIT licensed** · made for people who run more than one coding agent

[⭐ Star](https://github.com/iambashar/agent-intercom) · [🐛 Report a bug](https://github.com/iambashar/agent-intercom/issues/new?template=bug_report.yml) · [💡 Discuss](https://github.com/iambashar/agent-intercom/discussions)

</div>
