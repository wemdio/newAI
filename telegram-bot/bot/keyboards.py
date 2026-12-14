from __future__ import annotations

from collections.abc import Iterable
from urllib.parse import urlencode

from aiogram.types import (
    InlineKeyboardButton,
    InlineKeyboardMarkup,
    KeyboardButton,
    ReplyKeyboardMarkup,
)

from .constants import CATEGORIES, Category


def main_menu_keyboard(is_admin: bool = False) -> ReplyKeyboardMarkup:
    rows = [
        [KeyboardButton(text="Категории")],
        [KeyboardButton(text="Мои категории")],
        [KeyboardButton(text="Баллы и друзья")],
        [KeyboardButton(text="Помощь")],
    ]
    if is_admin:
        rows.append([KeyboardButton(text="Статистика")])
    return ReplyKeyboardMarkup(keyboard=rows, resize_keyboard=True)


def start_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[[InlineKeyboardButton(text="Открыть категории", callback_data="categories")],
                         [_points_button()]]
    )


def _points_button() -> InlineKeyboardButton:
    return InlineKeyboardButton(text="Баллы и друзья", callback_data="points")


def points_keyboard(link: str, *, empty: bool = False) -> InlineKeyboardMarkup:
    params = urlencode({"url": link, "text": "Заявки из Telegram-чатов в Лидсканере. На старте 10 баллов."})
    rows = [[InlineKeyboardButton(text="Позвать друга" if empty else "Поделиться",
                                  url=f"https://t.me/share/url?{params}")]]
    if empty:
        rows.append([_points_button()])
    rows.append([InlineKeyboardButton(text="К категориям", callback_data="categories")])
    return InlineKeyboardMarkup(inline_keyboard=rows)


def categories_keyboard() -> InlineKeyboardMarkup:
    rows = []
    row = []
    for category in CATEGORIES:
        label = f"{category.emoji} {category.title} ({category.monthly_leads} лид/мес)"
        row.append(InlineKeyboardButton(text=label, callback_data=f"cat:{category.id}"))
        if len(row) == 2:
            rows.append(row)
            row = []
    if row:
        rows.append(row)
    rows.append([_points_button()])
    return InlineKeyboardMarkup(inline_keyboard=rows)


def offer_keyboard(continue_to: str) -> InlineKeyboardMarkup:
    label = "Открыть контакт за 1 балл" if continue_to.startswith("unlock:") else "Продолжить бесплатно"
    return InlineKeyboardMarkup(inline_keyboard=[
        [InlineKeyboardButton(text=label, callback_data=continue_to)],
        [_points_button()],
    ])


def my_actions_keyboard(cancel_categories: Iterable[Category] = ()) -> InlineKeyboardMarkup:
    rows = [
        [
            InlineKeyboardButton(
                text=f"Отвязать карту: {category.title}",
                callback_data=f"autorenew_off:{category.id}",
            )
        ]
        for category in cancel_categories
    ]
    rows.append([InlineKeyboardButton(text="Выбрать категорию", callback_data="categories")])
    return InlineKeyboardMarkup(inline_keyboard=rows)


def lead_actions_keyboard(
    category_id: int, *, locked_lead_id: int | None = None, contact_url: str | None = None,
) -> InlineKeyboardMarkup:
    rows = []
    if locked_lead_id is not None:
        rows.append([InlineKeyboardButton(text="Открыть контакт за 1 балл",
                                          callback_data=f"unlock:{category_id}:{locked_lead_id}")])
    elif contact_url:
        rows.append([InlineKeyboardButton(text="Перейти в профиль", url=contact_url)])
    rows.append([_points_button()])
    rows.append([InlineKeyboardButton(text="Следующий лид", callback_data=f"next:{category_id}")])
    return InlineKeyboardMarkup(inline_keyboard=rows)


def post_activation_keyboard() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup(
        inline_keyboard=[
            [InlineKeyboardButton(text="Мои категории", callback_data="my_subs")],
            [InlineKeyboardButton(text="Категории", callback_data="categories")],
        ]
    )
