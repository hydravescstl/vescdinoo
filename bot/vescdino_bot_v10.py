from bot.start_menu import setup_start_menu
# version: v10 | file: bot/vescdino_bot_v10.py
"""\nМинимальный Telegram-бот запускатель для Mini App VescDino.\nПо команде /start выдаёт кнопку открытия виртуального диностенда.\n"""

import os
from aiogram import Bot, Dispatcher


BOT_TOKEN = os.getenv("BOT_TOKEN", "").strip()


def build_bot_and_dispatcher():
    if not BOT_TOKEN:
        return None, None

    bot = Bot(token=BOT_TOKEN)
    dp = Dispatcher()

    setup_start_menu(bot, dp)
    return bot, dp
