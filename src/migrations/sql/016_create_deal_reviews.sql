-- 016_create_deal_reviews.sql
-- Digital Watchdog Reputation Engine: Ratings & Reviews for Completed Deals

CREATE TABLE IF NOT EXISTS `deal_reviews` (
  `id` VARCHAR(36) PRIMARY KEY,
  `deal_id` VARCHAR(36) NOT NULL,
  `reviewer_business_id` VARCHAR(36) NOT NULL,
  `reviewee_business_id` VARCHAR(36) NOT NULL,
  `rating` TINYINT NOT NULL CHECK (`rating` BETWEEN 1 AND 5),
  `comment` TEXT DEFAULT NULL,
  `created_at` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE KEY `uk_deal_reviewer` (`deal_id`, `reviewer_business_id`),
  KEY `idx_reviewee` (`reviewee_business_id`),
  CONSTRAINT `fk_review_deal` FOREIGN KEY (`deal_id`) REFERENCES `deals` (`id`) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
