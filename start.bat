@echo off
rem starts the metasync node. close this window to stop it
title MetaSync
cd /d "%~dp0node"
python run.py
rem it only gets here when it stopped by itself: keep the reason on screen
pause
