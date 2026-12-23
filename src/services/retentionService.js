import pool from '../config/db.js';

let initialTimer = null;
let intervalTimer = null;

/**
 * Automated NDPA 2023 Section 24(1)(d) Storage-Limitation Cleanup
 * Purges transient authentication and invitation artifacts once no longer needed.
 * Sealed bilateral deal records remain untouched for statutory 6-year retention.
 */
export async function runRetentionCleanup() {
  const summary = {
    otp_deleted: 0,
    invitations_deleted: 0,
    idempotency_deleted: 0
  };

  try {
    // 1. Purge expired or consumed OTP records older than 24 hours
    const [otpRes] = await pool.query(
      `DELETE FROM otp_verifications
       WHERE expires_at < DATE_SUB(NOW(), INTERVAL 24 HOUR)
          OR (consumed_at IS NOT NULL AND consumed_at < DATE_SUB(NOW(), INTERVAL 24 HOUR))`
    );
    summary.otp_deleted = otpRes?.affectedRows || 0;
  } catch (err) {
    console.warn('[Retention Cleanup OTP Warning]:', err.message);
  }

  try {
    // 2. Purge expired/unaccepted deal invitations older than 30 days
    const [invRes] = await pool.query(
      `DELETE FROM deal_invitations
       WHERE status = 'pending'
         AND expires_at < DATE_SUB(NOW(), INTERVAL 30 DAY)`
    );
    summary.invitations_deleted = invRes?.affectedRows || 0;
  } catch (err) {
    console.warn('[Retention Cleanup Invitations Warning]:', err.message);
  }

  try {
    // 3. Purge stale idempotency keys older than 7 days
    const [idemRes] = await pool.query(
      `DELETE FROM idempotency_keys
       WHERE created_at < DATE_SUB(NOW(), INTERVAL 7 DAY)`
    );
    summary.idempotency_deleted = idemRes?.affectedRows || 0;
  } catch {
    // Table optional in some deployments
  }

  if (summary.otp_deleted + summary.invitations_deleted + summary.idempotency_deleted > 0) {
    console.log('[NDPA Retention Cleanup]: Purged stale transient records:', summary);
  }

  return summary;
}

export function startRetentionScheduler() {
  stopRetentionScheduler();
  // Run initial sweep 60s after boot, then every 6 hours
  initialTimer = setTimeout(() => {
    runRetentionCleanup().catch(() => {});
  }, 60 * 1000);
  if (initialTimer.unref) initialTimer.unref();

  intervalTimer = setInterval(() => {
    runRetentionCleanup().catch(() => {});
  }, 6 * 60 * 60 * 1000);
  if (intervalTimer.unref) intervalTimer.unref();
}

export function stopRetentionScheduler() {
  if (initialTimer) {
    clearTimeout(initialTimer);
    initialTimer = null;
  }
  if (intervalTimer) {
    clearInterval(intervalTimer);
    intervalTimer = null;
  }
}
