#!/usr/bin/env node
'use strict';

/**
 * QQTV Console — 云视听极光设备管理与远程唤起平台
 * 零依赖后端：node:http / node:fs / node:crypto
 *
 * 运行：node server/server.js
 * 环境变量：PORT HOST ADMIN_TOKEN DEVICE_KEY ONLINE_WINDOW_MS COMMAND_TTL_MS
 */

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------
const ROOT = __dirname;
const WEB_DIR = path.resolve(ROOT, '..', 'web');
const DATA_DIR = path.join(ROOT, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');

const PORT = Number(process.env.PORT || 8686);
const HOST = process.env.HOST || '0.0.0.0';
const ONLINE_WINDOW_MS = Number(process.env.ONLINE_WINDOW_MS || 45000);
const COMMAND_TTL_MS = Number(process.env.COMMAND_TTL_MS || 60000);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

// ---------------------------------------------------------------------------
// 存储
// ---------------------------------------------------------------------------
function defaultDB() {
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    config: {
      // 目标应用（云视听极光 TV 版）
      targetPackage: 'com.ktcp.video',
      targetActivity: 'com.ktcp.video.activity.OpenJumpActivity',
      // 设备上报间隔建议值（秒），仅下发给客户端参考
      heartbeatSeconds: 30,
      // 是否允许设备端执行强启 Activity
      allowActivityLaunch: true,
      // 是否允许设备端执行停止指令
      allowForceStop: true,
      adminToken: process.env.ADMIN_TOKEN || crypto.randomBytes(16).toString('hex'),
      deviceKey: process.env.DEVICE_KEY || crypto.randomBytes(12).toString('hex'),
    },
    devices: {},
    commands: [],
    events: [],
  };
}

let db = null;
let saveTimer = null;
let saving = false;

function ensureDB() {
  if (db) return db;
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(DB_FILE)) {
    try {
      db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
    } catch (err) {
      const broken = DB_FILE + '.broken-' + Date.now();
      fs.renameSync(DB_FILE, broken);
      console.error('[db] 数据文件损坏，已备份到', broken);
      db = defaultDB();
    }
  } else {
    db = defaultDB();
  }
  // 兼容补全
  db.devices = db.devices || {};
  db.commands = db.commands || [];
  db.events = db.events || [];
  db.config = Object.assign(defaultDB().config, db.config || {});
  if (process.env.ADMIN_TOKEN) db.config.adminToken = process.env.ADMIN_TOKEN;
  if (process.env.DEVICE_KEY) db.config.deviceKey = process.env.DEVICE_KEY;
  saveNow();
  return db;
}

function saveNow() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = DB_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
    fs.renameSync(tmp, DB_FILE); // 原子替换
    return true;
  } catch (err) {
    console.error('[db] 写入失败:', err.message);
    return false;
  }
}

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    if (!saving) {
      saving = true;
      try { saveNow(); } finally { saving = false; }
    }
  }, 150);
}

process.on('SIGINT', () => { saveNow(); process.exit(0); });
process.on('SIGTERM', () => { saveNow(); process.exit(0); });

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------
const now = () => Date.now();
const iso = (t) => new Date(t).toISOString();

function rid(prefix, n = 5) {
  return prefix + '_' + crypto.randomBytes(n).toString('hex');
}

function logEvent(kind, message, meta = {}) {
  ensureDB();
  db.events.push({ at: now(), kind, message, ...meta });
  if (db.events.length > 2000) db.events.splice(0, db.events.length - 2000);
  scheduleSave();
}

function json(res, code, body) {
  const buf = Buffer.from(JSON.stringify(body));
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': buf.length,
    'cache-control': 'no-store',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type,x-admin-token,x-device-key',
    'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
  });
  res.end(buf);
}

function fail(res, code, message, extra = {}) {
  json(res, code, { ok: false, error: message, ...extra });
}

async function readBody(req, limit = 512 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      const raw = Buffer.concat(chunks).toString('utf8');
      try {
        resolve(JSON.parse(raw));
      } catch {
        const e = new Error('JSON 解析失败');
        e.status = 400;
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function clientIP(req) {
  const xf = req.headers['x-forwarded-for'];
  if (typeof xf === 'string' && xf.length) return xf.split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress || '').replace(/^::ffff:/, '');
}

function requireAdmin(req, res) {
  const token = req.headers['x-admin-token'] || '';
  if (!token || token !== db.config.adminToken) {
    fail(res, 401, '管理员令牌无效');
    return false;
  }
  return true;
}

function requireDevice(req, res) {
  const key = req.headers['x-device-key'] || '';
  if (!key || key !== db.config.deviceKey) {
    fail(res, 401, '设备密钥无效');
    return false;
  }
  return true;
}

// ---------------------------------------------------------------------------
// 业务：设备
// ---------------------------------------------------------------------------
function touchDevice(dev, ip) {
  dev.lastSeen = now();
  if (ip) dev.ip = ip;
  dev.online = true;
}

function deviceView(dev) {
  const online = dev.lastSeen && now() - dev.lastSeen <= ONLINE_WINDOW_MS;
  const pending = db.commands.filter((c) => c.deviceId === dev.id && c.status === 'pending').length;
  return {
    id: dev.id,
    name: dev.name || dev.id,
    model: dev.model || '',
    brand: dev.brand || '',
    android: dev.android || '',
    sdk: dev.sdk || 0,
    appVersion: dev.appVersion || '',
    ip: dev.ip || '',
    tags: dev.tags || [],
    apps: dev.apps || [],
    firstSeen: dev.firstSeen,
    lastSeen: dev.lastSeen,
    online,
    pending,
    lastCommand: dev.lastCommand || null,
  };
}

function upsertDevice(payload, req, isRegister) {
  const id = String(payload.deviceId || '').trim() || rid('dev');
  const existed = Boolean(db.devices[id]);
  const dev = db.devices[id] || { id, firstSeen: now(), name: '' };
  const ip = clientIP(req);

  if (isRegister) {
    dev.name = String(payload.name || dev.name || payload.model || id).slice(0, 64);
    dev.model = String(payload.model || dev.model || '').slice(0, 64);
    dev.brand = String(payload.brand || dev.brand || '').slice(0, 32);
    dev.android = String(payload.android || dev.android || '').slice(0, 32);
    dev.sdk = Number(payload.sdk || dev.sdk || 0);
    dev.appVersion = String(payload.appVersion || dev.appVersion || '').slice(0, 32);
    if (Array.isArray(payload.apps)) dev.apps = payload.apps.slice(0, 64).map(String);
  } else if (Array.isArray(payload.apps)) {
    dev.apps = payload.apps.slice(0, 64).map(String);
  }
  dev.ip = ip || dev.ip || '';
  dev.lastSeen = now();
  dev.online = true;
  db.devices[id] = dev;
  scheduleSave();
  return { id, existed, dev };
}

// ---------------------------------------------------------------------------
// 业务：指令
// ---------------------------------------------------------------------------
const COMMAND_TYPES = {
  OPEN: '拉起目标应用（launch intent）',
  OPEN_ACTIVITY: '强启指定 Activity',
  STOP: '停止目标应用',
  PING: '连通性探测',
};

function queueCommand(deviceId, type, payload, source) {
  if (!COMMAND_TYPES[type]) throw Object.assign(new Error('未知指令类型: ' + type), { status: 400 });
  const dev = db.devices[deviceId];
  if (!dev) throw Object.assign(new Error('设备不存在'), { status: 404 });

  const cmd = {
    id: rid('cmd'),
    deviceId,
    type,
    payload: payload || {},
    status: 'pending',
    createdAt: now(),
    sentAt: null,
    doneAt: null,
    expiresAt: now() + COMMAND_TTL_MS,
    result: null,
    message: '',
    source: source || 'admin',
  };
  db.commands.push(cmd);
  if (db.commands.length > 5000) db.commands.splice(0, db.commands.length - 5000);
  dev.lastCommand = { at: cmd.createdAt, type, status: cmd.status };
  logEvent('command', `下发 ${type} -> ${dev.name || deviceId}`, { deviceId, commandId: cmd.id });
  scheduleSave();
  return cmd;
}

function expireCommands() {
  const t = now();
  let dirty = false;
  for (const c of db.commands) {
    if ((c.status === 'pending' || c.status === 'sent') && c.expiresAt < t) {
      c.status = c.status === 'pending' ? 'expired' : 'timeout';
      c.doneAt = t;
      c.message = c.message || '设备未在有效期内回执';
      dirty = true;
    }
  }
  if (dirty) scheduleSave();
}

function commandView(c) {
  return {
    id: c.id,
    deviceId: c.deviceId,
    deviceName: (db.devices[c.deviceId] && db.devices[c.deviceId].name) || c.deviceId,
    type: c.type,
    typeLabel: COMMAND_TYPES[c.type] || c.type,
    payload: c.payload,
    status: c.status,
    createdAt: c.createdAt,
    createdAtISO: iso(c.createdAt),
    doneAt: c.doneAt,
    latency: c.doneAt && c.createdAt ? c.doneAt - c.createdAt : null,
    result: c.result,
    message: c.message,
  };
}

// ---------------------------------------------------------------------------
// 静态文件
// ---------------------------------------------------------------------------
function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.normalize(path.join(WEB_DIR, rel));
  if (!file.startsWith(WEB_DIR)) return fail(res, 403, '禁止访问');

  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      // SPA 回退
      const idx = path.join(WEB_DIR, 'index.html');
      fs.readFile(idx, (e2, buf) => {
        if (e2) return fail(res, 404, '未找到资源');
        res.writeHead(200, { 'content-type': MIME['.html'], 'content-length': buf.length });
        res.end(buf);
      });
      return;
    }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'content-length': st.size,
      'cache-control': ext === '.html' ? 'no-cache' : 'public, max-age=300',
    });
    fs.createReadStream(file).pipe(res);
  });
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------
const routes = [];
const route = (method, pattern, handler) => {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/\/:([a-zA-Z]+)/g, (_, k) => {
    keys.push(k);
    return '/([^/]+)';
  }) + '/?$');
  routes.push({ method, re, keys, handler });
};

// 健康检查
route('GET', '/api/health', (req, res) => {
  json(res, 200, {
    ok: true,
    service: 'qqtv-console',
    version: '1.0.0',
    time: iso(now()),
    devices: Object.keys(db.devices).length,
    uptime: Math.round(process.uptime()),
  });
});

// 配置读取（设备端）
route('GET', '/api/config', (req, res) => {
  const isAdmin = req.headers['x-admin-token'] === db.config.adminToken;
  const c = db.config;
  if (isAdmin) {
    return json(res, 200, {
      ok: true,
      config: {
        targetPackage: c.targetPackage,
        targetActivity: c.targetActivity,
        heartbeatSeconds: c.heartbeatSeconds,
        allowActivityLaunch: c.allowActivityLaunch,
        allowForceStop: c.allowForceStop,
        adminToken: c.adminToken,
        deviceKey: c.deviceKey,
      },
    });
  }
  json(res, 200, {
    ok: true,
    config: {
      targetPackage: c.targetPackage,
      targetActivity: c.targetActivity,
      heartbeatSeconds: c.heartbeatSeconds,
      allowActivityLaunch: c.allowActivityLaunch,
      allowForceStop: c.allowForceStop,
    },
  });
});

// 配置更新（管理端）
route('PUT', '/api/config', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = await readBody(req);
  const c = db.config;
  if (typeof b.targetPackage === 'string' && /^[a-zA-Z0-9_.]+$/.test(b.targetPackage)) {
    c.targetPackage = b.targetPackage;
  }
  if (typeof b.targetActivity === 'string' && /^[a-zA-Z0-9_.$]+$/.test(b.targetActivity)) {
    c.targetActivity = b.targetActivity;
  }
  if (Number.isFinite(b.heartbeatSeconds) && b.heartbeatSeconds >= 5 && b.heartbeatSeconds <= 600) {
    c.heartbeatSeconds = Math.round(b.heartbeatSeconds);
  }
  if (typeof b.allowActivityLaunch === 'boolean') c.allowActivityLaunch = b.allowActivityLaunch;
  if (typeof b.allowForceStop === 'boolean') c.allowForceStop = b.allowForceStop;
  saveNow();
  logEvent('config', '配置已更新');
  json(res, 200, { ok: true, config: c });
});

// 设备注册
route('POST', '/api/devices/register', async (req, res) => {
  if (!requireDevice(req, res)) return;
  const b = await readBody(req);
  const { id, existed, dev } = upsertDevice(b, req, true);
  logEvent('device', existed ? '设备重新上线' : '新设备接入', { deviceId: id });
  json(res, 200, {
    ok: true,
    device: deviceView(dev),
    config: {
      targetPackage: db.config.targetPackage,
      targetActivity: db.config.targetActivity,
      heartbeatSeconds: db.config.heartbeatSeconds,
      allowActivityLaunch: db.config.allowActivityLaunch,
      allowForceStop: db.config.allowForceStop,
    },
  });
});

// 心跳
route('POST', '/api/devices/heartbeat', async (req, res) => {
  if (!requireDevice(req, res)) return;
  const b = await readBody(req);
  const id = String(b.deviceId || '').trim();
  if (!id || !db.devices[id]) return fail(res, 404, '设备未注册');
  const dev = db.devices[id];
  touchDevice(dev, clientIP(req));
  if (Array.isArray(b.apps)) dev.apps = b.apps.slice(0, 64).map(String);
  if (typeof b.appVersion === 'string') dev.appVersion = b.appVersion.slice(0, 32);
  scheduleSave();
  json(res, 200, { ok: true, next: db.config.heartbeatSeconds, serverTime: now() });
});

// 设备列表
route('GET', '/api/devices', (req, res) => {
  if (!requireAdmin(req, res)) return;
  expireCommands();
  const list = Object.values(db.devices)
    .map(deviceView)
    .sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0) || b.lastSeen - a.lastSeen);
  json(res, 200, { ok: true, devices: list });
});

// 设备详情
route('GET', '/api/devices/:id', (req, res, params) => {
  if (!requireAdmin(req, res)) return;
  const dev = db.devices[params.id];
  if (!dev) return fail(res, 404, '设备不存在');
  json(res, 200, { ok: true, device: deviceView(dev), commands: db.commands.filter((c) => c.deviceId === params.id).slice(-50).map(commandView) });
});

// 设备改名/标签
route('PATCH', '/api/devices/:id', async (req, res, params) => {
  if (!requireAdmin(req, res)) return;
  const dev = db.devices[params.id];
  if (!dev) return fail(res, 404, '设备不存在');
  const b = await readBody(req);
  if (typeof b.name === 'string' && b.name.trim()) dev.name = b.name.trim().slice(0, 64);
  if (Array.isArray(b.tags)) dev.tags = b.tags.slice(0, 12).map((t) => String(t).slice(0, 24));
  scheduleSave();
  json(res, 200, { ok: true, device: deviceView(dev) });
});

// 删除设备
route('DELETE', '/api/devices/:id', (req, res, params) => {
  if (!requireAdmin(req, res)) return;
  if (!db.devices[params.id]) return fail(res, 404, '设备不存在');
  delete db.devices[params.id];
  db.commands = db.commands.filter((c) => c.deviceId !== params.id);
  saveNow();
  logEvent('device', '设备已删除', { deviceId: params.id });
  json(res, 200, { ok: true });
});

// 下发指令
route('POST', '/api/devices/:id/command', async (req, res, params) => {
  if (!requireAdmin(req, res)) return;
  const b = await readBody(req);
  try {
    const cmd = queueCommand(params.id, String(b.type || 'OPEN').toUpperCase(), b.payload || {}, 'admin');
    json(res, 200, { ok: true, command: commandView(cmd) });
  } catch (err) {
    fail(res, err.status || 500, err.message);
  }
});

// 广播指令
route('POST', '/api/commands/broadcast', async (req, res) => {
  if (!requireAdmin(req, res)) return;
  const b = await readBody(req);
  const type = String(b.type || 'OPEN').toUpperCase();
  const targets = Object.values(db.devices).filter((d) => {
    const online = d.lastSeen && now() - d.lastSeen <= ONLINE_WINDOW_MS;
    return b.onlineOnly === false ? true : online;
  });
  const out = [];
  for (const d of targets) {
    try { out.push(commandView(queueCommand(d.id, type, b.payload || {}, 'broadcast'))); } catch { /* 跳过 */ }
  }
  logEvent('command', `广播 ${type} 到 ${out.length} 台设备`);
  json(res, 200, { ok: true, count: out.length, commands: out });
});

// 设备拉取待执行指令
route('GET', '/api/devices/:id/poll', (req, res, params) => {
  if (!requireDevice(req, res)) return;
  const dev = db.devices[params.id];
  if (!dev) return fail(res, 404, '设备未注册');
  touchDevice(dev, clientIP(req));
  expireCommands();
  const pending = db.commands.filter((c) => c.deviceId === params.id && c.status === 'pending');
  for (const c of pending) {
    c.status = 'sent';
    c.sentAt = now();
  }
  scheduleSave();
  json(res, 200, {
    ok: true,
    commands: pending.map((c) => ({ id: c.id, type: c.type, payload: c.payload, createdAt: c.createdAt })),
    config: {
      targetPackage: db.config.targetPackage,
      targetActivity: db.config.targetActivity,
      heartbeatSeconds: db.config.heartbeatSeconds,
      allowActivityLaunch: db.config.allowActivityLaunch,
      allowForceStop: db.config.allowForceStop,
    },
  });
});

// 设备回执
route('POST', '/api/commands/:id/ack', async (req, res, params) => {
  if (!requireDevice(req, res)) return;
  const cmd = db.commands.find((c) => c.id === params.id);
  if (!cmd) return fail(res, 404, '指令不存在');
  const b = await readBody(req);
  cmd.status = b.success === false ? 'failed' : 'done';
  cmd.doneAt = now();
  cmd.result = b.result == null ? null : String(b.result).slice(0, 512);
  cmd.message = String(b.message || '').slice(0, 256);
  const dev = db.devices[cmd.deviceId];
  if (dev) {
    dev.lastCommand = { at: cmd.doneAt, type: cmd.type, status: cmd.status, message: cmd.message };
    dev.lastSeen = now();
  }
  scheduleSave();
  json(res, 200, { ok: true });
});

// 指令列表
route('GET', '/api/commands', (req, res) => {
  if (!requireAdmin(req, res)) return;
  expireCommands();
  const url = new URL(req.url, 'http://x');
  const deviceId = url.searchParams.get('deviceId');
  const status = url.searchParams.get('status');
  const limit = Math.min(Number(url.searchParams.get('limit') || 100), 500);
  let list = db.commands.slice();
  if (deviceId) list = list.filter((c) => c.deviceId === deviceId);
  if (status) list = list.filter((c) => c.status === status);
  list = list.slice(-limit).reverse();
  json(res, 200, { ok: true, commands: list.map(commandView), types: COMMAND_TYPES });
});

// 统计
route('GET', '/api/stats', (req, res) => {
  if (!requireAdmin(req, res)) return;
  expireCommands();
  const devices = Object.values(db.devices).map(deviceView);
  const online = devices.filter((d) => d.online).length;
  const dayAgo = now() - 24 * 3600 * 1000;
  const today = db.commands.filter((c) => c.createdAt >= dayAgo);
  const done = today.filter((c) => c.status === 'done').length;
  const failed = today.filter((c) => c.status === 'failed' || c.status === 'timeout').length;
  const avgLatency = (() => {
    const arr = today.filter((c) => c.status === 'done' && c.doneAt);
    if (!arr.length) return null;
    return Math.round(arr.reduce((s, c) => s + (c.doneAt - c.createdAt), 0) / arr.length);
  })();
  json(res, 200, {
    ok: true,
    stats: {
      deviceTotal: devices.length,
      deviceOnline: online,
      commands24h: today.length,
      success24h: done,
      failed24h: failed,
      avgLatency,
      successRate: today.length ? Math.round((done / today.length) * 100) : null,
      uptime: Math.round(process.uptime()),
      serverTime: now(),
    },
  });
});

// 审计事件
route('GET', '/api/events', (req, res) => {
  if (!requireAdmin(req, res)) return;
  const url = new URL(req.url, 'http://x');
  const limit = Math.min(Number(url.searchParams.get('limit') || 80), 500);
  json(res, 200, { ok: true, events: db.events.slice(-limit).reverse() });
});

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------
ensureDB();

const server = http.createServer(async (req, res) => {
  const started = now();
  const url = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'content-type,x-admin-token,x-device-key',
      'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
      'access-control-max-age': '600',
    });
    return res.end();
  }

  if (!url.pathname.startsWith('/api/')) {
    return serveStatic(req, res, url.pathname);
  }

  try {
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = url.pathname.match(r.re);
      if (!m) continue;
      const params = {};
      r.keys.forEach((k, i) => (params[k] = decodeURIComponent(m[i + 1])));
      await r.handler(req, res, params);
      return;
    }
    fail(res, 404, '接口不存在: ' + req.method + ' ' + url.pathname);
  } catch (err) {
    if (err.status) return fail(res, err.status, err.message);
    console.error('[error]', err);
    if (!res.headersSent) fail(res, 500, '服务内部错误: ' + err.message);
  } finally {
    const ms = now() - started;
    if (process.env.ACCESS_LOG) console.log(`${req.method} ${url.pathname} ${ms}ms`);
  }
});

server.listen(PORT, HOST, () => {
  const c = db.config;
  const line = '─'.repeat(58);
  console.log(line);
  console.log('  QQTV Console 已启动');
  console.log(line);
  console.log(`  管理台    http://127.0.0.1:${PORT}/`);
  console.log(`  健康检查  http://127.0.0.1:${PORT}/api/health`);
  console.log(`  管理员令牌 ${c.adminToken}`);
  console.log(`  设备密钥   ${c.deviceKey}`);
  console.log(`  目标应用   ${c.targetPackage}`);
  console.log(`  目标页面   ${c.targetActivity}`);
  console.log(`  数据文件   ${DB_FILE}`);
  console.log(line);
});