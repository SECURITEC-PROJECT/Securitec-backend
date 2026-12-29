CREATE INDEX IF NOT EXISTS "sheet_row_created_at_idx" ON "sheet_row"("created_at");
CREATE INDEX IF NOT EXISTS "shift_site_post_time_idx" ON "shift"("site_id", "post_id", "starts_at", "ends_at");
CREATE INDEX IF NOT EXISTS "import_rejection_site_post_imported_idx" ON "import_rejection"("site_id", "post_id", "imported_at");
CREATE INDEX IF NOT EXISTS "alert_site_rule_post_detected_idx" ON "alert"("site_id", "rule", "post_id", "detected_at");
