@echo off
REM ============================================================================
REM  Gia Pha OS - start the whole local stack in one go
REM    Postgres (docker, :5434) -> Backend NestJS (:4000) -> AI Flask (:5000)
REM    -> Frontend Next.js (:3002)
REM  Ports 4000 / 5000 / 3002 are freed first if something is already using them.
REM  Each service runs in its own window; close a window (or Ctrl+C) to stop it.
REM ============================================================================
setlocal EnableExtensions EnableDelayedExpansion

set "ROOT=%~dp0"
if "%ROOT:~-1%"=="\" set "ROOT=%ROOT:~0,-1%"

REM --- configurable paths (override by setting them before running) ----------
if not defined RAG_DIR     set "RAG_DIR=%ROOT%\..\rag-langchain-main\rag-langchain-main"
if not defined AI_ENV_FILE set "AI_ENV_FILE=%USERPROFILE%\giapha-secrets\ai-dev.env"

set "BACKEND_PORT=4000"
set "AI_PORT=5000"
set "FRONTEND_PORT=3002"
set "PG_CONTAINER=giapha-postgres"

echo.
echo ===== Gia Pha OS - local stack =====
echo.

REM --- 1. Close windows from a previous run, then free the app ports ----------
powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'cmd.exe' -and $_.CommandLine -like '*GIAPHA_STACK*' } | ForEach-Object { taskkill /PID $_.ProcessId /T /F | Out-Null }" >nul 2>&1
for %%P in (%BACKEND_PORT% %AI_PORT% %FRONTEND_PORT%) do call :killport %%P

REM --- 2. Docker + Postgres ----------------------------------------------------
docker info >nul 2>&1
if not errorlevel 1 goto :docker_ok
echo [docker] Docker is not running - starting Docker Desktop...
if not exist "%ProgramFiles%\Docker\Docker\Docker Desktop.exe" (
  echo [docker] Docker Desktop not found. Please start Docker manually.
  goto :fail
)
start "" "%ProgramFiles%\Docker\Docker\Docker Desktop.exe"
set /a TRIES=0
:wait_docker
call :sleep 3
docker info >nul 2>&1
if not errorlevel 1 goto :docker_ok
set /a TRIES+=1
if !TRIES! GEQ 60 (
  echo [docker] Docker did not start within 3 minutes.
  goto :fail
)
goto :wait_docker
:docker_ok
echo [postgres] docker compose up -d
pushd "%ROOT%"
docker compose up -d
if errorlevel 1 (
  popd
  echo [postgres] docker compose failed.
  goto :fail
)
popd

set /a TRIES=0
:wait_pg
for /f "delims=" %%S in ('docker inspect -f "{{.State.Health.Status}}" %PG_CONTAINER% 2^>nul') do set "PG_STATUS=%%S"
if /i "!PG_STATUS!"=="healthy" goto :pg_ok
set /a TRIES+=1
if !TRIES! GEQ 40 (
  echo [postgres] container %PG_CONTAINER% is not healthy ^(status: !PG_STATUS!^).
  goto :fail
)
call :sleep 2
goto :wait_pg
:pg_ok
echo [postgres] healthy on :5434

REM --- 3. Backend --------------------------------------------------------------
if not exist "%ROOT%\backend\node_modules" (
  echo [backend] installing dependencies...
  pushd "%ROOT%\backend" & call npm install & popd
)
echo [backend] starting on :%BACKEND_PORT% ...
start "giapha-backend :%BACKEND_PORT%" /D "%ROOT%\backend" cmd /k "set GIAPHA_STACK=backend&& npm run start:dev"
call :waithttp "http://localhost:%BACKEND_PORT%/v1/health" backend 90
if errorlevel 1 goto :fail

REM --- 4. AI service -----------------------------------------------------------
if not exist "%RAG_DIR%\venv\Scripts\python.exe" (
  echo [ai] venv not found at "%RAG_DIR%\venv" - skipping AI service.
  goto :frontend
)
if exist "%AI_ENV_FILE%" (
  REM load AI_DATA_SOURCE_URL / AI_DATA_SOURCE_KEY / ADMIN_API_KEY for the AI window only
  for /f "usebackq eol=# tokens=1,* delims==" %%A in ("%AI_ENV_FILE%") do set "%%A=%%B"
) else (
  echo [ai] WARNING: %AI_ENV_FILE% not found - AI will fall back to its own .env / seed data.
)
echo [ai] starting on :%AI_PORT% ...
start "giapha-ai :%AI_PORT%" /D "%RAG_DIR%" cmd /k "set GIAPHA_STACK=ai&& set PORT=%AI_PORT%&& venv\Scripts\python.exe chatbot_rag.py"
call :waithttp "http://localhost:%AI_PORT%/health" ai 120

:frontend
REM --- 5. Frontend -------------------------------------------------------------
if not exist "%ROOT%\frontend\node_modules" (
  echo [frontend] installing dependencies...
  pushd "%ROOT%\frontend" & call npm install & popd
)
echo [frontend] starting on :%FRONTEND_PORT% ...
start "giapha-frontend :%FRONTEND_PORT%" /D "%ROOT%\frontend" cmd /k "set GIAPHA_STACK=frontend&& npm run dev"
call :waithttp "http://localhost:%FRONTEND_PORT%/login" frontend 120
if errorlevel 1 goto :fail

echo.
echo ===== All services are up =====
echo   Frontend : http://localhost:%FRONTEND_PORT%
echo   Backend  : http://localhost:%BACKEND_PORT%/v1/health
echo   AI       : http://localhost:%AI_PORT%/health
echo   Postgres : localhost:5434 (container %PG_CONTAINER%)
echo.
start "" "http://localhost:%FRONTEND_PORT%"
endlocal
exit /b 0

:fail
echo.
echo ===== Startup failed - see the messages above =====
endlocal
pause
exit /b 1

REM ----------------------------------------------------------------------------
REM :killport <port>  - kill whatever process is LISTENING on that port
REM ----------------------------------------------------------------------------
:killport
set "KP_PORT=%~1"
set "KP_FOUND="
for /f "tokens=5" %%I in ('netstat -ano ^| findstr /R /C:":%KP_PORT% .*LISTENING"') do (
  if not "%%I"=="0" (
    if not defined KP_SEEN_%%I (
      set "KP_SEEN_%%I=1"
      set "KP_FOUND=1"
      echo [port %KP_PORT%] in use by PID %%I - killing...
      taskkill /PID %%I /T /F >nul 2>&1
    )
  )
)
if not defined KP_FOUND echo [port %KP_PORT%] free
exit /b 0

REM ----------------------------------------------------------------------------
REM :waithttp <url> <name> <timeoutSeconds>  - wait until the URL answers 200
REM ----------------------------------------------------------------------------
:waithttp
set "WH_URL=%~1"
set "WH_NAME=%~2"
set /a WH_MAX=%~3/2
set /a WH_I=0
:waithttp_loop
for /f %%C in ('curl -s -o nul -w "%%{http_code}" "%WH_URL%" 2^>nul') do set "WH_CODE=%%C"
if "!WH_CODE!"=="200" (
  echo [%WH_NAME%] ready
  exit /b 0
)
set /a WH_I+=1
if !WH_I! GEQ %WH_MAX% (
  echo [%WH_NAME%] not ready after %~3s ^(last HTTP code: !WH_CODE!^) - check its window.
  exit /b 1
)
call :sleep 2
goto :waithttp_loop

REM ----------------------------------------------------------------------------
REM :sleep <seconds>  - works even when stdin is not a console (timeout does not)
REM ----------------------------------------------------------------------------
:sleep
set /a SL_N=%~1+1
ping -n %SL_N% 127.0.0.1 >nul
exit /b 0
