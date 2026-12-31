import express from 'express';
import cors from 'cors';
import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import fs from 'fs';
import { randomUUID, createHash, randomBytes, randomInt } from 'crypto';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

// Load the production configuration from the .env file beside server.js.
// override:true makes this file authoritative even if Passenger supplies stale values.
const envPath = fileURLToPath(new URL('./.env', import.meta.url));
const envResult = dotenv.config({ path: envPath, override: true });
if (envResult.error) {
  console.error('Unable to load the required .env file at:', envPath, envResult.error.message);
  process.exit(1);
}

const app = express();
app.use(cors());
app.use(express.json({limit:'2mb'}));
app.use(express.static('public'));
// favicon 204 to avoid 404 log noise
app.get('/favicon.ico', (req,res)=> res.status(204).end());

function tenantIdentityKey(value) {
  return String(value || '').toLowerCase().normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '')
    .replace(/(.)\1+/g, '$1');
}

function normalizePhone(raw) {
  if (!raw) return raw;
  let p = raw.replace(/[^0-9+]/g, '');
  if (p.length === 0) return raw;
  if (p.startsWith('+')) p = p.substring(1);
  if (p.startsWith('254') && p.length >= 12) return '+' + p;
  if (p.startsWith('0') && p.length === 10) return '+254' + p.substring(1);
  if (p.startsWith('7') && p.length === 9) return '+254' + p;
  if (p.length === 12 && p.startsWith('254')) return '+' + p;
  return raw;
}

function buildSsl() {
  // Local cPanel MySQL/MariaDB normally uses an unencrypted localhost socket.
  // Enable TLS only when the hosting provider explicitly requires it.
  const caPath = process.env.DB_CA;
  if (caPath && fs.existsSync(caPath)) {
    return { ca: fs.readFileSync(caPath), minVersion: 'TLSv1.2', rejectUnauthorized: true };
  }
  return { minVersion: 'TLSv1.2', rejectUnauthorized: true };
}
const dbSsl = String(process.env.DB_SSL || '').toLowerCase() === 'true';
const pool = mysql.createPool({
  host: process.env.DB_HOST || 'localhost',
  port: Number(process.env.DB_PORT || 3306),
  user: process.env.DB_USER,
  password: process.env.DB_PASSWORD,
  database: process.env.DB_NAME,
  ssl: dbSsl ? buildSsl() : undefined,
  waitForConnections: true, connectionLimit: 5,
  queueLimit: 0, enableKeepAlive: true
});

// Create the application's base tables inside the database provisioned by the hosting panel.
async function initDb() {
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS contact_groups (remoteId VARCHAR(36) PRIMARY KEY, name VARCHAR(255) NOT NULL, description TEXT, updatedAt BIGINT, archived TINYINT DEFAULT 0)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS contacts (remoteId VARCHAR(36) PRIMARY KEY, name VARCHAR(255), phoneNumber VARCHAR(20), groupRemoteId VARCHAR(36), updatedAt BIGINT, archived TINYINT DEFAULT 0, FOREIGN KEY (groupRemoteId) REFERENCES contact_groups(remoteId), UNIQUE INDEX idx_phoneNumber (phoneNumber))`);
    // Composite tenant keys let the database reject cross-organisation memberships.
    const [contactKey]=await pool.query("SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='contacts' AND INDEX_NAME='uq_contacts_tenant_remote' LIMIT 1");
    if(!contactKey.length) await pool.query('ALTER TABLE contacts ADD UNIQUE INDEX uq_contacts_tenant_remote (tenant_id,remoteId)');
    const [groupKey]=await pool.query("SELECT INDEX_NAME FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='contact_groups' AND INDEX_NAME='uq_contact_groups_tenant_remote' LIMIT 1");
    if(!groupKey.length) await pool.query('ALTER TABLE contact_groups ADD UNIQUE INDEX uq_contact_groups_tenant_remote (tenant_id,remoteId)');
    // Many-to-many memberships. groupRemoteId remains only as a legacy compatibility field.
    await pool.query(`CREATE TABLE IF NOT EXISTS contact_group_members (
      tenant_id VARCHAR(36) NOT NULL,
      contactRemoteId VARCHAR(36) NOT NULL,
      groupRemoteId VARCHAR(36) NOT NULL,
      createdAt BIGINT NOT NULL,
      PRIMARY KEY (tenant_id,contactRemoteId,groupRemoteId),
      INDEX idx_cgm_group (tenant_id,groupRemoteId),
      INDEX idx_cgm_contact (tenant_id,contactRemoteId),
      CONSTRAINT fk_cgm_contact_tenant FOREIGN KEY (tenant_id,contactRemoteId) REFERENCES contacts(tenant_id,remoteId) ON DELETE CASCADE,
      CONSTRAINT fk_cgm_group_tenant FOREIGN KEY (tenant_id,groupRemoteId) REFERENCES contact_groups(tenant_id,remoteId) ON DELETE CASCADE
    )`);
    // Upgrade a membership table created by an earlier rollout that lacked composite tenant foreign keys.
    const [contactFk]=await pool.query("SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME='contact_group_members' AND CONSTRAINT_NAME='fk_cgm_contact_tenant' LIMIT 1");
    if(!contactFk.length) await pool.query('ALTER TABLE contact_group_members ADD CONSTRAINT fk_cgm_contact_tenant FOREIGN KEY (tenant_id,contactRemoteId) REFERENCES contacts(tenant_id,remoteId) ON DELETE CASCADE');
    const [groupFk]=await pool.query("SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS WHERE CONSTRAINT_SCHEMA=DATABASE() AND TABLE_NAME='contact_group_members' AND CONSTRAINT_NAME='fk_cgm_group_tenant' LIMIT 1");
    if(!groupFk.length) await pool.query('ALTER TABLE contact_group_members ADD CONSTRAINT fk_cgm_group_tenant FOREIGN KEY (tenant_id,groupRemoteId) REFERENCES contact_groups(tenant_id,remoteId) ON DELETE CASCADE');
    // Idempotently migrate every legacy single-group assignment into the membership table.
    await pool.query(`INSERT IGNORE INTO contact_group_members (tenant_id,contactRemoteId,groupRemoteId,createdAt) SELECT tenant_id,remoteId,groupRemoteId,COALESCE(updatedAt,UNIX_TIMESTAMP()*1000) FROM contacts WHERE tenant_id IS NOT NULL AND groupRemoteId IS NOT NULL`);
    await pool.query(`CREATE TABLE IF NOT EXISTS device_bindings (api_key VARCHAR(64) PRIMARY KEY, bound_device_id VARCHAR(128), device_token VARCHAR(512), bound_at BIGINT, last_seen BIGINT)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS otp_challenges (api_key VARCHAR(64) PRIMARY KEY, otp_hash VARCHAR(128), expires_at BIGINT, attempts TINYINT DEFAULT 0)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS site_content (keyName VARCHAR(64) PRIMARY KEY, value TEXT, updatedAt BIGINT)`);
    // Seed default homepage content if empty
    const [existing] = await pool.query(`SELECT * FROM site_content WHERE keyName='homepage'`);
    if (existing.length === 0) {
      await pool.query(`INSERT INTO site_content VALUES (?,?,?)`, ['homepage', JSON.stringify({title:'Smarternow Welfare', subtitle:'Private System — Staff Access Only', message:'This is a closed internal system for authorized staff. Please log in to manage groups and contacts.'}), Date.now()]);
    }
    // Normalize legacy phone formats only. Do not perform global duplicate
    // deletion or recreate a global unique index: phone uniqueness is now
    // tenant-scoped and two organisations may legitimately share a number.
    try {
      const [existingContacts] = await pool.query('SELECT remoteId, phoneNumber FROM contacts WHERE phoneNumber IS NOT NULL AND phoneNumber != ""');
      for (const c of existingContacts) {
        const normalized = normalizePhone(c.phoneNumber);
        if (normalized !== c.phoneNumber) {
          await pool.query('UPDATE contacts SET phoneNumber = ? WHERE remoteId = ?', [normalized, c.remoteId]);
        }
      }
    } catch (migrateErr) {
      console.warn('Phone normalization skipped:', migrateErr.message);
    }
  } catch (e) {
    console.error('Database initialization failed. Check DB_HOST, DB_PORT, DB_USER, DB_PASSWORD and DB_NAME, and confirm the database/user exist with privileges:', e.message);
  }
}

// Passenger loads this ES module through its CommonJS loader. Keep database
// initialisation asynchronous without top-level await, then start listening.
// Tenant context comes only from a registered Android device token.
const jwtSecret = () => process.env.JWT_SECRET || '';
const isJwtConfigured = () => !!process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32 && process.env.JWT_SECRET !== 'dev-secret';
const hashToken = token => createHash('sha256').update(String(token)).digest('hex');
async function resolveTenantContext(req) {
  if (!isJwtConfigured()) return null;
  const adminToken=req.header('X-Admin-Token');
  const selectedTenantId=String(req.header('X-Tenant-ID')||'').trim();
  if(adminToken && selectedTenantId){
    let admin; try{admin=jwt.verify(adminToken,jwtSecret());}catch{return null;}
    if(admin.role==='platform_admin'){
      const [tenantRows]=await pool.query("SELECT tenant_id,name FROM tenants WHERE tenant_id=? AND status='active' LIMIT 1",[selectedTenantId]);
      if(tenantRows.length) return {tenantId:tenantRows[0].tenant_id,tenantName:tenantRows[0].name,authType:'platform_admin',username:admin.username};
    }
  }
  const token = req.header('X-Device-Token') || req.header('X-API-Key');
  if (!token) return null;
  let p; try { p = jwt.verify(token, jwtSecret()); } catch { return null; }
  if (!p.device_id) return null;
  const [rows] = await pool.query("SELECT b.tenant_id,t.name AS tenant_name FROM tenant_device_bindings b JOIN tenants t ON t.tenant_id=b.tenant_id WHERE b.device_id=? AND b.device_token_hash=? AND b.status='active' AND t.status='active' LIMIT 1", [p.device_id,hashToken(token)]);
  if (!rows.length) return null;
  await pool.query('UPDATE tenant_device_bindings SET last_seen=? WHERE device_id=? AND device_token_hash=?',[Date.now(),p.device_id,hashToken(token)]);
  return {tenantId:rows[0].tenant_id,tenantName:rows[0].tenant_name,authType:'device',deviceId:p.device_id};
}
function tenantAuth() {
  return async (req,res,next) => {
    try { const ctx=await resolveTenantContext(req); if(!ctx) return res.status(401).json({error:'A registered device is required.'}); req.tenant=ctx; return next(); }
    catch(e) { console.error('tenant authentication failed:',e.message); return res.status(503).json({error:'Tenant authentication is temporarily unavailable.'}); }
  };
}
function platformAdminVerify(req,res,next){
  try{
    if(!isJwtConfigured()) throw new Error('JWT secret is not configured');
    const p=jwt.verify(req.header('X-Admin-Token'),jwtSecret());
    if(p.role!=='platform_admin') throw new Error('Not a platform administrator');
    req.platformAdmin={username:p.username};
    const tenantId=String(req.header('X-Tenant-ID')||'').trim();
    if(!tenantId) return next();
    pool.query("SELECT tenant_id,name FROM tenants WHERE tenant_id=? AND status='active' LIMIT 1",[tenantId]).then(([rows])=>{
      if(!rows.length) return res.status(404).json({error:'Selected organisation was not found or is inactive.'});
      req.tenant={tenantId:rows[0].tenant_id,tenantName:rows[0].name,authType:'platform_admin'};
      return next();
    }).catch(e=>{console.error('platform tenant lookup failed:',e.message);return res.status(503).json({error:'Organisation lookup is temporarily unavailable.'});});
    return;

  }catch{return res.status(401).json({error:'Platform administrator sign-in required.'});}
}
const adminVerify = platformAdminVerify;

// Platform-admin provisioning: the organisation list and device binding are both
// available only after the existing .env-backed platform administrator login.
app.post('/api/device/register-platform', platformAdminVerify, async(req,res)=>{
  const deviceId=String(req.body?.device_id||'').trim();
  if(!deviceId||deviceId.length>128) return res.status(400).json({error:'A valid device_id is required.'});
  const tenantId=req.tenant?.tenantId;
  if(!tenantId) return res.status(400).json({error:'Select an active organisation before registering this device.'});
  let connection;
  try{
    connection=await pool.getConnection();
    await connection.beginTransaction();
    const [existing]=await connection.execute('SELECT tenant_id,status FROM tenant_device_bindings WHERE device_id=? LIMIT 1 FOR UPDATE',[deviceId]);
    if(existing.length){
      await connection.rollback();
      return res.status(409).json({code:'DEVICE_ALREADY_REGISTERED',error:'This device already has a binding. Revoke its previous binding before provisioning it again.'});
    }
    const [tenantRows]=await connection.execute("SELECT tenant_id,name FROM tenants WHERE tenant_id=? AND status='active' LIMIT 1",[tenantId]);
    if(!tenantRows.length){await connection.rollback();return res.status(404).json({error:'Selected organisation was not found or is inactive.'});}
    const bindingId=randomUUID(), now=Date.now();
    const token=jwt.sign({device_id:deviceId,tenant_id:tenantId,binding_id:bindingId},jwtSecret(),{expiresIn:'365d'});
    await connection.execute("INSERT INTO tenant_device_bindings (binding_id,tenant_id,device_id,device_token_hash,status,bound_at,last_seen) VALUES (?,?,?,?,?,?,?)",[bindingId,tenantId,deviceId,hashToken(token),'active',now,now]);
    await connection.commit();
    return res.status(201).json({device_token:token,bound:true,tenant:{id:tenantId,name:tenantRows[0].name}});
  }catch(e){
    try{if(connection) await connection.rollback();}catch{}
    console.error('platform device provisioning failed:',e.message);
    return res.status(503).json({error:'Device provisioning is temporarily unavailable. No binding was confirmed.'});
  }finally{if(connection) connection.release();}
});

// --- device lock + self-service OTP ---
app.post('/api/device/register', async(req,res)=>{
  if(!isJwtConfigured()) return res.status(503).json({error:'Device registration is not configured. Set a private JWT_SECRET on the hosting service.'});
  const {device_id,registration_code}=req.body||{};
  if(typeof device_id!=='string'||!device_id.trim()||device_id.length>128)
    return res.status(400).json({error:'A valid device_id is required.'});
  try{
    if(registration_code && req.body?.validate_only===true){
      const [codes]=await pool.query("SELECT c.tenant_id,t.name FROM tenant_registration_codes c JOIN tenants t ON t.tenant_id=c.tenant_id WHERE c.code_hash=? AND c.revoked=0 AND c.expires_at>? AND c.uses<c.max_uses AND t.status='active' LIMIT 1",[hashToken(registration_code),Date.now()]);
      if(!codes.length) return res.status(403).json({code:'INVALID_REGISTRATION_CODE',error:'Registration code is invalid, expired, revoked or already used.'});
      const [existing]=await pool.query('SELECT tenant_id FROM tenant_device_bindings WHERE device_id=? LIMIT 1',[device_id]);
      if(existing.length){
        const sameTenant=existing[0].tenant_id===codes[0].tenant_id;
        const [owner]=await pool.query('SELECT slug FROM tenants WHERE tenant_id=? LIMIT 1',[existing[0].tenant_id]);
        const canRequestOtp=sameTenant&&owner.length>0&&owner[0].slug==='kiriiti';
        return res.status(409).json({code:sameTenant?'DEVICE_ALREADY_BOUND':'DEVICE_BOUND_TO_OTHER_TENANT',canRequestOtp,error:sameTenant?'This installation is already registered to this organisation.':'This installation is already assigned to another organisation.'});
      }
      return res.json({valid:true,tenant:{id:codes[0].tenant_id,name:codes[0].name}});
    }
    // Compatibility for the installation already bound to the original Kiriiti
    // device. Never return this credential to a different device.
    if(!registration_code){
      const [legacy]=await pool.query("SELECT device_token FROM device_bindings WHERE api_key='welfare' AND bound_device_id=? LIMIT 1",[device_id]);
      if(legacy.length){
        const tokenHash=hashToken(legacy[0].device_token);
        const [tenantRows]=await pool.query("SELECT t.tenant_id,t.name FROM tenant_device_bindings b JOIN tenants t ON t.tenant_id=b.tenant_id WHERE b.device_id=? AND b.device_token_hash=? AND b.status='active' AND t.status='active' LIMIT 1",[device_id,tokenHash]);
        if(!tenantRows.length) return res.status(403).json({error:'This installation has no active organisation binding. Ask the administrator to issue a new registration code.'});
        return res.json({device_token:legacy[0].device_token,bound:true,legacy_binding:true,tenant:{id:tenantRows[0].tenant_id,name:tenantRows[0].name}});
      }
      return res.status(400).json({code:'REGISTRATION_CODE_REQUIRED',error:'Ask your organisation administrator for a device registration code.'});
    }
    const connection=await pool.getConnection();
    try{
      await connection.beginTransaction();
      const [codes]=await connection.execute("SELECT code_id,tenant_id FROM tenant_registration_codes WHERE code_hash=? AND revoked=0 AND expires_at>? AND uses<max_uses LIMIT 1 FOR UPDATE",[hashToken(registration_code),Date.now()]);
      if(!codes.length){await connection.rollback();return res.status(403).json({code:'INVALID_REGISTRATION_CODE',error:'Registration code is invalid, expired, revoked or already used.'});}
      const tenantId=codes[0].tenant_id;
      const [tenantRows]=await connection.execute("SELECT name FROM tenants WHERE tenant_id=? AND status='active' LIMIT 1",[tenantId]);
      if(!tenantRows.length){await connection.rollback();return res.status(403).json({error:'This organisation is not active.'});}
      const [existing]=await connection.execute("SELECT binding_id,tenant_id,status FROM tenant_device_bindings WHERE device_id=? LIMIT 1 FOR UPDATE",[device_id]);
      if(existing.length){const sameTenant=existing[0].tenant_id===tenantId;const [owner]=await connection.execute('SELECT slug FROM tenants WHERE tenant_id=? LIMIT 1',[existing[0].tenant_id]);const canRequestOtp=sameTenant&&owner.length>0&&owner[0].slug==='kiriiti';await connection.rollback();return res.status(409).json({code:sameTenant?'DEVICE_ALREADY_BOUND':'DEVICE_BOUND_TO_OTHER_TENANT',canRequestOtp,error:sameTenant?'This installation is already registered to this organisation.':'This installation is already assigned to another organisation. Its administrator must revoke the old binding before reassignment.'});}
      const bindingId=randomUUID(), now=Date.now();
      const token=jwt.sign({device_id,tenant_id:tenantId,binding_id:bindingId},jwtSecret(),{expiresIn:'365d'});
      await connection.execute("INSERT INTO tenant_device_bindings (binding_id,tenant_id,device_id,device_token_hash,status,bound_at,last_seen) VALUES (?,?,?,?,?,?,?)",[bindingId,tenantId,device_id,hashToken(token),'active',now,now]);
      await connection.execute("UPDATE tenant_registration_codes SET uses=uses+1 WHERE code_id=?",[codes[0].code_id]);
      await connection.commit();
      return res.json({device_token:token,bound:true,tenant:{id:tenantId,name:tenantRows[0].name}});
    }catch(e){try{await connection.rollback();}catch{}throw e;}finally{connection.release();}
  }catch(e){console.error('device registration failed:',e.message);return res.status(500).json({error:'Device registration failed. Please retry.'});}
});

app.post('/api/device/request-otp', async(req,res)=>{
  const apiKey='welfare'; const {device_id}=req.body;
  const otp=randomInt(100000,1000000).toString();
  const hash=await bcrypt.hash(otp,10);
  await pool.query('REPLACE INTO otp_challenges VALUES (?,?,?,?)',[apiKey,hash,Date.now()+300000,0]);
  console.log(`[OTP for ${apiKey}] ${otp}`);
  // Send via Africa's Talking if configured
  if(process.env.AT_API_KEY && process.env.AT_USERNAME && process.env.ADMIN_PHONE){
    try{
      const form=new URLSearchParams({username:process.env.AT_USERNAME, to:process.env.ADMIN_PHONE, message:`Your Smarternow OTP is ${otp} (5 min)`, from:process.env.AT_SENDER_ID||''});
      await fetch('https://api.africastalking.com/version1/messaging',{method:'POST', headers:{'apiKey':process.env.AT_API_KEY, 'Content-Type':'application/x-www-form-urlencoded'}, body:form});
    }catch(e){ console.error('AT OTP send failed',e.message); }
  }
  res.json({sent:true});
});

app.post('/api/device/transfer', async(req,res)=>{
  if(!isJwtConfigured()) return res.status(503).json({error:'Device recovery is not configured. Set a private JWT_SECRET on the hosting service.'});
  const apiKey='welfare'; const {device_id,otp}=req.body||{};
  if(typeof device_id!=='string'||!device_id.trim()||device_id.length>128||typeof otp!=='string')
    return res.status(400).json({error:'device_id and otp are required.'});
  const [rows]=await pool.query('SELECT * FROM otp_challenges WHERE api_key=?',[apiKey]);
  if(!rows.length||Date.now()>rows[0].expires_at) return res.status(400).json({error:'expired'});
  const ok=await bcrypt.compare(otp,rows[0].otp_hash);
  if(!ok) return res.status(400).json({error:'invalid otp'});
  const [tenants]=await pool.query("SELECT tenant_id,name FROM tenants WHERE slug='kiriiti' AND status='active' LIMIT 1");
  if(!tenants.length) return res.status(503).json({error:'The original organisation binding is not provisioned.'});
  const tenantId=tenants[0].tenant_id, bindingId=randomUUID(), now=Date.now();
  const token=jwt.sign({device_id,tenant_id:tenantId,binding_id:bindingId},jwtSecret(),{expiresIn:'365d'});
  const connection=await pool.getConnection();
  try{
    await connection.beginTransaction();
    const [priorBindings]=await connection.execute('SELECT binding_id,tenant_id FROM tenant_device_bindings WHERE device_id=? LIMIT 1 FOR UPDATE',[device_id]);
    if(priorBindings.length && priorBindings[0].tenant_id!==tenantId){
      await connection.rollback();
      return res.status(409).json({code:'DEVICE_BOUND_TO_OTHER_TENANT',error:'This installation was previously assigned to another organisation. A separately authorised tenant reset is required.'});
    }
    await connection.execute("UPDATE tenant_device_bindings SET status='revoked' WHERE tenant_id=? AND status='active'",[tenantId]);
    if(priorBindings.length){
      await connection.execute("UPDATE tenant_device_bindings SET binding_id=?,device_token_hash=?,status='active',bound_at=?,last_seen=? WHERE device_id=? AND tenant_id=?",[bindingId,hashToken(token),now,now,device_id,tenantId]);
    }else{
      await connection.execute("INSERT INTO tenant_device_bindings (binding_id,tenant_id,device_id,device_token_hash,status,bound_at,last_seen) VALUES (?,?,?,?,?,?,?)",[bindingId,tenantId,device_id,hashToken(token),'active',now,now]);
    }
    await connection.execute('UPDATE device_bindings SET bound_device_id=?,device_token=?,bound_at=?,last_seen=? WHERE api_key=?',[device_id,token,now,now,apiKey]);
    await connection.execute('DELETE FROM otp_challenges WHERE api_key=?',[apiKey]);
    await connection.commit();
    return res.json({device_token:token,bound:true,tenant:{id:tenantId,name:tenants[0].name}});
  }catch(e){try{await connection.rollback();}catch{}console.error('device transfer failed:',e.message);return res.status(500).json({error:'Device transfer failed.'});}
  finally{connection.release();}
});

app.get('/api/device/status', adminVerify, async(req,res)=>{
  const [rows]=await pool.query('SELECT device_id,status,bound_at,last_seen FROM tenant_device_bindings WHERE tenant_id=? ORDER BY bound_at DESC',[req.tenant.tenantId]);
  res.json({tenant:{id:req.tenant.tenantId,name:req.tenant.tenantName},devices:rows});
});

 // --- contacts/groups (archive only) ---
app.get('/api/contacts.json', tenantAuth(false), async(req,res)=>{
  try{
    // Preserve the full-snapshot contract; tenant scope comes only from verified credentials.
    const [groups]=await pool.query('SELECT remoteId,name,description,updatedAt,archived FROM contact_groups WHERE tenant_id=? ORDER BY remoteId',[req.tenant.tenantId]);
    const [contacts]=await pool.query('SELECT remoteId,name,phoneNumber,groupRemoteId,updatedAt,archived FROM contacts WHERE tenant_id=? ORDER BY remoteId',[req.tenant.tenantId]);
    const [memberships]=await pool.query('SELECT contactRemoteId,groupRemoteId FROM contact_group_members WHERE tenant_id=? ORDER BY contactRemoteId,groupRemoteId',[req.tenant.tenantId]);
    const byContact=new Map();
    for(const membership of memberships){
      const list=byContact.get(membership.contactRemoteId)||[];
      if(!list.includes(membership.groupRemoteId)) list.push(membership.groupRemoteId);
      byContact.set(membership.contactRemoteId,list);
    }
    // Backward compatibility: older/imported records may still have their
    // group assignment only in contacts.groupRemoteId. Include that assignment
    // in the API snapshot even when a membership row has not yet been created.
    // Only expose group IDs that belong to this tenant and are present in the
    // groups snapshot; this prevents stale or cross-tenant references.
    const validGroupIds=new Set(groups.map(group=>group.remoteId));
    const contactsWithGroups=contacts.map(contact=>{
      const groupIds=byContact.get(contact.remoteId)||[];
      if(contact.groupRemoteId && validGroupIds.has(contact.groupRemoteId) && !groupIds.includes(contact.groupRemoteId)){
        groupIds.push(contact.groupRemoteId);
      }
      return {...contact,groupRemoteIds:groupIds};
    });
    res.json({version:3,generatedAt:Date.now(),tenant:{id:req.tenant.tenantId,name:req.tenant.tenantName},groups,contacts:contactsWithGroups});
  }catch(e){console.error('contacts download failed:',e.message);res.status(503).json({version:2,error:'Contact data is temporarily unavailable. Please retry.'});}
});

app.post('/api/admin/login', async(req,res)=>{
  const {username,password}=req.body||{};
  if(!isJwtConfigured()) return res.status(503).json({error:'Administrator sign-in is not configured. Set a private JWT_SECRET.'});
  if(typeof username!=='string'||typeof password!=='string'||!username||!password) return res.status(400).json({error:'Username and password are required.'});
  const configuredUsername=process.env.PLATFORM_ADMIN_USER;
  const configuredPassword=process.env.PLATFORM_ADMIN_PASS;
  const usernameMatches=!!configuredUsername && username===configuredUsername;
  const passwordMatches=!!configuredPassword && password===configuredPassword;
  if(!usernameMatches || !passwordMatches){
    console.error('Platform administrator login rejected:',{
      usernameConfigured:!!configuredUsername,
      passwordConfigured:!!configuredPassword,
      usernameMatches,
      passwordMatches
    });
    return res.status(401).json({error:'Invalid platform administrator username or password.'});
  }
  const token=jwt.sign({role:'platform_admin',username},jwtSecret(),{expiresIn:'12h'});
  return res.json({token,expiresIn:43200,platform_admin:true});
});

// Import contacts read from an Android phone's native address book.
// Phone numbers are matched within the authenticated tenant, so repeated imports
// update the existing contact instead of creating duplicates. Existing group and
// archive state are preserved for matches.
app.post('/api/contacts/import-phone', tenantAuth(false), async(req,res)=>{
  const incoming=req.body?.contacts;
  if(!Array.isArray(incoming)) return res.status(400).json({error:'contacts must be an array.'});
  if(incoming.length>2000) return res.status(413).json({error:'Import is limited to 2,000 contacts per request.'});
  const tenantId=req.tenant.tenantId;
  let connection;
  try{
    connection=await pool.getConnection();
    await connection.beginTransaction();
    let imported=0,updated=0,duplicates=0,invalid=0;
    const seen=new Set();
    for(const item of incoming){
      const name=String(item?.name||'').trim().slice(0,255);
      const phone=normalizePhone(String(item?.phoneNumber||'').trim());
      if(!phone || phone.replace(/[^0-9]/g,'').length<9 || phone.replace(/[^0-9]/g,'').length>15){
        invalid++;
        continue;
      }
      const normalized='+'+phone.replace(/[^0-9]/g,'');
      if(seen.has(normalized)){duplicates++;continue;}
      seen.add(normalized);
      const [matches]=await connection.execute(
        'SELECT remoteId,name,groupRemoteId,updatedAt,archived FROM contacts WHERE tenant_id=? AND phoneNumber=? LIMIT 1 FOR UPDATE',
        [tenantId,normalized]
      );
      if(matches.length){
        const existing=matches[0];
        if(name && name!==existing.name){
          await connection.execute(
            'UPDATE contacts SET name=?,updatedAt=? WHERE remoteId=? AND tenant_id=?',
            [name,Math.max(Date.now(),Number(existing.updatedAt||0)+1),existing.remoteId,tenantId]
          );
          updated++;
        }else duplicates++;
        continue;
      }
      const remoteId=randomUUID(), now=Date.now();
      await connection.execute(
        'INSERT INTO contacts (remoteId,name,phoneNumber,groupRemoteId,updatedAt,archived,tenant_id) VALUES (?,?,?,?,?,?,?)',
        [remoteId,name||normalized,normalized,null,now,0,tenantId]
      );
      imported++;
    }
    await connection.commit();
    return res.json({ok:true,imported,updated,duplicates,invalid,total:incoming.length});
  }catch(e){
    try{if(connection) await connection.rollback();}catch{}
    console.error('phone contacts import failed:',e.message);
    return res.status(e.statusCode||503).json({error:'Phone contacts could not be imported. No partial import was saved.'});
  }finally{if(connection) connection.release();}
});

app.post('/api/contacts/upsert', tenantAuth(false), async(req,res)=>{
  const connection=await pool.getConnection();
  try{
    const {groups=[],contacts=[]}=req.body||{};
    if(!Array.isArray(groups)||!Array.isArray(contacts)) return res.status(400).json({error:'groups and contacts must be arrays.'});
    if(req.tenant.authType==='device' && groups.length>0) return res.status(403).json({error:'Registered devices may update contacts but cannot create or modify organisation groups.'});
    const tenantId=req.tenant.tenantId, now=Date.now();
    await connection.beginTransaction();
    for(const g of groups){
      if(!g?.remoteId) throw Object.assign(new Error('Every group requires remoteId.'),{statusCode:400});
      const [existing]=await connection.execute('SELECT * FROM contact_groups WHERE remoteId=? AND tenant_id=?',[g.remoteId,tenantId]);
      const name=g.name??existing[0]?.name??'Unnamed';
      const desc=g.description??existing[0]?.description??'';
      const archived=g.archived!=null?(g.archived?1:0):(existing[0]?.archived??0);
      const ts=Number(g.updatedAt)||now;
      if(existing.length){
        if(ts>=Number(existing[0].updatedAt||0)) await connection.execute('UPDATE contact_groups SET name=?,description=?,updatedAt=?,archived=? WHERE remoteId=? AND tenant_id=?',[name,desc,ts,archived,g.remoteId,tenantId]);
      } else await connection.execute('INSERT INTO contact_groups (remoteId,name,description,updatedAt,archived,tenant_id) VALUES (?,?,?,?,?,?)',[g.remoteId,name,desc,ts,archived,tenantId]);
    }
    for(const c of contacts){
      if(!c?.remoteId) throw Object.assign(new Error('Every contact requires remoteId.'),{statusCode:400});
      const [existing]=await connection.execute('SELECT * FROM contacts WHERE remoteId=? AND tenant_id=?',[c.remoteId,tenantId]);
      const name=c.name??existing[0]?.name??'';
      const phone=normalizePhone(c.phoneNumber??existing[0]?.phoneNumber??'');
      const requestedGroupIds=Array.isArray(c.groupRemoteIds)
        ? [...new Set(c.groupRemoteIds.map(id=>String(id||'').trim()).filter(Boolean))]
        : (Object.prototype.hasOwnProperty.call(c,'groupRemoteId') && c.groupRemoteId ? [String(c.groupRemoteId)] : null);
      const groupIds=requestedGroupIds===null ? null : requestedGroupIds;
      if(groupIds && groupIds.length){
        const placeholders=groupIds.map(()=>'?').join(',');
        const [groups]=await connection.execute(`SELECT remoteId FROM contact_groups WHERE tenant_id=? AND remoteId IN (${placeholders})`,[tenantId,...groupIds]);
        if(groups.length!==groupIds.length) throw Object.assign(new Error('One or more selected groups do not belong to this organisation.'),{statusCode:400});
      }
      const archived=c.archived!=null?(c.archived?1:0):(existing[0]?.archived??0);
      const ts=Number(c.updatedAt)||now;
      const legacyGroupId=groupIds===null ? (existing[0]?.groupRemoteId??null) : (groupIds[0]||null);
      if(existing.length){
        if(ts>=Number(existing[0].updatedAt||0)) await connection.execute('UPDATE contacts SET name=?,phoneNumber=?,groupRemoteId=?,updatedAt=?,archived=? WHERE remoteId=? AND tenant_id=?',[name,phone,legacyGroupId,ts,archived,c.remoteId,tenantId]);
      } else await connection.execute('INSERT INTO contacts (remoteId,name,phoneNumber,groupRemoteId,updatedAt,archived,tenant_id) VALUES (?,?,?,?,?,?,?)',[c.remoteId,name,phone,legacyGroupId,ts,archived,tenantId]);
      if(groupIds!==null){
        // Membership updates are additive: older memberships are never removed by a stale client snapshot.
        for(const groupId of groupIds){
          await connection.execute('INSERT IGNORE INTO contact_group_members (tenant_id,contactRemoteId,groupRemoteId,createdAt) VALUES (?,?,?,?)',[tenantId,c.remoteId,groupId,ts]);
        }
      } else if(legacyGroupId){
        await connection.execute('INSERT IGNORE INTO contact_group_members (tenant_id,contactRemoteId,groupRemoteId,createdAt) VALUES (?,?,?,?)',[tenantId,c.remoteId,legacyGroupId,ts]);
      }
    }
    await connection.commit();
    return res.json({ok:true});
  }catch(e){
    try{await connection.rollback();}catch{}
    if(e.code==='ER_DUP_ENTRY') return res.status(409).json({error:'A duplicate group/contact ID or phone number conflicts with an existing record. No cross-organisation record was changed.'});
    console.error('upsert failed:',e.message);
    return res.status(e.statusCode||500).json({error:e.statusCode?e.message:'Contact update failed.'});
  }finally{connection.release();}
});

app.post('/api/contacts/bulk-import', adminVerify, async(req,res)=>{
  const rows=Array.isArray(req.body?.contacts)?req.body.contacts:[];
  const groupRemoteId=String(req.body?.groupRemoteId||'').trim();
  const tenantId=req.tenant.tenantId;
  if(rows.length===0) return res.status(400).json({error:'No contact rows supplied.'});
  if(rows.length>2000) return res.status(413).json({error:'Import is limited to 2,000 rows per request.'});
  if(!groupRemoteId) return res.status(400).json({error:'Select an active group before importing contacts.'});
  let connection;
  const result={received:rows.length,imported:0,assigned:0,alreadyInGroup:0,duplicates:0,invalid:0,failed:0,details:[]};
  const seen=new Set();
  try{
    connection=await pool.getConnection();
    await connection.beginTransaction();
    const [groups]=await connection.execute('SELECT remoteId FROM contact_groups WHERE remoteId=? AND tenant_id=? AND archived=0',[groupRemoteId,tenantId]);
    if(!groups.length){await connection.rollback();return res.status(400).json({error:'Selected group does not exist or is archived.'});}
    for(let i=0;i<rows.length;i++){
      const row=rows[i]||{}, raw=String(row.phoneNumber??'').trim(), digits=raw.replace(/[^0-9]/g,'');
      let phone='';
      if(digits.startsWith('254')&&digits.length===12)phone='+'+digits;
      else if(digits.startsWith('0')&&digits.length===10)phone='+254'+digits.slice(1);
      else if((digits.startsWith('7')||digits.startsWith('1'))&&digits.length===9)phone='+254'+digits;
      const rowNumber=row.rowNumber??i+1;
      if(!phone){result.invalid++;result.details.push({row:rowNumber,phone:raw,status:'invalid',reason:'Use a valid Kenyan mobile number (07…, 01…, 254… or +254…).'});continue;}
      if(seen.has(phone)){result.duplicates++;result.details.push({row:rowNumber,phone,status:'duplicate_in_file',reason:'Repeated in this file.'});continue;}
      seen.add(phone);
      const [existing]=await connection.execute('SELECT remoteId FROM contacts WHERE tenant_id=? AND phoneNumber=? LIMIT 1 FOR UPDATE',[tenantId,phone]);
      if(existing.length){
        const contactId=existing[0].remoteId;
        const [membership]=await connection.execute('SELECT 1 FROM contact_group_members WHERE tenant_id=? AND contactRemoteId=? AND groupRemoteId=? LIMIT 1',[tenantId,contactId,groupRemoteId]);
        if(membership.length){
          result.alreadyInGroup++;
          result.details.push({row:rowNumber,phone,status:'already_in_group'});
        }else{
          await connection.execute('INSERT INTO contact_group_members (tenant_id,contactRemoteId,groupRemoteId,createdAt) VALUES (?,?,?,?)',[tenantId,contactId,groupRemoteId,Date.now()]);
          result.assigned++;
          result.details.push({row:rowNumber,phone,status:'assigned_to_group'});
        }
        continue;
      }
      const name=String(row.name??'').trim()||phone, remoteId=randomUUID(), now=Date.now();
      await connection.execute('INSERT INTO contacts (remoteId,name,phoneNumber,groupRemoteId,updatedAt,archived,tenant_id) VALUES (?,?,?,?,?,0,?)',[remoteId,name,phone,groupRemoteId,now,tenantId]);
      await connection.execute('INSERT INTO contact_group_members (tenant_id,contactRemoteId,groupRemoteId,createdAt) VALUES (?,?,?,?)',[tenantId,remoteId,groupRemoteId,now]);
      result.imported++;
      result.details.push({row:rowNumber,phone,status:'imported'});
    }
    await connection.commit();
    return res.json(result);
  }catch(e){
    try{await connection.rollback();}catch{}
    console.error('bulk contact import failed:',e.message);
    return res.status(500).json({error:'Import failed; no rows from this batch were committed.'});
  }finally{if(connection)connection.release();}
});

app.post('/api/contacts/archive', adminVerify, async(req,res)=>{
  try{
    const {remoteIds=[], archived}=req.body;
    for(const id of remoteIds) await pool.query('UPDATE contacts SET archived=?, updatedAt=? WHERE remoteId=? AND tenant_id=?',[archived?1:0, Date.now(), id, req.tenant.tenantId]);
    res.json({ok:true});
  }catch(e){
    console.error('archive failed:', e.message);
    res.status(500).json({error:'DB error: '+e.message});
  }
});
app.get('/api/site-content', async(req,res)=>{
  try{
    const [rows]=await pool.query(`SELECT value FROM site_content WHERE keyName='homepage'`);
    if(rows.length===0) return res.json({title:'Smarternow Welfare', subtitle:'Private System — Staff Access Only', message:'This is a closed internal system for authorized staff.'});
    res.json(JSON.parse(rows[0].value));
  }catch(e){ res.json({title:'Smarternow Welfare', subtitle:'Private System — Staff Access Only', message:'This is a closed internal system.'}); }
});
app.get('/api/tenants', platformAdminVerify, async(req,res)=>{
  try{const [rows]=await pool.query("SELECT tenant_id AS id,name,slug,status,created_at FROM tenants ORDER BY name");return res.json({tenants:rows});}
  catch(e){console.error('tenant list failed:',e.message);return res.status(503).json({error:'Could not load organisations.'});}
});

app.post('/api/tenants', platformAdminVerify, async(req,res)=>{
  const name=String(req.body?.name||'').trim();
  const slug=String(req.body?.slug||'').trim().toLowerCase();
  if(name.length<2||name.length>255||!/^[a-z0-9][a-z0-9-]{1,78}[a-z0-9]$/.test(slug))
    return res.status(400).json({error:'Provide an organisation name and a 3–80 character unique slug.'});
  const tenantId=randomUUID(), now=Date.now();
  let connection;
  let transactionStarted=false;
  try{
    // Acquire the connection inside the guarded block. Pool acquisition itself
    // can fail before a transaction starts; Express 4 does not automatically
    // forward rejected async route handlers to the error middleware.
    connection=await pool.getConnection();
    await connection.beginTransaction();
    transactionStarted=true;
    const [existingTenants]=await connection.execute("SELECT tenant_id,name,slug FROM tenants WHERE status='active'");
    const nameKey=tenantIdentityKey(name);
    const slugKey=tenantIdentityKey(slug);
    const nearDuplicate=existingTenants.find(t =>
      tenantIdentityKey(t.name)===nameKey ||
      tenantIdentityKey(t.slug)===slugKey
    );
    if(nearDuplicate){
      await connection.rollback();
      transactionStarted=false;
      return res.status(409).json({
        code:'ORGANISATION_ALREADY_EXISTS',
        error:'An organisation with the same or a near-identical spelling already exists. Select the existing organisation instead of creating another one.',
        existing:{id:nearDuplicate.tenant_id,name:nearDuplicate.name,slug:nearDuplicate.slug}
      });
    }
    await connection.execute("INSERT INTO tenants (tenant_id,name,slug,status,created_at,updated_at) VALUES (?,?,?,'active',?,?)",[tenantId,name,slug,now,now]);
    await connection.commit();
    transactionStarted=false;
    return res.status(201).json({ok:true,tenant:{id:tenantId,name,slug}});
  }catch(e){
    if(connection && transactionStarted){try{await connection.rollback();}catch(rollbackError){console.error('tenant creation rollback failed:',rollbackError.message);}}
    if(e.code==='ER_DUP_ENTRY') return res.status(409).json({error:'That organisation slug already exists. Check the organisation list before trying another slug.'});
    console.error('tenant creation failed:',{code:e.code||null,message:e.message,sqlState:e.sqlState||null});
    if(!res.headersSent) return res.status(503).json({error:'Organisation creation is temporarily unavailable. Check the database connection and tenant migration, then retry.'});
  }finally{
    if(connection) connection.release();
  }
});

app.post('/api/tenant/device/reset', adminVerify, async(req,res)=>{
  const deviceId=String(req.body?.device_id||'').trim();
  if(!deviceId) return res.status(400).json({error:'device_id is required.'});
  const connection=await pool.getConnection();
  try{
    await connection.beginTransaction();
    const [bindings]=await connection.execute('SELECT binding_id FROM tenant_device_bindings WHERE device_id=? AND tenant_id=? LIMIT 1 FOR UPDATE',[deviceId,req.tenant.tenantId]);
    if(!bindings.length){await connection.rollback();return res.status(404).json({error:'Device is not registered to this organisation.'});}
    await connection.execute('DELETE FROM tenant_device_bindings WHERE device_id=? AND tenant_id=?',[deviceId,req.tenant.tenantId]);
    await connection.execute("UPDATE device_bindings SET bound_device_id=NULL,device_token=NULL,bound_at=NULL,last_seen=NULL WHERE api_key='welfare' AND bound_device_id=?",[deviceId]);
    await connection.execute("DELETE FROM otp_challenges WHERE api_key='welfare'");
    await connection.commit();
    return res.json({ok:true,device_id:deviceId,requiresLocalDataClear:true,message:'Binding revoked. Clear this installation’s app data before registering it to another organisation.'});
  }catch(e){try{await connection.rollback();}catch{}console.error('tenant device reset failed:',e.message);return res.status(500).json({error:'Could not reset this device binding.'});}
  finally{connection.release();}
});

app.post('/api/tenant/registration-code', adminVerify, async(req,res)=>{
  try{
    const code=randomBytes(24).toString('base64url'), codeId=randomUUID(), now=Date.now();
    const expiresInMs=Math.min(Math.max(Number(req.body?.expiresInMs)||86400000,60000),604800000);
    const maxUses=Math.min(Math.max(Number(req.body?.maxUses)||1,1),50);
    await pool.query('INSERT INTO tenant_registration_codes (code_id,tenant_id,code_hash,expires_at,max_uses,uses,revoked,created_at) VALUES (?,?,?,?,?,0,0,?)',[codeId,req.tenant.tenantId,hashToken(code),now+expiresInMs,maxUses,now]);
    return res.json({code_id:codeId,registration_code:code,expires_at:now+expiresInMs,max_uses:maxUses,tenant:{id:req.tenant.tenantId,name:req.tenant.tenantName}});
  }catch(e){console.error('registration code creation failed:',e.message);return res.status(500).json({error:'Could not create a device registration code.'});}
});

app.post('/api/tenant/registration-code/revoke', adminVerify, async(req,res)=>{
  const codeId=String(req.body?.code_id||'').trim();
  if(!codeId) return res.status(400).json({error:'code_id is required.'});
  try{
    const [result]=await pool.query('UPDATE tenant_registration_codes SET revoked=1 WHERE code_id=? AND tenant_id=?',[codeId,req.tenant.tenantId]);
    if(!result.affectedRows) return res.status(404).json({error:'Registration code was not found for this organisation.'});
    return res.json({ok:true});
  }catch(e){console.error('registration code revoke failed:',e.message);return res.status(500).json({error:'Could not revoke registration code.'});}
});

app.post('/api/site-content', platformAdminVerify, async(req,res)=>{
  const {title, subtitle, message}=req.body;
  if(!title) return res.status(400).json({error:'title required'});
  await pool.query(`REPLACE INTO site_content VALUES (?,?,?)`, ['homepage', JSON.stringify({title, subtitle, message}), Date.now()]);
  res.json({ok:true});
});

app.get('/health', async(_,res)=>{
  try{
    await pool.query('SELECT 1');
    await pool.query('SELECT tenant_id FROM tenants LIMIT 0');
    await pool.query('SELECT tenant_id FROM contact_groups LIMIT 0');
    await pool.query('SELECT tenant_id FROM contacts LIMIT 0');
    await pool.query('SELECT binding_id FROM tenant_device_bindings LIMIT 0');
    await pool.query('SELECT code_id FROM tenant_registration_codes LIMIT 0');
    if(!isJwtConfigured()) return res.status(503).json({ok:false,db:true,tenant_schema:true,jwt_configured:false,warning:'JWT_SECRET must be at least 32 characters and must not use the development default.'});
    res.json({ok:true,db:true,tenant_schema:true,jwt_configured:true});
  }catch(e){
    const tenantSchemaError=/tenant|unknown column|doesn't exist|does not exist/i.test(e.message);
    if(tenantSchemaError) return res.status(503).json({ok:false,db:true,tenant_schema:false,warning:'The multi-tenant database migration has not been applied or is incomplete.'});
    return res.status(503).json({ok:false,db:false,warning:'Database is unavailable. Check the DB_* configuration and hosting database privileges.'});
  }
});

initDb()
  .then(() => {
    app.listen(process.env.PORT || 3000, () => {
      console.log('PWA API on :' + (process.env.PORT || 3000) + ' -> welfare-pwa.smarternowhosting.co.ke');
    });
  })
  .catch(error => {
    console.error('PWA startup failed:', error);
    process.exit(1);
  });
