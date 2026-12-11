import { app } from './app.js'
import { env } from './config/env.js'
import { startAlertScheduler } from './alerts/scheduler.js'

app.listen(env.port, () => {
  console.log(`API SECURITEC démarrée sur http://localhost:${env.port}/api`)
  // Surveillance automatique des anomalies (scan toutes les 5 minutes, secours SMS, escalade, récapitulatif).
  startAlertScheduler()
})
