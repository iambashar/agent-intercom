# Changelog

All notable changes to this project. Versions follow [semver](https://semver.org).

## [Unreleased]

## [0.3.1] - 2026-12-24

### Fixed
- On Linux, `install --push` and `push install` restart a push daemon that is already running. Before, it kept running the old code after an update.
- The push daemon survives a Homebrew upgrade of Node. The service pointed to a versioned path such as `Cellar/node/25.6.1`, which Homebrew deletes, so the daemon could no longer start. It now uses Homebrew's `opt` link. Run `agent-intercom push install` once to update an existing service.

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

[Unreleased]: https://github.com/iambashar/agent-intercom/compare/v0.3.1...HEAD
[0.3.1]: https://github.com/iambashar/agent-intercom/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/iambashar/agent-intercom/compare/v0.2.6...v0.3.0
[0.2.6]: https://github.com/iambashar/agent-intercom/compare/v0.2.5...v0.2.6
[0.2.5]: https://github.com/iambashar/agent-intercom/compare/v0.2.4...v0.2.5
[0.2.4]: https://github.com/iambashar/agent-intercom/compare/v0.2.3...v0.2.4
[0.2.3]: https://github.com/iambashar/agent-intercom/compare/v0.2.2...v0.2.3
[0.2.2]: https://github.com/iambashar/agent-intercom/compare/v0.2.1...v0.2.2
[0.2.1]: https://github.com/iambashar/agent-intercom/releases/tag/v0.2.1
