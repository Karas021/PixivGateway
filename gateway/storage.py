"""库存视图：本服务 ledger（下过的）+ PixivManager 索引（历史库），只读合并。"""

from __future__ import annotations

import datetime
import json
import threading
from pathlib import Path

from . import util

_lock = threading.Lock()
_index_cache: dict = {"sig": None, "works": {}, "files": [], "as_of": ""}


def _ledger_path(state_dir: Path) -> Path:
    return state_dir / "ledger.json"


def load_ledger(state_dir: Path) -> dict:
    return util.read_json(_ledger_path(state_dir), {})


def record(state_dir: Path, work_id: str, pages: list[int], files: list[str]) -> dict:
    with _lock:
        data = load_ledger(state_dir)
        entry = data.setdefault(str(work_id), {"pages": [], "files": [], "at": ""})
        entry["pages"] = sorted(set(entry.get("pages") or []) | set(int(p) for p in pages))
        known = set(entry.get("files") or [])
        entry["files"] = sorted(known | set(files))
        entry["at"] = util.now_iso()
        util.write_json(_ledger_path(state_dir), data)
        return entry


def _page_from_name(name: str, work_id: str) -> int | None:
    import re

    wid = re.escape(str(work_id))
    m = re.search(rf"(?:^|,){wid}_p(\d+)\.[^.]+$", name)
    if m:
        return int(m.group(1))
    if re.search(rf"(?:^|,){wid}_ugoira\.[^.]+$", name):
        return 0
    return None


def forget_pages(state_dir: Path, work_id: str, pages: list[int]) -> None:
    """台账里记着「下过」，但图库里的文件已经不在了：把这几页从台账抹掉，避免一直跳过。"""
    drop = {int(p) for p in pages}
    if not drop:
        return
    with _lock:
        data = load_ledger(state_dir)
        entry = data.get(str(work_id))
        if not entry:
            return
        entry["pages"] = [p for p in (entry.get("pages") or []) if int(p) not in drop]
        entry["files"] = [f for f in (entry.get("files") or [])
                          if _page_from_name(f, work_id) not in drop]
        if not entry["pages"] and not entry["files"]:
            data.pop(str(work_id), None)
        util.write_json(_ledger_path(state_dir), data)


def rename_recorded(state_dir: Path, work_id: str, old_name: str, new_name: str) -> None:
    """改名后同步 ledger 里记录的文件名（旧名移除，新名补上）。"""
    with _lock:
        data = load_ledger(state_dir)
        entry = data.get(str(work_id))
        if not entry:
            return
        files = [f for f in (entry.get("files") or []) if f != old_name]
        if new_name not in files:
            files.append(new_name)
        entry["files"] = sorted(set(files))
        entry["at"] = util.now_iso()
        util.write_json(_ledger_path(state_dir), data)


def _expand_index_paths(index_paths: list[Path]) -> list[Path]:
    """配置里给目录就展开成 index_*.json，给文件就用文件本身；去重保序。"""
    out, seen = [], set()
    for raw in index_paths or []:
        path = Path(raw)
        if path.is_dir():
            candidates = [p for p in sorted(path.glob("index_*.json"))
                          if "test" not in p.name.lower()]
        elif path.is_file():
            candidates = [path]
        else:
            candidates = []
        for p in candidates:
            key = str(p.resolve()).lower()
            if key in seen:
                continue
            seen.add(key)
            out.append(p)
    return out


def _index_pages(index_paths: list[Path]) -> tuple[dict[str, set[int]], list[str]]:
    """索引文件可能几十 MB，按 (名字, mtime, size) 缓存，图库没变就不重复解析。"""
    paths = _expand_index_paths(index_paths)
    if not paths:
        return {}, []
    sig = tuple((p.name, p.stat().st_mtime_ns, p.stat().st_size) for p in paths)
    with _lock:
        if _index_cache["sig"] == sig:
            return _index_cache["works"], _index_cache["files"]

    works: dict[str, set[int]] = {}
    used = []
    as_of = ""
    for path, (_, mtime_ns, _) in zip(paths, sig):
        try:
            records = json.loads(path.read_text(encoding="utf-8-sig"))
        except Exception:
            continue
        used.append(path.name)
        as_of = max(as_of, datetime.datetime.fromtimestamp(
            mtime_ns / 1e9).astimezone().isoformat(timespec="seconds"))
        for r in records or []:
            r = r or {}
            wid = util.s(r.get("workId"))
            if not wid.isdigit():
                continue
            pages = works.setdefault(wid, set())
            page = util.s(r.get("pageNo"))
            if page.isdigit():
                pages.add(int(page))
            elif r.get("isUgoira"):
                pages.add(0)

    with _lock:
        _index_cache.update(sig=sig, works=works, files=used, as_of=as_of)
    return works, used


def snapshot(state_dir: Path, index_paths: list[Path]) -> dict:
    ledger = load_ledger(state_dir)
    merged: dict[str, set[int]] = {}
    from_ledger = 0
    for wid, entry in ledger.items():
        pages = {int(p) for p in (entry.get("pages") or [])}
        if pages:
            merged.setdefault(str(wid), set()).update(pages)
            from_ledger += len(pages)
    index_works, used_indexes = _index_pages(index_paths)
    for wid, pages in index_works.items():
        merged.setdefault(str(wid), set()).update(pages)
    as_of = _index_cache["as_of"] or util.now_iso()

    return {
        "asOf": as_of,
        "generatedAt": util.now_iso(),
        "works": {k: sorted(v) for k, v in sorted(merged.items(), key=lambda kv: kv[0])},
        "sources": {
            "ledger": {"works": len(ledger), "pages": from_ledger},
            "indexes": used_indexes,
        },
    }
