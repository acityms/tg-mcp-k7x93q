# Telegram MCP Server

An MCP (Model Context Protocol) server that lets Claude send and manage messages in Telegram
through a bot. Built for **remote** deployment (Streamable HTTP) so it keeps working even when
your own computer is off — a requirement for using it inside Claude's scheduled routines/automations.

## What it can do

| Tool | Purpose |
|---|---|
| `telegram_send_message` | Send a text message (the main tool for automations/alerts) |
| `telegram_edit_message_text` | Edit a message the bot already sent |
| `telegram_delete_message` | Delete a message |
| `telegram_pin_chat_message` / `telegram_unpin_chat_message` | Pin/unpin a message |
| `telegram_send_photo` | Send an image by URL with an optional caption |
| `telegram_send_document` | Send a file (PDF, CSV, etc.) by URL with an optional caption |
| `telegram_get_me` | Check the bot's identity / verify the token works |
| `telegram_get_chat` | Look up info about a chat |
| `telegram_get_updates` | Discover a chat's `chat_id` by reading recent messages sent to the bot |

---

## Step 1 — Create a Telegram bot (2 minutes)

1. Open Telegram, search for **@BotFather**, and start a chat.
2. Send `/newbot`, give it a name and a username (must end in `bot`, e.g. `my_claude_alerts_bot`).
3. BotFather replies with a token that looks like `123456789:AAExampleTokenValueHere`. Copy it —
   this is your `TELEGRAM_BOT_TOKEN`. Keep it secret; anyone with it can control your bot.

---

## Step 2 — Deploy the server so it has a public URL

Since the server needs to run even when your computer is off, deploy it to a free hosting
platform. **Render.com** is the simplest option (no credit card needed for the free tier):

1. Push this folder to a new GitHub repository (create one at github.com if needed):
   ```bash
   cd telegram-mcp-server
   git init
   git add .
   git commit -m "Telegram MCP server"
   git branch -M main
   git remote add origin https://github.com/<your-username>/telegram-mcp-server.git
   git push -u origin main
   ```
2. Go to [render.com](https://render.com) → sign up/log in → **New +** → **Web Service**.
3. Connect your GitHub account and select the `telegram-mcp-server` repo.
4. Configure it:
   - **Build Command**: `npm install && npm run build`
   - **Start Command**: `npm start`
   - **Instance Type**: Free
5. Under **Environment Variables**, add:
   - `TELEGRAM_BOT_TOKEN` = *(the token from BotFather)*
   - `TRANSPORT` = `http`
6. Click **Create Web Service**. After the first deploy finishes, Render gives you a URL like
   `https://telegram-mcp-server.onrender.com`. Your MCP endpoint is that URL + `/mcp`, e.g.
   `https://telegram-mcp-server.onrender.com/mcp`.

> Note: on Render's free tier the service sleeps after 15 minutes of inactivity and takes ~30-60s
> to wake up on the next request. That's fine for occasional routine use; upgrade to a paid
> instance ($7/mo) if you need it always warm.

(Railway, Fly.io, or any other Node-friendly host work the same way — build command
`npm install && npm run build`, start command `npm start`, and the same two env vars.)

---

## Step 3 — Connect it to Claude

In claude.ai: **Settings → Connectors → Add custom connector**, paste your `/mcp` URL from Step 2,
and save. The tools listed above will then be available to Claude, including inside scheduled
routines/automations.

---

## Step 4 — Find your chat_id

The bot can only message chats it already knows about:

- **To message yourself or a friend**: that person must open a chat with the bot (search its
  `@username` in Telegram) and send it any message, e.g. `/start`.
- **To message a group**: add the bot to the group.
- **To message a channel**: add the bot as an admin of the channel.

Then, in Claude, ask it to call `telegram_get_updates` — it will show the `chat_id` for every
chat/group/channel that has messaged the bot. Save that `chat_id`; you'll reuse it in your routine
(e.g. "send a Telegram message to chat_id 123456789 saying ...").

---

## Local development (optional)

```bash
npm install
cp .env.example .env   # fill in TELEGRAM_BOT_TOKEN
npm run build

# stdio mode (for Claude Desktop/Claude Code on your own machine)
npm start

# HTTP mode (matches what's deployed)
TRANSPORT=http PORT=3000 npm start
```

Test with the MCP Inspector:
```bash
npx @modelcontextprotocol/inspector
```

## Security notes

- Never commit `.env` or your bot token to git (`.gitignore` already excludes `.env`).
- The bot token grants full control of the bot — treat it like a password.
- This server only calls the official Telegram Bot API (`api.telegram.org`); it doesn't store any
  message content itself.

---

## Hyrox-бот + WHOOP

Команды: `/today` (тренировка + Recovery, подходящий вариант из блока «По Recovery» выделен),
`/tomorrow`, `/whoop` (Recovery, HRV, пульс покоя, сон, Strain), `/whoop_connect`, `/whoop_disconnect`.
Дневник: `/done 7 заметка` (RPE 1–10, `/done вчера 8` — за вчера), `/skip причина`, `/log` — 2 недели,
`/pr 5 км 26:40` / `/pr` — личные рекорды. Силовые: после «✅ Сделал» бот просит веса — ответ «1 80\n2 2×16» (номер упражнения и вес)
или `/w 1 80; 2 24`; в следующей тренировке под упражнением видно «прошлый раз», `/weights` — прогресс, `/week` — сводка за неделю. Под `/today` есть кнопки «✅ Сделал / ⏭ Пропустил».
По воскресеньям в 20:05 МСК бот сам присылает недельную сводку (`.github/workflows/hyrox-weekly.yml`).
Утром бот сам присылает тренировку, как только WHOOP посчитал Recovery (09:05–11:05 МСК).

Настройка (один раз):

1. **WHOOP app** — https://developer-dashboard.whoop.com → Create App.
   Scopes: `read:recovery`, `read:cycles`, `read:sleep`, `read:profile`, `offline`.
   Redirect URL: `https://<твой-сервис>.onrender.com/whoop/callback`.
   Скопируй Client ID и Client Secret.
2. **Upstash Redis** — https://console.upstash.com → Create Database (Free).
   Во вкладке REST API скопируй `UPSTASH_REDIS_REST_URL` и `UPSTASH_REDIS_REST_TOKEN`.
   (Нужна, потому что WHOOP меняет refresh-токен при каждом обновлении, а диск Render стирается.)
3. **Render → Environment**: добавь `WHOOP_CLIENT_ID`, `WHOOP_CLIENT_SECRET`,
   `UPSTASH_REDIS_REST_URL`, `UPSTASH_REDIS_REST_TOKEN`, `MORNING_SECRET` (любая длинная строка).
4. **GitHub → Settings → Secrets and variables → Actions**: `HYROX_URL` = адрес сервиса,
   `MORNING_SECRET` = та же строка. Проверить можно вручную: Actions → Hyrox morning → Run workflow.
5. В Telegram отправь боту `/whoop_connect` и разреши доступ.

Без этих переменных бот работает как раньше, просто без WHOOP.

### Claude-тренер

С переменной `ANTHROPIC_API_KEY` на Render:
- при 🟡/🔴 Recovery Claude переписывает тренировку дня по правилам из блока «По Recovery» (подходы, RPE, длительность, зоны); исходный план — `/plan`;
- после «✅ Сделал» и оценки RPE (или `/done 7`) бот берёт тренировку из WHOOP (`read:workout`) и присылает разбор; повторить — «🔄 Разбор» или `/review`.

---

## Бот записи к тренеру (`src/trainer`)

Отдельный Telegram-бот на том же сервере (`/trainer/webhook`). Клиент представляется, выбирает день и время
из свободных окон Google Calendar на 2 недели вперёд (по умолчанию ежедневно 7:00–21:00, слоты по 60 мин,
не позднее чем за 3 ч) — бот создаёт событие в календаре тренера. Отмена через бота — не позже чем за 12 ч,
не больше 3 будущих записей на клиента. Напоминания за 24 ч (кнопки «Буду / Отменить») и за 2 ч,
сверка с календарём (тренер удалил/перенёс событие → клиент получает уведомление) — `GET /trainer/cron`
сразу по push-уведомлению Google Calendar (`/trainer/gcal-push`, подписка продлевается сама) и запасным проходом каждые 15 минут из `.github/workflows/trainer-cron.yml`. Тренеру приходят записи, отмены, подтверждения;
команды `/add` (записать клиента самому — без ограничений «за 3 ч» и «не больше 3»), `/schedule`, `/clients`.

Ещё: постоянная запись (кнопка «🔁 Повторять по …» после записи — бот сам бронирует на 2 недели вперёд
и предупреждает, если время занято; остановить — в «Мои тренировки» или в /schedule), лист ожидания на день
(пишет ждущим, как только появляется свободное окно), отмена записей тренером кнопками в /schedule,
рассылка всем клиентам — /broadcast текст.
