-- 00002 finance core: vendors, customers, bank accounts, treasury transfers, invoices,
-- transactions, payments and idempotency keys.
--
-- Money is NUMERIC(19,4) (never floating point). References between tenant tables use
-- composite (organization_id, <id>) foreign keys, so a row can only reference a row of the
-- SAME organization — tenant isolation is enforced by the database, not only by queries.
-- Rollback: forward-only. On a fresh install drop these tables in reverse order; otherwise restore from backup.

CREATE TABLE vendors (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  vendor VARCHAR(255) NOT NULL,
  category VARCHAR(128) NULL,
  spend NUMERIC(19,4) NOT NULL DEFAULT 0,
  risk VARCHAR(32) NULL,
  score DOUBLE PRECISION NULL,
  status VARCHAR(32) NULL,
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);
CREATE INDEX idx_vendors_org ON vendors (organization_id) WHERE deleted_at IS NULL;

CREATE TABLE customers (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  customer VARCHAR(255) NOT NULL,
  segment VARCHAR(64) NULL,
  arr NUMERIC(19,4) NOT NULL DEFAULT 0,
  health VARCHAR(32) NULL,
  invoices INTEGER NOT NULL DEFAULT 0,
  owner VARCHAR(255) NULL,
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);
CREATE INDEX idx_customers_org ON customers (organization_id) WHERE deleted_at IS NULL;

CREATE TABLE bank_accounts (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  entity_id TEXT NULL,
  institution_name VARCHAR(255) NOT NULL,
  account_type VARCHAR(32) NOT NULL DEFAULT 'checking',
  account_number TEXT NOT NULL,
  account_number_hash TEXT NOT NULL,
  masked_number VARCHAR(32) NULL,
  routing_number VARCHAR(64) NULL,
  currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  balance_current NUMERIC(19,4) NOT NULL DEFAULT 0,
  balance_available NUMERIC(19,4) NOT NULL DEFAULT 0,
  balance_as_of TIMESTAMPTZ NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'active',
  sync_status VARCHAR(32) NULL,
  sync_provider VARCHAR(64) NULL,
  is_connection_active BOOLEAN NOT NULL DEFAULT true,
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id)
);
CREATE INDEX idx_bank_accounts_org ON bank_accounts (organization_id) WHERE deleted_at IS NULL;

CREATE TABLE treasury_transfers (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  source_account_id TEXT NOT NULL,
  destination_account_id TEXT NOT NULL,
  amount NUMERIC(19,4) NOT NULL CHECK (amount > 0),
  currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  status VARCHAR(32) NOT NULL,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (source_account_id <> destination_account_id),
  FOREIGN KEY (organization_id, source_account_id) REFERENCES bank_accounts (organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, destination_account_id) REFERENCES bank_accounts (organization_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_treasury_transfers_org_created ON treasury_transfers (organization_id, created_at DESC);

CREATE TABLE invoices (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  entity_id TEXT NULL,
  vendor_id TEXT NULL,
  customer_id TEXT NULL,
  type VARCHAR(8) NOT NULL DEFAULT 'ap' CHECK (type IN ('ap', 'ar')),
  invoice_number VARCHAR(128) NOT NULL,
  po_number VARCHAR(128) NULL,
  invoice_date DATE NULL,
  due_date DATE NULL,
  received_date DATE NULL,
  amount NUMERIC(19,4) NOT NULL,
  tax_amount NUMERIC(19,4) NULL,
  tax_rate NUMERIC(9,6) NULL,
  currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  base_currency_amount NUMERIC(19,4) NULL,
  exchange_rate NUMERIC(19,8) NULL,
  description TEXT NULL,
  status VARCHAR(32) NOT NULL,
  approval_status VARCHAR(32) NULL,
  payment_status VARCHAR(32) NULL,
  ocr_confidence DOUBLE PRECISION NULL,
  ocr_raw_data JSONB NULL,
  po_match_status VARCHAR(32) NULL,
  po_match_confidence DOUBLE PRECISION NULL,
  tax_validation_status VARCHAR(32) NULL,
  duplicate_check_status VARCHAR(32) NULL,
  payment_terms VARCHAR(64) NULL,
  early_payment_discount NUMERIC(9,6) NULL,
  early_payment_due_date DATE NULL,
  notes TEXT NULL,
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, vendor_id) REFERENCES vendors (organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, customer_id) REFERENCES customers (organization_id, id) ON DELETE RESTRICT
);
-- Duplicate invoice numbers are deliberately allowed: fraud detection flags them (DUPLICATE_INVOICE).
CREATE INDEX idx_invoices_org_type_due ON invoices (organization_id, type, due_date) WHERE deleted_at IS NULL;
CREATE INDEX idx_invoices_org_vendor_number ON invoices (organization_id, vendor_id, invoice_number);

CREATE TABLE transactions (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  entity_id TEXT NULL,
  bank_account_id TEXT NULL,
  external_id TEXT NULL,
  amount NUMERIC(19,4) NOT NULL,
  currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  base_currency_amount NUMERIC(19,4) NULL,
  exchange_rate NUMERIC(19,8) NULL,
  posted_date DATE NOT NULL,
  effective_date DATE NULL,
  description TEXT NOT NULL,
  reference VARCHAR(255) NULL,
  category_id TEXT NULL,
  category_confidence DOUBLE PRECISION NULL,
  vendor_id TEXT NULL,
  customer_id TEXT NULL,
  invoice_id TEXT NULL,
  reconciliation_status VARCHAR(32) NOT NULL DEFAULT 'unreconciled',
  flag_status VARCHAR(32) NOT NULL DEFAULT 'none',
  flag_reason TEXT NULL,
  risk_score DOUBLE PRECISION NOT NULL DEFAULT 0,
  status VARCHAR(32) NOT NULL DEFAULT 'posted',
  source VARCHAR(32) NOT NULL DEFAULT 'manual',
  is_split BOOLEAN NOT NULL DEFAULT false,
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, id),
  FOREIGN KEY (organization_id, bank_account_id) REFERENCES bank_accounts (organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, vendor_id) REFERENCES vendors (organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, customer_id) REFERENCES customers (organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, invoice_id) REFERENCES invoices (organization_id, id) ON DELETE RESTRICT
);
-- Duplicate-import prevention: an external (bank) id may appear once per organization.
CREATE UNIQUE INDEX transactions_org_external_id_key ON transactions (organization_id, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX idx_transactions_org_posted ON transactions (organization_id, posted_date DESC) WHERE deleted_at IS NULL;

CREATE TABLE payments (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  entity_id TEXT NULL,
  batch_id TEXT NULL,
  vendor_id TEXT NULL,
  invoice_id TEXT NULL,
  amount NUMERIC(19,4) NOT NULL CHECK (amount > 0),
  currency CHAR(3) NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  base_currency_amount NUMERIC(19,4) NULL,
  exchange_rate NUMERIC(19,8) NULL,
  rail VARCHAR(32) NOT NULL,
  beneficiary_name VARCHAR(255) NOT NULL,
  beneficiary_account_number TEXT NOT NULL,
  beneficiary_routing_number VARCHAR(64) NULL,
  beneficiary_bank_name VARCHAR(255) NULL,
  remittance_advice TEXT NULL,
  memo TEXT NULL,
  -- Mirrors payment.service.mjs TRANSITIONS; adding a state requires a migration.
  status VARCHAR(32) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'held', 'released', 'cancelled')),
  dual_control_status VARCHAR(32) NULL,
  hold_reason TEXT NULL,
  hold_released_by TEXT NULL,
  hold_released_at TIMESTAMPTZ NULL,
  error_message TEXT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0,
  max_retries INTEGER NOT NULL DEFAULT 3,
  external_payment_id TEXT NULL,
  scheduled_date DATE NULL,
  released_at TIMESTAMPTZ NULL,
  settled_at TIMESTAMPTZ NULL,
  deleted_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  FOREIGN KEY (organization_id, vendor_id) REFERENCES vendors (organization_id, id) ON DELETE RESTRICT,
  FOREIGN KEY (organization_id, invoice_id) REFERENCES invoices (organization_id, id) ON DELETE RESTRICT
);
CREATE INDEX idx_payments_org_created ON payments (organization_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX idx_payments_org_status ON payments (organization_id, status);

CREATE TABLE idempotency_keys (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  scope VARCHAR(64) NOT NULL,
  key VARCHAR(255) NOT NULL,
  request_hash CHAR(64) NOT NULL,
  state VARCHAR(16) NOT NULL CHECK (state IN ('in_progress', 'completed')),
  response_status INTEGER NULL,
  response_data JSONB NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (organization_id, scope, key)
);
CREATE INDEX idx_idempotency_keys_created ON idempotency_keys (created_at);
