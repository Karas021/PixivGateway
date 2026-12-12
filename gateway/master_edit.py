"""母本标签增删：删除/改名的旧标签记入 state/discarded.json，供人工复核与追回。

设计要点：
- 母本不再「只读」：只由本模块与 tag_sync.py 写；面板通过 /api/master-tag 发起。
- 丢弃记录用与母本同构的局部 JSON：{"works":{"options":{...}}, ...}，无时间戳、不表达 rename。
- 记录文件只用于人工复核，可能被清理：缺失/空/缺 key 都按空重建；格式错则另存 .bad 后新建空文件。
- 删除作品/角色时母本 membership 保留原映射，并在 master.retained 里标记，
  避免 tag_sync.py apply 时 propagate_deletions 把孤儿 membership 清掉。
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


def load_discard(state_dir: Path) -> tuple[dict, str | None]:
    """读丢弃记录；任何异常都退化为空结构并说明原因，绝不抛给接口。"""
    fresh = {c: {"options": {}} for c in CATS}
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
            raw[cat] = {"options": {}}
            dirty = True
            warning = warning or f"丢弃记录缺少 {cat}.options，已重建该键"
        else:
            fresh[cat]["options"] = dict(node["options"])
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


def edit(state_dir: Path, master_path: Path, payload: dict) -> dict:
    """返回 {"ok":..., "op":..., "category":..., "tag":..., "count":..., "warning":...}。"""
    op = util.s(payload.get("op"))
    if op not in ("add", "remove", "rename"):
        raise ValueError("op 只能是 add / remove / rename")
    cat = util.s(payload.get("category"))
    if cat not in CATS:
        raise ValueError("category 只能是 other / works / characters")
    tag = util.s(payload.get("tag"))
    if not tag:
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

        if op == "add":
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
