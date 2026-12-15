import { prisma } from '../config/prisma.js'

/**
 * Référentiel du moteur d'alertes : règles, seuils par défaut, canaux et fusion des réglages.
 * Les valeurs ci-dessous reprennent le cahier des charges ; elles restent modifiables dans l'administration.
 */

export const RULES = [
  {
    key: 'POSTE_NON_PRIS',
    label: 'Poste non pris',
    severity: 'CRITIQUE',
    recipients: ['SUPERVISEUR'],
    delayKey: 'posteNonPrisMinutes',
    delayDefault: 15,
    description: 'Aucune prise de poste 15 minutes après le début de la vacation.',
  },
  {
    key: 'RONDE_MANQUEE',
    label: 'Ronde manquée',
    severity: 'MAJEUR',
    recipients: ['SUPERVISEUR'],
    delayKey: 'rondeManqueeMinutes',
    delayDefault: 20,
    description: 'Une ronde prévue n’a pas été saisie 20 minutes après l’horaire prévu.',
  },
  {
    key: 'SILENCE_POSTE',
    label: 'Silence du poste',
    severity: 'MAJEUR',
    recipients: ['SUPERVISEUR'],
    delayKey: 'silencePosteMinutes',
    delayDefault: 120,
    description: 'Aucune saisie depuis 2 heures sur un poste actif.',
  },
  {
    key: 'INCIDENT_CRITIQUE',
    label: 'Incident critique',
    severity: 'CRITIQUE',
    recipients: ['SUPERVISEUR', 'RESPONSABLE_SECURITE'],
    delayKey: null,
    delayDefault: 0,
    description: 'Une ligne enregistrée correspond à un incident de gravité critique.',
  },
  {
    key: 'MOTS_CLES_SENSIBLES',
    label: 'Mots-clés sensibles',
    severity: 'CRITIQUE',
    recipients: ['SUPERVISEUR', 'RESPONSABLE_SECURITE'],
    delayKey: null,
    delayDefault: 0,
    description: 'Une description contient un mot-clé sensible (intrusion, vol, agression, incendie, blessé).',
  },
  {
    key: 'FIN_POSTE_ABSENTE',
    label: 'Fin de poste absente',
    severity: 'MINEUR',
    recipients: ['SUPERVISEUR'],
    delayKey: 'finPosteMinutes',
    delayDefault: 30,
    description: 'Aucune fin de poste enregistrée 30 minutes après la fin de la vacation.',
  },
  {
    key: 'REJETS_IMPORT',
    label: 'Rejets d’importation',
    severity: 'MINEUR',
    recipients: ['DEVELOPPEMENT'],
    delayKey: null,
    delayDefault: 0,
    description: 'Plus de 5 lignes rejetées sur un même poste pendant 24 heures.',
  },
]

export const RULE_KEYS = RULES.map((rule) => rule.key)
export const RULE_BY_KEY = new Map(RULES.map((rule) => [rule.key, rule]))

export const SEVERITIES = { INFO: 'Info', MINEUR: 'Mineur', MAJEUR: 'Majeur', CRITIQUE: 'Critique' }
export const SEVERITY_ORDER = { CRITIQUE: 0, MAJEUR: 1, MINEUR: 2, INFO: 3 }
export const ALERT_STATUSES = { NOUVELLE: 'Nouvelle', PRISE_EN_CHARGE: 'Prise en charge', RESOLUE: 'Résolue' }
export const CHANNELS = { WHATSAPP: 'WhatsApp', SMS: 'SMS', EMAIL: 'E-mail', DASHBOARD: 'Dashboard' }
export const DELIVERY_STATUSES = {
  EN_ATTENTE: 'En attente',
  ENVOYE: 'Envoyé',
  LIVRE: 'Livré',
  ECHEC: 'Échec',
  SIMULE: 'Simulé',
  NON_CONFIGURE: 'Non configuré',
}
export const RECIPIENT_KINDS = {
  SUPERVISEUR: 'Superviseur',
  RESPONSABLE_SECURITE: 'Responsable SECURITEC',
  DEVELOPPEMENT: 'Équipe de développement ARIA',
  RECAPITULATIF: 'Récapitulatif quotidien',
}

export const DEFAULT_RULES_ENABLED = Object.fromEntries(RULES.map((rule) => [rule.key, true]))

export const DEFAULT_THRESHOLDS = {
  posteNonPrisMinutes: 15,
  rondeManqueeMinutes: 20,
  silencePosteMinutes: 120,
  finPosteMinutes: 30,
  rejetsSeuil: 5,
  rejetsPeriodeHeures: 24,
  motsCles: ['intrusion', 'vol', 'agression', 'incendie', 'blessé'],
}

export const DEFAULT_CHANNELS = { WHATSAPP: true, SMS: true, EMAIL: true, DASHBOARD: true }

/** Heures de ronde attendues, faute de planning de rondes dédié dans l'application. Modifiable par site. */
export const DEFAULT_ROUND_TIMES = ['00:00', '04:00', '08:00', '12:00', '16:00', '20:00']

const clampInt = (value, fallback, min, max) => {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.round(number)))
}

const objectValue = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {})

const mergeObjects = (...values) => Object.assign({}, ...values.map(objectValue))

/** Réglages globaux, créés à la demande avec les valeurs du cahier des charges. */
export async function loadGlobalSettings() {
  const settings = await prisma.alertSettings.upsert({
    where: { id: 'default' },
    create: {
      id: 'default',
      simulationMode: true,
      rulesEnabled: DEFAULT_RULES_ENABLED,
      thresholds: DEFAULT_THRESHOLDS,
      channels: DEFAULT_CHANNELS,
    },
    update: {},
  })
  return settings
}

/** Réglages effectifs d'un site : valeurs globales remplacées par les réglages du site. */
export async function loadEffectiveSettings(siteId) {
  const [global, site] = await Promise.all([
    loadGlobalSettings(),
    siteId
      ? prisma.siteAlertSettings.findUnique({ where: { siteId } })
      : Promise.resolve(null),
  ])
  const thresholds = mergeObjects(DEFAULT_THRESHOLDS, global.thresholds, site?.thresholds)
  const roundTimes = Array.isArray(site?.roundTimes) && site.roundTimes.length > 0 ? site.roundTimes : DEFAULT_ROUND_TIMES
  return {
    global,
    site,
    simulationMode: site?.simulationMode ?? global.simulationMode,
    rulesEnabled: { ...DEFAULT_RULES_ENABLED, ...objectValue(global.rulesEnabled), ...objectValue(site?.enabledRules) },
    thresholds: {
      posteNonPrisMinutes: clampInt(thresholds.posteNonPrisMinutes, 15, 1, 1440),
      rondeManqueeMinutes: clampInt(thresholds.rondeManqueeMinutes, 20, 1, 1440),
      silencePosteMinutes: clampInt(thresholds.silencePosteMinutes, 120, 5, 2880),
      finPosteMinutes: clampInt(thresholds.finPosteMinutes, 30, 1, 1440),
      rejetsSeuil: clampInt(thresholds.rejetsSeuil, 5, 1, 1000),
      rejetsPeriodeHeures: clampInt(thresholds.rejetsPeriodeHeures, 24, 1, 168),
      motsCles: (Array.isArray(thresholds.motsCles) ? thresholds.motsCles : DEFAULT_THRESHOLDS.motsCles)
        .map((word) => String(word).trim())
        .filter(Boolean)
        .slice(0, 30),
    },
    channels: { ...DEFAULT_CHANNELS, ...objectValue(global.channels), ...objectValue(site?.channels) },
    supervisorIds: Array.isArray(site?.supervisorIds) ? site.supervisorIds : [],
    securityManagerIds: Array.isArray(site?.securityManagerIds) ? site.securityManagerIds : [],
    roundTimes: roundTimes.filter((time) => /^\d{2}:\d{2}$/.test(String(time))).slice(0, 48),
    dailyEmailEnabled: site?.dailyEmailEnabled ?? global.dailyEmailEnabled,
    inheritedDailyEmailEnabled: site?.dailyEmailEnabled === null || site?.dailyEmailEnabled === undefined,
    dailyEmailHour: clampInt(site?.dailyEmailHour ?? global.dailyEmailHour, 7, 0, 23),
    inheritedDailyEmailHour: site?.dailyEmailHour === null || site?.dailyEmailHour === undefined,
    dailyEmailRecipients: Array.isArray(site?.dailyEmailRecipients)
      ? site.dailyEmailRecipients.filter((address) => typeof address === 'string')
      : [],
    nightStartHour: clampInt(global.nightStartHour, 22, 0, 23),
    nightEndHour: clampInt(global.nightEndHour, 6, 0, 23),
    whatsappFallbackMinutes: clampInt(global.whatsappFallbackMinutes, 2, 1, 60),
    antiSpamMinutes: clampInt(global.antiSpamMinutes, 30, 1, 1440),
    escalationMinutes: clampInt(global.escalationMinutes, 15, 1, 1440),
  }
}

/** Validation des seuils envoyés par l'administration (valeurs absentes = valeur actuelle conservée). */
export function normalizeThresholds(input, current) {
  const source = objectValue(input)
  const result = { ...current }
  for (const key of ['posteNonPrisMinutes', 'rondeManqueeMinutes', 'silencePosteMinutes', 'finPosteMinutes', 'rejetsSeuil', 'rejetsPeriodeHeures']) {
    if (source[key] !== undefined) result[key] = clampInt(source[key], current[key], 1, key === 'rejetsPeriodeHeures' ? 168 : 2880)
  }
  if (source.motsCles !== undefined) {
    if (!Array.isArray(source.motsCles)) throw new Error('La liste des mots-clés est invalide.')
    result.motsCles = source.motsCles.map((word) => String(word).trim().toLowerCase()).filter(Boolean).slice(0, 30)
  }
  return result
}

export { clampInt }
