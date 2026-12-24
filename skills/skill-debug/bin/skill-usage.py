"""Opt-in, bounded native tool metadata for the exact launch directory."""
import argparse
import contextlib
import datetime
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys

NAME = re.compile(r"[a-zA-Z0-9_.:-]{1,128}")
MAX_FILES = 128
MAX_BYTES = 512 * 1024 * 1024
MAX_ITEM = 4 * 1024 * 1024


def digest(value):
    return hashlib.sha256(value.encode()).hexdigest()


def key(*parts):
    return digest(json.dumps(parts, ensure_ascii=False, separators=(",", ":")))


def instant(ms):
    return datetime.datetime.fromtimestamp(ms / 1000, datetime.timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def checked(path):
    if not path.exists():
        raise FileNotFoundError
    if path.resolve() != path or not path.is_file() or path.stat().st_nlink != 1:
        raise ValueError("unsafe input")
    return path


@contextlib.contextmanager
def database(path):
    checked(path)
    for suffix in ("-wal", "-shm", "-journal"):
        side = Path(str(path) + suffix)
        if side.exists() or side.is_symlink():
            checked(side)
    with contextlib.closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)) as conn:
        conn.execute("PRAGMA query_only=ON")
        conn.execute("PRAGMA trusted_schema=OFF")
        yield conn


def event(host, session, call, name, kind, at=None, content=None, completed=None):
    if not call or not session or not isinstance(name, str) or not NAME.fullmatch(name):
        raise ValueError("invalid event")
    return dict(id=key(host, session, call), host=host, name=name, kind=kind, at=at, completed=completed,
                digest=digest(content.rstrip("\n")) if content else None)


def opencode(home, cwd):
    with database(home / ".local/share/opencode/opencode.db") as conn:
        sessions = conn.execute("SELECT id FROM session_v2 WHERE directory=? LIMIT 129", (cwd,)).fetchall()
        if len(sessions) > MAX_FILES:
            raise ValueError("session limit")
        for (sid,) in sessions:
            sql = """SELECT call_id, data FROM session_part WHERE session_id=? AND type='tool'
                     AND length(data)<=? AND json_extract(data,'$.name')='skill' LIMIT 4097"""
            for call, raw in conn.execute(sql, (sid, MAX_ITEM)):
                part = json.loads(raw)
                state, times = part["state"], part["time"]
                if not call or part.get("id") != call or part.get("type") != "tool":
                    raise ValueError("inconsistent call")
                name = state["input"].get("id") or state["input"].get("name")
                if state["status"] != "completed":
                    yield event("opencode", sid, call, name, "failed" if state["status"] == "error" else "requested",
                                instant(times["created"]), completed=instant(times["completed"]) if state["status"] == "error" else None)
                    continue
                meta = state["metadata"]
                if meta["name"] != name or not times["created"] <= times["ran"] <= times["completed"]:
                    raise ValueError("inconsistent result")
                body = next((v.get("text") for v in state["content"] if v.get("type") == "text"), "")
                confirmed = (meta.get("truncated") is False and body.startswith(f'<skill_content name="{name}">')
                             and "</skill_content>" in body)
                yield event("opencode", sid, call, name, "invoked" if confirmed else "requested",
                            instant(times["created"]), body if confirmed else None, instant(times["completed"]) if confirmed else None)


def read_event(host, sid, call, path, text, limited, at=None):
    if not isinstance(path, str) or not path.endswith("/SKILL.md") or not isinstance(text, str):
        return None
    # Only returned content is evidence. Never resolve or open paths from the log.
    header = re.match(r"\A---\r?\nname:\s*([a-zA-Z0-9_.:-]+)\s*\r?\n", text)
    if not header or (not limited and not re.search(r"(?m)^---\r?$", text[header.end():])):
        return None
    return event(host, sid, call, header[1], "partial_read" if limited else "read", at, text)


def cursor(home, cwd):
    # Cursor uses this directory key to partition chats. It is not a content signature.
    root = home / ".cursor/chats" / hashlib.md5(cwd.encode(), usedforsecurity=False).hexdigest()
    if not root.exists():
        raise FileNotFoundError
    if root.resolve() != root:
        raise ValueError("unsafe directory")
    files = sorted(root.glob("*/store.db"))
    if len(files) > MAX_FILES or sum(checked(p).stat().st_size for p in files) > MAX_BYTES:
        raise ValueError("input limit")
    for path in files:
        calls, results = {}, {}
        with database(path) as conn:
            sql = """SELECT data FROM blobs WHERE length(data)<=? AND
                     (instr(data,'tool-call')>0 OR instr(data,'tool-result')>0) LIMIT 16385"""
            for index, (raw,) in enumerate(conn.execute(sql, (MAX_ITEM,))):
                if index >= 16384:
                    raise ValueError("blob limit")
                if not raw.startswith(b"{" if isinstance(raw, bytes) else "{"):
                    continue
                obj = json.loads(raw)
                if not isinstance(obj.get("content"), list):
                    continue
                for part in obj["content"]:
                    if part.get("toolName") != "Read":
                        continue
                    if (obj.get("role"), part.get("type")) == ("assistant", "tool-call"):
                        dest = calls
                    elif (obj.get("role"), part.get("type")) == ("tool", "tool-result"):
                        dest = results
                    else:
                        continue
                    call = part["toolCallId"]
                    if dest.setdefault(call, part) != part:
                        raise ValueError("ambiguous call")
        for call, item in calls.items():
            args, result = item["args"], results.get(call, {})
            if result.get("isError"):
                continue
            row = read_event("cursor", path.parent.name, call, args.get("path"), result.get("result"),
                             "limit" in args or "offset" in args)
            if row:
                yield row


def lines(path):
    with checked(path).open("rb") as stream:
        while raw := stream.readline(MAX_ITEM + 1):
            if len(raw) > MAX_ITEM:
                while raw and not raw.endswith(b"\n"):
                    raw = stream.readline(MAX_ITEM)
                yield None
                continue
            yield raw


def codex(home, cwd):
    with database(home / ".codex/state_5.sqlite") as conn:
        rows = conn.execute("""SELECT id,rollout_path FROM threads WHERE cwd=? AND agent_role IS NULL
                               ORDER BY updated_at DESC LIMIT 513""", (cwd,)).fetchall()
    total = 0
    partial = len(rows) > 512
    for sid, file in rows[:512]:
        path = Path(file)
        if not path.is_relative_to(home / ".codex/sessions") or ".." in path.parts or not path.is_file():
            partial = True
            continue
        total += checked(path).stat().st_size
        if total > MAX_BYTES:
            raise ValueError("input limit")
        stream = lines(path)
        first = json.loads(next(stream, b"{}"))
        if first.get("type") != "session_meta" or first["payload"].get("cwd") != cwd or first["payload"].get("id") != sid:
            partial = True
            continue
        for raw in stream:
            if raw is None:
                partial = True
                continue
            if b'CommandExecution' not in raw or b'SKILL.md' not in raw:
                continue
            obj = json.loads(raw)
            payload = obj.get("payload", {})
            item = payload.get("item", {})
            if obj.get("type") != "event_msg" or payload.get("type") != "item_completed" or not isinstance(item, dict):
                continue
            if item.get("type") != "CommandExecution" or item.get("cwd") not in (cwd, Path(cwd).as_uri()):
                continue
            commands = item.get("parsed_cmd", [])
            if item.get("status") != "completed" or item.get("exit_code") != 0 or len(commands) != 1:
                continue
            cmd = commands[0]
            if cmd.get("type") == "read":
                row = read_event("codex", sid, item.get("id"), cmd.get("path"), item.get("aggregated_output"),
                                 not cmd.get("cmd", "").startswith("cat "), obj.get("timestamp"))
                if row:
                    yield row

    if partial:
        raise ValueError("incomplete session index")


def claude(home, cwd):
    root = home / ".claude/projects" / re.sub(r"[^a-zA-Z0-9]", "-", cwd)
    if not root.exists():
        raise FileNotFoundError
    if root.resolve() != root:
        raise ValueError("unsafe directory")
    files = sorted(root.glob("*.jsonl"))
    if len(files) > MAX_FILES or sum(checked(p).stat().st_size for p in files) > MAX_BYTES:
        raise ValueError("input limit")
    for path in files:
        calls = {}
        for raw in lines(path):
            if raw is None:
                raise ValueError("line limit")
            if b'tool_use' not in raw and b'tool_result' not in raw:
                continue
            obj = json.loads(raw)
            if obj.get("cwd") != cwd or obj.get("sessionId") != path.stem or obj.get("isSidechain"):
                continue
            for block in obj.get("message", {}).get("content", []):
                if not isinstance(block, dict):
                    continue
                if obj["type"] == "assistant" and block.get("type") == "tool_use" and block.get("name") == "Skill":
                    call = block["id"]
                    if call in calls:
                        raise ValueError("duplicate call")
                    calls[call] = event("claude", path.stem, call, block["input"]["skill"], "requested", obj["timestamp"])
                    calls[call]["id"] = key(path.stem, cwd, call)
                if obj["type"] == "user" and block.get("type") == "tool_result" and block.get("tool_use_id") in calls:
                    record = calls[block["tool_use_id"]]
                    if record["kind"] != "requested" or obj["timestamp"] < record["at"]:
                        raise ValueError("ambiguous result")
                    if type(block.get("is_error")) is bool:
                        record["completed"] = obj["timestamp"]
                        record["kind"] = "failed" if block["is_error"] else "invoked"
        yield from calls.values()


READERS = {"opencode": opencode, "cursor": cursor, "codex": codex, "claude": claude}


def collect(home, cwd, hosts):
    output = dict(schema="skills-refiner.workspace-usage.v1", cwd=cwd, coverage={}, events=[])
    for host in hosts:
        seen = {}
        try:
            for row in READERS[host](home, cwd):
                if len(seen) >= 4096 or seen.setdefault(row["id"], row) != row:
                    raise ValueError("conflicting events")
            status = "observed" if seen else "no_evidence"
        except (OSError, sqlite3.Error, ValueError, KeyError, TypeError, AttributeError, OverflowError) as error:
            status = "partial" if seen or isinstance(error, ValueError) else "unavailable"
        output["coverage"][host] = status
        output["events"].extend(seen.values())
    return output


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--agents", required=True, nargs="+", choices=READERS)
    args = parser.parse_args()
    report = collect(Path.home(), os.getcwd(), sorted(set(args.agents)))
    print(json.dumps(report, sort_keys=True))
    sys.exit(3 if set(report["coverage"].values()) & {"unavailable", "partial"} else 0)
