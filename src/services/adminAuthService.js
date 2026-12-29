import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import pool from '../config/db.js';
import { signToken } from '../utils/jwt.js';
import { AppError } from '../utils/response.js';
import { isUserPlatformAdmin } from '../middleware/auth.js';
import SmsService from './integrations/smsService.js';
import SecurityAuditService from './securityAuditService.js';
import LocationService from './locationService.js';

const BCRYPT_ROUNDS = parseInt(process.env.BCRYPT_ROUNDS || '10', 10);
const MAX_ADMIN_FAILED_LOGINS = 5;
const ADMIN_LOCKOUT_MINUTES = 15;

export const ADMIN_COOKIE_NAME = 'dw_admin_session';

export function setAdminAuthCookie(res, token) {
  const isProd = process.env.NODE_ENV === 'production';
  res.cookie(ADMIN_COOKIE_NAME, token, {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    maxAge: 12 * 60 * 60 * 1000, // 12h admin session cookie
    path: '/'
  });
}

export function clearAdminAuthCookie(res) {
  const isProd = process.env.NODE_ENV === 'production';
  res.clearCookie(ADMIN_COOKIE_NAME, {
    httpOnly: true,
    secure: isProd,
    sameSite: isProd ? 'none' : 'lax',
    path: '/'
  });
}

function getLockRemainingSec(lockedUntil) {
  if (!lockedUntil) return 0;
  const ms = new Date(lockedUntil).getTime();
  if (Number.isNaN(ms)) return 0;
  const diff = Math.ceil((ms - Date.now()) / 1000);
  return diff > 0 ? diff : 0;
}

export class AdminAuthService {
  /**
   * Ensures the bootstrap admin account from ADMIN_PORTAL_EMAIL + ADMIN_PORTAL_PASSWORD
   * exists in admin_accounts (idempotent; runs safely when env vars are set).
   */
  static async ensureBootstrapAdmin() {
    const email = String(process.env.ADMIN_PORTAL_EMAIL || '').trim().toLowerCase();
    const password = String(process.env.ADMIN_PORTAL_PASSWORD || '').trim();
    const fullName = String(process.env.ADMIN_PORTAL_NAME || 'Watchdog Super Admin').trim();
    if (!email || !password || password.length < 8) return null;

    const [existing] = await pool.query('SELECT id FROM admin_accounts WHERE email = ?', [email]);
    if (existing.length > 0) return existing[0].id;

    const id = crypto.randomUUID();
    const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    await pool.query(
      `INSERT INTO admin_accounts (id, email, password_hash, full_name, role, is_active, token_version, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'super_admin', 1, 1, NOW(), NOW())`,
      [id, email, hash, fullName]
    );
    return id;
  }

  /**
   * Dedicated Admin Login (completely isolated from consumer app sessions).
   * Supports:
   *  1. Dedicated admin_accounts (email + password)
   *  2. Platform Admin users (phone or email + password) marked is_platform_admin=1 or in KYC_ADMIN_PHONES/EMAILS
   */
  static async login({ identifier, password, location = null, ipAddress = null, userAgent = null }) {
    const rawId = String(identifier || '').trim();
    if (!rawId || !password) {
      throw new AppError('Please enter your admin email or phone and password.', 400, 'MISSING_CREDENTIALS');
    }

    // Strict Admin Security Policy: Location permission is required before any admin sign-in
    const locCheck = LocationService.validateCoordinates(location);
    if (!locCheck.valid) {
      SecurityAuditService.log({
        eventType: 'admin.login_blocked_no_location',
        severity: 'warning',
        ipAddress,
        userAgent,
        details: { reason: locCheck.reason }
      });
      throw new AppError(
        'Location permission is required before signing in to the Watchdog Admin Console. Please allow location access and try again.',
        400,
        'ADMIN_LOCATION_REQUIRED'
      );
    }

    await this.ensureBootstrapAdmin().catch(() => {});

    // 1. Check dedicated admin_accounts table first (by email)
    if (rawId.includes('@')) {
      const normalizedEmail = rawId.toLowerCase();
      const [adminRows] = await pool.query(
        `SELECT id, email, password_hash, full_name, role, is_active, token_version,
                failed_login_attempts, locked_until, last_login_at
         FROM admin_accounts
         WHERE email = ?`,
        [normalizedEmail]
      );

      if (adminRows.length > 0) {
        const acct = adminRows[0];
        if (!acct.is_active) {
          throw new AppError('This admin account has been disabled.', 403, 'ADMIN_ACCOUNT_DISABLED');
        }

        const lockSec = getLockRemainingSec(acct.locked_until);
        if (lockSec > 0) {
          const mins = Math.max(1, Math.ceil(lockSec / 60));
          throw new AppError(
            `Too many failed admin sign-in attempts. Try again in ${mins} minute${mins === 1 ? '' : 's'}.`,
            423,
            'ADMIN_ACCOUNT_LOCKED'
          );
        }

        const ok = await bcrypt.compare(password, acct.password_hash);
        if (!ok) {
          const prevExpired = acct.locked_until && new Date(acct.locked_until).getTime() <= Date.now();
          const nextAttempts = prevExpired ? 1 : Number(acct.failed_login_attempts || 0) + 1;
          if (nextAttempts >= MAX_ADMIN_FAILED_LOGINS) {
            await pool.query(
              `UPDATE admin_accounts SET failed_login_attempts = ?, locked_until = DATE_ADD(NOW(), INTERVAL ? MINUTE) WHERE id = ?`,
              [nextAttempts, ADMIN_LOCKOUT_MINUTES, acct.id]
            );
            SecurityAuditService.log({
              eventType: 'admin.login_locked',
              severity: 'critical',
              actorUserId: acct.id,
              ipAddress,
              userAgent,
              details: { email: normalizedEmail, failed_attempts: nextAttempts }
            });
            throw new AppError(
              `Too many failed admin sign-in attempts. Locked for ${ADMIN_LOCKOUT_MINUTES} minutes.`,
              423,
              'ADMIN_ACCOUNT_LOCKED'
            );
          }
          await pool.query(
            `UPDATE admin_accounts SET failed_login_attempts = ?, locked_until = NULL WHERE id = ?`,
            [nextAttempts, acct.id]
          );
          SecurityAuditService.log({
            eventType: 'admin.login_failed',
            severity: 'warning',
            actorUserId: acct.id,
            ipAddress,
            userAgent,
            details: { email: normalizedEmail, failed_attempts: nextAttempts }
          });
          throw new AppError('Invalid admin email or password.', 401, 'INVALID_ADMIN_CREDENTIALS');
        }

        await pool.query(
          `UPDATE admin_accounts SET failed_login_attempts = 0, locked_until = NULL, last_login_at = NOW() WHERE id = ?`,
          [acct.id]
        );

        const locSaved = await LocationService.recordAdminLocation({
          adminId: acct.id,
          authSource: 'admin_account',
          eventType: 'admin_login',
          location: locCheck,
          ipAddress
        }).catch(() => ({
          latitude: locCheck.latitude,
          longitude: locCheck.longitude,
          accuracy_meters: locCheck.accuracy_meters,
          location_label: `${locCheck.latitude.toFixed(4)}, ${locCheck.longitude.toFixed(4)}`
        }));

        const token = signToken({
          userId: acct.id,
          adminId: acct.id,
          scope: 'admin',
          authSource: 'admin_account',
          adminRole: acct.role,
          tv: Number(acct.token_version || 1)
        });

        SecurityAuditService.log({
          eventType: 'admin.login_success',
          severity: 'info',
          actorUserId: acct.id,
          ipAddress,
          userAgent,
          details: {
            auth_source: 'admin_account',
            role: acct.role,
            location_label: locSaved.location_label,
            latitude: locSaved.latitude,
            longitude: locSaved.longitude
          }
        });

        return {
          admin: {
            id: acct.id,
            email: acct.email,
            phone: null,
            full_name: acct.full_name,
            role: acct.role,
            auth_source: 'admin_account',
            is_platform_admin: true,
            last_login_at: new Date().toISOString(),
            last_login_latitude: locSaved.latitude,
            last_login_longitude: locSaved.longitude,
            last_login_location_label: locSaved.location_label
          },
          token
        };
      }
    }

    // 2. Fallback: Check users table (only users with Platform Admin privileges may obtain an admin session!)
    let userRows = [];
    if (rawId.includes('@')) {
      const [rows] = await pool.query(
        `SELECT id, email, phone, password_hash, full_name, is_active, is_platform_admin,
                moderation_status, token_version, failed_login_attempts, locked_until
         FROM users WHERE email = ?`,
        [rawId.toLowerCase()]
      );
      userRows = rows;
    } else {
      const normPhone = SmsService.normalizePhoneNumber(rawId);
      const [rows] = await pool.query(
        `SELECT id, email, phone, password_hash, full_name, is_active, is_platform_admin,
                moderation_status, token_version, failed_login_attempts, locked_until
         FROM users WHERE phone = ?`,
        [normPhone]
      );
      userRows = rows;
    }

    if (userRows.length === 0) {
      SecurityAuditService.log({
        eventType: 'admin.login_failed',
        severity: 'warning',
        ipAddress,
        userAgent,
        details: { reason: 'unknown_identifier' }
      });
      throw new AppError('Invalid admin credentials.', 401, 'INVALID_ADMIN_CREDENTIALS');
    }

    const user = userRows[0];
    if (!user.is_active || user.moderation_status === 'blocked') {
      throw new AppError('This account is not active.', 403, 'ACCOUNT_INACTIVE');
    }

    const lockSec = getLockRemainingSec(user.locked_until);
    if (lockSec > 0) {
      const mins = Math.max(1, Math.ceil(lockSec / 60));
      throw new AppError(
        `Too many wrong password tries. Locked for ${mins} minute${mins === 1 ? '' : 's'}.`,
        423,
        'ADMIN_ACCOUNT_LOCKED'
      );
    }

    const isMatch = await bcrypt.compare(password, user.password_hash);
    if (!isMatch) {
      const prevExpired = user.locked_until && new Date(user.locked_until).getTime() <= Date.now();
      const nextAttempts = prevExpired ? 1 : Number(user.failed_login_attempts || 0) + 1;
      if (nextAttempts >= MAX_ADMIN_FAILED_LOGINS) {
        await pool.query(
          `UPDATE users SET failed_login_attempts = ?, locked_until = DATE_ADD(NOW(), INTERVAL ? MINUTE) WHERE id = ?`,
          [nextAttempts, ADMIN_LOCKOUT_MINUTES, user.id]
        );
        throw new AppError(`Too many wrong password tries. Locked for ${ADMIN_LOCKOUT_MINUTES} minutes.`, 423, 'ADMIN_ACCOUNT_LOCKED');
      }
      await pool.query(
        `UPDATE users SET failed_login_attempts = ?, locked_until = NULL WHERE id = ?`,
        [nextAttempts, user.id]
      );
      throw new AppError('Invalid admin credentials.', 401, 'INVALID_ADMIN_CREDENTIALS');
    }

    // Password matched — strictly verify Platform Admin privilege!
    if (!isUserPlatformAdmin(user)) {
      SecurityAuditService.log({
        eventType: 'admin.login_denied_non_admin',
        severity: 'warning',
        actorUserId: user.id,
        ipAddress,
        userAgent,
        details: { reason: 'not_platform_admin' }
      });
      throw new AppError(
        'This account does not have Admin Portal access. Please sign in with an approved Watchdog Admin account.',
        403,
        'ADMIN_ACCESS_REQUIRED'
      );
    }

    if (Number(user.failed_login_attempts || 0) > 0 || user.locked_until) {
      await pool.query('UPDATE users SET failed_login_attempts = 0, locked_until = NULL WHERE id = ?', [user.id]).catch(() => {});
    }

    const userLocSaved = await LocationService.recordAdminLocation({
      adminId: user.id,
      authSource: 'user_admin',
      eventType: 'admin_login',
      location: locCheck,
      ipAddress
    }).catch(() => ({
      latitude: locCheck.latitude,
      longitude: locCheck.longitude,
      accuracy_meters: locCheck.accuracy_meters,
      location_label: `${locCheck.latitude.toFixed(4)}, ${locCheck.longitude.toFixed(4)}`
    }));

    const token = signToken({
      userId: user.id,
      adminId: user.id,
      scope: 'admin',
      authSource: 'user_admin',
      adminRole: 'super_admin',
      tv: Number(user.token_version || 1)
    });

    SecurityAuditService.log({
      eventType: 'admin.login_success',
      severity: 'info',
      actorUserId: user.id,
      ipAddress,
      userAgent,
      details: {
        auth_source: 'user_admin',
        location_label: userLocSaved.location_label,
        latitude: userLocSaved.latitude,
        longitude: userLocSaved.longitude
      }
    });

    const cleanEmail = (typeof user.email === 'string' && !/@phone\.digitalwatchdog\.ng$/i.test(user.email))
      ? user.email
      : null;

    return {
      admin: {
        id: user.id,
        email: cleanEmail,
        phone: user.phone,
        full_name: user.full_name,
        role: 'super_admin',
        auth_source: 'user_admin',
        is_platform_admin: true,
        last_login_at: new Date().toISOString(),
        last_login_latitude: userLocSaved.latitude,
        last_login_longitude: userLocSaved.longitude,
        last_login_location_label: userLocSaved.location_label
      },
      token
    };
  }

  /**
   * Revoke current Admin JWT on sign-out
   */
  static async logout(admin) {
    if (!admin?.id) return;
    if (admin.auth_source === 'admin_account') {
      await pool.query(
        'UPDATE admin_accounts SET token_version = COALESCE(token_version, 1) + 1 WHERE id = ?',
        [admin.id]
      ).catch(() => {});
    } else {
      await pool.query(
        'UPDATE users SET token_version = COALESCE(token_version, 1) + 1 WHERE id = ?',
        [admin.id]
      ).catch(() => {});
    }
  }

  /**
   * Change password for the currently signed-in admin
   */
  static async changePassword({ admin, currentPassword, newPassword, ipAddress = null }) {
    if (!currentPassword || !newPassword) {
      throw new AppError('Current password and new password are required.', 400, 'MISSING_FIELDS');
    }
    if (String(newPassword).length < 8) {
      throw new AppError('New admin password must be at least 8 characters.', 400, 'PASSWORD_TOO_SHORT');
    }

    const table = admin.auth_source === 'admin_account' ? 'admin_accounts' : 'users';
    const [rows] = await pool.query(`SELECT id, password_hash, token_version FROM ${table} WHERE id = ?`, [admin.id]);
    if (rows.length === 0) {
      throw new AppError('Admin account not found.', 404, 'ADMIN_NOT_FOUND');
    }

    const ok = await bcrypt.compare(currentPassword, rows[0].password_hash);
    if (!ok) {
      throw new AppError('Current password is incorrect.', 401, 'INVALID_CURRENT_PASSWORD');
    }

    const nextHash = await bcrypt.hash(newPassword, BCRYPT_ROUNDS);
    const nextTv = Number(rows[0].token_version || 1) + 1;

    await pool.query(
      `UPDATE ${table} SET password_hash = ?, token_version = ?, updated_at = NOW() WHERE id = ?`,
      [nextHash, nextTv, admin.id]
    );

    const freshToken = signToken({
      userId: admin.id,
      adminId: admin.id,
      scope: 'admin',
      authSource: admin.auth_source,
      adminRole: admin.role || 'super_admin',
      tv: nextTv
    });

    SecurityAuditService.log({
      eventType: 'admin.password_changed',
      severity: 'info',
      actorUserId: admin.id,
      ipAddress,
      details: { auth_source: admin.auth_source }
    });

    return {
      message: 'Admin password updated successfully.',
      token: freshToken
    };
  }

  /**
   * List all dedicated Admin Portal accounts
   */
  static async listAdminAccounts() {
    await this.ensureBootstrapAdmin().catch(() => {});
    const [rows] = await pool.query(
      `SELECT id, email, full_name, role, is_active, last_login_at,
              last_login_latitude, last_login_longitude, last_login_location_accuracy, last_login_location_label,
              created_at
       FROM admin_accounts
       ORDER BY created_at DESC`
    );
    return rows.map(r => ({ ...r, is_active: Boolean(r.is_active) }));
  }

  /**
   * Create a new dedicated Admin Portal account (Super Admin only)
   */
  static async createAdminAccount({ creatorAdmin, email, password, fullName, role = 'reviewer', ipAddress = null }) {
    if (creatorAdmin?.role && creatorAdmin.role !== 'super_admin') {
      throw new AppError('Only a Super Admin can create new admin logins.', 403, 'SUPER_ADMIN_REQUIRED');
    }
    const cleanEmail = String(email || '').trim().toLowerCase();
    const cleanName = String(fullName || '').trim();
    const cleanRole = ['super_admin', 'reviewer', 'moderator'].includes(role) ? role : 'reviewer';

    if (!cleanEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      throw new AppError('Please enter a valid admin email address.', 400, 'INVALID_EMAIL');
    }
    if (!cleanName || cleanName.length < 2) {
      throw new AppError('Please enter the admin full name.', 400, 'MISSING_NAME');
    }
    if (!password || String(password).length < 8) {
      throw new AppError('Admin password must be at least 8 characters.', 400, 'PASSWORD_TOO_SHORT');
    }

    const [dup] = await pool.query('SELECT id FROM admin_accounts WHERE email = ?', [cleanEmail]);
    if (dup.length > 0) {
      throw new AppError('An admin account with this email already exists.', 409, 'ADMIN_EMAIL_EXISTS');
    }

    const id = crypto.randomUUID();
    const hash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    await pool.query(
      `INSERT INTO admin_accounts (id, email, password_hash, full_name, role, is_active, token_version, created_by, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, 1, 1, ?, NOW(), NOW())`,
      [id, cleanEmail, hash, cleanName, cleanRole, creatorAdmin?.id || null]
    );

    SecurityAuditService.log({
      eventType: 'admin.account_created',
      severity: 'warning',
      actorUserId: creatorAdmin?.id || null,
      ipAddress,
      details: { new_admin_id: id, email: cleanEmail, role: cleanRole }
    });

    return {
      id,
      email: cleanEmail,
      full_name: cleanName,
      role: cleanRole,
      is_active: true
    };
  }

  /**
   * Enable, disable, or change role of a dedicated Admin Portal account
   */
  static async updateAdminAccount({ actorAdmin, targetAdminId, isActive, role, ipAddress = null }) {
    if (actorAdmin?.role && actorAdmin.role !== 'super_admin') {
      throw new AppError('Only a Super Admin can modify admin accounts.', 403, 'SUPER_ADMIN_REQUIRED');
    }
    if (actorAdmin?.id === targetAdminId && isActive === false) {
      throw new AppError('You cannot disable your own admin account.', 400, 'SELF_DISABLE_FORBIDDEN');
    }

    const [rows] = await pool.query('SELECT id, email, full_name, role, is_active FROM admin_accounts WHERE id = ?', [targetAdminId]);
    if (rows.length === 0) {
      throw new AppError('Admin account not found.', 404, 'ADMIN_NOT_FOUND');
    }

    const nextActive = isActive !== undefined ? (isActive ? 1 : 0) : rows[0].is_active;
    const nextRole = ['super_admin', 'reviewer', 'moderator'].includes(role) ? role : rows[0].role;
    const revokeSql = isActive === false ? ', token_version = COALESCE(token_version, 1) + 1' : '';

    await pool.query(
      `UPDATE admin_accounts SET is_active = ?, role = ?${revokeSql}, updated_at = NOW() WHERE id = ?`,
      [nextActive, nextRole, targetAdminId]
    );

    SecurityAuditService.log({
      eventType: 'admin.account_updated',
      severity: 'warning',
      actorUserId: actorAdmin?.id || null,
      ipAddress,
      details: { target_admin_id: targetAdminId, is_active: Boolean(nextActive), role: nextRole }
    });

    return {
      id: targetAdminId,
      email: rows[0].email,
      full_name: rows[0].full_name,
      role: nextRole,
      is_active: Boolean(nextActive)
    };
  }
}

export default AdminAuthService;
