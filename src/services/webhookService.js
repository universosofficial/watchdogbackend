import crypto from 'crypto';
import dns from 'dns';
import net from 'net';
import pool, { getConnection } from '../config/db.js';
import { AppError } from '../utils/response.js';

export const SUPPORTED_WEBHOOK_EVENTS = [
  'deal.created',
  'deal.accepted',
  'deal.activated',
  'deal.completed',
  'obligation.created',
  'obligation.overdue',
  'obligation.completed',
  'evidence.submitted',
  'payment.reported',
  'payment.confirmed',
  'delivery.dispatched',
  'delivery.confirmed',
  'dispute.opened',
  'dispute.resolved'
];

/**
 * Checks whether a resolved IPv4 or IPv6 address belongs to a private, loopback,
 * link-local, metadata, CGNAT, or reserved non-public range.
 */
function isPrivateOrReservedIp(ip) {
  if (!ip) return true;
  const cleaned = String(ip).toLowerCase().replace(/^\[|\]$/g, '');

  // Unwrap IPv4-mapped IPv6 addresses in BOTH dotted (::ffff:127.0.0.1) and WHATWG hex (::ffff:7f00:1) forms
  if (cleaned.startsWith('::ffff:')) {
    const mapped = cleaned.slice(7);
    if (net.isIPv4(mapped)) return isPrivateOrReservedIp(mapped);
    const hexMatch = mapped.match(/^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMatch) {
      const hi = parseInt(hexMatch[1], 16);
      const lo = parseInt(hexMatch[2], 16);
      const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateOrReservedIp(ipv4);
    }
    return true;
  }

  if (net.isIPv4(cleaned)) {
    const [o1, o2] = cleaned.split('.').map(Number);
    if (o1 === 0) return true;                          // 0.0.0.0/8
    if (o1 === 10) return true;                         // 10.0.0.0/8 (RFC1918)
    if (o1 === 100 && o2 >= 64 && o2 <= 127) return true; // 100.64.0.0/10 (CGNAT / Railway internal)
    if (o1 === 127) return true;                        // 127.0.0.0/8 (Loopback)
    if (o1 === 169 && o2 === 254) return true;          // 169.254.0.0/16 (Cloud Metadata / Link-local)
    if (o1 === 172 && o2 >= 16 && o2 <= 31) return true; // 172.16.0.0/12 (RFC1918)
    if (o1 === 192 && o2 === 168) return true;          // 192.168.0.0/16 (RFC1918)
    if (o1 >= 224) return true;                         // Multicast / Reserved
    return false;
  }

  if (net.isIPv6(cleaned)) {
    if (cleaned === '::' || cleaned === '::1') return true;
    if (cleaned.startsWith('fc') || cleaned.startsWith('fd')) return true; // fc00::/7 Unique Local (ULA / Railway private)
    if (cleaned.startsWith('fe8') || cleaned.startsWith('fe9') || cleaned.startsWith('fea') || cleaned.startsWith('feb')) return true; // fe80::/10 Link-local
    if (cleaned.startsWith('ff')) return true;        // Multicast
    if (cleaned.startsWith('64:ff9b:')) return true;  // NAT64 well-known prefix
    if (cleaned.startsWith('2002:')) return true;     // 6to4
    if (cleaned.startsWith('100::')) return true;     // Discard-Only
    return false;
  }

  return true;
}

/**
 * Synchronous SSRF Protection Validator
 * Blocks non-HTTP(S), HTTP in production, loopback, internal DNS suffixes, and private/metadata IPs
 */
export function isSsrfSafeUrl(urlStr) {
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return { safe: false, reason: 'Malformed URL' };
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { safe: false, reason: `Unsupported protocol '${parsed.protocol}'. Must be https.` };
  }

  if (process.env.NODE_ENV === 'production' && parsed.protocol !== 'https:') {
    return { safe: false, reason: 'Production webhooks must use HTTPS.' };
  }

  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');

  if (
    !hostname ||
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal') ||
    hostname.endsWith('.arpa') ||
    hostname === 'metadata.google.internal'
  ) {
    return { safe: false, reason: 'Internal or loopback hostname is forbidden by SSRF protection policy.' };
  }

  if (net.isIP(hostname) && isPrivateOrReservedIp(hostname)) {
    return { safe: false, reason: 'Private, loopback, or metadata IP address is strictly blocked by SSRF policy.' };
  }

  return { safe: true, hostname };
}

/**
 * Full Async SSRF + DNS Rebinding Protection Validator
 * Resolves DNS records and ensures EVERY returned IP address is strictly public.
 */
export async function assertSsrfSafeWithDns(urlStr) {
  const staticCheck = isSsrfSafeUrl(urlStr);
  if (!staticCheck.safe) {
    return staticCheck;
  }

  const { hostname } = staticCheck;
  if (net.isIP(hostname)) {
    return { safe: true };
  }

  try {
    const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
    if (!records || records.length === 0) {
      return { safe: false, reason: 'Webhook hostname could not be resolved.' };
    }
    for (const rec of records) {
      if (isPrivateOrReservedIp(rec.address)) {
        return { safe: false, reason: `Webhook hostname resolved to restricted internal address (${rec.address}).` };
      }
    }
    return { safe: true };
  } catch {
    return { safe: false, reason: 'Webhook hostname DNS lookup failed.' };
  }
}

function maskWebhookSecret(secret) {
  if (!secret || typeof secret !== 'string') return null;
  if (secret.length <= 12) return 'whsec_****';
  return `${secret.slice(0, 10)}...${secret.slice(-4)}`;
}

/**
 * Webhook Dispatcher and Signing Engine
 */
export class WebhookService {
  /**
   * Generates a secure shared secret for an endpoint
   */
  static generateSecret() {
    return `whsec_${crypto.randomBytes(24).toString('hex')}`;
  }

  /**
   * Compute HMAC-SHA256 signature header for payload string
   * @param {string} payloadString
   * @param {string} secretKey
   * @returns {string} e.g. "sha256=<hex>"
   */
  static computeSignature(payloadString, secretKey) {
    const hmac = crypto.createHmac('sha256', secretKey).update(payloadString).digest('hex');
    return `sha256=${hmac}`;
  }

  /**
   * Verify HMAC-SHA256 signature using timingSafeEqual
   * @param {string} payloadString
   * @param {string} signatureHeader
   * @param {string} secretKey
   * @returns {boolean}
   */
  static verifySignature(payloadString, signatureHeader, secretKey) {
    if (!signatureHeader || !signatureHeader.startsWith('sha256=')) {
      return false;
    }

    const expectedHmac = crypto.createHmac('sha256', secretKey).update(payloadString).digest('hex');
    const expectedSignature = `sha256=${expectedHmac}`;

    const expectedBuffer = Buffer.from(expectedSignature, 'utf8');
    const actualBuffer = Buffer.from(signatureHeader, 'utf8');

    if (expectedBuffer.length !== actualBuffer.length) {
      return false;
    }

    return crypto.timingSafeEqual(expectedBuffer, actualBuffer);
  }

  /**
   * Register a new webhook endpoint for a business
   */
  static async registerEndpoint({ businessId, url, events }) {
    if (!url || !url.trim()) {
      throw new AppError('Webhook URL is required', 400, 'MISSING_URL');
    }

    const ssrfCheck = await assertSsrfSafeWithDns(url.trim());
    if (!ssrfCheck.safe) {
      throw new AppError(`SSRF Protection Block: ${ssrfCheck.reason}`, 400, 'SSRF_BLOCKED');
    }

    const eventsList = Array.isArray(events) && events.length > 0
      ? events.filter(e => SUPPORTED_WEBHOOK_EVENTS.includes(e) || e === '*')
      : SUPPORTED_WEBHOOK_EVENTS;

    const endpointId = crypto.randomUUID();
    const secretKey = this.generateSecret();

    await pool.query(
      `INSERT INTO webhook_endpoints (
        id, business_id, url, secret_key, events_json, is_active, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 1, NOW(), NOW())`,
      [endpointId, businessId, url.trim(), secretKey, JSON.stringify(eventsList)]
    );

    return {
      id: endpointId,
      business_id: businessId,
      url: url.trim(),
      secret_key: secretKey,
      subscribed_events: eventsList,
      is_active: true,
      created_at: new Date().toISOString()
    };
  }

  /**
   * List registered endpoints for a business
   */
  static async listEndpoints(businessId) {
    const [rows] = await pool.query(
      `SELECT id, business_id, url, secret_key, events_json, is_active, created_at, updated_at
       FROM webhook_endpoints
       WHERE business_id = ?
       ORDER BY created_at DESC`,
      [businessId]
    );

    return rows.map(r => ({
      ...r,
      secret_key: maskWebhookSecret(r.secret_key),
      events_json: typeof r.events_json === 'string' ? JSON.parse(r.events_json) : r.events_json
    }));
  }

  /**
   * List delivery history for an endpoint
   */
  static async listDeliveries(endpointId, businessId) {
    const [endpoints] = await pool.query(
      'SELECT id FROM webhook_endpoints WHERE id = ? AND business_id = ?',
      [endpointId, businessId]
    );

    if (endpoints.length === 0) {
      throw new AppError('Webhook endpoint not found', 404, 'ENDPOINT_NOT_FOUND');
    }

    const [rows] = await pool.query(
      `SELECT id, endpoint_id, event_type, payload_json, response_status, response_body, attempt_count, status, created_at
       FROM webhook_deliveries
       WHERE endpoint_id = ?
       ORDER BY created_at DESC
       LIMIT 50`,
      [endpointId]
    );

    return rows.map(r => ({
      ...r,
      payload_json: typeof r.payload_json === 'string' ? JSON.parse(r.payload_json) : r.payload_json
    }));
  }

  /**
   * Deactivate or delete endpoint
   */
  static async deleteEndpoint(endpointId, businessId) {
    const [result] = await pool.query(
      'DELETE FROM webhook_endpoints WHERE id = ? AND business_id = ?',
      [endpointId, businessId]
    );

    if (result.affectedRows === 0) {
      throw new AppError('Webhook endpoint not found', 404, 'ENDPOINT_NOT_FOUND');
    }

    return { deleted: true, endpoint_id: endpointId };
  }

  /**
   * Dispatch an event to all matching subscribed webhook endpoints
   */
  static async dispatch(eventType, payload, targetBusinessId = null) {
    // Proactively notify registered parties via WhatsApp Business Bot
    setImmediate(async () => {
      try {
        const { default: ConversationEngine } = await import('../integrations/whatsapp/services/conversationEngine.js');
        await ConversationEngine.dispatchOutboundNotification(eventType, payload);
      } catch (err) {
        // Safe failover
      }
    });

    let querySql = 'SELECT * FROM webhook_endpoints WHERE is_active = 1';
    const params = [];

    if (targetBusinessId) {
      querySql += ' AND business_id = ?';
      params.push(targetBusinessId);
    }

    const [endpoints] = await pool.query(querySql, params);
    if (endpoints.length === 0) return [];

    const deliveryPromises = endpoints.map(async (ep) => {
      let events = [];
      try {
        events = typeof ep.events_json === 'string' ? JSON.parse(ep.events_json) : ep.events_json;
      } catch (e) {
        events = [];
      }

      // Check if endpoint is subscribed to this event or all events
      if (!events.includes('*') && !events.includes(eventType)) {
        return null;
      }

      const deliveryId = crypto.randomUUID();
      const payloadString = JSON.stringify({
        id: deliveryId,
        event: eventType,
        timestamp: new Date().toISOString(),
        data: payload
      });

      // Full SSRF + DNS Rebinding check immediately prior to outbound dispatch
      const ssrfCheck = await assertSsrfSafeWithDns(ep.url);
      if (!ssrfCheck.safe) {
        await pool.query(
          `INSERT INTO webhook_deliveries (
            id, endpoint_id, event_type, payload_json, response_status, response_body, attempt_count, status, created_at
          ) VALUES (?, ?, ?, ?, 400, ?, 1, 'failed', NOW())`,
          [deliveryId, ep.id, eventType, payloadString, `SSRF Block: ${ssrfCheck.reason}`]
        );
        return { endpoint_id: ep.id, status: 'failed', error: ssrfCheck.reason };
      }

      const signature = this.computeSignature(payloadString, ep.secret_key);

      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 6000);

        const response = await fetch(ep.url, {
          method: 'POST',
          redirect: 'error',
          headers: {
            'Content-Type': 'application/json',
            'X-Watchdog-Event': eventType,
            'X-Watchdog-Signature': signature,
            'User-Agent': 'Digital-Watchdog-Webhook/1.0'
          },
          body: payloadString,
          signal: controller.signal
        });

        clearTimeout(timeout);

        const responseText = await response.text().catch(() => '');
        const isSuccess = response.status >= 200 && response.status < 300;

        await pool.query(
          `INSERT INTO webhook_deliveries (
            id, endpoint_id, event_type, payload_json, response_status, response_body, attempt_count, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, NOW())`,
          [
            deliveryId,
            ep.id,
            eventType,
            payloadString,
            response.status,
            responseText.slice(0, 500),
            isSuccess ? 'success' : 'failed'
          ]
        );

        return {
          endpoint_id: ep.id,
          delivery_id: deliveryId,
          status: isSuccess ? 'success' : 'failed',
          status_code: response.status
        };
      } catch (err) {
        await pool.query(
          `INSERT INTO webhook_deliveries (
            id, endpoint_id, event_type, payload_json, response_status, response_body, attempt_count, status, created_at
          ) VALUES (?, ?, ?, ?, 0, ?, 1, 'failed', NOW())`,
          [deliveryId, ep.id, eventType, payloadString, err.message.slice(0, 500)]
        );

        return {
          endpoint_id: ep.id,
          delivery_id: deliveryId,
          status: 'failed',
          error: err.message
        };
      }
    });

    return Promise.all(deliveryPromises);
  }

  /**
   * Dispatch an immediate test ping delivery to verify endpoint responsiveness
   */
  static async dispatchTestPing(endpointId, businessId) {
    const [rows] = await pool.query(
      'SELECT * FROM webhook_endpoints WHERE id = ? AND business_id = ?',
      [endpointId, businessId]
    );

    if (rows.length === 0) {
      throw new AppError('Webhook endpoint not found', 404, 'ENDPOINT_NOT_FOUND');
    }

    const endpoint = rows[0];
    const ssrfCheck = await assertSsrfSafeWithDns(endpoint.url);
    if (!ssrfCheck.safe) {
      throw new AppError(`SSRF Protection Block: ${ssrfCheck.reason}`, 400, 'SSRF_BLOCKED');
    }

    const testPayload = {
      event: 'test.ping',
      reference_no: 'DW-PING-TEST',
      message: 'This is a live test ping delivery from Digital Watchdog Developer Platform.',
      environment: 'sandbox',
      timestamp: new Date().toISOString()
    };

    const deliveryId = crypto.randomUUID();
    const payloadString = JSON.stringify({
      id: deliveryId,
      event: 'test.ping',
      timestamp: new Date().toISOString(),
      data: testPayload
    });

    const signature = this.computeSignature(payloadString, endpoint.secret_key);

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 6000);

      const response = await fetch(endpoint.url, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/json',
          'X-Watchdog-Event': 'test.ping',
          'X-Watchdog-Signature': signature,
          'User-Agent': 'Digital-Watchdog-Webhook/1.0'
        },
        body: payloadString,
        signal: controller.signal
      });

      clearTimeout(timeout);
      const respText = await response.text().catch(() => '');
      const isSuccess = response.status >= 200 && response.status < 300;

      await pool.query(
        `INSERT INTO webhook_deliveries (
          id, endpoint_id, event_type, payload_json, response_status, response_body, attempt_count, status, created_at
        ) VALUES (?, ?, 'test.ping', ?, ?, ?, 1, ?, NOW())`,
        [deliveryId, endpoint.id, payloadString, response.status, respText.slice(0, 500), isSuccess ? 'success' : 'failed']
      );

      return {
        delivery_id: deliveryId,
        status_code: response.status,
        status: isSuccess ? 'success' : 'failed',
        signature
      };
    } catch (err) {
      await pool.query(
        `INSERT INTO webhook_deliveries (
          id, endpoint_id, event_type, payload_json, response_status, response_body, attempt_count, status, created_at
        ) VALUES (?, ?, 'test.ping', ?, 0, ?, 1, 'failed', NOW())`,
        [deliveryId, endpoint.id, payloadString, err.message.slice(0, 500)]
      );

      return {
        delivery_id: deliveryId,
        status_code: 0,
        status: 'failed',
        error: err.message,
        signature
      };
    }
  }
}

export default WebhookService;
