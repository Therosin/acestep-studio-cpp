@echo off
setlocal

if "%ACESTEP_API_URL%"=="" set "ACESTEP_API_URL=http://localhost:8001"
if "%ACESTEP_API_EXE%"=="" if exist "..\acestep-cpp-api\dist\acestep-api.exe" set "ACESTEP_API_EXE=%CD%\..\acestep-cpp-api\dist\acestep-api.exe"

if not exist "node_modules" (
  echo Error: frontend dependencies are missing. Run setup.bat first.
  exit /b 1
)
if not exist "server\node_modules" (
  echo Error: server dependencies are missing. Run setup.bat first.
  exit /b 1
)

powershell -NoProfile -Command "try { Invoke-RestMethod -Uri '%ACESTEP_API_URL%/health' -TimeoutSec 2 | Out-Null; exit 0 } catch { exit 1 }"
if errorlevel 1 (
  if "%ACESTEP_API_EXE%"=="" (
    echo Error: the C++ compatibility API is not running at %ACESTEP_API_URL%.
    echo Set ACESTEP_API_EXE to the acestep-api.exe deployed beside ace-lm.exe and ace-synth.exe.
    exit /b 1
  )
  if not exist "%ACESTEP_API_EXE%" (
    echo Error: ACESTEP_API_EXE does not exist: %ACESTEP_API_EXE%
    exit /b 1
  )
  for %%I in ("%ACESTEP_API_EXE%") do set "ACESTEP_API_DIR=%%~dpI"
  echo Starting ACE-Step C++ compatibility API...
  start "ACE-Step C++ API" /D "%ACESTEP_API_DIR%" "%ACESTEP_API_EXE%"
)

echo Waiting for %ACESTEP_API_URL%...
for /l %%I in (1,1,30) do (
  powershell -NoProfile -Command "try { Invoke-RestMethod -Uri '%ACESTEP_API_URL%/health' -TimeoutSec 2 | Out-Null; exit 0 } catch { exit 1 }"
  if not errorlevel 1 goto api_ready
  timeout /t 1 /nobreak >nul
)
echo Error: the C++ compatibility API did not become healthy.
exit /b 1

:api_ready
start "ACE-Step Studio Server" /D "%~dp0server" cmd /k npm run dev
timeout /t 3 /nobreak >nul
start "ACE-Step Studio Frontend" /D "%~dp0" cmd /k npm run dev
timeout /t 2 /nobreak >nul
start http://localhost:3000

echo Studio: %ACESTEP_API_URL% -^> http://localhost:3001 -^> http://localhost:3000
