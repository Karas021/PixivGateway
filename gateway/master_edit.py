"""母本标签与映射增删：删除/改名的旧项记入 state/discarded.json，供人工复核与追回。

设计要点：
- 母本不再「只读」：只由本模块与 tag_sync.py 写；面板通过 /api/master-tag 发起。
- 丢弃记录用与母本同构的局部 JSON：{"works":{"options":{...}},...,"tagMap":{...}}，
  无时间戳、不表达 rename。规范名丢进 options，映射丢进 tagMap，各自按 cat 分。
- 记录文件只用于人工复核，可能被清理：缺失/空/缺 key 都按空重建；格式错则另存 .bad 后新建空文件。
- 删除作品/角色时母本 membership 保留原映射，并在 master.retained 里标记，
  避免 tag_sync.py apply 时 propagate_deletions 把孤儿 membership 清掉。
- 映射（tagMap）直接写母本，不再走 knowledge_inbox.jsonl：tag_sync 会原样保留并回流 tagMap，
  中转收件箱是多余的；面板绑定/解绑都用 map-add/map-remove，落盘即生效。
"""

from __future__ import annotations

import json
import os
import threading
from pathlib import Path

from . import util

CATS = ("other", "works", "characters")
_lock = threading.Lock()


def _discard_path(state_dir: Path) -> Path:
    return Path(state_dir) / "discarded.json"


def _atomic_write(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(path.name + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n",
                   encoding="utf-8", newline="\n")
    os.replace(str(tmp), str(path))


def _empty_discard() -> dict:
    """空丢弃记录：三类的规范名 options + 三类的映射 tagMap。"""
    out = {c: {"options": {}} for c in CATS}
    out["tagMap"] = {c: {} for c in CATS}
    return out


def load_discard(state_dir: Path) -> tuple[dict, str | None]:
    """读丢弃记录；任何异常都退化为空结构并说明原因，绝不抛给接口。"""
    fresh = _empty_discard()
    path = _discard_path(state_dir)
    if not path.exists():
        return fresh, None
    try:
        text = path.read_text(encoding="utf-8-sig")
    except OSError as e:
        return fresh, f"丢弃记录读取失败（{e}），按空处理"
    if not text.strip():
        _atomic_write(path, fresh)
        return fresh, None
    try:
        raw = json.loads(text)
        if not isinstance(raw, dict):
            raise ValueError("顶层不是对象")
    except (json.JSONDecodeError, ValueError) as e:
        bad = path.with_name(path.name + ".bad")
        n = 1
        while bad.exists():
            bad = path.with_name(path.name + f".bad{n}")
            n += 1
        try:
            os.replace(str(path), str(bad))
        except OSError:
            pass
        _atomic_write(path, fresh)
        return fresh, f"丢弃记录格式错误（{e}）：已另存 {bad.name} 并新建空文件，待人工合并"

    warning = None
    dirty = False
    for cat in CATS:
        node = raw.get(cat)
        if not isinstance(node, dict) or not isinstance(node.get("options"), dict):
            dirty = True
            warning = warning or f"丢弃记录缺少 {cat}.options，已重建该键"
        else:
            fresh[cat]["options"] = dict(node["options"])
    # tagMap 段：老版本 discarded.json 没有它，补空即可（不报错、不另存 .bad）
    raw_map = raw.get("tagMap")
    if not isinstance(raw_map, dict):
        raw_map = {}
        dirty = True
    for cat in CATS:
        table = raw_map.get(cat)
        if isinstance(table, dict):
            fresh["tagMap"][cat] = dict(table)
        elif table is not None:
            warning = warning or f"丢弃记录 tagMap.{cat} 格式错误，已重建该键"
            dirty = True
    if dirty:
        _atomic_write(path, fresh)
    return fresh, warning


def _retained(master: dict, cat: str) -> list[str]:
    node = master.get("retained")
    if not isinstance(node, dict):
        node = {}
        master["retained"] = node
    val = node.get(cat)
    if not isinstance(val, list):
        val = []
        node[cat] = val
    return val


def _normalize_master(master: dict) -> None:
    for cat in CATS:
        node = master.get(cat)
        if not isinstance(node, dict):
            node = {}
            master[cat] = node
        if not isinstance(node.get("options"), dict):
            node["options"] = {}
    if not isinstance(master.get("membership"), dict):
        master["membership"] = {}
    if not isinstance(master.get("tagMap"), dict):
        master["tagMap"] = {}
    if not isinstance(master.get("appends"), dict):
        master["appends"] = {}


def migrate_inbox(state_dir: Path, master_path: Path) -> dict:
    """一次性把 knowledge_inbox.jsonl 未合并的 add 映射并入母本 tagMap。

    历史绑定曾写进收件箱；现在映射直接落母本。启动时把 pending 里仍在白名单的
    映射写进 tagMap（已存在且相同则跳过），逐条标记 mergedAt，避免旧绑定丢失。
    返回 {"migrated": n, "skipped": n, "warning": ...}。
    """
    from . import inbox as _inbox  # 延迟导入，避免模块初始化顺序问题

    result = {"migrated": 0, "skipped": 0, "warning": None}
    state = Path(state_dir)
    pending = _inbox.pending(state)
    if not pending:
        return result
    path = Path(master_path)
    with _lock:
        master = json.loads(path.read_text(encoding="utf-8-sig"))
        _normalize_master(master)
        # 用一份校验视图确认规范名仍是有效白名单项
        from .naming import Master
        view = Master(master)
        changed = False
        for rec in pending:
            if util.s(rec.get("op")) != "add":
                result["skipped"] += 1
                continue
            cat = util.s(rec.get("category")) or "characters"
            pixiv = util.s(rec.get("pixivTag"))
            std = util.s(rec.get("standardTag"))
            table = master["tagMap"].setdefault(cat, {})
            if not pixiv or not std or cat not in CATS or std not in view.options[cat]:
                result["skipped"] += 1
                continue
            if table.get(pixiv) == std:
                result["skipped"] += 1
            else:
                table[pixiv] = std
                result["migrated"] += 1
                changed = True
        if changed:
            _atomic_write(path, master)
    # 标记全部 pending 为已合并（读改写整个 jsonl，保留原始字段）
    merged_at = util.now_iso()
    ipath = _inbox._path(state)
    if ipath.exists():
        try:
            lines = ipath.read_text(encoding="utf-8").splitlines()
            out = []
            for line in lines:
                line = line.strip()
                if not line:
                    continue
                rec = json.loads(line)
                if not rec.get("mergedAt"):
                    rec["mergedAt"] = merged_at
                    changed = True
                out.append(json.dumps(rec, ensure_ascii=False))
            if out:
                tmp = ipath.with_name(ipath.name + ".tmp")
                tmp.write_text("\n".join(out) + "\n", encoding="utf-8", newline="\n")
                os.replace(str(tmp), str(ipath))
        except (OSError, json.JSONDecodeError) as e:
            result["warning"] = f"inbox 迁移后标记 mergedAt 失败：{e}"
    return result


def edit(state_dir: Path, master_path: Path, payload: dict) -> dict:
    """返回 {"ok":..., "op":..., "category":..., "tag":..., "count":..., "warning":...}。"""
    op = util.s(payload.get("op"))
    if op not in ("add", "remove", "rename", "map-add", "map-remove"):
        raise ValueError("op 只能是 add / remove / rename / map-add / map-remove")
    cat = util.s(payload.get("category"))
    if cat not in CATS:
        raise ValueError("category 只能是 other / works / characters")
    tag = util.s(payload.get("tag"))
    if op not in ("map-add", "map-remove") and not tag:
        raise ValueError("tag 不能为空")
    new_tag = util.s(payload.get("newTag"))
    if op == "rename" and not new_tag:
        raise ValueError("rename 需要 newTag")

    with _lock:
        path = Path(master_path)
        master = json.loads(path.read_text(encoding="utf-8-sig"))
        _normalize_master(master)
        discard, warning = load_discard(state_dir)
        options = master[cat]["options"]
        discard_opts = discard[cat]["options"]
        changed_discard = False
        changed_master = False

        if op in ("map-add", "map-remove"):
            # 映射直接改母本 tagMap[cat]：pixivTag→规范名。删除/覆盖的旧映射按 master
            # 同构记进 discarded.tagMap[cat]；若 discarded 已有同名映射则 add 时恢复。
            pixiv = util.s(payload.get("pixivTag"))
            if not pixiv:
                raise ValueError("pixivTag 不能为空")
            table = master["tagMap"].setdefault(cat, {})
            disc_map = discard["tagMap"][cat]
            if op == "map-add":
                std = util.s(payload.get("standardTag"))
                if not std:
                    raise ValueError("standardTag 不能为空")
                if std not in options:
                    raise ValueError(f"规范名「{std}」不在 {cat}.options 白名单里")
                previous = table.get(pixiv)
                if previous == std:
                    if pixiv in disc_map:
                        disc_map.pop(pixiv)
                        changed_discard = True
                    return {"ok": True, "op": op, "category": cat, "tag": pixiv,
                            "standardTag": std, "warning": warning, "unchanged": True}
                if previous is not None:
                    disc_map[pixiv] = previous  # 覆盖：旧映射丢弃
                    changed_discard = True
                elif pixiv in disc_map:
                    disc_map.pop(pixiv)  # 从丢弃恢复，不留丢弃记录
                    changed_discard = True
                table[pixiv] = std
                changed_master = True
            else:  # map-remove
                if pixiv not in table:
                    return {"ok": True, "op": op, "category": cat, "tag": pixiv,
                            "warning": warning, "unchanged": True}
                removed = table.pop(pixiv)
                disc_map[pixiv] = removed
                changed_discard = True
                changed_master = True
            # 映射分支在这里落盘返回，不走下面规范名的 discardedCount 语义
            if changed_discard:
                _atomic_write(_discard_path(state_dir), discard)
            if changed_master:
                _atomic_write(path, master)
            return {"ok": True, "op": op, "category": cat, "tag": pixiv,
                    "standardTag": util.s(payload.get("standardTag")) or None,
                    "count": len(table), "warning": warning}

        elif op == "add":
            restored = discard_opts.pop(tag, None)
            if restored is not None:
                changed_discard = True
                count = restored
            else:
                count = payload.get("count")
                count = int(count) if isinstance(count, (int, float)) and count >= 0 else 1
            if tag in options:
                result_count = options[tag]
            else:
                options[tag] = count
                result_count = count
                changed_master = True
            retained = _retained(master, cat)
            if tag in retained:
                retained.remove(tag)
                changed_master = True
            # 在某作品视图下新增角色：同时把角色归入该作品 membership。
            # 只在 characters 分类、work 确在 works.options 时生效，去重且保序；
            # 这样面板当前作品视图下点 + 新增的角色立刻可见（不会落进未分类）。
            work = util.s(payload.get("work"))
            if cat == "characters" and work:
                works_opts = ((master.get("works") or {}).get("options") or {})
                if work not in works_opts:
                    raise ValueError(f"作品「{work}」不在 works.options 里，无法归入")
                members = master["membership"].setdefault(work, [])
                if not isinstance(members, list):
                    members = master["membership"][work] = []
                if tag not in members:
                    members.append(tag)
                    changed_master = True

        elif op == "remove":
            if tag not in options:
                raise ValueError(f"「{tag}」不在 {cat}.options 里")
            count = options.pop(tag)
            discard_opts[tag] = count
            changed_discard = True
            changed_master = True
            # membership 照原样保留；retained 是给 tag_sync.py 的保留标记（需同步支持才生效）
            retained = _retained(master, cat)
            if tag not in retained:
                retained.append(tag)
                changed_master = True

        else:  # rename
            if tag not in options:
                raise ValueError(f"「{tag}」不在 {cat}.options 里")
            count = options.pop(tag)
            options[new_tag] = count
            discard_opts[tag] = count
            changed_discard = True
            changed_master = True
            # 引用跟着新名字走，避免 tagMap 死映射 / membership 断链
            for w, chars in (master.get("membership") or {}).items():
                if w == tag and cat == "works":
                    master["membership"][new_tag] = chars
                    del master["membership"][w]
                if cat == "characters" and isinstance(chars, list):
                    master["membership"][w] = [new_tag if c == tag else c for c in chars]
            for c, table in (master.get("tagMap") or {}).items():
                if isinstance(table, dict):
                    for k, v in list(table.items()):
                        if v == tag:
                            table[k] = new_tag
            for key, vals in (master.get("appends") or {}).items():
                if key == tag:
                    master["appends"][new_tag] = vals
                    del master["appends"][key]
                elif isinstance(vals, list):
                    master["appends"][key] = [new_tag if v == tag else v for v in vals]

        if not changed_master and not changed_discard:
            return {"ok": True, "op": op, "category": cat, "tag": tag,
                    "count": options.get(tag), "warning": warning, "unchanged": True}
        if changed_discard:
            _atomic_write(_discard_path(state_dir), discard)
        if changed_master:
            _atomic_write(path, master)

        return {"ok": True, "op": op, "category": cat, "tag": tag,
                "newTag": new_tag or None, "count": options.get(tag),
                "discardedCount": count, "warning": warning}
