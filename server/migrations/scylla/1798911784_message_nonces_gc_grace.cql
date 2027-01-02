-- Migration: message_nonces_gc_grace
-- All statements must be idempotent.

-- Expired nonce rows stayed on disk for the default 10-day gc_grace_seconds
-- past their 7-day TTL. Three hours (the default hint window) drops them
-- soon after they expire. A tombstone it lets go before every replica saw it
-- is a released claim, which can only come back as a claim gone stale: the
-- next repeat of that send takes it over (see send_nonce.go), the same as if
-- it had never been released.
ALTER TABLE meza.message_nonces WITH gc_grace_seconds = 10800;
