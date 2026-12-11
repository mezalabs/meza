-- Where a webhook's deliveries come from, chosen when it is created: GitHub's
-- webhook path or generic JSON. Settings uses it to show source-specific setup
-- and options; both URL paths keep working whatever it says.
ALTER TABLE webhooks
    ADD COLUMN source TEXT NOT NULL DEFAULT 'generic'
        CHECK (source IN ('generic', 'github'));
