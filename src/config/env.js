import 'dotenv/config'

export const env = {
  port: Number(process.env.PORT || 5000),
  databaseUrl: process.env.DATABASE_URL,
  jwtSecret: process.env.JWT_SECRET,
  corsOrigins: (process.env.CORS_ORIGINS || 'http://localhost:5173')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean),
  /** Facultatif : clé API Google Sheets (import des feuilles de saisie). Sans elle, seuls les documents partagés en lecture sont importables. */
  googleSheetsApiKey: process.env.GOOGLE_SHEETS_API_KEY?.trim() || '',
  /** Jeton séparé utilisé uniquement par Apps Script pour synchroniser les modifications. */
  googleSheetsSyncKey: process.env.GOOGLE_SHEETS_SYNC_KEY?.trim() || '',

  // ---------------------------------------------------------------------------------------- Alertes automatiques
  /** Adresse publique de l'application : sert à construire les liens de prise en charge dans les messages. */
  appUrl: (process.env.APP_URL || env_corsOrigin()).replace(/\/$/, ''),
  /** WhatsApp Business Cloud (canal principal). Sans jeton, les envois sont journalisés comme non configurés. */
  whatsappToken: process.env.WHATSAPP_TOKEN?.trim() || '',
  whatsappPhoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID?.trim() || '',
  whatsappTemplate: process.env.WHATSAPP_TEMPLATE?.trim() || 'alerte_securitec',
  whatsappTemplateLang: process.env.WHATSAPP_TEMPLATE_LANG?.trim() || 'fr',
  /** Jeton attendu sur le webhook de statut WhatsApp (Meta), pour confirmer la livraison. */
  whatsappWebhookToken: process.env.WHATSAPP_WEBHOOK_TOKEN?.trim() || '',
  /** Secret d'application Meta utilisé pour vérifier la signature des webhooks entrants. */
  whatsappAppSecret: process.env.WHATSAPP_APP_SECRET?.trim() || '',
  /** SMS de secours (Twilio). */
  twilioAccountSid: process.env.TWILIO_ACCOUNT_SID?.trim() || '',
  twilioAuthToken: process.env.TWILIO_AUTH_TOKEN?.trim() || '',
  twilioFrom: process.env.TWILIO_FROM?.trim() || '',
  /** Récapitulatif quotidien et alertes par serveur SMTP. */
  smtpHost: process.env.SMTP_HOST?.trim() || '',
  smtpPort: Number(process.env.SMTP_PORT || 587),
  smtpSecure: process.env.SMTP_SECURE?.trim().toLowerCase() === 'true',
  smtpUser: process.env.SMTP_USER?.trim() || '',
  smtpPassword: process.env.SMTP_PASSWORD?.trim() || '',
  alertEmailFrom: process.env.ALERT_EMAIL_FROM?.trim() || process.env.SMTP_USER?.trim() || 'alertes@securitec.app',
  /** Destinataire des rejets d'importation (équipe de développement ARIA). */
  alertDevEmail: process.env.ALERT_DEV_EMAIL?.trim() || '',
  alertDevPhone: process.env.ALERT_DEV_PHONE?.trim() || ''
}

/** Première origine autorisée (souvent l'adresse du frontend) comme adresse par défaut de l'application. */
function env_corsOrigin() {
  return (process.env.CORS_ORIGINS || 'http://localhost:5173').split(',')[0].trim() || 'http://localhost:5173'
}

if (!env.databaseUrl) throw new Error('DATABASE_URL est absent du fichier .env.')
if (!env.jwtSecret || Buffer.byteLength(env.jwtSecret) < 32) throw new Error('JWT_SECRET doit contenir au moins 32 caractères.')
