import rateLimit from 'express-rate-limit';

/**
 * Standardized 429 response helper
 */
function createRateLimitHandler(message, code) {
  return (req, res) => {
    res.setHeader('Retry-After', Math.ceil(req.rateLimit.resetTime ? (req.rateLimit.resetTime.getTime() - Date.now()) / 1000 : 60));
    return res.status(429).json({
      success: false,
      error: {
        message,
        code,
        retry_after_seconds: Math.ceil(req.rateLimit.resetTime ? (req.rateLimit.resetTime.getTime() - Date.now()) / 1000 : 60)
      }
    });
  };
}

/**
 * Global API Rate Limiter: General defense against scrapers & DDoS
 */
export const globalRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1200, // Supports multi-tab / office-WiFi live polling without false 429s
  standardHeaders: true,
  legacyHeaders: false,
  handler: createRateLimitHandler(
    'Too many requests right now. Please pause for a moment and try again.',
    'GLOBAL_RATE_LIMIT_EXCEEDED'
  )
});

/**
 * Authentication Rate Limiter: Restricts brute-force login attempts
 */
export const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 40,
  standardHeaders: true,
  legacyHeaders: false,
  handler: createRateLimitHandler(
    'Too many sign-in tries. Please wait 15 minutes and try again.',
    'AUTH_RATE_LIMIT_EXCEEDED'
  )
});

/**
 * OTP Delivery Rate Limiter: Protects SMS/WhatsApp delivery costs and prevents enumeration
 */
export const otpRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20, // Allows shared-WiFi/office onboarding while still capping SMS abuse
  standardHeaders: true,
  legacyHeaders: false,
  handler: createRateLimitHandler(
    'Too many SMS code requests. Please wait 15 minutes before asking for another code.',
    'OTP_RATE_LIMIT_EXCEEDED'
  )
});

/**
 * Biometric Rate Limiter: Stops automated dictionary face-swap or credential stuffing
 */
export const biometricRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20, // 20 biometric attempts per 15 minutes
  standardHeaders: true,
  legacyHeaders: false,
  handler: createRateLimitHandler(
    'Too many face-check tries. Please wait 15 minutes and try again.',
    'BIOMETRIC_RATE_LIMIT_EXCEEDED'
  )
});

/**
 * Financial & Deal Mutation Limiter: Prevents double-spend and rapid automated state cycling
 */
export const financialRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60, // 60 operations per 15 minutes
  standardHeaders: true,
  legacyHeaders: false,
  handler: createRateLimitHandler(
    'Too many deal updates too quickly. Please wait a moment and try again.',
    'TRANSACTION_RATE_LIMIT_EXCEEDED'
  )
});
