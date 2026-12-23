import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import dotenv from 'dotenv';

dotenv.config();

const DEFAULT_DEV_SECRET = 'digital_watchdog_default_jwt_secret_change_in_production';
const RAW_SECRET = (process.env.JWT_SECRET || '').trim();
const IS_PROD = process.env.NODE_ENV === 'production';

if (IS_PROD) {
  if (!RAW_SECRET || RAW_SECRET === DEFAULT_DEV_SECRET || RAW_SECRET.includes('change_in_production') || RAW_SECRET.length < 16) {
    throw new Error('[SECURITY FATAL] JWT_SECRET must be set to a strong secret (>=16 chars, ideally 64 hex chars) in production.');
  }
  if (RAW_SECRET.length < 32) {
    console.warn('[SECURITY WARNING] JWT_SECRET is shorter than 32 characters. Rotate to a 64-char random hex secret when convenient.');
  }
}

const JWT_SECRET = RAW_SECRET || DEFAULT_DEV_SECRET;
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '7d';

/**
 * Returns an isolated domain-separated HMAC signing key (e.g. for pre-signed evidence URLs)
 * without ever falling back to a hardcoded production literal.
 */
export function getDerivedSigningKey(domain = 'dw-signed-media-v1', explicitEnvKey = null) {
  const explicit = explicitEnvKey ? String(explicitEnvKey).trim() : '';
  if (explicit && !explicit.includes('change_in_prod') && explicit.length >= 16) {
    return explicit;
  }
  return crypto.createHmac('sha256', JWT_SECRET).update(domain).digest('hex');
}

/**
 * Sign JWT token containing userId, businessId, role, and token version (tv)
 * @param {object} payload - { userId, businessId, role, tv, ... }
 * @param {string} [expiresIn]
 * @returns {string} Signed JWT
 */
export function signToken(payload, expiresIn = JWT_EXPIRES_IN) {
  return jwt.sign(payload, JWT_SECRET, {
    expiresIn,
    issuer: 'digital-watchdog-auth',
    audience: 'digital-watchdog-client'
  });
}

/**
 * Verify and decode JWT token
 * @param {string} token
 * @returns {object} Decoded payload
 */
export function verifyToken(token) {
  return jwt.verify(token, JWT_SECRET, {
    issuer: 'digital-watchdog-auth',
    audience: 'digital-watchdog-client'
  });
}
