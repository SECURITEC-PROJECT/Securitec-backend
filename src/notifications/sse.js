const clients = new Map()

export function subscribeNotifications(req, res, userId) {
  res.status(200)
  res.setHeader('Content-Type', 'text/event-stream')
  res.setHeader('Cache-Control', 'no-cache, no-transform')
  res.setHeader('Connection', 'keep-alive')
  res.flushHeaders?.()

  const set = clients.get(userId) ?? new Set()
  set.add(res)
  clients.set(userId, set)
  res.write(': connected\n\n')

  const heartbeat = setInterval(() => res.write(': keep-alive\n\n'), 25_000)
  req.on('close', () => {
    clearInterval(heartbeat)
    set.delete(res)
    if (set.size === 0) clients.delete(userId)
  })
}

export function publishNotificationRefresh(userIds) {
  const unique = new Set(userIds.filter(Boolean))
  for (const userId of unique) {
    for (const res of clients.get(userId) ?? []) {
      res.write(`event: notifications\ndata: ${JSON.stringify({ refreshedAt: new Date().toISOString() })}\n\n`)
    }
  }
}
