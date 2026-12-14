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


class InboxIdentityTest(unittest.TestCase):
    """同名映射要能写：名字已在白名单、但 tagMap 没有它时，作品页无法自动选中。"""

    def test_identity_mapping_accepted(self):
        import tempfile
        from pathlib import Path

        from gateway import inbox

        cat = "characters"
        names = list(((MASTER.data.get(cat) or {}).get("options") or {}).keys())
        self.assertGreaterEqual(len(names), 1)
        name = names[0]
        with tempfile.TemporaryDirectory() as d:
            state = Path(d)
            out = inbox.add(state, MASTER, "v1", name, name, cat)
            self.assertTrue(out["accepted"])
            view = master.overlay_inbox(MASTER.data, inbox.load(state))
            self.assertEqual(view["tagMap"][cat][name], name)

    def test_identity_still_checks_whitelist(self):
        import tempfile
        from pathlib import Path

        from gateway import inbox

        fake = "__not_in_whitelist__"
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(inbox.InboxError) as ctx:
                inbox.add(Path(d), MASTER, "v1", fake, fake, "characters")
            self.assertEqual(ctx.exception.code, "UNKNOWN_STANDARD_TAG")


class InboxViewVersionTest(unittest.TestCase):
    """ETag 必须纳入 inbox：绑定写 inbox 不改母本，版本也要变，否则面板 304 拉不到新映射。"""

    def test_version_changes_with_pending(self):
        from gateway import inbox

        self.assertEqual(inbox.view_version("base", []), "base")
        a = [{"id": 1, "op": "add", "pixivTag": "x", "standardTag": "X", "category": "other"}]
        b = [{"id": 2, "op": "add", "pixivTag": "y", "standardTag": "Y", "category": "other"}]
        v1 = inbox.view_version("base", a)
        self.assertNotEqual(v1, "base")
        self.assertEqual(v1, inbox.view_version("base", a))  # 同内容稳定
        self.assertNotEqual(v1, inbox.view_version("base", a + b))  # 新增映射要变


class InboxOverwriteTest(unittest.TestCase):
    """面板「绑定」覆盖已有映射：append-only inbox 靠后写覆盖，overlay 里应看到新目标。"""

    def test_overwrite_existing_mapping(self):
        import tempfile
        from pathlib import Path

        from gateway import inbox

        cat = "other"
        names = list(((MASTER.data.get(cat) or {}).get("options") or {}).keys())
        self.assertGreaterEqual(len(names), 2)
        key = "__selftest_page_tag__"
        with tempfile.TemporaryDirectory() as d:
            state = Path(d)
            first = inbox.add(state, MASTER, "v1", key, names[0], cat)
            self.assertTrue(first["accepted"])
            with self.assertRaises(inbox.InboxError) as ctx:
                inbox.add(state, MASTER, "v1", key, names[1], cat)
            self.assertEqual(ctx.exception.status, 409)
            forced = inbox.add(state, MASTER, "v1", key, names[1], cat, overwrite=True)
            self.assertTrue(forced["accepted"])
            view = master.overlay_inbox(MASTER.data, inbox.load(state))
            self.assertEqual(view["tagMap"][cat][key], names[1])


if __name__ == "__main__":
    unittest.main(verbosity=2)
