/**
 * Watchdog Payment Attestation Controller
 * NOTE: Watchdog is NOT a payment gateway, escrow service, or funds custodian.
 * Watchdog does not hold money, process credit cards, or check bank transactions.
 * This controller records mutual bilateral payment attestations (buyer logs direct transfer
 * proof; seller confirms receipt) for permanent timeline accountability.
 */
import PaymentService from '../services/paymentService.js';
import LocationService from '../services/locationService.js';
import { sendSuccess } from '../utils/response.js';

export async function recordPayment(req, res, next) {
  try {
    const { dealId } = req.params;
    const {
      expected_amount,
      reported_amount,
      amount,
      currency,
      reference_no,
      evidence_id,
      evidenceId,
      paid_at,
      payment_method,
      paymentMethod,
      payment_type,
      paymentType,
      installment_label,
      installmentLabel,
      confirm_immediately,
      confirmImmediately,
      external_reference,
      externalReference,
      transfer_timestamp,
      transferTimestamp,
      destination_bank_name,
      destinationBankName,
      destination_account_number,
      destinationAccountNumber,
      destination_account_name,
      destinationAccountName,
      beneficiary_match_confirmed,
      beneficiaryMatchConfirmed,
      obligation_id,
      notes,
      payer_notes,
      payer_business_id,
      recipient_business_id
    } = req.body;

    const result = await PaymentService.recordPayment({
      dealId,
      businessId: req.businessId,
      userId: req.userId,
      expectedAmount: expected_amount,
      reportedAmount: reported_amount !== undefined ? reported_amount : amount,
      currency,
      referenceNo: reference_no,
      externalReference: external_reference || externalReference || null,
      paymentMethod: payment_method || paymentMethod || 'bank_transfer',
      paymentType: payment_type || paymentType || 'full',
      installmentLabel: installment_label || installmentLabel || null,
      confirmImmediately: Boolean(confirm_immediately || confirmImmediately),
      transferTimestamp: transfer_timestamp || transferTimestamp || null,
      destinationBankName: destination_bank_name || destinationBankName || null,
      destinationAccountNumber: destination_account_number || destinationAccountNumber || null,
      destinationAccountName: destination_account_name || destinationAccountName || null,
      beneficiaryMatchConfirmed: Boolean(beneficiary_match_confirmed || beneficiaryMatchConfirmed),
      evidenceId: evidence_id || evidenceId || null,
      paidAt: paid_at,
      obligationId: obligation_id,
      notes: notes || payer_notes || null,
      payerBusinessId: payer_business_id,
      recipientBusinessId: recipient_business_id
    });

    await LocationService.captureOptionalMilestoneFromBody(req, { dealId, eventType: 'payment_recorded' });

    return sendSuccess(res, result, 201);
  } catch (error) {
    next(error);
  }
}

export async function updatePaymentStatus(req, res, next) {
  try {
    const { dealId, paymentId } = req.params;
    const { status, attestation_statement, confirmation_notes } = req.body;

    const result = await PaymentService.updatePaymentStatus({
      dealId,
      paymentId,
      businessId: req.businessId,
      userId: req.userId,
      status,
      attestationStatement: attestation_statement || confirmation_notes || null
    });

    await LocationService.captureOptionalMilestoneFromBody(req, { dealId, eventType: 'payment_confirmed' });

    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

export async function getPaymentSummary(req, res, next) {
  try {
    const { dealId } = req.params;
    const summary = await PaymentService.getPaymentSummary(dealId);
    return sendSuccess(res, { financial_summary: summary, ...summary });
  } catch (error) {
    next(error);
  }
}
