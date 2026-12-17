ALTER TABLE "notification"
ADD COLUMN "alert_id" UUID;

ALTER TABLE "notification"
ADD CONSTRAINT "notification_alert_id_fkey"
FOREIGN KEY ("alert_id") REFERENCES "alert"("id")
ON DELETE CASCADE ON UPDATE CASCADE;

CREATE INDEX "notification_alert_id_idx" ON "notification"("alert_id");
