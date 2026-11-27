import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import pool from '../../config/db.js';
import { AppError } from '../../utils/response.js';

const TERMII_BASE_URL = process.env.TERMII_BASE_URL || "https://api.ng.termii.com";
const TERMII_API_KEY = process.env.TERMII_API_KEY || process.env.TERMII_KEY;
const TERMII_SENDER_ID = process.env.TERMII_SENDER_ID || "Watchdog";

console.log("[Termii SMS] Configured:", {
  baseUrl: TERMII_BASE_URL,
  senderId: TERMII_SENDER_ID,
  hasKey: !!TERMII_API_KEY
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
    if (cleaned.startsWith('234') || cleaned.startsWith('233') || cleaned.startsWith('254') || cleaned.startsWith('27') || cleaned.startsWith('1')) {
      return '+' + cleaned;
    }

    // Default fallback
    if (!cleaned.startsWith('+')) {
      cleaned = '+' + (defaultCountryCode.replace('+', '') || '234') + (cleaned.startsWith('0') ? cleaned.substring(1) : cleaned);
    }
    return cleaned;
  }

  /**
   * Format phone number for Termii payload (digits only, e.g. 2348012345678)
   */
  static formatForTermii(phone) {
    const normalized = this.normalizePhoneNumber(phone);
    return normalized.replace(/^\+/, '');
  }

  /**
   * Dispatches a 6-digit OTP code to the recipient's phone number via Termii
   * Supports 'registration', 'password_reset', and 'login'
   */
  static async sendOtp(phone, purpose) {
    const validPurposes = ['registration', 'login', 'password_reset'];
    if (!validPurposes.includes(purpose)) {
      throw new Error(`Invalid OTP purpose. Must be one of: ${validPurposes.join(', ')}`);
    }

    const normalizedPhone = this.normalizePhoneNumber(phone);
    if (!normalizedPhone || normalizedPhone.length < 8) {
      throw new Error('Invalid international phone number format. Expected format: +2348012345678 or +12125551234');
    }

    // 1. Generate cryptographically strong 6-digit numeric code
    const rawOtp = String(crypto.randomInt(100000, 1000000));
    const otpHash = await bcrypt.hash(rawOtp, 10);
    const id = crypto.randomUUID();

    // 2. Set expiry to 10 minutes from now
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    // 3. Save to otp_verifications table
    await pool.query(
      `INSERT INTO otp_verifications (id, phone, otp_hash, purpose, attempts, expires_at, created_at)
       VALUES (?, ?, ?, ?, 0, ?, NOW())`,
      [id, normalizedPhone, otpHash, purpose, expiresAt]
    );

    // 4. Formulate contextual message
    let message = '';
    if (purpose === 'registration') {
      message = `Your Digital Watchdog verification code is ${rawOtp}. Valid for 10 minutes. Do NOT share this code with anyone.`;
    } else if (purpose === 'password_reset') {
      message = `Your Digital Watchdog password reset code is ${rawOtp}. Valid for 10 minutes. Do NOT share this code with anyone.`;
    } else {
      message = `Your Digital Watchdog security code is ${rawOtp}. Valid for 10 minutes. Do NOT share this code with anyone.`;
    }

    const activeApiKey = process.env.TERMII_API_KEY || process.env.TERMII_KEY || TERMII_API_KEY;
    const activeBaseUrl = process.env.TERMII_BASE_URL || TERMII_BASE_URL || "https://api.ng.termii.com";
    const senderId = process.env.TERMII_SENDER_ID || TERMII_SENDER_ID || "Watchdog";
    const termiiPhone = this.formatForTermii(normalizedPhone);

    const isMock = process.env.MOCK_SMS === 'true' || 
                   !activeApiKey || 
                   activeApiKey.startsWith('mock_') || 
                   activeApiKey.includes('test_placeholder');

    if (!isMock && activeApiKey) {
      try {
        console.log(`[Termii SMS] Dispatching ${purpose} OTP to ${termiiPhone} via ${activeBaseUrl}...`);
        const response = await fetch(`${activeBaseUrl}/api/sms/send`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            to: termiiPhone,
            from: senderId,
            sms: message,
            type: 'plain',
            channel: 'generic',
            api_key: activeApiKey
          })
        });

        const respText = await response.text();
        let respJson = null;
        try {
          respJson = JSON.parse(respText);
        } catch {
          // Non-JSON response
        }

        if (!response.ok) {
          const errMsg = respJson?.message || respJson?.error || response.statusText;
          console.error(`[Termii SMS Error]: HTTP ${response.status}`, respJson || respText);
          if (process.env.NODE_ENV === 'production') {
            throw new AppError(`SMS Gateway dispatch failed: ${errMsg}`, 502, 'SMS_DISPATCH_FAILED');
          }
        } else {
          console.log(`[Termii SMS Delivered]: HTTP ${response.status} to ${termiiPhone}`, respJson || respText);
        }
      } catch (err) {
        console.error('[Termii SMS Dispatch Exception]:', err.message);
        if (err instanceof AppError) throw err;
      }
    } else {
      console.log('================================================================');
      console.log(`📱 [TERMII SMS DISPATCH (MOCK / LOCAL DEV)]`);
      console.log(`   Provider: Termii (Base URL: ${activeBaseUrl})`);
      console.log(`   Sender:   ${senderId}`);
      console.log(`   To:       ${normalizedPhone} (Termii: ${termiiPhone})`);
      console.log(`   OTP Code: ${rawOtp}`);
      console.log(`   Purpose:  ${purpose}`);
      console.log(`   Expires:  10 minutes (${expiresAt.toISOString()})`);
      console.log(`   Message:  "${message}"`);
      if (!activeApiKey || activeApiKey.startsWith('mock_')) {
        console.log(`   Notice:   Set live TERMII_API_KEY in backend/.env to send real network SMS via Termii`);
      }
      console.log('================================================================');
    }

    return {
      success: true,
      message: `OTP sent successfully to ${normalizedPhone}`,
      phone: normalizedPhone,
      expires_in_seconds: 600,
      rawOtp: rawOtp
    };
  }

  /**
   * Verifies an OTP code against active unconsumed records
   */
  static async verifyOtp(phone, code, purpose) {
    const normalizedPhone = this.normalizePhoneNumber(phone);

    if (!code || code.trim().length !== 6) {
      const err = new Error('Verification code must be exactly 6 digits');
      err.code = 'INVALID_OTP_FORMAT';
      err.status = 400;
      throw err;
    }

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

    // Verify bcrypt hash
    const isMatch = await bcrypt.compare(code.trim(), record.otp_hash);

    if (!isMatch) {
      const newAttempts = record.attempts + 1;
      await pool.query('UPDATE otp_verifications SET attempts = ? WHERE id = ?', [newAttempts, record.id]);
      const remaining = 3 - newAttempts;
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
   * Send arbitrary transactional SMS notification via Termii
   */
  static async sendSms(phone, message) {
    const normalizedPhone = this.normalizePhoneNumber(phone);
    if (!normalizedPhone) return false;

    const activeApiKey = process.env.TERMII_API_KEY || process.env.TERMII_KEY || TERMII_API_KEY;
    const activeBaseUrl = process.env.TERMII_BASE_URL || TERMII_BASE_URL || "https://api.ng.termii.com";
    const senderId = process.env.TERMII_SENDER_ID || TERMII_SENDER_ID || "Watchdog";
    const termiiPhone = this.formatForTermii(normalizedPhone);

    const isMock = process.env.MOCK_SMS === 'true' || 
                   !activeApiKey || 
                   activeApiKey.startsWith('mock_') || 
                   activeApiKey.includes('test_placeholder');

    if (!isMock && activeApiKey) {
      try {
        console.log(`[Termii SMS] Dispatching SMS to ${termiiPhone}...`);
        const response = await fetch(`${activeBaseUrl}/api/sms/send`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify({
            to: termiiPhone,
            from: senderId,
            sms: message,
            type: 'plain',
            channel: 'generic',
            api_key: activeApiKey
          })
        });
        return response.ok;
      } catch (err) {
        console.error('[Termii SendSms Exception]:', err.message);
        return false;
      }
    } else {
      console.log(`📱 [TERMII SMS DISPATCH (MOCK)] To: ${normalizedPhone} (${termiiPhone}) | Msg: "${message}"`);
      return true;
    }
  }

  /**
   * Dispatch Deal Invitation SMS to Counterparty via Termii
   */
  static async sendDealInviteSms({ phone, dealTitle, dealRef, creatorName, link }) {
    const cleanName = creatorName || 'A trading partner';
    const message = `Digital Watchdog: ${cleanName} invited you to review and seal terms for "${dealTitle}" (Ref: ${dealRef}). View agreement here: ${link}`;
    return this.sendSms(phone, message);
  }
}

export default SmsService;
