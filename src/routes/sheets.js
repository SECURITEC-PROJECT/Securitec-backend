import express, { Router } from 'express'
import { requestAlertScanAfterImport } from '../alerts/engine.js'
import { ALLOWED_FILE_TYPES, MAX_FILE_BYTES, readFileName } from '../config/files.js'
import { prisma } from '../config/prisma.js'
import { saveImportRejections } from '../dashboard/rejections.js'
import { listSpreadsheetTabs, parseSpreadsheetId, readSpreadsheetTab } from '../googleSheets.js'
import { requirePermission } from '../middleware/auth.js'
import { HttpError } from '../middleware/errors.js'

/**
 * Feuilles de saisie d'un poste (/api/sheets) : l'équivalent d'un classeur Excel par poste.
 * - La STRUCTURE (feuilles, colonnes) se règle avec `administration.update` ;
 * - les LIGNES se consultent et se saisissent avec `sheets.*`.
 * Chaque feuille limite en plus les droits de saisie (`allowCreate`, `allowUpdate`, `allowDelete`) : une action n'est permise que si le rôle ET la feuille l'autorisent.
 * Les feuilles d'un poste sont RÉSERVÉES aux utilisateurs affectés à ce poste : eux seuls voient la liste des feuilles, leurs lignes et leurs fichiers.
 * Un ADMINISTRATEUR (profil 1) fait exception : il accède à toutes les feuilles et à tous les droits de saisie, quels que soient les réglages de la feuille.
 * Un compte qui règle la structure (`administration.update`) peut en plus ouvrir le constructeur d'une feuille, sans accéder aux lignes saisies.
 */
export const sheetsRouter = Router()

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const COLUMN_TYPES = ['TEXT', 'NUMBER', 'DATE', 'TIME', 'SELECT', 'CHECKBOX', 'ACTION']
const COLUMN_ACTIONS = ['ATTACH_FILES']
const MAX_FILES_PER_CELL = 20
const MAX_COLUMNS = 60
const MAX_ROWS = 1000

const design = requirePermission(['administration'], { action: 'update' })
const sheetsGate = requirePermission(['sheets'])

const columnDto = (column) => ({ id: column.id, label: column.label, type: column.type, required: column.required, options: column.options, action: column.action, allowUpload: column.allowUpload, allowPhoto: column.allowPhoto, position: column.position })

const sheetInclude = { columns: { orderBy: { position: 'asc' } }, post: { select: { id: true, name: true, siteId: true, assignees: { select: { userId: true, user: { select: { name: true, active: true } } } } } } }

const sheetDto = (sheet) => ({
  id: sheet.id,
  postId: sheet.postId,
  postName: sheet.post.name,
  siteId: sheet.post.siteId,
  /** Utilisateurs affectés au poste : seuls à pouvoir voir et remplir les feuilles. */
  postUsers: sheet.post.assignees
    .filter((assignment) => assignment.user.active)
    .map((assignment) => ({ id: assignment.userId, name: assignment.user.name }))
    .sort((a, b) => a.name.localeCompare(b.name, 'fr')),
  name: sheet.name,
  position: sheet.position,
  allowCreate: sheet.allowCreate,
  allowUpdate: sheet.allowUpdate,
  allowDelete: sheet.allowDelete,
  columns: sheet.columns.map(columnDto),
})

function assertSiteScope(access, siteId) {
  if (access.profile !== 1 && siteId !== access.siteId) throw new HttpError(403, 'Vous ne pouvez accéder qu\'aux feuilles de votre site.')
}

/** Un administrateur (profil 1) a accès à toutes les feuilles ; les autres comptes seulement à celles des postes auxquels ils sont affectés. */
const isAssignee = (access, sheet) => access.profile === 1 || sheet.post.assignees.some((assignment) => assignment.userId === access.id)

/** Accès à la STRUCTURE d'une feuille : l'utilisateur affecté au poste, ou un compte qui règle les feuilles. */
const canSeeStructure = (access, sheet) => isAssignee(access, sheet) || access.permissions.has('administration.update')

/**
 * Charge une feuille active du site de l'utilisateur.
 * `mode: 'use'` (par défaut) : lignes, fichiers, saisie → réservé à l'utilisateur affecté au poste.
 * `mode: 'structure'` : colonnes et réglages → l'utilisateur affecté, ou `administration.update`.
 */
export async function findSheet(access, id, mode = 'use') {
  const sheet = UUID.test(id) ? await prisma.postSheet.findFirst({ where: { id, active: true }, include: sheetInclude }) : null
  if (!sheet) throw new HttpError(404, 'Feuille introuvable.')
  assertSiteScope(access, sheet.post.siteId)
  const allowed = mode === 'structure' ? canSeeStructure(access, sheet) : isAssignee(access, sheet)
  if (!allowed) throw new HttpError(403, 'Les feuilles de saisie sont réservées aux utilisateurs affectés au poste.')
  return sheet
}

/** Une action de saisie exige que la feuille l'autorise (en plus de la permission du rôle, vérifiée par `requirePermission`). */
function assertSheetAllows(access, sheet, action) {
  // Un administrateur a tous les droits sur les lignes, quels que soient les réglages de la feuille.
  if (access.profile === 1) return
  const allowed = { create: sheet.allowCreate, update: sheet.allowUpdate, delete: sheet.allowDelete }[action]
  if (!allowed) {
    const what = { create: "d'ajouter des lignes", update: 'de modifier les lignes', delete: 'de supprimer des lignes' }[action]
    throw new HttpError(403, `Cette feuille ne permet pas ${what}.`)
  }
}

const cleanText = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '')

const duplicateName = (error) => {
  if (error.code === 'P2002') throw new HttpError(409, 'Une feuille porte déjà ce nom sur ce poste.')
  throw error
}

/** Refuse un nom déjà pris (sans tenir compte de la casse) par une autre feuille du même poste. */
async function ensureUniqueName(postId, name, exceptId) {
  const taken = await prisma.postSheet.findFirst({ where: { postId, name: { equals: name, mode: 'insensitive' }, ...(exceptId && { NOT: { id: exceptId } }) }, select: { id: true } })
  if (taken) throw new HttpError(409, 'Une feuille porte déjà ce nom sur ce poste.')
}

/** Valide la définition des colonnes envoyée par le constructeur. */
function parseColumns(input) {
  if (!Array.isArray(input) || input.length > MAX_COLUMNS) throw new HttpError(400, `Une feuille compte ${MAX_COLUMNS} colonnes au maximum.`)
  const labels = new Set()
  return input.map((raw, index) => {
    const label = cleanText(raw?.label, 120)
    if (!label) throw new HttpError(400, `Donnez un nom à la colonne ${index + 1}.`)
    if (labels.has(label.toLowerCase())) throw new HttpError(400, `Deux colonnes portent le nom « ${label} ».`)
    labels.add(label.toLowerCase())
    const type = raw?.type
    if (!COLUMN_TYPES.includes(type)) throw new HttpError(400, `Le type de la colonne « ${label} » est invalide.`)
    let options = []
    if (type === 'SELECT') {
      options = [...new Set((Array.isArray(raw.options) ? raw.options : []).map((option) => cleanText(option, 120)).filter(Boolean))]
      if (options.length === 0) throw new HttpError(400, `Indiquez au moins un choix pour la colonne « ${label} ».`)
    }
    // Une colonne « Action » ne reçoit pas de valeur : elle déclenche une action sur la ligne (ex. attacher des fichiers).
    let action = null
    let allowUpload = true
    let allowPhoto = false
    if (type === 'ACTION') {
      action = raw.action
      if (!COLUMN_ACTIONS.includes(action)) throw new HttpError(400, `Choisissez l'action de la colonne « ${label} ».`)
      // Attacher des fichiers : depuis l'appareil, avec la caméra, ou les deux.
      allowUpload = raw.allowUpload !== false
      allowPhoto = raw.allowPhoto === true
      if (!allowUpload && !allowPhoto) throw new HttpError(400, `Autorisez l'envoi de fichiers ou la prise de photo pour la colonne « ${label} ».`)
    }
    const id = typeof raw.id === 'string' && UUID.test(raw.id) ? raw.id : undefined
    return { id, label, type, action, allowUpload, allowPhoto, required: type !== 'ACTION' && raw.required === true, options, position: index }
  })
}

// ------------------------------------------------------------------------------------------- Structure

/** Feuilles d'un poste (`postId`) ou de tous les postes d'un site (`siteId`). */
sheetsRouter.get('/', sheetsGate, async (req, res) => {
  const postId = typeof req.query.postId === 'string' ? req.query.postId : ''
  const siteId = typeof req.query.siteId === 'string' ? req.query.siteId : ''
  if (!UUID.test(postId) && !UUID.test(siteId)) throw new HttpError(400, 'Indiquez le poste ou le site.')
  // Par site : les feuilles des postes auxquels l'utilisateur est affecté (toutes pour un administrateur).
  const where = UUID.test(postId) ? { postId, post: { active: true } } : { post: { siteId, active: true, ...(req.access.profile === 1 ? {} : { assignees: { some: { userId: req.access.id } } }) } }
  if (UUID.test(siteId) && !UUID.test(postId)) assertSiteScope(req.access, siteId)
  const sheets = await prisma.postSheet.findMany({
    where: { active: true, ...where },
    orderBy: [{ post: { name: 'asc' } }, { position: 'asc' }, { createdAt: 'asc' }],
    include: sheetInclude,
  })
  for (const sheet of sheets) assertSiteScope(req.access, sheet.post.siteId)
  // Par poste : on ne montre que ce que l'utilisateur a le droit d'ouvrir (feuilles de son poste, ou structure pour qui règle les feuilles).
  res.json({ sheets: sheets.filter((sheet) => canSeeStructure(req.access, sheet)).map(sheetDto) })
})

/** Onglets du Google Sheets collé dans le formulaire d'importation (avant de lancer l'import). */
sheetsRouter.get('/google-sheets/tabs', sheetsGate, async (req, res) => {
  const spreadsheetId = parseSpreadsheetId(req.query.url)
  const tabs = await listSpreadsheetTabs(spreadsheetId)
  const postId = typeof req.query.postId === 'string' ? req.query.postId : ''
  if (!postId) return res.json({ spreadsheetId, tabs, existingCount: 0 })
  if (!UUID.test(postId)) throw new HttpError(400, 'Le poste de garde est invalide.')
  const post = await prisma.post.findFirst({ where: { id: postId, active: true }, select: { id: true, siteId: true } })
  if (!post) throw new HttpError(404, 'Poste introuvable ou désactivé.')
  assertSiteScope(req.access, post.siteId)

  // Exclut les feuilles déjà présentes et les onglets importés dans une feuille renommée ou archivée.
  const [sheets, importedRows] = await Promise.all([
    prisma.postSheet.findMany({ where: { postId }, select: { name: true } }),
    prisma.sheetRow.findMany({ where: { sheet: { postId }, sourceSheetName: { not: null } }, select: { sourceSheetName: true }, distinct: ['sourceSheetName'] }),
  ])
  const existingNames = new Set([...sheets.map((sheet) => sheet.name), ...importedRows.map((row) => row.sourceSheetName)].map(normalizeLabel).filter(Boolean))
  const newTabs = tabs.filter((tab) => !existingNames.has(normalizeLabel(tab.title)))
  res.json({ spreadsheetId, tabs: newTabs, existingCount: tabs.length - newTabs.length })
})

sheetsRouter.get('/:id', sheetsGate, async (req, res) => {
  res.json({ sheet: sheetDto(await findSheet(req.access, req.params.id, 'structure')) })
})

sheetsRouter.post('/', design, async (req, res) => {
  const name = cleanText(req.body?.name, 160)
  const postId = req.body?.postId
  if (!name || !UUID.test(postId ?? '')) throw new HttpError(400, 'Indiquez le poste et le nom de la feuille.')
  const post = await prisma.post.findFirst({ where: { id: postId, active: true }, select: { siteId: true } })
  if (!post) throw new HttpError(404, 'Poste introuvable ou désactivé.')
  assertSiteScope(req.access, post.siteId)
  await ensureUniqueName(postId, name)
  const last = await prisma.postSheet.aggregate({ where: { postId }, _max: { position: true } })
  const sheet = await prisma.postSheet
    .create({ data: { postId, name, position: (last._max.position ?? -1) + 1 }, include: sheetInclude })
    .catch(duplicateName)
  res.status(201).json({ sheet: sheetDto(sheet) })
})

/** Remplace le nom et la liste des colonnes. Une colonne absente de la liste est retirée (ses valeurs sont conservées dans les lignes mais plus affichées). */
sheetsRouter.put('/:id', design, async (req, res) => {
  const current = await findSheet(req.access, req.params.id, 'structure')
  const name = cleanText(req.body?.name, 160)
  if (!name) throw new HttpError(400, 'Indiquez le nom de la feuille.')
  const columns = parseColumns(req.body?.columns)
  await ensureUniqueName(current.postId, name, current.id)
  const existingIds = new Set(current.columns.map((column) => column.id))
  const keptIds = columns.filter((column) => column.id && existingIds.has(column.id)).map((column) => column.id)

  const updatedColumns = columns.filter((column) => column.id && existingIds.has(column.id))
  const newColumns = columns.filter((column) => !column.id || !existingIds.has(column.id))

  await prisma
    .$transaction(async (tx) => {
      await tx.postSheet.update({
        where: { id: current.id },
        data: {
          name,
          // Droits de la feuille : une valeur absente laisse le réglage actuel.
          ...Object.fromEntries(['allowCreate', 'allowUpdate', 'allowDelete'].filter((key) => typeof req.body?.[key] === 'boolean').map((key) => [key, req.body[key]])),
        },
      })
      await tx.sheetColumn.deleteMany({ where: { sheetId: current.id, id: { notIn: keptIds } } })
      for (const column of updatedColumns) {
        await tx.sheetColumn.update({
          where: { id: column.id },
          data: { label: column.label, type: column.type, action: column.action, allowUpload: column.allowUpload, allowPhoto: column.allowPhoto, required: column.required, options: column.options, position: column.position },
        })
      }
      if (newColumns.length > 0) {
        await tx.sheetColumn.createMany({
          data: newColumns.map((column) => ({ sheetId: current.id, label: column.label, type: column.type, action: column.action, allowUpload: column.allowUpload, allowPhoto: column.allowPhoto, required: column.required, options: column.options, position: column.position })),
        })
      }
    }, { maxWait: 10000, timeout: 30000 })
    .catch(duplicateName)
  res.json({ sheet: sheetDto(await findSheet(req.access, current.id, 'structure')) })
})

/** Archive la feuille : ses lignes saisies sont conservées. */
sheetsRouter.delete('/:id', design, async (req, res) => {
  const current = await findSheet(req.access, req.params.id, 'structure')
  await prisma.postSheet.update({ where: { id: current.id }, data: { active: false, name: `${current.name} (archivée ${new Date().toISOString().slice(0, 10)} ${current.id.slice(0, 4)})`.slice(0, 160) } })
  res.json({ id: current.id, archived: true })
})

// ----------------------------------------------------------------------------------------------- Lignes

const rowDto = (row, fileCounts = {}) => ({
  id: row.id,
  values: row.values,
  createdAt: row.createdAt,
  author: row.author?.name ?? null,
  fileCounts,
  /** Onglet Google Sheets d'origine, quand la ligne a été importée. */
  sourceSheetName: row.sourceSheetName ?? null,
  sourceSheetGid: row.sourceSheetGid ?? null,
})
const rowInclude = { author: { select: { name: true } } }

/** Contrôle et normalise les valeurs saisies d'après les colonnes de la feuille. */
function parseValues(sheet, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'Les valeurs saisies sont invalides.')
  const values = {}
  for (const column of sheet.columns) {
    if (column.type === 'ACTION') continue
    const raw = input[column.id]
    const text = typeof raw === 'string' ? raw.trim() : typeof raw === 'boolean' || typeof raw === 'number' ? String(raw) : ''
    if (!text) {
      if (column.required) throw new HttpError(400, `La colonne « ${column.label} » est obligatoire.`)
      continue
    }
    if (text.length > 2000) throw new HttpError(400, `La valeur de « ${column.label} » est trop longue.`)
    if (column.type === 'NUMBER' && !Number.isFinite(Number(text.replace(',', '.')))) throw new HttpError(400, `« ${column.label} » doit être un nombre.`)
    if (column.type === 'DATE' && !/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new HttpError(400, `« ${column.label} » doit être une date.`)
    if (column.type === 'TIME' && !/^\d{2}:\d{2}$/.test(text)) throw new HttpError(400, `« ${column.label} » doit être une heure.`)
    if (column.type === 'SELECT' && !column.options.includes(text)) throw new HttpError(400, `Choix invalide pour « ${column.label} ».`)
    values[column.id] = text
  }
  return values
}

sheetsRouter.get('/:id/rows', sheetsGate, async (req, res) => {
  const sheet = await findSheet(req.access, req.params.id)
  const rows = await prisma.sheetRow.findMany({ where: { sheetId: sheet.id }, orderBy: { createdAt: 'desc' }, take: MAX_ROWS, include: rowInclude })
  // Nombre de fichiers joints par ligne et par colonne « Action ».
  const counts = await prisma.sheetFile.groupBy({ by: ['rowId', 'columnId'], where: { rowId: { in: rows.map((row) => row.id) } }, _count: { _all: true } })
  const byRow = new Map()
  for (const entry of counts) byRow.set(entry.rowId, { ...byRow.get(entry.rowId), [entry.columnId]: entry._count._all })
  // Signalements non traités par ligne : la ligne est affichée en rouge tant qu'il en reste.
  const open = await prisma.sheetReport.groupBy({ by: ['rowId'], where: { rowId: { in: rows.map((row) => row.id) }, resolvedAt: null }, _count: { _all: true } })
  const openByRow = new Map(open.map((entry) => [entry.rowId, entry._count._all]))
  res.json({ rows: rows.map((row) => ({ ...rowDto(row, byRow.get(row.id)), openReports: openByRow.get(row.id) ?? 0 })) })
})

/** Signalements faits à propos d'une ligne (pour son panneau de détail). */
sheetsRouter.get('/:id/rows/:rowId/reports', sheetsGate, async (req, res) => {
  const sheet = await findSheet(req.access, req.params.id)
  const row = await findRow(sheet.id, req.params.rowId)
  const reports = await prisma.sheetReport.findMany({ where: { rowId: row.id }, orderBy: { createdAt: 'desc' }, include: { reporter: { select: { name: true } }, resolver: { select: { name: true } } } })
  const labels = { 2: 'Chef de poste', 3: 'Responsable sécurité', 5: 'Agent APS' }
  res.json({
    reports: reports.map((report) => ({
      id: report.id,
      reporter: report.reporter.name,
      toLabel: labels[report.toProfile] ?? '',
      message: report.message,
      createdAt: report.createdAt,
      resolved: report.resolvedAt !== null,
      resolvedBy: report.resolver?.name ?? null,
    })),
  })
})

sheetsRouter.post('/:id/rows', sheetsGate, async (req, res) => {
  const sheet = await findSheet(req.access, req.params.id)
  assertSheetAllows(req.access, sheet, 'create')
  const values = parseValues(sheet, req.body?.values)
  const row = await prisma.sheetRow.create({ data: { sheetId: sheet.id, values, createdBy: req.access.id }, include: rowInclude })
  res.status(201).json({ row: rowDto(row) })
})

async function findRow(sheetId, rowId) {
  const row = UUID.test(rowId) ? await prisma.sheetRow.findFirst({ where: { id: rowId, sheetId }, include: rowInclude }) : null
  if (!row) throw new HttpError(404, 'Ligne introuvable.')
  return row
}

sheetsRouter.put('/:id/rows/:rowId', sheetsGate, async (req, res) => {
  const sheet = await findSheet(req.access, req.params.id)
  assertSheetAllows(req.access, sheet, 'update')
  const row = await findRow(sheet.id, req.params.rowId)
  const values = parseValues(sheet, req.body?.values)
  const saved = await prisma.sheetRow.update({ where: { id: row.id }, data: { values }, include: rowInclude })
  res.json({ row: rowDto(saved) })
})

sheetsRouter.delete('/:id/rows/:rowId', sheetsGate, async (req, res) => {
  const sheet = await findSheet(req.access, req.params.id)
  assertSheetAllows(req.access, sheet, 'delete')
  const row = await findRow(sheet.id, req.params.rowId)
  await prisma.sheetRow.delete({ where: { id: row.id } })
  res.json({ id: row.id, deleted: true })
})

// ------------------------------------------------------------------ Import Google Sheets

const MAX_IMPORT_ROWS = 5000
const MAX_IMPORT_TABS = 30

/** Compare les en-têtes sans tenir compte de la casse, des accents ni des espaces superflus. */
const normalizeLabel = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()

/**
 * Repère la ligne d'en-tête de l'onglet : celle qui reconnaît le plus de colonnes de la feuille.
 * Elle est cherchée dans les 15 premières lignes (titres et légendes au-dessus du tableau).
 */
function findImportHeader(rows, columns) {
  const byLabel = new Map(columns.map((column) => [normalizeLabel(column.label), column]))
  let best = { index: -1, score: 0 }
  for (let index = 0; index < Math.min(rows.length, 15); index += 1) {
    const labels = new Set(rows[index].map(normalizeLabel))
    const score = columns.filter((column) => labels.has(normalizeLabel(column.label))).length
    if (score > best.score) best = { index, score }
  }
  if (best.index < 0) return null

  const positions = new Map()
  rows[best.index].forEach((cell, index) => {
    const column = byLabel.get(normalizeLabel(cell))
    if (column && !positions.has(column.id)) positions.set(column.id, index)
  })
  return {
    index: best.index,
    positions,
    matched: columns.filter((column) => positions.has(column.id)).map((column) => column.label),
    missing: columns.filter((column) => !positions.has(column.id)).map((column) => column.label),
  }
}

const isoDate = (year, month, day) => {
  const date = new Date(Date.UTC(year, month - 1, day))
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

/** Convertit une cellule Google Sheets vers le format attendu par la colonne ; renvoie null si elle est invalide. */
function importCellValue(column, raw) {
  const text = String(raw ?? '').trim()
  if (!text) return ''
  if (text.length > 2000) return null

  if (column.type === 'NUMBER') {
    const number = Number(text.replace(/\s/g, '').replace(',', '.'))
    return Number.isFinite(number) ? String(number) : null
  }
  if (column.type === 'DATE') {
    const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
    if (iso) return isoDate(Number(iso[1]), Number(iso[2]), Number(iso[3]))
    const local = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/.exec(text)
    if (!local) return null
    const year = local[3].length === 2 ? 2000 + Number(local[3]) : Number(local[3])
    return isoDate(year, Number(local[2]), Number(local[1]))
  }
  if (column.type === 'TIME') {
    const match = /^(\d{1,2})[:h](\d{2})(?::\d{2})?$/.exec(text)
    if (!match) return null
    const hours = Number(match[1])
    const minutes = Number(match[2])
    return hours < 24 && minutes < 60 ? `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}` : null
  }
  if (column.type === 'SELECT') {
    const option = column.options.find((candidate) => normalizeLabel(candidate) === normalizeLabel(text))
    return option ?? null
  }
  if (column.type === 'CHECKBOX') {
    if (/^(oui|yes|true|vrai|1|x)$/.test(normalizeLabel(text))) return 'Oui'
    if (/^(non|no|false|faux|0)$/.test(normalizeLabel(text))) return 'Non'
    return null
  }
  return text
}

/** Motif lisible du refus d'une cellule, pour le journal des rejets d'import. */
function importCellError(column, raw) {
  const text = String(raw ?? '').trim()
  if (!text) return null
  if (text.length > 2000) return `La valeur de « ${column.label} » dépasse 2000 caractères.`
  if (column.type === 'NUMBER') {
    const number = Number(text.replace(/\s/g, '').replace(',', '.'))
    return Number.isFinite(number) ? null : `« ${column.label} » doit être un nombre.`
  }
  if (column.type === 'DATE') {
    const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
    if (iso) return isoDate(Number(iso[1]), Number(iso[2]), Number(iso[3])) ? null : `« ${column.label} » contient une date impossible.`
    const local = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})$/.exec(text)
    if (!local) return `« ${column.label} » doit être une date.`
    const year = local[3].length === 2 ? 2000 + Number(local[3]) : Number(local[3])
    return isoDate(year, Number(local[2]), Number(local[1])) ? null : `« ${column.label} » contient une date impossible.`
  }
  if (column.type === 'TIME') {
    const match = /^(\d{1,2})[:h](\d{2})(?::\d{2})?$/.exec(text)
    if (!match) return `« ${column.label} » doit être une heure.`
    return Number(match[1]) < 24 && Number(match[2]) < 60 ? null : `« ${column.label} » contient une heure impossible.`
  }
  if (column.type === 'SELECT') {
    return column.options.some((candidate) => normalizeLabel(candidate) === normalizeLabel(text)) ? null : `« ${text} » ne fait pas partie des choix de « ${column.label} ».`
  }
  if (column.type === 'CHECKBOX') {
    return /^(oui|yes|true|vrai|1|x|non|no|false|faux|0)$/.test(normalizeLabel(text)) ? null : `« ${column.label} » doit valoir oui ou non.`
  }
  return null
}

/** Données d'origine d'une ligne refusée, indexées par libellé de colonne. */
function rejectedRow(rawData) {
  return Object.fromEntries(Object.entries(rawData).filter(([, value]) => String(value ?? '').trim()).map(([label, value]) => [label, String(value).slice(0, 500)]))
}

/** Enregistre les rejets sans remettre en cause un import déjà réalisé. */
async function recordRejections(entries) {
  try {
    await saveImportRejections(entries)
  } catch {
    // Le journal des rejets est un complément : une panne de celui-ci ne doit pas annuler les lignes importées.
  }
}

/** Clé de comparaison d'une ligne : les valeurs des colonnes, dans l'ordre de la feuille. */
const importRowKey = (values, columns) =>
  columns
    .map((column) => String(values[column.id] ?? '').trim().toLowerCase())
    .join('\u0001')

/**
 * Importe les onglets sélectionnés d'un Google Sheets dans la feuille existante.
 * Chaque onglet est lu séparément ; les lignes en double (entre onglets ou avec l'existant) sont ignorées.
 * La réponse détaille, pour chaque onglet, lignes importées, ignorées et rejetées.
 */
sheetsRouter.post('/:id/import/google-sheets', sheetsGate, async (req, res) => {
  const sheet = await findSheet(req.access, req.params.id)
  assertSheetAllows(req.access, sheet, 'create')

  const spreadsheetId = parseSpreadsheetId(req.body?.url)
  const selection = Array.isArray(req.body?.tabs) ? req.body.tabs : []
  if (selection.length === 0) throw new HttpError(400, 'Sélectionnez au moins une feuille à importer.')
  if (selection.length > MAX_IMPORT_TABS) throw new HttpError(400, `Sélectionnez ${MAX_IMPORT_TABS} feuilles au maximum.`)

  // La sélection est confrontée à la liste réelle des onglets : seuls ceux du document sont lus.
  const available = await listSpreadsheetTabs(spreadsheetId)
  const byTitle = new Map(available.map((tab) => [tab.title, tab]))
  const requested = selection
    .map((tab) => (typeof tab?.title === 'string' ? tab.title : ''))
    .filter((title, index, titles) => title && titles.indexOf(title) === index)

  const columns = sheet.columns.filter((column) => column.type !== 'ACTION')
  const existing = await prisma.sheetRow.findMany({ where: { sheetId: sheet.id }, select: { values: true, sourceSheetName: true } })
  const seen = new Set(existing.map((row) => importRowKey(row.values ?? {}, columns)))
  const alreadyImportedNames = new Set(existing.map((row) => normalizeLabel(row.sourceSheetName)).filter(Boolean))

  const results = []
  for (const title of requested) {
    const tab = byTitle.get(title)
    if (!tab) {
      results.push({ title, status: 'error', imported: 0, ignored: 0, rejected: 0, total: 0, message: "Cet onglet n'existe plus dans le document." })
      continue
    }

    if (alreadyImportedNames.has(normalizeLabel(title))) {
      results.push({ title, gid: tab.gid, status: 'error', imported: 0, ignored: 0, rejected: 0, total: 0, message: 'Cet onglet a déjà été importé.' })
      continue
    }

    let rows
    try {
      rows = await readSpreadsheetTab(spreadsheetId, tab)
    } catch (error) {
      results.push({ title, gid: tab.gid, status: 'error', imported: 0, ignored: 0, rejected: 0, total: 0, message: error instanceof Error ? error.message : 'Lecture impossible.' })
      continue
    }

    const header = findImportHeader(rows, columns)
    if (!header) {
      results.push({
        title,
        gid: tab.gid,
        status: 'error',
        imported: 0,
        ignored: 0,
        rejected: 0,
        total: 0,
        message: 'Aucune colonne ne correspond à celles de la feuille de saisie.',
      })
      continue
    }

    const dataRows = rows.slice(header.index + 1)
    const limited = dataRows.slice(0, MAX_IMPORT_ROWS)
    let imported = 0
    let ignored = dataRows.length - limited.length
    let rejected = 0
    const toCreate = []
    const rejects = []

    for (let index = 0; index < limited.length; index += 1) {
      const row = limited[index]
      if (row.every((cell) => !String(cell ?? '').trim())) {
        ignored += 1
        continue
      }

      const values = {}
      const rawData = {}
      let reason = ''
      for (const column of columns) {
        const position = header.positions.get(column.id)
        const raw = position === undefined ? '' : row[position]
        if (String(raw ?? '').trim()) rawData[column.label] = String(raw).trim()
        const parsed = importCellValue(column, raw)
        if (parsed === null) {
          reason = importCellError(column, raw) ?? `La valeur de « ${column.label} » est invalide.`
          break
        }
        if (parsed) values[column.id] = parsed
      }
      if (!reason) {
        const missing = columns.find((column) => column.required && !values[column.id])
        if (missing) reason = `La colonne obligatoire « ${missing.label} » est vide.`
      }
      if (reason) {
        rejected += 1
        rejects.push({
          siteId: sheet.post.siteId,
          postId: sheet.post.id,
          sheetId: sheet.id,
          sheetName: sheet.name,
          sourceSheetName: title,
          sourceRowIndex: header.index + index + 2,
          rawData: rejectedRow(rawData),
          reason,
          importedById: req.access.id,
        })
        continue
      }

      const key = importRowKey(values, columns)
      if (!key.replace(/\u0001/g, '').trim() || seen.has(key)) {
        ignored += 1
        continue
      }
      seen.add(key)
      toCreate.push({ values, sourceRowIndex: header.index + index + 2 })
      imported += 1
    }

    if (toCreate.length > 0) {
      await prisma.sheetRow.createMany({
        data: toCreate.map(({ values, sourceRowIndex }) => ({
          sheetId: sheet.id,
          values,
          createdBy: req.access.id,
          sourceSheetName: title.slice(0, 160),
          sourceSheetGid: tab.gid === undefined || tab.gid === null ? null : String(tab.gid).slice(0, 40),
          sourceRowIndex,
        })),
      })
    }
    if (rejects.length > 0) await recordRejections(rejects)
    if (imported > 0 || rejected > 0) requestAlertScanAfterImport()

    const status = dataRows.length === 0 || (imported === 0 && rejected === 0) ? 'empty' : rejected > 0 ? 'partial' : 'success'
    results.push({
      title,
      sheetId: sheet.id,
      gid: tab.gid,
      status,
      imported,
      ignored,
      rejected,
      total: dataRows.length,
      matchedColumns: header.matched,
      missingColumns: header.missing,
    })
  }

  res.json({ spreadsheetId, sheetId: sheet.id, results })
})

// -------------------------------------------------------------------- Fichiers joints (colonne Action)

const fileSummary = { id: true, name: true, extension: true, size: true, createdAt: true }

/** Colonne « Attacher des fichiers » de la feuille, désignée par `?columnId=`. */
function attachmentColumn(sheet, columnId) {
  const column = typeof columnId === 'string' && UUID.test(columnId) ? sheet.columns.find((candidate) => candidate.id === columnId) : null
  if (!column || column.type !== 'ACTION' || column.action !== 'ATTACH_FILES') throw new HttpError(400, "Cette colonne n'accepte pas de fichiers.")
  return column
}

sheetsRouter.get('/:id/rows/:rowId/files', sheetsGate, async (req, res) => {
  const sheet = await findSheet(req.access, req.params.id)
  const row = await findRow(sheet.id, req.params.rowId)
  const column = attachmentColumn(sheet, req.query.columnId)
  const files = await prisma.sheetFile.findMany({ where: { rowId: row.id, columnId: column.id }, orderBy: { createdAt: 'asc' }, select: fileSummary })
  res.json({ files })
})

// Joindre ou retirer un fichier modifie la ligne : permission « modifier ».
const editRows = requirePermission(['sheets'], { action: 'update' })

sheetsRouter.post('/:id/rows/:rowId/files', editRows, express.raw({ type: () => true, limit: MAX_FILE_BYTES }), async (req, res) => {
  const sheet = await findSheet(req.access, req.params.id)
  assertSheetAllows(req.access, sheet, 'update')
  const row = await findRow(sheet.id, req.params.rowId)
  const column = attachmentColumn(sheet, req.query.columnId)
  const { name, extension } = readFileName(req.headers['x-file-name'])
  const mimeType = ALLOWED_FILE_TYPES.get(extension)
  if (!name || !mimeType) throw new HttpError(400, 'Format de fichier non autorisé.')
  // Colonne réservée aux photos : seules les images sont acceptées.
  if (!column.allowUpload && !mimeType.startsWith('image/')) throw new HttpError(400, 'Cette colonne n\'accepte que des photos.')
  const content = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0)
  if (!content.length) throw new HttpError(400, 'Le fichier est vide.')
  if ((await prisma.sheetFile.count({ where: { rowId: row.id, columnId: column.id } })) >= MAX_FILES_PER_CELL) {
    throw new HttpError(409, `Une cellule accepte ${MAX_FILES_PER_CELL} fichiers au maximum.`)
  }
  const file = await prisma.sheetFile.create({
    data: { rowId: row.id, columnId: column.id, name, extension, mimeType, size: content.length, content, addedBy: req.access.id },
    select: fileSummary,
  })
  res.status(201).json({ file })
})

async function findFile(req, action) {
  const sheet = await findSheet(req.access, req.params.id)
  if (action) assertSheetAllows(req.access, sheet, action)
  const row = await findRow(sheet.id, req.params.rowId)
  const file = UUID.test(req.params.fileId) ? await prisma.sheetFile.findFirst({ where: { id: req.params.fileId, rowId: row.id } }) : null
  if (!file) throw new HttpError(404, 'Fichier introuvable.')
  return file
}

sheetsRouter.get('/:id/rows/:rowId/files/:fileId', sheetsGate, async (req, res) => {
  const file = await findFile(req)
  res
    .set({
      'Content-Type': file.mimeType,
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(file.name).replaceAll("'", '%27')}`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    })
    .send(Buffer.from(file.content))
})

sheetsRouter.delete('/:id/rows/:rowId/files/:fileId', editRows, async (req, res) => {
  const file = await findFile(req, 'update')
  await prisma.sheetFile.delete({ where: { id: file.id } })
  res.json({ id: file.id, deleted: true })
})

/**
 * Crée automatiquement une feuille SECURITEC pour chaque onglet Google sans feuille correspondante,
 * dans le premier poste actif du site. Les en-têtes deviennent les colonnes.
 */
sheetsRouter.post('/google-sheets/import-create', sheetsGate, async (req, res) => {
  const postId = typeof req.body?.postId === 'string' ? req.body.postId : ''
  if (!UUID.test(postId)) throw new HttpError(400, 'Choisissez le poste de garde.')

  const post = await prisma.post.findFirst({ where: { id: postId, active: true } })
  if (!post) throw new HttpError(404, 'Poste introuvable ou désactivé.')
  assertSiteScope(req.access, post.siteId)

  const spreadsheetId = parseSpreadsheetId(req.body?.url)
  const selection = Array.isArray(req.body?.tabs) ? req.body.tabs : []
  if (selection.length === 0) throw new HttpError(400, 'Sélectionnez au moins une feuille à importer.')
  if (selection.length > MAX_IMPORT_TABS) throw new HttpError(400, `Sélectionnez ${MAX_IMPORT_TABS} feuilles au maximum.`)

  const available = await listSpreadsheetTabs(spreadsheetId)
  const byTitle = new Map(available.map((tab) => [tab.title, tab]))
  const requested = selection
    .map((tab) => (typeof tab?.title === 'string' ? tab.title : ''))
    .filter((title, index, titles) => title && titles.indexOf(title) === index)

  const [existingSheets, previouslyImportedRows] = await Promise.all([
    prisma.postSheet.findMany({ where: { postId: post.id }, select: { name: true } }),
    prisma.sheetRow.findMany({ where: { sheet: { postId: post.id }, sourceSheetName: { not: null } }, select: { sourceSheetName: true }, distinct: ['sourceSheetName'] }),
  ])
  const existingNames = new Set([...existingSheets.map((sheet) => sheet.name), ...previouslyImportedRows.map((row) => row.sourceSheetName)].map(normalizeLabel).filter(Boolean))
  const results = []
  for (const title of requested) {
    const tab = byTitle.get(title)
    if (!tab) {
      results.push({ title, gid: undefined, status: 'error', imported: 0, ignored: 0, rejected: 0, total: 0, message: "Cet onglet n'existe plus dans le document." })
      continue
    }

    if (existingNames.has(normalizeLabel(title))) {
      results.push({ title, gid: tab.gid, status: 'error', imported: 0, ignored: 0, rejected: 0, total: 0, message: 'Cette feuille existe déjà dans ce poste et ne sera pas importée à nouveau.' })
      continue
    }

    const existingSheet = await prisma.postSheet.findFirst({
      where: { postId: post.id, name: { equals: title, mode: 'insensitive' }, active: true },
      select: { id: true },
    })
    if (existingSheet) {
      results.push({ title, gid: tab.gid, status: 'error', imported: 0, ignored: 0, rejected: 0, total: 0, message: 'Une feuille portant ce nom existe déjà.' })
      continue
    }

    let rows
    try {
      rows = await readSpreadsheetTab(spreadsheetId, tab)
    } catch (error) {
      results.push({ title, gid: tab.gid, status: 'error', imported: 0, ignored: 0, rejected: 0, total: 0, message: error instanceof Error ? error.message : 'Lecture impossible.' })
      continue
    }

    let headerIndex = -1
    let headerRow = []
    let bestCount = 0
    for (let index = 0; index < Math.min(rows.length, 15); index += 1) {
      const count = rows[index].filter((cell) => String(cell ?? '').trim()).length
      if (count > bestCount) {
        bestCount = count
        headerIndex = index
        headerRow = rows[index]
      }
    }

    const labels = []
    const usedLabels = new Set()
    // Ignore les colonnes vides en fin de ligne d'en-tête (padding de l'export Google Sheets).
    const headerWidth = headerRow.reduce((last, cell, index) => (String(cell ?? '').trim() ? index + 1 : last), 0)
    for (let index = 0; index < Math.min(headerWidth, MAX_COLUMNS); index += 1) {
      let label = cleanText(headerRow[index], 120) || `Colonne ${index + 1}`
      const base = label
      let suffix = 2
      while (usedLabels.has(normalizeLabel(label))) label = `${base} ${suffix++}`
      usedLabels.add(normalizeLabel(label))
      labels.push({ label, position: labels.length })
    }

    if (headerIndex < 0 || labels.length === 0) {
      results.push({ title, gid: tab.gid, status: 'error', imported: 0, ignored: 0, rejected: 0, total: 0, message: 'Aucune ligne d’en-tête trouvée dans cet onglet.' })
      continue
    }

    const dataRows = rows.slice(headerIndex + 1)
    const limited = dataRows.slice(0, MAX_IMPORT_ROWS)

    const inferred = labels.map((column, position) => {
      const values = limited.map((row) => String(row[position] ?? '').trim()).filter(Boolean)
      let type = 'TEXT'
      if (values.length > 0) {
        if (values.every((value) => /^(oui|yes|true|vrai|1|x|non|no|false|faux|0)$/.test(normalizeLabel(value)))) type = 'CHECKBOX'
        else if (values.every((value) => /^\d{4}-\d{2}-\d{2}$/.test(value) || /^\d{1,2}[/.\-]\d{1,2}[/.\-]\d{2,4}$/.test(value))) type = 'DATE'
        else if (values.every((value) => /^\d{1,2}[:h]\d{2}(?::\d{2})?$/.test(value))) type = 'TIME'
        else if (values.every((value) => Number.isFinite(Number(value.replace(/\s/g, '').replace(',', '.'))))) type = 'NUMBER'
      }
      return { label: column.label, type, required: false, options: type === 'CHECKBOX' ? ['Oui', 'Non'] : [], position: column.position, action: null, allowUpload: true, allowPhoto: false }
    })

    const last = await prisma.postSheet.aggregate({ where: { postId: post.id }, _max: { position: true } })
    const { sheet, createdColumns } = await prisma.$transaction(async (tx) => {
      const sheet = await tx.postSheet.create({
        data: { postId: post.id, name: title.slice(0, 160), position: (last._max.position ?? -1) + 1 },
      })
      const createdColumns = await tx.sheetColumn.createManyAndReturn({
        data: inferred.map((column) => ({ sheetId: sheet.id, ...column })),
      })
      return { sheet, createdColumns: createdColumns.sort((left, right) => left.position - right.position) }
    }, { maxWait: 10000, timeout: 30000 })

    let imported = 0
    let ignored = dataRows.length - limited.length
    let rejected = 0
    const seen = new Set()
    const toCreate = []
    const rejects = []

    for (let rowIndex = 0; rowIndex < limited.length; rowIndex += 1) {
      const row = limited[rowIndex]
      if (row.every((cell) => !String(cell ?? '').trim())) {
        ignored += 1
        continue
      }

      const values = {}
      const rawData = {}
      let reason = ''
      for (let index = 0; index < createdColumns.length; index += 1) {
        const column = createdColumns[index]
        const raw = row[index]
        if (String(raw ?? '').trim()) rawData[column.label] = String(raw).trim()
        const parsed = importCellValue(column, raw)
        if (parsed === null) {
          reason = importCellError(column, raw) ?? `La valeur de « ${column.label} » est invalide.`
          break
        }
        if (parsed) values[column.id] = parsed
      }
      if (reason) {
        rejected += 1
        rejects.push({
          siteId: post.siteId,
          postId: post.id,
          sheetId: sheet.id,
          sheetName: sheet.name,
          sourceSheetName: title,
          sourceRowIndex: headerIndex + rowIndex + 2,
          rawData: rejectedRow(rawData),
          reason,
          importedById: req.access.id,
        })
        continue
      }

      const key = importRowKey(values, createdColumns)
      if (!key.replace(/\u0001/g, '').trim() || seen.has(key)) {
        ignored += 1
        continue
      }
      seen.add(key)
      toCreate.push({ values, sourceRowIndex: headerIndex + rowIndex + 2 })
      imported += 1
    }

    if (toCreate.length > 0) {
      await prisma.sheetRow.createMany({
        data: toCreate.map(({ values, sourceRowIndex }) => ({
          sheetId: sheet.id,
          values,
          createdBy: req.access.id,
          sourceSheetName: title.slice(0, 160),
          sourceSheetGid: tab.gid === undefined || tab.gid === null ? null : String(tab.gid).slice(0, 40),
          sourceRowIndex,
        })),
      })
    }
    if (rejects.length > 0) await recordRejections(rejects)
    if (imported > 0 || rejected > 0) requestAlertScanAfterImport()

    const status = dataRows.length === 0 || (imported === 0 && rejected === 0) ? 'empty' : rejected > 0 ? 'partial' : 'success'
    results.push({
      title,
      gid: tab.gid,
      status,
      imported,
      ignored,
      rejected,
      total: dataRows.length,
      matchedColumns: inferred.map((column) => column.label),
      missingColumns: [],
    })
  }

  res.status(201).json({ results, postId: post.id, postName: post.name })
})
