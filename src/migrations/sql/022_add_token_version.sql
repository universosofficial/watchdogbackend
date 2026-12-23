-- Migration 022: Add token_version column to users for immediate JWT revocation on logout, password reset, and deactivation
ALTER TABLE users
  ADD COLUMN token_version INT NOT NULL DEFAULT 1;
