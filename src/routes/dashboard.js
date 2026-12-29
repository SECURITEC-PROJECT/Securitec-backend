import { Router } from 'express'
import { prisma } from '../config/prisma.js'
import {
  ANOMALY_STATUSES,
  EVENT_TYPES,
  SEVERITIES,
  anomalyFromRow,
  isAnomalySheet,
  normalize,
  toEvent,
} from '../dashboard/analyzer.js'
import { requirePermission } from '../middleware/auth.js'
import { HttpError } from '../middleware/errors.js'

/**
 * Tableau de bord de supervision d'un site (/api/dashboard).
 * Toutes les données sont déduites des feuilles de saisie, du planning et du suivi des anomalies du site demandé :
 * aucune valeur de démonstration n'est ajoutée. Un site sans données renvoie donc des compteurs à zéro.
 */
export const dashboardRouter = Router()
dashboardRouter.use(requirePermission(['sheets', 'administration']))

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const STATUS_ORDER = { NOUVELLE: 0, PRISE_EN_CHARGE: 1, RESOLUE: 2 }
const SEVERITY_ORDER = { CRITIQUE: 0, MAJEUR: 1, MINEUR: 2, INFO: 3 }
const MAX_REPORT_DAYS = 366
const MAX_REPORT_EVENTS = 3000
const MAX_REJECTIONS = 200
/** Lignes récentes lues pour la synthèse : largement plus que les 50 événements affichés. */
const OVERVIEW_RECENT_ROWS = 200

const dateOrNull = (value) => {
  if (typeof value !== 'string' || !value.trim()) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

const dayStart = (value = new Date()) => new Date(value.getFullYear(), value.getMonth(), value.getDate())
const addDays = (date, days) => new Date(date.getFullYear(), date.getMonth(), date.getDate() + days)
const startOfWeek = (value) => {
  const date = dayStart(value)
  const offset = (date.getDay() + 6) % 7 // lundi = premier jour
  return addDays(date, -offset)
}
const startOfMonth = (value) => new Date(value.getFullYear(), value.getMonth(), 1)
const startOfNextMonth = (value) => new Date(value.getFullYear(), value.getMonth() + 1, 1)

/** Jour local à partir de « AAAA-MM-JJ », sinon la date fournie. */
function parseLocalDay(value) {
  const match = typeof value === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(value) : null
  if (!match) return dateOrNull(value)
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]))
  return Number.isNaN(date.getTime()) ? null : date
}

const SITE_SELECT = { id: true, name: true, type: true, address: true }

/** Site demandé, contrôlé avec le périmètre du compte : un administrateur choisit, les autres restent sur leur site. */
function resolveSiteId(access, rawId) {
  const id = typeof rawId === 'string' && UUID.test(rawId) ? rawId : access.siteId
  if (!id || !UUID.test(id)) throw new HttpError(400, 'Indiquez le site du tableau de bord.')
  if (access.profile !== 1 && id !== access.siteId) throw new HttpError(403, 'Vous ne pouvez consulter que le tableau de bord de votre site.')
  return id
}

async function findDashboardSite(access, rawId) {
  const site = await prisma.site.findFirst({ where: { id: resolveSiteId(access, rawId), active: true }, select: SITE_SELECT })
  if (!site) throw new HttpError(404, 'Site introuvable ou inactif.')
  return site
}

const ROW_SELECT = {
  id: true,
  sheetId: true,
  values: true,
  sourceSheetName: true,
  sourceRowIndex: true,
  createdBy: true,
  createdAt: true,
  updatedAt: true,
  author: { select: { id: true, name: true } },
}

/**
 * Lignes du site bornées à une fenêtre, pour ne pas relire tout l'historique à chaque appel :
 * - `since` : toutes les lignes créées depuis cette date (le jour en cours pour le tableau de bord) ;
 * - `recent` : les N lignes les plus récentes, quel que soit leur âge (fil d'activité).
 * Sans fenêtre, l'historique complet est chargé (rapports). Les deux lectures bornées exploitent
 * l'index (sheetId, createdAt) de la table sheet_row.
 */
async function loadSiteRows(siteId, { since = null, recent = 0 } = {}) {
  const where = { sheet: { post: { siteId } } }
  if (!since && recent <= 0) return prisma.sheetRow.findMany({ where, select: ROW_SELECT })

  const requests = []
  if (since) {
    requests.push(
      prisma.sheetRow.findMany({
        where: { ...where, createdAt: { gte: since } },
        orderBy: { createdAt: 'desc' },
        select: ROW_SELECT,
      }),
    )
  }
  if (recent > 0) {
    requests.push(prisma.sheetRow.findMany({ where, orderBy: { createdAt: 'desc' }, take: recent, select: ROW_SELECT }))
  }
  const byId = new Map()
  for (const rows of await Promise.all(requests)) {
    for (const row of rows) if (!byId.has(row.id)) byId.set(row.id, row)
  }
  return [...byId.values()]
}

/**
 * Crée les anomalies manquantes à partir des cahiers d'anomalies, sans jamais écraser
 * le travail du superviseur (statut, responsable, gravité corrigée, commentaires).
 * `existing` : anomalies déjà chargées pour le site, pour éviter une lecture de plus.
 * Renvoie true dès qu'une écriture a eu lieu (la liste des anomalies doit alors être relue).
 */
async function syncAnomalies(rows, existing) {
  const candidates = rows.filter((row) => row.sheet && isAnomalySheet(row.sheet))
  if (candidates.length === 0) return false

  const byRow = new Map(existing.filter((entry) => entry.rowId).map((entry) => [entry.rowId, entry]))
  const toCreate = []
  const toRefresh = []

  for (const row of candidates) {
    const data = anomalyFromRow(row)
    const found = byRow.get(row.id)
    if (!found) {
      toCreate.push({ ...data, rowId: row.id })
      continue
    }
    // Les lignes historiques sont relues pour les rapports, mais ne provoquent une écriture
    // que si leur source a réellement changé depuis la dernière synchronisation.
    if (row.updatedAt <= found.updatedAt) continue
    // Le contenu source reste synchronisé ; une gravité corrigée à la main et le suivi sont conservés.
    toRefresh.push({
      id: found.id,
      data: {
        description: data.description,
        nature: data.nature,
        location: data.location,
        measure: data.measure,
        occurredAt: data.occurredAt,
        ...(found.status === 'NOUVELLE' && !found.responsibleId ? { severity: data.severity } : {}),
      },
    })
  }

  if (toCreate.length > 0) await prisma.anomaly.createMany({ data: toCreate, skipDuplicates: true })
  for (let index = 0; index < toRefresh.length; index += 50) {
    const batch = toRefresh.slice(index, index + 50)
    await prisma.$transaction(batch.map((entry) => prisma.anomaly.update({ where: { id: entry.id }, data: entry.data })))
  }
  return toCreate.length > 0 || toRefresh.length > 0
}

const commentDto = (comment) => ({
  id: comment.id,
  message: comment.message,
  author: comment.author?.name ?? 'Compte supprimé',
  createdAt: comment.createdAt.toISOString(),
})

const anomalyDto = (anomaly) => ({
  id: anomaly.id,
  description: anomaly.description,
  nature: anomaly.nature,
  location: anomaly.location,
  measure: anomaly.measure,
  severity: anomaly.severity,
  severityLabel: SEVERITIES[anomaly.severity],
  status: anomaly.status,
  statusLabel: ANOMALY_STATUSES[anomaly.status],
  postId: anomaly.postId,
  postName: anomaly.post?.name ?? null,
  sheetId: anomaly.sheetId,
  sheetName: anomaly.sheet?.name ?? null,
  rowId: anomaly.rowId,
  responsibleId: anomaly.responsibleId,
  responsibleName: anomaly.responsible?.name ?? anomaly.responsibleName ?? null,
  acknowledgedAt: anomaly.acknowledgedAt?.toISOString() ?? null,
  acknowledgedBy: anomaly.acknowledgedBy?.name ?? null,
  closedAt: anomaly.closedAt?.toISOString() ?? null,
  closedBy: anomaly.closedBy?.name ?? null,
  occurredAt: anomaly.occurredAt.toISOString(),
  createdAt: anomaly.createdAt.toISOString(),
  updatedAt: anomaly.updatedAt.toISOString(),
  comments: (anomaly.comments ?? []).map(commentDto),
  commentCount: anomaly._count?.comments ?? anomaly.comments?.length ?? 0,
})

const anomalyInclude = {
  post: { select: { id: true, name: true } },
  sheet: { select: { id: true, name: true } },
  responsible: { select: { id: true, name: true } },
  acknowledgedBy: { select: { name: true } },
  closedBy: { select: { name: true } },
  comments: { orderBy: { createdAt: 'asc' }, include: { author: { select: { name: true } } } },
  _count: { select: { comments: true } },
}

const dashboardAnomalyInclude = {
  post: { select: { id: true, name: true } },
  sheet: { select: { id: true, name: true } },
  responsible: { select: { id: true, name: true } },
  acknowledgedBy: { select: { name: true } },
  closedBy: { select: { name: true } },
  _count: { select: { comments: true } },
}

function sortAnomalies(list) {
  return [...list].sort(
    (a, b) =>
      STATUS_ORDER[a.status] - STATUS_ORDER[b.status] ||
      SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
      b.occurredAt - a.occurredAt,
  )
}

function averageHandlingMinutes(anomalies) {
  const delays = anomalies
    .filter((anomaly) => anomaly.closedAt)
    .map((anomaly) => Math.max(0, Math.round((anomaly.closedAt - anomaly.occurredAt) / 60000)))
  return delays.length === 0 ? null : Math.round(delays.reduce((total, delay) => total + delay, 0) / delays.length)
}

/** Postes et statuts de couverture : rouge = anomalie critique, orange = anomalie ouverte ou poste non couvert, vert sinon. */
function postOverview({ posts, events, shifts, anomalies, dayFrom, dayTo, now }) {
  const eventsByPost = new Map()
  for (const event of events) {
    const list = eventsByPost.get(event.postId) ?? []
    list.push(event)
    eventsByPost.set(event.postId, list)
  }
  const anomaliesByPost = new Map()
  for (const anomaly of anomalies) {
    const list = anomaliesByPost.get(anomaly.postId) ?? []
    list.push(anomaly)
    anomaliesByPost.set(anomaly.postId, list)
  }
  const activePostIds = new Set(
    shifts
      .filter((shift) => shift.postId && shift.startsAt <= now && shift.endsAt >= now)
      .map((shift) => shift.postId),
  )
  const todayPostIds = new Set(
    shifts.filter((shift) => shift.postId && shift.startsAt < dayTo && shift.endsAt > dayFrom).map((shift) => shift.postId),
  )

  return posts.map((post) => {
    const postEvents = eventsByPost.get(post.id) ?? []
    const postAnomalies = anomaliesByPost.get(post.id) ?? []
    const open = postAnomalies.filter((anomaly) => anomaly.status !== 'RESOLUE')
    const critical = open.filter((anomaly) => anomaly.severity === 'CRITIQUE')
    const roundsToday = postEvents.filter((event) => event.type === 'RONDE' && new Date(event.occurredAt) >= dayFrom && new Date(event.occurredAt) < dayTo).length
    const covered = activePostIds.has(post.id)
    const status = critical.length > 0 ? 'red' : open.length > 0 || !covered ? 'orange' : 'green'
    return {
      id: post.id,
      name: post.name,
      status,
      statusLabel: status === 'red' ? 'Critique' : status === 'orange' ? open.length > 0 ? 'À traiter' : 'Non couvert' : 'Sous contrôle',
      covered,
      roundsToday,
      plannedToday: todayPostIds.has(post.id) ? 1 : 0,
      openAnomalies: open.length,
      criticalAnomalies: critical.length,
      totalAnomalies: postAnomalies.length,
      agents: post.assignees
        .filter((assignment) => assignment.user.active)
        .map((assignment) => assignment.user.name)
        .sort((a, b) => a.localeCompare(b, 'fr')),
      lastEventAt: postEvents[0]?.occurredAt ?? null,
      lastEventLabel: postEvents[0]?.typeLabel ?? null,
      sheetCount: post.sheetCount ?? 0,
    }
  })
}

/**
 * Données communes au tableau de bord et aux rapports : site, postes, lignes, événements, anomalies, rejets.
 * `window` borne les lignes lues ; sans fenêtre, tout l'historique est chargé (rapports).
 */
async function buildSiteContext(access, rawSiteId, window = {}) {
  const siteId = resolveSiteId(access, rawSiteId)
  const anomalyWhere = { siteId }
  // Chaque aller-retour vers la base distante coûte plusieurs centaines de millisecondes : le site,
  // les référentiels, les lignes et les anomalies sont donc lus en une seule étape parallèle.
  const [site, posts, users, sheets, rejectionTotal, shifts, rawRows, initialAnomalies] = await Promise.all([
    prisma.site.findFirst({ where: { id: siteId, active: true }, select: SITE_SELECT }),
    prisma.post.findMany({
      where: { siteId },
      orderBy: { name: 'asc' },
      select: {
        id: true,
        name: true,
        active: true,
        assignees: { select: { user: { select: { id: true, name: true, active: true } } } },
        _count: { select: { sheets: true } },
      },
    }),
    prisma.user.findMany({ where: { siteId, active: true }, orderBy: { name: 'asc' }, select: { id: true, name: true } }),
    prisma.postSheet.findMany({
      where: { post: { siteId } },
      select: {
        id: true,
        name: true,
        post: { select: { id: true, name: true, siteId: true } },
        columns: { orderBy: { position: 'asc' }, select: { id: true, label: true, type: true, position: true } },
      },
    }),
    prisma.importRejection.count({ where: { siteId } }),
    prisma.shift.findMany({
      where: { siteId },
      select: { id: true, userId: true, postId: true, startsAt: true, endsAt: true },
    }),
    loadSiteRows(siteId, window),
    prisma.anomaly.findMany({ where: anomalyWhere, include: dashboardAnomalyInclude }),
  ])
    if (!site) throw new HttpError(404, 'Site introuvable ou inactif.')

  const sheetsById = new Map(sheets.map((sheet) => [sheet.id, sheet]))
  const rows = rawRows.map((row) => ({ ...row, sheet: sheetsById.get(row.sheetId) })).filter((row) => row.sheet)
  // Seules les lignes de la fenêtre sont synchronisées ; l'historique complet reste couvert par les
  // rapports, qui chargent tout l'historique du site. La synchronisation écrit rarement : la liste
  // des anomalies n'est relue que dans ce cas.
  const anomalies = (await syncAnomalies(rows, initialAnomalies))
    ? await prisma.anomaly.findMany({ where: anomalyWhere, include: dashboardAnomalyInclude })
    : initialAnomalies
  const events = rows.map(toEvent).sort((a, b) => new Date(b.occurredAt) - new Date(a.occurredAt))

  return {
    site,
    users,
    posts: posts.map((post) => ({ ...post, sheets: undefined, sheetCount: post._count.sheets })),
    rows,
    events,
    shifts,
    anomalies: sortAnomalies(anomalies),
    rejectionTotal,
  }
}

// --------------------------------------------------------------------------------------- Tableau de bord

dashboardRouter.get('/overview', async (req, res) => {
  const siteId = typeof req.query.siteId === 'string' ? req.query.siteId : ''
  const now = new Date()
  const dayFrom = dayStart(now)
  const dayTo = addDays(dayFrom, 1)
  // Seules les lignes du jour et les plus récentes sont nécessaires : le tableau de bord ne relit plus
  // tout l'historique du site à chaque rafraîchissement (toutes les 20 secondes côté navigateur).
  const context = await buildSiteContext(req.access, siteId, { since: dayFrom, recent: OVERVIEW_RECENT_ROWS })
  const eventsToday = context.events.filter((event) => new Date(event.occurredAt) >= dayFrom && new Date(event.occurredAt) < dayTo)
  const anomalies = context.anomalies
  const open = anomalies.filter((anomaly) => anomaly.status !== 'RESOLUE')
  const critical = open.filter((anomaly) => anomaly.severity === 'CRITIQUE')
  const coveredPostIds = new Set(
    context.shifts
      .filter((shift) => shift.postId && shift.startsAt <= now && shift.endsAt >= now)
      .map((shift) => shift.postId),
  )
  const plannedPostIds = new Set(
    context.shifts.filter((shift) => shift.postId && shift.startsAt < dayTo && shift.endsAt > dayFrom).map((shift) => shift.postId),
  )
  const posts = postOverview({
    posts: context.posts.filter((post) => post.active),
    events: context.events,
    shifts: context.shifts,
    anomalies,
    dayFrom,
    dayTo,
    now,
  })
  const agents = context.users.map((user) => user.name)

  res.json({
    site: context.site,
    generatedAt: now.toISOString(),
    refreshSeconds: 20,
    kpis: {
      posts: context.posts.filter((post) => post.active).length,
      coveredPosts: coveredPostIds.size,
      roundsDoneToday: eventsToday.filter((event) => event.type === 'RONDE').length,
      roundsPlannedToday: plannedPostIds.size,
      eventsToday: eventsToday.length,
      openAnomalies: open.length,
      criticalAnomalies: critical.length,
      averageHandlingMinutes: averageHandlingMinutes(anomalies),
    },
    planningNote: 'Passages prévus : un passage par poste couvert aujourd’hui, faute de planning de rondes séparé.',
    posts,
    anomalies: anomalies.map(anomalyDto),
    events: context.events.slice(0, 50),
    rejectionTotal: context.rejectionTotal,
    agents,
    users: context.users,
  })
})

// ------------------------------------------------------------------------------------------- Anomalies

async function findAnomaly(access, id) {
  if (!UUID.test(id)) throw new HttpError(404, 'Anomalie introuvable.')
  const anomaly = await prisma.anomaly.findUnique({ where: { id }, include: { ...anomalyInclude, site: { select: { name: true } }, row: { include: { sheet: { include: { post: { select: { name: true } }, columns: { orderBy: { position: 'asc' } } } } } } } })
  if (!anomaly) throw new HttpError(404, 'Anomalie introuvable.')
  if (access.profile !== 1 && anomaly.siteId !== access.siteId) throw new HttpError(403, 'Cette anomalie appartient à un autre site.')
  return anomaly
}

dashboardRouter.get('/anomalies/:id', async (req, res) => {
  const anomaly = await findAnomaly(req.access, req.params.id)
  const source = anomaly.row
    ? {
        sheetName: anomaly.row.sheet.name,
        postName: anomaly.row.sheet.post.name,
        rowNumber: anomaly.row.sourceRowIndex,
        values: anomaly.row.sheet.columns
          .filter((column) => column.type !== 'ACTION')
          .map((column) => ({ label: column.label, value: String(anomaly.row.values?.[column.id] ?? '') }))
          .filter((field) => field.value),
      }
    : null
  res.json({ anomaly: { ...anomalyDto(anomaly), source } })
})

dashboardRouter.patch('/anomalies/:id', requirePermission(['sheets', 'administration'], { action: 'update' }), async (req, res) => {
  const current = await findAnomaly(req.access, req.params.id)
  const body = req.body ?? {}
  const data = {}

  if (body.status !== undefined) {
    if (!Object.hasOwn(ANOMALY_STATUSES, body.status)) throw new HttpError(400, 'Statut d’anomalie invalide.')
    data.status = body.status
    if (body.status === 'PRISE_EN_CHARGE') {
      data.acknowledgedAt = current.acknowledgedAt ?? new Date()
      data.acknowledgedById = current.acknowledgedById ?? req.access.id
    }
    if (body.status === 'RESOLUE') {
      data.closedAt = current.closedAt ?? new Date()
      data.closedById = current.closedById ?? req.access.id
    }
    if (body.status === 'NOUVELLE') {
      data.acknowledgedAt = null
      data.acknowledgedById = null
      data.closedAt = null
      data.closedById = null
    }
    if (body.status === 'PRISE_EN_CHARGE') {
      data.closedAt = null
      data.closedById = null
    }
  }

  if (body.severity !== undefined) {
    if (!Object.hasOwn(SEVERITIES, body.severity)) throw new HttpError(400, 'Gravité invalide.')
    data.severity = body.severity
  }

  if (body.responsibleId !== undefined) {
    if (body.responsibleId === null || body.responsibleId === '') {
      data.responsibleId = null
    } else {
      if (typeof body.responsibleId !== 'string' || !UUID.test(body.responsibleId)) throw new HttpError(400, 'Responsable invalide.')
      const responsible = await prisma.user.findFirst({ where: { id: body.responsibleId, active: true, siteId: current.siteId }, select: { id: true } })
      if (!responsible) throw new HttpError(400, 'Le responsable doit être un compte actif du site.')
      data.responsibleId = responsible.id
    }
  }

  if (body.responsibleName !== undefined) {
    data.responsibleName = typeof body.responsibleName === 'string' ? body.responsibleName.trim().slice(0, 255) || null : null
  }

  if (body.measure !== undefined) {
    data.measure = typeof body.measure === 'string' ? body.measure.trim().slice(0, 2000) : ''
  }

  if (Object.keys(data).length === 0) throw new HttpError(400, 'Aucune modification à enregistrer.')
  await prisma.anomaly.update({ where: { id: current.id }, data })
  res.json({ anomaly: anomalyDto(await prisma.anomaly.findUnique({ where: { id: current.id }, include: anomalyInclude })) })
})

dashboardRouter.post('/anomalies/:id/comments', requirePermission(['sheets', 'administration'], { action: 'update' }), async (req, res) => {
  const anomaly = await findAnomaly(req.access, req.params.id)
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : ''
  if (!message) throw new HttpError(400, 'Écrivez un commentaire.')
  if (message.length > 2000) throw new HttpError(400, 'Le commentaire est trop long (2000 caractères maximum).')
  const comment = await prisma.anomalyComment.create({
    data: { anomalyId: anomaly.id, authorId: req.access.id, message },
    include: { author: { select: { name: true } } },
  })
  res.status(201).json({ comment: commentDto(comment) })
})

// -------------------------------------------------------------------------------------------- Rapports

function reportRange(query) {
  const now = new Date()
  const period = ['daily', 'weekly', 'monthly'].includes(query.period) ? query.period : null
  const anchor = parseLocalDay(query.date) ?? now
  let from
  let to
  if (period === 'daily') {
    from = dayStart(anchor)
    to = addDays(from, 1)
  } else if (period === 'weekly') {
    from = startOfWeek(anchor)
    to = addDays(from, 7)
  } else if (period === 'monthly') {
    from = startOfMonth(anchor)
    to = startOfNextMonth(anchor)
  } else {
    from = parseLocalDay(query.from) ?? dayStart(now)
    to = parseLocalDay(query.to) ?? addDays(from, 1)
    // Une date de fin seule désigne toute la journée.
    if (typeof query.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(query.to)) to = addDays(to, 1)
  }
  if (to <= from) throw new HttpError(400, 'La période du rapport est invalide.')
  if (to - from > MAX_REPORT_DAYS * 24 * 3600 * 1000) throw new HttpError(400, `${MAX_REPORT_DAYS} jours maximum par rapport.`)
  return { from, to, period }
}

function matchAgent(event, agent) {
  const expected = normalize(agent)
  if (!expected) return true
  return normalize(event.agent) === expected || normalize(event.agent).includes(expected)
}

dashboardRouter.get('/reports', async (req, res) => {
  const siteId = typeof req.query.siteId === 'string' ? req.query.siteId : ''
  const { from, to, period } = reportRange(req.query)
  const context = await buildSiteContext(req.access, siteId)
  const postId = typeof req.query.postId === 'string' && UUID.test(req.query.postId) ? req.query.postId : ''
  const agent = typeof req.query.agent === 'string' ? req.query.agent : ''
  const eventType = typeof req.query.eventType === 'string' ? req.query.eventType : ''

  const inRange = (date) => date >= from && date < to
  const periodEvents = context.events
    .filter((event) => inRange(new Date(event.occurredAt)))
    .filter((event) => !postId || event.postId === postId)
    .filter((event) => !eventType || event.type === eventType)
    .filter((event) => matchAgent(event, agent))
  const periodAnomalies = context.anomalies
    .filter((anomaly) => inRange(anomaly.occurredAt))
    .filter((anomaly) => !postId || anomaly.postId === postId)

  const byType = Object.entries(EVENT_TYPES).map(([key, label]) => ({ key, label, count: periodEvents.filter((event) => event.type === key).length }))
  const byPost = context.posts
    .map((post) => ({
      id: post.id,
      name: post.name,
      events: periodEvents.filter((event) => event.postId === post.id).length,
      rounds: periodEvents.filter((event) => event.postId === post.id && event.type === 'RONDE').length,
      anomalies: periodAnomalies.filter((anomaly) => anomaly.postId === post.id).length,
    }))
    .filter((post) => post.events > 0 || post.anomalies > 0)
  const agentCounts = new Map()
  for (const event of periodEvents) {
    if (!event.agent) continue
    agentCounts.set(event.agent, (agentCounts.get(event.agent) ?? 0) + 1)
  }
  const byAgent = [...agentCounts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'fr'))
  const byDay = []
  for (let day = dayStart(from); day < to; day = addDays(day, 1)) {
    const next = addDays(day, 1)
    byDay.push({
      date: day.toISOString(),
      label: day.toLocaleDateString('fr-FR', { day: '2-digit', month: '2-digit' }),
      events: periodEvents.filter((event) => new Date(event.occurredAt) >= day && new Date(event.occurredAt) < next).length,
    })
  }
  const open = periodAnomalies.filter((anomaly) => anomaly.status !== 'RESOLUE')
  const critical = open.filter((anomaly) => anomaly.severity === 'CRITIQUE')

  res.json({
    report: {
      site: context.site,
      from: from.toISOString(),
      to: to.toISOString(),
      period: period ?? 'custom',
      postId: postId || null,
      agent: agent || null,
      eventType: eventType || null,
      generatedAt: new Date().toISOString(),
    },
    summary: {
      events: periodEvents.length,
      rounds: periodEvents.filter((event) => event.type === 'RONDE').length,
      incidents: periodEvents.filter((event) => event.type === 'INCIDENT').length,
      anomalies: periodAnomalies.length,
      openAnomalies: open.length,
      criticalAnomalies: critical.length,
      averageHandlingMinutes: averageHandlingMinutes(periodAnomalies),
    },
    byType,
    byPost,
    byAgent,
    byDay,
    anomalies: periodAnomalies.map(anomalyDto),
    events: periodEvents.slice(0, MAX_REPORT_EVENTS),
  })
})

// ------------------------------------------------------------------------------------------ Rejets d'import

const rejectionDto = (rejection) => ({
  id: rejection.id,
  siteId: rejection.siteId,
  postId: rejection.postId,
  postName: rejection.post?.name ?? null,
  sheetId: rejection.sheetId,
  sheetName: rejection.sheet?.name ?? rejection.sheetName,
  sourceSheetName: rejection.sourceSheetName,
  sourceRowIndex: rejection.sourceRowIndex,
  rawData: rejection.rawData ?? {},
  reason: rejection.reason,
  importedBy: rejection.importedBy?.name ?? null,
  importedAt: rejection.importedAt.toISOString(),
})

dashboardRouter.get('/rejections', async (req, res) => {
  const site = await findDashboardSite(req.access, typeof req.query.siteId === 'string' ? req.query.siteId : '')
  const from = parseLocalDay(req.query.from)
  const to = parseLocalDay(req.query.to)
  const where = {
    siteId: site.id,
    ...(from || to ? { importedAt: { ...(from ? { gte: from } : {}), ...(to ? { lt: addDays(to, 1) } : {}) } } : {}),
    ...(typeof req.query.postId === 'string' && UUID.test(req.query.postId) ? { postId: req.query.postId } : {}),
  }
  const [rejections, total] = await Promise.all([
    prisma.importRejection.findMany({
      where,
      orderBy: { importedAt: 'desc' },
      take: MAX_REJECTIONS,
      include: { post: { select: { name: true } }, sheet: { select: { name: true } }, importedBy: { select: { name: true } } },
    }),
    prisma.importRejection.count({ where }),
  ])
  const bySheet = new Map()
  for (const rejection of rejections) {
    const key = rejection.sheet?.name ?? rejection.sheetName
    bySheet.set(key, (bySheet.get(key) ?? 0) + 1)
  }
  res.json({
    site,
    total,
    rejections: rejections.map(rejectionDto),
    bySheet: [...bySheet.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
  })
})
