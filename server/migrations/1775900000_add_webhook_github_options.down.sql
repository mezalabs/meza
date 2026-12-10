ALTER TABLE webhooks
    DROP COLUMN IF EXISTS include_excerpts,
    DROP COLUMN IF EXISTS signing_secret;
