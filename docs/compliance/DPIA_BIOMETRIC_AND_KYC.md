# Data Protection Impact Assessment (DPIA) — Biometric Liveness & Government ID Verification

- **Statutory Basis**: Nigeria Data Protection Act (NDPA) 2023, **Section 28** (Mandatory DPIA for high-risk processing including biometric and sensitive personal data) & **Section 30** (Sensitive Personal Data)
- **System**: Digital Watchdog by Univasos (`https://www.univaswatchdog.com`)
- **Date**: December 2026 | **Version**: `1.0`
- **Owner**: Data Protection Officer (`privacy@univaswatchdog.com`)

---

## 1. Description of High-Risk Processing
To prevent seller impersonation and advance-fee fraud in peer-to-peer goods and service transactions, Watchdog requires **Sellers** (physical goods) and **Service Providers** (service deals) to complete a **one-time** identity check prior to activating/signing their first deal:
1. **3D Facial Liveness Check**: Real-time camera snapshot verifying the user is a live human being rather than a printed photo or screen replay.
2. **Government ID Verification**: Upload of one official ID (NIN, Driver's License, Voter's Card, or International Passport) alongside the ID number.

**Buyers and Hiring Clients are explicitly excluded** from biometric and Government ID verification to uphold NDPA data minimization (§ 24(1)(c)).

---

## 2. Necessity & Proportionality Assessment
- **Why required**: Commercial transaction records hold limited anti-fraud deterrence if a vendor or contractor can operate under an unverified disposable alias. One-time verification ties accountability to a real individual while letting buyers transact frictionlessly.
- **Why proportional & minimized**:
  - Verification is triggered **once per user**, then persisted across all deals (users are never asked to re-upload IDs per deal).
  - **Raw biometric selfies are NOT stored** by default (`STORE_RAW_BIOMETRIC_SELFIE=false`) — images are processed transiently and immediately discarded from memory.
  - **Raw Government ID numbers are NEVER stored in plain text** — Watchdog stores only a masked display string (e.g. `123*****901`) and a one-way cryptographic SHA-256 hash.
  - **Strict Affirmative Opt-In**: Both endpoints reject requests unless explicit opt-in consent (`=== true`) is submitted; every grant/withdrawal is logged in the immutable `user_consents` ledger.

---

## 3. Risk Register & Technical Mitigations

| Risk ID | Threat / Privacy Risk | Inherent Likelihood & Impact | Engineered Mitigation in Watchdog | Residual Risk |
| --- | --- | --- | --- | --- |
| **R-01** | Public exposure of uploaded Government ID scans via guessable URLs | High / Critical | Stored strictly in **Cloudinary authenticated private storage** (`type: 'authenticated'`, `isPublic: false`). Never exposed as public web URLs. | **Low** |
| **R-02** | Biometric template database compromise | High / Critical | Raw facial snapshots are processed **transiently and discarded immediately** by default (`biometric_baseline_path = NULL`). No permanent face-image repository is accumulated. | **Low** |
| **R-03** | Plain-text NIN / Passport number exposure in DB breach or logs | High / Critical | ID numbers are masked (`123*****901`) and one-way SHA-256 hashed prior to persistence. Security audit logger automatically redacts `nin`, `id_number`, `token`, `otp`, and `password`. | **Low** |
| **R-04** | Malicious HTML/SVG/EXE upload disguised as an ID scan (Stored XSS / RCE) | Medium / High | Server-side **binary magic-byte signature validation** (`fileSecurity.js`) inspects raw headers on both multipart & Base64 uploads (`400 INVALID_FILE_SIGNATURE`); downloads enforce `X-Content-Type-Options: nosniff` and `CSP: default-src 'none'; sandbox`. | **Low** |
| **R-05** | Processing without valid NDPA Section 30 consent or inability to withdraw | Medium / High | Strict affirmative opt-in (`=== true`) enforced at API & UI; immutable `user_consents` ledger; one-click **Withdraw verification consent** in *Profile* permanently deletes stored ID files from Cloudinary and clears verification flags. | **Low** |
| **R-06** | Sandbox biometric bypass in production | High / Critical | Fail-closed architecture in `dojahService.js`: zero pre-populated passing scores; `ENFORCE_LIVE_BIOMETRICS=true` strictly blocks sandbox fallback (`503`) once live Dojah keys are provisioned. | **Low** (once live Dojah keys are set) |
| **R-07** | Post-verification identity swap (account takeover + renaming) | Medium / High | Verified `full_name` is locked server-side (`403 VERIFIED_IDENTITY_LOCKED`); phone changes require fresh SMS OTP (`phone_change`); password changes/resets/logout immediately revoke prior JWTs via `token_version`. | **Low** |

---

## 4. Residual Risk Sign-Off & Review Cadence
With all Phase 1, Phase 2, and Phase 3 technical controls verified and deployed, residual risk is rated **LOW** provided that live Dojah production credentials (`DOJAH_ENV=production`, `DOJAH_API_KEY`, `DOJAH_APP_ID`, `ENFORCE_LIVE_BIOMETRICS=true`) are enabled prior to high-volume public launch.

- **Next Scheduled DPIA Review**: Every 12 months, or immediately prior to introducing any new biometric processor, automated decision-making model, or cross-border sub-processor.
