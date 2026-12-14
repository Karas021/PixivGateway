"""历史映射收件箱（已停用写入）：仅保留读接口供 master_edit.migrate_inbox 一次性迁移。

映射现在直接写母本 tagMap（POST /api/master-tag 的 map-add/map-remove），不再追加 JSONL。
本模块只负责读取 pending 记录并标记 mergedAt；add/view_version 已废弃删除。
"""

from __future__ import annotations

import json
from pathlib import Path


def _path(state_dir: Path) -> Path:
    return state_dir / "knowledge_inbox.jsonl"


def load(state_dir: Path) -> list[dict]:
    path = _path(state_dir)
    if not path.exists():
        return []
    out = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        try:
            out.append(json.loads(line))
        except json.JSONDecodeError:
            continue
    return out


def pending(state_dir: Path) -> list[dict]:
    return [r for r in load(state_dir) if not r.get("mergedAt")]
