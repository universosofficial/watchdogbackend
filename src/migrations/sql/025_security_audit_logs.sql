-- Migration 025: Immutable Security Audit Logs (Phase 3 Operational Security & NDPA Accountability)
-- Pure MySQL 8.4 syntax. Never stores passwords, OTPs, raw tokens, or plain-text ID numbers.

CREATE TABLE IF NOT EXISTS security_audit_logs (
  id CHAR(36) NOT NULL PRIMARY KEY,
  event_type VARCHAR(80) NOT NULL,
  severity ENUM('info', 'warning', 'critical') NOT NULL DEFAULT 'info',
  actor_user_id CHAR(36) NULL,
  actor_business_id CHAR(36) NULL,
  ip_address VARCHAR(64) NULL,
  user_agent VARCHAR(512) NULL,
  request_id VARCHAR(64) NULL,
  details_json JSON NULL,
  created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_sec_audit_event (event_type, created_at),
  INDEX idx_sec_audit_user (actor_user_id, created_at),
  INDEX idx_sec_audit_severity (severity, created_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
