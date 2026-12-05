"""
Hyrox Men Open Doubles 11.02.2027 — программа на день для Telegram-бота.

Положи рядом два файла: hyrox_today.py и hyrox_plan.json.
После теста 5 км впиши свой темп в PACE_5K — в сообщениях появятся реальные темпы.

--- aiogram 3 ---
    from aiogram import Router
    from aiogram.filters import Command
    from aiogram.types import Message
    from hyrox_today import get_text

    router = Router()

    @router.message(Command("today"))
    async def cmd_today(message: Message):
        await message.answer(get_text(), parse_mode="HTML")

    @router.message(Command("tomorrow"))
    async def cmd_tomorrow(message: Message):
        await message.answer(get_text(offset_days=1), parse_mode="HTML")

    # не забудь: dp.include_router(router)

--- pyTelegramBotAPI (telebot) ---
    from hyrox_today import get_text

    @bot.message_handler(commands=["today"])
    def cmd_today(message):
        bot.reply_to(message, get_text(), parse_mode="HTML")

    @bot.message_handler(commands=["tomorrow"])
    def cmd_tomorrow(message):
        bot.reply_to(message, get_text(offset_days=1), parse_mode="HTML")

--- python-telegram-bot v20+ ---
    from telegram.ext import CommandHandler
    from hyrox_today import get_text

    async def cmd_today(update, context):
        await update.message.reply_html(get_text())

    app.add_handler(CommandHandler("today", cmd_today))
"""
import datetime as dt
import json
from pathlib import Path
from zoneinfo import ZoneInfo

# Темп теста 5 км, мин:сек на км, например "4:45". None — показывать формулы.
PACE_5K = "6:50"

TZ = ZoneInfo("Europe/Moscow")
_PLAN = json.loads((Path(__file__).with_name("hyrox_plan.json")).read_text(encoding="utf-8"))


def _sec(pace: str) -> int:
    m, s = pace.strip().split(":")
    return int(m) * 60 + int(s)


def _fmt(sec: int) -> str:
    m, s = divmod(int(round(sec)), 60)
    return f"{m}:{s:02d}"


def _paces() -> dict:
    if not PACE_5K:
        return {
            "{P5K+10}": "5К +10 с/км",
            "{P5K+15}": "5К +15 с/км",
            "{P5K}": "5К",
            "{EASY}": "5К +60–90 с/км",
            "{TEMPO}": "5К +15–20 с/км",
            "{HYROX}": "5К +20–30 с/км",
        }
    p = _sec(PACE_5K)
    rng = lambda a, b: f"{_fmt(p + a)}–{_fmt(p + b)}/км"
    return {
        "{P5K+10}": f"{_fmt(p + 10)}/км",
        "{P5K+15}": f"{_fmt(p + 15)}/км",
        "{P5K}": f"{_fmt(p)}/км",
        "{EASY}": rng(60, 90),
        "{TEMPO}": rng(15, 20),
        "{HYROX}": rng(20, 30),
    }


def get_text(day: dt.date | None = None, offset_days: int = 0) -> str:
    """Текст тренировки на день (HTML). По умолчанию — сегодня по Москве."""
    day = (day or dt.datetime.now(TZ).date()) + dt.timedelta(days=offset_days)
    text = _PLAN.get(day.isoformat())
    if text is None:
        first, last = min(_PLAN), max(_PLAN)
        if day.isoformat() < first:
            return "Подготовка ещё не началась — старт 05.12."
        return "Старт позади 🏁 План закончился. Отдыхай и восстанавливайся!"
    for key, val in _paces().items():
        text = text.replace(key, val)
    return text


if __name__ == "__main__":
    print(get_text())
