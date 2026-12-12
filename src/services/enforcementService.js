import crypto from 'crypto';
import pool, { getConnection } from '../config/db.js';
import { AppError } from '../utils/response.js';
import ActivityService from './activityService.js';

export class EnforcementService {
  /**
   * Initiate the formal 7-Day Cure Period upon a documented covenant breach.
   * Gives the counterparty a strict statutory window to fulfill delivery or refund the buyer.
   */
  static async initiateCurePeriod({ dealId, businessId, userId, reason, obligationId = null }) {
    if (!reason || reason.trim().length < 5) {
      throw new AppError('A clear, factual reason for the covenant breach is required', 400, 'INVALID_REASON');
    }

    const [deals] = await pool.query('SELECT * FROM deals WHERE id = ?', [dealId]);
    if (deals.length === 0) {
      throw new AppError('Deal record not found', 404, 'DEAL_NOT_FOUND');
    }
    const deal = deals[0];

    // Determine the accused defaulting party (the other business in the deal)
    const defaultingBusinessId = (businessId === deal.creator_business_id) 
      ? deal.counterparty_business_id 
      : deal.creator_business_id;

    if (!defaultingBusinessId) {
      throw new AppError('Cannot initiate cure period: counterparty business is not established', 400, 'NO_COUNTERPARTY');
    }

    const cureDeadline = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // exactly 7 days
    const reportedAt = new Date();

    const conn = await getConnection();
    try {
      await conn.beginTransaction();

      // 1. Update deal cure state
      await conn.query(
        `UPDATE deals 
         SET cure_status = 'cure_period_active',
             cure_deadline = ?,
             breach_reported_at = ?,
             breach_reason = ?,
             status = 'disputed'
         WHERE id = ?`,
        [cureDeadline, reportedAt, reason.trim(), dealId]
      );

      // 2. Put defaulting business under cure review
      await conn.query(
        `UPDATE businesses 
         SET reputation_status = 'under_cure_review'
         WHERE id = ?`,
        [defaultingBusinessId]
      );

      // 3. If tied to an obligation, mark obligation disputed
      if (obligationId) {
        await conn.query(
          `UPDATE obligations SET status = 'disputed' WHERE id = ? AND deal_id = ?`,
          [obligationId, dealId]
        );
      }

      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    // 4. Log activity audit event
    await ActivityService.logEvent(
      dealId,
      userId,
      businessId,
      'deal.cure_period_started',
      {
        reason: reason.trim(),
        cure_deadline: cureDeadline.toISOString(),
        counterparty_business_id: defaultingBusinessId,
        days_allocated: 7
      }
    );

    return {
      deal_id: dealId,
      cure_status: 'cure_period_active',
      cure_deadline: cureDeadline,
      breach_reported_at: reportedAt,
      breach_reason: reason.trim(),
      defaulting_business_id: defaultingBusinessId,
      message: '7-day resolution notice logged on the deal timeline and sent to the counterparty.'
    };
  }

  /**
   * Resolve / Cure the breach before countdown expiration (e.g. vendor refunds buyer or delivers proof)
   */
  static async resolveCure({ dealId, businessId, userId, resolutionNotes = '' }) {
    const [deals] = await pool.query('SELECT * FROM deals WHERE id = ?', [dealId]);
    if (deals.length === 0) {
      throw new AppError('Deal record not found', 404, 'DEAL_NOT_FOUND');
    }
    const deal = deals[0];

    const conn = await getConnection();
    try {
      await conn.beginTransaction();

      await conn.query(
        `UPDATE deals 
         SET cure_status = 'cured',
             status = 'active'
         WHERE id = ?`,
        [dealId]
      );

      // Restore reputation status of business if it was under review
      const otherBusinessId = (businessId === deal.creator_business_id) 
        ? deal.counterparty_business_id 
        : deal.creator_business_id;

      if (otherBusinessId) {
        await conn.query(
          `UPDATE businesses 
           SET reputation_status = 'good_standing'
           WHERE id = ? AND reputation_status = 'under_cure_review'`,
          [otherBusinessId]
        );
      }

      await conn.commit();
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }

    await ActivityService.logEvent(
      dealId,
      userId,
      businessId,
      'deal.cure_period_resolved',
      {
        notes: resolutionNotes,
        resolved_at: new Date().toISOString()
      }
    );

    return {
      deal_id: dealId,
      cure_status: 'cured',
      message: 'Resolution notice closed and deal standing restored.'
    };
  }

  /**
   * Generate a neutral, factual SHA-256 Sealed Evidence Packet for independent legal or regulatory use.
   * LEGAL SAFEGUARD: Watchdog does NOT adjudicate guilt, fabricate statutory docket filings, accuse users of criminal offenses,
   * or publish unverified defamatory blacklist entries without a final court order.
   */
  static async escalateToBlacklistAndDossier({ dealId, businessId, userId }) {
    const [deals] = await pool.query('SELECT * FROM deals WHERE id = ?', [dealId]);
    if (deals.length === 0) {
      throw new AppError('Deal record not found', 404, 'DEAL_NOT_FOUND');
    }
    const deal = deals[0];

    const counterpartyBusinessId = (businessId === deal.creator_business_id)
      ? deal.counterparty_business_id
      : deal.creator_business_id;

    if (!counterpartyBusinessId) {
      throw new AppError('Cannot compile evidence packet: counterparty business reference missing', 400, 'NO_COUNTERPARTY');
    }

    const [counterpartyRows] = await pool.query('SELECT id, name, rc_number, entity_type FROM businesses WHERE id = ?', [counterpartyBusinessId]);
    const counterpartyBiz = counterpartyRows[0] || {};

    const [requestorRows] = await pool.query('SELECT id, name, rc_number FROM businesses WHERE id = ?', [businessId]);
    const requestorBiz = requestorRows[0] || {};

    const [versionRows] = await pool.query(
      'SELECT terms_text, version_number, created_at FROM agreement_versions WHERE deal_id = ? ORDER BY version_number DESC LIMIT 1',
      [dealId]
    );
    const agreementVersion = versionRows[0] || {};

    const [auditRows] = await pool.query(
      'SELECT event_type, created_at, log_hash FROM activity_logs WHERE deal_id = ? ORDER BY created_at ASC',
      [dealId]
    );

    // Strictly internal Watchdog evidence packet reference (NEVER a fabricated government/FCCPC docket number)
    const packetRef = `WD-EVIDENCE-${new Date().getFullYear()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;

    const dossierPayload = {
      packet_reference: packetRef,
      document_type: 'WATCHDOG_NEUTRAL_EVIDENCE_PACKET',
      legal_disclaimer:
        'Digital Watchdog (Univasos) is an independent, non-custodial electronic recordkeeping platform. ' +
        'Watchdog has not adjudicated liability, verified criminal allegations, or filed this record with any court or government agency. ' +
        'This packet reproduces factual, timestamped user submissions and SHA-256 audit hashes as recorded on the platform for independent review by the parties, legal counsel, mediator, arbitrator, or competent court.',
      requesting_party: {
        business_id: businessId,
        business_name: requestorBiz.name || 'Requesting Participant',
        rc_number: requestorBiz.rc_number || null,
        requested_by_user_id: userId
      },
      other_party: {
        business_id: counterpartyBusinessId,
        business_name: counterpartyBiz.name || 'Counterparty Participant',
        rc_number: counterpartyBiz.rc_number || null,
        entity_type: counterpartyBiz.entity_type || 'individual'
      },
      deal_record: {
        deal_id: dealId,
        reference_no: deal.reference_no,
        title: deal.title,
        amount: Number(deal.amount),
        currency: deal.currency || 'NGN',
        status: deal.status,
        agreement_version: agreementVersion.version_number || 1,
        terms_sha256: agreementVersion.terms_text
          ? crypto.createHash('sha256').update(agreementVersion.terms_text).digest('hex')
          : null,
        reported_issue_summary: deal.breach_reason || null,
        reported_at: deal.breach_reported_at || null
      },
      audit_chain_summary: {
        total_events: auditRows.length,
        latest_log_hash: auditRows.length > 0 ? auditRows[auditRows.length - 1].log_hash : null
      },
      evidence_trail_hash: null,
      generated_at: new Date().toISOString()
    };

    const dossierHash = crypto.createHash('sha256').update(JSON.stringify(dossierPayload)).digest('hex');
    dossierPayload.evidence_trail_hash = dossierHash;

    await pool.query(
      `UPDATE deals
       SET regulatory_dossier_hash = ?,
           regulatory_dossier_json = ?,
           updated_at = NOW()
       WHERE id = ?`,
      [dossierHash, JSON.stringify(dossierPayload), dealId]
    );

    await ActivityService.logEvent(
      dealId,
      userId,
      businessId,
      'evidence.packet_generated',
      {
        packet_reference: packetRef,
        dossier_hash: dossierHash
      }
    );

    return {
      success: true,
      packet_reference: packetRef,
      dossier_hash: dossierHash,
      dossier: dossierPayload,
      message: 'Factual SHA-256 Sealed Evidence Packet generated for your independent legal or dispute review.'
    };
  }

  /**
   * Retrieve the complete regulatory dossier packet for a deal
   */
  static async getRegulatoryDossier(dealId) {
    const [deals] = await pool.query(
      'SELECT id, reference_no, title, cure_status, regulatory_dossier_hash, regulatory_dossier_json FROM deals WHERE id = ?',
      [dealId]
    );

    if (deals.length === 0) {
      throw new AppError('Deal not found', 404, 'DEAL_NOT_FOUND');
    }

    const deal = deals[0];
    if (!deal.regulatory_dossier_json) {
      throw new AppError('No regulatory dossier has been generated for this deal yet', 404, 'DOSSIER_NOT_GENERATED');
    }

    let dossier = deal.regulatory_dossier_json;
    if (typeof dossier === 'string') {
      try {
        dossier = JSON.parse(dossier);
      } catch (e) {
        // preserve as-is
      }
    }

    return {
      deal_id: deal.id,
      deal_reference: deal.reference_no,
      dossier_hash: deal.regulatory_dossier_hash,
      dossier
    };
  }
}

export default EnforcementService;
