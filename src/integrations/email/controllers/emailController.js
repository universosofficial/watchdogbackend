/**
 * Email Integration Controller
 * Handles 1-click email action confirmations, authenticated inbound webhooks, and dev-only mock mailbox testing
 */
import crypto from 'crypto';
import EmailActionService from '../services/emailActionService.js';
import emailClient from '../services/emailClient.js';
import { DealService } from '../../../services/dealService.js';
import { PaymentService } from '../../../services/paymentService.js';
import SecurityAuditService from '../../../services/securityAuditService.js';
import { sendSuccess, sendError } from '../../../utils/response.js';

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function getWorkspaceBaseUrl() {
  return (process.env.FRONTEND_URL || 'https://www.univaswatchdog.com').replace(/\/+$/, '');
}

export class EmailController {
  /**
   * GET /api/v1/integrations/email/actions/accept
   * 1-Click Agreement Acceptance via Signed Action Token Link
   */
  static async handleAcceptDeal(req, res) {
    const { token } = req.query;

    try {
      const decoded = EmailActionService.verifyActionToken(token);
      if (decoded.action !== 'accept_deal') {
        return res.status(400).send(EmailController.renderResultPage('Invalid Action', 'This link is not an agreement acceptance token.', false));
      }

      const { dealId, businessId, userId } = decoded.payload;
      const acceptResult = await DealService.acceptDeal({
        dealId,
        businessId,
        userId,
        ipAddress: req.ip || 'Email 1-Click Action'
      });

      const message = acceptResult.deal_status === 'active'
        ? 'Agreement is now ACTIVE. Both parties have signed and your SHA-256 deal record is locked.'
        : 'Your acceptance has been recorded. Waiting for your counterparty to confirm.';

      return res.status(200).send(EmailController.renderResultPage(
        'Agreement Signed Successfully!',
        message,
        true,
        `${getWorkspaceBaseUrl()}/deals/${encodeURIComponent(dealId)}`
      ));
    } catch (err) {
      console.error('[Email Accept Deal Error]', err);
      return res.status(400).send(EmailController.renderResultPage('Action Failed', err.message || 'Unable to process link.', false));
    }
  }

  /**
   * GET /api/v1/integrations/email/actions/confirm-payment
   * 1-Click Payment Confirmation via Signed Action Token Link
   */
  static async handleConfirmPayment(req, res) {
    const { token } = req.query;

    try {
      const decoded = EmailActionService.verifyActionToken(token);
      if (decoded.action !== 'confirm_payment') {
        return res.status(400).send(EmailController.renderResultPage('Invalid Action', 'This link is not a payment confirmation token.', false));
      }

      const { dealId, paymentId, businessId, userId } = decoded.payload;
      await PaymentService.updatePaymentStatus({
        dealId,
        paymentId,
        businessId,
        userId,
        status: 'confirmed'
      });

      return res.status(200).send(EmailController.renderResultPage(
        'Payment Receipt Confirmed!',
        'Receipt confirmation has been recorded on your deal timeline.',
        true,
        `${getWorkspaceBaseUrl()}/deals/${encodeURIComponent(dealId)}`
      ));
    } catch (err) {
      console.error('[Email Confirm Payment Error]', err);
      return res.status(400).send(EmailController.renderResultPage('Confirmation Failed', err.message || 'Unable to confirm receipt.', false));
    }
  }

  /**
   * POST /api/v1/integrations/email/webhook
   * Inbound parse webhook (fail-closed secret check in production)
   */
  static async handleInboundWebhook(req, res) {
    const expectedSecret = (process.env.EMAIL_WEBHOOK_SECRET || '').trim();
    if (process.env.NODE_ENV === 'production' || expectedSecret) {
      if (!expectedSecret) {
        SecurityAuditService.logFromReq(req, {
          eventType: 'webhook.signature_rejected',
          severity: 'warning',
          details: { channel: 'email', reason: 'secret_not_configured' }
        });
        return sendError(res, 'Inbound email webhook is not configured.', 'WEBHOOK_NOT_CONFIGURED', 503);
      }
      const provided = String(req.headers['x-email-webhook-secret'] || '');
      const a = Buffer.from(provided, 'utf8');
      const b = Buffer.from(expectedSecret, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        SecurityAuditService.logFromReq(req, {
          eventType: 'webhook.signature_rejected',
          severity: 'warning',
          details: { channel: 'email', reason: 'invalid_secret' }
        });
        return sendError(res, 'Invalid email webhook authentication token.', 'UNAUTHORIZED', 401);
      }
    }
    return res.status(200).json({ status: 'ok' });
  }

  /**
   * GET /api/v1/integrations/email/mock-inbox (disabled in production)
   */
  static getMockInbox(req, res) {
    if (process.env.NODE_ENV === 'production') {
      return sendError(res, 'Mock email endpoints are disabled in production.', 'FORBIDDEN', 403);
    }
    const { to } = req.query;
    const emails = to ? emailClient.getMockEmailsFor(to) : emailClient.getAllMockEmails();
    return sendSuccess(res, { count: emails.length, emails });
  }

  /**
   * POST /api/v1/integrations/email/mock-clear (disabled in production)
   */
  static clearMockInbox(_req, res) {
    if (process.env.NODE_ENV === 'production') {
      return sendError(res, 'Mock email endpoints are disabled in production.', 'FORBIDDEN', 403);
    }
    emailClient.clearMockInbox();
    return sendSuccess(res, { cleared: true });
  }

  /**
   * POST /api/v1/integrations/email/mock-send (strictly disabled in production — mints dev action tokens)
   */
  static async simulateSend(req, res) {
    if (process.env.NODE_ENV === 'production') {
      return sendError(res, 'Mock email endpoints are disabled in production.', 'FORBIDDEN', 403);
    }
    const { to, subject, html, text, actionType, payload } = req.body;
    let actionUrl = null;

    if (actionType && payload) {
      const token = EmailActionService.generateActionToken(actionType, payload);
      const actionPath = actionType === 'accept_deal' ? 'accept' : 'confirm-payment';
      actionUrl = `http://localhost:5000/api/v1/integrations/email/actions/${actionPath}?token=${token}`;
    }

    const result = await emailClient.sendEmail({
      to: to || 'procurement@betabuilders.ng',
      subject: subject || 'Test Digital Watchdog Notification',
      html: html || `<p>Test email body. Action: <a href="${escapeHtml(actionUrl)}">${escapeHtml(actionUrl)}</a></p>`,
      text: text || 'Test email text',
      actionUrl
    });

    return sendSuccess(res, { sent: true, actionUrl, result });
  }

  /**
   * Clean HTML Result Page for Browser Clicks (strictly HTML-escaped to prevent Reflected XSS)
   */
  static renderResultPage(title, message, isSuccess, workspaceUrl = getWorkspaceBaseUrl()) {
    const badgeColor = isSuccess ? '#059669' : '#DC2626';
    const icon = isSuccess ? '&#10003;' : '&#9888;';
    const safeTitle = escapeHtml(title);
    const safeMessage = escapeHtml(message);
    const safeUrl = /^https?:\/\//i.test(String(workspaceUrl || '')) ? escapeHtml(workspaceUrl) : escapeHtml(getWorkspaceBaseUrl());

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>${safeTitle} - Digital Watchdog</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: #EFEFEF; color: #0F172A; display: flex; align-items: center; justify-content: center; min-height: 100vh; margin: 0; padding: 1rem; }
    .card { background: #FFFFFF; max-width: 480px; width: 100%; border-radius: 16px; border: 1px solid #E2E8F0; padding: 2.5rem 2rem; text-align: center; box-shadow: 0 10px 25px -5px rgba(15, 23, 42, 0.08); }
    .icon { width: 64px; height: 64px; border-radius: 50%; background: ${isSuccess ? '#ECFDF5' : '#FEF2F2'}; color: ${badgeColor}; font-size: 28px; font-weight: bold; display: flex; align-items: center; justify-content: center; margin: 0 auto 1.25rem; }
    h1 { font-size: 22px; font-weight: 800; margin: 0 0 0.5rem; color: #0F172A; }
    p { font-size: 15px; color: #475569; line-height: 1.5; margin: 0 0 1.75rem; }
    .btn { display: inline-block; background: #5B31A1; color: #FFFFFF; font-size: 14px; font-weight: 600; text-decoration: none; padding: 12px 28px; border-radius: 10px; }
  </style>
</head>
<body>
  <div class="card">
    <div class="icon">${icon}</div>
    <h1>${safeTitle}</h1>
    <p>${safeMessage}</p>
    <a href="${safeUrl}" class="btn">Open Deal Workspace &rarr;</a>
  </div>
</body>
</html>`;
  }
}

export default EmailController;
