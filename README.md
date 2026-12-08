# КБЖУ по фото

PWA для себя и пары друзей: фотографируешь еду, Claude определяет продукты и вес порции, калории и БЖУ берутся из базы продуктов, а не выдумываются моделью.

## Как устроено

- **Распознавание** (`app/recognize.py`): один запрос к Claude (по умолчанию Sonnet 5.5, effort `low`, ~2–3 цента за фото). Ответ — JSON-схема: продукты, граммы, оценка КБЖУ на 100 г и уверенность.
- **Коуч** (`app/coach.py`): чат с доступом к дневнику, ответ приходит потоком. Обычные вопросы идут в Sonnet 5.5 (`COACH_MODEL`), а программа тренировок и разбор прогресса — в Opus 5.5 (`COACH_HEAVY_MODEL`): по кнопке, с которой открыт чат, или по словам в сообщении. Если поставить обе одинаковыми, всё пойдёт в одну модель.
- **Числа** (`app/foods.py`, `app/drafts.py`): каждый продукт ищется в SQLite FTS5 (USDA, свои продукты). Из близких по тексту выбирается тот, чья калорийность ближе к оценке модели. Если совпадения нет или оно отличается больше чем вдвое, остаётся оценка модели с пометкой «оценка ИИ».
- **Черновик**: перед записью можно поправить граммы, выбрать другой продукт из базы, добавить или убрать продукты.
- **Лимиты** (`app/usage.py`): каждый вызов логируется с токенами и ценой. У каждого пользователя дневной лимит в $, плюс общий месячный потолок.
- **Пользователи**: вход по приглашениям. Админ создаёт ссылку в настройках, по ней друг регистрируется.

## Локальная разработка

```bash
uv sync
cp .env.example .env        # для распознавания нужен ANTHROPIC_API_KEY
.venv/bin/python -m scripts.dev_seed   # пользователь dev / devpassword и несколько продуктов
.venv/bin/uvicorn app.main:app --port 8010 --reload
.venv/bin/pytest -q
```

## База продуктов USDA

Скачай CSV «SR Legacy» (и по желанию «Foundation Foods») на https://fdc.nal.usda.gov/download-datasets и загрузи:

```bash
python -m scripts.import_usda FoodData_Central_sr_legacy_food_csv_*.zip
```

Повторный запуск обновляет прежние USDA-строки на месте (по FDC id), так что записанные приёмы пищи остаются привязаны к продуктам. Свои продукты не трогаются.

## Деплой на de-vpn

TLS для всех приложений на сервере терминирует nginx из `/root/expense-tracker`. Это приложение подключается к его docker-сети `expense-tracker_default` как контейнер `food-tracker`.

1. DNS: A-запись поддомена → IP сервера.
2. Код и настройки:
   ```bash
   git clone <repo> /root/food-tracker && cd /root/food-tracker
   cp .env.example .env   # ключ API, SECRET_KEY, лимиты
   ./deploy.sh
   ```
3. Сертификат: вставить только 80-й блок из `deploy/nginx-food.conf` в `/root/expense-tracker/nginx.conf.template`, перезапустить nginx, выпустить сертификат:
   ```bash
   cd /root/expense-tracker
   docker compose run --rm --entrypoint certbot certbot certonly --webroot -w /var/www/certbot -d <поддомен>
   ```
   Затем добавить 443-й блок и `docker compose restart nginx`.
4. База и первый пользователь:
   ```bash
   docker compose -f /root/food-tracker/docker-compose.yml exec food-tracker python -m scripts.import_usda data/sr_legacy.zip
   docker compose -f /root/food-tracker/docker-compose.yml exec food-tracker python -m scripts.create_user <логин> --admin
   ```

## Бэкапы

`scripts/backup.sh` каждую ночь снимает копию базы в `data/backups` (хранятся 3 последние), а по воскресеньям отправляет её в Telegram ботом tg-assistant. Получатель — `BACKUP_TG_CHAT_ID` в `.env`, токен бота берётся из `/root/tg-assistant/.env`.

```bash
crontab -e   # 15 3 * * * /root/food-tracker/scripts/backup.sh >> /var/log/food-backup.log 2>&1
./scripts/backup.sh --send   # проверить отправку прямо сейчас
```

Восстановление: остановить контейнер, `gunzip` копию в `data/food.db`, удалить `food.db-wal` и `food.db-shm`, запустить.

Миниатюры фото еды (~20 КБ, 320 px) лежат в `data/photos` и хранятся `PHOTO_KEEP_DAYS` дней (по умолчанию 30, `0` — не сохранять совсем); черновики, которые так и не записали, удаляются через сутки. В бэкап для Telegram фото не входят — после восстановления базы карточки просто покажут иконки.

## Напоминания (Web Push)

Один раз на сервере сгенерировать ключи и дописать в `.env` вместе с `VAPID_SUBJECT` (`mailto:` или `https:` для связи):

```bash
docker compose exec food-tracker python -m scripts.vapid
```

На iPhone уведомления приходят только приложению, добавленному на экран «Домой» (iOS 16.4+). Включаются в настройках приложения. Новые ключи отменяют все подписки устройств.

## Своя нейронка (MCP)

Каждый пользователь может подключить свой дневник к своему ассистенту (Claude, ChatGPT, Cursor, Claude Code). Для этого в приложении есть удалённый MCP-сервер (Streamable HTTP) — `app/mcp_server.py` на официальном SDK `mcp` 2.x.

- **Ключ.** Выдаётся в профиле, раздел «Своя нейронка», и показывается один раз. В базе лежит только sha256 (`profiles.mcp_token_hash`). Новый ключ заменяет старый, кнопка «Отозвать» гасит его.
- **Как передать ключ.** Заголовок `Authorization: Bearer ftm_…` на `https://<домен>/mcp` или секретный адрес `https://<домен>/mcp/k/ftm_…` — для Claude.ai и ChatGPT, где custom connector без OAuth не умеет задавать заголовки. В логе uvicorn ключ из адреса заменяется на `***`, но nginx пишет адрес целиком. Где можно, лучше передавать ключ заголовком.
- **Только чтение, только свои данные.** Каждый инструмент читает пользователя, которому принадлежит ключ:
  - `get_profile` — норма, цель, «сегодня» и часовой пояс;
  - `get_day` — приёмы пищи и КБЖУ за день, вес, шаги и активные ккал из Apple Health, тренировки;
  - `get_meals` — все приёмы пищи с продуктами за период, до 31 дня;
  - `get_diary` — итоги по дням, до 92 дней: КБЖУ, вода, вес, шаги, активные ккал, минуты и ккал тренировок;
  - `get_weight` — взвешивания, тренд и прогноз;
  - `get_workouts` — тренировки с подходами, до 92 дней и 50 штук;
  - `get_program`;
  - `get_training_stats`;
  - `get_exercise_history`;
  - `get_measurements`.

  Ответы — компактный JSON, даты — в часовом поясе пользователя. Данные Apple Health помечены, у тренировок есть `source` (`watch` — с часов). В описании сервера и инструментов прямо сказано, чего в приложении нет: сна, пульса вне тренировок, состава тела. Так нейронка не будет их выдумывать.
- **Лимиты и лог.** Не больше 60 запросов в минуту на пользователя (ответ 429) и 2000 вызовов инструментов за сутки. Каждый вызов попадает в таблицу `mcp_calls`: инструмент, аргументы, время, ошибка. В профиле видно число вызовов за сутки.
- **Без состояния.** Сервер работает в режиме `stateless_http` и отвечает простым JSON, ничего не храня между запросами. Деплой не рвёт подключения.

Проверка вручную:

```bash
curl -s https://<домен>/mcp -H "Authorization: Bearer $KEY" -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_day","arguments":{}}}'
```

Или MCP Inspector: `npx @modelcontextprotocol/inspector`, транспорт Streamable HTTP, адрес с ключом.

**Свой GPT в ChatGPT.** Свой MCP-сервер в ChatGPT официально подключают только Pro и Business. Поэтому те же инструменты есть и как обычный REST под `/api/ext/*`: тот же ключ в `Authorization: Bearer`, тот же лог (в `mcp_calls` с приставкой `gpt:`) и те же лимиты. Код — `app/routers/ext.py`. Схема для «Импортировать из URL» в редакторе GPT: `https://<домен>/api/ext/openapi.json`. Пошаговая инструкция и готовый текст инструкций для GPT показываются в профиле вместе с ключом. Каждый делает свой GPT со своим ключом и доступом «Только мне»: GPT с ключом внутри показывает данные владельца ключа любому, с кем им поделились.

**Этап 2 (не сделан):**
- **OAuth 2.1 и dynamic client registration (RFC 7591).** Тогда коннектор подключается кнопкой, без ручного ключа: клиент сам регистрируется, пользователь входит своим логином и подтверждает доступ. Что для этого нужно:
  - `/.well-known/oauth-protected-resource` и `/.well-known/oauth-authorization-server`;
  - `/authorize` со страницей согласия поверх обычного входа;
  - `/token` с PKCE и refresh-токенами;
  - `/register`.

  В SDK для этого есть `auth_server_provider` и `token_verifier`. Личный ключ останется для клиентов попроще.
- **Инструменты на запись.** «Записать еду» (продукты с граммами или КБЖУ) и «записать вес», со scope `write`, отдельным от чтения. Клиенты показывают такие вызовы как требующие подтверждения (`readOnlyHint: false`).

## APK для Android

На Android приложение ставится и без APK: Chrome → «Установить приложение». APK нужен, чтобы просто переслать файл. Это Trusted Web Activity — оболочка на 1 МБ, которая открывает сайт через Chrome без адресной строки, так что обновления сайта приходят сами и пересобирать APK не надо. Нужен Android 7+ и Chrome.

Рецепт сборки — `android/twa-manifest.json`. Ключ подписи `android/release.keystore` и пароль `android/keystore-password.txt` в git не попадают (репозиторий публичный), копия лежит на сервере в `data/android-key/`. Без этого ключа новую версию APK нельзя поставить поверх старой.

Сборка (нужны JDK 17 и Android SDK, пути к ним — в `~/.bubblewrap/config.json`):

```bash
cd android && npm ci
export BUBBLEWRAP_KEYSTORE_PASSWORD="$(cat keystore-password.txt)" BUBBLEWRAP_KEY_PASSWORD="$BUBBLEWRAP_KEYSTORE_PASSWORD"
npm run build        # → app-release-signed.apk
```

Скачивание из приложения: файл, положенный на сервере в `data/android/kbju.apk`, отдаётся по `/app.apk` без входа, а в профиле появляется строка «Приложение для Android» (на Android скачивает, на остальных устройствах делится ссылкой). Деплой для замены файла не нужен:

```bash
scp android/app-release-signed.apk de-vpn:/root/food-tracker/data/android/kbju.apk
```

Адресную строку Chrome убирает, только если сайт подтверждает APK: в `.env` на сервере должны быть `ANDROID_PACKAGE` (как `packageId` в рецепте) и `ANDROID_CERT_SHA256` (отпечаток ключа: `keytool -list -v -keystore android/release.keystore`), они отдаются в `/.well-known/assetlinks.json`.
