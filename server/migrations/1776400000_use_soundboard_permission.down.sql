UPDATE roles SET permissions = permissions & ~4294967296::bigint;
UPDATE permission_overrides
SET allow = allow & ~4294967296::bigint, deny = deny & ~4294967296::bigint;
