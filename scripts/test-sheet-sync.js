import 'dotenv/config'

const id = '477121cc-f04f-4a77-b38a-e2bb2468d6c3'
const response = await fetch(`http://localhost:5000/api/google-sheets-sync/${id}/sheet`, {
  headers: { 'x-securitec-sync-key': process.env.GOOGLE_SHEETS_SYNC_KEY },
})
console.log(response.status)
console.log(await response.text())
