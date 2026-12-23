import crypto from 'crypto';
import pool from '../config/db.js';

const REDACTED_KEYS = new Set([
  'password',
  'new_password',
  'current_password',
  'password_hash',
  'token',
  'jwt',
  'otp',
  'code',
  'secret',
  'secret_key',
  'api_key',
  'id_number',
  'nin',
  'bvn',
  'authorization'
]);

function sanitizeDetails(input) {
  if (!input || typeof input !== 'object') return null;
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (REDACTED_KEYS.has(String(k).toLowerCase())) {
      out[k] = '[REDACTED]';
    } else if (v && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = sanitizeDetails(v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Structured Security Audit Logger (NDPA § 39 Security Safeguards & Incident Forensics)
 * Non-blocking: never breaks a user request if logging encounters an issue,
 * and strictly scrubs secrets/PII before writing to MySQL.
 */
export class SecurityAuditService {
  static async log({
    eventType,
    severity = 'info',
    actorUserId = null,
    actorBusinessId = null,
    ipAddress = null,
    userAgent = null,
    requestId = null,
    details = null
  }) {
    if (!eventType) return null;
    const id = crypto.randomUUID();
    const safeSeverity = ['info', 'warning', 'critical'].includes(severity) ? severity : 'info';
    const safeDetails = sanitizeDetails(details);

    try {
      await pool.query(
        `INSERT INTO security_audit_logs (
          id, event_type, severity, actor_user_id, actor_business_id,
          ip_address, user_agent, request_id, details_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
        [
          id,
          String(eventType).slice(0, 80),
          safeSeverity,
          actorUserId || null,
          actorBusinessId || null,
          ipAddress ? String(ipAddress).slice(0, 64) : null,
          userAgent ? String(userAgent).slice(0, 512) : null,
          requestId ? String(requestId).slice(0, 64) : null,
          safeDetails ? JSON.stringify(safeDetails) : null
        ]
      );
      return id;
    } catch (err) {
      console.warn('[SecurityAudit Warning]:', err.message);
      return null;
    }
  }

  static logFromReq(req, { eventType, severity = 'info', actorUserId, actorBusinessId, details = null }) {
    return this.log({
      eventType,
      severity,
      actorUserId: actorUserId !== undefined ? actorUserId : (req?.userId || null),
      actorBusinessId: actorBusinessId !== undefined ? actorBusinessId : (req?.businessId || null),
      ipAddress: req?.ip || null,
      userAgent: req?.headers?.['user-agent'] || null,
      requestId: req?.requestId || null,
      details
    });
  }
}

export default SecurityAuditService;
