"""母本读取：tag_sync/master.json 是唯一数据源，本服务只读，从不写回。"""

from __future__ import annotations

import copy
import hashlib
import json
import threading
from pathlib import Path

from . import util
from .naming import Master

_lock = threading.Lock()
_cache: dict = {"key": None, "version": "", "data": None, "master": None}


def _load_raw(path: Path) -> tuple[str, dict]:
    raw = path.read_bytes()
    data = json.loads(raw.decode("utf-8-sig"))
    version = hashlib.sha1(raw).hexdigest()[:12]
    return version, data


def current(path: Path) -> tuple[str, dict, Master]:
    """按 mtime 缓存；返回 (版本, 原始数据, 校验视图)。"""
    if not path.exists():
        raise FileNotFoundError(f"母本不存在：{path}")
    key = (str(path), path.stat().st_mtime_ns)
    with _lock:
        if _cache["key"] != key:
            version, data = _load_raw(path)
            _cache.update(key=key, version=version, data=data, master=Master(data))
        return _cache["version"], _cache["data"], _cache["master"]


def overlay_inbox(data: dict, additions: list[dict]) -> dict:
    """把 inbox 未合并的映射叠加成虚拟视图（母本文件本身不动）。"""
    if not additions:
        return data
    view = copy.deepcopy(data)
    tag_map = view.setdefault("tagMap", {})
    for item in additions:
        if item.get("op") != "add":
            continue
        cat = item.get("category") or "characters"
        tag_map.setdefault(cat, {})[item["pixivTag"]] = item["standardTag"]
    return view
