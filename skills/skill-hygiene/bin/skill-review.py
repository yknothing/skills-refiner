"""Review managed skill edits before release. Never stage, push or install."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
CONTROLLER = ROOT / "skill-hygiene/bin/skills-refiner"
SCOPE = {
    "langcraft": ("skills", "shared"),
    "better-skills": ("skills", "skills.json", "docs/patterns", "docs/research", "tools/check-patterns.sh"),
    "prodcraft": ("skills",),
}
LIMIT = 16 * 1024 * 1024


def sha(data):
    return hashlib.sha256(data).hexdigest()


def git(root, *args):
    env = {k: v for k, v in os.environ.items() if not k.startswith("GIT_")}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_NO_LAZY_FETCH="1",
               GIT_NO_REPLACE_OBJECTS="1", GIT_OPTIONAL_LOCKS="0", GIT_TERMINAL_PROMPT="0")
    return subprocess.check_output(["/usr/bin/git", "-C", root, "-c", "core.fsmonitor=false",
                                    "-c", "core.untrackedCache=false", *args], env=env, timeout=20)


def read_file(path):
    if path.resolve() != path:
        raise ValueError("indirect file")
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1 or st.st_size > LIMIT:
            raise ValueError("unsafe or oversized file")
        data = f.read(LIMIT + 1)
        if len(data) != st.st_size or os.fstat(f.fileno()).st_ctime_ns != st.st_ctime_ns:
            raise ValueError("concurrent edit")
        return data, st.st_mode & 0o777


def snapshot(root, name, changes, blobs):
    def keep(data, mode):
        key = sha(data)
        if blobs is not None and key not in blobs:
            if sum(map(len, blobs.values())) + len(data) > LIMIT:
                raise ValueError("preservation budget exceeded")
            blobs[key] = data
        return dict(sha256=key, mode=mode)

    def observe():
        return git(root, "status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all",
                   "--ignore-submodules=none", "--", *SCOPE[name]).decode().split("\0")[:-1]

    records = observe()
    if len(records) > 512:
        raise ValueError("too many edits")
    edits = []
    for row in records:
        xy, path = row[:2], row[3:]
        if set(xy) - set(" MAD?") or xy in ("AA", "DD") or not any(
                path == prefix or path.startswith(prefix + "/") for prefix in SCOPE[name]):
            raise ValueError("unsupported status")
        entry = dict(path=path, status=xy)
        if xy[0] in "AM":
            meta = git(root, "--literal-pathspecs", "ls-files", "--stage", "-z", "--", path)
            mode, oid, stage = meta.split(b"\t", 1)[0].split()
            if stage != b"0" or mode not in (b"100644", b"100755") or meta.count(b"\0") != 1:
                raise ValueError("unsupported index entry")
            if int(git(root, "cat-file", "-s", oid)) > LIMIT:
                raise ValueError("oversized blob")
            entry["index"] = keep(git(root, "cat-file", "blob", oid), int(mode, 8) & 0o777)
        if xy[1] != "D" and xy[0] != "D":
            entry["worktree"] = keep(*read_file(root / path))
        edits.append(entry)
    live = []
    for row in changes.get("rows", []):
        if row["installed"] == row["registered"]:
            continue
        path = row["path"]
        item = dict(path=path, version=None)
        if row["installed"]:
            data, mode = read_file(Path.home() / ".agents/skills" / name / path)
            mark = ("x" if mode & 0o111 else "f") + ":sha256:" + sha(data)
            if mark != row["installed"]:
                raise ValueError("installation changed")
            item["version"] = keep(data, mode)
        live.append(item)
    if observe() != records:
        raise ValueError("source changed")
    return dict(source_edits=edits, installation_edits=live)


def controller(*args):
    p = subprocess.run(["bash", CONTROLLER, "collection", *args, "--json"], capture_output=True, timeout=60)
    data = json.loads(p.stdout)
    if p.returncode:
        raise ValueError(data.get("error_code", "controller unavailable"))
    return data


def review(sources, blobs=None):
    reviews, changes = [], {}
    for status in controller("list", "--fresh")["collections"]:
        name = status["collection_id"]
        item = dict(collection=name, state=status["status"], operation=status.get("operation_id"),
                    registered=(status.get("source") or {}).get("resolved_revision"), issues=status.get("issues", []))
        reviews.append(item)
        if item["state"] == "RETIRED":
            item["next"] = "retired"
            continue
        if name not in sources:
            item["next"] = "no_source"
            continue
        root = sources[name]
        try:
            if root.resolve() != root or git(root, "rev-parse", "--show-toplevel").decode().strip() != str(root):
                raise ValueError("invalid checkout")
            origin = git(root, "remote", "get-url", "origin").decode().strip().lower().removesuffix(".git")
            if origin not in ("https://github.com/yknothing/" + name, "git@github.com:yknothing/" + name):
                raise ValueError("unexpected origin")
            item["head"] = git(root, "rev-parse", "HEAD").decode().strip()
            item.update(snapshot(root, name, {}, blobs))
            if name == "prodcraft":
                item["next"] = "v1_review" if item["source_edits"] or item["head"] != item["registered"] else "v1_status"
                if item["state"] != "FILESYSTEM_READY":
                    raise ValueError("legacy installation requires separate review")
                continue
            diff = controller("changes", name, "--source", root)
            if diff["operation_id"] != item["operation"] or diff["head"] != item["head"] or diff["controller_status"] != item["state"]:
                raise ValueError("generation changed")
            if diff["issues"]:
                current = snapshot(root, name, diff, blobs)
                if item["source_edits"] != current["source_edits"]:
                    raise ValueError("draft changed")
                item.update(current)
            item.update(next=diff["next"], tracked=diff["remote_tracked"], package_dirty=diff["package_dirty"],
                        package_matches_install=diff["source_matches_install"])
            if "route_preflight" in diff:
                item["route_preflight"] = diff["route_preflight"]
            if item["source_edits"] and item["next"] in ("aligned", "review_upgrade", "review_routes", "local_candidate"):
                item["next"] = "review_draft"
            changes[name] = dict(diff, next=item["next"], source_edit_count=len(item["source_edits"]))
        except (ValueError, OSError, subprocess.SubprocessError) as error:
            item.update(next="incomplete", error=str(error) if isinstance(error, ValueError) else type(error).__name__)
    if sources.keys() - {item["collection"] for item in reviews}:
        raise ValueError("unknown collection")
    return reviews, changes


def prepare(name, sources, reviews):
    item = next((r for r in reviews if r["collection"] == name), None)
    if not item or item["next"] != "review_upgrade" or item["source_edits"]:
        raise ValueError("expected a clean, tracked successor with a healthy predecessor")
    root = sources[name]
    args = [name, "--source", root, "--revision", item["head"]]
    checked = controller("check", *args)
    plan = controller("plan", *args)
    if (checked["status"] != "STRUCTURALLY_VALID" or checked["source"] != plan["source"]
            or plan["predecessor"]["operation_id"] != item["operation"]
            or review({name: root})[0] != reviews):
        raise ValueError("review changed before planning")
    return plan


def preserve(destination, report, blobs):
    if not any(r.get("source_edits") or r.get("installation_edits") for r in report["collections"]):
        raise ValueError("no edits to preserve")
    if destination.resolve() != destination or not destination.is_absolute() or any(
            (p / ".git").exists() for p in destination.parents) or destination.is_relative_to(Path.home() / ".agents"):
        raise ValueError("choose a new private directory outside Git and skill roots")
    destination.mkdir(mode=0o700)
    for key, data in blobs.items():
        file = destination / key
        with file.open("xb") as stream:
            stream.write(data)
        if sha(read_file(file)[0]) != key:
            raise ValueError("preservation failed")
    # Written last. An incomplete directory never serves as a receipt.
    with (destination / "manifest.json").open("x") as stream:
        json.dump(report, stream, indent=2)


def history(changes, html, matches):
    cmd = [sys.executable, "-IB", ROOT / "skill-debug/bin/skill-usage.py",
           "--agents", "codex", "cursor", "claude", "opencode", "droid"]
    for name in matches:
        cmd.extend(["--match-skill", name])
    p = subprocess.run(cmd, stdout=subprocess.PIPE, timeout=90)
    if p.returncode not in (0, 3):
        raise ValueError("usage unavailable")
    with tempfile.TemporaryDirectory() as temp:
        directory = Path(temp).resolve()
        files = {"workspace-usage.json": p.stdout}
        files.update({name + "-changes.json": json.dumps(v).encode() for name, v in changes.items()})
        for name, data in files.items():
            (directory / name).write_bytes(data)
        (directory / "SHA256SUMS").write_text("".join(sha(v) + "  " + k + "\n" for k, v in files.items()))
        cmd = ["bash", ROOT / "skills-panorama/bin/skill-panorama.sh", "--history-local", "--evidence-dir", directory]
        if html:
            cmd.append("--html")
        subprocess.run(cmd, check=True, timeout=60)
    return p.returncode


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", action="append", default=[], metavar="ID=PATH")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--preserve", type=Path, metavar="NEW_DIR")
    mode.add_argument("--usage", action="store_true")
    mode.add_argument("--prepare", choices=["langcraft", "better-skills"],
                      help="print a successor plan for one reviewed checkout, never apply")
    parser.add_argument("--html", action="store_true")
    parser.add_argument("--match-skill", action="append", default=[])
    sources = {}
    args = parser.parse_args()
    if (args.html or args.match_skill) and not args.usage:
        parser.error("usage options require --usage")
    for spec in args.source:
        name, _, path = spec.partition("=")
        if name not in SCOPE or not path or name in sources:
            parser.error("expected one ID=PATH per supported source")
        sources[name] = Path(os.path.abspath(path))
    os.umask(0o077)
    blobs = {} if args.preserve else None
    if not sources or (args.prepare and set(sources) != {args.prepare}):
        parser.error("provide --source, selecting only the requested checkout for --prepare")
    reviews, changes = review(sources, blobs)
    if args.prepare:
        print(json.dumps(prepare(args.prepare, sources, reviews), indent=2))
        return 0
    incomplete = any(r["next"] in ("incomplete", "no_source") for r in reviews)
    if args.usage:
        if incomplete:
            print("Incomplete collection coverage", file=sys.stderr)
        return max(history(changes, args.html, args.match_skill), 3 if incomplete else 0)
    report = dict(schema="skills-refiner.review.v1", collections=reviews)
    if args.preserve:
        if any(r["next"] == "incomplete" for r in reviews) or review(sources)[0] != reviews:
            raise ValueError("cannot preserve an incomplete or changing review")
        preserve(args.preserve, report, blobs)
        return 0
    print(json.dumps(report, indent=2))
    return 3 if any(r["next"] == "incomplete" for r in reviews) else 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (ValueError, OSError, subprocess.SubprocessError) as exc:
        sys.exit(str(exc))
