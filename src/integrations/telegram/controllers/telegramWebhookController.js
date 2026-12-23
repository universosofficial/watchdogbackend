/**
 * Telegram Webhook & Mock Controller
 * Enforces X-Telegram-Bot-Api-Secret-Token verification in production and blocks mock endpoints in production.
 */
import crypto from 'crypto';
import { TelegramEngine } from '../services/telegramEngine.js';
import telegramClient from '../services/telegramClient.js';
import SecurityAuditService from '../../../services/securityAuditService.js';
import { sendSuccess, sendError } from '../../../utils/response.js';

export class TelegramWebhookController {
  /**
   * POST /api/v1/integrations/telegram/webhook
   */
  static async handleWebhook(req, res) {
    const expectedSecret = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();

    // Fail closed in production (or whenever TELEGRAM_WEBHOOK_SECRET is configured)
    if (process.env.NODE_ENV === 'production' || expectedSecret) {
      if (!expectedSecret) {
        SecurityAuditService.logFromReq(req, {
          eventType: 'webhook.signature_rejected',
          severity: 'warning',
          details: { channel: 'telegram', reason: 'secret_not_configured' }
        });
        return sendError(res, 'Telegram webhook secret is not configured.', 'WEBHOOK_NOT_CONFIGURED', 503);
      }

      const provided = String(req.headers['x-telegram-bot-api-secret-token'] || '');
      const a = Buffer.from(provided, 'utf8');
      const b = Buffer.from(expectedSecret, 'utf8');
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
        SecurityAuditService.logFromReq(req, {
          eventType: 'webhook.signature_rejected',
          severity: 'warning',
          details: { channel: 'telegram', reason: 'invalid_secret_token' }
        });
        return res.sendStatus(401);
      }
    }

    res.status(200).json({ ok: true });
    try {
      if (req.body && (req.body.message || req.body.callback_query)) {
        await TelegramEngine.processUpdate(req.body);
      }
    } catch (err) {
      console.error('[Telegram Webhook Error]', err);
    }
  }

  /**
   * POST /api/v1/integrations/telegram/mock-incoming (disabled in production)
   */
  static async handleMockIncoming(req, res) {
    if (process.env.NODE_ENV === 'production') {
      return sendError(res, 'Mock Telegram endpoints are disabled in production.', 'FORBIDDEN', 403);
    }

    try {
      const { chatId = '11112222', text, callback_data, photo, document, from = {} } = req.body;

      let update;
      if (callback_data) {
        update = {
          callback_query: {
            id: `cb_${Date.now()}`,
            from: { id: chatId, first_name: from.first_name || 'Test User', ...from },
            message: { chat: { id: chatId }, message_id: 101 },
            data: callback_data
          }
        };
      } else {
        update = {
          message: {
            message_id: 101,
            from: { id: chatId, first_name: from.first_name || 'Test User', ...from },
            chat: { id: chatId },
            date: Math.floor(Date.now() / 1000),
            text: text || '',
            photo: photo ? [{ file_id: photo.file_id || 'mock_file_123' }] : undefined,
            document: document ? { file_id: document.file_id || 'mock_doc_123', file_name: document.file_name } : undefined,
            caption: req.body.caption
          }
        };
      }

      const beforeCount = telegramClient.getAllMockMessages().length;
      await TelegramEngine.processUpdate(update);
      const allMock = telegramClient.getAllMockMessages();
      const newReplies = allMock.slice(beforeCount);

      return sendSuccess(res, {
        processed: true,
        chatId: String(chatId),
        input: { text, callback_data },
        replies: newReplies
      });
    } catch (err) {
      console.error('[Mock Telegram Error]', err);
      return sendError(res, err.message, 'MOCK_PROCESS_ERROR', 500);
    }
  }

  /**
   * GET /api/v1/integrations/telegram/mock-history (disabled in production)
   */
  static getMockHistory(req, res) {
    if (process.env.NODE_ENV === 'production') {
      return sendError(res, 'Mock Telegram endpoints are disabled in production.', 'FORBIDDEN', 403);
    }
    const { chatId } = req.query;
    const history = chatId ? telegramClient.getMockMessagesFor(chatId) : telegramClient.getAllMockMessages();
    return sendSuccess(res, { count: history.length, messages: history });
  }

  /**
   * POST /api/v1/integrations/telegram/mock-clear (disabled in production)
   */
  static clearMockHistory(_req, res) {
    if (process.env.NODE_ENV === 'production') {
      return sendError(res, 'Mock Telegram endpoints are disabled in production.', 'FORBIDDEN', 403);
    }
    telegramClient.clearMockHistory();
    return sendSuccess(res, { cleared: true });
  }
}

export default TelegramWebhookController;
