@echo off
chcp 65001 >nul
rem Собирает геогессер для сайта в ..\dist\site (исходники в viewer\ не меняются).
rem Повторный запуск быстрый: готовые файлы не пересжимаются. Подробности - tools\build_site.py.
rem Файл должен иметь переводы строк CRLF.
cd /d "%~dp0tools"
py -3 build_site.py %*
pause
