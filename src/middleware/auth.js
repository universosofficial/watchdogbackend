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
        'Authorization token is missing. Please sign in or provide an API Key.',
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
        return sendError(res, 'Authentication token has expired', 'TOKEN_EXPIRED', 401);
      }
      return sendError(res, 'Invalid authentication token', 'TOKEN_INVALID', 401);
    }

    // Verify user exists, is active, and token version matches (immediate revocation support)
    const [users] = await pool.query(
      'SELECT id, email, full_name, phone, active_persona, country_code, default_currency, is_id_verified, kyc_tier, is_active, token_version, is_platform_admin FROM users WHERE id = ?',
      [decoded.userId]
    );

    if (users.length === 0) {
      return sendError(res, 'User record associated with this token does not exist', 'USER_NOT_FOUND', 401);
    }

    if (users[0].is_active === 0 || users[0].is_active === false) {
      return sendError(res, 'This account has been deactivated.', 'ACCOUNT_DEACTIVATED', 403);
    }

    const currentTokenVersion = Number(users[0].token_version || 1);
    const tokenTv = decoded.tv !== undefined ? Number(decoded.tv) : null;
    if ((tokenTv !== null && tokenTv !== currentTokenVersion) || (tokenTv === null && currentTokenVersion > 1)) {
      return sendError(
        res,
        'Your session has been signed out or invalidated. Please sign in again.',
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
 * Platform KYC Compliance Admin middleware (used for /api/v1/verification/admin/*)
 */
export function requirePlatformAdmin(req, res, next) {
  if (!req.user || !isUserPlatformAdmin(req.user)) {
    return sendError(
      res,
      'Access denied. Platform compliance administrator privileges are required.',
      'ADMIN_ACCESS_REQUIRED',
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
