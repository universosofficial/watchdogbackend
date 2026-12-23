-- Migration 024: NDPA 2023 Consent Audit Ledger & DSAR / Sensitive Artifact Access Log
CREATE TABLE IF NOT EXISTS user_consents (
  id VARCHAR(36) PRIMARY KEY,
  user_id VARCHAR(36) NOT NULL,
  consent_type ENUM(
    'terms_privacy',
    'age_attestation',
    'biometric_liveness',
    'government_id',
    'cross_border_transfer'
  ) NOT NULL,
  status ENUM('granted', 'withdrawn') NOT NULL DEFAULT 'granted',
  policy_version VARCHAR(32) NOT NULL DEFAULT '2.1',
  consent_text_hash VARCHAR(64) NULL,
  ip_address VARCHAR(64) NULL,
  user_agent VARCHAR(512) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_user_consents_user_type (user_id, consent_type, created_at),
  CONSTRAINT fk_user_consents_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS dsar_logs (
  id VARCHAR(36) PRIMARY KEY,
  user_id VARCHAR(36) NOT NULL,
  request_type ENUM(
    'data_export',
    'account_erasure',
    'consent_withdrawal',
    'kyc_artifact_access'
  ) NOT NULL,
  status ENUM('completed', 'failed') NOT NULL DEFAULT 'completed',
  details_json JSON NULL,
  ip_address VARCHAR(64) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_dsar_logs_user_created (user_id, created_at),
  CONSTRAINT fk_dsar_logs_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
