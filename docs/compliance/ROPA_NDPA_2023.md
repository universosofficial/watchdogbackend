# Record of Processing Activities (RoPA) — NDPA 2023

- **Data Controller**: Watchdog by Univasos ("Watchdog")
- **Privacy & DPO Contact**: `privacy@univaswatchdog.com` | **Legal Contact**: `legal@univaswatchdog.com`
- **Primary Domain**: `https://www.univaswatchdog.com`
- **Policy Version**: `2.1`
- **Last Reviewed**: December 2026
- **Governing Statute**: Nigeria Data Protection Act (NDPA) 2023 & NDPC General Application and Implementation Directive (GAID)

---

## 1. Nature of Platform & Non-Custodial Scope
Watchdog by Univasos is strictly a **non-custodial electronic deal recordkeeping and evidentiary documentation software platform**. Watchdog never collects, escrows, settles, freezes, or disburses customer funds. All payments occur directly between independent counterparties through their own banks or payment providers.

---

## 2. Processing Activities Inventory

| # | Processing Activity | Data Subjects | Categories of Personal Data | Sensitive / Special Category? | Lawful Basis (NDPA § 25 & § 30) | Storage Location & Security Controls | Retention Period |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | **Account Registration & Authentication** | Buyers, Hiring Clients, Sellers, Service Providers | Full name, mobile phone number, optional email, business/shop name, delivery address, bcrypt password hash, IP address, user-agent | No | Contract performance (§ 25(1)(b)); Explicit Consent (§ 25(1)(a)); Age 18+ attestation (§ 31) | Railway Managed MySQL 8.4 (TLS in transit, encrypted at rest); bcrypt hashing; JWT `token_version` revocation; `sessionStorage` tab-scoped tokens | Active account duration; scrubbed on deactivation (`POST /api/v1/auth/delete-account`) |
| 2 | **SMS OTP Verification & Critical Deal/Dispute Alerts** | Account holders & invited counterparties | Mobile phone number, SHA-256 hashed 6-digit OTP, delivery timestamps | No | Contract performance & security safeguard (§ 25(1)(b), § 39) | Railway MySQL (`otp_verifications`); transmitted via Robase.dev TLS API | Auto-purged **24 hours** after expiry or consumption (`retentionService.js`) |
| 3 | **Transient 3D Facial Liveness Check** | Sellers & Service Providers only (never Buyers/Clients) | Live camera snapshot processed transiently for liveness confidence score & audit reference | **Yes — Biometric (§ 30)** | **Explicit Affirmative Opt-In Consent (§ 25(1)(a), § 30(1)(a))** | Raw face image bytes **discarded immediately** after check by default (`STORE_RAW_BIOMETRIC_SELFIE=false`); only pass/fail score & reference stored | Active verified standing; immediately erased on self-service consent withdrawal (`POST /api/v1/auth/consents/withdraw`) or account deletion |
| 4 | **Government ID Verification** | Sellers & Service Providers only | ID type (NIN, Driver's License, Voter's Card, Passport), masked reference (`123*****901`), one-way SHA-256 hash of ID number, private scan file | **Yes — Sensitive Official ID (§ 30)** | **Explicit Affirmative Opt-In Consent (§ 25(1)(a), § 30(1)(a))** | Private **authenticated** Cloudinary storage (`type: 'authenticated'`, never public URLs); binary magic-byte validation; raw ID numbers never stored in plain text | Active verified standing; file physically deleted from Cloudinary on self-service consent withdrawal or account deletion |
| 5 | **Bilateral Deal Rooms, Chat, Receipts, Delivery & Disputes** | Deal counterparties | Agreed terms, SHA-256 contract hashes, bilateral chat messages, item/deliverable photos, transfer receipts, waybills, dispute statements, UTC timestamps, IP/device metadata | No (financial proof uploaded voluntarily by users) | Contract performance (§ 25(1)(b)); Legitimate interest in evidentiary integrity; Legal obligation (Evidence Act 2011 § 84) | Railway MySQL + Cloudinary authenticated storage; strict tenant isolation; HMAC time-limited signed URLs; `nosniff` + `CSP: default-src 'none'; sandbox` | **Up to 6 years** post-completion/closure (aligned with Nigerian statutory contract limitation periods) |
| 6 | **Immutable Consent & DSAR Audit Ledger** | All users | Consent type, status (`granted`/`withdrawn`), policy version, SHA-256 hash of consent text, timestamp, IP, DSAR request logs | No | Legal obligation — NDPA accountability & proof of consent (§ 26(1), § 34) | Railway MySQL (`user_consents`, `dsar_logs`) | Up to 6 years for regulatory compliance proof |
| 7 | **Security Audit Logging** | All users & webhook callers | Event type (failed logins, password/phone changes, API key & webhook lifecycle, rejected webhook signatures), IP, request ID | No (secrets/OTPs/passwords strictly redacted) | Legitimate interest & NDPA § 39 security obligation | Railway MySQL (`security_audit_logs`) | Rolling 12–24 months |

---

## 3. Third-Party Sub-Processors & Cross-Border Data Transfers (NDPA §§ 41–43)

| Sub-Processor | Role | Hosting Region | Transfer Safeguards |
| --- | --- | --- | --- |
| **Railway Corp** | API Runtime & Managed MySQL 8.4 Database | United States (`us-east` / `iad`) | TLS 1.3 in transit, encrypted volumes at rest, private internal networking (`mysql.railway.internal`), DPA / SCCs |
| **Vercel Inc.** | Angular Web Application Hosting & Edge TLS | Global Edge / United States | Strict HTTPS/HSTS, strict CSP & anti-clickjacking headers (`vercel.json`), stateless frontend |
| **Cloudinary Ltd.** | Private Authenticated Media & KYC Document Storage | United States / European Union | `type: 'authenticated'` private storage (no public URLs for IDs/evidence), signed streaming via backend proxy, physical deletion API on withdrawal/erasure |
| **Robase.dev** | Transactional SMS Delivery (OTP, Deal Invite, Dispute Alert only) | Cloud Messaging Infrastructure | Minimized GSM-7 payloads (<=160 chars, no sensitive KYC or financial PII in SMS), TLS API transport |
| **Dojah Inc.** | Live Identity & Biometric Liveness Verification (when live mode enabled) | Nigeria / Cloud | Explicit opt-in consent prior to call; fail-closed verification (`ENFORCE_LIVE_BIOMETRICS=true`); transient image processing |

---

## 4. Data Subject Rights Technical Fulfillment Map (NDPA §§ 34–38)
- **Right of Access & Data Portability (§ 34 & § 38)**: Self-service JSON download via *Profile → Download my data* (`GET /api/v1/auth/data-export`) exporting profile, consents, businesses, deals, messages, payments, deliveries, disputes, evidence metadata, and reviews.
- **Right to Rectification (§ 34(1)(c))**: Self-service editing in *Profile* (verified legal names are locked to prevent impersonation; updates require re-verification via `privacy@univaswatchdog.com`).
- **Right to Withdraw Consent (§ 26(4))**: Self-service one-click withdrawal in *Profile → Legal & privacy* (`POST /api/v1/auth/consents/withdraw`) deleting stored Government ID / biometric files immediately.
- **Right to Erasure (§ 34(1)(d))**: Self-service deactivation in *Profile → Deactivate account* (`POST /api/v1/auth/delete-account`) permanently deleting cloud KYC files, scrubbing PII/biometric/bank fields & transient logs, revoking JWTs, while retaining pseudonymized sealed bilateral deal records solely where required for legal claims/evidentiary integrity.
- **Automated Decision-Making / Human Review (§ 37)**: Trust Radar scores are informational only; users may request human review at `privacy@univaswatchdog.com`.
