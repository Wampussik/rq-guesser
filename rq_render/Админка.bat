@echo off
chcp 65001 >nul
cd /d "%~dp0viewer"
title Royal Quest - админка локаций (не закрывай, пока работаешь)

rem Типы локаций для геогессера и ручная привязка карт. Настройки пишутся в
rem viewer\admin.json, поэтому нужен server.py (простой http.server писать не умеет).
rem Тот же сервер 127.0.0.1:8765, что у вьюера и геогессера.
rem Файл должен иметь переводы строк CRLF.

if not exist "locations.js" (
  echo Ещё ничего не выгружено. Сначала запусти «Экспорт локаций.bat».
  pause
  exit /b 1
)

start "" "http://127.0.0.1:8765/admin.html"
py -3 server.py 8765
if errorlevel 1 (
  echo.
  echo Не удалось запустить сервер через py. Нужен Python 3 ^(py launcher^).
  echo Если сервер уже запущен другим окном - админка всё равно откроется, это окно можно закрыть.
  pause
)
