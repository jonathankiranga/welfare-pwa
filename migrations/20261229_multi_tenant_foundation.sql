-- Multi-tenant foundation migration for the Welfare PWA.
-- Target: MySQL 8 / MariaDB on SmarterNow Hosting.
--
-- SAFETY:
-- 1. Take a verified backup of the target MySQL/MariaDB database before running this migration.
-- 2. Run against a staging database first and verify row counts.
-- 3. This migration is additive except for replacing the global contact-phone
--    unique index with a tenant-scoped unique index.
-- 4. It does not change application behaviour by itself. Deploy the matching
--    tenant-aware server code only after this migration has been verified.
--
-- Existing records are assigned to the initial Kiriiti tenant. The initial tenant ID is stable so this script can be resumed safely before
-- the ALTER statements, and application code can resolve the tenant by slug.

CREATE TABLE IF NOT EXISTS tenants (
  tenant_id VARCHAR(36) NOT NULL,
  name VARCHAR(255) NOT NULL,
  slug VARCHAR(80) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id),
  UNIQUE KEY uq_tenants_slug (slug)
);

INSERT INTO tenants (tenant_id, name, slug, status, created_at, updated_at)
SELECT '00000000-0000-4000-8000-000000000001', 'Kiriiti', 'kiriiti', 'active', UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000, UNIX_TIMESTAMP(CURRENT_TIMESTAMP(3)) * 1000
WHERE NOT EXISTS (SELECT 1 FROM tenants WHERE slug = 'kiriiti');

-- Administrator membership is separate from the server's signing secret.
-- Existing ADMIN_USER login is mapped to this tenant by application code.
CREATE TABLE IF NOT EXISTS tenant_admins (
  tenant_id VARCHAR(36) NOT NULL,
  username VARCHAR(190) NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  role VARCHAR(32) NOT NULL DEFAULT 'admin',
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  PRIMARY KEY (tenant_id, username),
  KEY idx_tenant_admin_username (username)
);

-- Registration codes are stored as hashes; raw codes are returned only once
-- by the authenticated PWA administrator workflow.
CREATE TABLE IF NOT EXISTS tenant_registration_codes (
  code_id VARCHAR(36) NOT NULL,
  tenant_id VARCHAR(36) NOT NULL,
  code_hash CHAR(64) NOT NULL,
  expires_at BIGINT NOT NULL,
  max_uses INT NOT NULL DEFAULT 1,
  uses INT NOT NULL DEFAULT 0,
  revoked TINYINT NOT NULL DEFAULT 0,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (code_id),
  UNIQUE KEY uq_tenant_registration_code_hash (code_hash),
  KEY idx_tenant_registration_codes_tenant (tenant_id)
);

-- Add tenant ownership to the existing source-of-truth tables.
ALTER TABLE contact_groups ADD COLUMN tenant_id VARCHAR(36) NULL;
ALTER TABLE contacts ADD COLUMN tenant_id VARCHAR(36) NULL;

UPDATE contact_groups
SET tenant_id = '00000000-0000-4000-8000-000000000001'
WHERE tenant_id IS NULL;

UPDATE contacts
SET tenant_id = '00000000-0000-4000-8000-000000000001'
WHERE tenant_id IS NULL;

-- Retain remoteId as the existing primary key. The tenant-aware indexes
-- enforce tenant ownership and allow duplicate phone numbers across tenants.
ALTER TABLE contact_groups MODIFY COLUMN tenant_id VARCHAR(36) NOT NULL;
ALTER TABLE contacts MODIFY COLUMN tenant_id VARCHAR(36) NOT NULL;

-- The old global unique index must be removed before the tenant-scoped index
-- is created. If this migration is resumed after a partial run, inspect SHOW
-- INDEX FROM contacts and skip whichever operation has already completed.
-- Preflight: if this query returns rows, stop and reconcile the duplicate
-- normalized numbers without deleting contacts before creating the new index.
-- SELECT phoneNumber, COUNT(*) FROM contacts GROUP BY phoneNumber HAVING COUNT(*) > 1;
ALTER TABLE contacts DROP INDEX idx_phoneNumber;
ALTER TABLE contacts ADD UNIQUE INDEX uq_contacts_tenant_phone (tenant_id, phoneNumber);
ALTER TABLE contacts ADD INDEX idx_contacts_tenant_remote (tenant_id, remoteId);
ALTER TABLE contacts ADD INDEX idx_contacts_tenant_group (tenant_id, groupRemoteId);
ALTER TABLE contact_groups ADD INDEX idx_contact_groups_tenant_remote (tenant_id, remoteId);

-- New binding store supports multiple installations and tenants. The old
-- device_bindings table is intentionally retained during rollout so the
-- existing application remains recoverable until tenant-aware code is live.
CREATE TABLE IF NOT EXISTS tenant_device_bindings (
  binding_id VARCHAR(36) NOT NULL,
  tenant_id VARCHAR(36) NOT NULL,
  device_id VARCHAR(128) NOT NULL,
  device_token_hash CHAR(64) NOT NULL,
  status VARCHAR(20) NOT NULL DEFAULT 'active',
  bound_at BIGINT NOT NULL,
  last_seen BIGINT NOT NULL,
  PRIMARY KEY (binding_id),
  UNIQUE KEY uq_tenant_device_id (device_id),
  UNIQUE KEY uq_tenant_device_token_hash (device_token_hash),
  KEY idx_tenant_device_bindings_tenant (tenant_id)
);

-- Preserve the currently bound Android installation as a Kiriiti binding.
-- The token itself is not copied into the new table; only its SHA-256 hash is.
INSERT INTO tenant_device_bindings
  (binding_id, tenant_id, device_id, device_token_hash, status, bound_at, last_seen)
SELECT
  UUID(), '00000000-0000-4000-8000-000000000001', db.bound_device_id, SHA2(db.device_token, 256),
  'active', COALESCE(db.bound_at, 0), COALESCE(db.last_seen, 0)
FROM device_bindings db
WHERE db.bound_device_id IS NOT NULL
  AND db.device_token IS NOT NULL
  AND db.device_token <> ''
  AND NOT EXISTS (
    SELECT 1 FROM tenant_device_bindings tdb
    WHERE tdb.tenant_id = '00000000-0000-4000-8000-000000000001'
      AND tdb.device_id = db.bound_device_id
  );

-- Existing OTP recovery remains restricted to the original Kiriiti device
-- transfer path during this phase; it cannot change a device's tenant.

-- Required post-migration checks:
-- SELECT tenant_id, COUNT(*) FROM contact_groups GROUP BY tenant_id;
-- SELECT tenant_id, COUNT(*) FROM contacts GROUP BY tenant_id;
-- SELECT tenant_id, COUNT(*) FROM tenant_device_bindings GROUP BY tenant_id;
-- SELECT COUNT(*) FROM contacts WHERE tenant_id IS NULL;
-- SELECT COUNT(*) FROM contact_groups WHERE tenant_id IS NULL;
-- SELECT tenant_id, phoneNumber, COUNT(*) FROM contacts
--   GROUP BY tenant_id, phoneNumber HAVING COUNT(*) > 1;
--
-- Do not drop device_bindings or otp_challenges until the new application
-- version is deployed, device registration and sync are verified, and rollback
-- is no longer required.
