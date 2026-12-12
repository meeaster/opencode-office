import json
import os
from pathlib import Path
import shutil
import tempfile
import time
import sqlite3
import sys
import unittest
from unittest.mock import patch
import subprocess

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "maintenance"))
import review


class ReviewTest(unittest.TestCase):
    def setUp(self):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            CREATE TABLE session_v2(id TEXT PRIMARY KEY, parent_id TEXT, directory TEXT, title TEXT, metadata TEXT);
            CREATE TABLE session_message(id TEXT PRIMARY KEY, session_id TEXT, seq INTEGER, type TEXT,
                                         time_created INTEGER, time_updated INTEGER, data TEXT);
            CREATE TABLE session_part(message_id TEXT, session_id TEXT, ordinal INTEGER, type TEXT,
                                      time_updated INTEGER, data TEXT);
            INSERT INTO session_v2 VALUES
                ('root',NULL,'/office','resumed',NULL), ('child','root','/worktree','investigation',NULL),
                ('private',NULL,'/elsewhere','personal',NULL),
                ('luna',NULL,'/office','review','{"knowledgeMaintenance":true}'),
                ('astra','luna','/office','writing',NULL);
            INSERT INTO session_message VALUES
                ('m1','root',1,'user',1,1,'{"text":"old question"}'),
                ('m2','root',2,'assistant',10,11,'{}'), ('m3','child',1,'assistant',12,12,'{}'),
                ('m4','astra',1,'user',12,12,'{"text":"ignore me"}'), ('m5','private',1,'user',12,12,'{}');
            INSERT INTO session_part VALUES
                ('m2','root',0,'reasoning',11,'{"text":"never read"}'),
                ('m2','root',1,'text',11,'{"text":"observed fact"}'),
                ('m3','child',0,'tool',12,'{"name":"read","state":{"content":[{"type":"text","text":"evidence"}]}}');
        """)
        self.office = Path("/office")
        self.directories = ["/office"]

    def tearDown(self):
        self.db.close()

    def test_resumed_root_and_child_without_self_or_unrelated_activity(self):
        self.assertTrue(review.in_window_tree(self.db, "child", {"root"}))
        self.assertFalse(review.in_window_tree(self.db, "private", {"root"}))
        self.assertFalse(review.in_window_tree(self.db, "astra", {"root"}))
        rows = review.inventory(self.db, self.directories, 9, 12)
        self.assertEqual({r["session"]: (r["root"], r["parts"]) for r in rows},
                         {"root": ("root", 1), "child": ("root", 1)})
        self.assertEqual(review.inventory(self.db, self.directories, 12, 15), [])
        result = review.page(self.db, 9, 12, "child", (0, -1, 0))
        self.assertEqual(result["records"][0]["text"], "read")
        tool = result["records"][0]["tool"]
        self.assertEqual(review.page(self.db, 9, 12, "child", (0, -1, 0), tool=tool)["text"], "evidence")

    def test_bounded_pages_include_all_visible_text_and_allow_prior_context(self):
        with patch.object(review, "PAGE_SIZE", 4):
            cursor = (0, -1, 0)
            pieces = []
            while cursor:
                result = review.page(self.db, 9, 12, "root", cursor)
                pieces.extend(r["text"] for r in result["records"])
                cursor = result["next"]
            self.assertEqual("".join(pieces), "observed fact")
        result = review.page(self.db, 9, 12, "root", (0, -1, 0), sequence=1)
        self.assertEqual(result["records"][0]["text"], "old question")

    def test_cli_reads_a_window_and_finishes_only_after_the_real_checker_passes(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp) / "office"
            retained = root / ".office/runtime/plugins/knowledge" / ("a" * 64)
            package = retained / "package/maintenance"
            package.mkdir(parents=True)
            reader = package / "review.py"
            shutil.copyfile(review.__file__, reader)
            db = Path(temp) / "opencode.db"
            end = int(time.time() * 1000) - 5_000
            with sqlite3.connect(db) as file_db:
                self.db.backup(file_db)
                file_db.execute("UPDATE session_v2 SET directory=? WHERE directory='/office'", (str(root),))
                file_db.execute("UPDATE session_message SET time_created=?,time_updated=?", (end, end))
                file_db.execute("UPDATE session_part SET time_updated=?", (end,))
                file_db.execute("ALTER TABLE session_v2 ADD COLUMN time_created INTEGER DEFAULT 0")
            binary = Path(temp) / "opencode"
            binary.write_text(f"#!/bin/sh\nprintf 'db    %s\\n' '{db}'\n")
            binary.chmod(0o700)
            models = {"writer": "fixture/writer", "investigator": "fixture/investigator"}
            settings = {"maintenance": {"directories": ["."], "models": models}}
            (retained / "settings.json").write_text(json.dumps({"packages": {"knowledge": settings}}))
            (root / ".office/runtime/settings.json").write_text("{}")
            env = dict(os.environ, XDG_STATE_HOME=temp, PATH=f"{temp}:{os.environ['PATH']}")

            def run(*args, check=True):
                result = subprocess.run([sys.executable, reader, *map(str, args)], env=env, cwd=root,
                                        check=check, capture_output=True, text=True)
                return json.loads(result.stdout) if check else result

            self.assertEqual(run("models"), models)
            scan = run("begin")
            w = scan["window"]
            self.assertEqual(scan["sessions"], 2)
            self.assertEqual(run("children", w, "root")["children"][0]["id"], "child")
            self.assertEqual(run("read", w, "child", "--tool", "m3", 0)["text"], "evidence")
            self.assertNotEqual(run("read", w, "private", check=False).returncode, 0)
            self.assertNotEqual(run("finish", w, "done", check=False).returncode, 0)
            self.assertEqual(run("begin"), scan)
            checker = retained / "package/skills/knowledge-base/scripts/kb.mjs"
            checker.parent.mkdir(parents=True)
            checker.symlink_to(Path(__file__).resolve().parents[1] / "skills/knowledge-base/scripts/kb.mjs")
            subprocess.run(["bun", checker, "init", root / "knowledge"], check=True, capture_output=True)
            self.assertEqual(run("finish", w, "no changes"), {"completed": w})
            self.assertEqual(run("begin")["sessions"], 0)

    def test_failure_retries_same_window_and_checker_gates_checkpoint(self):
        state = sqlite3.connect(":memory:")
        self.addCleanup(state.close)
        state.execute("CREATE TABLE review(finish INTEGER PRIMARY KEY,start INTEGER,sessions TEXT,receipt TEXT)")
        end = review.begin(state, self.db, self.directories, 12)
        self.assertEqual(review.begin(state, self.db, self.directories, 20), end)
        with patch.object(subprocess, "run", side_effect=subprocess.CalledProcessError(1, "check")):
            with self.assertRaises(subprocess.CalledProcessError):
                review.complete(state, end, "write", self.office)
        self.assertEqual(review.begin(state, self.db, self.directories, 20), end)
        with patch.object(subprocess, "run"):
            review.complete(state, end, "write", self.office)
        self.assertEqual(review.begin(state, self.db, self.directories, 20), 20)
        self.assertEqual(review.window(state, 20), (end, []))


if __name__ == "__main__":
    unittest.main()
