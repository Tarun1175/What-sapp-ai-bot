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

// Safe OpenAI initialization (prevents crashes if API key is not yet set)
const openai = process.env.OPENAI_API_KEY 
    ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
    : null;

// Application State
let sock = null;
let currentQR = "";
let connectionState = "disconnected"; // 'disconnected' | 'connecting' | 'connected'
const reminderQueue = [];

app.use(express.json());

// ==========================================
// 1. Mobile-Optimized Management Dashboard
// ==========================================
app.get('/', (req, res) => {
    res.send(`
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
    <title>WhatsApp Assistant Manager</title>
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; padding: 20px; display: flex; justify-content: center; }
        .container { width: 100%; max-width: 440px; background: #1e293b; border-radius: 16px; padding: 24px; box-shadow: 0 10px 25px rgba(0,0,0,0.4); border: 1px solid #334155; }
        h1 { font-size: 20px; text-align: center; margin-bottom: 8px; color: #38bdf8; }
        .badge { display: inline-block; padding: 6px 12px; border-radius: 9999px; font-size: 12px; font-weight: bold; margin-bottom: 20px; text-transform: uppercase; }
        .badge-connected { background: #065f46; color: #34d399; }
        .badge-disconnected { background: #7f1d1d; color: #f87171; }
        .badge-connecting { background: #78350f; color: #fbbf24; }
        .tabs { display: flex; gap: 8px; margin-bottom: 20px; }
        .tab-btn { flex: 1; padding: 12px; background: #0f172a; border: 1px solid #334155; color: #94a3b8; border-radius: 8px; font-weight: 600; cursor: pointer; }
        .tab-btn.active { background: #38bdf8; color: #0f172a; border-color: #38bdf8; }
        .tab-content { display: none; text-align: center; }
        .tab-content.active { display: block; }
        .qr-wrapper { background: white; padding: 16px; border-radius: 12px; display: inline-block; margin: 10px auto; min-width: 230px; min-height: 230px; }
        .qr-wrapper img { width: 220px; height: 220px; display: block; }
        input[type="tel"] { width: 100%; padding: 14px; background: #0f172a; border: 1px solid #334155; border-radius: 8px; color: white; font-size: 16px; margin-bottom: 12px; }
        button.action-btn { width: 100%; padding: 14px; background: #0284c7; color: white; border: none; border-radius: 8px; font-weight: bold; font-size: 15px; cursor: pointer; }
        button.action-btn:disabled { background: #475569; cursor: not-allowed; }
        .code-display { font-size: 32px; font-weight: bold; letter-spacing: 6px; color: #38bdf8; background: #0f172a; border: 2px dashed #0284c7; padding: 16px; border-radius: 8px; margin: 15px 0; }
        .instructions { font-size: 13px; color: #94a3b8; line-height: 1.6; text-align: left; background: #0f172a; padding: 14px; border-radius: 8px; margin-top: 15px; }
        #connected-view { display: none; text-align: center; }
    </style>
</head>
<body>
    <div class="container">
        <h1>WhatsApp AI Assistant</h1>
        <div style="text-align: center;">
            <span id="status-badge" class="badge badge-disconnected">Checking status...</span>
        </div>

        <!-- VIEW 1: ALREADY CONNECTED -->
        <div id="connected-view">
            <h3 style="color: #34d399; margin-bottom: 10px;">✅ Bot is Online</h3>
            <p style="color: #94a3b8; font-size: 14px; margin-bottom: 20px;">Your WhatsApp account is active. Auto-replies and scheduled reminders are functional.</p>
            <button class="action-btn" style="background: #dc2626;" onclick="disconnectSession()">Disconnect / Reset</button>
        </div>

        <!-- VIEW 2: AUTHENTICATION (QR OR CODE) -->
        <div id="auth-view">
            <div class="tabs">
                <button id="btn-tab-qr" class="tab-btn active" onclick="switchTab('qr')">Option 1: QR Code</button>
                <button id="btn-tab-code" class="tab-btn" onclick="switchTab('code')">Option 2: Pair Code</button>
            </div>

            <!-- TAB 1: QR CODE -->
            <div id="tab-qr" class="tab-content active">
                <div class="qr-wrapper">
                    <img id="qr-image" src="" alt="WhatsApp QR Code" style="display:none;" />
                    <p id="qr-placeholder" style="color: #0f172a; padding-top: 90px; font-size: 13px; font-weight: bold;">Loading fresh QR code...</p>
                </div>
                <div class="instructions">
                    <b>To link via QR:</b><br>
                    1. Open WhatsApp or WhatsApp Business<br>
                    2. Go to <b>Linked Devices</b> &gt; <b>Link a Device</b><br>
                    3. Scan this screen
                </div>
            </div>

            <!-- TAB 2: PAIRING CODE -->
            <div id="tab-code" class="tab-content">
                <input type="tel" id="phone-input" placeholder="e.g. 15551234567 or 919876543210" />
                <button id="btn-generate-code" class="action-btn" onclick="requestPairingCode()">Generate 8-Digit Code</button>

                <div id="pairing-result" style="display: none;">
                    <div class="code-display" id="pairing-code-text">----</div>
                    <div class="instructions">
                        <b>To enter code on your phone:</b><br>
                        1. Open WhatsApp &gt; <b>Linked Devices</b> &gt; <b>Link a Device</b><br>
                        2. Tap <b>"Link with phone number instead"</b><br>
                        3. Enter the 8-digit code above
                    </div>
                </div>
            </div>
        </div>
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
                badge.innerText = data.status.toUpperCase();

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
                alert('Please enter a valid phone number including country code (e.g. 15551234567).');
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
                    alert('Error: ' + (data.error || 'Failed to request code. If rate-limited, try the QR Code tab instead.'));
                }
            } catch (e) {
                alert('Network connection error while requesting code.');
            } finally {
                btn.innerText = 'Generate 8-Digit Code';
                btn.disabled = false;
            }
        }

        async function disconnectSession() {
            if (confirm('Disconnect and reset this session?')) {
                await fetch('/api/reset', { method: 'POST' });
                location.reload();
            }
        }

        setInterval(pollStatus, 4000);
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
        qr: currentQR
    });
});

app.get('/api/request-code', async (req, res) => {
    const rawPhone = req.query.phone || '';
    const cleanPhone = rawPhone.replace(/[^0-9]/g, '');

    if (!cleanPhone || cleanPhone.length < 9) {
        return res.status(400).json({ success: false, error: 'Phone number format must include country code.' });
    }

    if (!sock) {
        return res.status(503).json({ success: false, error: 'Connection engine is initializing. Please retry in 5 seconds.' });
    }

    if (connectionState === 'connected') {
        return res.status(400).json({ success: false, error: 'This device is already connected.' });
    }

    try {
        const code = await sock.requestPairingCode(cleanPhone);
        console.log(`[PAIRING CODE] Issued for ${cleanPhone}: ${code}`);
        return res.json({ success: true, code });
    } catch (err) {
        console.error('Pairing code generation error:', err.message);
        return res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/reset', (req, res) => {
    try {
        if (fs.existsSync('baileys_auth')) {
            fs.rmSync('baileys_auth', { recursive: true, force: true });
        }
        connectionState = 'disconnected';
        currentQR = '';
        setTimeout(() => initWhatsApp(), 1000);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// ==========================================
// 3. WhatsApp Core Connection Manager
// ==========================================
async function initWhatsApp() {
    connectionState = 'connecting';

    try {
        const { state, saveCreds } = await useMultiFileAuthState('baileys_auth');

        sock = makeWASocket({
            auth: state,
            logger: pino({ level: 'silent' }),
            browser: ['Ubuntu', 'Chrome', '20.0.04'],
            printQRInTerminal: false
        });

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                currentQR = await QRCode.toDataURL(qr);
            }

            if (connection === 'close') {
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

                console.log(`Connection closed (Status Code: ${statusCode}). Reconnecting: ${shouldReconnect}`);
                connectionState = 'disconnected';
                currentQR = '';

                if (shouldReconnect) {
                    setTimeout(() => initWhatsApp(), 4000);
                } else {
                    if (fs.existsSync('baileys_auth')) {
                        fs.rmSync('baileys_auth', { recursive: true, force: true });
                    }
                    setTimeout(() => initWhatsApp(), 2000);
                }
            } else if (connection === 'open') {
                connectionState = 'connected';
                currentQR = '';
                console.log('>>> WHATSAPP ONLINE & OPERATIONAL <<<');
                startScheduler();
            }
        });

        sock.ev.on('creds.update', saveCreds);

        // Inbound message processing
        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify') return;
            const msg = messages[0];

            if (!msg.message || msg.key.fromMe) return;

            const senderJid = msg.key.remoteJid;
            const text = msg.message.conversation || msg.message.extendedTextMessage?.text;

            if (!text) return;
            console.log(`[Incoming from ${senderJid}]: ${text}`);

            await handleIncomingMessage(senderJid, text);
        });

    } catch (err) {
        console.error('Core init error:', err);
        connectionState = 'disconnected';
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
        const content = reminderMatch[3] || 'your scheduled reminder';

        const multiplier = unit.startsWith('hour') ? 60 * 60 * 1000 : 60 * 1000;
        const triggerAt = new Date(Date.now() + value * multiplier);

        reminderQueue.push({
            targetJid: senderJid,
            content: content.trim(),
            triggerAt
        });

        await sock.sendMessage(senderJid, { 
            text: ` Got it! I will remind you to "${content.trim()}" in ${value} ${unit}.` 
        });
        return;
    }

    // 2. AI Auto-Reply Execution
    if (openai) {
        try {
            const ai = await openai.chat.completions.create({
                model: 'gpt-4o-mini',
                messages: [
                    { 
                        role: 'system', 
                        content: 'You are an intelligent, friendly executive assistant on WhatsApp. Answer concisely, naturally, and clearly (under 2 sentences).' 
                    },
                    { role: 'user', content: text }
                ]
            });

            await sock.sendMessage(senderJid, { text: ai.choices[0].message.content });
        } catch (err) {
            console.error('OpenAI generation error:', err.message);
        }
    }
}

// Background Task: Polls every 15s to dispatch due reminders
function startScheduler() {
    cron.schedule('*/15 * * * * *', async () => {
        const now = new Date();
        for (let i = reminderQueue.length - 1; i >= 0; i--) {
            const item = reminderQueue[i];
            if (now >= item.triggerAt) {
                try {
                    await sock.sendMessage(item.targetJid, { text: `⏰ *REMINDER:* ${item.content}` });
                    reminderQueue.splice(i, 1);
                } catch (e) {
                    console.error('Failed to dispatch reminder:', e.message);
                }
            }
        }
    });
}

// ==========================================
// 5. Server Initialization
// ==========================================
app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server actively running on port ${PORT}`);
    initWhatsApp();
});
