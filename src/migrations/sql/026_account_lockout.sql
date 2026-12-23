-- Migration 026: Persistent Per-Account Brute-Force Lockout (5 failed attempts -> 15 min lock)
-- Pure MySQL 8.4 syntax. Survives IP rotation and server restarts.

ALTER TABLE users
  ADD COLUMN failed_login_attempts INT NOT NULL DEFAULT 0,
  ADD COLUMN locked_until DATETIME NULL DEFAULT NULL;
