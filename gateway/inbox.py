"""命名知识收件箱：append-only 的 JSONL，母本只由 tag_sync 合并，本服务从不直写 master.json。"""

from __future__ import annotations

import hashlib
import json
import threading
from pathlib import Path

from . import util

_lock = threading.Lock()


class InboxError(Exception):
    def __init__(self, status: int, code: str, message: str, **extra):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message
        self.extra = extra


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


def view_version(base: str, additions: list[dict]) -> str:
    """母本版本 + inbox 未合并映射的签名，供 /api/master 的 ETag 使用。

    绑定只写 inbox、不改母本文件；若 ETag 只用母本 sha1，inbox 变化后面板带旧
    If-None-Match 会收到 304，永远拉不到 overlay 后的新映射（刷新即丢失）。
    """
    if not additions:
        return base
    sig = "|".join(
        f"{r.get('id')}:{r.get('op')}:{r.get('pixivTag')}:{r.get('standardTag')}:{r.get('category')}"
        for r in additions
    )
    return hashlib.sha1((base + "|" + sig).encode("utf-8")).hexdigest()[:12]


def add(
    state_dir: Path,
    master,
    master_version: str,
    pixiv_tag: str,
    standard_tag: str,
    category: str,
    work_id: str = "",
    overwrite: bool = False,
) -> dict:
    pixiv_tag = util.s(pixiv_tag)
    standard_tag = util.s(standard_tag)
    category = util.s(category) or "characters"
    if not pixiv_tag or not standard_tag:
        raise InboxError(422, "MISSING_FIELD", "pixivTag 与 standardTag 都不能为空")
    if category not in ("works", "characters", "other"):
        raise InboxError(422, "BAD_CATEGORY", "category 只能是 works/characters/other")
    # 同名映射是允许的：面板 autoSelect 只认 tagMap 的「pixivTag→规范名」条目，
    # 名字本身已在白名单、但 tagMap 没有它时，网页上出现该标签不会被自动选中。
    # 记一条「椎名立希→椎名立希」才能让它在作品页被选中（overlay 与 tag_sync 合并都幂等）。

    if standard_tag not in master.all_tags:
        raise InboxError(
            422,
            "UNKNOWN_STANDARD_TAG",
            f"规范名「{standard_tag}」不在母本白名单，请先在母本新增该规范名再映射",
            categoryOptions=sorted(master.options[category])[:20],
        )
    if standard_tag not in master.options[category]:
        raise InboxError(
            422,
            "CATEGORY_MISMATCH",
            f"「{standard_tag}」不在 {category} 分类下",
            actualCategories=[c for c in ("works", "characters", "other")
                              if standard_tag in master.options[c]],
        )

    current = (master.tag_map.get(category) or {}).get(pixiv_tag)
    # overwrite=True：面板「绑定」明确要求覆盖旧映射。inbox 是 append-only，
    # master.overlay_inbox 按记录顺序覆盖同一键，后追加的记录自然生效。
    if not overwrite and current and current != standard_tag:
        raise InboxError(
            409,
            "MAPPING_CONFLICT",
            f"「{pixiv_tag}」已映射到「{current}」，本次是「{standard_tag}」；先确认再改",
            current=current,
            incoming=standard_tag,
        )

    with _lock:
        records = load(state_dir)
        for r in records:
            if r.get("pixivTag") != pixiv_tag or r.get("mergedAt"):
                continue
            if (r.get("standardTag") == standard_tag and r.get("category") == category):
                return {"accepted": False, "duplicate": True, "record": r,
                        "pending": len(pending(state_dir))}
            if not overwrite and r.get("standardTag") != standard_tag:
                # 同一原始 tag 已有另一条待合并映射：不能悄悄并存，否则合并时谁赢说不清
                raise InboxError(
                    409,
                    "PENDING_CONFLICT",
                    f"「{pixiv_tag}」已有一条待合并映射到「{r['standardTag']}」（inbox #{r.get('id')}）",
                    current=r.get("standardTag"),
                    incoming=standard_tag,
                    pendingId=r.get("id"),
                )
        rec = {
            "id": (max((r.get("id", 0) for r in records), default=0) + 1),
            "ts": util.now_iso(),
            "op": "add",
            "pixivTag": pixiv_tag,
            "standardTag": standard_tag,
            "category": category,
            "workId": util.s(work_id),
            "masterVersion": master_version,
            "mergedAt": None,
        }
        path = _path(state_dir)
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        return {"accepted": True, "duplicate": False, "record": rec,
                "pending": len(pending(state_dir))}
