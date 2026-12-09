import express from 'express';
import Zernio from '@zernio/node';
import { createClient } from '@supabase/supabase-js';
import fs from 'fs';
import crypto from 'crypto';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

const __dir = path.dirname(fileURLToPath(import.meta.url));
if (fs.existsSync(path.join(__dir, '.env'))) {
  for (const l of fs.readFileSync(path.join(__dir, '.env'), 'utf8').split('\n')) {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}
const E = process.env;
const IS_VERCEL = E.VERCEL === '1' || E.VERCEL === 'true';
if (E.NODE_ENV === 'production' && (!E.PUBLIC_URL || !/^https:\/\//i.test(E.PUBLIC_URL)))
  throw new Error('Set PUBLIC_URL to the deployed HTTPS origin in production');
const supabaseConfig = {
  url: String(E.SUPABASE_URL || '').trim(),
  anonKey: String(E.SUPABASE_PUBLISHABLE_KEY || E.SUPABASE_ANON_KEY || '').trim(),
  serviceRoleKey: String(E.SUPABASE_SECRET_KEY || E.SUPABASE_SERVICE_ROLE_KEY || '').trim()
};
const hasSupabaseConfig = Object.values(supabaseConfig).some(Boolean);
if (hasSupabaseConfig && Object.values(supabaseConfig).some(value => !value))
  throw new Error('Set SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, and SUPABASE_SECRET_KEY together (legacy SUPABASE_ANON_KEY and SUPABASE_SERVICE_ROLE_KEY are also accepted), or leave all three unset');
const SUPABASE_ENABLED = hasSupabaseConfig;
if (IS_VERCEL && !SUPABASE_ENABLED)
  throw new Error('Vercel deployments require SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY, and SUPABASE_SECRET_KEY');
const supabaseAuth = SUPABASE_ENABLED ? createClient(supabaseConfig.url, supabaseConfig.anonKey, { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } }) : null;
const supabaseAdmin = SUPABASE_ENABLED ? createClient(supabaseConfig.url, supabaseConfig.serviceRoleKey, { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } }) : null;
const app = express();
const asyncRoute = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
app.set('trust proxy', 1);
app.use(express.json({ limit: '5mb', verify: (req, _res, buf) => { req.rawBody = buf; } }));
app.use(express.urlencoded({ extended: false }));

// ---- tiny JSON store for opt-outs and message log ----
const DATA = IS_VERCEL ? path.join(os.tmpdir(), 'swiftreach-data') : path.join(__dir, 'data');
fs.mkdirSync(DATA, { recursive: true });
const load = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(DATA, f))); } catch { return d; } };
const optouts = new Set(load('optouts.json', []));
const log = load('log.json', []);
const apis = SUPABASE_ENABLED ? [] : load('apis.json', []);
const msgs = load('messages.json', []), convs = load('convs.json', {}), events = load('events.json', []), audits = load('audit.json', []);
const seen = new Set(load('seen.json', [])), inflight = new Set();
const jobs = new Map(load('jobs.json', []).map(j => [j.id, j]));
const persist = () => {
  fs.writeFileSync(path.join(DATA, 'optouts.json'), JSON.stringify([...optouts]));
  fs.writeFileSync(path.join(DATA, 'log.json'), JSON.stringify(log.slice(-20000)));
  if (!SUPABASE_ENABLED) fs.writeFileSync(path.join(DATA, 'users.json'), JSON.stringify(users));
  if (!SUPABASE_ENABLED) fs.writeFileSync(path.join(DATA, 'apis.json'), JSON.stringify(apis));
  fs.writeFileSync(path.join(DATA, 'messages.json'), JSON.stringify(msgs));
  fs.writeFileSync(path.join(DATA, 'convs.json'), JSON.stringify(convs));
  fs.writeFileSync(path.join(DATA, 'events.json'), JSON.stringify(events));
  fs.writeFileSync(path.join(DATA, 'audit.json'), JSON.stringify(audits));
  fs.writeFileSync(path.join(DATA, 'seen.json'), JSON.stringify([...seen].slice(-50000)));
  fs.writeFileSync(path.join(DATA, 'jobs.json'), JSON.stringify([...jobs.values()].map(({ running, ...j }) => j)));
  fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify(settings));
  fs.writeFileSync(path.join(DATA, 'routes.json'), JSON.stringify(routes));
};
const norm = p => String(p || '').replace(/[^\d+]/g, '');
const E164 = /^\+\d{7,15}$/;

// ---- accounts, sessions, roles ----
let SECRET = E.SESSION_SECRET;
if (E.NODE_ENV === 'production' && (!SECRET || SECRET.length < 32 || SECRET === 'change-me-to-a-long-random-string'))
  throw new Error('Set a unique SESSION_SECRET of at least 32 characters in production');
if (!SECRET) { const f = path.join(DATA, 'secret.txt'); SECRET = fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : crypto.randomBytes(32).toString('hex'); fs.writeFileSync(f, SECRET); }
const users = load('users.json', []);
const settings = { signupOpen: true, defaultCredits: 100, ratePerSec: Number(E.RATE_PER_SEC) || 5, banner: '', ...load('settings.json', {}) };
const routes = load('routes.json', {}); // phone -> user who last messaged it (routes replies)
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
if (E.NODE_ENV === 'production' && !SUPABASE_ENABLED &&
  (!users.length || users.some(user => user.demo || /@demo\.com$/i.test(user.email))))
  throw new Error('Production local mode requires pre-provisioned non-demo users; configure Supabase or provision accounts before deployment');
const profileColumns = 'id,email,role,status,credits,api_ids,demo,created_at';
const profileFromRow = row => ({
  id: row.id, email: row.email, role: row.role, status: row.status,
  credits: Number(row.credits) || 0, apiIds: Array.isArray(row.api_ids) ? row.api_ids : [],
  demo: !!row.demo, created: Date.parse(row.created_at) || Date.now()
});
const profileToRow = user => ({
  id: user.id, email: user.email, role: user.role, status: user.status,
  credits: Math.max(0, Number(user.credits) || 0), api_ids: user.apiIds || [], demo: !!user.demo
});
async function saveUserProfile(user) {
  if (!SUPABASE_ENABLED) return;
  const { error } = await supabaseAdmin.from('profiles').upsert(profileToRow(user), { onConflict: 'id' });
  if (error) throw new Error(`Could not save user profile: ${error.message}`);
}
async function getSupabaseProfile(id) {
  const { data, error } = await supabaseAdmin.from('profiles').select(profileColumns).eq('id', id).maybeSingle();
  if (error) throw new Error(`Could not load user profile: ${error.message}`);
  return data ? profileFromRow(data) : null;
}
async function refreshSupabaseUsers() {
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await supabaseAdmin.from('profiles').select(profileColumns)
      .order('created_at', { ascending: true }).range(offset, offset + 999);
    if (error) throw new Error(`Could not load Supabase profiles: ${error.message}`);
    rows.push(...data);
    if (data.length < 1000) break;
  }
  users.splice(0, users.length, ...rows.map(profileFromRow));
}
let supabaseInitialization;
if (IS_VERCEL) {
  app.use((req, res, next) => {
    const path = req.path;
    const accountEndpoint = path === '/api/admin/users' || /^\/api\/admin\/users\/[^/]+$/.test(path);
    const apiRegistryEndpoint = path === '/api/admin/api-schema' || path === '/api/admin/apis' ||
      /^\/api\/admin\/apis\/[^/]+$/.test(path) || /^\/api\/admin\/apis\/[^/]+\/(check|templates)$/.test(path);
    const userApiEndpoint = path === '/api/my/apis' || path === '/api/whatsapp/templates';
    const supabaseEndpoint = path.startsWith('/api/auth/') || path === '/api/state' ||
    path === '/api/rules' || path === '/api/health' || accountEndpoint || apiRegistryEndpoint || userApiEndpoint;
    if ((path.startsWith('/api/') && !supabaseEndpoint) || path.startsWith('/webhooks/'))
      return res.status(503).json({ error: 'This feature needs persistent storage or a background worker and is not enabled on Vercel Hobby yet.' });
    if (!supabaseInitialization) supabaseInitialization = refreshSupabaseUsers();
    supabaseInitialization.then(() => next(), error => {
      supabaseInitialization = null;
      next(error);
    });
  });
}
function cacheUser(user) {
  const index = users.findIndex(existing => existing.id === user.id);
  if (index < 0) users.push(user); else users[index] = user;
  return user;
}
function mkUser(email, pw, role, credits) {
  const salt = crypto.randomBytes(8).toString('hex');
  const u = { id: 'u' + crypto.randomBytes(5).toString('hex'), email: email.toLowerCase(), role, salt, hash: hashPw(pw, salt), credits, status: 'active', apiIds: [], demo: false, created: Date.now() };
  users.push(u); return u;
}
const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
const mac = p => crypto.createHmac('sha256', SECRET).update(p).digest('base64url');
const sign = u => { const p = b64({ id: u.id, exp: Date.now() + 12 * 3600e3 }); return p + '.' + mac(p); };
function verify(tok) {
  try {
    const [p, sg] = String(tok).split('.');
    if (!sg || sg !== mac(p)) return null;
    const d = JSON.parse(Buffer.from(p, 'base64url'));
    return d.exp > Date.now() ? users.find(x => x.id === d.id && x.status === 'active') || null : null;
  } catch { return null; }
}
const need = role => async (req, res, next) => {
  const token = (req.get('authorization') || '').replace(/^Bearer\s+/i, '');
  let user;
  if (SUPABASE_ENABLED) {
    try {
      const { data, error } = await supabaseAuth.auth.getUser(token);
      if (error || !data.user) return res.status(401).json({ error: 'Please sign in again' });
      user = await getSupabaseProfile(data.user.id);
      if (!user) return res.status(403).json({ error: 'Your account profile is missing. Contact an administrator.' });
      cacheUser(user);
    } catch (error) {
      console.error('Supabase authentication failed:', error.message);
      return res.status(503).json({ error: 'Authentication service is unavailable' });
    }
  } else user = verify(token);
  if (!user) return res.status(401).json({ error: 'Please sign in again' });
  if (user.status !== 'active') return res.status(403).json({ error: 'This account is suspended. Contact your administrator.' });
  if (user.role !== role) return res.status(403).json({ error: 'Not allowed for this account' });
  req.user = user; next();
};
const auth = need('user'), adminOnly = need('admin');
const fails = new Map();
if (!IS_VERCEL) setInterval(() => fails.clear(), 15 * 60e3);
const pub = u => ({ id: u.id, email: u.email, role: u.role, status: u.status, credits: u.credits, created: u.created, apiIds: u.apiIds || [] });

app.post('/api/auth/login', asyncRoute(async (req, res) => {
  const { email = '', password = '', panel } = req.body || {};
  const normalizedEmail = String(email).toLowerCase().trim(), key = req.ip + normalizedEmail;
  if ((fails.get(key) || 0) >= 8) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  let user, token, refreshToken;
  if (SUPABASE_ENABLED) {
    const { data, error } = await supabaseAuth.auth.signInWithPassword({ email: normalizedEmail, password });
    if (error?.code === 'email_not_confirmed') return res.status(403).json({ error: 'Confirm your email before signing in.' });
    if (error || !data.session || !data.user) { fails.set(key, (fails.get(key) || 0) + 1); return res.status(401).json({ error: 'Wrong email or password' }); }
    try { user = await getSupabaseProfile(data.user.id); }
    catch (e) { return res.status(503).json({ error: e.message }); }
    if (!user) return res.status(403).json({ error: 'Your account profile is missing. Contact an administrator.' });
    cacheUser(user); token = data.session.access_token; refreshToken = data.session.refresh_token;
  } else {
    user = users.find(x => x.email === normalizedEmail);
    const ok = user && crypto.timingSafeEqual(Buffer.from(hashPw(password, user.salt)), Buffer.from(user.hash));
    if (!ok) { fails.set(key, (fails.get(key) || 0) + 1); return res.status(401).json({ error: 'Wrong email or password' }); }
  }
  if (user.status !== 'active') return res.status(403).json({ error: 'This account is suspended. Contact your administrator.' });
  if (panel === 'admin' && user.role !== 'admin') return res.status(403).json({ error: 'This is the admin sign-in. Use the user panel instead.' });
  if (panel !== 'admin' && user.role === 'admin') return res.status(403).json({ error: 'Admins sign in at /admin.html' });
  if (!SUPABASE_ENABLED) token = sign(user);
  res.json({ token, ...(refreshToken ? { refreshToken } : {}), user: pub(user) });
}));
app.post('/api/auth/refresh', asyncRoute(async (req, res) => {
  if (!SUPABASE_ENABLED) return res.status(400).json({ error: 'Session refresh is available only with Supabase authentication' });
  const { refreshToken, panel } = req.body || {};
  if (typeof refreshToken !== 'string' || !refreshToken) return res.status(400).json({ error: 'Refresh token is required' });
  const { data, error } = await supabaseAuth.auth.refreshSession({ refresh_token: refreshToken });
  if (error || !data.session || !data.user) return res.status(401).json({ error: 'Please sign in again' });
  let user;
  try { user = await getSupabaseProfile(data.user.id); }
  catch (e) { return res.status(503).json({ error: e.message }); }
  if (!user || user.status !== 'active') return res.status(403).json({ error: 'This account is unavailable' });
  if (panel === 'admin' && user.role !== 'admin') return res.status(403).json({ error: 'Not allowed for this account' });
  if (panel === 'user' && user.role !== 'user') return res.status(403).json({ error: 'Not allowed for this account' });
  cacheUser(user);
  res.json({ token: data.session.access_token, refreshToken: data.session.refresh_token, user: pub(user) });
}));
app.post('/api/auth/signup', asyncRoute(async (req, res) => {
  if (!settings.signupOpen) return res.status(403).json({ error: 'Sign-ups are closed. Ask your administrator for an account.' });
  const { email = '', password = '' } = req.body || {};
  const normalizedEmail = String(email).toLowerCase().trim();
  if (!/^\S+@\S+\.\S+$/.test(normalizedEmail)) return res.status(400).json({ error: 'Enter a valid email address' });
  if (typeof password !== 'string' || password.length < 8) return res.status(400).json({ error: 'Password needs at least 8 characters' });
  if (users.some(x => x.email === normalizedEmail)) return res.status(409).json({ error: 'That email already has an account' });
  if (SUPABASE_ENABLED) {
    const { data, error } = await supabaseAuth.auth.signUp({ email: normalizedEmail, password });
    if (error || !data.user) return res.status(400).json({ error: error?.message || 'Could not create account' });
    const user = {
      id: data.user.id, email: normalizedEmail, role: 'user', status: 'active',
      credits: Math.max(0, Number(settings.defaultCredits) || 0), apiIds: [], demo: false, created: Date.now()
    };
    try { await saveUserProfile(user); cacheUser(user); }
    catch (e) {
      try { await supabaseAdmin.auth.admin.deleteUser(data.user.id); } catch (cleanupError) { console.error('Could not roll back Supabase signup:', cleanupError.message); }
      return res.status(503).json({ error: e.message });
    }
    if (!data.session) return res.status(202).json({ needsEmailConfirmation: true, message: 'Check your email to confirm your account, then sign in.' });
    return res.json({ token: data.session.access_token, refreshToken: data.session.refresh_token, user: pub(user) });
  }
  const user = mkUser(normalizedEmail, password, 'user', settings.defaultCredits); persist();
  res.json({ token: sign(user), user: pub(user) });
}));

// ---- per-user data: each user can only read and write their own ----
const stateFile = id => path.join(DATA, 'state_' + id + '.json');
app.get('/api/state', auth, asyncRoute(async (req, res) => {
  if (SUPABASE_ENABLED) {
    const { data, error } = await supabaseAdmin.from('user_data').select('state').eq('user_id', req.user.id).maybeSingle();
    if (error) return res.status(503).json({ error: `Could not load saved user data: ${error.message}` });
    return res.json({ state: data?.state ?? null });
  }
  const f = stateFile(req.user.id);
  res.json(fs.existsSync(f) ? { state: JSON.parse(fs.readFileSync(f)) } : { state: null });
}));
app.put('/api/state', auth, asyncRoute(async (req, res) => {
  const { user, credits, banner, chan, ...rest } = req.body || {};
  if (SUPABASE_ENABLED) {
    const { error } = await supabaseAdmin.from('user_data').upsert({ user_id: req.user.id, state: rest, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
    if (error) return res.status(503).json({ error: `Could not save user data: ${error.message}` });
    return res.json({ ok: true });
  }
  fs.writeFileSync(stateFile(req.user.id), JSON.stringify(rest)); res.json({ ok: true });
}));

// ---- providers ----
// ---- API registry: credentials are managed by admins, encrypted at rest ----
const CF = [['providerName', 'Provider name'], ['url', 'Endpoint URL (https)'], ['method', 'HTTP method (default POST)'], ['headers', 'Headers as JSON, e.g. {"Authorization":"Bearer KEY"}', 1], ['contentType', 'Body type: json or form'],
  ['bodyTemplate', 'Body template: {{to}} {{text}} {{from}} {{mediaUrl}} {{name}} {{template}}'], ['from', 'Sender ID or number'], ['idPath', 'Response path of message ID (e.g. data.id)'],
  ['webhookSecret', 'Inbound webhook secret', 1], ['inFromPath', 'Inbound: sender field path'], ['inTextPath', 'Inbound: text field path'], ['inIdPath', 'Inbound: message ID path'], ['inStatusPath', 'Inbound: delivery status path (optional)']];
const SCHEMA = {
  sms: {
    twilio: [['accountSid', 'Account SID'], ['authToken', 'Auth token', 1], ['from', 'From number (+1...)'], ['messagingServiceSid', 'Messaging Service SID (optional)']],
    textbelt: [['key', 'API key (textbelt = 1 free text per day)', 1]],
    vonage: [['apiKey', 'API key'], ['apiSecret', 'API secret', 1], ['from', 'Sender name or number'], ['webhookSecret', 'Inbound webhook token', 1]],
    infobip: [['apiKey', 'API key', 1], ['baseUrl', 'Base URL (xxxx.api.infobip.com)'], ['from', 'Sender']],
    zernio: [['apiKey', 'Zernio API key (or set ZERNIO_API_KEY in .env)', 1], ['accountId', 'Zernio SMS sender account ID']],
    custom: CF
  },
  whatsapp: {
    meta: [['phoneNumberId', 'Phone number ID'], ['accessToken', 'Access token', 1], ['verifyToken', 'Webhook verify token', 1], ['appSecret', 'Meta App Secret (verifies webhook signatures)', 1], ['templateLang', 'Template language (en_US)']],
    twilio: [['accountSid', 'Account SID'], ['authToken', 'Auth token', 1], ['from', 'WhatsApp sender (+14155238886)']],
    zernio: [['apiKey', 'Zernio API key (or set ZERNIO_API_KEY in .env)', 1], ['accountId', 'Zernio WhatsApp account ID'], ['templateLang', 'Template language (en_US)']],
    custom: CF
  }
};
const EK = crypto.scryptSync(SECRET, 'swiftreach-apis', 32);
const encObj = o => { const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', EK, iv); const d = Buffer.concat([c.update(JSON.stringify(o)), c.final()]); return [iv, c.getAuthTag(), d].map(x => x.toString('base64')).join('.'); };
const decObj = t => { const [iv, tag, d] = t.split('.').map(x => Buffer.from(x, 'base64')); const c = crypto.createDecipheriv('aes-256-gcm', EK, iv); c.setAuthTag(tag); return JSON.parse(Buffer.concat([c.update(d), c.final()]).toString()); };
function apiRegistryError(error, action) {
  const missingTable = error.code === 'PGRST205' || error.code === '42P01' ||
    /platform_apis.*does not exist/i.test(error.message || '');
  const detail = missingTable
    ? 'Apply supabase/migrations/20261209000100_provider_api_registry.sql in the Supabase SQL Editor'
    : error.message || 'Unknown Supabase error';
  return Object.assign(new Error(`Could not ${action} provider API registry: ${detail}`), { status: 503, apiRegistryError: true });
}
async function refreshSupabaseApis() {
  if (!SUPABASE_ENABLED) return;
  const rows = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await supabaseAdmin.from('platform_apis')
      .select('id,type,provider,name,enabled,cfg,created')
      .order('created', { ascending: true }).range(offset, offset + 999);
    if (error) throw apiRegistryError(error, 'load');
    rows.push(...data);
    if (data.length < 1000) break;
  }
  apis.splice(0, apis.length, ...rows.map(row => ({
    id: row.id, type: row.type, provider: row.provider, name: row.name,
    enabled: row.enabled, cfg: row.cfg, created: Number(row.created) || Date.now()
  })));
}
async function saveSupabaseApi(api) {
  const { error } = await supabaseAdmin.from('platform_apis').upsert({
    id: api.id, type: api.type, provider: api.provider, name: api.name,
    enabled: api.enabled, cfg: api.cfg, created: api.created
  }, { onConflict: 'id' });
  if (error) throw apiRegistryError(error, 'save');
}
async function deleteSupabaseApi(id) {
  const { error } = await supabaseAdmin.from('platform_apis').delete().eq('id', id);
  if (error) throw apiRegistryError(error, 'delete');
}
const cfgOf = a => decObj(a.cfg);
const maskApi = a => {
  const sc = SCHEMA[a.type][a.provider] || [], c = cfgOf(a), fields = {}, secretsSet = {};
  sc.forEach(([k, , sec]) => { if (sec) secretsSet[k] = !!c[k]; else fields[k] = c[k] || ''; });
  return { id: a.id, type: a.type, name: a.name, provider: a.provider, providerName: c.providerName || '', enabled: a.enabled, fields, secretsSet, users: users.filter(u => (u.apiIds || []).includes(a.id)).length };
};
const cleanCfg = (type, provider, input, old = {}) => {
  const sc = SCHEMA[type]?.[provider]; if (!sc) return null; const c = {};
  for (const [k, , sec] of sc) { const v = String(input?.[k] ?? '').trim(); c[k] = v || (sec ? old[k] || '' : ''); }
  return c;
};
const mineOf = (u, t) => apis.filter(a => a.type === t && a.enabled && (u.apiIds || []).includes(a.id));
function zernioClient(c) {
  const apiKey = String(c.apiKey || E.ZERNIO_API_KEY || '').trim();
  if (!apiKey) throw new Error('Zernio API key is missing. Add it to the API settings or set ZERNIO_API_KEY in .env');
  if (!c.accountId) throw new Error('Zernio sender account ID is missing');
  return new Zernio({ apiKey });
}

// ---- providers ----
const sleep = ms => new Promise(r => setTimeout(r, ms));
async function twilioSend(api, c, f) {
  if (!c.accountSid || !c.authToken) throw new Error('Twilio API is missing credentials');
  if (E.PUBLIC_URL) f.set('StatusCallback', E.PUBLIC_URL.replace(/\/$/, '') + '/webhooks/twilio/' + api.id);
  const r = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${c.accountSid}/Messages.json`, { method: 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(`${c.accountSid}:${c.authToken}`).toString('base64') }, body: f });
  const j = await r.json(); if (!r.ok) throw new Error(j.message || 'Twilio error ' + r.status); return j.sid;
}
const getPath = (o, p) => String(p || '').split('.').filter(Boolean).reduce((a, k) => a?.[k], o);
async function sendCustom(c, p) {
  if (!/^https:\/\//i.test(c.url || '') && !(E.ALLOW_INSECURE_CUSTOM === '1' && /^http:\/\//i.test(c.url || ''))) throw new Error('Custom API URL must start with https://');
  let headers = {}; try { headers = c.headers ? JSON.parse(c.headers) : {}; } catch { throw new Error('Custom API headers must be valid JSON'); }
  const form = c.contentType === 'form', v = { to: p.to, text: p.text, from: c.from || '', mediaUrl: p.mediaUrl || '', name: p.name || '', template: p.template || '' };
  const body = String(c.bodyTemplate || '').replace(/\{\{(\w+)\}\}/g, (_, k) => form ? encodeURIComponent(v[k] ?? '') : JSON.stringify(String(v[k] ?? '')).slice(1, -1));
  const r = await fetch(c.url, { method: c.method || 'POST', headers: { 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json', ...headers }, body });
  const t = await r.text(); let j = {}; try { j = JSON.parse(t); } catch {}
  if (!r.ok) throw new Error(`Custom API ${r.status}: ${t.slice(0, 150)}`);
  return String(getPath(j, c.idPath) || 'ok');
}
async function sendSms(to, body, api, idempotencyKey = crypto.randomUUID()) {
  const c = cfgOf(api);
  if (api.provider === 'custom') return sendCustom(c, { to, text: body });
  if (api.provider === 'zernio') {
    const result = await zernioClient(c).v2.conversations.sendMessage({
      body: { accountId: c.accountId, to, message: body },
      headers: { 'idempotency-key': idempotencyKey }
    });
    return result.id;
  }
  if (api.provider === 'textbelt') {
    const r = await fetch('https://textbelt.com/text', { method: 'POST', body: new URLSearchParams({ phone: to, message: body, key: c.key || 'textbelt' }) });
    const j = await r.json(); if (!j.success) throw new Error(j.error || 'Textbelt error'); return j.textId;
  }
  if (api.provider === 'vonage') {
    const r = await fetch('https://rest.nexmo.com/sms/json', { method: 'POST', body: new URLSearchParams({ api_key: c.apiKey, api_secret: c.apiSecret, from: c.from || 'SwiftReach', to: to.replace('+', ''), text: body }) });
    const m = (await r.json()).messages?.[0]; if (!m || m.status !== '0') throw new Error(m?.['error-text'] || 'Vonage error'); return m['message-id'];
  }
  if (api.provider === 'infobip') {
    const r = await fetch(`https://${c.baseUrl}/sms/2/text/advanced`, { method: 'POST', headers: { Authorization: 'App ' + c.apiKey, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ destinations: [{ to: to.replace('+', '') }], from: c.from || 'InfoSMS', text: body }] }) });
    const j = await r.json(); if (!r.ok) throw new Error(j.requestError?.serviceException?.text || 'Infobip error ' + r.status); return j.messages?.[0]?.messageId;
  }
  const f = new URLSearchParams({ To: to, Body: body });
  if (c.messagingServiceSid) f.set('MessagingServiceSid', c.messagingServiceSid); else f.set('From', c.from);
  return twilioSend(api, c, f);
}
function waTemplateParameterDescriptors(template) {
  return (template.components || []).flatMap((component, componentIndex) => {
    const type = String(component.type || '').toUpperCase();
    if (type === 'BODY' || (type === 'HEADER' && String(component.format || '').toUpperCase() === 'TEXT')) {
      const indexes = [...new Set([...String(component.text || '').matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map(match => Number(match[1])))];
      return indexes.map(parameterIndex => ({ componentIndex, componentType: type.toLowerCase(), parameterIndex }));
    }
    if (type === 'BUTTONS') return (component.buttons || []).flatMap((button, buttonIndex) => {
      if (String(button.type || '').toUpperCase() !== 'URL') return [];
      const indexes = [...new Set([...String(button.url || button.text || '').matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map(match => Number(match[1])))];
      return indexes.map(parameterIndex => ({ componentIndex, componentType: 'button', parameterIndex, subType: 'url', buttonIndex }));
    });
    return [];
  });
}
function waTemplatePayload(template, values, recipientName) {
  const descriptors = waTemplateParameterDescriptors(template), grouped = new Map();
  descriptors.forEach((descriptor, index) => {
    const value = String(values[index] || '').replace(/\{name\}/gi, recipientName || 'there');
    const key = `${descriptor.componentIndex}:${descriptor.componentType}:${descriptor.subType || ''}:${descriptor.buttonIndex ?? ''}`;
    if (!grouped.has(key)) grouped.set(key, {
      type: descriptor.componentType,
      ...(descriptor.subType ? { sub_type: descriptor.subType, index: String(descriptor.buttonIndex) } : {}),
      parameters: []
    });
    grouped.get(key).parameters.push({ type: 'text', text: value });
  });
  const name = typeof template === 'string' ? template : template.name;
  const language = typeof template === 'string' ? 'en_US' : (template.language || 'en_US');
  const components = [...grouped.values()];
  if (typeof template === 'string' && !components.length) components.push({ type: 'body', parameters: [{ type: 'text', text: recipientName || 'there' }] });
  return { name, language: { code: language }, ...(components.length ? { components } : {}) };
}
async function sendWa(to, { body, template, templateValues = [], name, mediaUrl }, api, idempotencyKey = crypto.randomUUID()) {
  const c = cfgOf(api);
  if (api.provider === 'custom') return sendCustom(c, { to, text: body, template, name, mediaUrl });
  if (api.provider === 'zernio') {
    const message = {
      accountId: c.accountId,
      to,
      ...(template ? { template: waTemplatePayload(template, templateValues, name) } : { message: body }),
      ...(!template && mediaUrl ? { attachmentUrl: mediaUrl, attachmentType: /\.pdf(?:$|[?#])/i.test(mediaUrl) ? 'file' : 'image' } : {})
    };
    const result = await zernioClient(c).v2.conversations.sendMessage({
      body: message,
      headers: { 'idempotency-key': idempotencyKey }
    });
    return result.id;
  }
  if (api.provider === 'twilio') {
    const f = new URLSearchParams({ To: 'whatsapp:' + to, From: 'whatsapp:' + c.from, Body: body });
    if (mediaUrl) f.set('MediaUrl', mediaUrl);
    return twilioSend(api, c, f);
  }
  const base = { messaging_product: 'whatsapp', to: to.replace('+', '') };
  const payload = template
    ? { ...base, type: 'template', template: waTemplatePayload(template, templateValues, name) }
    : mediaUrl ? { ...base, type: 'image', image: { link: mediaUrl, caption: body } } : { ...base, type: 'text', text: { body } };
  const r = await fetch(`https://graph.facebook.com/v20.0/${c.phoneNumberId}/messages`, { method: 'POST',
    headers: { Authorization: 'Bearer ' + c.accessToken, 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
  const j = await r.json(); if (!r.ok) throw new Error(j.error?.message || 'WhatsApp error ' + r.status); return j.messages?.[0]?.id;
}
function normalizeWhatsAppTemplate(template) {
  const components = Array.isArray(template.components) ? template.components.filter(Boolean).map(component => ({
    type: String(component.type || ''),
    ...(component.format ? { format: String(component.format) } : {}),
    ...(typeof component.text === 'string' ? { text: component.text } : {}),
    ...(Array.isArray(component.buttons) ? { buttons: component.buttons.filter(Boolean).map(button => ({
      type: String(button.type || ''),
      ...(typeof button.url === 'string' ? { url: button.url } : {}),
      ...(typeof button.text === 'string' ? { text: button.text } : {})
    })) } : {})
  })) : [];
  const body = components.find(component => String(component.type || '').toUpperCase() === 'BODY')?.text || '';
  return {
    name: String(template.name || ''),
    status: String(template.status || ''),
    language: typeof template.language === 'string' ? template.language : String(template.language?.code || 'en_US'),
    category: String(template.category || ''),
    body: String(body),
    components
  };
}
async function getWhatsAppTemplates(api) {
  const c = cfgOf(api);
  let templates = [];
  if (api.provider === 'zernio') {
    const client = zernioClient(c);
    let cursor = '', pages = 0;
    do {
      const query = { limit: 100, status: 'APPROVED', ...(cursor ? { cursor } : {}) };
      const result = await client.v2.whatsapp.listWhatsAppTemplates({ path: { accountId: c.accountId }, query });
      templates.push(...(result.data || []));
      cursor = result.pagination?.hasMore ? result.pagination.nextCursor || '' : '';
      if (cursor && ++pages >= 100) throw new Error('WhatsApp template pagination exceeded the supported limit');
    } while (cursor);
  } else if (api.provider === 'meta') {
    if (!c.phoneNumberId || !c.accessToken) throw new Error('Meta WhatsApp API requires a phone number ID and access token');
    const graphGet = async url => {
      const response = await fetch(url, { headers: { Authorization: `Bearer ${c.accessToken}` } });
      const data = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(data.error?.message || `Meta Graph API HTTP ${response.status}`);
      return data;
    };
    const phone = await graphGet(`https://graph.facebook.com/v20.0/${encodeURIComponent(c.phoneNumberId)}?fields=whatsapp_business_account`);
    const businessAccountId = phone.whatsapp_business_account?.id;
    if (!businessAccountId) throw new Error('The Meta phone number is not linked to a WhatsApp Business Account');
    let next = new URL(`https://graph.facebook.com/v20.0/${encodeURIComponent(businessAccountId)}/message_templates`);
    next.searchParams.set('fields', 'id,name,status,language,category,components');
    next.searchParams.set('limit', '100');
    let pages = 0;
    while (next) {
      const result = await graphGet(next);
      templates.push(...(result.data || []));
      const nextLink = result.paging?.next;
      if (!nextLink) break;
      next = new URL(nextLink);
      if (next.protocol !== 'https:' || next.hostname !== 'graph.facebook.com') throw new Error('Meta returned an unexpected template pagination URL');
      if (++pages >= 100) throw new Error('WhatsApp template pagination exceeded the supported limit');
    }
  } else {
    throw new Error('Approved template synchronization is supported only for Meta and Zernio WhatsApp APIs');
  }
  return templates
    .filter(template => template && String(template.status || '').toUpperCase() === 'APPROVED')
    .map(normalizeWhatsAppTemplate)
    .filter(template => template.name);
}

// ---- background queue: persistent, scheduled, rate-limited, with retries ----
const nap = ms => new Promise(r => setTimeout(r, ms));
const transient = m => /timeout|ECONN|ETIMEDOUT|fetch failed|429|rate limit|\b5\d\d\b|temporar/i.test(m);
const rec = m => { const x = { id: 'm' + crypto.randomBytes(6).toString('hex'), ts: Date.now(), ...m }; msgs.push(x); if (msgs.length > 100000) msgs.splice(0, 5000); return x; };
async function deliver(ch, c, text, job) {
  const api = apis.find(a => a.id === job.apiIds[ch]); if (!api || !api.enabled) throw new Error('The assigned API is unavailable or disabled');
  for (let i = 0; ; i++) {
    const idempotencyKey = `${job.id}:${job.done}:${ch}`;
    try { return ch === 'sms' ? await sendSms(c.phone, text, api, idempotencyKey) : await sendWa(c.phone, { body: text, template: job.template, templateValues: job.templateValues, name: c.name, mediaUrl: job.mediaUrl }, api, idempotencyKey); }
    catch (e) { if (i >= 2 || !transient(e.message)) throw e; await nap(1000 * 3 ** i); }
  }
}
async function runJob(job) {
  if (job.running) return; job.running = true;
  while (job.done < job.recipients.length) {
    if (job.status === 'cancelled') break;
    if (job.status !== 'running') { await nap(500); continue; }
    const c = job.recipients[job.done], text = job.body.replace(/\{name\}/gi, c.name || 'there');
    for (const ch of job.channels) {
      try {
        const id = await deliver(ch, c, text, job); job[ch].sent++;
        rec({ userId: job.userId, apiId: job.apiIds[ch], channel: ch, phone: c.phone, dir: 'out', text, status: 'sent', providerId: id, job: job.id });
        log.push({ t: Date.now(), to: c.phone, ch, id, st: 'sent', job: job.id, userId: job.userId, apiId: job.apiIds[ch] });
      } catch (e) {
        job[ch].failed++; const o = users.find(x => x.id === job.userId); if (o) { o.credits += job.seg; try { await saveUserProfile(o); } catch (saveError) { console.error(saveError.message); } }
        job.errors.push(`${c.phone} (${ch}): ${e.message}`.slice(0, 200));
        log.push({ t: Date.now(), to: c.phone, ch, st: 'failed', err: e.message, job: job.id, userId: job.userId, apiId: job.apiIds[ch] });
      }
    }
    job.done++; if (job.done % 20 === 0) persist();
    await nap(1000 / Math.max(1, settings.ratePerSec || 5));
  }
  if (job.status === 'running') job.status = 'completed';
  job.running = false; persist();
}

app.get('/api/health', auth, asyncRoute(async (req, res) => {
  if (SUPABASE_ENABLED) await refreshSupabaseApis();
  res.json({ ok: true, email: req.user.email, credits: req.user.credits, banner: settings.banner,
    sms: !!mineOf(req.user, 'sms').length, whatsapp: !!mineOf(req.user, 'whatsapp').length });
}));
app.get('/api/my/apis', auth, asyncRoute(async (req, res) => {
  if (SUPABASE_ENABLED) await refreshSupabaseApis();
  const assigned = type => mineOf(req.user, type).map(api => ({
    id: api.id, type: api.type, provider: api.provider, name: api.name
  }));
  res.json({ sms: assigned('sms'), whatsapp: assigned('whatsapp') });
}));

app.post('/api/send', auth, asyncRoute(async (req, res) => {
  const { channels, recipients, body, apiIds: requestedApiIds = {}, template: requestedTemplate, templateValues: requestedTemplateValues, mediaUrl } = req.body || {};
  if (!Array.isArray(channels) || !channels.length || !channels.every(c => ['sms', 'whatsapp'].includes(c)))
    return res.status(400).json({ error: 'channels must be sms and/or whatsapp' });
  if (!requestedApiIds || typeof requestedApiIds !== 'object' || Array.isArray(requestedApiIds))
    return res.status(400).json({ error: 'apiIds must map each channel to an assigned API ID' });
  if (SUPABASE_ENABLED) await refreshSupabaseApis();
  if (!body && !requestedTemplate) return res.status(400).json({ error: 'Message body is required' });
  const seen2 = new Set(); let skipped = 0;
  const list = (recipients || []).map(r => ({ name: r.name, phone: norm(r.phone), consent: r.consent }))
    .filter(r => { const ok = E164.test(r.phone) && r.consent === 'opted_in' && !optouts.has(r.phone) && !seen2.has(r.phone); seen2.add(r.phone); if (!ok) skipped++; return ok; });
  if (!list.length) return res.status(400).json({ error: 'No eligible opted-in recipients', skipped });
  const apiIds = {};
  for (const ch of channels) {
    const available = mineOf(req.user, ch);
    const requestedId = requestedApiIds[ch];
    if (requestedId !== undefined && typeof requestedId !== 'string')
      return res.status(400).json({ error: `Invalid selected ${ch === 'sms' ? 'SMS' : 'WhatsApp'} API` });
    const a = requestedId ? available.find(api => api.id === requestedId) : available[0];
    if (requestedId && !a)
      return res.status(403).json({ error: `The selected ${ch === 'sms' ? 'SMS' : 'WhatsApp'} API is not assigned to your account` });
    if (!a) return res.status(400).json({ error: `No ${ch === 'sms' ? 'SMS' : 'WhatsApp'} API is assigned to your account. Ask your administrator.` });
    apiIds[ch] = a.id;
  }
  let template = null, templateValues = [];
  if (requestedTemplate) {
    if (!channels.includes('whatsapp')) return res.status(400).json({ error: 'WhatsApp templates can only be used with WhatsApp' });
    const name = typeof requestedTemplate === 'string' ? requestedTemplate : requestedTemplate.name;
    const language = typeof requestedTemplate === 'object' && requestedTemplate ? requestedTemplate.language : '';
    if (typeof name !== 'string' || !name.trim()) return res.status(400).json({ error: 'Choose an approved WhatsApp template' });
    let approvedTemplates;
    try { approvedTemplates = await getWhatsAppTemplates(apis.find(api => api.id === apiIds.whatsapp)); }
    catch (e) { return res.status(502).json({ error: e.message }); }
    template = approvedTemplates.find(item => item.name === name && (!language || item.language === language));
    if (!template) return res.status(400).json({ error: 'That template is not approved for your assigned WhatsApp API' });
    const descriptors = waTemplateParameterDescriptors(template);
    templateValues = Array.isArray(requestedTemplateValues) ? requestedTemplateValues : [];
    if (templateValues.length !== descriptors.length || templateValues.some(value => typeof value !== 'string' || !value.trim() || value.length > 1024))
      return res.status(400).json({ error: 'Fill in every required template parameter (maximum 1024 characters each)' });
  }
  const sendAt = req.body.sendAt ? Date.parse(req.body.sendAt) : 0;
  if (req.body.sendAt && (!sendAt || sendAt < Date.now() - 60000)) return res.status(400).json({ error: 'Pick a future date and time' });
  const seg = Math.max(1, Math.ceil((body || '').length / 160)), cost = list.length * channels.length * seg;
  if (req.user.credits < cost) return res.status(402).json({ error: `Not enough credits: need ${cost}, you have ${req.user.credits}` });
  req.user.credits -= cost;
  try { await saveUserProfile(req.user); }
  catch (e) { req.user.credits += cost; return res.status(503).json({ error: e.message }); }
  list.forEach(r => { routes[r.phone] = req.user.id; });
  const id = 'j' + crypto.randomBytes(6).toString('hex'), later = sendAt > Date.now();
  const job = { id, userId: req.user.id, apiIds, seg, status: later ? 'scheduled' : 'running', sendAt, channels, recipients: list, body: body || '', template, templateValues, mediaUrl,
    total: list.length, done: 0, skipped, errors: [], sms: { sent: 0, failed: 0 }, whatsapp: { sent: 0, failed: 0 } };
  jobs.set(id, job); persist(); if (!later) runJob(job);
  res.json({ jobId: id, total: list.length, skipped, status: job.status });
}));
app.get('/api/jobs/:id', auth, (req, res) => {
  const j = jobs.get(req.params.id); if (!j || j.userId !== req.user.id) return res.status(404).json({ error: 'Not found' });
  const { recipients, apiIds, body, ...rest } = j; res.json(rest);
});
app.post('/api/jobs/:id/:action', auth, asyncRoute(async (req, res) => {
  const j = jobs.get(req.params.id); if (!j || j.userId !== req.user.id) return res.status(404).json({ error: 'Not found' });
  const m = { pause: 'paused', resume: 'running', cancel: 'cancelled' }[req.params.action];
  if (!m) return res.status(400).json({ error: 'Unknown action' });
  if (['completed', 'cancelled'].includes(j.status)) return res.json({ status: j.status });
  if (m === 'cancelled') {
    const user = users.find(x => x.id === j.userId), refund = (j.total - j.done) * j.channels.length * j.seg;
    if (user) {
      user.credits += refund;
      try { await saveUserProfile(user); }
      catch (e) { user.credits -= refund; return res.status(503).json({ error: e.message }); }
    }
  }
  j.status = m; persist(); if (m === 'running' && !j.running) runJob(j); res.json({ status: m });
}));
app.post('/api/test', auth, asyncRoute(async (req, res) => {
  const { channel, to, body } = req.body || {}; const p = norm(to);
  if (req.user.credits < 1) return res.status(402).json({ error: 'Not enough credits' });
  if (optouts.has(p)) return res.status(400).json({ error: 'That number has opted out' });
  if (!E164.test(p)) return res.status(400).json({ error: 'Use international format, e.g. +14155550132' });
  const ch = channel === 'whatsapp' ? 'whatsapp' : 'sms', api = mineOf(req.user, ch)[0];
  if (!api) return res.status(400).json({ error: `No ${ch === 'sms' ? 'SMS' : 'WhatsApp'} API is assigned to your account` });
  req.user.credits -= 1;
  try {
    await saveUserProfile(req.user);
  } catch (e) { req.user.credits += 1; return res.status(503).json({ error: e.message }); }
  try {
    const id = ch === 'sms' ? await sendSms(p, body || 'SwiftReach test', api) : await sendWa(p, { body: body || 'SwiftReach test' }, api);
    routes[p] = req.user.id; log.push({ t: Date.now(), to: p, ch: channel, id, st: 'test', userId: req.user.id }); persist(); res.json({ ok: true, id });
  } catch (e) { req.user.credits += 1; try { await saveUserProfile(req.user); } catch (saveError) { console.error(saveError.message); } res.status(502).json({ error: e.message }); }
}));
app.get('/api/log', auth, (req, res) => res.json(log.filter(l => l.userId === req.user.id).slice(-200).reverse()));

// ---- messaging core: delivery records, inbound processing, automation ----
const STOP = /^\s*(stop|stopall|unsubscribe|cancel|end|quit)\s*$/i;
const RANK = { queued: 0, sent: 1, delivered: 2, read: 3 };
const ckey = (uid, phone, ch) => `${uid}|${phone}|${ch}`;
const rulesFile = id => path.join(DATA, 'rules_' + id + '.json');
const defaultRules = { welcome: { on: false, text: '' }, handover: { words: 'agent, human, support', reply: 'Connecting you with a team member. Someone will reply shortly.' }, stopReply: 'You have been unsubscribed and will receive no more messages.', keywords: [] };
async function rulesOf(id) {
  if (SUPABASE_ENABLED) {
    const { data, error } = await supabaseAdmin.from('user_rules').select('rules').eq('user_id', id).maybeSingle();
    if (error) throw new Error(`Could not load automation rules: ${error.message}`);
    return data?.rules || defaultRules;
  }
  try { return JSON.parse(fs.readFileSync(rulesFile(id))); } catch { return defaultRules; }
}
const words = t => String(t || '').split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
async function unsubContact(uid, phone) {
  if (SUPABASE_ENABLED) {
    const { data, error } = await supabaseAdmin.from('user_data').select('state').eq('user_id', uid).maybeSingle();
    if (error) throw new Error(`Could not load contacts for STOP processing: ${error.message}`);
    const state = data?.state;
    if (!state) return;
    let changed = false;
    (state.contacts || []).forEach(contact => {
      if (contact.phone === phone && contact.consent !== 'unsubscribed') {
        contact.consent = 'unsubscribed'; contact.source = 'STOP reply'; changed = true;
      }
    });
    if (changed) {
      const { error: saveError } = await supabaseAdmin.from('user_data').upsert({ user_id: uid, state, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
      if (saveError) throw new Error(`Could not save STOP contact status: ${saveError.message}`);
    }
    return;
  }
  const f = stateFile(uid);
  try { const st = JSON.parse(fs.readFileSync(f)); let ch = false;
    (st.contacts || []).forEach(c => { if (c.phone === phone && c.consent !== 'unsubscribed') { c.consent = 'unsubscribed'; c.source = 'STOP reply'; ch = true; } });
    if (ch) fs.writeFileSync(f, JSON.stringify(st)); } catch {}
}
const ownerOf = (api, phone) => {
  const r = users.find(u => u.id === routes[phone] && u.role === 'user');
  return r && (r.apiIds || []).includes(api.id) ? r : users.find(u => u.role === 'user' && u.status === 'active' && (u.apiIds || []).includes(api.id));
};
async function sendOut(api, owner, phone, text, extra = {}) {
  if (owner.credits < 1) throw new Error('Out of credits');
  owner.credits -= 1;
  try {
    await saveUserProfile(owner);
    const id = api.type === 'sms' ? await sendSms(phone, text, api) : await sendWa(phone, { body: text }, api);
    rec({ userId: owner.id, apiId: api.id, channel: api.type, phone, dir: 'out', text, status: 'sent', providerId: id, ...extra });
    log.push({ t: Date.now(), to: phone, ch: api.type, id, st: 'sent', userId: owner.id, apiId: api.id }); return id;
  } catch (e) { owner.credits += 1; try { await saveUserProfile(owner); } catch (saveError) { console.error(saveError.message); } throw e; }
}
async function handleInbound(api, owner, ev) {
  const k = ckey(owner.id, ev.phone, api.type), first = !msgs.some(m => m.userId === owner.id && m.phone === ev.phone && m.dir === 'in');
  rec({ userId: owner.id, apiId: api.id, channel: api.type, phone: ev.phone, dir: 'in', text: ev.text, mediaUrl: ev.mediaUrl, providerId: ev.id });
  log.push({ t: Date.now(), to: ev.phone, ch: api.type, id: ev.id, st: 'inbound', text: ev.text, userId: owner.id, apiId: api.id });
  routes[ev.phone] = owner.id;
  const R = await rulesOf(owner.id), conv = convs[k] = convs[k] || {}, text = (ev.text || '').trim(), low = text.toLowerCase();
  if (STOP.test(text)) { optouts.add(ev.phone); await unsubContact(owner.id, ev.phone); conv.handover = false; if (R.stopReply) await sendOut(api, owner, ev.phone, R.stopReply, { auto: true }); return; }
  if (conv.handover) return;
  if (words(R.handover?.words).some(w => low.includes(w))) { conv.handover = true; if (R.handover.reply) await sendOut(api, owner, ev.phone, R.handover.reply, { auto: true }); return; }
  const kw = (R.keywords || []).find(r => words(r.words).some(w => low.includes(w)));
  if (kw) { await sendOut(api, owner, ev.phone, kw.reply, { auto: true }); return; }
  if (first && R.welcome?.on && R.welcome.text) await sendOut(api, owner, ev.phone, R.welcome.text, { auto: true });
}
async function ingest(api, ev) {
  const key = `${api.id}:${ev.kind}:${ev.id}${ev.kind === 'status' ? ':' + ev.status : ''}`;
  if (seen.has(key) || inflight.has(key)) return 'duplicate';
  inflight.add(key);
  try {
    if (ev.kind === 'status') {
      const m = msgs.find(x => x.providerId === ev.id && x.apiId === api.id);
      if (m) { if (ev.status === 'failed') { m.status = 'failed'; m.error = ev.error || ''; } else if ((RANK[ev.status] ?? -1) > (RANK[m.status] ?? -1)) m.status = ev.status; }
      log.push({ t: Date.now(), to: ev.phone || m?.phone || '', ch: api.type, id: ev.id, st: ev.status, err: ev.error, userId: m?.userId, apiId: api.id });
    } else {
      const owner = ownerOf(api, ev.phone);
      if (!owner) throw new Error('No user has this API assigned, so the message could not be routed');
      await handleInbound(api, owner, ev);
    }
    seen.add(key); return 'ok';
  } finally { inflight.delete(key); }
}

// ---- webhook receiving: signature checks, event log, duplicate protection, retries ----
const eq = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
const pubUrl = req => (E.PUBLIC_URL ? E.PUBLIC_URL.replace(/\/$/, '') : req.protocol + '://' + req.get('host')) + req.originalUrl;
function logEvent(api, provider, status, extra = {}) {
  const e = { id: 'e' + crypto.randomBytes(5).toString('hex'), t: Date.now(), apiId: api?.id, apiName: api?.name, provider, status, attempts: 0, ...extra };
  events.push(e); if (events.length > 3000) events.splice(0, 300); return e;
}
const sum = ev => `${ev.kind} ${ev.phone || ''} ${ev.status || String(ev.text || '').slice(0, 40)}`;
async function runEvents(api, provider, evs) {
  for (const ev of evs) {
    try { const r = await ingest(api, ev); logEvent(api, provider, r === 'duplicate' ? 'duplicate' : 'ok', { kind: ev.kind, summary: sum(ev) }); }
    catch (e) { logEvent(api, provider, 'failed', { kind: ev.kind, summary: sum(ev), error: e.message, ev, nextAt: Date.now() + 30000 }); }
  }
  persist();
}
async function retryEvent(e) {
  const api = apis.find(a => a.id === e.apiId); e.attempts++;
  try { if (!api) throw new Error('API was removed'); await ingest(api, e.ev); e.status = 'ok'; e.error = ''; }
  catch (x) { e.error = x.message; e.nextAt = Date.now() + 60000 * 2 ** e.attempts; }
  persist();
}
if (!IS_VERCEL) setInterval(async () => { for (const e of events) if (e.status === 'failed' && e.ev && e.attempts < 5 && e.nextAt <= Date.now()) await retryEvent(e); }, 20000);
const reject = (api, provider, res, why, code) => { logEvent(api, provider, 'rejected', { error: why }); res.sendStatus(code); };
const hookApi = (req, provider) => apis.find(a => a.id === req.params.id && a.provider === (provider || req.params.provider) && a.enabled);

app.get('/webhooks/meta/:id', (req, res) => { // Meta GET verification
  const api = hookApi(req, 'meta'); if (!api) return res.sendStatus(404);
  const c = cfgOf(api);
  if (req.query['hub.mode'] === 'subscribe' && c.verifyToken && eq(req.query['hub.verify_token'] || '', c.verifyToken)) return res.status(200).send(String(req.query['hub.challenge']));
  reject(api, 'meta', res, 'Verify token mismatch', 403);
});
app.post('/webhooks/meta/:id', (req, res) => { // Meta events with X-Hub-Signature-256
  const api = hookApi(req, 'meta'); if (!api) return res.sendStatus(404);
  const c = cfgOf(api), want = 'sha256=' + crypto.createHmac('sha256', c.appSecret || '').update(req.rawBody || '').digest('hex');
  if (!c.appSecret) return reject(api, 'meta', res, 'App Secret is not configured on this API', 401);
  if (!eq(req.get('x-hub-signature-256') || '', want)) return reject(api, 'meta', res, 'Invalid signature', 401);
  res.sendStatus(200);
  const evs = [];
  for (const en of req.body.entry || []) for (const ch of en.changes || []) {
    const v = ch.value || {};
    if (v.metadata?.phone_number_id && c.phoneNumberId && v.metadata.phone_number_id !== c.phoneNumberId) continue;
    for (const m of v.messages || []) evs.push({ kind: 'message', id: m.id, phone: '+' + m.from,
      text: m.text?.body || m.button?.text || m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || m.image?.caption || m.document?.caption || (m.type && m.type !== 'text' ? `[${m.type}]` : '') });
    for (const s of v.statuses || []) evs.push({ kind: 'status', id: s.id, phone: '+' + s.recipient_id, status: s.status, error: s.errors?.[0]?.title || s.errors?.[0]?.message });
  }
  runEvents(api, 'meta', evs);
});
app.post('/webhooks/twilio/:id', (req, res) => { // Twilio SMS + WhatsApp: inbound and status, X-Twilio-Signature
  const api = hookApi(req, 'twilio'); if (!api) return res.sendStatus(404);
  const c = cfgOf(api), b = req.body || {};
  const want = crypto.createHmac('sha1', c.authToken || '').update(pubUrl(req) + Object.keys(b).sort().map(k => k + b[k]).join('')).digest('base64');
  if (!c.authToken || !eq(req.get('x-twilio-signature') || '', want)) return reject(api, 'twilio', res, 'Invalid Twilio signature (PUBLIC_URL must match the URL set in Twilio)', 403);
  const MAP = { queued: 'queued', accepted: 'queued', sending: 'queued', sent: 'sent', delivered: 'delivered', read: 'read', failed: 'failed', undelivered: 'failed' };
  const ev = b.MessageStatus && b.Body === undefined
    ? { kind: 'status', id: b.MessageSid, phone: norm(b.To), status: MAP[b.MessageStatus] || 'sent', error: b.ErrorMessage || (b.ErrorCode ? 'Error ' + b.ErrorCode : '') }
    : { kind: 'message', id: b.MessageSid, phone: norm(b.From), text: b.Body || '', mediaUrl: b.MediaUrl0 };
  res.type('text/xml').send('<Response/>'); runEvents(api, 'twilio', [ev]);
});
app.all('/webhooks/vonage/:id', (req, res) => { // Vonage inbound SMS + delivery receipts (token in URL)
  const api = hookApi(req, 'vonage'); if (!api) return res.sendStatus(404);
  const c = cfgOf(api), p = { ...req.query, ...req.body };
  if (!c.webhookSecret || !eq(req.query.token || '', c.webhookSecret)) return reject(api, 'vonage', res, 'Invalid webhook token', 401);
  res.sendStatus(200);
  const MAP = { delivered: 'delivered', accepted: 'sent', buffered: 'sent', failed: 'failed', rejected: 'failed', expired: 'failed', undeliverable: 'failed' };
  const ev = p.text === undefined && p.status
    ? { kind: 'status', id: p.messageId, phone: '+' + (p.msisdn || ''), status: MAP[p.status] || 'sent', error: p['err-code'] && p['err-code'] !== '0' ? 'Error ' + p['err-code'] : '' }
    : { kind: 'message', id: p.messageId, phone: '+' + (p.msisdn || ''), text: p.text || '' };
  if (ev.id) runEvents(api, 'vonage', [ev]);
});
app.post('/webhooks/custom/:id', (req, res) => { // any third-party provider, mapped by the admin
  const api = hookApi(req, 'custom'); if (!api) return res.sendStatus(404);
  const c = cfgOf(api);
  if (!c.webhookSecret || !eq(req.get('x-webhook-secret') || req.query.token || '', c.webhookSecret)) return reject(api, 'custom', res, 'Invalid webhook secret', 401);
  res.sendStatus(200);
  const b = req.body || {}, raw = String(getPath(b, c.inFromPath) ?? ''), from = raw && !raw.startsWith('+') ? '+' + norm(raw) : norm(raw);
  const id = String(getPath(b, c.inIdPath) || crypto.createHash('sha1').update(req.rawBody || '').digest('hex')), st = c.inStatusPath ? getPath(b, c.inStatusPath) : '';
  const MAP = { delivered: 'delivered', read: 'read', sent: 'sent', failed: 'failed', undelivered: 'failed' };
  runEvents(api, 'custom', [st ? { kind: 'status', id, phone: from, status: MAP[String(st).toLowerCase()] || 'sent' } : { kind: 'message', id, phone: from, text: String(getPath(b, c.inTextPath) ?? '') }]);
});

// ---- unified inbox and automation rules (per user) ----
app.get('/api/inbox', auth, (req, res) => {
  const mine = msgs.filter(x => x.userId === req.user.id), m = new Map();
  for (const x of mine) {
    const k = x.phone + '|' + x.channel;
    const meta = convs[ckey(req.user.id, x.phone, x.channel)] || {}, c = m.get(k) || { phone: x.phone, channel: x.channel, unread: 0 };
    c.last = x.text || '[media]'; c.ts = x.ts; c.handover = !!meta.handover; if (x.dir === 'in' && x.ts > (meta.readTs || 0)) c.unread++; m.set(k, c);
  }
  res.json([...m.values()].sort((a, b) => b.ts - a.ts));
});
app.get('/api/inbox/thread', auth, (req, res) => {
  const { phone, channel } = req.query, k = ckey(req.user.id, phone, channel), meta = convs[k] = convs[k] || {}; meta.readTs = Date.now();
  res.json({ messages: msgs.filter(x => x.userId === req.user.id && x.phone === phone && x.channel === channel).slice(-200), handover: !!meta.handover });
});
app.post('/api/inbox/reply', auth, async (req, res) => {
  const { phone, channel, text } = req.body || {}, p = norm(phone), ch = channel === 'whatsapp' ? 'whatsapp' : 'sms';
  if (!E164.test(p) || !String(text || '').trim()) return res.status(400).json({ error: 'Enter a message' });
  if (optouts.has(p)) return res.status(400).json({ error: 'This contact has opted out' });
  if (!msgs.some(x => x.userId === req.user.id && x.phone === p && x.dir === 'in')) return res.status(403).json({ error: 'You can only reply to people who messaged you' });
  const a = mineOf(req.user, ch)[0];
  if (!a) return res.status(400).json({ error: 'No API of that type is assigned to your account' });
  try { await sendOut(a, req.user, p, String(text).slice(0, 4000), { agent: true }); persist(); res.json({ ok: true, credits: req.user.credits }); }
  catch (e) { res.status(502).json({ error: e.message }); }
});
app.post('/api/inbox/conv', auth, (req, res) => {
  const { phone, channel, handover } = req.body || {}, k = ckey(req.user.id, phone, channel === 'whatsapp' ? 'whatsapp' : 'sms');
  convs[k] = convs[k] || {}; if (typeof handover === 'boolean') convs[k].handover = handover; persist(); res.json({ ok: true });
});
app.get('/api/rules', auth, asyncRoute(async (req, res) => res.json(await rulesOf(req.user.id))));
app.put('/api/rules', auth, asyncRoute(async (req, res) => {
  const b = req.body || {}, t = (v, n) => String(v || '').slice(0, n);
  const r = { welcome: { on: !!b.welcome?.on, text: t(b.welcome?.text, 1000) }, handover: { words: t(b.handover?.words, 300), reply: t(b.handover?.reply, 1000) }, stopReply: t(b.stopReply, 1000),
    keywords: (Array.isArray(b.keywords) ? b.keywords : []).slice(0, 100).map(k => ({ words: t(k.words, 300), reply: t(k.reply, 1000) })).filter(k => k.words && k.reply) };
  if (SUPABASE_ENABLED) {
    const { error } = await supabaseAdmin.from('user_rules').upsert({ user_id: req.user.id, rules: r, updated_at: new Date().toISOString() }, { onConflict: 'user_id' });
    if (error) return res.status(503).json({ error: `Could not save automation rules: ${error.message}` });
  } else fs.writeFileSync(rulesFile(req.user.id), JSON.stringify(r));
  res.json(r);
}));

// ---- admin API: platform and account management ----
app.use('/api/admin', (req, res, next) => {
  if (req.method !== 'GET') res.on('finish', () => { if (req.user) { audits.push({ t: Date.now(), actor: req.user.email, method: req.method, path: req.originalUrl.split('?')[0], status: res.statusCode }); if (audits.length > 5000) audits.splice(0, 500); persist(); } });
  next();
});
const count = (f) => log.filter(f).length;
app.get('/api/admin/stats', adminOnly, (_q, res) => {
  const us = users.filter(u => u.role === 'user');
  res.json({ users: us.length, active: us.filter(u => u.status === 'active').length, credits: us.reduce((a, u) => a + u.credits, 0), optouts: optouts.size,
    sent: count(l => l.st === 'sent'), failed: count(l => l.st === 'failed'), delivered: count(l => l.st === 'delivered' || l.st === 'read'), replies: count(l => l.st === 'inbound'),
    sms: count(l => l.st === 'sent' && l.ch === 'sms'), whatsapp: count(l => l.st === 'sent' && l.ch === 'whatsapp'),
    perUser: us.map(u => ({ email: u.email, sent: count(l => l.userId === u.id && l.st === 'sent'), failed: count(l => l.userId === u.id && l.st === 'failed') })) });
});
app.get('/api/admin/users', adminOnly, asyncRoute(async (_q, res) => {
  if (SUPABASE_ENABLED) await refreshSupabaseUsers();
  res.json(users.map(u => ({ ...pub(u), sent: count(l => l.userId === u.id && l.st === 'sent') })));
}));
app.post('/api/admin/users', adminOnly, asyncRoute(async (req, res) => {
  const { email = '', password = '', role = 'user', credits = 0 } = req.body || {};
  if (!/^\S+@\S+\.\S+$/.test(email) || password.length < 8) return res.status(400).json({ error: 'Valid email and an 8+ character password are required' });
  const normalizedEmail = email.toLowerCase().trim();
  if (users.some(x => x.email === normalizedEmail)) return res.status(409).json({ error: 'Email already exists' });
  let user;
  if (SUPABASE_ENABLED) {
    const { data, error } = await supabaseAdmin.auth.admin.createUser({ email: normalizedEmail, password, email_confirm: true });
    if (error || !data.user) return res.status(error?.message?.toLowerCase().includes('already') ? 409 : 400).json({ error: error?.message || 'Could not create account' });
    user = { id: data.user.id, email: normalizedEmail, role: role === 'admin' ? 'admin' : 'user', status: 'active', credits: Math.max(0, Number(credits) || 0), apiIds: [], demo: false, created: Date.now() };
    try { await saveUserProfile(user); }
    catch (e) {
      try { await supabaseAdmin.auth.admin.deleteUser(data.user.id); } catch (cleanupError) { console.error('Could not roll back Supabase user creation:', cleanupError.message); }
      return res.status(503).json({ error: e.message });
    }
    cacheUser(user);
  } else user = mkUser(normalizedEmail, password, role === 'admin' ? 'admin' : 'user', Math.max(0, Number(credits) || 0));
  persist(); res.json(pub(user));
}));
app.patch('/api/admin/users/:id', adminOnly, asyncRoute(async (req, res) => {
  if (SUPABASE_ENABLED) {
    await refreshSupabaseUsers();
    if (Object.prototype.hasOwnProperty.call(req.body || {}, 'apiIds')) await refreshSupabaseApis();
  }
  const u = users.find(x => x.id === req.params.id); if (!u) return res.status(404).json({ error: 'Not found' });
  const { status, addCredits, password, apiIds } = req.body || {};
  if (password && password.length < 8) return res.status(400).json({ error: 'Password needs 8+ characters' });
  let assignedApiIds;
  if (Object.prototype.hasOwnProperty.call(req.body || {}, 'apiIds')) {
    if (!Array.isArray(apiIds) || apiIds.some(id => typeof id !== 'string'))
      return res.status(400).json({ error: 'apiIds must be an array of API IDs' });
    assignedApiIds = [...new Set(apiIds)];
    if (assignedApiIds.some(id => !apis.some(api => api.id === id)))
      return res.status(400).json({ error: 'One or more selected APIs are no longer available. Refresh the API list and try again.' });
  }
  if (status) { if (u.id === req.user.id) return res.status(400).json({ error: 'You cannot suspend your own account' }); u.status = status === 'suspended' ? 'suspended' : 'active'; }
  if (addCredits) u.credits = Math.max(0, u.credits + Number(addCredits));
  if (assignedApiIds) u.apiIds = assignedApiIds;
  if (password && SUPABASE_ENABLED) {
    const { error } = await supabaseAdmin.auth.admin.updateUserById(u.id, { password });
    if (error) return res.status(502).json({ error: `Could not reset password: ${error.message}` });
  } else if (password) { u.salt = crypto.randomBytes(8).toString('hex'); u.hash = hashPw(password, u.salt); }
  if (SUPABASE_ENABLED) {
    try { await saveUserProfile(u); }
    catch (error) { return res.status(503).json({ error: error.message }); }
  }
  persist(); res.json(pub(u));
}));
app.delete('/api/admin/users/:id', adminOnly, asyncRoute(async (req, res) => {
  if (SUPABASE_ENABLED) await refreshSupabaseUsers();
  if (req.params.id === req.user.id) return res.status(400).json({ error: 'You cannot delete your own account' });
  const i = users.findIndex(x => x.id === req.params.id); if (i < 0) return res.status(404).json({ error: 'Not found' });
  if (SUPABASE_ENABLED) {
    const { error } = await supabaseAdmin.auth.admin.deleteUser(req.params.id);
    if (error && !error.message.toLowerCase().includes('user not found'))
      return res.status(502).json({ error: `Could not delete user: ${error.message}` });
    const { error: profileError } = await supabaseAdmin.from('profiles').delete().eq('id', req.params.id);
    if (profileError) return res.status(503).json({ error: `Could not delete user profile: ${profileError.message}` });
  }
  users.splice(i, 1);
  try { fs.unlinkSync(stateFile(req.params.id)); } catch {}
  try { fs.unlinkSync(rulesFile(req.params.id)); } catch {}
  persist(); res.json({ ok: true });
}));
app.get('/api/admin/log', adminOnly, (_q, res) => res.json(log.slice(-300).reverse().map(l => ({ ...l, user: users.find(u => u.id === l.userId)?.email || '' }))));
app.get('/api/admin/optouts', adminOnly, (_q, res) => res.json([...optouts]));
app.post('/api/admin/optouts', adminOnly, (req, res) => { const p = norm(req.body?.phone); if (!E164.test(p)) return res.status(400).json({ error: 'Use +14155550132 format' }); optouts.add(p); persist(); res.json({ ok: true }); });
app.delete('/api/admin/optouts/:p', adminOnly, (req, res) => { optouts.delete(norm(req.params.p)); persist(); res.json({ ok: true }); });
app.get('/api/admin/settings', adminOnly, (_q, res) => res.json(settings));
app.put('/api/admin/settings', adminOnly, (req, res) => {
  const b = req.body || {};
  settings.signupOpen = !!b.signupOpen; settings.defaultCredits = Math.max(0, Number(b.defaultCredits) || 0);
  settings.ratePerSec = Math.min(50, Math.max(1, Number(b.ratePerSec) || 5)); settings.banner = String(b.banner || '').slice(0, 300); persist(); res.json(settings);
});
app.get('/api/admin/api-schema', adminOnly, (_q, res) => res.json(SCHEMA));
app.get('/api/admin/apis', adminOnly, asyncRoute(async (_q, res) => {
  if (SUPABASE_ENABLED) {
    await refreshSupabaseUsers();
    await refreshSupabaseApis();
  }
  res.json(apis.map(maskApi));
}));
app.post('/api/admin/apis', adminOnly, asyncRoute(async (req, res) => {
  const { id: requestedId, type, provider, name, config } = req.body || {}, c = cleanCfg(type, provider, config);
  if (!c) return res.status(400).json({ error: 'Unknown API type or provider' });
  if (!String(name || '').trim()) return res.status(400).json({ error: 'Give the API a name' });
  if (requestedId && !/^a[a-z0-9_-]{1,63}$/i.test(String(requestedId))) return res.status(400).json({ error: 'Invalid API ID' });
  if (provider === 'custom' && !String(config?.providerName || '').trim()) return res.status(400).json({ error: 'Enter a provider name for Others' });
  if (provider === 'zernio' && !String(config?.accountId || '').trim()) return res.status(400).json({ error: 'Enter the Zernio sender account ID' });
  if (provider === 'zernio' && !String(config?.apiKey || E.ZERNIO_API_KEY || '').trim()) return res.status(400).json({ error: 'Enter a Zernio API key or set ZERNIO_API_KEY in .env' });
  if (SUPABASE_ENABLED) await refreshSupabaseApis();
  const id = requestedId ? String(requestedId) : 'a' + crypto.randomBytes(5).toString('hex');
  if (apis.some(api => api.id === id)) return res.status(409).json({ error: 'An API with this ID already exists' });
  const a = { id, type, provider, name: name.trim().slice(0, 60), enabled: true, cfg: encObj(c), created: Date.now() };
  if (SUPABASE_ENABLED) await saveSupabaseApi(a);
  apis.push(a);
  if (!SUPABASE_ENABLED) persist();
  res.json(maskApi(a));
}));
app.patch('/api/admin/apis/:id', adminOnly, asyncRoute(async (req, res) => {
  if (SUPABASE_ENABLED) await refreshSupabaseApis();
  const a = apis.find(x => x.id === req.params.id); if (!a) return res.status(404).json({ error: 'Not found' });
  const { name, enabled, config } = req.body || {};
  const c = config ? cleanCfg(a.type, a.provider, config, cfgOf(a)) : null;
  if (config && !c) return res.status(400).json({ error: 'Unknown API type or provider' });
  if (a.provider === 'zernio' && c && !c.accountId) return res.status(400).json({ error: 'Enter the Zernio sender account ID' });
  if (a.provider === 'zernio' && c && !String(c.apiKey || E.ZERNIO_API_KEY || '').trim()) return res.status(400).json({ error: 'Enter a Zernio API key or set ZERNIO_API_KEY in .env' });
  const updated = { ...a };
  if (name && String(name).trim()) updated.name = String(name).trim().slice(0, 60);
  if (typeof enabled === 'boolean') updated.enabled = enabled;
  if (c) updated.cfg = encObj(c);
  if (SUPABASE_ENABLED) await saveSupabaseApi(updated);
  Object.assign(a, updated);
  if (!SUPABASE_ENABLED) persist();
  res.json(maskApi(a));
}));
app.delete('/api/admin/apis/:id', adminOnly, asyncRoute(async (req, res) => {
  if (SUPABASE_ENABLED) {
    await refreshSupabaseUsers();
    await refreshSupabaseApis();
  }
  const i = apis.findIndex(x => x.id === req.params.id); if (i < 0) return res.status(404).json({ error: 'Not found' });
  const updatedUsers = users.filter(user => (user.apiIds || []).includes(req.params.id)).map(user => ({ ...user, apiIds: user.apiIds.filter(id => id !== req.params.id) }));
  if (SUPABASE_ENABLED && updatedUsers.length) {
    const { error } = await supabaseAdmin.from('profiles').upsert(updatedUsers.map(profileToRow), { onConflict: 'id' });
    if (error) return res.status(503).json({ error: `Could not update user API assignments: ${error.message}` });
  }
  if (SUPABASE_ENABLED) await deleteSupabaseApi(req.params.id);
  updatedUsers.forEach(updated => cacheUser(updated));
  apis.splice(i, 1);
  if (!SUPABASE_ENABLED) persist();
  res.json({ ok: true });
}));
app.post('/api/admin/apis/:id/test', adminOnly, async (req, res) => {
  const a = apis.find(x => x.id === req.params.id); if (!a) return res.status(404).json({ error: 'Not found' });
  const p = norm(req.body?.to); if (!E164.test(p)) return res.status(400).json({ error: 'Use +14155550132 format' });
  if (optouts.has(p)) return res.status(400).json({ error: 'That number has opted out' });
  try {
    const body = 'SwiftReach API test';
    const id = a.type === 'sms' ? await sendSms(p, body, a) : await sendWa(p, { body }, a);
    log.push({ t: Date.now(), to: p, ch: a.type, id, st: 'test', userId: req.user.id }); persist(); res.json({ ok: true, id });
  } catch (e) { res.status(502).json({ error: e.message }); }
});
app.get('/api/admin/events', adminOnly, (_q, res) => res.json(events.slice(-300).reverse().map(({ ev, ...e }) => ({ ...e, retryable: !!ev && e.status === 'failed' }))));
app.post('/api/admin/events/:id/retry', adminOnly, async (req, res) => {
  const e = events.find(x => x.id === req.params.id); if (!e || !e.ev) return res.status(404).json({ error: 'Nothing to retry' });
  await retryEvent(e); res.json({ status: e.status, error: e.error });
});
app.get('/api/admin/audit', adminOnly, (_q, res) => res.json(audits.slice(-300).reverse()));
async function checkApi(a) {
  const c = cfgOf(a), get = async (url, h = {}) => { const r = await fetch(url, { headers: h }); const j = await r.json().catch(() => ({})); if (!r.ok) throw new Error(j.message || j.error?.message || 'HTTP ' + r.status); return j; };
  if (a.provider === 'zernio') {
    const zernio = zernioClient(c);
    if (a.type === 'sms') {
      const result = await zernio.v2.sms.listSmsSenderIds(), sender = result.data.find(x => x.id === c.accountId);
      if (!sender) throw new Error('The configured Zernio SMS sender ID was not found');
      if (!sender.isActive) throw new Error('The configured Zernio SMS sender ID is inactive');
      return `Zernio SMS sender ${sender.senderId} is connected`;
    }
    const account = await zernio.v2.accounts.getAccount({ path: { accountId: c.accountId } });
    if (account.platform !== 'whatsapp') throw new Error(`The configured Zernio account is for ${account.platform}, not WhatsApp`);
    if (account.status !== 'connected') throw new Error(`The Zernio WhatsApp account is ${account.status}`);
    return `Zernio WhatsApp account ${account.displayName || account.username || account.id} is connected`;
  }
  if (a.provider === 'twilio') { const j = await get(`https://api.twilio.com/2010-04-01/Accounts/${c.accountSid}.json`, { Authorization: 'Basic ' + Buffer.from(`${c.accountSid}:${c.authToken}`).toString('base64') }); return `Twilio account "${j.friendly_name}" is ${j.status}`; }
  if (a.provider === 'meta') { const j = await get(`https://graph.facebook.com/v20.0/${c.phoneNumberId}?fields=display_phone_number,verified_name`, { Authorization: 'Bearer ' + c.accessToken }); return `Connected to WhatsApp number ${j.display_phone_number} (${j.verified_name})`; }
  if (a.provider === 'vonage') { const j = await get(`https://rest.nexmo.com/account/get-balance?api_key=${encodeURIComponent(c.apiKey)}&api_secret=${encodeURIComponent(c.apiSecret)}`); return `Vonage connected. Balance: ${j.value}`; }
  if (a.provider === 'infobip') { const j = await get(`https://${c.baseUrl}/account/1/balance`, { Authorization: 'App ' + c.apiKey }); return `Infobip connected. Balance: ${j.balance} ${j.currency}`; }
  if (a.provider === 'textbelt') { const j = await get(`https://textbelt.com/quota/${encodeURIComponent(c.key || 'textbelt')}`); return `Textbelt quota remaining: ${j.quotaRemaining}`; }
  return 'Custom APIs have no standard connection check. Use Send test.';
}
app.post('/api/admin/apis/:id/check', adminOnly, asyncRoute(async (req, res) => {
  if (SUPABASE_ENABLED) await refreshSupabaseApis();
  const a = apis.find(x => x.id === req.params.id); if (!a) return res.status(404).json({ error: 'Not found' });
  try { res.json({ ok: true, detail: await checkApi(a) }); } catch (e) { res.status(502).json({ error: e.message }); }
}));
app.get('/api/admin/apis/:id/templates', adminOnly, asyncRoute(async (req, res) => {
  if (SUPABASE_ENABLED) await refreshSupabaseApis();
  const a = apis.find(x => x.id === req.params.id);
  if (!a || a.type !== 'whatsapp') return res.status(404).json({ error: 'WhatsApp API not found' });
  try { res.json({ templates: await getWhatsAppTemplates(a) }); }
  catch (e) { res.status(502).json({ error: e.message }); }
}));
app.get('/api/whatsapp/templates', auth, asyncRoute(async (req, res) => {
  if (SUPABASE_ENABLED) await refreshSupabaseApis();
  const available = mineOf(req.user, 'whatsapp');
  const requestedId = req.query.apiId;
  if (requestedId && typeof requestedId !== 'string') return res.status(400).json({ error: 'Invalid WhatsApp API ID' });
  const api = requestedId ? available.find(item => item.id === requestedId) : available[0];
  if (requestedId && !api) return res.status(403).json({ error: 'The selected WhatsApp API is not assigned to your account' });
  if (!api) return res.status(400).json({ error: 'No WhatsApp API is assigned to your account. Ask your administrator.' });
  try { res.json({ templates: await getWhatsAppTemplates(api) }); }
  catch (e) { res.status(502).json({ error: e.message }); }
}));
app.get('/healthz', (_req, res) => res.status(200).json({ ok: true }));
app.get('/api/auth/config', (_req, res) => res.json({ supabase: SUPABASE_ENABLED }));
app.get('/admin', (_q, res) => res.sendFile(path.join(__dir, 'public', 'admin.html')));

app.use(express.static(path.join(__dir, 'public')));
app.use((error, _req, res, next) => {
  console.error('Request failed:', error.message);
  if (res.headersSent) return next(error);
  const isApiRegistryError = error.apiRegistryError === true;
  res.status(isApiRegistryError ? 503 : 500).json({ error: isApiRegistryError ? error.message : 'Request failed unexpectedly' });
});
async function startServer() {
  if (SUPABASE_ENABLED) {
    await refreshSupabaseUsers();
    console.log('Supabase authentication and user-data storage enabled');
  } else console.warn('Supabase is not configured; using local JSON authentication and user-data storage');
  for (const job of jobs.values()) if (job.status === 'running') runJob(job);
  setInterval(() => {
    for (const job of jobs.values()) if (job.status === 'scheduled' && job.sendAt <= Date.now()) {
      job.status = 'running'; persist(); runJob(job);
    }
  }, 10000);
  app.listen(E.PORT || 3000, () => console.log('SwiftReach running on port ' + (E.PORT || 3000)));
}
export default app;
if (!IS_VERCEL) {
  startServer().catch(error => {
    console.error('Startup failed:', error.message);
    process.exit(1);
  });
}
