@echo off
rem Double-click to create an invoice a client can pay online. See tools\invoice.ps1.
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0invoice.ps1" %*
pause
