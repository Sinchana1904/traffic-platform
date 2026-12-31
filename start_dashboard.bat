@echo off
REM Starts the Traffic Intelligence dashboard on http://localhost:8000
REM It activates the conda environment itself, so it can be double-clicked.
call conda activate traffic-cv 2>nul
python -c "import fastapi, ultralytics, torch" 2>nul
if errorlevel 1 (
  echo.
  echo  The Python packages were not found. Open "Anaconda Prompt" and run:
  echo      conda activate traffic-cv
  echo      cd /d C:\traffic_platform
  echo      start_dashboard.bat
  echo.
  pause
  exit /b 1
)
cd /d "%~dp0backend"
set TRAFFIC_DEVICE=0
start "" http://localhost:8000
python -m uvicorn app:app --port 8000
