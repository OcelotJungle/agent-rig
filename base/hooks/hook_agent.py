"""Which agent a hook fired in.

A hook also fires inside a subagent: for its tool calls and at each of its compactions (SessionStart, source "compact").
There the input carries `agent_id`, while `session_id` and `transcript_path` are still the main session's. A hook acts on
the state of the agent it fires in, so it asks here before touching anything of the session. Stdlib only.
Hooks run from the clone, so a hook imports this module by putting this folder on sys.path.

A shell hook runs it as a script with the hook's JSON on stdin: exit 0 in a subagent, 1 otherwise.
"""
import json
import sys

SUBAGENT_EXIT_CODE = 0
MAIN_EXIT_CODE = 1


def subagent_id(payload) -> str | None:
    """The id of the subagent the hook fired in; None in the main session."""
    value = payload.get("agent_id") if isinstance(payload, dict) else None
    return value if isinstance(value, str) and value else None


def main() -> int:
    try:
        payload = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    except ValueError:
        return MAIN_EXIT_CODE
    return MAIN_EXIT_CODE if subagent_id(payload) is None else SUBAGENT_EXIT_CODE


if __name__ == "__main__":
    sys.exit(main())
