"""命名复核自检：python selftest.py（标准库 unittest，无第三方依赖）。

这些用例是「规则与 PixivManager/FileNameParser 同语义」的锚点；改 naming.py 先跑一遍。
"""

from __future__ import annotations

import unittest

from gateway import config, master, naming

CFG = config.load()
_, _, MASTER = master.current(CFG.master_path)
LIB = r"E:\Pic\作品,角色,id作者Tag"


def codes(result: dict) -> list[str]:
    return [e["code"] for e in result["errors"]]


def warns(result: dict) -> list[str]:
    return [w["code"] for w in result["warnings"]]


class NamingTest(unittest.TestCase):
    def test_valid(self):
        r = naming.validate("BangDream,Mygo,若叶睦,1234567,作者名,1329834_p0.png", MASTER, LIB)
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["parsed"]["workId"], "1329834")
        self.assertEqual(r["parsed"]["page"], "0")
        self.assertEqual(r["parsed"]["authorId"], "1234567")

    def test_unknown_tag(self):
        r = naming.validate("不存在的标签,1234567,作者名,1329834_p1.jpg", MASTER, LIB)
        self.assertIn("UNKNOWN_TAG", codes(r))
        self.assertEqual(r["suggested"], "1234567,作者名,1329834_p1.jpg")

    def test_append_missing_and_order(self):
        missing = naming.validate("Mygo,若叶睦,1234567,作者名,1329834_p0.png", MASTER, LIB)
        self.assertIn("APPEND_MISSING", codes(missing))
        self.assertTrue(missing["suggested"].startswith("BangDream,Mygo"))

        wrong_order = naming.validate("Mygo,BangDream,若叶睦,1234567,作者名,1329834_p0.png",
                                      MASTER, LIB)
        self.assertIn("APPEND_ORDER", codes(wrong_order))
        self.assertTrue(wrong_order["suggested"].startswith("BangDream,Mygo"))

    def test_fallback_name_is_parseable(self):
        r = naming.validate(naming.fallback_name("1329834", 0, "png"), MASTER, LIB)
        self.assertTrue(r["ok"], r)
        self.assertIn("MISSING_AUTHOR_INFO", warns(r))

    def test_bad_ext_and_ugoira(self):
        self.assertIn("BAD_EXT",
                      codes(naming.validate("BangDream,Mygo,1,作,1329834_p0.mp4", MASTER, LIB)))
        ok = naming.validate("BangDream,Mygo,若叶睦,1234567,作者名,1329834_ugoira.gif", MASTER, LIB)
        self.assertTrue(ok["ok"], ok)
        self.assertTrue(ok["parsed"]["ugoira"])

    def test_page_and_ugoira_variants(self):
        self.assertEqual(naming.page_variant("a,b,c,d,123_p0.png", 3), "a,b,c,d,123_p3.png")
        self.assertEqual(naming.ugoira_variant("a,b,c,d,123_p0.png", "gif"), "a,b,c,d,123_ugoira.gif")


class JobDupeTest(unittest.TestCase):
    """离线队列 clientId 幂等：同一 clientId 重发返回原 job，不新建任务。"""

    def test_client_id_dedupe(self):
        import copy
        import tempfile
        from pathlib import Path

        from gateway import jobs

        with tempfile.TemporaryDirectory() as d:
            cfg = copy.copy(CFG)  # 沿用完整配置（Pixiv/Aria2 所需键齐全），只替换状态/图库路径
            cfg.state_dir = Path(d)
            cfg.libraries = {"main": Path(d) / "lib"}
            cfg.default_library = "main"
            cfg.library_path = lambda key: cfg.libraries.get(key)
            store = jobs.JobStore(cfg)
            payload = {"workId": "1329834", "filename": "", "clientId": "offline-1"}
            first = store.submit(payload, MASTER)
            self.assertTrue(first["ok"])
            self.assertNotIn("dupe", first)
            second = store.submit(payload, MASTER)
            self.assertTrue(second.get("dupe"))
            self.assertEqual(second["job"]["id"], first["job"]["id"])
            self.assertEqual(len(store.jobs), 1)


class MasterMapTest(unittest.TestCase):
    """映射直接写母本 tagMap；删除/覆盖的旧映射按 master 格式记入 discarded.tagMap。"""

    def setUp(self):
        import shutil
        import tempfile
        from pathlib import Path

        from gateway import master_edit

        self.me = master_edit
        self.tmp = tempfile.TemporaryDirectory()
        self.state = Path(self.tmp.name) / "state"
        self.state.mkdir()
        self.master_path = Path(self.tmp.name) / "master.json"
        shutil.copy(CFG.master_path, self.master_path)
        self.cat = "characters"
        self.names = list((MASTER.data[self.cat]["options"]).keys())

    def tearDown(self):
        self.tmp.cleanup()

    def _add(self, pixiv, std):
        return self.me.edit(self.state, self.master_path, {
            "op": "map-add", "category": self.cat, "pixivTag": pixiv, "standardTag": std,
        })

    def _remove(self, pixiv):
        return self.me.edit(self.state, self.master_path, {
            "op": "map-remove", "category": self.cat, "pixivTag": pixiv,
        })

    def _table(self):
        return master.current(self.master_path)[1]["tagMap"][self.cat]

    def _discard_map(self):
        import json

        return json.loads((self.state / "discarded.json").read_text(encoding="utf-8"))["tagMap"][self.cat]

    def test_identity_allowed_whitelist_enforced(self):
        name = self.names[0]
        self.assertTrue(self._add("identity_test", name)["ok"])
        self.assertEqual(self._table()["identity_test"], name)  # 同名映射允许
        with self.assertRaises(ValueError):
            self._add("bad", "__not_in_whitelist__")

    def test_overwrite_remove_restore(self):
        a, b = self.names[0], self.names[1]
        self._add("__pgtag__", a)
        self._add("__pgtag__", b)  # 覆盖：旧值进 discarded
        self.assertEqual(self._discard_map()["__pgtag__"], a)
        self.assertEqual(self._table()["__pgtag__"], b)
        self._remove("__pgtag__")  # 删除：现值进 discarded
        self.assertEqual(self._discard_map()["__pgtag__"], b)
        self.assertNotIn("__pgtag__", self._table())
        self._add("__pgtag__", b)  # 恢复：discarded 清掉
        self.assertNotIn("__pgtag__", self._discard_map())

    def test_add_character_into_work_membership(self):
        works = list((MASTER.data["works"]["options"]).keys())
        work = works[0]
        name = "__新增角色__"
        out = self.me.edit(self.state, self.master_path, {
            "op": "add", "category": "characters", "tag": name, "work": work,
        })
        self.assertTrue(out["ok"])
        m = master.current(self.master_path)[1]
        self.assertIn(name, m["characters"]["options"])
        self.assertIn(name, m["membership"][work])
        # 重复加不重复
        self.me.edit(self.state, self.master_path, {
            "op": "add", "category": "characters", "tag": name, "work": work,
        })
        self.assertEqual(master.current(self.master_path)[1]["membership"][work].count(name), 1)
        # 不带 work 的新增不写 membership
        name2 = "__无归属角色__"
        self.me.edit(self.state, self.master_path, {
            "op": "add", "category": "characters", "tag": name2,
        })
        m2 = master.current(self.master_path)[1]
        self.assertTrue(all(name2 not in v for v in m2["membership"].values()))
        # 非法 work 被拒
        with self.assertRaises(ValueError):
            self.me.edit(self.state, self.master_path, {
                "op": "add", "category": "characters", "tag": "x", "work": "__不存在作品__",
            })


class InboxMigrationTest(unittest.TestCase):
    """历史 inbox 的映射要一次性并入母本 tagMap，避免旧绑定丢失。"""

    def test_migrate_pending_adds(self):
        import json
        import shutil
        import tempfile
        from pathlib import Path

        from gateway import inbox, master_edit

        with tempfile.TemporaryDirectory() as d:
            state = Path(d) / "state"
            state.mkdir()
            mp = Path(d) / "master.json"
            shutil.copy(CFG.master_path, mp)
            std = list(MASTER.data["characters"]["options"].keys())[0]
            rec = {"id": 1, "op": "add", "pixivTag": "__migrate_key__",
                   "standardTag": std, "category": "characters",
                   "workId": "", "masterVersion": "v1", "mergedAt": None}
            (state / "knowledge_inbox.jsonl").write_text(
                json.dumps(rec, ensure_ascii=False) + "\n", encoding="utf-8")
            out = master_edit.migrate_inbox(state, mp)
            self.assertEqual(out["migrated"], 1)
            self.assertEqual(master.current(mp)[1]["tagMap"]["characters"]["__migrate_key__"], std)
            self.assertEqual(len(inbox.pending(state)), 0)


if __name__ == "__main__":
    unittest.main(verbosity=2)
