# Live Production Hardening & NDPA Go-Live Sign-Off Checklist

Use this checklist before onboarding public/commercial production traffic on **Watchdog by Univasos** (`https://www.univaswatchdog.com`).

---

## 1. Completed Technical Controls (Phases 1–3 — Deployed Live)
- [x] **Fail-Closed Auth & Sessions**: Production startup rejects missing/weak `JWT_SECRET`; query-string `?token=` auth removed; immediate server-side JWT revocation via `token_version` on logout, password change, password reset, and account deletion; account-enumeration protection on phone login.
- [x] **Identity & Deal Anti-Tamper**: Verified legal name locked (`403 VERIFIED_IDENTITY_LOCKED`); phone updates require SMS OTP (`phone_change`); phone-targeted deals block unauthorized claiming (`403 DEAL_INVITE_PHONE_MISMATCH`); Trust Radar & Registry endpoints require auth + relationship checks; unverified email signup disabled in production (`403`).
- [x] **Strict NDPA 2023 Consent & Rights**: Immutable `user_consents` and `dsar_logs` tables (Migration `024`); strict `=== true` affirmative opt-in for Terms, 18+ age, biometric liveness, and Government ID; self-service one-click consent withdrawal in *Profile* physically deleting files from Cloudinary; full data portability JSON export; true cloud + DB erasure on account deletion; automated storage-limitation purge (`retentionService.js`).
- [x] **Transient Biometric Minimization**: Raw facial snapshots discarded immediately by default (`STORE_RAW_BIOMETRIC_SELFIE=false`).
- [x] **Binary Magic-Byte File Security**: Real file header validation (`PNG`, `JPEG`, `WebP`, `PDF`, `DOCX`, `DOC`) on evidence, avatars, Government IDs, and selfies; `X-Content-Type-Options: nosniff`, `Content-Security-Policy: default-src 'none'; sandbox`, and safe `attachment` disposition on non-image/non-PDF downloads.
- [x] **Webhook, SSRF & Mock Lockdown**: All mock WhatsApp, Telegram, and Email endpoints strictly blocked in production (`403`); fail-closed webhook signature checks for WhatsApp (`X-Hub-Signature-256`), Telegram (`X-Telegram-Bot-Api-Secret-Token`), Email (`X-Email-Webhook-Secret`), and WWS (`X-WWS-Signature`); DNS-rebinding & IPv6/CGNAT/internal SSRF protection + `redirect: 'error'` + masked webhook secrets on list.
- [x] **HTTP Security Headers & Android APK Hardening**: Strict Vercel HSTS, CSP, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`, `Permissions-Policy`; API `X-Request-Id` correlation & production CSP; immutable `security_audit_logs` (Migration `025`); Android APK hardened with `allowBackup="false"` and `usesCleartextTraffic="false"`.

---

## 2. Client / Operations Action Items Before Full Commercial Launch
- [ ] **Enable Live Dojah Verification**: Add live `DOJAH_API_KEY`, `DOJAH_APP_ID`, `DOJAH_ENV=production`, and `ENFORCE_LIVE_BIOMETRICS=true` in Railway Variables so sandbox verification is strictly disabled in production.
- [ ] **Configure Channel Webhook Secrets (when activating WhatsApp/Telegram/Email bots)**:
  - WhatsApp Cloud API: set `WHATSAPP_APP_SECRET`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_ACCESS_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID` in Railway.
  - Telegram Bot: set `TELEGRAM_WEBHOOK_SECRET` and register the same token via Telegram `setWebhook(secret_token=...)`.
  - Inbound Email: set `EMAIL_WEBHOOK_SECRET` in Railway.
- [ ] **Activate Legal & Privacy Mailboxes**: Ensure `privacy@univaswatchdog.com` (DPO / DSARs / NDPA § 37 human review) and `legal@univaswatchdog.com` (Terms / arbitration notices) are live monitored inboxes.
- [ ] **Signed Release APK / Play Store Keystore**: Before publishing to Google Play Store, generate a production upload keystore and build a signed `.aab` / release `.apk` (the current `Watchdog-v1.0.apk` is signed with the debug keystore for direct client testing).
- [ ] **NDPC Registration Assessment**: Once processing reaches NDPC thresholds for a *Data Controller of Major Importance* (or processing sensitive/biometric data at commercial scale), register with the Nigeria Data Protection Commission (NDPC) and designate a formal Data Protection Officer (DPO) and DPCO for annual NDPA compliance audits.
- [ ] **Railway Cost Hygiene**: Remove unused secondary MySQL service(s) and idle separate Railway projects identified during the earlier billing audit to keep monthly hosting costs lean.
