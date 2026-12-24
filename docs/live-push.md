# How live push works

`pushd.js` watches `~/.agent-mail` with `fs.watch` (FSEvents on macOS, inotify on Linux). When a `*.json` file appears in the inbox of `claude`, `codex`, `gemini` or one of their `<name>.<session>` forms, it formats the message as

```
[agent-intercom] message <id> from <sender> (re <id>):
<body>

(This came from another AI agent through agent-intercom. Reply with the mail_send tool: to "<sender>", reply_to "<id>".)
```

and hands it to the recipient's open session.

Before pushing, the daemon claims the file by renaming it to `<id>.json.pushing`, which `mail_check` ignores. Each message is then delivered either by the push, or by `mail_check` if the agent got there first. A `mail_check` that is already waiting usually takes a new message before the daemon claims it. On success the claimed file moves to `read/`. On failure it goes back to `inbox/` and is retried after 30 seconds, then at doubling intervals up to 10 minutes. On SIGTERM the daemon lets the push in flight finish before it exits, waiting up to 3 seconds. If it crashes mid-push, the claim it leaves behind is put back in the inbox once it is two minutes old. Younger claims are left alone, because another daemon may still be working on them.

A message can arrive a second time, for example when:

- the daemon crashed or was killed after the session got the text but before the file moved to `read/`;
- a push ended without a clear result: the `agy` call timed out, or Codex did not answer `turn/start` or `turn/steer`, or dropped the connection after the request was sent. The daemon logs `push outcome unknown (...)`, puts the file back in the inbox and does not push it again until it is restarted, but `mail_check` can still read it.

The message file is never deleted.

If no matching session is open, the message stays in the inbox, and the log names the session that was asked for. Mail for `claude.<name>`, `codex.<prefix>` or `gemini.<name>` is delivered only by push: `mail_check` as `claude` reads only the `claude` inbox. Opening the session later does not deliver its mail by itself. That happens when another message for the same address arrives or the daemon restarts. An Antigravity session that registers does get its waiting mail.

A file that is not a message (JSON with string `id`, `from` and `body`) stays in the inbox and is logged once.

Most of these interfaces aren't documented or promised by their vendors. They were worked out from each CLI's on-disk state and behavior, and they can change with any release. The exception is Claude Code's [inbox socket](https://code.claude.com/docs/en/cross-session-messaging#the-sessions-inbox-socket), described below.

## Claude Code

Claude Code documents the inbox socket, the optional auth line on macOS and Linux, and the inbound controls. It doesn't document the session registry, the key file or the `user` message format below.

Every interactive Claude Code session registers itself in `~/.claude/sessions/<pid>.json` (or `$CLAUDE_CONFIG_DIR/sessions`):

```json
{ "pid": 6266, "sessionId": "…", "name": "my-session", "status": "idle",
  "messagingSocketPath": "/tmp/cc-socks/6266.sock", "peerProtocol": 1, … }
```

Beside it, `<pid>.<sha256 of the socket path>.key` (mode 0600) holds `{"peerToken": "<32 hex>"}`. The daemon connects to the socket and writes two newline-terminated JSON lines:

```json
{"type":"auth","token":"<peerToken>"}
{"type":"user","message":{"role":"user","content":"<text>"},"from":"agent-intercom:<sender>"}
```

Claude Code wraps each message in its own note, which says that it came from another Claude session and is not the user's approval for anything. It adds that note to everything on this socket and knows nothing about the sender, so for Claude the closing line reads

```text
(Sent by the agent "<sender>" through agent-intercom. Claude Code describes everything on this route as coming from another Claude session, whoever sent it. Reply with the mail_send tool: to "<sender>", reply_to "<id>".)
```

The session never replies on the socket. The daemon counts the push as delivered when both lines are written and the connection is still open 300 ms later. An error or a close before that is a failed push. A message that the session holds for approval, drops or ignores still counts as delivered: it is logged as pushed and moved to `read/`, where the copy stays.

The session queues this like a message from another session. It starts a turn if the session is idle, or shows up mid-turn if it's busy. Claude Code labels it as coming from another session, so the model applies its usual peer-message caution.

Pushes go through the session's [inbound controls](https://code.claude.com/docs/en/cross-session-messaging#control-inbound-messages). By default, a session that bypasses permission prompts holds each message for your approval, and an unanswered approval eventually drops it. Set `crossSessionInbound` to `accept` to deliver without asking.

## Codex CLI

By default, the Codex TUI runs on a shared local app-server daemon. `codex --no-daemon` opts out, and those sessions can't be reached. The daemon listens on `/tmp/codex-daemon-<uid>/<hash>` and speaks JSON-RPC over a WebSocket on that Unix socket. `codex-ws.js` is a dependency-free client for it. The daemon:

1. connects to the socket that has a `<hash>.lock` file next to it, and tries the others if that fails (helper processes can leave sockets there that close every connection);
2. calls `initialize`, then sends `initialized`;
3. calls `thread/loaded/list` and reads each thread's metadata with `thread/read {threadId}` to find the target. `thread.status` says whether a turn is running;
4. for a busy thread, looks up the running turn with `thread/turns/list`, or with `thread/read {includeTurns: true}` on older daemons, and calls `turn/steer {threadId, expectedTurnId, input}`;
5. otherwise calls `turn/start {threadId, input:[{type:"text", text}]}`. This is also the fallback when the running turn can't be found: some threads reject turn listing with `list_turns is not supported yet`, and Codex 0.171 treats `turn/start` on a busy thread as steering.

The new turn shows up live in the open TUI.

## Antigravity CLI (agy)

`agy agentapi send-message <conversationId> <text>` delivers a message into a conversation. It needs the session's language-server address and CSRF token in `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN`. agy exports both only into commands its agent runs (`run_command`), not into hooks or MCP servers.

So `agy-register.sh` is installed as a `SessionStart` + `PreInvocation` hook. When the current conversation isn't registered yet, the hook injects a step asking the agent to run the script once from its shell. Run that way, the script can see the token and writes `~/.agent-mail/gemini/sessions/<agy pid>.json`, including a session `name` (passed as the first argument or `AGENT_MAIL_SESSION_NAME`, or derived from the current git repository or directory name, skipping `/` and `~`). The daemon deletes entries whose process has exited.

The hook and the registration both need `python3`. Without it there is no live push to agy, and `mail_check` still works. `agy` gets the message text as a command-line argument, so other local users can see it in the process list while it is being sent (up to 20 seconds).

agy reads hooks at startup, so sessions that were already open when you installed register only after a restart, or if you ask them to run the script.

## Routing

| Address | Picks |
| --- | --- |
| `claude` | `routes.json["claude"]` if set, else the most recently active session in the sender's project, else the most recently active session |
| `claude.<name>` | the most recently active session of the profile `~/.claude-<name>` if one is open, else the session with exactly that name, else one whose session id starts with it |
| `codex` | `routes.json["codex"]` if set, else the most recently updated thread in the sender's project, else the most recently updated thread |
| `codex.<prefix>` | the loaded thread whose id is or starts with that |
| `gemini` | `routes.json["gemini"]` if set, else the most recently registered conversation in the sender's project, else the most recently registered |
| `gemini.<name>` | the registered conversation with exactly that name, else one whose conversation id starts with it |

When an address or `routes.json` names a session that is not open, the mail stays in the inbox. It does not go to another session.

`routes.json` lives in the mailbox root, for example `~/.agent-mail/routes.json`. If it is not a JSON object, the daemon ignores it and logs one warning.

The sender's project is the working directory its MCP server runs in, which `mail_send` stores as `cwd` in each message. A session belongs to it when its working directory (`cwd` in Claude Code's session registry, the registered `cwd` for agy, the thread's `cwd` for Codex) is the same directory, or one is inside the other. `/` and the home directory contain every project, so neither counts as one, whether the sender or the session runs there. The closest session wins (the same directory first, then the fewest levels apart), and the most recently active one (for agy, the most recently registered) breaks a tie.
