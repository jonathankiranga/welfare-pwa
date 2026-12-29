# Welfare PWA — welfare.smarternowapps.co.ke
Multi-tenant organisation administration and API for contacts/groups. Tenant-scoped full snapshots, contact updates from registered Android devices, PWA-managed groups, and one-tenant-per-installation device binding.

## Stack
- Node.js Express on Render
- MySQL TiDB (`gateway01.ap-southeast-1.prod.aws.tidbcloud.com:4000`)
- Endpoints: `POST /api/admin/login`, `POST /api/tenants` (platform administrator), `POST /api/tenant/registration-code`, `POST /api/tenant/registration-code/revoke`, `POST /api/device/register`, `POST /api/device/request-otp`, `POST /api/device/transfer`, `GET /api/device/status`, `GET /api/contacts.json` (tenant-scoped full snapshot), `POST /api/contacts/upsert` (tenant admin or contact-only device writes), `POST /api/contacts/bulk-import`, `POST /api/contacts/archive`, `GET /health`
- Admin at `/admin` (administrator username/password login)

## Env
```
TIDB_HOST=gateway01.ap-southeast-1.prod.aws.tidbcloud.com
TIDB_PORT=4000
TIDB_USER=xxx
TIDB_PASS=xxx
TIDB_DB=smarternow
TIDB_CA=./certs/tidb-ca.pem
PWA_API_KEY=shared-read-key
DEVICE_BINDING_ENABLED=true
OTP_TTL_SEC=300
ADMIN_USER=admin
ADMIN_PASS=xxx
AT_API_KEY=optional-for-otp-sms
```
Run: `npm install && npm start`


## Bulk contact import

The Admin page supports TXT and CSV contact imports. TXT files contain one Kenyan phone number per line. CSV files use a `phone` (or `number`) column first and may include a `name` column. Numbers are normalized to `+254XXXXXXXXX`; repeated numbers in the file and numbers already stored in TiDB are skipped. Invalid rows are reported in the import summary. Imports are transactional, and a failed batch is rolled back.

Configure these Render environment variables before using the Admin write functions:

- `ADMIN_USER`: administrator login name.
- `ADMIN_PASS`: administrator password.
- `JWT_SECRET`: a private, randomly generated signing secret. Do not use the example value or `dev-secret`.

After deployment, open `/admin/`, sign in, select a contact group (or leave “No group”), preview the file, and import.


## Multi-tenant deployment (staged)

The multi-tenant implementation is being introduced on `feature/multi-tenant-foundation`.
Do not deploy this branch to the live service until the migration has been run against a
backed-up staging database and the matching Android release is available.

### Additional environment variables

- `PLATFORM_ADMIN_USER`: platform-level account used only to create organisations.
- `PLATFORM_ADMIN_PASS`: strong platform-level password. Keep it separate from tenant admin credentials.

Existing `ADMIN_USER` / `ADMIN_PASS` credentials remain mapped to the initial `kiriiti`
tenant for compatibility. Newly provisioned tenant administrators are stored as bcrypt
password hashes in `tenant_admins` and authenticate into their own tenant.

### Database migration

1. Back up TiDB and verify that the backup can be restored.
2. Apply `migrations/20261229_multi_tenant_foundation.sql` to a staging copy first.
3. Verify the post-migration queries at the bottom of that SQL file. Existing groups,
   contacts and the currently bound device must be assigned to the `kiriiti` tenant.
4. Deploy the tenant-aware PWA code only after migration verification.
5. Sign in using the platform administrator credentials to create additional tenants.
6. Sign in as a tenant administrator and generate a one-time Android registration code.
7. Register Android using that code. A device token is bound server-side to one tenant;
   requests do not accept a client-supplied tenant ID as authorization.

The migration deliberately retains the legacy `device_bindings` and `otp_challenges`
tables during rollout. Do not drop them until the migrated device, registration, full
snapshot, contact writes and recovery workflow have been verified.

### Important compatibility boundary

The full-snapshot endpoint remains `GET /api/contacts.json` and continues to return all
contacts and groups for the authenticated tenant on every pull. It requires either a tenant
administrator session or a registered device token. Registered devices can update contacts
through the existing upsert route but cannot create or modify group records; groups remain
managed by the PWA. The tenant metadata is returned alongside the existing
`version`, `generatedAt`, `groups` and `contacts` fields.

The Android application must be updated to collect the registration code, persist the
returned tenant identity, and reject snapshots whose tenant identity does not match its
local binding before this PWA branch can be released to production.

### Explicit device tenant reset

A tenant administrator can revoke a device from the Device Binding section by entering
its exact device ID. This deletes that device's server binding and invalidates its token.
For reassignment, the phone owner must then clear the app's data in Android Settings
(App info → Storage → Clear data). This removes the old tenant's local contacts, groups,
SMS history, pending work, saved gateway credentials and tenant identity. The destination
tenant administrator then generates a fresh registration code for that installation.

A normal registration request cannot move a previously bound device between tenants.
The source tenant administrator must revoke it first, and the local app data must be
cleared before the new registration. The reset action is irreversible for local data
that has not been backed up separately.

Before opening or merging a PWA code change, run `npm run check` to validate the server JavaScript syntax. This check does not replace TiDB migration or API isolation tests.
The public homepage content remains platform-wide and is editable only by the platform administrator; tenant administrators cannot change another organisation's shared landing page.
