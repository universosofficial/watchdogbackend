import crypto from 'crypto';
import pool from '../config/db.js';
import storageService from './storageService.js';
import { AppError } from '../utils/response.js';

export const CURRENT_POLICY_VERSION = '2.1';

/**
 * NDPA 2023 Compliance Service
 * - Immutable consent audit ledger (Sections 25, 26, 30, 31)
 * - Self-service consent withdrawal with true cloud artifact deletion (Section 26(4))
 * - DSAR & sensitive data access logging (Sections 34, 38, 40)
 */
export class NdpaService {
  static hashText(text) {
    if (!text) return null;
    return crypto.createHash('sha256').update(String(text)).digest('hex');
  }

  static async recordConsent({
    userId,
    consentType,
    status = 'granted',
    policyVersion = CURRENT_POLICY_VERSION,
    consentText = null,
    ipAddress = null,
    userAgent = null,
    conn = null
  }) {
    if (!userId || !consentType) return null;
    const executor = conn || pool;
    const id = crypto.randomUUID();
    const hash = consentText ? this.hashText(consentText) : null;
    try {
      await executor.query(
        `INSERT INTO user_consents (
          id, user_id, consent_type, status, policy_version, consent_text_hash, ip_address, user_agent, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
        [
          id,
          userId,
          consentType,
          status,
          policyVersion,
          hash,
          ipAddress ? String(ipAddress).slice(0, 64) : null,
          userAgent ? String(userAgent).slice(0, 512) : null
        ]
      );
      return id;
    } catch (err) {
      console.warn('[NDPA Consent Ledger Warning]:', err.message);
      return null;
    }
  }

  static async logDsar({ userId, requestType, status = 'completed', details = null, ipAddress = null, conn = null }) {
    if (!userId || !requestType) return null;
    const executor = conn || pool;
    const id = crypto.randomUUID();
    try {
      await executor.query(
        `INSERT INTO dsar_logs (id, user_id, request_type, status, details_json, ip_address, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NOW())`,
        [
          id,
          userId,
          requestType,
          status,
          details ? JSON.stringify(details) : null,
          ipAddress ? String(ipAddress).slice(0, 64) : null
        ]
      );
      return id;
    } catch (err) {
      console.warn('[NDPA DSAR Log Warning]:', err.message);
      return null;
    }
  }

  static async listUserConsents(userId) {
    const [rows] = await pool.query(
      `SELECT id, consent_type, status, policy_version, ip_address, created_at
       FROM user_consents
       WHERE user_id = ?
       ORDER BY created_at DESC`,
      [userId]
    );
    return rows;
  }

  /**
   * NDPA Section 26(4): Self-service withdrawal of biometric, government-ID, or device-location consent.
   * Actively deletes sensitive artifacts from cloud/local storage and updates user & business verification state.
   */
  static async withdrawConsent({ userId, consentType, ipAddress = null, userAgent = null }) {
    const withdrawable = new Set(['biometric_liveness', 'government_id', 'device_location']);
    if (!withdrawable.has(consentType)) {
      throw new AppError(
        "Only 'biometric_liveness', 'government_id', or 'device_location' consents can be withdrawn here. To withdraw core service terms, use Account Deactivation.",
        400,
        'INVALID_CONSENT_TYPE'
      );
    }

    const [users] = await pool.query(
      'SELECT id, id_document_url, biometric_baseline_path FROM users WHERE id = ?',
      [userId]
    );
    if (users.length === 0) {
      throw new AppError('User account not found', 404, 'USER_NOT_FOUND');
    }

    const user = users[0];
    const deletedFiles = [];

    if (consentType === 'biometric_liveness') {
      if (user.biometric_baseline_path) {
        try {
          await storageService.deleteFile(user.biometric_baseline_path);
          deletedFiles.push('biometric_baseline');
        } catch (err) {
          console.warn('[NDPA Biometric File Delete Warning]:', err.message);
        }
      }

      await pool.query(
        `UPDATE users
         SET is_biometric_verified = 0,
             biometric_confidence = NULL,
             biometric_verified_at = NULL,
             biometric_reference = NULL,
             biometric_baseline_path = NULL,
             biometric_consent_at = NULL,
             kyc_tier = CASE WHEN is_id_verified = 1 OR id_status = 'verified' THEN 'tier_2' ELSE 'tier_1' END,
             updated_at = NOW()
         WHERE id = ?`,
        [userId]
      );

      await pool.query(
        `UPDATE businesses
         SET is_biometric_verified = 0,
             biometric_verified_at = NULL,
             verification_status = CASE WHEN id_status = 'verified' THEN verification_status ELSE 'unverified' END,
             business_tier = CASE WHEN id_status = 'verified' OR is_bank_verified = 1 THEN 'tier_2' ELSE 'tier_1' END,
             updated_at = NOW()
         WHERE id IN (SELECT business_id FROM business_members WHERE user_id = ? AND role = 'owner')`,
        [userId]
      );

      await pool.query('DELETE FROM dojah_audit_logs WHERE user_id = ?', [userId]).catch(() => {});
    } else if (consentType === 'government_id') {
      if (user.id_document_url) {
        try {
          await storageService.deleteFile(user.id_document_url);
          deletedFiles.push('government_id_document');
        } catch (err) {
          console.warn('[NDPA Gov ID File Delete Warning]:', err.message);
        }
      }

      await pool.query(
        `UPDATE users
         SET is_id_verified = 0,
             id_type = NULL,
             id_number = NULL,
             id_document_url = NULL,
             id_status = 'unverified',
             id_verified_at = NULL,
             id_review_notes = NULL,
             id_number_hash = NULL,
             verification_method = NULL,
             nin_hash = NULL,
             kyc_tier = CASE WHEN is_biometric_verified = 1 THEN 'tier_2' ELSE 'tier_1' END,
             updated_at = NOW()
         WHERE id = ?`,
        [userId]
      );

      await pool.query(
        `UPDATE businesses
         SET id_type = NULL,
             id_number = NULL,
             id_document_url = NULL,
             id_status = 'unverified',
             id_verified_at = NULL,
             verification_status = 'unverified',
             business_tier = CASE WHEN is_biometric_verified = 1 OR is_bank_verified = 1 THEN 'tier_2' ELSE 'tier_1' END,
             updated_at = NOW()
         WHERE id IN (SELECT business_id FROM business_members WHERE user_id = ? AND role = 'owner')`,
        [userId]
      );
    } else if (consentType === 'device_location') {
      await pool.query(
        `UPDATE users
         SET last_latitude = NULL,
             last_longitude = NULL,
             last_location_accuracy = NULL,
             last_location_label = NULL,
             last_location_at = NULL,
             location_permission_status = 'denied',
             updated_at = NOW()
         WHERE id = ?`,
        [userId]
      );

      // Erase personal non-deal login location history while keeping deal milestone evidence intact
      await pool.query(
        `DELETE FROM user_location_logs WHERE actor_type = 'user' AND actor_id = ? AND deal_id IS NULL`,
        [userId]
      ).catch(() => {});
    }

    await this.recordConsent({
      userId,
      consentType,
      status: 'withdrawn',
      consentText: `User withdrew ${consentType} consent under NDPA Section 26(4)`,
      ipAddress,
      userAgent
    });

    await this.logDsar({
      userId,
      requestType: 'consent_withdrawal',
      details: { consent_type: consentType, deleted_files: deletedFiles },
      ipAddress
    });

    const withdrawnLabel =
      consentType === 'biometric_liveness'
        ? 'face check'
        : consentType === 'government_id'
          ? 'Government ID'
          : 'saved device location';

    return {
      consent_type: consentType,
      status: 'withdrawn',
      deleted_files: deletedFiles,
      message: `Your ${withdrawnLabel} has been turned off and cleared from Watchdog.`
    };
  }
}

export default NdpaService;
