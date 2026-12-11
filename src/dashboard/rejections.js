import { prisma } from '../config/prisma.js'

/**
 * Conserve les lignes refusées par un import pour que le superviseur puisse les corriger.
 * Les rejets sont rattachés au site, au poste et à la feuille SECURITEC concernés.
 */
export async function saveImportRejections(entries) {
  if (!Array.isArray(entries) || entries.length === 0) return 0
  await prisma.importRejection.createMany({
    data: entries.map((entry) => ({
      siteId: entry.siteId,
      postId: entry.postId ?? null,
      sheetId: entry.sheetId ?? null,
      sheetName: entry.sheetName,
      sourceSheetName: entry.sourceSheetName ?? null,
      sourceRowIndex: entry.sourceRowIndex ?? null,
      rawData: entry.rawData ?? {},
      reason: entry.reason,
      importedById: entry.importedById ?? null,
    })),
  })
  return entries.length
}
