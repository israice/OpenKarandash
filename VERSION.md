
# RUN
node server.js

# RECOVERY
git log --oneline -n 5

Copy-Item .env $env:TEMP\.env.backup
git reset --hard
git clean -fd
Copy-Item $env:TEMP\.env.backup .env -Force
node server.js

# UPDATE
git add <файлы задачи поимённо>
git commit -m "vX.Y.Z - что сделано"
git push

# DEV LOG
v0.0.203 - до добовления noVNC
v0.0.204 - Penpot полностью удалён из проекта
v0.0.205 - TypeSafe полностью удалён из проекта
v0.0.206 - удалены неиспользуемые файлы конфигурации и список провайдеров
v0.0.207 - чат-сессии связаны с изолированными Linux desktop и OpenCode
v0.0.208 - перед добовлением проекта в github
v0.0.209 - Use a dedicated token for version PR validation (PR #3)
v0.0.210 - Wait for version PR checks before enabling auto-merge (PR #5)
v0.0.211 - Automate validated session updates from GitHub (PR #1)
v0.0.212 - Unify desktop automation in the OpenKarandash project (PR #8)
v0.0.213 - Fix persistent OpenCode binary selection (PR #10)
v0.0.214 - ход CLI переживает перезапуск сервера (PR #12)
v0.0.215 - передача сторожа не оставляет проект лежать, а подхват хода не теряет ответ (PR #16)
v0.0.216 - Refactor: split long files into modules (≤400 lines) (PR #20)
v0.0.217 - Refactor: split run-turn.js into modules (≤400 lines) (PR #22)
v0.0.218 - Refactor: split AGENTS.override.md into modules (≤400 lines) (PR #24)
v0.0.219 - Refactor: split docker main.py into modules (≤400 lines) (PR #26)
v0.0.228 - ошибка «column index out of range» от CLI pilocal теперь известная поломка: понятная причина для человека вместо сырокода, пара (CLI, модель) уходит в кулдаун (DOCS/decisions/065)
v0.0.229 - верхняя панель (.topbar) становится левой вертикальной рейкой (--rail-width вместо --topbar-height); все виды отступают слева от рейки; упрощение failure-judgment: убран жёсткий список известных ошибок CLI, connu ошибки не переводится на человеческий язык в коде; run-turn-ctx пишет id сессии CLI через setCliSession, run-turn-core читает через getCliSession; добавлен тест начала хода с cli-сессией (DOCS/decisions/144)
