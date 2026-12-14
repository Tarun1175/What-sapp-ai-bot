import express from 'express';
import makeWASocket, { 
    useMultiFileAuthState, 
    DisconnectReason 
} from '@whiskeysockets/baileys';
import pino from 'pino';
import cron from 'node-cron';
import OpenAI from 'openai';
import dotenv from 'dotenv';
import QRCode from 'qrcode';
import fs from 'fs';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 8080;

const openai = process.env.OPENAI_API_KEY 
    ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
    : null;

// Application State
let sock = null;
let currentQR = "";
let connectionState = "initializing"; // 'initializing' | 'waiting_auth' | 'connected'
let lastLog = "Booting server...";
let isSchedulerRunning = false;
const reminderQueue = [];

app.use(express.json());

// ==========================================
// 1. Mobile-Optimized Dashboard UI
// ==========================================
app.get('/', (req, res) => {
    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
    <title>WhatsApp Assistant</title>
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; padding: 20px; display: flex; justify-content: center; }
        .container { width: 100%; max-width: 440px; background: #1e293b; border-radius: 16px; padding: 24px; box-shadow: 0 10px 25px rgba(0,0,0,0.4); border: 1px solid #334155; }
        h1 { font-size: 20px; text-align: center; margin-bottom: 8px; color: #38bdf8; }
        .badge { display: inline-block; padding: 6px 14px; border-radius: 9999px; font-size: 12px; font-weight: bold; margin-bottom: 15px; text-transform: uppercase; }
        .badge-connected { background: #065f46; color: #34d399; }
        .badge-waiting_auth { background: #1e3a8a; color: #60a5fa; }
        .badge-initializing { background: #78350f; color: #fbbf24; }
        .tabs { display: flex; gap: 8px; margin-bottom: 15px; }
        .tab-btn { flex: 1; padding: 12px; background: #0f172a; border: 1px solid #334155; color: #94a3b8; border-radius: 8px; font-weight: 600; cursor: pointer; }
        .tab-btn.active { background: #38bdf8; color: #0f172a; border-color: #38bdf8; }
        .tab-content { display: none; text-align: center; }
        .tab-content.active { display: block; }
        .qr-wrapper { background: white; padding: 16px; border-radius: 12px; display: inline-block; margin: 10px auto; min-width: 240px; min-height: 240px; }
        .qr-wrapper img { width: 230px; height: 230px; display: block; }
        input[type="tel"] { width: 100%; padding: 14px; background: #0f172a; border: 1px solid #334155; border-radius: 8px; color: white; font-size: 16px; margin-bottom: 12px; }
        button.action-btn { width: 100%; padding: 14px; background: #0284c7; color: white; border: none; border-radius: 8px; font-weight: bold; font-size: 15px; cursor: pointer; }
        button.action-btn:disabled { background: #475569; }
        .code-display { font-size: 32px; font-weight: bold; letter-spacing: 6px; color: #38bdf8; background: #0f172a; border: 2px dashed #0284c7; padding: 16px; border-radius: 8px; margin: 15px 0; }
        .instructions { font-size: 13px; color: #94a3b8; line-height: 1.6; text-align: left; background: #0f172a; padding: 14px; border-radius: 8px; margin-top: 15px; }
        .debug-box { font-family: monospace; font-size: 11px; color: #94a3b8; background: #090d16; padding: 10px; border-radius: 6px; margin-top: 15px; text-align: left; word-break: break-all; }
        .reset-btn { width: 100%; margin-top: 20px; padding: 10px; background: transparent; border: 1px solid #ef4444; color: #ef4444; border-radius: 8px; font-size: 13px; font-weight: bold; cursor: pointer; }
    </style>
</head>
<body>
    <div class="container">
        <h1>WhatsApp AI Assistant</h1>
        <div style="text-align: center;">
            <span id="status-badge" class="badge badge-initializing">INITIALIZING</span>
        </div>

        <div id="auth-view">
            <div class="tabs">
                <button id="btn-tab-qr" class="tab-btn active" onclick="switchTab('qr')">Option 1: QR Code</button>
                <button id="btn-tab-code" class="tab-btn" onclick="switchTab('code')">Option 2: Pair Code</button>
            </div>

            <div id="tab-qr" class="tab-content active">
                <div class="qr-wrapper">
                    <img id="qr-image" src="" alt="WhatsApp QR Code" style="display:none;" />
                    <p id="qr-placeholder" style="color: #0f172a; padding-top: 95px; font-size: 13px; font-weight: bold;">Generating QR Code...</p>
                </div>
                <div class="instructions">
                    1. Open WhatsApp or WhatsApp Business<br>
                    2. Go to <b>Linked Devices</b> &gt; <b>Link a Device</b><br>
                    3. Point camera at this QR code
                </div>
            </div>

            <div id="tab-code" class="tab-content">
                <input type="tel" id="phone-input" placeholder="e.g. 15551234567 (with country code)" />
                <button id="btn-generate-code" class="action-btn" onclick="requestPairingCode()">Generate 8-Digit Code</button>

                <div id="pairing-result" style="display: none;">
                    <div class="code-display" id="pairing-code-text">----</div>
                    <div class="instructions">
                        1. Open WhatsApp &gt; <b>Linked Devices</b> &gt; <b>Link a Device</b><br>
                        2. Tap <b>"Link with phone number instead"</b><br>
                        3. Enter the 8-digit code shown above
                    </div>
                </div>
            </div>
        </div>

        <div id="connected-view" style="display: none; text-align: center;">
            <h3 style="color: #34d399; margin: 15px 0 10px;">✅ Bot is Active & Online</h3>
            <p style="color: #94a3b8; font-size: 14px; margin-bottom: 20px;">The bot is successfully connected. It is actively answering messages and scheduling reminders.</p>
        </div>

        <div class="debug-box">
            <b>Status:</b> <span id="debug-text">Booting...</span>
        </div>

        <button class="reset-btn" onclick="forceResetSession()">🔄 Reset Session / New QR</button>
    </div>

    <script>
        function switchTab(type) {
            document.getElementById('btn-tab-qr').classList.toggle('active', type === 'qr');
            document.getElementById('btn-tab-code').classList.toggle('active', type === 'code');
            document.getElementById('tab-qr').classList.toggle('active', type === 'qr');
            document.getElementById('tab-code').classList.toggle('active', type === 'code');
        }

        async function pollStatus() {
            try {
                const res = await fetch('/api/status');
                const data = await res.json();

                const badge = document.getElementById('status-badge');
                badge.className = 'badge badge-' + data.status;
                badge.innerText = data.status.replace('_', ' ').toUpperCase();

                document.getElementById('debug-text').innerText = data.lastLog;

                if (data.status === 'connected') {
                    document.getElementById('auth-view').style.display = 'none';
                    document.getElementById('connected-view').style.display = 'block';
                } else {
                    document.getElementById('auth-view').style.display = 'block';
                    document.getElementById('connected-view').style.display = 'none';

                    if (data.qr) {
                        const img = document.getElementById('qr-image');
                        img.src = data.qr;
                        img.style.display = 'block';
                        document.getElementById('qr-placeholder').style.display = 'none';
                    }
                }
            } catch (err) {
                console.error('Polling error:', err);
            }
        }

        async function requestPairingCode() {
            const input = document.getElementById('phone-input');
            const phone = input.value.replace(/[^0-9]/g, '');
            const btn = document.getElementById('btn-generate-code');

            if (!phone || phone.length < 9) {
                alert('Please enter a phone number with country code (e.g. 15551234567).');
                return;
            }

            btn.innerText = 'Requesting code...';
            btn.disabled = true;

            try {
                const res = await fetch('/api/request-code?phone=' + encodeURIComponent(phone));
                const data = await res.json();

                if (data.success && data.code) {
                    document.getElementById('pairing-code-text').innerText = data.code;
                    document.getElementById('pairing-result').style.display = 'block';
                } else {
                    alert('Error: ' + (data.error || 'Failed to request code. Please use QR Code instead.'));
                }
            } catch (e) {
                alert('Network connection error.');
            } finally {
                btn.innerText = 'Generate 8-Digit Code';
                btn.disabled = false;
            }
        }

        async function forceResetSession() {
            if (confirm('Clear login data and generate a brand new QR code?')) {
                document.getElementById('debug-text').innerText = 'Resetting session...';
                await fetch('/api/reset', { method: 'POST' });
                setTimeout(() => location.reload(), 1500);
            }
        }

        setInterval(pollStatus, 3000);
        pollStatus();
    </script>
</body>
</html>
    `);
});

// ==========================================
// 2. Control APIs
// ==========================================

app.get('/api/status', (req, res) => {
    res.json({
        status: connectionState,
        qr: currentQR,
        lastLog: lastLog
    });
});

app.get('/api/request-code', async (req, res) => {
    const rawPhone = req.query.phone || '';
    const cleanPhone = rawPhone.replace(/[^0-9]/g, '');

    if (!cleanPhone || cleanPhone.length < 9) {
        return res.status(400).json({ success: false, error: 'Include country code without + or spaces.' });
    }

    if (!sock) {
        return res.status(503).json({ success: false, error: 'Connection starting. Please try in 5 seconds.' });
    }

    try {
        const code = await sock.requestPairingCode(cleanPhone);
        lastLog = `Pairing code generated for ${cleanPhone}`;
        return res.json({ success: true, code });
    } catch (err) {
        lastLog = `Pairing error: ${err.message}`;
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/reset', async (req, res) => {
    try {
        lastLog = "Resetting session...";
        currentQR = "";
        connectionState = "initializing";

        // Gracefully kill previous socket
        if (sock) {
            try { sock.end(undefined); } catch (e) {}
            sock = null;
        }

        // Clean directory
        if (fs.existsSync('session_auth')) {
            fs.rmSync('session_auth', { recursive: true, force: true });
        }

        setTimeout(() => initWhatsApp(), 1000);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ==========================================
// 3. Core WhatsApp Connection Engine
// ==========================================
async function initWhatsApp() {
    connectionState = 'initializing';
    lastLog = "Connecting to WhatsApp network...";

    // Safely terminate prior instance if running
    if (sock) {
        try { sock.end(undefined); } catch (e) {}
        sock = null;
    }

    try {
        const { state, saveCreds } = await useMultiFileAuthState('session_auth');

        sock = makeWASocket({
            auth: state,
            logger: pino({ level: 'silent' }),
            browser: ['Desktop', 'Chrome', '124.0.0.0'],
            printQRInTerminal: false,
            connectTimeoutMs: 60000,
            defaultQueryTimeoutMs: 60000
        });

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                currentQR = await QRCode.toDataURL(qr);
                connectionState = 'waiting_auth';
                lastLog = "Fresh QR ready to scan!";
                console.log('>>> Fresh QR Code generated successfully.');
            }

            if (connection === 'close') {
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

                lastLog = `Disconnected (code ${statusCode}). Reconnecting: ${shouldReconnect}`;
                console.log(lastLog);

                connectionState = 'initializing';
                currentQR = '';

                if (shouldReconnect) {
                    setTimeout(() => initWhatsApp(), 4000);
                } else {
                    if (fs.existsSync('session_auth')) {
                        fs.rmSync('session_auth', { recursive: true, force: true });
                    }
                    setTimeout(() => initWhatsApp(), 2000);
                }
            } else if (connection === 'open') {
                connectionState = 'connected';
                currentQR = '';
                lastLog = "WhatsApp linked and live!";
                console.log('>>> WHATSAPP CONNECTED AND ONLINE! <<<');
            }
        });

        sock.ev.on('creds.update', saveCreds);

        // Auto-reply listener
        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify') return;
            const msg = messages[0];

            if (!msg.message || msg.key.fromMe) return;

            const senderJid = msg.key.remoteJid;
            const text = msg.message.conversation || msg.message.extendedTextMessage?.text;

            if (!text) return;
            await handleIncomingMessage(senderJid, text);
        });

    } catch (err) {
        lastLog = `Init Error: ${err.message}`;
        console.error(lastLog);
        connectionState = 'initializing';
        setTimeout(() => initWhatsApp(), 5000);
    }
}

// ==========================================
// 4. Message Intelligence & Reminders
// ==========================================
async function handleIncomingMessage(senderJid, text) {
    // 1. Natural Language Reminders Matcher
    const reminderMatch = text.match(/remind(?:\s+me)?(?:\s+in|\s+after)?\s+(\d+)\s*(min|minute|minutes|hour|hours)?\s*(?:to|that)?\s*(.*)/i);
    
    if (reminderMatch) {
        const value = parseInt(reminderMatch[1], 10);
        const unit = (reminderMatch[2] || 'minute').toLowerCase();
        const content = reminderMatch[3] || 'your reminder';

        const multiplier = unit.startsWith('hour') ? 60 * 60 * 1000 : 60 * 1000;
        const triggerAt = new Date(Date.now() + value * multiplier);

        reminderQueue.push({
            targetJid: senderJid,
            content: content.trim(),
            triggerAt
        });

        if (sock && connectionState === 'connected') {
            await sock.sendMessage(senderJid, { 
                text: ` Got it! I will remind you to "${content.trim()}" in ${value} ${unit}.` 
            });
        }
        return;
    }

    // 2. AI Auto-Reply Execution
    if (openai && sock && connectionState === 'connected') {
        try {
            const ai = await openai.chat.completions.create({
                model: 'gpt-4o-mini',
                messages: [
                    { 
                        role: 'system', 
                        content: 'You are an intelligent, friendly executive assistant on WhatsApp. Answer concisely and clearly (under 2 sentences).' 
                    },
                    { role: 'user', content: text }
                ]
            });

            await sock.sendMessage(senderJid, { text: ai.choices[0].message.content });
        } catch (err) {
            console.error('OpenAI Error:', err.message);
        }
    }
}

// Background scheduler running with mutual-exclusion lock
cron.schedule('*/15 * * * * *', async () => {
    if (isSchedulerRunning || connectionState !== 'connected' || !sock) return;
    isSchedulerRunning = true;

    const now = new Date();
    for (let i = reminderQueue.length - 1; i >= 0; i--) {
        const item = reminderQueue[i];
        if (now >= item.triggerAt) {
            try {
                await sock.sendMessage(item.targetJid, { text: `⏰ *REMINDER:* ${item.content}` });
                reminderQueue.splice(i, 1);
            } catch (e) {
                console.error('Reminder dispatch error:', e.message);
            }
        }
    }
    isSchedulerRunning = false;
});

// ==========================================
// 5. Server Boot
// ==========================================
app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server actively running on port ${PORT}`);
    initWhatsApp();
});
