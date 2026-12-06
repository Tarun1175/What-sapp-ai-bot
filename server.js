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

let qrCodeDataURL = "";
let connectionStatus = "Disconnected";

// 1. Web Page showing the Live QR Code
app.get('/', (req, res) => {
    res.send(`
        <!DOCTYPE html>
        <html>
        <head>
            <meta name="viewport" content="width=device-width, initial-scale=1.0">
            <!-- Auto-refreshes page every 8 seconds to keep QR fresh -->
            <meta http-equiv="refresh" content="8">
            <title>WhatsApp Assistant QR</title>
            <style>
                body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; text-align: center; padding: 30px 15px; background: #0b141a; color: white; }
                .card { background: #111b21; padding: 25px; border-radius: 16px; max-width: 400px; margin: 0 auto; box-shadow: 0 4px 15px rgba(0,0,0,0.5); border: 1px solid #202c33; }
                .qr-box { background: white; padding: 16px; border-radius: 12px; display: inline-block; margin: 20px 0; }
                .qr-img { width: 240px; height: 240px; display: block; }
                .status-connected { color: #00a884; font-size: 20px; font-weight: bold; padding: 20px; }
                h2 { color: #e9edef; margin-bottom: 5px; }
                p { color: #8696a0; font-size: 14px; line-height: 1.5; }
            </style>
        </head>
        <body>
            <div class="card">
                <h2>WhatsApp Assistant</h2>
                
                ${connectionStatus === "Connected" ? `
                    <div class="status-connected">
                        ✅ WhatsApp Connected!
                        <p style="color:#e9edef; font-size: 15px; margin-top: 10px;">Your bot is online and automatically replying to chats.</p>
                    </div>
                ` : `
                    <p>Scan with WhatsApp Business to link</p>
                    <div class="qr-box">
                        ${qrCodeDataURL ? 
                            `<img src="${qrCodeDataURL}" class="qr-img" alt="Scan QR Code" />` : 
                            '<p style="color:#000; padding: 80px 0;">Generating QR code... Please wait.</p>'
                        }
                    </div>
                    <p>1. Open WhatsApp Business on your phone<br>2. Tap <b>Settings</b> or <b>3 Dots</b> &gt; <b>Linked Devices</b><br>3. Tap <b>Link a Device</b> &gt; Scan this image</p>
                `}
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
            browser: ['Desktop', 'Chrome', '122.0.0.0']
        });

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            // Generate image whenever a new QR code is emitted
            if (qr) {
                qrCodeDataURL = await QRCode.toDataURL(qr);
                console.log('Fresh QR Code generated.');
            }

            if (connection === 'close') {
                connectionStatus = "Disconnected";
                const statusCode = lastDisconnect?.error?.output?.statusCode;
                const shouldReconnect = statusCode !== DisconnectReason.loggedOut;

                console.log(`Connection closed (${statusCode}). Reconnecting: ${shouldReconnect}`);
                if (shouldReconnect) {
                    setTimeout(() => initWhatsApp(), 3000);
                }
            } else if (connection === 'open') {
                connectionStatus = "Connected";
                qrCodeDataURL = ""; // Clear QR once connected
                console.log('>>> WHATSAPP BUSINESS SUCCESSFULLY CONNECTED! <<<');
                startScheduler(sock);
            }
        });

        sock.ev.on('creds.update', saveCreds);

        // Auto-reply to incoming messages
        sock.ev.on('messages.upsert', async ({ messages, type }) => {
            if (type !== 'notify') return;
            const msg = messages[0];
            if (!msg.message || msg.key.fromMe) return;

            const senderJid = msg.key.remoteJid;
            const text = msg.message.conversation || msg.message.extendedTextMessage?.text;
            if (!text) return;

            console.log(`Received message: "${text}"`);

            try {
                const ai = await openai.chat.completions.create({
                    model: 'gpt-4o-mini',
                    messages: [
                        { role: 'system', content: 'You are an intelligent executive assistant on WhatsApp. Reply helpfully, politely, and concisely (under 2 sentences).' },
                        { role: 'user', content: text }
                    ]
                });
                await sock.sendMessage(senderJid, { text: ai.choices[0].message.content });
            } catch (err) {
                console.error('AI Error:', err.message);
            }
        });

    } catch (err) {
        console.error('Init error:', err.message);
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
