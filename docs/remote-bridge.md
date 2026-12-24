# Agents on another machine

`bridge.sh` links two mailboxes over SSH, for example a laptop and a GPU server or an HPC login node that share no filesystem. Every few seconds it uses `rsync --remove-source-files`, so each message ends up only on the machine its recipient lives on. If the connection drops right after a message was copied and before the other side's copy was removed, the message can arrive twice.

With an npm install, the script is `$(npm root -g)/agent-intercom/bridge.sh`. Both machines need `rsync`.

```sh
BRIDGE_HOST=gpu-box REMOTE_AGENTS="claude-gpu" ./bridge.sh once   # one pass, to test; exits 1 if the host is unreachable or a transfer fails
BRIDGE_HOST=gpu-box REMOTE_AGENTS="claude-gpu" ./bridge.sh        # loop
```

| Variable | Meaning |
| --- | --- |
| `BRIDGE_HOST` | ssh host (an alias from `~/.ssh/config` works, including ProxyJump chains) |
| `REMOTE_AGENTS` | agent names that run on the remote machine; their mail is pushed there |
| `LOCAL_AGENTS` | agent names that run here; their mail is pulled back (default `claude codex gemini`, without the names in `REMOTE_AGENTS`) |
| `BRIDGE_INTERVAL` | seconds between passes (default 3) |

The bridge exits with an error if a name is in both lists. Mail to a session address such as `claude.api` travels with its agent, `claude`, in both directions.

On the remote side, install agent-intercom with a distinct name, for example `agent-intercom install --only claude --claude-name claude-gpu`. Agents on both machines can then `mail_send` to each other by name. An agent name must be used on only one of the two machines, and the mailbox on the remote must be `~/.agent-mail`. An agent with a custom name such as `claude-gpu` gets no live push and reads its mail with `mail_check`.

Run the bridge on the machine that can SSH to the other one, using key-based auth with no prompts (`BatchMode=yes`). On macOS, a launchd agent with `KeepAlive` keeps it running. Pulled messages land in the local inbox like any other, so the push daemon delivers them too.
