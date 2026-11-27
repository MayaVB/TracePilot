ALTER TABLE payments ADD COLUMN merchant_reference VARCHAR(64);

CREATE UNIQUE INDEX uq_payments_merchant_reference ON payments (merchant_id, merchant_reference);
