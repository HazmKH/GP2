-- Messaging migration for the local-first, end-to-end encrypted messenger.
--
-- Run this once on the PostgreSQL database behind the HYPERDRIVE binding
-- (the existing accounts / sessions / posts tables are created elsewhere).
--
-- The messages table is only a temporary, encrypted relay: the ciphertext
-- is deleted by the recipient's device after it has been saved to IndexedDB.
-- The server never sees plaintext message content.

CREATE TABLE IF NOT EXISTS identity_keys (
    user_id     INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    public_key  TEXT NOT NULL,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS messages (
    id           BIGSERIAL PRIMARY KEY,
    sender_id    INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    recipient_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    client_id    UUID NOT NULL,
    ciphertext   TEXT NOT NULL,
    iv           TEXT NOT NULL,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    -- A retried send with the same client-generated UUID is idempotent.
    CONSTRAINT messages_sender_client_id_key UNIQUE (sender_id, client_id)
);

-- The polling query filters by recipient and orders by the monotonically
-- increasing id (used as the sync cursor).
CREATE INDEX IF NOT EXISTS messages_recipient_id_idx ON messages (recipient_id, id);

-- Optional cleanup for abandoned relay copies (messages that were never
-- fetched by the recipient). Run periodically, e.g. from a cron job:
--
-- DELETE FROM messages WHERE created_at < NOW() - INTERVAL '30 days';
