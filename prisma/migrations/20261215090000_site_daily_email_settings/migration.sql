ALTER TABLE "site_alert_settings"
ADD COLUMN "daily_email_enabled" BOOLEAN,
ADD COLUMN "daily_email_hour" INTEGER,
ADD COLUMN "daily_email_recipients" JSONB NOT NULL DEFAULT '[]';