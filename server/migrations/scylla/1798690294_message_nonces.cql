-- Migration: message_nonces
-- All statements must be idempotent.

-- A sender's send nonces, so a send repeated with the same nonce (a retry
-- after a lost response, or two at once) returns the message the first one
-- created instead of posting another. Claimed with INSERT ... IF NOT EXISTS,
-- which is what makes two concurrent sends agree on one message.
--
-- claimed_at is when the current claim was made: a claim whose send died
-- before storing its message is taken over by a later retry, conditionally on
-- it. created_at is set once the message is stored, so a repeat is answered
-- from here, never from a read of messages that may miss it.
--
-- A nonce is remembered for 7 days. A client sends again with the same nonce
-- only while it still holds the message it couldn't confirm, in memory, until
-- it learns the message arrived. A week outlasts a laptop asleep over a long
-- weekend with a failed send on screen, while keeping the table at a week of
-- sends. Rows only ever expire, so time windows let whole SSTables drop.
CREATE TABLE IF NOT EXISTS meza.message_nonces (
    author_id   TEXT,
    nonce       TEXT,
    channel_id  TEXT,
    message_id  TEXT,
    claimed_at  TIMESTAMP,
    created_at  TIMESTAMP,
    PRIMARY KEY ((author_id, nonce))
) WITH default_time_to_live = 604800
  AND compaction = {
    'class': 'TimeWindowCompactionStrategy',
    'compaction_window_unit': 'DAYS',
    'compaction_window_size': 1
  };
