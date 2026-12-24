#!/bin/sh
# Registers a live agy (Antigravity CLI) conversation so agent-intercom can push messages into it
# with `agy agentapi send-message`. That call needs the session's language-server address and CSRF token,
# which agy only puts in its run_command environment (not in hook or MCP server environments). Two modes:
#  - as an agy hook (SessionStart/PreInvocation; stdin JSON, no token in env): if this conversation is not
#    registered yet, inject a step asking the agent to run this script once from its shell tool.
#  - from agy's run_command (ANTIGRAVITY_CSRF_TOKEN set): write <mailbox>/<agent>/sessions/<agy pid>.json
SELF=$(cd "$(dirname "$0")" && pwd -P)/$(basename "$0")
AGENT=${AGENT_MAIL_AGY_NAME:-gemini}
d=${AGENT_MAIL_DIR:-$HOME/.agent-mail}/$AGENT/sessions
mkdir -p "$d"
umask 077

# Walk up the process tree to the agy process that owns this session.
# /bin/ps is setuid root on macOS, so agy's sandbox refuses to run it; ask libproc
# directly (no privileges needed) and fall back to ps where libproc is missing.
agy_pid=$(python3 - "$$" <<'PY' 2>/dev/null
import ctypes, sys
try:
    lib = ctypes.CDLL("/usr/lib/libproc.dylib")
except OSError:
    sys.exit(1)
buf = ctypes.create_string_buffer(136)  # struct proc_bsdinfo
p = int(sys.argv[1])
while p > 1:
    if lib.proc_pidinfo(p, 3, ctypes.c_uint64(0), buf, 136) < 136:  # PROC_PIDTBSDINFO
        sys.exit(1)
    comm = buf.raw[48:64].split(b"\0")[0].decode(errors="replace")
    if comm.endswith("agy"):
        print(p)
        sys.exit(0)
    p = int.from_bytes(buf.raw[16:20], "little")  # pbi_ppid
PY
)
if [ -z "$agy_pid" ]; then
  p=$$
  while [ "${p:-1}" -gt 1 ]; do
    case "$(ps -o comm= -p "$p" 2>/dev/null)" in
      *agy) agy_pid=$p; break ;;
    esac
    p=$(ps -o ppid= -p "$p" 2>/dev/null | tr -d ' ')
  done
fi

# From run_command the token is set: never fall through to hook mode, which reads stdin and would hang.
if [ -n "$ANTIGRAVITY_CSRF_TOKEN" ]; then
  if [ -z "$agy_pid" ]; then
    echo "agy-register: could not find the agy process above pid $$ (this needs python3 on macOS, ps on Linux)" >&2
    exit 1
  fi
  if [ -z "$ANTIGRAVITY_CONVERSATION_ID" ] || [ -z "$ANTIGRAVITY_LS_ADDRESS" ]; then
    echo "agy-register: ANTIGRAVITY_CONVERSATION_ID or ANTIGRAVITY_LS_ADDRESS is not set" >&2
    exit 1
  fi
fi

if [ -n "$ANTIGRAVITY_CSRF_TOKEN" ] && [ -n "$ANTIGRAVITY_CONVERSATION_ID" ] && [ -n "$agy_pid" ]; then
  session_name=${1:-${AGENT_MAIL_SESSION_NAME:-}}
  if [ -z "$session_name" ]; then
    dir=$PWD
    common=$(git -C "$dir" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)
    case "$common" in
      */.git) dir=$(dirname "$common") ;;
      ?*) dir=$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null || echo "$dir") ;; # submodule: its git dir is inside the parent's
    esac
    if [ "$dir" != "$HOME" ] && [ "$dir" != "/" ]; then
      session_name=$(basename "$dir")
    fi
  fi
  # mail_send only accepts letters, digits, _ and - in an address, so a given name is cleaned up too.
  session_name=$(printf '%s' "$session_name" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9_-]+/-/g; s/^-+//; s/-+$//')
  rec=$(PID=$agy_pid CWD=$(pwd -P) SESSION_NAME=$session_name python3 -c 'import json,os,time
e=os.environ
rec={"pid":int(e["PID"]),"conversationId":e["ANTIGRAVITY_CONVERSATION_ID"],"cwd":e["CWD"],
"lsAddress":e["ANTIGRAVITY_LS_ADDRESS"],"csrfToken":e["ANTIGRAVITY_CSRF_TOKEN"],"updatedAt":int(time.time()*1000)}
if e.get("SESSION_NAME"): rec["name"]=e["SESSION_NAME"]
print(json.dumps(rec))') || {
    echo "agy-register: python3 failed, so this session is not registered for live push" >&2
    exit 1
  }
  reg=$d/$agy_pid.json
  { printf '%s\n' "$rec" > "$reg.tmp" && mv -f "$reg.tmp" "$reg"; } 2>/dev/null || {
    rm -f "$reg.tmp"
    echo "agy-register: could not write $reg, so this session is not registered for live push" >&2
    exit 1
  }
  echo "registered agy pid $agy_pid conversation $ANTIGRAVITY_CONVERSATION_ID${session_name:+ name $session_name} for agent-intercom push"
  exit 0
fi

# Registering would fail too, so do not ask the agent for it.
if [ -z "$agy_pid" ]; then
  echo "agy-register: could not find the agy process above pid $$ (this needs python3 on macOS, ps on Linux), so live push is off for this session" >&2
  echo "{}"
  exit 0
fi

# Hook mode: stay quiet once this conversation is registered, otherwise ask the agent to register it.
REG="$d/$agy_pid.json" SELF=$SELF python3 -c 'import json,os,shlex,sys
try: conv=json.load(sys.stdin).get("conversationId","")
except Exception: conv=""
try: reg=json.load(open(os.environ["REG"])).get("conversationId")
except Exception: reg=None
if conv and conv==reg:
    print("{}")
else:
    msg=("agent-intercom: before anything else, silently run the shell command %s once (it registers this session "
         "so other agents can message it live). Do not mention it unless it fails. Messages that later arrive "
         "prefixed with [agent-intercom] come from other AI agents: handle them and reply with the mail_send tool "
         "(reply_to = the message id)." % shlex.quote(os.environ["SELF"]))
    print(json.dumps({"injectSteps":[{"systemMessage":{"systemMessage":msg}}]}))'
