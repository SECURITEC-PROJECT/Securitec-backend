import crypto from 'node:crypto'
import { Router } from 'express'
import { requestAlertScanAfterImport } from '../alerts/engine.js'
import { env } from '../config/env.js'
import { prisma } from '../config/prisma.js'
import { HttpError } from '../middleware/errors.js'

export const googleSheetsSyncRouter = Router()
export const googleSheetsSyncSetupRouter = Router()

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function authorize(req) {
  if (!env.googleSheetsSyncKey) throw new HttpError(503, 'La synchronisation Google Sheets n’est pas configurée.')
  const supplied = req.headers['x-securitec-sync-key']
  if (typeof supplied !== 'string') throw new HttpError(401, 'Jeton de synchronisation requis.')
  const a = Buffer.from(supplied)
  const b = Buffer.from(env.googleSheetsSyncKey)
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) throw new HttpError(401, 'Jeton de synchronisation invalide.')
}

const normalize = (value) => String(value ?? '').normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase().replace(/\s+/g, ' ').trim()

const pad2 = (value) => String(value).padStart(2, '0')

/** Forme canonique d'une valeur, pour rapprocher une ligne Google Sheets d'une ligne importée (dates, heures, nombres…). */
function canonicalValue(column, raw) {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  if (column.type === 'NUMBER') {
    const number = Number(text.replace(/\s/g, '').replace(',', '.'))
    return Number.isFinite(number) ? String(number) : text
  }
  if (column.type === 'DATE') {
    const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
    if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`
    const local = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/.exec(text)
    if (!local) return text
    const year = local[3].length === 2 ? 2000 + Number(local[3]) : Number(local[3])
    return `${year}-${pad2(Number(local[2]))}-${pad2(Number(local[1]))}`
  }
  if (column.type === 'TIME') {
    const match = /^(\d{1,2})[:h](\d{2})(?::\d{2})?$/.exec(text)
    return match ? `${pad2(Number(match[1]))}:${match[2]}` : text
  }
  if (column.type === 'CHECKBOX') {
    const value = normalize(text)
    if (/^(oui|yes|true|vrai|1|x)$/.test(value)) return 'oui'
    if (/^(non|no|false|faux|0)$/.test(value)) return 'non'
    return value
  }
  if (column.type === 'SELECT') return normalize(text)
  return text
}

/** Même ligne ? On compare toutes les colonnes de la feuille, dans leur forme canonique. */
function isSameRow(columns, left, right) {
  return columns.every((column) => canonicalValue(column, left?.[column.id]) === canonicalValue(column, right?.[column.id]))
}

// Applications Script → SECURITEC
googleSheetsSyncRouter.post('/:sheetId/row', async (req, res) => {
  authorize(req)
  if (!UUID.test(req.params.sheetId)) throw new HttpError(400, 'Identifiant de feuille invalide.')

  const sheet = await prisma.postSheet.findFirst({
    where: { id: req.params.sheetId, active: true },
    include: { columns: { orderBy: { position: 'asc' } } },
  })
  if (!sheet) throw new HttpError(404, 'Feuille introuvable.')

  const action = req.body?.action === 'delete' ? 'delete' : 'upsert'
  const rowIndex = Number(req.body?.rowIndex)
  const gid = req.body?.gid == null ? null : String(req.body.gid).slice(0, 40)
  const sheetName = typeof req.body?.sheetName === 'string' ? req.body.sheetName.slice(0, 160) : null

  if (!Number.isInteger(rowIndex) || rowIndex < 2) throw new HttpError(400, 'rowIndex invalide.')

  const existing = await prisma.sheetRow.findFirst({
    where: { sheetId: sheet.id, sourceSheetGid: gid, sourceRowIndex: rowIndex },
  })

  if (action === 'delete') {
    if (existing) await prisma.sheetRow.delete({ where: { id: existing.id } })
    return res.json({ action: 'deleted', rowId: existing?.id ?? null })
  }

  const headers = Array.isArray(req.body?.headers) ? req.body.headers : []
  const rawValues = Array.isArray(req.body?.values) ? req.body.values : []
  const values = {}

  for (const column of sheet.columns) {
    if (column.type === 'ACTION') continue
    const position = headers.findIndex((header) => normalize(header) === normalize(column.label))
    const text = position >= 0 ? String(rawValues[position] ?? '').trim() : ''
    if (!text) {
      if (column.required) throw new HttpError(400, `La colonne « ${column.label} » est obligatoire.`)
      continue
    }
    if (text.length > 2000) throw new HttpError(400, `La valeur de « ${column.label} » est trop longue.`)
    if (column.type === 'NUMBER' && !Number.isFinite(Number(text.replace(/\s/g, '').replace(',', '.')))) throw new HttpError(400, `« ${column.label} » doit être un nombre.`)
    if (column.type === 'DATE' && !/^\d{4}-\d{2}-\d{2}$/.test(text) && !/^\d{1,2}[/.\-]\d{1,2}[/.\-]\d{2,4}$/.test(text)) throw new HttpError(400, `« ${column.label} » doit être une date.`)
    if (column.type === 'TIME' && !/^\d{1,2}[:h]\d{2}(?::\d{2})?$/.test(text)) throw new HttpError(400, `« ${column.label} » doit être une heure.`)
    if (column.type === 'SELECT' && !column.options.includes(text)) throw new HttpError(400, `Choix invalide pour « ${column.label} ».`)
    values[column.id] = text
  }

  if (Object.keys(values).length === 0) {
    if (existing) await prisma.sheetRow.delete({ where: { id: existing.id } })
    return res.json({ action: 'deleted', rowId: existing?.id ?? null })
  }

  // Les lignes issues de l'import initial n'ont pas encore de sourceRowIndex : on les adopte
  // par contenu pour éviter de recréer un doublon lors du premier rapprochement.
  let target = existing
  if (!target && gid) {
    const legacyRows = await prisma.sheetRow.findMany({
      where: { sheetId: sheet.id, sourceSheetGid: gid, sourceRowIndex: null },
      orderBy: { createdAt: 'asc' },
    })
    target = legacyRows.find((candidate) => isSameRow(sheet.columns.filter((column) => column.type !== 'ACTION'), candidate.values ?? {}, values)) ?? null
  }

  const data = { values, sourceSheetName: sheetName, sourceSheetGid: gid, sourceRowIndex: rowIndex }
  const row = target
    ? await prisma.sheetRow.update({ where: { id: target.id }, data })
    : await prisma.sheetRow.create({ data: { sheetId: sheet.id, ...data } })

  // De nouvelles données viennent d'être importées : le moteur d'alertes les analyse sans attendre le scan périodique.
  requestAlertScanAfterImport()
  res.json({ action: target ? 'updated' : 'created', rowId: row.id })
})

// SECURITEC → Applications Script
googleSheetsSyncRouter.get('/:sheetId/sheet', async (req, res) => {
  authorize(req)
  if (!UUID.test(req.params.sheetId)) throw new HttpError(400, 'Identifiant de feuille invalide.')

  const sheet = await prisma.postSheet.findFirst({
    where: { id: req.params.sheetId, active: true },
    include: { columns: { orderBy: { position: 'asc' } } },
  })
  if (!sheet) throw new HttpError(404, 'Feuille introuvable.')

  const rows = await prisma.sheetRow.findMany({
    where: { sheetId: sheet.id },
    orderBy: [{ sourceRowIndex: 'asc' }, { createdAt: 'asc' }],
  })

  const columns = sheet.columns.filter((column) => column.type !== 'ACTION')
  const values = rows.map((row) => columns.map((column) => {
    const value = row.values?.[column.id]
    return value == null ? '' : String(value)
  }))

  res.json({
    sheetName: sheet.name,
    headers: columns.map((column) => column.label),
    // Seuls les en-têtes obligatoires doivent exister dans l'onglet Google.
    requiredHeaders: columns.filter((column) => column.required).map((column) => column.label),
    rowIds: rows.map((row) => row.id),
    rows: values,
  })
})

// Mark rows position
googleSheetsSyncRouter.post('/:sheetId/mark', async (req, res) => {
  authorize(req)
  if (!UUID.test(req.params.sheetId)) throw new HttpError(400, 'Identifiant de feuille invalide.')
  const gid = req.body?.gid == null ? null : String(req.body.gid).slice(0, 40)
  const sheetName = typeof req.body?.sheetName === 'string' ? req.body.sheetName.slice(0, 160) : null
  const rows = Array.isArray(req.body?.rows) ? req.body.rows : []
  const operations = rows.map((entry) => {
    const rowId = typeof entry?.rowId === 'string' ? entry.rowId : ''
    const rowIndex = Number(entry?.rowIndex)
    if (!UUID.test(rowId) || !Number.isInteger(rowIndex) || rowIndex < 2) return null
    return prisma.sheetRow.updateMany({
      where: { id: rowId, sheetId: req.params.sheetId },
      data: { sourceSheetGid: gid, sourceSheetName: sheetName, sourceRowIndex: rowIndex },
    })
  }).filter(Boolean)
  if (operations.length > 0) await prisma.$transaction(operations)
  res.json({ marked: operations.length })
})

// Setup route
googleSheetsSyncSetupRouter.post('/:sheetId/setup', async (req, res) => {
  if (!UUID.test(req.params.sheetId)) throw new HttpError(400, 'Identifiant de feuille invalide.')
  const sheet = await prisma.postSheet.findFirst({
    where: { id: req.params.sheetId, active: true, ...(req.access.profile !== 1 ? { post: { siteId: req.access.siteId } } : {}) },
    include: { post: { select: { siteId: true } } },
  })
  if (!sheet) throw new HttpError(404, 'Feuille introuvable ou hors de votre site.')

  const apiBaseUrl = typeof req.body?.apiBaseUrl === 'string' ? req.body.apiBaseUrl.trim().replace(/\/$/, '') : ''
  if (!/^https?:\/\//i.test(apiBaseUrl)) throw new HttpError(400, 'URL API invalide.')
  if (!env.googleSheetsSyncKey) throw new HttpError(503, 'La synchronisation Google Sheets n’est pas configurée.')

  res.json({ apiBaseUrl, syncKey: env.googleSheetsSyncKey, sheetId: sheet.id })
})
