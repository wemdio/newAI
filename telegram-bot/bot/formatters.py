from __future__ import annotations

import re

from .constants import Category
from .leads import Lead
from .texts import balance_text
from .utils import is_contact_hidden


# Contact details may also be pasted directly into the request or chat title.
_CONTACT = re.compile(
    r"(?:https?://|tg://|www\.|(?:t\.me|telegram\.(?:me|dog)|wa\.me)/)\S+"
    r"|[a-z0-9_]{1,32}\.t\.me\b\S*"
    r"|[\w.+-]{1,64}@[\w.-]+\.\w+|@[^\S\r\n]*[a-z0-9_]+"
    r"|(?<!\w)\+?\d(?:[\u00a0\u202f \t().\u2010-\u2014-]*\d){9,14}(?!\d)",
    re.IGNORECASE,
)


def _masked(text: str, contact: str) -> str:
    text = re.sub(r"[\u200b\u200c\u200d\ufeff\u2060]", "", text)
    text = _CONTACT.sub("[контакт]", text)
    # Also cover a bare username supplied without @ in the original request.
    for handle in re.findall(r"@([a-zA-Z0-9_]{4,})", contact):
        text = re.sub(rf"(?<![\w@]){re.escape(handle)}(?!\w)", "[контакт]", text, flags=re.I)
    return text


def has_contact(lead: Lead) -> bool:
    return bool((lead.contact or "").strip()) and not is_contact_hidden(lead.contact)


def format_lead_text(
    lead: Lead, category: Category, balance: int, *, opened: bool = False, charged: bool = False,
) -> str:
    contact = (lead.contact or "").strip()
    body = lead.text.strip() or "(текст отсутствует)"
    source = (lead.source or "").strip()
    if opened and has_contact(lead):
        status = "Контакт открыт, списан 1 балл." if charged else "Контакт уже открыт. Баллы не списаны."
        footer = f"{status}\n{balance_text(balance)}\n\nКонтакт:\n{contact[:700]}"
    else:
        body = _masked(body, contact)
        source = _masked(source, contact)
        status = "Контакт скрыт. Открыть за 1 балл." if has_contact(lead) else "Контакт не указан."
        footer = f"{status}\n{balance_text(balance)}"
    if source:
        footer += f"\n\nИсточник:\n{source[:300]}"
    header = f"Новая заявка\n\nКатегория: {category.title}\n\n"
    limit = 4096 - len(header) - len(footer) - 2
    if len(body) > limit:
        body = body[:limit - 1] + "…"
    return f"{header}{body}\n\n{footer}"
