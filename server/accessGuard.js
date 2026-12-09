// server/accessGuard.js
// This server hands out a real shell, so every HTTP request and WebSocket upgrade passes here:
//   1. Host must be one of ours (blocks DNS rebinding).
//   2. Origin, when a browser sends one, must be our own page (blocks other websites).
//   3. This computer is trusted; any other device must unlock once with the access key.
import os from 'os'
import net from 'net'
import { createHash, randomBytes, timingSafeEqual } from 'crypto'
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'fs'
import { join } from 'path'
import express from 'express'

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1'])
const PROXY_HEADERS = ['x-forwarded-for', 'forwarded', 'x-real-ip', 'cf-connecting-ip']
const COOKIE = 'cc_access'
const HOST_FORMAT = /^([a-z0-9.-]+|\[[0-9a-f:]+\])(:\d+)?$/i
const ONE_YEAR_S = 365 * 24 * 60 * 60

const digest = (text) => createHash('sha256').update(text).digest('hex')
const cleanAddress = (address = '') => address.replace(/^::ffff:/, '').replace(/%.*$/, '')

function sameText(a, b) {
  return timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)))
}

function parseHost(host) {
  if (!HOST_FORMAT.test(host || '')) return null
  try {
    const url = new URL(`http://${host}`)
    return { host: url.host, name: url.hostname.replace(/^\[|\]$/g, '').toLowerCase() }
  } catch {
    return null
  }
}

function loadKey(configDir) {
  const file = join(configDir, 'access-key')
  if (existsSync(file)) {
    const saved = readFileSync(file, 'utf8').trim()
    if (saved.length < 16) throw new Error(`${file} is too short; delete it to generate a new key`)
    chmodSync(file, 0o600)
    return saved
  }
  const key = randomBytes(12).toString('hex').match(/.{6}/g).join('-')
  writeFileSync(file, key + '\n', { mode: 0o600 })
  return key
}

function readCookie(req) {
  for (const part of (req.headers.cookie || '').split(';')) {
    const [name, value] = part.trim().split('=')
    if (name === COOKIE) return value || ''
  }
  return ''
}

const unlockPage = (message) => `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Unlock Command Center</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>:root{color-scheme:light dark}body{font:16px/1.5 system-ui;max-width:26rem;margin:15vh auto;padding:0 1rem}
input,button{font:inherit;padding:.5rem;width:100%;box-sizing:border-box;margin-top:.5rem}</style></head>
<body><main><h1>Unlock Command Center</h1>
<p>This device needs the access key once. It is in <code>config/access-key</code> on the computer
running Command Center.</p><p role="alert">${message}</p>
<form method="post" action="/unlock"><label>Access key
<input name="key" type="password" autocomplete="current-password" required autofocus></label>
<button>Unlock</button></form></main></body></html>`

// devPort: set only when running beside the Vite dev server, whose page has its own origin
export function createAccessGuard({ configDir, devPort = null, sharedReads = {} }) {
  const key = loadKey(configDir)
  const cookieValue = digest(`cookie:${key}`)
  const computerName = os.hostname().toLowerCase().replace(/\.local$/, '')
  const hostNames = new Set([
    ...LOOPBACK, computerName, `${computerName}.local`,
    ...(process.env.ALLOWED_HOSTS || '').split(',').map(h => h.trim().toLowerCase()).filter(Boolean),
  ])
  const devOrigins = new Set(devPort ? [`http://localhost:${devPort}`, `http://127.0.0.1:${devPort}`] : [])

  function isThisComputer(req) {
    // A local proxy or tunnel connects from loopback on behalf of someone else
    if (PROXY_HEADERS.some(h => req.headers[h])) return false
    const address = cleanAddress(req.socket.remoteAddress)
    if (LOOPBACK.has(address)) return true
    return Object.values(os.networkInterfaces()).flat().some(i => cleanAddress(i.address) === address)
  }

  // Returns null when allowed, otherwise the HTTP status to refuse with
  function refuse(req) {
    const host = parseHost(req.headers.host)
    if (!host || !(hostNames.has(host.name) || net.isIP(host.name))) return 403

    const origin = req.headers.origin
    const local = isThisComputer(req)
    const path = req.url.split('?')[0]
    if (origin !== undefined) {
      const ownPage = origin === `http://${host.host}` || origin === `https://${host.host}`
      const devPage = local && devOrigins.has(origin)
      const sharedRead = req.method === 'GET' && !req.headers.upgrade && sharedReads[path]?.includes(origin)
      if (!ownPage && !devPage && !sharedRead) return 403
    } else if (['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) {
      // No Origin on <img>, <link> or <script> loads; only a clicked link to the app itself is fine
      const clickedLink = req.headers['sec-fetch-mode'] === 'navigate' && !path.toLowerCase().startsWith('/api')
      if (!clickedLink) return 403
    }
    return local || sameText(readCookie(req), cookieValue) ? null : 401
  }

  const router = express.Router()
  router.use((req, res, next) => {
    res.set('X-Frame-Options', 'SAMEORIGIN')
    const status = refuse(req)
    if (status === 403) return res.status(403).json({ error: 'Request refused: unknown host or website' })
    if (status === null) {
      const allowed = sharedReads[req.path]
      if (allowed) res.vary('Origin')
      if (allowed?.includes(req.headers.origin)) res.set('Access-Control-Allow-Origin', req.headers.origin)
      return next()
    }
    if (req.path === '/unlock' && req.method === 'POST') return next()
    if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'This device is not unlocked' })
    res.status(401).set('Cache-Control', 'no-store').send(unlockPage(''))
  })
  router.post('/unlock', express.urlencoded({ extended: false, limit: '1kb' }), (req, res) => {
    const given = typeof req.body.key === 'string' ? req.body.key.trim() : ''
    if (!sameText(given, key)) {
      return res.status(401).set('Cache-Control', 'no-store').send(unlockPage('That key did not match.'))
    }
    res.set('Set-Cookie', `${COOKIE}=${cookieValue}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${ONE_YEAR_S}`)
    res.redirect(303, '/')
  })

  // For WebSocketServer({ verifyClient })
  function verifyClient({ req }, done) {
    const status = refuse(req)
    done(status === null, status ?? undefined)
  }

  return { router, verifyClient }
}
