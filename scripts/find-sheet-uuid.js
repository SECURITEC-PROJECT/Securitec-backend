import { prisma } from '../src/config/prisma.js'

const rows = await prisma.postSheet.findMany({
  where: {
    active: true,
    OR: [
      { name: { contains: 'test', mode: 'insensitive' } },
      { name: { contains: 'donnée', mode: 'insensitive' } },
    ],
  },
  select: { id: true, name: true, post: { select: { name: true } } },
  orderBy: { name: 'asc' },
})

for (const row of rows) console.log(`${row.id} | ${row.post.name} | ${row.name}`)
await prisma.$disconnect()
