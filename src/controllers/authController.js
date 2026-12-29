import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import pool, { getConnection } from '../config/db.js';
import { signToken, verifyToken } from '../utils/jwt.js';
import { sendSuccess, sendError } from '../utils/response.js';
import { setAuthCookie, clearAuthCookie, AUTH_COOKIE_NAME } from '../utils/cookieHelper.js';
import SmsService from '../services/integrations/smsService.js';
import TrustRadarService from '../services/trustRadarService.js';
import NdpaService, { CURRENT_POLICY_VERSION } from '../services/ndpaService.js';
import SecurityAuditService from '../services/securityAuditService.js';
import AiWarningService from '../services/aiWarningService.js';
import LocationService from '../services/locationService.js';
import { isUserPlatformAdmin } from '../middleware/auth.js';
import { storageService } from '../services/storageService.js';
import { assertValidFileSignature } from '../utils/fileSecurity.js';

const BCRYPT_ROUNDS = parseInt(process.env.BCRYPT_ROUNDS || '10', 10);
const MAX_FAILED_LOGIN_ATTEMPTS = parseInt(process.env.MAX_FAILED_LOGIN_ATTEMPTS || '5', 10);
const ACCOUNT_LOCKOUT_MINUTES = parseInt(process.env.ACCOUNT_LOCKOUT_MINUTES || '15', 10);

function isSyntheticPhoneEmail(email) {
  return typeof email === 'string' && /@phone\.digitalwatchdog\.ng$/i.test(email.trim());
}

function sanitizeDisplayEmail(email) {
  if (!email || typeof email !== 'string') return null;
  const trimmed = email.trim();
  if (!trimmed || isSyntheticPhoneEmail(trimmed)) return null;
  return trimmed;
}

function getRemainingLockSeconds(user) {
  if (!user?.locked_until) return 0;
  const unlockMs = new Date(user.locked_until).getTime();
  if (Number.isNaN(unlockMs)) return 0;
  const diffSec = Math.ceil((unlockMs - Date.now()) / 1000);
  return diffSec > 0 ? diffSec : 0;
}

async function recordFailedPasswordAttempt(req, user, meta = {}) {
  // If a prior lockout window has already expired, start counting cleanly from 1
  const prevExpiredLock = user.locked_until && new Date(user.locked_until).getTime() <= Date.now();
  const nextAttempts = prevExpiredLock ? 1 : Number(user.failed_login_attempts || 0) + 1;
  const shouldLock = nextAttempts >= MAX_FAILED_LOGIN_ATTEMPTS;

  if (shouldLock) {
    await pool.query(
      `UPDATE users
       SET failed_login_attempts = ?,
           locked_until = DATE_ADD(NOW(), INTERVAL ? MINUTE),
           updated_at = NOW()
       WHERE id = ?`,
      [nextAttempts, ACCOUNT_LOCKOUT_MINUTES, user.id]
    );
    SecurityAuditService.logFromReq(req, {
      eventType: 'auth.account_locked',
      severity: 'critical',
      actorUserId: user.id,
      details: { failed_attempts: nextAttempts, lockout_minutes: ACCOUNT_LOCKOUT_MINUTES, ...meta }
    });
    AiWarningService.recordIdentityOrSecuritySignal({
      userId: user.id,
      category: 'brute_force',
      severity: 'high',
      riskScore: 48,
      title: 'Suspicious Sign-In Attempts Detected',
      message: `Someone entered the wrong password ${nextAttempts} times in a row, so we temporarily locked your account to protect you. If this was not you, change your password right away.`,
      signals: [`${nextAttempts} failed password tries triggered an automatic security lockout`]
    }).catch(() => {});
    return { locked: true, retryAfterSeconds: ACCOUNT_LOCKOUT_MINUTES * 60, attempts: nextAttempts };
  }

  await pool.query(
    `UPDATE users
     SET failed_login_attempts = ?,
         locked_until = NULL,
         updated_at = NOW()
     WHERE id = ?`,
    [nextAttempts, user.id]
  );
  SecurityAuditService.logFromReq(req, {
    eventType: 'auth.login_failed',
    severity: 'warning',
    actorUserId: user.id,
    details: { reason: 'invalid_password', failed_attempts: nextAttempts, ...meta }
  });
  return { locked: false, retryAfterSeconds: 0, attempts: nextAttempts };
}

async function clearFailedPasswordAttempts(user) {
  if (Number(user?.failed_login_attempts || 0) > 0 || user?.locked_until) {
    await pool.query(
      'UPDATE users SET failed_login_attempts = 0, locked_until = NULL, updated_at = NOW() WHERE id = ?',
      [user.id]
    ).catch(() => {});
  }
}

/**
 * POST /api/v1/auth/request-otp
 * Dispatches a 6-digit numeric OTP via SMS
 */
export async function requestOtp(req, res) {
  try {
    const { phone, purpose = 'registration' } = req.body;
    if (!phone) {
      return sendError(res, 'Phone number is required', 'MISSING_PHONE', 400);
    }

    const normalizedPhone = SmsService.normalizePhoneNumber(phone);

    if (purpose === 'registration' || purpose === 'phone_change') {
      const [existing] = await pool.query('SELECT id FROM users WHERE phone = ?', [normalizedPhone]);
      if (existing.length > 0) {
        return sendError(res, 'An account with this phone number is already registered', 'PHONE_ALREADY_EXISTS', 409);
      }
    } else if (purpose === 'password_reset' || purpose === 'login') {
      const [existing] = await pool.query('SELECT id FROM users WHERE phone = ?', [normalizedPhone]);
      if (existing.length === 0) {
        return sendError(res, 'No registered account found with this phone number', 'USER_NOT_FOUND', 404);
      }
    }

    const otpResult = await SmsService.sendOtp(normalizedPhone, purpose);
    return sendSuccess(res, {
      message: `Verification code sent to ${normalizedPhone}`,
      phone: normalizedPhone,
      expires_in_seconds: otpResult.expires_in_seconds,
      ...(Boolean(otpResult.rawOtp && (process.env.DEBUG_OTP === 'true' || process.env.NODE_ENV !== 'production')) && { debug_otp: otpResult.rawOtp })
    });
  } catch (error) {
    console.error('[RequestOtp Error]:', error);
    return sendError(res, error.message || 'Failed sending OTP code', error.code || 'INTERNAL_ERROR', error.status || 500);
  }
}

/**
 * POST /api/v1/auth/register-phone
 * If OTP is provided, verifies code and completes registration in one request.
 * If OTP is not provided, sends registration OTP (Step 1).
 */
export async function registerPhone(req, res) {
  const { phone, otp, full_name, password, country_code = 'NG', default_currency = 'NGN', active_persona = 'buyer', business_name } = req.body;

  if (!phone) {
    return sendError(res, 'Phone number is required', 'MISSING_PHONE', 400);
  }

  // If full_name is provided, complete registration directly
  if (full_name) {
    return verifyPhoneRegistration(req, res);
  }

  // If OTP is supplied without full_name, perform verification
  if (otp) {
    return verifyPhoneRegistration(req, res);
  }

  // Otherwise fallback to requesting OTP
  return requestOtp(req, res);
}

/**
 * POST /api/v1/auth/verify-phone-registration
 * Confirms user details, provisions user & default business, and returns JWT
 */
export async function verifyPhoneRegistration(req, res) {
  const { 
    phone, 
    otp, 
    full_name, 
    password, 
    country_code = 'NG', 
    default_currency = 'NGN', 
    active_persona = 'buyer', 
    business_name, 
    account_type = 'individual',
    terms_accepted,
    age_confirmed
  } = req.body;

  if (!phone) {
    return sendError(res, 'Phone number is required', 'MISSING_FIELDS', 400);
  }

  // NDPA 2023 Sections 25 & 26: Require strictly affirmative opt-in consent (silence/undefined is invalid)
  if (terms_accepted !== true && terms_accepted !== 'true') {
    return sendError(
      res,
      'Please tick the box to accept the Terms of Service and Privacy Policy before creating an account.',
      'TERMS_ACCEPTANCE_REQUIRED',
      400
    );
  }

  // NDPA 2023 Section 31: Reject minors explicitly
  if (age_confirmed === false || age_confirmed === 'false') {
    return sendError(
      res,
      'You must be at least 18 years old to create a Watchdog account.',
      'AGE_REQUIREMENT_NOT_MET',
      400
    );
  }

  const termsAcceptedIp = req.ip || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || null;

  const normalizedPhone = SmsService.normalizePhoneNumber(phone);
  const normalizedCountry = (country_code || 'NG').toUpperCase();
  const normalizedCurrency = (default_currency || 'NGN').toUpperCase();
  const normalizedPersona = active_persona === 'seller' ? 'seller' : 'buyer';
  const normalizedAccountType = account_type === 'individual' ? 'individual' : 'corporate';

  // Enforce 6-digit SMS OTP verification during registration (disable only if REQUIRE_SMS_OTP=false)
  const requireSmsOtp = process.env.REQUIRE_SMS_OTP !== 'false';
  if (requireSmsOtp) {
    if (!otp || String(otp).trim().length !== 6) {
      return sendError(
        res,
        'Please enter the 6-digit verification code sent to your phone.',
        'OTP_REQUIRED',
        400
      );
    }
    try {
      await SmsService.verifyOtp(normalizedPhone, otp, 'registration');
    } catch (err) {
      return sendError(res, err.message, err.code || 'INVALID_OTP', err.status || 400);
    }
  }

  const conn = await getConnection();
  try {
    // Check if phone was registered in the interim
    const [existing] = await conn.query('SELECT id FROM users WHERE phone = ?', [normalizedPhone]);
    if (existing.length > 0) {
      return sendError(res, 'An account with this phone number is already registered', 'PHONE_ALREADY_EXISTS', 409);
    }

    await conn.beginTransaction();

    const userId = crypto.randomUUID();
    const passwordHash = await bcrypt.hash(password || 'Password123!', BCRYPT_ROUNDS);
    const assignedEmail = null;
    const userFullName = (full_name || 'Account User').trim();

    // 1. Insert user with phone auth, selected persona, and timestamped clickwrap Terms & Privacy acceptance
    await conn.query(
      `INSERT INTO users (
        id, email, password_hash, full_name, account_type, phone, 
        country_code, default_currency, active_persona, is_id_verified,
        phone_verified_at, terms_accepted_at, privacy_accepted_at, terms_version, terms_accepted_ip,
        kyc_tier, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, FALSE, NOW(), NOW(), NOW(), ?, ?, 'tier_1', NOW(), NOW())`,
      [
        userId, 
        assignedEmail, 
        passwordHash, 
        userFullName, 
        normalizedAccountType, 
        normalizedPhone,
        normalizedCountry,
        normalizedCurrency,
        normalizedPersona,
        CURRENT_POLICY_VERSION,
        termsAcceptedIp
      ]
    );

    // 2. Insert initial business profile
    const businessId = crypto.randomUUID();
    const tradeName = normalizedAccountType === 'individual'
      ? (business_name || `${userFullName} (Trading)`).trim()
      : (business_name || `${userFullName} Enterprises`).trim();

    await conn.query(
      `INSERT INTO businesses (
        id, name, entity_type, country_code, verification_status, 
        cac_status, business_tier, trust_score, trust_status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'unverified', 'unverified', 'tier_1', 50, 'provisional', NOW(), NOW())`,
      [businessId, tradeName, normalizedAccountType, normalizedCountry]
    );

    // 3. Link user as owner
    const memberId = crypto.randomUUID();
    await conn.query(
      `INSERT INTO business_members (id, user_id, business_id, role, created_at)
       VALUES (?, ?, ?, 'owner', NOW())`,
      [memberId, userId, businessId]
    );

    // 4. Auto-link pending deals where this phone was invited as counterparty
    const cleanRawPhone = phone ? phone.replace(/[\s\-\(\)]/g, '') : '';
    await conn.query(
      `UPDATE deals 
       SET counterparty_business_id = ? 
       WHERE counterparty_business_id IS NULL 
         AND (invited_phone = ? OR invited_phone = ?)`,
      [businessId, normalizedPhone, cleanRawPhone]
    );

    // Update delivery obligations on newly linked deals to point to the new counterparty
    await conn.query(
      `UPDATE obligations o
       JOIN deals d ON o.deal_id = d.id
       SET o.responsible_business_id = ?
       WHERE d.counterparty_business_id = ? 
         AND o.responsible_business_id = d.creator_business_id 
         AND o.type = 'delivery'`,
      [businessId, businessId]
    );

    // Mark pending invitations for this phone as accepted
    await conn.query(
      `UPDATE deal_invitations 
       SET status = 'accepted' 
       WHERE (invited_phone = ? OR invited_phone = ?) 
         AND status = 'pending'`,
      [normalizedPhone, cleanRawPhone]
    );

    // Record immutable NDPA 2023 consent ledger entries for Terms/Privacy & 18+ age attestation
    const regUserAgent = req.headers['user-agent'] || null;
    await NdpaService.recordConsent({
      userId,
      consentType: 'terms_privacy',
      status: 'granted',
      policyVersion: CURRENT_POLICY_VERSION,
      consentText: `Accepted Watchdog Terms of Service & Privacy Policy v${CURRENT_POLICY_VERSION}`,
      ipAddress: termsAcceptedIp,
      userAgent: regUserAgent,
      conn
    });
    await NdpaService.recordConsent({
      userId,
      consentType: 'age_attestation',
      status: 'granted',
      policyVersion: CURRENT_POLICY_VERSION,
      consentText: 'Confirmed user is 18 years of age or older (NDPA Section 31)',
      ipAddress: termsAcceptedIp,
      userAgent: regUserAgent,
      conn
    });

    await conn.commit();

    const token = signToken({
      userId,
      businessId,
      role: 'owner',
      persona: normalizedPersona,
      tv: 1
    });

    const trustRadar = await TrustRadarService.evaluateBusinessTrust(businessId);

    const businessProfile = {
      id: businessId,
      name: tradeName,
      entity_type: normalizedAccountType,
      country_code: normalizedCountry,
      verification_status: 'unverified',
      business_tier: 'tier_1',
      trust_score: 50,
      trust_status: 'provisional',
      role: 'owner'
    };

    setAuthCookie(res, token);

    return sendSuccess(res, {
      user: {
        id: userId,
        phone: normalizedPhone,
        email: assignedEmail,
        full_name: userFullName,
        account_type: normalizedAccountType,
        country_code: normalizedCountry,
        default_currency: normalizedCurrency,
        active_persona: normalizedPersona,
        phone_verified: true,
        is_id_verified: false,
        kyc_tier: 'tier_1'
      },
      business: businessProfile,
      available_businesses: [businessProfile],
      active_persona: normalizedPersona,
      trust_radar: trustRadar,
      token
    }, 201);
  } catch (err) {
    await conn.rollback();
    console.error('[VerifyPhoneRegistration Error]:', err);
    return sendError(res, err.message || 'Failed completing phone registration', 'REGISTRATION_FAILED', 500);
  } finally {
    conn.release();
  }
}

/**
 * POST /api/v1/auth/login-phone
 * Authenticates user via phone number and password
 */
export async function loginPhone(req, res) {
  const { phone, password } = req.body;

  if (!phone || !password) {
    return sendError(res, 'Phone number and password are required', 'MISSING_CREDENTIALS', 400);
  }

  const normalizedPhone = SmsService.normalizePhoneNumber(phone);

  try {
    const [users] = await pool.query(
      `SELECT id, email, password_hash, full_name, avatar_url, account_type, phone, 
              phone_verified_at, is_biometric_verified, biometric_confidence, biometric_verified_at,
              id_type, id_number, id_status, id_verified_at, id_review_notes,
              nin_hash, kyc_tier, is_active, token_version, failed_login_attempts, locked_until,
              is_platform_admin, moderation_status, moderation_reason, restriction_expires_at,
              warning_count, risk_score, country_code, default_currency, active_persona, is_id_verified,
              location_permission_status, last_location_label, last_location_at
       FROM users WHERE phone = ?`,
      [normalizedPhone]
    );

    if (users.length === 0) {
      SecurityAuditService.logFromReq(req, {
        eventType: 'auth.login_failed',
        severity: 'warning',
        actorUserId: null,
        details: { reason: 'unknown_phone', phone_suffix: normalizedPhone.slice(-4) }
      });
      return sendError(res, 'Invalid phone number or password.', 'INVALID_CREDENTIALS', 401);
    }

    const user = users[0];

    if (user.is_active === 0 || user.is_active === false) {
      return sendError(res, 'This account has been deactivated. Contact privacy@univaswatchdog.com for assistance.', 'ACCOUNT_DEACTIVATED', 403);
    }

    if (user.moderation_status === 'blocked') {
      const reason = user.moderation_reason ? ` Reason: ${user.moderation_reason}` : '';
      return sendError(
        res,
        `Your account has been suspended by the Watchdog Safety Team.${reason}`,
        'ACCOUNT_BLOCKED',
        403
      );
    }

    // Per-account persistent brute-force lockout check (survives IP rotation & restarts)
    const remainingLockSec = getRemainingLockSeconds(user);
    if (remainingLockSec > 0) {
      const mins = Math.max(1, Math.ceil(remainingLockSec / 60));
      res.setHeader('Retry-After', remainingLockSec);
      SecurityAuditService.logFromReq(req, {
        eventType: 'auth.login_blocked_locked',
        severity: 'warning',
        actorUserId: user.id,
        details: { retry_after_seconds: remainingLockSec, phone_suffix: normalizedPhone.slice(-4) }
      });
      return sendError(
        res,
        `Too many wrong password tries. Your account is locked for ${mins} minute${mins === 1 ? '' : 's'}. Please wait or tap Forgot password to reset it by SMS.`,
        'ACCOUNT_LOCKED',
        423,
        { retry_after_seconds: remainingLockSec }
      );
    }

    const isMatch = await bcrypt.compare(password, user.password_hash);
    if (!isMatch) {
      const failResult = await recordFailedPasswordAttempt(req, user, { phone_suffix: normalizedPhone.slice(-4) });
      if (failResult.locked) {
        res.setHeader('Retry-After', failResult.retryAfterSeconds);
        return sendError(
          res,
          `Too many wrong password tries. Your account is locked for ${ACCOUNT_LOCKOUT_MINUTES} minutes. Please wait or tap Forgot password to reset it by SMS.`,
          'ACCOUNT_LOCKED',
          423,
          { retry_after_seconds: failResult.retryAfterSeconds }
        );
      }
      return sendError(res, 'Invalid phone number or password.', 'INVALID_CREDENTIALS', 401);
    }

    // Valid password — reset any prior failed attempt counter
    await clearFailedPasswordAttempts(user);

    // Retrieve user's business memberships
    const [memberships] = await pool.query(
      `SELECT 
        b.id,
        b.name,
        b.entity_type,
        b.rc_number,
        b.country_code,
        b.address,
        b.bank_name,
        b.bank_code,
        b.verified_account_number,
        b.verified_account_name,
        b.is_bank_verified,
        b.bank_verified_at,
        b.is_biometric_verified,
        b.id_type,
        b.id_status,
        b.id_verified_at,
        b.verification_status,
        b.cac_status,
        b.business_tier,
        b.trust_score,
        b.trust_status,
        bm.role
      FROM business_members bm
      INNER JOIN businesses b ON bm.business_id = b.id
      WHERE bm.user_id = ?
      ORDER BY FIELD(bm.role, 'owner', 'staff'), bm.created_at ASC`,
      [user.id]
    );

    const defaultBusiness = memberships.length > 0 ? memberships[0] : null;
    const businessId = defaultBusiness ? defaultBusiness.id : null;
    const role = defaultBusiness ? defaultBusiness.role : null;
    const activePersona = user.active_persona || 'buyer';

    let trustRadar = null;
    if (businessId) {
      trustRadar = await TrustRadarService.evaluateBusinessTrust(businessId);
    }

    const token = signToken({
      userId: user.id,
      businessId,
      role,
      persona: activePersona,
      tv: Number(user.token_version || 1)
    });

    const isPhoneVerified = !!user.phone_verified_at;
    const isBiometricVerified = Boolean(user.is_biometric_verified || defaultBusiness?.is_biometric_verified);
    const isBankVerified = Boolean(defaultBusiness?.is_bank_verified);
    const isIdVerified = Boolean(user.id_status === 'verified' || user.is_id_verified || defaultBusiness?.id_status === 'verified');
    const isVerified = isBiometricVerified && (isIdVerified || isBankVerified);

    // Optional non-blocking location snapshot if client sent one during login
    let locStatus = user.location_permission_status || 'unknown';
    let locLabel = user.last_location_label || null;
    let locAt = user.last_location_at || null;
    if (req.body?.location && typeof req.body.location === 'object') {
      const locRes = await LocationService.recordUserLocation({
        userId: user.id,
        eventType: 'user_login',
        permissionStatus: req.body.location.permission_status === 'denied' ? 'denied' : 'granted',
        location: req.body.location,
        ipAddress: req.ip || null,
        userAgent: req.headers['user-agent'] || null
      }).catch(() => null);
      if (locRes?.recorded) {
        locStatus = locRes.permission_status;
        if (locRes.location_label) locLabel = locRes.location_label;
        if (locRes.recorded_at) locAt = locRes.recorded_at;
      }
    }

    const activeWarnings = await AiWarningService.getActiveWarningsForUser(user.id).catch(() => []);

    setAuthCookie(res, token);

    return sendSuccess(res, {
      user: {
        id: user.id,
        phone: user.phone,
        email: sanitizeDisplayEmail(user.email),
        full_name: user.full_name,
        avatar_url: user.avatar_url || null,
        account_type: user.account_type || 'individual',
        country_code: user.country_code || 'NG',
        default_currency: user.default_currency || 'NGN',
        active_persona: activePersona,
        phone_verified: isPhoneVerified,
        is_biometric_verified: isBiometricVerified,
        is_id_verified: isIdVerified,
        id_type: user.id_type || defaultBusiness?.id_type || null,
        id_status: isIdVerified ? 'verified' : (user.id_status || defaultBusiness?.id_status || 'unverified'),
        id_verified_at: user.id_verified_at || defaultBusiness?.id_verified_at || null,
        id_review_notes: user.id_review_notes || null,
        is_platform_admin: isUserPlatformAdmin(user),
        moderation_status: user.moderation_status || 'active',
        moderation_reason: user.moderation_reason || null,
        restriction_expires_at: user.restriction_expires_at || null,
        warning_count: Number(user.warning_count || 0),
        risk_score: Number(user.risk_score || 0),
        location_permission_status: locStatus,
        last_location_label: locLabel,
        last_location_at: locAt,
        kyc_tier: isVerified ? 'tier_3' : (isBiometricVerified || isIdVerified || isBankVerified ? 'tier_2' : 'tier_1')
      },
      active_warnings: activeWarnings,
      business: defaultBusiness,
      available_businesses: memberships,
      active_persona: activePersona,
      trust_radar: trustRadar,
      is_verified: isVerified,
      verification_checklist: {
        account_type: user.account_type || 'individual',
        phone_verified: isPhoneVerified,
        biometric_verified: isBiometricVerified,
        id_verified: isIdVerified,
        bank_verified: isBankVerified,
        is_complete: isVerified
      },
      token
    });
  } catch (error) {
    console.error('[LoginPhone Error]:', error);
    return sendError(res, 'Login processing error', 'LOGIN_FAILED', 500);
  }
}

/**
 * POST /api/v1/auth/login
 * Universal login accepting either phone number or email
 */
export async function login(req, res) {
  const { email, phone, phone_or_email, password } = req.body;
  const identifier = phone || phone_or_email || email;

  if (!identifier || !password) {
    return sendError(res, 'Phone number and password are required', 'MISSING_CREDENTIALS', 400);
  }

  // If identifier does not look like an email, treat as phone
  if (!identifier.includes('@')) {
    req.body.phone = identifier;
    return loginPhone(req, res);
  }

  // Fallback email flow for legacy testing
  const normalizedEmail = identifier.trim().toLowerCase();
  try {
    const [users] = await pool.query(
      `SELECT id, email, password_hash, full_name, avatar_url, account_type, phone, 
              phone_verified_at, nin_hash, kyc_tier, is_active, token_version, failed_login_attempts, locked_until,
              is_platform_admin, moderation_status, moderation_reason, restriction_expires_at,
              warning_count, risk_score, country_code, default_currency, active_persona, is_id_verified,
              location_permission_status, last_location_label, last_location_at
       FROM users WHERE email = ?`,
      [normalizedEmail]
    );

    if (users.length === 0) {
      return sendError(res, 'Invalid credentials', 'INVALID_CREDENTIALS', 401);
    }

    const user = users[0];
    if (user.is_active === 0 || user.is_active === false) {
      return sendError(res, 'This account has been deactivated. Contact privacy@univaswatchdog.com for assistance.', 'ACCOUNT_DEACTIVATED', 403);
    }

    if (user.moderation_status === 'blocked') {
      const reason = user.moderation_reason ? ` Reason: ${user.moderation_reason}` : '';
      return sendError(
        res,
        `Your account has been suspended by the Watchdog Safety Team.${reason}`,
        'ACCOUNT_BLOCKED',
        403
      );
    }

    const remainingLockSec = getRemainingLockSeconds(user);
    if (remainingLockSec > 0) {
      const mins = Math.max(1, Math.ceil(remainingLockSec / 60));
      res.setHeader('Retry-After', remainingLockSec);
      return sendError(
        res,
        `Too many incorrect password attempts. This account is temporarily locked for ${mins} minute${mins === 1 ? '' : 's'}.`,
        'ACCOUNT_LOCKED',
        423,
        { retry_after_seconds: remainingLockSec }
      );
    }

    const isMatch = await bcrypt.compare(password, user.password_hash);
    if (!isMatch) {
      const failResult = await recordFailedPasswordAttempt(req, user, { channel: 'email_login' });
      if (failResult.locked) {
        res.setHeader('Retry-After', failResult.retryAfterSeconds);
        return sendError(
          res,
          `Too many incorrect password attempts. This account is temporarily locked for ${ACCOUNT_LOCKOUT_MINUTES} minutes.`,
          'ACCOUNT_LOCKED',
          423,
          { retry_after_seconds: failResult.retryAfterSeconds }
        );
      }
      return sendError(res, 'Invalid credentials', 'INVALID_CREDENTIALS', 401);
    }

    await clearFailedPasswordAttempts(user);

    const [memberships] = await pool.query(
      `SELECT b.*, bm.role FROM business_members bm
       INNER JOIN businesses b ON bm.business_id = b.id
       WHERE bm.user_id = ?
       ORDER BY FIELD(bm.role, 'owner', 'staff'), bm.created_at ASC`,
      [user.id]
    );

    const defaultBusiness = memberships.length > 0 ? memberships[0] : null;
    const businessId = defaultBusiness ? defaultBusiness.id : null;
    const role = defaultBusiness ? defaultBusiness.role : null;
    const activePersona = user.active_persona || 'buyer';

    let trustRadar = null;
    if (businessId) {
      trustRadar = await TrustRadarService.evaluateBusinessTrust(businessId);
    }

    const token = signToken({
      userId: user.id,
      businessId,
      role,
      persona: activePersona,
      tv: Number(user.token_version || 1)
    });

    let emailLocStatus = user.location_permission_status || 'unknown';
    let emailLocLabel = user.last_location_label || null;
    let emailLocAt = user.last_location_at || null;
    if (req.body?.location && typeof req.body.location === 'object') {
      const locRes = await LocationService.recordUserLocation({
        userId: user.id,
        eventType: 'user_login',
        permissionStatus: req.body.location.permission_status === 'denied' ? 'denied' : 'granted',
        location: req.body.location,
        ipAddress: req.ip || null,
        userAgent: req.headers['user-agent'] || null
      }).catch(() => null);
      if (locRes?.recorded) {
        emailLocStatus = locRes.permission_status;
        if (locRes.location_label) emailLocLabel = locRes.location_label;
        if (locRes.recorded_at) emailLocAt = locRes.recorded_at;
      }
    }

    const activeWarnings = await AiWarningService.getActiveWarningsForUser(user.id).catch(() => []);

    setAuthCookie(res, token);

    return sendSuccess(res, {
      user: {
        id: user.id,
        email: sanitizeDisplayEmail(user.email),
        phone: user.phone,
        full_name: user.full_name,
        avatar_url: user.avatar_url || null,
        account_type: user.account_type || 'corporate',
        country_code: user.country_code || 'NG',
        default_currency: user.default_currency || 'NGN',
        active_persona: activePersona,
        phone_verified: !!user.phone_verified_at,
        is_id_verified: !!user.is_id_verified,
        is_platform_admin: isUserPlatformAdmin(user),
        moderation_status: user.moderation_status || 'active',
        moderation_reason: user.moderation_reason || null,
        restriction_expires_at: user.restriction_expires_at || null,
        warning_count: Number(user.warning_count || 0),
        risk_score: Number(user.risk_score || 0),
        location_permission_status: emailLocStatus,
        last_location_label: emailLocLabel,
        last_location_at: emailLocAt,
        kyc_tier: user.kyc_tier || 'tier_1'
      },
      active_warnings: activeWarnings,
      business: defaultBusiness,
      available_businesses: memberships,
      active_persona: activePersona,
      trust_radar: trustRadar,
      token
    });
  } catch (error) {
    console.error('[Universal Login Error]:', error);
    return sendError(res, 'Login processing error', 'LOGIN_FAILED', 500);
  }
}

/**
 * POST /api/v1/auth/register
 * Universal registration endpoint supporting both phone-first OTP and standard/API client onboarding
 */
export async function register(req, res) {
  const { phone, email, password, full_name, business_name, rc_number, address } = req.body;

  // 1. If phone is provided without an email, route to phone OTP onboarding
  if (phone && !email) {
    return registerPhone(req, res);
  }

  // 2. Universal / API client registration with email
  // Security: In production with SMS OTP enabled, block unverified email-only signup to prevent OTP bypass.
  if (process.env.NODE_ENV === 'production' && process.env.REQUIRE_SMS_OTP !== 'false') {
    return sendError(
      res,
      'Please register using your mobile phone number with SMS OTP verification.',
      'REGISTRATION_OTP_REQUIRED',
      403
    );
  }

  if (!email || !String(email).trim()) {
    if (phone) return registerPhone(req, res);
    return sendError(res, 'Email address is required', 'MISSING_REQUIRED_FIELDS', 400);
  }

  const normalizedEmail = String(email).trim().toLowerCase();
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(normalizedEmail)) {
    return sendError(res, 'Invalid email format', 'INVALID_EMAIL_FORMAT', 400);
  }

  if (!password || !full_name) {
    return sendError(res, 'Full name and password are required', 'MISSING_REQUIRED_FIELDS', 400);
  }

  if (password.length < 8) {
    return sendError(res, 'Password must be at least 8 characters long', 'PASSWORD_TOO_SHORT', 400);
  }

  const [existingUser] = await pool.query('SELECT id FROM users WHERE email = ?', [normalizedEmail]);
  if (existingUser.length > 0) {
    return sendError(res, 'An account with this email already exists', 'EMAIL_ALREADY_EXISTS', 409);
  }

  // Check or synthesize unique phone number
  let normalizedPhone = phone ? SmsService.normalizePhoneNumber(phone) : null;
  if (normalizedPhone) {
    const [existingPhone] = await pool.query('SELECT id FROM users WHERE phone = ?', [normalizedPhone]);
    if (existingPhone.length > 0) {
      return sendError(res, 'An account with this phone number already exists', 'PHONE_CONFLICT', 409);
    }
  } else {
    const randomDigits = crypto.randomInt(10000000, 99999999);
    normalizedPhone = `+23490${randomDigits}`;
  }

  const conn = await getConnection();
  try {
    await conn.beginTransaction();

    const userId = crypto.randomUUID();
    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const userFullName = String(full_name).trim();

    // Security: NEVER auto-grant KYC/ID/biometric/bank verification on account registration.
    const regIp = req.ip || null;
    await conn.query(
      `INSERT INTO users (
        id, email, password_hash, full_name, account_type, phone,
        country_code, default_currency, active_persona, is_id_verified,
        phone_verified_at, terms_accepted_at, privacy_accepted_at, terms_version, terms_accepted_ip,
        is_biometric_verified, kyc_tier, token_version, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'NG', 'NGN', 'buyer', FALSE, NULL, NOW(), NOW(), ?, ?, FALSE, 'tier_1', 1, NOW(), NOW())`,
      [userId, normalizedEmail, passwordHash, userFullName, business_name ? 'corporate' : 'individual', normalizedPhone, CURRENT_POLICY_VERSION, regIp]
    );

    let businessProfile = null;
    let businessId = null;

    if (business_name && String(business_name).trim()) {
      businessId = crypto.randomUUID();
      const tradeName = String(business_name).trim();

      await conn.query(
        `INSERT INTO businesses (
          id, name, entity_type, country_code, rc_number, address,
          verification_status, cac_status, business_tier, trust_score, trust_status,
          is_bank_verified, is_biometric_verified, created_at, updated_at
        ) VALUES (?, ?, 'corporate', 'NG', ?, ?, 'unverified', 'unverified', 'tier_1', 50, 'provisional', FALSE, FALSE, NOW(), NOW())`,
        [businessId, tradeName, rc_number || null, address || null]
      );

      const memberId = crypto.randomUUID();
      await conn.query(
        `INSERT INTO business_members (id, user_id, business_id, role, created_at)
         VALUES (?, ?, ?, 'owner', NOW())`,
        [memberId, userId, businessId]
      );

      businessProfile = {
        id: businessId,
        name: tradeName,
        entity_type: 'corporate',
        country_code: 'NG',
        rc_number: rc_number || null,
        address: address || null,
        verification_status: 'unverified',
        business_tier: 'tier_1',
        trust_score: 50,
        trust_status: 'provisional',
        role: 'owner'
      };
    }

    // Record immutable NDPA 2023 consent ledger entries for Terms/Privacy & 18+ age attestation
    const regUserAgent = req.headers['user-agent'] || null;
    await NdpaService.recordConsent({
      userId,
      consentType: 'terms_privacy',
      status: 'granted',
      policyVersion: CURRENT_POLICY_VERSION,
      consentText: `Accepted Watchdog Terms of Service & Privacy Policy v${CURRENT_POLICY_VERSION}`,
      ipAddress: regIp,
      userAgent: regUserAgent,
      conn
    });
    await NdpaService.recordConsent({
      userId,
      consentType: 'age_attestation',
      status: 'granted',
      policyVersion: CURRENT_POLICY_VERSION,
      consentText: 'Confirmed user is 18 years of age or older (NDPA Section 31)',
      ipAddress: regIp,
      userAgent: regUserAgent,
      conn
    });

    await conn.commit();

    const token = signToken({
      userId,
      businessId,
      role: businessProfile ? 'owner' : null,
      persona: 'buyer',
      tv: 1
    });

    setAuthCookie(res, token);

    return sendSuccess(res, {
      user: {
        id: userId,
        email: normalizedEmail,
        phone: normalizedPhone,
        full_name: userFullName,
        account_type: business_name ? 'corporate' : 'individual',
        country_code: 'NG',
        default_currency: 'NGN',
        active_persona: 'buyer',
        phone_verified: false,
        is_id_verified: false,
        kyc_tier: 'tier_1'
      },
      business: businessProfile,
      available_businesses: businessProfile ? [businessProfile] : [],
      active_persona: 'buyer',
      token
    }, 201);
  } catch (err) {
    await conn.rollback();
    console.error('[Register Error]:', err);
    return sendError(res, err.message || 'Registration failed', 'REGISTRATION_FAILED', 500);
  } finally {
    conn.release();
  }
}

/**
 * GET /api/v1/auth/me
 * Returns current authenticated user profile, active persona, and business context
 */
export async function getCurrentUser(req, res) {
  try {
    const userId = req.userId;

    const [users] = await pool.query(
      `SELECT id, email, full_name, avatar_url, account_type, phone, country_code, default_currency, 
              active_persona, is_id_verified, phone_verified_at, 
              is_biometric_verified, biometric_confidence, biometric_verified_at,
              id_type, id_number, id_status, id_verified_at, id_review_notes,
              nin_hash, kyc_tier, is_platform_admin,
              moderation_status, moderation_reason, restriction_expires_at,
              warning_count, risk_score,
              location_permission_status, last_location_label, last_location_at,
              created_at 
       FROM users WHERE id = ?`,
      [userId]
    );

    if (users.length === 0) {
      return sendError(res, 'User record not found', 'USER_NOT_FOUND', 404);
    }

    const user = users[0];

    const [businesses] = await pool.query(
      `SELECT 
        b.id,
        b.name,
        b.entity_type,
        b.country_code,
        b.rc_number,
        b.address,
        b.bank_name,
        b.bank_code,
        b.verified_account_number,
        b.verified_account_name,
        b.is_bank_verified,
        b.bank_verified_at,
        b.is_biometric_verified,
        b.id_type,
        b.id_status,
        b.id_verified_at,
        b.verification_status,
        b.cac_status,
        b.business_tier,
        b.trust_score,
        b.trust_status,
        bm.role,
        bm.created_at as joined_at
      FROM business_members bm
      INNER JOIN businesses b ON bm.business_id = b.id
      WHERE bm.user_id = ?
      ORDER BY bm.created_at ASC`,
      [userId]
    );

    const activeBusiness = businesses.find(b => b.id === req.businessId) || businesses[0] || null;

    let trustRadar = null;
    if (activeBusiness?.id) {
      trustRadar = await TrustRadarService.evaluateBusinessTrust(activeBusiness.id);
    }

    const isPhoneVerified = !!user.phone_verified_at;
    const isBiometricVerified = Boolean(user.is_biometric_verified || activeBusiness?.is_biometric_verified);
    const isBankVerified = Boolean(activeBusiness?.is_bank_verified);
    const isIdVerified = Boolean(user.id_status === 'verified' || user.is_id_verified || activeBusiness?.id_status === 'verified');
    const isVerified = isBiometricVerified && (isIdVerified || isBankVerified);

    const activeWarnings = await AiWarningService.getActiveWarningsForUser(user.id).catch(() => []);

    return sendSuccess(res, {
      user: {
        id: user.id,
        phone: user.phone,
        email: sanitizeDisplayEmail(user.email),
        full_name: user.full_name,
        avatar_url: user.avatar_url || null,
        account_type: user.account_type || 'individual',
        country_code: user.country_code || 'NG',
        default_currency: user.default_currency || 'NGN',
        active_persona: user.active_persona || 'buyer',
        phone_verified: isPhoneVerified,
        is_biometric_verified: isBiometricVerified,
        is_id_verified: isIdVerified,
        id_type: user.id_type || activeBusiness?.id_type || null,
        id_status: isIdVerified ? 'verified' : (user.id_status || activeBusiness?.id_status || 'unverified'),
        id_verified_at: user.id_verified_at || activeBusiness?.id_verified_at || null,
        id_review_notes: user.id_review_notes || null,
        is_platform_admin: isUserPlatformAdmin(user),
        moderation_status: user.moderation_status || 'active',
        moderation_reason: user.moderation_reason || null,
        restriction_expires_at: user.restriction_expires_at || null,
        warning_count: Number(user.warning_count || 0),
        risk_score: Number(user.risk_score || 0),
        location_permission_status: user.location_permission_status || 'unknown',
        last_location_label: user.last_location_label || null,
        last_location_at: user.last_location_at || null,
        kyc_tier: isVerified ? 'tier_3' : (isBiometricVerified || isIdVerified || isBankVerified ? 'tier_2' : 'tier_1')
      },
      active_warnings: activeWarnings,
      active_business_id: activeBusiness?.id || null,
      active_role: req.role || 'owner',
      active_persona: user.active_persona || 'buyer',
      trust_radar: trustRadar,
      is_verified: isVerified,
      verification_checklist: {
        account_type: user.account_type || 'individual',
        phone_verified: isPhoneVerified,
        biometric_verified: isBiometricVerified,
        id_verified: isIdVerified,
        bank_verified: isBankVerified,
        is_complete: isVerified
      },
      businesses
    });
  } catch (error) {
    console.error('[GetMe Error]:', error);
    return sendError(res, 'Failed retrieving user profile', 'INTERNAL_ERROR', 500);
  }
}

/**
 * POST /api/v1/auth/switch-persona
 * Dynamically switches persona between 'buyer' and 'seller'
 */
export async function switchPersona(req, res) {
  const { persona } = req.body;

  if (!persona || !['buyer', 'seller'].includes(persona)) {
    return sendError(res, "Persona must be either 'buyer' or 'seller'", 'INVALID_PERSONA', 400);
  }

  try {
    await pool.query('UPDATE users SET active_persona = ?, updated_at = NOW() WHERE id = ?', [persona, req.userId]);

    let trustRadar = null;
    if (req.businessId) {
      trustRadar = await TrustRadarService.evaluateBusinessTrust(req.businessId);
    }

    const token = signToken({
      userId: req.userId,
      businessId: req.businessId,
      role: req.role,
      persona,
      tv: Number(req.tokenVersion || 1)
    });

    setAuthCookie(res, token);

    return sendSuccess(res, {
      success: true,
      active_persona: persona,
      trust_radar: trustRadar,
      token
    });
  } catch (error) {
    console.error('[SwitchPersona Error]:', error);
    return sendError(res, 'Failed switching workspace persona', 'INTERNAL_ERROR', 500);
  }
}

/**
 * POST /api/v1/auth/switch-business
 */
export async function switchBusiness(req, res) {
  const { business_id, businessId } = req.body;
  const targetBusinessId = business_id || businessId;

  if (!targetBusinessId) {
    return sendError(res, 'Target business_id is required', 'MISSING_BUSINESS_ID', 400);
  }

  try {
    const [memberships] = await pool.query(
      `SELECT bm.role, b.id, b.name, b.rc_number, b.address, b.verification_status, b.trust_score, b.trust_status
       FROM business_members bm
       INNER JOIN businesses b ON bm.business_id = b.id
       WHERE bm.user_id = ? AND bm.business_id = ?`,
      [req.userId, targetBusinessId]
    );

    if (memberships.length === 0) {
      return sendError(res, 'You do not have membership in the specified business', 'FORBIDDEN_BUSINESS_ACCESS', 403);
    }

    const business = memberships[0];
    const trustRadar = await TrustRadarService.evaluateBusinessTrust(business.id);

    const token = signToken({
      userId: req.userId,
      businessId: business.id,
      role: business.role,
      persona: req.persona || 'buyer',
      tv: Number(req.tokenVersion || 1)
    });

    setAuthCookie(res, token);

    return sendSuccess(res, {
      business: {
        ...business,
        role: business.role
      },
      trust_radar: trustRadar,
      token
    });
  } catch (error) {
    console.error('[SwitchBusiness Error]:', error);
    return sendError(res, 'Failed switching business context', 'INTERNAL_ERROR', 500);
  }
}

/**
 * POST /api/v1/auth/logout
 * Clears HttpOnly authentication cookie and terminates session
 */
export async function logout(req, res) {
  try {
    // Immediately revoke all active JWTs for this user by incrementing token_version
    const authHeader = req.headers.authorization;
    const rawToken =
      (req.cookies && req.cookies[AUTH_COOKIE_NAME]) ||
      (authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : null);
    if (rawToken && !rawToken.startsWith('dw_live_sec_') && !rawToken.startsWith('dw_test_sec_')) {
      try {
        const decoded = verifyToken(rawToken);
        if (decoded?.userId) {
          await pool.query(
            'UPDATE users SET token_version = COALESCE(token_version, 1) + 1, updated_at = NOW() WHERE id = ?',
            [decoded.userId]
          );
        }
      } catch {
        // Ignore expired/invalid token on logout
      }
    }
  } catch (err) {
    console.warn('[Logout Token Revocation Warning]:', err.message);
  }
  clearAuthCookie(res);
  return sendSuccess(res, {
    message: 'You have been signed out.'
  });
}

/**
 * POST /api/v1/auth/forgot-password/request-otp
 */
export async function forgotPasswordRequestOtp(req, res) {
  req.body.purpose = 'password_reset';
  return requestOtp(req, res);
}

/**
 * POST /api/v1/auth/forgot-password/reset
 * POST /api/v1/auth/reset-password
 */
export async function forgotPasswordReset(req, res) {
  try {
    const { phone, otp, new_password } = req.body;

    if (!phone || !otp || !new_password) {
      return sendError(res, 'Phone, OTP code, and new password are required', 'MISSING_FIELDS', 400);
    }

    if (new_password.length < 8) {
      return sendError(res, 'New password must be at least 8 characters long', 'PASSWORD_TOO_SHORT', 400);
    }

    const normalizedPhone = SmsService.normalizePhoneNumber(phone);
    await SmsService.verifyOtp(normalizedPhone, otp, 'password_reset');

    const [users] = await pool.query('SELECT id FROM users WHERE phone = ?', [normalizedPhone]);
    if (users.length === 0) {
      return sendError(res, 'User record not found', 'USER_NOT_FOUND', 404);
    }

    const newHash = await bcrypt.hash(new_password, BCRYPT_ROUNDS);
    await pool.query(
      `UPDATE users
       SET password_hash = ?,
           token_version = COALESCE(token_version, 1) + 1,
           failed_login_attempts = 0,
           locked_until = NULL,
           updated_at = NOW()
       WHERE phone = ?`,
      [newHash, normalizedPhone]
    );

    SecurityAuditService.logFromReq(req, {
      eventType: 'auth.password_reset',
      severity: 'info',
      actorUserId: users[0].id,
      details: { cleared_lockout: true }
    });

    return sendSuccess(res, {
      success: true,
      message: 'Password has been successfully updated. You may now sign in with your phone number.'
    });
  } catch (error) {
    console.error('[ForgotPasswordReset Error]:', error);
    return sendError(res, error.message || 'Failed resetting password', error.code || 'INTERNAL_ERROR', error.status || 500);
  }
}

/**
 * PUT /api/v1/auth/me
 * Update user profile details (name, email, phone, currency, business name, address).
 * Note: Verification credentials (face anchor, NIN, bank verification status) are protected and locked once completed.
 */
export async function updateUserProfile(req, res) {
  const userId = req.userId;
  const { full_name, email, phone, phone_change_otp, default_currency, business_name, address, avatar_url } = req.body;

  try {
    const [users] = await pool.query('SELECT * FROM users WHERE id = ?', [userId]);
    if (users.length === 0) {
      return sendError(res, 'User record not found', 'USER_NOT_FOUND', 404);
    }

    const current = users[0];
    const requestedName = full_name ? full_name.trim() : current.full_name;
    const isIdentityVerified = Boolean(current.id_status === 'verified' || current.is_id_verified);
    if (isIdentityVerified && full_name && requestedName.toLowerCase() !== String(current.full_name || '').trim().toLowerCase()) {
      return sendError(
        res,
        'Your legal name is locked after Government ID verification. Contact privacy@univaswatchdog.com for a verified name correction.',
        'VERIFIED_IDENTITY_LOCKED',
        403
      );
    }

    const updatedName = requestedName;
    let updatedEmail = sanitizeDisplayEmail(current.email);
    if (email !== undefined) {
      const cleanedEmail = sanitizeDisplayEmail(email);
      if (cleanedEmail) {
        const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
        if (!emailRegex.test(cleanedEmail)) {
          return sendError(res, 'Please enter a valid email address.', 'INVALID_EMAIL_FORMAT', 400);
        }
        const normalizedEmail = cleanedEmail.toLowerCase();
        const [emailConflict] = await pool.query(
          'SELECT id FROM users WHERE LOWER(email) = ? AND id != ? LIMIT 1',
          [normalizedEmail, userId]
        );
        if (emailConflict.length > 0) {
          return sendError(res, 'That email address is already linked to another account.', 'EMAIL_ALREADY_EXISTS', 409);
        }
        updatedEmail = normalizedEmail;
      } else {
        updatedEmail = null;
      }
    }
    const currentNormalizedPhone = current.phone ? SmsService.normalizePhoneNumber(current.phone) : null;
    const requestedNormalizedPhone = phone !== undefined
      ? (phone ? SmsService.normalizePhoneNumber(phone) : null)
      : currentNormalizedPhone;

    let updatedPhone = current.phone;
    if (requestedNormalizedPhone !== currentNormalizedPhone) {
      if (!requestedNormalizedPhone) {
        return sendError(res, 'Phone number cannot be removed from an active account.', 'PHONE_REQUIRED', 400);
      }
      // Enforce phone uniqueness across accounts
      const [phoneConflict] = await pool.query(
        'SELECT id FROM users WHERE phone = ? AND id != ? LIMIT 1',
        [requestedNormalizedPhone, userId]
      );
      if (phoneConflict.length > 0) {
        return sendError(res, 'That phone number is already linked to another account.', 'PHONE_ALREADY_EXISTS', 409);
      }
      // Security: Require SMS OTP verification before changing account phone number (prevents deal-invite hijacking)
      if (!phone_change_otp || String(phone_change_otp).trim().length !== 6) {
        return sendError(
          res,
          'Changing your phone number requires a 6-digit SMS verification code sent to the new number.',
          'PHONE_CHANGE_OTP_REQUIRED',
          400
        );
      }
      try {
        await SmsService.verifyOtp(requestedNormalizedPhone, phone_change_otp, 'phone_change');
      } catch (otpErr) {
        return sendError(res, otpErr.message || 'Invalid phone change OTP', otpErr.code || 'INVALID_OTP', otpErr.status || 400);
      }
      updatedPhone = requestedNormalizedPhone;
    }

    const updatedCurrency = default_currency ? default_currency.trim() : (current.default_currency || 'USD');
    const updatedAvatar = avatar_url !== undefined ? avatar_url : current.avatar_url;

    // Verification fields (is_biometric_verified, nin_hash, kyc_tier) are protected and never mutated here
    await pool.query(
      `UPDATE users 
       SET full_name = ?, email = ?, phone = ?, default_currency = ?, avatar_url = ?, updated_at = NOW() 
       WHERE id = ?`,
      [updatedName, updatedEmail, updatedPhone, updatedCurrency, updatedAvatar, userId]
    );

    // If active business profile exists, update its name and address
    if (req.businessId && (business_name || address !== undefined)) {
      const [businesses] = await pool.query('SELECT * FROM businesses WHERE id = ?', [req.businessId]);
      if (businesses.length > 0) {
        const b = businesses[0];
        const newBizName = business_name ? business_name.trim() : b.name;
        const newAddress = address !== undefined ? (address ? address.trim() : null) : b.address;
        await pool.query(
          `UPDATE businesses SET name = ?, address = ?, updated_at = NOW() WHERE id = ?`,
          [newBizName, newAddress, req.businessId]
        );
      }
    }

    const [updatedUser] = await pool.query(
      `SELECT id, email, full_name, avatar_url, account_type, phone, country_code, default_currency, 
              active_persona, is_id_verified, phone_verified_at, 
              is_biometric_verified, biometric_confidence, biometric_verified_at,
              nin_hash, kyc_tier, created_at 
       FROM users WHERE id = ?`,
      [userId]
    );

    let updatedBusiness = null;
    if (req.businessId) {
      const [b] = await pool.query('SELECT * FROM businesses WHERE id = ?', [req.businessId]);
      if (b.length > 0) updatedBusiness = b[0];
    }

    const cleanUpdatedUser = updatedUser[0]
      ? { ...updatedUser[0], email: sanitizeDisplayEmail(updatedUser[0].email) }
      : null;

    return sendSuccess(res, {
      user: cleanUpdatedUser,
      business: updatedBusiness
    }, 200);
  } catch (err) {
    console.error('[UpdateUserProfile Error]:', err);
    return sendError(res, 'Failed updating profile', 'INTERNAL_ERROR', 500);
  }
}

/**
 * POST /api/v1/auth/avatar
 * Uploads user profile photo directly to Cloudinary and saves URL in database
 */
export async function uploadUserAvatar(req, res) {
  const userId = req.userId;
  if (!req.file) {
    return sendError(res, 'No photo file uploaded for avatar', 'FILE_REQUIRED', 400);
  }

  try {
    // Validate real image magic bytes before uploading avatar to Cloudinary
    if (req.file.buffer) {
      assertValidFileSignature(req.file.buffer, req.file.mimetype, ['image/png', 'image/jpeg', 'image/webp']);
    }
    const uploadResult = await storageService.saveFile(req.file, 'avatars', true);
    const avatarUrl = uploadResult.secureUrl || uploadResult.filePath;

    await pool.query(
      'UPDATE users SET avatar_url = ?, updated_at = NOW() WHERE id = ?',
      [avatarUrl, userId]
    );

    const [users] = await pool.query(
      `SELECT id, email, full_name, avatar_url, account_type, phone, country_code, default_currency, 
              active_persona, is_id_verified, phone_verified_at, 
              is_biometric_verified, biometric_confidence, biometric_verified_at,
              nin_hash, kyc_tier, created_at 
       FROM users WHERE id = ?`,
      [userId]
    );

    return sendSuccess(res, {
      avatar_url: avatarUrl,
      user: users[0] ? { ...users[0], email: sanitizeDisplayEmail(users[0].email) } : null
    }, 200, { message: 'Profile photo saved!' });
  } catch (err) {
    console.error('[UploadUserAvatar Error]:', err);
    return sendError(res, err.message || 'Failed uploading avatar', err.code || 'CLOUDINARY_UPLOAD_ERROR', err.statusCode || err.status || 500);
  }
}

/**
 * DELETE /api/v1/auth/avatar
 * Removes user profile photo and clears avatar_url
 */
export async function removeUserAvatar(req, res) {
  const userId = req.userId;
  try {
    await pool.query(
      'UPDATE users SET avatar_url = NULL, updated_at = NOW() WHERE id = ?',
      [userId]
    );

    const [users] = await pool.query(
      `SELECT id, email, full_name, avatar_url, account_type, phone, country_code, default_currency, 
              active_persona, is_id_verified, phone_verified_at, 
              is_biometric_verified, biometric_confidence, biometric_verified_at,
              nin_hash, kyc_tier, created_at 
       FROM users WHERE id = ?`,
      [userId]
    );

    return sendSuccess(res, {
      avatar_url: null,
      user: users[0] ? { ...users[0], email: sanitizeDisplayEmail(users[0].email) } : null
    }, 200, { message: 'Profile photo removed successfully' });
  } catch (err) {
    console.error('[RemoveUserAvatar Error]:', err);
    return sendError(res, 'Failed removing profile photo', 'INTERNAL_ERROR', 500);
  }
}

/**
 * POST /api/v1/auth/change-password
 * Change password for authenticated user
 */
export async function changePassword(req, res) {
  const userId = req.userId;
  const { current_password, new_password } = req.body;

  if (!current_password || !new_password) {
    return sendError(res, 'Current password and new password are required', 'MISSING_FIELDS', 400);
  }

  if (new_password.length < 8) {
    return sendError(res, 'New password must be at least 8 characters long', 'PASSWORD_TOO_SHORT', 400);
  }

  try {
    const [users] = await pool.query('SELECT password_hash FROM users WHERE id = ?', [userId]);
    if (users.length === 0) {
      return sendError(res, 'User record not found', 'USER_NOT_FOUND', 404);
    }

    const isMatch = await bcrypt.compare(current_password, users[0].password_hash);
    if (!isMatch) {
      return sendError(res, 'Current password is incorrect', 'INVALID_CREDENTIALS', 400);
    }

    const newHash = await bcrypt.hash(new_password, 10);
    await pool.query(
      'UPDATE users SET password_hash = ?, token_version = COALESCE(token_version, 1) + 1, updated_at = NOW() WHERE id = ?',
      [newHash, userId]
    );

    // Re-issue a fresh session token for the current device so other sessions are invalidated cleanly
    const [verRow] = await pool.query('SELECT token_version FROM users WHERE id = ?', [userId]);
    const nextTv = Number(verRow[0]?.token_version || 2);
    const freshToken = signToken({
      userId,
      businessId: req.businessId,
      role: req.role,
      persona: req.persona || 'buyer',
      tv: nextTv
    });
    setAuthCookie(res, freshToken);

    SecurityAuditService.logFromReq(req, {
      eventType: 'auth.password_changed',
      severity: 'info',
      details: { token_version: nextTv }
    });

    return sendSuccess(res, {
      message: 'Password updated! Any other devices have been signed out for safety.',
      token: freshToken
    }, 200);
  } catch (err) {
    console.error('[ChangePassword Error]:', err);
    return sendError(res, 'Failed changing password', 'INTERNAL_ERROR', 500);
  }
}

/**
 * POST /api/v1/auth/delete-account
 * Deactivate user account with password confirmation
 */
export async function deleteAccount(req, res) {
  const userId = req.userId;
  const { password } = req.body;

  if (!password) {
    return sendError(res, 'Password confirmation is required to delete account', 'PASSWORD_REQUIRED', 400);
  }

  try {
    const [users] = await pool.query(
      'SELECT password_hash, phone, avatar_url, id_document_url, biometric_baseline_path FROM users WHERE id = ?',
      [userId]
    );
    if (users.length === 0) {
      return sendError(res, 'User record not found', 'USER_NOT_FOUND', 404);
    }

    const userRow = users[0];
    const isMatch = await bcrypt.compare(password, userRow.password_hash);
    if (!isMatch) {
      return sendError(res, 'Password is incorrect', 'INVALID_CREDENTIALS', 400);
    }

    // NDPA 2023 Section 34(1)(d) True Cloud Erasure: delete sensitive verification & biometric files from Cloudinary/local storage
    const [ownedBusinesses] = await pool.query(
      `SELECT b.id, b.id_document_url
       FROM businesses b
       INNER JOIN business_members bm ON bm.business_id = b.id
       WHERE bm.user_id = ? AND bm.role = 'owner'`,
      [userId]
    );

    const filesToDelete = [
      userRow.id_document_url,
      userRow.biometric_baseline_path,
      ...ownedBusinesses.map(b => b.id_document_url)
    ].filter(Boolean);

    let cloudFilesDeleted = 0;
    for (const fPath of new Set(filesToDelete)) {
      try {
        await storageService.deleteFile(fPath);
        cloudFilesDeleted++;
      } catch (delErr) {
        console.warn('[NDPA Account Erasure File Delete Warning]:', delErr.message);
      }
    }

    const timestamp = Date.now();
    // Scrub optional personal, biometric, and KYC artifacts while retaining pseudonymized bilateral contract records as required by law
    await pool.query(
      `UPDATE users 
       SET is_active = 0, 
           token_version = COALESCE(token_version, 1) + 1,
           full_name = 'Deleted User',
           email = CONCAT('deleted_', ?, '@erased.univaswatchdog.com'),
           phone = CONCAT('del_', ?),
           avatar_url = NULL,
           id_type = NULL,
           id_number = NULL,
           id_document_url = NULL,
           id_status = 'unverified',
           id_verified_at = NULL,
           id_review_notes = NULL,
           id_number_hash = NULL,
           verification_method = NULL,
           is_id_verified = 0,
           nin_hash = NULL,
           is_biometric_verified = 0,
           biometric_confidence = NULL,
           biometric_verified_at = NULL,
           biometric_reference = NULL,
           biometric_baseline_path = NULL,
           biometric_consent_at = NULL,
           last_latitude = NULL,
           last_longitude = NULL,
           last_location_accuracy = NULL,
           last_location_label = NULL,
           last_location_at = NULL,
           location_permission_status = 'denied',
           updated_at = NOW() 
       WHERE id = ?`,
      [timestamp, timestamp, userId]
    );

    // Scrub KYC / bank / biometric artifacts on businesses owned by this user
    if (ownedBusinesses.length > 0) {
      const ownedIds = ownedBusinesses.map(b => b.id);
      const ph = ownedIds.map(() => '?').join(',');
      await pool.query(
        `UPDATE businesses
         SET id_type = NULL,
             id_number = NULL,
             id_document_url = NULL,
             id_status = 'unverified',
             id_verified_at = NULL,
             is_biometric_verified = 0,
             biometric_verified_at = NULL,
             bank_name = NULL,
             bank_code = NULL,
             verified_account_number = NULL,
             verified_account_name = NULL,
             is_bank_verified = 0,
             bank_verified_at = NULL,
             verification_status = 'unverified',
             updated_at = NOW()
         WHERE id IN (${ph})`,
        ownedIds
      );
    }

    // Purge transient verification, personal login location, & OTP logs for this user
    await pool.query('DELETE FROM dojah_audit_logs WHERE user_id = ?', [userId]).catch(() => {});
    await pool.query('DELETE FROM bank_verification_logs WHERE user_id = ?', [userId]).catch(() => {});
    await pool.query("DELETE FROM user_location_logs WHERE actor_type = 'user' AND actor_id = ? AND deal_id IS NULL", [userId]).catch(() => {});
    if (userRow.phone) {
      await pool.query('DELETE FROM otp_verifications WHERE phone = ?', [userRow.phone]).catch(() => {});
    }

    await NdpaService.logDsar({
      userId,
      requestType: 'account_erasure',
      details: { cloud_files_deleted: cloudFilesDeleted, businesses_scrubbed: ownedBusinesses.length },
      ipAddress: req.ip || null
    });

    SecurityAuditService.logFromReq(req, {
      eventType: 'auth.account_erased',
      severity: 'warning',
      details: { cloud_files_deleted: cloudFilesDeleted, businesses_scrubbed: ownedBusinesses.length }
    });

    clearAuthCookie(res);
    return sendSuccess(res, {
      cloud_files_deleted: cloudFilesDeleted,
      message: 'Your account has been turned off and your saved ID details have been deleted. Finished deal records stay safely saved as legal proof for both sides.'
    }, 200);
  } catch (err) {
    console.error('[DeleteAccount Error]:', err);
    return sendError(res, 'Failed deleting account', 'INTERNAL_ERROR', 500);
  }
}

/**
 * GET /api/v1/auth/consents
 * Returns authenticated user's NDPA 2023 consent history
 */
export async function getUserConsents(req, res) {
  try {
    const consents = await NdpaService.listUserConsents(req.userId);
    return sendSuccess(res, {
      policy_version: CURRENT_POLICY_VERSION,
      consents
    });
  } catch (err) {
    console.error('[GetUserConsents Error]:', err);
    return sendError(res, 'Failed fetching consent records', 'INTERNAL_ERROR', 500);
  }
}

/**
 * POST /api/v1/auth/consents/withdraw
 * NDPA 2023 Section 26(4) — Self-service withdrawal of biometric or Government ID consent
 */
export async function withdrawUserConsent(req, res) {
  try {
    const { consent_type } = req.body;
    if (!consent_type) {
      return sendError(res, "Field 'consent_type' is required ('biometric_liveness', 'government_id', or 'device_location').", 'MISSING_CONSENT_TYPE', 400);
    }
    const result = await NdpaService.withdrawConsent({
      userId: req.userId,
      consentType: String(consent_type).trim(),
      ipAddress: req.ip || null,
      userAgent: req.headers['user-agent'] || null
    });
    SecurityAuditService.logFromReq(req, {
      eventType: 'auth.consent_withdrawn',
      severity: 'info',
      details: { consent_type: String(consent_type).trim(), deleted_files: result.deleted_files }
    });
    return sendSuccess(res, result, 200);
  } catch (err) {
    console.error('[WithdrawConsent Error]:', err);
    return sendError(res, err.message || 'Failed withdrawing consent', err.code || 'INTERNAL_ERROR', err.statusCode || err.status || 500);
  }
}

/**
 * POST /api/v1/auth/location
 * Optional user device location check (login or deal milestone).
 * Accepts 'granted' with coordinates OR 'denied' so users who decline continue freely.
 */
export async function saveUserLocation(req, res) {
  try {
    const {
      permission_status = 'granted',
      event_type = 'user_login',
      deal_id = null,
      location = null,
      latitude,
      longitude,
      accuracy_meters
    } = req.body || {};

    const cleanStatus = permission_status === 'denied' ? 'denied' : 'granted';
    const coords = location && typeof location === 'object'
      ? location
      : (latitude !== undefined || longitude !== undefined ? { latitude, longitude, accuracy_meters } : null);

    if (cleanStatus === 'granted') {
      const check = LocationService.validateCoordinates(coords);
      if (!check.valid) {
        return sendError(res, check.reason, 'INVALID_LOCATION', 400);
      }
    }

    const result = await LocationService.recordUserLocation({
      userId: req.userId,
      dealId: deal_id || null,
      eventType: event_type || 'user_login',
      permissionStatus: cleanStatus,
      location: coords,
      ipAddress: req.ip || null,
      userAgent: req.headers['user-agent'] || null
    });

    return sendSuccess(res, result, 200);
  } catch (err) {
    console.error('[SaveUserLocation Error]:', err);
    return sendError(res, 'Could not save location check right now.', 'LOCATION_SAVE_FAILED', 500);
  }
}

/**
 * GET /api/v1/auth/data-export
 * NDPA 2023 Sections 34 & 38 — Complete Right of Access & Data Portability Export
 */
export async function exportUserData(req, res) {
  const userId = req.userId;
  try {
    const [userRows] = await pool.query(
      `SELECT id, full_name, email, phone, account_type, country_code, default_currency,
              active_persona, kyc_tier, id_type, id_number, id_status, id_verified_at,
              is_biometric_verified, biometric_verified_at, biometric_consent_at,
              terms_accepted_at, privacy_accepted_at, terms_version, terms_accepted_ip, created_at
       FROM users WHERE id = ?`,
      [userId]
    );
    if (userRows.length === 0) {
      return sendError(res, 'User not found', 'USER_NOT_FOUND', 404);
    }

    const [businesses] = await pool.query(
      `SELECT b.id, b.name, b.entity_type, b.rc_number, b.country_code, b.address,
              b.verification_status, b.id_type, b.id_status, b.created_at, bm.role
       FROM businesses b
       INNER JOIN business_members bm ON bm.business_id = b.id
       WHERE bm.user_id = ?`,
      [userId]
    );

    const bizIds = businesses.map(b => b.id);
    let deals = [];
    let messages = [];
    let payments = [];
    let deliveries = [];
    let disputes = [];
    let evidenceMetadata = [];
    let reviews = [];

    if (bizIds.length > 0) {
      const placeholders = bizIds.map(() => '?').join(',');
      const [dealRows] = await pool.query(
        `SELECT id, reference_no, title, deal_type, amount, currency, status, creator_role, current_version, created_at, updated_at
         FROM deals
         WHERE creator_business_id IN (${placeholders}) OR counterparty_business_id IN (${placeholders})
         ORDER BY created_at DESC`,
        [...bizIds, ...bizIds]
      );
      deals = dealRows;

      const dealIds = deals.map(d => d.id);
      if (dealIds.length > 0) {
        const dph = dealIds.map(() => '?').join(',');
        const [msgRows] = await pool.query(
          `SELECT id, deal_id, sender_user_id, sender_business_id, message_text, created_at
           FROM deal_messages
           WHERE deal_id IN (${dph}) AND sender_user_id = ?
           ORDER BY created_at ASC`,
          [...dealIds, userId]
        ).catch(() => [[]]);
        messages = msgRows;

        const [pmtRows] = await pool.query(
          `SELECT id, deal_id, reported_amount, currency, payment_method, payment_type, installment_label, reference_no, status, created_at
           FROM payment_records
           WHERE deal_id IN (${dph})
           ORDER BY created_at DESC`,
          dealIds
        ).catch(() => [[]]);
        payments = pmtRows;

        const [delRows] = await pool.query(
          `SELECT id, deal_id, delivery_reference, status, dispatch_date, receipt_date, seller_confirmed_at, buyer_confirmed_at, created_at
           FROM delivery_records
           WHERE deal_id IN (${dph})
           ORDER BY created_at DESC`,
          dealIds
        ).catch(() => [[]]);
        deliveries = delRows;

        const [dispRows] = await pool.query(
          `SELECT id, deal_id, category, description, status, resolution_terms, resolved_at, created_at
           FROM disputes
           WHERE deal_id IN (${dph})
           ORDER BY created_at DESC`,
          dealIds
        ).catch(() => [[]]);
        disputes = dispRows;

        const [evRows] = await pool.query(
          `SELECT id, deal_id, file_name, file_size, mime_type, notes, created_at
           FROM evidence_records
           WHERE deal_id IN (${dph}) AND submitted_by_user_id = ?
           ORDER BY created_at DESC`,
          [...dealIds, userId]
        ).catch(() => [[]]);
        evidenceMetadata = evRows;

        const [revRows] = await pool.query(
          `SELECT id, deal_id, rating, comment, created_at
           FROM deal_reviews
           WHERE deal_id IN (${dph}) AND reviewer_business_id IN (${placeholders})
           ORDER BY created_at DESC`,
          [...dealIds, ...bizIds]
        ).catch(() => [[]]);
        reviews = revRows;
      }
    }

    const consents = await NdpaService.listUserConsents(userId).catch(() => []);

    await NdpaService.logDsar({
      userId,
      requestType: 'data_export',
      details: { deals_count: deals.length, messages_count: messages.length, consents_count: consents.length },
      ipAddress: req.ip || null
    });

    return sendSuccess(res, {
      export_format: 'NDPA_2023_DATA_PORTABILITY_EXPORT',
      policy_version: CURRENT_POLICY_VERSION,
      exported_at: new Date().toISOString(),
      controller: 'Watchdog by Univasos',
      privacy_contact: 'privacy@univaswatchdog.com',
      profile: { ...userRows[0], email: sanitizeDisplayEmail(userRows[0].email) },
      consents,
      businesses,
      deals_count: deals.length,
      deals,
      messages,
      payments,
      deliveries,
      disputes,
      evidence_metadata: evidenceMetadata,
      reviews
    });
  } catch (err) {
    console.error('[ExportUserData Error]:', err);
    return sendError(res, 'Failed exporting account data', 'INTERNAL_ERROR', 500);
  }
}

/**
 * GET /api/v1/auth/warnings
 * Returns active AI & Admin safety warnings for the signed-in user
 */
export async function getUserWarnings(req, res) {
  try {
    const warnings = await AiWarningService.getActiveWarningsForUser(req.userId);
    return sendSuccess(res, {
      count: warnings.length,
      warnings
    });
  } catch (err) {
    console.error('[GetUserWarnings Error]:', err);
    return sendError(res, 'Failed loading safety warnings', 'INTERNAL_ERROR', 500);
  }
}

/**
 * POST /api/v1/auth/warnings/:warningId/acknowledge
 * Marks an active warning as read / understood by the signed-in user
 */
export async function acknowledgeUserWarning(req, res) {
  try {
    const { warningId } = req.params;
    const ok = await AiWarningService.acknowledgeWarning(req.userId, warningId);
    if (!ok) {
      return sendError(res, 'Warning not found or already acknowledged.', 'WARNING_NOT_FOUND', 404);
    }
    return sendSuccess(res, {
      acknowledged: true,
      warning_id: warningId
    });
  } catch (err) {
    console.error('[AcknowledgeUserWarning Error]:', err);
    return sendError(res, 'Failed updating safety warning', 'INTERNAL_ERROR', 500);
  }
}
