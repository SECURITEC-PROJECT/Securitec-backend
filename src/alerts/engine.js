import { prisma } from '../config/prisma.js'
import { anomalyFromRow, isAnomalySheet, normalize, toEvent } from '../dashboard/analyzer.js'
import { RULE_BY_KEY, SEVERITY_ORDER, loadEffectiveSettings } from './config.js'
import { notifyAlert } from './notify.js'

/**
 * Moteur de détection des anomalies (7 règles du cahier des charges).
 *
 * Le moteur ne se déclenche jamais à chaque saisie : il est exécuté toutes les 5 minutes,
 * juste après une importation, et à la demande depuis l'administration. Chaque anomalie porte une
 * empreinte d'idempotence : rescanner ne crée pas de doublon, même après un redémarrage.
 */

const MINUTE = 60_000
const HOUR = 3_600_000

export const lastScan = { at: null, trigger: null, sites: 0, detected: 0, notified: 0, suppressed: 0, duration: 0, error: null }

let inFlight = null
let rerunRequested = false
let debounceTimer = null

const postRows = (rows) => {
  const map = new Map()
  for (const row of rows) {
    const postId = row.sheet?.post?.id
    if (!postId) continue
    if (!map.has(postId)) map.set(postId, [])
    map.get(postId).push(row)
  }
  return map
}

const eventsByPost = (events) => {
  const map = new Map()
  for (const event of events) {
    if (!event.postId) continue
    if (!map.has(event.postId)) map.set(event.postId, [])
    map.get(event.postId).push(event)
  }
  return map
}

const dayKey = (date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
const hourKey = (date) => `${dayKey(date)}-${String(date.getHours()).padStart(2, '0')}`
const timeLabel = (date) => new Date(date).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Europe/Paris' })

function shiftActiveAt(shift, moment) {
  return shift.startsAt <= moment && shift.endsAt >= moment
}

/** Candidats de la règle 1 : aucune prise de poste après le délai. */
function posteNonPris({ site, settings, shifts, events, now }) {
  const delay = settings.thresholds.posteNonPrisMinutes * MINUTE
  const candidates = []
  for (const shift of shifts) {
    if (!shift.postId) continue
    if (shift.startsAt > now - delay) continue
    if (shift.endsAt < now - 6 * HOUR) continue
    const post = site.postsById.get(shift.postId)
    if (!post) continue
    const taken = (events.get(post.id) ?? []).some((event) => {
      const at = new Date(event.occurredAt).getTime()
      return event.type === 'PRISE_POSTE' && at >= shift.startsAt.getTime() - 15 * MINUTE && at <= now.getTime()
    })
    if (taken) continue
    candidates.push({
      siteId: site.id,
      postId: post.id,
      rule: 'POSTE_NON_PRIS',
      severity: RULE_BY_KEY.get('POSTE_NON_PRIS').severity,
      title: `Poste non pris — ${post.name}`,
      description: `Aucune prise de poste enregistrée ${Math.round(shift.startsAt ? (now - shift.startsAt) / MINUTE : 0)} min après le début de la vacation (${timeLabel(shift.startsAt)} → ${timeLabel(shift.endsAt)}${shift.user?.name ? `, ${shift.user.name}` : ''}).`,
      fingerprint: `POSTE_NON_PRIS:${shift.id}`,
      occurredAt: shift.startsAt,
      metadata: { shiftId: shift.id, delayMinutes: settings.thresholds.posteNonPrisMinutes },
    })
  }
  return candidates
}

/** Candidats de la règle 2 : une ronde attendue n'a pas été saisie après le délai. */
function rondesManquees({ site, settings, shifts, events, now }) {
  const delay = settings.thresholds.rondeManqueeMinutes * MINUTE
  const candidates = []
  const from = now.getTime() - 24 * HOUR
  for (const post of site.posts) {
    const postShifts = shifts.filter((shift) => shift.postId === post.id)
    if (postShifts.length === 0) continue
    const rounds = events.get(post.id) ?? []
    for (const time of settings.roundTimes) {
      const [hours, minutes] = time.split(':').map(Number)
      for (const offset of [-1, 0]) {
        const scheduled = new Date(now)
        scheduled.setDate(scheduled.getDate() + offset)
        scheduled.setHours(hours, minutes, 0, 0)
        if (scheduled.getTime() < from || scheduled.getTime() > now.getTime()) continue
        if (now.getTime() < scheduled.getTime() + delay) continue
        const covered = postShifts.some((shift) => shiftActiveAt(shift, scheduled))
        if (!covered) continue
        const done = rounds.some((event) => {
          const at = new Date(event.occurredAt).getTime()
          return event.type === 'RONDE' && at >= scheduled.getTime() - 15 * MINUTE && at <= scheduled.getTime() + delay
        })
        if (done) continue
        candidates.push({
          siteId: site.id,
          postId: post.id,
          rule: 'RONDE_MANQUEE',
          severity: RULE_BY_KEY.get('RONDE_MANQUEE').severity,
          title: `Ronde manquée — ${post.name}`,
          description: `La ronde prévue à ${time} n’a pas été saisie dans les ${settings.thresholds.rondeManqueeMinutes} minutes (poste ${post.name}).`,
          fingerprint: `RONDE_MANQUEE:${post.id}:${scheduled.toISOString()}`,
          occurredAt: scheduled,
          metadata: { roundTime: time, delayMinutes: settings.thresholds.rondeManqueeMinutes },
        })
      }
    }
  }
  return candidates
}

/** Candidats de la règle 3 : silence d'un poste actif pendant plus de 2 heures. */
function silences({ site, settings, shifts, rowsByPost, now }) {
  const delay = settings.thresholds.silencePosteMinutes * MINUTE
  const candidates = []
  for (const shift of shifts) {
    if (!shift.postId) continue
    const post = site.postsById.get(shift.postId)
    if (!post) continue
    if (!shiftActiveAt(shift, now)) continue
    if (shift.startsAt > now - delay) continue
    const rows = rowsByPost.get(post.id) ?? []
    const last = rows.reduce((latest, row) => (row.createdAt > latest ? row.createdAt : latest), new Date(0))
    const reference = last > shift.startsAt ? last : shift.startsAt
    if (now - reference < delay) continue
    candidates.push({
      siteId: site.id,
      postId: post.id,
      rule: 'SILENCE_POSTE',
      severity: RULE_BY_KEY.get('SILENCE_POSTE').severity,
      title: `Silence du poste — ${post.name}`,
      description: `Aucune saisie sur le poste ${post.name} depuis ${Math.floor((now - reference) / MINUTE)} min${last > shift.startsAt ? ` (dernière saisie le ${timeLabel(last)})` : ` (vacation depuis ${timeLabel(shift.startsAt)})`}.`,
      fingerprint: `SILENCE_POSTE:${post.id}:${hourKey(now)}`,
      occurredAt: new Date(reference),
      metadata: { shiftId: shift.id, minutesSilent: Math.floor((now - reference) / MINUTE), delayMinutes: settings.thresholds.silencePosteMinutes },
    })
  }
  return candidates
}

const keywordPattern = (word) => new RegExp(`(^|[^a-z0-9])${normalize(word).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^a-z0-9]|$)`)

/** Candidats des règles 4 et 5 : incidents critiques et mots-clés sensibles des lignes récentes. */
function incidentsEtMotsCles({ site, settings, rows, now }) {
  const candidates = []
  const since = now.getTime() - 7 * 24 * HOUR
  const keywords = (settings.thresholds.motsCles ?? []).filter(Boolean)
  for (const row of rows) {
    if (row.createdAt.getTime() < since) continue
    const post = row.sheet?.post
    if (!post) continue
    const event = toEvent(row)
    const criticalRow = isAnomalySheet(row.sheet)
    const anomaly = criticalRow ? anomalyFromRow(row) : null

    if (anomaly && anomaly.severity === 'CRITIQUE') {
      candidates.push({
        siteId: site.id,
        postId: post.id,
        rule: 'INCIDENT_CRITIQUE',
        severity: RULE_BY_KEY.get('INCIDENT_CRITIQUE').severity,
        title: `Incident critique — ${post.name}`,
        description: `${anomaly.nature ? `${anomaly.nature} — ` : ''}${anomaly.description}`.slice(0, 2000),
        fingerprint: `INCIDENT_CRITIQUE:${row.id}`,
        occurredAt: anomaly.occurredAt,
        sourceRowId: row.id,
        metadata: { sheetId: row.sheet.id, sheetName: row.sheet.name, severity: anomaly.severity },
      })
      continue // Un incident critique ne déclenche pas en plus l'alerte mots-clés : il est déjà remonté.
    }

    if (keywords.length === 0) continue
    const text = normalize(`${event.description} ${anomaly?.description ?? ''} ${anomaly?.nature ?? ''}`)
    const word = keywords.find((candidate) => keywordPattern(candidate).test(text))
    if (!word) continue
    candidates.push({
      siteId: site.id,
      postId: post.id,
      rule: 'MOTS_CLES_SENSIBLES',
      severity: RULE_BY_KEY.get('MOTS_CLES_SENSIBLES').severity,
      title: `Mot-clé sensible « ${word} » — ${post.name}`,
      description: `La saisie de la feuille « ${row.sheet.name} » mentionne « ${word} » : ${event.description}`.slice(0, 2000),
      fingerprint: `MOTS_CLES_SENSIBLES:${row.id}`,
      occurredAt: event.occurredAt ? new Date(event.occurredAt) : row.createdAt,
      sourceRowId: row.id,
      metadata: { sheetId: row.sheet.id, sheetName: row.sheet.name, keyword: word },
    })
  }
  return candidates
}

/** Candidats de la règle 6 : aucune fin de poste après la fin de la vacation. */
function finsPosteAbsentes({ site, settings, shifts, events, now }) {
  const delay = settings.thresholds.finPosteMinutes * MINUTE
  const candidates = []
  for (const shift of shifts) {
    if (!shift.postId) continue
    if (shift.endsAt > now - delay) continue
    if (shift.endsAt < now - 24 * HOUR) continue
    const post = site.postsById.get(shift.postId)
    if (!post) continue
    const done = (events.get(post.id) ?? []).some((event) => {
      const at = new Date(event.occurredAt).getTime()
      return event.type === 'FIN_POSTE' && at >= shift.startsAt.getTime() - 15 * MINUTE && at <= shift.endsAt.getTime() + delay
    })
    if (done) continue
    candidates.push({
      siteId: site.id,
      postId: post.id,
      rule: 'FIN_POSTE_ABSENTE',
      severity: RULE_BY_KEY.get('FIN_POSTE_ABSENTE').severity,
      title: `Fin de poste absente — ${post.name}`,
      description: `Aucune fin de poste enregistrée ${settings.thresholds.finPosteMinutes} minutes après la fin de la vacation (${timeLabel(shift.startsAt)} → ${timeLabel(shift.endsAt)}${shift.user?.name ? `, ${shift.user.name}` : ''}).`,
      fingerprint: `FIN_POSTE_ABSENTE:${shift.id}`,
      occurredAt: new Date(shift.endsAt.getTime() + delay),
      metadata: { shiftId: shift.id, delayMinutes: settings.thresholds.finPosteMinutes },
    })
  }
  return candidates
}

/** Candidats de la règle 7 : plus de 5 rejets sur un poste en 24 h. */
async function rejetsImport({ site, settings, postsById, now }) {
  const hours = settings.thresholds.rejetsPeriodeHeures
  const groups = await prisma.importRejection.groupBy({
    by: ['postId'],
    where: { siteId: site.id, postId: { not: null }, importedAt: { gte: new Date(now.getTime() - hours * HOUR) } },
    _count: { _all: true },
  })
  const candidates = []
  for (const group of groups) {
    if (!group.postId || group._count._all <= settings.thresholds.rejetsSeuil) continue
    const post = postsById.get(group.postId)
    candidates.push({
      siteId: site.id,
      postId: group.postId,
      rule: 'REJETS_IMPORT',
      severity: RULE_BY_KEY.get('REJETS_IMPORT').severity,
      title: `Rejets d’import répétés — ${post?.name ?? 'poste'}`,
      description: `${group._count._all} lignes rejetées sur le poste ${post?.name ?? 'inconnu'} pendant les dernières ${hours} heures (seuil : ${settings.thresholds.rejetsSeuil}).`,
      fingerprint: `REJETS_IMPORT:${group.postId}:${dayKey(now)}`,
      occurredAt: now,
      metadata: { rejected: group._count._all, hours, threshold: settings.thresholds.rejetsSeuil },
    })
  }
  return candidates
}

/** Enregistre les candidats, applique l'anti-spam et envoie les notifications. */
async function saveCandidates({ site, settings, candidates, trigger }) {
  if (candidates.length === 0) return { detected: 0, notified: 0, suppressed: 0 }
  const existing = await prisma.alert.findMany({
    where: { siteId: site.id, fingerprint: { in: candidates.map((candidate) => candidate.fingerprint) } },
    select: { fingerprint: true },
  })
  const known = new Set(existing.map((entry) => entry.fingerprint))
  const fresh = candidates
    .filter((candidate) => !known.has(candidate.fingerprint))
    .filter((candidate) => settings.rulesEnabled[candidate.rule] !== false)
    .sort((a, b) => (SEVERITY_ORDER[a.severity] ?? 9) - (SEVERITY_ORDER[b.severity] ?? 9) || b.occurredAt - a.occurredAt)

  let notified = 0
  let suppressed = 0
  for (const candidate of fresh) {
    let alert
    try {
      alert = await prisma.alert.create({
        data: {
          siteId: candidate.siteId,
          postId: candidate.postId,
          rule: candidate.rule,
          severity: candidate.severity,
          title: candidate.title,
          description: candidate.description,
          fingerprint: candidate.fingerprint,
          sourceRowId: candidate.sourceRowId ?? null,
          metadata: { ...candidate.metadata, trigger },
          occurredAt: candidate.occurredAt,
          actions: { create: { type: 'DETECTION', message: `Anomalie détectée par la règle « ${RULE_BY_KEY.get(candidate.rule)?.label ?? candidate.rule} ».` } },
        },
        include: { site: true, post: true },
      })
    } catch (error) {
      // Empreinte déjà prise par un scan concurrent : on ignore ce candidat.
      if (error.code === 'P2002') continue
      throw error
    }

    // Anti-spam : même règle + même poste => au plus un message par fenêtre configurée.
    const recent = await prisma.notificationLog.findFirst({
      where: {
        channel: { not: 'DASHBOARD' },
        createdAt: { gte: new Date(Date.now() - settings.antiSpamMinutes * MINUTE) },
        alert: { siteId: site.id, rule: candidate.rule, postId: candidate.postId ?? null },
      },
      select: { id: true },
    })
    if (recent) {
      suppressed += 1
      await prisma.alertAction.create({
        data: {
          alertId: alert.id,
          type: 'RELANCE',
          message: `Message retenu : une alerte de la même règle a déjà été envoyée sur ce poste il y a moins de ${settings.antiSpamMinutes} minutes.`,
        },
      }).catch(() => {})
      await notifyAlert(alert, settings, { dashboardOnly: true })
      continue
    }

    await notifyAlert(alert, settings)
    notified += 1
  }
  return { detected: fresh.length, notified, suppressed }
}

async function scanSite(siteId, trigger) {
  const settings = await loadEffectiveSettings(siteId)
  const now = new Date()
  const [posts, rows, shifts] = await Promise.all([
    prisma.post.findMany({ where: { siteId, active: true }, select: { id: true, name: true } }),
    prisma.sheetRow.findMany({
      where: { sheet: { post: { siteId } }, createdAt: { gte: new Date(now.getTime() - 8 * 24 * HOUR) } },
      include: {
        author: { select: { id: true, name: true } },
        sheet: {
          select: {
            id: true,
            name: true,
            post: { select: { id: true, name: true, siteId: true } },
            columns: { orderBy: { position: 'asc' }, select: { id: true, label: true, type: true, position: true } },
          },
        },
      },
    }),
    prisma.shift.findMany({
      where: { siteId, startsAt: { lte: now }, endsAt: { gte: new Date(now.getTime() - 24 * HOUR) } },
      select: { id: true, userId: true, postId: true, startsAt: true, endsAt: true, user: { select: { name: true } } },
    }),
  ])
  if (posts.length === 0) return { detected: 0, notified: 0, suppressed: 0 }

  const postsById = new Map(posts.map((post) => [post.id, post]))
  const site = { id: siteId, posts, postsById }
  const events = eventsByPost(rows.map(toEvent))
  const rowsByPost = postRows(rows)

  const candidates = [
    ...posteNonPris({ site, settings, shifts, events, now }),
    ...rondesManquees({ site, settings, shifts, events, now }),
    ...silences({ site, settings, shifts, rowsByPost, now }),
    ...incidentsEtMotsCles({ site, settings, rows, now }),
    ...finsPosteAbsentes({ site, settings, shifts, events, now }),
    ...(await rejetsImport({ site, settings, postsById, now })),
  ]
  return saveCandidates({ site, settings, candidates, trigger })
}

async function scanAll(trigger, siteId) {
  const started = Date.now()
  const sites = siteId
    ? [{ id: siteId }]
    : await prisma.site.findMany({ where: { active: true }, select: { id: true }, orderBy: { name: 'asc' } })
  const summary = { at: new Date().toISOString(), trigger, sites: 0, detected: 0, notified: 0, suppressed: 0, duration: 0, error: null }
  for (const site of sites) {
    try {
      const result = await scanSite(site.id, trigger)
      summary.sites += 1
      summary.detected += result.detected
      summary.notified += result.notified
      summary.suppressed += result.suppressed
    } catch (error) {
      summary.error = error.message
      console.error(`[alertes] Scan du site ${site.id} impossible :`, error)
    }
  }
  summary.duration = Date.now() - started
  Object.assign(lastScan, summary)
  if (summary.detected > 0) console.log(`[alertes] ${summary.detected} anomalie(s) détectée(s), ${summary.notified} notification(s), ${summary.suppressed} retenue(s) (anti-spam).`)
  return summary
}

/** Lance un scan ; un seul scan à la fois, une demande pendant l'exécution en déclenche un second. */
export function runAlertScan({ trigger = 'manuel', siteId } = {}) {
  if (inFlight) {
    rerunRequested = true
    return inFlight
  }
  inFlight = scanAll(trigger, siteId)
    .catch((error) => {
      lastScan.error = error.message
      throw error
    })
    .finally(() => {
      inFlight = null
      if (rerunRequested) {
        rerunRequested = false
        runAlertScan({ trigger: 'relance' }).catch(() => {})
      }
    })
  return inFlight
}

/** Après une importation : un scan léger est planifié une seule fois (regroupement des appels). */
export function requestAlertScanAfterImport() {
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(() => {
    debounceTimer = null
    runAlertScan({ trigger: 'importation' }).catch(() => {})
  }, 2_000)
  if (debounceTimer.unref) debounceTimer.unref()
}

export function isScanning() {
  return inFlight !== null
}
