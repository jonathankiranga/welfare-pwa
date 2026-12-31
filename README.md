# Welfare PWA

Multi-tenant organisation administration and API for contacts/groups. Tenant-scoped full snapshots, contact updates from registered Android devices, PWA-managed groups, and one-tenant-per-installation device binding.

## Production hosting

- Application: Node.js 20.x, Express, hosted through cPanel Node.js/Passenger.
- Database: MySQL or MariaDB provided by the same SmarterNow Hosting account.
- Production URL: https://welfare-pwa.smarternowhosting.co.ke/
- Database connection: use the cPanel database hostname and credentials. For a database on the same hosting account, this is normally `localhost:3306`.
- The Android application connects only to the PWA HTTPS API. It must never connect directly to MySQL/MariaDB.

## Stack

- Node.js 20.x
- Express 4
- mysql2/promise
- MySQL/MariaDB
- Endpoints include `POST /api/admin/login`, `POST /api/tenants` (platform administrator), `POST /api/tenant/registration-code`, `POST /api/tenant/registration-code/revoke`, `POST /api/device/register`, `POST /api/device/request-otp`, `POST /api/device/transfer`, `GET /api/device/status`, `GET /api/contacts.json`, `POST /api/contacts/upsert`, `POST /api/contacts/bulk-import`, `POST /api/contacts/archive`, and `GET /health`.
- Admin page: `/admin/`

## Hosting environment variables

Configure these in the cPanel Node.js application environment (or its supported environment file):

```dotenv
DB_HOST=localhost
DB_PORT=3306
DB_USER=cpanel_database_user
DB_PASSWORD=your_database_password
DB_NAME=cpanel_database_name
DB_SSL=false
JWT_SECRET=a-private-random-secret-of-at-least-32-characters
ADMIN_USER=admin
ADMIN_PASS=a-strong-admin-password
PLATFORM_ADMIN_USER=platform-admin
PLATFORM_ADMIN_PASS=a-different-strong-platform-password
PORT=3000
```

Use the exact database and database-user names shown in cPanel; cPanel commonly prefixes both with the hosting account username. Grant that database user **ALL PRIVILEGES** on the PWA database. Do not put database credentials in Android, public JavaScript, or a committed file. Do not reuse the example passwords or publish real credentials.

For a local database, leave `DB_SSL=false`. Enable `DB_SSL=true` only if the hosting provider explicitly requires TLS; provide `DB_CA` if the provider supplies a CA certificate.

## Deploying on cPanel

1. In **MySQL Databases** (or the MySQL Database Wizard), create a dedicated database for the welfare PWA.
2. Create a dedicated database user and grant it all privileges on that database.
3. In **Setup Node.js App**, select Node.js 20.x, set the application root to the deployed repository directory, set the application URL to the welfare PWA domain, and set the startup file to `server.js`.
4. Configure the `DB_*`, `JWT_SECRET`, administrator, and platform-administrator environment variables above. Keep the same `JWT_SECRET` when moving an existing installation so existing signed device tokens remain verifiable.
5. Run the cPanel application's dependency installation (equivalent to `npm install`) and restart the Passenger application.
6. Check `/health`. A database connection alone is not enough: `tenant_schema` must also be true.
7. Complete the data migration and verification below before directing Android installations to the new service.

The app creates the five original base tables if they do not exist, but it does **not** create the cPanel database itself and does not automatically apply the multi-tenant migration. Create the database in cPanel first.

## Moving data from TiDB to hosting MySQL/MariaDB

The application now uses only the `DB_*` configuration. It does not require TiDB or any `TIDB_*` variables.

Do not point the production app at an empty database and assume the existing contacts or device bindings will appear. Migrate the database contents separately:

1. Stop writes to the old PWA while taking the final source backup/export.
2. Export the complete existing TiDB database, including all tables and data. Preserve table names, primary keys, tenant IDs, timestamps, registration-code hashes, device-token hashes, and the legacy binding/OTP tables.
3. Create the target database and user in cPanel and import the schema/data into it. If the source export includes TiDB-specific syntax that MariaDB rejects, convert the dump and resolve those statements before importing; do not discard rows to make the import pass.
4. Confirm that the target contains the expected tables and compare row counts for `contacts`, `contact_groups`, `tenants`, `tenant_admins`, `tenant_registration_codes`, `tenant_device_bindings`, `device_bindings`, and `otp_challenges`.
5. Keep the original `JWT_SECRET` in the new hosting environment. Changing it invalidates existing JWT sessions/device tokens even if the database was copied correctly.
6. Start the PWA on the new host and verify `/health`, administrator login, tenant-scoped contact snapshot, device status, and Android sync.
7. Only after these checks pass should the old TiDB-backed service be retired.

If the target is a completely empty database rather than a full database import, create the original base tables first (the application does this at startup), then apply `migrations/20261229_multi_tenant_foundation.sql` once. That migration is not a repeatable upgrade script. Do not run it on a database that already has the tenant columns/indexes/tables; inspect the schema first.

## Multi-tenant behaviour

- The server derives tenant identity from a verified tenant-admin session or registered device token. Client-supplied tenant IDs are never trusted for authorization.
- Each Android installation is bound to one tenant.
- Contacts and groups are tenant-scoped. Phone-number uniqueness is tenant-scoped.
- The full snapshot endpoint remains `GET /api/contacts.json`; it returns all contacts and groups for the authenticated tenant and does not use a `since` parameter.
- Registered devices can update contacts through the existing upsert route but cannot create or modify group records. Groups remain managed by the PWA.
- The Android application connects to the PWA API over HTTPS and stores its tenant binding locally.

## Bulk contact import

The Admin page supports TXT and CSV imports. TXT files contain one Kenyan phone number per line. CSV files use a `phone` (or `number`) column first and may include a `name` column. Numbers are normalized to `+254XXXXXXXXX`; repeated numbers and numbers already stored for that tenant are skipped. Imports are transactional, and a failed batch is rolled back.

## Device reassignment

A tenant administrator can revoke a device from the Device Binding section. For reassignment, the phone owner must clear the app's data in Android Settings (App info → Storage → Clear data), which removes the old tenant's local contacts, groups, SMS history, pending work, saved gateway credentials and tenant identity. The destination tenant administrator then generates a fresh registration code. A normal registration request cannot move a device between tenants.

## Validation

Run:

```bash
npm install
npm run check
```

`npm run check` validates JavaScript syntax. It does not replace live database migration, tenant-isolation, login, registration, or Android integration tests.
