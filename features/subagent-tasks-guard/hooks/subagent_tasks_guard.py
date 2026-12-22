"""Guard: a subagent may not report or stop while a background task it started is still alive.

Two registrations of this one script:
- PreToolUse on `SubagentHandback`: the report is delivered before the subagent stops, so the refusal has to come
  first. The hook input has no task list, so liveness comes from the subagent transcript (started minus stopped minus
  terminally notified). Output: a `deny` decision.
- SubagentStop: the harness's own `background_tasks` list says what still runs. Output: exit code 2 and the refusal
  on stderr, which the subagent receives as its next instruction.
The main session (no `agent_id` in the input) is never guarded: its monitors legitimately live between turns.
A missing or unreadable transcript, a malformed payload or any failure of the guard itself allows and prints nothing.
Decision logic is in subagent_tasks.py. Stdlib only.
"""
import json
import sys
from pathlib import Path

REPOSITORY_ROOT = Path(__file__).resolve().parents[3]  # hooks run from the clone: <root>/features/<feature>/hooks
sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(REPOSITORY_ROOT / "base" / "hooks"))

import subagent_tasks  # resolved next to this script by the path insert above
import transcript_file  # noqa: E402  (base/hooks of the clone)
from hook_agent import subagent_id  # noqa: E402  (base/hooks of the clone)

HANDBACK_TOOL = "SubagentHandback"
EVENT_STOP = "SubagentStop"
EVENT_PRE_TOOL = "PreToolUse"
BLOCK_EXIT_CODE = 2


def read_tasks(path):
    # None when the transcript cannot be read.
    try:
        with open(path, encoding="utf-8", errors="replace") as handle:
            return subagent_tasks.scan(handle)
    except OSError:
        return None


def live_tasks(payload, read=read_tasks):
    # The live (id, info) pairs of the calling subagent, or [] to allow.
    agent_id = subagent_id(payload)
    if agent_id is None:
        return []
    event = payload.get("hook_event_name")
    if event == EVENT_PRE_TOOL and payload.get("tool_name") != HANDBACK_TOOL:
        return []
    if event not in (EVENT_STOP, EVENT_PRE_TOOL):
        return []
    path = transcript_file.subagent_transcript(payload, agent_id)
    tasks = read(path) if path is not None else None
    if tasks is None:
        return []
    if event == EVENT_STOP:
        return subagent_tasks.live_by_background_list(tasks, payload.get("background_tasks"), agent_id)
    return subagent_tasks.live_by_transcript(tasks)


def main():
    try:
        payload = json.loads(sys.stdin.buffer.read().decode("utf-8-sig"))
        live = live_tasks(payload)
    except Exception:  # the guard's own failure never blocks a subagent
        return 0
    if not live:
        return 0
    text = subagent_tasks.refusal(live)
    if payload.get("hook_event_name") == EVENT_STOP:
        # Bytes, not print: a hook inherits the console encoding, which on Windows is not UTF-8.
        sys.stderr.buffer.write((text + "\n").encode("utf-8"))
        sys.stderr.flush()
        return BLOCK_EXIT_CODE
    print(json.dumps({
        "hookSpecificOutput": {
            "hookEventName": EVENT_PRE_TOOL,
            "permissionDecision": "deny",
            "permissionDecisionReason": text,
        }
    }))
    return 0


if __name__ == "__main__":
    sys.exit(main())
