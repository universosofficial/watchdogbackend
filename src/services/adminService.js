import crypto from 'crypto';
import pool from '../config/db.js';
import { AppError } from '../utils/response.js';
import { isUserPlatformAdmin } from '../middleware/auth.js';
import KycService from './integrations/kycService.js';
import AiWarningService from './aiWarningService.js';
import SecurityAuditService from './securityAuditService.js';

function sanitizeDisplayEmail(email) {
  if (!email || typeof email !== 'string') return null;
  const trimmed = email.trim();
  if (!trimmed || /@phone\.digitalwatchdog\.ng$/i.test(trimmed)) return null;
  return trimmed;
}

export class AdminService {
  /**
   * Dashboard summary metrics & recent admin activity
   */
  static async getOverview() {
    const [[userStats]] = await pool.query(
      `SELECT
         COUNT(*) AS total_users,
         SUM(CASE WHEN is_id_verified = 1 OR id_status = 'verified' THEN 1 ELSE 0 END) AS verified_users,
         SUM(CASE WHEN id_status = 'pending' AND id_document_url IS NOT NULL THEN 1 ELSE 0 END) AS pending_reviews,
         SUM(CASE WHEN moderation_status = 'warned' THEN 1 ELSE 0 END) AS warned_users,
         SUM(CASE WHEN moderation_status = 'restricted' THEN 1 ELSE 0 END) AS restricted_users,
         SUM(CASE WHEN moderation_status = 'blocked' THEN 1 ELSE 0 END) AS blocked_users,
         SUM(CASE WHEN is_platform_admin = 1 THEN 1 ELSE 0 END) AS admin_users
       FROM users
       WHERE is_active = 1`
    );

    const [[warningStats]] = await pool.query(
      `SELECT
         SUM(CASE WHEN status IN ('active', 'escalated') THEN 1 ELSE 0 END) AS active_warnings,
         SUM(CASE WHEN status IN ('active', 'escalated') AND severity IN ('critical', 'high') THEN 1 ELSE 0 END) AS high_risk_warnings,
         SUM(CASE WHEN source = 'ai' AND status IN ('active', 'escalated') THEN 1 ELSE 0 END) AS ai_warnings,
         SUM(CASE WHEN source = 'admin' AND status IN ('active', 'escalated') THEN 1 ELSE 0 END) AS admin_warnings
       FROM user_warnings`
    );

    const [[dealStats]] = await pool.query(
      `SELECT
         COUNT(*) AS total_deals,
         SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active_deals,
         SUM(CASE WHEN status = 'disputed' THEN 1 ELSE 0 END) AS disputed_deals,
         SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed_deals
       FROM deals`
    );

    const [recentActions] = await pool.query(
      `SELECT
         a.id, a.action_type, a.reason, a.metadata_json, a.created_at,
         COALESCE(adm_a.full_name, admin_u.full_name, 'Watchdog Admin') AS admin_name,
         target_u.id AS target_user_id,
         target_u.full_name AS target_user_name,
         target_u.phone AS target_user_phone
       FROM admin_moderation_actions a
       LEFT JOIN admin_accounts adm_a ON adm_a.id = a.admin_user_id
       LEFT JOIN users admin_u ON admin_u.id = a.admin_user_id
       LEFT JOIN users target_u ON target_u.id = a.target_user_id
       ORDER BY a.created_at DESC
       LIMIT 12`
    );

    return {
      users: {
        total: Number(userStats?.total_users || 0),
        verified: Number(userStats?.verified_users || 0),
        pending_review: Number(userStats?.pending_reviews || 0),
        warned: Number(userStats?.warned_users || 0),
        restricted: Number(userStats?.restricted_users || 0),
        blocked: Number(userStats?.blocked_users || 0),
        admins: Number(userStats?.admin_users || 0)
      },
      warnings: {
        active: Number(warningStats?.active_warnings || 0),
        high_risk: Number(warningStats?.high_risk_warnings || 0),
        ai_generated: Number(warningStats?.ai_warnings || 0),
        admin_issued: Number(warningStats?.admin_warnings || 0)
      },
      deals: {
        total: Number(dealStats?.total_deals || 0),
        active: Number(dealStats?.active_deals || 0),
        disputed: Number(dealStats?.disputed_deals || 0),
        completed: Number(dealStats?.completed_deals || 0)
      },
      ai_llm_enabled: Boolean((process.env.GEMINI_API_KEY || '').trim() || (process.env.OPENAI_API_KEY || '').trim()),
      manual_review_enabled: process.env.KYC_REQUIRE_MANUAL_REVIEW === 'true',
      recent_actions: recentActions.map(a => ({
        ...a,
        metadata: typeof a.metadata_json === 'string' ? JSON.parse(a.metadata_json || '{}') : (a.metadata_json || {})
      }))
    };
  }

  /**
   * Searchable & filterable user directory for Admin Portal + User Information Review
   */
  static async listUsers({ search = '', moderationStatus = 'all', idStatus = 'all', minRisk = 0, page = 1, limit = 30 } = {}) {
    const pageNum = Math.max(1, parseInt(page, 10) || 1);
    const limitNum = Math.min(Math.max(parseInt(limit, 10) || 30, 1), 100);
    const offset = (pageNum - 1) * limitNum;

    const where = ['u.is_active = 1'];
    const params = [];

    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      where.push(`(
        u.full_name LIKE ? OR
        u.phone LIKE ? OR
        u.email LIKE ? OR
        EXISTS (
          SELECT 1 FROM business_members bm_s
          INNER JOIN businesses b_s ON b_s.id = bm_s.business_id
          WHERE bm_s.user_id = u.id AND b_s.name LIKE ?
        )
      )`);
      params.push(q, q, q, q);
    }

    if (['active', 'warned', 'restricted', 'blocked'].includes(moderationStatus)) {
      where.push('u.moderation_status = ?');
      params.push(moderationStatus);
    }

    if (['pending', 'verified', 'rejected', 'unverified'].includes(idStatus)) {
      if (idStatus === 'pending') {
        where.push("u.id_status = 'pending' AND u.id_document_url IS NOT NULL");
      } else {
        where.push('u.id_status = ?');
        params.push(idStatus);
      }
    }

    const parsedRisk = parseInt(minRisk, 10) || 0;
    if (parsedRisk > 0) {
      where.push('u.risk_score >= ?');
      params.push(parsedRisk);
    }

    const whereClause = where.join(' AND ');

    const [[countRow]] = await pool.query(
      `SELECT COUNT(*) AS total FROM users u WHERE ${whereClause}`,
      params
    );
    const total = Number(countRow?.total || 0);

    const [rows] = await pool.query(
      `SELECT
         u.id,
         u.full_name,
         u.phone,
         u.email,
         u.account_type,
         u.country_code,
         u.default_currency,
         u.phone_verified_at,
         u.is_biometric_verified,
         u.biometric_confidence,
         u.is_id_verified,
         u.id_type,
         u.id_number,
         u.id_status,
         u.id_verified_at,
         u.id_review_notes,
         u.verification_method,
         u.kyc_tier,
         u.is_platform_admin,
         u.moderation_status,
         u.moderation_reason,
         u.moderated_at,
         u.restriction_expires_at,
         u.warning_count,
         u.risk_score,
         u.created_at,
         u.updated_at,
         (u.id_document_url IS NOT NULL) AS has_id_document,
         (SELECT b.name FROM business_members bm INNER JOIN businesses b ON b.id = bm.business_id WHERE bm.user_id = u.id ORDER BY FIELD(bm.role, 'owner', 'staff'), bm.created_at ASC LIMIT 1) AS business_name,
         (SELECT b.is_bank_verified FROM business_members bm INNER JOIN businesses b ON b.id = bm.business_id WHERE bm.user_id = u.id ORDER BY b.is_bank_verified DESC, bm.created_at ASC LIMIT 1) AS is_bank_verified,
         (SELECT COUNT(*) FROM user_warnings uw WHERE uw.user_id = u.id AND uw.status IN ('active', 'escalated')) AS active_warnings_count,
         (SELECT COUNT(*) FROM deals d WHERE d.creator_business_id IN (SELECT bm2.business_id FROM business_members bm2 WHERE bm2.user_id = u.id) OR d.counterparty_business_id IN (SELECT bm3.business_id FROM business_members bm3 WHERE bm3.user_id = u.id)) AS deals_count
       FROM users u
       WHERE ${whereClause}
       ORDER BY
         CASE WHEN u.id_status = 'pending' AND u.id_document_url IS NOT NULL THEN 0 ELSE 1 END,
         u.risk_score DESC,
         u.created_at DESC
       LIMIT ? OFFSET ?`,
      [...params, limitNum, offset]
    );

    return {
      total,
      page: pageNum,
      limit: limitNum,
      total_pages: Math.max(1, Math.ceil(total / limitNum)),
      users: rows.map(r => ({
        ...r,
        email: sanitizeDisplayEmail(r.email),
        phone_verified: Boolean(r.phone_verified_at),
        is_biometric_verified: Boolean(r.is_biometric_verified),
        is_id_verified: Boolean(r.is_id_verified || r.id_status === 'verified'),
        is_bank_verified: Boolean(r.is_bank_verified),
        has_id_document: Boolean(r.has_id_document),
        is_platform_admin: isUserPlatformAdmin(r),
        warning_count: Number(r.warning_count || 0),
        active_warnings_count: Number(r.active_warnings_count || 0),
        risk_score: Number(r.risk_score || 0),
        deals_count: Number(r.deals_count || 0)
      }))
    };
  }

  /**
   * Complete Pre-Verification User Information Review Dossier
   */
  static async getUserReviewDossier(userId) {
    const [userRows] = await pool.query(
      `SELECT
         id, full_name, phone, email, avatar_url, account_type, country_code, default_currency,
         active_persona, phone_verified_at, is_biometric_verified, biometric_confidence, biometric_verified_at,
         is_id_verified, id_type, id_number, id_status, id_verified_at, id_review_notes, id_reviewed_at,
         verification_method, kyc_tier, is_platform_admin, is_active,
         moderation_status, moderation_reason, moderated_by, moderated_at, restriction_expires_at,
         warning_count, risk_score, failed_login_attempts, locked_until, created_at, updated_at,
         (id_document_url IS NOT NULL) AS has_id_document
       FROM users
       WHERE id = ?`,
      [userId]
    );

    if (userRows.length === 0) {
      throw new AppError('User account not found.', 404, 'USER_NOT_FOUND');
    }
    const rawUser = userRows[0];

    const [businesses] = await pool.query(
      `SELECT
         b.id, b.name, b.entity_type, b.rc_number, b.address, b.country_code,
         b.bank_name, b.bank_code, b.verified_account_number, b.verified_account_name,
         b.is_bank_verified, b.bank_verified_at, b.verification_status,
         b.business_tier, b.trust_score, b.trust_status, bm.role, bm.created_at AS joined_at
       FROM business_members bm
       INNER JOIN businesses b ON b.id = bm.business_id
       WHERE bm.user_id = ?
       ORDER BY FIELD(bm.role, 'owner', 'staff'), bm.created_at ASC`,
      [userId]
    );

    const bizIds = businesses.map(b => b.id);
    let recentDeals = [];
    if (bizIds.length > 0) {
      const ph = bizIds.map(() => '?').join(',');
      const [dRows] = await pool.query(
        `SELECT d.id, d.reference_no, d.title, d.amount, d.currency, d.status, d.deal_type, d.creator_role, d.created_at,
                b1.name AS creator_name, b2.name AS counterparty_name
         FROM deals d
         LEFT JOIN businesses b1 ON b1.id = d.creator_business_id
         LEFT JOIN businesses b2 ON b2.id = d.counterparty_business_id
         WHERE d.creator_business_id IN (${ph}) OR d.counterparty_business_id IN (${ph})
         ORDER BY d.created_at DESC
         LIMIT 10`,
        [...bizIds, ...bizIds]
      );
      recentDeals = dRows;
    }

    const [warnings] = await pool.query(
      `SELECT w.*, d.reference_no AS deal_ref, d.title AS deal_title,
              COALESCE(adm_a.full_name, admin_u.full_name) AS created_by_admin_name
       FROM user_warnings w
       LEFT JOIN deals d ON d.id = w.deal_id
       LEFT JOIN admin_accounts adm_a ON adm_a.id = w.created_by_admin_id
       LEFT JOIN users admin_u ON admin_u.id = w.created_by_admin_id
       WHERE w.user_id = ?
       ORDER BY w.created_at DESC
       LIMIT 20`,
      [userId]
    );

    const [moderationHistory] = await pool.query(
      `SELECT a.*, COALESCE(adm_a.full_name, admin_u.full_name, 'Watchdog Admin') AS admin_name
       FROM admin_moderation_actions a
       LEFT JOIN admin_accounts adm_a ON adm_a.id = a.admin_user_id
       LEFT JOIN users admin_u ON admin_u.id = a.admin_user_id
       WHERE a.target_user_id = ?
       ORDER BY a.created_at DESC
       LIMIT 20`,
      [userId]
    );

    const [idLogs] = await pool.query(
      `SELECT id, id_type, id_number, status, notes, created_at
       FROM id_verification_logs
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT 10`,
      [userId]
    ).catch(() => [[]]);

    const [bankLogs] = await pool.query(
      `SELECT id, account_number, bank_code, resolved_name, match_score, status, created_at
       FROM bank_verification_logs
       WHERE user_id = ?
       ORDER BY created_at DESC
       LIMIT 10`,
      [userId]
    ).catch(() => [[]]);

    const aiRiskBriefing = await AiWarningService.evaluateUserRiskProfile(userId);

    return {
      user: {
        ...rawUser,
        email: sanitizeDisplayEmail(rawUser.email),
        phone_verified: Boolean(rawUser.phone_verified_at),
        is_biometric_verified: Boolean(rawUser.is_biometric_verified),
        is_id_verified: Boolean(rawUser.is_id_verified || rawUser.id_status === 'verified'),
        has_id_document: Boolean(rawUser.has_id_document),
        is_platform_admin: isUserPlatformAdmin(rawUser),
        warning_count: Number(rawUser.warning_count || 0),
        risk_score: Number(aiRiskBriefing?.risk_score ?? rawUser.risk_score ?? 0)
      },
      businesses: businesses.map(b => ({
        ...b,
        is_bank_verified: Boolean(b.is_bank_verified)
      })),
      ai_risk_briefing: aiRiskBriefing,
      recent_deals: recentDeals,
      warnings: warnings.map(w => ({
        ...w,
        signals: typeof w.signals_json === 'string' ? JSON.parse(w.signals_json || '[]') : (w.signals_json || [])
      })),
      moderation_history: moderationHistory.map(m => ({
        ...m,
        metadata: typeof m.metadata_json === 'string' ? JSON.parse(m.metadata_json || '{}') : (m.metadata_json || {})
      })),
      id_verification_logs: idLogs,
      bank_verification_logs: bankLogs
    };
  }

  /**
   * Approve or reject a user's pre-verification submission and log it in admin_moderation_actions
   */
  static async reviewUserVerification({ adminUserId, targetUserId, decision, notes = '', ipAddress = null }) {
    const result = await KycService.reviewGovernmentId({
      targetUserId,
      adminUserId,
      decision,
      notes
    });

    const actionType = decision === 'approve' ? 'approve_kyc' : 'reject_kyc';
    await pool.query(
      `INSERT INTO admin_moderation_actions (
        id, admin_user_id, target_user_id, action_type, reason, metadata_json, ip_address, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        crypto.randomUUID(),
        adminUserId,
        targetUserId,
        actionType,
        String(notes || (decision === 'approve' ? 'User info & ID verified' : 'ID rejected')).slice(0, 500),
        JSON.stringify({ id_status: result.id_status }),
        ipAddress ? String(ipAddress).slice(0, 64) : null
      ]
    );

    SecurityAuditService.log({
      eventType: decision === 'approve' ? 'admin.kyc_approved' : 'admin.kyc_rejected',
      severity: 'info',
      actorUserId: adminUserId,
      ipAddress,
      details: { target_user_id: targetUserId, id_status: result.id_status, notes: result.review_notes }
    });

    return result;
  }

  /**
   * Warn, Restrict, Block, or Restore a user account with immediate enforcement
   */
  static async moderateUser({ adminUserId, targetUserId, action, reason = '', durationDays = null, severity = 'high', ipAddress = null }) {
    const cleanAction = String(action || '').toLowerCase().trim();
    if (!['warn', 'restrict', 'block', 'restore'].includes(cleanAction)) {
      throw new AppError("Action must be 'warn', 'restrict', 'block', or 'restore'.", 400, 'INVALID_MODERATION_ACTION');
    }

    if (adminUserId === targetUserId && cleanAction !== 'restore') {
      throw new AppError('You cannot warn, restrict, or block your own admin account.', 400, 'SELF_MODERATION_FORBIDDEN');
    }

    const cleanReason = String(reason || '').trim().slice(0, 500);
    if (cleanAction !== 'restore' && cleanReason.length < 4) {
      throw new AppError('Please enter a short reason (at least 4 characters) so it is recorded clearly.', 400, 'REASON_REQUIRED');
    }

    const [targetRows] = await pool.query(
      'SELECT id, full_name, phone, moderation_status, token_version FROM users WHERE id = ?',
      [targetUserId]
    );
    if (targetRows.length === 0) {
      throw new AppError('User account not found.', 404, 'USER_NOT_FOUND');
    }
    const target = targetRows[0];

    let createdWarning = null;
    let nextStatus = target.moderation_status || 'active';
    let expiresAt = null;

    if (cleanAction === 'warn') {
      const safeSeverity = ['low', 'medium', 'high', 'critical'].includes(severity) ? severity : 'high';
      createdWarning = await AiWarningService.createWarning({
        userId: targetUserId,
        dealId: null,
        source: 'admin',
        severity: safeSeverity,
        category: 'admin_warning',
        title: 'Official Warning from Watchdog Team',
        message: cleanReason,
        signals: ['Direct admin warning issued from Watchdog Admin Portal'],
        riskScore: safeSeverity === 'critical' ? 80 : (safeSeverity === 'high' ? 55 : 35),
        createdByAdminId: adminUserId,
        dedupMinutes: 0
      });

      await pool.query(
        `UPDATE users
         SET moderation_reason = ?,
             moderated_by = ?,
             moderated_at = NOW(),
             updated_at = NOW()
         WHERE id = ?`,
        [cleanReason, adminUserId, targetUserId]
      );
      nextStatus = target.moderation_status === 'active' ? 'warned' : target.moderation_status;
    } else if (cleanAction === 'restrict') {
      const days = durationDays ? Math.min(365, Math.max(1, parseInt(durationDays, 10))) : null;
      if (days) {
        expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString();
      }
      await pool.query(
        `UPDATE users
         SET moderation_status = 'restricted',
             moderation_reason = ?,
             moderated_by = ?,
             moderated_at = NOW(),
             restriction_expires_at = ${days ? 'DATE_ADD(NOW(), INTERVAL ? DAY)' : 'NULL'},
             updated_at = NOW()
         WHERE id = ?`,
        days ? [cleanReason, adminUserId, days, targetUserId] : [cleanReason, adminUserId, targetUserId]
      );

      createdWarning = await AiWarningService.createWarning({
        userId: targetUserId,
        dealId: null,
        source: 'admin',
        severity: 'high',
        category: 'account_restricted',
        title: 'Your account is temporarily restricted',
        message: `You cannot start or join new deals right now. Reason: ${cleanReason}`,
        signals: [days ? `Restricted for ${days} day(s)` : 'Restricted until reviewed by Watchdog'],
        riskScore: 70,
        createdByAdminId: adminUserId,
        dedupMinutes: 0
      });
      nextStatus = 'restricted';
    } else if (cleanAction === 'block') {
      // Immediately revoke all existing JWTs by bumping token_version
      await pool.query(
        `UPDATE users
         SET moderation_status = 'blocked',
             moderation_reason = ?,
             moderated_by = ?,
             moderated_at = NOW(),
             restriction_expires_at = NULL,
             token_version = COALESCE(token_version, 1) + 1,
             updated_at = NOW()
         WHERE id = ?`,
        [cleanReason, adminUserId, targetUserId]
      );
      nextStatus = 'blocked';
    } else if (cleanAction === 'restore') {
      await pool.query(
        `UPDATE users
         SET moderation_status = 'active',
             moderation_reason = NULL,
             moderated_by = ?,
             moderated_at = NOW(),
             restriction_expires_at = NULL,
             failed_login_attempts = 0,
             locked_until = NULL,
             updated_at = NOW()
         WHERE id = ?`,
        [adminUserId, targetUserId]
      );
      nextStatus = 'active';
    }

    const actionId = crypto.randomUUID();
    await pool.query(
      `INSERT INTO admin_moderation_actions (
        id, admin_user_id, target_user_id, action_type, reason, metadata_json, ip_address, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        actionId,
        adminUserId,
        targetUserId,
        cleanAction,
        cleanReason || 'Account restored to normal access',
        JSON.stringify({
          previous_status: target.moderation_status,
          new_status: nextStatus,
          duration_days: durationDays || null,
          warning_id: createdWarning?.id || null
        }),
        ipAddress ? String(ipAddress).slice(0, 64) : null
      ]
    );

    SecurityAuditService.log({
      eventType: `admin.user_${cleanAction}`,
      severity: cleanAction === 'block' ? 'critical' : 'warning',
      actorUserId: adminUserId,
      ipAddress,
      details: {
        target_user_id: targetUserId,
        previous_status: target.moderation_status,
        new_status: nextStatus,
        reason: cleanReason || 'Restored'
      }
    });

    return {
      action_id: actionId,
      user_id: targetUserId,
      full_name: target.full_name,
      action: cleanAction,
      moderation_status: nextStatus,
      moderation_reason: cleanAction === 'restore' ? null : cleanReason,
      restriction_expires_at: expiresAt,
      warning: createdWarning
    };
  }

  /**
   * Grant or revoke Platform Admin access on a user
   */
  static async setAdminRole({ adminUserId, targetUserId, isAdmin, reason = '', ipAddress = null }) {
    const grant = isAdmin === true || isAdmin === 'true' || isAdmin === 1;
    if (adminUserId === targetUserId && !grant) {
      throw new AppError('You cannot remove your own admin access.', 400, 'CANNOT_DEMOTE_SELF');
    }

    const [targetRows] = await pool.query('SELECT id, full_name FROM users WHERE id = ? AND is_active = 1', [targetUserId]);
    if (targetRows.length === 0) {
      throw new AppError('User account not found.', 404, 'USER_NOT_FOUND');
    }

    await pool.query('UPDATE users SET is_platform_admin = ?, updated_at = NOW() WHERE id = ?', [grant ? 1 : 0, targetUserId]);

    const actionType = grant ? 'grant_admin' : 'revoke_admin';
    await pool.query(
      `INSERT INTO admin_moderation_actions (
        id, admin_user_id, target_user_id, action_type, reason, metadata_json, ip_address, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        crypto.randomUUID(),
        adminUserId,
        targetUserId,
        actionType,
        String(reason || (grant ? 'Granted Watchdog Admin role' : 'Removed Watchdog Admin role')).slice(0, 500),
        JSON.stringify({ is_platform_admin: grant }),
        ipAddress ? String(ipAddress).slice(0, 64) : null
      ]
    );

    SecurityAuditService.log({
      eventType: `admin.${actionType}`,
      severity: 'warning',
      actorUserId: adminUserId,
      ipAddress,
      details: { target_user_id: targetUserId, is_platform_admin: grant }
    });

    return {
      user_id: targetUserId,
      full_name: targetRows[0].full_name,
      is_platform_admin: grant
    };
  }

  /**
   * List all AI & Admin warnings across the platform
   */
  static async listWarnings({ status = 'active', severity = 'all', source = 'all', limit = 60 } = {}) {
    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 60, 1), 150);
    const where = ['1 = 1'];
    const params = [];

    if (status === 'active') {
      where.push("w.status IN ('active', 'escalated')");
    } else if (['acknowledged', 'dismissed', 'escalated'].includes(status)) {
      where.push('w.status = ?');
      params.push(status);
    }

    if (['low', 'medium', 'high', 'critical'].includes(severity)) {
      where.push('w.severity = ?');
      params.push(severity);
    }

    if (['ai', 'admin'].includes(source)) {
      where.push('w.source = ?');
      params.push(source);
    }

    const [rows] = await pool.query(
      `SELECT
         w.*,
         u.full_name AS user_name,
         u.phone AS user_phone,
         u.moderation_status AS user_moderation_status,
         u.id_status AS user_id_status,
         d.reference_no AS deal_ref,
         d.title AS deal_title,
         reviewer.full_name AS reviewed_by_name
       FROM user_warnings w
       INNER JOIN users u ON u.id = w.user_id
       LEFT JOIN deals d ON d.id = w.deal_id
       LEFT JOIN users reviewer ON reviewer.id = w.reviewed_by_admin_id
       WHERE ${where.join(' AND ')}
       ORDER BY FIELD(w.severity, 'critical', 'high', 'medium', 'low'), w.created_at DESC
       LIMIT ?`,
      [...params, safeLimit]
    );

    return {
      count: rows.length,
      warnings: rows.map(w => ({
        ...w,
        signals: typeof w.signals_json === 'string' ? JSON.parse(w.signals_json || '[]') : (w.signals_json || [])
      }))
    };
  }

  /**
   * Admin reviews a warning: dismiss (false positive / resolved) or escalate
   */
  static async reviewWarning({ adminUserId, warningId, decision, notes = '', ipAddress = null }) {
    const cleanDecision = String(decision || '').toLowerCase().trim();
    if (!['dismiss', 'escalate'].includes(cleanDecision)) {
      throw new AppError("Decision must be 'dismiss' or 'escalate'.", 400, 'INVALID_DECISION');
    }

    const [rows] = await pool.query('SELECT id, user_id, title, status FROM user_warnings WHERE id = ?', [warningId]);
    if (rows.length === 0) {
      throw new AppError('Warning record not found.', 404, 'WARNING_NOT_FOUND');
    }
    const warning = rows[0];
    const nextStatus = cleanDecision === 'dismiss' ? 'dismissed' : 'escalated';

    await pool.query(
      `UPDATE user_warnings
       SET status = ?,
           reviewed_by_admin_id = ?,
           reviewed_at = NOW()
       WHERE id = ?`,
      [nextStatus, adminUserId, warningId]
    );

    await pool.query(
      `INSERT INTO admin_moderation_actions (
        id, admin_user_id, target_user_id, action_type, reason, metadata_json, ip_address, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NOW())`,
      [
        crypto.randomUUID(),
        adminUserId,
        warning.user_id,
        cleanDecision === 'dismiss' ? 'dismiss_warning' : 'escalate_warning',
        String(notes || `Warning "${warning.title}" marked ${nextStatus}`).slice(0, 500),
        JSON.stringify({ warning_id: warningId, decision: nextStatus }),
        ipAddress ? String(ipAddress).slice(0, 64) : null
      ]
    );

    if (cleanDecision === 'dismiss') {
      await AiWarningService.evaluateUserRiskProfile(warning.user_id).catch(() => {});
    }

    return {
      warning_id: warningId,
      user_id: warning.user_id,
      status: nextStatus
    };
  }

  /**
   * Platform-wide Deal & Dispute Oversight for Admins
   */
  static async listDealsOversight({ status = 'all', search = '', limit = 50 } = {}) {
    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);
    const where = ['1 = 1'];
    const params = [];

    if (status && status !== 'all') {
      where.push('d.status = ?');
      params.push(status);
    }

    if (search && String(search).trim()) {
      const q = `%${String(search).trim()}%`;
      where.push('(d.title LIKE ? OR d.reference_no LIKE ? OR b1.name LIKE ? OR b2.name LIKE ?)');
      params.push(q, q, q, q);
    }

    const [rows] = await pool.query(
      `SELECT
         d.id, d.reference_no, d.title, d.amount, d.currency, d.status, d.deal_type, d.creator_role, d.created_at, d.updated_at,
         b1.name AS creator_name,
         b2.name AS counterparty_name,
         (SELECT COUNT(*) FROM disputes disp WHERE disp.deal_id = d.id AND disp.status != 'resolved') AS open_disputes,
         (SELECT COUNT(*) FROM user_warnings uw WHERE uw.deal_id = d.id AND uw.status IN ('active', 'escalated')) AS active_warnings
       FROM deals d
       LEFT JOIN businesses b1 ON b1.id = d.creator_business_id
       LEFT JOIN businesses b2 ON b2.id = d.counterparty_business_id
       WHERE ${where.join(' AND ')}
       ORDER BY
         CASE WHEN d.status = 'disputed' THEN 0 ELSE 1 END,
         active_warnings DESC,
         d.created_at DESC
       LIMIT ?`,
      [...params, safeLimit]
    );

    return {
      count: rows.length,
      deals: rows.map(r => ({
        ...r,
        amount: Number(r.amount || 0),
        open_disputes: Number(r.open_disputes || 0),
        active_warnings: Number(r.active_warnings || 0)
      }))
    };
  }

  /**
   * Combined Admin Moderation Logs & Security Audit Events
   */
  static async listAuditLogs({ limit = 50 } = {}) {
    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);

    const [moderationLogs] = await pool.query(
      `SELECT
         a.id, a.action_type, a.reason, a.metadata_json, a.ip_address, a.created_at,
         COALESCE(adm_a.full_name, admin_u.full_name, 'Watchdog Admin') AS admin_name,
         target_u.full_name AS target_user_name,
         target_u.phone AS target_user_phone
       FROM admin_moderation_actions a
       LEFT JOIN admin_accounts adm_a ON adm_a.id = a.admin_user_id
       LEFT JOIN users admin_u ON admin_u.id = a.admin_user_id
       LEFT JOIN users target_u ON target_u.id = a.target_user_id
       ORDER BY a.created_at DESC
       LIMIT ?`,
      [safeLimit]
    );

    const [securityLogs] = await pool.query(
      `SELECT
         s.id, s.event_type, s.severity, s.actor_user_id, s.ip_address, s.details_json, s.created_at,
         u.full_name AS actor_name
       FROM security_audit_logs s
       LEFT JOIN users u ON u.id = s.actor_user_id
       ORDER BY s.created_at DESC
       LIMIT ?`,
      [safeLimit]
    ).catch(() => [[]]);

    return {
      moderation_actions: moderationLogs.map(m => ({
        ...m,
        metadata: typeof m.metadata_json === 'string' ? JSON.parse(m.metadata_json || '{}') : (m.metadata_json || {})
      })),
      security_events: securityLogs.map(s => ({
        ...s,
        details: typeof s.details_json === 'string' ? JSON.parse(s.details_json || '{}') : (s.details_json || {})
      }))
    };
  }
}

export default AdminService;
