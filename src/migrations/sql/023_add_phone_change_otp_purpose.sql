-- Migration 023: Extend otp_verifications.purpose ENUM to support OTP-verified phone number changes
ALTER TABLE otp_verifications
  MODIFY COLUMN purpose ENUM('registration', 'login', 'password_reset', 'phone_change') NOT NULL;
