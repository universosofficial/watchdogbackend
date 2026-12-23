import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import pool from '../../config/db.js';
import { AppError } from '../../utils/response.js';

const ROBASE_BASE_URL = (process.env.ROBASE_BASE_URL || 'https://api.robase.dev').replace(/\/+$/, '');
const ROBASE_API_KEY = process.env.ROBASE_API_KEY || process.env.ROBASE_SMS_API_KEY;
const ROBASE_SENDER_ID = process.env.ROBASE_SMS_SENDER_ID || 'WATCHDOG';

console.log('[Robase SMS] Configured:', {
  baseUrl: ROBASE_BASE_URL,
  senderId: ROBASE_SENDER_ID,
  hasKey: !!ROBASE_API_KEY
});

class SmsService {
  /**
   * Normalizes phone numbers to international E.164 format (+234..., +1..., +44..., +254..., etc.)
   */
  static normalizePhoneNumber(phone, defaultCountryCode = '234') {
    if (!phone) return '';
    let cleaned = phone.replace(/[\s\-\(\)\.]/g, '').trim();

    // Already E.164 with leading plus
    if (cleaned.startsWith('+')) {
      return cleaned;
    }

    // Nigerian local 11-digit zero prefix (e.g. 08012345678)
    if (cleaned.startsWith('0') && cleaned.length === 11) {
      return '+234' + cleaned.substring(1);
    }

    // Numbers without plus but starting with country code (e.g. 23480..., 1212..., 447...)
    if (
      cleaned.startsWith('234') ||
      cleaned.startsWith('233') ||
      cleaned.startsWith('254') ||
      cleaned.startsWith('27') ||
      cleaned.startsWith('1')
    ) {
      return '+' + cleaned;
    }

    // Default fallback
    if (!cleaned.startsWith('+')) {
      cleaned =
        '+' +
        (defaultCountryCode.replace('+', '') || '234') +
        (cleaned.startsWith('0') ? cleaned.substring(1) : cleaned);
    }
    return cleaned;
  }

  /**
   * Resolves live Robase configuration from runtime environment variables
   */
  static getRobaseConfig() {
    const apiKey = process.env.ROBASE_API_KEY || process.env.ROBASE_SMS_API_KEY || ROBASE_API_KEY;
    const baseUrl = (process.env.ROBASE_BASE_URL || ROBASE_BASE_URL || 'https://api.robase.dev').replace(/\/+$/, '');
    const senderId = process.env.ROBASE_SMS_SENDER_ID || ROBASE_SENDER_ID || 'WATCHDOG';
    const isMock =
      process.env.MOCK_SMS === 'true' ||
      !apiKey ||
      apiKey.startsWith('mock_') ||
      apiKey.includes('test_placeholder');

    return { apiKey, baseUrl, senderId, isMock };
  }

  /**
   * Internal helper to dispatch a transactional SMS via Robase REST API (POST /v1/sms/send)
   */
  static async dispatchRobaseSms(normalizedPhone, message, { label = 'SMS', throwInProd = false } = {}) {
    const { apiKey, baseUrl, senderId, isMock } = this.getRobaseConfig();

    if (isMock || !apiKey) {
      console.log(`📱 [ROBASE SMS DISPATCH (MOCK)] (${label}) To: ${normalizedPhone} | Sender: ${senderId} | Msg: "${message}"`);
      return { ok: true, mocked: true };
    }

    const payload = {
      phone_number: normalizedPhone,
      message
    };
    if (senderId) {
      payload.sender_id = senderId;
    }

    try {
      console.log(`[Robase SMS] Dispatching ${label} to ${normalizedPhone} via ${baseUrl}/v1/sms/send...`);
      const response = await fetch(`${baseUrl}/v1/sms/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${apiKey}`
        },
        body: JSON.stringify(payload)
      });

      const respText = await response.text();
      let respJson = null;
      try {
        respJson = JSON.parse(respText);
      } catch {
        // Non-JSON response
      }

      if (!response.ok) {
        const errMsg =
          respJson?.error?.message ||
          respJson?.message ||
          (typeof respJson?.error === 'string' ? respJson.error : null) ||
          response.statusText;
        console.error(`[Robase SMS Error]: HTTP ${response.status}`, respJson || respText);
        if (throwInProd && process.env.NODE_ENV === 'production') {
          throw new AppError(`SMS Gateway dispatch failed: ${errMsg}`, 502, 'SMS_DISPATCH_FAILED');
        }
        return { ok: false, status: response.status, error: errMsg, response: respJson || respText };
      }

      console.log(`[Robase SMS Delivered]: HTTP ${response.status} to ${normalizedPhone}`, respJson || respText);
      return { ok: true, status: response.status, response: respJson || respText };
    } catch (err) {
      console.error('[Robase SMS Dispatch Exception]:', err.message);
      if (err instanceof AppError) throw err;
      if (throwInProd && process.env.NODE_ENV === 'production') {
        throw new AppError(`SMS Gateway network error: ${err.message}`, 502, 'SMS_DISPATCH_FAILED');
      }
      return { ok: false, error: err.message };
    }
  }

  /**
   * Dispatches a 6-digit OTP code via Robase.dev native OTP API (POST /v1/otp/send)
   * Uses Robase's pre-approved OTP sender route so Nigerian/African OTPs deliver immediately.
   * Supports 'registration', 'password_reset', and 'login'.
   */
  static async sendOtp(phone, purpose) {
    const validPurposes = ['registration', 'login', 'password_reset', 'phone_change'];
    if (!validPurposes.includes(purpose)) {
      throw new AppError(`Invalid OTP purpose. Must be one of: ${validPurposes.join(', ')}`, 400, 'INVALID_OTP_PURPOSE');
    }

    const normalizedPhone = this.normalizePhoneNumber(phone);
    if (!normalizedPhone || normalizedPhone.length < 8) {
      throw new AppError(
        'Invalid international phone number format. Expected format: +2348012345678 or +12125551234',
        400,
        'INVALID_PHONE_FORMAT'
      );
    }

    const id = crypto.randomUUID();
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);
    const { apiKey, baseUrl, senderId, isMock } = this.getRobaseConfig();

    // Live Robase.dev OTP API flow (POST /v1/otp/send)
    if (!isMock && apiKey) {
      let respJson = null;
      let respText = '';
      let response;
      try {
        console.log(`[Robase OTP] Dispatching ${purpose} OTP to ${normalizedPhone} via ${baseUrl}/v1/otp/send...`);
        response = await fetch(`${baseUrl}/v1/otp/send`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`,
            'Idempotency-Key': id
          },
          body: JSON.stringify({
            phone_number: normalizedPhone,
            code_length: 6,
            ttl_seconds: 600
          })
        });

        respText = await response.text();
        try {
          respJson = JSON.parse(respText);
        } catch {
          // Non-JSON response
        }
      } catch (err) {
        console.error('[Robase OTP Network Exception]:', err.message);
        throw new AppError(`Unable to reach SMS verification gateway: ${err.message}`, 502, 'SMS_DISPATCH_FAILED');
      }

      if (!response.ok) {
        const errMsg =
          respJson?.error?.message ||
          respJson?.message ||
          (typeof respJson?.error === 'string' ? respJson.error : null) ||
          response.statusText;
        console.error(`[Robase OTP Error]: HTTP ${response.status}`, respJson || respText);
        throw new AppError(`Failed to send SMS verification code: ${errMsg}`, 502, 'SMS_DISPATCH_FAILED');
      }

      const otpId = respJson?.otp_id || respJson?.id || respJson?.data?.otp_id || respJson?.data?.id;
      if (!otpId) {
        console.error('[Robase OTP Unexpected Response]: Missing otp_id', respJson || respText);
        throw new AppError('SMS gateway returned an unexpected response while sending code.', 502, 'SMS_DISPATCH_FAILED');
      }

      await pool.query(
        `INSERT INTO otp_verifications (id, phone, otp_hash, purpose, attempts, expires_at, created_at)
         VALUES (?, ?, ?, ?, 0, ?, NOW())`,
        [id, normalizedPhone, `robase_otp:${otpId}`, purpose, expiresAt]
      );

      console.log(`[Robase OTP Delivered]: HTTP ${response.status} to ${normalizedPhone} (otp_id=${otpId})`);

      return {
        success: true,
        message: `Verification code sent via SMS to ${normalizedPhone}`,
        phone: normalizedPhone,
        expires_in_seconds: 600,
        provider: 'robase_otp'
      };
    }

    // Local / Mock fallback when MOCK_SMS=true or ROBASE_API_KEY is unset
    const rawOtp = String(crypto.randomInt(100000, 1000000));
    const otpHash = await bcrypt.hash(rawOtp, 10);

    await pool.query(
      `INSERT INTO otp_verifications (id, phone, otp_hash, purpose, attempts, expires_at, created_at)
       VALUES (?, ?, ?, ?, 0, ?, NOW())`,
      [id, normalizedPhone, otpHash, purpose, expiresAt]
    );

    console.log('================================================================');
    console.log(`📱 [ROBASE OTP DISPATCH (MOCK / LOCAL DEV)]`);
    console.log(`   Provider: Robase (Base URL: ${baseUrl})`);
    console.log(`   Sender:   ${senderId}`);
    console.log(`   To:       ${normalizedPhone}`);
    console.log(`   OTP Code: ${rawOtp}`);
    console.log(`   Purpose:  ${purpose}`);
    console.log(`   Expires:  10 minutes (${expiresAt.toISOString()})`);
    console.log('================================================================');

    return {
      success: true,
      message: `OTP sent successfully to ${normalizedPhone}`,
      phone: normalizedPhone,
      expires_in_seconds: 600,
      rawOtp
    };
  }

  /**
   * Verifies an OTP code against active unconsumed records
   * Supports both Robase native OTP verification (POST /v1/otp/verify) and local mock bcrypt OTPs.
   */
  static async verifyOtp(phone, code, purpose) {
    const normalizedPhone = this.normalizePhoneNumber(phone);

    if (!code || String(code).trim().length !== 6) {
      const err = new Error('Verification code must be exactly 6 digits');
      err.code = 'INVALID_OTP_FORMAT';
      err.status = 400;
      throw err;
    }

    const trimmedCode = String(code).trim();

    // Find latest active, unconsumed OTP
    const [rows] = await pool.query(
      `SELECT * FROM otp_verifications 
       WHERE phone = ? AND purpose = ? AND consumed_at IS NULL AND expires_at > NOW() 
       ORDER BY created_at DESC LIMIT 1`,
      [normalizedPhone, purpose]
    );

    if (rows.length === 0) {
      const err = new Error('No active verification code found for this phone number or code has expired. Please request a new OTP.');
      err.code = 'OTP_EXPIRED_OR_NOT_FOUND';
      err.status = 400;
      throw err;
    }

    const record = rows[0];

    // Enforce max 3 attempts
    if (record.attempts >= 3) {
      const err = new Error('Maximum verification attempts (3) exceeded for this code. Please request a new OTP.');
      err.code = 'OTP_MAX_ATTEMPTS_EXCEEDED';
      err.status = 400;
      throw err;
    }

    let isMatch = false;

    if (record.otp_hash && record.otp_hash.startsWith('robase_otp:')) {
      const otpId = record.otp_hash.slice('robase_otp:'.length);
      const { apiKey, baseUrl } = this.getRobaseConfig();

      let respJson = null;
      let respText = '';
      let response;
      try {
        response = await fetch(`${baseUrl}/v1/otp/verify`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiKey}`
          },
          body: JSON.stringify({
            otp_id: otpId,
            code: trimmedCode
          })
        });
        respText = await response.text();
        try {
          respJson = JSON.parse(respText);
        } catch {
          // Non-JSON
        }
      } catch (err) {
        console.error('[Robase OTP Verify Network Exception]:', err.message);
        throw new AppError(`Unable to verify code with SMS gateway: ${err.message}`, 502, 'OTP_VERIFY_FAILED');
      }

      if (response.ok) {
        // Robase returns HTTP 200 on success; guard against explicit verified:false payloads
        const explicitFalse =
          respJson?.verified === false ||
          respJson?.valid === false ||
          respJson?.data?.verified === false ||
          respJson?.data?.valid === false;
        isMatch = !explicitFalse;
      } else {
        console.warn(`[Robase OTP Verify Rejected]: HTTP ${response.status}`, respJson || respText);
        isMatch = false;
      }
    } else {
      isMatch = await bcrypt.compare(trimmedCode, record.otp_hash);
    }

    if (!isMatch) {
      const newAttempts = record.attempts + 1;
      await pool.query('UPDATE otp_verifications SET attempts = ? WHERE id = ?', [newAttempts, record.id]);
      const remaining = Math.max(0, 3 - newAttempts);
      const err = new Error(`Invalid verification code. Attempts remaining: ${remaining}`);
      err.code = 'INVALID_OTP';
      err.status = 400;
      throw err;
    }

    // Code matches: mark as consumed
    await pool.query('UPDATE otp_verifications SET consumed_at = NOW() WHERE id = ?', [record.id]);

    return {
      verified: true,
      phone: normalizedPhone,
      purpose: purpose,
      verified_at: new Date().toISOString()
    };
  }

  /**
   * Builds a canonical univaswatchdog.com link for SMS messages (Robase spam-screening compliant:
   * always stays on univaswatchdog.com and never uses link shorteners or localhost).
   */
  static buildPublicUrl(pathname = '/') {
    const cleanPath = pathname.startsWith('/') ? pathname : `/${pathname}`;
    const configured = process.env.SMS_PUBLIC_BASE_URL || process.env.APP_BASE_URL || '';
    try {
      if (configured) {
        const parsed = new URL(configured);
        const host = parsed.hostname.toLowerCase();
        if (host === 'univaswatchdog.com' || host === 'www.univaswatchdog.com') {
          return `https://${host}${cleanPath}`;
        }
      }
    } catch {
      // Fallback to canonical domain
    }
    return `https://univaswatchdog.com${cleanPath}`;
  }

  /**
   * Sanitizes text to plain GSM-7 ASCII so telecom gateways never downgrade to 70-char UCS-2 Unicode segments.
   */
  static sanitizeSmsAscii(text, maxLen = null) {
    let clean = String(text || '')
      .replace(/[\u2018\u2019]/g, "'")
      .replace(/[\u201C\u201D]/g, '"')
      .replace(/[\u2013\u2014]/g, '-')
      .replace(/[^\x20-\x7E]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (maxLen && clean.length > maxLen) {
      clean = clean.slice(0, maxLen).trim();
    }
    return clean;
  }

  /**
   * Formats the sender's display name for personalized, non-spam single-segment SMS.
   */
  static formatActorName(actor, fallback = 'Your partner') {
    const raw = typeof actor === 'string'
      ? actor
      : (actor?.full_name || actor?.name || '');
    const clean = this.sanitizeSmsAscii(raw, 22);
    return clean || fallback;
  }

  /**
   * Send arbitrary transactional SMS notification via Robase.dev
   */
  static async sendSms(phone, message) {
    const normalizedPhone = this.normalizePhoneNumber(phone);
    if (!normalizedPhone) return false;

    const result = await this.dispatchRobaseSms(normalizedPhone, message, {
      label: 'transactional SMS',
      throwInProd: false
    });
    return !!result.ok;
  }

  /**
   * Builds a single-segment (<=160 GSM-7 chars) Deal Invite SMS following Robase anti-spam rules:
   * names sender, explains why recipient is getting it, calm tone, univaswatchdog.com link only.
   */
  static buildDealInviteMessage({ creatorName, dealRef, link, dealId }) {
    const cleanName = this.formatActorName(creatorName, 'Your partner');
    const safeLink = dealId
      ? this.buildPublicUrl(`/d/${dealId}`)
      : (link && /^https:\/\/(www\.)?univaswatchdog\.com\//i.test(link) ? link : this.buildPublicUrl('/'));
    const cleanRef = this.sanitizeSmsAscii(dealRef, 15);
    const refPart = cleanRef ? ` (${cleanRef})` : '';
    return `${cleanName} created a deal with you on Digital Watchdog${refPart}. Review: ${safeLink}`;
  }

  /**
   * Dispatch Deal Invitation SMS to Counterparty via Robase.dev (single SMS segment <=160 chars)
   */
  static async sendDealInviteSms({ phone, dealTitle, dealRef, creatorName, link, dealId }) {
    const message = this.buildDealInviteMessage({ creatorName, dealRef, link, dealId });
    return this.sendSms(phone, message);
  }

  /**
   * Builds a single-segment (<=160 GSM-7 chars) Dispute Opened SMS for high-urgency offline alert.
   */
  static buildDisputeOpenedMessage({ actorName, dealRef, dealId }) {
    const cleanName = this.formatActorName(actorName, 'Your partner');
    const safeLink = this.buildPublicUrl(`/deals/${dealId}`);
    const cleanRef = this.sanitizeSmsAscii(dealRef, 15);
    const refPart = cleanRef ? ` (${cleanRef})` : '';
    return `${cleanName} reported an issue on Digital Watchdog${refPart}. Reply: ${safeLink}`;
  }

  /**
   * Dispatch high-priority Dispute Opened SMS to Counterparty via Robase.dev (single SMS segment <=160 chars)
   */
  static async sendDisputeOpenedSms({ phone, actorName, dealRef, dealId }) {
    const message = this.buildDisputeOpenedMessage({ actorName, dealRef, dealId });
    return this.sendSms(phone, message);
  }
}

export default SmsService;
