-- Migration 029: Admin Portal Moderation, Pre-Verification User Review & AI Warning System
-- Pure MySQL 8.4 syntax.

ALTER TABLE users
  ADD COLUMN moderation_status ENUM('active', 'warned', 'restricted', 'blocked') NOT NULL DEFAULT 'active' AFTER is_platform_admin,
  ADD COLUMN moderation_reason VARCHAR(500) NULL AFTER moderation_status,
  ADD COLUMN moderated_by CHAR(36) NULL AFTER moderation_reason,
  ADD COLUMN moderated_at DATETIME NULL AFTER moderated_by,
  ADD COLUMN restriction_expires_at DATETIME NULL AFTER moderated_at,
  ADD COLUMN warning_count INT NOT NULL DEFAULT 0 AFTER restriction_expires_at,
  ADD COLUMN risk_score INT NOT NULL DEFAULT 0 AFTER warning_count,
  ADD INDEX idx_users_moderation_status (moderation_status),
  ADD INDEX idx_users_risk_score (risk_score);

CREATE TABLE IF NOT EXISTS user_warnings (
  id CHAR(36) NOT NULL,
  user_id CHAR(36) NOT NULL,
  deal_id CHAR(36) NULL,
  source ENUM('ai', 'admin') NOT NULL DEFAULT 'ai',
  severity ENUM('low', 'medium', 'high', 'critical') NOT NULL DEFAULT 'medium',
  category VARCHAR(64) NOT NULL,
  title VARCHAR(160) NOT NULL,
  message TEXT NOT NULL,
  signals_json JSON NULL,
  risk_score INT NOT NULL DEFAULT 0,
  status ENUM('active', 'acknowledged', 'dismissed', 'escalated') NOT NULL DEFAULT 'active',
  created_by_admin_id CHAR(36) NULL,
  reviewed_by_admin_id CHAR(36) NULL,
  reviewed_at DATETIME NULL,
  acknowledged_at DATETIME NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  INDEX idx_user_warnings_user_status (user_id, status, created_at),
  INDEX idx_user_warnings_deal (deal_id, created_at),
  INDEX idx_user_warnings_queue (status, severity, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS admin_moderation_actions (
  id CHAR(36) NOT NULL,
  admin_user_id CHAR(36) NOT NULL,
  target_user_id CHAR(36) NULL,
  target_deal_id CHAR(36) NULL,
  action_type VARCHAR(64) NOT NULL,
  previous_status VARCHAR(64) NULL,
  new_status VARCHAR(64) NULL,
  reason VARCHAR(500) NULL,
  metadata_json JSON NULL,
  ip_address VARCHAR(64) NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  INDEX idx_admin_mod_target (target_user_id, created_at),
  INDEX idx_admin_mod_admin (admin_user_id, created_at),
  INDEX idx_admin_mod_created (created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
