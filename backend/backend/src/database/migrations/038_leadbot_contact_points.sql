BEGIN;
SET LOCAL lock_timeout = '4s';

-- A constant default credits existing and new accounts once, including on redeploy.
ALTER TABLE leadbot.users
    ADD COLUMN IF NOT EXISTS points_balance INTEGER NOT NULL DEFAULT 10
        CHECK (points_balance >= 0);

-- A debit is also the permanent unlock; a credit identifies the new invitee.
CREATE TABLE IF NOT EXISTS leadbot.points_ledger (
    user_id BIGINT NOT NULL REFERENCES leadbot.users(id),
    reason TEXT NOT NULL,
    delta INTEGER NOT NULL,
    lead_id BIGINT,
    invitee_id BIGINT REFERENCES leadbot.users(id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CHECK (
        (reason = 'contact_unlock' AND delta = -1 AND lead_id IS NOT NULL AND invitee_id IS NULL)
        OR
        (reason = 'referral_bonus' AND delta = 10 AND lead_id IS NULL AND invitee_id IS NOT NULL
         AND invitee_id <> user_id)
    ),
    UNIQUE (user_id, lead_id),
    UNIQUE (invitee_id)
);

REVOKE ALL ON leadbot.points_ledger FROM PUBLIC, contractor_leads_reader;
GRANT SELECT, INSERT ON leadbot.points_ledger TO contractor_leads_reader;
COMMIT;
