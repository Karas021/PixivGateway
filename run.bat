@echo off
cd /d "%~dp0"
rem 不自动开浏览器；接口列表在启动日志里（logs\YYYYMMDD.log）
rem
rem 启动参数：server.py [--profile test|prod]
rem   --profile 优先于 config\settings.json 里的 profile；不传就用 settings.json 的。
rem   profile 覆盖规则：libraries 整体替换；index_paths、state_dir、default_library 等标量/数组也是整体覆盖，不与顶层值合并。
rem   当前 settings.json 顶层 profile=test，test 里 index_paths=[]、state_dir=test\state，所以正式索引不会加载。
rem   要用正式索引可改成 --profile prod（同时会切回正式 state_dir 与正式图库），或把索引路径写进 profiles.test.index_paths。
rem
rem 常用配置键（config\settings.example.json 是模板；settings.json 含 cookie，已 gitignore）：
rem   host / port / token
rem   master_path        母本 master.json 路径
rem   index_paths        旧索引：单个文件、数组或目录；目录展开 index_*.json，并跳过文件名含 test 的
rem   indexes_dir        index_paths 的旧别名，仅在 index_paths 缺失时生效
rem   state_dir / log_dir  台账与日志目录；临时目录固定为 state_dir\tmp
rem   libraries / default_library  图库 key -> 落盘目录；面板设置里的 library 填 key，不是路径
rem   ugoira.format / max_width / colors
rem   pixiv.cookie / pixiv.proxy / pixiv.timeout
rem   aria2.rpc / secret / exe / conf / autostart / proxy / referer / retry_wait / max_tries
rem   ffmpeg / request_interval_ms / download_timeout_sec
rem 相对路径一律以项目根（本 bat 所在目录）为基准解析，不是 config 目录。
rem
D://Develop//Python//Python311//python.exe server.py
rem 可选示例：D://Develop//Python//Python311//python.exe server.py --profile prod
