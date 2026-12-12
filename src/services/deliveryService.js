import crypto from 'crypto';
import pool, { getConnection } from '../config/db.js';
import { AppError } from '../utils/response.js';
import ActivityService from './activityService.js';
import SmsService from './integrations/smsService.js';

export const DELIVERY_STATUSES = [
  'dispatched',
  'delivered',
  'acknowledged_with_discrepancy',
  'confirmed'
];

export class DeliveryService {
  /**
   * Deterministically check whether the caller is the Seller or Buyer on this deal
   */
  static isCallerSellerOnDeal(deal, businessId) {
    const isCreator = deal.creator_business_id === businessId;
    if (deal.creator_role === 'seller') return isCreator;
    if (deal.creator_role === 'buyer') return !isCreator;
    return !isCreator;
  }

  /**
   * Record delivery / handover or service completion by EITHER Seller or Buyer.
   */
  static async recordDelivery({
    dealId,
    businessId,
    userId,
    items,
    dispatchDate = null,
    deliveryReference = null,
    obligationId = null,
    evidenceId = null,
    notes = null
  }) {
    const [deals] = await pool.query('SELECT * FROM deals WHERE id = ?', [dealId]);
    if (deals.length === 0) {
      throw new AppError('Deal not found', 404, 'DEAL_NOT_FOUND');
    }

    const deal = deals[0];
    const isService = deal.deal_type === 'service';
    const isSeller = DeliveryService.isCallerSellerOnDeal(deal, businessId);
    const cleanRef = (deliveryReference && String(deliveryReference).trim())
      || `${isService ? 'SVC' : 'DLV'}-${Date.now().toString().slice(-6)}`;

    const deliveryId = crypto.randomUUID();
    const formattedDispatchDate = dispatchDate ? new Date(dispatchDate) : new Date();
    const itemsJsonString = typeof items === 'string' ? items : JSON.stringify(items || []);

    // Seller logging handover starts as 'dispatched' (awaiting buyer confirmation).
    // Buyer directly marking item delivered / service completed sets 'delivered' + buyer_confirmed_at immediately!
    const initialStatus = isSeller ? 'dispatched' : 'delivered';

    const conn = await getConnection();
    try {
      await conn.beginTransaction();

      await conn.query(
        `INSERT INTO delivery_records (
          id, deal_id, recorded_by_business_id, obligation_id, items_json, dispatch_date,
          receipt_date, seller_confirmed_at, buyer_confirmed_at,
          delivery_reference, evidence_id, status, notes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ${isSeller ? 'NULL' : 'NOW()'}, ${isSeller ? 'NOW()' : 'NULL'}, ${isSeller ? 'NULL' : 'NOW()'}, ?, ?, ?, ?, NOW())`,
        [
          deliveryId,
          dealId,
          businessId,
          obligationId || null,
          itemsJsonString,
          formattedDispatchDate,
          cleanRef,
          evidenceId || null,
          initialStatus,
          notes ? String(notes).trim() : null
        ]
      );

      // If Buyer directly marked delivered / completed, complete delivery obligations immediately
      if (!isSeller) {
        await conn.query(
          `UPDATE obligations
           SET status = 'completed', completion_date = COALESCE(completion_date, NOW()), updated_at = NOW()
           WHERE deal_id = ? AND type = 'delivery' AND status != 'completed'`,
          [dealId]
        );
      }

      await ActivityService.logEvent(
        dealId,
        userId,
        businessId,
        isSeller ? 'delivery.dispatched' : 'delivery.marked_by_buyer',
        {
          delivery_id: deliveryId,
          delivery_reference: cleanRef,
          deal_type: deal.deal_type || 'product',
          recorded_by_role: isSeller ? 'seller' : 'buyer',
          dispatch_date: formattedDispatchDate.toISOString(),
          evidence_id: evidenceId || null,
          obligation_id: obligationId || null
        },
        conn
      );

      await conn.commit();

      try {
        const [bizUsers] = await pool.query(
          `SELECT b.id AS business_id, b.name, u.full_name, u.phone FROM businesses b
           LEFT JOIN business_members bm ON bm.business_id = b.id AND bm.role = 'owner'
           LEFT JOIN users u ON bm.user_id = u.id
           WHERE b.id IN (?, ?)`,
          [deal.creator_business_id, deal.counterparty_business_id]
        );
        const actorParty = bizUsers.find(b => b.business_id === businessId);
        const otherParty = bizUsers.find(b => b.business_id !== businessId);
        const actorName = SmsService.formatActorName(actorParty);
        const recipientPhone = otherParty?.phone || deal.invited_phone;
        if (recipientPhone) {
          const dealUrl = SmsService.buildPublicUrl(`/deals/${dealId}`);
          const verb = isService
            ? (isSeller ? 'marked the service as completed' : 'confirmed the service was completed')
            : (isSeller ? 'logged delivery proof' : 'marked the item as delivered');
          const actionMsg = `${actorName} ${verb} for your Digital Watchdog deal "${deal.title}" (Ref: ${deal.reference_no}). View details: ${dealUrl}`;
          SmsService.sendSms(recipientPhone, actionMsg).catch(() => {});
        }
      } catch (smsErr) {
        console.warn('[Delivery Dispatch SMS Error]:', smsErr.message);
      }

      const nowIso = new Date().toISOString();
      return {
        id: deliveryId,
        deal_id: dealId,
        recorded_by_business_id: businessId,
        obligation_id: obligationId || null,
        items_json: typeof items === 'string' ? JSON.parse(items) : (items || []),
        dispatch_date: formattedDispatchDate.toISOString(),
        receipt_date: isSeller ? null : nowIso,
        seller_confirmed_at: isSeller ? nowIso : null,
        buyer_confirmed_at: isSeller ? null : nowIso,
        delivery_reference: cleanRef,
        evidence_id: evidenceId || null,
        status: initialStatus,
        notes: notes ? String(notes).trim() : null,
        created_at: nowIso
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Counterparty (Buyer or Seller) confirms delivery / service completion or logs discrepancy
   */
  static async updateDeliveryStatus({ dealId, deliveryId, businessId, userId, status, notes }) {
    if (!DELIVERY_STATUSES.includes(status) || status === 'dispatched') {
      throw new AppError(
        "Invalid receipt status. Allowed: 'delivered', 'acknowledged_with_discrepancy', 'confirmed'",
        400,
        'INVALID_STATUS'
      );
    }

    const [deliveries] = await pool.query(
      'SELECT * FROM delivery_records WHERE id = ? AND deal_id = ?',
      [deliveryId, dealId]
    );

    if (deliveries.length === 0) {
      throw new AppError('Delivery record not found on this deal', 404, 'DELIVERY_NOT_FOUND');
    }

    const [dealRows] = await pool.query('SELECT * FROM deals WHERE id = ?', [dealId]);
    const deal = dealRows[0];
    const delivery = deliveries[0];
    const isSeller = deal ? DeliveryService.isCallerSellerOnDeal(deal, businessId) : false;

    const isPositiveConfirm = status === 'delivered' || status === 'confirmed';
    const hasSellerConfirmed = Boolean(delivery.seller_confirmed_at || (isSeller && isPositiveConfirm));
    const hasBuyerConfirmed = Boolean(delivery.buyer_confirmed_at || (!isSeller && isPositiveConfirm));

    // When both parties have confirmed, upgrade status to 'confirmed'
    const finalStatus = isPositiveConfirm
      ? ((hasSellerConfirmed && hasBuyerConfirmed) ? 'confirmed' : status)
      : status;

    const conn = await getConnection();
    try {
      await conn.beginTransaction();

      await conn.query(
        `UPDATE delivery_records
         SET status = ?,
             receipt_date = COALESCE(receipt_date, NOW()),
             seller_confirmed_at = ${isSeller && isPositiveConfirm ? 'COALESCE(seller_confirmed_at, NOW())' : 'seller_confirmed_at'},
             buyer_confirmed_at = ${!isSeller && isPositiveConfirm ? 'COALESCE(buyer_confirmed_at, NOW())' : 'buyer_confirmed_at'},
             notes = COALESCE(?, notes)
         WHERE id = ?`,
        [finalStatus, notes ? String(notes).trim() : null, deliveryId]
      );

      // Auto-complete delivery obligations when delivery/service is confirmed
      if (isPositiveConfirm) {
        await conn.query(
          `UPDATE obligations
           SET status = 'completed', completion_date = COALESCE(completion_date, NOW()), updated_at = NOW()
           WHERE deal_id = ? AND type = 'delivery' AND status != 'completed'`,
          [dealId]
        );
      }

      let eventType = 'delivery.status_updated';
      if (finalStatus === 'confirmed' || finalStatus === 'delivered') eventType = 'delivery.confirmed';
      if (finalStatus === 'acknowledged_with_discrepancy') eventType = 'delivery.discrepancy_reported';

      await ActivityService.logEvent(
        dealId,
        userId,
        businessId,
        eventType,
        {
          delivery_id: deliveryId,
          previous_status: delivery.status,
          new_status: finalStatus,
          confirmed_by_role: isSeller ? 'seller' : 'buyer',
          delivery_reference: delivery.delivery_reference,
          notes: notes ? String(notes).trim() : null
        },
        conn
      );

      await conn.commit();

      try {
        if (deal) {
          const [bizUsers] = await pool.query(
            `SELECT b.id AS business_id, b.name, u.full_name, u.phone FROM businesses b
             LEFT JOIN business_members bm ON bm.business_id = b.id AND bm.role = 'owner'
             LEFT JOIN users u ON bm.user_id = u.id
             WHERE b.id IN (?, ?)`,
            [deal.creator_business_id, deal.counterparty_business_id]
          );
          const actorParty = bizUsers.find(b => b.business_id === businessId);
          const otherParty = bizUsers.find(b => b.business_id !== businessId);
          const actorName = SmsService.formatActorName(actorParty);
          const recipientPhone = otherParty?.phone || deal.invited_phone;
          if (recipientPhone) {
            const isService = deal.deal_type === 'service';
            const statusLabel = isPositiveConfirm
              ? (isService ? 'confirmed service completed' : 'confirmed delivered')
              : 'noted with a discrepancy';
            const dealUrl = SmsService.buildPublicUrl(`/deals/${dealId}`);
            const actionMsg = `${actorName} ${statusLabel} on your Digital Watchdog deal "${deal.title}" (Ref: ${deal.reference_no}). View details: ${dealUrl}`;
            SmsService.sendSms(recipientPhone, actionMsg).catch(() => {});
          }
        }
      } catch (smsErr) {
        console.warn('[Delivery Status SMS Error]:', smsErr.message);
      }

      const [updated] = await pool.query('SELECT * FROM delivery_records WHERE id = ?', [deliveryId]);
      return {
        ...updated[0],
        items_json: typeof updated[0].items_json === 'string'
          ? JSON.parse(updated[0].items_json)
          : updated[0].items_json
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * List delivery history for deal
   */
  static async listDeliveries(dealId) {
    const [rows] = await pool.query(
      `SELECT 
        dr.id,
        dr.deal_id,
        dr.recorded_by_business_id,
        dr.obligation_id,
        dr.items_json,
        dr.dispatch_date,
        dr.receipt_date,
        dr.seller_confirmed_at,
        dr.buyer_confirmed_at,
        dr.delivery_reference,
        dr.evidence_id,
        dr.status,
        dr.notes,
        dr.created_at,
        o.title AS obligation_title,
        e.file_name AS evidence_file_name,
        e.mime_type AS evidence_mime_type
      FROM delivery_records dr
      LEFT JOIN obligations o ON dr.obligation_id = o.id
      LEFT JOIN evidence_records e ON dr.evidence_id = e.id
      WHERE dr.deal_id = ?
      ORDER BY dr.created_at DESC`,
      [dealId]
    );

    return rows.map(r => ({
      ...r,
      items_json: typeof r.items_json === 'string' ? JSON.parse(r.items_json) : r.items_json
    }));
  }
}

export default DeliveryService;
