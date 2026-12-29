-- Multi-tenant foundation migration for the Welfare PWA.
-- Apply only after taking a TiDB backup and confirming the current schema.
-- This migration is additive and preserves all existing contact/group rows.
-- Existing records are assigned to the first tenant: Kiriiti.

CREATE TABLE IF NOT EXISTS tenants (
  tenant_id VARCHAR(36) NOT NULL,
  name VARCHAR(255) NOT NULL,
  slug VARCHAR(100) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  createdAt BIGINT NOT NULL,
  updatedAt BIGINT NOT NULL,
  PRIMARY KEY (tenant_id),
  UNIQUE KEY uq_tenants_slug (slug)
);

CREATE TABLE IF NOT EXISTS tenant_users (
  tenant_id VARCHAR(36) NOT NULL,
  username VARCHAR(128) NOT NULL,
  role VARCHAR(32) NOT NULL DEFAULT 'admin',
  createdAt BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, username),
  KEY idx_tenant_users_username (username)
);

-- Stable first-tenant identity. Re-running this statement is safe.
INSERT INTO tenants (tenant_id, name, slug, status, createdAt, updatedAt)
SELECT '00000000-0000-4000-8000-000000000001', 'Kiriiti', 'kiriiti', 'active', UNIX_TIMESTAMP() * 1000, UNIX_TIMESTAMP() * 1000
WHERE NOT EXISTS (SELECT 1 FROM tenants WHERE slug = 'kiriiti');

-- Add nullable columns first so existing records are never lost by a failed backfill.
ALTER TABLE contact_groups ADD COLUMN tenant_id VARCHAR(36) NULL;
ALTER TABLE contacts ADD COLUMN tenant_id VARCHAR(36) NULL;
ALTER TABLE device_bindings ADD COLUMN tenant_id VARCHAR(36) NULL;
ALTER TABLE otp_challenges ADD COLUMN tenant_id VARCHAR(36) NULL;

-- Backfill every existing row to Kiriiti. Existing IDs and data remain unchanged.
UPDATE contact_groups SET tenant_id = '00000000-0000-4000-8000-000000000001' WHERE tenant_id IS NULL;
UPDATE contacts SET tenant_id = '00000000-0000-4000-8000-000000000001' WHERE tenant_id IS NULL;
UPDATE device_bindings SET tenant_id = '00000000-0000-4000-8000-000000000001' WHERE tenant_id IS NULL;
UPDATE otp_challenges SET tenant_id = '00000000-0000-4000-8000-000000000001' WHERE tenant_id IS NULL;

-- Record the existing environment-configured administrator as a Kiriiti admin.
-- Replace the username below with the exact current ADMIN_USER before applying.
-- Do not put ADMIN_PASS or JWT_SECRET in this migration.
-- INSERT INTO tenant_users (tenant_id, username, role, createdAt)
-- VALUES ('00000000-0000-4000-8000-000000000001', 'REPLACE_WITH_ADMIN_USER', 'admin', UNIX_TIMESTAMP() * 1000);

-- Tenant-scoped contact uniqueness. The old global unique index is removed only
-- after the tenant backfill, allowing the same phone number in different tenants.
ALTER TABLE contacts DROP INDEX idx_phoneNumber;
ALTER TABLE contacts ADD UNIQUE INDEX uq_contacts_tenant_phone (tenant_id, phoneNumber);
ALTER TABLE contacts ADD INDEX idx_contacts_tenant_remote (tenant_id, remoteId);
ALTER TABLE contact_groups ADD INDEX idx_groups_tenant_remote (tenant_id, remoteId);
ALTER TABLE device_bindings ADD INDEX idx_device_bindings_tenant (tenant_id);
ALTER TABLE otp_challenges ADD INDEX idx_otp_challenges_tenant (tenant_id);

-- IMPORTANT:
-- Do not make tenant_id NOT NULL or change device_bindings' primary key in this
-- migration. Those steps require the application-side tenant-aware device
-- registration and verified device uniqueness design. They are a subsequent,
-- separately tested migration.
