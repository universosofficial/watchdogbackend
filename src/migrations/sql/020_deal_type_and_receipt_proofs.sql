-- Migration 020: Support Product & Service Deals, Flexible Bilateral Payment Receipts (Full/Installment),
-- and Dual-Party Delivery / Service Completion Confirmation

-- 1. Add deal_type ('product' | 'service') to deals
ALTER TABLE `deals`
  ADD COLUMN `deal_type` ENUM('product', 'service') NOT NULL DEFAULT 'product' AFTER `creator_role`;

-- 2. Track who recorded a payment proof and whether it is a full payment or installment
ALTER TABLE `payment_records`
  ADD COLUMN `recorded_by_business_id` VARCHAR(36) NULL AFTER `recipient_business_id`;

ALTER TABLE `payment_records`
  ADD COLUMN `payment_type` ENUM('full', 'installment') NOT NULL DEFAULT 'full' AFTER `payment_method`;

ALTER TABLE `payment_records`
  ADD COLUMN `installment_label` VARCHAR(100) NULL AFTER `payment_type`;

-- 3. Track who logged delivery / service completion and dual-party confirmation timestamps
ALTER TABLE `delivery_records`
  ADD COLUMN `recorded_by_business_id` VARCHAR(36) NULL AFTER `deal_id`;

ALTER TABLE `delivery_records`
  ADD COLUMN `seller_confirmed_at` DATETIME NULL AFTER `receipt_date`;

ALTER TABLE `delivery_records`
  ADD COLUMN `buyer_confirmed_at` DATETIME NULL AFTER `seller_confirmed_at`;
