/**
 * WhatsApp Meta Webhook Controller
 * Handles Meta Cloud API handshake, HMAC-SHA256 webhook verification, message ingestion,
 * status diagnostics, and local-only mock testing.
 */
import crypto from 'crypto';
import { parseIncomingWebhook } from '../services/messageParser.js';
import { ConversationEngine } from '../services/conversationEngine.js';
import whatsappClient from '../services/whatsappClient.js';
import SecurityAuditService from '../../../services/securityAuditService.js';
import { sendSuccess, sendError } from '../../../utils/response.js';

export class WhatsappWebhookController {
  /**
   * GET /api/v1/integrations/whatsapp/status
   * Public non-secret readiness check for WhatsApp Cloud API connection
   */
  static getStatus(_req, res) {
    return sendSuccess(res, whatsappClient.getStatus());
  }

  /**
   * GET /api/v1/integrations/whatsapp/webhook
   * Meta Cloud API Webhook Verification Handshake
   */
  static verifyWebhook(req, res) {
    const mode = req.query['hub.mode'];
    const token = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    const expectedToken = (process.env.WHATSAPP_VERIFY_TOKEN || (process.env.NODE_ENV === 'production' ? '' : 'digital_watchdog_meta_verify_token_2026')).trim();

    if (!expectedToken) {
      console.warn('❌ [WhatsApp Webhook] WHATSAPP_VERIFY_TOKEN is not configured in production');
      return res.sendStatus(503);
    }

    if (mode === 'subscribe' && typeof token === 'string') {
      const a = Buffer.from(token, 'utf8');
      const b = Buffer.from(expectedToken, 'utf8');
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        console.log('✅ [WhatsApp Webhook] Verification handshake successful');
        return res.status(200).send(challenge);
      }
    }

    console.warn('❌ [WhatsApp Webhook] Handshake verification failed: Token mismatch or invalid mode');
    return res.sendStatus(403);
  }

  /**
   * Verifies Meta X-Hub-Signature-256 header.
   * Fails closed in production if WHATSAPP_APP_SECRET is unset or signature does not match.
   */
  static isSignatureValid(req) {
    const appSecret = (process.env.WHATSAPP_APP_SECRET || '').trim();
    if (!appSecret) {
      if (process.env.NODE_ENV === 'production') {
        return false; // Fail closed in production: never ingest unverified Meta webhooks
      }
      return true;
    }

    const headerSig = req.headers['x-hub-signature-256'];
    if (!headerSig || !headerSig.startsWith('sha256=') || !req.rawBody) {
      return false;
    }

    const expected = 'sha256=' + crypto.createHmac('sha256', appSecret).update(req.rawBody).digest('hex');
    const a = Buffer.from(headerSig, 'utf8');
    const b = Buffer.from(expected, 'utf8');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  /**
   * POST /api/v1/integrations/whatsapp/webhook
   * Ingests Meta notifications (messages, buttons, media)
   * Verifies HMAC-SHA256 signature (fail-closed in production), responds HTTP 200 immediately, then processes asynchronously
   */
  static async handleIncomingWebhook(req, res) {
    if (!WhatsappWebhookController.isSignatureValid(req)) {
      console.warn('❌ [WhatsApp Webhook] Rejected request with invalid or unconfigured X-Hub-Signature-256');
      SecurityAuditService.logFromReq(req, {
        eventType: 'webhook.signature_rejected',
        severity: 'warning',
        details: { channel: 'whatsapp', reason: process.env.WHATSAPP_APP_SECRET ? 'invalid_hmac' : 'secret_not_configured' }
      });
      return res.sendStatus(401);
    }

    // 1. Immediately return HTTP 200 to prevent Meta retry storm
    res.status(200).json({ status: 'ok' });

    try {
      const messages = parseIncomingWebhook(req.body);
      if (!messages || messages.length === 0) {
        return;
      }

      for (const msg of messages) {
        try {
          // Send read receipt (blue ticks) immediately without blocking bot reply
          whatsappClient.markMessageAsRead(msg.messageId).catch(() => {});
          await ConversationEngine.processMessage(msg);
        } catch (msgErr) {
          console.error('[WhatsApp Message Processing Error]', msgErr);
        }
      }
    } catch (err) {
      console.error('[WhatsApp Ingestion Error]', err);
    }
  }

  /**
   * POST /api/v1/integrations/whatsapp/mock-incoming
   * Local Development / Automated Testing Endpoint (disabled in production for security)
   */
  static async handleMockIncoming(req, res) {
    if (process.env.NODE_ENV === 'production') {
      return sendError(res, 'Mock WhatsApp endpoints are disabled in production.', 'FORBIDDEN', 403);
    }

    try {
      const { from, text, payload, type = 'text', media, senderName } = req.body;

      if (!from) {
        return sendError(res, 'Field "from" (sender phone number) is required', 'MISSING_FROM', 400);
      }

      const standardizedMsg = {
        from: String(from).replace(/[^0-9]/g, ''),
        senderName: senderName || 'Test User',
        messageId: `wamid.mock_in_${Date.now()}`,
        timestamp: String(Math.floor(Date.now() / 1000)),
        type,
        text: text || '',
        payload: payload || null,
        media: media || (type === 'image' ? { id: 'mock_img_123', mimeType: 'image/jpeg', filename: 'test.jpg' } : null),
        raw: req.body
      };

      const beforeCount = whatsappClient.getAllMockMessages().length;
      const result = await ConversationEngine.processMessage(standardizedMsg);
      const allMock = whatsappClient.getAllMockMessages();
      const newReplies = allMock.slice(beforeCount);

      return sendSuccess(res, {
        processed: true,
        from: standardizedMsg.from,
        input: { text, payload, type },
        result,
        replies: newReplies
      });
    } catch (err) {
      console.error('[Mock Incoming Error]', err);
      return sendError(res, err.message, 'MOCK_PROCESS_ERROR', 500);
    }
  }

  /**
   * GET /api/v1/integrations/whatsapp/mock-history (disabled in production)
   */
  static getMockHistory(req, res) {
    if (process.env.NODE_ENV === 'production') {
      return sendError(res, 'Mock WhatsApp endpoints are disabled in production.', 'FORBIDDEN', 403);
    }
    const { to } = req.query;
    const history = to ? whatsappClient.getMockMessagesFor(to) : whatsappClient.getAllMockMessages();
    return sendSuccess(res, { count: history.length, messages: history });
  }

  /**
   * POST /api/v1/integrations/whatsapp/mock-clear (disabled in production)
   */
  static clearMockHistory(_req, res) {
    if (process.env.NODE_ENV === 'production') {
      return sendError(res, 'Mock WhatsApp endpoints are disabled in production.', 'FORBIDDEN', 403);
    }
    whatsappClient.clearMockHistory();
    return sendSuccess(res, { cleared: true });
  }
}

export default WhatsappWebhookController;
