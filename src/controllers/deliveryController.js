import DeliveryService from '../services/deliveryService.js';
import LocationService from '../services/locationService.js';
import { sendSuccess } from '../utils/response.js';

export async function recordDelivery(req, res, next) {
  try {
    const { dealId } = req.params;
    const {
      items_json,
      items,
      dispatch_date,
      delivery_reference,
      tracking_ref,
      carrier,
      evidence_id,
      evidenceId,
      obligation_id,
      notes
    } = req.body;

    const combinedNotes = carrier
      ? (notes ? `Carrier: ${carrier} | ${notes}` : `Carrier: ${carrier}`)
      : notes;

    const result = await DeliveryService.recordDelivery({
      dealId,
      businessId: req.businessId,
      userId: req.userId,
      items: items_json || items || [],
      dispatchDate: dispatch_date,
      deliveryReference: delivery_reference || tracking_ref || null,
      obligationId: obligation_id,
      evidenceId: evidence_id || evidenceId || null,
      notes: combinedNotes
    });

    await LocationService.captureOptionalMilestoneFromBody(req, { dealId, eventType: 'delivery_recorded' });

    return sendSuccess(res, result, 201);
  } catch (error) {
    next(error);
  }
}

export async function updateDeliveryStatus(req, res, next) {
  try {
    const { dealId, deliveryId } = req.params;
    const { status, notes, discrepancy_notes } = req.body;

    const result = await DeliveryService.updateDeliveryStatus({
      dealId,
      deliveryId,
      businessId: req.businessId,
      userId: req.userId,
      status,
      notes: discrepancy_notes || notes
    });

    await LocationService.captureOptionalMilestoneFromBody(req, { dealId, eventType: 'delivery_confirmed' });

    return sendSuccess(res, result);
  } catch (error) {
    next(error);
  }
}

export async function listDeliveries(req, res, next) {
  try {
    const { dealId } = req.params;
    const deliveries = await DeliveryService.listDeliveries(dealId);
    return sendSuccess(res, { count: deliveries.length, deliveries });
  } catch (error) {
    next(error);
  }
}
