@echo off
cd /d "%~dp0"
rem 不自动开浏览器；接口列表在启动日志里（logs\YYYYMMDD.log）
D://Develop//Python//Python311//python.exe server.py
