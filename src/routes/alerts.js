import { Router } from 'express'
import { createHmac, timingSafeEqual } from 'node:crypto'
import { env } from '../config/env.js'
import { prisma } from '../config/prisma.js'
import { HttpError } from '../middleware/errors.js'
import { requirePermission } from '../middleware/auth.js'
import {
  ALERT_STATUSES,
  CHANNELS,
  DELIVERY_STATUSES,
  DEFAULT_ROUND_TIMES,
  RECIPIENT_KINDS,
  RULES,
  RULE_BY_KEY,
  SEVERITIES,
  loadEffectiveSettings,
  loadGlobalSettings,
  normalizeThresholds,
} from '../alerts/config.js'
import { isScanning, lastScan, runAlertScan } from '../alerts/engine.js'
import { escalatePending, processPendingDeliveries, ruleLabel, sendDailySummaries } from '../alerts/notify.js'
import { publishNotificationRefresh } from '../notifications/sse.js'

/**
 * Gestion des alertes automatiques (/api/alerts) : liste filtrable, détail, prise en charge,
 * historique, journal des notifications et paramétrage par site.
 */
export const alertsRouter = Router()

/**
 * Webhook de statut WhatsApp (Meta), monté avant l'authentification : il confirme la livraison
 * des messages envoyés. Sans accusé sous le délai configuré, un SMS de secours est expédié.
 */
export const alertWebhookRouter = Router()

alertWebhookRouter.get('/whatsapp', (req, res) => {
  // Vérification de l'abonnement Meta (hub.challenge).
  const token = env.whatsappWebhookToken
  if (!token) throw new HttpError(503, 'Le webhook WhatsApp n’est pas configuré.')
  if (req.query['hub.mode'] === 'subscribe' && req.query['hub.verify_token'] === token) {
    return res.status(200).send(String(req.query['hub.challenge'] ?? ''))
  }
  throw new HttpError(403, 'Jeton de vérification invalide.')
})

alertWebhookRouter.post('/whatsapp', async (req, res) => {
  const signature = req.get('x-hub-signature-256') ?? ''
  const rawBody = req.rawBody
  const suppliedHex = signature.startsWith('sha256=') ? signature.slice(7) : ''
  if (!env.whatsappAppSecret || !Buffer.isBuffer(rawBody) || !/^[\da-f]{64}$/i.test(suppliedHex)) {
    throw new HttpError(403, 'Signature du webhook WhatsApp invalide ou non configurée.')
  }
  const expected = createHmac('sha256', env.whatsappAppSecret).update(rawBody).digest()
  const supplied = Buffer.from(suppliedHex, 'hex')
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw new HttpError(403, 'Signature du webhook WhatsApp invalide ou non configurée.')
  }

  const statuses = (Array.isArray(req.body?.entry) ? req.body.entry : []).flatMap((entry) =>
    (Array.isArray(entry?.changes) ? entry.changes : []).flatMap((change) => (Array.isArray(change?.value?.statuses) ? change.value.statuses : [])),
  )
  let updated = 0
  for (const status of statuses) {
    if (typeof status?.id !== 'string') continue
    const delivery = String(status.status ?? '')
    const data = {}
    if (delivery === 'delivered' || delivery === 'read') {
      data.status = 'LIVRE'
      data.deliveredAt = new Date()
    } else if (delivery === 'sent') {
      data.status = 'ENVOYE'
    } else if (delivery === 'failed') {
      data.status = 'ECHEC'
      data.error = status.errors?.[0]?.title ?? status.errors?.[0]?.message ?? 'Échec de livraison signalé par WhatsApp.'
    } else {
      continue
    }
    const { count } = await prisma.notificationLog.updateMany({ where: { providerRef: status.id, channel: 'WHATSAPP' }, data })
    updated += count
  }
  res.json({ received: statuses.length, updated })
})

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const view = requirePermission(['alerts'], { action: 'view' })
const manage = requirePermission(['alerts'], { action: 'update' })
const configure = requirePermission(['alerts'], { action: 'configure' })

const dateOrNull = (value) => {
  if (typeof value !== 'string' || !value.trim()) return null
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function assertSiteScope(access, siteId) {
  if (access.profile !== 1 && siteId !== access.siteId) throw new HttpError(403, 'Vous ne pouvez consulter que les alertes de votre site.')
}

/** Site demandé, contrôlé avec le périmètre du compte. Un administrateur peut demander tous les sites. */
async function resolveSite(access, raw, { required = false } = {}) {
  if (typeof raw === 'string' && UUID.test(raw)) {
    assertSiteScope(access, raw)
    const site = await prisma.site.findFirst({ where: { id: raw, active: true }, select: { id: true, name: true } })
    if (!site) throw new HttpError(404, 'Site introuvable ou inactif.')
    return site
  }
  if (access.profile === 1) {
    if (required) throw new HttpError(400, 'Indiquez le site.')
    return null
  }
  const site = await prisma.site.findFirst({ where: { id: access.siteId ?? '', active: true }, select: { id: true, name: true } })
  if (!site) throw new HttpError(404, 'Votre site est introuvable ou inactif.')
  return site
}

const actionDto = (action) => ({
  id: action.id,
  type: action.type,
  message: action.message,
  actor: action.actor?.name ?? 'Système',
  createdAt: action.createdAt.toISOString(),
})

const notificationDto = (log) => ({
  id: log.id,
  rule: log.rule,
  ruleLabel: log.rule ? ruleLabel(log.rule) : 'Récapitulatif',
  channel: log.channel,
  channelLabel: CHANNELS[log.channel] ?? log.channel,
  recipientKind: log.recipientKind,
  recipientKindLabel: RECIPIENT_KINDS[log.recipientKind] ?? log.recipientKind,
  recipientName: log.recipientName,
  recipientAddress: log.recipientAddress,
  status: log.status,
  statusLabel: DELIVERY_STATUSES[log.status] ?? log.status,
  simulated: log.simulated,
  providerRef: log.providerRef,
  error: log.error,
  payload: log.payload,
  sentAt: log.sentAt?.toISOString() ?? null,
  deliveredAt: log.deliveredAt?.toISOString() ?? null,
  acknowledgedAt: log.acknowledgedAt?.toISOString() ?? null,
  createdAt: log.createdAt.toISOString(),
})

const alertDto = (alert) => ({
  id: alert.id,
  siteId: alert.siteId,
  siteName: alert.site?.name ?? null,
  postId: alert.postId,
  postName: alert.post?.name ?? null,
  rule: alert.rule,
  ruleLabel: ruleLabel(alert.rule),
  severity: alert.severity,
  severityLabel: SEVERITIES[alert.severity] ?? alert.severity,
  status: alert.status,
  statusLabel: ALERT_STATUSES[alert.status] ?? alert.status,
  title: alert.title,
  description: alert.description,
  metadata: alert.metadata ?? {},
  sourceRowId: alert.sourceRowId,
  detectedAt: alert.detectedAt.toISOString(),
  occurredAt: alert.occurredAt.toISOString(),
  escalatedAt: alert.escalatedAt?.toISOString() ?? null,
  acknowledgedAt: alert.acknowledgedAt?.toISOString() ?? null,
  acknowledgedBy: alert.acknowledgedBy?.name ?? null,
  resolvedAt: alert.resolvedAt?.toISOString() ?? null,
  resolvedBy: alert.resolvedBy?.name ?? null,
  lastNotifiedAt: alert.lastNotifiedAt?.toISOString() ?? null,
  notificationCount: alert._count?.notifications ?? undefined,
  actionCount: alert._count?.actions ?? undefined,
  createdAt: alert.createdAt.toISOString(),
})

const alertInclude = {
  site: { select: { id: true, name: true } },
  post: { select: { id: true, name: true } },
  acknowledgedBy: { select: { name: true } },
  resolvedBy: { select: { name: true } },
  _count: { select: { notifications: true, actions: true } },
}

// ------------------------------------------------------------------------------------------- Liste et détail

alertsRouter.get('/', view, async (req, res) => {
  const site = await resolveSite(req.access, typeof req.query.siteId === 'string' ? req.query.siteId : '')
  const where = {
    ...(site ? { siteId: site.id } : {}),
    ...(typeof req.query.postId === 'string' && UUID.test(req.query.postId) ? { postId: req.query.postId } : {}),
    ...(typeof req.query.rule === 'string' && RULE_BY_KEY.has(req.query.rule) ? { rule: req.query.rule } : {}),
    ...(typeof req.query.severity === 'string' && Object.hasOwn(SEVERITIES, req.query.severity) ? { severity: req.query.severity } : {}),
    ...(typeof req.query.status === 'string' && Object.hasOwn(ALERT_STATUSES, req.query.status) ? { status: req.query.status } : {}),
  }
  const from = dateOrNull(req.query.from)
  const to = dateOrNull(req.query.to)
  if (from || to) where.detectedAt = { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) }
  const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 100))

  const [alerts, severityGroups, statusGroups, posts] = await Promise.all([
    prisma.alert.findMany({
      where,
      include: alertInclude,
      orderBy: [{ status: 'asc' }, { severity: 'desc' }, { detectedAt: 'desc' }],
      take: limit,
    }),
    prisma.alert.groupBy({ by: ['severity'], where: { ...(site ? { siteId: site.id } : {}), status: { not: 'RESOLUE' } }, _count: { _all: true } }),
    prisma.alert.groupBy({ by: ['status'], where: { ...(site ? { siteId: site.id } : {}) }, _count: { _all: true } }),
    site ? prisma.post.findMany({ where: { siteId: site.id, active: true }, orderBy: { name: 'asc' }, select: { id: true, name: true } }) : Promise.resolve([]),
  ])
  const bySeverity = Object.fromEntries(Object.keys(SEVERITIES).map((key) => [key, 0]))
  for (const group of severityGroups) bySeverity[group.severity] = group._count._all
  const byStatus = Object.fromEntries(Object.keys(ALERT_STATUSES).map((key) => [key, 0]))
  for (const group of statusGroups) byStatus[group.status] = group._count._all
  const settings = site ? await loadEffectiveSettings(site.id) : await loadGlobalSettings()

  res.json({
    site,
    generatedAt: new Date().toISOString(),
    alerts: alerts.map(alertDto),
    posts,
    summary: {
      bySeverity,
      byStatus,
      open: byStatus.NOUVELLE + byStatus.PRISE_EN_CHARGE,
      criticalOpen: bySeverity.CRITIQUE,
      total: Object.values(byStatus).reduce((total, count) => total + count, 0),
    },
    settings: {
      simulationMode: site ? settings.simulationMode : settings.global.simulationMode,
      antiSpamMinutes: site ? settings.antiSpamMinutes : settings.global.antiSpamMinutes,
      escalationMinutes: site ? settings.escalationMinutes : settings.global.escalationMinutes,
    },
    scan: { ...lastScan, scanning: isScanning() },
  })
})

async function findAlert(access, id) {
  if (!UUID.test(id)) throw new HttpError(404, 'Alerte introuvable.')
  const alert = await prisma.alert.findUnique({
    where: { id },
    include: {
      ...alertInclude,
      actions: { orderBy: { createdAt: 'asc' }, include: { actor: { select: { name: true } } } },
      notifications: { orderBy: { createdAt: 'desc' }, take: 200 },
    },
  })
  if (!alert) throw new HttpError(404, 'Alerte introuvable.')
  assertSiteScope(access, alert.siteId)
  return alert
}

alertsRouter.get('/rules', view, async (_req, res) => {
  const global = await loadGlobalSettings()
  res.json({
    rules: RULES.map((rule) => ({ ...rule, enabled: (global.rulesEnabled?.[rule.key] ?? true) !== false })),
    severities: SEVERITIES,
    statuses: ALERT_STATUSES,
    channels: CHANNELS,
    deliveryStatuses: DELIVERY_STATUSES,
  })
})

alertsRouter.get('/log', view, async (req, res) => {
  const site = await resolveSite(req.access, typeof req.query.siteId === 'string' ? req.query.siteId : '')
  const where = {
    ...(site ? { alert: { siteId: site.id } } : req.access.profile === 1 ? {} : { alert: { siteId: req.access.siteId } }),
    ...(typeof req.query.channel === 'string' && Object.hasOwn(CHANNELS, req.query.channel) ? { channel: req.query.channel } : {}),
    ...(typeof req.query.status === 'string' && Object.hasOwn(DELIVERY_STATUSES, req.query.status) ? { status: req.query.status } : {}),
    ...(typeof req.query.rule === 'string' && RULE_BY_KEY.has(req.query.rule) ? { rule: req.query.rule } : {}),
  }
  const from = dateOrNull(req.query.from)
  const to = dateOrNull(req.query.to)
  if (from || to) where.createdAt = { ...(from ? { gte: from } : {}), ...(to ? { lte: to } : {}) }
  const logs = await prisma.notificationLog.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: 300,
    include: { alert: { select: { id: true, siteId: true, title: true, site: { select: { name: true } } } } },
  })
  res.json({
    logs: logs.map((log) => ({
      ...notificationDto(log),
      alertId: log.alertId,
      alertTitle: log.alert?.title ?? null,
      siteName: log.alert?.site?.name ?? null,
    })),
  })
})

alertsRouter.get('/:id', view, async (req, res, next) => {
  // « /settings » est déclaré plus bas : il ne doit pas être interprété comme un identifiant d'alerte.
  if (req.params.id === 'settings') return next()
  const alert = await findAlert(req.access, req.params.id)
  res.json({
    alert: {
      ...alertDto(alert),
      actions: alert.actions.map(actionDto),
      notifications: alert.notifications.map(notificationDto),
    },
  })
})

// ------------------------------------------------------------------------- Prise en charge et historique

async function addAction(alertId, type, message, actorId) {
  return prisma.alertAction.create({ data: { alertId, type, message, actorId } })
}

alertsRouter.post('/:id/acknowledge', manage, async (req, res) => {
  const current = await findAlert(req.access, req.params.id)
  if (current.status === 'RESOLUE') throw new HttpError(409, 'Cette alerte est déjà résolue : rouvrez-la avant de la prendre en charge.')
  if (current.status === 'PRISE_EN_CHARGE') return res.json({ alert: alertDto(current) })
  const now = new Date()
  await prisma.$transaction([
    prisma.alert.update({
      where: { id: current.id },
      data: { status: 'PRISE_EN_CHARGE', acknowledgedAt: now, acknowledgedById: req.access.id },
    }),
    prisma.notificationLog.updateMany({ where: { alertId: current.id, acknowledgedAt: null }, data: { acknowledgedAt: now } }),
    prisma.alertAction.create({
      data: { alertId: current.id, type: 'PRISE_EN_CHARGE', message: `${req.access.name} a pris en charge l’alerte.`, actorId: req.access.id },
    }),
  ])
  await publishAlertNotifications(current.id)
  res.json({ alert: alertDto(await prisma.alert.findUniqueOrThrow({ where: { id: current.id }, include: alertInclude })) })
})

alertsRouter.post('/:id/resolve', manage, async (req, res) => {
  const current = await findAlert(req.access, req.params.id)
  if (current.status === 'RESOLUE') return res.json({ alert: alertDto(current) })
  const now = new Date()
  const note = typeof req.body?.message === 'string' ? req.body.message.trim().slice(0, 2000) : ''
  await prisma.$transaction([
    prisma.alert.update({
      where: { id: current.id },
      data: {
        status: 'RESOLUE',
        acknowledgedAt: current.acknowledgedAt ?? now,
        acknowledgedById: current.acknowledgedById ?? req.access.id,
        resolvedAt: now,
        resolvedById: req.access.id,
      },
    }),
    prisma.notificationLog.updateMany({ where: { alertId: current.id, acknowledgedAt: null }, data: { acknowledgedAt: now } }),
    prisma.alertAction.create({
      data: { alertId: current.id, type: 'RESOLUTIONS', message: note ? `${req.access.name} a résolu l’alerte : ${note}` : `${req.access.name} a résolu l’alerte.`, actorId: req.access.id },
    }),
  ])
  await publishAlertNotifications(current.id)
  res.json({ alert: alertDto(await prisma.alert.findUniqueOrThrow({ where: { id: current.id }, include: alertInclude })) })
})

alertsRouter.post('/:id/comment', manage, async (req, res) => {
  const current = await findAlert(req.access, req.params.id)
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : ''
  if (!message) throw new HttpError(400, 'Écrivez un commentaire.')
  if (message.length > 2000) throw new HttpError(400, 'Le commentaire est trop long (2000 caractères maximum).')
  const action = await addAction(current.id, 'COMMENTAIRE', message, req.access.id)
  res.status(201).json({ action: actionDto(await prisma.alertAction.findUniqueOrThrow({ where: { id: action.id }, include: { actor: { select: { name: true } } } })) })
  await publishAlertNotifications(current.id)
})

// ----------------------------------------------------------------------------------- Paramétrage

const parseTimes = (value) => {
  if (!Array.isArray(value)) throw new HttpError(400, 'La liste des heures de ronde est invalide.')
  return [...new Set(value.map((time) => String(time).trim()).filter((time) => /^\d{2}:\d{2}$/.test(time)))].slice(0, 48).sort()
}

const parseEmailAddresses = (value) => {
  if (!Array.isArray(value)) throw new HttpError(400, 'La liste des adresses e-mail est invalide.')
  const addresses = [...new Set(value.map((address) => String(address).trim().toLowerCase()).filter(Boolean))]
  if (addresses.length > 50 || addresses.some((address) => address.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address))) {
    throw new HttpError(400, 'Vérifiez les adresses e-mail (50 maximum).')
  }
  return addresses
}

alertsRouter.get('/settings', view, async (req, res) => {
  const site = await resolveSite(req.access, typeof req.query.siteId === 'string' ? req.query.siteId : '')
  const [settings, users] = await Promise.all([
    site ? loadEffectiveSettings(site.id) : loadGlobalSettings(),
    site
      ? prisma.user.findMany({
          where: { siteId: site.id, active: true },
          orderBy: { name: 'asc' },
          select: { id: true, name: true, profile: true, details: { select: { email: true, phone: true } } },
        })
      : Promise.resolve([]),
  ])
  res.json({
    site,
    rules: RULES,
    defaults: { roundTimes: DEFAULT_ROUND_TIMES },
    settings: site
      ? {
          simulationMode: settings.simulationMode,
          inheritedSimulationMode: settings.site?.simulationMode === null || settings.site?.simulationMode === undefined,
          rulesEnabled: settings.rulesEnabled,
          thresholds: settings.thresholds,
          channels: settings.channels,
          supervisorIds: settings.supervisorIds,
          securityManagerIds: settings.securityManagerIds,
          roundTimes: settings.roundTimes,
          dailyEmailEnabled: settings.dailyEmailEnabled,
          inheritedDailyEmailEnabled: settings.inheritedDailyEmailEnabled,
          dailyEmailHour: settings.dailyEmailHour,
          inheritedDailyEmailHour: settings.inheritedDailyEmailHour,
          dailyEmailRecipients: settings.dailyEmailRecipients,
          nightStartHour: settings.nightStartHour,
          nightEndHour: settings.nightEndHour,
          whatsappFallbackMinutes: settings.whatsappFallbackMinutes,
          antiSpamMinutes: settings.antiSpamMinutes,
          escalationMinutes: settings.escalationMinutes,
        }
      : {
          simulationMode: settings.simulationMode,
          rulesEnabled: { ...(settings.rulesEnabled ?? {}) },
          thresholds: settings.thresholds,
          channels: { ...(settings.channels ?? {}) },
          dailyEmailEnabled: settings.dailyEmailEnabled,
          dailyEmailHour: settings.dailyEmailHour,
          nightStartHour: settings.nightStartHour,
          nightEndHour: settings.nightEndHour,
          whatsappFallbackMinutes: settings.whatsappFallbackMinutes,
          antiSpamMinutes: settings.antiSpamMinutes,
          escalationMinutes: settings.escalationMinutes,
        },
    users: users.map((user) => ({ id: user.id, name: user.name, profile: user.profile, email: user.details?.email ?? '', phone: user.details?.phone ?? '' })),
    configured: {
      whatsapp: Boolean(process.env.WHATSAPP_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID),
      sms: Boolean(process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN && process.env.TWILIO_FROM),
      email: Boolean(env.smtpHost && env.smtpUser && env.smtpPassword),
    },
  })
})

alertsRouter.put('/settings', configure, async (req, res) => {
  const body = req.body ?? {}
  const scope = body.scope === 'global' ? 'global' : 'site'
  const global = await loadGlobalSettings()

  if (scope === 'global') {
    if (req.access.profile !== 1) throw new HttpError(403, 'Seul un administrateur peut modifier les réglages globaux.')
    const data = {}
    const booleans = ['simulationMode', 'dailyEmailEnabled']
    for (const key of booleans) if (typeof body[key] === 'boolean') data[key] = body[key]
    for (const key of ['dailyEmailHour', 'nightStartHour', 'nightEndHour', 'whatsappFallbackMinutes', 'antiSpamMinutes', 'escalationMinutes']) {
      const value = Number(body[key])
      if (Number.isFinite(value)) data[key] = Math.min(key.endsWith('Hour') ? 23 : 1440, Math.max(key === 'dailyEmailHour' || key.endsWith('Hour') || key === 'nightStartHour' || key === 'nightEndHour' ? 0 : 1, Math.round(value)))
    }
    if (body.rulesEnabled && typeof body.rulesEnabled === 'object') {
      const enabled = { ...(global.rulesEnabled ?? {}) }
      for (const rule of RULES) if (typeof body.rulesEnabled[rule.key] === 'boolean') enabled[rule.key] = body.rulesEnabled[rule.key]
      data.rulesEnabled = enabled
    }
    if (body.channels && typeof body.channels === 'object') {
      const channels = { ...(global.channels ?? {}) }
      for (const channel of Object.keys(CHANNELS)) if (typeof body.channels[channel] === 'boolean') channels[channel] = body.channels[channel]
      data.channels = channels
    }
    if (body.thresholds) data.thresholds = normalizeThresholds(body.thresholds, { ...(global.thresholds ?? {}) })
    data.updatedById = req.access.id
    const saved = await prisma.alertSettings.update({ where: { id: 'default' }, data })
    return res.json({ settings: saved })
  }

  const site = await resolveSite(req.access, body.siteId, { required: true })
  const current = await loadEffectiveSettings(site.id)
  const data = { updatedById: req.access.id }
  if (typeof body.simulationMode === 'boolean') data.simulationMode = body.simulationMode
  if (body.simulationMode === 'inherit') data.simulationMode = null
  if (body.rulesEnabled && typeof body.rulesEnabled === 'object') {
    const enabled = { ...(current.site?.enabledRules ?? {}) }
    for (const rule of RULES) if (typeof body.rulesEnabled[rule.key] === 'boolean') enabled[rule.key] = body.rulesEnabled[rule.key]
    data.enabledRules = enabled
  }
  if (body.channels && typeof body.channels === 'object') {
    const channels = { ...(current.site?.channels ?? {}) }
    for (const channel of Object.keys(CHANNELS)) if (typeof body.channels[channel] === 'boolean') channels[channel] = body.channels[channel]
    data.channels = channels
  }
  if (body.thresholds) data.thresholds = normalizeThresholds(body.thresholds, current.thresholds)
  if (body.roundTimes !== undefined) data.roundTimes = parseTimes(body.roundTimes)
  if (body.dailyEmailEnabled === 'inherit') data.dailyEmailEnabled = null
  else if (typeof body.dailyEmailEnabled === 'boolean') data.dailyEmailEnabled = body.dailyEmailEnabled
  if (body.dailyEmailHour === 'inherit') data.dailyEmailHour = null
  else if (body.dailyEmailHour !== undefined) {
    const hour = Number(body.dailyEmailHour)
    if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw new HttpError(400, 'L’heure du récapitulatif doit être comprise entre 0 et 23.')
    data.dailyEmailHour = hour
  }
  if (body.dailyEmailRecipients !== undefined) data.dailyEmailRecipients = parseEmailAddresses(body.dailyEmailRecipients)
  for (const [key, field] of [['supervisorIds', 'supervisorIds'], ['securityManagerIds', 'securityManagerIds']]) {
    if (body[key] === undefined) continue
    if (!Array.isArray(body[key])) throw new HttpError(400, 'La liste des destinataires est invalide.')
    const ids = [...new Set(body[key].filter((id) => typeof id === 'string' && UUID.test(id)))]
    const valid = await prisma.user.count({ where: { id: { in: ids }, siteId: site.id, active: true } })
    if (valid !== ids.length) throw new HttpError(400, 'Un destinataire choisi n’appartient pas à ce site.')
    data[field] = ids
  }
  const saved = await prisma.siteAlertSettings.upsert({
    where: { siteId: site.id },
    create: { siteId: site.id, ...data },
    update: data,
  })
  res.json({ settings: saved })
})

// ------------------------------------------------------------------------------- Déclenchement manuel

alertsRouter.post('/scan', configure, async (req, res) => {
  const site = await resolveSite(req.access, typeof req.body?.siteId === 'string' ? req.body.siteId : '', { required: false })
  const summary = await runAlertScan({ trigger: `manuel (${req.access.name})`, siteId: site?.id })
  const tasks = req.body ?? {}
  const extra = {}
  if (tasks.fallback) extra.smsFallbacks = await processPendingDeliveries()
  if (tasks.escalation) extra.escalated = await escalatePending()
  if (tasks.dailySummary) extra.summaries = await sendDailySummaries()
  res.json({ scan: summary, ...extra })
})

async function publishAlertNotifications(alertId) {
  const recipients = await prisma.notification.findMany({ where: { alertId }, select: { userId: true }, distinct: ['userId'] })
  publishNotificationRefresh(recipients.map((recipient) => recipient.userId))
}
