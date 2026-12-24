"""Internal POSIX transport for the Cursor Ask /skills menu. Never send a model task."""
import json
import os
import pty
import re
import select
import signal
import subprocess
import sys
import termios
import time

CSI = re.compile(rb"\x1b\[[0-?]*[ -/]*[@-~]")
FOOTER = "Esc to close"
ROW = re.compile(r"→ ([A-Za-z0-9_.:-]+(?: [A-Za-z0-9_.:-]+)*) \((user|project|plugin|builtin)\)(?: • (\d+ warnings?|Error parsing skill))?")
BLOCK = re.compile(r"\b(trust|permission|allow|deny|approve|confirm|sign in|log in)\b", re.I)


class PromptBlocked(Exception):
    pass


def read_frame(fd, marker, deadline, guard=False):
    data = bytearray()
    while len(data) < 256 * 1024:
        left = deadline - time.monotonic()
        if left <= 0 or not select.select([fd], [], [], left)[0]:
            raise TimeoutError
        chunk = os.read(fd, 65536)
        if not chunk:
            raise ValueError
        data.extend(chunk)
        text = CSI.sub(b"", data).decode(errors="replace")
        # These screens never emit the expected marker. Stop before sending any key.
        if guard:
            if re.search(r"\b(?:sign|log) in\b", text, re.I):
                raise PromptBlocked(20)
            if BLOCK.search(text):
                raise PromptBlocked(21)
        if marker in text:
            return text
    raise ValueError


def collect(fd, deadline):
    read_frame(fd, "Ask (shift+tab to cycle)", deadline, guard=True)
    os.write(fd, b"/skills")
    suggestion = read_frame(fd, "Open skills menu", deadline, guard=True)
    if not re.search(r"→\s+/skills\s+Open skills menu", suggestion):
        raise ValueError
    os.write(fd, b"\r")
    first = read_frame(fd, "→ + Create new skill", deadline)
    if FOOTER not in first.split("→ + Create new skill")[-1]:
        first += read_frame(fd, FOOTER, deadline)
    counts = re.findall(r"Skills \((\d+) skills?\)", first)
    if not counts or not 0 < int(counts[-1]) <= 4096:
        raise ValueError
    total = int(counts[-1])
    initial = [line.strip().split(" • ")[0] for line in first.split("→ + Create new skill")[-1].splitlines()
               if re.search(r" \((user|project|plugin|builtin)\)", line)]
    if len(initial) != min(total, 9):
        raise ValueError
    names, rejected = [], []
    # Initial warnings can repaint the list. Do not count an unselected frame.
    for index in range(total):
        os.write(fd, b"\x1b[B")
        frame_deadline = min(deadline, time.monotonic() + 3)
        while True:
            frame = read_frame(fd, FOOTER, frame_deadline)
            rows = [line.strip() for line in frame.splitlines() if line.strip().startswith("→")]
            if not rows or rows == ["→ + Create new skill"]:
                continue
            row = ROW.fullmatch(rows[-1])
            if not row or len(row[1]) > 256:
                raise ValueError
            # A redraw, skipped row or changed count cannot stand in for a full traversal.
            above = re.findall(r"↑ (\d+) more above", frame)
            below = re.findall(r"↓ (\d+) more below", frame)
            if index < 9 and initial[index] != f"{row[1]} ({row[2]})":
                raise ValueError
            if index >= 9 and (not above or int(above[-1]) != index - 8):
                raise ValueError
            if index >= 9 and int(below[-1] if below else 0) != total - index - 1:
                raise ValueError
            (rejected if row[3] == "Error parsing skill" else names).append(row[1])
            break
    return {"count": total, "names": names, "rejected": rejected}


def main():
    if len(sys.argv) != 4 or sys.argv[2:] != ["--mode", "ask"] or not os.path.isabs(sys.argv[1]):
        raise ValueError
    master, slave = pty.openpty()
    try:
        termios.tcsetwinsize(slave, (40, 160))
        child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave,
                                 start_new_session=True)
    finally:
        os.close(slave)
    try:
        result = collect(master, time.monotonic() + 90)
        os.write(master, b"\x1b")
        time.sleep(0.2)
        os.write(master, b"\x04")
        # Cursor repaints the prompt on exit. Drain it so PTY backpressure cannot stall shutdown.
        end = time.monotonic() + 8
        while child.poll() is None and time.monotonic() < end:
            if select.select([master], [], [], 0.1)[0]:
                try:
                    if not os.read(master, 65536):
                        break
                except OSError:
                    break
        if child.wait(timeout=1) != 0:
            raise ValueError
        print(json.dumps(result))
    finally:
        os.close(master)
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait(timeout=5)


if __name__ == "__main__":
    try:
        main()
    except PromptBlocked as error:
        sys.exit(error.args[0])
    except (TimeoutError, subprocess.TimeoutExpired):
        sys.exit(124)
    except (OSError, ValueError, AttributeError):
        sys.exit(1)
