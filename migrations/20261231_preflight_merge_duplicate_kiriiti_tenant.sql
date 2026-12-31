-- Read-only preflight for 20261231_merge_duplicate_kiriiti_tenant.sql.
-- Run these queries against the production application database BEFORE running
-- the merge. This file performs no INSERT, UPDATE, DELETE, ALTER, or DROP.
--
-- IMPORTANT: phpMyAdmin may have information_schema selected. The application
-- tables (tenants, contacts, etc.) do NOT exist in information_schema. Run
-- section 0 FIRST, by itself. If selected_database is NULL, information_schema,
-- mysql, performance_schema, or sys, STOP. In phpMyAdmin click the actual
-- welfare PWA database in the LEFT sidebar, then rerun section 0. Only after
-- selected_database shows the welfare PWA database should you run sections 1-7.
--
-- Section 0 also lists schemas containing the expected application tables to
-- help identify the correct database. Do not guess a database name.

-- 0A. Confirm the database currently selected in phpMyAdmin.
SELECT DATABASE() AS selected_database;

-- 0B. Discover candidate application databases containing the required tables.
-- This query is safe even when information_schema is the selected database.
SELECT TABLE_SCHEMA,
       SUM(TABLE_NAME='tenants') AS has_tenants,
       SUM(TABLE_NAME='contacts') AS has_contacts,
       SUM(TABLE_NAME='contact_groups') AS has_contact_groups,
       SUM(TABLE_NAME='contact_group_members') AS has_memberships,
       SUM(TABLE_NAME='tenant_device_bindings') AS has_device_bindings,
       SUM(TABLE_NAME='tenant_registration_codes') AS has_registration_codes
FROM information_schema.TABLES
WHERE TABLE_SCHEMA NOT IN
      ('information_schema','mysql','performance_schema','sys')
  AND TABLE_NAME IN
      ('tenants','contacts','contact_groups','contact_group_members',
       'tenant_device_bindings','tenant_registration_codes')
GROUP BY TABLE_SCHEMA
HAVING has_tenants=1
ORDER BY TABLE_SCHEMA;

-- IMPORTANT: Stop after section 0 if the selected database is not the
-- application database. Select the correct database in phpMyAdmin and then
-- execute sections 1-7. Do not run the merge migration until the preflight
-- results have been reviewed.

-- 1. Confirm the exact two tenant records.
SELECT tenant_id,name,slug,status
FROM tenants
WHERE tenant_id IN (
  '00000000-0000-4000-8000-000000000001',
  'c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
)
ORDER BY tenant_id;

-- 2. Confirm the expected groups and their current metadata.
SELECT tenant_id,remoteId,name,description,updatedAt,archived
FROM contact_groups
WHERE (tenant_id='00000000-0000-4000-8000-000000000001'
       AND remoteId='d9ce5efb-c1da-4f54-b67d-428dd11c123f')
   OR (tenant_id='c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
       AND remoteId='c4c1d829-aa04-40a7-a436-7e5f22da95aa');

-- 3. Count the data that will be consolidated.
SELECT 'contacts' AS data_type,tenant_id,COUNT(*) AS row_count
FROM contacts
WHERE tenant_id IN (
  '00000000-0000-4000-8000-000000000001',
  'c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
)
GROUP BY tenant_id
UNION ALL
SELECT 'groups',tenant_id,COUNT(*)
FROM contact_groups
WHERE tenant_id IN (
  '00000000-0000-4000-8000-000000000001',
  'c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
)
GROUP BY tenant_id
UNION ALL
SELECT 'memberships',tenant_id,COUNT(*)
FROM contact_group_members
WHERE tenant_id IN (
  '00000000-0000-4000-8000-000000000001',
  'c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
)
GROUP BY tenant_id
UNION ALL
SELECT 'device_bindings',tenant_id,COUNT(*)
FROM tenant_device_bindings
WHERE tenant_id IN (
  '00000000-0000-4000-8000-000000000001',
  'c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
)
GROUP BY tenant_id
UNION ALL
SELECT 'registration_codes',tenant_id,COUNT(*)
FROM tenant_registration_codes
WHERE tenant_id IN (
  '00000000-0000-4000-8000-000000000001',
  'c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
)
GROUP BY tenant_id
ORDER BY data_type,tenant_id;

-- 4. Any returned row means phone-number collisions must be reconciled
-- before the merge. This matches the destination unique index.
SELECT phoneNumber,COUNT(*) AS occurrences
FROM contacts
WHERE tenant_id IN (
  '00000000-0000-4000-8000-000000000001',
  'c4b4c163-2ebc-4b3b-bcb1-7eb972682a12'
)
  AND phoneNumber IS NOT NULL AND phoneNumber<>''
GROUP BY phoneNumber
HAVING COUNT(*)>1
ORDER BY occurrences DESC,phoneNumber;

-- 5. Any returned row indicates the same device is represented in both
-- tenant records. Resolve it before merging.
SELECT old_binding.device_id,
       old_binding.status AS old_tenant_status,
       canonical_binding.status AS canonical_tenant_status
FROM tenant_device_bindings AS old_binding
JOIN tenant_device_bindings AS canonical_binding
  ON canonical_binding.device_id=old_binding.device_id
WHERE old_binding.tenant_id='00000000-0000-4000-8000-000000000001'
  AND canonical_binding.tenant_id='c4b4c163-2ebc-4b3b-bcb1-7eb972682a12';

-- 6. Discover EVERY table in this database with a tenant_id column.
-- Review this result before merging; any additional tenant-owned table must
-- be added to the merge plan.
SELECT TABLE_NAME,COLUMN_NAME
FROM information_schema.COLUMNS
WHERE TABLE_SCHEMA=DATABASE()
  AND COLUMN_NAME='tenant_id'
ORDER BY TABLE_NAME;

-- 7. Show foreign keys involving the tables being merged.
SELECT TABLE_NAME,COLUMN_NAME,CONSTRAINT_NAME,
       REFERENCED_TABLE_NAME,REFERENCED_COLUMN_NAME
FROM information_schema.KEY_COLUMN_USAGE
WHERE TABLE_SCHEMA=DATABASE()
  AND (
    TABLE_NAME IN ('contacts','contact_groups','contact_group_members',
                   'tenant_device_bindings','tenant_registration_codes')
    OR REFERENCED_TABLE_NAME IN ('tenants','contacts','contact_groups')
  )
  AND REFERENCED_TABLE_NAME IS NOT NULL
ORDER BY TABLE_NAME,CONSTRAINT_NAME,ORDINAL_POSITION;
