import pool from '../config/db.js';
import KycService from '../services/integrations/kycService.js';
import DojahService from '../services/integrations/dojahService.js';
import TrustRadarService from '../services/trustRadarService.js';
import NubanService from '../services/nubanService.js';
import storageService from '../services/storageService.js';
import NdpaService, { CURRENT_POLICY_VERSION } from '../services/ndpaService.js';
import SecurityAuditService from '../services/securityAuditService.js';
import AiWarningService from '../services/aiWarningService.js';
import { assertValidFileSignature, detectMagicMime } from '../utils/fileSecurity.js';
import crypto from 'crypto';
import { sendSuccess, sendError } from '../utils/response.js';

/**
 * GET /api/v1/verification/status
 * Returns current verification level, transaction limits, and dual-anchor status
 */
export async function getVerificationStatus(req, res, next) {
  try {
    const result = await KycService.getStatus(req.userId, req.businessId);
    let trustRadar = null;
    if (req.businessId) {
      trustRadar = await TrustRadarService.evaluateBusinessTrust(req.businessId);
    }
    return sendSuccess(res, {
      ...result,
      trust_radar: trustRadar
    });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/verification/banks
 * Returns list of major commercial banks and fintechs with standard CBN 3-digit bank codes
 */
export async function getSupportedBanks(req, res, next) {
  try {
    const banks = await NubanService.getSupportedBanks();
    return sendSuccess(res, {
      count: banks.length,
      nuban_live_enabled: NubanService.isLiveConfigured() || process.env.NODE_ENV !== 'production',
      banks
    });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/verification/bank/resolve
 * Previews account resolution against Central Bank / NIBSS directory (via Paystack) without saving
 */
export async function resolveBankAccount(req, res, next) {
  try {
    const { accountNumber, bankCode, account_number, bank_code } = req.body;
    const targetAccount = accountNumber || account_number;
    const targetBankCode = bankCode || bank_code;

    if (!targetAccount || !targetBankCode) {
      return sendError(res, 'Account number and bank code are required.', 'MISSING_FIELDS', 400);
    }

    const result = await NubanService.resolveBankAccount(targetAccount, targetBankCode, req.user);
    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/verification/bank
 * Resolves account, compares name tokens against registered profile, and anchors details to business
 */
export async function anchorBankAccount(req, res, next) {
  try {
    const { accountNumber, bankCode, bankName, account_number, bank_code, bank_name } = req.body;
    const targetAccount = accountNumber || account_number;
    const targetBankCode = bankCode || bank_code;
    const targetBankName = bankName || bank_name;

    if (!targetAccount || !targetBankCode) {
      return sendError(res, 'Account number and bank code are required.', 'MISSING_FIELDS', 400);
    }

    const result = await NubanService.anchorBankAccount({
      businessId: req.businessId,
      userId: req.userId,
      accountNumber: targetAccount,
      bankCode: targetBankCode,
      bankName: targetBankName
    });

    SecurityAuditService.logFromReq(req, {
      eventType: 'verification.bank_anchored',
      severity: 'info',
      details: { bank_code: targetBankCode, bank_name: result.bank_anchor?.bank_name, match_score: result.bank_anchor?.match_score }
    });

    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/verification/biometric/liveness
 * Biometric 3D facial liveness & anti-spoofing verification
 */
export async function verifyBiometricLiveness(req, res, next) {
  try {
    const { selfie_image, id_photo, selfieImageBase64, idPhotoBase64, biometric_consent } = req.body;
    const selfie = selfie_image || selfieImageBase64;
    const idPhoto = id_photo || idPhotoBase64;

    // NDPA 2023 Sections 25 & 30: Strict affirmative opt-in required (omitted/undefined consent is rejected)
    const biometricConsentGranted = biometric_consent === true || biometric_consent === 'true';
    if (!biometricConsentGranted) {
      return sendError(
        res,
        "Please tick the permission box first so we can run your face check (required by Nigeria's NDPA 2023 privacy law).",
        'BIOMETRIC_CONSENT_REQUIRED',
        400
      );
    }

    if (!selfie) {
      return sendError(res, 'Please take a face photo first.', 'MISSING_IMAGE', 400);
    }

    const result = await DojahService.performLivenessCheck({
      selfieImageBase64: selfie,
      idPhotoBase64: idPhoto,
      userId: req.userId,
      businessId: req.businessId
    });

    // Record timestamped NDPA biometric consent on users table & immutable consent ledger
    await pool.query(
      'UPDATE users SET biometric_consent_at = COALESCE(biometric_consent_at, NOW()) WHERE id = ?',
      [req.userId]
    ).catch(() => {});

    await NdpaService.recordConsent({
      userId: req.userId,
      consentType: 'biometric_liveness',
      status: 'granted',
      policyVersion: CURRENT_POLICY_VERSION,
      consentText: 'Explicit opt-in consent for transient facial liveness verification (NDPA Section 30)',
      ipAddress: req.ip || null,
      userAgent: req.headers['user-agent'] || null
    });

    let trustRadar = null;
    if (req.businessId) {
      trustRadar = await TrustRadarService.evaluateBusinessTrust(req.businessId);
    }

    return sendSuccess(res, {
      ...result,
      trust_radar: trustRadar
    });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/verification/biometric/step-up
 * High-profile deal 1:1 biometric facial re-authentication & step-up approval
 */
export async function authorizeBiometricStepUp(req, res, next) {
  try {
    const { live_selfie, selfieImageBase64, deal_id, action, amount } = req.body;
    const selfie = live_selfie || selfieImageBase64;

    if (!selfie) {
      return sendError(res, 'Live facial snapshot image (Base64) is required for step-up verification.', 'MISSING_IMAGE', 400);
    }

    const result = await DojahService.verifyStepUpBiometrics({
      userId: req.userId,
      businessId: req.businessId,
      dealId: deal_id,
      actionType: action || 'high_value_transaction',
      amount,
      liveSelfieBase64: selfie
    });

    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/verification/trust-radar/:businessId?
 * Evaluates real-time Trust Radar badge and risk score
 */
export async function getTrustRadar(req, res, next) {
  try {
    const targetBusinessId = req.params.businessId || req.businessId;
    if (!targetBusinessId) {
      return sendError(res, 'Business ID is required to evaluate trust radar', 'MISSING_BUSINESS_ID', 400);
    }

    // Security (IDOR protection): Only allow looking up own business OR a counterparty on a shared deal
    if (req.businessId && targetBusinessId !== req.businessId) {
      const [sharedDeals] = await pool.query(
        `SELECT id FROM deals
         WHERE (creator_business_id = ? AND counterparty_business_id = ?)
            OR (creator_business_id = ? AND counterparty_business_id = ?)
         LIMIT 1`,
        [req.businessId, targetBusinessId, targetBusinessId, req.businessId]
      );
      if (sharedDeals.length === 0) {
        return sendError(
          res,
          'Access denied: You can only view Trust Radar details for your own business or an active trading partner.',
          'FORBIDDEN',
          403
        );
      }
    }

    const result = await TrustRadarService.evaluateBusinessTrust(targetBusinessId);
    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/verification/government-id
 * Uploads sovereign Government ID (NIN, Driver's License, Voter's Card, Passport)
 * Validates ID format, magic bytes, deduplicates ID hashes, stores privately in Cloudinary
 */
export async function uploadGovernmentId(req, res, next) {
  try {
    const { id_type, id_number, id_document_url, document_file, notes, identity_consent } = req.body;

    // NDPA 2023 Sections 25 & 30: Strict affirmative opt-in required (omitted/undefined consent is rejected)
    const identityConsentGranted = identity_consent === true || identity_consent === 'true';
    if (!identityConsentGranted) {
      return sendError(
        res,
        "Please tick the permission box first before uploading your Government ID (required by Nigeria's NDPA 2023 privacy law).",
        'IDENTITY_CONSENT_REQUIRED',
        400
      );
    }

    if (!id_type || !id_number) {
      return sendError(res, 'Please choose your ID type and enter the ID number.', 'MISSING_FIELDS', 400);
    }

    // Validate ID type & format BEFORE uploading document bytes to cloud storage
    const cleanType = String(id_type).toLowerCase().trim();
    const cleanNum = String(id_number).trim().toUpperCase();
    const allowedTypes = new Set(['nin', 'drivers_license', 'voters_card', 'passport']);
    if (!allowedTypes.has(cleanType)) {
      return sendError(res, "Please choose NIN, Driver's License, Voter's Card, or Passport.", 'INVALID_ID_TYPE', 400);
    }
    if (cleanType === 'nin' && !/^\d{11}$/.test(cleanNum)) {
      return sendError(res, 'Your NIN must be exactly 11 numbers.', 'INVALID_NIN_FORMAT', 400);
    }
    if (cleanType === 'drivers_license' && !/^[A-Z0-9\-]{8,20}$/.test(cleanNum)) {
      return sendError(res, "Driver's License number must be 8 to 20 letters and numbers.", 'INVALID_LICENSE_FORMAT', 400);
    }
    if (cleanType === 'voters_card' && !/^[A-Z0-9\-\s]{10,24}$/.test(cleanNum)) {
      return sendError(res, "Voter's Card number (VIN) must be 10 to 24 letters and numbers.", 'INVALID_VIN_FORMAT', 400);
    }
    if (cleanType === 'passport' && !/^[A-Z0-9]{7,15}$/.test(cleanNum)) {
      return sendError(res, 'Passport number must be 7 to 15 letters and numbers.', 'INVALID_PASSPORT_FORMAT', 400);
    }

    // Check duplicate ID BEFORE uploading bytes to cloud storage
    const idNumberHash = crypto.createHash('sha256').update(`${cleanType}:${cleanNum}`).digest('hex');
    const [dupUsers] = await pool.query(
      `SELECT id FROM users
       WHERE (id_number_hash = ? OR (? = 'nin' AND nin_hash = ?))
         AND id != ?
         AND is_active = 1
         AND id_status IN ('verified', 'pending')
       LIMIT 1`,
      [idNumberHash, cleanType, idNumberHash, req.userId]
    );
    if (dupUsers.length > 0) {
      await AiWarningService.recordIdentityOrSecuritySignal({
        userId: req.userId,
        category: 'duplicate_id',
        severity: 'critical',
        riskScore: 78,
        title: 'Duplicate Government ID Blocked',
        message: 'You tried to upload a Government ID that is already registered on another Watchdog account. Each person may only verify one account.',
        signals: [`Attempted duplicate ${cleanType.toUpperCase()} submission linked to another active user`]
      });
      return sendError(
        res,
        'This Government ID is already used on another active Watchdog account.',
        'DUPLICATE_GOVERNMENT_ID',
        409
      );
    }

    let documentUrl = null;
    let documentHash = null;
    const ALLOWED_ID_MIMES = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'];

    // NDPA PRIVACY SAFEGUARD: Always store Government ID scans in PRIVATE authenticated storage (isPublic = false) — NEVER public URLs!
    if (req.file && req.file.buffer) {
      const verifiedMime = assertValidFileSignature(req.file.buffer, req.file.mimetype, ALLOWED_ID_MIMES);
      req.file.mimetype = verifiedMime;
      documentHash = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
      const uploadResult = await storageService.saveFile(req.file, 'kyc_ids', false);
      documentUrl = uploadResult.filePath;
    } else {
      const rawDoc = id_document_url || document_file || null;
      if (rawDoc && typeof rawDoc === 'string' && rawDoc.startsWith('data:')) {
        const match = rawDoc.match(/^data:([a-zA-Z0-9/+.-]+);base64,(.+)$/);
        if (!match) {
          return sendError(res, 'Invalid document file encoding. Please upload a valid PNG, JPG, or PDF.', 'INVALID_DOCUMENT', 400);
        }
        const mimeType = match[1];
        const allowedMimes = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'application/pdf']);
        if (!allowedMimes.has(mimeType)) {
          return sendError(res, `Unsupported document type '${mimeType}'. Please upload PNG, JPG, WebP, or PDF.`, 'INVALID_MIME_TYPE', 400);
        }
        const buffer = Buffer.from(match[2], 'base64');
        if (buffer.length > 5 * 1024 * 1024) {
          return sendError(res, 'ID document file must be 5MB or smaller.', 'FILE_TOO_LARGE', 400);
        }
        const verifiedMime = assertValidFileSignature(buffer, mimeType, ALLOWED_ID_MIMES);
        documentHash = crypto.createHash('sha256').update(buffer).digest('hex');
        const ext = verifiedMime === 'application/pdf' ? 'pdf' : (verifiedMime.split('/')[1] || 'jpg');
        const uploadResult = await storageService.saveFile({
          originalname: `gov_id_${req.userId}_${Date.now()}.${ext}`,
          mimetype: verifiedMime,
          buffer,
          size: buffer.length
        }, 'kyc_ids', false);
        documentUrl = uploadResult.filePath;
      }
    }

    if (!documentUrl) {
      return sendError(
        res,
        'A clear photo or PDF scan of your official Government ID is required for verification.',
        'DOCUMENT_REQUIRED',
        400
      );
    }

    const result = await KycService.uploadGovernmentId({
      userId: req.userId,
      businessId: req.businessId,
      idType: id_type,
      idNumber: id_number,
      documentUrl,
      documentHash,
      notes
    });

    await NdpaService.recordConsent({
      userId: req.userId,
      consentType: 'government_id',
      status: 'granted',
      policyVersion: CURRENT_POLICY_VERSION,
      consentText: 'Explicit opt-in consent for private Government ID verification and masked/hashed record storage (NDPA Section 30)',
      ipAddress: req.ip || null,
      userAgent: req.headers['user-agent'] || null
    });

    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/verification/admin/kyc-queue?status=pending|verified|rejected|all
 * Platform Admin: lists Government ID submissions for manual compliance review
 */
export async function listAdminKycQueue(req, res, next) {
  try {
    const { status = 'pending', limit = 50 } = req.query;
    const result = await KycService.listKycReviewQueue({ status, limit });
    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/verification/admin/kyc/:userId/document
 * Platform Admin: securely proxies a user's private Government ID scan for compliance review
 */
export async function streamAdminKycDocument(req, res, next) {
  try {
    const { userId } = req.params;
    const [rows] = await pool.query(
      'SELECT id, id_type, id_document_url FROM users WHERE id = ? AND is_active = 1',
      [userId]
    );
    if (rows.length === 0 || !rows[0].id_document_url) {
      return sendError(res, 'Government ID document not found for this user.', 'DOCUMENT_NOT_FOUND', 404);
    }

    const docPath = rows[0].id_document_url;
    const buffer = await storageService.getFileBuffer(docPath);
    if (!buffer || buffer.length === 0) {
      return sendError(res, 'Could not load Government ID document from private storage.', 'DOCUMENT_UNAVAILABLE', 404);
    }

    const detectedMime = detectMagicMime(buffer) || 'application/octet-stream';
    const isSafeInline = ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'].includes(detectedMime);
    const ext = detectedMime === 'application/pdf' ? 'pdf' : (detectedMime.split('/')[1] || 'bin');

    SecurityAuditService.logFromReq(req, {
      eventType: 'admin.kyc_document_viewed',
      severity: 'info',
      details: { target_user_id: userId, id_type: rows[0].id_type }
    });

    res.setHeader('Content-Type', detectedMime);
    res.setHeader('Content-Disposition', `${isSafeInline ? 'inline' : 'attachment'}; filename="kyc_${userId.slice(0, 8)}.${ext}"`);
    res.setHeader('Content-Length', buffer.length);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    return res.send(buffer);
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/verification/admin/kyc/:userId/decision
 * Platform Admin: approves or rejects a user's submitted Government ID
 */
export async function reviewAdminKycDecision(req, res, next) {
  try {
    const { userId } = req.params;
    const { decision, notes } = req.body;

    const result = await KycService.reviewGovernmentId({
      targetUserId: userId,
      adminUserId: req.userId,
      decision,
      notes
    });

    SecurityAuditService.logFromReq(req, {
      eventType: decision === 'approve' ? 'admin.kyc_approved' : 'admin.kyc_rejected',
      severity: 'info',
      details: { target_user_id: userId, id_status: result.id_status, notes: result.review_notes }
    });

    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}
