-- Migration 021: Persistent Bilateral Deal Chat Messages
CREATE TABLE IF NOT EXISTS `deal_messages` (
  `id` VARCHAR(36) NOT NULL,
  `deal_id` VARCHAR(36) NOT NULL,
  `sender_user_id` VARCHAR(36) NOT NULL,
  `sender_business_id` VARCHAR(36) NOT NULL,
  `message_text` TEXT NOT NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  KEY `idx_deal_messages_deal_created` (`deal_id`, `created_at`),
  KEY `idx_deal_messages_sender_biz` (`sender_business_id`),
  CONSTRAINT `fk_deal_messages_deal` FOREIGN KEY (`deal_id`) REFERENCES `deals` (`id`) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `fk_deal_messages_user` FOREIGN KEY (`sender_user_id`) REFERENCES `users` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `fk_deal_messages_biz` FOREIGN KEY (`sender_business_id`) REFERENCES `businesses` (`id`) ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
