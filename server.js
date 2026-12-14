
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
import path from 'path';
import basicAuth from 'express-basic-auth';

dotenv.config();

// ==========================================
// 1. CONFIGURATION
// ==========================================

const app = express();

const PORT = process.env.PORT || 8080;
const AUTH_DIR = 'session_auth';
const REMINDER_FILE = 'reminders.json';

const DASHBOARD_USER = process.env.DASHBOARD_USER;
const DASHBOARD_PASSWORD = process.env.DASHBOARD_PASSWORD;

if (!DASHBOARD_USER || !DASHBOARD_PASSWORD) {
    throw new Error('Dashboard credentials missing in .env');
}

if (!process.env.OPENAI_API_KEY) {
    console.warn('OPENAI_API_KEY missing. AI replies disabled.');
}

const openai = process.env.OPENAI_API_KEY
    ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
    : null;

app.use(express.json({ limit: '20kb' }));

// Protect dashboard and APIs.
app.use(basicAuth({
    users: {
        [DASHBOARD_USER]: DASHBOARD_PASSWORD
    },
    challenge: true
}));

// ==========================================
// 2. APPLICATION STATE
// ==========================================

let sock = null;
let currentQR = '';
let connectionState = 'initializing';
let lastLog = 'Starting server...';

let activeGeneration = 0;
let isSchedulerRunning = false;

const processedMessages = new Set();
const senderCooldown = new Map();

let reminderQueue = [];

if (fs.existsSync(REMINDER_FILE)) {
    try {
        reminderQueue = JSON.parse(
            fs.readFileSync(REMINDER_FILE, 'utf8')
        );
    } catch (err) {
        console.error('Reminder file error:', err.message);
    }
}

function saveReminders() {
    const tempFile = `${REMINDER_FILE}.tmp`;

    fs.writeFileSync(
        tempFile,
        JSON.stringify(reminderQueue, null, 2)
    );

    fs.renameSync(tempFile, REMINDER_FILE);
}

function updateLog(message) {
    lastLog = message;
    console.log(`[APP] ${message}`);
}

// ==========================================
// 3. DASHBOARD
// ==========================================

app.get('/', (req, res) => {
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>WhatsApp AI Assistant</title>

<style>
* {
    box-sizing: border-box;
    margin: 0;
    padding: 0;
}

body {
    font-family: Arial, sans-serif;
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
}

h1 {
    color: #38bdf8;
    font-size: 22px;
    margin-bottom: 15px;
}

.badge {
    display: inline-block;
    padding: 8px 15px;
    border-radius: 30px;
    font-size: 12px;
    font-weight: bold;
    margin-bottom: 20px;
}

.connected {
    background: #065f46;
    color: #34d399;
}

.waiting_auth {
    background: #1e3a8a;
    color: #60a5fa;
}

.initializing {
    background: #78350f;
    color: #fbbf24;
}

.qr-wrapper {
    background: white;
    padding: 12px;
    border-radius: 12px;
    display: inline-block;
    margin: 15px 0;
    min-width: 250px;
    min-height: 250px;
}

.qr-wrapper img {
    width: 230px;
    height: 230px;
}

#qr-placeholder {
    color: #111827;
    width: 230px;
    height: 230px;
    display: flex;
    justify-content: center;
    align-items: center;
    font-size: 13px;
}

.instructions {
    background: #0f172a;
    color: #94a3b8;
    padding: 15px;
    border-radius: 10px;
    font-size: 13px;
    line-height: 1.8;
    text-align: left;
    margin-top: 15px;
}

.debug {
    margin-top: 20px;
    padding: 12px;
    background: #090d16;
    border-radius: 8px;
    font-size: 12px;
    color: #94a3b8;
    text-align: left;
    overflow-wrap: anywhere;
}

button {
    width: 100%;
    padding: 13px;
    border: none;
    border-radius: 8px;
    font-weight: bold;
    font-size: 14px;
    cursor: pointer;
    margin-top: 15px;
}

.reset {
    background: transparent;
    border: 1px solid #ef4444;
    color: #ef4444;
}

.hidden {
    display: none !important;
}

#connected-view {
    padding: 30px 5px;
    color: #34d399;
}

#connected-view p {
    color: #94a3b8;
    margin-top: 12px;
    line-height: 1.6;
    font-size: 14px;
}
</style>
</head>

<body>

<div class="container">

    <h1>WhatsApp AI Assistant</h1>

    <span id="status" class="badge initializing">
        INITIALIZING
    </span>

    <div id="auth-view">

        <div class="qr-wrapper">

            <img id="qr-image"
                 class="hidden"
                 alt="WhatsApp QR Code">

            <div id="qr-placeholder">
                Waiting for QR generation...
            </div>

        </div>

        <div class="instructions">
            <b>Connect your WhatsApp:</b><br>
            1. Open WhatsApp on your phone.<br>
            2. Open Linked Devices.<br>
            3. Select Link a Device.<br>
            4. Scan the QR code displayed above.
        </div>

    </div>

    <div id="connected-view" class="hidden">

        <h3>✓ WhatsApp Connected</h3>

        <p>
            Your assistant is online.
            Incoming private messages can now receive
            automatic AI responses.
        </p>

    </div>

    <div class="debug">
        <b>Server status:</b>
        <span id="debug-text">Starting...</span>
    </div>

    <button class="reset" onclick="resetSession()">
        Reset WhatsApp Session
    </button>

</div>

<script>

let previousQR = '';

async function pollStatus() {

    try {

        const response = await fetch('/api/status', {
            cache: 'no-store'
        });

        if (!response.ok) {
            throw new Error('Status request failed');
        }

        const data = await response.json();

        const badge = document.getElementById('status');

        badge.className = 'badge ' + data.status;

        badge.innerText =
            data.status.replace('_', ' ').toUpperCase();

        document.getElementById('debug-text').innerText =
            data.lastLog;

        const authView = document.getElementById('auth-view');
        const connectedView =
            document.getElementById('connected-view');

        if (data.status === 'connected') {

            authView.classList.add('hidden');
            connectedView.classList.remove('hidden');

        } else {

            authView.classList.remove('hidden');
            connectedView.classList.add('hidden');

            const img = document.getElementById('qr-image');
            const placeholder =
                document.getElementById('qr-placeholder');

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

        document.getElementById('debug-text').innerText =
            'Dashboard connection error: ' + error.message;

    }

}

async function resetSession() {

    if (!confirm(
        'Are you sure? This will unlink the current WhatsApp session.'
    )) return;

    try {

        document.getElementById('debug-text').innerText =
            'Resetting session...';

        const response = await fetch('/api/reset', {
            method: 'POST'
        });

        const data = await response.json();

        if (!response.ok) {
            throw new Error(data.error || 'Reset failed');
        }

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
// 4. STATUS API
// ==========================================

app.get('/api/status', (req, res) => {

    res.set('Cache-Control', 'no-store');

    res.json({
        status: connectionState,
        qr: currentQR,
        lastLog
    });

});

// ==========================================
// 5. WHATSAPP CONNECTION ENGINE
// ==========================================

async function initWhatsApp() {

    const generation = ++activeGeneration;

    connectionState = 'initializing';
    currentQR = '';

    updateLog('Connecting to WhatsApp...');

    try {

        const { state, saveCreds } =
            await useMultiFileAuthState(AUTH_DIR);

        // A reset may have happened while auth was loading.
        if (generation !== activeGeneration) return;

        const newSock = makeWASocket({

            auth: state,

            logger: pino({
                level: 'warn'
            }),

            browser: [
                'Chrome',
                'Linux',
                '10.0.0'
            ],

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

        // CONNECTION EVENTS

        newSock.ev.on('connection.update', async (update) => {

            if (generation !== activeGeneration) return;

            const {
                connection,
                lastDisconnect,
                qr
            } = update;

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

                    updateLog('QR successfully generated. Scan it now.');

                } catch (error) {

                    updateLog('QR conversion error: ' + error.message);

                }

            }

            if (connection === 'open') {

                connectionState = 'connected';
                currentQR = '';

                updateLog('WhatsApp successfully connected!');

            }

            if (connection === 'close') {

                if (generation !== activeGeneration) return;

                const statusCode =
                    lastDisconnect?.error?.output?.statusCode;

                const loggedOut =
                    statusCode === DisconnectReason.loggedOut;

                sock = null;
                currentQR = '';
                connectionState = 'initializing';

                updateLog(
                    `Connection closed. Code: ${statusCode}. Reconnecting...`
                );

                if (loggedOut) {

                    try {

                        fs.rmSync(AUTH_DIR, {
                            recursive: true,
                            force: true
                        });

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

        // INCOMING MESSAGES

        newSock.ev.on('messages.upsert', async ({ messages, type }) => {

            if (generation !== activeGeneration) return;

            if (type !== 'notify') return;

            for (const message of messages) {

                if (generation !== activeGeneration) return;

                try {

                    await handleIncomingMessage(message);

                } catch (error) {

                    console.error(
                        'Message processing error:',
                        error.message
                    );

                }

            }

        });

    } catch (error) {

        if (generation !== activeGeneration) return;

        sock = null;
        connectionState = 'initializing';

        updateLog('Connection initialization error: ' + error.message);

        setTimeout(() => {

            if (generation === activeGeneration) {
                initWhatsApp();
            }

        }, 7000);

    }

}

// ==========================================
// 6. SESSION RESET API
// ==========================================

app.post('/api/reset', async (req, res) => {

    try {

        updateLog('Resetting WhatsApp authentication...');

        // Invalidate previous socket event handlers.
        activeGeneration++;

        currentQR = '';
        connectionState = 'initializing';

        const oldSock = sock;
        sock = null;

        if (oldSock) {

            try {

                oldSock.end(undefined);

            } catch (error) {

                console.error('Socket shutdown:', error.message);

            }

        }

        fs.rmSync(AUTH_DIR, {
            recursive: true,
            force: true
        });

        updateLog('Old session removed. Starting fresh connection.');

        res.json({
            success: true,
            message: 'Session reset. New QR will appear shortly.'
        });

        initWhatsApp();

    } catch (error) {

        updateLog('Reset error: ' + error.message);

        res.status(500).json({
            success: false,
            error: error.message
        });

    }

});

// ==========================================
// 7. MESSAGE EXTRACTION
// ==========================================

function extractMessageText(message) {

    let content = message.message;

    // Unwrap supported WhatsApp message wrappers.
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

// ==========================================
// 8. MESSAGE INTELLIGENCE
// ==========================================

async function handleIncomingMessage(message) {

    if (!message?.message || message.key?.fromMe) return;

    const senderJid = message.key?.remoteJid;

    if (!senderJid) return;

    // Only respond to private conversations.
    if (
        senderJid.endsWith('@g.us') ||
        senderJid === 'status@broadcast' ||
        senderJid.endsWith('@newsletter')
    ) return;

    const messageID = message.key.id;

    if (!messageID || processedMessages.has(messageID)) return;

    processedMessages.add(messageID);

    // Keep deduplication memory bounded.
    if (processedMessages.size > 2000) {
        const oldest = processedMessages.values().next().value;
        processedMessages.delete(oldest);
    }

    const text = extractMessageText(message);

    if (!text) return;

    // Per-sender cooldown to prevent reply loops.
    const lastMessage = senderCooldown.get(senderJid) || 0;

    if (Date.now() - lastMessage < 3000) return;

    senderCooldown.set(senderJid, Date.now());

    updateLog('Incoming private message received.');

    // ======================================
    // NATURAL LANGUAGE REMINDERS
    // ======================================

    const reminderMatch = text.match(
        /\bremind(?:\s+me)?\s+(?:in|after)\s+(\d+)\s*(minutes?|mins?|hours?|hrs?)\s+(?:to\s+)?(.+)/i
    );

    if (reminderMatch) {

        const value = Number(reminderMatch[1]);

        const unit = reminderMatch[2].toLowerCase();

        const content = reminderMatch[3].trim();

        if (
            !Number.isSafeInteger(value) ||
            value < 1 ||
            value > 10080 ||
            !content
        ) {

            await sock.sendMessage(senderJid, {
                text: 'Please provide a valid reminder between 1 minute and 7 days.'
            });

            return;

        }

        const multiplier =
            unit.startsWith('hour') || unit.startsWith('hr')
                ? 3600000
                : 60000;

        const triggerAt = Date.now() + value * multiplier;

        reminderQueue.push({

            id: `${Date.now()}-${Math.random()}`,

            targetJid: senderJid,

            content,

            triggerAt

        });

        saveReminders();

        await sock.sendMessage(senderJid, {

            text: `Reminder saved! I will remind you to "${content}" in ${value} ${unit}.`

        });

        updateLog('New reminder saved.');

        return;

    }

    // ======================================
    // OPENAI AUTO REPLY
    // ======================================

    if (!openai) return;

    if (!sock || connectionState !== 'connected') return;

    try {

        const response = await openai.chat.completions.create({

            model: 'gpt-4o-mini',

            messages: [

                {
                    role: 'system',

                    content:
                        'You are a friendly and intelligent WhatsApp assistant. Answer clearly, naturally and concisely. Usually use fewer than 3 sentences. Never claim to have performed an action unless it was actually performed.'
                },

                {
                    role: 'user',

                    content: text.slice(0, 4000)

                }

            ],

            max_tokens: 180,

            temperature: 0.7

        });

        const reply =
            response.choices?.[0]?.message?.content?.trim();

        if (reply && sock && connectionState === 'connected') {

            await sock.sendMessage(senderJid, {
                text: reply.slice(0, 3000)
            });

            updateLog('AI response successfully sent.');

        }

    } catch (error) {

        console.error('OpenAI error:', error.message);

        updateLog('AI response error: ' + error.message);

    }

}

// ==========================================
// 9. REMINDER SCHEDULER
// ==========================================

cron.schedule('*/10 * * * * *', async () => {

    if (
        isSchedulerRunning ||
        connectionState !== 'connected' ||
        !sock
    ) return;

    isSchedulerRunning = true;

    try {

        const now = Date.now();

        for (let i = reminderQueue.length - 1; i >= 0; i--) {

            const item = reminderQueue[i];

            if (now >= item.triggerAt) {

                try {

                    await sock.sendMessage(item.targetJid, {

                        text: `⏰ REMINDER\n\n${item.content}`

                    });

                    reminderQueue.splice(i, 1);

                    saveReminders();

                    updateLog('Reminder successfully delivered.');

                } catch (error) {

                    console.error(
                        'Reminder delivery error:',
                        error.message
                    );

                }

            }

        }

    } finally {

        isSchedulerRunning = false;

    }

});

// ==========================================
// 10. SERVER START
// ==========================================

app.listen(PORT, '0.0.0.0', () => {

    console.log('================================');
    console.log('WhatsApp AI Assistant Started');
    console.log(`Port: ${PORT}`);
    console.log('================================');

    initWhatsApp();

});
