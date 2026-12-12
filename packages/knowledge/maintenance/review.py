"""Read a bounded OpenCode review window and record its completed receipt."""
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
import time

PACKAGE = Path(__file__).resolve().parents[1]
DAY = 86_400_000
PAGE_SIZE = 12_000

# Descendants follow the selected root even when working in another directory.
TREE = """
WITH RECURSIVE tree(id, root) AS (
    SELECT id, id FROM session_v2
    WHERE parent_id IS NULL AND directory IN (SELECT value FROM json_each(?))
      AND coalesce(json_extract(metadata, '$.knowledgeMaintenance'), 0) = 0
    UNION ALL
    SELECT s.id, tree.root FROM session_v2 s JOIN tree ON s.parent_id = tree.id
)
"""

EVENTS = """
SELECT m.session_id, m.seq, -1 AS ordinal, 'user' AS kind,
       m.time_updated AS changed, m.id AS message_id
FROM session_message m WHERE m.type = 'user'
UNION ALL
SELECT p.session_id, m.seq, p.ordinal, p.type, max(p.time_updated, m.time_created), m.id
FROM session_part p JOIN session_message m ON m.id = p.message_id
WHERE m.type = 'assistant' AND p.type IN ('text', 'tool')
"""

def open_history():
    output = subprocess.check_output(["opencode", "debug", "paths"], text=True)
    for line in output.splitlines():
        key, _, value = line.partition(" ")
        if key == "db":
            db = sqlite3.connect(Path(value.strip()).resolve().as_uri() + "?mode=ro", uri=True)
            db.row_factory = sqlite3.Row
            return db
    raise ValueError("opencode debug paths returned no database")


def inventory(db, directories, start, end):
    # Filter the indexed message/part tables by session before grouping.
    return [dict(r) for r in db.execute(TREE + """
        SELECT tree.id AS session, tree.root, s.title,
            (SELECT count(*) FROM session_message m WHERE m.session_id = tree.id
             AND m.type = 'user' AND m.time_updated > ? AND m.time_updated <= ?) AS prompts,
            (SELECT count(*) FROM session_part p JOIN session_message m ON m.id = p.message_id
             WHERE p.session_id = tree.id AND m.type = 'assistant' AND p.type IN ('text','tool')
             AND max(p.time_updated,m.time_created) > ? AND max(p.time_updated,m.time_created) <= ?) AS parts
        FROM tree JOIN session_v2 s ON s.id = tree.id
        WHERE prompts + parts > 0 ORDER BY tree.root, tree.id
    """, (json.dumps(directories), start, end, start, end))]


def state_db(office):
    base = Path(os.environ.get("XDG_STATE_HOME") or Path.home() / ".local/state")
    key = hashlib.sha256(str(office).encode()).hexdigest()[:20]
    folder = base / "knowledge-maintenance" / key
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    state = sqlite3.connect(folder / "review.sqlite", timeout=30)
    state.execute("""CREATE TABLE IF NOT EXISTS review (
        finish INTEGER PRIMARY KEY, start INTEGER NOT NULL, sessions TEXT NOT NULL, receipt TEXT
    )""")
    return state


def begin(state, db, directories, now):
    with state:
        state.execute("BEGIN IMMEDIATE")
        pending = state.execute("SELECT finish FROM review WHERE receipt IS NULL").fetchone()
        if pending:
            return pending[0]
        last = state.execute("SELECT max(finish) FROM review").fetchone()[0]
        start = last if last is not None else now - DAY
        if now <= start:
            raise ValueError("clock has not advanced beyond the previous window")
        sessions = inventory(db, directories, start, now)
        state.execute("INSERT INTO review VALUES (?,?,?,NULL)", (now, start, json.dumps(sessions)))
        return now


def window(state, finish):
    row = state.execute("SELECT start,sessions FROM review WHERE finish=? AND receipt IS NULL", (finish,)).fetchone()
    if not row:
        raise ValueError("not an open review window")
    return row[0], json.loads(row[1])


def in_window_tree(db, session, roots):
    row = db.execute("""WITH RECURSIVE chain(id, parent_id) AS (
        SELECT id,parent_id FROM session_v2 WHERE id=?
        UNION ALL SELECT s.id,s.parent_id FROM session_v2 s JOIN chain ON s.id=chain.parent_id
    ) SELECT id FROM chain WHERE parent_id IS NULL""", (session,)).fetchone()
    return row is not None and row["id"] in roots


def text_page(text, offset):
    return text[offset:offset + PAGE_SIZE], offset + PAGE_SIZE if len(text) > offset + PAGE_SIZE else None


def page(db, start, finish, session, cursor, sequence=None, tool=None):
    seq, part, offset = cursor
    # The ordinary page contains tool names, never bulky tool inputs or outputs.
    # A selected tool result is fetched separately, by its message and ordinal.
    if tool is not None:
        row = db.execute("""SELECT json_extract(data,'$.state.content') FROM session_part
            WHERE session_id=? AND message_id=? AND ordinal=? AND type='tool' AND time_updated<=?""",
            (session, tool[0], int(tool[1]), finish)).fetchone()
        if not row:
            raise ValueError("no such recorded tool result before the cutoff")
        content = "\n".join(p.get("text", "") for p in json.loads(row[0] or "[]") if p.get("type") == "text")
        excerpt, more = text_page(content, offset)
        return {"text": excerpt, "next_offset": more}

    condition = "seq = ?" if sequence is not None else "changed > ?"
    events = db.execute(f"""SELECT * FROM ({EVENTS}) WHERE session_id=? AND {condition}
        AND changed<=? AND (seq,ordinal)>=(?,?) ORDER BY seq,ordinal""",
        (session, sequence if sequence is not None else start, finish, seq, part))
    records = []
    size = 0
    for event in events:
        if (seq, part) != (event["seq"], event["ordinal"]):
            offset = 0
        kind, mid, ordinal = event["kind"], event["message_id"], event["ordinal"]
        if kind == "user":
            text = db.execute("SELECT json_extract(data,'$.text') FROM session_message WHERE id=?", (mid,)).fetchone()[0]
        else:
            field = "$.name" if kind == "tool" else "$.text"
            text = db.execute("SELECT json_extract(data,?) FROM session_part WHERE message_id=? AND ordinal=?",
                              (field, mid, ordinal)).fetchone()[0]
        text = text or ""
        if kind == "user" and text.lstrip().startswith(("<system-update", "<background-result", "Instructions from:")):
            continue
        room = PAGE_SIZE - size
        record = {"seq": event["seq"], "kind": kind, "text": text[offset:offset + room]}
        if kind == "tool":
            record["tool"] = [mid, ordinal]
        records.append(record)
        if len(text) - offset > room:
            return {"records": records, "next": [event["seq"], ordinal, offset + room]}
        size += len(record["text"])
        offset = 0
        if size >= PAGE_SIZE or len(records) >= 50:
            return {"records": records, "next": [event["seq"], ordinal + 1, 0]}
    return {"records": records, "next": None}


def complete(state, finish, receipt, office):
    if not receipt.strip() or len(receipt) > 2000:
        raise ValueError("a short review receipt is required")
    with state:
        state.execute("BEGIN IMMEDIATE")
        window(state, finish)
        checker = PACKAGE / "skills/knowledge-base/scripts/kb.mjs"
        subprocess.run(["bun", checker, "check", office / "knowledge"], check=True, stdout=sys.stderr)
        state.execute("UPDATE review SET receipt=?, sessions='[]' WHERE finish=?", (receipt, finish))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("begin")
    commands.add_parser("models")
    listing = commands.add_parser("list")
    listing.add_argument("window", type=int)
    listing.add_argument("--index", type=int, default=0)
    children = commands.add_parser("children")
    children.add_argument("window", type=int)
    children.add_argument("session")
    children.add_argument("--index", type=int, default=0)
    read = commands.add_parser("read")
    read.add_argument("window", type=int)
    read.add_argument("session")
    read.add_argument("--cursor", type=int, nargs=3, default=(0, -1, 0), metavar=("SEQ", "PART", "OFFSET"))
    choice = read.add_mutually_exclusive_group()
    choice.add_argument("--seq", type=int)
    choice.add_argument("--context", action="store_true", help="page older visible context in this session")
    choice.add_argument("--tool", nargs=2, metavar=("MESSAGE", "ORDINAL"))
    finish = commands.add_parser("finish")
    finish.add_argument("window", type=int)
    finish.add_argument("receipt")
    args = parser.parse_args()
    office = next((path.parent for path in PACKAGE.parents if path.name == ".office"), None)
    if office is None or PACKAGE.parent.parent != office / ".office/runtime/plugins/knowledge":
        raise ValueError("run the scanner from the retained knowledge plugin")
    if args.action in ("begin", "models"):
        settings = json.loads((PACKAGE.parent / "settings.json").read_text())["packages"]["knowledge"]["maintenance"]
        if args.action == "models":
            return settings["models"]
    with closing(state_db(office)) as state:
        if args.action == "finish":
            complete(state, args.window, args.receipt, office)
            return {"completed": args.window}
        with closing(open_history()) as history:
            if args.action == "begin":
                directories = [str((office / path).resolve()) for path in settings["directories"]]
                end = begin(state, history, directories, int(time.time() * 1000) - 1000)
                start, sessions = window(state, end)
                return {"window": end, "since": start, "sessions": len(sessions)}
            start, sessions = window(state, args.window)
            if args.action == "list":
                if args.index < 0:
                    raise ValueError("negative index")
                end = args.index + 50
                return {"sessions": sessions[args.index:end], "next_index": end if end < len(sessions) else None}
            if not in_window_tree(history, args.session, {s["root"] for s in sessions}):
                raise ValueError("session not in a reviewed root conversation")
            if args.action == "children":
                if args.index < 0:
                    raise ValueError("negative index")
                rows = history.execute("""SELECT id,title FROM session_v2
                    WHERE parent_id=? AND time_created<=? ORDER BY id LIMIT 51 OFFSET ?""",
                    (args.session, args.window, args.index)).fetchall()
                return {"children": [dict(r) for r in rows[:50]],
                        "next_index": args.index + 50 if len(rows) > 50 else None}
            if args.cursor[0] < 0 or args.cursor[1] < -1 or args.cursor[2] < 0:
                raise ValueError("negative cursor")
            return page(history, 0 if args.context else start, args.window, args.session,
                        args.cursor, args.seq, args.tool)


if __name__ == "__main__":
    try:
        print(json.dumps(main(), ensure_ascii=False))
    except (ValueError, OSError, sqlite3.Error, subprocess.CalledProcessError) as error:
        sys.exit(str(error))
