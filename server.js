import express from 'express';
import cors from 'cors';
import mysql from 'mysql2/promise';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import fs from 'fs';
import { randomUUID, createHash, randomBytes, randomInt } from 'crypto';
import 'dotenv/config';

const app = express();
app.use(cors());
app.use(express.json({limit:'2mb'}));
app.use(express.static('public'));
// favicon 204 to avoid 404 log noise
app.get('/favicon.ico', (req,res)=> res.status(204).end());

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
  // TiDB Cloud requires TLS. Try CA file if present, else fallback to system CAs
  try {
    const caPath = process.env.TIDB_CA || './certs/tidb-ca.pem';
    if (fs.existsSync(caPath)) return { ca: fs.readFileSync(caPath), minVersion: 'TLSv1.2', rejectUnauthorized: true };
  } catch {}
  return { minVersion: 'TLSv1.2', rejectUnauthorized: true };
}
const pool = mysql.createPool({
  host: process.env.TIDB_HOST,
  port: Number(process.env.TIDB_PORT || 4000),
  user: process.env.TIDB_USER,
  password: process.env.TIDB_PASS,
  database: process.env.TIDB_DB,
  ssl: process.env.TIDB_HOST ? buildSsl() : undefined,
  waitForConnections: true, connectionLimit: 5
});

// Init tables — auto-create DB if missing (TiDB starts empty)
async function initDb() {
  try {
    await pool.query(`CREATE TABLE IF NOT EXISTS contact_groups (remoteId VARCHAR(36) PRIMARY KEY, name VARCHAR(255) NOT NULL, description TEXT, updatedAt BIGINT, archived TINYINT DEFAULT 0)`);
    await pool.query(`CREATE TABLE IF NOT EXISTS contacts (remoteId VARCHAR(36) PRIMARY KEY, name VARCHAR(255), phoneNumber VARCHAR(20), groupRemoteId VARCHAR(36), updatedAt BIGINT, archived TINYINT DEFAULT 0, FOREIGN KEY (groupRemoteId) REFERENCES contact_groups(remoteId), UNIQUE INDEX idx_phoneNumber (phoneNumber))`);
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
    if (e.message.includes('Unknown database')) {
      const dbName = process.env.TIDB_DB;
      console.warn(`DB '${dbName}' not found — creating...`);
      const tmpPool = mysql.createPool({
        host: process.env.TIDB_HOST, port: Number(process.env.TIDB_PORT || 4000),
        user: process.env.TIDB_USER, password: process.env.TIDB_PASS,
        ssl: buildSsl(), waitForConnections: true, connectionLimit: 2
      });
      try {
        await tmpPool.query(`CREATE DATABASE IF NOT EXISTS \`${dbName}\``);
        console.log(`Created database ${dbName}, retrying init...`);
        await tmpPool.end();
        await pool.query(`CREATE TABLE IF NOT EXISTS contact_groups (remoteId VARCHAR(36) PRIMARY KEY, name VARCHAR(255) NOT NULL, description TEXT, updatedAt BIGINT, archived TINYINT DEFAULT 0)`);
        await pool.query(`CREATE TABLE IF NOT EXISTS contacts (remoteId VARCHAR(36) PRIMARY KEY, name VARCHAR(255), phoneNumber VARCHAR(20), groupRemoteId VARCHAR(36), updatedAt BIGINT, archived TINYINT DEFAULT 0, FOREIGN KEY (groupRemoteId) REFERENCES contact_groups(remoteId), UNIQUE INDEX idx_phoneNumber (phoneNumber))`);
        await pool.query(`CREATE TABLE IF NOT EXISTS device_bindings (api_key VARCHAR(64) PRIMARY KEY, bound_device_id VARCHAR(128), device_token VARCHAR(512), bound_at BIGINT, last_seen BIGINT)`);
        await pool.query(`CREATE TABLE IF NOT EXISTS otp_challenges (api_key VARCHAR(64) PRIMARY KEY, otp_hash VARCHAR(128), expires_at BIGINT, attempts TINYINT DEFAULT 0)`);
        await pool.query(`CREATE TABLE IF NOT EXISTS site_content (keyName VARCHAR(64) PRIMARY KEY, value TEXT, updatedAt BIGINT)`);
      } catch (e2) {
        console.warn('DB auto-create failed (create it manually in TiDB Dashboard):', e2.message);
      } finally { try{ await tmpPool.end(); }catch{} }
    } else {
      console.warn('DB init skipped (set TIDB_* env vars on Render):', e.message);
    }
  }
}
await initDb();

// Tenant context is always resolved from a verified admin session or device token.
const jwtSecret = () => process.env.JWT_SECRET || '';
const isJwtConfigured = () => !!process.env.JWT_SECRET && process.env.JWT_SECRET.length >= 32 && process.env.JWT_SECRET !== 'dev-secret';
const hashToken = token => createHash('sha256').update(String(token)).digest('hex');
async function resolveTenantContext(req) {
  if (!isJwtConfigured()) return null;
  const adminToken = req.header('X-Admin-Token');
  if (adminToken) {
    let p; try { p = jwt.verify(adminToken, jwtSecret()); } catch { return null; }
    if (p.role !== 'admin' || !p.tenant_id) return null;
    const [rows] = await pool.query("SELECT tenant_id,name FROM tenants WHERE tenant_id=? AND status='active' LIMIT 1", [p.tenant_id]);
    return rows.length ? {tenantId:rows[0].tenant_id,tenantName:rows[0].name,authType:'admin',username:p.username} : null;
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
function tenantAuth(adminOnly=false) {
  return async (req,res,next) => {
    try { const ctx=await resolveTenantContext(req); if(!ctx || (adminOnly && ctx.authType!=='admin')) return res.status(401).json({error:'Valid tenant authentication is required.'}); req.tenant=ctx; return next(); }
    catch(e) { console.error('tenant authentication failed:',e.message); return res.status(503).json({error:'Tenant authentication is temporarily unavailable.'}); }
  };
}
const adminVerify = tenantAuth(true);
function platformAdminVerify(req,res,next){
  try{
    if(!isJwtConfigured()) throw new Error('JWT secret is not configured');
    const p=jwt.verify(req.header('X-Admin-Token'),jwtSecret());
    if(p.role!=='platform_admin') throw new Error('Not a platform administrator');
    req.platformAdmin={username:p.username};
    return next();
  }catch{return res.status(401).json({error:'Platform administrator sign-in required.'});}
}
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
    res.json({version:2,generatedAt:Date.now(),tenant:{id:req.tenant.tenantId,name:req.tenant.tenantName},groups,contacts});
  }catch(e){console.error('contacts download failed:',e.message);res.status(503).json({version:2,error:'Contact data is temporarily unavailable. Please retry.'});}
});

app.post('/api/admin/login', async(req,res)=>{
  const {username,password}=req.body||{};
  const tenantSlug=String(req.body?.tenant_slug||'').trim().toLowerCase();
  if(!isJwtConfigured())
    return res.status(503).json({error:'Admin login is not configured. Set a private JWT_SECRET on the hosting service.'});
  if(typeof username!=='string'||typeof password!=='string'||!username||!password)
    return res.status(400).json({error:'Username and password are required.'});
  try{
    if(username===process.env.PLATFORM_ADMIN_USER && password===process.env.PLATFORM_ADMIN_PASS && process.env.PLATFORM_ADMIN_USER && process.env.PLATFORM_ADMIN_PASS){
      const token=jwt.sign({role:'platform_admin',username},jwtSecret(),{expiresIn:'12h'});
      return res.json({token,expiresIn:43200,platform_admin:true});
    }
    if(!tenantSlug && username===process.env.ADMIN_USER && password===process.env.ADMIN_PASS){
      const [legacyTenant]=await pool.query("SELECT tenant_id FROM tenants WHERE slug='kiriiti' AND status='active' LIMIT 1");
      if(!legacyTenant.length) return res.status(503).json({error:'Initial Kiriiti tenant has not been provisioned.'});
      const token=jwt.sign({role:'admin',username,tenant_id:legacyTenant[0].tenant_id},jwtSecret(),{expiresIn:'12h'});
      return res.json({token,expiresIn:43200,tenant:{id:legacyTenant[0].tenant_id}});
    }
    let tenantId=null;
    const [members]=tenantSlug
      ? await pool.query("SELECT a.tenant_id,a.password_hash,a.role FROM tenant_admins a JOIN tenants t ON t.tenant_id=a.tenant_id WHERE a.username=? AND t.slug=? AND a.status='active' AND t.status='active'",[username,tenantSlug])
      : await pool.query("SELECT a.tenant_id,a.password_hash,a.role FROM tenant_admins a JOIN tenants t ON t.tenant_id=a.tenant_id WHERE a.username=? AND a.status='active' AND t.status='active'",[username]);
    const matches=[];
    for(const m of members) if(await bcrypt.compare(password,m.password_hash)) matches.push(m);
    if(matches.length===1 && matches[0].role==='admin') tenantId=matches[0].tenant_id;
    else if(matches.length===1) return res.status(403).json({error:'This account does not have administrator permission.'});
    else if(matches.length>1) return res.status(409).json({error:'Administrator belongs to multiple tenants; tenant-specific sign-in is required.'});
    else return res.status(401).json({error:'Invalid username or password.'});
    const token=jwt.sign({role:'admin',username,tenant_id:tenantId},jwtSecret(),{expiresIn:'12h'});
    return res.json({token,expiresIn:43200,tenant:{id:tenantId}});
  }catch(e){console.error('admin login failed:',e.message);return res.status(503).json({error:'Administrator sign-in is temporarily unavailable.'});}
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
      const groupId=Object.prototype.hasOwnProperty.call(c,'groupRemoteId')?(c.groupRemoteId||null):(existing[0]?.groupRemoteId??null);
      if(groupId){
        const [groups]=await connection.execute('SELECT remoteId FROM contact_groups WHERE remoteId=? AND tenant_id=?',[groupId,tenantId]);
        if(!groups.length) throw Object.assign(new Error('Selected group does not belong to this organisation.'),{statusCode:400});
      }
      const archived=c.archived!=null?(c.archived?1:0):(existing[0]?.archived??0);
      const ts=Number(c.updatedAt)||now;
      if(existing.length){
        if(ts>=Number(existing[0].updatedAt||0)) await connection.execute('UPDATE contacts SET name=?,phoneNumber=?,groupRemoteId=?,updatedAt=?,archived=? WHERE remoteId=? AND tenant_id=?',[name,phone,groupId,ts,archived,c.remoteId,tenantId]);
      } else await connection.execute('INSERT INTO contacts (remoteId,name,phoneNumber,groupRemoteId,updatedAt,archived,tenant_id) VALUES (?,?,?,?,?,?,?)',[c.remoteId,name,phone,groupId,ts,archived,tenantId]);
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
  const groupRemoteId=req.body?.groupRemoteId||null;
  const tenantId=req.tenant.tenantId;
  if(rows.length===0) return res.status(400).json({error:'No contact rows supplied.'});
  if(rows.length>2000) return res.status(413).json({error:'Import is limited to 2,000 rows per request.'});
  let connection;
  const result={received:rows.length, imported:0, duplicates:0, invalid:0, failed:0, details:[]};
  const seen=new Set();
  try{
    connection=await pool.getConnection();
    await connection.beginTransaction();
    if(groupRemoteId){
      const [groups]=await connection.execute('SELECT remoteId FROM contact_groups WHERE remoteId=? AND tenant_id=? AND archived=0',[groupRemoteId,tenantId]);
      if(!groups.length){ await connection.rollback(); return res.status(400).json({error:'Selected group does not exist or is archived.'}); }
    }
    for(let i=0;i<rows.length;i++){
      const row=rows[i]||{};
      const raw=String(row.phoneNumber??'').trim();
      const digits=raw.replace(/[^0-9]/g,'');
      let phone='';
      if(digits.startsWith('254') && digits.length===12) phone='+'+digits;
      else if(digits.startsWith('0') && digits.length===10) phone='+254'+digits.slice(1);
      else if((digits.startsWith('7')||digits.startsWith('1')) && digits.length===9) phone='+254'+digits;
      if(!phone){
        result.invalid++;
        result.details.push({row:row.rowNumber??i+1,phone:raw,status:'invalid',reason:'Use a valid Kenyan mobile number (07…, 01…, 254… or +254…).'});
        continue;
      }
      if(seen.has(phone)){
        result.duplicates++;
        result.details.push({row:row.rowNumber??i+1,phone,status:'duplicate',reason:'Repeated in this file.'});
        continue;
      }
      seen.add(phone);
      const [existing]=await connection.execute('SELECT remoteId FROM contacts WHERE tenant_id=? AND phoneNumber=? LIMIT 1',[tenantId,phone]);
      if(existing.length){
        result.duplicates++;
        result.details.push({row:row.rowNumber??i+1,phone,status:'duplicate',reason:'Already exists in the contact list.'});
        continue;
      }
      const name=String(row.name??'').trim()||phone;
      try{
        await connection.execute(
          'INSERT INTO contacts (remoteId,name,phoneNumber,groupRemoteId,updatedAt,archived,tenant_id) VALUES (?,?,?,?,?,0,?)',
          [randomUUID(),name,phone,groupRemoteId,Date.now(),tenantId]
        );
        result.imported++;
        result.details.push({row:row.rowNumber??i+1,phone,status:'imported'});
      }catch(e){
        if(e.code==='ER_DUP_ENTRY'){
          result.duplicates++;
          result.details.push({row:row.rowNumber??i+1,phone,status:'duplicate',reason:'Number already exists.'});
        }else{
          throw e;
        }
      }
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
app.post('/api/tenants', platformAdminVerify, async(req,res)=>{
  const name=String(req.body?.name||'').trim();
  const slug=String(req.body?.slug||'').trim().toLowerCase();
  const username=String(req.body?.admin_username||'').trim();
  const password=String(req.body?.admin_password||'');
  if(name.length<2||name.length>255||!/^[a-z0-9][a-z0-9-]{1,78}[a-z0-9]$/.test(slug)||username.length<3||username.length>190||password.length<12)
    return res.status(400).json({error:'Provide an organisation name, a 3–80 character slug, an administrator username, and a password of at least 12 characters.'});
  const tenantId=randomUUID(), now=Date.now();
  const passwordHash=await bcrypt.hash(password,12);
  const connection=await pool.getConnection();
  try{
    await connection.beginTransaction();
    await connection.execute("INSERT INTO tenants (tenant_id,name,slug,status,created_at,updated_at) VALUES (?,?,?,'active',?,?)",[tenantId,name,slug,now,now]);
    await connection.execute("INSERT INTO tenant_admins (tenant_id,username,password_hash,role,status,created_at,updated_at) VALUES (?,?,?,'admin','active',?,?)",[tenantId,username,passwordHash,now,now]);
    await connection.commit();
    return res.status(201).json({ok:true,tenant:{id:tenantId,name,slug},administrator:{username}});
  }catch(e){
    try{await connection.rollback();}catch{}
    if(e.code==='ER_DUP_ENTRY') return res.status(409).json({error:'That organisation slug or tenant administrator already exists.'});
    console.error('tenant creation failed:',e.message);
    return res.status(500).json({error:'Could not create the organisation.'});
  }finally{connection.release();}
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
    await pool.query('SELECT username FROM tenant_admins LIMIT 0');
    await pool.query('SELECT code_id FROM tenant_registration_codes LIMIT 0');
    if(!isJwtConfigured()) return res.status(503).json({ok:false,db:true,tenant_schema:true,jwt_configured:false,warning:'JWT_SECRET must be at least 32 characters and must not use the development default.'});
    res.json({ok:true,db:true,tenant_schema:true,jwt_configured:true});
  }catch(e){
    const tenantSchemaError=/tenant|unknown column|doesn't exist|does not exist/i.test(e.message);
    if(tenantSchemaError) return res.status(503).json({ok:false,db:true,tenant_schema:false,warning:'The multi-tenant database migration has not been applied or is incomplete.'});
    return res.status(503).json({ok:false,db:false,warning:'Database is unavailable. Check TIDB_* configuration.'});
  }
});

app.listen(process.env.PORT||3000, ()=> console.log('PWA API on :'+(process.env.PORT||3000)+' -> welfare-pwa.smarternowhosting.co.ke'));
