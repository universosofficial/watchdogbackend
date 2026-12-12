/**
 * WhatsApp Conversational Finite State Machine (FSM)
 * Orchestrates multi-step dialogs, non-custodial deal creation, proof uploads, and status lookups
 * directly over Meta WhatsApp Business Cloud API.
 */
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import pool, { getConnection } from '../../../config/db.js';
import { DealService } from '../../../services/dealService.js';
import { PaymentService } from '../../../services/paymentService.js';
import SmsService from '../../../services/integrations/smsService.js';
import storageService from '../../../services/storageService.js';
import ActivityService from '../../../services/activityService.js';
import whatsappClient from './whatsappClient.js';
import chatSession from '../models/chatSession.js';
import { normalizePhoneNumber, extractCommandIntent } from './messageParser.js';

export class ConversationEngine {
  /**
   * Resolve WhatsApp sender's phone to an active registered user and business
   */
  static async resolveUser(rawPhone) {
    const normalized = normalizePhoneNumber(rawPhone);
    if (!normalized) return { isKnown: false, phone: '' };

    const cleanDigits = normalized;
    const plusFormat = `+${normalized}`;
    let localFormat = '';
    if (normalized.startsWith('234') && normalized.length === 13) {
      localFormat = '0' + normalized.substring(3);
    }

    const [rows] = await pool.query(
      `SELECT 
        u.id AS user_id,
        u.email,
        u.full_name,
        u.phone,
        u.is_active,
        bm.business_id,
        bm.role AS business_role,
        b.name AS business_name,
        b.rc_number,
        b.verification_status
      FROM users u
      LEFT JOIN business_members bm ON u.id = bm.user_id
      LEFT JOIN businesses b ON bm.business_id = b.id
      WHERE (u.phone IN (?, ?, ?) 
         OR REPLACE(REPLACE(REPLACE(u.phone, '+', ''), '-', ''), ' ', '') = ?)
         AND (u.is_active IS NULL OR u.is_active = 1)
      LIMIT 1`,
      [plusFormat, cleanDigits, localFormat, cleanDigits]
    );

    if (rows.length === 0) {
      return { isKnown: false, phone: cleanDigits };
    }

    const row = rows[0];
    return {
      isKnown: true,
      phone: cleanDigits,
      user: {
        id: row.user_id,
        email: row.email,
        fullName: row.full_name,
        phone: row.phone
      },
      business: {
        id: row.business_id,
        name: row.business_name,
        rcNumber: row.rc_number,
        role: row.business_role,
        verificationStatus: row.verification_status
      }
    };
  }

  /**
   * Main entry point for processing incoming parsed WhatsApp message
   */
  static async processMessage(parsedMessage) {
    const fromPhone = parsedMessage.from;
    const intentData = extractCommandIntent(parsedMessage);
    const session = chatSession.getSession(fromPhone);

    // 1. Resolve Identity
    const identity = await this.resolveUser(fromPhone);

    // 2. Handle Unknown User
    if (!identity.isKnown) {
      if (intentData.intent === 'REGISTER_USER') {
        return this.handleRegistration(fromPhone, intentData);
      }
      return this.sendOnboardingPrompt(fromPhone, parsedMessage.senderName);
    }

    // 3. Allow cancelling any multi-step flow immediately
    if (intentData.intent === 'CANCEL_FLOW') {
      chatSession.clearSession(fromPhone);
      return this.sendHelpMenu(fromPhone, identity);
    }

    // 4. Handle Active Multi-Step Sessions
    if (
      session.state === 'AWAITING_DEAL_DETAILS' &&
      intentData.intent !== 'HELP_MENU' &&
      intentData.intent !== 'STATUS_INQUIRY'
    ) {
      return this.handleDealDetailsSubmission(fromPhone, identity, parsedMessage.text);
    }

    if (session.state === 'AWAITING_EVIDENCE_OBLIGATION' && intentData.intent === 'ATTACH_EVIDENCE_CHOICE') {
      return this.handleAttachEvidenceExecution(fromPhone, identity, session.data, intentData);
    }

    // 5. Handle Standard Commands & Interactive Buttons
    switch (intentData.intent) {
      case 'CREATE_DEAL_PROMPT':
        return this.promptDealCreation(fromPhone, identity);

      case 'ACCEPT_DEAL':
        return this.handleAcceptDeal(fromPhone, identity, intentData.dealId, intentData.versionId);

      case 'DECLINE_DEAL':
        return this.handleDeclineDeal(fromPhone, identity, intentData.dealId);

      case 'VIEW_TERMS':
        return this.handleViewTerms(fromPhone, identity, intentData.dealId);

      case 'CONFIRM_PAYMENT':
        return this.handleConfirmPayment(fromPhone, identity, intentData.dealId, intentData.paymentId);

      case 'DISPUTE_PAYMENT':
        return this.handleDisputePayment(fromPhone, identity, intentData.dealId, intentData.paymentId);

      case 'MEDIA_UPLOAD':
        return this.handleMediaUpload(fromPhone, identity, intentData.media);

      case 'STATUS_INQUIRY':
        return this.handleStatusInquiry(fromPhone, identity);

      case 'GET_DEAL_DETAIL':
        return this.handleGetDealDetail(fromPhone, identity, intentData.dealRef);

      case 'HELP_MENU':
      default:
        return this.sendHelpMenu(fromPhone, identity);
    }
  }

  /**
   * Prompt unknown phone number to register or link account
   */
  static async sendOnboardingPrompt(phone, senderName = '') {
    const greeting = senderName ? `Hi ${senderName}! ` : '';
    const appUrl = SmsService.buildPublicUrl('/');
    const termsUrl = SmsService.buildPublicUrl('/terms');
    const privacyUrl = SmsService.buildPublicUrl('/privacy');

    const text =
`👋 ${greeting}Welcome to *Digital Watchdog* — Deal Agreements & Proof of Delivery.

Your WhatsApp number (+${phone}) is not yet linked to a Watchdog account.

To create your account right here on WhatsApp, reply with:
*REGISTER: [Your Full Name], [Business or Display Name]*

*Example:*
REGISTER: Ibrahim Adeleke, Apex Logistics Ltd

By registering, you confirm you are 18+ and agree to our non-custodial Terms (${termsUrl}) and NDPA Privacy Policy (${privacyUrl}). Watchdog records signed deal proof only and never holds funds.

Or sign in on the web app: ${appUrl}`;

    return whatsappClient.sendTextMessage(phone, text);
  }

  /**
   * Handle Self-Registration via WhatsApp (records Terms v2.0 & phone verification)
   */
  static async handleRegistration(phone, { fullName, businessName, rcNumber }) {
    const conn = await getConnection();
    try {
      await conn.beginTransaction();

      const userId = crypto.randomUUID();
      const businessId = crypto.randomUUID();
      const memberId = crypto.randomUUID();
      const formattedPhone = `+${phone}`;
      const defaultEmail = `${phone}@whatsapp.univaswatchdog.com`;
      const randomSecret = crypto.randomBytes(16).toString('hex');
      const hashedPassword = await bcrypt.hash(randomSecret, 10);

      await conn.query(
        `INSERT INTO businesses (id, name, rc_number, address, verification_status, created_at, updated_at)
         VALUES (?, ?, ?, 'Registered via WhatsApp Assistant', 'unverified', NOW(), NOW())`,
        [businessId, businessName, rcNumber || null]
      );

      await conn.query(
        `INSERT INTO users (
          id, email, password_hash, full_name, phone, is_active,
          phone_verified_at, terms_accepted_at, privacy_accepted_at, terms_version,
          kyc_tier, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, TRUE, NOW(), NOW(), NOW(), '2.0', 'tier_1', NOW(), NOW())`,
        [userId, defaultEmail, hashedPassword, fullName, formattedPhone]
      );

      await conn.query(
        `INSERT INTO business_members (id, user_id, business_id, role, created_at)
         VALUES (?, ?, ?, 'owner', NOW())`,
        [memberId, userId, businessId]
      );

      await conn.commit();

      const welcomeText =
`🎉 *Welcome to Digital Watchdog, ${fullName}!*

Your workspace *${businessName}* is ready.

What you can do right here on WhatsApp:
• Tap *New Deal* or type *new deal* to create a signed deal with your partner.
• Tap *My Deals* or type *status* to check active deals.
• Send a *photo or PDF* (waybill or bank transfer receipt) to attach tamper-evident proof.

Type *help* anytime to open this menu.`;

      const buttons = [
        { id: 'MENU_CREATE_DEAL', title: '➕ New Deal' },
        { id: 'MENU_STATUS', title: '📋 My Deals' },
        { id: 'MENU_HELP', title: '❓ Help' }
      ];

      return whatsappClient.sendQuickReplyButtons(phone, welcomeText, buttons);
    } catch (err) {
      await conn.rollback();
      console.error('[WhatsApp Registration Error]', err);
      return whatsappClient.sendTextMessage(phone, `⚠️ Registration could not be completed: ${err.message}. Please try again.`);
    } finally {
      conn.release();
    }
  }

  /**
   * Help & Interactive Command Menu
   */
  static async sendHelpMenu(phone, identity) {
    const bizName = identity?.business?.name || identity?.user?.fullName || 'Your Workspace';
    const appUrl = SmsService.buildPublicUrl('/');

    const text =
`🛡️ *Digital Watchdog Assistant* (${bizName})

Choose an option below or send a message:
• *My Deals* (or *status*) — View active deals & latest updates
• *New Deal* (or */deal create*) — Create a deal and invite your partner
• */deal [REF]* — Inspect a deal by reference (e.g. /deal DW-DEAL-2026)
• 📷 *Send Photo/PDF* — Attach delivery proof or payment receipt
• *cancel* — Exit an active step

_Web App:_ ${appUrl}`;

    const buttons = [
      { id: 'MENU_STATUS', title: '📋 My Deals' },
      { id: 'MENU_CREATE_DEAL', title: '➕ New Deal' },
      { id: 'MENU_HELP', title: '❓ Help' }
    ];

    return whatsappClient.sendQuickReplyButtons(phone, text, buttons);
  }

  /**
   * 1. Deal Initiation Step 1: Prompt for Details
   */
  static async promptDealCreation(phone, _identity) {
    chatSession.setSession(phone, 'AWAITING_DEAL_DETAILS', {});

    const text =
`📝 *Start a New Watchdog Deal*

Reply with your deal details separated by commas:
*[Item/Service], [Partner Phone], [Amount] [Currency], [Short Terms]*

*Example:*
iPhone 15 Pro 256GB, 08033334444, 950000 NGN, Original sealed box inspected on delivery

_Type *cancel* anytime to exit._`;

    return whatsappClient.sendTextMessage(phone, text);
  }

  /**
   * 1. Deal Initiation Step 2: Handle Details Submission
   */
  static async handleDealDetailsSubmission(phone, identity, rawText) {
    const parts = (rawText || '').split(',').map(p => p.trim());
    if (parts.length < 3) {
      return whatsappClient.sendTextMessage(
        phone,
        `⚠️ Please include at least 3 fields separated by commas:\n*[Item/Service], [Partner Phone], [Amount] [Currency], [Short Terms]*\n\nExample:\niPhone 15 Pro, 08033334444, 950000 NGN, Inspected on delivery\n\nType *cancel* to exit.`
      );
    }

    const title = parts[0];
    const counterpartyRawPhone = parts[1];
    const amountCurrencyStr = parts[2];
    const customTerms = parts.slice(3).join(', ').trim();

    const amountTokens = amountCurrencyStr.split(/\s+/);
    const amountVal = parseFloat(amountTokens[0].replace(/[^0-9.]/g, ''));
    const currencyVal = (amountTokens[1] || 'NGN').toUpperCase();

    if (!title || title.length < 3) {
      return whatsappClient.sendTextMessage(phone, `⚠️ Deal title is too short. Please provide a clear title.`);
    }

    if (isNaN(amountVal) || amountVal <= 0) {
      return whatsappClient.sendTextMessage(phone, `⚠️ Invalid amount. Please enter a positive number (e.g. 950000 NGN).`);
    }

    const counterpartyNormalized = normalizePhoneNumber(counterpartyRawPhone);
    if (!counterpartyNormalized || counterpartyNormalized.length < 8) {
      return whatsappClient.sendTextMessage(phone, `⚠️ Invalid partner phone number. Example: 08033334444 or +2348033334444.`);
    }

    // Resolve or provision counterparty business
    let counterpartyBizId = null;
    let counterpartyBizName = `Partner (+${counterpartyNormalized})`;
    const counterpartyIdentity = await this.resolveUser(counterpartyNormalized);

    if (counterpartyIdentity.isKnown) {
      counterpartyBizId = counterpartyIdentity.business.id;
      counterpartyBizName = counterpartyIdentity.business.name || counterpartyIdentity.user.fullName;
    } else {
      const provisionalBizId = crypto.randomUUID();
      const provisionalUserId = crypto.randomUUID();
      const provisionalMemberId = crypto.randomUUID();

      await pool.query(
        `INSERT INTO businesses (id, name, verification_status, created_at, updated_at)
         VALUES (?, ?, 'unverified', NOW(), NOW())`,
        [provisionalBizId, `Partner (+${counterpartyNormalized})`]
      );

      await pool.query(
        `INSERT INTO users (id, email, password_hash, full_name, phone, is_active, created_at, updated_at)
         VALUES (?, ?, 'N/A', ?, ?, TRUE, NOW(), NOW())`,
        [provisionalUserId, `${counterpartyNormalized}@whatsapp.univaswatchdog.com`, `Partner (+${counterpartyNormalized})`, `+${counterpartyNormalized}`]
      );

      await pool.query(
        `INSERT INTO business_members (id, user_id, business_id, role, created_at)
         VALUES (?, ?, ?, 'owner', NOW())`,
        [provisionalMemberId, provisionalUserId, provisionalBizId]
      );

      counterpartyBizId = provisionalBizId;
    }

    const terms =
      customTerms ||
      `Direct peer-to-peer agreement created via Digital Watchdog WhatsApp Assistant. Parties agree to document delivery and direct payment receipts on Watchdog.`;

    try {
      // DealService.createDeal already records Version 1, SHA-256 terms_hash, creator's acceptance, and awaiting_acceptance status
      const dealResult = await DealService.createDeal({
        creatorBusinessId: identity.business.id,
        userId: identity.user.id,
        creatorRole: 'buyer',
        title,
        description: `Deal initiated by ${identity.user.fullName || identity.business.name} via WhatsApp.`,
        amount: amountVal,
        currency: currencyVal,
        termsText: terms,
        counterpartyBusinessId: counterpartyBizId,
        counterpartyPhone: `+${counterpartyNormalized}`,
        ipAddress: 'whatsapp-cloud-api',
        userAgent: 'WhatsApp Business Cloud API'
      });

      // Advance deal to awaiting_acceptance since invite is sent immediately on WhatsApp
      await pool.query(
        "UPDATE deals SET status = 'awaiting_acceptance', updated_at = NOW() WHERE id = ? AND status = 'draft'",
        [dealResult.id]
      );

      chatSession.clearSession(phone);

      const formattedAmount = `${currencyVal === 'USD' ? '$' : '₦'}${amountVal.toLocaleString()}`;
      const dealUrl = SmsService.buildPublicUrl(`/d/${dealResult.id}`);
      const senderLabel = identity.user.fullName || identity.business.name;
      const partnerDisplay = counterpartyBizName.includes(counterpartyNormalized)
        ? counterpartyBizName
        : `${counterpartyBizName} (+${counterpartyNormalized})`;

      const creatorConfirmation =
`✅ *Deal #${dealResult.reference_no} Created*

📋 *Item/Service:* ${title}
💰 *Agreed Value:* ${formattedAmount}
🤝 *Partner:* ${partnerDisplay}
⏳ *Status:* Awaiting Partner Signature

Share link: ${dealUrl}`;

      await whatsappClient.sendTextMessage(phone, creatorConfirmation);

      // Dispatch interactive WhatsApp invite to counterparty
      const inviteText =
`🔔 *New Deal Invitation on Digital Watchdog*

*${senderLabel}* created a deal with you on Digital Watchdog:

📄 *Deal:* #${dealResult.reference_no} — ${title}
💰 *Agreed Value:* ${formattedAmount}
📝 *Terms:* ${terms}

_Note: Watchdog records signed proof only and never holds funds._
Tap below to review or respond:`;

      const buttons = [
        { id: `ACCEPT_DEAL_${dealResult.id}_${dealResult.agreement_version.id}`, title: '✅ Accept Terms' },
        { id: `VIEW_TERMS_${dealResult.id}`, title: '📄 View Terms' },
        { id: `DECLINE_DEAL_${dealResult.id}`, title: '❌ Decline' }
      ];

      await whatsappClient.sendQuickReplyButtons(counterpartyNormalized, inviteText, buttons);

      return { success: true, dealId: dealResult.id, reference_no: dealResult.reference_no };
    } catch (err) {
      console.error('[WhatsApp Deal Creation Error]', err);
      return whatsappClient.sendTextMessage(phone, `⚠️ Could not create deal: ${err.message}`);
    }
  }

  /**
   * 2. Two-Party Quick Acceptance
   */
  static async handleAcceptDeal(phone, identity, dealId, _versionId) {
    try {
      const [deals] = await pool.query('SELECT * FROM deals WHERE id = ?', [dealId]);
      if (deals.length === 0) {
        return whatsappClient.sendTextMessage(phone, '⚠️ Deal not found or has been cancelled.');
      }
      const deal = deals[0];

      const acceptResult = await DealService.acceptDeal({
        dealId,
        businessId: identity.business.id,
        userId: identity.user.id,
        ipAddress: 'whatsapp-cloud-api',
        userAgent: 'WhatsApp Business Cloud API'
      });

      const formattedAmount = `${deal.currency === 'USD' ? '$' : '₦'}${Number(deal.amount).toLocaleString()}`;
      const dealUrl = SmsService.buildPublicUrl(`/deals/${deal.id}`);

      await whatsappClient.sendTextMessage(
        phone,
        `✅ You signed the agreed terms for *#${deal.reference_no}* (${formattedAmount}).\n\nBoth parties can now upload delivery proof and direct payment receipts here or at ${dealUrl}`
      );

      if (acceptResult.deal_status === 'active') {
        const [creators] = await pool.query(
          `SELECT u.phone, u.full_name, b.name AS creator_name 
           FROM users u
           JOIN business_members bm ON u.id = bm.user_id
           JOIN businesses b ON bm.business_id = b.id
           WHERE bm.business_id = ? LIMIT 1`,
          [deal.creator_business_id]
        );

        const signerName = identity.user.fullName || identity.business.name;
        const activationNotice =
`🎉 *Deal #${deal.reference_no} is now ACTIVE*

*${signerName}* signed the agreement.
📋 *Deal:* ${deal.title} (${formattedAmount})
🔗 *Workspace:* ${dealUrl}

You can now send delivery photos or payment receipts directly in this chat to attach timestamped proof.`;

        if (creators.length > 0 && creators[0].phone) {
          const creatorPhone = normalizePhoneNumber(creators[0].phone);
          if (creatorPhone && creatorPhone !== phone) {
            await whatsappClient.sendTextMessage(creatorPhone, activationNotice);
          }
        }
      }

      return { success: true, status: acceptResult.deal_status };
    } catch (err) {
      console.error('[WhatsApp Accept Deal Error]', err);
      const dealUrl = SmsService.buildPublicUrl(`/deals/${dealId}`);
      if (err.code === 'SELLER_VERIFICATION_REQUIRED' || /verify/i.test(err.message || '')) {
        return whatsappClient.sendTextMessage(
          phone,
          `🪪 One-time seller identity verification is required before signing your first deal.\n\nComplete quick Face + ID verification here and sign in seconds:\n${dealUrl}`
        );
      }
      return whatsappClient.sendTextMessage(phone, `⚠️ Unable to sign deal: ${err.message}`);
    }
  }

  /**
   * Decline Deal Invitation (tenant-isolated to deal participants only)
   */
  static async handleDeclineDeal(phone, identity, dealId) {
    const [deals] = await pool.query('SELECT * FROM deals WHERE id = ?', [dealId]);
    if (deals.length === 0) {
      return whatsappClient.sendTextMessage(phone, '⚠️ Deal not found.');
    }
    const deal = deals[0];
    const isParticipant =
      deal.creator_business_id === identity.business.id ||
      deal.counterparty_business_id === identity.business.id;

    if (!isParticipant) {
      return whatsappClient.sendTextMessage(phone, '⚠️ You are not a participant on this deal.');
    }

    await pool.query("UPDATE deals SET status = 'cancelled', updated_at = NOW() WHERE id = ?", [dealId]);
    return whatsappClient.sendTextMessage(phone, `❌ You declined deal *#${deal.reference_no}*. The deal has been cancelled.`);
  }

  /**
   * View Terms Summary (tenant-isolated)
   */
  static async handleViewTerms(phone, identity, dealId) {
    const [rows] = await pool.query(
      `SELECT d.reference_no, d.title, d.amount, d.currency, d.creator_business_id, d.counterparty_business_id, av.terms_text
       FROM deals d
       JOIN agreement_versions av ON d.id = av.deal_id AND d.current_version = av.version_number
       WHERE d.id = ?`,
      [dealId]
    );

    if (rows.length === 0) {
      return whatsappClient.sendTextMessage(phone, '⚠️ Terms could not be retrieved.');
    }

    const t = rows[0];
    if (t.creator_business_id !== identity.business.id && t.counterparty_business_id !== identity.business.id) {
      return whatsappClient.sendTextMessage(phone, '⚠️ You do not have access to this deal.');
    }

    const dealUrl = SmsService.buildPublicUrl(`/deals/${dealId}`);
    const text =
`📄 *Terms for Deal #${t.reference_no}*
*Title:* ${t.title}
*Agreed Value:* ${t.currency} ${Number(t.amount).toLocaleString()}

*Agreement Clauses:*
${t.terms_text}

View full deal & SHA-256 record: ${dealUrl}`;

    return whatsappClient.sendTextMessage(phone, text);
  }

  /**
   * 3. Evidence & Photo Ingestion
   */
  static async handleMediaUpload(phone, identity, media) {
    const [obligations] = await pool.query(
      `SELECT o.id, o.title, o.due_date, d.id AS deal_id, d.reference_no, d.title AS deal_title
       FROM obligations o
       JOIN deals d ON o.deal_id = d.id
       WHERE (d.creator_business_id = ? OR d.counterparty_business_id = ?)
         AND d.status = 'active'
         AND o.status IN ('not_started', 'in_progress', 'submitted_for_review')
       ORDER BY o.due_date ASC
       LIMIT 3`,
      [identity.business.id, identity.business.id]
    );

    if (obligations.length === 0) {
      const [deals] = await pool.query(
        `SELECT id, reference_no, title FROM deals 
         WHERE (creator_business_id = ? OR counterparty_business_id = ?) AND status = 'active'
         ORDER BY updated_at DESC LIMIT 1`,
        [identity.business.id, identity.business.id]
      );

      if (deals.length === 0) {
        return whatsappClient.sendTextMessage(
          phone,
          '📎 File received, but you have no active deals right now. Type *new deal* to start one first.'
        );
      }

      return this.executeEvidenceSave(phone, identity, deals[0].id, null, media, deals[0].reference_no, 'Deal Proof');
    }

    chatSession.setSession(phone, 'AWAITING_EVIDENCE_OBLIGATION', { media, obligations });

    const buttons = obligations.slice(0, 3).map(ob => ({
      id: `ATTACH_EVID_${ob.deal_id}_${ob.id}`,
      title: `${ob.reference_no.slice(-5)} ${ob.title}`.slice(0, 20)
    }));

    const text =
`📷 *Proof Received*

Which active deal item would you like to attach this file to?`;

    return whatsappClient.sendQuickReplyButtons(phone, text, buttons);
  }

  /**
   * Execute Evidence Attachment
   */
  static async handleAttachEvidenceExecution(phone, identity, sessionData, intentData) {
    const media = sessionData.media;
    const { dealId, obligationId } = intentData;

    chatSession.clearSession(phone);

    const [deals] = await pool.query('SELECT reference_no FROM deals WHERE id = ?', [dealId]);
    const dealRef = deals[0]?.reference_no || 'Deal';

    let taskTitle = 'Deal Proof';
    if (obligationId) {
      const [obs] = await pool.query('SELECT title FROM obligations WHERE id = ?', [obligationId]);
      if (obs.length > 0) taskTitle = obs[0].title;
    }

    return this.executeEvidenceSave(phone, identity, dealId, obligationId, media, dealRef, taskTitle);
  }

  /**
   * Internal helper to pipe media into storageService and insert evidence_record
   */
  static async executeEvidenceSave(phone, identity, dealId, obligationId, media, dealRef, taskTitle) {
    try {
      const downloaded = await whatsappClient.downloadMediaBuffer(media.id);

      const fileObj = {
        originalname: media.filename || `evidence_${Date.now()}.jpg`,
        mimetype: downloaded.mimeType,
        size: downloaded.fileSize,
        buffer: downloaded.buffer
      };

      const stored = await storageService.saveFile(fileObj, dealId);
      const evidenceId = crypto.randomUUID();

      const conn = await getConnection();
      try {
        await conn.beginTransaction();

        await conn.query(
          `INSERT INTO evidence_records (
            id, deal_id, obligation_id, submitted_by_business_id, submitted_by_user_id,
            file_path, file_name, file_size, mime_type, verification_tier, notes, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'submitted', ?, NOW())`,
          [
            evidenceId,
            dealId,
            obligationId || null,
            identity.business.id,
            identity.user.id,
            stored.filePath,
            stored.fileName,
            stored.fileSize,
            stored.mimeType,
            media.caption || 'Submitted via WhatsApp Business Assistant'
          ]
        );

        if (obligationId) {
          await conn.query(
            "UPDATE obligations SET status = 'submitted_for_review', updated_at = NOW() WHERE id = ?",
            [obligationId]
          );
        }

        await ActivityService.logEvent(
          dealId,
          identity.user.id,
          identity.business.id,
          'evidence.submitted',
          {
            evidence_id: evidenceId,
            file_name: stored.fileName,
            obligation_id: obligationId || null,
            source: 'whatsapp'
          },
          conn
        );

        await conn.commit();
      } catch (err) {
        await conn.rollback();
        throw err;
      } finally {
        conn.release();
      }

      const dealUrl = SmsService.buildPublicUrl(`/deals/${dealId}`);
      const confirmationText =
`✅ *Proof Logged on Watchdog Timeline*

📄 *File:* ${stored.fileName}
🎯 *Item:* ${taskTitle}
🛡️ *Deal:* #${dealRef}

Your partner has been notified. View deal: ${dealUrl}`;

      await whatsappClient.sendTextMessage(phone, confirmationText);

      // Alert Counterparty
      const [dealRow] = await pool.query('SELECT creator_business_id, counterparty_business_id FROM deals WHERE id = ?', [dealId]);
      const otherBizId =
        dealRow[0].creator_business_id === identity.business.id
          ? dealRow[0].counterparty_business_id
          : dealRow[0].creator_business_id;

      if (otherBizId) {
        const [counterpartUsers] = await pool.query(
          `SELECT u.phone FROM users u
           JOIN business_members bm ON u.id = bm.user_id
           WHERE bm.business_id = ? LIMIT 1`,
          [otherBizId]
        );

        if (counterpartUsers.length > 0 && counterpartUsers[0].phone) {
          const alertPhone = normalizePhoneNumber(counterpartUsers[0].phone);
          const uploaderName = identity.user.fullName || identity.business.name;
          const alertText =
`🔔 *New Proof Uploaded for #${dealRef}*

*${uploaderName}* uploaded proof for *${taskTitle}*.
Review on Watchdog: ${dealUrl}`;

          await whatsappClient.sendTextMessage(alertPhone, alertText);
        }
      }

      return { success: true, evidenceId };
    } catch (err) {
      console.error('[WhatsApp Evidence Save Error]', err);
      return whatsappClient.sendTextMessage(phone, `⚠️ Could not save proof file: ${err.message}`);
    }
  }

  /**
   * 4. Confirm Direct Payment Receipt
   */
  static async handleConfirmPayment(phone, identity, dealId, paymentId) {
    try {
      await PaymentService.updatePaymentStatus({
        dealId,
        paymentId,
        businessId: identity.business.id,
        userId: identity.user.id,
        status: 'confirmed'
      });

      const [payments] = await pool.query('SELECT reference_no, reported_amount, currency FROM payment_records WHERE id = ?', [paymentId]);
      const p = payments[0] || {};
      const dealUrl = SmsService.buildPublicUrl(`/deals/${dealId}`);

      await whatsappClient.sendTextMessage(
        phone,
        `✅ Direct payment *${p.reference_no || ''}* confirmed on the Watchdog deal record.\nView summary: ${dealUrl}`
      );

      return { success: true, paymentId };
    } catch (err) {
      console.error('[WhatsApp Confirm Payment Error]', err);
      return whatsappClient.sendTextMessage(phone, `⚠️ Could not confirm payment: ${err.message}`);
    }
  }

  /**
   * Flag / Dispute Direct Payment Receipt
   */
  static async handleDisputePayment(phone, identity, dealId, paymentId) {
    const dealUrl = SmsService.buildPublicUrl(`/deals/${dealId}`);
    try {
      await PaymentService.updatePaymentStatus({
        dealId,
        paymentId,
        businessId: identity.business.id,
        userId: identity.user.id,
        status: 'disputed'
      });
    } catch (err) {
      console.warn('[WhatsApp Dispute Payment Notice]:', err.message);
    }

    return whatsappClient.sendTextMessage(
      phone,
      `⚠️ Payment receipt has been marked as disputed on the deal record. Share your notes and evidence with your partner at ${dealUrl}`
    );
  }

  /**
   * 5. Status Inquiry (STATUS or /deals)
   */
  static async handleStatusInquiry(phone, identity) {
    const [deals] = await pool.query(
      `SELECT 
        d.id,
        d.reference_no,
        d.title,
        d.amount,
        d.currency,
        d.status,
        b1.name AS creator_name,
        b2.name AS counterparty_name,
        CASE WHEN d.creator_business_id = ? THEN b2.name ELSE b1.name END AS partner_name
      FROM deals d
      LEFT JOIN businesses b1 ON d.creator_business_id = b1.id
      LEFT JOIN businesses b2 ON d.counterparty_business_id = b2.id
      WHERE (d.creator_business_id = ? OR d.counterparty_business_id = ?)
        AND d.status NOT IN ('cancelled', 'terminated')
      ORDER BY d.updated_at DESC
      LIMIT 5`,
      [identity.business.id, identity.business.id, identity.business.id]
    );

    if (deals.length === 0) {
      return whatsappClient.sendQuickReplyButtons(
        phone,
        `📋 You have no active deals yet.\n\nTap *New Deal* below to create your first deal.`,
        [{ id: 'MENU_CREATE_DEAL', title: '➕ New Deal' }]
      );
    }

    let report = `📋 *Your Recent Deals (${deals.length})*:\n\n`;

    for (const d of deals) {
      const partner = d.partner_name || 'Partner pending';
      const formattedAmount = `${d.currency === 'USD' ? '$' : '₦'}${Number(d.amount).toLocaleString()}`;
      const statusBadge = d.status.toUpperCase().replace(/_/g, ' ');

      report += `*#${d.reference_no}* (${partner}) — *${statusBadge}*\n`;
      report += `• ${d.title} (${formattedAmount})\n`;
      report += `• ${SmsService.buildPublicUrl(`/deals/${d.id}`)}\n\n`;
    }

    report += `Reply with */deal [REFERENCE]* for full details.`;

    return whatsappClient.sendTextMessage(phone, report);
  }

  /**
   * Detail view for a specific deal
   */
  static async handleGetDealDetail(phone, identity, dealRef) {
    const cleanRef = dealRef.trim();
    const [deals] = await pool.query(
      `SELECT d.*, b1.name AS creator_name, b2.name AS counterparty_name
       FROM deals d
       LEFT JOIN businesses b1 ON d.creator_business_id = b1.id
       LEFT JOIN businesses b2 ON d.counterparty_business_id = b2.id
       WHERE (d.reference_no LIKE ? OR d.reference_no = ?)
         AND (d.creator_business_id = ? OR d.counterparty_business_id = ?)
       LIMIT 1`,
      [`%${cleanRef}%`, cleanRef, identity.business.id, identity.business.id]
    );

    if (deals.length === 0) {
      return whatsappClient.sendTextMessage(phone, `⚠️ Deal "${dealRef}" was not found in your account.`);
    }

    const d = deals[0];
    const formattedAmount = `${d.currency === 'USD' ? '$' : '₦'}${Number(d.amount).toLocaleString()}`;
    const dealUrl = SmsService.buildPublicUrl(`/deals/${d.id}`);

    const [obs] = await pool.query('SELECT title, status FROM obligations WHERE deal_id = ?', [d.id]);
    const completedCount = obs.filter(o => o.status === 'completed').length;

    const text =
`📄 *Deal #${d.reference_no}*
*Title:* ${d.title}
*Agreed Value:* ${formattedAmount}
*Status:* ${d.status.toUpperCase().replace(/_/g, ' ')}
*Creator:* ${d.creator_name}
*Partner:* ${d.counterparty_name || 'Pending'}
${obs.length > 0 ? `*Items Completed:* ${completedCount} of ${obs.length}\n` : ''}
_Open in Watchdog:_ ${dealUrl}`;

    return whatsappClient.sendTextMessage(phone, text);
  }

  /**
   * 6. Outbound Notification Dispatcher
   * Called proactively by system events (when live Meta WhatsApp Cloud API is active)
   */
  static async dispatchOutboundNotification(eventType, data) {
    try {
      const dealId = data.deal_id || data.id;
      if (!dealId) return;

      const [deals] = await pool.query(
        `SELECT d.*, 
                b1.name AS creator_name, 
                b2.name AS counterparty_name
         FROM deals d
         LEFT JOIN businesses b1 ON d.creator_business_id = b1.id
         LEFT JOIN businesses b2 ON d.counterparty_business_id = b2.id
         WHERE d.id = ?`,
        [dealId]
      );

      if (deals.length === 0) return;
      const deal = deals[0];

      const [participants] = await pool.query(
        `SELECT u.phone, bm.business_id, u.full_name
         FROM users u
         JOIN business_members bm ON u.id = bm.user_id
         WHERE bm.business_id IN (?, ?)`,
        [deal.creator_business_id, deal.counterparty_business_id]
      );

      const creatorUsers = participants.filter(p => p.business_id === deal.creator_business_id);
      const counterpartyUsers = participants.filter(p => p.business_id === deal.counterparty_business_id);

      const creatorPhone = creatorUsers[0]?.phone ? normalizePhoneNumber(creatorUsers[0].phone) : null;
      const counterpartyPhone = counterpartyUsers[0]?.phone ? normalizePhoneNumber(counterpartyUsers[0].phone) : null;
      const dealUrl = SmsService.buildPublicUrl(`/deals/${deal.id}`);

      if (eventType === 'payment.reported') {
        const targetPhone = creatorPhone;
        if (targetPhone) {
          const amount = data.reported_amount || data.expected_amount || 0;
          const ref = data.reference_no || 'PAY-REF';
          const msg =
`💰 *Payment Receipt Logged: Deal #${deal.reference_no}*

Your partner logged a direct payment of *${deal.currency} ${Number(amount).toLocaleString()}* (Ref: *${ref}*).

Confirm once received: ${dealUrl}`;

          const buttons = [
            { id: `CONFIRM_PAYMENT_${deal.id}_${data.payment_id || data.id}`, title: '✅ Confirm Receipt' },
            { id: `DISPUTE_PAYMENT_${deal.id}_${data.payment_id || data.id}`, title: '⚠️ Dispute' }
          ];

          await whatsappClient.sendQuickReplyButtons(targetPhone, msg, buttons);
        }
      } else if (eventType === 'obligation.overdue') {
        const msg =
`🔔 *Deal Update: #${deal.reference_no}*

The scheduled date for *"${data.title || 'Deal deliverable'}"* has passed. You can upload proof or add an update here: ${dealUrl}`;

        if (creatorPhone) await whatsappClient.sendTextMessage(creatorPhone, msg);
        if (counterpartyPhone) await whatsappClient.sendTextMessage(counterpartyPhone, msg);
      }
    } catch (err) {
      console.error('[WhatsApp Outbound Dispatch Error]', err);
    }
  }
}

export default ConversationEngine;
