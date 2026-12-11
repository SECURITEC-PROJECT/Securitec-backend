import { env } from './config/env.js'
import { HttpError } from './middleware/errors.js'

/**
 * Lecture d'un classeur Google Sheets importé dans une feuille de saisie.
 * - Avec GOOGLE_SHEETS_API_KEY : API Sheets v4 (liste des onglets et valeurs).
 * - Sans clé : le document doit être partagé en lecture (« Tout utilisateur disposant du lien ») ;
 *   on lit alors la page htmlview (noms des onglets) et l'export gviz (valeurs), sans identifiant.
 */

const TIMEOUT_MS = 15000
const API = 'https://sheets.googleapis.com/v4/spreadsheets'

/** Extrait l'identifiant d'un lien Google Sheets (ou accepte un identifiant seul). */
export function parseSpreadsheetId(input) {
  const text = typeof input === 'string' ? input.trim() : ''
  if (!text) throw new HttpError(400, 'Collez le lien du Google Sheets.')

  const fromPath = /\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/.exec(text)
  const id = fromPath ? fromPath[1] : /^[a-zA-Z0-9_-]{20,}$/.test(text) ? text : ''
  if (!id) throw new HttpError(400, "Ce lien ne mène pas à un Google Sheets. Utilisez le lien « Partager » du document.")
  return id
}

async function get(url, label) {
  let response
  try {
    response = await fetch(url, { headers: { 'user-agent': 'SECURITEC/1.0' }, signal: AbortSignal.timeout(TIMEOUT_MS) })
  } catch {
    throw new HttpError(502, 'Google Sheets ne répond pas. Réessayez dans un instant.')
  }
  if (response.ok) return response

  if (response.status === 401 || response.status === 403) {
    throw new HttpError(403, `${label} n'est pas accessible. Dans Google Sheets, partagez le document en lecture (« Tout utilisateur disposant du lien ») puis réessayez.`)
  }
  if (response.status === 404) throw new HttpError(404, `${label} est introuvable. Vérifiez le lien.`)
  throw new HttpError(502, `Impossible de lire ${label} (code ${response.status}).`)
}

/** Onglets du classeur : `[{ gid, title, hidden }]`. */
export async function listSpreadsheetTabs(spreadsheetId) {
  if (env.googleSheetsApiKey) {
    const url = `${API}/${spreadsheetId}?fields=sheets(properties(sheetId,title,index,hidden))&key=${encodeURIComponent(env.googleSheetsApiKey)}`
    const payload = await (await get(url, 'Le Google Sheets')).json().catch(() => null)
    const properties = payload?.sheets?.map((sheet) => sheet.properties).filter(Boolean)
    if (!properties) throw new HttpError(502, 'Réponse inattendue de Google Sheets.')
    return properties.map((tab) => ({ gid: String(tab.sheetId), title: String(tab.title ?? ''), hidden: tab.hidden === true })).filter((tab) => tab.title)
  }

  // Sans clé : la page htmlview contient la liste des onglets du document partagé.
  const response = await get(`https://docs.google.com/spreadsheets/d/${spreadsheetId}/htmlview`, 'Le Google Sheets')
  const html = await response.text()
  const tabs = []
  const pattern = /items\.push\(\{name:\s*"(.*?)",[^}]*?gid:\s*"(-?\d+)"/g
  for (const match of html.matchAll(pattern)) {
    const title = match[1]
      .replace(/\\"/g, '"')
      .replace(/\\x26/g, '&')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&amp;/g, '&')
    tabs.push({ gid: match[2], title, hidden: false })
  }
  if (tabs.length === 0) {
    throw new HttpError(403, "Aucun onglet n'a pu être lu. Partagez le Google Sheets en lecture (« Tout utilisateur disposant du lien ») puis réessayez.")
  }
  return tabs
}

/** Contenu d'un onglet, sous forme de lignes de cellules texte. */
export async function readSpreadsheetTab(spreadsheetId, tab) {
  if (env.googleSheetsApiKey) {
    const sheetName = String(tab.title).replaceAll("'", "''")
    const range = encodeURIComponent(`'${sheetName}'!A:ZZ`)
    const url = `${API}/${spreadsheetId}/values/${range}?majorDimension=ROWS&valueRenderOption=FORMATTED_VALUE&key=${encodeURIComponent(env.googleSheetsApiKey)}`
    const response = await get(url, `L'onglet « ${tab.title} »`)
    const payload = await response.json().catch(() => ({}))
    return (Array.isArray(payload.values) ? payload.values : []).map((row) => (Array.isArray(row) ? row.map((cell) => (cell == null ? '' : String(cell))) : []))
  }

  const url = `https://docs.google.com/spreadsheets/d/${spreadsheetId}/gviz/tq?tqx=out:csv&gid=${encodeURIComponent(tab.gid)}`
  const response = await get(url, `L'onglet « ${tab.title} »`)
  return parseCsv(await response.text())
}

/** Analyse un CSV (guillemets, virgules et retours à la ligne inclus). */
export function parseCsv(text) {
  const input = text.replace(/^\uFEFF/, '')
  const rows = []
  let row = []
  let field = ''
  let quoted = false

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index]
    if (quoted) {
      if (char === '"') {
        if (input[index + 1] === '"') {
          field += '"'
          index += 1
        } else {
          quoted = false
        }
      } else {
        field += char
      }
    } else if (char === '"') {
      quoted = true
    } else if (char === ',') {
      row.push(field)
      field = ''
    } else if (char === '\n') {
      row.push(field)
      rows.push(row)
      row = []
      field = ''
    } else if (char !== '\r') {
      field += char
    }
  }
  if (field || row.length > 0) {
    row.push(field)
    rows.push(row)
  }

  // Un export gviz se termine parfois par des lignes vides : elles ne sont pas des données.
  while (rows.length > 0 && rows[rows.length - 1].every((cell) => !cell.trim())) rows.pop()
  return rows
}
