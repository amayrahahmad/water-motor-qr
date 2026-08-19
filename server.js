const express = require("express");
const crypto = require("crypto");
const { Pool } = require("pg");

const app = express();
app.use(express.urlencoded({ extended: false }));
app.use(express.json());
app.use(express.static("public"));

const PORT = process.env.PORT || 10000;
const CLIENT_ID = process.env.SMARTTHINGS_CLIENT_ID;
const CLIENT_SECRET = process.env.SMARTTHINGS_CLIENT_SECRET;
const DEVICE_ID = process.env.SMARTTHINGS_DEVICE_ID;
const PUBLIC_TOKEN = process.env.PUBLIC_ACCESS_TOKEN;
const ADMIN_PIN = process.env.ADMIN_PIN;
const DATABASE_URL = process.env.DATABASE_URL;

if (!CLIENT_ID || !CLIENT_SECRET || !PUBLIC_TOKEN || !DATABASE_URL) {
  console.warn("Missing one or more required environment variables.");
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  ssl: DATABASE_URL && !DATABASE_URL.includes("localhost")
    ? { rejectUnauthorized: false }
    : false
});

async function initDb() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS smartthings_tokens (
      id INTEGER PRIMARY KEY,
      access_token TEXT NOT NULL,
      refresh_token TEXT NOT NULL,
      expires_at BIGINT NOT NULL,
      installed_app_id TEXT,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
}

async function getTokens() {
  const r = await pool.query("SELECT * FROM smartthings_tokens WHERE id=1");
  return r.rows[0] || null;
}

async function saveTokens(t) {
  await pool.query(`
    INSERT INTO smartthings_tokens
      (id, access_token, refresh_token, expires_at, installed_app_id, updated_at)
    VALUES (1, $1, $2, $3, $4, NOW())
    ON CONFLICT (id) DO UPDATE SET
      access_token=EXCLUDED.access_token,
      refresh_token=EXCLUDED.refresh_token,
      expires_at=EXCLUDED.expires_at,
      installed_app_id=EXCLUDED.installed_app_id,
      updated_at=NOW()
  `, [t.access_token, t.refresh_token, t.expires_at, t.installed_app_id || null]);
}

function baseUrl(req) {
  return `${req.protocol}://${req.get("host")}`;
}

function redirectUri(req) {
  return `${baseUrl(req)}/oauth/callback`;
}

function smartThingsAuthorizeUrl(req) {
  const params = new URLSearchParams({
    client_id: CLIENT_ID,
    scope: "r:devices:* x:devices:*",
    response_type: "code",
    redirect_uri: redirectUri(req),
    state: crypto.randomBytes(24).toString("hex")
  });
  return `https://api.smartthings.com/v1/oauth/authorize?${params.toString()}`;
}

async function exchangeCode(req, code) {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: CLIENT_ID,
    redirect_uri: redirectUri(req)
  });

  const basic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64");

  const response = await fetch("https://api.smartthings.com/v1/oauth/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Accept": "application/json",
      "Authorization": `Basic ${basic}`
    },
    body
  });

  const data = await response.json();
  if (!response.ok) throw new Error(data.error_description || data.error || JSON.stringify(data));

  await saveTokens({
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: Date.now() + (data.expires_in * 1000),
    installed_app_id: data.installed_app_id
  });
}

let refreshPromise = null;

async function refreshTokens(current) {
  if (refreshPromise) return refreshPromise;

  refreshPromise = (async () => {
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: current.refresh_token,
      client_id: CLIENT_ID
    });
    const basic = Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64");

    const response = await fetch("https://api.smartthings.com/v1/oauth/token", {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Accept": "application/json",
        "Authorization": `Basic ${basic}`
      },
      body
    });

    const data = await response.json();
    if (!response.ok) throw new Error(data.error_description || data.error || JSON.stringify(data));

    const next = {
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: Date.now() + (data.expires_in * 1000),
      installed_app_id: data.installed_app_id || current.installed_app_id
    };

    await saveTokens(next);
    return next;
  })().finally(() => {
    refreshPromise = null;
  });

  return refreshPromise;
}

async function getValidAccessToken() {
  let t = await getTokens();
  if (!t) throw new Error("SmartThings is not connected yet.");

  // Refresh at about 75% of the normal token lifetime, or whenever it is near expiry.
  if (Date.now() > Number(t.expires_at) - 6 * 60 * 60 * 1000) {
    t = await refreshTokens(t);
  }
  return t.access_token;
}

async function smartThings(path, options = {}) {
  let token = await getValidAccessToken();

  let response = await fetch(`https://api.smartthings.com/v1${path}`, {
    ...options,
    headers: {
      "Authorization": `Bearer ${token}`,
      "Accept": "application/json",
      "Content-Type": "application/json;charset=utf-8",
      ...(options.headers || {})
    }
  });

  if (response.status === 401) {
    const current = await getTokens();
    const refreshed = await refreshTokens(current);
    token = refreshed.access_token;

    response = await fetch(`https://api.smartthings.com/v1${path}`, {
      ...options,
      headers: {
        "Authorization": `Bearer ${token}`,
        "Accept": "application/json",
        "Content-Type": "application/json;charset=utf-8",
        ...(options.headers || {})
      }
    });
  }

  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }

  if (!response.ok) {
    const msg = data?.message || data?.error || `SmartThings HTTP ${response.status}`;
    throw new Error(msg);
  }
  return data;
}

function publicAuth(req, res, next) {
  const token = req.params.token || req.query.token || req.get("x-control-token");
  if (!PUBLIC_TOKEN || token !== PUBLIC_TOKEN) {
    return res.status(401).send("Unauthorized");
  }
  next();
}

function adminAuth(req, res, next) {
  if (!ADMIN_PIN) return res.status(500).send("ADMIN_PIN is not configured.");
  if (req.body?.pin === ADMIN_PIN || req.query?.pin === ADMIN_PIN) return next();
  return res.status(401).send("Invalid PIN");
}

app.get("/", async (req, res) => {
  const connected = !!(await getTokens().catch(() => null));
  res.sendFile(__dirname + "/public/home.html");
});

app.get("/health", (req, res) => res.json({ ok: true }));

app.get("/connect", (req, res) => {
  if (!CLIENT_ID || !CLIENT_SECRET) return res.status(500).send("SmartThings credentials are not configured.");
  res.redirect(smartThingsAuthorizeUrl(req));
});

app.get("/oauth/callback", async (req, res) => {
  try {
    if (req.query.error) return res.status(400).send(`SmartThings authorization failed: ${req.query.error}`);
    if (!req.query.code) return res.status(400).send("Missing OAuth code.");
    await exchangeCode(req, req.query.code);
    res.send(`
      <html><body style="font-family:Arial;text-align:center;padding:50px">
      <h2>SmartThings connected successfully.</h2>
      <p>You can close this page and open the control link.</p>
      <p><a href="/">Back</a></p>
      </body></html>
    `);
  } catch (e) {
    console.error(e);
    res.status(500).send(`OAuth error: ${e.message}`);
  }
});

app.get("/admin", adminAuth, async (req, res) => {
  try {
    const devices = await smartThings("/devices");
    res.json(devices);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/admin/set-device", adminAuth, async (req, res) => {
  // This endpoint is intentionally informational: the final device ID should be
  // stored in Render as SMARTTHINGS_DEVICE_ID.
  res.json({
    message: "Set SMARTTHINGS_DEVICE_ID in Render Environment Variables.",
    deviceId: req.body.deviceId || null
  });
});

app.get("/control/:token", publicAuth, async (req, res) => {
  res.sendFile(__dirname + "/public/control.html");
});

app.get("/api/status/:token", publicAuth, async (req, res) => {
  try {
    const deviceId = DEVICE_ID;
    if (!deviceId) return res.status(500).json({ error: "SMARTTHINGS_DEVICE_ID is not configured." });
    const data = await smartThings(`/devices/${encodeURIComponent(deviceId)}/components/main/capabilities/switch/status`);
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/api/switch/:token/:command", publicAuth, async (req, res) => {
  try {
    const deviceId = DEVICE_ID;
    if (!deviceId) return res.status(500).json({ error: "SMARTTHINGS_DEVICE_ID is not configured." });

    const command = req.params.command;
    if (!["on", "off"].includes(command)) return res.status(400).json({ error: "Command must be on or off." });

    const body = {
      commands: [{
        component: "main",
        capability: "switch",
        command,
        arguments: []
      }]
    };

    const data = await smartThings(`/devices/${encodeURIComponent(deviceId)}/commands`, {
      method: "POST",
      body: JSON.stringify(body)
    });

    res.json({ ok: true, command, data });
  } catch (e) {
    console.error(e);
    res.status(500).json({ error: e.message });
  }
});

initDb()
  .then(() => {
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Water Motor QR listening on port ${PORT}`);
    });
  })
  .catch(err => {
    console.error("Database initialization failed:", err);
    process.exit(1);
  });
