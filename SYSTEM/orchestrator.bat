@echo off
REM OpenKarandash агент обслуживания — запуск каждый час через Планировщик заданий Windows.
REM Создать задачу: «Планировщик заданий» → Создать задачу → Триггер: ежедневно, повторять каждые 1 час.
REM Действие: запуск этого файла. Рабочая папка — корень проекта.
REM Живой ход (сессия) отсюда не запускается: он — только по флагу --session.
cd /d "C:\0_PROJECTS\projects-factory\MY_REPOS\OpenKarandash"
node SYSTEM/orchestrator.js
