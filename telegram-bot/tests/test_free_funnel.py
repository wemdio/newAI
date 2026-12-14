import sqlite3
import unittest
from html import unescape
from types import SimpleNamespace
from unittest.mock import AsyncMock

from aiogram import Bot, Dispatcher
from aiogram.exceptions import TelegramBadRequest
from aiogram.methods import AnswerCallbackQuery, EditMessageText, SendMessage
from aiogram.types import Update

from bot.db import ContactUnlock, Database
from bot.handlers import router
from bot.leads import Lead, LeadService
from bot.scheduler import _deliver_lead_to_category


class FreeFunnelTests(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        cls.dp = Dispatcher()
        cls.dp.include_router(router)

    def setUp(self):
        self.session = AsyncMock()
        self.bot = Bot("12345:offline-test", session=self.session)
        self.bot.me = AsyncMock(return_value=SimpleNamespace(username="leadscannertgbot"))
        self.db = AsyncMock(spec=Database)
        self.db.ensure_user.return_value = 8
        self.db.points_summary.return_value = (10, 2)
        self.db.register_start.return_value = 10
        self.leads = AsyncMock(spec=LeadService)
        self.lead = Lead(77, 3, "Ищем маркетолога", "@example", "чат", "")
        self.cfg = SimpleNamespace(free_leads_total=10, leads_send_interval_seconds=0, admin_ids=set())

    async def press(self, data, message=None):
        self.session.reset_mock()
        user = {"id": 42, "is_bot": False, "first_name": "Test"}
        msg = {"message_id": 1, "date": 1, "chat": {"id": 42, "type": "private"},
               "from": {"id": self.bot.id, "is_bot": True, "first_name": "Bot"}}
        if message:
            msg.update(message)
        update = {"update_id": 1}
        if data.startswith("/"):
            update["message"] = {**msg, "from": user, "text": data}
        else:
            update["callback_query"] = {"id": "cb", "chat_instance": "x", "message": msg,
                                        "from": user, "data": data}
        await self.dp.feed_update(
            self.bot, Update.model_validate(update, context={"bot": self.bot}),
            config=self.cfg, db=self.db, leads=self.leads,
        )
        return [call.args[1] for call in self.session.await_args_list
                if isinstance(call.args[1], SendMessage)]

    async def test_all_checkout_entries_show_both_links_and_a_free_exit(self):
        for entry, target in [
            ("cat:3", "activate:3"), ("free:3", "activate:3"), ("buy:3", "activate:3"),
            ("autorenew_on:3", "activate:3"), ("buycontact:3:77", "unlock:3:77"),
            ("reveal:3:77", "unlock:3:77"),
            ("/pay", "categories"), ("/promo OLD", "categories"), ("paycheck:old", "categories"),
        ]:
            with self.subTest(entry=entry):
                msg, = await self.press(entry)
                self.assertIn('href="https://t.me/agencypolzabot?start=base_leadscan"', msg.text)
                self.assertIn('href="https://polzaagency.ru/partner?utm_source=tg&utm_medium=botleadscan"',
                              unescape(msg.text))
                self.assertEqual(msg.reply_markup.inline_keyboard[0][0].callback_data, target)
        self.assertEqual(self.db.method_calls, [])

    async def test_old_card_is_edited_in_place_without_rewriting_lead_or_source(self):
        data = "buycontact:3:77"
        price = "Открыть контакт — 90 ₽"
        body = "Новая заявка\n\nКатегория: Маркетинг\n\nБюджет 90 ₽ за клик <тест>."
        footer = "\n\nКонтакт скрыт.\n\nОформите подписку чтобы видеть контакты."
        source = "\n\nИсточник:\nКанал: тест"
        def card(label, text):
            return {"from": {"is_bot": True, "id": self.bot.id, "first_name": "Bot"},
                    "text": text, "reply_markup": {"inline_keyboard": [[
                        {"text": label, "callback_data": data}]]}}
        def edits():
            return [c.args[1] for c in self.session.await_args_list
                    if isinstance(c.args[1], EditMessageText)]
        for suffix in ("", source):
            offer, = await self.press(data, card(price, body + footer + suffix))
            edit, = edits()
            self.assertEqual((edit.chat_id, edit.message_id), (42, 1))
            self.assertEqual(edit.text, body + "\n\nКонтакт скрыт. Открыть за 1 балл." + suffix)
            btn = edit.reply_markup.inline_keyboard[0][0]
            self.assertEqual((btn.text, btn.callback_data), ("Открыть контакт за 1 балл", data))
            self.assertEqual(offer.reply_markup.inline_keyboard[0][0].callback_data, "unlock:3:77")
        for other in (card(btn.text, edit.text), card(price, body + footer + "\nцитата"),
                      {**card(price, body + footer), "chat": {"id": -99, "type": "group"}},
                      {**card(price, body + footer), "from": {"id": 7, "is_bot": True, "first_name": "Other"}}):
            await self.press(data, other)
            self.assertEqual(edits(), [])
        async def cannot_edit(bot, method, **kwargs):
            if isinstance(method, EditMessageText):
                raise TelegramBadRequest(method, "message can't be edited")
        self.session.side_effect = cannot_edit
        offer, = await self.press(data, card(price, body + footer))
        self.assertEqual(offer.reply_markup.inline_keyboard[0][0].callback_data, "unlock:3:77")
        self.assertEqual(len(edits()), 1)
        self.assertEqual(self.db.method_calls, [])

    async def test_activate_and_receive_lead_without_opening_external_links(self):
        self.db.ensure_user_category_state.return_value = {"free_started": False}
        self.leads.get_latest.return_value = [self.lead]
        self.db.was_sent_lead.return_value = False
        self.db.pop_pending_lead.return_value = 77
        self.leads.get_by_id.return_value = self.lead
        msg, = await self.press("activate:3")
        self.assertNotIn("@example", msg.text)
        self.assertIn("Баланс: 10", msg.text)
        self.assertEqual(msg.reply_markup.inline_keyboard[0][0].callback_data, "unlock:3:77")
        self.db.unlock_contact.assert_not_awaited()
        self.db.set_free_started.assert_awaited_once_with(8, 3, 1)
        self.db.mark_sent_lead.assert_awaited_once_with(8, 3, 77)

    async def test_old_quota_does_not_block_manual_delivery_or_restart_history(self):
        self.db.ensure_user_category_state.return_value = {"free_started": True, "free_leads_used": 10}
        msg, = await self.press("activate:3")
        self.leads.get_latest.assert_not_awaited()
        self.assertEqual(msg.reply_markup.inline_keyboard[-1][0].callback_data, "next:3")
        self.db.pop_pending_lead.return_value = None
        self.db.get_max_sent_lead_id.return_value = 76
        self.leads.get_new.return_value = [self.lead]
        msg, = await self.press("next:3")
        self.assertNotIn("@example", msg.text)
        self.assertIn("1 балл", msg.text)
        self.db.increment_free_leads_used.assert_not_awaited()


    def methods(self, kind):
        return [c.args[1] for c in self.session.await_args_list if isinstance(c.args[1], kind)]

    async def test_points_routes_keep_the_private_invite_link(self):
        for entry in ("/points", "invite_friend", "points"):
            msg, = await self.press(entry)
            self.assertIn("Баланс: 10 баллов", msg.text)
            self.assertIn("бонусом: 2", msg.text)
            self.assertIn("https://t.me/leadscannertgbot?start=ref_42", msg.text)
            self.assertIn("start%3Dref_42", msg.reply_markup.inline_keyboard[0][0].url)
            self.assertNotIn("ref_12345", msg.text)

    async def test_start_payload_and_invalid_links(self):
        start, _, categories = await self.press("/start ref_123")
        self.db.register_start.assert_awaited_once_with(42, None, 123)
        self.assertIn("Баланс: 10", start.text)
        self.assertIn("Выберите категорию", categories.text)
        for arg in ("", " ref_bad", " ref_-1", " ref_0", " ref_" + "9" * 40):
            await self.press("/start" + arg)
            self.db.register_start.assert_awaited_with(42, None, None)

    async def test_unlock_edits_original_and_repeat_does_not_claim_a_debit(self):
        for charged in (True, False):
            self.db.unlock_contact.return_value = ContactUnlock(9, charged, self.lead.to_record())
            await self.press("unlock:3:77")
            self.db.unlock_contact.assert_awaited_with(42, 3, 77)
            edit, = self.methods(EditMessageText)
            self.assertIn("@example", edit.text)
            self.assertIn("Баланс: 9", edit.text)
            self.assertIn("списан 1 балл" if charged else "Баллы не списаны", edit.text)
            self.assertEqual(edit.reply_markup.inline_keyboard[0][0].url, "https://t.me/example")

    async def test_uneditable_card_sends_contact_without_another_debit(self):
        self.db.unlock_contact.return_value = ContactUnlock(9, True, self.lead.to_record())

        async def reject_edit(bot, method, **kwargs):
            if isinstance(method, EditMessageText):
                raise TelegramBadRequest(method, "message can't be edited")

        self.session.side_effect = reject_edit
        msg, = await self.press("unlock:3:77")
        self.assertIn("@example", msg.text)
        self.db.unlock_contact.assert_awaited_once_with(42, 3, 77)

    async def test_no_points_links_back_to_invites_and_never_reveals(self):
        self.db.unlock_contact.return_value = ContactUnlock(0, False, None)
        msg, = await self.press("unlock:3:77")
        self.assertIn("Баллы закончились", msg.text)
        self.assertIn("start=ref_42", msg.text)
        self.assertNotIn("@example", msg.text)
        self.assertEqual(self.methods(EditMessageText), [])
        share, points, categories = msg.reply_markup.inline_keyboard
        self.assertIn("t.me/share/url", share[0].url)
        self.assertEqual((points[0].callback_data, categories[0].callback_data), ("points", "categories"))

    async def test_private_ownership_and_invalid_unlocks(self):
        for msg in ({"chat": {"id": -1, "type": "group"}}, {"chat": {"id": 7, "type": "private"}},
                    {"from": {"id": 7, "is_bot": True, "first_name": "Other"}}):
            for entry in ("unlock:3:77", "activate:3", "next:3", "points"):
                self.assertEqual(await self.press(entry, msg), [])
        self.db.ensure_user.assert_not_awaited()
        for data in ("unlock:3:-2", "unlock:3:0", "unlock:3:" + "9"*23, "unlock:555:77"):
            await self.press(data)
        self.db.unlock_contact.assert_not_awaited()
        self.db.unlock_contact.return_value = None
        self.assertEqual(await self.press("unlock:3:77"), [])
        self.assertIn("недоступен", self.methods(AnswerCallbackQuery)[0].text)

    async def test_database_failures_never_pretend_balance_is_zero(self):
        self.db.unlock_contact.side_effect = TimeoutError()
        self.db.points_summary.side_effect = TimeoutError()
        with self.assertLogs("bot.handlers", level="ERROR"):
            self.assertEqual(await self.press("unlock:3:77"), [])
            self.assertEqual(self.methods(EditMessageText), [])
            self.assertIn("временно недоступны", self.methods(AnswerCallbackQuery)[0].text)
            msg, = await self.press("/points")
            self.assertIn("временно недоступны", msg.text)
            self.assertNotIn("0", msg.text)

    async def test_automatic_delivery_after_quota_without_ad_or_duplicates(self):
        self.lead.text += " @example, t.me/example, hi@firm.ru +7 (999) 123-45-67, бюджет 100 000 ₽."
        self.lead.text += " example.t.me, @ OtherNick +7\u00a0(911)\u202f234‑56‑78"
        self.lead.source = "Чат https://t.me/example"
        row = {"user_id": 8, "telegram_id": 42, "free_started": True, "free_leads_used": 10,
               "free_leads_total": 10, "sub_status": None, "sub_end_date": None}
        self.db.list_recipients_for_category.return_value = [
            dict(row, user_id=9, free_started=False), row, dict(row, user_id=10),
        ]
        self.db.balance_for_delivery.side_effect = [0, None]
        bot = AsyncMock()
        await _deliver_lead_to_category(bot, self.db, self.cfg, self.lead)
        bot.send_message.assert_awaited_once()
        text = bot.send_message.await_args.args[1]
        for hint in ("example", "t.me", "firm.ru", "999", "OtherNick", "911"):
            self.assertNotIn(hint, text)
        self.assertIn("бюджет 100 000 ₽", text)
        self.assertIn("Баланс: 0 баллов", text)
        btn = bot.send_message.await_args.kwargs["reply_markup"].inline_keyboard[0][0]
        self.assertEqual(btn.callback_data, "unlock:3:77")
        self.assertIsNone(btn.url)
        self.assertNotIn("Polza", text)
        self.db.mark_sent_lead.assert_awaited_once_with(8, 3, 77)
        self.db.increment_free_leads_used.assert_not_awaited()


class FreeCutoverTests(unittest.IsolatedAsyncioTestCase):
    async def test_only_current_uncanceled_recurring_categories_are_carried_over(self):
        # Execute the actual UPDATE on an isolated SQL fixture, never a real bot database.
        sql = sqlite3.connect(":memory:")
        self.addCleanup(sql.close)
        sql.executescript("""
            ATTACH DATABASE ':memory:' AS leadbot;
            CREATE TABLE leadbot.user_category_state
                (user_id INT, category_id INT, free_started BOOL, updated_at TEXT);
            CREATE TABLE leadbot.subscriptions
                (user_id INT, category_id INT, grant_type TEXT, status TEXT,
                 auto_renew BOOL, canceled_at TEXT, end_date TEXT);
            INSERT INTO leadbot.user_category_state VALUES
                (1,1,0,''),(1,2,0,''),(1,3,0,''),(1,4,0,''),
                (1,5,0,''),(1,6,0,''),(2,1,0,''),(2,2,1,'untouched');
            INSERT INTO leadbot.subscriptions VALUES
                (1,1,'paid','active',1,NULL,'2099'),
                (1,2,'paid','active',1,NULL,'2000'),
                (1,3,'paid','active',1,'2020','2099'),
                (1,4,'promo','active',1,NULL,'2099'),
                (1,5,'paid','active',0,NULL,'2099'),
                (1,6,'paid','inactive',1,NULL,'2099');
        """)
        db = Database("unused")
        db.pool = SimpleNamespace(execute=AsyncMock(side_effect=lambda q, t: sql.execute(q, {"1": t})))
        await db.keep_renewing_categories_free()
        self.assertEqual(sql.execute("SELECT changes()").fetchone(), (1,))
        await db.keep_renewing_categories_free()
        self.assertEqual(sql.execute("SELECT changes()").fetchone(), (0,))
        self.assertEqual(sql.execute(
            "SELECT user_id, category_id FROM leadbot.user_category_state WHERE free_started ORDER BY 1,2"
        ).fetchall(), [(1, 1), (2, 2)])
