-- CreateEnum
CREATE TYPE "alert_rule" AS ENUM ('POSTE_NON_PRIS', 'RONDE_MANQUEE', 'SILENCE_POSTE', 'INCIDENT_CRITIQUE', 'MOTS_CLES_SENSIBLES', 'FIN_POSTE_ABSENTE', 'REJETS_IMPORT');

-- CreateEnum
CREATE TYPE "alert_severity" AS ENUM ('INFO', 'MINEUR', 'MAJEUR', 'CRITIQUE');

-- CreateEnum
CREATE TYPE "alert_status" AS ENUM ('NOUVELLE', 'PRISE_EN_CHARGE', 'RESOLUE');

-- CreateEnum
CREATE TYPE "notification_channel" AS ENUM ('WHATSAPP', 'SMS', 'EMAIL', 'DASHBOARD');

-- CreateEnum
CREATE TYPE "notification_delivery" AS ENUM ('EN_ATTENTE', 'ENVOYE', 'LIVRE', 'ECHEC', 'SIMULE', 'NON_CONFIGURE');

-- CreateEnum
CREATE TYPE "alert_action_type" AS ENUM ('DETECTION', 'NOTIFICATION', 'ESCALADE', 'PRISE_EN_CHARGE', 'RESOLUTION', 'COMMENTAIRE', 'RELANCE');

-- DropIndex
DROP INDEX "sheet_row_source_sheet_gid_source_row_index_idx";

-- CreateTable
CREATE TABLE "alert" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "site_id" UUID NOT NULL,
    "post_id" UUID,
    "rule" "alert_rule" NOT NULL,
    "severity" "alert_severity" NOT NULL,
    "status" "alert_status" NOT NULL DEFAULT 'NOUVELLE',
    "title" VARCHAR(250) NOT NULL,
    "description" TEXT NOT NULL,
    "fingerprint" VARCHAR(300) NOT NULL,
    "source_row_id" UUID,
    "metadata" JSONB NOT NULL DEFAULT '{}',
    "detected_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "occurred_at" TIMESTAMPTZ(6) NOT NULL,
    "escalated_at" TIMESTAMPTZ(6),
    "acknowledged_at" TIMESTAMPTZ(6),
    "acknowledged_by_id" UUID,
    "resolved_at" TIMESTAMPTZ(6),
    "resolved_by_id" UUID,
    "last_notified_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "alert_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alert_action" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "alert_id" UUID NOT NULL,
    "type" "alert_action_type" NOT NULL,
    "message" TEXT NOT NULL,
    "actor_id" UUID,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "alert_action_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notification_log" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "alert_id" UUID,
    "rule" "alert_rule",
    "channel" "notification_channel" NOT NULL,
    "recipient_kind" VARCHAR(40) NOT NULL,
    "recipient_name" VARCHAR(255) NOT NULL,
    "recipient_address" VARCHAR(255) NOT NULL,
    "status" "notification_delivery" NOT NULL DEFAULT 'EN_ATTENTE',
    "simulated" BOOLEAN NOT NULL DEFAULT false,
    "provider_ref" VARCHAR(255),
    "error" TEXT,
    "payload" TEXT NOT NULL,
    "dedupe_key" VARCHAR(160),
    "sent_at" TIMESTAMPTZ(6),
    "delivered_at" TIMESTAMPTZ(6),
    "acknowledged_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "notification_log_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "alert_settings" (
    "id" VARCHAR(40) NOT NULL DEFAULT 'default',
    "simulation_mode" BOOLEAN NOT NULL DEFAULT true,
    "rules_enabled" JSONB NOT NULL DEFAULT '{}',
    "thresholds" JSONB NOT NULL DEFAULT '{}',
    "channels" JSONB NOT NULL DEFAULT '{}',
    "daily_email_enabled" BOOLEAN NOT NULL DEFAULT true,
    "daily_email_hour" INTEGER NOT NULL DEFAULT 7,
    "night_start_hour" INTEGER NOT NULL DEFAULT 22,
    "night_end_hour" INTEGER NOT NULL DEFAULT 6,
    "whatsapp_fallback_minutes" INTEGER NOT NULL DEFAULT 2,
    "anti_spam_minutes" INTEGER NOT NULL DEFAULT 30,
    "escalation_minutes" INTEGER NOT NULL DEFAULT 15,
    "updated_by_id" UUID,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "alert_settings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "site_alert_settings" (
    "site_id" UUID NOT NULL,
    "simulation_mode" BOOLEAN,
    "enabled_rules" JSONB NOT NULL DEFAULT '{}',
    "thresholds" JSONB NOT NULL DEFAULT '{}',
    "channels" JSONB NOT NULL DEFAULT '{}',
    "supervisor_ids" JSONB NOT NULL DEFAULT '[]',
    "security_manager_ids" JSONB NOT NULL DEFAULT '[]',
    "round_times" JSONB NOT NULL DEFAULT '[]',
    "updated_by_id" UUID,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "site_alert_settings_pkey" PRIMARY KEY ("site_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "alert_fingerprint_key" ON "alert"("fingerprint");

-- CreateIndex
CREATE INDEX "alert_site_id_status_severity_detected_at_idx" ON "alert"("site_id", "status", "severity", "detected_at");

-- CreateIndex
CREATE INDEX "alert_post_id_rule_detected_at_idx" ON "alert"("post_id", "rule", "detected_at");

-- CreateIndex
CREATE INDEX "alert_action_alert_id_created_at_idx" ON "alert_action"("alert_id", "created_at");

-- CreateIndex
CREATE UNIQUE INDEX "notification_log_dedupe_key_key" ON "notification_log"("dedupe_key");

-- CreateIndex
CREATE INDEX "notification_log_alert_id_channel_created_at_idx" ON "notification_log"("alert_id", "channel", "created_at");

-- CreateIndex
CREATE INDEX "notification_log_status_channel_created_at_idx" ON "notification_log"("status", "channel", "created_at");

-- AddForeignKey
ALTER TABLE "alert" ADD CONSTRAINT "alert_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "site"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert" ADD CONSTRAINT "alert_post_id_fkey" FOREIGN KEY ("post_id") REFERENCES "post"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert" ADD CONSTRAINT "alert_acknowledged_by_id_fkey" FOREIGN KEY ("acknowledged_by_id") REFERENCES "app_user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert" ADD CONSTRAINT "alert_resolved_by_id_fkey" FOREIGN KEY ("resolved_by_id") REFERENCES "app_user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert_action" ADD CONSTRAINT "alert_action_alert_id_fkey" FOREIGN KEY ("alert_id") REFERENCES "alert"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "alert_action" ADD CONSTRAINT "alert_action_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "app_user"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notification_log" ADD CONSTRAINT "notification_log_alert_id_fkey" FOREIGN KEY ("alert_id") REFERENCES "alert"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "site_alert_settings" ADD CONSTRAINT "site_alert_settings_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "site"("id") ON DELETE CASCADE ON UPDATE CASCADE;
