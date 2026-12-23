import crypto from 'crypto';
import pool from '../../config/db.js';
import ActivityService from '../activityService.js';
import NubanService from '../nubanService.js';
import { AppError } from '../../utils/response.js';

class KycService {
  /**
   * Calculates string similarity score (0.0 to 1.0) using token intersection and Levenshtein distance
   */
  static calculateNameSimilarity(str1, str2) {
    if (!str1 || !str2) return 0.0;
    const s1 = str1.toLowerCase().replace(/[^a-z0-9]/g, ' ').trim().replace(/\s+/g, ' ');
    const s2 = str2.toLowerCase().replace(/[^a-z0-9]/g, ' ').trim().replace(/\s+/g, ' ');

    if (s1 === s2) return 1.0;
    if (s1.includes(s2) || s2.includes(s1)) return 0.95;

    // Token set overlap
    const tokens1 = new Set(s1.split(' ').filter(t => t.length > 1));
    const tokens2 = new Set(s2.split(' ').filter(t => t.length > 1));
    let intersection = 0;
    for (const t of tokens1) {
      if (tokens2.has(t)) intersection++;
    }

    if (tokens1.size > 0 && tokens2.size > 0) {
      const tokenScore = (2 * intersection) / (tokens1.size + tokens2.size);
      if (tokenScore >= 0.85) return tokenScore;
    }

    // Levenshtein Matrix
    const matrix = Array(s2.length + 1).fill(null).map(() => Array(s1.length + 1).fill(null));
    for (let i = 0; i <= s1.length; i++) matrix[0][i] = i;
    for (let j = 0; j <= s2.length; j++) matrix[j][0] = j;

    for (let j = 1; j <= s2.length; j++) {
      for (let i = 1; i <= s1.length; i++) {
        const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
        matrix[j][i] = Math.min(
          matrix[j][i - 1] + 1,
          matrix[j - 1][i] + 1,
          matrix[j - 1][i - 1] + cost
        );
      }
    }

    const dist = matrix[s2.length][s1.length];
    const maxLen = Math.max(s1.length, s2.length);
    return Math.max(0, 1 - dist / maxLen);
  }

  /**
   * National Identification Number (NIN) Verification
   * NDPA Compliant: Raw NIN is never stored plaintext in database; only SHA-256 hash is persisted.
   */
  static async verifyNin({ nin, dob, userId, businessId, expectedFullName }) {
    const cleanedNin = (nin || '').replace(/[\s\-]/g, '').trim();

    if (!/^\d{11}$/.test(cleanedNin)) {
      const err = new Error('National Identification Number (NIN) must be exactly 11 digits');
      err.code = 'INVALID_NIN_FORMAT';
      err.status = 400;
      throw err;
    }

    // SHA-256 hash for NDPA-compliant storage and deduplication
    const ninHash = crypto.createHash('sha256').update(cleanedNin).digest('hex');

    // Check deduplication
    const [existing] = await pool.query(
      'SELECT id, email, full_name FROM users WHERE nin_hash = ? AND id != ?',
      [ninHash, userId]
    );

    if (existing.length > 0) {
      const err = new Error('This NIN has already been linked and verified by another user account');
      err.code = 'NIN_ALREADY_LINKED';
      err.status = 400;
      throw err;
    }

    const isMock = process.env.USE_KYC_MOCK !== 'false';
    const baseUrl = process.env.KYC_PROVIDER_BASE_URL || 'https://api.cheapersolution.ng/v1';
    const apiKey = process.env.KYC_PROVIDER_API_KEY || 'mock_key';

    let kycResponse;
    const logId = crypto.randomUUID();
    const reference = 'NIN-VERIF-' + Date.now() + '-' + crypto.randomInt(1000, 9999);

    if (isMock || apiKey.includes('mock')) {
      // Realistic simulation based on user's name
      const nameParts = (expectedFullName || 'Ibrahim Chukwuma').split(' ');
      const firstname = nameParts[0] || 'Ibrahim';
      const surname = nameParts.length > 1 ? nameParts[nameParts.length - 1] : 'Chukwuma';
      const middlename = nameParts.length > 2 ? nameParts[1] : '';

      kycResponse = {
        status: 'success',
        reference: reference,
        data: {
          nin_masked: cleanedNin.substring(0, 3) + '*****' + cleanedNin.substring(8),
          firstname: firstname,
          surname: surname,
          middlename: middlename,
          birthdate: dob || '1985-06-15',
          gender: 'M',
          telephoneno: '+2348011112222',
          residence_state: 'Lagos'
        }
      };
    } else {
      try {
        const apiRes = await fetch(`${baseUrl}/identity/nin`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
          },
          body: JSON.stringify({ nin: cleanedNin, dob })
        });
        kycResponse = await apiRes.json();
      } catch (err) {
        console.error('[CheaperSolution NIN API Exception]:', err.message);
        throw new Error('Identity verification gateway is currently unreachable. Please try again shortly.');
      }
    }

    const returnedData = kycResponse.data || {};
    const returnedFullName = `${returnedData.firstname || ''} ${returnedData.middlename || ''} ${returnedData.surname || ''}`.trim();
    const matchScore = this.calculateNameSimilarity(expectedFullName, returnedFullName);
    const confidencePercent = Math.round(matchScore * 100);

    // Cross-check returned name with registered name (threshold 85%)
    if (matchScore < 0.85) {
      // Record failure audit log
      await pool.query(
        `INSERT INTO verification_logs (
          id, business_id, user_id, verification_type, provider, status, response_reference, metadata_json, created_at
        ) VALUES (?, ?, ?, 'nin', 'cheapersolution', 'mismatch', ?, ?, NOW())`,
        [
          logId,
          businessId || null,
          userId,
          reference,
          JSON.stringify({
            expected_name: expectedFullName,
            returned_name: returnedFullName,
            confidence_score: confidencePercent,
            reason: 'Confidence score below required 85% threshold'
          })
        ]
      );

      const err = new Error(`NIN name matching confidence score (${confidencePercent}%) is below the minimum required 85%. Registered name does not match NIN records.`);
      err.code = 'NIN_NAME_MISMATCH';
      err.status = 400;
      throw err;
    }

    // Success: Record audit log with redacted metadata (no raw plaintext NIN stored)
    await pool.query(
      `INSERT INTO verification_logs (
        id, business_id, user_id, verification_type, provider, status, response_reference, metadata_json, created_at
      ) VALUES (?, ?, ?, 'nin', 'cheapersolution', 'success', ?, ?, NOW())`,
      [
        logId,
        businessId || null,
        userId,
        reference,
        JSON.stringify({
          confidence_score: confidencePercent,
          nin_masked: returnedData.nin_masked,
          registered_name: expectedFullName,
          verified_name: returnedFullName,
          dob_matched: !!dob,
          verified_at: new Date().toISOString()
        })
      ]
    );

    // Upgrade user to Tier 2 (or maintain Tier 3 if already Tier 3)
    await pool.query(
      `UPDATE users 
       SET nin_hash = ?, 
           kyc_tier = CASE WHEN kyc_tier = 'tier_3' THEN 'tier_3' ELSE 'tier_2' END 
       WHERE id = ?`,
      [ninHash, userId]
    );

    // If user's active business is currently tier_1, upgrade business to tier_2
    // If user is an Individual, elevate verification_status to 'verified'
    if (businessId) {
      await pool.query(
        `UPDATE businesses 
         SET business_tier = CASE WHEN business_tier = 'tier_3' THEN 'tier_3' ELSE 'tier_2' END,
             verification_status = CASE WHEN entity_type = 'individual' THEN 'verified' ELSE verification_status END
         WHERE id = ?`,
        [businessId]
      );
    }

    return {
      success: true,
      message: 'NIN successfully verified. Account upgraded to Tier 2 (Director Identity Verified).',
      tier: 'tier_2',
      confidence_score: confidencePercent,
      verified_name: returnedFullName,
      reference: reference
    };
  }

  /**
   * Corporate Affairs Commission (CAC) RC/BN Verification
   */
  static async verifyCac({ rcNumber, companyType = 'RC', businessId, userId, expectedBusinessName }) {
    const cleanedRc = (rcNumber || '').replace(/[\s]/g, '').trim().toUpperCase();

    if (!cleanedRc || cleanedRc.length < 5) {
      const err = new Error('Corporate Affairs Commission (CAC) registration number is invalid');
      err.code = 'INVALID_RC_FORMAT';
      err.status = 400;
      throw err;
    }

    const isMock = process.env.USE_KYC_MOCK !== 'false';
    const baseUrl = process.env.KYC_PROVIDER_BASE_URL || 'https://api.cheapersolution.ng/v1';
    const apiKey = process.env.KYC_PROVIDER_API_KEY || 'mock_key';

    let cacResponse;
    const logId = crypto.randomUUID();
    const reference = 'CAC-VERIF-' + Date.now() + '-' + crypto.randomInt(1000, 9999);

    if (isMock || apiKey.includes('mock')) {
      cacResponse = {
        status: 'success',
        reference: reference,
        data: {
          rc_number: cleanedRc,
          company_name: expectedBusinessName || 'Alpha Supplies Nigeria Ltd',
          company_status: 'ACTIVE',
          company_type: companyType,
          registration_date: '2019-03-24',
          head_office_address: '14 Commercial Avenue, Victoria Island, Lagos'
        }
      };
    } else {
      try {
        const apiRes = await fetch(`${baseUrl}/business/cac`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
          },
          body: JSON.stringify({ rc_number: cleanedRc, company_type: companyType })
        });
        cacResponse = await apiRes.json();
      } catch (err) {
        console.error('[CheaperSolution CAC API Exception]:', err.message);
        throw new Error('Corporate registry gateway is currently unreachable. Please try again shortly.');
      }
    }

    const companyData = cacResponse.data || {};
    const legalStatus = (companyData.company_status || '').toUpperCase();

    if (legalStatus !== 'ACTIVE') {
      await pool.query(
        `INSERT INTO verification_logs (
          id, business_id, user_id, verification_type, provider, status, response_reference, metadata_json, created_at
        ) VALUES (?, ?, ?, 'cac_rc', 'cheapersolution', 'failed', ?, ?, NOW())`,
        [
          logId,
          businessId,
          userId,
          reference,
          JSON.stringify({
            rc_number: cleanedRc,
            status: legalStatus,
            reason: 'Company registration status is not ACTIVE'
          })
        ]
      );

      const err = new Error(`CAC verification failed: Company status in federal registry is '${legalStatus}'. Only ACTIVE entities can be verified.`);
      err.code = 'CAC_INACTIVE_STATUS';
      err.status = 400;
      throw err;
    }

    const matchScore = this.calculateNameSimilarity(expectedBusinessName, companyData.company_name);
    const confidencePercent = Math.round(matchScore * 100);

    if (matchScore < 0.75) {
      await pool.query(
        `INSERT INTO verification_logs (
          id, business_id, user_id, verification_type, provider, status, response_reference, metadata_json, created_at
        ) VALUES (?, ?, ?, 'cac_rc', 'cheapersolution', 'mismatch', ?, ?, NOW())`,
        [
          logId,
          businessId,
          userId,
          reference,
          JSON.stringify({
            expected_name: expectedBusinessName,
            registered_cac_name: companyData.company_name,
            confidence_score: confidencePercent,
            reason: 'Company name similarity below 75% threshold'
          })
        ]
      );

      const err = new Error(`CAC company name mismatch: Registered name in CAC records ('${companyData.company_name}') does not match trade profile ('${expectedBusinessName}').`);
      err.code = 'CAC_NAME_MISMATCH';
      err.status = 400;
      throw err;
    }

    // Success: Log audit record
    await pool.query(
      `INSERT INTO verification_logs (
        id, business_id, user_id, verification_type, provider, status, response_reference, metadata_json, created_at
      ) VALUES (?, ?, ?, 'cac_rc', 'cheapersolution', 'success', ?, ?, NOW())`,
      [
        logId,
        businessId,
        userId,
        reference,
        JSON.stringify({
          rc_number: cleanedRc,
          registered_cac_name: companyData.company_name,
          registration_date: companyData.registration_date,
          status: 'ACTIVE',
          confidence_score: confidencePercent
        })
      ]
    );

    // Upgrade business to Tier 3 & mark CAC verified
    await pool.query(
      `UPDATE businesses 
       SET rc_number = ?, 
           cac_status = 'verified', 
           cac_verified_at = NOW(), 
           verification_status = 'verified', 
           business_tier = 'tier_3' 
       WHERE id = ?`,
      [cleanedRc, businessId]
    );

    return {
      success: true,
      message: 'CAC corporate registration verified. Enterprise upgraded to Tier 3 (Audited Enterprise Ceiling).',
      tier: 'tier_3',
      rc_number: cleanedRc,
      company_name: companyData.company_name,
      status: 'ACTIVE'
    };
  }

  /**
   * Upload and verify official Government ID (NIN, Driver's License, Voter's Card, Passport)
   * Enforces strict document presence, ID format rules, SHA-256 fingerprinting, and optional manual compliance gate
   */
  static async uploadGovernmentId({ userId, businessId, idType, idNumber, documentUrl, documentHash, notes }) {
    const id = crypto.randomUUID();
    const cleanType = (idType || 'nin').toLowerCase().trim();
    const cleanNum = (idNumber || '').trim().toUpperCase();

    const allowedTypes = new Set(['nin', 'drivers_license', 'voters_card', 'passport']);
    if (!allowedTypes.has(cleanType)) {
      const err = new Error('Unsupported Government ID type. Allowed: NIN, Driver\'s License, Voter\'s Card, Passport.');
      err.code = 'INVALID_ID_TYPE';
      err.status = 400;
      throw err;
    }

    // Strict ID number format enforcement per sovereign document type
    if (cleanType === 'nin' && !/^\d{11}$/.test(cleanNum)) {
      const err = new Error('Invalid NIN format. National Identification Number must be exactly 11 numeric digits.');
      err.code = 'INVALID_NIN_FORMAT';
      err.status = 400;
      throw err;
    }
    if (cleanType === 'drivers_license' && !/^[A-Z0-9\-]{8,20}$/.test(cleanNum)) {
      const err = new Error("Invalid Driver's License number. Must be 8-20 alphanumeric characters.");
      err.code = 'INVALID_LICENSE_FORMAT';
      err.status = 400;
      throw err;
    }
    if (cleanType === 'voters_card' && !/^[A-Z0-9\-\s]{10,24}$/.test(cleanNum)) {
      const err = new Error("Invalid Voter's Card VIN. Must be 10-24 alphanumeric characters.");
      err.code = 'INVALID_VIN_FORMAT';
      err.status = 400;
      throw err;
    }
    if (cleanType === 'passport' && !/^[A-Z0-9]{7,15}$/.test(cleanNum)) {
      const err = new Error('Invalid International Passport number. Must be 7-15 alphanumeric characters.');
      err.code = 'INVALID_PASSPORT_FORMAT';
      err.status = 400;
      throw err;
    }

    if (!documentUrl) {
      const err = new Error('Government ID document scan/photo is required.');
      err.code = 'DOCUMENT_REQUIRED';
      err.status = 400;
      throw err;
    }

    // NDPA 2023 DATA MINIMIZATION: Never persist plaintext Government ID / NIN numbers in SQL.
    // Persist ONLY masked display format (e.g. 123*****901) + cryptographic SHA-256 fingerprint.
    const maskedIdNumber = cleanNum.length > 6
      ? `${cleanNum.slice(0, 3)}${'*'.repeat(Math.max(3, cleanNum.length - 6))}${cleanNum.slice(-3)}`
      : `${cleanNum.slice(0, 2)}***${cleanNum.slice(-2)}`;
    const idNumberHash = crypto.createHash('sha256').update(`${cleanType}:${cleanNum}`).digest('hex');

    // Anti-Scam-Farm Deduplication: Prevent the same Government ID from verifying multiple active accounts
    const [dupUsers] = await pool.query(
      `SELECT id FROM users
       WHERE (id_number_hash = ? OR (? = 'nin' AND nin_hash = ?))
         AND id != ?
         AND is_active = 1
         AND id_status IN ('verified', 'pending')
       LIMIT 1`,
      [idNumberHash, cleanType, idNumberHash, userId]
    );
    if (dupUsers.length > 0) {
      const err = new Error('This Government ID number is already linked to another active Watchdog account.');
      err.code = 'DUPLICATE_GOVERNMENT_ID';
      err.status = 409;
      throw err;
    }

    // Check if user already completed biometric liveness and/or CBN NUBAN bank name verification
    const [existingUserRows] = await pool.query(
      'SELECT is_biometric_verified FROM users WHERE id = ?',
      [userId]
    );
    const hasBio = Boolean(existingUserRows[0]?.is_biometric_verified);

    const [bankRows] = await pool.query(
      `SELECT is_bank_verified FROM businesses
       WHERE id = ? OR id IN (SELECT business_id FROM business_members WHERE user_id = ?)
       ORDER BY is_bank_verified DESC LIMIT 1`,
      [businessId || '', userId]
    );
    const hasBankAnchor = Boolean(bankRows[0]?.is_bank_verified);

    // Hybrid 0-Cost Verification Rule:
    // - If CBN NUBAN Bank Name Anchor already matched -> instant verification ('bank_nuban_plus_id')!
    // - Else if KYC_REQUIRE_MANUAL_REVIEW=true -> enters Admin Compliance Review Queue ('pending')!
    // - Else -> stored on file and verified ('id_on_file')
    const manualReviewEnabled = process.env.KYC_REQUIRE_MANUAL_REVIEW === 'true';
    const requireManualReview = manualReviewEnabled && !hasBankAnchor;
    const nextStatus = requireManualReview ? 'pending' : 'verified';
    const verificationMethod = hasBankAnchor
      ? 'bank_nuban_plus_id'
      : (requireManualReview ? 'manual_review' : 'id_on_file');

    const logNote = notes || (documentHash
      ? `Document SHA-256: ${documentHash.slice(0, 16)}... | ID Hash: ${idNumberHash.slice(0, 12)}... (${nextStatus}, ${verificationMethod})`
      : `Government ID uploaded (${nextStatus}, ${verificationMethod})`);

    const nextTier = requireManualReview ? (hasBio ? 'tier_2' : 'tier_1') : (hasBio ? 'tier_3' : 'tier_2');

    // 1. Update users table (stores masked ID + SHA-256 hash + NDPA consent timestamp — NEVER raw plaintext ID)
    await pool.query(
      `UPDATE users 
       SET id_type = ?, id_number = ?, id_document_url = ?, id_status = ?,
           id_number_hash = ?,
           nin_hash = CASE WHEN ? = 'nin' THEN ? ELSE nin_hash END,
           id_review_notes = NULL,
           verification_method = ?,
           biometric_consent_at = COALESCE(biometric_consent_at, NOW()),
           is_id_verified = ${requireManualReview ? 'FALSE' : 'TRUE'},
           id_verified_at = ${requireManualReview ? 'NULL' : 'NOW()'},
           kyc_tier = ?
       WHERE id = ?`,
      [cleanType, maskedIdNumber, documentUrl, nextStatus, idNumberHash, cleanType, idNumberHash, verificationMethod, nextTier, userId]
    );

    // 2. Propagate verification permanently across ALL businesses linked to this user (masked ID only)
    await pool.query(
      `UPDATE businesses 
       SET id_type = ?, id_number = ?, id_document_url = ?, id_status = ?,
           id_verified_at = ${requireManualReview ? 'NULL' : 'NOW()'},
           verification_status = ${requireManualReview ? 'verification_status' : "'verified'"},
           trust_status = ${requireManualReview ? 'trust_status' : "'safe'"},
           trust_score = ${requireManualReview ? 'trust_score' : 'GREATEST(COALESCE(trust_score, 50), 85)'},
           business_tier = ?
       WHERE id = ? OR id IN (SELECT business_id FROM business_members WHERE user_id = ?)`,
      [cleanType, maskedIdNumber, documentUrl, nextStatus, nextTier, businessId || '', userId]
    );

    // 3. Log to id_verification_logs (masked ID only)
    await pool.query(
      `INSERT INTO id_verification_logs (id, user_id, business_id, id_type, id_number, id_document_url, status, notes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NOW())`,
      [id, userId, businessId || null, cleanType, maskedIdNumber, documentUrl, nextStatus, logNote]
    );

    return {
      success: true,
      id_type: cleanType,
      id_number: maskedIdNumber,
      document_hash: documentHash || null,
      id_status: nextStatus,
      verification_method: verificationMethod,
      requires_manual_review: requireManualReview,
      verified_at: requireManualReview ? null : new Date().toISOString()
    };
  }

  /**
   * Admin Compliance Queue: list Government ID submissions for human review
   */
  static async listKycReviewQueue({ status = 'pending', limit = 50 } = {}) {
    const cleanStatus = ['pending', 'verified', 'rejected', 'all'].includes(status) ? status : 'pending';
    const safeLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);

    const whereClause = cleanStatus === 'all'
      ? `u.id_document_url IS NOT NULL AND u.is_active = 1`
      : `u.id_status = ? AND u.id_document_url IS NOT NULL AND u.is_active = 1`;
    const params = cleanStatus === 'all' ? [safeLimit] : [cleanStatus, safeLimit];

    const [rows] = await pool.query(
      `SELECT
        u.id AS user_id,
        u.full_name,
        u.phone,
        u.email,
        u.account_type,
        u.id_type,
        u.id_number,
        u.id_status,
        u.id_verified_at,
        u.id_review_notes,
        u.id_reviewed_at,
        u.verification_method,
        u.is_biometric_verified,
        u.biometric_confidence,
        u.updated_at AS submitted_at,
        (u.id_document_url IS NOT NULL) AS has_document,
        MAX(b.id) AS business_id,
        MAX(b.name) AS business_name,
        MAX(b.is_bank_verified) AS is_bank_verified,
        MAX(b.bank_name) AS bank_name,
        MAX(b.verified_account_name) AS verified_account_name
      FROM users u
      LEFT JOIN business_members bm ON bm.user_id = u.id AND bm.role = 'owner'
      LEFT JOIN businesses b ON b.id = bm.business_id
      WHERE ${whereClause}
      GROUP BY u.id, u.full_name, u.phone, u.email, u.account_type, u.id_type, u.id_number, u.id_status, u.id_verified_at, u.id_review_notes, u.id_reviewed_at, u.verification_method, u.is_biometric_verified, u.biometric_confidence, u.updated_at, u.id_document_url
      ORDER BY u.updated_at DESC
      LIMIT ?`,
      params
    );

    const [counts] = await pool.query(
      `SELECT
        SUM(CASE WHEN id_status = 'pending' AND id_document_url IS NOT NULL AND is_active = 1 THEN 1 ELSE 0 END) AS pending_count,
        SUM(CASE WHEN id_status = 'verified' AND id_document_url IS NOT NULL AND is_active = 1 THEN 1 ELSE 0 END) AS verified_count,
        SUM(CASE WHEN id_status = 'rejected' AND id_document_url IS NOT NULL AND is_active = 1 THEN 1 ELSE 0 END) AS rejected_count
       FROM users`
    );

    return {
      status_filter: cleanStatus,
      counts: {
        pending: Number(counts[0]?.pending_count || 0),
        verified: Number(counts[0]?.verified_count || 0),
        rejected: Number(counts[0]?.rejected_count || 0)
      },
      items: rows.map(r => ({
        ...r,
        is_biometric_verified: Boolean(r.is_biometric_verified),
        is_bank_verified: Boolean(r.is_bank_verified),
        has_document: Boolean(r.has_document)
      }))
    };
  }

  /**
   * Admin Compliance Review: approve or reject a user's submitted Government ID
   */
  static async reviewGovernmentId({ targetUserId, adminUserId, decision, notes = '' }) {
    const cleanDecision = String(decision || '').toLowerCase().trim();
    if (!['approve', 'reject'].includes(cleanDecision)) {
      throw new AppError("Decision must be either 'approve' or 'reject'.", 400, 'INVALID_DECISION');
    }

    const cleanNotes = String(notes || '').trim().slice(0, 500);
    if (cleanDecision === 'reject' && cleanNotes.length < 5) {
      throw new AppError('Please provide a clear rejection reason (at least 5 characters) so the user knows what to re-upload.', 400, 'REJECTION_REASON_REQUIRED');
    }

    const [userRows] = await pool.query(
      'SELECT id, full_name, id_type, id_number, id_document_url, is_biometric_verified FROM users WHERE id = ? AND is_active = 1',
      [targetUserId]
    );
    if (userRows.length === 0) {
      throw new AppError('User account not found.', 404, 'USER_NOT_FOUND');
    }
    const target = userRows[0];
    if (!target.id_document_url) {
      throw new AppError('This user has not uploaded a Government ID document.', 400, 'NO_ID_DOCUMENT');
    }

    const nextStatus = cleanDecision === 'approve' ? 'verified' : 'rejected';
    const hasBio = Boolean(target.is_biometric_verified);

    if (cleanDecision === 'approve') {
      const nextTier = hasBio ? 'tier_3' : 'tier_2';
      await pool.query(
        `UPDATE users
         SET id_status = 'verified',
             is_id_verified = TRUE,
             id_verified_at = NOW(),
             id_review_notes = ?,
             id_reviewed_by = ?,
             id_reviewed_at = NOW(),
             verification_method = CASE WHEN verification_method = 'bank_nuban_plus_id' THEN 'bank_nuban_plus_id' ELSE 'manual_review' END,
             kyc_tier = ?,
             updated_at = NOW()
         WHERE id = ?`,
        [cleanNotes || 'Approved by compliance reviewer', adminUserId, nextTier, targetUserId]
      );

      await pool.query(
        `UPDATE businesses
         SET id_status = 'verified',
             id_verified_at = NOW(),
             verification_status = 'verified',
             trust_status = 'safe',
             trust_score = GREATEST(COALESCE(trust_score, 50), 85),
             business_tier = ?,
             updated_at = NOW()
         WHERE id IN (SELECT business_id FROM business_members WHERE user_id = ?)`,
        [nextTier, targetUserId]
      );
    } else {
      await pool.query(
        `UPDATE users
         SET id_status = 'rejected',
             is_id_verified = FALSE,
             id_verified_at = NULL,
             id_review_notes = ?,
             id_reviewed_by = ?,
             id_reviewed_at = NOW(),
             kyc_tier = CASE WHEN is_biometric_verified = 1 THEN 'tier_2' ELSE 'tier_1' END,
             updated_at = NOW()
         WHERE id = ?`,
        [cleanNotes, adminUserId, targetUserId]
      );

      await pool.query(
        `UPDATE businesses
         SET id_status = 'rejected',
             id_verified_at = NULL,
             verification_status = CASE WHEN is_bank_verified = 1 THEN verification_status ELSE 'unverified' END,
             updated_at = NOW()
         WHERE id IN (SELECT business_id FROM business_members WHERE user_id = ?)`,
        [targetUserId]
      );
    }

    await pool.query(
      `INSERT INTO id_verification_logs (id, user_id, business_id, id_type, id_number, id_document_url, status, notes, created_at)
       VALUES (?, ?, NULL, ?, ?, ?, ?, ?, NOW())`,
      [
        crypto.randomUUID(),
        targetUserId,
        target.id_type || 'nin',
        target.id_number || '***',
        target.id_document_url,
        nextStatus,
        `Admin ${cleanDecision} by ${adminUserId.slice(0, 8)}: ${cleanNotes || 'Reviewed'}`
      ]
    );

    return {
      user_id: targetUserId,
      full_name: target.full_name,
      id_status: nextStatus,
      review_notes: cleanNotes || null,
      reviewed_by: adminUserId,
      reviewed_at: new Date().toISOString()
    };
  }

  /**
   * Retrieves current tiered status and transaction threshold limits based on Government ID & Biometrics
   */
  static async getStatus(userId, businessId) {
    const [userRows] = await pool.query(
      'SELECT id, full_name, email, account_type, phone, phone_verified_at, is_biometric_verified, biometric_confidence, biometric_verified_at, kyc_tier, id_type, id_number, id_document_url, id_status, id_verified_at, id_review_notes, verification_method FROM users WHERE id = ?',
      [userId]
    );

    let businessData = null;
    if (businessId) {
      const [bizRows] = await pool.query(
        'SELECT id, name, entity_type, rc_number, bank_name, bank_code, verified_account_number, verified_account_name, is_bank_verified, bank_verified_at, is_biometric_verified, trust_score, trust_status, business_tier, id_type, id_number, id_document_url, id_status, id_verified_at FROM businesses WHERE id = ?',
        [businessId]
      );
      if (bizRows.length > 0) businessData = bizRows[0];
    }

    const user = userRows[0] || {};
    const accountType = user.account_type || 'corporate';
    const isIndividual = accountType === 'individual';

    const isPhoneVerified = !!user.phone_verified_at;
    const isBiometricVerified = Boolean(user.is_biometric_verified || businessData?.is_biometric_verified);
    const isBankVerified = Boolean(businessData?.is_bank_verified);
    const isIdVerified = user.id_status === 'verified' || businessData?.id_status === 'verified';
    const isComplete = isBiometricVerified && (isIdVerified || isBankVerified);

    let computedTier = 'tier_1';
    if (isComplete) {
      computedTier = 'tier_3';
    } else if (isIdVerified || isBiometricVerified || isBankVerified) {
      computedTier = 'tier_2';
    }

    const checklist = {
      account_type: accountType,
      phone_verified: isPhoneVerified,
      biometric_verified: isBiometricVerified,
      id_verified: isIdVerified,
      id_type: user.id_type || businessData?.id_type,
      id_number: user.id_number || businessData?.id_number,
      id_status: user.id_status || businessData?.id_status || 'unverified',
      bank_verified: isBankVerified,
      is_complete: isComplete,
      required_step: !isBiometricVerified ? 1 : (!isIdVerified ? 2 : 0)
    };

    // Define tier specifications
    const tierThresholds = {
      tier_1: {
        name: 'Tier 1: Basic Phone',
        max_deal_amount: 500000,
        max_deal_amount_label: '₦500,000',
        currency: 'NGN',
        badge: 'TIER 1: BASIC',
        description: 'Verified mobile phone. Complete 3D face scan or upload your Government ID to unlock higher volume.',
        is_unlocked: true
      },
      tier_2: {
        name: 'Tier 2: Single-Anchor Verified',
        max_deal_amount: 5000000,
        max_deal_amount_label: '₦5,000,000',
        currency: 'NGN',
        badge: 'TIER 2: ANCHORED ✓',
        description: isIdVerified 
          ? 'Official Government ID verified and locked. Deals up to ₦5,000,000.'
          : '3D biometric facial liveness verified. Deals up to ₦5,000,000.',
        is_unlocked: computedTier === 'tier_2' || computedTier === 'tier_3'
      },
      tier_3: {
        name: 'Tier 3: Dual-Anchor Enterprise',
        max_deal_amount: null,
        max_deal_amount_label: 'Unlimited',
        currency: 'NGN',
        badge: 'TIER 3: DUAL ANCHOR CERTIFIED ✓',
        description: 'Both Government ID and 3D facial biometrics verified. Unlimited transaction ceiling.',
        is_unlocked: computedTier === 'tier_3'
      }
    };

    // Fetch recent audit logs from bank and biometric logs
    const [auditLogs] = await pool.query(
      `SELECT id, account_number, bank_code, resolved_name, match_score, status, is_biometric_matched, created_at 
       FROM bank_verification_logs 
       WHERE user_id = ? OR business_id = ? 
       ORDER BY created_at DESC LIMIT 5`,
      [userId, businessId || 'none']
    );

    return {
      user: {
        id: user.id,
        full_name: user.full_name,
        account_type: accountType,
        phone: user.phone,
        phone_verified: isPhoneVerified,
        is_biometric_verified: isBiometricVerified,
        biometric_confidence: user.biometric_confidence,
        biometric_verified_at: user.biometric_verified_at,
        id_type: user.id_type,
        id_number: user.id_number,
        has_id_document: Boolean(user.id_document_url),
        id_status: user.id_status || 'unverified',
        id_verified_at: user.id_verified_at,
        id_review_notes: user.id_review_notes || null,
        verification_method: user.verification_method || null,
        kyc_tier: computedTier
      },
      business: businessData ? {
        id: businessData.id,
        name: businessData.name,
        entity_type: businessData.entity_type || accountType,
        bank_name: businessData.bank_name,
        bank_code: businessData.bank_code,
        verified_account_number: businessData.verified_account_number,
        verified_account_name: businessData.verified_account_name,
        is_bank_verified: isBankVerified,
        bank_verified_at: businessData.bank_verified_at,
        is_biometric_verified: isBiometricVerified,
        id_type: businessData.id_type,
        id_number: businessData.id_number,
        id_status: businessData.id_status || 'unverified',
        id_verified_at: businessData.id_verified_at,
        trust_score: businessData.trust_score,
        trust_status: businessData.trust_status,
        business_tier: computedTier
      } : null,
      account_type: accountType,
      is_verified: isIdVerified || isBiometricVerified || isBankVerified,
      is_id_verified: isIdVerified,
      is_complete: isComplete,
      nuban_live_enabled: NubanService.isLiveConfigured() || process.env.NODE_ENV !== 'production',
      manual_review_required: process.env.KYC_REQUIRE_MANUAL_REVIEW === 'true',
      verification_checklist: checklist,
      verification_gate_message: !isComplete
        ? (!isIdVerified 
            ? 'Government ID required: Upload your NIN, Driver\'s License, or Voter\'s Card to verify your identity.'
            : 'Biometric verification recommended: Complete your 3D facial scan to unlock unlimited contract ceilings.')
        : null,
      active_tier: computedTier,
      tier_details: tierThresholds[computedTier] || tierThresholds['tier_1'],
      thresholds: tierThresholds,
      recent_verifications: auditLogs
    };
  }
}

export default KycService;
