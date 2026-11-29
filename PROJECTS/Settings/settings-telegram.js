// Подключение Telegram: ключ бота и id людей через запятую вводятся в двух полях
// и уезжают в .env по кнопке Save (серверная половина — telegram-server.js).
// Кнопка живёт циклом ADD → Save → Edit:
//   ADD  — данных в .env ещё нет, кнопка раскрывает поля;
//   Save — появляется, когда заполнены оба поля, и сохраняет их в .env;
//   Edit — данные уже сохранены, кнопка снова раскрывает поля, и после правки
//          она же превращается в Save, чтобы заменить имеющиеся значения.
// Отдельная кнопка Disconnect стирает ключ и гасит мост.
// Сам ключ сервер наружу не отдаёт: в поле лежит маска из точек, и она же уходит
// обратно, пока поле не тронули, — значит, ключ в .env менять не надо.
//
// Отдельный файл: у Telegram своё состояние (маска ключа, свои таймеры) и общих узлов с
// провайдерами у него нет, кроме одного вызова api() и самого окна настроек.
//
// На верхнем уровне файла ничего не выполняется: settings.js зовёт init(...) и получает
// наружу renderTelegram, startTelegramRefresh и stopTelegramRefresh.
window.SettingsTelegram = (function () {

    function init({ settingsModal, api }) {
        const telegramConnectButton = settingsModal.querySelector('#telegramConnectButton');
        const telegramDisconnectButton = settingsModal.querySelector('#telegramDisconnectButton');
        const telegramFields = settingsModal.querySelector('#telegramFields');
        const telegramTokenInput = settingsModal.querySelector('#telegramTokenInput');
        const telegramUsersInput = settingsModal.querySelector('#telegramUsersInput');
        const telegramStatus = settingsModal.querySelector('#telegramStatus');
        const telegramHint = settingsModal.querySelector('#telegramHint');

        // последний ответ /api/telegram/state: из него поля берут свои значения
        // в момент раскрытия, чтобы прошлая отменённая правка не оставалась
        let lastTelegramInfo = null;
        let telegramHasToken = false;
        // поля раскрыты на добавление/правку: пока человек в них, состояние с
        // сервера не затирает набранное, и кнопка показывает Save, а не Edit
        let telegramEditing = false;
        // трогали ли поле ключа в этом сеансе правки: пока нет — шлём null вместо значения,
        // и сервер оставляет ключ в .env как есть. Иначе правка одних только id
        // отправляла бы маску заново, а сервер на каждый Save гасил бы опрос и снова ходил в getMe
        let telegramTokenTouched = false;

        function bothFilled() {
            return Boolean(telegramTokenInput.value.trim() && telegramUsersInput.value.trim());
        }

        // одна кнопка на три состояния: сочетание «в правке» и «обе поля заполнены»
        // решает, что она говорит — Save (уехать в .env), Edit (данные уже там) или ADD
        function renderTelegramButton() {
            const asSave = telegramEditing && bothFilled();
            const asEdit = telegramHasToken && !asSave;
            telegramConnectButton.textContent = asSave ? 'Save' : asEdit ? 'Edit' : 'ADD';
            // синий цвет — призыв к действию (ADD, Save), обычный — служебный (Edit)
            telegramConnectButton.classList.toggle('provider__button--connect', !asEdit);
        }

        function renderTelegram(info) {
            if (!info) return;
            lastTelegramInfo = info;
            telegramHasToken = Boolean(info.tokenMask);
            // маска приходит с сервера и в поле выглядит точками; набранное человеком
            // затираем только когда он сейчас не в правке — иначе опрос каждые
            // несколько секунд стирал бы прямо набираемые значения
            if (!telegramEditing) {
                if (document.activeElement !== telegramTokenInput) telegramTokenInput.value = info.tokenMask || '';
                if (document.activeElement !== telegramUsersInput) telegramUsersInput.value = info.users || '';
            }

            telegramStatus.hidden = !info.connected;
            telegramStatus.textContent = info.connected ? 'Connected' : '';
            telegramDisconnectButton.hidden = !info.connected;
            // поля открывает человек — ADD или Edit; сами мы их не раскрываем
            if (!telegramEditing) telegramFields.hidden = true;
            renderTelegramButton();
            telegramConnectButton.setAttribute('aria-expanded', String(!telegramFields.hidden));

            // подсказки под полями нет — строка занята только ошибкой сохранения
            telegramHint.textContent = info.error || '';
            telegramHint.classList.toggle('telegram__hint--error', Boolean(info.error));
        }

        async function saveTelegram(token) {
            const info = await api('/api/telegram/save', {
                token,
                users: telegramUsersInput.value,
            });
            renderTelegram(info);
            return info;
        }

        // «этот ключ опрашивает кто-то ещё» — временная штука на стороне сервера
        // (пересменка после его же перезапуска), она гаснет сама за десятки секунд.
        // Открытая карточка об этом не узнает: сервер меняет состояние в памяти,
        // но никому его не шлёт — поэтому спрашиваем сами, пока окно на экране
        const TELEGRAM_REFRESH_MS = 4000;
        let telegramRefreshTimer = null;

        function startTelegramRefresh() {
            clearInterval(telegramRefreshTimer);
            telegramRefreshTimer = setInterval(() => {
                api('/api/telegram/state').then(renderTelegram);
            }, TELEGRAM_REFRESH_MS);
        }

        function stopTelegramRefresh() {
            clearInterval(telegramRefreshTimer);
            telegramRefreshTimer = null;
        }

        for (const input of [telegramTokenInput, telegramUsersInput]) {
            input.addEventListener('input', () => {
                if (input === telegramTokenInput) telegramTokenTouched = true;
                // ADD превращается в Save, как только заполнены оба поля
                renderTelegramButton();
            });
        }

        telegramConnectButton.addEventListener('click', async () => {
            // Save: оба поля заполнены — уезжают в .env. Ключ уходит только тот,
            // что набирали в этом сеансе правки; иначе сервер хранит прежний
            if (telegramEditing && bothFilled()) {
                const info = await saveTelegram(telegramTokenTouched ? telegramTokenInput.value : null);
                // сохранение удалось — поля закрываются, кнопка возвращается в Edit
                if (info.ok !== false && !info.error) {
                    telegramEditing = false;
                    telegramTokenTouched = false;
                    renderTelegram(info);
                }
                return;
            }
            // ADD / Edit: раскрывают поля на заполнение или прячут обратно (отмена)
            telegramEditing = !telegramEditing;
            telegramTokenTouched = false;
            if (telegramEditing) {
                // начинаем всегда с того, что лежит в .env сейчас: правка с прошлого
                // раза, отменённая закрытием полей, в них не остаётся
                telegramTokenInput.value = lastTelegramInfo?.tokenMask || '';
                telegramUsersInput.value = lastTelegramInfo?.users || '';
                telegramFields.hidden = false;
                telegramConnectButton.setAttribute('aria-expanded', 'true');
                renderTelegramButton();
                telegramTokenInput.focus();
            } else {
                telegramFields.hidden = true;
                telegramConnectButton.setAttribute('aria-expanded', 'false');
                renderTelegramButton();
            }
        });

        telegramDisconnectButton.addEventListener('click', async () => {
            // отключение стирает ключ: пустой ключ убирает строку в .env и гасит
            // опрос — id людей при этом остаются на месте
            telegramEditing = false;
            telegramTokenTouched = false;
            telegramTokenInput.value = '';
            await saveTelegram('');
        });

        return { renderTelegram, startTelegramRefresh, stopTelegramRefresh };
    }

    return { init };
})();
