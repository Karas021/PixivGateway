"""Pixiv 元数据解析：作品类型/作者/标签/多页原图 URL/动图帧信息。

只用官方 ajax 接口（不解析 HTML），cookie 决定能否看到 R-18 与多页原图。
"""

from __future__ import annotations

import json
import time
import urllib.error
import urllib.request
from urllib.parse import urlparse

BASE = "https://www.pixiv.net"


class PixivError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


class Pixiv:
    def __init__(self, cfg):
        self.cfg = cfg
        p = cfg.pixiv
        self.headers = {
            "User-Agent": p.get("user_agent") or "Mozilla/5.0",
            "Referer": f"{BASE}/",
            "Accept": "application/json",
        }
        cookie = (p.get("cookie") or "").strip()
        if cookie:
            self.headers["Cookie"] = cookie
        self.timeout = int(p.get("timeout") or 20)
        self.interval = max(0, int(cfg.request_interval_ms)) / 1000.0
        self._last = 0.0
        handlers = []
        proxy = (p.get("proxy") or "").strip()
        if proxy:
            handlers.append(urllib.request.ProxyHandler({"http": proxy, "https": proxy}))
        self._opener = urllib.request.build_opener(*handlers)

    def _get(self, url: str) -> dict:
        wait = self.interval - (time.time() - self._last)
        if wait > 0:
            time.sleep(wait)
        req = urllib.request.Request(url, headers=self.headers)
        try:
            with self._opener.open(req, timeout=self.timeout) as resp:
                self._last = time.time()
                payload = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            self._last = time.time()
            if e.code in (401, 403):
                raise PixivError(
                    401,
                    "PIXIV_AUTH",
                    f"pixiv 返回 {e.code}：需要登录 cookie（R-18 或限制作品），请在 "
                    "settings.json 的 pixiv.cookie 填写",
                )
            if e.code == 404:
                raise PixivError(404, "PIXIV_NOT_FOUND", "作品不存在或已删除")
            raise PixivError(502, "PIXIV_HTTP", f"pixiv 返回 {e.code}")
        except urllib.error.URLError as e:
            raise PixivError(502, "PIXIV_NET", f"连不上 pixiv：{e.reason}")
        if payload.get("error"):
            raise PixivError(502, "PIXIV_ERROR", str(payload.get("message") or payload))
        return payload.get("body")

    def illust(self, work_id: str) -> dict:
        return self._get(f"{BASE}/ajax/illust/{work_id}") or {}

    def pages(self, work_id: str) -> list[dict]:
        body = self._get(f"{BASE}/ajax/illust/{work_id}/pages")
        if not isinstance(body, list):
            raise PixivError(502, "PIXIV_PAGES", "pages 接口返回结构异常")
        return body

    def ugoira_meta(self, work_id: str) -> dict:
        return self._get(f"{BASE}/ajax/illust/{work_id}/ugoira_meta") or {}

    def resolve(self, work_id: str) -> dict:
        """聚合一次：类型、作者、原始 tags、逐页原图 URL、动图帧表。"""
        meta = self.illust(work_id)
        illust_type = int(meta.get("illustType") or 0)
        author_id = str(meta.get("userId") or "")
        author_name = str(meta.get("userName") or "")
        tags = [str(t.get("tag")) for t in ((meta.get("tags") or {}).get("tags") or [])]
        title = str(meta.get("title") or "")
        page_count = int(meta.get("pageCount") or 1)

        if illust_type == 2:
            um = self.ugoira_meta(work_id)
            src = str(um.get("originalSrc") or um.get("src") or "")
            frames = um.get("frames") or []
            if not src or not frames:
                raise PixivError(502, "UGOIRA_META", "动图 meta 缺 originalSrc/frames")
            return {
                "workId": work_id,
                "type": "ugoira",
                "pageCount": 1,
                "authorId": author_id,
                "authorName": author_name,
                "tags": tags,
                "title": title,
                "pages": [],
                "ugoira": {
                    "src": src,
                    "ext": _ext(src, "zip"),
                    "mimeType": str(um.get("mime_type") or "image/jpeg"),
                    "frames": [
                        {"file": str(f.get("file")), "delay": int(f.get("delay") or 0)}
                        for f in frames
                    ],
                },
            }

        body = self.pages(work_id)
        pages = []
        for i, item in enumerate(body):
            url = str(((item.get("urls") or {}).get("original")) or "")
            if not url:
                raise PixivError(
                    502,
                    "NO_ORIGINAL_URL",
                    "pages 接口没给原图地址（多页原图通常需要登录 cookie）",
                )
            pages.append({"page": i, "url": url, "ext": _ext(url, "jpg")})
        return {
            "workId": work_id,
            "type": "illust",
            "pageCount": max(page_count, len(pages)),
            "authorId": author_id,
            "authorName": author_name,
            "tags": tags,
            "title": title,
            "pages": pages,
            "ugoira": None,
        }


def _ext(url: str, default: str) -> str:
    suffix = urlparse(url).path.rsplit(".", 1)
    if len(suffix) == 2 and suffix[1].lower() in {"jpg", "jpeg", "png", "gif", "zip"}:
        return suffix[1].lower()
    return default
