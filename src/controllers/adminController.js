import AdminService from '../services/adminService.js';
import AdminAuthService, { setAdminAuthCookie, clearAdminAuthCookie } from '../services/adminAuthService.js';
import AiWarningService from '../services/aiWarningService.js';
import { sendSuccess } from '../utils/response.js';

export async function adminLogin(req, res, next) {
  try {
    const identifier = req.body?.identifier || req.body?.email || req.body?.phone;
    const password = req.body?.password;
    const result = await AdminAuthService.login({
      identifier,
      password,
      ipAddress: req.ip || null,
      userAgent: req.headers['user-agent'] || null
    });
    setAdminAuthCookie(res, result.token);
    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

export async function getAdminMe(req, res) {
  return sendSuccess(res, { admin: req.admin });
}

export async function adminLogout(req, res, next) {
  try {
    await AdminAuthService.logout(req.admin);
    clearAdminAuthCookie(res);
    return sendSuccess(res, { message: 'Signed out of Admin Portal.' });
  } catch (error) {
    next(error);
  }
}

export async function changeAdminPassword(req, res, next) {
  try {
    const { current_password, new_password } = req.body;
    const result = await AdminAuthService.changePassword({
      admin: req.admin,
      currentPassword: current_password,
      newPassword: new_password,
      ipAddress: req.ip || null
    });
    setAdminAuthCookie(res, result.token);
    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

export async function listAdminTeam(req, res, next) {
  try {
    const accounts = await AdminAuthService.listAdminAccounts();
    return sendSuccess(res, { count: accounts.length, accounts });
  } catch (error) {
    next(error);
  }
}

export async function createAdminTeamMember(req, res, next) {
  try {
    const { email, password, full_name, role } = req.body;
    const created = await AdminAuthService.createAdminAccount({
      creatorAdmin: req.admin,
      email,
      password,
      fullName: full_name,
      role,
      ipAddress: req.ip || null
    });
    return sendSuccess(res, created, 201);
  } catch (error) {
    next(error);
  }
}

export async function updateAdminTeamMember(req, res, next) {
  try {
    const { adminId } = req.params;
    const { is_active, role } = req.body;
    const updated = await AdminAuthService.updateAdminAccount({
      actorAdmin: req.admin,
      targetAdminId: adminId,
      isActive: is_active,
      role,
      ipAddress: req.ip || null
    });
    return sendSuccess(res, updated);
  } catch (error) {
    next(error);
  }
}

export async function getAdminOverview(req, res, next) {
  try {
    const data = await AdminService.getOverview();
    return sendSuccess(res, data);
  } catch (error) {
    next(error);
  }
}

export async function listAdminUsers(req, res, next) {
  try {
    const { search, moderation_status, id_status, min_risk, page, limit } = req.query;
    const data = await AdminService.listUsers({
      search,
      moderationStatus: moderation_status || 'all',
      idStatus: id_status || 'all',
      minRisk: min_risk || 0,
      page,
      limit
    });
    return sendSuccess(res, data);
  } catch (error) {
    next(error);
  }
}

export async function getAdminUserDossier(req, res, next) {
  try {
    const { userId } = req.params;
    const data = await AdminService.getUserReviewDossier(userId);
    return sendSuccess(res, data);
  } catch (error) {
    next(error);
  }
}

export async function verifyAdminUserDecision(req, res, next) {
  try {
    const { userId } = req.params;
    const { decision, notes } = req.body;
    const data = await AdminService.reviewUserVerification({
      adminUserId: req.userId,
      targetUserId: userId,
      decision,
      notes,
      ipAddress: req.ip || null
    });
    return sendSuccess(res, data);
  } catch (error) {
    next(error);
  }
}

export async function moderateAdminUser(req, res, next) {
  try {
    const { userId } = req.params;
    const { action, reason, duration_days, severity } = req.body;
    const data = await AdminService.moderateUser({
      adminUserId: req.userId,
      targetUserId: userId,
      action,
      reason,
      durationDays: duration_days,
      severity,
      ipAddress: req.ip || null
    });
    return sendSuccess(res, data);
  } catch (error) {
    next(error);
  }
}

export async function setAdminUserRole(req, res, next) {
  try {
    const { userId } = req.params;
    const { is_platform_admin, reason } = req.body;
    const data = await AdminService.setAdminRole({
      adminUserId: req.userId,
      targetUserId: userId,
      isAdmin: is_platform_admin,
      reason,
      ipAddress: req.ip || null
    });
    return sendSuccess(res, data);
  } catch (error) {
    next(error);
  }
}

export async function runAdminAiScan(req, res, next) {
  try {
    const { userId } = req.params;
    const issueWarning = req.body?.issue_warning !== false;
    const result = await AiWarningService.evaluateUserRiskProfile(userId, {
      issueWarningIfSuspicious: issueWarning,
      adminUserId: req.userId
    });
    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

export async function listAdminWarnings(req, res, next) {
  try {
    const { status = 'active', severity = 'all', source = 'all', limit = 60 } = req.query;
    const data = await AdminService.listWarnings({ status, severity, source, limit });
    return sendSuccess(res, data);
  } catch (error) {
    next(error);
  }
}

export async function reviewAdminWarning(req, res, next) {
  try {
    const { warningId } = req.params;
    const { decision, notes } = req.body;
    const data = await AdminService.reviewWarning({
      adminUserId: req.userId,
      warningId,
      decision,
      notes,
      ipAddress: req.ip || null
    });
    return sendSuccess(res, data);
  } catch (error) {
    next(error);
  }
}

export async function listAdminDeals(req, res, next) {
  try {
    const { status = 'all', search = '', limit = 50 } = req.query;
    const data = await AdminService.listDealsOversight({ status, search, limit });
    return sendSuccess(res, data);
  } catch (error) {
    next(error);
  }
}

export async function listAdminAuditLogs(req, res, next) {
  try {
    const { limit = 50 } = req.query;
    const data = await AdminService.listAuditLogs({ limit });
    return sendSuccess(res, data);
  } catch (error) {
    next(error);
  }
}
