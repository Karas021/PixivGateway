@echo off
chcp 65001 >nul
cd /d "%~dp0"
title PixivGateway 面板脚本分发（端口 8000）

rem 用途：把 PixivGatewayPanel.user.js 通过 HTTP 提供给局域网内的平板/手机油猴安装。
rem 用法：双击本脚本保持窗口开着；在平板/手机油猴里新建脚本，用下面这个 URL 导入：
rem       http://<本机局域网IP>:8000/PixivGatewayPanel.user.js
rem 本机 IP 见下方启动后打印的地址（当前环境是 192.168.1.3）。
rem
rem 注意 1：--bind 0.0.0.0 让局域网设备能访问；只绑 127.0.0.1 的话平板连不上。
rem 注意 2：首次运行 Windows 防火墙可能弹「允许访问网络」，专用网络要勾允许。
rem 注意 3：浏览器若弹「允许访问附近设备 / 本地网络」权限，必须点允许，否则油猴拉不到脚本。
rem 注意 4：这是临时分发用的静态服务，别长期开着；装完脚本 Ctrl+C 关掉即可。
rem 注意 5：python 在 PATH 里即可；若报找不到 python，把 python 换成完整路径
rem         （本机：D:\Develop\Python\Python311\python.exe）。

echo.
echo ============================================================
echo  面板脚本分发服务（端口 8000）
echo  在本机浏览器打开可先验证：http://127.0.0.1:8000/PixivGatewayPanel.user.js
echo  平板/手机油猴安装地址：http://本机局域网IP:8000/PixivGatewayPanel.user.js
echo  当前局域网 IP：
ipconfig | findstr /r "IPv4"
echo ============================================================
echo.

python -m http.server 8000 --bind 0.0.0.0

pause
