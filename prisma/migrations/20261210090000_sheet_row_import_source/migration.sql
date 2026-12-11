-- AlterTable : traçabilité de l'onglet Google Sheets d'origine d'une ligne importée.
ALTER TABLE "sheet_row" ADD COLUMN "source_sheet_name" VARCHAR(160),
ADD COLUMN "source_sheet_gid" VARCHAR(40);
