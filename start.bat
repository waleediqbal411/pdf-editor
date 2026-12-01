@echo off
cd /d "%~dp0"
rem Libraries are bundled in vendor, so no install step is needed.
start "" http://localhost:5173
node server.js
