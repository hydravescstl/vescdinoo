import os
from aiogram import Bot, Dispatcher, F, Router
from aiogram.filters import CommandStart
from aiogram.types import (
    BotCommand,
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    KeyboardButton,
    Message,
    ReplyKeyboardMarkup,
    WebAppInfo,
)

WELCOME_TEXT = (
    "⚡ <b>Добро пожаловать в VescDino!</b>\n\n"
    "<b>Что это за приложение:</b>\n"
    "VescDino — виртуальный диностенд, калькулятор аккумуляторных сборок и анализатор телеметрии для электросамокатов, электробайков и RC-моделей на базе VESC и мощных контроллеров.\n\n"
    "<b>Как оно работает:</b>\n"
    "Расчётное ядро моделирует работу связки <i>АКБ + контроллер + мотор</i>: учитывает внутреннее сопротивление ячеек, просадку напряжения под нагрузкой, фазные и батарейные токи, ослабление поля, крутящий момент, обороты (RPM) и тепловую нагрузку.\n\n"
    "<b>Как пользоваться:</b>\n"
    "1️⃣ Нажмите кнопку <b>«⚡ Открыть диностенд VescDino»</b> под этим сообщением или кнопку меню слева от поля ввода.\n"
    "2️⃣ Задайте параметры вашей батареи (конфигурация S×P, токоотдача ячеек), контроллера и мотора/колеса.\n"
    "3️⃣ Изучите графики мощности, момента и скорости, проверьте компоновку АКБ или отправьте CSV-лог телеметрии прямо в этот чат для разбора.\n"
    "4️⃣ Чтобы снова открыть это окно в любой момент, просто нажмите кнопку <b>«🚀 Старт»</b> внизу экрана.\n\n"
    "⚠️ <b>ВНИМАНИЕ: ВСЕ РАСЧЁТЫ ЯВЛЯЮТСЯ ТЕОРЕТИЧЕСКИМИ И МОДЕЛЬНЫМИ — ВОЗМОЖНЫ ОШИБКИ И ПОГРЕШНОСТИ В РАСЧЁТАХ! ОБЯЗАТЕЛЬНО ПРОВЕРЯЙТЕ ЛИМИТЫ ТОКОВ, ТЕМПЕРАТУР И НАСТРОЙКИ КОНТРОЛЛЕРА ПЕРЕД РЕАЛЬНЫМ ЗАПУСКОМ.</b>"
)


def _is_start_trigger(text: str | None) -> bool:
    if not text:
        return False
    cleaned = text.strip().lower().lstrip("/")
    return cleaned in {"start", "старт", "🚀 старт", "запуск", "меню"}


def setup_start_menu(bot: Bot, dp: Dispatcher, webapp_url: str | None = None) -> None:
    url = (webapp_url or os.getenv("WEBAPP_URL") or "https://vescdinoo.onrender.com").strip()
    if not url.startswith("https://"):
        url = "https://vescdinoo.onrender.com"

    start_router = Router(name="vescdino_start_router")

    async def send_welcome(message: Message) -> None:
        inline_kb = InlineKeyboardMarkup(
            inline_keyboard=[
                [
                    InlineKeyboardButton(
                        text="⚡ Открыть диностенд VescDino",
                        web_app=WebAppInfo(url=url),
                    )
                ]
            ]
        )
        reply_kb = ReplyKeyboardMarkup(
            keyboard=[[KeyboardButton(text="🚀 Старт")]],
            resize_keyboard=True,
            is_persistent=True,
        )
        await message.answer(
            WELCOME_TEXT,
            parse_mode="HTML",
            reply_markup=inline_kb,
        )
        await message.answer(
            "Кнопка быстрого перезапуска <b>«🚀 Старт»</b> закреплена на клавиатуре ниже 👇",
            parse_mode="HTML",
            reply_markup=reply_kb,
        )

    @start_router.message(CommandStart())
    async def cmd_start(message: Message) -> None:
        await send_welcome(message)

    @start_router.message(F.text.func(_is_start_trigger))
    async def text_start(message: Message) -> None:
        await send_welcome(message)

    dp.include_router(start_router)

    @dp.startup()
    async def on_bot_startup(bot: Bot) -> None:
        try:
            await bot.delete_webhook(drop_pending_updates=False)
        except Exception:
            pass
        try:
            await bot.set_my_commands(
                [
                    BotCommand(command="start", description="🚀 Запустить VescDino и открыть инструкцию"),
                ]
            )
        except Exception:
            pass
