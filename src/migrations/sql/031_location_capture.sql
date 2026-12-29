-- Migration 031: Device Location Capture & Audit Trail (User Optional + Admin Required)
-- NDPA 2023 compliant: adds 'device_location' to user_consents ledger and stores
-- opt-in user location snapshots + mandatory admin sign-in location logs.

ALTER TABLE user_consents
  MODIFY COLUMN consent_type ENUM(
    'terms_privacy',
    'age_attestation',
    'biometric_liveness',
    'government_id',
    'cross_border_transfer',
    'device_location'
  ) NOT NULL;

ALTER TABLE users
  ADD COLUMN last_latitude DECIMAL(10,7) NULL,
  ADD COLUMN last_longitude DECIMAL(10,7) NULL,
  ADD COLUMN last_location_accuracy INT NULL,
  ADD COLUMN last_location_label VARCHAR(200) NULL,
  ADD COLUMN last_location_at DATETIME NULL,
  ADD COLUMN location_permission_status ENUM('unknown', 'granted', 'denied') NOT NULL DEFAULT 'unknown';

ALTER TABLE admin_accounts
  ADD COLUMN last_login_latitude DECIMAL(10,7) NULL,
  ADD COLUMN last_login_longitude DECIMAL(10,7) NULL,
  ADD COLUMN last_login_location_accuracy INT NULL,
  ADD COLUMN last_login_location_label VARCHAR(200) NULL;

CREATE TABLE IF NOT EXISTS user_location_logs (
  id CHAR(36) PRIMARY KEY,
  actor_type ENUM('user', 'admin') NOT NULL DEFAULT 'user',
  actor_id CHAR(36) NOT NULL,
  deal_id CHAR(36) NULL,
  event_type VARCHAR(64) NOT NULL,
  permission_status ENUM('granted', 'denied') NOT NULL DEFAULT 'granted',
  latitude DECIMAL(10,7) NULL,
  longitude DECIMAL(10,7) NULL,
  accuracy_meters INT NULL,
  location_label VARCHAR(200) NULL,
  ip_address VARCHAR(64) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_loc_actor (actor_type, actor_id, created_at),
  INDEX idx_loc_deal (deal_id, created_at),
  INDEX idx_loc_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
