-- Welfare organisations no longer have tenant-level web administrator accounts.
-- The platform administrator provisions tenants and issues Android registration codes.
DROP TABLE IF EXISTS tenant_admins;
