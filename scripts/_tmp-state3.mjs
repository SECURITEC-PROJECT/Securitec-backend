import { prisma } from '../src/config/prisma.js'

const id = '471a32b7-bbb7-4846-8084-aacfa753fe0b'
const rows = await prisma.sheetRow.findMany({ where: { sheetId: id }, orderBy: [{ sourceRowIndex: 'asc' }, { createdAt: 'asc' }] })
const byIndex = new Map()
for (const r of rows) {
  const k = r.sourceRowIndex == null ? 'null' : `${r.sourceRowIndex}`
  byIndex.set(k, [...(byIndex.get(k) ?? []), r])
}
const dups = [...byIndex.entries()].filter(([, list]) => list.length > 1)
console.log(`total=${rows.length} index distincts=${byIndex.size} doublonsIndex=${dups.length}`)
console.log('doublons exemples:', dups.slice(0, 5).map(([k, l]) => `${k} x${l.length} (${l.map((r) => new Date(r.createdAt).toISOString()).join(' / ')})`).join(' | '))
console.log('index min/max:', rows[0]?.sourceRowIndex, rows[rows.length - 1]?.sourceRowIndex)
await prisma.$disconnect()
