"""PixivGateway：给油猴面板用的本机服务（母本下发 / 下载任务 / 命名知识 / 库存）。

启动：python server.py    默认 http://127.0.0.1:8644
"""

from __future__ import annotations

import json
import os
import re
import subprocess
import sys
import time
import traceback
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

from gateway import config, inbox, master, master_edit, storage, util
from gateway.aria2 import Aria2, Aria2Error
from gateway.jobs import JobStore

def _profile_arg() -> str | None:
    args = sys.argv[1:]
    for i, a in enumerate(args):
        if a.startswith("--profile="):
            return a.split("=", 1)[1]
        if a == "--profile" and i + 1 < len(args):
            return args[i + 1]
    return None


CFG = config.load(_profile_arg())
util.set_log_dir(CFG.log_dir)
STORE = JobStore(CFG)
MASTER_VERSION = ""


def _send(handler: BaseHTTPRequestHandler, status: int, payload=None, headers: dict | None = None):
    body = b"" if payload is None else json.dumps(payload, ensure_ascii=False).encode("utf-8")
    handler.send_response(status)
    handler.send_header("Content-Type", "application/json; charset=utf-8")
    handler.send_header("Content-Length", str(len(body)))
    for k, v in (headers or {}).items():
        handler.send_header(k, v)
    handler.end_headers()
    if body:
        handler.wfile.write(body)


class Gateway(ThreadingHTTPServer):
    # Windows 下 SO_REUSEADDR 允许第二个实例绑同一端口（旧实例继续接请求），
    # 关掉它，重复启动会直接报错而不是悄悄两个实例并存
    allow_reuse_address = False
    daemon_threads = True


class Handler(BaseHTTPRequestHandler):
    server_version = "PixivGateway/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # noqa: A003 - 换成统一日志
        util.log(f"{self.address_string()} {fmt % args}")

    # ---------- 基础 ----------
    def _authorized(self, query: dict) -> bool:
        if not CFG.token:
            return True
        given = self.headers.get("X-Token") or (query.get("token") or [""])[0]
        return given == CFG.token

    def _body(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8-sig"))
        except json.JSONDecodeError as e:
            raise ValueError(f"请求体不是合法 JSON：{e}")
        return data if isinstance(data, dict) else {"value": data}

    def do_GET(self):  # noqa: N802
        self._dispatch("GET")

    def do_POST(self):  # noqa: N802
        self._dispatch("POST")

    def _dispatch(self, method: str):
        parsed = urlparse(self.path)
        path = parsed.path.rstrip("/") or "/"
        query = parse_qs(parsed.query)
        try:
            if path == "/" and method == "GET":
                return _send(self, 200, {
                    "service": "PixivGateway",
                    "endpoints": ["GET /api/master", "POST /api/jobs", "GET /api/jobs/{id}",
                                  "GET /api/jobs", "POST /api/naming", "POST /api/master-tag",
                                  "GET /api/storage", "GET /api/health"],
                    "libraries": {k: str(v) for k, v in CFG.libraries.items()},
                })
            if path == "/api/health" and method == "GET":
                try:
                    Aria2(CFG).global_stat()
                    aria2_state = "ready"
                except Aria2Error:
                    aria2_state = "down"
                return _send(self, 200, {"ok": True, "masterVersion": _master_version(),
                                         "aria2": aria2_state})
            if not self._authorized(query):
                return _send(self, 401, {"ok": False, "error": {
                    "code": "UNAUTHORIZED", "message": "缺少或错误的 token"}})
            if path == "/api/master" and method == "GET":
                return self._master()
            if path == "/api/jobs" and method == "POST":
                return self._submit_job()
            if path == "/api/jobs" and method == "GET":
                return _send(self, 200, {"ok": True, "jobs": STORE.recent()})
            if path.startswith("/api/jobs/") and method == "GET":
                job_id = path.rsplit("/", 1)[-1]
                job = STORE.get(job_id)
                if not job:
                    return _send(self, 404, {"ok": False, "error": {
                        "code": "JOB_NOT_FOUND", "message": "任务不存在"}})
                return _send(self, 200, {"ok": True, "job": job})
            if path == "/api/naming" and method == "POST":
                return self._naming()
            if path == "/api/master-tag" and method == "POST":
                return self._master_tag()
            if path == "/api/storage" and method == "GET":
                return self._storage()
            return _send(self, 404, {"ok": False, "error": {
                "code": "NOT_FOUND", "message": f"没有这个接口：{method} {path}"}})
        except ValueError as e:
            _send(self, 422, {"ok": False, "error": {"code": "BAD_REQUEST", "message": str(e)}})
        except FileNotFoundError as e:
            _send(self, 500, {"ok": False, "error": {"code": "MASTER_MISSING", "message": str(e)}})
        except Exception as e:  # noqa: BLE001
            util.log("接口异常：\n" + traceback.format_exc())
            _send(self, 500, {"ok": False, "error": {
                "code": "INTERNAL", "message": f"{type(e).__name__}: {e}"}})

    # ---------- 接口 ----------
    def _master(self):
        version, data, _ = master.current(CFG.master_path)
        pending = inbox.pending(CFG.state_dir)
        view_version = inbox.view_version(version, pending)
        if (self.headers.get("If-None-Match") or "").strip('"') == view_version:
            self.send_response(304)
            self.send_header("ETag", f'"{view_version}"')
            self.end_headers()
            return
        view = master.overlay_inbox(data, pending)
        _send(self, 200, view, {
            "ETag": f'"{view_version}"',
            "X-Master-Version": view_version,
            "X-Inbox-Pending": str(len(pending)),
            "Cache-Control": "no-cache",
        })

    def _submit_job(self):
        payload = self._body()
        _, _, master_view = master.current(CFG.master_path)
        result = STORE.submit(payload, master_view)
        if not result.get("ok"):
            return _send(self, int(result["status"]), {
                "ok": False,
                "error": {"code": "NAME_REJECTED",
                          "message": "文件名没通过复核，未下载",
                          "check": result["check"]},
            })
        job = result["job"]
        _send(self, 202, {
            "ok": True,
            "jobId": job["id"],
            "state": job["state"],
            "warnings": job["warnings"],
            "poll": f"/api/jobs/{job['id']}",
            "dupe": bool(result.get("dupe")),
        })

    def _naming(self):
        payload = self._body()
        op = util.s(payload.get("op")) or "add"
        if op != "add":
            raise ValueError("目前只支持 op=add（删除/改名请手工在母本处理）")
        version, _, master_view = master.current(CFG.master_path)
        try:
            out = inbox.add(
                CFG.state_dir,
                master_view,
                version,
                util.s(payload.get("pixivTag")),
                util.s(payload.get("standardTag")),
                util.s(payload.get("category")),
                util.s(payload.get("workId")),
                bool(payload.get("overwrite")),
            )
        except inbox.InboxError as e:
            body = {"ok": False, "error": {"code": e.code, "message": e.message}}
            body["error"].update(e.extra)
            return _send(self, e.status, body)
        _send(self, 200, {"ok": True, **out})

    def _master_tag(self):
        payload = self._body()
        out = master_edit.edit(CFG.state_dir, CFG.master_path, payload)
        _send(self, 200, {"ok": True, **out})

    def _storage(self):
        snap = storage.snapshot(CFG.state_dir, CFG.index_paths)
        _send(self, 200, {"ok": True, **snap}, {
            "Cache-Control": "no-cache",
            "X-Storage-As-Of": snap["asOf"],
        })


def _claim_conf_paths(conf: Path) -> None:
    """aria2 的 input-file 若不存在会直接启动失败（本次故障根因），这里顺手补空文件。"""
    for line in conf.read_text(encoding="utf-8", errors="replace").splitlines():
        m = re.match(r"\s*(input-file|save-session)\s*=\s*(.+?)\s*$", line)
        if not m:
            continue
        target = Path(m.group(2))
        target.parent.mkdir(parents=True, exist_ok=True)
        if m.group(1) == "input-file" and not target.exists():
            target.touch()
            util.log(f"补空会话文件：{target}")


def ensure_aria2() -> str:
    """RPC 不可达且允许自启时，带 --conf-path 拉起 aria2c。"""
    client = Aria2(CFG)
    try:
        client.global_stat()
        return "已在运行"
    except Aria2Error:
        pass
    if not CFG.aria2.get("autostart", True):
        return "未运行（autostart 关闭）"
    exe = Path(str(CFG.aria2.get("exe") or ""))
    conf = Path(str(CFG.aria2.get("conf") or ""))
    if not exe.exists():
        return f"启动失败：找不到 aria2c（{exe}）"
    if conf.exists():
        _claim_conf_paths(conf)
        cmd = [str(exe), f"--conf-path={conf}"]
    else:
        cmd = [str(exe)]
        util.log(f"警告：找不到 {conf}，aria2c 将使用内置默认值（不会开 RPC）")
    # 清掉环境里的代理变量：否则 aria2 会把 HTTP_PROXY 当成 http-proxy/https-proxy，
    # 优先级高于我们按任务传的 all-proxy
    env = {k: v for k, v in os.environ.items()
           if k.lower() not in ("http_proxy", "https_proxy", "all_proxy", "no_proxy")}
    subprocess.Popen(
        cmd, cwd=str(exe.parent), env=env, creationflags=0x00000008,  # DETACHED_PROCESS
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    for _ in range(24):
        time.sleep(0.5)
        try:
            client.global_stat()
            return "已启动" + (f"（--conf-path={conf.name}）" if conf.exists() else "（默认配置）")
        except Aria2Error:
            continue
    return "启动超时：RPC 仍不可用，检查 conf 里 enable-rpc / rpc-secret 与 settings 是否一致"


def _master_version() -> str:
    try:
        version, _, _ = master.current(CFG.master_path)
        return version
    except Exception:  # noqa: BLE001
        return ""


def main():
    util.log(f"PixivGateway 启动 http://{CFG.host}:{CFG.port}（profile={CFG.profile}）")
    util.log(f"母本：{CFG.master_path}")
    util.log(f"图库：{ {k: str(v) for k, v in CFG.libraries.items()} }")
    util.log(f"旧索引：{', '.join(str(p) for p in CFG.index_paths) or '（无）'}")
    util.log("接口：")
    for line in ("GET  /api/master        母本 + 未合并映射",
                 "POST /api/jobs          提交下载（workId + 规范文件名）",
                 "GET  /api/jobs/{id}     任务状态",
                 "GET  /api/jobs          最近任务",
                 "POST /api/naming        写入映射收件箱（仅 add）",
                 "POST /api/master-tag   增删/改名母本 tag（删除项记入 discarded.json）",
                 "GET  /api/storage       库存（ledger + 旧索引）",
                 "GET  /api/health        存活探针"):
        util.log("  " + line)
    if not CFG.pixiv.get("cookie"):
        util.log("提示：pixiv.cookie 为空，R-18 与部分多页原图会 403")
    util.log(f"aria2：{ensure_aria2()}")
    STORE.start()
    try:
        httpd = Gateway((CFG.host, CFG.port), Handler)
    except OSError as e:
        util.log(f"启动失败：{CFG.host}:{CFG.port} 绑定不上（多半已有实例在跑）——{e}")
        return 1
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        util.log("收到中断，退出")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    sys.exit(main() or 0)
