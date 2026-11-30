// The user's site credentials, kept by browserd (its own system user, file mode 600). On disk the
// username, password and one-time-code seed are sealed (AES-256-GCM) with a key kept in another
// place (bin.js); sites and policy are bound to them, so editing the file cannot redirect a login. The model
// only ever sees handles and metadata; values leave this file for exactly one place: an input
// on a page whose real origin the credential is bound to (see session.fillSecret).
//
// What a record holds: { id, name, origins: ["https://portal.ntu.edu.sg", "https://*.ntu.edu.sg"],
// username, password, totpSeed? (base32), policy ("auto" | "ask"), createdAt, updatedAt, lastUsedAt? }.
// Logins the user gave for one task only ("temporary") stay in memory, for an hour at most.
import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export const SECRET_ID = /^[a-z0-9][a-z0-9-]{0,47}$/
export const FIELDS = ['username', 'password', 'totp']
export const POLICIES = ['auto', 'ask']
const MAX_VALUE = 4096
const TEMPORARY_MS = 60 * 60_000
/** The file format: 2 seals the values. Anything else is not read. */
const VERSION = 2
const SEALED = ['username', 'password', 'totpSeed']

export class SecretError extends Error {
  constructor(message, code = 'invalid') {
    super(message)
    this.name = 'SecretError'
    this.code = code
  }
}

/**
 * An origin pattern: "https://host", "https://*.host" (the host and its subdomains), optionally
 * with a port. Plain http only for this machine (local development).
 */
export function parseOriginPattern(text) {
  const value = String(text ?? '').trim().replace(/\/+$/, '')
  const match = /^(https?):\/\/(\*\.)?([a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(value)
  if (!match) throw new SecretError(`not a site: "${text}" (use https://example.com or https://*.example.com)`)
  const [, scheme, wildcard, host, port] = match
  const lower = host.toLowerCase()
  if (!lower.includes('.') && lower !== 'localhost') throw new SecretError(`not a site: "${text}"`)
  if (scheme.toLowerCase() === 'http' && !['localhost', '127.0.0.1'].includes(lower)) throw new SecretError(`"${text}" is not https: credentials only go to https sites`)
  return { scheme: scheme.toLowerCase(), wildcard: Boolean(wildcard), host: lower, port: port ?? '' }
}

export function originMatches(pattern, origin) {
  let url
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  const p = typeof pattern === 'string' ? parseOriginPattern(pattern) : pattern
  if (url.protocol !== `${p.scheme}:`) return false
  if ((url.port || '') !== p.port) return false
  const host = url.hostname.toLowerCase()
  return host === p.host || (p.wildcard && host.endsWith(`.${p.host}`))
}

/** RFC 6238 TOTP: 6 digits, 30-second steps, HMAC-SHA1 over the base32 seed. */
export function totp(seed, now = Date.now()) {
  const key = base32Decode(seed)
  const counter = Buffer.alloc(8)
  counter.writeBigUInt64BE(BigInt(Math.floor(now / 1000 / 30)))
  const mac = createHmac('sha1', key).update(counter).digest()
  const offset = mac[mac.length - 1] & 0x0f
  const code = (mac.readUInt32BE(offset) & 0x7fffffff) % 1_000_000
  return String(code).padStart(6, '0')
}

function base32Decode(text) {
  const clean = String(text).toUpperCase().replace(/[\s=-]/g, '')
  if (!/^[A-Z2-7]+$/.test(clean)) throw new SecretError('the TOTP seed is not base32')
  let bits = 0
  let value = 0
  const out = []
  for (const char of clean) {
    value = (value << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(char)
    bits += 5
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff)
      bits -= 8
    }
  }
  return Buffer.from(out)
}

/** The key that seals the stored values; created (32 random bytes, mode 600) when missing. */
export function loadKey(file) {
  if (existsSync(file)) {
    const key = Buffer.from(readFileSync(file, 'utf8').trim(), 'base64')
    if (key.length !== 32) throw new Error(`${file} must hold a base64 32-byte key`)
    return key
  }
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const key = randomBytes(32)
  writeFileSync(file, `${key.toString('base64')}\n`, { mode: 0o600, flag: 'wx' })
  return key
}

/** What a sealed value is bound to: changing any of it in the file makes the value unreadable. */
const bound = record => Buffer.from(JSON.stringify(['circle-secret/2', record.id, record.origins, record.policy]))

function seal(key, record) {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', key, iv)
  cipher.setAAD(bound(record))
  const body = Buffer.concat([cipher.update(JSON.stringify(Object.fromEntries(SEALED.map(f => [f, record[f]]))), 'utf8'), cipher.final()])
  const rest = Object.fromEntries(Object.entries(record).filter(([field]) => !SEALED.includes(field)))
  return { ...rest, sealed: Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url') }
}

function unseal(key, { sealed, ...rest }) {
  const raw = Buffer.from(String(sealed), 'base64url')
  const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12), { authTagLength: 16 })
  decipher.setAAD(bound(rest))
  decipher.setAuthTag(raw.subarray(12, 28))
  return { ...rest, ...JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')) }
}

/** What anyone but the value's own field may see about a record. */
function publicInfo(record) {
  return {
    id: record.id,
    name: record.name,
    origins: record.origins,
    username: record.username ?? '',
    hasPassword: Boolean(record.password),
    hasTotp: Boolean(record.totpSeed),
    hint: record.password && record.password.length >= 8 ? `••••${record.password.slice(-2)}` : record.password ? '••••' : '',
    policy: record.policy ?? 'auto',
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    ...(record.lastUsedAt ? { lastUsedAt: record.lastUsedAt, lastUsedOn: record.lastUsedOn } : {}),
    ...(record.temporary ? { temporary: true, expiresAt: record.expiresAt } : {}),
  }
}

/** A handle from a name or a site: "NTU 账号" -> "ntu", "https://login.microsoftonline.com" -> "login-microsoftonline-com". */
export function suggestId(name, origin) {
  const slug = text =>
    String(text ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/, '')
  let host = ''
  try {
    host = parseOriginPattern(origin).host.replace(/^www\./, '')
  } catch {}
  const fromName = slug(name)
  return (fromName.length >= 2 ? fromName : '') || slug(host) || 'login'
}

export class SecretStore {
  constructor(file, { now = Date.now, keyFile = join(dirname(file), 'secrets.key'), log = () => {} } = {}) {
    this.file = file
    this.now = now
    this.log = log
    this.key = loadKey(keyFile)
    this.records = this.load()
    /** id -> record, for logins given for one task; never written to disk. */
    this.temporary = new Map()
  }

  /** Saved credentials; with `temporary`, also the ones given for the current task. */
  list({ temporary = false } = {}) {
    const saved = this.records.map(publicInfo)
    return temporary ? [...saved, ...this.liveTemporary().map(publicInfo)] : saved
  }

  get(id) {
    const record = this.find(id)
    return record ? publicInfo(record) : undefined
  }

  find(id) {
    return this.records.find(r => r.id === id) ?? this.liveTemporary().find(r => r.id === id)
  }

  liveTemporary() {
    const now = this.now()
    for (const [id, record] of this.temporary) if (record.expiresAt <= now) this.temporary.delete(id)
    return [...this.temporary.values()]
  }

  /** A new credential under a free handle derived from `suggested`, its name or its first site. */
  create(input, { temporary = false, suggested } = {}) {
    if (typeof input !== 'object' || input === null) throw new SecretError('body must be an object')
    const base = SECRET_ID.test(String(suggested ?? '')) ? suggested : suggestId(input.name, input.origins?.[0])
    let id = base
    for (let n = 2; this.find(id); n++) id = `${base.slice(0, 44)}-${n}`
    if (!temporary) return this.set(id, input)
    const record = this.build(id, input, undefined)
    record.temporary = true
    record.expiresAt = this.now() + TEMPORARY_MS
    this.temporary.set(id, record)
    return publicInfo(record)
  }

  /** Creates or updates. An omitted or empty password / totpSeed keeps the stored one; `totpSeed: null` removes it. */
  set(id, input) {
    if (!SECRET_ID.test(String(id))) throw new SecretError('the id must be lowercase letters, digits and dashes, like "ntu-portal"')
    if (typeof input !== 'object' || input === null) throw new SecretError('body must be an object')
    const record = this.build(id, input, this.records.find(r => r.id === id))
    this.temporary.delete(id)
    this.records = [...this.records.filter(r => r.id !== id), record].sort((a, b) => a.id.localeCompare(b.id))
    this.save()
    return publicInfo(record)
  }

  build(id, input, existing) {
    const name = str(input.name, 'name', 100)?.trim() || existing?.name || id
    const origins = input.origins ?? existing?.origins
    if (!Array.isArray(origins) || origins.length === 0 || origins.length > 20) throw new SecretError('list 1 to 20 sites the credential may be used on')
    for (const origin of origins) parseOriginPattern(origin)
    const username = str(input.username, 'username', 320) ?? existing?.username ?? ''
    const password = nonEmpty(str(input.password, 'password', MAX_VALUE)) ?? existing?.password
    if (!password) throw new SecretError('a password is required')
    let totpSeed = existing?.totpSeed
    if (input.totpSeed === null) totpSeed = undefined
    else if (nonEmpty(str(input.totpSeed, 'totpSeed', 256))) {
      totp(input.totpSeed) // validates
      totpSeed = input.totpSeed.toUpperCase().replace(/[\s=-]/g, '')
    }
    const policy = input.policy ?? existing?.policy ?? 'auto'
    if (!POLICIES.includes(policy)) throw new SecretError(`policy must be one of ${POLICIES.join(', ')}`)
    const now = this.now()
    return {
      id,
      name,
      origins: [...new Set(origins.map(o => String(o).trim().replace(/\/+$/, '')))],
      username,
      password,
      ...(totpSeed ? { totpSeed } : {}),
      policy,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      ...(existing?.lastUsedAt ? { lastUsedAt: existing.lastUsedAt, lastUsedOn: existing.lastUsedOn } : {}),
    }
  }

  delete(id) {
    const before = this.records.length
    this.records = this.records.filter(r => r.id !== id)
    if (this.records.length !== before) this.save()
    return this.temporary.delete(id) || before !== this.records.length
  }

  /**
   * The value of one field, for a page on `origin`. Throws when the credential is unknown, the
   * field is empty, or the site is not one it is bound to. `authorize(info, origin)` runs once the
   * site checks out and before the value is read: it throws to stop (e.g. to ask the user first).
   */
  resolve(id, field, origin, { authorize } = {}) {
    const record = this.find(id)
    if (!record) throw new SecretError(`no credential "${id}"; call secrets_list`, 'unknown')
    if (!FIELDS.includes(field)) throw new SecretError(`field must be one of ${FIELDS.join(', ')}`)
    if (!record.origins.some(pattern => originMatches(pattern, origin))) {
      throw new SecretError(`credential "${id}" is not for ${origin} (it is for ${record.origins.join(', ')}). Nothing was typed.`, 'origin')
    }
    authorize?.(publicInfo(record), origin)
    let value
    if (field === 'username') value = record.username
    else if (field === 'password') value = record.password
    else {
      if (!record.totpSeed) throw new SecretError(`credential "${id}" has no one-time code set up`)
      value = totp(record.totpSeed, this.now())
    }
    if (!value) throw new SecretError(`credential "${id}" has no ${field}`)
    record.lastUsedAt = this.now()
    record.lastUsedOn = origin
    if (!record.temporary) this.save()
    return value
  }

  /** Replaces every stored password (and live one-time code) in text with a placeholder. */
  redact(text) {
    let out = String(text)
    for (const record of [...this.records, ...this.temporary.values()]) {
      if (record.password && record.password.length >= 4) out = out.split(record.password).join(`[secret:${record.id}.password]`)
      if (record.totpSeed) {
        const now = this.now()
        for (const code of [totp(record.totpSeed, now - 30_000), totp(record.totpSeed, now), totp(record.totpSeed, now + 30_000)]) {
          out = out.split(code).join(`[secret:${record.id}.totp]`)
        }
      }
    }
    return out
  }

  load() {
    if (!existsSync(this.file)) return []
    const value = JSON.parse(readFileSync(this.file, 'utf8'))
    const stored = Array.isArray(value?.secrets) ? value.secrets : []
    if (value?.version !== VERSION) {
      // Values in the clear (format 1): not kept, so no readable password stays on the disk.
      this.log(`dropped ${stored.length} login(s) stored in an old, unencrypted format: add them again`)
      this.save([])
      return []
    }
    const records = []
    for (const item of stored) {
      try {
        records.push(unseal(this.key, item))
      } catch {
        this.log(`login "${item?.id}" cannot be opened (another key, or the file was changed)`)
      }
    }
    if (records.length < stored.length) {
      // Keep what could not be opened (its key may come back), away from the file saves replace.
      const aside = `${this.file}.unreadable-${this.now()}`
      renameSync(this.file, aside)
      this.log(`kept the unreadable file as ${aside}`)
      this.save(records)
    }
    return records
  }

  save(records = this.records) {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
    const part = `${this.file}.part`
    writeFileSync(part, `${JSON.stringify({ version: VERSION, secrets: records.map(r => seal(this.key, r)) }, null, 2)}\n`, { mode: 0o600 })
    renameSync(part, this.file)
  }
}

function str(value, field, max) {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length > max) throw new SecretError(`${field} must be a string of at most ${max} characters`)
  return value
}

const nonEmpty = value => (typeof value === 'string' && value !== '' ? value : undefined)
