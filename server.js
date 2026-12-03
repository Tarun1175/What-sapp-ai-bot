
import express from 'express';
import makeWASocket, { 
    useMultiFileAuthState, 
    DisconnectReason 
} from '@whiskeysockets/baileys';
import pino from 'pino';
import cron from 'node-cron';
import OpenAI from 'openai';
import dotenv from 'dotenv';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const reminderQueue = [];

let currentPairingCode = "Generating code... Please wait 5 seconds and refresh.";
let connectionStatus = "Disconnected";

// 1. Mobile Web Dashboard
app.get('/', (req, res) => {
    res.send(`
        <!DOCTYPE html>
        <html>
        <head>
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <title>WhatsApp Bot Dashboard</title>
            <style>
                body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; text-align: center; padding: 30px 15px; background: #0f172a; color: white; }
                .card { background: #1e293b; padding: 25px; border-radius: 12px; max-width: 400px; margin: 0 auto; box-shadow: 0 4px 6px rgba(0,0,0,0.3); }
                .code { font-size: 28px; font-weight: bold; color: #38bdf8; letter-spacing: 4px; background: #0f172a; padding: 15px; border-radius: 8px; margin: 20px 0; border: 1px dashed #38bdf8; }
                .status { font-weight: bold; color: #4ade80; }
                p { color: #94a3b8; font-size: 14px; line-height: 1.6; }
            </style>
        </head>
        <body>
            <div class="card">
                <h2>WhatsApp Assistant</h2>
                <p>Status: <span class="status">${connectionStatus}</span></p>
                ${connectionStatus === "Connected" ? 
                    '<p style="color:#4ade80; font-size: 18px;">✅ Bot is connected and running!</p>' : 
                    `<div>
                        <p>Enter this code in WhatsApp:</p>
                        <div class="code">${currentPairingCode}</div>
                        <p>1. Open WhatsApp -> Settings -> Linked Devices<br>2. Tap "Link a Device"<br>3. Tap "Link with phone number instead"<br>4. Enter the code above</p>
                    </div>`
                }
            </div>
        </body>
        </html>
    `);
});

// 2. WhatsApp Connection Logic
async function initWhatsApp() {
    try {
        const { state, saveCreds } = await useMultiFileAuthState('auth_session');

        const sock = makeWASocket({
            auth: state,
            logger: pino({ level: 'silent' }),
            browser: ['Ubuntu', 'Chrome', '20.0.04']
        });

        if (!sock.authState.creds.registered) {
            const phone = process.env.PHONE_NUMBER?.replace(/[^0-9]/g, '');
            if (phone) {
                setTimeout(async () => {
                    try {
                        const code = await sock.requestPairingCode(phone);
                        currentPairingCode = code;
                        console.log(`Pairing code generated: ${code}`);
                    } catch (e) {
                        console.error('Pairing code error:', e.message);
                        currentPairingCode = "Error generating code. Refresh in a few seconds.";
                    }
                }, 4000);
            } else {
                currentPairingCode = "Error: PHONE_NUMBER not set in Railway variables!";
            }
        }

        sock.ev.on('connection.update', (update) => {
            const { connection, lastDisconnect } = update;
            if (connection === 'close') {
                connectionStatus = "Disconnected";
                const reconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut;
                if (reconnect) {
                    setTimeout(() => initWhatsApp(), 5000);
                }
            } else if (connection === 'open') {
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
                        { role: 'system', content: 'You are an intelligent executive assistant on WhatsApp. Keep replies very brief, concise, and professional (under 2 sentences).' },
                        { role: 'user', content: text }
                    ]
                });
                await sock.sendMessage(senderJid, { text: ai.choices[0].message.content });
            } catch (err) {
                console.error('AI Error:', err.message);
            }
        });
    } catch (err) {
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
