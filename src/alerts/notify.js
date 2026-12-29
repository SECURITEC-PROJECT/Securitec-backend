import nodemailer from 'nodemailer'
import { env } from '../config/env.js'
import { prisma } from '../config/prisma.js'
import { CHANNELS, DELIVERY_STATUSES, RULE_BY_KEY, SEVERITIES, loadEffectiveSettings } from './config.js'
import { publishNotificationRefresh } from '../notifications/sse.js'

/**
 * Envoi des alertes : Dashboard, WhatsApp Business Cloud (principal), SMS Twilio (secours) et SMTP (e-mail).
 * En mode simulation, rien n'est transmis à l'extérieur : chaque intention d'envoi est journalisée « SIMULE ».
 * Chaque message est tracé dans NotificationLog (canal, destinataire, statut, horodatage).
 */

const LINK_PATH = (alert) => `${env.appUrl}/sites/${alert.siteId}/alertes?alert=${alert.id}`
const clean = (value, max = 600) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
const MADAGASCAR_UTC_OFFSET_HOURS = 3

/** Madagascar reste à UTC+3 sans changement saisonnier ; le serveur peut, lui, être en UTC. */
function madagascarLocalDate(date) {
  return new Date(date.getTime() + MADAGASCAR_UTC_OFFSET_HOURS * 60 * 60 * 1000)
}

function madagascarDateTimeToUtc(year, monthIndex, day, hour) {
  return new Date(Date.UTC(year, monthIndex, day, hour - MADAGASCAR_UTC_OFFSET_HOURS))
}

export const ruleLabel = (rule) => RULE_BY_KEY.get(rule)?.label ?? rule

function formatDate(date) {
  return new Date(date).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Indian/Antananarivo' })
}

/** Message court destiné à WhatsApp / SMS. */
export function buildMessage(alert, settings, { escalation = false } = {}) {
  const severity = SEVERITIES[alert.severity] ?? alert.severity
  const intro = escalation ? 'RELANCE — alerte non prise en charge' : ruleLabel(alert.rule)
  const site = alert.site?.name ?? 'Site'
  const post = alert.post?.name ? ` · ${alert.post.name}` : ''
  const link = LINK_PATH(alert)
  return [
    `[${severity}] ${intro}`,
    `${site}${post}`,
    clean(alert.title, 180),
    clean(alert.description, 320),
    `Détectée le ${formatDate(alert.detectedAt)}`,
    `Prise en charge : ${link}`,
  ].join('\n')
}

export function buildEmail(alert, settings, { escalation = false } = {}) {
  const severity = SEVERITIES[alert.severity] ?? alert.severity
  const subject = `[SECURITEC][${severity}] ${ruleLabel(alert.rule)} — ${alert.site?.name ?? 'Site'}${alert.post?.name ? ` / ${alert.post.name}` : ''}`
  const text = buildMessage(alert, settings, { escalation })
  const html = `<div style="font-family:Arial,sans-serif;color:#1f2430;line-height:1.55">
    <p style="font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#7939b8;margin:0 0 6px">SECURITEC · Alerte automatique${escalation ? ' · RELANCE' : ''}</p>
    <h2 style="margin:0 0 12px">${severity} — ${ruleLabel(alert.rule)}</h2>
    <p style="margin:0 0 8px"><strong>${alert.site?.name ?? 'Site'}${alert.post?.name ? ` · ${alert.post.name}` : ''}</strong></p>
    <p style="margin:0 0 8px">${clean(alert.description, 800)}</p>
    <p style="margin:0 0 16px;color:#5b6472">Détectée le ${formatDate(alert.detectedAt)}</p>
    <p><a href="${LINK_PATH(alert)}" style="background:#7939b8;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none">Ouvrir l'alerte et la prendre en charge</a></p>
  </div>`
  return { subject, text, html }
}

/** Pendant la nuit, les alertes critiques partent uniquement par SMS. */
export function isNight(date, settings) {
  const hour = madagascarLocalDate(date).getUTCHours()
  const { nightStartHour, nightEndHour } = settings
  return nightStartHour <= nightEndHour ? hour >= nightStartHour && hour < nightEndHour : hour >= nightStartHour || hour < nightEndHour
}

/** Comptes destinataires d'une alerte, avec leurs coordonnées. */
export async function resolveRecipients(alert, settings, kinds) {
  const wanted = new Set(kinds)
  const users = await prisma.user.findMany({
    where: { siteId: alert.siteId, active: true },
    select: { id: true, name: true, profile: true, details: { select: { email: true, phone: true } } },
  })
  const byIds = (ids) => users.filter((user) => ids.includes(user.id))
  const byProfile = (profile) => users.filter((user) => user.profile === profile)
  const recipients = []

  if (wanted.has('SUPERVISEUR')) {
    const selected = byIds(settings.supervisorIds)
    const supervisors = selected.length > 0 ? selected : byProfile(2)
    for (const user of supervisors.length > 0 ? supervisors : byProfile(3)) {
      recipients.push({ kind: 'SUPERVISEUR', userId: user.id, name: user.name, email: user.details?.email ?? '', phone: user.details?.phone ?? '' })
    }
  }
  if (wanted.has('RESPONSABLE_SECURITE')) {
    const selected = byIds(settings.securityManagerIds)
    const managers = selected.length > 0 ? selected : byProfile(3)
    for (const user of managers) {
      recipients.push({ kind: 'RESPONSABLE_SECURITE', userId: user.id, name: user.name, email: user.details?.email ?? '', phone: user.details?.phone ?? '' })
    }
  }
  if (wanted.has('DEVELOPPEMENT')) {
    recipients.push({ kind: 'DEVELOPPEMENT', name: 'Équipe de développement ARIA', email: env.alertDevEmail, phone: env.alertDevPhone })
  }

  // Un même compte ne reçoit qu'une fois le message (s'il est à la fois superviseur et responsable).
  const seen = new Set()
  return recipients.filter((recipient) => {
    const key = recipient.userId ? `USER:${recipient.userId}` : `${recipient.kind}:${recipient.name}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

async function postJson(url, options) {
  const response = await fetch(url, { ...options, signal: AbortSignal.timeout(10_000) })
  const payload = await response.json().catch(() => ({}))
  if (!response.ok) throw new Error(payload?.error?.message ?? payload?.message ?? `Erreur HTTP ${response.status}`)
  return payload
}

async function sendWhatsApp(address, message) {
  if (!env.whatsappToken || !env.whatsappPhoneNumberId) return { status: 'NON_CONFIGURE', error: 'WhatsApp Business Cloud n’est pas configuré (WHATSAPP_TOKEN / WHATSAPP_PHONE_NUMBER_ID).' }
  if (!address) return { status: 'NON_CONFIGURE', error: 'Aucun numéro de téléphone pour ce destinataire.' }
  const payload = await postJson(`https://graph.facebook.com/v21.0/${env.whatsappPhoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.whatsappToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      messaging_product: 'whatsapp',
      to: address.replace(/\D/g, ''),
      type: 'template',
      template: {
        name: env.whatsappTemplate,
        language: { code: env.whatsappTemplateLang },
        components: [{ type: 'body', parameters: [{ type: 'text', text: message.slice(0, 900) }] }],
      },
    }),
  })
  // Le message est accepté par WhatsApp : il reste « en attente » jusqu'à l'accusé de livraison
  // (webhook Meta). Sans accusé sous 2 minutes, le SMS de secours prend le relais.
  return { status: 'EN_ATTENTE', ref: payload?.messages?.[0]?.id ?? null }
}

async function sendSms(address, message) {
  if (!env.twilioAccountSid || !env.twilioAuthToken || !env.twilioFrom) return { status: 'NON_CONFIGURE', error: 'SMS Twilio n’est pas configuré (TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN / TWILIO_FROM).' }
  if (!address) return { status: 'NON_CONFIGURE', error: 'Aucun numéro de téléphone pour ce destinataire.' }
  const payload = await postJson(`https://api.twilio.com/2010-04-01/Accounts/${env.twilioAccountSid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${env.twilioAccountSid}:${env.twilioAuthToken}`).toString('base64')}`,
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ To: address, From: env.twilioFrom, Body: message.slice(0, 1500) }).toString(),
  })
  return { status: 'ENVOYE', ref: payload?.sid ?? null }
}

async function sendEmail(address, subject, text, html) {
  if (!env.smtpHost || !env.smtpUser || !env.smtpPassword) {
    return { status: 'NON_CONFIGURE', error: 'L’envoi SMTP n’est pas configuré (SMTP_HOST, SMTP_USER, SMTP_PASSWORD).' }
  }
  if (!address) return { status: 'NON_CONFIGURE', error: 'Aucune adresse e-mail pour ce destinataire.' }
  const transporter = nodemailer.createTransport({
    host: env.smtpHost,
    port: env.smtpPort,
    secure: env.smtpSecure,
    requireTLS: !env.smtpSecure,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    auth: { user: env.smtpUser, pass: env.smtpPassword },
  })
  const result = await transporter.sendMail({
    from: env.alertEmailFrom || env.smtpUser,
    to: address,
    subject,
    text,
    html,
  })
  return { status: 'ENVOYE', ref: result.messageId ?? null }
}

/**
 * Crée la trace Dashboard et tente les envois externes pour une alerte.
 * Renvoie les notifications créées et le nombre d'envois réellement tentés.
 */
export async function notifyAlert(alert, settings, { escalation = false, kinds, dashboardOnly = false } = {}) {
  const rule = RULE_BY_KEY.get(alert.rule)
  const targetKinds = kinds ?? (escalation ? ['SUPERVISEUR', 'RESPONSABLE_SECURITE'] : rule?.recipients ?? ['SUPERVISEUR'])
  const message = buildMessage(alert, settings, { escalation })
  const email = buildEmail(alert, settings, { escalation })
  const recipients = await resolveRecipients(alert, settings, targetKinds)
  const night = isNight(new Date(), settings)
  const logs = []

  const record = async (channel, recipient, result) => {
    const log = await prisma.notificationLog.create({
      data: {
        alertId: alert.id,
        rule: alert.rule,
        channel,
        recipientKind: recipient.kind,
        recipientName: recipient.name,
        recipientAddress: channel === 'EMAIL' ? recipient.email : recipient.phone,
        status: result.status,
        simulated: settings.simulationMode,
        providerRef: result.ref ?? null,
        error: result.error ?? null,
        payload: channel === 'EMAIL' ? email.subject : message,
        sentAt: ['ENVOYE', 'LIVRE', 'EN_ATTENTE'].includes(result.status) ? new Date() : null,
        deliveredAt: result.status === 'ENVOYE' || result.status === 'LIVRE' ? new Date() : null,
      },
    })
    logs.push(log)
    return log
  }

  // Dashboard : toute alerte y figure, même en simulation.
  await record('DASHBOARD', { kind: targetKinds[0] ?? 'SUPERVISEUR', name: 'Dashboard SECURITEC', email: '', phone: '' }, { status: 'LIVRE' })

  if (!dashboardOnly) {
    for (const recipient of recipients) {
      if (settings.simulationMode) {
        for (const channel of ['WHATSAPP', 'SMS', 'EMAIL']) {
          if (!settings.channels[channel]) continue
          await record(channel, recipient, { status: 'SIMULE', error: 'Mode simulation : aucun message envoyé.' })
        }
        continue
      }

      if (night && alert.severity === 'CRITIQUE') {
        // La nuit, seules les alertes critiques sortent, et uniquement par SMS.
        if (settings.channels.SMS && recipient.phone) {
          const result = await sendSms(recipient.phone, message).catch((error) => ({ status: 'ECHEC', error: error.message }))
          await record('SMS', recipient, result)
        }
        continue
      }

      let whatsappSent = false
      if (settings.channels.WHATSAPP && recipient.phone) {
        const result = await sendWhatsApp(recipient.phone, message).catch((error) => ({ status: 'ECHEC', error: error.message }))
        await record('WHATSAPP', recipient, result)
        whatsappSent = result.status === 'ENVOYE' || result.status === 'EN_ATTENTE'
      }
      // Secours immédiat si WhatsApp est indisponible ou échoue ; sinon le traitement différé bascule après le délai.
      if (!whatsappSent && settings.channels.SMS && recipient.phone) {
        const result = await sendSms(recipient.phone, message).catch((error) => ({ status: 'ECHEC', error: error.message }))
        await record('SMS', recipient, result)
      }
      if (settings.channels.EMAIL && recipient.email && (alert.severity === 'CRITIQUE' || alert.severity === 'MAJEUR')) {
        const result = await sendEmail(recipient.email, email.subject, email.text, email.html).catch((error) => ({ status: 'ECHEC', error: error.message }))
        await record('EMAIL', recipient, result)
      }
    }
  }

  const internalRecipients = [...new Map(recipients.filter((recipient) => recipient.userId).map((recipient) => [recipient.userId, recipient])).values()]
  if (internalRecipients.length > 0) {
    await prisma.notification.createMany({
      data: internalRecipients.map((recipient) => ({
        userId: recipient.userId,
        type: escalation ? 'ALERT_ESCALATION' : 'ALERT',
        title: escalation ? 'Relance d’alerte' : `[${SEVERITIES[alert.severity] ?? alert.severity}] ${ruleLabel(alert.rule)}`,
        body: `${alert.site?.name ?? 'Site'}${alert.post?.name ? ` · ${alert.post.name}` : ''}\n${clean(alert.title, 180)}\n${clean(alert.description, 320)}`,
        alertId: alert.id,
      })),
    })
    publishNotificationRefresh(internalRecipients.map((recipient) => recipient.userId))
  }

  await prisma.$transaction([
    prisma.alert.update({ where: { id: alert.id }, data: { lastNotifiedAt: new Date() } }),
    prisma.alertAction.create({
      data: {
        alertId: alert.id,
        type: escalation ? 'ESCALADE' : 'NOTIFICATION',
        message: dashboardOnly
          ? `Alerte visible dans le Dashboard : ${recipients.length} destinataire(s), envoi externe retenu par l’anti-spam.`
          : settings.simulationMode
          ? `Mode simulation : ${recipients.length} destinataire(s) ciblé(s), aucun message envoyé.`
          : `${recipients.length} destinataire(s) ciblé(s) (WhatsApp, SMS de secours et e-mail selon la configuration).`,
      },
    }),
  ])
  return logs
}

/** Relance WhatsApp restée sans livraison : bascule vers le SMS après le délai configuré. */
export async function processPendingDeliveries() {
  const settingsBySite = new Map()
  const pending = await prisma.notificationLog.findMany({
    where: { channel: 'WHATSAPP', status: 'EN_ATTENTE' },
    include: { alert: { include: { site: true, post: true } } },
    take: 100,
  })
  let fallbacks = 0
  for (const log of pending) {
    if (!log.alert) continue
    const settings = settingsBySite.get(log.alert.siteId) ?? (await loadEffectiveSettings(log.alert.siteId))
    settingsBySite.set(log.alert.siteId, settings)
    const deadline = new Date(log.createdAt).getTime() + settings.whatsappFallbackMinutes * 60_000
    if (Date.now() < deadline) continue

    await prisma.notificationLog.update({
      where: { id: log.id },
      data: { status: 'ECHEC', error: `Aucune livraison WhatsApp après ${settings.whatsappFallbackMinutes} minute(s).` },
    })
    if (!settings.channels.SMS || !log.recipientAddress) continue
    const message = buildMessage(log.alert, settings)
    const result = await sendSms(log.recipientAddress, message).catch((error) => ({ status: 'ECHEC', error: error.message }))
    await prisma.notificationLog.create({
      data: {
        alertId: log.alertId,
        rule: log.rule,
        channel: 'SMS',
        recipientKind: log.recipientKind,
        recipientName: log.recipientName,
        recipientAddress: log.recipientAddress,
        status: result.status,
        simulated: settings.simulationMode,
        providerRef: result.ref ?? null,
        error: result.error ?? null,
        payload: message,
        sentAt: result.status === 'ENVOYE' ? new Date() : null,
        deliveredAt: result.status === 'ENVOYE' ? new Date() : null,
      },
    })
    await prisma.alertAction.create({
      data: { alertId: log.alertId, type: 'RELANCE', message: 'WhatsApp non livré : bascule automatique vers le SMS.' },
    }).catch(() => {})
    fallbacks += 1
  }
  return fallbacks
}

function nightWindow(settings, now = new Date()) {
  const localNow = madagascarLocalDate(now)
  const endLocalDay = new Date(Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth(), localNow.getUTCDate()))
  let end = madagascarDateTimeToUtc(endLocalDay.getUTCFullYear(), endLocalDay.getUTCMonth(), endLocalDay.getUTCDate(), settings.dailyEmailHour)
  if (end > now) {
    endLocalDay.setUTCDate(endLocalDay.getUTCDate() - 1)
    end = madagascarDateTimeToUtc(endLocalDay.getUTCFullYear(), endLocalDay.getUTCMonth(), endLocalDay.getUTCDate(), settings.dailyEmailHour)
  }
  const startLocalDay = new Date(endLocalDay)
  startLocalDay.setUTCDate(startLocalDay.getUTCDate() - 1)
  const start = madagascarDateTimeToUtc(startLocalDay.getUTCFullYear(), startLocalDay.getUTCMonth(), startLocalDay.getUTCDate(), settings.nightStartHour)
  return { start, end }
}

/** Récapitulatif quotidien à l'heure configurée (07:00 par défaut) : anomalies de la nuit par site. */
export async function sendDailySummaries() {
  const now = new Date()
  const localNow = madagascarLocalDate(now)
  const dayKey = `${localNow.getUTCFullYear()}-${String(localNow.getUTCMonth() + 1).padStart(2, '0')}-${String(localNow.getUTCDate()).padStart(2, '0')}`
  const sites = await prisma.site.findMany({ where: { active: true }, select: { id: true, name: true } })
  let sent = 0
  for (const site of sites) {
    const settings = await loadEffectiveSettings(site.id)
    if (!settings.dailyEmailEnabled || localNow.getUTCHours() < settings.dailyEmailHour) continue
    const { start, end } = nightWindow(settings, now)
    const alerts = await prisma.alert.findMany({
      where: { siteId: site.id, detectedAt: { gte: start, lte: end } },
      orderBy: [{ severity: 'asc' }, { detectedAt: 'desc' }],
      include: { post: { select: { name: true } } },
      take: 200,
    })
    const dedupeKey = `daily:${site.id}:${dayKey}`
    if (await prisma.notificationLog.findFirst({ where: { dedupeKey: { startsWith: dedupeKey } }, select: { id: true } })) continue

    const recipients = [...new Set(settings.dailyEmailRecipients.map((address) => address.trim().toLowerCase()).filter(Boolean))]
    const lines = alerts.map((alert) => `- [${SEVERITIES[alert.severity]}] ${ruleLabel(alert.rule)} · ${alert.post?.name ?? 'site'} · ${formatDate(alert.detectedAt)} · ${alert.title} (${alert.status === 'RESOLUE' ? 'traitée' : alert.status === 'PRISE_EN_CHARGE' ? 'en cours' : 'en attente'})`)
    const body = [
      `Récapitulatif des anomalies détectées entre ${formatDate(start)} et ${formatDate(end)} — ${site.name}.`,
      '',
      alerts.length === 0 ? 'Aucune anomalie détectée pendant la nuit.' : `${alerts.length} anomalie(s) :`,
      ...lines,
      '',
      `Dashboard : ${env.appUrl}/sites/${site.id}/alertes`,
    ].join('\n')
    const critical = alerts.filter((alert) => alert.severity === 'CRITIQUE').length
    for (const [index, address] of recipients.entries()) {
      const recipientName = address
      const result = settings.simulationMode
        ? { status: 'SIMULE', error: 'Mode simulation : récapitulatif non envoyé.' }
        : await sendEmail(address, `[SECURITEC] Récapitulatif nuit — ${site.name} (${alerts.length} anomalie(s), ${critical} critique(s))`, body, `<pre style="font-family:Arial,sans-serif;white-space:pre-wrap">${body.replace(/[<>&]/g, (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[char]))}</pre>`).catch((error) => ({ status: 'ECHEC', error: error.message }))
      await prisma.notificationLog.create({
        data: {
          channel: 'EMAIL',
          recipientKind: 'RECAPITULATIF',
          recipientName,
          recipientAddress: address,
          status: result.status,
          simulated: settings.simulationMode,
          providerRef: result.ref ?? null,
          error: result.error ?? null,
          payload: body,
          dedupeKey: `${dedupeKey}:${index}`,
          sentAt: result.status === 'ENVOYE' ? new Date() : null,
          deliveredAt: result.status === 'ENVOYE' ? new Date() : null,
        },
      })
      sent += 1
    }
    // Aucun destinataire configuré : on garde tout de même une trace du récapitulatif.
    if (recipients.length === 0) {
      await prisma.notificationLog.create({
        data: { channel: 'EMAIL', recipientKind: 'RECAPITULATIF', recipientName: 'Aucun destinataire', recipientAddress: '', status: 'NON_CONFIGURE', error: 'Aucune adresse e-mail configurée pour ce site.', payload: body, dedupeKey },
      })
    }
  }
  return sent
}

/** Escalade des alertes critiques non prises en charge dans le délai configuré. */
export async function escalatePending() {
  const settingsCache = new Map()
  const candidates = await prisma.alert.findMany({
    where: { severity: 'CRITIQUE', status: 'NOUVELLE', escalatedAt: null },
    include: { site: true, post: true },
    take: 100,
  })
  let escalated = 0
  for (const alert of candidates) {
    const settings = settingsCache.get(alert.siteId) ?? (await loadEffectiveSettings(alert.siteId))
    settingsCache.set(alert.siteId, settings)
    if (Date.now() - alert.detectedAt.getTime() < settings.escalationMinutes * 60_000) continue
    await notifyAlert(alert, settings, { escalation: true })
    await prisma.alert.update({ where: { id: alert.id }, data: { escalatedAt: new Date() } })
    escalated += 1
  }
  return escalated
}

export const channelLabels = CHANNELS
export const deliveryLabels = DELIVERY_STATUSES
