# Техдок: домен и сертификат для Support Hub (ВМ v00osp-linuxtst)

**Цель:** дать сервису Support Hub (та же ВМ, что и RAG-оркестратор) доменное имя
`support-hub.corp.tander.ru` с TLS-сертификатом Tander internal CA.
Сервис занимает порт **8011** (API + веб-интерфейс), наружу открывается только через nginx.

**Главный принцип:** существующая конфигурация nginx для rag-dash **не изменяется вообще**.
Новый домен добавляется отдельным файлом сайта — оркестратору, дашборду и CraftTalk-интеграции
ничего не грозит.

---

## 0. Кто что делает (разделение ролей)

| # | Действие | Кто |
|---|---|---|
| 1 | DNS-заявка на A-запись `support-hub.corp.tander.ru → 10.9.79.252` | **Мы** (там же, где заказывали rag-dash) |
| 2 | CSR на ВМ (`/etc/nginx/ssl/hub.key` + `hub.csr`) | **Мы** (есть sudo) |
| 3 | Отправка CSR команде Тандера (PKI/IT) на подпись | **Мы** |
| 4 | Установка подписанного серта (`hub.crt`/`hub-fullchain.crt`) | **Мы** |
| 5a | Сверка внутреннего конфига: `cat /etc/nginx/sites-enabled/support-hub` → прислать вывод вендору | **Мы** (вендор сверяет) |
| 5b | Внешний конфиг `/etc/nginx/sites-available/support-hub-external` + symlink + reload | **Мы** (наш nginx; имя НЕ `support-hub` — занято внутренним конфигом вендора!) |
| 6 | Привязка 8011 к `127.0.0.1` (если `ss` покажет `0.0.0.0`) — правка их `sites-enabled/support-hub`, затем reload nginx | **Вендор** (их слой; перезапускать app-сервисы не нужно — reload nginx) |
| 7 | ~~Внешний URL приложения~~ — НЕ НУЖНО: фронтенд статический, все пути API относительные (same-origin), `.env` не трогаем | — |
| 8 | Проверки домена/серта/оркестратора (curl, Tag-клик) — шаги 6–7 дока | **Мы** |
| 9 | Функциональные проверки WS и загрузки вложений 30–50 МБ | **Вендор** (из их интерфейса), мы фиксируем результат |

Итого: **мы делаем шаги 1–5, 8; вендор — 6, 9**. Вендору передаём только этот док —
ему важны разделы 5 (как выглядит проксирование), 6–7 (что проверить/поправить у себя) и 9 (что протестировать).

**Архитектура двухслойная:**

```
nginx (НАШ, 443) support-hub.corp.tander.ru
    → proxy_pass 127.0.0.1:8011
        ↓
внутренний nginx-слой Support Hub (/etc/nginx/sites-enabled/support-hub,
listen 127.0.0.1:8011): статика frontend/dist + location /api/, /ws, /healthz
    → proxy_pass 127.0.0.1:8010 (support-hub-api)
```

Порт 8011 слушает **сам nginx** (внутренний слой), а не `support-hub-api`.

---

## 1. Текущая схема (что нельзя задеть)

```
Клиенты / CraftTalk / Mattermost
        │
        ▼
  nginx (10.9.79.252, порты 80/443)
        │
        ├─ rag-dash.corp.tander.ru  → 127.0.0.1:8000  (RAG-оркестратор: дашборд, API, Tag webhook)
        ├─ 10.9.79.252 /api/v1/*    → 127.0.0.1:8000  (CraftTalk шлёт по IP — БЕЗ редиректов!)
        ├─ 10.9.79.252 /health      → 127.0.0.1:8000  (мониторинг)
        └─ support-hub.corp.tander.ru → 127.0.0.1:8011  (ДОБАВЛЯЕМ)
```

**Файлы, которые НЕ трогаем:**

| Путь | Что это |
|---|---|
| `/etc/nginx/sites-available/rag-https` | Конфиг rag-dash (редактировать запрещено) |
| `/etc/nginx/ssl/rag.crt`, `rag.key` | Сертификат/ключ rag-dash (новый домен получит СВОИ файлы) |
| Блок `default_server` по IP в rag-https | CraftTalk-пути, не удалять и не менять |

Все действия с nginx — **только `nginx -t` и `systemctl reload nginx`** (не `restart`!
reload не рвёт активные соединения CraftTalk).

---

## 2. Шаг 1 — DNS-запись

Заказать у владельцев DNS (там же, где заказывали `rag-dash.corp.tander.ru`) A-запись:

```
support-hub.corp.tander.ru  →  A  →  10.9.79.252
```

Проверка после создания (может занять время на репликацию):

```bash
nslookup support-hub.corp.tander.ru
# или с ВМ:
getent hosts support-hub.corp.tander.ru
```

---

## 3. Шаг 2 — CSR для Tander CA

Выполняется **на ВМ**. Ключ и CSR — отдельные файлы `hub.*`, существующий `rag.key`
НЕ перегенерируется (иначе сломается текущий серт rag-dash):

```bash
sudo mkdir -p /etc/nginx/ssl

sudo openssl req -new -nodes -newkey rsa:2048 \
    -keyout /etc/nginx/ssl/hub.key \
    -out /etc/nginx/ssl/hub.csr \
    -subj "/C=RU/ST=Krasnodar/L=Krasnodar/O=CJSC Tander/OU=DIT/CN=support-hub.corp.tander.ru" \
    -addext "subjectAltName=DNS:support-hub.corp.tander.ru"
```

- CN и SAN = `support-hub.corp.tander.ru` (IP в SAN не нужен — доступ только по домену).
- Права на ключ: `sudo chmod 600 /etc/nginx/ssl/hub.key`.

Отправить `/etc/nginx/ssl/hub.csr` команде Тандера (PKI/IT) на подпись.
Просить вернуть: сертификат + цепочку (intermediate + root), если выдают отдельными файлами.

---

## 4. Шаг 3 — установка подписанного сертификата

Когда вернут подписанный `.crt`:

```bash
# сам сертификат
sudo cp <подписанный>.crt /etc/nginx/ssl/hub.crt

# цепочка (если дали отдельными файлами): собрать fullchain
# ПРОВЕРЬТЕ порядок: сначала сертификат домена, потом intermediate, потом root
cat hub.crt intermediate.crt root.crt | sudo tee /etc/nginx/ssl/hub-fullchain.crt > /dev/null
```

Проверить, что сертификат соответствует ключу и домену:

```bash
# даты, CN, SAN
sudo openssl x509 -in /etc/nginx/ssl/hub.crt -noout -subject -dates -ext subjectAltName

# совпадение публичных ключей серта и ключа (должны быть равны)
sudo openssl x509 -in /etc/nginx/ssl/hub.crt -noout -pubkey | sha256sum
sudo openssl pkey -in /etc/nginx/ssl/hub.key -pubout | sha256sum
```

---

## 5. Шаг 4 — конфиг nginx (новый файл, существующие не трогаем)

**ВНИМАНИЕ: имя файла — `support-hub-external`, НЕ `support-hub`.**
Имя `support-hub` уже занято внутренним конфигом вендора (`/etc/nginx/sites-enabled/support-hub`,
порт 8011: статика + `/api/` + `/ws` + `/healthz` → 8010). Создание файла с тем же именем
затрёт их конфиг.

**Перед созданием — сверка с вендором (шаг 5a из раздела 0):**

```bash
cat /etc/nginx/sites-enabled/support-hub
```

Вендор ожидает увидеть: `root .../frontend/dist`, `client_max_body_size 51m`,
`location /api/ → 8010`, `location /ws → 8010` (с Upgrade-заголовками), `/healthz → 8010`.
Вывод прислать вендору — только после его подтверждения включаем наш внешний сайт.

Создать `/etc/nginx/sites-available/support-hub-external`:

```nginx
# =============================================================================
# Support Hub — ВНЕШНИЙ слой nginx (/etc/nginx/sites-available/support-hub-external)
# Домен: https://support-hub.corp.tander.ru → 127.0.0.1:8011 (внутренний nginx-слой:
#        статика + /api/ + /ws + /healthz → 127.0.0.1:8010)
# Файл независим от rag-https и от внутреннего support-hub (вендора).
#
# ВАЖНО (специфика Support Hub, подтверждено вендором):
#  - client_max_body_size 51m: вложения до 50 МБ (БЗ) и 25 МБ (диалоги).
#    Каждый слой nginx проверяет размер ДО проксирования — при меньшем лимите
#    крупные файлы падают с 413, даже если внутренние слои разрешают.
#  - WebSocket (/ws): без Upgrade-заголовков wss:// не работает —
#    история, уведомления и живые сообщения не будут обновляться.
#    Upgrade передаётся по цепочке: внешний слой → 8011 → 8010.
# =============================================================================
server {
    listen 443 ssl;
    server_name support-hub.corp.tander.ru;

    ssl_certificate /etc/nginx/ssl/hub-fullchain.crt;
    ssl_certificate_key /etc/nginx/ssl/hub.key;
    ssl_protocols TLSv1.2 TLSv1.3;

    client_max_body_size 51m;

    location / {
        proxy_pass http://127.0.0.1:8011;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_http_version 1.1;
        proxy_connect_timeout 10s;
        proxy_read_timeout 130s;
        proxy_send_timeout 130s;
    }

    # WebSocket: живой чат и уведомления
    location /ws {
        proxy_pass http://127.0.0.1:8011;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 3600s;
    }
}

server {
    listen 80;
    server_name support-hub.corp.tander.ru;
    return 301 https://support-hub.corp.tander.ru$request_uri;
}
```

> **Примечание про redirect 80→443:** подтверждено вендором как безопасное —
> CraftTalk ходит по IP (`default_server` по IP остаётся у rag-dash), наш домен по HTTP
> никто не использует. Если появится интеграция по HTTP — заменим редирект на прокси.

Включить сайт и применить:

```bash
sudo ln -sf /etc/nginx/sites-available/support-hub-external /etc/nginx/sites-enabled/support-hub-external
sudo nginx -t                 # ОБЯЗАТЕЛЬНО: config test ok
sudo systemctl reload nginx   # именно reload, не restart
```

`nginx -t` должен вывести `syntax is ok` и `test is successful`. Если ошибка —
`sudo rm /etc/nginx/sites-enabled/support-hub-external && sudo systemctl reload nginx` и разбираться.

---

## 6. Шаг 5 — проверка приложения Support Hub

```bash
# на каком адресе слушает 8011 (важно!):
ss -tlnp | grep 8011
```

- `127.0.0.1:8011` (процесс nginx) — правильно: наружу сервис доступен ТОЛЬКО через
  внешний слой с TLS. Готово.
- `0.0.0.0:8011` — внутренний слой торчит наружу по HTTP без TLS. Правка в КОНФИГЕ
  ВЕНДОРА (`/etc/nginx/sites-enabled/support-hub`: `listen 127.0.0.1:8011;` — делает вендор),
  затем применяется через nginx:

```bash
sudo nginx -t && sudo systemctl reload nginx
```

> Порт 8011 слушает **сам nginx** (внутренний слой вендора), а не `support-hub-api` —
> поэтому перезапускать сервисы приложения не нужно, достаточно reload nginx.

**Внешний URL приложения настраивать НЕ нужно** (по данным вендора): фронтенд статический,
все пути API относительные (same-origin). В `~/Support_hub/.env` менять ничего не требуется —
кроме правила ниже.

> **НЕ менять** в их `.env` переменную `TAG_RATING_BUTTON_URL` — она указывает на
> оркестратор (`https://rag-dash.corp.tander.ru/api/tag/rating?secret=...`), домен
> оркестратора не меняется.

---

## 7. Шаг 6 — проверки после установки

```bash
# 1. Новый домен отвечает (сначала с -k, если CA ещё не в клиенте; cert покажем ниже)
curl -I https://support-hub.corp.tander.ru/
curl -k https://support-hub.corp.tander.ru/ -o /dev/null -w "%{http_code}\n"

# 2. Сертификат валиден и отдаётся полная цепочка:
echo | openssl s_client -connect support-hub.corp.tander.ru:443 -servername support-hub.corp.tander.ru 2>/dev/null | openssl x509 -noout -subject -issuer -dates
# verify error должен отсутствовать на машине с Tander CA:
echo | openssl s_client -connect support-hub.corp.tander.ru:443 2>/dev/null | grep -E "Verify return"
```

**Проверки «не сломали оркестратор» (все должны пройти как раньше):**

```bash
curl -s https://rag-dash.corp.tander.ru/health          # дашборд/API по домену
curl -sk https://10.9.79.252/health                     # мониторинг по IP
curl -sk -X POST https://10.9.79.252/api/v1/message ... # путь CraftTalk по IP (тестовый запрос)
```

Плюс функциональный тест Tag-пилота: клик по кнопке оценки в Mattermost — в журнале
оркестратора должна появиться строка `SUPPORT HUB: rating forwarded`
(`sudo journalctl -u rag-orchestrator -n 50 | grep "SUPPORT HUB"`).

**Функциональные проверки специфичных вещей Support Hub (по подтверждению вендора):**

- WebSocket: открыть их интерфейс — история/уведомления/сообщения должны обновляться
  в реальном времени без переподключений (разрывы раз в ~2 мин = забыт длинный таймаут `/ws`).
- Крупные вложения: загрузить файл 30–50 МБ — не должно быть ошибки 413
  (проверяет лимит `client_max_body_size 51m`).

**Доверие к сертификату:** доменные сертификаты Tander CA работают у клиентов, где
установлен корпоративный корневой CA (браузеры на корп. машинах — обычно да;
тестовая ВМ — CA установлен скриптом `setup_nginx_https_v2.sh`). Если кто-то из внешних
систем (например, сервер Mattermost) делает исходящие HTTPS-запросы на этот домен и не
доверяет Tander CA — либо установить CA туда, либо вернуться к варианту публичного
сертификата (GlobalSign, как делали для guidance.magnit.ru).

**Health-check Support Hub (по данным вендора):** мониторингу отдавать путь **`/healthz`**
(глубже — **`/readyz`**). Оба отвечают и напрямую на 8011, и через домен:

```bash
curl -k https://support-hub.corp.tander.ru/healthz
```

---

## 8. Откат

```bash
sudo rm /etc/nginx/sites-enabled/support-hub-external
sudo nginx -t && sudo systemctl reload nginx
```

Файлы сертификата в `/etc/nginx/ssl/hub.*` можно оставить (не мешают) или удалить.

---

## 9. Чек-лист «НЕЛЬЗЯ»

- ❌ Не редактировать `/etc/nginx/sites-available/rag-https`
- ❌ Не трогать `/etc/nginx/ssl/rag.crt` / `rag.key` (в т.ч. не перегенерировать ключ!)
- ❌ Не делать `systemctl restart nginx` — только `reload`
- ❌ Не удалять блок `default_server` по IP (там CraftTalk и мониторинг)
- ❌ Не открывать порт 8011 в firewall наружу — только `127.0.0.1`
- ❌ Не создавать свой файл сайта с именем `support-hub` — занято внутренним конфигом вендора
  (наш файл: `support-hub-external`)
- ❌ Не занижать `client_max_body_size 51m` (вложения до 50 МБ упадут с 413)
- ❌ Не менять `TAG_RATING_BUTTON_URL` в `~/Support_hub/.env`
- ✅ Перед применением всегда: `sudo nginx -t`
