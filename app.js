const express      = require("express");
const cors         = require("cors");
const twilio       = require("twilio");
const mysql        = require("mysql2/promise");
const jwt          = require("jsonwebtoken");
const cookieParser = require("cookie-parser");
const crypto       = require("crypto");
const path         = require("path");

// ---------------------------------------------------------------------------
// Configuration — fail fast instead of falling back to insecure defaults.
// GIFT_API_KEY protects /create-gift and /send-gift (generate a long random
// string and send it as the X-API-Key header from your app/backend).
// ---------------------------------------------------------------------------
const REQUIRED_ENV = ["ACCOUNT_SID", "AUTH_TOKEN", "JWT_SECRET", "DASHBOARD_PASSWORD", "DATABASE_URL", "GIFT_API_KEY"];
const missingEnv = REQUIRED_ENV.filter(k => !process.env[k]);
if (missingEnv.length) {
  console.error("Missing required environment variables: " + missingEnv.join(", "));
  process.exit(1);
}

const accountSid    = process.env.ACCOUNT_SID;
const authToken     = process.env.AUTH_TOKEN;
const client        = twilio(accountSid, authToken);
const fromNumber    = "whatsapp:+966534864736";
const JWT_SECRET    = process.env.JWT_SECRET;
const DASH_PASS     = process.env.DASHBOARD_PASSWORD;
const GIFT_API_KEY  = process.env.GIFT_API_KEY;
const GIFT_BASE_URL = process.env.GIFT_BASE_URL || "https://gift.glamlysa.com";
const IS_PROD       = process.env.NODE_ENV === "production";

// Bot auto-reply switch: off unless BOT_ENABLED is explicitly "true"
const BOT_ENABLED = process.env.BOT_ENABLED === "true";

// Auto-greeting: one welcome message when a new chat arrives.
// Set AUTO_GREETING=false in Railway to turn it off.
const AUTO_GREETING = process.env.AUTO_GREETING !== "false";
const GREETING = {
  ar: "أهلاً بك في قلاملي 💜\nوصلتنا رسالتك، وسيتواصل معك أحد موظفينا في أقرب وقت.",
  en: "Welcome to Glamly 💜\nWe've received your message — one of our agents will contact you shortly."
};

// Public URL of this server, e.g. https://your-app.up.railway.app
// Twilio must be able to fetch outgoing attachments from it.
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");

const app = express();
// Required behind a reverse proxy (Railway/Heroku/etc.) so Twilio signature
// validation and req.ip see the real request URL and client IP.
app.set("trust proxy", 1);
app.use(express.urlencoded({ extended: false }));
app.use(express.json({ limit: "12mb" }));
app.use(cookieParser());

// CORS: the dashboard is served from this same server, so cross-origin access
// stays disabled unless you explicitly list origins in CORS_ORIGINS
// (comma-separated). Non-browser clients (your mobile app) are unaffected.
const corsOrigins = (process.env.CORS_ORIGINS || "").split(",").map(s => s.trim()).filter(Boolean);
app.use(cors({ origin: corsOrigins.length ? corsOrigins : false }));

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function escapeHtml(value) {
  return String(value == null ? "" : value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// Constant-time string comparison (hash first so lengths always match).
function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// Accepts digits with optional +, spaces, dashes; returns bare digits or null.
function cleanPhone(raw) {
  const p = String(raw || "").replace(/[\s\-+]/g, "");
  return /^\d{8,15}$/.test(p) ? p : null;
}

// Cryptographically random 8-char code (Math.random is guessable and could
// produce short codes).
function makeGiftCode() {
  return crypto.randomBytes(4).toString("hex").toUpperCase();
}

// ---------------------------------------------------------------------------
// Dashboard settings (stored in the database, edited by admins in the UI)
// ---------------------------------------------------------------------------
const DEFAULT_SETTINGS = {
  slaMinutes: 15,                       // chats waiting longer than this are flagged
  hoursEnabled: false,                  // send an "we're closed" reply outside hours
  hoursDays: [0, 1, 2, 3, 4, 5, 6],     // 0 = Sunday … 6 = Saturday (Riyadh time)
  hoursOpen: "09:00",
  hoursClose: "23:00",
  awayAr: "أهلاً بك في قلاملي 💜\nوصلتنا رسالتك خارج أوقات العمل. فريقنا متواجد يومياً من {open} إلى {close}، وسنرد عليك أول ما نبدأ.",
  awayEn: "Welcome to Glamly 💜\nWe got your message outside our working hours. Our team is available daily from {open} to {close} and will reply as soon as we're back.",
  ratingEnabled: false,                 // ask for a 1-5 rating when a chat is resolved
  ratingAskAr: "سعدنا بخدمتك 💜\nكيف تقيّمين تجربتك مع خدمة العملاء؟ أرسلي رقم من 1 إلى 5 (5 = ممتازة).",
  ratingAskEn: "It was a pleasure helping you 💜\nHow would you rate our support? Reply with a number from 1 to 5 (5 = excellent).",
  ratingThanksAr: "شكراً لتقييمك 💜",
  ratingThanksEn: "Thank you for your rating 💜"
};
let SETTINGS = Object.assign({}, DEFAULT_SETTINGS);

async function loadSettings() {
  const [rows] = await db.execute("SELECT k, v FROM settings");
  const s = Object.assign({}, DEFAULT_SETTINGS);
  for (const r of rows) {
    if (!(r.k in DEFAULT_SETTINGS)) continue;
    try { s[r.k] = JSON.parse(r.v); } catch { /* keep default */ }
  }
  SETTINGS = s;
}

// Validates an admin's settings update against the defaults' shapes.
function cleanSettings(input) {
  const out = {};
  const time = v => /^([01]\d|2[0-3]):[0-5]\d$/.test(String(v)) ? String(v) : null;
  for (const k of Object.keys(input || {})) {
    if (!(k in DEFAULT_SETTINGS)) continue;
    const v = input[k], d = DEFAULT_SETTINGS[k];
    if (typeof d === "boolean") out[k] = !!v;
    else if (k === "slaMinutes") { const n = Math.round(Number(v)); if (n >= 1 && n <= 1440) out[k] = n; }
    else if (k === "hoursDays") { if (Array.isArray(v)) out[k] = [...new Set(v.map(Number).filter(n => n >= 0 && n <= 6))].sort(); }
    else if (k === "hoursOpen" || k === "hoursClose") { const t = time(v); if (t) out[k] = t; }
    else if (typeof d === "string") { const t = String(v || "").trim().slice(0, 1000); if (t) out[k] = t; }
  }
  return out;
}

// Current day/time in Riyadh, independent of the server's timezone.
function riyadhNow() {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Riyadh", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date());
  const get = t => (parts.find(p => p.type === t) || {}).value;
  const day = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(get("weekday"));
  return { day, minutes: Number(get("hour")) * 60 + Number(get("minute")) };
}
function isOpenNow() {
  if (!SETTINGS.hoursEnabled) return true;
  const { day, minutes } = riyadhNow();
  const toMin = t => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
  const open = toMin(SETTINGS.hoursOpen), close = toMin(SETTINGS.hoursClose);
  if (open === close) return SETTINGS.hoursDays.includes(day);
  if (open < close) return SETTINGS.hoursDays.includes(day) && minutes >= open && minutes < close;
  // Overnight shift, e.g. 16:00 → 02:00: after midnight counts as the previous day.
  if (minutes >= open) return SETTINGS.hoursDays.includes(day);
  if (minutes < close) return SETTINGS.hoursDays.includes((day + 6) % 7);
  return false;
}
function fillHours(text) {
  return String(text).split("{open}").join(SETTINGS.hoursOpen).split("{close}").join(SETTINGS.hoursClose);
}
// "5", "٥", " 4 " → 4; anything else → null.
function parseRating(text) {
  const t = String(text || "").trim().replace(/[٠-٩]/g, c => String("٠١٢٣٤٥٦٧٨٩".indexOf(c)));
  return /^[1-5]$/.test(t) ? Number(t) : null;
}
// Store and send an automatic message (greeting, away, rating) to a chat.
async function sendBotMessage(to, text) {
  await db.execute("INSERT INTO messages (phone, sender, message) VALUES (?, 'bot', ?)", [to, text]);
  try { await client.messages.create({ from: fromNumber, to: to, body: text }); }
  catch (sendErr) { console.error("Auto message send failed:", sendErr.message); }
}
async function logEvent(phone, type, agent, detail) {
  try { await db.execute("INSERT INTO conversation_events (phone, type, agent, detail) VALUES (?, ?, ?, ?)", [phone, type, agent || null, detail || null]); }
  catch (e) { console.error("Event log failed:", e.message); }
}

let db;
async function connectDB() {
  try {
    db = await mysql.createPool({
      uri: process.env.DATABASE_URL,
      waitForConnections: true,
      connectionLimit: 10
    });
    await db.execute(`
      CREATE TABLE IF NOT EXISTS conversations (
        id INT AUTO_INCREMENT PRIMARY KEY,
        phone VARCHAR(50) UNIQUE NOT NULL,
        status VARCHAR(20) DEFAULT 'bot',
        lang VARCHAR(5) DEFAULT 'ar',
        assigned_to VARCHAR(100),
        greeted_at DATETIME NULL,
        last_seen DATETIME DEFAULT CURRENT_TIMESTAMP,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await db.execute(`
      CREATE TABLE IF NOT EXISTS messages (
        id INT AUTO_INCREMENT PRIMARY KEY,
        phone VARCHAR(50) NOT NULL,
        sender VARCHAR(20) NOT NULL,
        message TEXT NOT NULL,
        media_url VARCHAR(512),
        media_type VARCHAR(100),
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_messages_phone (phone)
      )
    `);
    await db.execute(`
      CREATE TABLE IF NOT EXISTS gifts (
        id INT AUTO_INCREMENT PRIMARY KEY,
        gift_code VARCHAR(20) UNIQUE NOT NULL,
        sender_name VARCHAR(100) NOT NULL,
        recipient_phone VARCHAR(20) NOT NULL,
        service_name VARCHAR(200) NOT NULL,
        salon_name VARCHAR(200) NOT NULL,
        status VARCHAR(20) DEFAULT 'pending',
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    // Files the dashboard sends out (contracts, etc.). Stored in the database
    // so they survive redeploys — Railway's filesystem does not.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS attachments (
        id VARCHAR(40) PRIMARY KEY,
        filename VARCHAR(200) NOT NULL,
        mime VARCHAR(100) NOT NULL,
        data LONGBLOB NOT NULL,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    // Lightweight migrations for databases created before these columns existed.
    const ensureColumn = async (table, ddl) => {
      try { await db.execute("ALTER TABLE " + table + " ADD COLUMN " + ddl); }
      catch (e) { if (e.code !== "ER_DUP_FIELDNAME") throw e; }
    };
    await ensureColumn("conversations", "lang VARCHAR(5) DEFAULT 'ar'");
    await ensureColumn("conversations", "greeted_at DATETIME NULL");
    await ensureColumn("messages", "media_url VARCHAR(512)");
    await ensureColumn("messages", "media_type VARCHAR(100)");

    // --- v5 dashboard additions ---------------------------------------------
    // Each support agent has her own login. The DASHBOARD_PASSWORD still works
    // as the owner/admin login (username "admin").
    await db.execute(`
      CREATE TABLE IF NOT EXISTS agents (
        id INT AUTO_INCREMENT PRIMARY KEY,
        username VARCHAR(50) UNIQUE NOT NULL,
        name VARCHAR(100) NOT NULL,
        password_hash VARCHAR(255) NOT NULL,
        role VARCHAR(20) DEFAULT 'agent',
        active TINYINT(1) DEFAULT 1,
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    // Saved replies agents can insert with one click (or by typing "/").
    await db.execute(`
      CREATE TABLE IF NOT EXISTS quick_replies (
        id INT AUTO_INCREMENT PRIMARY KEY,
        lang VARCHAR(5) DEFAULT 'ar',
        title VARCHAR(100) NOT NULL,
        body TEXT NOT NULL,
        created_by VARCHAR(100),
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP
      )
    `);
    await ensureColumn("conversations", "customer_name VARCHAR(100) NULL");
    await ensureColumn("conversations", "notes TEXT NULL");
    await ensureColumn("conversations", "tags VARCHAR(255) NULL");
    await ensureColumn("conversations", "last_read_id INT DEFAULT 0");
    await ensureColumn("messages", "agent_name VARCHAR(100) NULL");

    // --- v6 additions ---------------------------------------------------------
    // Dashboard settings editable by admins (business hours, ratings, SLA…).
    await db.execute(`
      CREATE TABLE IF NOT EXISTS settings (
        k VARCHAR(64) PRIMARY KEY,
        v TEXT
      )
    `);
    // Who resolved / reopened / assigned what, and when — feeds the reports.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS conversation_events (
        id INT AUTO_INCREMENT PRIMARY KEY,
        phone VARCHAR(50) NOT NULL,
        type VARCHAR(20) NOT NULL,
        agent VARCHAR(50),
        detail VARCHAR(100),
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_events_created (created_at)
      )
    `);
    // Customer satisfaction ratings (1-5) collected after a chat is resolved.
    await db.execute(`
      CREATE TABLE IF NOT EXISTS ratings (
        id INT AUTO_INCREMENT PRIMARY KEY,
        phone VARCHAR(50) NOT NULL,
        rating TINYINT NOT NULL,
        agent VARCHAR(50),
        created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
        INDEX idx_ratings_created (created_at)
      )
    `);
    await ensureColumn("conversations", "away_sent_at DATETIME NULL");
    await ensureColumn("conversations", "rating_requested_at DATETIME NULL");
    try { await db.execute("CREATE INDEX idx_messages_created ON messages (created_at)"); }
    catch (e) { if (e.code !== "ER_DUP_KEYNAME") throw e; }
    await loadSettings();

    // Seed the quick replies the old dashboard had hard-coded, once.
    const [[qrCount]] = await db.execute("SELECT COUNT(*) AS n FROM quick_replies");
    if (qrCount.n === 0) {
      const seed = [
        ["ar", "رقم الحجز", "من فضلك أرسلي رقم حجزك حتى أقدر أساعدك 💜"],
        ["ar", "سياسة الإلغاء", "الإلغاء قبل 24 ساعة من الموعد يحصل على استرداد كامل."],
        ["ar", "مدة الاسترداد", "سيتم استرداد المبلغ خلال 3-5 أيام عمل لنفس وسيلة الدفع."],
        ["ar", "شكر", "شكراً لاختيارك قلاملي 💜"],
        ["en", "Booking ID", "Please share your booking ID so I can help you 💜"],
        ["en", "Cancellation policy", "Cancellations made 24 hours before the appointment are fully refunded."],
        ["en", "Refund time", "Your refund will be processed within 3-5 business days to your original payment method."],
        ["en", "Thanks", "Thank you for choosing Glamly 💜"]
      ];
      for (const r of seed) {
        await db.execute("INSERT INTO quick_replies (lang, title, body, created_by) VALUES (?, ?, ?, 'system')", r);
      }
    }
    console.log("Database connected!");
  } catch (err) {
    console.error("Database connection failed:", err.message);
    process.exit(1);
  }
}
connectDB();

// ---------------------------------------------------------------------------
// Auth middleware
// ---------------------------------------------------------------------------
// Password hashing for agent logins (scrypt, built into Node — no new package).
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(String(password), salt, 64).toString("hex");
  return salt + ":" + hash;
}
function verifyPassword(password, stored) {
  const parts = String(stored || "").split(":");
  if (parts.length !== 2) return false;
  const hash = crypto.scryptSync(String(password), parts[0], 64);
  const expected = Buffer.from(parts[1], "hex");
  return expected.length === hash.length && crypto.timingSafeEqual(hash, expected);
}

// Verifies the login token and loads who is signed in into req.agent.
// Agents who were deactivated are signed out on their next request.
async function requireAuth(req, res, next) {
  const token = req.cookies.token || req.headers.authorization?.split(" ")[1];
  if (!token) return res.status(401).json({ error: "Unauthorized" });
  let payload;
  try {
    payload = jwt.verify(token, JWT_SECRET);
  } catch {
    return res.status(401).json({ error: "Invalid token" });
  }
  // Tokens from the old dashboard carry no username — ask them to sign in again.
  if (!payload || !payload.username) return res.status(401).json({ error: "Please sign in again" });
  if (payload.username === "admin" && payload.uid === 0) {
    req.agent = { uid: 0, username: "admin", name: process.env.ADMIN_NAME || "Admin", role: "admin" };
    return next();
  }
  try {
    const [rows] = await db.execute("SELECT id, username, name, role, active FROM agents WHERE id = ?", [payload.uid]);
    if (!rows.length || !rows[0].active) return res.status(401).json({ error: "Account disabled" });
    req.agent = { uid: rows[0].id, username: rows[0].username, name: rows[0].name, role: rows[0].role === "admin" ? "admin" : "agent" };
    next();
  } catch (err) {
    console.error("Auth error:", err.message);
    res.status(500).json({ error: "Auth failed" });
  }
}

function requireAdmin(req, res, next) {
  if (!req.agent || req.agent.role !== "admin") return res.status(403).json({ error: "Admins only" });
  next();
}

// API-key auth for server-to-server endpoints (gift sending). Your app's
// backend must send: X-API-Key: <GIFT_API_KEY>
function requireApiKey(req, res, next) {
  const key = req.headers["x-api-key"];
  if (!key || !safeEqual(key, GIFT_API_KEY)) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

// Simple in-memory rate limit for /login: 10 attempts per IP per 15 minutes.
const loginAttempts = new Map();
function loginLimiter(req, res, next) {
  const now = Date.now();
  const rec = loginAttempts.get(req.ip);
  if (rec && now < rec.resetAt && rec.count >= 10) {
    return res.status(429).json({ error: "Too many attempts, try again later" });
  }
  if (!rec || now >= rec.resetAt) {
    loginAttempts.set(req.ip, { count: 0, resetAt: now + 15 * 60 * 1000 });
  }
  next();
}

// ---------------------------------------------------------------------------
// Bot FAQ — bilingual. Only used when BOT_ENABLED=true. Currently the bot is
// off and every chat goes straight to an agent.
// ---------------------------------------------------------------------------
const FAQ = {
  menu: {
    en: "1- Booking status\n2- Cancel or reschedule\n3- Prices & services\n4- Payment methods\n5- Refunds\n6- Gift cards\n7- Talk to an agent",
    ar: "1- حالة الحجز\n2- إلغاء أو تعديل الحجز\n3- الأسعار والخدمات\n4- طرق الدفع\n5- استرداد المبلغ\n6- بطاقات الهدايا\n7- التحدث مع موظف"
  },
  welcome: {
    en: "Welcome to Glamly 💜\nHow can we help you today?\n\n",
    ar: "أهلاً بك في Glamly 💜\nكيف نقدر نساعدك اليوم؟\n\n"
  },
  agent: {
    en: "Connecting you to an agent now — one moment please 💜",
    ar: "جاري تحويلك لموظف — لحظة من فضلك 💜"
  },
  status: {
    en: "Please share your booking ID and an agent will check it for you right away!",
    ar: "أرسل رقم حجزك وسيتحقق منه أحد الموظفين فوراً!"
  },
  cancel: {
    en: "To cancel or reschedule, please share your booking ID and an agent will assist you.\n\nCancellations made 24hrs before the appointment are fully refunded.",
    ar: "لإلغاء أو تعديل حجزك أرسل رقم الحجز وسيساعدك أحد الموظفين.\n\nالإلغاء قبل 24 ساعة من الموعد يحصل على استرداد كامل."
  },
  prices: {
    en: "Browse all services and prices in the Glamly app 💜\n\nglamlysa.com",
    ar: "تصفح جميع الخدمات والأسعار في تطبيق Glamly 💜\n\nglamlysa.com"
  },
  payment: {
    en: "You can pay securely in the Glamly app using mada, Visa/Mastercard, or Apple Pay.",
    ar: "يمكنك الدفع بأمان في تطبيق Glamly عبر مدى أو فيزا/ماستركارد أو Apple Pay."
  },
  refund: {
    en: "Cancellations made 24hrs or more before the appointment are fully refunded.\n\nRefunds are processed within 3-5 business days to your original payment method.",
    ar: "الإلغاء قبل 24 ساعة أو أكثر من الموعد يحصل على استرداد كامل.\n\nتتم معالجة الاسترداد خلال 3-5 أيام عمل إلى نفس وسيلة الدفع."
  },
  gift: {
    en: "You can gift any service from the Glamly app 🎁\n\nYour friend instantly receives their gift on WhatsApp with a link to book their appointment.",
    ar: "يمكنك إهداء أي خدمة من تطبيق Glamly 🎁\n\nتصل الهدية فوراً عبر واتساب مع رابط لحجز الموعد."
  },
  thanks: {
    en: "You're most welcome 💜\n\nGlamly",
    ar: "على الرحب والسعة 💜\n\nGlamly"
  },
  fallback: {
    en: "Sorry, I didn't quite get that — an agent will follow up with you shortly.\n\nMeanwhile, you can pick an option:\n\n",
    ar: "عذراً، لم أفهم رسالتك — سيتواصل معك أحد الموظفين قريباً.\n\nيمكنك أيضاً اختيار أحد الخيارات:\n\n"
  }
};

// 'ar' if the message contains Arabic script, 'en' if it contains Latin
// letters, null if neither (e.g. "1") — caller falls back to the stored lang.
function detectLang(text) {
  if (/[\u0600-\u06FF]/.test(text)) return "ar";
  if (/[a-z]/i.test(text)) return "en";
  return null;
}

function getBotReply(message, lang) {
  const t = key => FAQ[key][lang] || FAQ[key].ar;
  const msg = message.toLowerCase().trim();
  const has = (...words) => words.some(w => msg.includes(w));

  // 7 - Agent (checked first so "agent" requests always win)
  if (msg === "7" || has("agent", "human", "support", "staff", "موظف", "مساعدة", "خدمة العملاء"))
    return { reply: t("agent"), handoff: true };
  // 1 - Booking status
  if (msg === "1" || has("booking", "status", "appointment", "حجز", "حالة", "موعدي"))
    return { reply: t("status"), handoff: true };
  // 2 - Cancel / reschedule
  if (msg === "2" || has("cancel", "reschedule", "إلغاء", "الغ", "تعديل", "تأجيل"))
    return { reply: t("cancel"), handoff: true };
  // 3 - Prices ("كم" only as a whole word — substring of words like "عليكم")
  if (msg === "3" || has("price", "cost", "how much", "services", "سعر", "أسعار", "تكلفة") || msg.split(/\s+/).some(w => w === "كم" || w === "بكم"))
    return { reply: t("prices"), handoff: false };
  // 4 - Payment methods
  if (msg === "4" || has("pay", "payment", "mada", "apple pay", "دفع", "مدى", "فيزا", "بطاقة ائتمان"))
    return { reply: t("payment"), handoff: false };
  // 5 - Refunds
  if (msg === "5" || has("refund", "money back", "استرداد", "استرجاع"))
    return { reply: t("refund"), handoff: false };
  // 6 - Gift cards
  if (msg === "6" || has("gift", "هدية", "هدايا", "اهداء", "إهداء"))
    return { reply: t("gift"), handoff: false };
  // Greetings -> menu
  if (has("hello", "hi", "hey", "مرحبا", "هلا", "اهلا", "أهلا", "السلام"))
    return { reply: t("welcome") + t("menu"), handoff: false };
  // Thanks
  if (has("thank", "شكر"))
    return { reply: t("thanks"), handoff: false };
  // Fallback: didn't understand -> menu in their language AND flag an agent
  return { reply: t("fallback") + t("menu"), handoff: true };
}

// ---------------------------------------------------------------------------
// Twilio webhook — signature validated so only Twilio can call it.
// Set env var TWILIO_VALIDATE=false to temporarily skip signature validation
// while debugging (turn it back on afterwards!).
// ---------------------------------------------------------------------------
const validateTwilio = process.env.TWILIO_VALIDATE !== "false";
app.post("/webhook", (req, res, next) => {
  console.log("Webhook hit | From:", req.body.From || "(none)", "| signature:", req.headers["x-twilio-signature"] ? "present" : "MISSING", "| url seen as:", req.protocol + "://" + req.get("host") + req.originalUrl);
  next();
}, twilio.webhook({ validate: validateTwilio }, authToken), async (req, res) => {
  const from = req.body.From || "";

  // Ignore anything the business number sends to itself — prevents loops.
  if (from === fromNumber) {
    return res.type("text/xml").send("<Response></Response>");
  }

  const message = (req.body.Body || "").trim();
  // Media messages (images, voice notes): store the first attachment's URL
  // so the dashboard can display it via the /media proxy.
  const numMedia  = Number(req.body.NumMedia) || 0;
  const mediaUrl  = numMedia > 0 ? (req.body.MediaUrl0 || null) : null;
  const mediaType = numMedia > 0 ? (req.body.MediaContentType0 || null) : null;

  try {
    if (from && (message || mediaUrl)) {
      await db.execute(
        "INSERT INTO conversations (phone, status, last_seen) VALUES (?, 'bot', NOW()) ON DUPLICATE KEY UPDATE last_seen = NOW()",
        [from]
      );
      await db.execute(
        "INSERT INTO messages (phone, sender, message, media_url, media_type) VALUES (?, 'customer', ?, ?, ?)",
        [from, message, mediaUrl, mediaType]
      );

      const [existing] = await db.execute(
        "SELECT status, lang, assigned_to, (rating_requested_at IS NOT NULL AND rating_requested_at > NOW() - INTERVAL 2 DAY) AS awaiting_rating FROM conversations WHERE phone = ?",
        [from]
      );
      const currentStatus = existing.length ? existing[0].status : "bot";

      // Detect and remember the customer's language ('ar' default).
      const detected = detectLang(message);
      const lang = detected || (existing.length && existing[0].lang) || "ar";
      if (detected && existing.length && existing[0].lang !== detected) {
        await db.execute("UPDATE conversations SET lang = ? WHERE phone = ?", [detected, from]);
      }

      // A bare 1-5 right after we asked for a rating is the rating itself —
      // save it, thank her, and keep the chat resolved.
      const rating = existing.length && Number(existing[0].awaiting_rating) === 1 && !mediaUrl ? parseRating(message) : null;
      if (rating) {
        const [claim] = await db.execute(
          "UPDATE conversations SET rating_requested_at = NULL, last_read_id = (SELECT m.mx FROM (SELECT IFNULL(MAX(id), 0) AS mx FROM messages WHERE phone = ?) m) " +
          "WHERE phone = ? AND rating_requested_at IS NOT NULL",
          [from, from]
        );
        if (claim.affectedRows === 1) {
          await db.execute("INSERT INTO ratings (phone, rating, agent) VALUES (?, ?, ?)", [from, rating, existing[0].assigned_to || null]);
          await logEvent(from, "rated", existing[0].assigned_to, String(rating));
          await sendBotMessage(from, lang === "en" ? SETTINGS.ratingThanksEn : SETTINGS.ratingThanksAr);
          broadcast();
          return res.type("text/xml").send("<Response></Response>");
        }
      }
      // Anything else after a rating request means she still needs help.
      if (existing.length && Number(existing[0].awaiting_rating) === 1) {
        await db.execute("UPDATE conversations SET rating_requested_at = NULL WHERE phone = ?", [from]);
      }

      if (!BOT_ENABLED || currentStatus === "agent" || currentStatus === "pending") {
        await db.execute(
          "UPDATE conversations SET status = 'pending' WHERE phone = ?",
          [from]
        );
        if (currentStatus !== "pending") notifyAgents(from, message || "[media]");
        if (currentStatus === "resolved") logEvent(from, "reopened", null, "customer");

        if (!isOpenNow()) {
          // Outside working hours: one "we're closed" reply per 12 hours,
          // instead of the normal greeting.
          const [claim] = await db.execute(
            "UPDATE conversations SET away_sent_at = NOW(), greeted_at = NOW() WHERE phone = ? AND (away_sent_at IS NULL OR away_sent_at < (NOW() - INTERVAL 12 HOUR))",
            [from]
          );
          if (claim.affectedRows === 1) {
            await sendBotMessage(from, fillHours(detected === "en" ? SETTINGS.awayEn : SETTINGS.awayAr));
          }
        } else {
          // Claim the greeting atomically — the database itself guarantees one
          // send per number, however many messages arrive at once.
          let mayGreet = false;
          if (AUTO_GREETING && currentStatus !== "agent") {
            const [claim] = await db.execute(
              "UPDATE conversations SET greeted_at = NOW() WHERE phone = ? AND (greeted_at IS NULL OR greeted_at < (NOW() - INTERVAL 7 DAY))",
              [from]
            );
            mayGreet = claim.affectedRows === 1;
          }
          if (mayGreet) await sendBotMessage(from, detected === "en" ? GREETING.en : GREETING.ar);
        }
      } else {
        const bot = getBotReply(message, lang);
        await db.execute(
          "INSERT INTO messages (phone, sender, message) VALUES (?, 'bot', ?)",
          [from, bot.reply]
        );
        await db.execute(
          "UPDATE conversations SET status = ? WHERE phone = ?",
          [bot.handoff ? "pending" : "bot", from]
        );
        if (bot.handoff) notifyAgents(from, message || "[media]");
        try {
          await client.messages.create({ from: fromNumber, to: from, body: bot.reply });
        } catch (sendErr) {
          console.error("Bot reply send failed:", sendErr.message);
        }
      }
      broadcast();
    }
  } catch (err) {
    console.error("Webhook error:", err.message);
  }
  // Twilio expects TwiML; an empty <Response> means "no additional reply".
  res.type("text/xml").send("<Response></Response>");
});

// ---------------------------------------------------------------------------
// Dashboard auth
// ---------------------------------------------------------------------------
// Sign in with username + password. Username "admin" (or blank) with the
// DASHBOARD_PASSWORD from Railway is the owner login and can manage agents.
app.post("/login", loginLimiter, async (req, res) => {
  const password = String((req.body && req.body.password) || "");
  const username = String((req.body && req.body.username) || "").trim().toLowerCase();
  const fail = () => {
    const rec = loginAttempts.get(req.ip);
    if (rec) rec.count++;
    return res.status(401).json({ error: "Wrong username or password" });
  };
  if (!password) return fail();
  let payload = null;
  if (!username || username === "admin") {
    if (safeEqual(password, DASH_PASS)) payload = { uid: 0, username: "admin" };
  } else {
    try {
      const [rows] = await db.execute("SELECT id, username, password_hash, active FROM agents WHERE username = ?", [username]);
      if (rows.length && rows[0].active && verifyPassword(password, rows[0].password_hash)) {
        payload = { uid: rows[0].id, username: rows[0].username };
      }
    } catch (err) {
      console.error("Login error:", err.message);
      return res.status(500).json({ error: "Login failed" });
    }
  }
  if (!payload) return fail();
  loginAttempts.delete(req.ip);
  const token = jwt.sign(payload, JWT_SECRET, { expiresIn: "24h" });
  res.cookie("token", token, {
    httpOnly: true,
    secure: IS_PROD,
    sameSite: "lax",
    maxAge: 86400000
  });
  res.json({ success: true, token });
});

app.post("/logout", (req, res) => {
  res.clearCookie("token");
  res.json({ success: true });
});

// ---------------------------------------------------------------------------
// Real-time updates (SSE): the dashboard listens on /events and reloads
// whenever broadcast() is called after a message or status change.
// ---------------------------------------------------------------------------
const sseClients = new Set();
function broadcast() {
  for (const clientRes of sseClients) {
    try { clientRes.write("data: update\n\n"); } catch { sseClients.delete(clientRes); }
  }
}
app.get("/events", requireAuth, (req, res) => {
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no"
  });
  res.flushHeaders();
  res.write("data: connected\n\n");
  sseClients.add(res);
  const ping = setInterval(() => {
    try { res.write(": ping\n\n"); } catch { /* cleaned up on close */ }
  }, 25000);
  req.on("close", () => { clearInterval(ping); sseClients.delete(res); });
});

// Optional WhatsApp alert to agents when a chat needs a human.
// Set AGENT_ALERT_NUMBERS to comma-separated numbers, e.g. "9665xxxxxxxx".
// NEVER put the business number itself in this list.
async function notifyAgents(from, preview) {
  const numbers = (process.env.AGENT_ALERT_NUMBERS || "").split(",").map(s => s.trim()).filter(Boolean);
  for (const n of numbers) {
    const target = "whatsapp:+" + n.replace(/^\+/, "");
    if (target === fromNumber) continue; // never alert ourselves — causes loops
    try {
      await client.messages.create({
        from: fromNumber,
        to: target,
        body: "Glamly: new chat waiting for an agent\n" + from.replace("whatsapp:", "") + ": " + String(preview).substring(0, 100)
      });
    } catch (e) {
      console.error("Agent alert failed:", e.message);
    }
  }
}

// ---------------------------------------------------------------------------
// Conversations — two fixed queries instead of one query per conversation.
// ---------------------------------------------------------------------------
// The list only carries each chat's last message, unread count and how long
// since the customer last wrote (for WhatsApp's 24-hour window). Messages are
// loaded per chat when it is opened, so the list stays fast as history grows.
app.get("/conversations", requireAuth, async (req, res) => {
  try {
    const [rows] = await db.execute(`
      SELECT c.phone, c.status, c.lang, c.assigned_to, c.customer_name, c.notes, c.tags,
             c.last_seen, c.created_at,
             lm.message AS last_message, lm.sender AS last_sender, lm.media_type AS last_media,
             lm.created_at AS last_time,
             (SELECT COUNT(*) FROM messages u WHERE u.phone = c.phone AND u.sender = 'customer' AND u.id > IFNULL(c.last_read_id, 0)) AS unread,
             TIMESTAMPDIFF(SECOND, (SELECT MAX(lc.created_at) FROM messages lc WHERE lc.phone = c.phone AND lc.sender = 'customer'), NOW()) AS secs_since_customer,
             TIMESTAMPDIFF(SECOND, lm.created_at, NOW()) AS secs_since_last,
             TIMESTAMPDIFF(SECOND, (SELECT MIN(w.created_at) FROM messages w WHERE w.phone = c.phone AND w.sender = 'customer'
               AND w.id > IFNULL((SELECT MAX(a.id) FROM messages a WHERE a.phone = c.phone AND a.sender = 'agent'), 0)), NOW()) AS secs_waiting,
             (SELECT r.rating FROM ratings r WHERE r.phone = c.phone ORDER BY r.id DESC LIMIT 1) AS last_rating,
             (c.rating_requested_at IS NOT NULL) AS awaiting_rating
      FROM conversations c
      LEFT JOIN messages lm ON lm.id = (SELECT MAX(id) FROM messages WHERE phone = c.phone)
      ORDER BY c.last_seen DESC
    `);
    res.json(rows.map(r => ({
      phone:             r.phone,
      status:            r.status,
      lang:              r.lang || "ar",
      assignedTo:        r.assigned_to || null,
      name:              r.customer_name || "",
      notes:             r.notes || "",
      tags:              r.tags || "",
      lastSeen:          r.last_seen,
      lastMessage:       r.last_message || "",
      lastSender:        r.last_sender || null,
      lastMedia:         r.last_media || null,
      lastTime:          r.last_time || r.last_seen,
      unread:            Number(r.unread) || 0,
      secsSinceCustomer: r.secs_since_customer == null ? null : Number(r.secs_since_customer),
      secsSinceLast:     r.secs_since_last == null ? null : Number(r.secs_since_last),
      secsWaiting:       r.secs_waiting == null ? null : Number(r.secs_waiting),
      lastRating:        r.last_rating == null ? null : Number(r.last_rating),
      awaitingRating:    Number(r.awaiting_rating) === 1
    })));
  } catch (err) {
    console.error("Conversations error:", err.message);
    res.status(500).json({ error: "Failed to load conversations" });
  }
});

// Full message history for one chat (latest 500).
app.get("/conversations/messages", requireAuth, async (req, res) => {
  const phone = String(req.query.phone || "");
  if (!phone) return res.status(400).json({ error: "Missing phone" });
  try {
    const [rows] = await db.execute(
      "SELECT * FROM (SELECT id, sender, message, media_url, media_type, agent_name, created_at FROM messages WHERE phone = ? ORDER BY id DESC LIMIT 500) t ORDER BY id ASC",
      [phone]
    );
    res.json(rows.map(m => ({
      id:        m.id,
      from:      m.sender,
      message:   m.message,
      time:      m.created_at,
      hasMedia:  !!m.media_url,
      mediaType: m.media_type,
      agentName: m.agent_name || null
    })));
  } catch (err) {
    console.error("Messages error:", err.message);
    res.status(500).json({ error: "Failed to load messages" });
  }
});

// Mark everything in a chat as read (clears the unread badge for everyone).
app.post("/conversations/read", requireAuth, async (req, res) => {
  const phone = String((req.body && req.body.number) || "");
  if (!phone) return res.status(400).json({ error: "Missing conversation" });
  try {
    await db.execute(
      "UPDATE conversations SET last_read_id = (SELECT IFNULL(MAX(id), 0) FROM messages WHERE phone = ?) WHERE phone = ?",
      [phone, phone]
    );
    res.json({ success: true });
  } catch (err) {
    console.error("Read error:", err.message);
    res.status(500).json({ error: "Failed to update" });
  }
});

// Customer name, internal notes and tags (never sent to the customer).
app.post("/conversations/update", requireAuth, async (req, res) => {
  const b = req.body || {};
  const phone = String(b.number || "");
  if (!phone) return res.status(400).json({ error: "Missing conversation" });
  const sets = [], vals = [];
  if (b.name !== undefined)  { sets.push("customer_name = ?"); vals.push(String(b.name).trim().slice(0, 100) || null); }
  if (b.notes !== undefined) { sets.push("notes = ?");         vals.push(String(b.notes).slice(0, 5000) || null); }
  if (b.tags !== undefined)  {
    const tags = String(b.tags).split(",").map(t => t.trim()).filter(Boolean).slice(0, 10).join(",").slice(0, 255);
    sets.push("tags = ?"); vals.push(tags || null);
  }
  if (!sets.length) return res.status(400).json({ error: "Nothing to update" });
  try {
    vals.push(phone);
    await db.execute("UPDATE conversations SET " + sets.join(", ") + " WHERE phone = ?", vals);
    broadcast();
    res.json({ success: true });
  } catch (err) {
    console.error("Update error:", err.message);
    res.status(500).json({ error: "Failed to save" });
  }
});

// Assign a chat to an agent (username), or unassign with null.
app.post("/assign", requireAuth, async (req, res) => {
  const phone = String((req.body && req.body.number) || "");
  const who = req.body && req.body.username ? String(req.body.username) : null;
  if (!phone) return res.status(400).json({ error: "Missing conversation" });
  try {
    if (who && who !== "admin") {
      const [rows] = await db.execute("SELECT id FROM agents WHERE username = ? AND active = 1", [who]);
      if (!rows.length) return res.status(400).json({ error: "Unknown agent" });
    }
    await db.execute("UPDATE conversations SET assigned_to = ? WHERE phone = ?", [who, phone]);
    await logEvent(phone, "assigned", req.agent.username, who || "-");
    broadcast();
    res.json({ success: true });
  } catch (err) {
    console.error("Assign error:", err.message);
    res.status(500).json({ error: "Failed to assign" });
  }
});

// ---------------------------------------------------------------------------
// Outgoing attachments (contracts, etc.)
// ---------------------------------------------------------------------------
const ALLOWED_UPLOAD_TYPES = [
  "application/pdf", "image/jpeg", "image/png",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
];

app.post("/upload", requireAuth, async (req, res) => {
  const { filename, mime, dataBase64 } = req.body || {};
  if (!filename || !mime || !dataBase64) return res.status(400).json({ error: "Missing file data" });
  if (!ALLOWED_UPLOAD_TYPES.includes(mime)) return res.status(400).json({ error: "Unsupported file type (PDF, Word, JPG, PNG only)" });
  const buf = Buffer.from(dataBase64, "base64");
  if (!buf.length || buf.length > 4 * 1024 * 1024) return res.status(400).json({ error: "File must be under 4MB" });
  const safeName = String(filename).replace(/[^\w.\-]/g, "_").slice(-100);
  const id = crypto.randomBytes(16).toString("hex");
  try {
    await db.execute("INSERT INTO attachments (id, filename, mime, data) VALUES (?, ?, ?, ?)", [id, safeName, mime, buf]);
    res.json({ success: true, id: id, filename: safeName });
  } catch (err) {
    console.error("Upload error:", err.message);
    res.status(500).json({ error: "Failed to store file" });
  }
});

// Public on purpose — Twilio fetches this with no credentials. The 32-char
// random id is what keeps it private.
app.get("/file/:id", async (req, res) => {
  const id = String(req.params.id || "");
  if (!/^[a-f0-9]{32}$/.test(id)) return res.status(404).send("Not found");
  try {
    const [rows] = await db.execute("SELECT filename, mime, data FROM attachments WHERE id = ?", [id]);
    if (!rows.length) return res.status(404).send("Not found");
    res.set("Content-Type", rows[0].mime);
    res.set("Content-Disposition", "inline; filename=\"" + rows[0].filename + "\"");
    res.send(rows[0].data);
  } catch (err) {
    console.error("File serve error:", err.message);
    res.status(500).send("Error");
  }
});

app.post("/reply", requireAuth, async (req, res) => {
  const { to, message, mediaId } = req.body;
  const phone = cleanPhone(to);
  const text = String(message || "").trim();
  if (!phone) return res.status(400).json({ error: "Invalid phone number" });
  if (!text && !mediaId) return res.status(400).json({ error: "Empty message" });
  if (mediaId && !/^[a-f0-9]{32}$/.test(String(mediaId))) return res.status(400).json({ error: "Invalid attachment" });
  if (mediaId && !PUBLIC_BASE_URL) return res.status(500).json({ error: "PUBLIC_BASE_URL is not set — attachments cannot be sent" });
  const fullNumber = "whatsapp:+" + phone;
  try {
    const payload = { from: fromNumber, to: fullNumber };
    if (text) payload.body = text;
    if (mediaId) payload.mediaUrl = [PUBLIC_BASE_URL + "/file/" + mediaId];
    await client.messages.create(payload);
    await db.execute(
      "INSERT INTO messages (phone, sender, message, agent_name) VALUES (?, 'agent', ?, ?)",
      [fullNumber, (mediaId ? "📎 [file] " : "") + text, req.agent.name]
    );
    // Replying keeps the conversation active ('agent'), marks it read, and
    // assigns it to whoever replied if nobody owns it yet.
    await db.execute(
      "UPDATE conversations SET status = 'agent', last_seen = NOW(), assigned_to = IFNULL(assigned_to, ?), " +
      "last_read_id = (SELECT m.mx FROM (SELECT IFNULL(MAX(id), 0) AS mx FROM messages WHERE phone = ?) m) WHERE phone = ?",
      [req.agent.username, fullNumber, fullNumber]
    );
    broadcast();
    res.json({ success: true });
  } catch (err) {
    console.error("Reply error:", err.message);
    // 63016: outside WhatsApp's 24-hour session window — freeform messages
    // are rejected; a pre-approved template must be used instead.
    if (err.code === 63016) {
      return res.status(400).json({ error: "Cannot send: more than 24h since the customer's last message. Use the Template button instead." });
    }
    res.status(500).json({ error: "Failed to send message" });
  }
});

// ---------------------------------------------------------------------------
// Approved WhatsApp templates. The two SUPPORT_* vars are picked up
// automatically; any others go in EXTRA_TEMPLATES as comma-separated
// "Label|SID" pairs, e.g.
//   EXTRA_TEMPLATES = Provider contract|HXaaa...,Staff notice|HXbbb...
// Only SIDs listed here can ever be sent — the dashboard passes an id, not
// a raw SID, so nobody can send arbitrary templates through your account.
// ---------------------------------------------------------------------------
const SID_RE = /^HX[a-f0-9]{32}$/i;
function listTemplates() {
  const out = [];
  if (SID_RE.test(process.env.SUPPORT_TEMPLATE_SID_AR || "")) {
    out.push({ id: "support_ar", label: "Support (Arabic)", sid: process.env.SUPPORT_TEMPLATE_SID_AR, lang: "ar" });
  }
  if (SID_RE.test(process.env.SUPPORT_TEMPLATE_SID_EN || "")) {
    out.push({ id: "support_en", label: "Support (English)", sid: process.env.SUPPORT_TEMPLATE_SID_EN, lang: "en" });
  }
  (process.env.EXTRA_TEMPLATES || "").split(",").forEach((pair, i) => {
    const parts = pair.split("|");
    if (parts.length !== 2) return;
    const label = parts[0].trim();
    const sid   = parts[1].trim();
    if (!label || !SID_RE.test(sid)) return;
    out.push({ id: "extra_" + i, label: label, sid: sid, lang: null });
  });
  return out;
}

// The dashboard needs the labels, never the SIDs.
app.get("/templates", requireAuth, (req, res) => {
  res.json(listTemplates().map(t => ({ id: t.id, label: t.label })));
});

function resolveTemplate(templateId, language) {
  const all = listTemplates();
  if (templateId) return all.find(t => t.id === templateId) || null;
  const want = language === "ar" ? "support_ar" : "support_en";
  return all.find(t => t.id === want) || null;
}

// Send an approved template — used both for chats outside the 24h window and
// for any template you want to push to a provider or employee.
app.post("/send-template", requireAuth, async (req, res) => {
  const { to, language, templateId } = req.body;
  const phone = cleanPhone(to);
  if (!phone) return res.status(400).json({ error: "Invalid phone number" });
  const tpl = resolveTemplate(templateId, language);
  if (!tpl) return res.status(400).json({ error: "That template is not configured. Add it in Railway under EXTRA_TEMPLATES or SUPPORT_TEMPLATE_SID_AR / _EN." });
  const fullNumber = "whatsapp:+" + phone;
  try {
    await client.messages.create({ from: fromNumber, to: fullNumber, contentSid: tpl.sid });
    await db.execute(
      "INSERT INTO messages (phone, sender, message, agent_name) VALUES (?, 'agent', ?, ?)",
      [fullNumber, "[template sent: " + tpl.label + "]", req.agent.name]
    );
    await db.execute(
      "UPDATE conversations SET status = 'agent', last_seen = NOW(), assigned_to = IFNULL(assigned_to, ?) WHERE phone = ?",
      [req.agent.username, fullNumber]
    );
    broadcast();
    res.json({ success: true });
  } catch (err) {
    console.error("Send-template error:", err.message);
    res.status(500).json({ error: "Failed to send template" });
  }
});

// Start a conversation with a number that has never messaged us. WhatsApp
// only allows this with an approved template, so this reuses the support
// template and creates the conversation row so it appears in the dashboard.
app.post("/start-chat", requireAuth, async (req, res) => {
  const { to, language, templateId } = req.body;
  const phone = cleanPhone(to);
  if (!phone) return res.status(400).json({ error: "Invalid phone number" });
  const lang = language === "en" ? "en" : "ar";
  const tpl = resolveTemplate(templateId, lang);
  if (!tpl) return res.status(400).json({ error: "That template is not configured. Add it in Railway under EXTRA_TEMPLATES or SUPPORT_TEMPLATE_SID_AR / _EN." });
  const fullNumber = "whatsapp:+" + phone;
  try {
    await client.messages.create({ from: fromNumber, to: fullNumber, contentSid: tpl.sid });
    // greeted_at is stamped so the auto-greeting never fires on their reply —
    // we already started the conversation ourselves.
    await db.execute(
      "INSERT INTO conversations (phone, status, lang, greeted_at, last_seen, assigned_to, customer_name) VALUES (?, 'agent', ?, NOW(), NOW(), ?, ?) " +
      "ON DUPLICATE KEY UPDATE status = 'agent', lang = VALUES(lang), greeted_at = NOW(), last_seen = NOW(), " +
      "assigned_to = IFNULL(assigned_to, VALUES(assigned_to)), customer_name = IFNULL(VALUES(customer_name), customer_name)",
      [fullNumber, lang, req.agent.username, String(req.body.name || "").trim().slice(0, 100) || null]
    );
    await db.execute(
      "INSERT INTO messages (phone, sender, message, agent_name) VALUES (?, 'agent', ?, ?)",
      [fullNumber, "[conversation started — " + tpl.label + "]", req.agent.name]
    );
    broadcast();
    res.json({ success: true, phone: fullNumber });
  } catch (err) {
    console.error("Start-chat error:", err.message);
    if (err.code === 63016 || err.code === 21211) {
      return res.status(400).json({ error: "WhatsApp rejected this number. Check it is a valid WhatsApp number with country code." });
    }
    res.status(500).json({ error: "Failed to start the conversation" });
  }
});

// Proxy Twilio media — Twilio media URLs require account auth, so the
// dashboard can't load them directly.
app.get("/media/:id", requireAuth, async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!id) return res.status(400).send("Bad id");
  try {
    const [rows] = await db.execute("SELECT media_url, media_type FROM messages WHERE id = ?", [id]);
    if (!rows.length || !rows[0].media_url) return res.status(404).send("Not found");
    if (!/^https:\/\/api\.twilio\.com\//.test(rows[0].media_url)) return res.status(400).send("Invalid media source");
    const upstream = await fetch(rows[0].media_url, {
      headers: { Authorization: "Basic " + Buffer.from(accountSid + ":" + authToken).toString("base64") }
    });
    if (!upstream.ok) return res.status(502).send("Failed to fetch media");
    res.set("Content-Type", upstream.headers.get("content-type") || rows[0].media_type || "application/octet-stream");
    res.set("Cache-Control", "private, max-age=86400");
    res.send(Buffer.from(await upstream.arrayBuffer()));
  } catch (err) {
    console.error("Media proxy error:", err.message);
    res.status(500).send("Error loading media");
  }
});

const VALID_STATUSES = ["bot", "pending", "agent", "resolved"];
app.post("/status", requireAuth, async (req, res) => {
  const { number, status } = req.body;
  if (!VALID_STATUSES.includes(status)) {
    return res.status(400).json({ error: "Invalid status" });
  }
  try {
    const [before] = await db.execute(
      "SELECT status, lang, TIMESTAMPDIFF(SECOND, (SELECT MAX(created_at) FROM messages WHERE phone = ? AND sender = 'customer'), NOW()) AS secs FROM conversations WHERE phone = ?",
      [number, number]
    );
    if (!before.length) return res.status(404).json({ error: "Conversation not found" });
    await db.execute(
      "UPDATE conversations SET status = ?" + (status !== "resolved" ? ", rating_requested_at = NULL" : "") + " WHERE phone = ?",
      [status, number]
    );
    if (before[0].status !== status) await logEvent(number, status === "resolved" ? "resolved" : "reopened", req.agent.username, status);
    // Ask for a rating when a chat is resolved — only while WhatsApp's 24h
    // window is still open, and only on a real change of state.
    const secs = before[0].secs == null ? null : Number(before[0].secs);
    if (status === "resolved" && before[0].status !== "resolved" && SETTINGS.ratingEnabled && secs != null && secs < 86000) {
      await db.execute("UPDATE conversations SET rating_requested_at = NOW() WHERE phone = ?", [number]);
      await sendBotMessage(number, before[0].lang === "en" ? SETTINGS.ratingAskEn : SETTINGS.ratingAskAr);
    }
    broadcast();
    res.json({ success: true });
  } catch (err) {
    console.error("Status error:", err.message);
    res.status(500).json({ error: "Failed to update status" });
  }
});

// Permanently delete a conversation and its messages. There is no undo, so
// the dashboard asks for confirmation before calling this.
app.post("/delete-chat", requireAuth, requireAdmin, async (req, res) => {
  const { number } = req.body;
  if (!number || typeof number !== "string") {
    return res.status(400).json({ error: "Invalid conversation" });
  }
  try {
    await db.execute("DELETE FROM messages WHERE phone = ?", [number]);
    await db.execute("DELETE FROM conversations WHERE phone = ?", [number]);
    broadcast();
    res.json({ success: true });
  } catch (err) {
    console.error("Delete-chat error:", err.message);
    res.status(500).json({ error: "Failed to delete the conversation" });
  }
});

// Booking lookup. Reads a booking from the main Glamly backend (Laravel) when
// these Railway variables are set:
//   BOOKING_API_URL = https://api.glamlysa.com/api/support/bookings/{id}
//   BOOKING_API_KEY = a long random string the Laravel endpoint checks
// The Laravel side returns JSON for that booking; whatever fields it returns
// are shown in the dashboard. Until then the dashboard says it is not connected.
app.get("/booking/:id", requireAuth, async (req, res) => {
  const id = String(req.params.id || "").trim();
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) return res.status(400).json({ error: "Invalid booking ID" });
  const tpl = process.env.BOOKING_API_URL || "";
  if (!tpl) return res.json({ configured: false });
  try {
    const url = tpl.includes("{id}") ? tpl.replace("{id}", encodeURIComponent(id)) : tpl.replace(/\/$/, "") + "/" + encodeURIComponent(id);
    const upstream = await fetch(url, {
      headers: { "X-API-Key": process.env.BOOKING_API_KEY || "", Accept: "application/json" },
      signal: AbortSignal.timeout(8000)
    });
    if (upstream.status === 404) return res.json({ configured: true, found: false });
    if (!upstream.ok) return res.status(502).json({ error: "Booking service error (" + upstream.status + ")" });
    const data = await upstream.json();
    const booking = data && typeof data === "object" && data.data && typeof data.data === "object" ? data.data : data;
    res.json({ configured: true, found: true, booking: booking });
  } catch (err) {
    console.error("Booking lookup error:", err.message);
    res.status(502).json({ error: "Could not reach the booking service" });
  }
});

// ---------------------------------------------------------------------------
// Who am I / agents (admin manages, everyone can list for assignment)
// ---------------------------------------------------------------------------
app.get("/me", requireAuth, (req, res) => {
  res.json({
    username: req.agent.username, name: req.agent.name, role: req.agent.role,
    bookingLookup: !!process.env.BOOKING_API_URL, customerLookup: !!process.env.CUSTOMER_API_URL,
    slaMinutes: SETTINGS.slaMinutes, openNow: isOpenNow()
  });
});

app.get("/agents", requireAuth, async (req, res) => {
  try {
    const [rows] = await db.execute("SELECT username, name, role, active, created_at FROM agents ORDER BY active DESC, name ASC");
    const list = [{ username: "admin", name: process.env.ADMIN_NAME || "Admin", role: "admin", active: 1, builtIn: true }]
      .concat(rows.map(r => ({ username: r.username, name: r.name, role: r.role, active: r.active ? 1 : 0, createdAt: r.created_at })));
    res.json(list);
  } catch (err) {
    console.error("Agents error:", err.message);
    res.status(500).json({ error: "Failed to load agents" });
  }
});

app.post("/agents", requireAuth, requireAdmin, async (req, res) => {
  const b = req.body || {};
  const username = String(b.username || "").trim().toLowerCase();
  const name = String(b.name || "").trim().slice(0, 100);
  const password = String(b.password || "");
  const role = b.role === "admin" ? "admin" : "agent";
  if (!/^[a-z0-9._-]{3,30}$/.test(username) || username === "admin") return res.status(400).json({ error: "Username: 3-30 letters/numbers, no spaces" });
  if (!name) return res.status(400).json({ error: "Name is required" });
  if (password.length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" });
  try {
    await db.execute("INSERT INTO agents (username, name, password_hash, role) VALUES (?, ?, ?, ?)", [username, name, hashPassword(password), role]);
    res.json({ success: true });
  } catch (err) {
    if (err.code === "ER_DUP_ENTRY") return res.status(400).json({ error: "That username is taken" });
    console.error("Create agent error:", err.message);
    res.status(500).json({ error: "Failed to create agent" });
  }
});

// Update name, role, password or active flag. Deactivating signs her out.
app.post("/agents/update", requireAuth, requireAdmin, async (req, res) => {
  const b = req.body || {};
  const username = String(b.username || "").trim().toLowerCase();
  if (!username || username === "admin") return res.status(400).json({ error: "Invalid agent" });
  const sets = [], vals = [];
  if (b.name !== undefined)     { const n = String(b.name).trim().slice(0, 100); if (!n) return res.status(400).json({ error: "Name is required" }); sets.push("name = ?"); vals.push(n); }
  if (b.role !== undefined)     { sets.push("role = ?"); vals.push(b.role === "admin" ? "admin" : "agent"); }
  if (b.active !== undefined)   { sets.push("active = ?"); vals.push(b.active ? 1 : 0); }
  if (b.password !== undefined) { if (String(b.password).length < 8) return res.status(400).json({ error: "Password must be at least 8 characters" }); sets.push("password_hash = ?"); vals.push(hashPassword(b.password)); }
  if (!sets.length) return res.status(400).json({ error: "Nothing to update" });
  try {
    vals.push(username);
    const [r] = await db.execute("UPDATE agents SET " + sets.join(", ") + " WHERE username = ?", vals);
    if (!r.affectedRows) return res.status(404).json({ error: "Agent not found" });
    if (b.active === false || b.active === 0) await db.execute("UPDATE conversations SET assigned_to = NULL WHERE assigned_to = ?", [username]);
    broadcast();
    res.json({ success: true });
  } catch (err) {
    console.error("Update agent error:", err.message);
    res.status(500).json({ error: "Failed to update agent" });
  }
});

// ---------------------------------------------------------------------------
// Quick replies — any agent can add; the creator or an admin can delete.
// ---------------------------------------------------------------------------
app.get("/quick-replies", requireAuth, async (req, res) => {
  try {
    const [rows] = await db.execute("SELECT id, lang, title, body, created_by FROM quick_replies ORDER BY lang, title");
    res.json(rows.map(r => ({ id: r.id, lang: r.lang, title: r.title, body: r.body, createdBy: r.created_by })));
  } catch (err) {
    console.error("Quick replies error:", err.message);
    res.status(500).json({ error: "Failed to load quick replies" });
  }
});

app.post("/quick-replies", requireAuth, async (req, res) => {
  const b = req.body || {};
  const lang = b.lang === "en" ? "en" : "ar";
  const title = String(b.title || "").trim().slice(0, 100);
  const body = String(b.body || "").trim().slice(0, 1500);
  if (!title || !body) return res.status(400).json({ error: "Title and text are required" });
  try {
    if (b.id) {
      const [r] = await db.execute(
        "UPDATE quick_replies SET lang = ?, title = ?, body = ? WHERE id = ? AND (created_by = ? OR ? = 'admin')",
        [lang, title, body, Number(b.id), req.agent.username, req.agent.role]
      );
      if (!r.affectedRows) return res.status(403).json({ error: "You can only edit your own replies" });
    } else {
      await db.execute("INSERT INTO quick_replies (lang, title, body, created_by) VALUES (?, ?, ?, ?)", [lang, title, body, req.agent.username]);
    }
    res.json({ success: true });
  } catch (err) {
    console.error("Save quick reply error:", err.message);
    res.status(500).json({ error: "Failed to save" });
  }
});

app.post("/quick-replies/delete", requireAuth, async (req, res) => {
  const id = Number((req.body && req.body.id) || 0);
  if (!id) return res.status(400).json({ error: "Invalid reply" });
  try {
    const [r] = await db.execute(
      "DELETE FROM quick_replies WHERE id = ? AND (created_by = ? OR ? = 'admin')",
      [id, req.agent.username, req.agent.role]
    );
    if (!r.affectedRows) return res.status(403).json({ error: "You can only delete your own replies" });
    res.json({ success: true });
  } catch (err) {
    console.error("Delete quick reply error:", err.message);
    res.status(500).json({ error: "Failed to delete" });
  }
});

// ---------------------------------------------------------------------------
// Settings (everyone can read, admins can change)
// ---------------------------------------------------------------------------
app.get("/settings", requireAuth, (req, res) => {
  res.json(Object.assign({}, SETTINGS, { openNow: isOpenNow() }));
});

app.post("/settings", requireAuth, requireAdmin, async (req, res) => {
  const clean = cleanSettings(req.body);
  if (!Object.keys(clean).length) return res.status(400).json({ error: "Nothing to save" });
  try {
    for (const k of Object.keys(clean)) {
      await db.execute("INSERT INTO settings (k, v) VALUES (?, ?) ON DUPLICATE KEY UPDATE v = VALUES(v)", [k, JSON.stringify(clean[k])]);
    }
    await loadSettings();
    broadcast();
    res.json(Object.assign({}, SETTINGS, { openNow: isOpenNow() }));
  } catch (err) {
    console.error("Settings error:", err.message);
    res.status(500).json({ error: "Failed to save settings" });
  }
});

// ---------------------------------------------------------------------------
// Search across every message, not only the last one.
// ---------------------------------------------------------------------------
app.get("/search", requireAuth, async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 100);
  if (q.length < 2) return res.json([]);
  const like = "%" + q.replace(/[\\%_]/g, c => "\\" + c) + "%";
  try {
    const [rows] = await db.execute(
      "SELECT phone, message, created_at FROM messages WHERE message LIKE ? ORDER BY id DESC LIMIT 300",
      [like]
    );
    const seen = new Map();
    for (const r of rows) {
      if (!seen.has(r.phone)) seen.set(r.phone, { phone: r.phone, snippet: String(r.message).slice(0, 160), time: r.created_at, hits: 0 });
      seen.get(r.phone).hits++;
    }
    res.json([...seen.values()].slice(0, 50));
  } catch (err) {
    console.error("Search error:", err.message);
    res.status(500).json({ error: "Search failed" });
  }
});

// ---------------------------------------------------------------------------
// Customer profile from the Glamly app (Laravel), looked up by phone number:
//   CUSTOMER_API_URL = https://api.glamlysa.com/api/support/customers/{phone}
//   (uses the same BOOKING_API_KEY header). {phone} is digits only, e.g. 9665XXXXXXXX
// ---------------------------------------------------------------------------
app.get("/customer", requireAuth, async (req, res) => {
  const digits = String(req.query.phone || "").replace(/\D/g, "");
  if (!/^\d{8,15}$/.test(digits)) return res.status(400).json({ error: "Invalid phone" });
  const tpl = process.env.CUSTOMER_API_URL || "";
  if (!tpl) return res.json({ configured: false });
  try {
    const url = tpl.includes("{phone}") ? tpl.replace("{phone}", digits) : tpl.replace(/\/$/, "") + "/" + digits;
    const upstream = await fetch(url, {
      headers: { "X-API-Key": process.env.BOOKING_API_KEY || "", Accept: "application/json" },
      signal: AbortSignal.timeout(8000)
    });
    if (upstream.status === 404) return res.json({ configured: true, found: false });
    if (!upstream.ok) return res.status(502).json({ error: "Customer service error (" + upstream.status + ")" });
    const data = await upstream.json();
    const customer = data && typeof data === "object" && data.data && typeof data.data === "object" ? data.data : data;
    res.json({ configured: true, found: true, customer: customer });
  } catch (err) {
    console.error("Customer lookup error:", err.message);
    res.status(502).json({ error: "Could not reach the customer service" });
  }
});

// ---------------------------------------------------------------------------
// Reports: volume, first-response time, resolutions and ratings per agent.
// ---------------------------------------------------------------------------
const riyadhDay = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Riyadh", year: "numeric", month: "2-digit", day: "2-digit" });
function median(arr) { if (!arr.length) return null; const s = arr.slice().sort((a, b) => a - b); const m = Math.floor(s.length / 2); return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2); }
function avg(arr) { return arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : null; }

app.get("/stats", requireAuth, async (req, res) => {
  const days = [1, 7, 30, 90].includes(Number(req.query.days)) ? Number(req.query.days) : 7;
  try {
    const [[{ since }]] = await db.execute("SELECT NOW() - INTERVAL " + days + " DAY AS since");
    const [msgs] = await db.execute(
      "SELECT phone, sender, agent_name, created_at FROM messages WHERE created_at >= ? ORDER BY phone, id LIMIT 100000", [since]);
    const [convNew] = await db.execute("SELECT created_at FROM conversations WHERE created_at >= ?", [since]);
    const [events] = await db.execute("SELECT type, agent, phone, created_at FROM conversation_events WHERE created_at >= ?", [since]);
    const [ratings] = await db.execute("SELECT rating, agent, created_at FROM ratings WHERE created_at >= ?", [since]);
    const [agentRows] = await db.execute("SELECT username, name FROM agents");
    const [[open]] = await db.execute(
      "SELECT SUM(status = 'pending') AS waiting, SUM(status IN ('pending','agent')) AS open_chats, " +
      "SUM(status = 'pending' AND TIMESTAMPDIFF(MINUTE, (SELECT MAX(created_at) FROM messages m WHERE m.phone = c.phone AND m.sender = 'customer'), NOW()) >= ?) AS overdue " +
      "FROM conversations c", [SETTINGS.slaMinutes]);

    const nameOf = { admin: process.env.ADMIN_NAME || "Admin" };
    agentRows.forEach(a => { nameOf[a.username] = a.name; });
    const agents = {};
    const A = name => (agents[name] = agents[name] || { name, replies: 0, chats: new Set(), responses: [], resolved: 0, ratings: [] });

    // Day buckets (Riyadh time), oldest first.
    const byDay = {};
    for (let i = days - 1; i >= 0; i--) {
      const d = riyadhDay.format(new Date(Date.now() - i * 86400000));
      byDay[d] = { day: d, newChats: 0, customerMsgs: 0, replies: 0, resolved: 0 };
    }
    const bucket = t => byDay[riyadhDay.format(new Date(t))];

    // First-response time: from the first customer message that is waiting
    // for an answer, to the next agent reply in the same chat.
    const responses = [];
    let curPhone = null, waitingSince = null;
    for (const m of msgs) {
      if (m.phone !== curPhone) { curPhone = m.phone; waitingSince = null; }
      const t = new Date(m.created_at).getTime();
      const b = bucket(m.created_at);
      if (m.sender === "customer") {
        if (b) b.customerMsgs++;
        if (waitingSince == null) waitingSince = t;
      } else if (m.sender === "agent") {
        if (b) b.replies++;
        const who = m.agent_name || "";
        const a = A(who); a.replies++; a.chats.add(m.phone);
        if (waitingSince != null) {
          const secs = Math.max(0, Math.round((t - waitingSince) / 1000));
          responses.push(secs); a.responses.push(secs);
          waitingSince = null;
        }
      }
    }
    convNew.forEach(c => { const b = bucket(c.created_at); if (b) b.newChats++; });
    let resolvedTotal = 0;
    events.forEach(e => {
      if (e.type !== "resolved") return;
      resolvedTotal++;
      const b = bucket(e.created_at); if (b) b.resolved++;
      if (e.agent) A(nameOf[e.agent] || e.agent).resolved++;
    });
    const dist = [0, 0, 0, 0, 0];
    ratings.forEach(r => { dist[r.rating - 1]++; if (r.agent) A(nameOf[r.agent] || r.agent).ratings.push(r.rating); });
    const ratingAvg = ratings.length ? Math.round(ratings.reduce((s, r) => s + r.rating, 0) / ratings.length * 10) / 10 : null;

    res.json({
      days,
      totals: {
        newChats: convNew.length,
        customerMsgs: msgs.filter(m => m.sender === "customer").length,
        replies: msgs.filter(m => m.sender === "agent").length,
        resolved: resolvedTotal,
        avgFirstResponse: avg(responses),
        medianFirstResponse: median(responses),
        ratingAvg, ratingCount: ratings.length, ratingDist: dist,
        waiting: Number(open.waiting) || 0, open: Number(open.open_chats) || 0, overdue: Number(open.overdue) || 0
      },
      daily: Object.values(byDay),
      agents: Object.values(agents).map(a => ({
        name: a.name, replies: a.replies, chats: a.chats.size, resolved: a.resolved,
        avgFirstResponse: avg(a.responses), medianFirstResponse: median(a.responses),
        ratingAvg: a.ratings.length ? Math.round(a.ratings.reduce((x, y) => x + y, 0) / a.ratings.length * 10) / 10 : null,
        ratingCount: a.ratings.length
      })).sort((x, y) => y.replies - x.replies)
    });
  } catch (err) {
    console.error("Stats error:", err.message);
    res.status(500).json({ error: "Failed to build report" });
  }
});

// support.glamlysa.com (or any host starting with "support.") opens the
// dashboard directly; other hosts' home page goes to the main website.
app.get("/", (req, res) => {
  const host = String(req.hostname || "");
  if (/^support\./i.test(host) || /^dashboard\./i.test(host)) return res.redirect(302, "/dashboard");
  res.redirect(302, process.env.HOME_REDIRECT_URL || "https://glamlysa.com");
});

// ---------------------------------------------------------------------------
// Gifts — both endpoints require the API key so strangers can't send
// WhatsApp messages on your Twilio account.
// ---------------------------------------------------------------------------
function validateGiftInput(body) {
  const senderName  = String(body.senderName || "").trim();
  const serviceName = String(body.serviceName || "").trim();
  const salonName   = String(body.salonName || "").trim();
  const phone       = cleanPhone(body.recipientPhone);
  if (!phone) return { error: "Invalid recipient phone number" };
  if (!senderName || senderName.length > 100)   return { error: "Invalid sender name" };
  if (!serviceName || serviceName.length > 200) return { error: "Invalid service name" };
  if (!salonName || salonName.length > 200)     return { error: "Invalid salon name" };
  return { senderName, serviceName, salonName, phone };
}

app.post("/send-gift", requireApiKey, async (req, res) => {
  const input = validateGiftInput(req.body);
  if (input.error) return res.status(400).json({ error: input.error });
  const templateSid = req.body.language === "ar" ? process.env.TEMPLATE_SID_AR : process.env.TEMPLATE_SID_EN;
  if (!templateSid) return res.status(500).json({ error: "Template SID not configured" });
  try {
    await client.messages.create({
      from:             fromNumber,
      to:               "whatsapp:+" + input.phone,
      contentSid:       templateSid,
      contentVariables: JSON.stringify({ "1": input.senderName, "2": input.serviceName, "3": input.salonName })
    });
    res.json({ success: true });
  } catch (err) {
    console.error("Send-gift error:", err.message);
    res.status(500).json({ error: "Failed to send gift message" });
  }
});

app.post("/create-gift", requireApiKey, async (req, res) => {
  const input = validateGiftInput(req.body);
  if (input.error) return res.status(400).json({ error: input.error });
  const templateSid = req.body.language === "ar" ? process.env.TEMPLATE_SID_AR : process.env.TEMPLATE_SID_EN;
  if (!templateSid) return res.status(500).json({ error: "Template SID not configured" });
  try {
    // Retry on the (rare) duplicate-code collision.
    let giftCode = null;
    for (let attempt = 0; attempt < 5 && !giftCode; attempt++) {
      const candidate = makeGiftCode();
      try {
        await db.execute(
          "INSERT INTO gifts (gift_code, sender_name, recipient_phone, service_name, salon_name) VALUES (?, ?, ?, ?, ?)",
          [candidate, input.senderName, input.phone, input.serviceName, input.salonName]
        );
        giftCode = candidate;
      } catch (insertErr) {
        if (insertErr.code !== "ER_DUP_ENTRY") throw insertErr;
      }
    }
    if (!giftCode) throw new Error("Could not generate a unique gift code");

    // The link points at this gift's personal page.
    const giftLink = GIFT_BASE_URL + "/gift/" + giftCode;

    await client.messages.create({
      from:             fromNumber,
      to:               "whatsapp:+" + input.phone,
      contentSid:       templateSid,
      contentVariables: JSON.stringify({
        "1": input.senderName,
        "2": input.serviceName,
        "3": input.salonName,
        "4": giftLink
      })
    });
    res.json({ success: true, giftCode: giftCode, giftLink: giftLink });
  } catch (err) {
    console.error("Create-gift error:", err.message);
    res.status(500).json({ error: "Failed to create gift" });
  }
});

// Generic landing page (no code) — deep-links into the app or shows store links.
app.get("/gift", (req, res) => {
  const appleUrl  = process.env.APPLE_STORE_URL || "https://apps.apple.com";
  const googleUrl = process.env.GOOGLE_PLAY_URL || "https://play.google.com";
  const lines = [];
  lines.push("<!DOCTYPE html>");
  lines.push("<html lang=\"ar\" dir=\"rtl\">");
  lines.push("<head>");
  lines.push("<meta charset=\"UTF-8\">");
  lines.push("<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\">");
  lines.push("<title>Glamly - your gift</title>");
  lines.push("<link href=\"https://fonts.googleapis.com/css2?family=Noto+Naskh+Arabic:wght@400;700&display=swap\" rel=\"stylesheet\">");
  lines.push("<style>");
  lines.push("*{margin:0;padding:0;box-sizing:border-box}");
  lines.push("body{font-family:'Noto Naskh Arabic',sans-serif;background:#0F0A28;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}");
  lines.push(".card{background:#1E1040;border-radius:24px;padding:36px 28px;max-width:380px;width:100%;text-align:center}");
  lines.push(".brand{color:#E8DEFF;font-size:24px;font-weight:700;letter-spacing:4px;font-family:sans-serif}");
  lines.push(".tagline{color:#C8A84B;font-size:11px;font-family:sans-serif;margin-bottom:24px}");
  lines.push(".spinner{width:36px;height:36px;border:3px solid #3D2580;border-top-color:#C8A84B;border-radius:50%;margin:20px auto;animation:spin 1s linear infinite}");
  lines.push("@keyframes spin{to{transform:rotate(360deg)}}");
  lines.push("h1{color:#FFFFFF;font-size:20px;margin-bottom:10px;line-height:1.5}");
  lines.push("p{color:#9F7FEA;font-size:14px;margin-bottom:24px;line-height:1.7}");
  lines.push(".btn{display:block;width:100%;padding:16px;border-radius:14px;font-size:16px;font-weight:700;text-decoration:none;margin-bottom:12px;font-family:'Noto Naskh Arabic',sans-serif}");
  lines.push(".btn-apple{background:#FFFFFF;color:#000000}");
  lines.push(".btn-android{background:#1D9E75;color:#FFFFFF}");
  lines.push(".footer{color:#3D2870;font-size:11px;margin-top:20px;font-family:sans-serif}");
  lines.push(".hidden{display:none}");
  lines.push("</style>");
  lines.push("</head>");
  lines.push("<body>");
  lines.push("<div class=\"card\">");
  lines.push("  <div class=\"brand\">GLAMLY</div>");
  lines.push("  <div class=\"tagline\">جمالك بكل سهولة</div>");
  lines.push("  <div id=\"loading\">");
  lines.push("    <div class=\"spinner\"></div>");
  lines.push("    <p>جاري فتح هديتك في التطبيق</p>");
  lines.push("  </div>");
  lines.push("  <div id=\"fallback\" class=\"hidden\">");
  lines.push("    <h1>هديتك بانتظارك في التطبيق</h1>");
  lines.push("    <p>يبدو ان التطبيق غير مثبت لديك. حملي Glamly الان لعرض هديتك:</p>");
  lines.push("    <a href=\"" + escapeHtml(appleUrl) + "\" class=\"btn btn-apple\">App Store</a>");
  lines.push("    <a href=\"" + escapeHtml(googleUrl) + "\" class=\"btn btn-android\">Google Play</a>");
  lines.push("  </div>");
  lines.push("  <div class=\"footer\">Glamly</div>");
  lines.push("</div>");
  lines.push("<script>");
  lines.push("var appOpened = false;");
  lines.push("window.addEventListener('blur', function(){ appOpened = true; });");
  lines.push("document.addEventListener('visibilitychange', function(){ if(document.hidden) appOpened = true; });");
  lines.push("var code = new URLSearchParams(window.location.search).get('code');");
  lines.push("if(code){");
  lines.push("  window.location.href = 'glamly://gift/' + code;");
  lines.push("  setTimeout(function(){");
  lines.push("    if(!appOpened){");
  lines.push("      document.getElementById('loading').classList.add('hidden');");
  lines.push("      document.getElementById('fallback').classList.remove('hidden');");
  lines.push("    }");
  lines.push("  }, 1500);");
  lines.push("} else {");
  lines.push("  document.getElementById('loading').classList.add('hidden');");
  lines.push("  document.getElementById('fallback').classList.remove('hidden');");
  lines.push("}");
  lines.push("</script>");
  lines.push("</body>");
  lines.push("</html>");
  res.send(lines.join("\n"));
});

app.get("/gift/:code", async (req, res) => {
  const code = String(req.params.code || "");
  if (!/^[A-Za-z0-9]{4,20}$/.test(code)) {
    return res.status(404).send("Not found");
  }
  try {
    const [rows] = await db.execute(
      "SELECT * FROM gifts WHERE gift_code = ?",
      [code]
    );
    if (rows.length === 0) {
      return res.send([
        "<!DOCTYPE html><html><head><meta charset=\"UTF-8\">",
        "<style>body{background:#0F0A28;color:#E8DEFF;font-family:sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;text-align:center}</style>",
        "</head><body><h2>هذه الهدية غير موجودة</h2></body></html>"
      ].join("\n"));
    }
    const gift = rows[0];
    const appleUrl  = process.env.APPLE_STORE_URL || "https://apps.apple.com";
    const googleUrl = process.env.GOOGLE_PLAY_URL || "https://play.google.com";
    // All user-supplied values are escaped — sender/service/salon names come
    // from API input and would otherwise be stored XSS on a public page.
    const senderName  = escapeHtml(gift.sender_name);
    const serviceName = escapeHtml(gift.service_name);
    const salonName   = escapeHtml(gift.salon_name);
    const giftCodeSafe = escapeHtml(gift.gift_code);
    const html = [
      "<!DOCTYPE html>",
      "<html lang=\"ar\" dir=\"rtl\">",
      "<head>",
      "<meta charset=\"UTF-8\">",
      "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0\">",
      "<title>Glamly - your gift</title>",
      "<link href=\"https://fonts.googleapis.com/css2?family=Noto+Naskh+Arabic:wght@400;700&display=swap\" rel=\"stylesheet\">",
      "<style>",
      "*{margin:0;padding:0;box-sizing:border-box}",
      "body{font-family:'Noto Naskh Arabic',sans-serif;background:#0F0A28;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}",
      ".card{background:#1E1040;border-radius:24px;padding:36px 28px;max-width:380px;width:100%;text-align:center}",
      ".brand{color:#E8DEFF;font-size:24px;font-weight:700;letter-spacing:4px;font-family:sans-serif}",
      ".tagline{color:#C8A84B;font-size:11px;font-family:sans-serif;margin-bottom:24px}",
      ".from{color:#9F7FEA;font-size:14px;margin-bottom:6px}",
      ".from span{color:#C8A84B;font-weight:700}",
      "h1{color:#FFFFFF;font-size:22px;margin-bottom:20px;line-height:1.5}",
      ".divider{width:80%;height:1px;background:#2D1B6E;margin:20px auto}",
      ".detail-box{background:#2D1B6E;border-radius:14px;padding:16px;margin-bottom:20px;text-align:right}",
      ".detail-row{display:flex;align-items:center;justify-content:space-between;padding:8px 0;border-bottom:1px solid #3D2580}",
      ".detail-row:last-child{border-bottom:none}",
      ".detail-label{color:#9F7FEA;font-size:13px}",
      ".detail-value{color:#E8DEFF;font-size:14px;font-weight:600}",
      ".btn{display:flex;align-items:center;justify-content:center;gap:10px;width:100%;padding:16px;border-radius:14px;font-size:16px;font-weight:700;text-decoration:none;margin-bottom:12px;font-family:'Noto Naskh Arabic',sans-serif;cursor:pointer;border:none}",
      ".btn-main{background:#C8A84B;color:#0F0A28}",
      ".btn-apple{background:#FFFFFF;color:#000000;font-size:14px}",
      ".btn-android{background:#1D9E75;color:#FFFFFF;font-size:14px}",
      ".status{display:inline-block;padding:4px 14px;border-radius:20px;font-size:12px;margin-bottom:16px}",
      ".status.pending{background:#C8A84B22;color:#C8A84B;border:1px solid #C8A84B}",
      ".status.used{background:#1D9E7522;color:#1D9E75;border:1px solid #1D9E75}",
      ".footer{color:#3D2870;font-size:11px;margin-top:20px;font-family:sans-serif}",
      ".divider-text{color:#534AB7;font-size:12px;margin-bottom:12px}",
      "</style>",
      "</head>",
      "<body>",
      "<div class=\"card\">",
      "  <div class=\"brand\">GLAMLY</div>",
      "  <div class=\"tagline\">جمالك بكل سهولة</div>",
      "  <div class=\"from\">أهدتك <span>" + senderName + "</span> هدية مميزة</div>",
      "  <h1>تجربة تجميل بانتظارك</h1>",
      "  <span class=\"status " + (gift.status === "used" ? "used" : "pending") + "\">" + (gift.status === "used" ? "تم الاستخدام" : "لم تستخدم بعد") + "</span>",
      "  <div class=\"divider\"></div>",
      "  <div class=\"detail-box\">",
      "    <div class=\"detail-row\"><span class=\"detail-value\">" + serviceName + "</span><span class=\"detail-label\">الخدمة</span></div>",
      "    <div class=\"detail-row\"><span class=\"detail-value\">" + salonName + "</span><span class=\"detail-label\">المكان</span></div>",
      "    <div class=\"detail-row\"><span class=\"detail-value\">" + new Date(gift.created_at).toLocaleDateString("ar-SA") + "</span><span class=\"detail-label\">تاريخ الهدية</span></div>",
      "  </div>",
      "  <a href=\"glamly://gift/" + giftCodeSafe + "\" class=\"btn btn-main\">احجزي موعدك الآن</a>",
      "  <div class=\"divider-text\">اذا لم يكن التطبيق مثبتا لديك، حملي من هنا:</div>",
      "  <a href=\"" + escapeHtml(appleUrl) + "\" class=\"btn btn-apple\">App Store</a>",
      "  <a href=\"" + escapeHtml(googleUrl) + "\" class=\"btn btn-android\">Google Play</a>",
      "  <div class=\"footer\">Glamly</div>",
      "</div>",
      "</body>",
      "</html>"
    ].join("\n");
    res.send(html);
  } catch (err) {
    console.error("Gift page error:", err.message);
    res.status(500).send("Error loading gift");
  }
});

// ---------------------------------------------------------------------------
// Dashboard page — lives in dashboard.html next to this file.
// ---------------------------------------------------------------------------
const DASHBOARD_FILE = path.join(__dirname, "dashboard.html");
app.get("/dashboard", (req, res) => {
  res.set("Cache-Control", "no-cache");
  res.set("X-Frame-Options", "DENY");
  res.sendFile(DASHBOARD_FILE, err => {
    if (err) {
      console.error("dashboard.html missing:", err.message);
      if (!res.headersSent) res.status(500).send("dashboard.html is missing — upload it next to index.js");
    }
  });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log("Glamly webhook running on port " + PORT));
// v6.0 — reports, business hours, ratings, full-text search, customer lookup, overdue flags
