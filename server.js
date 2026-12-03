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

dotenv.config();

const app = express();
const PORT = process.env.PORT || 8080;
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const reminderQueue = [];

let currentPairingCode = "Generating code... Please wait 5 seconds and refresh.";
let qrCodeDataURL = "";
let connectionStatus = "Disconnected";
let isConnecting = false;

// 1. Mobile Web Dashboard
app.get('/', (req, res) => {
    res.send(`
        <!DOCTYPE html>
        <html>
        <head>
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <meta http-equiv="refresh" content="10">
            <title>WhatsApp Bot Dashboard</title>
            <style>
                body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; text-align: center; padding: 25px 15px; background: #0f172a; color: white; }
                .card { background: #1e293b; padding: 25px; border-radius: 12px; max-width: 420px; margin: 0 auto; box-shadow: 0 4px 6px rgba(0,0,0,0.3); }
                .code { font-size: 32px; font-weight: bold; color: #38bdf8; letter-spacing: 5px; background: #0f172a; padding: 15px; border-radius: 8px; margin: 15px 0; border: 2px dashed #38bdf8; }
                .status { font-weight: bold; color: ${connectionStatus === "Connected" ? "#4ade80" : "#f87171"}; }
                .qr-img { width: 220px; height: 220px; margin: 15px auto; border-radius: 8px; background: white; padding: 10px; }
                p { color: #94a3b8; font-size: 14px; line-height: 1.5; }
            </style>
        </head>
        <body>
            <div class="card">
                <h2>WhatsApp Assistant</h2>
                <p>Status: <span class="status">${connectionStatus}</span></p>
                ${connectionStatus === "Connected" ? 
                    '<p style="color:#4ade80; font-size: 18px; margin-top:20px;">✅ Bot is connected and running live!</p>' : 
                    `<div>
                        <p style="color:#f1f5f9; font-weight:600;">Method 1: Enter 8-Digit Code</p>
                        <div class="code">${currentPairingCode}</div>
                        <p>1. Open WhatsApp -> Settings -> Linked Devices<br>2. Tap <b>"Link a Device"</b><br>3. Tap <b>"Link with phone number instead"</b></p>
                        
                        ${qrCodeDataURL ? `
                            <hr style="border: 0; border-top: 1px solid #334155; margin: 20px 0;">
                            <p style="color:#f1f5f9; font-weight:600;">Method 2: Scan QR Code</p>
                            <img src="${qrCodeDataURL}" class="qr-img" alt="QR Code" />
                        ` : ''}
                    </div>`
                }
            </div>
        </body>
        </html>
    `);
});

// 2. WhatsApp Connection Logic
async function initWhatsApp() {
    if (isConnecting) return;
    isConnecting = true;

    try {
        const { state, saveCreds } = await useMultiFileAuthState('auth_session');

        const sock = makeWASocket({
            auth: state,
            logger: pino({ level: 'silent' }),
            browser: ['Chrome (Linux)', '', '']
        });

        // Generate Pairing Code if not registered
        if (!sock.authState.creds.registered) {
            const rawPhone = process.env.PHONE_NUMBER || '';
            const phone = rawPhone.replace(/[^0-9]/g, '');

            if (phone.length >= 10) {
                setTimeout(async () => {
                    try {
                        const code = await sock.requestPairingCode(phone);
                        currentPairingCode = code;
                        console.log(`>>> PAIRING CODE: ${code}`);
                    } catch (e) {
                        console.error('Pairing code error:', e.message);
                    }
                }, 3000);
            }
        }

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                qrCodeDataURL = await QRCode.toDataURL(qr);
            }

            if (connection === 'close') {
                isConnecting = false;
                connectionStatus = "Disconnected";
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
                
                console.log(`Connection closed (status: ${statusCode}). Reconnecting: ${shouldReconnect}`);
                if (shouldReconnect) {
                    setTimeout(() => initWhatsApp(), 5000);
                }
            } else if (connection === 'open') {
                isConnecting = false;
                connectionStatus = "Connected";
                console.log('WhatsApp successfully connected!');
                startScheduler(sock);
            }
        });

        sock.ev.on('creds.update', saveCreds);

        // AI Auto-Reply Handler
        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify') return;
            const msg = messages[0];
            if (!msg.message || msg.key.fromMe) return;

            const senderJid = msg.key.remoteJid;
            const text = msg.message.conversation || msg.message.extendedTextMessage?.text;
            if (!text) return;

            try {
                const ai = await openai.chat.completions.create({
                    model: 'gpt-4o-mini',
                    messages: [
                        { role: 'system', content: 'You are an executive personal assistant on WhatsApp. Keep replies very brief, concise, and helpful (under 2 sentences).' },
                        { role: 'user', content: text }
                    ]
                });
                await sock.sendMessage(senderJid, { text: ai.choices[0].message.content });
            } catch (err) {
                console.error('AI Error:', err.message);
            }
        });

    } catch (err) {
        isConnecting = false;
        console.error('Initialization error:', err.message);
        setTimeout(() => initWhatsApp(), 5000);
    }
}

function startScheduler(sock) {
    cron.schedule('*/15 * * * * *', async () => {
        const now = new Date();
        for (let i = reminderQueue.length - 1; i >= 0; i--) {
            const item = reminderQueue[i];
            if (now >= item.triggerAt) {
                await sock.sendMessage(item.targetJid, { text: `⏰ *REMINDER:* ${item.content}` });
                reminderQueue.splice(i, 1);
            }
        }
    });
}

app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on port ${PORT}`);
    initWhatsApp();
});
