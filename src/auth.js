// Auth primitives for the phone remote. No DSH imports; everything here is standard Node.
import crypto from 'node:crypto'

export const COOKIE_NAME = 'dsh_phone_auth'

/** 32 random bytes as URL-safe text. */
export function newAccessKey() {
  return crypto.randomBytes(32).toString('base64url')
}

/** Compare two arbitrary strings without leaking length/timing through early exit. */
export function safeEqual(left, right) {
  const a = crypto.createHash('sha256').update(String(left ?? '')).digest()
  const b = crypto.createHash('sha256').update(String(right ?? '')).digest()
  return crypto.timingSafeEqual(a, b)
}

function signature(accessKey, expiresAt) {
  return crypto
    .createHmac('sha256', accessKey)
    .update(`dsh-phone-remote:v1:${expiresAt}`)
    .digest('base64url')
}

/**
 * Mint a stateless login cookie. Its HMAC is derived from the current access key,
 * so rotating the key invalidates every cookie immediately.
 */
export function mintCookie(accessKey, days) {
  const lifetimeMs = Math.max(1, Number(days) || 30) * 24 * 60 * 60 * 1000
  const expiresAt = Date.now() + lifetimeMs
  return {
    name: COOKIE_NAME,
    value: `v1.${expiresAt}.${signature(accessKey, expiresAt)}`,
    expiresAt,
    maxAge: Math.floor(lifetimeMs / 1000),
  }
}

/** @returns the cookie's expiry when valid, otherwise null. */
export function verifyCookie(accessKey, cookieValue) {
  if (typeof cookieValue !== 'string') return null
  const parts = cookieValue.split('.')
  if (parts.length !== 3 || parts[0] !== 'v1') return null
  const expiresAt = Number(parts[1])
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) return null
  if (!safeEqual(parts[2], signature(accessKey, expiresAt))) return null
  return expiresAt
}

export function parseCookies(header) {
  const result = {}
  if (typeof header !== 'string') return result
  for (const part of header.split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    const name = part.slice(0, index).trim()
    const value = part.slice(index + 1).trim()
    if (!name) continue
    try {
      result[name] = decodeURIComponent(value)
    } catch {
      result[name] = value
    }
  }
  return result
}

export function cookieHeader(cookie, { secure }) {
  const pieces = [
    `${cookie.name}=${cookie.value}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${cookie.maxAge}`,
    `Expires=${new Date(cookie.expiresAt).toUTCString()}`,
  ]
  if (secure) pieces.push('Secure')
  return pieces.join('; ')
}

export function clearCookieHeader({ secure }) {
  const pieces = [
    `${COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=0',
    'Expires=Thu, 01 Jan 1970 00:00:00 GMT',
  ]
  if (secure) pieces.push('Secure')
  return pieces.join('; ')
}
