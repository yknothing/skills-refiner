"""Run the usage CLI against real, isolated SQLite and JSONL stores."""
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile
import unittest

CLI = Path(__file__).resolve().parents[1] / "bin/skill-usage.py"


class Usage(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.cwd = self.home / "work"
        self.cwd.mkdir()

    def run_cli(self, *agents, code=0):
        proc = subprocess.run([sys.executable, "-IB", CLI, "--agents", *agents],
                              cwd=self.cwd, env=dict(os.environ, HOME=str(self.home)), capture_output=True)
        self.assertEqual(proc.returncode, code, proc.stderr)
        self.assertNotIn(b"PRIVATE", proc.stdout)
        return json.loads(proc.stdout)

    def database(self, path):
        path = self.home / path
        path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(path)
        self.addCleanup(conn.close)
        return conn

    def test_cursor_does_not_union_partial_reads_or_pair_across_chats(self):
        scope = hashlib.md5(str(self.cwd).encode(), usedforsecurity=False).hexdigest()
        read = dict(type="tool-call", toolName="Read", toolCallId="PRIVATE",
                    args=dict(path="/untrusted/skill/SKILL.md", limit=20))
        result = dict(type="tool-result", toolName="Read", toolCallId="PRIVATE",
                      result="---\nname: example\n---\nPRIVATE")
        for i, parts in enumerate([[read], [result], [result, read]]):
            c = self.database(f".cursor/chats/{scope}/{i}/store.db")
            c.execute("create table blobs (data blob)")
            for p in parts:
                role = "assistant" if p == read else "tool"
                c.execute("insert into blobs values (?)", (json.dumps(dict(role=role, content=[p])).encode(),))
            c.commit()
        rows = self.run_cli("cursor")["events"]
        self.assertEqual([(r["name"], r["kind"]) for r in rows], [("example", "partial_read")])

    def test_open_code_checks_identity_and_output(self):
        c = self.database(".local/share/opencode/opencode.db")
        c.executescript("create table session_v2 (id,directory); create table session_part(session_id,type,call_id,data);")
        c.executemany("insert into session_v2 values (?,?)", [("PRIVATE", str(self.cwd)), ("other", "/other")])
        for i, sid in enumerate(["PRIVATE", "other", "PRIVATE"]):
            body = '<skill_content name="example">PRIVATE</skill_content>'
            state = dict(status="completed", input=dict(id="example"), content=[dict(type="text", text=body)],
                         metadata=dict(name="example", truncated=i == 2))
            doc = dict(type="tool", name="skill", state=state, id=str(i), time=dict(created=1, ran=2, completed=3))
            c.execute("insert into session_part values (?,?,?,?)", (sid, "tool", str(i), json.dumps(doc)))
        c.commit()
        rows = self.run_cli("opencode")["events"]
        self.assertCountEqual([r["kind"] for r in rows], ["invoked", "requested"])
        confirmed = next(r for r in rows if r["kind"] == "invoked")
        self.assertLess(confirmed["at"], confirmed["completed"])

    def test_codex_requires_exact_directory_and_successful_read(self):
        c = self.database(".codex/state_5.sqlite")
        c.execute("create table threads(id,rollout_path,cwd,agent_role,updated_at)")
        file = self.home / ".codex/sessions/log.jsonl"
        file.parent.mkdir()
        c.execute("insert into threads values (?,?,?,null,1)", ("PRIVATE", str(file), str(self.cwd)))
        c.commit()
        events = [dict(type="session_meta", payload=dict(id="PRIVATE", cwd=str(self.cwd)))]
        for i, directory in enumerate([self.cwd.as_uri(), "/other", str(self.cwd)]):
            cmd = dict(type="read", path="/ignored/SKILL.md", cmd="cat /ignored/SKILL.md")
            item = dict(type="CommandExecution", id=str(i), status="completed", cwd=directory, parsed_cmd=[cmd],
                        exit_code=1 if i == 2 else 0, aggregated_output="---\nname: example\n---\nPRIVATE")
            events.append(dict(type="event_msg", payload=dict(type="item_completed", item=item)))
        file.write_text("\n".join(map(json.dumps, events)))
        rows = self.run_cli("codex")["events"]
        self.assertEqual([r["kind"] for r in rows], ["read"])
        file.unlink()
        self.assertEqual(self.run_cli("codex", code=3)["coverage"]["codex"], "partial")

    def test_claude_requires_a_matching_result_and_preserves_absence(self):
        import re
        root = self.home / ".claude/projects" / re.sub(r"[^a-zA-Z0-9]", "-", str(self.cwd))
        root.mkdir(parents=True)
        events = []
        for n in range(2):
            for kind, block in [
                ("assistant", dict(type="tool_use", name="Skill", input=dict(skill="example"), id=str(n))),
                ("user", dict(type="tool_result", tool_use_id=str(n), is_error=False, content="PRIVATE")),
            ]:
                directory = "/other" if n and kind == "user" else str(self.cwd)
                events.append(dict(sessionId="PRIVATE", cwd=directory, type=kind, timestamp="2026-01-01T00:00:00.000Z",
                                   message=dict(content=[block])))
        (root / "PRIVATE.jsonl").write_text("\n".join(map(json.dumps, events)))
        rows = self.run_cli("claude", "opencode", code=3)
        self.assertCountEqual([r["kind"] for r in rows["events"]], ["requested", "invoked"])
        self.assertEqual(rows["coverage"]["opencode"], "unavailable")

    def test_symlink_store_is_not_followed(self):
        (self.home / ".codex").mkdir()
        (self.home / ".codex/state_5.sqlite").symlink_to("/dev/null")
        self.assertFalse(self.run_cli("codex", code=3)["events"])


if __name__ == "__main__":
    unittest.main()
