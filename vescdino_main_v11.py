# version: v11 | file: vescdino_main_v11.py
"""\nЕдиная точка входа проекта VescDino.\nОдновременно запускает FastAPI-сервер Mini App и фоновый polling Telegram-бота (если задан BOT_TOKEN).\n"""

import asyncio
import os
import sys
from pathlib import Path
import uvicorn
from dotenv import load_dotenv

# Добавляем корень проекта в sys.path для корректных импортов
ROOT_DIR = Path(__file__).resolve().parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

load_dotenv(ROOT_DIR / ".env")

from web.vescdino_api_v9 import app
from bot.vescdino_bot_v10 import build_bot_and_dispatcher


async def run_services():
    host = os.getenv("HOST", "0.0.0.0")
    port = int(os.getenv("PORT", "8000"))

    config = uvicorn.Config(app=app, host=host, port=port, log_level="info")
    server = uvicorn.Server(config)

    bot, dp = build_bot_and_dispatcher()

    tasks = [asyncio.create_task(server.serve())]
    if bot and dp:
        print("Telegram-бот запущен (Long Polling)...")
        tasks.append(asyncio.create_task(dp.start_polling(bot, handle_signals=False)))
    else:
        print("BOT_TOKEN не задан — запущен только веб-сервер Mini App (DEV_MODE).")

    try:
        await asyncio.gather(*tasks)
    finally:
        if bot:
            await bot.session.close()


if __name__ == "__main__":
    asyncio.run(run_services())
