"""配置加载：config/settings.json（缺省回落 settings.example.json）。

路径约定：配置里的相对路径一律以项目根（本文件上一级）为基准解析。
"""

from __future__ import annotations

import json
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
CONFIG_DIR = PROJECT_ROOT / "config"
CONFIG_PATH = CONFIG_DIR / "settings.json"
EXAMPLE_PATH = CONFIG_DIR / "settings.example.json"

DEFAULTS = {
    "host": "127.0.0.1",
    "port": 8644,
    "token": "",
    "master_path": "../PixivDownloaderScript/tag_sync/master.json",
    "indexes_dir": "../PixivManager/indexes",
    "state_dir": "state",
    "log_dir": "logs",
    "aria2": {
        "rpc": "http://127.0.0.1:6800/jsonrpc",
        "secret": "",
        "exe": r"D:\Software\aria2\aria2c.exe",
        "conf": r"D:\Software\aria2\conf\aria2.conf",
        "autostart": True,
        "referer": "https://www.pixiv.net/",
        "retry_wait": 2,
        "max_tries": 5,
    },
    "ffmpeg": r"D:\Software\ffmpeg\bin\ffmpeg.exe",
    "pixiv": {
        "cookie": "",
        "user_agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36"
        ),
        "proxy": "",
        "timeout": 20,
    },
    "libraries": {"ark": r"E:\Pic\作品,角色,id作者Tag"},
    "default_library": "ark",
    "ugoira": {"format": "apng", "max_width": 1280, "colors": 256},
    "request_interval_ms": 800,
    "download_timeout_sec": 600,
}


def _deep_merge(base: dict, override: dict) -> dict:
    out = dict(base)
    for k, v in (override or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _deep_merge(out[k], v)
        else:
            out[k] = v
    return out


def _resolve(p: str) -> Path:
    path = Path(p)
    return path if path.is_absolute() else (PROJECT_ROOT / path).resolve()


class Config:
    def __init__(self, raw: dict):
        self.raw = raw
        self.host = raw.get("host") or "127.0.0.1"
        self.port = int(raw.get("port") or 8644)
        self.token = str(raw.get("token") or "")
        self.master_path = _resolve(raw["master_path"])
        self.indexes_dir = _resolve(raw["indexes_dir"])
        self.state_dir = _resolve(raw["state_dir"])
        self.log_dir = _resolve(raw["log_dir"])
        self.aria2 = raw["aria2"]
        self.ffmpeg = str(raw.get("ffmpeg") or "")
        self.pixiv = raw["pixiv"]
        self.libraries = {str(k): Path(v) for k, v in (raw.get("libraries") or {}).items()}
        self.default_library = raw.get("default_library") or (
            next(iter(self.libraries)) if self.libraries else ""
        )
        self.ugoira = raw["ugoira"]
        self.request_interval_ms = int(raw.get("request_interval_ms") or 0)
        self.download_timeout_sec = int(raw.get("download_timeout_sec") or 600)

        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.log_dir.mkdir(parents=True, exist_ok=True)
        self.tmp_dir = self.state_dir / "tmp"

    def library_path(self, key: str | None) -> Path | None:
        name = key or self.default_library
        return self.libraries.get(name)

    def account_hint(self) -> str:
        return "settings.json 里的 pixiv.cookie（R-18 / 多页原图需要登录态）"


def load() -> Config:
    path = CONFIG_PATH if CONFIG_PATH.exists() else EXAMPLE_PATH
    if not path.exists():
        raise SystemExit(f"缺少配置文件：{CONFIG_PATH}（可从 settings.example.json 复制）")
    raw = json.loads(path.read_text(encoding="utf-8"))
    return Config(_deep_merge(DEFAULTS, raw))
