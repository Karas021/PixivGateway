"""下载任务：解析 → 入 aria2 → 轮询 → 动图转码 → 落库 → 记 ledger。

任务状态全部在内存 + state/jobs.json 落盘，aria2 只是执行器，不做状态源。
"""

from __future__ import annotations

import os
import re
import shutil
import struct
import subprocess
import threading
import traceback
import time
import zipfile
import zlib
from pathlib import Path

from . import naming, storage, util
from .aria2 import Aria2, Aria2Error
from .pixiv import Pixiv, PixivError


def _png_chunk(tag: bytes, payload: bytes) -> bytes:
    return (struct.pack(">I", len(payload)) + tag + payload
            + struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF))


def _write_apng(path: Path, frames: list, delays: list) -> None:
    """自己拼 APNG 容器，不用 Pillow 的 save_all。

    原因：Pillow 的 APNG 写入会把「完全相同」的相邻帧合并成「一帧 + 累加延时」，
    静态停留多的动图会从 133 帧掉到 20 来帧（播放没错，但帧数、逐帧延时都不再是原始值）。
    这里每帧都写完整的 pal8 帧 + 各自的 fcTL 延时，帧数与原 zip 一致。
    """
    first = frames[0]
    width, height = first.size
    palette = first.getpalette("RGB") or []
    palette += [0] * (768 - len(palette))

    out = bytearray(b"\x89PNG\r\n\x1a\n")
    out += _png_chunk(b"IHDR", struct.pack(">IIBBBBB", width, height, 8, 3, 0, 0, 0))
    out += _png_chunk(b"PLTE", bytes(palette[:768]))
    out += _png_chunk(b"acTL", struct.pack(">II", len(frames), 0))  # 0 = 无限循环

    seq = 0
    for index, (img, delay) in enumerate(zip(frames, delays)):
        delay = max(int(delay), 10)
        fctl = struct.pack(">IIIIIHHBB", seq, width, height, 0, 0, delay, 1000, 0, 0)
        out += _png_chunk(b"fcTL", fctl)
        seq += 1

        buf = img.tobytes()
        raw = b"".join(b"\x00" + buf[y * width:(y + 1) * width] for y in range(height))
        data = zlib.compress(raw, 9)
        if index == 0:
            out += _png_chunk(b"IDAT", data)
        else:
            out += _png_chunk(b"fdAT", struct.pack(">I", seq) + data)
            seq += 1
    out += _png_chunk(b"IEND", b"")
    path.write_bytes(bytes(out))


class JobStore:
    def __init__(self, cfg):
        self.cfg = cfg
        self.path = cfg.state_dir / "jobs.json"
        self.lock = threading.RLock()
        self.jobs: dict[str, dict] = util.read_json(self.path, {})
        self.pixiv = Pixiv(cfg)
        self.aria2 = Aria2(cfg)
        self._stop = threading.Event()
        self._worker: threading.Thread | None = None

    # ---------- 对外 ----------
    def start(self) -> None:
        if self._worker and self._worker.is_alive():
            return
        self._worker = threading.Thread(target=self._loop, name="job-worker", daemon=True)
        self._worker.start()

    def submit(self, payload: dict, master) -> dict:
        work_id = util.s(payload.get("workId"))
        if not work_id.isdigit():
            raise ValueError("workId 必须是纯数字作品ID")
        library_key = util.s(payload.get("library")) or self.cfg.default_library
        library = self.cfg.library_path(library_key)
        if library is None:
            raise ValueError(f"未知 library「{library_key}」，可选：{', '.join(self.cfg.libraries)}")
        if not library.exists() and not library.parent.exists():
            raise ValueError(f"图库路径不可用：{library}（盘符或上级目录不存在）")

        filename = util.s(payload.get("filename"))
        pages_in = payload.get("pages") or "all"
        if pages_in != "all" and not isinstance(pages_in, list):
            raise ValueError("pages 只能是 \"all\" 或页码数组")

        if filename:
            check = naming.validate(filename, master, str(library))
            if not check["ok"]:
                return {"ok": False, "status": 422, "check": check}
            if check["parsed"]["workId"] and str(check["parsed"]["workId"]) != work_id:
                return {
                    "ok": False,
                    "status": 422,
                    "check": {
                        "ok": False,
                        "errors": [{
                            "code": "WORK_ID_MISMATCH",
                            "message": f"文件名里的作品ID {check['parsed']['workId']} 与 workId {work_id} 不一致",
                        }],
                        "warnings": check["warnings"],
                        "suggested": None,
                        "parsed": check["parsed"],
                    },
                }

        job = {
            "id": f"j{int(time.time() * 1000)}{os.getpid() % 1000}",
            "createdAt": util.now_iso(),
            "state": "queued",
            "workId": work_id,
            "library": library_key,
            "libraryPath": str(library),
            "filename": filename,
            "pagesRequested": pages_in,
            "force": bool(payload.get("force")),
            "ugoiraFormat": util.s(payload.get("ugoiraFormat")) or self.cfg.ugoira.get("format"),
            "warnings": (check["warnings"] if filename else []),
            "resolved": None,
            "plan": [],
            "error": None,
            "finishedAt": None,
        }
        with self.lock:
            self.jobs[job["id"]] = job
            self._save()
        return {"ok": True, "status": 200, "job": job}

    def get(self, job_id: str) -> dict | None:
        with self.lock:
            return self.jobs.get(job_id)

    def recent(self, limit: int = 20) -> list[dict]:
        with self.lock:
            items = sorted(self.jobs.values(), key=lambda j: j["createdAt"], reverse=True)
        return items[:limit]

    # ---------- 内部 ----------
    def _save(self) -> None:
        with self.lock:
            util.write_json(self.path, self.jobs)

    def _patch(self, job: dict, **kw) -> None:
        with self.lock:
            job.update(kw)
            self._save()

    def _loop(self) -> None:
        while not self._stop.is_set():
            pending = None
            with self.lock:
                for job in sorted(self.jobs.values(), key=lambda j: j["createdAt"]):
                    if job["state"] == "queued":
                        pending = job
                        break
            if not pending:
                time.sleep(1)
                continue
            self._patch(pending, state="running")
            try:
                self._run(pending)
            except PixivError as e:
                self._patch(pending, state="failed", error=f"{e.code}: {e.message}",
                            finishedAt=util.now_iso())
            except Aria2Error as e:
                self._patch(pending, state="failed", error=e.message, finishedAt=util.now_iso())
            except Exception as e:  # noqa: BLE001 - 单任务失败不应拖死 worker
                util.log(f"任务 {pending['id']} 失败：{type(e).__name__}: {e}")
                util.log(traceback.format_exc())
                self._patch(pending, state="failed", error=f"{type(e).__name__}: {e}",
                            finishedAt=util.now_iso())

    def _run(self, job: dict) -> None:
        library = Path(job["libraryPath"])
        library.mkdir(parents=True, exist_ok=True)
        info = self.pixiv.resolve(job["workId"])
        self._patch(job, resolved={
            "type": info["type"],
            "pageCount": info["pageCount"],
            "authorId": info["authorId"],
            "authorName": info["authorName"],
            "tags": info["tags"],
            "title": info["title"],
        })

        if info["type"] == "ugoira":
            self._run_ugoira(job, info, library)
        else:
            self._run_illust(job, info, library)

    # ---------- 静态图 ----------
    def _run_illust(self, job: dict, info: dict, library: Path) -> None:
        wanted = info["pages"]
        if job["pagesRequested"] != "all":
            want = {int(p) for p in job["pagesRequested"]}
            wanted = [p for p in wanted if p["page"] in want]
        if not wanted:
            raise PixivError(422, "NO_PAGE", "pages 过滤后没有可下载的页")

        existing = self._existing_pages()
        done_wid = existing.get(job["workId"], set())
        verified = self._verified_pages(job["workId"])
        on_disk = self._library_files(library, job["workId"])

        plan = []
        for item in wanted:
            page = item["page"]
            if job["filename"]:
                name = naming.page_variant(job["filename"], page)
                if page > 0 and name == job["filename"]:
                    raise PixivError(
                        422, "NAME_NO_PAGE_TOKEN",
                        "多页作品提供的文件名里没有 _pN，无法派生其他页的规范名",
                    )
            else:
                name = naming.fallback_name(job["workId"], page, item["ext"])
            target = library / name
            state, rename_from = "pending", None
            if target.exists() and not job["force"]:
                state = "skipped_exists"
            elif (job["filename"] and page in on_disk and on_disk[page] != name
                  and not job["force"]):
                # 同作品同页已有文件，但名字不同：视为「上次名字给错了」，直接改名而不是重下
                state, rename_from = "rename", on_disk[page]
            elif page in on_disk or page in verified:
                state = "skipped_downloaded"
            if state == "pending" and page in done_wid:
                # 台账说下过，但图库里找不到文件（被删/被移走）→ 自愈：抹掉记录后重新下
                storage.forget_pages(self.cfg.state_dir, job["workId"], [page])
                util.log(f"{job['workId']} p{page} 台账有记录但文件不在图库，按未下载处理")
            plan.append({"page": page, "name": name, "url": item["url"],
                         "gid": None, "state": state, "error": None,
                         "from": rename_from})

        for item in plan:
            if item["state"] != "rename":
                continue
            src, dst = library / item["from"], library / item["name"]
            if dst.exists():
                item["state"], item["error"] = "error", "目标文件名已存在，未改名"
                continue
            try:
                src.rename(dst)
                item["state"] = "renamed"
                storage.rename_recorded(self.cfg.state_dir, job["workId"],
                                        item["from"], item["name"])
            except OSError as e:
                item["state"], item["error"] = "error", f"改名失败：{e}"

        self._patch(job, plan=plan)
        todo = [p for p in plan if p["state"] == "pending"]
        if not todo:
            self._record_plan(job, plan)
            self._finish(job, "done")
            return

        for item in todo:
            item["gid"] = self.aria2.add(item["url"], str(library), item["name"])
            item["state"] = "downloading"
        self._patch(job, plan=plan)

        self._wait(job, todo)

        self._record_plan(job, plan)
        failed = [p for p in plan if p["state"] in ("error", "timeout")]
        self._finish(job, "partial" if failed else "done")

    # ---------- 动图 ----------
    def _run_ugoira(self, job: dict, info: dict, library: Path) -> None:
        fmt = (job["ugoiraFormat"] or "apng").lower()
        if fmt not in ("gif", "apng"):
            raise PixivError(422, "BAD_UGOIRA_FORMAT",
                             "ugoiraFormat 只支持 gif / apng（mp4/webp 会被 PixivManager 判为非法扩展名）")
        ext = "gif" if fmt == "gif" else "png"
        name = (naming.ugoira_variant(job["filename"], ext) if job["filename"]
                else naming.fallback_name(job["workId"], None, ext))
        target = library / name
        on_disk = self._library_files(library, job["workId"])
        old = on_disk.get("ugoira")
        if (job["filename"] and old and old != name and not target.exists() and not job["force"]
                and Path(old).suffix.lower() == target.suffix.lower()):
            try:
                (library / old).rename(target)
                storage.rename_recorded(self.cfg.state_dir, job["workId"], old, name)
                self._patch(job, plan=[{"page": 0, "name": name, "url": info["ugoira"]["src"],
                                        "gid": None, "state": "renamed", "error": None,
                                        "from": old}])
                self._finish(job, "done")
                return
            except OSError:
                pass
        if target.exists() and not job["force"]:
            storage.record(self.cfg.state_dir, job["workId"], [0], [name])
            self._patch(job, plan=[{"page": 0, "name": name, "url": info["ugoira"]["src"],
                                    "gid": None, "state": "skipped_exists", "error": None}])
            self._finish(job, "done")
            return

        tmp = self.cfg.tmp_dir / f"ugoira_{job['id']}"
        tmp.mkdir(parents=True, exist_ok=True)
        zip_name = f"{job['workId']}_ugoira.zip"
        gid = self.aria2.add(info["ugoira"]["src"], str(tmp), zip_name)
        plan = [{"page": 0, "name": name, "url": info["ugoira"]["src"],
                 "gid": gid, "state": "downloading", "error": None}]
        self._patch(job, plan=plan)
        self._wait(job, plan)
        if plan[0]["state"] != "complete":
            shutil.rmtree(tmp, ignore_errors=True)
            self._finish(job, "failed")
            return

        self._patch(job, plan=[{**plan[0], "state": "converting"}])
        out_tmp = self._convert_ugoira(tmp / zip_name, info["ugoira"], fmt)
        target.parent.mkdir(parents=True, exist_ok=True)
        os.replace(out_tmp, target)
        shutil.rmtree(tmp, ignore_errors=True)
        storage.record(self.cfg.state_dir, job["workId"], [0], [name])
        self._patch(job, plan=[{"page": 0, "name": name, "url": info["ugoira"]["src"],
                                "gid": gid, "state": "complete", "error": None}])
        self._finish(job, "done")

    def _convert_ugoira(self, zip_path: Path, meta: dict, fmt: str) -> Path:
        zip_path = zip_path.resolve()
        frames_dir = zip_path.parent / "frames"
        frames_dir.mkdir(exist_ok=True)
        with zipfile.ZipFile(zip_path) as zf:
            zf.extractall(frames_dir)

        frames = []
        for frame in meta["frames"]:
            src = frames_dir / frame["file"]
            if not src.exists():
                raise RuntimeError(f"zip 里缺帧文件 {frame['file']}")
            frames.append((src, max(int(frame["delay"] or 0), 10)))
        if not frames:
            raise RuntimeError("动图帧表为空")

        max_width = int(self.cfg.ugoira.get("max_width") or 0)
        colors = max(2, min(int(self.cfg.ugoira.get("colors") or 256), 256))

        if fmt == "apng":
            try:
                return self._apng_with_pillow(frames, max_width, colors, zip_path.parent / "out.png")
            except ImportError:
                util.log("未安装 Pillow，APNG 回退 ffmpeg（无调色板，体积会大数倍）")
        return self._encode_with_ffmpeg(frames, fmt, max_width, colors, zip_path.parent)

    def _apng_with_pillow(self, frames: list, max_width: int, colors: int, out: Path) -> Path:
        """真正带调色板的 APNG：ffmpeg 的 apng 编码器只出 rgba，paletteuse 白做工。

        首帧生成全局调色板，其余帧映射到同一调色板（dither 关掉，体积优先）；帧数、逐帧延时都按
        ugoira_meta 原样保留。
        """
        from PIL import Image  # 可选依赖：装了才走这条路

        imgs = []
        palette = None
        for path, _delay in frames:
            im = Image.open(path).convert("RGB")
            if max_width > 0 and im.width > max_width:
                im = im.resize((max_width, max(1, round(im.height * max_width / im.width))),
                               Image.LANCZOS)
            if palette is None:
                palette = im.quantize(colors=colors, method=Image.MEDIANCUT)
                imgs.append(palette)
            else:
                imgs.append(im.quantize(palette=palette, dither=Image.NONE))
        _write_apng(out, imgs, [d for _p, d in frames])
        return out

    def _encode_with_ffmpeg(self, frames: list, fmt: str, max_width: int, colors: int,
                            work_dir: Path) -> Path:
        ffmpeg = self.cfg.ffmpeg
        if not ffmpeg or not Path(ffmpeg).exists():
            raise RuntimeError(f"ffmpeg 不存在：{ffmpeg}")
        work_dir.mkdir(parents=True, exist_ok=True)

        # concat 清单里的路径必须绝对；-fps_mode passthrough 才不丢帧（vfr 会按时间戳合并掉相邻帧）
        lines = []
        for path, delay in frames:
            lines.append(f"file '{path.as_posix()}'")
            lines.append(f"duration {delay / 1000.0:.3f}")
        list_file = work_dir / "frames.txt"
        list_file.write_text("\n".join(lines) + "\n", encoding="utf-8")

        # 只缩不放：max_width 是上限，源图更小时保持原尺寸（放大既糊又肥）
        scale = (f"scale='min({max_width},iw)':-2:flags=lanczos," if max_width > 0 else "")
        base = [ffmpeg, "-hide_banner", "-nostdin", "-y", "-f", "concat", "-safe", "0",
                "-i", str(list_file), "-fps_mode", "passthrough"]

        if fmt == "gif":
            out = work_dir / "out.gif"
            vf = (f"{scale}split[a][b];[a]palettegen=max_colors={colors}:stats_mode=diff[p];"
                  f"[b][p]paletteuse=dither=sierra2_4a")
            cmd = base + ["-vf", vf, "-loop", "0", str(out)]
        else:
            out = work_dir / "out.png"
            vf = f"{scale}split[a][b];[a]palettegen=max_colors={colors}[p];[b][p]paletteuse"
            cmd = base + ["-vf", vf, "-f", "apng", "-plays", "0", str(out)]

        proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8",
                              errors="replace", timeout=1800, stdin=subprocess.DEVNULL)
        if proc.returncode != 0 or not out.exists():
            detail = ((proc.stderr or "") + (proc.stdout or "")).strip()[-500:]
            util.log(f"ffmpeg rc={proc.returncode} cmd={' '.join(cmd)}")
            util.log(f"ffmpeg stderr: {(proc.stderr or '').strip()[-2000:]}")
            raise RuntimeError(f"ffmpeg 转换失败（rc={proc.returncode}）：{detail or '无输出'}")
        return out

    # ---------- 轮询 ----------
    def _wait(self, job: dict, items: list[dict]) -> None:
        deadline = time.time() + self.cfg.download_timeout_sec
        pending = [i for i in items if i.get("gid")]
        while pending:
            if time.time() > deadline:
                for item in pending:
                    item["state"] = "timeout"
                    item["error"] = "下载超时"
                    self.aria2.remove(item["gid"])
                break
            time.sleep(1)
            still = []
            for item in pending:
                try:
                    st = self.aria2.status(item["gid"])
                except Aria2Error as e:
                    item["state"] = "error"
                    item["error"] = e.message
                    continue
                status = st.get("status")
                if status == "complete":
                    files = st.get("files") or []
                    length = int((files[0] or {}).get("length") or 0) if files else 0
                    if length <= 0:
                        item["state"] = "error"
                        item["error"] = "下载完成但文件长度为 0"
                    else:
                        item["state"] = "complete"
                elif status in ("error", "removed"):
                    item["state"] = "error"
                    item["error"] = st.get("errorMessage") or f"aria2 状态 {status}"
                else:
                    item["speed"] = st.get("downloadSpeed")
                    still.append(item)
            pending = still
            self._patch(job, plan=job["plan"])

    def _library_files(self, library: Path, work_id: str) -> dict:
        """图库里属于这个作品的文件：{页码: 文件名} / {"ugoira": 文件名}。"""
        out: dict = {}
        wid = re.escape(str(work_id))
        page_re = re.compile(rf"(?:^|,){wid}_p(\d+)\.[^.]+$")
        ugo_re = re.compile(rf"(?:^|,){wid}_ugoira\.[^.]+$")
        try:
            for entry in os.scandir(library):
                if not entry.is_file() or work_id not in entry.name:
                    continue
                m = page_re.search(entry.name)
                if m:
                    out.setdefault(int(m.group(1)), entry.name)
                elif ugo_re.search(entry.name):
                    out.setdefault("ugoira", entry.name)
        except OSError:
            return {}
        return out

    def _verified_pages(self, work_id: str) -> set[int]:
        """台账里记了、且文件确实还躺在任一图库里的页。文件被删/移走的不算。"""
        entry = storage.load_ledger(self.cfg.state_dir).get(str(work_id)) or {}
        pages: set[int] = set()
        for name in entry.get("files") or []:
            page = storage._page_from_name(name, work_id)
            if page is None:
                continue
            if any((lib / name).exists() for lib in self.cfg.libraries.values()):
                pages.add(page)
        return pages

    def _existing_pages(self) -> dict[str, set[int]]:
        snap = storage.snapshot(self.cfg.state_dir, self.cfg.index_paths)
        return {k: set(v) for k, v in snap["works"].items()}

    def _record_plan(self, job: dict, plan: list) -> None:
        ok_files, ok_pages = [], []
        for item in plan:
            if item["state"] in ("complete", "skipped_exists", "renamed"):
                ok_files.append(item["name"])
                ok_pages.append(item["page"])
        if ok_pages:
            storage.record(self.cfg.state_dir, job["workId"], ok_pages, ok_files)

    def _finish(self, job: dict, state: str) -> None:
        self._patch(job, state=state, finishedAt=util.now_iso())
