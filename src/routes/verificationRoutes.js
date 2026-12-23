import { Router } from 'express';
import {
  getVerificationStatus,
  getTrustRadar,
  getSupportedBanks,
  resolveBankAccount,
  anchorBankAccount,
  verifyBiometricLiveness,
  authorizeBiometricStepUp,
  uploadGovernmentId,
  listAdminKycQueue,
  streamAdminKycDocument,
  reviewAdminKycDecision
} from '../controllers/verificationController.js';
import { authenticate, requireBusiness, requirePlatformAdmin } from '../middleware/auth.js';
import { biometricRateLimiter } from '../middleware/rateLimiter.js';
import { idempotency } from '../middleware/idempotency.js';
import { evidenceUpload } from '../middleware/upload.js';

const router = Router();

// Public / Supported Banks List for NUBAN
router.get('/banks', getSupportedBanks);

// Authenticated Trust Radar lookup (strictly scoped to own business or active deal counterparty)
router.get('/trust-radar', authenticate, getTrustRadar);
router.get('/trust-radar/:businessId', authenticate, getTrustRadar);

// Authenticated verification endpoints
router.use(authenticate);

// Verification Status (Biometrics, Bank Anchor, Trust Radar)
router.get('/status', getVerificationStatus);

// Verification Form 1: Sovereign Government ID Upload (Supports Multipart FormData OR Base64 JSON)
router.post('/government-id', (req, res, next) => {
  if (req.is('multipart/form-data')) {
    return evidenceUpload.single('document')(req, res, next);
  }
  return next();
}, uploadGovernmentId);

// Verification Form 2: NUBAN Bank Account Resolution & Anchoring (Optional Settlement Details)
router.post('/bank/resolve', resolveBankAccount);
router.post('/bank', requireBusiness, anchorBankAccount);

// Verification Form 3: Biometric Facial Liveness
router.post('/biometric/liveness', biometricRateLimiter, idempotency(), verifyBiometricLiveness);
router.post('/dojah/liveness', biometricRateLimiter, idempotency(), verifyBiometricLiveness); // Backward-compatible alias

// Verification Form 3: High-Value Deal Biometric Step-Up Authorization (1:1 Face Match)
router.post('/biometric/step-up', biometricRateLimiter, idempotency(), authorizeBiometricStepUp);

// Platform Admin KYC Review Queue (0-Cost Manual Compliance Review)
router.get('/admin/kyc-queue', requirePlatformAdmin, listAdminKycQueue);
router.get('/admin/kyc/:userId/document', requirePlatformAdmin, streamAdminKycDocument);
router.post('/admin/kyc/:userId/decision', requirePlatformAdmin, reviewAdminKycDecision);

export default router;
