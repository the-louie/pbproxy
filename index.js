'use strict'

// pbproxy — trickle-feeds queued image URLs to the upstream target (pr0nbot)
// on a bell-curve daily rhythm. Modernized for Node 22 (2026-11-26):
//   - native fetch + AbortSignal timeout (no more hand-rolled https.request)
//   - node:util styleText instead of chalk, built-in env loading, no dotenv/log-timestamp
//   - security fixes from 2026-10-24 (array-url guard, route() try/catch, hidden password)
//   - queue defects fixed: stuck PROCESSING, head-of-queue blocking, empty-queue crash, no timeout
//   - pacing: logarithmic curve by queue depth with a date-seeded daily +-50% jitter

const http = require('node:http')
const process = require('node:process')
const { styleText } = require('node:util')
const sqlite3 = require('sqlite3').verbose()

// --- Local .env for dev; in production systemd supplies the environment ---
try { process.loadEnvFile() } catch { /* no .env file — fine under systemd */ }

// --- Colored logging with a timestamp prefix (replaces chalk + log-timestamp) ---
const useColor = process.stdout.isTTY
const paint = (style) => (s) => {
  if (!useColor) return String(s)
  try { return styleText(style, String(s)) } catch { return String(s) }
}
const chalk = {
  red: paint('red'),
  green: paint('green'),
  yellow: paint('yellow'),
  blueBright: paint('blueBright'),
  whiteBright: paint('whiteBright'),
  gray: paint('gray')
}
const ts = () => new Date().toISOString().replace(/T/, ' ').replace(/\..+/, '')
for (const m of ['log', 'info', 'warn', 'error', 'debug']) {
  const orig = console[m].bind(console)
  console[m] = (...args) => orig(`[${ts()}]`, ...args)
}

// --- Config (PB_* preferred; bare names kept for the current systemd env file) ---
const env = (name) => process.env[`PB_${name}`] ?? process.env[name]
const hostuser = env('HOSTUSER')
const hostpass = env('HOSTPASS')
const hostname = env('HOSTNAME')
const hostport = env('HOSTPORT') || 443
const hostpath = env('HOSTPATH') || '/'
const localport = env('LOCALPORT') || 9922
const localaddr = env('LOCALADDR') || '127.0.0.1' // NGINX fronts this; don't expose on all interfaces
const DBG = env('DEBUG')

if (hostname === undefined) {
  console.error(chalk.red('ERROR: Environment variable HOSTNAME (or PB_HOSTNAME) is empty.'))
  process.exit(1)
}

const REQ_TIMEOUT_MS = Number(env('REQ_TIMEOUT_MS')) || 20000 // upstream request timeout
const MAX_RETRIES = Number(env('MAX_RETRIES')) || 5 // transient failures before a URL is parked as FAILED

// --- Pacing curve: expected posts/day as a function of queue depth n ---
// Fitted to: <50->~1, <100->2-3, <200->4-5, <500->5-8, <1000->8-12
const PACE_A = 3 // ln coefficient
const PACE_B = 10.7 // offset
const PACE_CAP = 12 // hard ceiling on posts/day

const db = new sqlite3.Database('./data/memory.db')

const C = 451.14021301

const httpsOptions = {
  hostname,
  port: hostport,
  basePath: hostpath
}

let LAST_SUCCESS = false

const validateUrl = (value) => {
  return /^(?:(?:(?:https?|ftp):)?\/\/)(?:\S+(?::\S*)?@)?(?:(?!(?:10|127)(?:\.\d{1,3}){3})(?!(?:169\.254|192\.168)(?:\.\d{1,3}){2})(?!172\.(?:1[6-9]|2\d|3[0-1])(?:\.\d{1,3}){2})(?:[1-9]\d?|1\d\d|2[01]\d|22[0-3])(?:\.(?:1?\d{1,2}|2[0-4]\d|25[0-5])){2}(?:\.(?:[1-9]\d?|1\d\d|2[0-4]\d|25[0-4]))|(?:(?:[a-z¡-￿0-9]-*)*[a-z¡-￿0-9]+)(?:\.(?:[a-z¡-￿0-9]-*)*[a-z¡-￿0-9]+)*(?:\.(?:[a-z¡-￿]{2,})))(?::\d{2,5})?(?:[/?#]\S*)?$/i.test(value)
}

// --- SQLite helpers -------------------------------------------------------
// sqlAll: every matching row. sqlGet: the first row, or undefined if none.
const sqlAll = (query, params = []) => new Promise((resolve, reject) => {
  db.all(query, params, (err, rows) => (err ? reject(err) : resolve(rows)))
})
const sqlGet = async (query, params = []) => {
  const rows = await sqlAll(query, params)
  return rows.length ? rows[0] : undefined
}
const sqlRun = (query, params = []) => new Promise((resolve, reject) => {
  db.run(query, params, (err) => (err ? reject(err) : resolve()))
})

const dupUrl = async (url) => ((await sqlGet('SELECT COUNT(*) as n FROM urls WHERE url=?', url)).n) > 0
const countUrls = async () => (await sqlGet('SELECT COUNT(*) as n FROM urls WHERE forwarded_date is null')).n

const timeout = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const sleep = async (fn, duration, ...args) => {
  await timeout(duration)
  return fn(...args)
}

const storeURL = async (url) => {
  if (!validateUrl(url)) {
    console.error(chalk.red(`storeURL() Invalid url: ${url} `))
    return { err: 'INV_URL' }
  }
  if (await dupUrl(url)) {
    console.error(chalk.red(`storeURL Duplicate url: ${url} `))
    return { err: 'DUP_URL' }
  }

  await sqlRun('INSERT INTO urls (url) VALUES (?)', url)
  console.info(chalk.green(`storeURL Adding url: ${url} `))

  return { id: 0 }
}

// Bell curve from 0 - 1 - 0 over input 0 - 1.
function toBell(x, scale) {
  scale = scale || false
  const stdD = 0.125
  const mean = 0.5
  if (scale) {
    return 1 / ((1 / (stdD * Math.sqrt(2 * Math.PI))) * Math.pow(Math.E, -1 * Math.pow(x - mean, 2) / (2 * Math.pow(stdD, 2))))
  } else {
    return ((1 / (stdD * Math.sqrt(2 * Math.PI))) * Math.pow(Math.E, -1 * Math.pow(x - mean, 2) / (2 * Math.pow(stdD, 2)))) * toBell(0.5, true)
  }
}

// Minutes since midnight
const msm = () => {
  const now = new Date()
  const then = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0)
  return Math.floor((now.getTime() - then.getTime()) / 60000)
}

// Today's date as an integer YYYYMMDD, used to seed the daily jitter.
const yyyymmdd = () => {
  const now = new Date()
  return now.getFullYear() * 10000 + (now.getMonth() + 1) * 100 + now.getDate()
}

// mulberry32: tiny deterministic PRNG -> unit float in [0, 1).
const seededUnit = (seed) => {
  let t = (seed + 0x6D2B79F5) | 0
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}

// Expected posts/day for a queue of depth n, with a date-seeded daily +-50%
// factor so a whole day runs hotter or cooler but stays stable minute to minute.
const dailyWeight = (n) => {
  if (n <= 0) return 0
  const base = PACE_A * Math.log(n) - PACE_B
  const factor = 0.5 + seededUnit(yyyymmdd()) // [0.5, 1.5)
  return Math.min(PACE_CAP, Math.max(0, base * factor))
}

// --- HTTP endpoints -------------------------------------------------------
const REG = async (req, res) => {
  const queryObject = new URL(req.url, 'http://localhost').searchParams
  const url = queryObject.get('url')
  // ?url=a&url=b or a missing url: only accept a single string.
  if (typeof url !== 'string' || queryObject.getAll('url').length !== 1) {
    return res.end('FAIL: INV_URL ')
  }
  const storeRes = await storeURL(url)
  if (storeRes.err === undefined) {
    return res.end(`OK: ${storeRes.id} `)
  } else {
    return res.end(`FAIL: ${storeRes.err} `)
  }
}

const FWD = async (req, res) => {
  console.log('FWD')
  await repost()
  return res.end('FWD: OK ')
}

const STA = async (req, res) => {
  const sqlResSta = await sqlAll('select date, "avg rand", "sum wprob", "post count" from (select 1 as \'#\', strftime(\'%Y-%m-%d\', t) date, avg(random_value) as \'avg rand\', sum(wprob) \'sum wprob\', sum(case when random_value < wprob then 1 else 0 end) as \'post count\' from cron_log group by strftime(\'%j\', t)  union select 2, \'---\', \'---\',\'---\', \'-------\' from cron_log union select 3, \'sum\' as date, avg(random_value) as \'avg rand\', sum(wprob) wprob, sum(case when random_value < wprob then 1 else 0 end) as \'post count\' from cron_log union select 4, \'unposted\', strftime(\'%Y%m%d %H:%M\', datetime()) now, \'\', count(*) from urls where forwarded_date is null) order by "#"')
  return res.end(`STA: \n${JSON.stringify(sqlResSta, null, 2)} \n\n`)
}

const LST = async (req, res) => {
  const sqlResLst = await sqlAll('select * from urls')
  return res.end(`LST: \n${JSON.stringify(sqlResLst, null, 2)} \n\n`)
}

const requestHandler = async (req, res) => {
  try {
    return await route(req, res)
  } catch (err) {
    console.error(chalk.red(`requestHandler() ${req.url.substr(0, 4)}: ${err}`))
    res.statusCode = 500
    return res.end('FAIL: internal error ')
  }
}

const route = async (req, res) => {
  switch (req.url.substr(0, 4)) {
    case '/REG':
      return await REG(req, res)
    case '/FWD':
      return await FWD(req, res)
    case '/STA':
      return await STA(req, res)
    case '/LST':
      return await LST(req, res)
    default:
      return res.end('UNK: ' + Math.floor(Math.random() * 10000000).toString(16))
  }
}

// Mark a URL that hit a transient failure (network/timeout/5xx): retry until
// MAX_RETRIES, then park it as FAILED so one dead link can't block the queue.
const markTransientFailure = async (urlData, reason) => {
  const tries = (urlData.retry_count || 0) + 1
  if (tries >= MAX_RETRIES) {
    await sqlRun('UPDATE urls SET forwarded_date=?, retry_count=? WHERE id=?', ['FAILED', tries, urlData.id])
    console.error(chalk.red(`repost() FAILED after ${tries} tries (${urlData.id}): ${reason}`))
  } else {
    await sqlRun('UPDATE urls SET forwarded_date=NULL, retry_count=? WHERE id=?', [tries, urlData.id])
    console.warn(chalk.yellow(`repost() transient failure ${tries}/${MAX_RETRIES} (${urlData.id}): ${reason}`))
  }
  LAST_SUCCESS = false
}

// DO REQUEST TO THE REAL TARGET
const repost = async () => {
  LAST_SUCCESS = false

  const urlData = await sqlGet('SELECT id, url, retry_count from urls where forwarded_date is null order by added_date limit 1')
  if (urlData === undefined) {
    if (DBG) console.info('repost(): queue empty, nothing to forward.')
    LAST_SUCCESS = true // empty queue is not a failure; don't hammer on the next tick
    return false
  }
  if (typeof urlData.url !== 'string' || urlData.url.length === 0) {
    console.error(chalk.red(`ERROR: row ${urlData.id} has no url, marking BROKEN.`))
    await sqlRun('UPDATE urls SET forwarded_date=? WHERE id=?', ['BROKEN', urlData.id])
    LAST_SUCCESS = true
    return false
  }

  console.info(chalk.blueBright('Repost: ' + urlData.url))
  await sqlRun('UPDATE urls SET forwarded_date=? WHERE id=?', ['PROCESSING', urlData.id])

  const headers = {}
  if (hostuser !== undefined && hostpass !== undefined) {
    headers.Authorization = 'Basic ' + Buffer.from(`${hostuser}:${hostpass}`).toString('base64')
  }
  const target = `https://${httpsOptions.hostname}:${httpsOptions.port}${httpsOptions.basePath}${encodeURIComponent(urlData.url)}`

  let response
  try {
    response = await fetch(target, {
      method: 'GET',
      headers,
      redirect: 'manual', // a 302 from the target is a success signal, not something to follow
      signal: AbortSignal.timeout(REQ_TIMEOUT_MS)
    })
  } catch (err) {
    // network error, DNS failure or timeout -> transient, retry-counted (was: row stuck PROCESSING)
    await markTransientFailure(urlData, err.name === 'TimeoutError' ? 'timeout' : String(err))
    return false
  }

  const status = response.status
  const statusText = response.statusText

  if (status === 415) { // Unsupported filetype
    await sqlRun('UPDATE urls SET forwarded_date=? WHERE id=?', [statusText || 'Unsupported Media Type', urlData.id])
    console.warn(chalk.yellow(`WARN: ${statusText} (${urlData.id} marked as error).`))
    LAST_SUCCESS = false
    return false
  }
  if (status === 460) { // target-specific: duplicate
    console.info(chalk.whiteBright(`INFO: ${status} (${urlData.id} marked as dupe).`))
    await sqlRun('UPDATE urls SET forwarded_date=? WHERE id=?', ['DUPE', urlData.id])
    LAST_SUCCESS = false
    return false
  }
  if (status === 200 || status === 302 || statusText === 'Found') { // accepted
    await sqlRun('UPDATE urls SET forwarded_date=datetime(\'now\') WHERE id=?', urlData.id)
    console.info(`INFO: OK ${status} '${urlData.id}'`)
    LAST_SUCCESS = true
    return true
  }

  // Any other status (e.g. a 500 on a dead link) is a transient failure, retry-counted.
  await markTransientFailure(urlData, `HTTP ${status} ${statusText}`)
  return false
}

const cronHandler = async () => {
  const prob = toBell(msm() / 1440) / C // bell curve spreading prob over 1440 minutes, sum ~1 via constant C
  const newUrlCount = await countUrls()
  const weight = dailyWeight(newUrlCount)
  const wprob = prob * weight
  const r = Math.random()

  await sqlRun('INSERT INTO cron_log (msm, url_count, random_value, weight, wprob) VALUES (?,?,?,?,?)', [msm(), newUrlCount, r, weight, wprob])

  if (r < wprob || !LAST_SUCCESS) {
    LAST_SUCCESS = false
    await repost()
  }

  const sleepTime = (60000 + (Math.random() - 0.5) * (30000))
  if (DBG) console.log(chalk.green(`Sleeping for ${Math.round(sleepTime / 1000)}s`))
  sleep(cronHandler, sleepTime)
}

// Add the retry_count column if an older DB predates it.
const ensureSchema = async () => {
  await sqlRun(`CREATE TABLE IF NOT EXISTS urls (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            url TEXT not null,
            added_date timestamp default current_timestamp,
            forwarded_date timestamp default null
        )`)
  await sqlRun(`create table if not exists cron_log (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            t timestamp default current_timestamp,
            msm int,
            url_count int,
            random_value float,
            weight float,
            wprob float
        )`)
  const cols = await sqlAll('PRAGMA table_info(urls)')
  if (!cols.some((c) => c.name === 'retry_count')) {
    console.log(chalk.blueBright('Adding urls.retry_count column'))
    await sqlRun('ALTER TABLE urls ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0')
  }
}

async function main() {
  console.info(chalk.green('Start'))

  await ensureSchema()
  console.log(chalk.blueBright('Created / verified db'))

  server.listen(localport, localaddr)
  console.info(chalk.green(`Server listening on ${localaddr}:${localport}`))
  console.info(chalk.gray(`Host target: https://${hostuser}:<hidden>@${hostname}:${hostport}${hostpath}`))

  console.log(chalk.green('Starting cronHandler'))
  sleep(cronHandler, 10)
}

const server = http.createServer(requestHandler)
main()
