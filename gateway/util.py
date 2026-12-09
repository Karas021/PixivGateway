"""通用小工具：日志、时间、JSON 读写。"""

from __future__ import annotations

import json
import threading
from datetime import datetime
from pathlib import Path

_lock = threading.Lock()
_log_file: Path | None = None


def set_log_dir(path: Path) -> None:
    global _log_file
    path.mkdir(parents=True, exist_ok=True)
    _log_file = path / f"{datetime.now():%Y%m%d}.log"


def log(msg: str) -> None:
    line = f"{datetime.now():%H:%M:%S} {msg}"
    with _lock:
        print(line, flush=True)
        if _log_file:
            try:
                with _log_file.open("a", encoding="utf-8") as f:
                    f.write(f"{datetime.now():%Y-%m-%d %H:%M:%S} {msg}\n")
            except OSError:
                pass


def now_iso() -> str:
    return datetime.now().astimezone().isoformat(timespec="seconds")


def read_json(path: Path, default):
    if not path.exists():
        return default
    return json.loads(path.read_text(encoding="utf-8"))


def write_json(path: Path, data) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=1), encoding="utf-8")
    tmp.replace(path)


def s(v) -> str:
    return "" if v is None else str(v).strip()
