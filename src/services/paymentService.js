import crypto from 'crypto';
import pool, { getConnection } from '../config/db.js';
import { AppError } from '../utils/response.js';
import ActivityService from './activityService.js';
import TrustRadarService from './trustRadarService.js';
import SmsService from './integrations/smsService.js';

export const PAYMENT_STATUSES = ['reported', 'acknowledged', 'confirmed', 'disputed'];

export class PaymentService {
  /**
   * Deterministically resolve buyer (payer) and seller (recipient) business IDs for a deal
   */
  static resolvePartyRoles(deal, callerBusinessId) {
    const creatorRole = deal.creator_role === 'seller'
      ? 'seller'
      : (deal.creator_role === 'buyer' ? 'buyer' : null);

    let buyerBusinessId;
    let sellerBusinessId;

    if (creatorRole === 'buyer') {
      buyerBusinessId = deal.creator_business_id;
      sellerBusinessId = deal.counterparty_business_id || deal.creator_business_id;
    } else if (creatorRole === 'seller') {
      sellerBusinessId = deal.creator_business_id;
      buyerBusinessId = deal.counterparty_business_id || deal.creator_business_id;
    } else {
      buyerBusinessId = deal.creator_business_id;
      sellerBusinessId = deal.counterparty_business_id || deal.creator_business_id;
    }

    const isCallerSeller = Boolean(callerBusinessId && callerBusinessId === sellerBusinessId && sellerBusinessId !== buyerBusinessId)
      || (creatorRole === 'seller' && callerBusinessId === deal.creator_business_id);
    const isCallerBuyer = !isCallerSeller;

    return { buyerBusinessId, sellerBusinessId, isCallerSeller, isCallerBuyer };
  }

  /**
   * Record an off-platform payment attestation / receipt entry in the deal ledger.
   * Supports BOTH Buyer (uploading transfer proof) and Seller (uploading payment receipt / credit slip),
   * for either full payment or installments.
   */
  static async recordPayment({
    dealId,
    businessId,
    userId,
    expectedAmount,
    reportedAmount,
    currency = 'NGN',
    referenceNo,
    externalReference = null,
    paymentMethod = 'bank_transfer',
    paymentType = 'full',
    installmentLabel = null,
    confirmImmediately = false,
    sendingInstitution = null,
    recipientInstitution = null,
    paidAt = null,
    transferTimestamp = null,
    obligationId = null,
    evidenceId = null,
    destinationAccountNumber = null,
    destinationBankName = null,
    destinationAccountName = null,
    beneficiaryMatchConfirmed = false,
    notes = null,
    payerBusinessId = null,
    recipientBusinessId = null
  }) {
    if (reportedAmount === undefined || isNaN(reportedAmount) || Number(reportedAmount) <= 0) {
      throw new AppError('Valid positive reported_amount is required', 400, 'INVALID_AMOUNT');
    }

    const [deals] = await pool.query('SELECT * FROM deals WHERE id = ?', [dealId]);
    if (deals.length === 0) {
      throw new AppError('Deal not found', 404, 'DEAL_NOT_FOUND');
    }

    const deal = deals[0];
    const { buyerBusinessId, sellerBusinessId, isCallerSeller } = PaymentService.resolvePartyRoles(deal, businessId);

    // Payer is always the Buyer; recipient is always the Seller (unless explicitly passed)
    const payer = payerBusinessId || buyerBusinessId;
    const recipient = recipientBusinessId || sellerBusinessId;
    const normalizedPaymentType = (paymentType === 'installment' || paymentType === 'instalment')
      ? 'installment'
      : 'full';

    // Fetch recipient business banking anchor
    const [recipientBizRows] = await pool.query(
      'SELECT id, name, bank_name, bank_code, verified_account_number, verified_account_name, is_bank_verified FROM businesses WHERE id = ?',
      [recipient]
    );
    const recipientBiz = recipientBizRows[0];

    // NUBAN SETTLEMENT ENFORCEMENT:
    // If recipient has an anchored bank account, enforce destination check when buyer supplies a destination account
    if (!isCallerSeller && recipientBiz?.is_bank_verified && recipientBiz.verified_account_number) {
      const cleanAnchor = String(recipientBiz.verified_account_number).trim();
      if (destinationAccountNumber) {
        const cleanDest = String(destinationAccountNumber).trim();
        if (cleanDest !== cleanAnchor) {
          throw new AppError(
            `Unauthorized destination account number: "${cleanDest}". For your protection, funds must be transferred ONLY to the seller's verified beneficiary account (${recipientBiz.bank_name} - ${cleanAnchor}). Paying unauthorized accounts is strictly prohibited.`,
            400,
            'UNAUTHORIZED_DESTINATION_ACCOUNT'
          );
        }
      }
    }

    const finalDestBank = destinationBankName || recipientBiz?.bank_name || null;
    const finalDestAccount = destinationAccountNumber || recipientBiz?.verified_account_number || null;
    const finalDestName = destinationAccountName || recipientBiz?.verified_account_name || null;
    const isBeneficiaryConfirmed = Boolean(beneficiaryMatchConfirmed || (destinationAccountNumber && recipientBiz?.is_bank_verified));

    const paymentId = crypto.randomUUID();
    const expAmount = expectedAmount !== undefined ? Number(expectedAmount) : Number(reportedAmount);
    const repAmount = Number(reportedAmount);
    const effectivePaidAt = paidAt ? new Date(paidAt) : (transferTimestamp ? new Date(transferTimestamp) : new Date());
    const finalExtRef = (externalReference && String(externalReference).trim())
      || (referenceNo && String(referenceNo).trim())
      || `RCPT-${Date.now().toString().slice(-6)}`;

    // Only the Seller (recipient) may mark their own uploaded payment receipt as immediately confirmed received
    const shouldConfirmNow = Boolean(isCallerSeller && confirmImmediately);
    const initialStatus = shouldConfirmNow ? 'confirmed' : 'reported';
    const sellerDisplayName = recipientBiz?.name || 'Seller';
    const initialAttestation = shouldConfirmNow
      ? `I certify on behalf of ${sellerDisplayName} that ${repAmount} ${(currency || deal.currency).toUpperCase()} has been received and logged with receipt.`
      : null;

    const conn = await getConnection();
    try {
      await conn.beginTransaction();

      await conn.query(
        `INSERT INTO payment_records (
          id, deal_id, obligation_id, expected_amount, reported_amount,
          currency, payment_method, payment_type, installment_label,
          sending_institution, recipient_institution,
          destination_bank_name, destination_account_number, destination_account_name,
          beneficiary_match_confirmed, payer_business_id, recipient_business_id, recorded_by_business_id,
          reference_no, evidence_id, external_reference,
          status, paid_at, transfer_timestamp, reported_by_user_id,
          confirmed_by_user_id, confirmed_at, attestation_statement, notes, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${shouldConfirmNow ? 'NOW()' : 'NULL'}, ?, ?, NOW())`,
        [
          paymentId,
          dealId,
          obligationId || null,
          expAmount.toFixed(2),
          repAmount.toFixed(2),
          (currency || deal.currency).toUpperCase(),
          paymentMethod || 'bank_transfer',
          normalizedPaymentType,
          installmentLabel ? String(installmentLabel).trim().slice(0, 100) : null,
          sendingInstitution || null,
          recipientInstitution || null,
          finalDestBank,
          finalDestAccount,
          finalDestName,
          isBeneficiaryConfirmed,
          payer,
          recipient,
          businessId,
          referenceNo ? String(referenceNo).trim() : finalExtRef,
          evidenceId || null,
          finalExtRef,
          initialStatus,
          effectivePaidAt,
          effectivePaidAt,
          userId,
          shouldConfirmNow ? userId : null,
          initialAttestation,
          notes ? String(notes).trim() : null
        ]
      );

      if (shouldConfirmNow) {
        const [[sumRow]] = await conn.query(
          `SELECT COALESCE(SUM(reported_amount), 0) AS total_confirmed
           FROM payment_records
           WHERE deal_id = ? AND status = 'confirmed'`,
          [dealId]
        );
        if (Number(sumRow?.total_confirmed || 0) >= Number(deal.amount || 0)) {
          await conn.query(
            `UPDATE obligations
             SET status = 'completed', completion_date = COALESCE(completion_date, NOW()), updated_at = NOW()
             WHERE deal_id = ? AND type = 'payment' AND status != 'completed'`,
            [dealId]
          );
        }
      }

      await ActivityService.logEvent(
        dealId,
        userId,
        businessId,
        shouldConfirmNow ? 'payment.confirmed' : 'payment.reported',
        {
          payment_id: paymentId,
          reported_amount: repAmount,
          currency: (currency || deal.currency).toUpperCase(),
          payment_type: normalizedPaymentType,
          installment_label: installmentLabel || null,
          external_reference: finalExtRef,
          sending_institution: sendingInstitution,
          recipient_institution: recipientInstitution,
          payer_business_id: payer,
          recipient_business_id: recipient,
          recorded_by_business_id: businessId,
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
          const typeDesc = normalizedPaymentType === 'installment' ? 'an installment payment receipt' : 'a payment receipt';
          const actionMsg = `${actorName} logged ${typeDesc} of ${repAmount.toLocaleString()} ${currency || deal.currency} on your Digital Watchdog deal "${deal.title}". View details: ${dealUrl}`;
          SmsService.sendSms(recipientPhone, actionMsg).catch(() => {});
        }
      } catch (smsErr) {
        console.warn('[Payment Record SMS Error]:', smsErr.message);
      }

      return {
        id: paymentId,
        deal_id: dealId,
        obligation_id: obligationId || null,
        expected_amount: expAmount,
        reported_amount: repAmount,
        currency: (currency || deal.currency).toUpperCase(),
        payment_method: paymentMethod || 'bank_transfer',
        payment_type: normalizedPaymentType,
        installment_label: installmentLabel ? String(installmentLabel).trim().slice(0, 100) : null,
        sending_institution: sendingInstitution,
        recipient_institution: recipientInstitution,
        payer_business_id: payer,
        recipient_business_id: recipient,
        recorded_by_business_id: businessId,
        evidence_id: evidenceId || null,
        destination_bank_name: finalDestBank,
        destination_account_number: finalDestAccount,
        destination_account_name: finalDestName,
        beneficiary_match_confirmed: isBeneficiaryConfirmed,
        reference_no: referenceNo || finalExtRef,
        external_reference: finalExtRef,
        status: initialStatus,
        paid_at: effectivePaidAt.toISOString(),
        transfer_timestamp: effectivePaidAt.toISOString(),
        reported_by_user_id: userId,
        confirmed_by_user_id: shouldConfirmNow ? userId : null,
        notes: notes ? String(notes).trim() : null,
        created_at: new Date().toISOString()
      };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Update payment status:
   * - If Buyer recorded the payment, ONLY the Seller (recipient) can confirm or dispute it.
   * - If Seller recorded the payment proof, either the Seller (confirming receipt) or Buyer (acknowledging receipt) can confirm or dispute it.
   */
  static async updatePaymentStatus({ dealId, paymentId, businessId, userId, status, attestationStatement = null }) {
    if (!['acknowledged', 'confirmed', 'disputed'].includes(status)) {
      throw new AppError(
        "Invalid payment transition status. Allowed: 'acknowledged', 'confirmed', or 'disputed'",
        400,
        'INVALID_STATUS'
      );
    }

    const [payments] = await pool.query(
      'SELECT * FROM payment_records WHERE id = ? AND deal_id = ?',
      [paymentId, dealId]
    );

    if (payments.length === 0) {
      throw new AppError('Payment record not found on this deal', 404, 'PAYMENT_NOT_FOUND');
    }

    const payment = payments[0];
    const recordedByBiz = payment.recorded_by_business_id || payment.payer_business_id;
    const isSeller = payment.recipient_business_id === businessId;
    const isBuyer = payment.payer_business_id === businessId;
    const recordedBySeller = recordedByBiz === payment.recipient_business_id && payment.recipient_business_id !== payment.payer_business_id;

    // Anti-fraud check:
    // Buyer can NEVER self-confirm a payment they recorded themselves; ONLY the Seller confirms Buyer payments.
    // When Seller uploaded a receipt as pending, Seller can confirm it cleared OR Buyer can confirm/dispute it.
    if (!isSeller && !(isBuyer && recordedBySeller)) {
      throw new AppError(
        'Access denied: Only the recipient seller can confirm or dispute this payment proof.',
        403,
        'FORBIDDEN_PAYMENT_CONFIRMATION'
      );
    }

    const isConfirmed = status === 'confirmed';
    let legalStatement = attestationStatement;

    if (isConfirmed && !legalStatement) {
      const [bizRows] = await pool.query('SELECT name FROM businesses WHERE id = ?', [businessId]);
      const sellerName = bizRows[0]?.name || 'Supplier / Contractor';
      legalStatement = `I certify on behalf of ${sellerName} that ${payment.reported_amount} ${payment.currency} has irrevocably cleared into our designated bank account.`;
    }

    const conn = await getConnection();
    try {
      await conn.beginTransaction();

      // Row lock the payment record to prevent duplicate concurrent confirmations
      const [lockedPayment] = await conn.query('SELECT * FROM payment_records WHERE id = ? FOR UPDATE', [paymentId]);
      if (lockedPayment.length === 0) {
        throw new AppError('Payment record not found', 404, 'PAYMENT_NOT_FOUND');
      }

      await conn.query(
        `UPDATE payment_records
         SET status = ?,
             paid_at = COALESCE(paid_at, NOW()),
             confirmed_by_user_id = ?,
             confirmed_at = ${isConfirmed ? 'NOW()' : 'NULL'},
             attestation_statement = ?
         WHERE id = ?`,
        [status, isConfirmed ? userId : null, isConfirmed ? legalStatement : null, paymentId]
      );

      // Auto-complete payment obligations when full contractual amount is confirmed received
      if (isConfirmed) {
        const [[dealRow]] = await conn.query('SELECT amount FROM deals WHERE id = ?', [dealId]);
        const [[sumRow]] = await conn.query(
          `SELECT COALESCE(SUM(reported_amount), 0) AS total_confirmed
           FROM payment_records
           WHERE deal_id = ? AND status = 'confirmed'`,
          [dealId]
        );
        if (dealRow && Number(sumRow?.total_confirmed || 0) >= Number(dealRow.amount || 0)) {
          await conn.query(
            `UPDATE obligations
             SET status = 'completed', completion_date = COALESCE(completion_date, NOW()), updated_at = NOW()
             WHERE deal_id = ? AND type = 'payment' AND status != 'completed'`,
            [dealId]
          );
        }
      }

      const eventType = isConfirmed ? 'payment.confirmed' : (status === 'disputed' ? 'payment.disputed' : 'payment.acknowledged');
      await ActivityService.logEvent(
        dealId,
        userId,
        businessId,
        eventType,
        {
          payment_id: paymentId,
          previous_status: payment.status,
          new_status: status,
          amount: Number(payment.reported_amount),
          currency: payment.currency,
          external_reference: payment.external_reference || payment.reference_no,
          attestation_statement: legalStatement
        },
        conn
      );

      await conn.commit();

      try {
        const [dealRows] = await pool.query('SELECT * FROM deals WHERE id = ?', [dealId]);
        if (dealRows.length > 0) {
          const d = dealRows[0];
          const [bizUsers] = await pool.query(
            `SELECT b.id AS business_id, b.name, u.full_name, u.phone FROM businesses b
             LEFT JOIN business_members bm ON bm.business_id = b.id AND bm.role = 'owner'
             LEFT JOIN users u ON bm.user_id = u.id
             WHERE b.id IN (?, ?)`,
            [d.creator_business_id, d.counterparty_business_id]
          );
          const actorParty = bizUsers.find(b => b.business_id === businessId);
          const otherParty = bizUsers.find(b => b.business_id !== businessId);
          const actorName = SmsService.formatActorName(actorParty);
          const recipientPhone = otherParty?.phone || d.invited_phone;
          if (recipientPhone) {
            const statusLabel = status === 'confirmed' ? 'confirmed received' : (status === 'disputed' ? 'disputed' : status);
            const dealUrl = SmsService.buildPublicUrl(`/deals/${dealId}`);
            const actionMsg = `${actorName} marked the payment of ${payment.reported_amount} ${payment.currency} on your Digital Watchdog deal "${d.title}" as ${statusLabel}. View details: ${dealUrl}`;
            SmsService.sendSms(recipientPhone, actionMsg).catch(() => {});
          }
        }
      } catch (smsErr) {
        console.warn('[Payment Status SMS Error]:', smsErr.message);
      }

      // Re-evaluate trust score for both businesses
      if (isConfirmed) {
        await TrustRadarService.evaluateBusinessTrust(businessId);
        if (payment.payer_business_id) {
          await TrustRadarService.evaluateBusinessTrust(payment.payer_business_id);
        }
      }

      const [updated] = await pool.query('SELECT * FROM payment_records WHERE id = ?', [paymentId]);
      return updated[0];
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  /**
   * Return financial overview summary and payment records
   */
  static async getPaymentSummary(dealId) {
    const [deals] = await pool.query('SELECT * FROM deals WHERE id = ?', [dealId]);
    if (deals.length === 0) {
      throw new AppError('Deal not found', 404, 'DEAL_NOT_FOUND');
    }

    const deal = deals[0];
    const dealAmount = Number(deal.amount);

    const [payments] = await pool.query(
      `SELECT pr.*, 
        pb.name as payer_business_name, 
        rb.name as recipient_business_name,
        recb.name as recorded_by_business_name,
        ru.full_name as reported_by_user_name,
        cu.full_name as confirmed_by_user_name,
        e.file_name as evidence_file_name,
        e.mime_type as evidence_mime_type,
        e.file_size as evidence_file_size
       FROM payment_records pr
       LEFT JOIN businesses pb ON pr.payer_business_id = pb.id
       LEFT JOIN businesses rb ON pr.recipient_business_id = rb.id
       LEFT JOIN businesses recb ON pr.recorded_by_business_id = recb.id
       LEFT JOIN users ru ON pr.reported_by_user_id = ru.id
       LEFT JOIN users cu ON pr.confirmed_by_user_id = cu.id
       LEFT JOIN evidence_records e ON pr.evidence_id = e.id
       WHERE pr.deal_id = ?
       ORDER BY pr.created_at DESC`,
      [dealId]
    );

    let totalReported = 0;
    let totalConfirmed = 0;
    let pendingConfirmationCount = 0;

    for (const p of payments) {
      const amt = Number(p.reported_amount);
      if (p.status === 'confirmed') {
        totalConfirmed += amt;
      } else if (p.status === 'reported') {
        totalReported += amt;
        pendingConfirmationCount++;
      }
    }

    const remainingToReport = Math.max(0, dealAmount - (totalConfirmed + totalReported));
    const unreconciledBalance = Math.max(0, dealAmount - totalConfirmed);

    return {
      deal_id: dealId,
      deal_amount: dealAmount,
      total_agreed_amount: dealAmount,
      currency: deal.currency,
      total_confirmed: totalConfirmed,
      total_reported_pending: totalReported,
      remaining_unfunded: remainingToReport,
      unreconciled_balance: unreconciledBalance,
      outstanding_balance: unreconciledBalance,
      is_fully_reconciled: unreconciledBalance === 0,
      pending_confirmation_count: pendingConfirmationCount,
      payments
    };
  }
}

export default PaymentService;
