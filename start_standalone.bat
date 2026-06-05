@echo off
title Bon-Kamera Standalone Server
cd /d "%~dp0"

if not exist node_modules (
    echo [INFO] node_modules nicht gefunden. Installiere Abhaengigkeiten...
    call npm install
)

echo [INFO] Starte Standalone Server...
call npm start
pause
