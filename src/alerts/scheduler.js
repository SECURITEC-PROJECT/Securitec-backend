import { runAlertScan } from './engine.js'
import { escalatePending, processPendingDeliveries, sendDailySummaries } from './notify.js'

/**
 * Planificateur du moteur d'alertes :
 * - détection des anomalies toutes les 5 minutes ;
 * - bascule WhatsApp → SMS pour les messages sans livraison ;
 * - escalade des alertes critiques non prises en charge après 15 minutes ;
 * - récapitulatifs quotidiens à l'heure configurée pour chaque site (heure de Madagascar, UTC+3).
 * Une seule instance de planificateur est démarrée par processus (voir server.js).
 */

const SCAN_INTERVAL = 5 * 60_000
const FALLBACK_INTERVAL = 30_000
const ESCALATION_INTERVAL = 60_000
const SUMMARY_INTERVAL = 60_000

let started = false

const safely = (label, task) => {
  Promise.resolve()
    .then(task)
    .catch((error) => console.error(`[alertes] ${label} :`, error.message))
}

export function startAlertScheduler() {
  if (started) return
  started = true

  safely('scan initial', () => runAlertScan({ trigger: 'démarrage' }))

  setInterval(() => safely('scan périodique', () => runAlertScan({ trigger: 'planifié' })), SCAN_INTERVAL).unref()
  setInterval(() => safely('secours SMS', processPendingDeliveries), FALLBACK_INTERVAL).unref()
  setInterval(() => safely('escalade', escalatePending), ESCALATION_INTERVAL).unref()
  setInterval(() => safely('récapitulatif quotidien', sendDailySummaries), SUMMARY_INTERVAL).unref()

  console.log('[alertes] Surveillance automatique démarrée (scan toutes les 5 minutes).')
}
