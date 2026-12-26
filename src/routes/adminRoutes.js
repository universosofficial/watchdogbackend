import { Router } from 'express';
import { authenticate, requirePlatformAdmin } from '../middleware/auth.js';
import {
  getAdminOverview,
  listAdminUsers,
  getAdminUserDossier,
  verifyAdminUserDecision,
  moderateAdminUser,
  setAdminUserRole,
  runAdminAiScan,
  listAdminWarnings,
  reviewAdminWarning,
  listAdminDeals,
  listAdminAuditLogs
} from '../controllers/adminController.js';
import { streamAdminKycDocument } from '../controllers/verificationController.js';

const router = Router();

// All Admin Portal routes strictly require authenticated Platform Admin privileges
router.use(authenticate, requirePlatformAdmin);

router.get('/overview', getAdminOverview);

// User Information Review & Account Moderation Controls
router.get('/users', listAdminUsers);
router.get('/users/:userId', getAdminUserDossier);
router.get('/users/:userId/id-document', streamAdminKycDocument);
router.post('/users/:userId/verify-decision', verifyAdminUserDecision);
router.post('/users/:userId/moderate', moderateAdminUser);
router.post('/users/:userId/admin-role', setAdminUserRole);
router.post('/users/:userId/ai-scan', runAdminAiScan);

// AI Warning System Center
router.get('/warnings', listAdminWarnings);
router.post('/warnings/:warningId/review', reviewAdminWarning);

// Platform Deals & Audit Logs Oversight
router.get('/deals', listAdminDeals);
router.get('/audit-logs', listAdminAuditLogs);

export default router;
