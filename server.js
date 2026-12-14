import express from 'express';
import makeWASocket, {
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';
import pino from 'pino';
import cron from 'node-cron';
import OpenAI from 'openai';
import dotenv from 'dotenv';
import QRCode from 'qrcode';
import fs from 'fs';
import basicAuth from 'express-basic-auth';

dotenv.config();

// ==========================================
// 1. CONFIGURATION
// ==========================================
const app = express();
const PORT = process.env.PORT || 8080;
const AUTH_DIR = 'session_auth';
const REMINDER_FILE = 'reminders.json';

const DASHBOARD_USER = process.env.DASHBOARD_USER || 'admin';
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD || 'admin123';

const openai = process.env.OPENAI_API_KEY
    ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
    : null;

app.use(express.json({ limit: '20kb' }));

// Basic Auth Security Lock
app.use(basicAuth({
    users: { [DASHBOARD_USER]: DASHBOARD_PASSWORD },
    challenge: true
}));

// ==========================================
// 2. STATE MANAGEMENT
// ==========================================
let sock = null;
let currentQR = '';
let connectionState = 'initializing'; // 'initializing' | 'waiting_auth' | 'connected'
let lastLog = 'Starting server engine...';
let activeGeneration = 0;
let isSchedulerRunning = false;
const processedMessages = new Set();
const senderCooldown = new Map();
let reminderQueue = [];

if (fs.existsSync(REMINDER_FILE)) {
    try {
        reminderQueue = JSON.parse(fs.readFileSync(REMINDER_FILE, 'utf8'));
    } catch (err) {
        console.error('Reminder file load error:', err.message);
        reminderQueue = [];
    }
}

function saveReminders() {
    const tempFile = `${REMINDER_FILE}.tmp`;
    fs.writeFileSync(tempFile, JSON.stringify(reminderQueue, null, 2));
    fs.renameSync(tempFile, REMINDER_FILE);
}

function updateLog(message) {
    lastLog = message;
    console.log(`[APP] ${message}`);
}

// ==========================================
// 3. SECURED DASHBOARD UI (QR + PAIR CODE)
// ==========================================
app.get('/', (req, res) => {
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
<title>WhatsApp AI Assistant</title>
<style>
* { box-sizing: border-box; margin: 0; padding: 0; }
body {
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
    background: #0f172a;
    color: #f8fafc;
    padding: 20px;
    min-height: 100vh;
    display: flex;
    justify-content: center;
    align-items: center;
}
.container {
    width: 100%;
    max-width: 440px;
    background: #1e293b;
    border: 1px solid #334155;
    border-radius: 16px;
    padding: 24px;
    text-align: center;
    box-shadow: 0 10px 25px rgba(0,0,0,0.4);
}
h1 { color: #38bdf8; font-size: 22px; margin-bottom: 15px; }
.badge {
    display: inline-block;
    padding: 6px 14px;
    border-radius: 30px;
    font-size: 12px;
    font-weight: bold;
    margin-bottom: 20px;
    text-transform: uppercase;
}
.connected { background: #065f46; color: #34d399; }
.waiting_auth { background: #1e3a8a; color: #60a5fa; }
.initializing { background: #78350f; color: #fbbf24; }
.tabs { display: flex; gap: 8px; margin-bottom: 15px; }
.tab-btn {
    flex: 1; padding: 12px; background: #0f172a; border: 1px solid #334155;
    color: #94a3b8; border-radius: 8px; font-weight: 600; cursor: pointer;
}
.tab-btn.active { background: #38bdf8; color: #0f172a; border-color: #38bdf8; }
.tab-content { display: none; text-align: center; }
.tab-content.active { display: block; }
.qr-wrapper {
    background: white; padding: 12px; border-radius: 12px;
    display: inline-block; margin: 10px 0; min-width: 250px; min-height: 250px;
}
.qr-wrapper img { width: 230px; height: 230px; display: block; }
#qr-placeholder {
    color: #111827; width: 230px; height: 230px; display: flex;
    justify-content: center; align-items: center; font-size: 13px; font-weight: 600;
}
input[type="tel"] {
    width: 100%; padding: 14px; background: #0f172a; border: 1px solid #334155;
    border-radius: 8px; color: white; font-size: 16px; margin: 10px 0;
}
.action-btn {
    width: 100%; padding: 14px; background: #0284c7; color: white; border: none;
    border-radius: 8px; font-weight: bold; font-size: 15px; cursor: pointer;
}
.action-btn:disabled { background: #475569; }
.code-display {
    font-size: 32px; font-weight: bold; letter-spacing: 6px; color: #38bdf8;
    background: #0f172a; border: 2px dashed #0284c7; padding: 16px; border-radius: 8px; margin: 15px 0;
}
.instructions {
    background: #0f172a; color: #94a3b8; padding: 15px; border-radius: 10px;
    font-size: 13px; line-height: 1.8; text-align: left; margin-top: 15px;
}
.debug {
    margin-top: 20px; padding: 12px; background: #090d16; border-radius: 8px;
    font-size: 12px; color: #94a3b8; text-align: left; font-family: monospace; overflow-wrap: anywhere;
}
.reset-btn {
    width: 100%; padding: 12px; background: transparent; border: 1px solid #ef4444;
    color: #ef4444; border-radius: 8px; font-size: 13px; font-weight: bold; cursor: pointer; margin-top: 15px;
}
.hidden { display: none !important; }
#connected-view { padding: 30px 5px; color: #34d399; }
#connected-view p { color: #94a3b8; margin-top: 12px; line-height: 1.6; font-size: 14px; }
</style>
</head>
<body>
<div class="container">
    <h1>WhatsApp AI Assistant</h1>
    <span id="status" class="badge initializing">INITIALIZING</span>

    <div id="auth-view">
        <div class="tabs">
            <button id="btn-tab-qr" class="tab-btn active" onclick="switchTab('qr')">Option 1: QR Code</button>
            <button id="btn-tab-code" class="tab-btn" onclick="switchTab('code')">Option 2: Pair Code</button>
        </div>

        <!-- TAB 1: QR CODE -->
        <div id="tab-qr" class="tab-content active">
            <div class="qr-wrapper">
                <img id="qr-image" class="hidden" alt="WhatsApp QR Code">
                <div id="qr-placeholder">Generating fresh QR code...</div>
            </div>
            <div class="instructions">
                <b>To connect via QR:</b><br>
                1. Open WhatsApp &gt; <b>Linked Devices</b><br>
                2. Tap <b>Link a Device</b><br>
                3. Point your phone at this screen
            </div>
        </div>

        <!-- TAB 2: PAIRING CODE -->
        <div id="tab-code" class="tab-content">
            <input type="tel" id="phone-input" placeholder="e.g. 15551234567 (with country code)" />
            <button id="btn-generate-code" class="action-btn" onclick="requestPairingCode()">Generate 8-Digit Code</button>

            <div id="pairing-result" class="hidden">
                <div class="code-display" id="pairing-code-text">----</div>
                <div class="instructions">
                    <b>To link on your phone:</b><br>
                    1. Open WhatsApp &gt; <b>Linked Devices</b> &gt; <b>Link a Device</b><br>
                    2. Tap <b>"Link with phone number instead"</b><br>
                    3. Enter the 8-digit code shown above
                </div>
            </div>
        </div>
    </div>

    <!-- CONNECTED VIEW -->
    <div id="connected-view" class="hidden">
        <h3>✓ WhatsApp Connected</h3>
        <p>Your bot is live. Incoming private messages will receive AI replies and scheduled reminders.</p>
    </div>

    <div class="debug">
        <b>Engine Status:</b> <span id="debug-text">Starting...</span>
    </div>

    <button class="reset-btn" onclick="resetSession()">Reset WhatsApp Session</button>
</div>

<script>
let previousQR = '';

function switchTab(type) {
    document.getElementById('btn-tab-qr').classList.toggle('active', type === 'qr');
    document.getElementById('btn-tab-code').classList.toggle('active', type === 'code');
    document.getElementById('tab-qr').classList.toggle('active', type === 'qr');
    document.getElementById('tab-code').classList.toggle('active', type === 'code');
}

async function pollStatus() {
    try {
        const response = await fetch('/api/status', { cache: 'no-store' });
        if (!response.ok) throw new Error('Status request failed');

        const data = await response.json();
        const badge = document.getElementById('status');
        badge.className = 'badge ' + data.status;
        badge.innerText = data.status.replace('_', ' ').toUpperCase();
        document.getElementById('debug-text').innerText = data.lastLog;

        const authView = document.getElementById('auth-view');
        const connectedView = document.getElementById('connected-view');

        if (data.status === 'connected') {
            authView.classList.add('hidden');
            connectedView.classList.remove('hidden');
        } else {
            authView.classList.remove('hidden');
            connectedView.classList.add('hidden');

            const img = document.getElementById('qr-image');
            const placeholder = document.getElementById('qr-placeholder');

            if (data.qr) {
                if (previousQR !== data.qr) {
                    img.src = data.qr;
                    previousQR = data.qr;
                }
                img.classList.remove('hidden');
                placeholder.classList.add('hidden');
            } else {
                img.classList.add('hidden');
                placeholder.classList.remove('hidden');
            }
        }
    } catch (error) {
        document.getElementById('debug-text').innerText = 'Dashboard connection error: ' + error.message;
    }
}

async function requestPairingCode() {
    const input = document.getElementById('phone-input');
    const phone = input.value.replace(/[^0-9]/g, '');
    const btn = document.getElementById('btn-generate-code');

    if (!phone || phone.length < 9) {
        alert('Please enter a valid phone number with country code (e.g. 15551234567).');
        return;
    }

    btn.innerText = 'Requesting code...';
    btn.disabled = true;

    try {
        const res = await fetch('/api/request-code?phone=' + encodeURIComponent(phone));
        const data = await res.json();

        if (data.success && data.code) {
            document.getElementById('pairing-code-text').innerText = data.code;
            document.getElementById('pairing-result').classList.remove('hidden');
        } else {
            alert('Error: ' + (data.error || 'Failed to generate code. Please use the QR tab instead.'));
        }
    } catch (e) {
        alert('Network error requesting code.');
    } finally {
        btn.innerText = 'Generate 8-Digit Code';
        btn.disabled = false;
    }
}

async function resetSession() {
    if (!confirm('Are you sure? This will unlink WhatsApp and generate a fresh session.')) return;
    try {
        document.getElementById('debug-text').innerText = 'Resetting session...';
        const response = await fetch('/api/reset', { method: 'POST' });
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || 'Reset failed');
        previousQR = '';
        pollStatus();
    } catch (error) {
        alert(error.message);
    }
}

setInterval(pollStatus, 2500);
pollStatus();
</script>
</body>
</html>`);
});

// ==========================================
// 4. API ENDPOINTS
// ==========================================
app.get('/api/status', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
        status: connectionState,
        qr: currentQR,
        lastLog
    });
});

app.get('/api/request-code', async (req, res) => {
    const rawPhone = req.query.phone || '';
    const cleanPhone = rawPhone.replace(/[^0-9]/g, '');

    if (!cleanPhone || cleanPhone.length < 9) {
        return res.status(400).json({ success: false, error: 'Phone number must include country code.' });
    }

    if (!sock) {
        return res.status(503).json({ success: false, error: 'Connection engine initializing. Please wait 5 seconds.' });
    }

    if (connectionState === 'connected') {
        return res.status(400).json({ success: false, error: 'Device is already connected.' });
    }

    try {
        const code = await sock.requestPairingCode(cleanPhone);
        updateLog(`Pairing code generated for ${cleanPhone}: ${code}`);
        return res.json({ success: true, code });
    } catch (err) {
        updateLog(`Pairing code error: ${err.message}`);
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/reset', async (req, res) => {
    try {
        updateLog('Resetting session upon request...');
        activeGeneration++;
        currentQR = '';
        connectionState = 'initializing';

        const oldSock = sock;
        sock = null;
        if (oldSock) {
            try { oldSock.end(undefined); } catch (e) {}
        }

        if (fs.existsSync(AUTH_DIR)) {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        }

        updateLog('Session cleaned. Restarting WhatsApp socket...');
        res.json({ success: true, message: 'Session reset complete.' });
        initWhatsApp();
    } catch (error) {
        updateLog('Reset failed: ' + error.message);
        res.status(500).json({ success: false, error: error.message });
    }
});

// ==========================================
// 5. CORE WHATSAPP ENGINE
// ==========================================
async function initWhatsApp() {
    const generation = ++activeGeneration;
    connectionState = 'initializing';
    currentQR = '';
    updateLog('Checking WhatsApp protocol version...');

    try {
        const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: [2, 3000, 1015901307] }));
        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

        if (generation !== activeGeneration) return;

        updateLog(`Connecting to WhatsApp Web (v${version.join('.')})...`);

        const newSock = makeWASocket({
            version,
            auth: state,
            logger: pino({ level: 'silent' }),
            browser: ['Mac OS', 'Safari', '17.4.1'],
            printQRInTerminal: false,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000,
            keepAliveIntervalMs: 15000,
            retryRequestDelayMs: 2000
        });

        sock = newSock;

        newSock.ev.on('creds.update', async () => {
            try {
                await saveCreds();
            } catch (error) {
                updateLog('Credential save error: ' + error.message);
            }
        });

        newSock.ev.on('connection.update', async (update) => {
            if (generation !== activeGeneration) return;
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                try {
                    updateLog('QR received. Converting to image...');
                    const dataURL = await QRCode.toDataURL(qr, {
                        errorCorrectionLevel: 'M',
                        margin: 2,
                        width: 300
                    });
                    if (generation !== activeGeneration) return;
                    currentQR = dataURL;
                    connectionState = 'waiting_auth';
                    updateLog('Fresh QR code ready. Please scan.');
                } catch (error) {
                    updateLog('QR conversion error: ' + error.message);
                }
            }

            if (connection === 'open') {
                connectionState = 'connected';
                currentQR = '';
                updateLog('WhatsApp linked and active!');
            }

            if (connection === 'close') {
                if (generation !== activeGeneration) return;
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const loggedOut = statusCode === DisconnectReason.loggedOut;

                sock = null;
                currentQR = '';
                connectionState = 'initializing';
                updateLog(`Connection closed (Code: ${statusCode}). Reconnecting...`);

                if (loggedOut) {
                    try {
                        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                    } catch (error) {
                        updateLog('Auth cleanup error: ' + error.message);
                    }
                }

                setTimeout(() => {
                    if (generation === activeGeneration) {
                        initWhatsApp();
                    }
                }, loggedOut ? 2000 : 5000);
            }
        });

        newSock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (generation !== activeGeneration || type !== 'notify') return;
            for (const message of messages) {
                if (generation !== activeGeneration) return;
                try {
                    await handleIncomingMessage(message);
                } catch (error) {
                    console.error('Message processing error:', error.message);
                }
            }
        });

    } catch (error) {
        if (generation !== activeGeneration) return;
        sock = null;
        connectionState = 'initializing';
        updateLog('Init error: ' + error.message);
        setTimeout(() => {
            if (generation === activeGeneration) {
                initWhatsApp();
            }
        }, 6000);
    }
}

// ==========================================
// 6. MESSAGE HANDLING & REMINDERS
// ==========================================
function extractMessageText(message) {
    let content = message.message;
    for (let i = 0; i < 5; i++) {
        if (content?.ephemeralMessage?.message) {
            content = content.ephemeralMessage.message;
        } else if (content?.viewOnceMessage?.message) {
            content = content.viewOnceMessage.message;
        } else if (content?.viewOnceMessageV2?.message) {
            content = content.viewOnceMessageV2.message;
        } else {
            break;
        }
    }
    return (
        content?.conversation ||
        content?.extendedTextMessage?.text ||
        content?.imageMessage?.caption ||
        content?.videoMessage?.caption ||
        content?.documentMessage?.caption ||
        ''
    ).trim();
}

async function handleIncomingMessage(message) {
    if (!message?.message || message.key?.fromMe) return;
    const senderJid = message.key?.remoteJid;
    if (!senderJid) return;

    if (
        senderJid.endsWith('@g.us') ||
        senderJid === 'status@broadcast' ||
        senderJid.endsWith('@newsletter')
    ) return;

    const messageID = message.key.id;
    if (!messageID || processedMessages.has(messageID)) return;
    processedMessages.add(messageID);

    if (processedMessages.size > 2000) {
        const oldest = processedMessages.values().next().value;
        processedMessages.delete(oldest);
    }

    const text = extractMessageText(message);
    if (!text) return;

    const lastMessage = senderCooldown.get(senderJid) || 0;
    if (Date.now() - lastMessage < 3000) return;
    senderCooldown.set(senderJid, Date.now());

    updateLog(`Received message from: ${senderJid}`);

    // Natural Language Reminder parsing
    const reminderMatch = text.match(
        /\bremind(?:\s+me)?\s+(?:in|after)\s+(\d+)\s*(minutes?|mins?|hours?|hrs?)\s+(?:to\s+)?(.+)/i
    );

    if (reminderMatch) {
        const value = Number(reminderMatch[1]);
        const unit = reminderMatch[2].toLowerCase();
        const content = reminderMatch[3].trim();

        if (!Number.isSafeInteger(value) || value < 1 || value > 10080 || !content) {
            await sock.sendMessage(senderJid, {
                text: 'Please specify a reminder duration between 1 minute and 7 days.'
            });
            return;
        }

        const multiplier = (unit.startsWith('hour') || unit.startsWith('hr')) ? 3600000 : 60000;
        const triggerAt = Date.now() + value * multiplier;

        reminderQueue.push({
            id: `${Date.now()}-${Math.random()}`,
            targetJid: senderJid,
            content,
            triggerAt
        });

        saveReminders();

        await sock.sendMessage(senderJid, {
            text: `✅ Reminder saved! I will notify you to "${content}" in ${value} ${unit}.`
        });
        updateLog('New reminder scheduled.');
        return;
    }

    // Auto-Reply with OpenAI
    if (!openai || !sock || connectionState !== 'connected') return;

    try {
        const response = await openai.chat.completions.create({
            model: 'gpt-4o-mini',
            messages: [
                {
                    role: 'system',
                    content: 'You are an executive personal assistant on WhatsApp. Answer concisely, naturally, and politely (under 2 sentences).'
                },
                {
                    role: 'user',
                    content: text.slice(0, 4000)
                }
            ],
            max_tokens: 180,
            temperature: 0.7
        });

        const reply = response.choices?.[0]?.message?.content?.trim();
        if (reply && sock && connectionState === 'connected') {
            await sock.sendMessage(senderJid, { text: reply.slice(0, 3000) });
            updateLog('AI reply delivered.');
        }
    } catch (error) {
        console.error('OpenAI Error:', error.message);
        updateLog('AI response error: ' + error.message);
    }
}

// ==========================================
// 7. BACKGROUND SCHEDULER
// ==========================================
cron.schedule('*/10 * * * * *', async () => {
    if (isSchedulerRunning || connectionState !== 'connected' || !sock) return;
    isSchedulerRunning = true;

    try {
        const now = Date.now();
        for (let i = reminderQueue.length - 1; i >= 0; i--) {
            const item = reminderQueue[i];
            if (now >= item.triggerAt) {
                try {
                    await sock.sendMessage(item.targetJid, {
                        text: `⏰ *REMINDER*\n\n${item.content}`
                    });
                    reminderQueue.splice(i, 1);
                    saveReminders();
                    updateLog('Reminder sent to ' + item.targetJid);
                } catch (error) {
                    console.error('Reminder delivery error:', error.message);
                }
            }
        }
    } finally {
        isSchedulerRunning = false;
    }
});

// ==========================================
// 8. SERVER BOOT
// ==========================================
app.listen(PORT, '0.0.0.0', () => {
    console.log('====================================');
    console.log(`WhatsApp Assistant running on port ${PORT}`);
    console.log('====================================');
    initWhatsApp();
});
