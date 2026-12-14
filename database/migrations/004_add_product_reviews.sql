-- Migration: 004_add_product_reviews.sql
-- Product reviews and moderation records. Execute manually after a backup.

CREATE TABLE IF NOT EXISTS product_reviews (
  id VARCHAR(64) NOT NULL,
  customer_id VARCHAR(64) NOT NULL,
  order_id VARCHAR(64) NOT NULL,
  order_item_id BIGINT UNSIGNED NOT NULL,
  product_id VARCHAR(64) NOT NULL,
  rating TINYINT UNSIGNED NOT NULL,
  review_text TEXT NOT NULL,
  expected_photo_count TINYINT UNSIGNED NOT NULL DEFAULT 0,
  status ENUM('pending', 'approved', 'rejected') NOT NULL DEFAULT 'pending',
  moderation_note VARCHAR(500) NULL DEFAULT NULL,
  moderated_by VARCHAR(64) NULL DEFAULT NULL,
  moderated_at TIMESTAMP NULL DEFAULT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_review_customer_order_product (customer_id, order_id, product_id),
  KEY idx_reviews_product_status (product_id, status),
  KEY idx_reviews_customer_id (customer_id),
  KEY idx_reviews_order_id (order_id),
  KEY idx_reviews_order_item_id (order_item_id),
  KEY idx_reviews_status_created (status, created_at),
  CONSTRAINT fk_reviews_customer FOREIGN KEY (customer_id) REFERENCES customers (id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_reviews_order FOREIGN KEY (order_id) REFERENCES orders (id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_reviews_order_item FOREIGN KEY (order_item_id) REFERENCES order_items (id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT fk_reviews_product FOREIGN KEY (product_id) REFERENCES products (id)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT chk_reviews_rating CHECK (rating BETWEEN 1 AND 5)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS review_images (
  id VARCHAR(64) NOT NULL,
  review_id VARCHAR(64) NOT NULL,
  storage_path VARCHAR(500) NOT NULL,
  mime_type VARCHAR(50) NOT NULL,
  file_size_bytes INT UNSIGNED NOT NULL,
  sort_order TINYINT UNSIGNED NOT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (id),
  UNIQUE KEY uq_review_image_order (review_id, sort_order),
  KEY idx_review_images_review_id (review_id),
  CONSTRAINT fk_review_images_review FOREIGN KEY (review_id) REFERENCES product_reviews (id)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT chk_review_image_order CHECK (sort_order BETWEEN 1 AND 5)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
