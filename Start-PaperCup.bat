@echo off
setlocal

set "LOCAL_NODE_DIR=%~dp0.runtime\node"
set "LOCAL_NODE=%~dp0.runtime\node\node.exe"

if not exist "%LOCAL_NODE%" goto check_system_node
call :check_node_version "%LOCAL_NODE%"
if errorlevel 1 goto check_system_node

set "PATH=%LOCAL_NODE_DIR%;%PATH%"
"%LOCAL_NODE%" "%~dp0scripts\start.mjs" %*
if errorlevel 1 goto startup_failed
goto done

:check_system_node
where node >nul 2>nul
if errorlevel 1 goto bootstrap_node
call :check_node_version "node"
if errorlevel 1 goto bootstrap_node

node "%~dp0scripts\start.mjs" %*
if errorlevel 1 goto startup_failed
goto done

:bootstrap_node
echo [Paper Cup] Node.js 22.19.0 or later not found. Bootstrapping isolated Node.js into .runtime\node ...
echo [Paper Cup] Using China mirror by default with automatic fallback; progress will be shown below.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\bootstrap-node.ps1" -RootDir "%~dp0."
if errorlevel 1 goto bootstrap_failed
if not exist "%LOCAL_NODE%" goto bootstrap_failed

set "PATH=%LOCAL_NODE_DIR%;%PATH%"
"%LOCAL_NODE%" "%~dp0scripts\start.mjs" %*
if errorlevel 1 goto startup_failed
goto done

:check_node_version
"%~1" -e "const v=process.versions.node.split('.').map(Number);process.exit(v[0]>22?0:(v[0]===22?(v[1]>=19?0:1):1))" >nul 2>nul
exit /b %errorlevel%

:bootstrap_failed
echo.
echo [Paper Cup] Failed to bootstrap Node.js automatically.
echo [Paper Cup] Please check your network/proxy, optionally set PAPERCUP_NODE_MIRROR, or install Node.js 22.19.0+ from https://nodejs.org/
pause
exit /b 1

:startup_failed
echo.
echo [Paper Cup] Startup failed. Please check the log above.
pause
exit /b 1

:done
endlocal
exit /b 0
