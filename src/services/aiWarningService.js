import crypto from 'crypto';
import pool from '../config/db.js';
import SecurityAuditService from './securityAuditService.js';

/**
 * AI Warning System (Hybrid Deterministic Behavioral/NLP + Optional LLM Deep Reasoning)
 *
 * - Runs in real time across deal creation, terms edits, chat messages, identity checks,
 *   and on-demand admin scans.
 * - NDPA 2023 Section 37 compliant: AI issues clear plain-English warnings and flags
 *   suspicious activity for human admin review — it NEVER auto-bans accounts permanently.
 * - Zero-cost by default; automatically enriches high-risk explanations with Gemini or
 *   OpenAI when GEMINI_API_KEY or OPENAI_API_KEY is configured in environment variables.
 */

const SCAM_RULES = [
  {
    category: 'phishing_otp',
    severity: 'critical',
    points: 45,
    regex: /\b(send\s+(me\s+)?(the\s+)?(otp|code|6[\s-]?digit|pin|password|cvv|bvn)|share\s+(your\s+)?(otp|code|password|pin)|give\s+me\s+(your\s+)?(otp|pin|password))\b/i,
    signal: 'Asked for a private password, PIN, BVN, or 6-digit login code',
    userTitle: 'Safety Warning: Never share your codes or password',
    userAdvice: 'Watchdog detected a request for a private login code, PIN, or password. Watchdog staff and honest partners will never ask for your 6-digit SMS code or password.'
  },
  {
    category: 'off_platform_evasion',
    severity: 'high',
    points: 35,
    regex: /\b(gift\s*card|itunes\s*card|steam\s*card|google\s*play\s*card|crypto\s*only|usdt\s*only|bitcoin\s*only|western\s*union|moneygram|don'?t\s+upload\s+(the\s+)?receipt|skip\s+watchdog|no\s+receipt\s+needed|pay\s+outside\s+record)\b/i,
    signal: 'Mentioned untraceable payment methods or asked to skip saving proof on Watchdog',
    userTitle: 'Safety Warning: Keep your payment proof on Watchdog',
    userAdvice: 'Watchdog spotted language about gift cards, crypto-only transfers, or skipping receipts. Always pay via traceable bank transfer and upload your receipt inside this deal.'
  },
  {
    category: 'pressure_tactics',
    severity: 'medium',
    points: 20,
    regex: /\b(pay\s+immediately\s+or|send\s+money\s+right\s+now|no\s+refund\s+under\s+any\s+circumstance|pay\s+before\s+seeing|urgent\s+emergency\s+transfer|act\s+within\s+\d+\s+min)\b/i,
    signal: 'Used high-pressure urgency or "pay without checking" wording',
    userTitle: 'Safety Reminder: Take your time before paying',
    userAdvice: 'Watchdog noticed urgent payment pressure in this deal. Never rush a transfer — check item photos, agreed rules, and seller verification first.'
  },
  {
    category: 'suspicious_link',
    severity: 'medium',
    points: 22,
    regex: /\b(bit\.ly|tinyurl\.com|t\.co|cutt\.ly|rb\.gy|shorturl\.at)\/\S+/i,
    signal: 'Shared a shortened external link that hides the real destination',
    userTitle: 'Safety Warning: Be careful with shortened links',
    userAdvice: 'A shortened external link was shared here. Avoid entering passwords, card numbers, or bank details on unfamiliar pages.'
  }
];

function computeRiskLevel(score) {
  if (score >= 70) return 'critical';
  if (score >= 45) return 'high';
  if (score >= 20) return 'medium';
  return 'low';
}

export class AiWarningService {
  /**
   * Optional LLM enrichment when GEMINI_API_KEY or OPENAI_API_KEY is configured.
   * Never throws; always returns null quickly on timeout/unconfigured so core flows stay fast.
   */
  static async generateLlmSummary({ contextLabel, signals, excerpt }) {
    const geminiKey = (process.env.GEMINI_API_KEY || '').trim();
    const openaiKey = (process.env.OPENAI_API_KEY || '').trim();
    if (!geminiKey && !openaiKey) return null;

    const prompt = [
      'You are the Digital Watchdog AI Safety Assistant.',
      'Write a calm, clear 1-to-2 sentence warning in simple everyday English (no legal or technical jargon) explaining the suspicious activity below and how to stay safe.',
      `Context: ${contextLabel}`,
      `Detected signals: ${signals.join('; ')}`,
      excerpt ? `Sample text (sanitized): "${String(excerpt).slice(0, 220)}"` : ''
    ].filter(Boolean).join('\n');

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);

    try {
      if (geminiKey) {
        const res = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${encodeURIComponent(geminiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: { maxOutputTokens: 120, temperature: 0.2 }
            })
          }
        );
        const data = await res.json().catch(() => null);
        const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
        if (text) return text.slice(0, 420);
      } else if (openaiKey) {
        const res = await fetch('https://api.openai.com/v1/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${openaiKey}`
          },
          signal: controller.signal,
          body: JSON.stringify({
            model: 'gpt-4o-mini',
            max_tokens: 120,
            temperature: 0.2,
            messages: [
              { role: 'system', content: 'You write short, simple plain-English safety warnings for everyday buyers and sellers.' },
              { role: 'user', content: prompt }
            ]
          })
        });
        const data = await res.json().catch(() => null);
        const text = data?.choices?.[0]?.message?.content?.trim();
        if (text) return text.slice(0, 420);
      }
    } catch {
      // Non-fatal fallback to deterministic plain-English messaging
    } finally {
      clearTimeout(timer);
    }
    return null;
  }

  /**
   * Scans free text against scam/phishing/evasion rules
   */
  static scanTextForSignals(text) {
    if (!text || typeof text !== 'string') return [];
    const matches = [];
    for (const rule of SCAM_RULES) {
      if (rule.regex.test(text)) {
        matches.push(rule);
      }
    }
    return matches;
  }

  /**
   * Persists a warning (AI or Admin) and refreshes user's warning_count & risk_score
   */
  static async createWarning({
    userId,
    dealId = null,
    source = 'ai',
    severity = 'medium',
    category = 'suspicious_activity',
    title,
    message,
    signals = [],
    riskScore = 0,
    createdByAdminId = null,
    dedupMinutes = 15
  }) {
    if (!userId || !title || !message) return null;

    // Avoid flooding duplicate identical AI warnings within a short window
    if (source === 'ai' && dedupMinutes > 0) {
      const [recent] = await pool.query(
        `SELECT id FROM user_warnings
         WHERE user_id = ?
           AND category = ?
           AND (deal_id <=> ?)
           AND status = 'active'
           AND created_at >= DATE_SUB(NOW(), INTERVAL ? MINUTE)
         LIMIT 1`,
        [userId, category, dealId, dedupMinutes]
      );
      if (recent.length > 0) {
        return { id: recent[0].id, deduplicated: true };
      }
    }

    const id = crypto.randomUUID();
    const boundedRisk = Math.max(0, Math.min(100, Math.round(Number(riskScore) || 0)));

    await pool.query(
      `INSERT INTO user_warnings (
        id, user_id, deal_id, source, severity, category, title, message,
        signals_json, risk_score, status, created_by_admin_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, NOW())`,
      [
        id,
        userId,
        dealId,
        source,
        severity,
        category,
        String(title).slice(0, 160),
        String(message).slice(0, 2000),
        JSON.stringify(signals || []),
        boundedRisk,
        createdByAdminId
      ]
    );

    // Update cached user counters & risk score (never overwrites 'restricted' or 'blocked')
    await pool.query(
      `UPDATE users
       SET warning_count = warning_count + 1,
           risk_score = LEAST(100, GREATEST(COALESCE(risk_score, 0), ?)),
           moderation_status = CASE
             WHEN moderation_status = 'active' AND (? = 'admin' OR ? IN ('high', 'critical')) THEN 'warned'
             ELSE moderation_status
           END,
           updated_at = NOW()
       WHERE id = ?`,
      [boundedRisk, source, severity, userId]
    ).catch(() => {});

    SecurityAuditService.log({
      eventType: source === 'ai' ? 'ai.warning_issued' : 'admin.warning_issued',
      severity: severity === 'critical' ? 'critical' : (severity === 'high' ? 'warning' : 'info'),
      actorUserId: createdByAdminId || userId,
      targetType: dealId ? 'deal' : 'user',
      targetId: dealId || userId,
      details: {
        warning_id: id,
        target_user_id: userId,
        category,
        severity,
        risk_score: boundedRisk,
        signal_count: (signals || []).length
      }
    });

    return { id, user_id: userId, deal_id: dealId, source, severity, category, title, message, risk_score: boundedRisk };
  }

  /**
   * Real-time AI inspection on Deal creation or Terms updates
   */
  static async analyzeDealActivity({ userId, businessId, dealId, title, description, termsText, amount, currency }) {
    try {
      const combinedText = [title, description, termsText].filter(Boolean).join('\n');
      const textHits = this.scanTextForSignals(combinedText);

      const signals = textHits.map(h => h.signal);
      let score = textHits.reduce((sum, h) => sum + h.points, 0);
      let topRule = textHits.sort((a, b) => b.points - a.points)[0] || null;

      // Account behavioral checks (account age, verification, deal velocity, disputes)
      const [userRows] = await pool.query(
        'SELECT id, created_at, is_id_verified, id_status, is_biometric_verified, warning_count, moderation_status FROM users WHERE id = ?',
        [userId]
      );
      const user = userRows[0];

      const ngnEquivalent = String(currency || 'NGN').toUpperCase() === 'NGN'
        ? Number(amount || 0)
        : Number(amount || 0) * 1500;

      if (user) {
        const ageDays = (Date.now() - new Date(user.created_at).getTime()) / (1000 * 60 * 60 * 24);
        const isVerified = Boolean(user.is_id_verified || user.id_status === 'verified');

        if (!isVerified && ageDays < 7 && ngnEquivalent >= 500000) {
          score += 28;
          signals.push(`High-value deal (${currency || 'NGN'} ${Number(amount).toLocaleString()}) started on a new unverified account`);
        }

        if (businessId) {
          const [burstRows] = await pool.query(
            `SELECT COUNT(*) AS recent_count
             FROM deals
             WHERE creator_business_id = ? AND created_at >= DATE_SUB(NOW(), INTERVAL 1 HOUR)`,
            [businessId]
          );
          const recentCount = Number(burstRows[0]?.recent_count || 0);
          if (recentCount >= 5) {
            score += 30;
            signals.push(`Unusual speed: ${recentCount} deals created within the last hour`);
          }

          const [disputeRows] = await pool.query(
            `SELECT COUNT(*) AS open_disputes
             FROM disputes disp
             INNER JOIN deals d ON d.id = disp.deal_id
             WHERE (d.creator_business_id = ? OR d.counterparty_business_id = ?)
               AND disp.status != 'resolved'`,
            [businessId, businessId]
          );
          const openDisputes = Number(disputeRows[0]?.open_disputes || 0);
          if (openDisputes >= 2) {
            score += 25;
            signals.push(`Account already has ${openDisputes} unresolved deal issues`);
          }
        }
      }

      if (signals.length === 0 || score < 20) {
        return { flagged: false, risk_score: score, signals: [] };
      }

      const cappedScore = Math.min(100, score);
      const severity = computeRiskLevel(cappedScore);
      const category = topRule?.category || (ngnEquivalent >= 500000 ? 'high_value_new_account' : 'velocity_spike');
      const titleMsg = topRule?.userTitle || 'AI Safety Check: Review this deal carefully';
      const llmNote = cappedScore >= 35
        ? await this.generateLlmSummary({ contextLabel: 'Deal creation / terms check', signals, excerpt: combinedText })
        : null;
      const bodyMsg = llmNote || topRule?.userAdvice ||
        `Watchdog AI noticed unusual activity on this deal (${signals[0]}). Double-check all details, verify your partner, and keep every receipt inside Watchdog.`;

      const created = await this.createWarning({
        userId,
        dealId,
        source: 'ai',
        severity,
        category,
        title: titleMsg,
        message: bodyMsg,
        signals,
        riskScore: cappedScore
      });

      return { flagged: true, risk_score: cappedScore, severity, warning: created, signals };
    } catch (err) {
      console.warn('[AiWarningService.analyzeDealActivity Warning]:', err.message);
      return { flagged: false, risk_score: 0, signals: [] };
    }
  }

  /**
   * Real-time AI inspection on Deal Chat messages
   */
  static async analyzeChatMessage({ userId, dealId, messageText }) {
    try {
      const textHits = this.scanTextForSignals(messageText);
      if (textHits.length === 0) {
        return { flagged: false, risk_score: 0, signals: [] };
      }

      const signals = textHits.map(h => h.signal);
      const score = Math.min(100, textHits.reduce((sum, h) => sum + h.points, 0));
      const topRule = textHits.sort((a, b) => b.points - a.points)[0];
      const severity = topRule.severity || computeRiskLevel(score);

      const llmNote = score >= 35
        ? await this.generateLlmSummary({ contextLabel: 'Live deal chat message', signals, excerpt: messageText })
        : null;

      const created = await this.createWarning({
        userId,
        dealId,
        source: 'ai',
        severity,
        category: topRule.category,
        title: topRule.userTitle,
        message: llmNote || topRule.userAdvice,
        signals,
        riskScore: score,
        dedupMinutes: 5
      });

      return { flagged: true, risk_score: score, severity, warning: created, signals };
    } catch (err) {
      console.warn('[AiWarningService.analyzeChatMessage Warning]:', err.message);
      return { flagged: false, risk_score: 0, signals: [] };
    }
  }

  /**
   * Real-time AI alert on Identity / Security fraud signals (duplicate ID, bank name mismatch, brute force)
   */
  static async recordIdentityOrSecuritySignal({ userId, category, severity = 'high', riskScore = 55, title, message, signals = [] }) {
    try {
      return await this.createWarning({
        userId,
        dealId: null,
        source: 'ai',
        severity,
        category,
        title,
        message,
        signals,
        riskScore,
        dedupMinutes: 30
      });
    } catch (err) {
      console.warn('[AiWarningService.recordIdentityOrSecuritySignal Warning]:', err.message);
      return null;
    }
  }

  /**
   * Computes a comprehensive Pre-Verification & Suspicious Activity Risk Briefing for a user.
   * Used both for Admin "User Information Review" before verification AND on-demand AI scans.
   */
  static async evaluateUserRiskProfile(userId, { issueWarningIfSuspicious = false, adminUserId = null } = {}) {
    const [userRows] = await pool.query(
      `SELECT id, full_name, phone, email, account_type, country_code, default_currency,
              phone_verified_at, is_biometric_verified, biometric_confidence,
              id_type, id_number, id_status, id_document_url, id_review_notes,
              moderation_status, moderation_reason, warning_count, risk_score,
              failed_login_attempts, locked_until, created_at
       FROM users WHERE id = ?`,
      [userId]
    );
    if (userRows.length === 0) return null;
    const user = userRows[0];

    const [bizRows] = await pool.query(
      `SELECT b.id, b.name, b.rc_number, b.address, b.trust_score, b.trust_status,
              b.is_bank_verified, b.bank_name, b.verified_account_name, bm.role
       FROM business_members bm
       INNER JOIN businesses b ON b.id = bm.business_id
       WHERE bm.user_id = ?`,
      [userId]
    );
    const bizIds = bizRows.map(b => b.id);

    let dealStats = { total: 0, active: 0, completed: 0, disputed: 0, total_volume: 0, recent_1h: 0 };
    let openDisputes = 0;

    if (bizIds.length > 0) {
      const ph = bizIds.map(() => '?').join(',');
      const [dRows] = await pool.query(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
           SUM(CASE WHEN status = 'completed' THEN 1 ELSE 0 END) AS completed,
           SUM(CASE WHEN status = 'disputed' THEN 1 ELSE 0 END) AS disputed,
           COALESCE(SUM(amount), 0) AS total_volume,
           SUM(CASE WHEN created_at >= DATE_SUB(NOW(), INTERVAL 1 HOUR) THEN 1 ELSE 0 END) AS recent_1h
         FROM deals
         WHERE creator_business_id IN (${ph}) OR counterparty_business_id IN (${ph})`,
        [...bizIds, ...bizIds]
      );
      if (dRows[0]) {
        dealStats = {
          total: Number(dRows[0].total || 0),
          active: Number(dRows[0].active || 0),
          completed: Number(dRows[0].completed || 0),
          disputed: Number(dRows[0].disputed || 0),
          total_volume: Number(dRows[0].total_volume || 0),
          recent_1h: Number(dRows[0].recent_1h || 0)
        };
      }

      const [dispRows] = await pool.query(
        `SELECT COUNT(*) AS cnt
         FROM disputes disp
         INNER JOIN deals d ON d.id = disp.deal_id
         WHERE (d.creator_business_id IN (${ph}) OR d.counterparty_business_id IN (${ph}))
           AND disp.status != 'resolved'`,
        [...bizIds, ...bizIds]
      );
      openDisputes = Number(dispRows[0]?.cnt || 0);
    }

    const [bankMismatchRows] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM bank_verification_logs WHERE user_id = ? AND status = 'mismatch_rejected'`,
      [userId]
    ).catch(() => [[{ cnt: 0 }]]);
    const bankMismatches = Number(bankMismatchRows[0]?.cnt || 0);

    const [activeWarnRows] = await pool.query(
      `SELECT COUNT(*) AS cnt, MAX(risk_score) AS max_warn_risk
       FROM user_warnings WHERE user_id = ? AND status IN ('active', 'escalated')`,
      [userId]
    ).catch(() => [[{ cnt: 0, max_warn_risk: 0 }]]);
    const activeWarnings = Number(activeWarnRows[0]?.cnt || 0);
    const maxWarnRisk = Number(activeWarnRows[0]?.max_warn_risk || 0);

    const [rejectedIdRows] = await pool.query(
      `SELECT COUNT(*) AS cnt FROM id_verification_logs WHERE user_id = ? AND status = 'rejected'`,
      [userId]
    ).catch(() => [[{ cnt: 0 }]]);
    const rejectedIds = Number(rejectedIdRows[0]?.cnt || 0);

    // Build transparent, layman-readable checklist (green / yellow / red signals)
    const positives = [];
    const warnings = [];
    let score = Math.max(0, Math.round(maxWarnRisk * 0.6));

    if (user.phone_verified_at) positives.push('Phone number verified by SMS code');
    else { score += 15; warnings.push('Phone number has not been verified yet'); }

    if (user.is_biometric_verified) {
      positives.push(`Live face check passed (${user.biometric_confidence || 95}% confidence)`);
    } else if (user.id_document_url) {
      score += 20;
      warnings.push('Uploaded an ID without completing the live face check');
    }

    const bankVerifiedBiz = bizRows.find(b => Boolean(b.is_bank_verified));
    if (bankVerifiedBiz) {
      positives.push(`Nigerian bank name matched (${bankVerifiedBiz.verified_account_name} at ${bankVerifiedBiz.bank_name})`);
    }

    if (bankMismatches > 0) {
      score += Math.min(45, bankMismatches * 25);
      warnings.push(`${bankMismatches} failed bank account name match attempt${bankMismatches > 1 ? 's' : ''}`);
    }

    if (rejectedIds > 0) {
      score += Math.min(35, rejectedIds * 18);
      warnings.push(`${rejectedIds} previously rejected Government ID submission${rejectedIds > 1 ? 's' : ''}`);
    }

    if (openDisputes > 0) {
      score += Math.min(40, openDisputes * 20);
      warnings.push(`${openDisputes} open deal issue${openDisputes > 1 ? 's' : ''} right now`);
    }

    if (dealStats.recent_1h >= 5) {
      score += 25;
      warnings.push(`Created ${dealStats.recent_1h} deals in the past hour`);
    }

    if (Number(user.failed_login_attempts || 0) >= 3) {
      score += 15;
      warnings.push(`${user.failed_login_attempts} recent failed password attempts`);
    }

    if (activeWarnings > 0) {
      score += Math.min(30, activeWarnings * 12);
      warnings.push(`${activeWarnings} active safety warning${activeWarnings > 1 ? 's' : ''} on this account`);
    }

    const fullName = String(user.full_name || '').trim();
    if (fullName.split(/\s+/).length < 2) {
      score += 12;
      warnings.push('Profile name only has one word (confirm full name matches the ID photo)');
    }

    if (dealStats.completed > 0) {
      positives.push(`${dealStats.completed} completed deal${dealStats.completed > 1 ? 's' : ''} with history on Watchdog`);
    }

    const finalScore = Math.min(100, Math.max(0, score));
    const level = computeRiskLevel(finalScore);

    let recommendation = 'Looks good — check that the photo matches the user name before approving.';
    if (level === 'critical' || level === 'high') {
      recommendation = 'High risk — inspect all user details and warning signals carefully before verifying or letting them trade.';
    } else if (level === 'medium') {
      recommendation = 'Check carefully — review the flagged notes below before approving verification.';
    }

    // Persist refreshed risk_score on users table
    await pool.query('UPDATE users SET risk_score = ? WHERE id = ?', [finalScore, userId]).catch(() => {});

    let issuedWarning = null;
    if (issueWarningIfSuspicious && finalScore >= 25 && warnings.length > 0) {
      const llmSummary = await this.generateLlmSummary({
        contextLabel: `Admin AI account safety review for ${user.full_name}`,
        signals: warnings
      });
      issuedWarning = await this.createWarning({
        userId,
        dealId: null,
        source: 'ai',
        severity: level,
        category: 'account_risk_scan',
        title: 'AI Safety Notice on Your Account',
        message: llmSummary || `Watchdog AI flagged unusual activity on your account (${warnings[0]}). Please follow Watchdog rules and keep all deal records honest.`,
        signals: warnings,
        riskScore: finalScore,
        createdByAdminId: adminUserId,
        dedupMinutes: 5
      });
    }

    return {
      user_id: userId,
      risk_score: finalScore,
      risk_level: level,
      recommendation,
      positives,
      warnings,
      stats: {
        ...dealStats,
        open_disputes: openDisputes,
        bank_mismatches: bankMismatches,
        rejected_ids: rejectedIds,
        active_warnings: activeWarnings
      },
      issued_warning: issuedWarning
    };
  }

  /**
   * Lists active warnings for a user (used on user's app shell & deal workspace)
   */
  static async getActiveWarningsForUser(userId) {
    const [rows] = await pool.query(
      `SELECT w.id, w.user_id, w.deal_id, w.source, w.severity, w.category, w.title, w.message,
              w.signals_json, w.risk_score, w.status, w.created_at, d.reference_no AS deal_ref, d.title AS deal_title
       FROM user_warnings w
       LEFT JOIN deals d ON d.id = w.deal_id
       WHERE w.user_id = ? AND w.status IN ('active', 'escalated')
       ORDER BY FIELD(w.severity, 'critical', 'high', 'medium', 'low'), w.created_at DESC
       LIMIT 10`,
      [userId]
    );
    return rows.map(r => ({
      ...r,
      signals: typeof r.signals_json === 'string' ? JSON.parse(r.signals_json || '[]') : (r.signals_json || [])
    }));
  }

  /**
   * Lists active AI warnings attached to a specific deal (visible to both deal participants!)
   */
  static async getActiveWarningsForDeal(dealId) {
    const [rows] = await pool.query(
      `SELECT id, deal_id, source, severity, category, title, message, signals_json, risk_score, status, created_at
       FROM user_warnings
       WHERE deal_id = ? AND status IN ('active', 'escalated')
       ORDER BY FIELD(severity, 'critical', 'high', 'medium', 'low'), created_at DESC
       LIMIT 5`,
      [dealId]
    );
    return rows.map(r => ({
      ...r,
      signals: typeof r.signals_json === 'string' ? JSON.parse(r.signals_json || '[]') : (r.signals_json || [])
    }));
  }

  static async acknowledgeWarning(userId, warningId) {
    const [res] = await pool.query(
      `UPDATE user_warnings
       SET status = 'acknowledged', acknowledged_at = NOW()
       WHERE id = ? AND user_id = ? AND status IN ('active', 'escalated')`,
      [warningId, userId]
    );
    return res.affectedRows > 0;
  }
}

export default AiWarningService;
