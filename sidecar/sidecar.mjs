// KakaoTalk sidecar for mautrix-kakaotalk.
//
// Owns a single LOCO session (agent-messenger, tablet slot) and speaks
// newline-delimited JSON on stdio:
//   request  {"id": 1, "method": "getChats", "params": {...}}
//   response {"id": 1, "result": ...} | {"id": 1, "error": {"code", "message"}}
//   event    {"event": "message", "data": {...}}
// Logs go to stderr so stdout stays a clean protocol stream.
//
// The sidecar keeps its own agent-messenger config dir (KAKAO_SIDECAR_STATE_DIR),
// independent of the agent-kakaotalk CLI. On first start the credentials are
// copied over from the CLI's config dir. LOGINLIST only returns chats changed
// since the saved sync state, so start() drops that state to always get the
// full chat list (the bridge dedupes known chats itself).
//
// Session lifecycle: agent-messenger clears its session when the socket closes
// (sleep, Wi-Fi change) and only reconnects on the next API call, so pushes would
// stop until something is sent. The sidecar therefore reconnects itself with a
// backoff, and runs a periodic LOCO round trip to notice half-open sockets. It
// exits with EXIT_KICKED when another device takes the slot and with
// EXIT_BAD_CREDENTIALS when KakaoTalk rejects the stored token; the bridge reads
// the exit code to decide whether and when to start it again.
//
// Access tokens expire (about a week). When LOCO login answers
// invalid_access_token, the sidecar trades the saved refresh token for a new
// access token (refreshCredentials), saves it, and logs in again; only a failed
// refresh ends in EXIT_BAD_CREDENTIALS.

import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'

const CREDENTIALS_FILE = 'kakaotalk-credentials.json'
const stateDir = process.env.KAKAO_SIDECAR_STATE_DIR ?? join(homedir(), '.local/share/kakao-beeper/agent-messenger')
const cliDir = process.env.KAKAO_CLI_CONFIG_DIR ?? join(homedir(), '.config/agent-messenger')
mkdirSync(stateDir, { recursive: true, mode: 0o700 })
if (!existsSync(join(stateDir, CREDENTIALS_FILE)) && existsSync(join(cliDir, CREDENTIALS_FILE))) {
  copyFileSync(join(cliDir, CREDENTIALS_FILE), join(stateDir, CREDENTIALS_FILE))
}
process.env.AGENT_MESSENGER_CONFIG_DIR = stateDir

// Imported after the env var is set so agent-messenger picks up stateDir.
const { KakaoTalkClient, KakaoTalkListener, KakaoCredentialManager, refreshKakaoOAuthToken } = await import(
  'agent-messenger/kakaotalk'
)
const { Long } = await import('bson')

// Media upload fix. agent-messenger 2.39.1 starts its 60 s wait for the upload
// server's COMPLETE packet before it streams the file, so an upload that takes
// over a minute (a 30 MB file on a slow uplink) is reported as failed and the
// connection is closed before KakaoTalk registers the message. Replace its
// SHIP -> POST -> stream -> COMPLETE step with one that starts waiting only
// once the bytes are written, and that throws with the server's status
// instead of returning a silent failure. If the library's internals have
// moved, keep its own uploader and say so.
const COMPLETE_TIMEOUT_MS = 120_000

async function installUploadFix() {
  try {
    const require = createRequire(import.meta.url)
    const protocol = join(dirname(require.resolve('agent-messenger/package.json')), 'dist/src/platforms/kakaotalk/protocol')
    const { LocoConnection } = await import(pathToFileURL(join(protocol, 'connection.js')).href)
    const { getLocoDeviceConfig, MCCMNC } = await import(pathToFileURL(join(protocol, 'config.js')).href)
    const proto = KakaoTalkClient.prototype
    if (typeof LocoConnection !== 'function' || typeof getLocoDeviceConfig !== 'function' ||
        typeof proto.sendMediaViaLoco !== 'function' || typeof proto.executeWithReconnect !== 'function') {
      throw new Error('agent-messenger internals changed')
    }
    proto.sendMediaViaLoco = async function (opts) {
      const chatId = Long.fromString(String(opts.chatId))
      return this.executeWithReconnect(async ({ session }) => {
        const ship = await session.shipMedia(chatId, opts.msgType, opts.data.byteLength, opts.checksum, opts.extension)
        const { k, vh, p } = ship.body ?? {}
        if (ship.statusCode !== 0 || typeof k !== 'string' || typeof vh !== 'string' || typeof p !== 'number') {
          throw coded(`KakaoTalk refused the upload (SHIP status ${ship.statusCode}, body status ${ship.body?.status})`, opts.errorCode)
        }
        const device = getLocoDeviceConfig(this.deviceType)
        const body = {
          k, s: opts.data.byteLength, t: opts.msgType, u: Long.fromString(String(this.userId)),
          os: device.os, av: device.appVersion, nt: 0, mm: MCCMNC,
          f: opts.filename, c: chatId, mid: Long.ONE, ns: true,
        }
        if (typeof opts.width === 'number') body.w = opts.width
        if (typeof opts.height === 'number') body.h = opts.height
        const started = Date.now()
        const complete = await postMedia(LocoConnection, vh, p, body, opts.data)
        const chatLog = complete.body?.chatLog
        if (!chatLog?.logId) {
          throw coded(`KakaoTalk did not register the upload (COMPLETE status ${complete.statusCode}, body status ${complete.body?.status})`, opts.errorCode)
        }
        log(`uploaded ${opts.filename} (${opts.data.byteLength} B, type ${opts.msgType}) in ${Math.round((Date.now() - started) / 1000)} s`)
        return {
          success: true,
          status_code: 0,
          chat_id: String(opts.chatId),
          log_id: String(chatLog.logId),
          sent_at: chatLog.sendAt ?? 0,
        }
      })
    }
  } catch (err) {
    log('media upload fix not installed, using the agent-messenger uploader:', err?.message ?? err)
  }
}

// One upload on its own LOCO connection: POST, stream the bytes (from the
// offset the server asks for), then wait for COMPLETE, which carries the chatLog.
async function postMedia(LocoConnection, host, port, body, data) {
  const conn = new LocoConnection()
  await conn.connectSecure(host, port)
  let resolveComplete
  const complete = new Promise((resolve) => { resolveComplete = resolve })
  conn.onPush((push) => { if (push.method === 'COMPLETE') resolveComplete(push) })
  let timer
  try {
    const post = await conn.sendPacket('POST', body)
    if (post.statusCode !== 0 || (typeof post.body?.status === 'number' && post.body.status !== 0)) {
      throw coded(`KakaoTalk refused the upload (POST status ${post.statusCode}, body status ${post.body?.status})`, 'upload_failed')
    }
    const offset = typeof post.body?.o === 'number' ? post.body.o : 0
    if (offset < data.byteLength) await conn.writeRaw(asBuffer(data.subarray(offset)))
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(coded(`no COMPLETE from the upload server ${COMPLETE_TIMEOUT_MS / 1000} s after sending ${data.byteLength} B`, 'upload_timeout')), COMPLETE_TIMEOUT_MS)
    })
    return await Promise.race([complete, timeout])
  } finally {
    clearTimeout(timer)
    conn.close()
  }
}

// A Buffer view of the bytes (no copy).
function asBuffer(bytes) {
  return Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

function coded(message, code) {
  return Object.assign(new Error(message), { code })
}

// Exit codes the bridge understands (pkg/connector/client.go).
const EXIT_KICKED = 3
const EXIT_BAD_CREDENTIALS = 78

const RECONNECT_MIN_MS = 3_000
const RECONNECT_MAX_MS = 60_000
const HEALTH_INTERVAL_MS = 90_000
const HEALTH_TIMEOUT_MS = 20_000

const AUTH_ERROR_CODES = new Set(['invalid_access_token', 'login_rejected', 'not_authenticated', 'missing_token', 'missing_user_id'])

let client = null
let listener = null
let unsubscribeSession = null
let closing = false
let reconnecting = false
let healthTimer = null
// A chat used for the health round trip; the memo chat (나와의 채팅) when there is one.
let healthChatId = null

const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\n')
const log = (...args) => console.error('[sidecar]', ...args)
await installUploadFix()
const emit = (event, data) => write({ event, data })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// LOCO values can carry bigints; make everything JSON-safe.
const plain = (value) => JSON.parse(JSON.stringify(value ?? null, (_k, v) => (typeof v === 'bigint' ? v.toString() : v)))

const isAuthError = (err) => AUTH_ERROR_CODES.has(err?.code) || /No KakaoTalk credentials found/.test(err?.message ?? '')
const isTransportError = (err) =>
  /timeout|connection closed|Not connected|ECONN|EPIPE|socket/i.test(err?.message ?? '') || err?.code === 'health_timeout'

function withTimeout(promise, ms, what) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error(`${what} timed out after ${ms} ms`), { code: 'health_timeout' })), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

const isExpiredToken = (err) => err?.code === 'invalid_access_token'

// Trades the saved refresh token for a new access token and saves both. The CLI's
// copy is the same device login, so it gets the new tokens too (otherwise a
// rotated refresh token would leave the CLI with a dead one). Returns the
// credentials for KakaoTalkClient.login().
async function refreshCredentials() {
  const store = new KakaoCredentialManager(stateDir)
  const account = await store.getAccount()
  if (!account) throw Object.assign(new Error('No KakaoTalk credentials found'), { code: 'not_authenticated' })
  const res = await refreshKakaoOAuthToken({
    accessToken: account.oauth_token,
    refreshToken: account.refresh_token,
    deviceUuid: account.device_uuid,
  })
  const updated = {
    ...account,
    oauth_token: res.accessToken,
    refresh_token: res.refreshToken,
    updated_at: new Date().toISOString(),
  }
  await store.setAccount(updated)
  try {
    const cli = new KakaoCredentialManager(cliDir)
    const cliAccount = await cli.getAccount(account.account_id)
    if (cliAccount?.device_uuid === account.device_uuid) await cli.setAccount({ ...cliAccount, ...updated })
  } catch (err) {
    log('could not update the CLI credentials (ignored):', err?.message ?? err)
  }
  log(`access token refreshed${res.expiresIn ? ` (expires in ${Math.round(res.expiresIn / 3600)} h)` : ''}`)
  return {
    oauthToken: updated.oauth_token,
    userId: updated.user_id,
    deviceUuid: updated.device_uuid,
    deviceType: updated.device_type,
  }
}

// acquireSession(), refreshing the token once if KakaoTalk says it expired.
async function acquireWithRefresh(c) {
  try {
    return await c.acquireSession()
  } catch (err) {
    if (!isExpiredToken(err)) throw err
    log('access token expired; refreshing')
    let creds
    try {
      creds = await refreshCredentials()
    } catch (refreshErr) {
      log('token refresh failed:', refreshErr?.code ?? '', refreshErr?.message ?? refreshErr)
      // Network trouble is retryable; anything else means a real re-login is needed.
      if (/refresh_(timeout|request_failed|http_error)/.test(refreshErr?.code ?? '')) {
        throw Object.assign(new Error(refreshErr.message), { code: refreshErr.code })
      }
      throw err
    }
    await c.login(creds)
    return await c.acquireSession()
  }
}

function dropSyncState() {
  for (const name of readdirSync(stateDir)) {
    if (name.startsWith('kakaotalk-sync-state-')) rmSync(join(stateDir, name), { force: true })
  }
}

function onSessionEvent(evt) {
  if (closing) return
  switch (evt.type) {
    case 'connected':
      emit('connected', { user_id: String(evt.userId ?? '') })
      break
    case 'disconnected':
      log('LOCO session closed; reconnecting')
      emit('disconnected', {})
      void reconnectLoop()
      break
    case 'kicked':
      log('kicked:', evt.reason)
      emit('kicked', { reason: evt.reason ?? '' })
      shutdown(EXIT_KICKED)
      break
  }
}

// Re-opens the session after a close. acquireSession() logs in again with the saved
// sync state and emits 'connected' through onSessionEvent, which the bridge answers
// with a chat resync (catching up on anything missed while disconnected).
async function reconnectLoop() {
  if (reconnecting || closing || !client) return
  reconnecting = true
  let delay = RECONNECT_MIN_MS
  try {
    while (!closing) {
      await sleep(delay)
      if (closing) return
      if (client.isConnected()) return // an API call already reconnected
      try {
        await acquireWithRefresh(client)
        log('LOCO session restored')
        return
      } catch (err) {
        if (isAuthError(err)) {
          log('credentials rejected:', err?.message)
          emit('fatal', { code: err?.code ?? 'error', message: err?.message ?? String(err) })
          shutdown(EXIT_BAD_CREDENTIALS)
          return
        }
        delay = Math.min(delay * 2, RECONNECT_MAX_MS)
        log(`reconnect failed (${err?.code ?? 'error'}): ${err?.message ?? err}; next try in ${delay / 1000} s`)
      }
    }
  } finally {
    reconnecting = false
  }
}

// Pings are fire-and-forget inside agent-messenger, so a half-open socket (laptop
// woke up on another network) is only noticed when TCP gives up. A CHATINFO round
// trip every HEALTH_INTERVAL_MS catches it; on a transport failure the session is
// closed, which fires 'disconnected' and the reconnect loop.
async function healthCheck() {
  if (closing || reconnecting || !client || !client.isConnected() || !healthChatId) return
  try {
    await withTimeout(client.getChat(healthChatId), HEALTH_TIMEOUT_MS, 'health check')
  } catch (err) {
    if (!isTransportError(err)) {
      log('health check error (ignored):', err?.message ?? err)
      return
    }
    log('health check failed, dropping the session:', err?.message ?? err)
    try {
      if (client.isConnected()) (await client.acquireSession()).close()
    } catch {}
  }
}

function rememberHealthChat(chats) {
  if (!Array.isArray(chats) || chats.length === 0) return
  const memo = chats.find((c) => c?.type === 'MemoChat')
  healthChatId = (memo ?? chats[0])?.chat_id ?? healthChatId
}

async function start() {
  if (client) return plain(await client.getProfile())
  dropSyncState()
  const c = await new KakaoTalkClient().login()
  client = c
  unsubscribeSession = c.onSessionEvent(onSessionEvent)
  try {
    // Fail here (with agent-messenger's error code) rather than inside the listener,
    // which swallows login errors into an 'error' event.
    await acquireWithRefresh(c)
  } catch (err) {
    unsubscribeSession?.()
    unsubscribeSession = null
    client = null
    try { c.close() } catch {}
    throw err
  }
  listener = new KakaoTalkListener(c)
  listener.on('error', (err) => emit('error', { message: err?.message ?? String(err) }))
  listener.on('message', (evt) => emit('message', plain(evt)))
  listener.on('read', (evt) => emit('read', plain(evt)))
  listener.on('member_joined', (evt) => emit('member_joined', plain(evt)))
  listener.on('member_left', (evt) => emit('member_left', plain(evt)))
  await listener.start()
  if (!healthTimer) {
    healthTimer = setInterval(() => void healthCheck(), HEALTH_INTERVAL_MS)
    healthTimer.unref?.()
  }
  return plain(await c.getProfile())
}

function need() {
  if (!client) throw Object.assign(new Error('sidecar not started'), { code: 'not_started' })
  return client
}

// agent-messenger's getMembers double-reads CHATINFO/GETMEM and rejects groups
// whose member records don't exactly match the active member count, which some
// groups never do. Fall back to a single GETMEM read for those.
async function getMembers(chatId) {
  try {
    return await need().getMembers(chatId)
  } catch (err) {
    if (!String(err?.message).includes('member_snapshot_changed_or_incomplete')) throw err
  }
  const session = await need().acquireSession()
  const res = await session.getAllMembers(Long.fromString(chatId))
  if (typeof res.body.status === 'number' && res.body.status !== 0) {
    throw Object.assign(new Error(`GETMEM failed: ${res.body.status}`), { code: 'get_members_failed' })
  }
  return (res.body.members ?? []).map((m) => ({
    user_id: String(m.userId),
    nickname: typeof m.nickName === 'string' ? m.nickName : '',
    profile_image_url: m.profileImageUrl ?? m.pi ?? null,
  }))
}

// Emoticons are a plain WRITE with the emoticon's attachment ({path, name, type})
// as extra; agent-messenger only receives them, so this goes through its session.
async function sendEmoticon(chatId, type, attachment, text = '') {
  if (![6, 12, 20, 22, 25].includes(type) || typeof attachment?.path !== 'string') {
    throw coded(`not an emoticon (type ${type})`, 'bad_emoticon')
  }
  const c = need()
  const res = await c.executeWithReconnect(({ session }) =>
    session.sendAttachment(Long.fromString(String(chatId)), type, attachment, typeof text === 'string' ? text : ''))
  const status = typeof res.body?.status === 'number' ? res.body.status : 0
  const logId = res.body?.logId != null ? String(res.body.logId) : '0'
  if (res.statusCode !== 0 || status !== 0 || logId === '0') {
    throw coded(`KakaoTalk refused the emoticon (status ${res.statusCode}, body status ${status})`, 'send_emoticon_failed')
  }
  return { success: true, status_code: 0, chat_id: String(chatId), log_id: logId, sent_at: res.body.sendAt ?? 0 }
}

// Per-user room settings that agent-messenger's getChat drops: the name the user gave the
// room (CHATINFO mcMetas.name, shown in KakaoTalk instead of the member list) and the
// notification switch (pushAlert). One extra CHATINFO read; failures only omit the fields.
async function chatSettings(chatId) {
  try {
    return await need().executeWithReconnect(async ({ session }) => {
      const res = await session.getChannelInfo(Long.fromString(String(chatId)))
      const info = res.body?.chatInfo ?? {}
      let customName = null
      try {
        const name = typeof info.mcMetas === 'string' ? JSON.parse(info.mcMetas)?.name : info.mcMetas?.name
        customName = typeof name === 'string' && name.trim() ? name.trim() : null
      } catch {}
      return { custom_name: customName, push_alert: typeof info.pushAlert === 'boolean' ? info.pushAlert : null }
    })
  } catch (err) {
    log('chat settings unavailable:', err?.message ?? err)
    return {}
  }
}

// Friend-list nicknames ("friendNickName": the name the user gave a friend) and the
// favorite flag. They only exist in the friend list, not in CHATINFO, so DM rooms need
// this to be named the way the user sees them in KakaoTalk. Cached; the list is large.
const FRIENDS_TTL_MS = 10 * 60_000
let friendsCache = { at: 0, map: {} }
async function friends() {
  if (Date.now() - friendsCache.at < FRIENDS_TTL_MS) return friendsCache.map
  try {
    const c = need()
    const require = createRequire(import.meta.url)
    const { getLocoDeviceConfig, LANG } = await import(pathToFileURL(join(dirname(require.resolve('agent-messenger/package.json')), 'dist/src/platforms/kakaotalk/protocol/config.js')).href)
    const cfg = getLocoDeviceConfig(c.deviceType)
    const res = await fetch('https://katalk.kakao.com/android/friends/update.json', {
      method: 'POST',
      headers: {
        Authorization: `${c.oauthToken}-${c.deviceUuid}`,
        A: `${cfg.os}/${cfg.appVersion}/${LANG}`,
        'User-Agent': `KT/${cfg.appVersion} An/13 ${LANG}`,
        'Accept-Language': LANG,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: 'contacts=[]&removed_contacts=[]&phone_model=SM-G998N&phone_number_type=1&type=f',
    })
    const body = await res.json()
    if (!Array.isArray(body.friends)) throw new Error(`friend list status ${body.status}`)
    const map = {}
    for (const f of body.friends) {
      const nick = typeof f.friendNickName === 'string' ? f.friendNickName.trim() : ''
      map[String(f.userId)] = { nickname: nick || null, favorite: f.favorite === true }
    }
    friendsCache = { at: Date.now(), map }
  } catch (err) {
    log('friend list unavailable:', err?.message ?? err)
    friendsCache = { at: Date.now() - FRIENDS_TTL_MS + 60_000, map: friendsCache.map } // retry in 1 min
  }
  return friendsCache.map
}

const methods = {
  start,
  getFriends: async () => friends(),
  ping: async () => 'pong',
  getProfile: async () => plain(await need().getProfile()),
  getChats: async (p) => {
    const chats = plain(await need().getChats({ all: p.all ?? true, resolveTitles: p.resolve_titles ?? false }))
    rememberHealthChat(chats)
    return chats
  },
  getChat: async (p) => plain(await need().getChat(p.chat_id)),
  getChatSettings: async (p) => plain(await chatSettings(p.chat_id)),
  getMembers: async (p) => plain(await getMembers(p.chat_id)),
  getMessages: async (p) => plain(await need().getMessages(p.chat_id, { count: p.count ?? 20, from: p.from })),
  getMessagePage: async (p) => plain(await need().getMessagePage(p.chat_id, { count: p.count ?? 50, from: p.from })),
  sendMessage: async (p) =>
    plain(await need().sendMessage(p.chat_id, p.text, p.reply_to ? { replyTo: p.reply_to } : undefined)),
  sendPhoto: async (p) => plain(await need().sendPhoto(p.chat_id, Buffer.from(p.data_b64, 'base64'), p.filename)),
  sendMedia: async (p) => {
    // The bridge passes large files as a path to a private temp file it deletes
    // afterwards; data_b64 is still accepted from older bridges.
    const data = p.path ? await readFile(p.path) : Buffer.from(p.data_b64, 'base64')
    const c = need()
    switch (p.kind) {
      case 'photo': return plain(await c.sendPhoto(p.chat_id, data, p.filename))
      case 'video': return plain(await c.sendVideo(p.chat_id, data, p.filename))
      case 'audio': return plain(await c.sendAudio(p.chat_id, data, p.filename))
      default: return plain(await c.sendFile(p.chat_id, data, p.filename || 'file', p.mime || undefined))
    }
  },
  sendEmoticon: async (p) => plain(await sendEmoticon(p.chat_id, p.type, p.attachment, p.text)),
  sendTyping: async (p) => plain(await need().sendTyping(p.chat_id)),
  markRead: async (p) => plain(await need().markRead(p.chat_id, p.log_id)),
}

function shutdown(code = 0) {
  closing = true
  if (healthTimer) clearInterval(healthTimer)
  try { unsubscribeSession?.() } catch {}
  try { listener?.stop() } catch {}
  try { client?.close() } catch {}
  process.exit(code)
}

process.on('SIGTERM', () => shutdown(0))
process.on('SIGINT', () => shutdown(130))
process.on('unhandledRejection', (err) => log('unhandled rejection:', err?.message ?? err))

const rl = createInterface({ input: process.stdin })
rl.on('line', async (line) => {
  if (!line.trim()) return
  let req
  try {
    req = JSON.parse(line)
  } catch {
    log('bad request line')
    return
  }
  const fn = methods[req.method]
  if (!fn) {
    write({ id: req.id, error: { code: 'unknown_method', message: `unknown method ${req.method}` } })
    return
  }
  try {
    write({ id: req.id, result: (await fn(req.params ?? {})) ?? null })
  } catch (err) {
    write({ id: req.id, error: { code: err?.code ?? 'error', message: err?.message ?? String(err) } })
  }
})
// The bridge owns our lifetime: exit when it closes our stdin.
rl.on('close', () => shutdown(0))
