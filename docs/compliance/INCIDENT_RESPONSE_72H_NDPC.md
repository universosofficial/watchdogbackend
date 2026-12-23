# 72-Hour Personal Data Breach Incident Response Playbook (NDPA 2023 § 40)

- **Controller**: Watchdog by Univasos
- **Incident Response Lead / DPO**: `privacy@univaswatchdog.com`
- **Legal Counsel**: `legal@univaswatchdog.com`
- **Regulator**: Nigeria Data Protection Commission (NDPC) — Mandatory notification within **72 hours** of becoming aware of a breach likely to result in a risk to the rights and freedoms of individuals.

---

## 1. Severity Classification

| Severity | Definition | Examples | Target Containment | NDPC 72h Notice Required? | Affected User Notice Required? |
| --- | --- | --- | --- | --- | --- |
| **SEV-1 (Critical)** | Confirmed unauthorized access to production MySQL, Cloudinary private KYC bucket, or JWT signing secret | Database dump, exposed `JWT_SECRET`, leaked Cloudinary API secret, unauthorized Government ID exfiltration | **< 1 hour** | **YES (mandatory <= 72h)** | **YES (without undue delay — high risk)** |
| **SEV-2 (High)** | Compromise of a single account or elevated unauthorized API access to deal evidence/chat | Stolen user credentials with evidence access, leaked B2B API key, compromised webhook secret | **< 4 hours** | Assess with DPO (notify if risk to rights/freedoms) | **YES (affected accounts)** |
| **SEV-3 (Medium/Low)** | Blocked attack attempt or transient availability event with zero personal data exfiltration | Rejected webhook HMAC forgery, blocked SSRF probe, brute-force login stopped by rate limiter | **< 24 hours** | No (document internally in breach register) | No |

---

## 2. Immediate Containment Runbook (First 60 Minutes)

1. **Preserve Evidence**:
   - Export recent `security_audit_logs`, `dsar_logs`, and Railway HTTP/deploy logs before rotating infrastructure.
2. **Invalidate All Active User Sessions (Global JWT Revocation)**:
   - Rotate `JWT_SECRET` in Railway environment variables and redeploy backend (immediately invalidates every existing Bearer JWT, HttpOnly cookie, pre-signed evidence URL, and email action token).
   - For targeted single-account compromise, increment `users.token_version = token_version + 1` in MySQL (immediately rejects that user's existing JWTs with `401 TOKEN_REVOKED`).
3. **Rotate Sub-Processor Credentials**:
   - Rotate compromised secrets in Railway Variables: `MYSQL_URL` / DB password, `CLOUDINARY_API_SECRET`, `ROBASE_API_KEY`, `DOJAH_API_KEY`, `WHATSAPP_APP_SECRET`, `TELEGRAM_WEBHOOK_SECRET`, `DIGITAL_WATCHDOG_HMAC_SECRET`.
4. **Revoke Compromised B2B API Keys / Webhooks**:
   - Set `api_keys.is_active = FALSE` and `webhook_endpoints.is_active = 0` for any affected business tenant.
5. **Confirm Patch & Monitor**:
   - Verify fix via automated penetration suites (`qa_phase1_security.mjs`, `qa_phase2_ndpa.mjs`, `qa_phase3_ops.mjs`) and inspect `security_audit_logs` for follow-on activity.

---

## 3. NDPC 72-Hour Regulatory Notification Template (NDPA § 40(2))

> **To**: Nigeria Data Protection Commission (NDPC)
> **From**: Data Protection Officer, Watchdog by Univasos (`privacy@univaswatchdog.com`)
> **Subject**: Personal Data Breach Notification Pursuant to Section 40 of the NDPA 2023
>
> 1. **Date & Time Breach Discovered**: `[YYYY-MM-DD HH:MM UTC]`
> 2. **Date & Time Breach Occurred (Estimated)**: `[YYYY-MM-DD HH:MM UTC]`
> 3. **Nature of the Breach**: `[Confidentiality / Integrity / Availability — concise factual summary]`
> 4. **Categories & Approximate Number of Data Subjects Affected**: `[e.g., X individual users / Y verified sellers]`
> 5. **Categories & Approximate Volume of Personal Data Records Concerned**: `[Specify exact fields affected; confirm whether raw ID numbers or raw biometrics were absent/hashed]`
> 6. **Likely Consequences**: `[Assessment of potential impact on affected users]`
> 7. **Measures Taken / Proposed to Address & Mitigate the Breach**: `[Session revocation, key rotation, patch deployment, affected-user notification]`
> 8. **DPO Contact Details**: `privacy@univaswatchdog.com` | `[Phone]`

---

## 4. Affected-User Breach Notification Template (NDPA § 40(3))

> **Subject**: Important Security Notice Regarding Your Watchdog Account
>
> On `[Date]`, Watchdog by Univasos identified a security incident affecting `[plain-language description of affected data]`.
>
> **What was NOT affected**: Watchdog does not store bank balances, card details, plain-text passwords, raw biometric selfies, or plain-text Government ID numbers.
>
> **What we have done**: We immediately `[contained issue, invalidated active sessions, rotated security keys, deployed patch]`.
>
> **Recommended actions for you**:
> 1. Sign back in and update your password via *Settings → Security*.
> 2. Remain vigilant against unsolicited SMS/WhatsApp messages requesting your OTP or password (Watchdog will never ask for your password or OTP).
>
> If you have questions or need support, contact our Data Protection Officer directly at `privacy@univaswatchdog.com`. You also have the right to contact the Nigeria Data Protection Commission (NDPC).
