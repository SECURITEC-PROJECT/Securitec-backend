import cors from 'cors'
import express from 'express'
import { env } from './config/env.js'
import { prisma } from './config/prisma.js'
import { authenticate } from './middleware/auth.js'
import { errorHandler, notFound } from './middleware/errors.js'
import { alertWebhookRouter, alertsRouter } from './routes/alerts.js'
import { authRouter } from './routes/auth.js'
import { dashboardRouter } from './routes/dashboard.js'
import { minutesRouter } from './routes/minutes.js'
import { notificationsRouter } from './routes/notifications.js'
import { permissionsRouter } from './routes/permissions.js'
import { planningRouter } from './routes/planning.js'
import { postsRouter } from './routes/posts.js'
import { reportsRouter } from './routes/reports.js'
import { rolesRouter } from './routes/roles.js'
import { sheetsRouter } from './routes/sheets.js'
import { sitesRouter } from './routes/sites.js'
import { usersRouter } from './routes/users.js'
import { googleSheetsSyncRouter, googleSheetsSyncSetupRouter } from './routes/googleSheetsSync.js'

export const app = express()

// Journal HTTP : ne pas consigner les corps, en-têtes ni paramètres qui peuvent contenir des secrets.
app.use((req, res, next) => {
  const startedAt = Date.now()
  res.on('finish', () => {
    const elapsedMs = Date.now() - startedAt
    const message = `[api] ${new Date().toISOString()} ${req.method} ${req.path} -> ${res.statusCode} (${elapsedMs} ms)`
    if (res.statusCode >= 500) console.error(message)
    else if (res.statusCode >= 400) console.warn(message)
    else console.log(message)
  })
  next()
})

const isLocalDevelopmentOrigin = (origin) => {
  try {
    const url = new URL(origin)
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
  } catch {
    return false
  }
}

app.use(cors({
  origin: (origin, callback) => callback(null, !origin || env.corsOrigins.includes(origin) || isLocalDevelopmentOrigin(origin)),
}))
app.use(express.json({
  limit: '12mb',
  verify: (req, _res, buffer) => {
    // Meta signe le corps brut des notifications de statut WhatsApp.
    req.rawBody = buffer
  },
}))

app.get('/api/health', async (_req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`
    res.json({ api: 'ok', database: 'ok' })
  } catch {
    res.status(503).json({ api: 'ok', database: 'unavailable' })
  }
})

// Public : la connexion. Tout le reste exige une session ; chaque route déclare ensuite la permission requise.
app.use('/api/auth', authRouter)
// Webhook public (jeton propre) : accusé de livraison WhatsApp.
app.use('/api/alerts/webhooks', alertWebhookRouter)
app.use('/api/google-sheets-sync', googleSheetsSyncRouter)
app.use('/api', authenticate)
app.use('/api/google-sheets-sync', googleSheetsSyncSetupRouter)
app.use('/api/permissions', permissionsRouter)
app.use('/api/roles', rolesRouter)
app.use('/api/dashboard', dashboardRouter)
app.use('/api/alerts', alertsRouter)
app.use('/api/reports', reportsRouter)
app.use('/api/notifications', notificationsRouter)
app.use('/api/admin/posts', postsRouter)
app.use('/api/planning', planningRouter)
app.use('/api/minutes', minutesRouter)
app.use('/api/sheets', sheetsRouter)
app.use('/api/users', usersRouter)
app.use('/api/sites', sitesRouter)
app.use(notFound)
app.use(errorHandler)
