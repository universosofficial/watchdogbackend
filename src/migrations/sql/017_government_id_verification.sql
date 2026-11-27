-- Migration 017: Government ID Verification (National ID / NIN, Driver's License, Voter's Card, Passport)
-- Replaces mandatory bank name matching with sovereign Government ID upload

ALTER TABLE `users`
  ADD COLUMN `id_type` VARCHAR(50) NULL AFTER `kyc_tier`,
  ADD COLUMN `id_number` VARCHAR(100) NULL AFTER `id_type`,
  ADD COLUMN `id_document_url` TEXT NULL AFTER `id_number`,
  ADD COLUMN `id_status` ENUM('unverified', 'pending', 'verified', 'rejected') NOT NULL DEFAULT 'unverified' AFTER `id_document_url`,
  ADD COLUMN `id_verified_at` TIMESTAMP NULL AFTER `id_status`;

ALTER TABLE `businesses`
  ADD COLUMN `id_type` VARCHAR(50) NULL AFTER `business_tier`,
  ADD COLUMN `id_number` VARCHAR(100) NULL AFTER `id_type`,
  ADD COLUMN `id_document_url` TEXT NULL AFTER `id_number`,
  ADD COLUMN `id_status` ENUM('unverified', 'pending', 'verified', 'rejected') NOT NULL DEFAULT 'unverified' AFTER `id_document_url`,
  ADD COLUMN `id_verified_at` TIMESTAMP NULL AFTER `id_status`;

CREATE TABLE IF NOT EXISTS `id_verification_logs` (
  `id` VARCHAR(36) NOT NULL,
  `user_id` VARCHAR(36) NOT NULL,
  `business_id` VARCHAR(36) NULL,
  `id_type` VARCHAR(50) NOT NULL,
  `id_number` VARCHAR(100) NOT NULL,
  `id_document_url` TEXT NULL,
  `status` ENUM('pending', 'verified', 'rejected') NOT NULL DEFAULT 'verified',
  `notes` VARCHAR(255) NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_id_logs_user` (`user_id`),
  KEY `idx_id_logs_business` (`business_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
