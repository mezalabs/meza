-- Signing secrets are now optional and opt-in (webhook Settings). Every
-- webhook created before this got one, and the generic path now refuses
-- deliveries to a webhook that has a secret, so that a leaked /github URL
-- can't skip the signature by posting to the generic path.
--
-- Clear the secrets that generic webhooks were given by default, so they
-- keep working. Their /github path, if anything used it, then accepts
-- unsigned deliveries until a secret is added again. GitHub webhooks keep
-- theirs.
UPDATE webhooks SET signing_secret = NULL WHERE source = 'generic';
