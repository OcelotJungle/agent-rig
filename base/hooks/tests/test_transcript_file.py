"""Tests for transcript_file.resolve and for compact_history finding a transcript that is not at its named path.

compact_history runs as a subprocess the way Claude Code runs a hook; the config dir is a temporary one.
"""
import json
import os
import subprocess
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

HOOKS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(HOOKS))

import transcript_file  # noqa: E402

COMPACT = HOOKS / "compact_history.py"
SESSION = "11111111-2222-3333-4444-555555555555"
FOLDER_A = "C--work-project-plugin"
FOLDER_B = "C--work-project"
TIMEOUT_SECONDS = 60
OLDER_SECONDS = 1000
ENTRY = {"type": "user", "timestamp": "2026-01-01T10:00:00.000Z", "message": {"role": "user", "content": "needle in the history"}}
AGENT = "a1b2c3d4e5f6a7b8c"
SUBAGENT_ENTRIES = (
    {**ENTRY, "isSidechain": True, "message": {"role": "user", "content": "needle of the subagent"}},
    {**ENTRY, "isSidechain": True, "isMeta": True, "origin": {"kind": "coordinator"},
     "message": {"role": "user", "content": "needle from the coordinator"}},
)


class ConfigDirCase(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.config = Path(directory.name)
        self.env = {**os.environ, "CLAUDE_CONFIG_DIR": str(self.config)}
        patch = unittest.mock.patch.dict(os.environ, {"CLAUDE_CONFIG_DIR": str(self.config)})
        patch.start()
        self.addCleanup(patch.stop)

    def transcript(self, folder, text="x"):
        path = self.config / "projects" / folder / f"{SESSION}.jsonl"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text, encoding="utf-8")
        return path

    def named(self, folder=FOLDER_A):
        return self.config / "projects" / folder / f"{SESSION}.jsonl"


class ResolveTests(ConfigDirCase):
    def test_an_existing_named_file_is_used(self):
        named = self.transcript(FOLDER_A)
        self.transcript(FOLDER_B)
        self.assertEqual(transcript_file.resolve(str(named), SESSION), named)

    def test_a_missing_named_file_is_replaced_by_the_session_file_in_another_project_folder(self):
        found = self.transcript(FOLDER_B)
        self.assertEqual(transcript_file.resolve(str(self.named()), SESSION), found)

    def test_several_matches_give_the_most_recently_modified(self):
        older = self.transcript(FOLDER_B)
        newer = self.transcript("C--other")
        os.utime(older, (older.stat().st_atime - OLDER_SECONDS, older.stat().st_mtime - OLDER_SECONDS))
        self.assertEqual(transcript_file.resolve(str(self.named()), SESSION), newer)

    def test_nothing_anywhere_gives_the_named_path(self):
        self.assertEqual(transcript_file.resolve(str(self.named()), SESSION), self.named())

    def test_an_empty_named_path_and_a_missing_session_id_do_not_crash(self):
        self.assertEqual(transcript_file.resolve(None, SESSION), Path(""))
        self.assertEqual(transcript_file.resolve(str(self.named()), None), self.named())


class SubagentTranscriptTests(ConfigDirCase):
    def own_path(self, folder):
        return self.config / "projects" / folder / SESSION / "subagents" / f"agent-{AGENT}.jsonl"

    def test_the_given_agent_transcript_path_is_used(self):
        main = self.transcript(FOLDER_A)
        own = self.own_path(FOLDER_A)
        own.parent.mkdir(parents=True)
        own.write_text("", encoding="utf-8")
        payload = {"session_id": SESSION, "transcript_path": str(main), "agent_transcript_path": str(own)}
        self.assertEqual(transcript_file.subagent_transcript(payload, AGENT), own)

    def test_a_given_path_that_moved_is_found_under_the_resolved_main_folder(self):
        main = self.named()
        self.transcript(FOLDER_B)
        moved = self.own_path(FOLDER_B)
        moved.parent.mkdir(parents=True)
        moved.write_text("", encoding="utf-8")
        payload = {"session_id": SESSION, "transcript_path": str(main),
                   "agent_transcript_path": str(self.own_path(FOLDER_A))}
        self.assertEqual(transcript_file.subagent_transcript(payload, AGENT), moved)

    def test_a_given_path_found_nowhere_is_returned_as_given(self):
        given = self.own_path(FOLDER_A)
        payload = {"session_id": SESSION, "transcript_path": str(self.named()), "agent_transcript_path": str(given)}
        self.assertEqual(transcript_file.subagent_transcript(payload, AGENT), given)

    def test_without_a_given_path_it_is_computed_under_the_main_folder(self):
        main = self.transcript(FOLDER_A)
        payload = {"session_id": SESSION, "transcript_path": str(main)}
        self.assertEqual(transcript_file.subagent_transcript(payload, AGENT), self.own_path(FOLDER_A))

    def test_without_a_session_or_a_main_path_there_is_none(self):
        self.assertIsNone(transcript_file.subagent_transcript({"transcript_path": str(self.named())}, AGENT))
        self.assertIsNone(transcript_file.subagent_transcript({"session_id": SESSION}, AGENT))


class CompactHistoryCase(ConfigDirCase):
    def run_hook(self, payload):
        result = subprocess.run([sys.executable, "-I", str(COMPACT)], input=json.dumps(payload).encode("utf-8"),
                                capture_output=True, timeout=TIMEOUT_SECONDS, env=self.env)
        return result.returncode, result.stdout.decode("utf-8"), result.stderr.decode("utf-8")


class CompactHistoryTests(CompactHistoryCase):
    def test_history_is_written_from_the_transcript_found_by_session_id(self):
        found = self.transcript(FOLDER_B, json.dumps(ENTRY) + "\n")
        code, stdout, stderr = self.run_hook({"session_id": SESSION, "transcript_path": str(self.named())})
        self.assertEqual(code, 0, stderr)
        history = found.parent / SESSION / "pre-compact-history.md"
        self.assertIn("needle in the history", history.read_text(encoding="utf-8"))
        self.assertIn(str(history), json.loads(stdout)["hookSpecificOutput"]["additionalContext"])

    def test_the_named_file_is_used_when_it_exists(self):
        named = self.transcript(FOLDER_A, json.dumps(ENTRY) + "\n")
        self.transcript(FOLDER_B, "")
        code, _, stderr = self.run_hook({"session_id": SESSION, "transcript_path": str(named)})
        self.assertEqual(code, 0, stderr)
        self.assertTrue((named.parent / SESSION / "pre-compact-history.md").is_file())
        self.assertFalse((self.config / "projects" / FOLDER_B / SESSION).exists())

    def test_nothing_anywhere_prints_nothing(self):
        self.assertEqual(self.run_hook({"session_id": SESSION, "transcript_path": str(self.named())}), (0, "", ""))

    def test_the_history_is_replaced_whole_not_rewritten_in_place(self):
        named = self.transcript(FOLDER_A, json.dumps(ENTRY) + "\n")
        history = named.parent / SESSION / "pre-compact-history.md"
        history.parent.mkdir()
        history.write_text("earlier history", encoding="utf-8")
        reader = history.with_name("earlier.md")
        os.link(history, reader)
        code, _, stderr = self.run_hook({"session_id": SESSION, "transcript_path": str(named)})
        self.assertEqual(code, 0, stderr)
        self.assertEqual(reader.read_text(encoding="utf-8"), "earlier history")
        self.assertEqual(sorted(path.name for path in history.parent.iterdir()), ["earlier.md", "pre-compact-history.md"])


class SubagentCompactHistoryTests(CompactHistoryCase):
    def subagent_transcript(self, main):
        own = main.parent / SESSION / "subagents" / f"agent-{AGENT}.jsonl"
        own.parent.mkdir(parents=True)
        own.write_text("".join(json.dumps(entry) + "\n" for entry in SUBAGENT_ENTRIES), encoding="utf-8")
        return own

    def payload(self, main):
        return {"session_id": SESSION, "transcript_path": str(main), "agent_id": AGENT, "agent_type": "general-purpose"}

    def test_a_subagent_gets_its_own_history_and_the_main_one_is_left_alone(self):
        main = self.transcript(FOLDER_A, json.dumps(ENTRY) + "\n")
        own = self.subagent_transcript(main)
        code, stdout, stderr = self.run_hook(self.payload(main))
        self.assertEqual(code, 0, stderr)
        history = own.with_name(f"agent-{AGENT}.pre-compact-history.md")
        text = history.read_text(encoding="utf-8")
        self.assertIn("needle of the subagent", text)
        self.assertIn("needle from the coordinator", text)
        self.assertNotIn("needle in the history", text)
        self.assertFalse((main.parent / SESSION / "pre-compact-history.md").exists())
        context = json.loads(stdout)["hookSpecificOutput"]["additionalContext"]
        self.assertIn(str(history), context)
        self.assertIn(str(own), context)
        self.assertNotIn(str(main), context)

    def test_a_subagent_without_a_transcript_gets_nothing(self):
        main = self.transcript(FOLDER_A, json.dumps(ENTRY) + "\n")
        self.assertEqual(self.run_hook(self.payload(main)), (0, "", ""))
        self.assertFalse((main.parent / SESSION).exists())


if __name__ == "__main__":
    unittest.main()
