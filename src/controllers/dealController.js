import DealService from '../services/dealService.js';
import ActivityService from '../services/activityService.js';
import SmsService from '../services/integrations/smsService.js';
import AiWarningService from '../services/aiWarningService.js';
import LocationService from '../services/locationService.js';
import { sendSuccess, sendError } from '../utils/response.js';

/**
 * POST /api/v1/deals
 * Create draft deal and initial terms version
 */
export async function createDeal(req, res, next) {
  try {
    const {
      title,
      description,
      amount,
      currency,
      terms_text,
      counterparty_business_id,
      invited_email,
      counterparty_phone,
      invited_phone,
      expected_delivery_date,
      creator_role,
      deal_type
    } = req.body;

    const ipAddress = req.ip || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || null;
    const userAgent = String(req.headers['user-agent'] || '').slice(0, 250) || null;

    const result = await DealService.createDeal({
      creatorBusinessId: req.businessId,
      userId: req.userId,
      title,
      description,
      amount,
      currency,
      termsText: terms_text,
      counterpartyBusinessId: counterparty_business_id,
      invitedEmail: invited_email,
      counterpartyPhone: counterparty_phone,
      invitedPhone: invited_phone,
      expectedDeliveryDate: expected_delivery_date,
      creatorRole: creator_role,
      dealType: deal_type,
      ipAddress,
      userAgent
    });

    // Real-time AI Safety Check on newly created deal
    const aiCheck = await AiWarningService.analyzeDealActivity({
      userId: req.userId,
      businessId: req.businessId,
      dealId: result.id,
      title,
      description,
      termsText: terms_text,
      amount,
      currency
    });

    return sendSuccess(res, {
      ...result,
      ai_warning: aiCheck.flagged ? aiCheck.warning : null
    }, 201);
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/deals
 * List all deals where user's business is creator or counterparty
 */
export async function listDeals(req, res, next) {
  try {
    const { page, limit, status } = req.query;

    const result = await DealService.listDeals({
      businessId: req.businessId,
      page,
      limit,
      status
    });

    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/deals/public/:dealId
 * Unauthenticated public deal preview for shared WhatsApp / SMS links
 */
export async function getPublicDealPreview(req, res, next) {
  try {
    const { dealId } = req.params;
    const result = await DealService.getPublicDealPreview(dealId);
    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/deals/:dealId
 * Complete deal details, current version, acceptances status, and participants
 */
export async function getDealById(req, res, next) {
  try {
    const { dealId } = req.params;
    const result = await DealService.getDealDetails(dealId, req.businessId);
    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

/**
 * PUT /api/v1/deals/:dealId/terms
 * Update terms (creates a new version; resets acceptances; transitions to awaiting_acceptance)
 */
export async function updateTerms(req, res, next) {
  try {
    const { dealId } = req.params;
    const { terms_text, terms } = req.body;

    const ipAddress = req.ip || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || null;
    const userAgent = String(req.headers['user-agent'] || '').slice(0, 250) || null;

    const result = await DealService.updateTerms({
      dealId,
      businessId: req.businessId,
      userId: req.userId,
      termsText: terms_text !== undefined ? terms_text : terms,
      ipAddress,
      userAgent
    });

    // Real-time AI Safety Check on updated deal terms
    const aiCheck = await AiWarningService.analyzeDealActivity({
      userId: req.userId,
      businessId: req.businessId,
      dealId,
      termsText: terms_text !== undefined ? terms_text : terms
    });

    return sendSuccess(res, {
      ...result,
      ai_warning: aiCheck.flagged ? aiCheck.warning : null
    });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/deals/:dealId/accept
 * Record acceptance of current version by authenticated business
 */
export async function acceptDeal(req, res, next) {
  try {
    const { dealId } = req.params;
    const ipAddress = req.ip || req.headers['x-forwarded-for'] || req.socket.remoteAddress;
    const userAgent = String(req.headers['user-agent'] || '').slice(0, 250) || null;

    if (req.body?.simulate_partner) {
      if (process.env.NODE_ENV === 'production') {
        return sendError(res, 'Partner simulation is disabled in production environments', 'FORBIDDEN_SIMULATION', 403);
      }
      const result = await DealService.simulatePartnerAccept({
        dealId,
        businessId: req.businessId,
        userId: req.userId
      });
      return sendSuccess(res, result);
    }

    const result = await DealService.acceptDeal({
      dealId,
      businessId: req.businessId,
      userId: req.userId,
      ipAddress,
      userAgent
    });

    // Optional non-blocking device location record on deal acceptance
    await LocationService.captureOptionalMilestoneFromBody(req, { dealId, eventType: 'deal_accept' });

    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/deals/:dealId/simulate-accept
 * Instant simulate counterparty accepting invite and activating escrow
 */
export async function simulatePartnerAccept(req, res, next) {
  try {
    if (process.env.NODE_ENV === 'production') {
      return sendError(res, 'Partner simulation is disabled in production environments', 'FORBIDDEN_SIMULATION', 403);
    }
    const { dealId } = req.params;
    const result = await DealService.simulatePartnerAccept({
      dealId,
      businessId: req.businessId,
      userId: req.userId
    });
    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/deals/:dealId/audit-chain/verify
 * Cryptographically verifies that no historical audit log for this deal has been tampered with
 */
export async function verifyAuditChain(req, res, next) {
  try {
    const { dealId } = req.params;
    const { ActivityService } = await import('../services/activityService.js');
    const result = await ActivityService.verifyAuditChain(dealId);
    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/deals/:dealId/invite
 * Send or regenerate invitation token for counterparty
 */
export async function sendInvitation(req, res, next) {
  try {
    const { dealId } = req.params;
    const { invited_email } = req.body;

    const result = await DealService.sendOrRegenerateInvitation({
      dealId,
      businessId: req.businessId,
      userId: req.userId,
      invitedEmail: invited_email
    });

    return sendSuccess(res, result, 201);
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/deals/invitations/:token/accept
 * Counterparty accepts invitation to join the deal
 */
export async function acceptInvitation(req, res, next) {
  try {
    const { token } = req.params;

    const result = await DealService.acceptInvitation({
      token,
      businessId: req.businessId,
      userId: req.userId
    });

    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/deals/:dealId/activity
 * Chronological audit timeline (read-only)
 */
export async function getDealActivity(req, res, next) {
  try {
    const { dealId } = req.params;
    const timeline = await ActivityService.getDealTimeline(dealId);
    return sendSuccess(res, {
      count: timeline.length,
      timeline
    });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/deals/:dealId/complete
 * Complete deal (Enforces open disputes guard)
 */
export async function completeDeal(req, res, next) {
  try {
    const { dealId } = req.params;
    const { reason } = req.body;

    const result = await DealService.transitionStatus({
      dealId,
      businessId: req.businessId,
      userId: req.userId,
      targetStatus: 'completed',
      reason: reason || 'Milestone deliverables and settlements verified complete'
    });

    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/deals/:dealId/transition
 * General state transition with explicit guards
 */
export async function transitionDealStatus(req, res, next) {
  try {
    const { dealId } = req.params;
    const { target_status, reason } = req.body;

    const result = await DealService.transitionStatus({
      dealId,
      businessId: req.businessId,
      userId: req.userId,
      targetStatus: target_status,
      reason
    });

    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/deals/dashboard/summary
 * Fetch metric cards and recent activities for authenticated business
 */
export async function getDashboardSummary(req, res, next) {
  try {
    const summary = await DealService.getDashboardSummary(req.businessId);
    return sendSuccess(res, summary);
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/deals/:dealId/reviews
 * Submit a 1-5 star review for a completed deal
 */
export async function createDealReview(req, res, next) {
  try {
    const { dealId } = req.params;
    const { rating, comment } = req.body;
    const result = await DealService.createReview({
      dealId,
      reviewerBusinessId: req.businessId,
      reviewerUserId: req.userId,
      rating: Number(rating),
      comment
    });
    return sendSuccess(res, result, 201);
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/deals/:dealId/reviews
 * Get reviews for a deal
 */
export async function getDealReviews(req, res, next) {
  try {
    const { dealId } = req.params;
    const result = await DealService.getDealReviews(dealId, req.businessId);
    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/deals/:dealId/claim
 * Claims an open/unclaimed deal link for the authenticated counterparty business
 */
export async function claimDeal(req, res, next) {
  try {
    const { dealId } = req.params;
    const result = await DealService.claimDealForCounterparty({
      dealId,
      businessId: req.businessId,
      userId: req.userId
    });
    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/deals/:dealId/share/sms
 * Dispatches deal invitation SMS via Robase
 */
export async function shareDealViaSms(req, res, next) {
  try {
    const { dealId } = req.params;
    const { phone } = req.body;

    if (!phone) {
      return sendError(res, 'Counterparty phone number is required', 'MISSING_PHONE', 400);
    }

    const dealDetails = await DealService.getDealDetails(dealId, req.businessId);
    const deal = dealDetails.deal;
    const creator = dealDetails.participants.creator;

    const link = SmsService.buildPublicUrl(`/d/${deal.id}`);
    const senderName = (req.user?.full_name || creator?.name || 'Your trading partner').trim();

    const sent = await SmsService.sendDealInviteSms({
      phone,
      dealId: deal.id,
      dealTitle: deal.title,
      dealRef: deal.reference_no,
      creatorName: senderName,
      link
    });

    return sendSuccess(res, {
      success: true,
      sent,
      phone: SmsService.normalizePhoneNumber(phone),
      link,
      reference_no: deal.reference_no,
      message: sent ? 'Invitation SMS dispatched via Robase.' : 'SMS queued; gateway returned an error — check Robase dashboard.'
    });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/deals/:dealId/share/email
 * Dispatches deal invitation Email
 */
export async function shareDealViaEmail(req, res, next) {
  try {
    const { dealId } = req.params;
    const { email } = req.body;

    if (!email) {
      return sendError(res, 'Counterparty email address is required', 'MISSING_EMAIL', 400);
    }

    const result = await DealService.sendOrRegenerateInvitation({
      dealId,
      businessId: req.businessId,
      userId: req.userId,
      invitedEmail: email
    });

    return sendSuccess(res, {
      ...result,
      message: `Invitation email sent to ${email}`
    });
  } catch (error) {
    next(error);
  }
}

/**
 * GET /api/v1/deals/:dealId/messages
 * Chronological bilateral deal chat messages
 */
export async function listDealMessages(req, res, next) {
  try {
    const { dealId } = req.params;
    const messages = await DealService.listDealMessages(dealId);
    return sendSuccess(res, { count: messages.length, messages });
  } catch (error) {
    next(error);
  }
}

/**
 * POST /api/v1/deals/:dealId/messages
 * Persist a chat message sent by either party on the deal
 */
export async function sendDealMessage(req, res, next) {
  try {
    const { dealId } = req.params;
    const messageText = req.body?.message_text ?? req.body?.message ?? req.body?.text;

    const saved = await DealService.sendDealMessage({
      dealId,
      businessId: req.businessId,
      userId: req.userId,
      messageText
    });

    // Real-time AI Safety Check on live deal chat message
    const aiCheck = await AiWarningService.analyzeChatMessage({
      userId: req.userId,
      dealId,
      messageText
    });

    return sendSuccess(res, {
      ...saved,
      ai_warning: aiCheck.flagged ? aiCheck.warning : null
    }, 201);
  } catch (error) {
    next(error);
  }
}
