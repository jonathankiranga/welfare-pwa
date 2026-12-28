# Smarternow PWA — welfare.smarternowapps.co.ke
Admin + API for contacts/groups. One-way full-snapshot fetch for Android, archive-only contact management, and single-device binding.

## Stack
- Node.js Express on Render
- MySQL TiDB (`gateway01.ap-southeast-1.prod.aws.tidbcloud.com:4000`)
- Endpoints: `POST /api/device/register`, `POST /api/device/request-otp`, `POST /api/device/transfer`, `POST /api/admin/login`, `GET /api/contacts.json` (full snapshot), `POST /api/contacts/upsert`, `POST /api/contacts/bulk-import`, `POST /api/contacts/archive`, `GET /health`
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
