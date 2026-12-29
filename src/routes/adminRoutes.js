import { Router } from 'express';
import { authenticateAdmin } from '../middleware/auth.js';
import { authRateLimiter } from '../middleware/rateLimiter.js';
import {
  adminLogin,
  getAdminMe,
  adminLogout,
  changeAdminPassword,
  listAdminTeam,
  createAdminTeamMember,
  updateAdminTeamMember,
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
  getAdminDealInvestigation,
  streamAdminDealEvidence,
  performAdminDealAction,
  listAdminAuditLogs
} from '../controllers/adminController.js';
import { streamAdminKycDocument } from '../controllers/verificationController.js';

const router = Router();

// Dedicated Admin Login (public, rate-limited, issues admin-scoped JWT only)
router.post('/auth/login', authRateLimiter, adminLogin);

// All remaining Admin Portal routes strictly require an Admin-scoped JWT from /admin/auth/login
router.use(authenticateAdmin);

router.get('/auth/me', getAdminMe);
router.post('/auth/logout', adminLogout);
router.post('/auth/change-password', authRateLimiter, changeAdminPassword);

// Dedicated Admin Portal Accounts Management
router.get('/team', listAdminTeam);
router.post('/team', createAdminTeamMember);
router.patch('/team/:adminId', updateAdminTeamMember);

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

// Platform Deals Investigation & Audit Logs Oversight
router.get('/deals', listAdminDeals);
router.get('/deals/:dealId', getAdminDealInvestigation);
router.get('/deals/:dealId/evidence/:evidenceId', streamAdminDealEvidence);
router.post('/deals/:dealId/action', performAdminDealAction);
router.get('/audit-logs', listAdminAuditLogs);

export default router;
