import { verifyToken } from '../utils/jwt.js';
import { sendError } from '../utils/response.js';
import { AUTH_COOKIE_NAME } from '../utils/cookieHelper.js';
import pool from '../config/db.js';
import ApiKeyService from '../services/apiKeyService.js';

/**
 * Authentication Middleware: Verifies HttpOnly Cookie, Bearer JWT token, or B2B API Key
 */
export async function authenticate(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    const xApiKey = req.headers['x-api-key'];
    let token = null;

    if (xApiKey) {
      token = xApiKey;
    } else if (req.cookies && req.cookies[AUTH_COOKIE_NAME]) {
      token = req.cookies[AUTH_COOKIE_NAME];
    } else if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    }
    // Security: Never accept full bearer JWTs in URL query strings (?token=) to prevent log/Referer leakage.

    if (!token) {
      return sendError(
        res,
        'Please sign in to continue.',
        'UNAUTHORIZED',
        401
      );
    }

    // Check if token is a B2B Developer API Key (e.g. dw_live_sec_... or dw_test_sec_...)
    if (token.startsWith('dw_live_sec_') || token.startsWith('dw_test_sec_')) {
      const apiKeyAuth = await ApiKeyService.authenticateApiKey(token);
      if (!apiKeyAuth) {
        return sendError(res, 'Invalid or revoked API Key.', 'INVALID_API_KEY', 401);
      }

      req.user = { id: apiKeyAuth.userId, full_name: apiKeyAuth.businessName, active_persona: 'seller' };
      req.userId = apiKeyAuth.userId;
      req.businessId = apiKeyAuth.businessId;
      req.role = apiKeyAuth.role;
      req.persona = 'seller';
      req.apiKey = apiKeyAuth;
      return next();
    }

    let decoded;
    try {
      decoded = verifyToken(token);
    } catch (err) {
      if (err.name === 'TokenExpiredError') {
        return sendError(res, 'Your session timed out. Please sign in again.', 'TOKEN_EXPIRED', 401);
      }
      return sendError(res, 'Please sign in again.', 'TOKEN_INVALID', 401);
    }

    // Verify user exists, is active, not blocked, and token version matches (immediate revocation support)
    const [users] = await pool.query(
      `SELECT id, email, full_name, phone, active_persona, country_code, default_currency,
              is_id_verified, kyc_tier, is_active, token_version, is_platform_admin,
              moderation_status, moderation_reason, restriction_expires_at, warning_count, risk_score
       FROM users WHERE id = ?`,
      [decoded.userId]
    );

    if (users.length === 0) {
      return sendError(res, 'Account not found. Please sign in again.', 'USER_NOT_FOUND', 401);
    }

    if (users[0].is_active === 0 || users[0].is_active === false) {
      return sendError(res, 'This account has been deactivated.', 'ACCOUNT_DEACTIVATED', 403);
    }

    if (users[0].moderation_status === 'blocked') {
      const reason = users[0].moderation_reason ? ` Reason: ${users[0].moderation_reason}` : '';
      return sendError(
        res,
        `Your account has been suspended by the Watchdog Safety Team.${reason}`,
        'ACCOUNT_BLOCKED',
        403
      );
    }

    // Automatically restore temporary restrictions once their expiry passes
    if (
      users[0].moderation_status === 'restricted' &&
      users[0].restriction_expires_at &&
      new Date(users[0].restriction_expires_at).getTime() <= Date.now()
    ) {
      users[0].moderation_status = 'active';
      users[0].restriction_expires_at = null;
      pool.query(
        `UPDATE users SET moderation_status = 'active', restriction_expires_at = NULL, updated_at = NOW() WHERE id = ?`,
        [users[0].id]
      ).catch(() => {});
    }

    const currentTokenVersion = Number(users[0].token_version || 1);
    const tokenTv = decoded.tv !== undefined ? Number(decoded.tv) : null;
    if ((tokenTv !== null && tokenTv !== currentTokenVersion) || (tokenTv === null && currentTokenVersion > 1)) {
      return sendError(
        res,
        'You were signed out. Please sign in again.',
        'TOKEN_REVOKED',
        401
      );
    }

    // Attach contextual information to the request
    req.user = users[0];
    req.userId = decoded.userId;
    req.businessId = decoded.businessId || null;
    req.role = decoded.role || null;
    req.persona = decoded.persona || users[0].active_persona || 'buyer';
    req.tokenVersion = currentTokenVersion;

    next();
  } catch (error) {
    console.error('[Auth Middleware Error]:', error);
    return sendError(res, 'Internal authentication error', 'INTERNAL_ERROR', 500);
  }
}

/**
 * Ensures user has an active business context
 */
export function requireBusiness(req, res, next) {
  if (!req.businessId) {
    return sendError(
      res,
      'Active business context required. Please onboard or select a business context.',
      'NO_BUSINESS_CONTEXT',
      400
    );
  }
  next();
}

/**
 * Evaluates whether a user record holds platform KYC / compliance admin privileges
 * via database flag (users.is_platform_admin) OR Railway env allowlists (KYC_ADMIN_PHONES / KYC_ADMIN_EMAILS).
 */
export function isUserPlatformAdmin(user) {
  if (!user) return false;
  if (user.is_platform_admin === 1 || user.is_platform_admin === true) return true;

  const normalizePhone = (p) => String(p || '').replace(/[\s\-\(\)]/g, '').trim();
  const adminPhones = (process.env.KYC_ADMIN_PHONES || '')
    .split(',')
    .map(normalizePhone)
    .filter(Boolean);
  if (user.phone && adminPhones.includes(normalizePhone(user.phone))) {
    return true;
  }

  const adminEmails = (process.env.KYC_ADMIN_EMAILS || '')
    .split(',')
    .map(e => e.trim().toLowerCase())
    .filter(Boolean);
  if (user.email && adminEmails.includes(String(user.email).trim().toLowerCase())) {
    return true;
  }

  return false;
}

/**
 * Strict Admin Portal Authentication Middleware
 * - Accepts ONLY Admin-scoped JWTs (scope === 'admin') issued by POST /api/v1/admin/auth/login.
 * - Rejects regular consumer app sessions so Admin Login is completely separate.
 * - Supports both dedicated admin_accounts and promoted platform-admin users.
 */
export async function authenticateAdmin(req, res, next) {
  try {
    const authHeader = req.headers.authorization;
    let token = null;

    if (authHeader && authHeader.startsWith('Bearer ')) {
      token = authHeader.split(' ')[1];
    } else if (req.cookies && req.cookies['dw_admin_session']) {
      token = req.cookies['dw_admin_session'];
    }

    if (!token) {
      return sendError(res, 'Please sign in to the Watchdog Admin Portal.', 'ADMIN_UNAUTHORIZED', 401);
    }

    let decoded;
    try {
      decoded = verifyToken(token);
    } catch (err) {
      if (err.name === 'TokenExpiredError') {
        return sendError(res, 'Your admin session timed out. Please sign in again.', 'ADMIN_TOKEN_EXPIRED', 401);
      }
      return sendError(res, 'Invalid admin session. Please sign in again.', 'ADMIN_TOKEN_INVALID', 401);
    }

    if (decoded.scope !== 'admin') {
      return sendError(
        res,
        'Separate Admin Portal sign-in is required. Regular user sessions cannot access Admin APIs.',
        'ADMIN_LOGIN_REQUIRED',
        403
      );
    }

    if (decoded.authSource === 'admin_account') {
      const [rows] = await pool.query(
        `SELECT id, email, full_name, role, is_active, token_version, last_login_at,
                last_login_latitude, last_login_longitude, last_login_location_label
         FROM admin_accounts WHERE id = ?`,
        [decoded.adminId || decoded.userId]
      );
      if (rows.length === 0 || !rows[0].is_active) {
        return sendError(res, 'Admin account is inactive or not found.', 'ADMIN_UNAUTHORIZED', 401);
      }
      const currentTv = Number(rows[0].token_version || 1);
      if (Number(decoded.tv || 0) !== currentTv) {
        return sendError(res, 'Your admin session was signed out. Please sign in again.', 'ADMIN_TOKEN_REVOKED', 401);
      }
      req.admin = {
        id: rows[0].id,
        email: rows[0].email,
        phone: null,
        full_name: rows[0].full_name,
        role: rows[0].role,
        auth_source: 'admin_account',
        is_platform_admin: true,
        last_login_at: rows[0].last_login_at,
        last_login_latitude: rows[0].last_login_latitude,
        last_login_longitude: rows[0].last_login_longitude,
        last_login_location_label: rows[0].last_login_location_label
      };
      req.user = req.admin;
      req.userId = rows[0].id;
      req.tokenVersion = currentTv;
      return next();
    }

    // Platform Admin from users table (logged in via /api/v1/admin/auth/login)
    const [users] = await pool.query(
      `SELECT id, email, full_name, phone, is_active, is_platform_admin, moderation_status, token_version,
              last_latitude, last_longitude, last_location_label
       FROM users WHERE id = ?`,
      [decoded.adminId || decoded.userId]
    );
    if (users.length === 0 || !users[0].is_active || users[0].moderation_status === 'blocked') {
      return sendError(res, 'Admin account is inactive.', 'ADMIN_UNAUTHORIZED', 401);
    }
    if (!isUserPlatformAdmin(users[0])) {
      return sendError(res, 'Admin access has been removed from this account.', 'ADMIN_ACCESS_REQUIRED', 403);
    }
    const currentTv = Number(users[0].token_version || 1);
    if (Number(decoded.tv || 0) !== currentTv) {
      return sendError(res, 'Your admin session was signed out. Please sign in again.', 'ADMIN_TOKEN_REVOKED', 401);
    }

    const cleanEmail = (typeof users[0].email === 'string' && !/@phone\.digitalwatchdog\.ng$/i.test(users[0].email))
      ? users[0].email
      : null;
    req.admin = {
      id: users[0].id,
      email: cleanEmail,
      phone: users[0].phone,
      full_name: users[0].full_name,
      role: 'super_admin',
      auth_source: 'user_admin',
      is_platform_admin: true,
      last_login_latitude: users[0].last_latitude,
      last_login_longitude: users[0].last_longitude,
      last_login_location_label: users[0].last_location_label
    };
    req.user = { ...users[0], is_platform_admin: true };
    req.userId = users[0].id;
    req.tokenVersion = currentTv;
    return next();
  } catch (error) {
    console.error('[Admin Auth Middleware Error]:', error);
    return sendError(res, 'Internal admin authentication error', 'INTERNAL_ERROR', 500);
  }
}

/**
 * Platform KYC Compliance Admin middleware (used for /api/v1/verification/admin/*)
 */
export function requirePlatformAdmin(req, res, next) {
  if (!req.user || !isUserPlatformAdmin(req.user)) {
    return sendError(
      res,
      'Only approved Watchdog admins can access this.',
      'ADMIN_ACCESS_REQUIRED',
      403
    );
  }
  return next();
}

/**
 * Blocks temporarily restricted accounts from starting, claiming, or accepting new deals
 * while still allowing them to view and finish existing deals.
 */
export function requireUnrestrictedAccount(req, res, next) {
  if (req.user?.moderation_status === 'restricted') {
    const reason = req.user.moderation_reason ? ` Reason: ${req.user.moderation_reason}` : '';
    const until = req.user.restriction_expires_at
      ? ` This restriction ends on ${new Date(req.user.restriction_expires_at).toLocaleDateString()}.`
      : '';
    return sendError(
      res,
      `Your account is currently restricted from starting or joining new deals.${reason}${until}`,
      'ACCOUNT_RESTRICTED',
      403
    );
  }
  return next();
}

/**
 * Role-Based Access Control (RBAC) middleware
 * @param  {...string} roles - e.g. 'owner', 'staff'
 */
export function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.role || !roles.includes(req.role)) {
      return sendError(
        res,
        `Access denied. Requires one of the following roles: [${roles.join(', ')}]`,
        'FORBIDDEN',
        403
      );
    }
    next();
  };
}
