@echo off
REM Starts the local RTSP stream server. While it runs, any video added in
REM "Live" mode is served to the analyzer as a real camera stream
REM (rtsp://localhost:8554/run<N>) by ffmpeg, exactly like a CCTV feed.
REM Without it, Live mode still works: the analyzer plays the file at 1x itself.
if exist "C:\mediamtx\mediamtx.exe" (
  cd /d C:\mediamtx
  mediamtx.exe
) else (
  echo MediaMTX not found in C:\mediamtx - see README.md, section 2.
  pause
)
