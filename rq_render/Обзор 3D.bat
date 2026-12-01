@echo off
chcp 65001 >nul
cd /d "%~dp0viewer"
title Royal Quest - обзор 3D (не закрывай, пока смотришь)

rem Обзор всех локаций в 3D и замечания по отображению. Замечания пишутся в
rem viewer\review.json, скриншоты - в viewer\review\ (поэтому нужен server.py).
rem Тот же сервер 127.0.0.1:8765, что у вьюера и геогессера.
rem Файл должен иметь переводы строк CRLF.

if not exist "locations.js" (
  echo Ещё ничего не выгружено. Сначала запусти «Экспорт локаций.bat».
  pause
  exit /b 1
)

start "" "http://127.0.0.1:8765/review.html"
py -3 server.py 8765
if errorlevel 1 (
  echo.
  echo Не удалось запустить сервер через py. Нужен Python 3 ^(py launcher^).
  echo Если сервер уже запущен другим окном - обзор всё равно откроется, это окно можно закрыть.
  pause
)
