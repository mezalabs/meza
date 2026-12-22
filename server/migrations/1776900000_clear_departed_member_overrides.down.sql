BEGIN;

-- Rollback: clear_departed_member_overrides
--
-- Nothing to undo: the cleared grants belonged to users who had left, and
-- leaving clears them anyway from now on.

COMMIT;
