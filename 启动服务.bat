@echo off
setlocal EnableExtensions DisableDelayedExpansion
title OKR Dashboard - Local Test Server
pushd "%~dp0" >nul
if errorlevel 1 goto path_error

if not exist "scripts\dev-local.ts" (
    echo [ERROR] Keep this BAT in the OKR Dashboard project root.
    goto failed
)
where node >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Install Node.js 24, then reopen this BAT.
    goto failed
)
node -e "if(Number(process.versions.node.split('.')[0])<24){console.error('[ERROR] Node.js 24 or later is required.');process.exit(1)}"
if errorlevel 1 goto failed
where npm.cmd >nul 2>&1
if errorlevel 1 (
    echo [ERROR] npm.cmd was not found. Check the Node.js installation.
    goto failed
)
node -e "const net=require('node:net');let left=3;for(const port of [3100,3101,55440]){const s=net.createServer();s.once('error',()=>{console.error('[ERROR] Port '+port+' is unavailable. Close the existing test server or conflicting program first.');process.exit(1)});s.listen(port,'127.0.0.1',()=>s.close(()=>{if(!--left)process.exit(0)}))}"
if errorlevel 1 goto failed

if not exist "node_modules\tsx\package.json" goto install
if not exist "node_modules\next\package.json" goto install
goto start_server

:install
echo Installing project dependencies. Please wait...
call npm.cmd ci
if errorlevel 1 goto failed

:start_server
echo Starting local Web, database, Worker and mock model...
echo Dashboard: http://localhost:3100/
echo Admin: http://localhost:3100/admin
echo Keep this window open. Press Ctrl+C to stop the test server.
call npm.cmd run dev:local
set "server_exit=%errorlevel%"
popd
echo Test server has stopped. If startup failed, check the output above.
pause
exit /b %server_exit%

:failed
echo.
echo [ERROR] Test server was not started. Fix the error above and retry.
popd
pause
exit /b 1

:path_error
echo [ERROR] Cannot open the project directory.
pause
exit /b 1
