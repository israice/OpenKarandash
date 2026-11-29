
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
git add .
git commit -m "v0.0.214 - screenshot added"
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
v0.0.215 - выпадающий список Model под слоем Karandash, не поверх красной рамки и окна комментария
v0.0.215a - передача сторожа не оставляет проект лежать, а подхват хода не теряет ответ (PR #16)
v0.0.216 - ход CLI переживает перезапуск сервера: процесс живёт вне сервера, вывод в файле, новый сервер подхватывает ход и доводит его в базе
v0.0.217 - короткий старт сессии: меньше повторного поиска и перечитывания файлов
v0.0.218 - размер файлов стал обязательной проверкой с базой долгов
v0.0.219 - домашняя работа берёт тип из Comment, живая проверка стилей мерит свежий CSS
v0.0.220 - проверка размера считает все текстовые файлы, кроме package-lock.json
v0.0.221 - flow.css разбит на 6 модульных CSS-файлов (каждый ≤400 стр.), правило 022
v0.0.222 - settings.css разбит на settings-core.css и settings-modules.css (каждый ≤400 стр.)
v0.0.223 - karandash.js разбит на karandash-state.js, karandash-ui.js, karandash-core.js (каждый ≤400 стр.)
v0.0.224 - any.js разбит на any-command.js и any-cli.js (каждый ≤400 стр.)
v0.0.225 - sessions.css разбит на sessions-panel.css и sessions-feed.css (каждый ≤400 стр.)
v0.0.226 - страница Feed зарегистрирована в базе и доступна в тулбаре
v0.0.227 - ноды «New» на вкладке Flow всегда видны, даже если активный поток восстановлен из БД не «New»
