"""规范文件名复核：复刻 PixivManager/FileNameParser 的按位置解析规则，外加白名单与 appends 校验。

约定格式：作品tag,角色tag…,作者ID,作者名,作品ID_p页码.扩展名
末段向前固定：末段=作品ID_p页码（动图为 作品ID_ugoira，无页码），倒数第2段=作者名，
倒数第3段=作者ID（纯数字），其前全部为 tags（作品在前、角色在后）。
"""

from __future__ import annotations

import re

SEP = ","
ALLOWED_EXTS = {"jpg", "png", "gif", "jpeg"}
ILLEGAL_CHARS = set('\\/:*?"<>|')
RESERVED_NAMES = {
    "CON", "PRN", "AUX", "NUL",
    *(f"COM{i}" for i in range(1, 10)),
    *(f"LPT{i}" for i in range(1, 10)),
}
TAIL_ILLUST = re.compile(r"^\d+_p\d+$")
TAIL_UGOIRA = re.compile(r"^\d+_ugoira$")
PAGE_TOKEN = re.compile(r"_p(\d+)(\.[^.]+)$")
UGOIRA_TOKEN = re.compile(r"_ugoira(\.[^.]+)$")

MAX_NAME_LEN = 200


class Master:
    """母本的校验视图：白名单集合 + membership 反查 + appends。"""

    def __init__(self, data: dict):
        self.data = data or {}
        self.options = {
            cat: set(((self.data.get(cat) or {}).get("options") or {}).keys())
            for cat in ("other", "works", "characters")
        }
        self.all_tags = set().union(*self.options.values())
        self.membership = self.data.get("membership") or {}
        self.appends = {
            str(k): [str(x) for x in (v or [])]
            for k, v in (self.data.get("appends") or {}).items()
        }
        self.tag_map = self.data.get("tagMap") or {}
        self.char_to_works: dict[str, set[str]] = {}
        for work, chars in self.membership.items():
            for c in chars or []:
                self.char_to_works.setdefault(str(c), set()).add(str(work))


def _special_name_issues(filename: str) -> list[str]:
    issues = []
    if filename.startswith(" ") or filename.endswith(" "):
        issues.append("文件名首尾有空格")
    if ",," in filename:
        issues.append("存在连续逗号")
    if re.search(r",\.[^.]+$", filename):
        issues.append("末段逗号紧贴扩展名")
    if any(ch in ILLEGAL_CHARS for ch in filename):
        issues.append("含 Windows 非法字符 \\ / : * ? \" < > |")
    stem = filename.rsplit(".", 1)[0]
    if stem.split(SEP)[-1].strip(" .") != stem.split(SEP)[-1]:
        issues.append("文件名段以空格或点结尾")
    return issues


def parse_name(filename: str) -> dict:
    """按位置解析；返回结构字段 + 错误/警告（不含白名单校验）。"""
    out = {
        "filename": filename,
        "ext": "",
        "tags": [],
        "author_id": None,
        "author_name": None,
        "work_id": None,
        "page": None,
        "ugoira": False,
        "errors": [],
        "warnings": [],
    }
    for msg in _special_name_issues(filename):
        out["warnings"].append({"code": "SPECIAL_NAME", "message": msg})

    if len(filename) > MAX_NAME_LEN:
        out["errors"].append({
            "code": "TOO_LONG",
            "message": f"文件名 {len(filename)} 字符，超过 {MAX_NAME_LEN}",
        })

    if "." not in filename:
        out["errors"].append({"code": "BAD_EXT", "message": "文件名没有扩展名"})
        return out
    stem, ext = filename.rsplit(".", 1)
    out["ext"] = ext.lower()
    if out["ext"] not in ALLOWED_EXTS:
        out["errors"].append({
            "code": "BAD_EXT",
            "message": f"扩展名 .{ext} 不在 PixivManager 白名单（jpg/png/gif/jpeg）；"
                       "动图请出 gif 或 APNG 存 .png",
        })
        return out

    segs = [s for s in stem.split(SEP) if s != ""]

    if not segs:
        out["errors"].append({"code": "EMPTY", "message": "文件名为空"})
        return out

    tail = segs[-1]
    if TAIL_UGOIRA.match(tail):
        out["ugoira"] = True
        out["work_id"] = tail.split("_")[0]
    elif TAIL_ILLUST.match(tail):
        out["work_id"] = tail.split("_")[0]
        out["page"] = tail.split("_p")[1]
    else:
        out["errors"].append({
            "code": "INVALID_WORK_ID",
            "message": f"末段「{tail}」不是 作品ID_p页码 或 作品ID_ugoira",
        })

    n = len(segs)
    if n >= 3:
        author_id_seg, author_name_seg = segs[n - 3], segs[n - 2]
        if re.fullmatch(r"\d+", author_id_seg):
            out["author_id"] = author_id_seg
            out["author_name"] = author_name_seg
            out["tags"] = segs[: n - 3]
        elif re.match(r"^\d+.+$", author_name_seg):
            out["warnings"].append({
                "code": "AUTHOR_ID_NAME_MERGED",
                "message": "作者ID与作者名未用逗号分隔",
            })
            out["author_id"] = re.match(r"^(\d+)", author_name_seg).group(1)
            out["author_name"] = re.sub(r"^\d+", "", author_name_seg)
            out["tags"] = segs[: n - 2]
        else:
            out["warnings"].append({
                "code": "MISSING_AUTHOR_INFO",
                "message": "倒数第3段不是纯数字作者ID，按缺作者信息处理",
            })
            out["author_name"] = author_name_seg
            out["tags"] = segs[: n - 2]
    elif n == 2:
        out["warnings"].append({
            "code": "MISSING_AUTHOR_INFO",
            "message": "只有 作者名+作品ID_p页码，缺作者ID",
        })
        out["author_name"] = segs[0]
    else:
        out["warnings"].append({
            "code": "MISSING_AUTHOR_INFO",
            "message": "只有 作品ID_p页码（原名兜底），缺作者与 tags",
        })

    if any(re.fullmatch(r"\d+", t) for t in out["tags"]):
        out["warnings"].append({
            "code": "MULTI_AUTHOR_ID",
            "message": "tags 区出现纯数字段，疑似多余作者ID",
        })

    aid = out["author_id"]
    if aid and (len(aid) <= 3 or len(aid) >= 12):
        out["warnings"].append({
            "code": "SPECIAL_AUTHOR_ID",
            "message": f"作者ID 长度异常（{len(aid)} 位）",
        })
    return out


def _fix_block(tags: list[str], key: str, vals: list[str]) -> list[str]:
    """把 vals 按顺序整块放到 key 之前（缺的补上、已有的不重复）。"""
    if key not in tags:
        return tags
    group = set(vals) | {key}
    idxs = [i for i, t in enumerate(tags) if t in group]
    keep = [t for i, t in enumerate(tags) if i not in set(idxs)]
    pos = len([i for i in range(min(idxs)) if i not in set(idxs)])
    block = [v for v in vals if v != key] + [key]
    return keep[:pos] + block + keep[pos:]


def validate(filename: str, master: Master, library_path: str | None = None) -> dict:
    """完整复核：位置解析 + 白名单 + appends + 与母本一致性；返回可回执的结果。"""
    parsed = parse_name(filename)
    errors = list(parsed["errors"])
    warnings = list(parsed["warnings"])
    tags: list[str] = parsed["tags"]

    if library_path and parsed["ext"]:
        total = len(library_path.rstrip("\\/")) + 1 + len(filename)
        if total > 250:
            warnings.append({
                "code": "PATH_TOO_LONG",
                "message": f"落库全路径 {total} 字符，接近 Windows 260 上限",
            })

    unknown = [t for t in tags if t not in master.all_tags]
    for t in unknown:
        errors.append({
            "code": "UNKNOWN_TAG",
            "message": f"「{t}」不在当前白名单（other/works/characters 的 options 里都没有）",
        })

    for key, vals in master.appends.items():
        if key not in tags:
            continue
        missing = [v for v in vals if v not in tags]
        if missing:
            errors.append({
                "code": "APPEND_MISSING",
                "message": f"「{key}」要求同时出现 {'、'.join(missing)}",
            })
        else:
            idx = [tags.index(v) for v in vals] + [tags.index(key)]
            if idx != sorted(idx) or max(idx[:-1], default=-1) > idx[-1]:
                errors.append({
                    "code": "APPEND_ORDER",
                    "message": f"「{'、'.join(vals)}」必须都排在「{key}」之前",
                })

    known_chars = [t for t in tags if t in master.char_to_works]
    if known_chars:
        present_works = set(tags) & master.options["works"]
        dangling = [c for c in known_chars if not (master.char_to_works[c] & present_works)]
        if dangling and present_works:
            warnings.append({
                "code": "CHARACTER_WITHOUT_WORK",
                "message": f"{'、'.join(dangling)} 所属作品未出现在标签里",
            })

    work_idx = [i for i, t in enumerate(tags) if t in master.options["works"]]
    char_idx = [i for i, t in enumerate(tags) if t in master.options["characters"]]
    if work_idx and char_idx and max(work_idx) > min(char_idx):
        warnings.append({
            "code": "ORDER_INVERTED",
            "message": "tag 顺序建议 作品在前、角色在后",
        })

    suggested = None
    if errors and not parsed["errors"]:
        fixed = [t for t in tags if t not in unknown]
        for key, vals in master.appends.items():
            if key in fixed:
                fixed = _fix_block(fixed, key, vals)
        if fixed != tags:
            tail = SEP.join(
                [x for x in (
                    *fixed,
                    parsed["author_id"] or "",
                    parsed["author_name"] or "",
                    (f"{parsed['work_id']}_ugoira" if parsed["ugoira"]
                     else f"{parsed['work_id']}_p{parsed['page']}"),
                ) if x != ""]
            )
            suggested = f"{tail}.{parsed['ext']}"

    return {
        "ok": not errors,
        "errors": errors,
        "warnings": warnings,
        "suggested": suggested,
        "parsed": {
            "workId": parsed["work_id"],
            "page": parsed["page"],
            "ugoira": parsed["ugoira"],
            "authorId": parsed["author_id"],
            "authorName": parsed["author_name"],
            "tags": tags,
            "ext": parsed["ext"],
        },
    }


def fallback_name(work_id: str, page: int | None, ext: str) -> str:
    """无文件名时的兜底：pixiv 原名形态，PixivManager 解析为「缺作者」WARNING，可当待补名清单。"""
    if page is None:
        return f"{work_id}_ugoira.{ext}"
    return f"{work_id}_p{page}.{ext}"


def page_variant(filename: str, page: int) -> str:
    """把给定文件名里的 _pN 换成目标页；动图名原样返回。"""
    m = PAGE_TOKEN.search(filename)
    if m:
        return filename[: m.start()] + f"_p{page}" + m.group(2)
    return filename


def ugoira_variant(filename: str, ext: str) -> str:
    if UGOIRA_TOKEN.search(filename):
        return UGOIRA_TOKEN.sub(f"_ugoira.{ext}", filename)
    m = PAGE_TOKEN.search(filename)
    if m:
        return filename[: m.start()] + f"_ugoira.{ext}"
    stem = filename.rsplit(".", 1)[0]
    return f"{stem}_ugoira.{ext}"
