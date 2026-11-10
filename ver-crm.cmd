@echo off
chcp 65001 >nul
title CRM Magnolia - no cierres esta ventana
cd /d "%~dp0"

rem Levanta el CRM en este PC para verlo en el navegador: http://localhost:3000
rem (base de datos en Docker + backend sirviendo el frontend compilado, un solo puerto).
rem Sin Docker usa una base local del CRM creada con el PostgreSQL instalado en Windows
rem (carpeta %LOCALAPPDATA%\MagnoliaCRM\pgdata, puerto 5433; no toca otras bases).
rem Para detenerlo, cierra esta ventana.

set "PGDATA_CRM=%LOCALAPPDATA%\MagnoliaCRM\pgdata"
where docker >nul 2>nul
if errorlevel 1 if exist "%PGDATA_CRM%\PG_VERSION" goto localdb

echo.
echo [1/3] Iniciando la base de datos (Docker)...
docker compose up -d --wait db
if errorlevel 1 (
  echo.
  echo No se pudo iniciar la base de datos. Abre Docker Desktop, espera a que diga
  echo "Engine running" y vuelve a ejecutar este archivo.
  pause
  exit /b 1
)
goto checkbuild

:localdb
echo.
echo [1/3] Iniciando la base de datos local (PostgreSQL de Windows, puerto 5433)...
set /p PGVER=<"%PGDATA_CRM%\PG_VERSION"
set "PGBIN=%ProgramFiles%\PostgreSQL\%PGVER%\bin"
if not exist "%PGBIN%\pg_ctl.exe" (
  echo No se encontro PostgreSQL %PGVER% en "%ProgramFiles%\PostgreSQL". Reinstalalo o usa Docker Desktop.
  pause
  exit /b 1
)
"%PGBIN%\pg_ctl.exe" -D "%PGDATA_CRM%" status >nul 2>nul
if not errorlevel 1 goto checkbuild
"%PGBIN%\pg_ctl.exe" -D "%PGDATA_CRM%" -l "%LOCALAPPDATA%\MagnoliaCRM\postgres.log" -o "-p 5433 -c max_connections=200" -w start >nul
if errorlevel 1 (
  echo No se pudo iniciar la base de datos local. Revisa "%LOCALAPPDATA%\MagnoliaCRM\postgres.log".
  pause
  exit /b 1
)

:checkbuild
if not exist "backend\dist\server.js" goto build
if not exist "frontend\dist\index.html" goto build
goto migrate

:build
echo.
echo [2/3] Compilando el programa (solo la primera vez, cerca de 1 minuto)...
call npm run build
if errorlevel 1 (
  pause
  exit /b 1
)

:migrate
echo.
echo [2/3] Actualizando la base de datos...
node --env-file=.env backend\dist\db\migrate.js
if errorlevel 1 (
  pause
  exit /b 1
)

rem Estas variables tienen prioridad sobre las de .env.
set PROCESS_ROLE=all
set PORT=3000
set SERVE_FRONTEND=true
set APP_BASE_URL=http://localhost:3000

echo.
echo [3/3] CRM Magnolia listo en:  http://localhost:3000
echo       Se abrira el navegador en unos segundos. Para detenerlo, cierra esta ventana.
echo.
start "" /b powershell -NoProfile -Command "Start-Sleep -Seconds 4; Start-Process 'http://localhost:3000'"
node --env-file=.env backend\dist\server.js
echo.
echo El CRM se detuvo. Si el puerto 3000 estaba ocupado, cierra el otro programa que lo use.
pause
