# R3 Index API

Backend для [R3 Index](https://r3g1st.github.io/store-global/): поиск по GitHub, OAuth-вход, звёзды, очередь добавления репозиториев.

- Worker: `https://r3-index-api.r-links.workers.dev`
- D1: `r3-index`
- Деплой: GitHub Actions (`.github/workflows/deploy.yml`)

Прокси к GitHub Search и очередь добавления репозиториев. Нужен для того, чтобы:

- искать на GitHub с серверным токеном (30 запросов/мин вместо 10);
- логировать запросы и автоматически отправлять топ-результаты в индекс;
- принимать заявки «Добавить в индекс» без раскрытия токена в браузере.

## Развёртывание

```bash
npm i -g wrangler
wrangler login

# 1. Создай D1
wrangler d1 create r3-index
# скопируй database_id в wrangler.toml → [[d1_databases]] → database_id
wrangler d1 execute r3-index --remote --file=schema.sql

# 2. Токен GitHub (classic PAT, scope repo; нужен для repository_dispatch)
wrangler secret put GITHUB_TOKEN

# 3. Задеплой
wrangler deploy
```

После деплоя укажи URL Worker'а в переменной репозитория:

**Settings → Secrets and variables → Actions → Variables → New variable**

```
SEARCH_API = https://r3-index-api.<account>.workers.dev
```

Workflow `Index` передаёт её в сборку как `VITE_SEARCH_API`. Без переменной сайт
работает в резервном режиме: ищет напрямую через GitHub API (10 запросов/мин на
пользователя), а «Добавить в индекс» открывает GitHub Issue.

## Вход через GitHub

1. https://github.com/settings/developers → New OAuth App
2. Callback URL: `https://<worker>.workers.dev/auth/callback`
3. Секреты:
   ```bash
   wrangler secret put GITHUB_CLIENT_ID
   wrangler secret put GITHUB_CLIENT_SECRET
   ```
4. В переменных репозитория задай `SEARCH_API` и `AUTH_API` (URL Worker'а).

Scope: `read:user public_repo` — нужен для чтения профиля и записи Stars.
Токен GitHub хранится в KV, в браузер отдаётся только session id (30 дней).

## Эндпоинты

| Метод | Путь | Что делает |
|---|---|---|
| GET | `/search?q=` | поиск репозиториев, кэш 10 минут |
| GET | `/repo?full=owner/name` | репозиторий + последний релиз |
| POST | `/suggest` `{repo}` | ставит репозиторий в очередь `add-repo` |
| GET | `/auth/login` | начало OAuth |
| GET | `/auth/callback` | обмен кода, сессия |
| GET | `/auth/me` | профиль |
| POST | `/auth/logout` | выход |
| GET | `/me/repos` | репозитории пользователя |
| GET | `/me/stars` | Stars пользователя |
| POST | `/star` | поставить/снять звезду |
| POST | `/translate` | перевод текста через Google (кэш в D1) |
| POST | `/admin/stats` | загрузка статистики (Bearer STATS_TOKEN) |
| GET | `/admin/stats` | статистика для админа (сессия GitHub, логин ADMIN_LOGIN) |
| GET | `/health` | проверка |

## Авто-добавление

В `wrangler.toml`:

```toml
[vars]
AUTO_INGEST = "true"
```

Тогда после каждого поиска Worker отправляет до 2 новых репозиториев в
`repository_dispatch: add-repo` (не больше 25 в сутки, с дедупликацией).
Workflow `Add repo` добавляет их в `curated.json` и запускает пересборку индекса.

## Ограничения

- Cloudflare Workers free: 100 тыс. запросов/день — с запасом.
- D1 free: 5 млн строк/день на чтение и 100 тыс. на запись — сессий и очереди хватает.
- Лимиты запросов и кэш поиска хранятся в памяти изолята и квоту D1 не тратят.
- GitHub PAT лежит только в секретах Worker'а.
- Если Worker недоступен, сайт автоматически использует прямой GitHub API.
