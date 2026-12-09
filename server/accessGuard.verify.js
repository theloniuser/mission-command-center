// Run: node server/accessGuard.verify.js
// Another device is simulated with a proxy header, which the guard never treats as this computer.
import assert from 'assert'
import http from 'http'
import os from 'os'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'fs'
import { join } from 'path'
import express from 'express'
import { WebSocket, WebSocketServer } from 'ws'
import { createAccessGuard } from './accessGuard.js'

const HUB = 'https://hub.example.com'
const configDir = mkdtempSync(join(os.tmpdir(), 'cc-guard-'))
const guard = createAccessGuard({ configDir, sharedReads: { '/api/search': [HUB] } })
const devGuard = createAccessGuard({ configDir, devPort: 5173 })
const app = express()
app.use(guard.router)
app.use((req, res) => res.json({ ok: true }))
const server = http.createServer(app)
const wss = new WebSocketServer({ server, path: '/terminal', verifyClient: guard.verifyClient })
await new Promise(done => server.listen(0, done))
const devServer = http.createServer()
const devWss = new WebSocketServer({ server: devServer, path: '/terminal', verifyClient: devGuard.verifyClient })
await new Promise(done => devServer.listen(0, done))
const port = server.address().port
const own = `localhost:${port}`
const lan = Object.values(os.networkInterfaces()).flat().find(i => i.family === 'IPv4' && !i.internal)?.address

function request(path, { method = 'GET', headers = {}, body, address = '127.0.0.1' } = {}) {
  return new Promise((done, fail) => {
    const req = http.request({ host: address, port, path, method, headers: { host: own, ...headers } }, res => {
      let text = ''
      res.on('data', d => { text += d })
      res.on('end', () => done({ status: res.statusCode, headers: res.headers, text }))
    })
    req.on('error', fail)
    req.end(body)
  })
}

function socket(headers = {}, onPort = port) {
  return new Promise(done => {
    const ws = new WebSocket(`ws://127.0.0.1:${onPort}/terminal`, { headers: { host: own, ...headers } })
    ws.on('open', () => { ws.close(); done(101) })
    ws.on('unexpected-response', (req, res) => { res.resume(); done(res.statusCode) })
    ws.on('error', () => {})
  })
}

const other = { 'x-forwarded-for': '10.0.0.9' }
const form = { 'content-type': 'application/x-www-form-urlencoded' }
const key = readFileSync(join(configDir, 'access-key'), 'utf8').trim()
const unlock = (value) => request('/unlock', {
  method: 'POST', headers: { ...other, ...form, origin: `http://${own}` }, body: new URLSearchParams({ key: value }).toString(),
})
const unlocked = await unlock(key)
const cookie = (unlocked.headers['set-cookie']?.[0] || '').split(';')[0]

const cases = [
  ['key file is private', statSync(join(configDir, 'access-key')).mode & 0o777, 0o600],
  ['this computer: page', (await request('/')).status, 200],
  ['this computer: script POST without Origin', (await request('/api/x', { method: 'POST' })).status, 200],
  ['this computer: own page socket', await socket({ origin: `http://${own}` }), 101],
  ['dev mode: dev page socket', await socket({ origin: 'http://localhost:5173' }, devServer.address().port), 101],
  ['dev mode: other website', await socket({ origin: 'https://evil.example' }, devServer.address().port), 403],
  ['normal mode: dev port is not trusted', await socket({ origin: 'http://localhost:5173' }), 403],
  ['other website: stylesheet load', (await request('/api/brand-css', { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'no-cors' } })).status, 403],
  ['other local port: image load', (await request('/api/x', { headers: { 'sec-fetch-site': 'same-site', 'sec-fetch-mode': 'no-cors' } })).status, 403],
  ['other website: link to the API', (await request('/API/x', { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' } })).status, 403],
  ['hub: clicked link to the app', (await request('/', { headers: { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' } })).status, 200],
  ['own page: normal load', (await request('/api/x', { headers: { 'sec-fetch-site': 'same-origin' } })).status, 200],
  ['odd host', (await request('/', { headers: { host: `evil.example@localhost:${port}` } })).status, 403],
  ['other website: socket', await socket({ origin: 'https://evil.example' }), 403],
  ['other website: POST', (await request('/api/x', { method: 'POST', headers: { origin: 'https://evil.example' } })).status, 403],
  ['sandboxed page: socket', await socket({ origin: 'null' }), 403],
  ['other local port: socket', await socket({ origin: 'http://localhost:9999' }), 403],
  ['page on a raw IP: socket', await socket({ origin: 'http://6.6.6.6' }), 403],
  ['rebinding: page', (await request('/', { headers: { host: 'evil.example' } })).status, 403],
  ['rebinding: socket', await socket({ host: 'evil.example', origin: 'http://evil.example' }), 403],
  ['hub: shared read', (await request('/api/search?q=a', { headers: { origin: HUB } })).status, 200],
  ['hub: shared read is readable', (await request('/api/search', { headers: { origin: HUB } })).headers['access-control-allow-origin'], HUB],
  ['hub: anything else', (await request('/api/projects', { headers: { origin: HUB } })).status, 403],
  ['hub: POST to the shared path', (await request('/api/search', { method: 'POST', headers: { origin: HUB } })).status, 403],
  ['hub: socket', await socket({ origin: HUB }), 403],
  ['other device: page is locked', (await request('/', { headers: other })).status, 401],
  ['other device: API is locked', (await request('/api/x', { headers: other })).status, 401],
  ['other device: socket is locked', await socket({ ...other, origin: `http://${own}` }), 401],
  ['other device: socket without Origin is locked', await socket(other), 401],
  ['other device: made-up cookie', await socket({ ...other, cookie: 'cc_access=abc' }), 401],
  ['other device: wrong key', (await unlock('wrong')).status, 401],
  ['other device: empty key', (await unlock('')).status, 401],
  ['other device: right key', unlocked.status, 303],
  ['cookie is not the key', cookie.includes(key), false],
  ['unlocked device: page', (await request('/', { headers: { ...other, cookie } })).status, 200],
  ['unlocked device: socket', await socket({ ...other, cookie, origin: `http://${own}` }), 101],
  ['unlocked device: other website still refused', await socket({ ...other, cookie, origin: 'https://evil.example' }), 403],
]
if (lan) {
  cases.push(['this computer by network address',
    (await request('/', { address: lan, headers: { host: `${lan}:${port}`, origin: `http://${lan}:${port}` } })).status, 200])
}

let failed = 0
for (const [name, got, expected] of cases) {
  try { assert.strictEqual(got, expected); console.log(`ok   ${name}`) } catch {
    failed++
    console.log(`FAIL ${name}: got ${got}, expected ${expected}`)
  }
}
wss.close()
server.close()
devWss.close()
devServer.close()
rmSync(configDir, { recursive: true })
console.log(failed ? `${failed} failed` : `all ${cases.length} passed`)
process.exit(failed ? 1 : 0)
