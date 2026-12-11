# Техдок: внутренние сертификаты Tander CA для доменов на ВМ (опыт rag-dash и далее)

**Назначение файла:** пошаговый справочник «как мы получаем и ставим TLS-сертификат,
подписанный внутренним CA Тандера, для домена на нашей ВМ». Основной кейс —
`rag-dash.corp.tander.ru` (сделано), новый кейс — `support-hub.corp.tander.ru`
(процесс идентичен, отличия в разделе 5).

**ВМ:** `kvasha_sn@v00osp-linuxtst` (`10.9.79.252`), nginx, конфиги в
`/etc/nginx/sites-available/`, серты в `/etc/nginx/ssl/`.

---

## 1. Общая схема

```
1. Генерируем на ВМ приватный ключ + CSR (openssl, SAN = домен)
2. Отправляем CSR команде Тандера (PKI/IT) — они подписывают внутренним CA
3. Получаем .crt (+ цепочку intermediate/root, если выдают)
4. Проверяем серт (CN/SAN, сроки, совпадение с ключом)
5. Кладём в /etc/nginx/ssl/, подключаем в nginx-конфиге
6. nginx -t → reload → проверка изнутри и снаружи
```

Альтернатива (только fallback/тесты): **самоподписанный** серт — его создаёт
`setup_nginx_https_v2.sh`. Браузеры ругаются, внешние системы могут не принять.
Для постоянной работы — только Tander CA.

---

## 2. Что было сделано для rag-dash.corp.tander.ru (хронология)

1. **Изначально** стоял самоподписанный серт: `setup_nginx_https_v2.sh` создал
   `/etc/nginx/ssl/rag.crt` + `/etc/nginx/ssl/rag.key` (CN=10.9.79.252, срок 365 дней).
2. Скриптом **`generate_csr.sh`** сгенерировали заново ключ + CSR:
   - CN=`rag-dash.corp.tander.ru`
   - SAN=`DNS:rag-dash.corp.tander.ru,IP:10.9.79.252` — и имя, и IP, потому что ключ
     перегенерировался, а доступ нужен обоими способами (CraftTalk шлёт по IP!)
   - файлы: `/etc/nginx/ssl/rag.key`, `/etc/nginx/ssl/rag.csr`
3. **`rag.csr` отправили команде Тандера (PKI/IT)** — контакт тот же канал, где
   согласовывали домен. Они подписали внутренним CA и вернули `.crt`.
4. Подписанный серт **заменили**: `sudo cp signed.crt /etc/nginx/ssl/rag.crt`,
   `server_name` в конфиге уже содержал домен → `sudo nginx -t && sudo systemctl restart nginx`.
5. Проверка: `openssl s_client` — issuer внутренний Tander CA, verify OK на машинах
   с корпоративным CA.

**Важно:** при выпуске серта через CSR **ключ нельзя менять** после подписи — серт
подписан ровно под тот публичный ключ, что был в CSR. Перегенерация ключа = перевыпуск серта.

---

## 3. Типовой процесс для нового домена (команды)

### 3.1. CSR (на ВМ)

```bash
sudo mkdir -p /etc/nginx/ssl

sudo openssl req -new -nodes -newkey rsa:2048 \
    -keyout /etc/nginx/ssl/<имя>.key \
    -out /etc/nginx/ssl/<имя>.csr \
    -subj "/C=RU/ST=Krasnodar/L=Krasnodar/O=CJSC Tander/OU=DIT/CN=<домен>" \
    -addext "subjectAltName=DNS:<домен>"
```

- `<имя>` — короткое имя файла (у rag-dash `rag`, у support-hub `hub`). **Каждому домену —
  свои файлы ключа/серта**, чужие не трогать и не перегенерировать.
- `subjectAltName` — обязателен: современные клиенты смотрят только в SAN, CN уже недостаточен.
- IP в SAN добавляем **только если** к сервису будут обращаться по IP
  (`-addext "subjectAltName=DNS:<домен>,IP:<адрес>"`).
- Права: `sudo chmod 600 /etc/nginx/ssl/<имя>.key`, `sudo chmod 644 <имя>.csr`.

### 3.2. Отправка на подпись

- Куда: команде Тандера (PKI/IT) — тем же каналом, где заказывали домен
  (для rag-dash и сейчас support-hub это работает).
- Просить вернуть: **сертификат домена + цепочку** (intermediate, root) — если выдают
  отдельными файлами, соберём fullchain.
- В письме приложить содержимое CSR (`cat <имя>.csr`) или файл.

### 3.3. Проверка полученного серта (до установки)

```bash
# CN, SAN, сроки, issuer
sudo openssl x509 -in <имя>.crt -noout -subject -issuer -dates -ext subjectAltName

# серт соответствует нашему ключу? (две суммы должны совпасть)
sudo openssl x509 -in <имя>.crt -noout -pubkey | sha256sum
sudo openssl pkey -in /etc/nginx/ssl/<имя>.key -pubout | sha256sum
```

### 3.4. Установка

```bash
# сам сертификат
sudo cp <подписанный>.crt /etc/nginx/ssl/<имя>.crt

# цепочка, если выдали отдельными файлами (порядок: домен → intermediate → root)
cat <имя>.crt intermediate.crt root.crt | sudo tee /etc/nginx/ssl/<имя>-fullchain.crt > /dev/null
```

В nginx-конфиге сайта:

```nginx
ssl_certificate /etc/nginx/ssl/<имя>-fullchain.crt;   # или <имя>.crt, если цепочка уже внутри
ssl_certificate_key /etc/nginx/ssl/<имя>.key;
ssl_protocols TLSv1.2 TLSv1.3;
```

Применение — **только через reload** (не рвёт активные соединения, в отличие от restart):

```bash
sudo nginx -t && sudo systemctl reload nginx
```

### 3.5. Проверка после установки

```bash
# серт, который реально отдаёт nginx:
echo | openssl s_client -connect <домен>:443 -servername <домен> 2>/dev/null \
    | openssl x509 -noout -subject -issuer -dates

# валидность цепочки (на машине с Tander CA verify не должен ругаться):
echo | openssl s_client -connect <домен>:443 -servername <домен> 2>/dev/null | grep -E "Verify return"

# из браузера корп. машины: замочек, issuer = Tander, срок — свежий
```

---

## 4. Доверие к Tander CA (почему серт «работает»)

- **На самой ВМ** корпоративные CA установлены скриптом `setup_nginx_https_v2.sh`
  (`TanderRootCA.pem`, `TanderCorpCA.pem` → `/usr/local/share/ca-certificates/`,
  затем `update-ca-certificates`) — поэтому curl/openssl с ВМ доверяют нашим же сертам.
- **Корпоративные машины** (браузеры) обычно имеют Tander Root CA из доменной политики —
  серт для `*.corp.tander.ru` открывается без предупреждений.
- **Внешние/нестандартные клиенты** (сервер Mattermost, CI, сторонние сервисы): проверять
  отдельно — если у клиента нет Tander CA, исходящие HTTPS на наш домен будут падать по TLS.
  Вариант: установить им Tander Root CA или выпустить публичный сертификат
  (глобальный CA, как GlobalSign AlphaSSL — опыт guidance.magnit.ru).

---

## 5. Отличия кейса support-hub от rag-dash (шпаргалка)

| | rag-dash | support-hub |
|---|---|---|
| Файлы серта | `rag.crt`/`rag.key` | `hub.crt`/`hub.key` + `hub-fullchain.crt` |
| SAN | DNS + IP (CraftTalk ходит по IP) | только DNS (доступ только по домену) |
| Слой nginx | один файл `rag-https` | свой внешний файл `support-hub-external`; имя `support-hub` занято внутренним конфигом вендора |
| Ключ rag.* | рабочий — не трогать | не участвует вообще |

Детали по support-hub — в `ТЕХДОК_SUPPORT_HUB_ДОМЕН.md`.

---

## 6. Сопровождение (не забыть)

- **Срок жизни:** внутренние серты Тандера обычно на 1 год. Контроль:

```bash
# все наши серты одним взглядом:
for f in /etc/nginx/ssl/*.crt; do
  echo -n "$f: "; sudo openssl x509 -in $f -noout -enddate
done
```

- **Продление** = тот же процесс: новый CSR (можно с тем же доменом; ключ можно оставить,
  если не скомпрометирован — тогда SAN те же), подпись, замена .crt, reload. Никакого даунтайма.
- **Гигиена ключей:** chmod 600, никому не пересылать, не коммитить; при перегенерации
  ключа работающего сервиса — сразу перевыпуск серта.

---

## 7. Файлы-артефакты (что где лежит)

**На ВМ:**
- `/etc/nginx/ssl/rag.crt`, `rag.key` — рабочий серт rag-dash (НЕ трогать)
- `/etc/nginx/ssl/hub.csr`, `hub.key` — CSR для support-hub (создаётся в процессе)
- `/etc/nginx/sites-available/rag-https` — конфиг rag-dash (НЕ редактировать)
- `/etc/nginx/sites-available/support-hub-external` — внешний конфиг support-hub (наш)
- `/etc/nginx/sites-enabled/support-hub` — внутренний конфиг вендора (8011; НЕ трогать)
- `/usr/local/share/ca-certificates/TanderRootCA.crt`, `TanderCorpCA.crt` — доверие ВМ

**Локально (E:\Opencode\Data_llm\):**
- `generate_csr.sh` — генератор CSR для rag-dash (эталон команды openssl)
- `setup_nginx_https_v2.sh` — установка nginx + self-signed fallback + Tander CA на ВМ
- `remove_nginx_https.sh` — откат nginx
- `nginx_rag-https.conf` — текущий конфиг rag-https (копия для правок)
- `ТЕХДОК_SUPPORT_HUB_ДОМЕН.md` — процесс для support-hub
- `DNS_ЗАЯВКА_support-hub.txt` — шаблон DNS-заявки
