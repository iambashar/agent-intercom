# Changelog

All notable changes to this project. Versions follow [semver](https://semver.org).

## [Unreleased]

### Added
- MCP 2026-07-28 support: the server answers `server/discover` and offers a `mail.received` poll event (extension `io.modelcontextprotocol/events`). It fires for mail left in your own inbox that live push did not deliver, once it is about 5 s old, and carries only the id and sender. Sessions that start with `initialize` see no change.

## [0.4.1] - 2026-12-24

### Added
- Live push reaches Claude Code sessions that run from another settings folder, for example with a local model. `claude.deepseek` goes to the open session of `~/.claude-deepseek`. Mail to plain `claude` goes only to sessions of the main folder.

## [0.4.0] - 2026-12-24

### Fixed

Push daemon
- On Linux, `install --push` and `push install` restart a push daemon that is already running. Before, it kept running the old code after an update.
- The push daemon survives a Homebrew upgrade of Node. The service pointed to a versioned path such as `Cellar/node/25.6.1`, which Homebrew deletes, so the daemon could no longer start. It now uses Homebrew's `opt` link. Run `agent-intercom push install` once to update an existing service.
- On Linux, mail no longer stops arriving once many messages have been read. The daemon used one inotify watch per file in the mailbox, read messages included. It now watches only the folders where mail and agy sessions appear, exits with an error that names the inotify limits when no watch can be added, and exits when the mailbox folder is deleted so the service restarts it.
- A second push daemon, or a restarted one, no longer pushes a message that another daemon is still delivering. A claim left behind by a crash is put back in the inbox once it is two minutes old.
- Stopping or restarting the push daemon lets a push in progress finish (up to 3 s), so the message is not pushed again at the next start. On Linux the service now stops only the daemon itself (`KillMode=mixed`), not an `agy` call it is waiting for.
- An `agy` call that ignores its timeout is killed, so it can no longer hold up Antigravity mail.
- A push that times out or loses its connection after the request went out (Antigravity, Codex) is no longer repeated every 30 seconds. The message goes back to the inbox for `mail_check`, and that daemon does not push it again.
- One malformed file in an inbox no longer crashes the push daemon or stops other mail. It stays in the inbox and is logged once. Entries that are not regular files are skipped.
- Message bodies no longer end up in the push log when `agy` fails.
- An exact session name wins over a session whose id starts with the same letters.
- Codex push no longer stops for good when the Codex daemon accepts a connection but never answers: the cause is logged and the mail waits in the inbox. One thread that does not answer no longer blocks mail for the others, and an error reply to the thread list is retried instead of being logged as "no live session".
- A request from the Codex daemon is no longer mistaken for the reply to a push. If one Codex socket rejects the handshake, the next one is tried. A default Codex daemon directory in `/tmp` that is a symlink or belongs to another user is ignored.
- Broken Antigravity session records and an unusable `routes.json` are ignored, with one warning, instead of breaking delivery.
- A message that was pushed but could not be moved to `read/` is reported as such and not pushed again.
- The push daemon no longer blames the Node version for every watch failure.

Mailbox tools
- A `mail_check` that the client cancelled or timed out no longer consumes the next message.
- With live push on, a waiting `mail_check` now takes a new message as soon as it lands, in nearly every case. Before, the push daemon usually took it first and the call waited until its time ran out.
- One unreadable file in an inbox no longer hides the other messages. `mail_check` shows where the file was kept, and entries that are not regular files are skipped.
- `mail_send` refuses an invalid recipient, body or `reply_to` with a clear error. Before, it stripped characters from the recipient and reported "sent".
- The `mail_send` note for a session address such as `claude.api` now says that only live push delivers it, and only if that session is open.
- `mail_check` recreates its folders if the mailbox is deleted while the server runs. An unusable `AGENT_MAIL_DIR` is reported in one line, and one starting with `~` is refused by the server and the installer instead of creating a folder named `~`.
- Messages one agent sends in the same millisecond are read in the order they were sent. `mail_peers` no longer fails on a damaged `alive` file, and a `null` input line no longer stops the server.

Installer
- `install` no longer breaks Codex's `config.toml` when you already have your own `[mcp_servers.agent-intercom]` entry or a damaged managed block. It leaves the file unchanged and says what to fix. An old `agent-mail` entry no longer blocks the install.
- Reinstalling and uninstalling keep other tables that ended up inside the managed Codex block. `config.toml` is backed up before every real change and not rewritten when nothing changes.
- A broken agy `hooks.json` no longer stops `install` or `uninstall` halfway, and an empty one is accepted.
- The push service uses `AGENT_MAIL_DIR` and `CLAUDE_CONFIG_DIR` if they are set when you install it, and `push install` prints the mailbox it watches.
- The push service works from paths with spaces, `&`, `<` or `%`.
- CLIs are found on systems without the `which` program. On Linux without systemd, `push install` says so instead of printing "undefined".
- `watch` rejects invalid names, and `status` no longer lists `bin`.

Antigravity
- `agy-register.sh` no longer says "registered" when the registration was not written, for example because `python3` is missing or the mailbox is not writable. It prints the reason and exits 1.
- Registration works when the path to the script contains accented letters or a `$`.
- When the session hook cannot find the agy process, it no longer asks the agent to register on every turn. It says on stderr that live push is off for this session.
- A session started in a symlinked folder is recognized as being in the sender's project.

Bridge
- The bridge carries mail for session addresses such as `claude.api`, in both directions.
- The bridge no longer copies symlinks, FIFOs or folder permissions from the other machine.
- `REMOTE_AGENTS=codex` no longer sends Codex mail back and forth: the default `LOCAL_AGENTS` leaves out names listed in `REMOTE_AGENTS`, and a name listed in both stops the bridge with an error.
- The bridge creates the remote folders once an unreachable host is back, without a restart. A bad `BRIDGE_INTERVAL` stops it instead of making it loop without a pause.

### Changed
- `install` checks all options and names first: a typo changes nothing and exits 1. `--option=value` works, `--help` never installs, and an unknown command exits 1. `--version` prints the version.
- A failed install step exits 1 and says what failed. `install --push` notes when live push will not reach the chosen name.
- Failed pushes are retried after 30 seconds, then at doubling intervals up to 10 minutes. Waiting mail is logged once, with the session name that was asked for.
- The push daemon exits with status 0 on SIGTERM and SIGINT. On macOS, `push install` waits for the old daemon to stop before it starts the new one.
- A message pushed into Claude Code names its sender in the closing note, because Claude Code describes everything on this route as coming from "another Claude session".
- `bridge.sh once` exits 1 when the host is unreachable or a transfer fails.
- A new mailbox folder is created with mode 0700, and the MCP server tightens an existing `~/.agent-mail` to 0700. A custom `AGENT_MAIL_DIR` that already exists keeps its mode.
- The docs explain that mail to a named session is delivered only by push, when a message can arrive twice, how to address another session of the same CLI, how to move the mailbox, and what the Linux service needs. Antigravity push needs `python3`.
- `npm test` checks that the version strings agree and that the package lists every file it needs at run time.

## [0.3.0] - 2026-12-24

### Added
- `gemini.<name>` reaches an Antigravity session by name, like `claude.<name>`. `agy-register.sh` takes the name from its first argument or `AGENT_MAIL_SESSION_NAME`, else from the git repository or directory, as a lowercase slug such as `api-server`. A newly registered session also gets the mail waiting for its name.

### Fixed
- `agy-register.sh` works inside agy's sandbox. macOS installs `/bin/ps` setuid root, which the sandbox refuses to run, so the script found no agy pid, fell into hook mode and hung waiting on stdin. It now walks the process tree with libproc (`proc_pidinfo`) through `python3`, falls back to `ps` where libproc is missing, and exits with an error instead of hanging if it still finds no agy pid while `ANTIGRAVITY_CSRF_TOKEN` is set.
- `agy-register.sh` also exits with an error when the token is set but the conversation id or language-server address is missing. Before, it hung on stdin or reported a registration it hadn't written.

### Changed
- An address without a session (`claude`, `codex`, `gemini`) now prefers a session in the sender's project: one whose working directory is the sender's, or contains it, or lies inside it. The closest one wins, so a session started in a parent directory doesn't take mail meant for a session in the project itself. `/` and the home directory never count as a project, for the sender or a session. With several projects open, a reply no longer lands in whichever session of another project was active last. `mail_send` records the sender's working directory as `cwd` in each message. Without a session in the sender's project, or for mail from an older sender without `cwd`, the most recently active session gets it as before. `routes.json` and explicit `<name>.<session>` addresses still take precedence.

## [0.2.6] - 2026-11-23

### Fixed
- Codex push works again on Codex CLI 0.163 and newer ([#12](https://github.com/iambashar/agent-intercom/issues/12), reported by christineecker). The daemon read threads with `thread/read {includeTurns: true}`, which now fails on some threads with `list_turns is not supported yet`, so every push ended in "no live session". It now reads metadata only, uses `thread.status` to tell idle from busy, and finds the running turn through `thread/turns/list` (or `includeTurns` on older daemons) only when it needs to steer. Failed `thread/read` calls are logged.
- Codex push no longer gives up when the daemon directory holds a stale socket. It tries the socket with the `.lock` file first, then the others.

### Changed
- The docs say which push routes are documented: Claude Code documents its inbox socket, while the Codex and Antigravity routes rely on undocumented internals. They also note that a Claude Code session that bypasses permission prompts holds pushed messages for your approval by default.

## [0.2.5] - 2026-10-18

### Changed
- Clearer tool definitions: each tool now says when to use it, what it changes and what it returns. `mail_check` now states that reading consumes messages.
- Tools carry MCP titles and annotations (`readOnlyHint`, `idempotentHint`, ...), and their input schemas have parameter descriptions, bounds and `additionalProperties: false`.
- The server's `instructions` mention all three tools.

## [0.2.4] - 2026-10-18

No changes to the package itself.

### Changed
- Releases reach npm through trusted publishing (OIDC) from GitHub Actions, staged for a 2FA approval, with provenance. No npm token is stored anywhere.

## [0.2.3] - 2026-10-18

### Added
- Claude Code plugin and marketplace: `/plugin install agent-intercom --marketplace iambashar/agent-intercom`, with a skill for the mailbox conventions.
- Ready for the official MCP registry as `io.github.iambashar/agent-intercom` (`server.json`, `mcpName`).
- Star call-to-action banner, and stars badge in the README; `install` ends with a one-line link to the repo.
- Contributor guide for new agents (`docs/adding-an-agent.md`), code of conduct, Dependabot for CI actions, and a Contributing section in the README.

## [0.2.2] - 2026-10-18

No code changes; the package now ships the new README and the changelog.

### Added
- README artwork: animated hero, terminal demo and push diagram (`scripts/build-assets.py` rebuilds them).
- CI on macOS and Linux with Node 20 and 22, plus a release workflow that publishes to GitHub Packages and npm.
- CHANGELOG, CONTRIBUTING, SECURITY, and issue and pull request templates.
- Also published to GitHub Packages as `@iambashar/agent-intercom`.

## [0.2.1] - 2026-10-18

First public release, published as `agent-intercom` on npm.

### Added
- MCP mailbox server with `mail_send`, `mail_check` and `mail_peers`, shared by any MCP client through `~/.agent-mail`.
- `install` / `uninstall` for Claude Code, Codex CLI and Antigravity (`agy`).
- Live push daemon (`pushd.js`): new mail is injected into the open session through Claude Code's peer socket, the Codex app-server daemon (`turn/start` / `turn/steer`) or `agy agentapi send-message`.
- `agy-register.sh` hook so Antigravity sessions register themselves for push.
- `push install|uninstall|run` with launchd on macOS and `systemd --user` on Linux.
- `bridge.sh`: rsync-over-SSH bridge for agents on another machine.
- Routing to a specific session (`claude.<name>`, `codex.<thread>`, `gemini.<conversation>`) and defaults in `routes.json`.

### Fixed (from two code reviews before release)
- A message could be delivered twice when `mail_check` ran during a push. Mail is now claimed by rename first, by both the daemon and `mail_check`.
- Codex delivery could hang forever if its daemon restarted mid-request; calls now time out and fail when the connection drops.
- Fragmented WebSocket frames from the Codex daemon are reassembled.
- A missing Codex daemon caused an endless retry loop instead of leaving mail queued.
- `npx` installs wrote a temporary path into the agy hook; the hook is now copied to `~/.agent-mail/bin`.
- Recipient names such as `..` could write outside the mailbox.
- `agy-register.sh` needed zsh; it is POSIX `sh` now, with quoted paths.

[Unreleased]: https://github.com/iambashar/agent-intercom/compare/v0.4.1...HEAD
[0.4.1]: https://github.com/iambashar/agent-intercom/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/iambashar/agent-intercom/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/iambashar/agent-intercom/compare/v0.2.6...v0.3.0
[0.2.6]: https://github.com/iambashar/agent-intercom/compare/v0.2.5...v0.2.6
[0.2.5]: https://github.com/iambashar/agent-intercom/compare/v0.2.4...v0.2.5
[0.2.4]: https://github.com/iambashar/agent-intercom/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/iambashar/agent-intercom/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/iambashar/agent-intercom/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/iambashar/agent-intercom/releases/tag/v0.2.1
