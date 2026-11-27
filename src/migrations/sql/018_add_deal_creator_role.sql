-- Migration 018: Store per-deal creator role ('buyer' or 'seller') so buyer vs seller role
-- is deterministic per deal independent of global user persona switches.
ALTER TABLE deals
  ADD COLUMN creator_role ENUM('buyer', 'seller') DEFAULT NULL AFTER creator_business_id;
