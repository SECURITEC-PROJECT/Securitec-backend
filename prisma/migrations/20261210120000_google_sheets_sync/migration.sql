ALTER TABLE "sheet_row" ADD COLUMN "source_row_index" INTEGER;
CREATE INDEX "sheet_row_source_sheet_gid_source_row_index_idx" ON "sheet_row"("source_sheet_gid", "source_row_index");
