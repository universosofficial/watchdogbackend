-- Migration 028: Allow nullable user email for phone-first accounts & clear legacy synthetic placeholders
-- Pure MySQL 8.4 syntax. MySQL UNIQUE KEY uq_users_email allows multiple NULL values.

ALTER TABLE users
  MODIFY COLUMN email VARCHAR(255) NULL DEFAULT NULL;

UPDATE users
  SET email = NULL
  WHERE email LIKE '%@phone.digitalwatchdog.ng';
