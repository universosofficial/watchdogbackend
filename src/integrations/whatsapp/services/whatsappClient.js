/**
 * WhatsApp Meta Cloud API Client & Mock Dispatcher
 * Reads environment variables dynamically so dotenv / Railway runtime updates always apply.
 * Sends interactive messages, quick-reply buttons, lists, read receipts, text, and downloads media.
 */
import { normalizePhoneNumber } from './messageParser.js';

export class WhatsappClient {
  constructor() {
    // In-memory record of sent messages for local testing and assertions
    this.mockSentMessages = [];
  }

  get phoneNumberId() {
    return (process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim();
  }

  get apiToken() {
    return (process.env.WHATSAPP_API_TOKEN || '').trim();
  }

  get apiVersion() {
    return (process.env.WHATSAPP_API_VERSION || 'v22.0').trim();
  }

  get displayNumber() {
    return (process.env.WHATSAPP_DISPLAY_NUMBER || '').trim();
  }

  get useMock() {
    if (process.env.USE_WHATSAPP_MOCK === 'true') return true;
    const token = this.apiToken;
    const phoneId = this.phoneNumberId;
    if (!token || token.startsWith('mock_') || !phoneId || phoneId.startsWith('mock_')) {
      return true;
    }
    return false;
  }

  get isMock() {
    return this.useMock;
  }

  /**
   * Non-sensitive readiness summary for health/diagnostics
   */
  getStatus() {
    const cleanNum = this.displayNumber.replace(/[^0-9]/g, '');
    return {
      mode: this.useMock ? 'mock' : 'live',
      configured: !this.useMock,
      api_version: this.apiVersion,
      phone_number_id_configured: Boolean(this.phoneNumberId && !this.phoneNumberId.startsWith('mock_')),
      api_token_configured: Boolean(this.apiToken && !this.apiToken.startsWith('mock_')),
      verify_token_configured: Boolean(process.env.WHATSAPP_VERIFY_TOKEN),
      app_secret_configured: Boolean(process.env.WHATSAPP_APP_SECRET),
      display_number: this.displayNumber || null,
      chat_link: cleanNum ? `https://wa.me/${cleanNum}?text=Hi%20Watchdog` : null,
      webhook_url: 'https://watchdogbackend-production.up.railway.app/api/v1/integrations/whatsapp/webhook'
    };
  }

  /**
   * Log and record mock outgoing message
   */
  recordMockMessage(payload) {
    const record = {
      id: `wamid.mock_${Date.now()}_${Math.random().toString(36).substring(7)}`,
      timestamp: new Date().toISOString(),
      ...payload
    };
    this.mockSentMessages.push(record);

    console.log(`\n💬 [WhatsApp Bot -> +${payload.to}] (${payload.type.toUpperCase()})`);
    if (payload.text) {
      console.log(payload.text);
    }
    if (payload.buttons && payload.buttons.length > 0) {
      console.log('Buttons:', payload.buttons.map(b => `[${b.title}] (${b.id})`).join(' | '));
    }
    if (payload.sections && payload.sections.length > 0) {
      console.log('List Options:');
      for (const sec of payload.sections) {
        for (const r of sec.rows) {
          console.log(` • [${r.title}] (${r.id}): ${r.description || ''}`);
        }
      }
    }
    console.log('--------------------------------------------------\n');

    return { success: true, messageId: record.id, mock: true };
  }

  getAllMockMessages() {
    return [...this.mockSentMessages];
  }

  getMockMessagesFor(to) {
    const normalizedTo = normalizePhoneNumber(to);
    return this.mockSentMessages.filter(m => m.to === normalizedTo);
  }

  getLastMockMessage(to) {
    const msgs = this.getMockMessagesFor(to);
    return msgs.length > 0 ? msgs[msgs.length - 1] : null;
  }

  clearMockHistory() {
    this.mockSentMessages = [];
  }

  /**
   * Mark an incoming WhatsApp message as read (instant blue checkmarks for user)
   */
  async markMessageAsRead(messageId) {
    if (this.useMock || !messageId || String(messageId).startsWith('wamid.mock')) {
      return { success: true, mock: true };
    }

    const url = `https://graph.facebook.com/${this.apiVersion}/${this.phoneNumberId}/messages`;
    const payload = {
      messaging_product: 'whatsapp',
      status: 'read',
      message_id: messageId
    };

    try {
      return await this.executeApiRequest(url, payload);
    } catch {
      return { success: false };
    }
  }

  /**
   * Send Plain Text Message
   */
  async sendTextMessage(to, text, previewUrl = false) {
    const normalizedTo = normalizePhoneNumber(to);

    if (this.useMock) {
      return this.recordMockMessage({
        to: normalizedTo,
        type: 'text',
        text,
        previewUrl
      });
    }

    const url = `https://graph.facebook.com/${this.apiVersion}/${this.phoneNumberId}/messages`;
    const payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: normalizedTo,
      type: 'text',
      text: {
        preview_url: previewUrl,
        body: text
      }
    };

    return this.executeApiRequest(url, payload);
  }

  /**
   * Send Quick Reply Buttons (Meta allows up to 3 interactive buttons, max 20 chars per title)
   */
  async sendQuickReplyButtons(to, bodyText, buttons = []) {
    const normalizedTo = normalizePhoneNumber(to);

    if (this.useMock) {
      return this.recordMockMessage({
        to: normalizedTo,
        type: 'interactive_buttons',
        text: bodyText,
        buttons
      });
    }

    const formattedButtons = buttons.slice(0, 3).map((btn) => ({
      type: 'reply',
      reply: {
        id: String(btn.id).slice(0, 256),
        title: String(btn.title).slice(0, 20)
      }
    }));

    const url = `https://graph.facebook.com/${this.apiVersion}/${this.phoneNumberId}/messages`;
    const payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: normalizedTo,
      type: 'interactive',
      interactive: {
        type: 'button',
        body: { text: bodyText },
        action: { buttons: formattedButtons }
      }
    };

    return this.executeApiRequest(url, payload);
  }

  /**
   * Send Interactive List (Menu of options)
   */
  async sendInteractiveList(to, bodyText, buttonText, sections = []) {
    const normalizedTo = normalizePhoneNumber(to);

    if (this.useMock) {
      return this.recordMockMessage({
        to: normalizedTo,
        type: 'interactive_list',
        text: bodyText,
        buttonText,
        sections
      });
    }

    const url = `https://graph.facebook.com/${this.apiVersion}/${this.phoneNumberId}/messages`;
    const payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: normalizedTo,
      type: 'interactive',
      interactive: {
        type: 'list',
        body: { text: bodyText },
        action: {
          button: (buttonText || 'Select Option').slice(0, 20),
          sections: sections.map(sec => ({
            title: (sec.title || 'Options').slice(0, 24),
            rows: (sec.rows || []).slice(0, 10).map(r => ({
              id: String(r.id).slice(0, 200),
              title: String(r.title).slice(0, 24),
              description: r.description ? String(r.description).slice(0, 72) : undefined
            }))
          }))
        }
      }
    };

    return this.executeApiRequest(url, payload);
  }

  /**
   * Download media buffer using media ID from Meta Graph API
   */
  async downloadMediaBuffer(mediaId) {
    if (this.useMock || !mediaId || String(mediaId).startsWith('mock_')) {
      const validPngBase64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      const buf = Buffer.from(validPngBase64, 'base64');
      return {
        buffer: buf,
        mimeType: 'image/png',
        fileSize: buf.length
      };
    }

    const metaUrl = `https://graph.facebook.com/${this.apiVersion}/${mediaId}`;
    const metaRes = await fetch(metaUrl, {
      headers: { Authorization: `Bearer ${this.apiToken}` }
    });

    if (!metaRes.ok) {
      throw new Error(`Failed fetching WhatsApp media URL: ${metaRes.statusText}`);
    }

    const metaData = await metaRes.json();
    const directUrl = metaData.url;

    const binRes = await fetch(directUrl, {
      headers: { Authorization: `Bearer ${this.apiToken}` }
    });

    if (!binRes.ok) {
      throw new Error(`Failed downloading WhatsApp media bytes: ${binRes.statusText}`);
    }

    const arrayBuffer = await binRes.arrayBuffer();
    return {
      buffer: Buffer.from(arrayBuffer),
      mimeType: metaData.mime_type || 'image/jpeg',
      fileSize: metaData.file_size || arrayBuffer.byteLength
    };
  }

  /**
   * Internal HTTP Executor
   */
  async executeApiRequest(url, payload) {
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.apiToken}`
        },
        body: JSON.stringify(payload)
      });

      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        console.error('[WhatsApp Client Error]', response.status, data);
        throw new Error(data?.error?.message || `Meta Cloud API HTTP ${response.status}`);
      }

      return data;
    } catch (err) {
      console.error('[WhatsApp Network/API Exception]', err.message);
      throw err;
    }
  }
}

export const whatsappClient = new WhatsappClient();
export default whatsappClient;
