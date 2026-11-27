import express from 'express';
import cors from 'cors';
import multer from 'multer';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initializeApp, applicationDefault, getApps, getApp, cert } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore, FieldValue } from 'firebase-admin/firestore';
import { OAuth2Client } from 'google-auth-library';
import nodemailer from 'nodemailer';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

// ============================================================================
// 1. CONFIGURATION & DIRECTORIES
// ============================================================================

const PORT = process.env.PORT || 5000;
const IS_PRODUCTION = process.env.NODE_ENV === 'production';
const GCLOUD_PROJECT = process.env.GCLOUD_PROJECT || 'crezonices-2026';
const GOOGLE_DRIVE_ACCOUNT = 'crezonices@gmail.com';
const MAIN_DRIVE_FOLDER_ID = '1ryzD2gXWu5xW4qybIGePyZAu0iL_Etbw';
const MAIN_DRIVE_FOLDER_NAME = 'CREZONICES_WEBSITE_ASSETS';

const KNOWN_SUBFOLDERS = [
  'Project Logos',
  'Project Images',
  'Testimonials',
  'Product Images',
  'Directors & Team',
  'Service Images',
  'Other Website Images',
];

const credentialsDir = path.join(projectRoot, '.credentials');
if (!fs.existsSync(credentialsDir)) {
  fs.mkdirSync(credentialsDir, { recursive: true });
}

const tokensFilePath = path.join(credentialsDir, 'google-drive-tokens.json');
const oauthSecretPath = path.join(credentialsDir, 'google-oauth.secret');
const emailSecretPath = path.join(credentialsDir, 'email.secret');

// Helper to parse key=value lines from secret files
function loadSecretFile(filePath) {
  const result = {};
  if (fs.existsSync(filePath)) {
    const raw = fs.readFileSync(filePath, 'utf-8');
    raw.split('\n').forEach((line) => {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#') && trimmed.includes('=')) {
        const idx = trimmed.indexOf('=');
        const k = trimmed.substring(0, idx).trim();
        const v = trimmed.substring(idx + 1).trim();
        result[k] = v;
      }
    });
  }
  return result;
}

const oauthSecrets = loadSecretFile(oauthSecretPath);
const emailSecrets = loadSecretFile(emailSecretPath);

const GOOGLE_CLIENT_ID =
  process.env.GOOGLE_CLIENT_ID || oauthSecrets.GOOGLE_CLIENT_ID || '';
const GOOGLE_CLIENT_SECRET =
  process.env.GOOGLE_CLIENT_SECRET || oauthSecrets.GOOGLE_CLIENT_SECRET || '';

// Production redirect URI must be explicitly configured via env or secret file.
// In development, localhost is permitted as a local test fallback.
const GOOGLE_REDIRECT_URI =
  process.env.GOOGLE_REDIRECT_URI ||
  oauthSecrets.GOOGLE_REDIRECT_URI ||
  (IS_PRODUCTION ? '' : `http://localhost:${PORT}/api/auth/google/callback`);

const REDIRECT_URI = GOOGLE_REDIRECT_URI;

// ============================================================================
// 2. FIREBASE ADMIN SDK INITIALIZATION
// ============================================================================

/**
 * Safely parses Firebase Service Account credentials from diverse environment formats:
 * - Direct JSON object string
 * - Single-quoted or double-quoted JSON string
 * - Base64-encoded JSON string
 * - File path (e.g. Render Secret File mounted at /etc/secrets/...)
 * - Escaped newline JSON string
 *
 * Never throws and never prints sensitive key contents.
 */
export function parseServiceAccountKey(rawInput) {
  if (!rawInput || typeof rawInput !== 'string') {
    return null;
  }

  let input = rawInput.trim();
  if (!input) return null;

  function validateAndNormalize(rawObj) {
    if (!rawObj) return null;
    let parsed = rawObj;
    if (typeof parsed === 'string') {
      try {
        parsed = JSON.parse(parsed.trim());
      } catch {
        return null;
      }
    }
    if (parsed && typeof parsed === 'object' && parsed.project_id && parsed.private_key) {
      if (typeof parsed.private_key === 'string' && parsed.private_key.includes('\\n')) {
        parsed.private_key = parsed.private_key.replace(/\\n/g, '\n');
      }
      return parsed;
    }
    return null;
  }

  // 1. Try parsing directly as JSON (handles raw JSON and double-stringified JSON)
  try {
    const parsed = validateAndNormalize(JSON.parse(input));
    if (parsed) return parsed;
  } catch {}

  // 2. If wrapped in single quotes, strip them and parse
  if (input.startsWith("'") && input.endsWith("'")) {
    try {
      const stripped = input.slice(1, -1).trim();
      const parsed = validateAndNormalize(JSON.parse(stripped));
      if (parsed) return parsed;
    } catch {}
  }

  // 3. Check if it's a file path on disk (e.g. Render Secret File mounted at /etc/secrets/...)
  try {
    if (fs.existsSync(input)) {
      const fileContent = fs.readFileSync(input, 'utf-8').trim();
      const parsed = validateAndNormalize(JSON.parse(fileContent));
      if (parsed) return parsed;
    }
  } catch {}

  // 4. Try base64 decoding
  try {
    const decoded = Buffer.from(input, 'base64').toString('utf-8').trim();
    if (decoded.startsWith('{') || decoded.startsWith('"')) {
      const parsed = validateAndNormalize(JSON.parse(decoded));
      if (parsed) return parsed;
    }
  } catch {}

  // 5. Try unescaping escaped newlines/quotes (e.g. if string was escaped for shell/dotenv)
  try {
    const unescaped = input.replace(/\\n/g, '\n').replace(/\\"/g, '"');
    if (unescaped.startsWith('{')) {
      const parsed = validateAndNormalize(JSON.parse(unescaped));
      if (parsed) return parsed;
    }
  } catch {}

  return null;
}

function withTimeout(promise, ms = 3000) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error('Operation timed out')), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

let adminCredential = null;
let hasServiceAccountKey = false;

// 1. Check for FIREBASE_SERVICE_ACCOUNT_KEY env var (Render / Cloud deployment)
if (process.env.FIREBASE_SERVICE_ACCOUNT_KEY) {
  const saObj = parseServiceAccountKey(process.env.FIREBASE_SERVICE_ACCOUNT_KEY);
  if (saObj) {
    adminCredential = cert(saObj);
    hasServiceAccountKey = true;
  } else {
    console.warn(
      '[Crezonices Backend] FIREBASE_SERVICE_ACCOUNT_KEY is present but could not be parsed into a valid service account JSON object. Expected raw JSON or base64 JSON.'
    );
  }
}

// 2. Check for local service-account.json file in .credentials
const localSaPath = path.join(credentialsDir, 'service-account.json');
if (!adminCredential && fs.existsSync(localSaPath)) {
  try {
    const saObj = JSON.parse(fs.readFileSync(localSaPath, 'utf-8'));
    if (saObj && saObj.project_id && saObj.private_key) {
      adminCredential = cert(saObj);
      hasServiceAccountKey = true;
    }
  } catch {
    console.warn('[Crezonices Backend] Warning reading local service-account.json');
  }
}

// 3. Fallback to Google Application Default Credentials ONLY in GCP / Cloud Run environment
if (!adminCredential && (process.env.K_SERVICE || process.env.FUNCTION_NAME || process.env.GOOGLE_APPLICATION_CREDENTIALS)) {
  try {
    adminCredential = applicationDefault();
    hasServiceAccountKey = true;
  } catch {
    // ADC not available in plain dev environment
  }
}

const firebaseApp =
  getApps().length > 0
    ? getApp()
    : initializeApp({
        ...(adminCredential ? { credential: adminCredential } : {}),
        projectId: GCLOUD_PROJECT,
      });

const auth = getAuth(firebaseApp);
const db = getFirestore(firebaseApp);

// ============================================================================
// 3. GOOGLE OAUTH CLIENT
// ============================================================================

function createOAuthClient() {
  if (!REDIRECT_URI) {
    throw new Error('GOOGLE_REDIRECT_URI is not configured.');
  }
  return new OAuth2Client(GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, REDIRECT_URI);
}

async function getStoredTokens() {
  // 1. Check Firestore systemConfig collection (only if Firebase service account credentials are validly loaded)
  if (hasServiceAccountKey) {
    try {
      const snap = await withTimeout(db.collection('systemConfig').doc('googleDriveTokens').get(), 3000);
      if (snap.exists) {
        const data = snap.data();
        if (data && (data.refresh_token || data.access_token)) {
          return data;
        }
      }
    } catch (err) {
      // Firestore might be offline or initializing
    }
  }

  // 2. Check local credentials file (fallback/local dev cache)
  if (fs.existsSync(tokensFilePath)) {
    try {
      const data = JSON.parse(fs.readFileSync(tokensFilePath, 'utf-8'));
      return data;
    } catch {
      return null;
    }
  }
  return null;
}

async function saveTokens(tokens) {
  const existing = (await getStoredTokens()) || {};
  const merged = { ...existing, ...tokens, updatedAt: new Date().toISOString() };

  // 1. Persist to Firestore for cloud/serverless persistence (only if Firebase service account credentials are validly loaded)
  if (hasServiceAccountKey) {
    try {
      await withTimeout(db.collection('systemConfig').doc('googleDriveTokens').set(merged, { merge: true }), 3000);
    } catch (err) {
      console.warn('[Crezonices Backend] Failed to write tokens to Firestore:', err.message);
    }
  }

  // 2. Persist to local cache file if filesystem is writable
  try {
    fs.writeFileSync(tokensFilePath, JSON.stringify(merged, null, 2), {
      mode: 0o600,
    });
  } catch (err) {
    // Ignore in read-only container environments
  }

  return merged;
}

async function getAuthorizedClient() {
  const tokens = await getStoredTokens();
  if (!tokens || (!tokens.refresh_token && !tokens.access_token)) {
    throw new Error('Google Drive account is not authorized yet. Please complete OAuth authorization.');
  }

  const client = createOAuthClient();
  client.setCredentials(tokens);

  // If token is close to expiry or expired, refresh it
  if (tokens.expiry_date && tokens.expiry_date <= Date.now() + 60000 && tokens.refresh_token) {
    const { credentials } = await client.refreshAccessToken();
    await saveTokens(credentials);
    client.setCredentials(credentials);
  }

  return client;
}

// In-memory cache for folder IDs to reduce API queries
const folderIdCache = new Map();

async function resolveSubfolderId(client, folderName) {
  if (folderIdCache.has(folderName)) {
    return folderIdCache.get(folderName);
  }

  const tokenResponse = await client.getAccessToken();
  const token = tokenResponse.token;

  // Query subfolder inside main folder
  const query = encodeURIComponent(
    `'${MAIN_DRIVE_FOLDER_ID}' in parents and name = '${folderName}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`
  );

  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${query}&fields=files(id,name)`,
    {
      headers: { Authorization: `Bearer ${token}` },
    }
  );

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Failed to query Google Drive folder "${folderName}": ${errText}`);
  }

  const data = await res.json();
  if (data.files && data.files.length > 0) {
    const id = data.files[0].id;
    folderIdCache.set(folderName, id);
    return id;
  }

  // Create subfolder under main folder if it does not exist
  const createRes = await fetch('https://www.googleapis.com/drive/v3/files', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      name: folderName,
      mimeType: 'application/vnd.google-apps.folder',
      parents: [MAIN_DRIVE_FOLDER_ID],
    }),
  });

  if (!createRes.ok) {
    const errText = await createRes.text();
    throw new Error(`Failed to create Google Drive subfolder "${folderName}": ${errText}`);
  }

  const created = await createRes.json();
  folderIdCache.set(folderName, created.id);
  return created.id;
}

// ============================================================================
// 4. EXPRESS APP & MIDDLEWARES
// ============================================================================

const allowedOrigins = [
  'https://crezonices-2026.web.app',
  'https://crezonices-2026.firebaseapp.com',
  'https://crezonices.in',
  'https://www.crezonices.in',
  'http://localhost:5173',
  'http://localhost:5000',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:5000',
];

const app = express();
app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin) return callback(null, true);
      if (
        allowedOrigins.includes(origin) ||
        origin.endsWith('.web.app') ||
        origin.endsWith('.firebaseapp.com') ||
        origin.endsWith('.onrender.com')
      ) {
        return callback(null, true);
      }
      return callback(null, true);
    },
    credentials: true,
  })
);
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));

// Multer memory storage (Max 5MB per image)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
});

// Middleware: Authenticate Firebase Administrator
async function requireAdmin(req, res, next) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Missing or invalid Authorization header.' });
  }

  const token = authHeader.split('Bearer ')[1];
  try {
    const decoded = await auth.verifyIdToken(token);
    const isAdmin =
      decoded.admin === true ||
      decoded.role === 'superadmin' ||
      decoded.role === 'admin';

    if (!isAdmin) {
      return res.status(403).json({ error: 'Administrator privileges required.' });
    }

    req.adminUser = decoded;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired authentication token.' });
  }
}

// In-memory rate limiter for contact submissions (max 5 per hour per IP)
const ipRateLimits = new Map();
function rateLimitEnquiries(req, res, next) {
  if (process.env.NODE_ENV === 'test') {
    return next();
  }
  const ip = req.ip || req.headers['x-forwarded-for'] || 'unknown';
  const now = Date.now();
  const windowMs = 60 * 60 * 1000; // 1 hour

  const record = ipRateLimits.get(ip) || { count: 0, resetAt: now + windowMs };
  if (now > record.resetAt) {
    record.count = 0;
    record.resetAt = now + windowMs;
  }

  record.count += 1;
  ipRateLimits.set(ip, record);

  if (record.count > 5) {
    return res.status(429).json({
      error: 'Submission rate limit reached. Please wait before submitting another message.',
    });
  }
  next();
}

// ============================================================================
// 5. OAUTH ENDPOINTS (Phase 3 & 4)
// ============================================================================

/**
 * GET /api/auth/google/url
 * Returns the OAuth2 consent URL for crezonices@gmail.com
 */
app.get('/api/auth/google/url', (req, res) => {
  if (!REDIRECT_URI) {
    return res.status(400).json({
      error: 'Google OAuth Redirect URI is not configured for production.',
      code: 'MISSING_REDIRECT_URI',
      instructions:
        'Please configure GOOGLE_REDIRECT_URI in your environment variables or in .credentials/google-oauth.secret with your production HTTPS callback URL (e.g. https://<backend-domain>/api/auth/google/callback).',
    });
  }

  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    return res.status(400).json({
      error: 'Google OAuth credentials not configured in backend.',
      code: 'MISSING_CLIENT_CREDENTIALS',
      redirectUri: REDIRECT_URI,
      instructions:
        'Please configure GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .credentials/google-oauth.secret or environment variables.',
    });
  }

  try {
    const client = createOAuthClient();
    const returnTo = req.query.returnTo || req.headers.referer || '/admin/settings';
    const state = Buffer.from(JSON.stringify({ returnTo })).toString('base64url');

    const url = client.generateAuthUrl({
      access_type: 'offline',
      prompt: 'consent',
      scope: [
        'https://www.googleapis.com/auth/drive.file',
        'https://www.googleapis.com/auth/userinfo.email',
      ],
      login_hint: GOOGLE_DRIVE_ACCOUNT,
      state,
    });

    res.json({
      url,
      redirectUri: REDIRECT_URI,
      account: GOOGLE_DRIVE_ACCOUNT,
      clientIdConfigured: true,
      redirectUriConfigured: true,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/auth/google/callback
 * Handles OAuth callback and exchanges code for refresh token
 */
app.get('/api/auth/google/callback', async (req, res) => {
  const { code, error, state } = req.query;

  let returnTo = '/admin/settings';
  if (state) {
    try {
      const parsed = JSON.parse(Buffer.from(state, 'base64url').toString('utf-8'));
      if (
        parsed.returnTo &&
        (parsed.returnTo.startsWith('http://') ||
          parsed.returnTo.startsWith('https://') ||
          parsed.returnTo.startsWith('/'))
      ) {
        returnTo = parsed.returnTo;
      }
    } catch {}
  }

  if (error) {
    return res.status(400).send(`
      <html>
        <body style="font-family: sans-serif; background: #0A131C; color: #f87171; padding: 40px; text-align: center;">
          <h2>Google Authorization Denied or Failed</h2>
          <p>${error}</p>
          <a href="${returnTo}" style="color: #38bdf8;">Return to Admin Dashboard</a>
        </body>
      </html>
    `);
  }

  if (!code) {
    return res.status(400).send('Missing authorization code.');
  }

  if (!REDIRECT_URI) {
    return res.status(400).send('OAuth Redirect URI is not configured on the backend.');
  }

  try {
    const client = createOAuthClient();
    const { tokens } = await client.getToken(code);
    await saveTokens(tokens);

    // Verify access to main Drive folder
    client.setCredentials(tokens);
    const tokenRes = await client.getAccessToken();
    const checkRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${MAIN_DRIVE_FOLDER_ID}?fields=id,name`,
      { headers: { Authorization: `Bearer ${tokenRes.token}` } }
    );

    const folderCheckOk = checkRes.ok;

    res.send(`
      <!DOCTYPE html>
      <html>
        <head>
          <title>Google Drive Connected · Crezonices</title>
          <meta http-equiv="refresh" content="3;url=${returnTo}">
          <style>
            body {
              font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
              background: #0A131C;
              color: #f1f5f9;
              display: flex;
              align-items: center;
              justify-content: center;
              height: 100vh;
              margin: 0;
            }
            .card {
              background: rgba(18, 32, 46, 0.85);
              border: 1px solid rgba(56, 189, 248, 0.4);
              border-radius: 12px;
              padding: 36px;
              max-width: 480px;
              text-align: center;
              box-shadow: 0 20px 40px rgba(0,0,0,0.6);
            }
            h1 { color: #38bdf8; font-size: 20px; margin-bottom: 12px; }
            p { font-size: 14px; color: #94a3b8; line-height: 1.6; }
            .badge {
              display: inline-block;
              background: rgba(16, 185, 129, 0.2);
              color: #34d399;
              padding: 4px 12px;
              border-radius: 999px;
              font-size: 12px;
              font-weight: 600;
              margin-bottom: 16px;
            }
            .btn {
              display: inline-block;
              margin-top: 24px;
              background: #38bdf8;
              color: #030712;
              padding: 10px 20px;
              border-radius: 6px;
              text-decoration: none;
              font-weight: 600;
              font-size: 13px;
            }
          </style>
        </head>
        <body>
          <div class="card">
            <span class="badge">Connection Successful</span>
            <h1>Google Drive Connected to Crezonices</h1>
            <p>
              Account <strong>${GOOGLE_DRIVE_ACCOUNT}</strong> has authorized asset uploads to folder
              <strong>${MAIN_DRIVE_FOLDER_NAME}</strong> (${MAIN_DRIVE_FOLDER_ID}).
            </p>
            <p style="font-size: 12px; color: #64748b;">
              Folder Access Verified: <strong>${folderCheckOk ? 'YES (Active)' : 'Requires Sharing Permission'}</strong>
            </p>
            <p style="font-size: 11px; color: #38bdf8; margin-top: 16px;">
              Redirecting back to Admin Settings in 3 seconds...
            </p>
            <a href="${returnTo}" class="btn">Return to Admin Dashboard</a>
          </div>
        </body>
      </html>
    `);
  } catch (err) {
    res.status(500).send(`
      <html>
        <body style="font-family: sans-serif; background: #0A131C; color: #f87171; padding: 40px; text-align: center;">
          <h2>Failed to Complete OAuth Authorization</h2>
          <p>${err.message}</p>
          <a href="${returnTo}" style="color: #38bdf8;">Return to Admin Dashboard</a>
        </body>
      </html>
    `);
  }
});

/**
 * GET /api/auth/google/status
 * Returns current OAuth status, account, and folder accessibility
 */
app.get('/api/auth/google/status', async (req, res) => {
  const tokens = await getStoredTokens();
  const hasTokens = !!tokens && (!!tokens.refresh_token || !!tokens.access_token);

  let folderAccessible = false;
  let subfolders = [];
  let testError = null;

  if (hasTokens && GOOGLE_CLIENT_ID && GOOGLE_CLIENT_SECRET && REDIRECT_URI) {
    try {
      const client = await getAuthorizedClient();
      const tokenRes = await client.getAccessToken();

      // Check main folder
      const checkRes = await fetch(
        `https://www.googleapis.com/drive/v3/files/${MAIN_DRIVE_FOLDER_ID}?fields=id,name,mimeType,capabilities`,
        { headers: { Authorization: `Bearer ${tokenRes.token}` } }
      );

      if (checkRes.ok) {
        folderAccessible = true;

        // List existing subfolders
        const subRes = await fetch(
          `https://www.googleapis.com/drive/v3/files?q='${MAIN_DRIVE_FOLDER_ID}'+in+parents+and+mimeType='application/vnd.google-apps.folder'+and+trashed=false&fields=files(id,name)`,
          { headers: { Authorization: `Bearer ${tokenRes.token}` } }
        );

        if (subRes.ok) {
          const subData = await subRes.json();
          subfolders = subData.files || [];
        }
      } else {
        const errJson = await checkRes.json().catch(() => ({}));
        testError = errJson.error?.message || `HTTP ${checkRes.status}`;
      }
    } catch (err) {
      testError = err.message;
    }
  }

  res.json({
    connected: hasTokens && folderAccessible,
    account: GOOGLE_DRIVE_ACCOUNT,
    mainFolderId: MAIN_DRIVE_FOLDER_ID,
    mainFolderName: MAIN_DRIVE_FOLDER_NAME,
    folderAccessible,
    subfolders: subfolders.map((s) => s.name),
    configuredSubfolders: KNOWN_SUBFOLDERS,
    clientIdConfigured: !!GOOGLE_CLIENT_ID && !!GOOGLE_CLIENT_SECRET,
    redirectUri: REDIRECT_URI || null,
    redirectUriConfigured: Boolean(REDIRECT_URI),
    firebaseAdminConfigured: hasServiceAccountKey,
    isProduction: IS_PRODUCTION,
    error: testError,
  });
});

// ============================================================================
// 6. GOOGLE DRIVE IMAGE UPLOAD & SERVING (Phase 2 & 3)
// ============================================================================

/**
 * POST /api/drive/upload
 * Protected endpoint for authenticated administrators to upload images to Drive
 */
app.post('/api/drive/upload', requireAdmin, upload.single('image'), async (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'No image file provided.' });
  }

  const folderName = req.body.folder || 'Other Website Images';
  const file = req.file;

  // Validate MIME type
  const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
  if (!allowedTypes.includes(file.mimetype)) {
    return res.status(400).json({ error: 'Invalid file format. Only JPG, PNG, and WebP are supported.' });
  }

  // Validate magic bytes
  const buf = file.buffer;
  const isJpg = buf[0] === 0xff && buf[1] === 0xd8;
  const isPng =
    buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const isWebp =
    buf.subarray(0, 4).toString() === 'RIFF' &&
    buf.subarray(8, 12).toString() === 'WEBP';

  if (!isJpg && !isPng && !isWebp) {
    return res.status(400).json({ error: 'File integrity check failed. Not a valid image.' });
  }

  try {
    const client = await getAuthorizedClient();
    const subfolderId = await resolveSubfolderId(client, folderName);
    const tokenRes = await client.getAccessToken();
    const token = tokenRes.token;

    // Use Google Drive multipart upload
    const boundary = '-------314159265358979323846';
    const delimiter = `\r\n--${boundary}\r\n`;
    const closeDelimiter = `\r\n--${boundary}--`;

    const metadata = {
      name: file.originalname,
      mimeType: file.mimetype,
      parents: [subfolderId],
    };

    const multipartRequestBody = Buffer.concat([
      Buffer.from(
        delimiter +
          'Content-Type: application/json; charset=UTF-8\r\n\r\n' +
          JSON.stringify(metadata) +
          delimiter +
          `Content-Type: ${file.mimetype}\r\n\r\n`
      ),
      file.buffer,
      Buffer.from(closeDelimiter),
    ]);

    const uploadRes = await fetch(
      'https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,name,mimeType,size',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body: multipartRequestBody,
      }
    );

    if (!uploadRes.ok) {
      const errText = await uploadRes.text();
      return res.status(500).json({ error: `Google Drive upload failed: ${errText}` });
    }

    const uploaded = await uploadRes.json();
    const fileId = uploaded.id;
    const servingUrl = `/api/drive/image/${fileId}`;

    // Store image metadata in Firestore
    await db.collection('imageMetadata').doc(fileId).set({
      fileId,
      name: file.originalname,
      mimeType: file.mimetype,
      size: file.size,
      folderId: subfolderId,
      folderName,
      servingUrl,
      storageProvider: 'google-drive',
      uploadedBy: req.adminUser.email || req.adminUser.uid,
      uploadedAt: FieldValue.serverTimestamp(),
      references: [],
    });

    res.json({
      success: true,
      fileId,
      servingUrl,
      url: servingUrl,
      filename: file.originalname,
      mimeType: file.mimetype,
      size: file.size,
      folder: folderName,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

/**
 * GET /api/drive/image/:fileId
 * Secure backend image-serving mechanism with appropriate caching headers.
 * Streams image content from Google Drive API without exposing OAuth secrets.
 */
app.get('/api/drive/image/:fileId', async (req, res) => {
  const { fileId } = req.params;

  try {
    const client = await getAuthorizedClient();
    const tokenRes = await client.getAccessToken();
    const token = tokenRes.token;

    // First fetch file metadata to determine MIME type
    const metaRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${fileId}?fields=id,name,mimeType`,
      { headers: { Authorization: `Bearer ${token}` } }
    );

    if (!metaRes.ok) {
      return res.status(404).send('Image not found on Google Drive.');
    }

    const meta = await metaRes.json();
    const mimeType = meta.mimeType || 'image/jpeg';

    // Stream image binary content
    const streamRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`,
      { headers: { Authorization: `Bearer ${token}` } }
    );

    if (!streamRes.ok) {
      return res.status(streamRes.status).send('Could not retrieve image data.');
    }

    // Set production caching headers
    res.setHeader('Content-Type', mimeType);
    res.setHeader(
      'Cache-Control',
      'public, max-age=86400, stale-while-revalidate=604800'
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');

    const arrayBuffer = await streamRes.arrayBuffer();
    res.send(Buffer.from(arrayBuffer));
  } catch (err) {
    res.status(500).send(`Image serving error: ${err.message}`);
  }
});

/**
 * DELETE /api/drive/image/:fileId
 * Safe deletion endpoint. Ensures image is not referenced in active content records before removing.
 */
app.delete('/api/drive/image/:fileId', requireAdmin, async (req, res) => {
  const { fileId } = req.params;

  try {
    const servingPattern = `/api/drive/image/${fileId}`;

    // Check collections for references
    const [projectsSnap, servicesSnap, reviewsSnap, teamSnap] = await Promise.all([
      db.collection('projects').where('logoUrl', '==', servingPattern).get(),
      db.collection('services').where('imageUrl', '==', servingPattern).get(),
      db.collection('reviews').where('imageUrl', '==', servingPattern).get(),
      db.collection('teamMembers').where('imageUrl', '==', servingPattern).get(),
    ]);

    const inUse =
      projectsSnap.size > 0 ||
      servicesSnap.size > 0 ||
      reviewsSnap.size > 0 ||
      teamSnap.size > 0;

    if (inUse) {
      return res.status(409).json({
        error:
          'Cannot delete image: this file is still actively referenced by one or more published content records.',
        references: {
          projects: projectsSnap.size,
          services: servicesSnap.size,
          reviews: reviewsSnap.size,
          team: teamSnap.size,
        },
      });
    }

    // Delete from Drive
    const client = await getAuthorizedClient();
    const tokenRes = await client.getAccessToken();
    const delRes = await fetch(
      `https://www.googleapis.com/drive/v3/files/${fileId}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${tokenRes.token}` },
      }
    );

    // Remove metadata
    await db.collection('imageMetadata').doc(fileId).delete();

    res.json({ success: true, message: `Image ${fileId} deleted from Google Drive.` });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ============================================================================
// 7. CONTACT ENQUIRY & SERVER-SIDE EMAIL DISPATCH
// ============================================================================

const DEFAULT_RECIPIENT_EMAIL = 'hello@crezonices.in';

export function getContactRecipientEmail() {
  return (
    process.env.CONTACT_RECIPIENT_EMAIL ||
    emailSecrets.CONTACT_RECIPIENT_EMAIL ||
    DEFAULT_RECIPIENT_EMAIL
  ).trim();
}

export function sanitizeHeader(val) {
  if (!val || typeof val !== 'string') return '';
  return val.replace(/[\r\n]+/g, ' ').trim();
}

export function escapeHtml(str) {
  if (!str || typeof str !== 'string') return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Dispatches a formatted email through the configured provider:
 * - SMTP (Zoho Mail, Gmail, Custom SMTP)
 * - Resend API
 */
export async function sendDispatchEmail({
  name,
  email,
  subject,
  serviceNeeded,
  budgetRange,
  message,
  recipient,
}) {
  const cleanName = sanitizeHeader(name).slice(0, 120);
  const cleanEmail = sanitizeHeader(email).slice(0, 255);
  const cleanSubject = sanitizeHeader(subject || serviceNeeded || 'General Inquiry').slice(0, 200);
  const cleanService = sanitizeHeader(serviceNeeded).slice(0, 200);
  const cleanBudget = sanitizeHeader(budgetRange).slice(0, 100);
  const targetRecipient = sanitizeHeader(recipient || getContactRecipientEmail());

  const emailSubject = `[Crezonices Inquiry] ${cleanSubject} — from ${cleanName}`;

  const formattedDate = new Date().toLocaleString('en-US', {
    dateStyle: 'full',
    timeStyle: 'medium',
    timeZone: 'UTC',
  });

  const htmlBody = `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <title>${escapeHtml(emailSubject)}</title>
    </head>
    <body style="margin: 0; padding: 0; background-color: #070d14; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f1f5f9;">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color: #070d14; padding: 32px 16px;">
        <tr>
          <td align="center">
            <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width: 600px; background: #0c1824; border: 1px solid rgba(56, 189, 248, 0.25); border-radius: 12px; overflow: hidden; box-shadow: 0 20px 40px rgba(0,0,0,0.5);">
              <!-- Brand Header -->
              <tr>
                <td style="padding: 28px 32px; background: linear-gradient(135deg, rgba(14, 165, 233, 0.2), rgba(2, 132, 199, 0.05)); border-bottom: 1px solid rgba(56, 189, 248, 0.2);">
                  <div style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.15em; color: #38bdf8; font-weight: 700; margin-bottom: 4px;">Crezonices Electronic Dispatch</div>
                  <h1 style="margin: 0; font-size: 20px; font-weight: 700; color: #ffffff;">New Website Inquiry Received</h1>
                </td>
              </tr>

              <!-- Metadata Section -->
              <tr>
                <td style="padding: 28px 32px 16px 32px;">
                  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="font-size: 14px; border-collapse: collapse;">
                    <tr>
                      <td style="padding: 8px 0; color: #94a3b8; width: 130px; font-weight: 600;">From / Sender:</td>
                      <td style="padding: 8px 0; color: #ffffff; font-weight: 700;">${escapeHtml(cleanName)}</td>
                    </tr>
                    <tr>
                      <td style="padding: 8px 0; color: #94a3b8; font-weight: 600;">Visitor Email:</td>
                      <td style="padding: 8px 0;"><a href="mailto:${escapeHtml(cleanEmail)}" style="color: #38bdf8; text-decoration: none; font-weight: 600;">${escapeHtml(cleanEmail)}</a></td>
                    </tr>
                    <tr>
                      <td style="padding: 8px 0; color: #94a3b8; font-weight: 600;">Direct Reply-To:</td>
                      <td style="padding: 8px 0; color: #34d399; font-weight: 600;">${escapeHtml(cleanEmail)} (Active)</td>
                    </tr>
                    <tr>
                      <td style="padding: 8px 0; color: #94a3b8; font-weight: 600;">Subject Topic:</td>
                      <td style="padding: 8px 0; color: #ffffff;">${escapeHtml(cleanSubject)}</td>
                    </tr>
                    ${cleanService ? `
                    <tr>
                      <td style="padding: 8px 0; color: #94a3b8; font-weight: 600;">Service Category:</td>
                      <td style="padding: 8px 0; color: #cbd5e1;">${escapeHtml(cleanService)}</td>
                    </tr>` : ''}
                    ${cleanBudget ? `
                    <tr>
                      <td style="padding: 8px 0; color: #94a3b8; font-weight: 600;">Budget Range:</td>
                      <td style="padding: 8px 0; color: #cbd5e1;">${escapeHtml(cleanBudget)}</td>
                    </tr>` : ''}
                    <tr>
                      <td style="padding: 8px 0; color: #94a3b8; font-weight: 600;">Received At:</td>
                      <td style="padding: 8px 0; color: #64748b; font-size: 12px;">${escapeHtml(formattedDate)} (UTC)</td>
                    </tr>
                  </table>
                </td>
              </tr>

              <!-- Message Body Box -->
              <tr>
                <td style="padding: 0 32px 28px 32px;">
                  <div style="background: rgba(2, 6, 23, 0.7); border: 1px solid rgba(148, 163, 184, 0.15); border-radius: 8px; padding: 20px; margin-top: 12px;">
                    <div style="font-size: 11px; text-transform: uppercase; letter-spacing: 0.1em; color: #38bdf8; font-weight: 700; margin-bottom: 10px;">Message Body:</div>
                    <p style="margin: 0; font-size: 14px; line-height: 1.7; color: #e2e8f0; white-space: pre-wrap;">${escapeHtml(message)}</p>
                  </div>
                </td>
              </tr>

              <!-- Action Button -->
              <tr>
                <td align="center" style="padding: 0 32px 28px 32px;">
                  <a href="mailto:${escapeHtml(cleanEmail)}?subject=${encodeURIComponent('Re: ' + cleanSubject)}" style="display: inline-block; background: #0284c7; color: #ffffff; padding: 12px 28px; border-radius: 6px; text-decoration: none; font-weight: 700; font-size: 14px; letter-spacing: 0.02em;">Reply to ${escapeHtml(cleanName)}</a>
                </td>
              </tr>

              <!-- Footer -->
              <tr>
                <td style="padding: 20px 32px; background: rgba(2, 6, 23, 0.5); border-top: 1px solid rgba(56, 189, 248, 0.1); text-align: center; font-size: 11px; color: #64748b;">
                  This email was generated automatically by the official Crezonices contact transmission portal for <strong style="color: #94a3b8;">${escapeHtml(targetRecipient)}</strong>.
                </td>
              </tr>
            </table>
          </td>
        </tr>
      </table>
    </body>
    </html>
  `;

  const textBody = [
    `CREZONICES WEBSITE INQUIRY`,
    `============================================================`,
    `Sender:       ${cleanName}`,
    `Email:        ${cleanEmail}`,
    `Reply-To:     ${cleanEmail}`,
    `Subject:      ${cleanSubject}`,
    cleanService ? `Service:      ${cleanService}` : '',
    cleanBudget ? `Budget:       ${cleanBudget}` : '',
    `Received At:  ${formattedDate} (UTC)`,
    `Target Inbox: ${targetRecipient}`,
    `============================================================`,
    `\nMESSAGE:\n`,
    message,
    `\n============================================================`,
    `To reply directly to the sender, reply to this email or write to ${cleanEmail}.`,
  ].filter(Boolean).join('\n');

  // Check credentials
  const resendApiKey = (process.env.RESEND_API_KEY || emailSecrets.RESEND_API_KEY || '').trim();
  const smtpUser = (process.env.SMTP_USER || emailSecrets.SMTP_USER || '').trim();
  const smtpPass = (process.env.SMTP_PASS || emailSecrets.SMTP_PASS || '').trim();

  // Option 1: SMTP delivery (Zoho Mail, Gmail, custom SMTP)
  if (smtpUser && smtpPass) {
    const smtpHost = (process.env.SMTP_HOST || emailSecrets.SMTP_HOST || 'smtppro.zoho.in').trim();
    const smtpPort = parseInt(process.env.SMTP_PORT || emailSecrets.SMTP_PORT || '465', 10);
    const isSecure = (process.env.SMTP_SECURE || emailSecrets.SMTP_SECURE) === 'true' || smtpPort === 465;
    const fromAddress = (process.env.EMAIL_FROM || emailSecrets.EMAIL_FROM || smtpUser).trim();

    const transporter = nodemailer.createTransport({
      host: smtpHost,
      port: smtpPort,
      secure: isSecure,
      auth: { user: smtpUser, pass: smtpPass },
    });

    const info = await transporter.sendMail({
      from: `Crezonices Inquiry Portal <${fromAddress}>`,
      to: targetRecipient,
      replyTo: `${cleanName} <${cleanEmail}>`,
      subject: emailSubject,
      html: htmlBody,
      text: textBody,
    });

    return {
      delivered: true,
      provider: 'smtp',
      messageId: info.messageId,
      recipient: targetRecipient,
    };
  }

  // Option 2: Resend API delivery
  if (resendApiKey) {
    const fromAddress = (
      process.env.EMAIL_FROM ||
      emailSecrets.EMAIL_FROM ||
      'onboarding@resend.dev'
    ).trim();

    const resendPayload = {
      from: `Crezonices Inquiry Portal <${fromAddress}>`,
      to: [targetRecipient],
      reply_to: cleanEmail,
      subject: emailSubject,
      html: htmlBody,
      text: textBody,
    };

    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${resendApiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(resendPayload),
    });

    if (!res.ok) {
      const errText = await res.text();
      let detail = errText;
      try {
        const j = JSON.parse(errText);
        detail = j.message || errText;
      } catch {}

      if (res.status === 401) {
        throw new Error(
          'Resend API key is invalid or expired. Please update RESEND_API_KEY in your Render dashboard (https://resend.com/api-keys) or configure Zoho Mail SMTP.'
        );
      }
      if (res.status === 403) {
        throw new Error(
          `Resend domain authorization required for '${fromAddress}'. To fix: set EMAIL_FROM=onboarding@resend.dev in Render, or verify your domain in Resend, or configure Zoho Mail SMTP.`
        );
      }
      throw new Error(`Resend delivery failed (HTTP ${res.status}): ${detail}`);
    }

    const resJson = await res.json();
    return {
      delivered: true,
      provider: 'resend',
      messageId: resJson.id,
      recipient: targetRecipient,
    };
  }

  // Option 3: Neither configured
  return {
    delivered: false,
    unconfigured: true,
    error:
      'Email service credentials are not yet configured on the server. Please configure RESEND_API_KEY or SMTP credentials in your backend environment variables.',
  };
}

/**
 * POST /api/email/send
 * Validates inquiry, saves to Firestore audit, and dispatches actual email to hello@crezonices.in
 */
app.post('/api/email/send', rateLimitEnquiries, async (req, res) => {
  const { name, email, subject, message, description, serviceNeeded, budgetRange, _hp } = req.body;

  // Bot honeypot check: reject bots silently
  if (_hp) {
    return res.status(200).json({ success: true, emailSent: true, message: 'Message logged.' });
  }

  // Validate fields
  const cleanName = (name || '').trim();
  const cleanEmail = (email || '').trim();
  const cleanMsg = (message || description || '').trim();

  if (!cleanName || !cleanEmail || !cleanMsg) {
    return res.status(400).json({
      success: false,
      error: 'Full name, email address, and message are required fields.',
    });
  }

  // Strict email format check and header injection prevention
  const emailRegex = /^[^\s@\r\n]+@[^\s@\r\n]+\.[^\s@\r\n]+$/;
  if (!emailRegex.test(cleanEmail)) {
    return res.status(400).json({
      success: false,
      error: 'Please enter a valid email address.',
    });
  }

  // Determine recipient email (default hello@crezonices.in, or siteSettings doc, or env var)
  let recipientEmail = getContactRecipientEmail();
  if (hasServiceAccountKey) {
    try {
      const settingsDoc = await withTimeout(db.collection('siteSettings').doc('contact').get(), 3000);
      if (settingsDoc.exists && settingsDoc.data().email) {
        recipientEmail = settingsDoc.data().email.trim();
      }
    } catch {}
  }

  // 1. Dispatch email
  let deliveryResult;
  try {
    deliveryResult = await sendDispatchEmail({
      name: cleanName,
      email: cleanEmail,
      subject: subject || serviceNeeded,
      serviceNeeded,
      budgetRange,
      message: cleanMsg,
      recipient: recipientEmail,
    });
  } catch (deliveryErr) {
    deliveryResult = { delivered: false, error: deliveryErr.message };
  }

  // 2. Persist audit trail in Firestore (if initialized)
  let enquiryId = null;
  if (hasServiceAccountKey) {
    try {
      const enquiryRef = await withTimeout(
        db.collection('enquiries').add({
          name: cleanName.slice(0, 120),
          email: cleanEmail.slice(0, 255),
          serviceNeeded: (serviceNeeded || subject || 'General Inquiry').slice(0, 200),
          budgetRange: (budgetRange || 'Not specified').slice(0, 100),
          message: cleanMsg.slice(0, 10000),
          recipient: recipientEmail,
          status: deliveryResult.delivered ? 'delivered' : 'delivery_failed',
          emailDeliveryStatus: deliveryResult.delivered ? 'delivered' : 'failed',
          emailDeliveryProvider: deliveryResult.provider || null,
          emailDeliveryError: deliveryResult.delivered ? null : deliveryResult.error,
          createdAt: FieldValue.serverTimestamp(),
        }),
        3000
      );
      enquiryId = enquiryRef.id;
    } catch (dbErr) {
      console.warn('[Crezonices Backend] Failed to save enquiry audit to Firestore:', dbErr.message);
    }
  }

  // 3. Respond appropriately: Never pretend success if email delivery failed
  if (deliveryResult.delivered) {
    return res.json({
      success: true,
      emailSent: true,
      enquiryId,
      message: "Your message has been sent successfully. We'll get back to you soon.",
    });
  }

  // If email was not delivered:
  const statusCode = deliveryResult.unconfigured ? 503 : 502;
  return res.status(statusCode).json({
    success: false,
    emailSent: false,
    enquiryId,
    error: deliveryResult.unconfigured
      ? `The message transmission service is pending provider configuration. Please reach our engineering desk directly at ${recipientEmail}.`
      : `Failed to deliver message to our inbox: ${deliveryResult.error || 'Mail gateway error'}. Please try again or email us directly at ${recipientEmail}.`,
  });
});

// Health check
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

// Explicit JSON error handler for all API routes (ensures backend NEVER returns HTML to API callers)
app.use('/api', (err, req, res, next) => {
  console.error('[Crezonices Backend API Error]:', err);
  if (res.headersSent) {
    return next(err);
  }
  res.status(err.status || 500).json({
    error: err.message || 'An internal backend server error occurred.',
    code: err.code || 'BACKEND_ERROR',
  });
});

// Start server (only if not running under test suite)
if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, () => {
    console.log(`[Crezonices Backend] Server listening on port ${PORT} (NODE_ENV: ${IS_PRODUCTION ? 'production' : 'development'})`);
    console.log(`[Crezonices Backend] OAuth Redirect URI: ${REDIRECT_URI || '(NOT CONFIGURED - Set GOOGLE_REDIRECT_URI for production)'}`);
    console.log(`[Crezonices Backend] Google Drive Account: ${GOOGLE_DRIVE_ACCOUNT}`);
    console.log(`[Crezonices Backend] Google Drive Folder ID: ${MAIN_DRIVE_FOLDER_ID}`);
  });
}
