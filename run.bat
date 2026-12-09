@echo off
cd /d "%~dp0"
rem aria2c is started by server.py with --conf-path (settings.json: aria2.autostart)
start "PixivGateway" /min D:\Develop\Python\Python311\python.exe server.py
timeout /t 2 >nul
start "" http://127.0.0.1:8644/
