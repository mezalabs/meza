-- GitHub-compatible webhook path (POST /webhooks/{id}/{token}/github).
--
-- signing_secret: HMAC-SHA256 key GitHub signs deliveries with
-- (X-Hub-Signature-256). Stored readable because verifying the signature needs
-- the key itself; NULL means deliveries to the /github path are not signature
-- checked. The URL token stays hashed and is a separate credential.
--
-- include_excerpts: whether GitHub messages may carry issue, pull request,
-- review, comment and release body excerpts. Off by default so private-repo
-- text stays off the server unless an admin opts in. Webhook messages are not
-- end-to-end encrypted.
ALTER TABLE webhooks
    ADD COLUMN signing_secret   TEXT,
    ADD COLUMN include_excerpts BOOLEAN NOT NULL DEFAULT false;
