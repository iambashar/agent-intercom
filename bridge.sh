#!/bin/bash
# agent-intercom bridge between this machine and a remote one over SSH (no shared filesystem needed).
#   here -> remote : messages addressed to REMOTE_AGENTS are moved to the remote mailbox.
#   remote -> here : messages addressed to LOCAL_AGENTS are moved to this mailbox.
# rsync writes a temp file and renames, so a reader never sees a half-written message.
# -rt, not -a: symlinks, FIFOs and folder modes are not copied to the other side.
# Usage: BRIDGE_HOST=myserver REMOTE_AGENTS="claude-gpu" bridge.sh        loop forever (launchd/systemd)
#        ... bridge.sh once                                               one pass, then exit (testing)
# The remote mailbox is ~/.agent-mail on BRIDGE_HOST; any ssh config alias or ProxyJump works.
set -u
HOST=${BRIDGE_HOST:?set BRIDGE_HOST to the ssh host of the other machine}
REMOTE_AGENTS=${REMOTE_AGENTS:?set REMOTE_AGENTS to the agent names that live on BRIDGE_HOST}
# One space between names, whatever separated them: the checks below match " name ".
REMOTE_AGENTS=$(printf '%s ' $REMOTE_AGENTS); REMOTE_AGENTS=${REMOTE_AGENTS% }
if [ -z "${LOCAL_AGENTS:-}" ]; then
  LOCAL_AGENTS=""
  for a in claude codex gemini; do
    case " $REMOTE_AGENTS " in *" $a "*) ;; *) LOCAL_AGENTS="$LOCAL_AGENTS $a" ;; esac
  done
  LOCAL_AGENTS=${LOCAL_AGENTS# }
fi
LOCAL_AGENTS=$(printf '%s ' $LOCAL_AGENTS); LOCAL_AGENTS=${LOCAL_AGENTS% }
INTERVAL=${BRIDGE_INTERVAL:-3}
LOCAL=${AGENT_MAIL_DIR:-$HOME/.agent-mail}
# Agent names end up in remote shell commands and paths, so only allow plain names.
valid() { case "$1" in *[!A-Za-z0-9._-]*|.*|*..*) return 1 ;; esac; }
for a in $REMOTE_AGENTS $LOCAL_AGENTS; do
  valid "$a" || { echo "bridge: invalid agent name '$a'" >&2; exit 1; }
done
for a in $LOCAL_AGENTS; do
  case " $REMOTE_AGENTS " in
    *" $a "*) echo "bridge: '$a' is in both REMOTE_AGENTS and LOCAL_AGENTS; its mail would bounce between the two machines" >&2; exit 1 ;;
  esac
done
# ssh expands ~ in ControlPath itself, so a $HOME containing spaces cannot split this command string.
SSH="ssh -o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=30 -o ControlMaster=auto -o ControlPath=~/.ssh/cm-agent-intercom-%C -o ControlPersist=900"
RETRY=" (will retry)"
[ "${1:-}" = once ] && RETRY=""
failed=0
remote_ready=""
log() { printf '%s %s\n' "$(date '+%F %T')" "$*"; }

ensure_remote() {
  local dirs=""
  for a in $REMOTE_AGENTS $LOCAL_AGENTS; do dirs="$dirs .agent-mail/$a/inbox .agent-mail/$a/read"; done
  $SSH "$HOST" "umask 077; mkdir -p $dirs" 2>/dev/null # a mailbox made here is private, like a local one
}

# Length of the longest name in list $2 that is $1 or that $1 is a session of (claude.api belongs to claude).
owner() {
  local x best=0
  for x in $2; do
    case "$1" in "$x"|"$x".*) [ ${#x} -gt $best ] && best=${#x} ;; esac
  done
  echo $best
}

# REMOTE_AGENTS plus their session folders here, e.g. claude-gpu.train.
push_names() {
  local a d names="$REMOTE_AGENTS"
  for a in $REMOTE_AGENTS; do
    for d in "$LOCAL/$a".*/inbox; do
      [ -d "$d" ] || continue
      d=${d%/inbox}; d=${d##*/}
      valid "$d" || continue
      case " $names " in *" $d "*) continue ;; esac
      [ "$(owner "$d" "$REMOTE_AGENTS")" -gt "$(owner "$d" "$LOCAL_AGENTS")" ] && names="$names $d"
    done
  done
  echo "$names"
}

# LOCAL_AGENTS plus their session folders with mail on the remote. The folder names come from the other machine,
# so they are checked here. One pattern for all agents: zsh gives up when any pattern has no match.
pull_names() {
  local list d last="" names="$LOCAL_AGENTS"
  list=$($SSH "$HOST" "ls -d .agent-mail/*/inbox/*.json" 2>/dev/null)
  [ $? -eq 255 ] && return 1 # ssh itself failed; ls also fails when there is no mail
  while IFS= read -r d; do
    case "$d" in .agent-mail/*/inbox/*) ;; *) continue ;; esac
    d=${d#.agent-mail/}; d=${d%%/*}
    [ "$d" = "$last" ] && continue
    last=$d
    valid "$d" || continue
    case " $names " in *" $d "*) continue ;; esac
    [ "$(owner "$d" "$LOCAL_AGENTS")" -gt "$(owner "$d" "$REMOTE_AGENTS")" ] && names="$names $d"
  done <<EOF
$list
EOF
  echo "$names"
}

pass() {
  local a n names
  if [ -z "$remote_ready" ]; then
    ensure_remote
    case $? in
      0) ;;
      255) log "warning: could not reach $HOST yet"; failed=1; return ;;
      *) log "warning: could not create the mailbox folders on $HOST" ;; # e.g. a key that may only run rsync
    esac
    remote_ready=1
  fi
  for a in $(push_names); do
    mkdir -p "$LOCAL/$a/inbox" "$LOCAL/$a/read"
    [ -z "$(ls "$LOCAL/$a/inbox"/*.json 2>/dev/null)" ] && continue
    n=$(ls "$LOCAL/$a/inbox"/*.json | wc -l | tr -d ' ')
    # rsync 3 creates only the last folder of a path.
    case " $REMOTE_AGENTS " in *" $a "*) ;; *) $SSH "$HOST" "umask 077; mkdir -p .agent-mail/$a/inbox .agent-mail/$a/read" 2>/dev/null ;; esac
    if rsync -rt --remove-source-files --include='*.json' --exclude='*' -e "$SSH" "$LOCAL/$a/inbox/" "$HOST:.agent-mail/$a/inbox/"; then
      log "pushed $n message(s) -> $a@$HOST"
    else
      log "push to $a@$HOST failed$RETRY"
      failed=1
    fi
  done
  names=$(pull_names) || { names=$LOCAL_AGENTS; log "listing session mail on $HOST failed$RETRY"; failed=1; }
  for a in $names; do
    mkdir -p "$LOCAL/$a/inbox" "$LOCAL/$a/read"
    local before after
    before=$(ls "$LOCAL/$a/inbox"/*.json 2>/dev/null | wc -l | tr -d ' ')
    if rsync -rt --remove-source-files --include='*.json' --exclude='*' -e "$SSH" "$HOST:.agent-mail/$a/inbox/" "$LOCAL/$a/inbox/"; then
      after=$(ls "$LOCAL/$a/inbox"/*.json 2>/dev/null | wc -l | tr -d ' ')
      [ "$after" -gt "$before" ] && log "pulled $((after-before)) message(s) <- $HOST for $a"
    else
      log "pull for $a from $HOST failed$RETRY"
      failed=1
    fi
  done
}

[ -d "$LOCAL" ] || mkdir -p -m 700 "$LOCAL"
for a in $REMOTE_AGENTS; do mkdir -p "$LOCAL/$a/inbox" "$LOCAL/$a/read"; date +%s000 > "$LOCAL/$a/alive"; done
if [ "${1:-}" = once ]; then pass; exit $failed; fi
log "bridge up: $HOST remote=[$REMOTE_AGENTS] local=[$LOCAL_AGENTS] every ${INTERVAL}s"
while true; do pass; sleep "$INTERVAL" || exit 1; done
