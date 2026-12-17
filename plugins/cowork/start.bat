@echo off
chcp 65001 >nul
title Cowork 双模型协同工作台

rem 始终切换到脚本所在目录，避免从别处双击时路径错乱
cd /d "%~dp0"

set "NODE_BIN="
where node >nul 2>nul
if not errorlevel 1 set "NODE_BIN=node"

if not defined NODE_BIN (
  rem 兜底：本机 DSH 运行时自带的 node（不自动安装任何依赖）
  if exist "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" (
    set "NODE_BIN=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
  )
)

if not defined NODE_BIN (
  echo [cowork] 没有找到 node。请先安装 Node.js 20+，或把 node 加入 PATH。
  echo [cowork] 本脚本不会自动安装依赖。
  pause
  exit /b 1
)

echo [cowork] 正在启动本地工作台...
echo [cowork] 稍等片刻，控制台会打印实际访问地址（默认 http://127.0.0.1:8788）。
echo [cowork] 关闭窗口即停止服务。
echo.
"%NODE_BIN%" server.mjs
set "EXIT_CODE=%ERRORLEVEL%"
echo.
echo [cowork] 服务已退出（退出码 %EXIT_CODE%）。
pause
exit /b %EXIT_CODE%
