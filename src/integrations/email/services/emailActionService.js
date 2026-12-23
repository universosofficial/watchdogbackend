/**
 * Email Action Token Service
 * Creates and verifies tamper-proof cryptographic action tokens for 1-click email buttons
 */
import crypto from 'crypto';
import { getDerivedSigningKey } from '../../../utils/jwt.js';

const ACTION_SECRET = getDerivedSigningKey('dw-email-action-v1', process.env.EMAIL_ACTION_SECRET);

export class EmailActionService {
  /**
   * Generate signed base64url token for an email action
   */
  static generateActionToken(action, payload, expiresInMs = 7 * 86400000) {
    const data = {
      action,
      payload,
      exp: Date.now() + expiresInMs
    };

    const dataJson = JSON.stringify(data);
    const dataB64 = Buffer.from(dataJson).toString('base64url');
    const signature = crypto
      .createHmac('sha256', ACTION_SECRET)
      .update(dataB64)
      .digest('base64url');

    return `${dataB64}.${signature}`;
  }

  /**
   * Verify token integrity and expiration using constant-time comparison
   */
  static verifyActionToken(token) {
    if (!token || typeof token !== 'string' || !token.includes('.')) {
      throw new Error('Invalid token format');
    }

    const parts = token.split('.');
    if (parts.length !== 2) {
      throw new Error('Invalid token format');
    }
    const [dataB64, signature] = parts;
    const expectedSig = crypto
      .createHmac('sha256', ACTION_SECRET)
      .update(dataB64)
      .digest('base64url');

    const sigBuf = Buffer.from(signature, 'utf8');
    const expBuf = Buffer.from(expectedSig, 'utf8');
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      throw new Error('Cryptographic signature mismatch or token tampered');
    }

    const dataJson = Buffer.from(dataB64, 'base64url').toString('utf8');
    const data = JSON.parse(dataJson);

    if (Date.now() > data.exp) {
      throw new Error('Action link has expired. Please sign in via the web workspace.');
    }

    return data;
  }
}

export default EmailActionService;
