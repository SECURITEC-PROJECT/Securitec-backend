/**
 * Analyse des données de saisie pour le tableau de bord de supervision.
 *
 * Les événements et les anomalies sont déduits des feuilles de saisie : aucune donnée n'est inventée.
 * Le classement reste volontairement tolérant (libellés accentués, majuscules, espaces) car les
 * cahiers sont souvent importés depuis des tableurs dont les en-têtes sont saisis librement.
 */

export const EVENT_TYPES = {
  PRISE_POSTE: 'Prise de poste',
  RONDE: 'Ronde',
  INCIDENT: 'Incident',
  VISITEUR: 'Visiteur',
  VEHICULE: 'Véhicule',
  FIN_POSTE: 'Fin de poste',
  AUTRE: 'Autre événement',
}

export const SEVERITIES = {
  INFO: 'Info',
  MINEUR: 'Mineur',
  MAJEUR: 'Majeur',
  CRITIQUE: 'Critique',
}

export const ANOMALY_STATUSES = {
  NOUVELLE: 'Nouvelle',
  PRISE_EN_CHARGE: 'Prise en charge',
  RESOLUE: 'Résolue',
}

/** Minuscules, sans accents, espaces normalisés : comparaison des en-têtes et des contenus. */
export const normalize = (value) =>
  String(value ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim()

const nonEmpty = (value) => (value === null || value === undefined ? '' : String(value).trim())

/** Valeur de la première colonne dont le libellé correspond à l'une des expressions. */
export function valueFor(columns, values, patterns) {
  for (const pattern of patterns) {
    for (const column of columns) {
      if (column.type === 'ACTION') continue
      if (pattern.test(normalize(column.label))) {
        const value = nonEmpty(values?.[column.id])
        if (value) return value
      }
    }
  }
  return ''
}

/** Libellé de la colonne correspondant à l'une des expressions, ou undefined. */
export function columnFor(columns, patterns) {
  for (const pattern of patterns) {
    const column = columns.find((candidate) => candidate.type !== 'ACTION' && pattern.test(normalize(candidate.label)))
    if (column) return column
  }
  return undefined
}

const DATE_RE = /(?:^|[^\d])(?:(\d{4})[/.-](\d{1,2})[/.-](\d{1,2})|(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4}))(?:[^\d]|$)/
const TIME_RE = /(\d{1,2})\s*(?:h|:)\s*(\d{2})(?:\s*:\s*\d{2})?/

const validDate = (year, month, day) => {
  if (!Number.isFinite(year) || !Number.isFinite(month) || !Number.isFinite(day)) return null
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  return { year: year < 100 ? 2000 + year : year, month, day }
}

/** Reconnaît « 24/10/24 », « 21/10/2024 », « 2024-10-21 », « 2024/10/21 » (la première date du texte). */
export function parseDateText(text) {
  const match = DATE_RE.exec(nonEmpty(text))
  if (!match) return null
  if (match[1]) return validDate(Number(match[1]), Number(match[2]), Number(match[3]))
  return validDate(Number(match[6]), Number(match[5]), Number(match[4]))
}

/** Reconnaît « 18h55 », « 18:55 », « 8 h 5 » (la première heure du texte). */
export function parseTimeText(text) {
  const match = TIME_RE.exec(nonEmpty(text))
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  return hours < 24 && minutes < 60 ? { hours, minutes } : null
}

/**
 * Date et heure de l'événement. Les cahiers importés contiennent souvent la date et l'heure dans
 * des colonnes texte : elles sont conservées en heure locale du serveur, comme le reste de l'application.
 */
export function parseOccurredAt(dateText, timeText, fallback) {
  const date = parseDateText(dateText)
  const time = parseTimeText(timeText)
  if (!date) {
    if (!time || !fallback) return fallback ?? new Date()
    const base = new Date(fallback)
    base.setHours(time.hours, time.minutes, 0, 0)
    return base
  }
  return new Date(date.year, date.month - 1, date.day, time?.hours ?? 0, time?.minutes ?? 0, 0, 0)
}

function joinedValues(columns, values, limit = 6) {
  return columns
    .filter((column) => column.type !== 'ACTION')
    .map((column) => nonEmpty(values?.[column.id]))
    .filter(Boolean)
    .slice(0, limit)
    .join(' · ')
}

/** Type d'événement déduit du nom de la feuille, puis du contenu de la ligne. */
export function classifyEvent(sheetName, columns, values) {
  const text = normalize(`${sheetName} ${joinedValues(columns, values, 12)}`)

  if (/anomal|incident|accident|panne|intrusion|incendie|sinistre|bless|agression|vol\b|degat/.test(text)) return 'INCIDENT'
  if (/ronde|rondier|tournee|patrouille/.test(text)) return 'RONDE'
  if (/fin de poste|fin poste|depart de poste|quitte son poste|rel[eè]ve/.test(text) && /fin|depart|sortie|quitte/.test(normalize(sheetName))) return 'FIN_POSTE'
  if (/prise de poste|prise poste|arrivee|arrive au poste|consigne de poste/.test(text)) return 'PRISE_POSTE'
  if (/fin de poste|fin poste|depart de poste|quitte son poste/.test(text)) return 'FIN_POSTE'
  if (/visiteur|visite|permis|cin\b|carte grise|personne|particulier|employe|mouvement de personnel/.test(text)) return 'VISITEUR'
  if (/vehicule|vhl|velo|moto|camion|transport|pesee|tracteur|chauffeur|conducteur/.test(text)) return 'VEHICULE'
  return 'AUTRE'
}

/** Description lisible : les colonnes d'observation sont privilégiées, sinon les premières valeurs. */
export function describeEvent(columns, values) {
  const preferred = valueFor(columns, values, [
    /observation|observation\./,
    /mouvement/,
    /evenement/,
    /description/,
    /anomalie|incident|constat/,
    /nature/,
    /consigne|motif|objet|detail|remarque/,
    /designation/,
  ])
  const extra = valueFor(columns, values, [/complement|suite|mesure/])
  const text = [preferred, extra].filter(Boolean).join(' — ')
  return (text || joinedValues(columns, values, 3) || 'Événement enregistré').slice(0, 400)
}

/** Agent associé à la ligne : colonne d'agent, puis auteur de la saisie, puis nom/prénom. */
export function eventAgent(row, columns) {
  const fromColumn = valueFor(columns, row.values, [/agent|aps|auteur|operateur|vigile|gardien|chauffeur|conducteur/])
  if (fromColumn) return fromColumn.slice(0, 160)
  if (row.author?.name) return row.author.name
  return valueFor(columns, row.values, [/nom.*prenom|prenom.*nom|nom|prenom/]).slice(0, 160)
}

/** Une ligne de feuille devient un événement prêt pour le fil d'activité et les rapports. */
export function toEvent(row) {
  const { sheet } = row
  const columns = sheet.columns ?? []
  const dateText = valueFor(columns, row.values, [/date/, /journee/, /jour\b/])
  const timeText = valueFor(columns, row.values, [/heure/, /horaire/, /^h\.?e$/, /^h\.?s$/, /^hp$/, /arrivee/, /entree/])
  const occurredAt = parseOccurredAt(dateText, timeText, row.createdAt)
  const agent = eventAgent(row, columns)
  return {
    id: row.id,
    type: classifyEvent(sheet.name, columns, row.values),
    typeLabel: EVENT_TYPES[classifyEvent(sheet.name, columns, row.values)],
    description: describeEvent(columns, row.values),
    postId: sheet.post.id,
    postName: sheet.post.name,
    sheetId: sheet.id,
    sheetName: sheet.name,
    agent: agent || null,
    agentId: row.author?.id ?? null,
    occurredAt: occurredAt.toISOString(),
    createdAt: row.createdAt.toISOString(),
    source: row.sourceSheetName ?? null,
    rowNumber: row.sourceRowIndex ?? null,
  }
}

/** Une feuille est un cahier d'anomalies si son nom ou ses colonnes le disent explicitement. */
export function isAnomalySheet(sheet) {
  if (/anomal|incident/.test(normalize(sheet.name))) return true
  const labels = (sheet.columns ?? []).map((column) => normalize(column.label))
  return labels.some((label) => /anomal|incident/.test(label)) && labels.some((label) => /nature|gravite|severite|niveau/.test(label))
}

/** Gravité déduite de la nature et de la description, ou saisie explicitement dans une colonne. */
export function severityFor(nature, description) {
  const text = normalize(`${nature} ${description}`)
  const explicit = /^(info|information)$/.test(normalize(nature))
    ? 'INFO'
    : /^(mineur|mineure)$/.test(normalize(nature))
      ? 'MINEUR'
      : /^(majeur|majeure)$/.test(normalize(nature))
        ? 'MAJEUR'
        : /^(critique|critique\s*!)$/.test(normalize(nature))
          ? 'CRITIQUE'
          : null
  if (explicit) return explicit
  if (/critique|accident|bless|agression|intrusion|incendie|sinistre|arme|danger grave|grave|vol\b|effraction/.test(text)) return 'CRITIQUE'
  if (/majeur|ecart|fuel|panne|fuite|degat|casse|bris|dysfonctionnement|defaut|court-circuit|court circuit|electri/.test(text)) return 'MAJEUR'
  if (/info|information|rappel|consigne/.test(text)) return 'INFO'
  return 'MINEUR'
}

/** Champs d'une anomalie extraits d'une ligne de cahier. */
export function anomalyFromRow(row) {
  const { sheet } = row
  const columns = sheet.columns ?? []
  const nature = valueFor(columns, row.values, [/nature|type|gravite|severite|niveau|categorie/])
  const description = valueFor(columns, row.values, [/anomalie|description|constat|fait|incident|probleme/]) || describeEvent(columns, row.values)
  const location = valueFor(columns, row.values, [/poste|lieu|zone|localisation|emplacement|secteur/]) || sheet.post.name
  const measure = valueFor(columns, row.values, [/mesure|action|suite|traitement|decision|resolution/])
  const dateText = valueFor(columns, row.values, [/date/, /journee/, /jour\b/])
  const timeText = valueFor(columns, row.values, [/heure/, /horaire/])
  const responsibleName = valueFor(columns, row.values, [/responsable|agent|aps|auteur/])
  return {
    siteId: sheet.post.siteId,
    postId: sheet.post.id,
    sheetId: sheet.id,
    rowId: row.id,
    description: description.slice(0, 2000),
    nature: nature.slice(0, 200),
    location: location.slice(0, 240),
    measure: measure.slice(0, 2000),
    severity: severityFor(nature, description),
    occurredAt: parseOccurredAt(dateText, timeText, row.createdAt),
    responsibleName: responsibleName ? responsibleName.slice(0, 255) : null,
  }
}
