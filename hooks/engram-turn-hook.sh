#!/bin/bash
# ============================================================
# Engram — Turn boundary forwarder (UserPromptSubmit / Stop)
# ============================================================
# Sends turn markers to ALL active receptor endpoints.
# Usage: set ENGRAM_TURN_TYPE=user or ENGRAM_TURN_TYPE=agent
#
# Both turns forward the hook stdin as "hook". It carries cwd, which the
# receptor uses to name the event's project. On user turns it also carries
# the prompt (UserPromptSubmit: { prompt, ... }), from which the receptor reads
# prompt length and directive terms. The prompt goes to localhost only and is
# not stored by the receptor.
#
# On a user turn the receptor may answer with the Prior Block it holds for this
# project. Claude Code adds a UserPromptSubmit hook's stdout to the context, so
# that reply is printed; "accepts" tells the receptor it will be. Any other
# reply is discarded.

DISCOVERY_DIR="$HOME/.engram"
TYPE="${ENGRAM_TURN_TYPE:-${1:-unknown}}"
INPUT=$(cat)

if [ -n "$INPUT" ]; then
  PAYLOAD=$(printf '{"type":"%s","accepts":"prior-block","hook":%s}' "$TYPE" "$INPUT")
else
  PAYLOAD=$(printf '{"type":"%s"}' "$TYPE")
fi

for portfile in "$DISCOVERY_DIR"/receptor.*.port; do
  [ -f "$portfile" ] || continue
  PORT=$(cat "$portfile")
  (
    REPLY=$(printf '%s' "$PAYLOAD" | curl -s --max-time 1 \
      -X POST "http://127.0.0.1:${PORT}/turn" \
      -H "Content-Type: application/json" \
      -d @- 2>/dev/null)
    # Remove the portfile only on connection refused (curl exit 7);
    # keep it on a timeout. Same rule as engram-receptor-hook.sh.
    [ $? -eq 7 ] && rm -f "$portfile" 2>/dev/null
    case "$REPLY" in
      "[engram:prior-block]"*) printf '%s\n' "$REPLY" ;;
    esac
  ) &
done
wait 2>/dev/null

exit 0
