-- Migration 027: Hybrid 0-Cost KYC (Duplicate ID Hash Prevention + Admin Review Queue + Platform Admin Flag)
-- Pure MySQL 8.4 syntax.

ALTER TABLE users
  ADD COLUMN id_number_hash VARCHAR(64) NULL AFTER nin_hash,
  ADD COLUMN id_review_notes VARCHAR(500) NULL AFTER id_verified_at,
  ADD COLUMN id_reviewed_by CHAR(36) NULL AFTER id_review_notes,
  ADD COLUMN id_reviewed_at DATETIME NULL AFTER id_reviewed_by,
  ADD COLUMN verification_method VARCHAR(40) NULL AFTER id_reviewed_at,
  ADD COLUMN is_platform_admin TINYINT(1) NOT NULL DEFAULT 0 AFTER verification_method,
  ADD INDEX idx_users_id_number_hash (id_number_hash),
  ADD INDEX idx_users_id_status (id_status);
