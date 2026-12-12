-- Migration 019: Legal Hardening, NDPA 2023 Consent/Erasure & Section 84 Evidence Act Integrity
ALTER TABLE `users`
  ADD COLUMN `is_active` BOOLEAN NOT NULL DEFAULT TRUE AFTER `kyc_tier`,
  ADD COLUMN `biometric_consent_at` DATETIME NULL AFTER `privacy_accepted_at`,
  ADD COLUMN `terms_accepted_ip` VARCHAR(45) NULL AFTER `terms_version`;

ALTER TABLE `agreement_acceptances`
  ADD COLUMN `terms_hash` VARCHAR(64) NULL AFTER `ip_address`,
  ADD COLUMN `user_agent` VARCHAR(255) NULL AFTER `terms_hash`;
