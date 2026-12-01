@echo off
chcp 65001 >nul
cd /d "%~dp0viewer"
title Royal Quest - сравнение оригинал и HD (не закрывай, пока смотришь)

rem Вьюер грузит scene.json и меши через fetch, а с file:// браузер это
rem запрещает, поэтому поднимаем локальный сервер на 127.0.0.1:8765.
rem three.js лежит в vendor\three, интернет не нужен.
rem Файл должен иметь переводы строк CRLF.

if not exist "locations.js" (
  echo Ещё ничего не выгружено. Сначала запусти «Экспорт локаций.bat».
  pause
  exit /b 1
)

set "LOC=%~1"
if "%LOC%"=="" set "LOC=126407"
start "" "http://127.0.0.1:8765/compare.html?loc=%LOC%"
py -3 server.py 8765
if errorlevel 1 (
  echo.
  echo Не удалось запустить сервер через py. Нужен Python 3 ^(py launcher^).
  pause
)
