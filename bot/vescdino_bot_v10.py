# version: v10 | file: bot/vescdino_bot_v10.py
"""\nМинимальный Telegram-бот запускатель для Mini App VescDino.\nПо команде /start выдаёт кнопку открытия виртуального диностенда.\n"""

import os
from aiogram import Bot, Dispatcher, types
from aiogram.filters import CommandStart
from aiogram.types import InlineKeyboardButton, InlineKeyboardMarkup, WebAppInfo


BOT_TOKEN = os.getenv("BOT_TOKEN", "").strip()
WEBAPP_URL = os.getenv("WEBAPP_URL", "").strip()


def build_bot_and_dispatcher():
    if not BOT_TOKEN:
        return None, None

    bot = Bot(token=BOT_TOKEN)
    dp = Dispatcher()

    @dp.message(CommandStart())
    async def cmd_start(message: types.Message):
        if WEBAPP_URL.startswith("https://"):
            kb = InlineKeyboardMarkup(
                inline_keyboard=[
                    [
                        InlineKeyboardButton(
                            text="⚡ Открыть диностенд VescDino",
                            web_app=WebAppInfo(url=WEBAPP_URL),
                        )
                    ]
                ]
            )
            await message.answer(
                "Виртуальный диностенд и телеметрия электротранспорта готовы к работе.\n"
                "Нажми кнопку ниже для загрузки логов VESC или запуска Live GPS трекера:",
                reply_markup=kb,
            )
        else:
            await message.answer(
                "Бот запущен в локальном режиме.\n"
                "Укажи HTTPS-адрес в переменной WEBAPP_URL (например, через Cloudflare Tunnel), "
                "чтобы активировать кнопку запуска Mini App."
            )

    return bot, dp
