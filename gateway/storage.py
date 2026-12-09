"""库存视图：本服务 ledger（下过的）+ PixivManager 索引（历史库），只读合并。"""

from __future__ import annotations

import json
import threading
from pathlib import Path

from . import util

_lock = threading.Lock()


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


def _index_pages(indexes_dir: Path) -> tuple[dict[str, set[int]], list[str]]:
    works: dict[str, set[int]] = {}
    used = []
    if not indexes_dir.exists():
        return works, used
    for path in sorted(indexes_dir.glob("index_*.json")):
        if "test" in path.name.lower():
            continue
        try:
            records = json.loads(path.read_text(encoding="utf-8-sig"))
        except Exception:
            continue
        used.append(path.name)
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
    return works, used


def snapshot(state_dir: Path, indexes_dir: Path) -> dict:
    ledger = load_ledger(state_dir)
    merged: dict[str, set[int]] = {}
    from_ledger = 0
    for wid, entry in ledger.items():
        pages = {int(p) for p in (entry.get("pages") or [])}
        if pages:
            merged.setdefault(str(wid), set()).update(pages)
            from_ledger += len(pages)
    index_works, used_indexes = _index_pages(indexes_dir)
    for wid, pages in index_works.items():
        merged.setdefault(str(wid), set()).update(pages)

    as_of_candidates = [Path(indexes_dir / n).stat().st_mtime for n in used_indexes] if used_indexes else []
    if as_of_candidates:
        import datetime

        latest = max(as_of_candidates)
        as_of = datetime.datetime.fromtimestamp(latest).astimezone().isoformat(timespec="seconds")
    else:
        as_of = util.now_iso()

    return {
        "asOf": as_of,
        "generatedAt": util.now_iso(),
        "works": {k: sorted(v) for k, v in sorted(merged.items(), key=lambda kv: kv[0])},
        "sources": {
            "ledger": {"works": len(ledger), "pages": from_ledger},
            "indexes": used_indexes,
        },
    }
