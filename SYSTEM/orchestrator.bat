@echo off
REM OpenKarandash агент обслуживания — запуск каждые 2 часа через Планировщик заданий Windows.
REM Создать задачу: «Планировщик заданий» → Создать задачу → Триггер: ежедневно, повторять каждые 2 часа.
REM Действие: запуск этого файла. Рабочая папка — корень проекта.
cd /d "C:\0_PROJECTS\projects-factory\MY_REPOS\OpenKarandash"
node SYSTEM/orchestrator.js
