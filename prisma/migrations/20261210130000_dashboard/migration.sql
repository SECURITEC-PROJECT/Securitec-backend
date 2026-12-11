-- Dashboard de supervision : suivi des anomalies et des rejets d'importation.

CREATE TYPE "anomaly_severity" AS ENUM ('INFO', 'MINEUR', 'MAJEUR', 'CRITIQUE');
CREATE TYPE "anomaly_status" AS ENUM ('NOUVELLE', 'PRISE_EN_CHARGE', 'RESOLUE');

CREATE TABLE "anomaly" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "site_id" UUID NOT NULL,
    "post_id" UUID,
    "sheet_id" UUID,
    "row_id" UUID,
    "description" TEXT NOT NULL,
    "nature" VARCHAR(200) NOT NULL DEFAULT '',
    "location" VARCHAR(240) NOT NULL DEFAULT '',
    "measure" TEXT NOT NULL DEFAULT '',
    "severity" "anomaly_severity" NOT NULL DEFAULT 'MINEUR',
    "status" "anomaly_status" NOT NULL DEFAULT 'NOUVELLE',
    "responsible_id" UUID,
    "responsible_name" VARCHAR(255),
    "acknowledged_at" TIMESTAMPTZ(6),
    "acknowledged_by_id" UUID,
    "closed_at" TIMESTAMPTZ(6),
    "closed_by_id" UUID,
    "occurred_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "anomaly_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "anomaly_comment" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "anomaly_id" UUID NOT NULL,
    "author_id" UUID,
    "message" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "anomaly_comment_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "import_rejection" (
    "id" UUID NOT NULL DEFAULT gen_random_uuid(),
    "site_id" UUID NOT NULL,
    "post_id" UUID,
    "sheet_id" UUID,
    "sheet_name" VARCHAR(160) NOT NULL,
    "source_sheet_name" VARCHAR(160),
    "source_row_index" INTEGER,
    "raw_data" JSONB NOT NULL DEFAULT '{}',
    "reason" TEXT NOT NULL,
    "imported_by_id" UUID,
    "imported_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "import_rejection_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "anomaly_row_id_key" ON "anomaly"("row_id");
CREATE INDEX "anomaly_site_id_status_severity_occurred_at_idx" ON "anomaly"("site_id", "status", "severity", "occurred_at");
CREATE INDEX "anomaly_post_id_idx" ON "anomaly"("post_id");
CREATE INDEX "anomaly_sheet_id_idx" ON "anomaly"("sheet_id");
CREATE INDEX "anomaly_comment_anomaly_id_created_at_idx" ON "anomaly_comment"("anomaly_id", "created_at");
CREATE INDEX "import_rejection_site_id_imported_at_idx" ON "import_rejection"("site_id", "imported_at");
CREATE INDEX "import_rejection_sheet_id_idx" ON "import_rejection"("sheet_id");

ALTER TABLE "anomaly" ADD CONSTRAINT "anomaly_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "site"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "anomaly" ADD CONSTRAINT "anomaly_post_id_fkey" FOREIGN KEY ("post_id") REFERENCES "post"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "anomaly" ADD CONSTRAINT "anomaly_sheet_id_fkey" FOREIGN KEY ("sheet_id") REFERENCES "post_sheet"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "anomaly" ADD CONSTRAINT "anomaly_row_id_fkey" FOREIGN KEY ("row_id") REFERENCES "sheet_row"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "anomaly" ADD CONSTRAINT "anomaly_responsible_id_fkey" FOREIGN KEY ("responsible_id") REFERENCES "app_user"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "anomaly" ADD CONSTRAINT "anomaly_acknowledged_by_id_fkey" FOREIGN KEY ("acknowledged_by_id") REFERENCES "app_user"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "anomaly" ADD CONSTRAINT "anomaly_closed_by_id_fkey" FOREIGN KEY ("closed_by_id") REFERENCES "app_user"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "anomaly_comment" ADD CONSTRAINT "anomaly_comment_anomaly_id_fkey" FOREIGN KEY ("anomaly_id") REFERENCES "anomaly"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "anomaly_comment" ADD CONSTRAINT "anomaly_comment_author_id_fkey" FOREIGN KEY ("author_id") REFERENCES "app_user"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "import_rejection" ADD CONSTRAINT "import_rejection_site_id_fkey" FOREIGN KEY ("site_id") REFERENCES "site"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "import_rejection" ADD CONSTRAINT "import_rejection_post_id_fkey" FOREIGN KEY ("post_id") REFERENCES "post"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "import_rejection" ADD CONSTRAINT "import_rejection_sheet_id_fkey" FOREIGN KEY ("sheet_id") REFERENCES "post_sheet"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "import_rejection" ADD CONSTRAINT "import_rejection_imported_by_id_fkey" FOREIGN KEY ("imported_by_id") REFERENCES "app_user"("id") ON DELETE SET NULL ON UPDATE CASCADE;
