"""Integration tests use only a disposable local cluster. Install pgserver==0.1.4."""
import asyncio
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock

import asyncpg
from aiogram import Bot
from aiogram.methods import EditMessageText, SendMessage
from aiogram.types import CallbackQuery, Message

from bot.constants import CATEGORY_BY_ID
from bot.db import Database
from bot.handlers import _send_next_lead, cb_contact, cmd_start
from bot.leads import LeadService

try:
    import pgserver
except ImportError:
    pgserver = None

MIGRATIONS = Path(__file__).resolve().parents[2] / "backend/backend/src/database/migrations"
POINTS = (MIGRATIONS / "038_leadbot_contact_points.sql").read_text()


@unittest.skipUnless(pgserver, "Install pgserver to run disposable PostgreSQL tests")
class PointsPostgresTests(unittest.IsolatedAsyncioTestCase):
    @classmethod
    def setUpClass(cls):
        tmp = tempfile.TemporaryDirectory()
        cls.addClassCleanup(tmp.cleanup)
        cls.server = pgserver.get_server(tmp.name)
        cls.addClassCleanup(cls.server.cleanup)

    async def asyncSetUp(self):
        self.db = Database(self.server.get_uri())
        await self.db.connect()
        self.pool = self.db.pool
        self.addAsyncCleanup(self.pool.close)
        await self.pool.execute("""
            DROP SCHEMA IF EXISTS leadbot CASCADE;
            DO $$ BEGIN
                IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'contractor_leads_reader')
                    THEN CREATE ROLE contractor_leads_reader; END IF;
            END $$;
            CREATE TABLE IF NOT EXISTS public.system_config (
                key text primary key, value jsonb, updated_by text, updated_at timestamptz);
        """)
        for name in ("032_create_leadbot_state.sql", "034_add_referral.sql"):
            await self.pool.execute((MIGRATIONS / name).read_text())
        self.uid = await self.db.ensure_user(100, "existing")
        await self.pool.execute(POINTS)
        await self.db.init_db()
        await self.pool.execute("""
            INSERT INTO leadbot.leads (lead_id, category_id, text, contact, created_at)
            SELECT i, 3, 'request', '@example', 'today' FROM generate_series(1,16) i;
            INSERT INTO leadbot.sent_leads (user_id, category_id, lead_id, sent_at)
            SELECT u.id, l.category_id, l.lead_id, 'today' FROM leadbot.users u
            CROSS JOIN leadbot.leads l WHERE u.telegram_id = 100;
        """)

    async def test_only_the_first_new_registration_rewards_the_inviter(self):
        start = self.db.register_start
        self.assertEqual(await start(200, None, 200), 10)
        self.assertEqual(await start(300, None, 999), 10)
        self.assertEqual(await start(100, None, 200), 10)
        await start(300, None, 100)
        self.assertEqual(await self.db.points_summary(self.uid), (10, 0))
        await asyncio.gather(*(start(400, "friend", 100) for _ in range(12)))
        await start(400, "friend", 200)
        await self.pool.execute(POINTS)
        self.assertEqual(await self.db.points_summary(self.uid), (20, 1))
        self.assertEqual(await start(200, None, None), 10)
        self.assertEqual(await start(400, None, None), 10)
        self.assertEqual((await self.db.get_user_by_telegram_id(400))["referred_by"], self.uid)

    async def test_parallel_debits_and_permanent_access(self):
        unlock = self.db.unlock_contact
        same = await asyncio.gather(*(unlock(100, 3, 1) for _ in range(10)))
        self.assertEqual(sum(r.charged for r in same), 1)
        self.assertTrue(all(r.balance == 9 and r.lead for r in same))
        others = await asyncio.gather(*(unlock(100, 3, i) for i in range(2, 17)))
        self.assertEqual(sum(r.charged for r in others), 9)
        self.assertEqual(sum(r.lead is None for r in others), 6)
        self.assertEqual(await self.db.points_summary(self.uid), (0, 0))
        await self.pool.execute(POINTS)
        repeated = await unlock(100, 3, 1)
        self.assertEqual((repeated.balance, repeated.charged, repeated.lead["contact"]),
                         (0, False, "@example"))
        await self.db.register_start(800, None, 100)
        balance, friends = await self.db.points_summary(self.uid)
        self.assertEqual((balance, friends), (10, 1))
        self.assertEqual(balance, 10 + await self.pool.fetchval("SELECT sum(delta) FROM leadbot.points_ledger"))

    async def test_undelivered_wrong_category_missing_hidden_and_previously_paid(self):
        await self.db.register_start(500, "someone", None)
        for args in [(500, 3, 1), (100, 2, 1), (100, 3, 999), (999, 3, 1)]:
            self.assertIsNone(await self.db.unlock_contact(*args))
        for contact in (None, "   ", "скрыт пользователем"):
            await self.pool.execute("UPDATE leadbot.leads SET contact = $1 WHERE lead_id=1", contact)
            self.assertIsNone(await self.db.unlock_contact(100, 3, 1))
        await self.pool.execute("""
            INSERT INTO leadbot.payments (user_id, category_id, provider, payment_id, status, amount_rub,
                currency, idempotence_key, kind, lead_id, created_at, updated_at, lead_delivered_at)
            VALUES ($1,3,'test','test','succeeded',90,'RUB','test','contact',2,'t','t','t')
        """, self.uid)
        self.assertFalse((await self.db.unlock_contact(100, 3, 2)).charged)
        self.assertEqual(await self.db.points_summary(self.uid), (10, 0))

    async def test_failed_ledger_writes_roll_back_registration_and_debit(self):
        await self.pool.execute("ALTER TABLE leadbot.points_ledger ADD CHECK (false)")
        with self.assertRaises(asyncpg.CheckViolationError):
            await self.db.unlock_contact(100, 3, 1)
        with self.assertRaises(asyncpg.CheckViolationError):
            await self.db.register_start(600, None, 100)
        self.assertIsNone(await self.db.get_user_by_telegram_id(600))
        self.assertEqual(await self.db.points_summary(self.uid), (10, 0))

    async def test_inviting_a_friend_restores_access_to_the_same_locked_card(self):
        session = AsyncMock()
        bot = Bot("12345:offline-test", session=session)
        bot.me = AsyncMock(return_value=SimpleNamespace(username="leadscannertgbot"))
        cfg = SimpleNamespace(admin_ids=set(), leads_api_base=None, leads_api_token=None)
        leads = LeadService(self.db, cfg)

        def message(uid, sender, text):
            return {"message_id": 1, "date": 1, "chat": {"type": "private", "id": uid},
                    "from": {"id": sender, "first_name": "User", "is_bot": sender == bot.id},
                    "text": text}

        def last(kind):
            return next(c.args[1] for c in reversed(session.await_args_list) if isinstance(c.args[1], kind))

        async def press(data):
            query = CallbackQuery.model_validate({
                "id": "cb", "chat_instance": "x", "from": message(100, 100, "")["from"],
                "message": message(100, bot.id, "Заявка"), "data": data,
            }, context={"bot": bot})
            await cb_contact(query, self.db)

        for i in range(1, 10):
            await self.db.unlock_contact(100, 3, i)
        await press("unlock:3:10")
        self.assertIn("Баланс: 0 баллов", last(EditMessageText).text)
        await self.pool.execute("DELETE FROM leadbot.sent_leads WHERE lead_id >= 11")
        self.assertEqual(await self.db.balance_for_delivery(self.uid, 11), 0)
        await _send_next_lead(Message.model_validate(message(100, bot.id, "далее"), context={"bot": bot}),
                              self.db, leads, self.uid, 3, CATEGORY_BY_ID[3])
        self.assertIsNone(await self.db.balance_for_delivery(self.uid, 11))
        preview = last(SendMessage)
        self.assertNotIn("@example", preview.text)
        data = preview.reply_markup.inline_keyboard[0][0].callback_data
        self.assertEqual(data, "unlock:3:11")
        await press(data)
        self.assertIn("Баллы закончились", last(SendMessage).text)
        payload = last(SendMessage).text.split("?start=")[1]
        friend = Message.model_validate(message(202, 202, "/start " + payload), context={"bot": bot})
        await cmd_start(friend, self.db, cfg)
        await cmd_start(friend, self.db, cfg)
        await press(data)
        self.assertIn("@example", last(EditMessageText).text)
        self.assertEqual(await self.db.points_summary(self.uid), (9, 1))
