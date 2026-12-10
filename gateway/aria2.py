"""aria2 JSON-RPC 客户端：只负责入队与查状态，下载清单/落库由本服务自己记（ledger）。"""

from __future__ import annotations

import json
import urllib.error
import urllib.request
from pathlib import Path


class Aria2Error(Exception):
    def __init__(self, message: str):
        super().__init__(message)
        self.message = message


class Aria2:
    def __init__(self, cfg):
        a = cfg.aria2
        self.url = str(a.get("rpc") or "http://127.0.0.1:6800/jsonrpc")
        self.secret = str(a.get("secret") or "")
        self.referer = str(a.get("referer") or "https://www.pixiv.net/")
        self.max_tries = int(a.get("max_tries") or 5)
        self.retry_wait = int(a.get("retry_wait") or 2)
        self.ua = str((cfg.pixiv.get("user_agent") or ""))
        self.cookie = str((cfg.pixiv.get("cookie") or "")).strip()
        self.proxy = str((a.get("proxy") or "")).strip()

    def _call(self, method: str, params: list):
        payload = {"jsonrpc": "2.0", "id": "pg", "method": method, "params": params}
        if self.secret:
            payload["params"] = [f"token:{self.secret}", *params]
        req = urllib.request.Request(
            self.url,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                data = json.loads(resp.read().decode("utf-8"))
        except urllib.error.URLError as e:
            raise Aria2Error(f"aria2 RPC 连不上（{self.url}）：{e.reason}；先跑 aria2 run.bat")
        if "error" in data:
            raise Aria2Error(f"aria2 RPC 错误：{data['error'].get('message')}")
        return data.get("result")

    def _base_options(self, directory: str, out: str) -> dict:
        headers = [f"Referer: {self.referer}"]
        if self.ua:
            headers.append(f"User-Agent: {self.ua}")
        if self.cookie:
            headers.append(f"Cookie: {self.cookie}")
        options = {
            "dir": directory,
            "out": out,
            "referer": self.referer,
            "header": headers,
            "max-tries": str(self.max_tries),
            "retry-wait": str(self.retry_wait),
            "auto-file-renaming": "false",
            "allow-overwrite": "false",
            "continue": "true",
        }
        if self.proxy:
            # 三个都显式给：aria2 里 http-proxy/https-proxy 的优先级高于 all-proxy，
            # 而这两项可能来自环境变量（HTTP_PROXY 等），只写 all-proxy 会被环境里的值顶掉
            options["all-proxy"] = self.proxy
            options["http-proxy"] = self.proxy
            options["https-proxy"] = self.proxy
        return options

    def add(self, url: str, directory: str, out: str) -> str:
        # aria2 的 dir 会按自己的 cwd 解析，必须给绝对路径
        return self._call("aria2.addUri", [[url], self._base_options(str(Path(directory).resolve()), out)])

    def global_stat(self) -> dict:
        return self._call("aria2.getGlobalStat", [])

    def status(self, gid: str) -> dict:
        return self._call(
            "aria2.tellStatus",
            [gid, ["gid", "status", "totalLength", "completedLength", "errorMessage",
                   "files", "downloadSpeed"]],
        )

    def remove(self, gid: str) -> None:
        for method in ("aria2.forceRemove", "aria2.removeDownloadResult"):
            try:
                self._call(method, [gid])
            except Aria2Error:
                pass
