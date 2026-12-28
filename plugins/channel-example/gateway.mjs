import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'

// Loopback-only example. An authenticated gateway operator simulates a native
// card click using the terminal. Browser callbacks never choose the sender.
const encodedKey = process.env.SHILOH_CHANNEL_EXAMPLE_KEY ?? ''
if (!/^[A-Za-z0-9_-]{43}$/u.test(encodedKey)) throw new Error('Set SHILOH_CHANNEL_EXAMPLE_KEY')
const key = Buffer.from(encodedKey,'base64url')
if (key.toString('base64url') !== encodedKey) throw new Error('Invalid signing key')
const hub = new URL(process.env.SHILOH_CHANNEL_EXAMPLE_HUB ?? 'http://127.0.0.1:3000')
if (hub.username || hub.password || hub.search || hub.hash || hub.pathname !== '/' ||
    !(hub.protocol === 'https:' || hub.protocol === 'http:' && ['127.0.0.1','[::1]'].includes(hub.hostname))) {
  throw new Error('Invalid Hub address')
}
const callback = new URL('/channel/v1/channel-example/action',hub)
const port = Number(process.env.SHILOH_CHANNEL_EXAMPLE_PORT ?? 4100)
const cards = new Map()
const auth = Buffer.from('Bearer '+encodedKey)

async function sendAction(messageId, decision) {
  const saved = cards.get(messageId)
  if (!saved || saved.expires <= Date.now()) return 404
  const {address, tickets} = saved
  const ticket = tickets[decision === 'approve' ? 0 : 1]
  const body = JSON.stringify({kind:'action',address,senderId:address.conversationId,messageId:randomUUID(),
    sourceMessageId:messageId,ticket,forwarded:false})
  const timestamp = String(Date.now())
  const signature = createHmac('sha256',key).update('shiloh:channel-callback:v1\nchannel-example\n')
    .update(timestamp).update('\n').update(body).digest('base64url')
  const response = await fetch(callback,{method:'POST',body,redirect:'error',signal:AbortSignal.timeout(5000),headers:{
    'content-type':'application/json','x-shiloh-channel-timestamp':timestamp,'x-shiloh-channel-signature':signature,
  }})
  await response.body?.cancel()
  if (response.ok) cards.delete(messageId)
  return response.status
}

const server = createServer(async (req,res) => {
  res.setHeader('cache-control','no-store')
  try {
    const supplied = Buffer.from(req.headers.authorization ?? '')
    if (req.method !== 'POST' || req.headers.origin || req.headers.cookie ||
        supplied.length !== auth.length || !timingSafeEqual(supplied,auth)) return res.writeHead(403).end()
    if (req.url !== '/delivery') return res.writeHead(404).end()
    const parts = []
    let bytes = 0
    for await (const chunk of req) {
      bytes += chunk.length
      if (bytes > 4096) return res.writeHead(413).end()
      parts.push(chunk)
    }
    const {address,message} = JSON.parse(Buffer.concat(parts).toString('utf8'))
    const card = message?.card
    if (address?.kind !== 'direct' || typeof address.accountId !== 'string' || typeof address.conversationId !== 'string' ||
        message.kind !== 'card' || !Array.isArray(card?.actions) || card.actions.length !== 2 ||
        card.actions.some(action=>typeof action?.ticket !== 'string' || action.ticket.length > 1024)) return res.writeHead(400).end()
    for (const [id,saved] of cards) if (saved.expires <= Date.now()) cards.delete(id)
    if (cards.size >= 64) return res.writeHead(503).end()
    const messageId = randomUUID()
    cards.set(messageId,{address,tickets:card.actions.map(action=>action.ticket),expires:Date.now()+300_000})
    console.log('Approval card received. Type "approve '+messageId+'" or "reject '+messageId+'".')
    res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify({messageId}))
  } catch { res.writeHead(400).end() }
})
server.listen(port,'127.0.0.1',()=>console.log('Example channel listening on loopback port '+port))
const { createInterface } = await import('node:readline')
const input = createInterface({input:process.stdin})
input.on('line',line=>{
  const match = /^(approve|reject) ([a-f0-9-]{36})$/u.exec(line.trim())
  if (!match) return
  void sendAction(match[2],match[1]).then(status=>console.log('Callback HTTP '+status),()=>console.log('Callback failed'))
})
