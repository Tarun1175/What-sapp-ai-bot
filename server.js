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

dotenv.config();

const app = express();
const PORT = process.env.PORT || 8080;
const AUTH_DIR = 'session_auth';
const STUDENTS_FILE = 'students.json';

const openai = process.env.OPENAI_API_KEY
    ? new OpenAI({ apiKey: process.env.OPENAI_API_KEY })
    : null;

app.use(express.json());

// Application State
let sock = null;
let currentQR = '';
let connectionState = 'initializing';
let lastLog = 'Starting server engine...';

// Load or Initialize Students Database
let students = [];
if (fs.existsSync(STUDENTS_FILE)) {
    try {
        students = JSON.parse(fs.readFileSync(STUDENTS_FILE, 'utf8'));
    } catch (e) {
        students = [];
    }
}

function saveStudents() {
    const temp = `${STUDENTS_FILE}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(students, null, 2));
    fs.renameSync(temp, STUDENTS_FILE);
}

function updateLog(msg) {
    lastLog = msg;
    console.log(`[TUTOR BOT] ${msg}`);
}

// ==========================================
// 1. TUTOR FEE MANAGEMENT WEB DASHBOARD
// ==========================================
app.get('/', (req, res) => {
    res.send(`<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0">
    <title>Tutor Fee Reminders & WhatsApp Manager</title>
    <style>
        * { box-sizing: border-box; margin: 0; padding: 0; }
        body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0f172a; color: #f8fafc; padding: 15px; }
        .container { max-width: 800px; margin: 0 auto; }
        header { text-align: center; margin-bottom: 20px; }
        h1 { color: #38bdf8; font-size: 22px; }
        p.subtitle { color: #94a3b8; font-size: 13px; margin-top: 4px; }
        
        /* Navigation Tabs */
        .nav-tabs { display: flex; gap: 8px; margin-bottom: 20px; background: #1e293b; padding: 6px; border-radius: 12px; }
        .nav-btn { flex: 1; padding: 12px; background: transparent; border: none; color: #94a3b8; font-weight: 600; border-radius: 8px; cursor: pointer; font-size: 13px; }
        .nav-btn.active { background: #0284c7; color: white; }
        .badge-count { background: #ef4444; color: white; font-size: 11px; padding: 2px 7px; border-radius: 10px; margin-left: 5px; }

        .card { background: #1e293b; border: 1px solid #334155; border-radius: 14px; padding: 20px; margin-bottom: 20px; }
        .panel { display: none; }
        .panel.active { display: block; }

        /* Approval Cards */
        .approval-card { background: #0f172a; border: 1px solid #f59e0b; border-radius: 10px; padding: 16px; margin-bottom: 15px; }
        .approval-header { display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px; }
        .student-name { font-weight: bold; font-size: 16px; color: #f8fafc; }
        .fee-tag { background: #78350f; color: #fde68a; font-weight: bold; padding: 4px 10px; border-radius: 6px; font-size: 13px; }
        textarea.msg-preview { width: 100%; background: #1e293b; border: 1px solid #475569; color: #e2e8f0; border-radius: 8px; padding: 10px; font-size: 13px; margin: 10px 0; resize: vertical; min-height: 80px; }
        .btn-group { display: flex; gap: 8px; }
        .btn-approve { flex: 2; background: #059669; color: white; border: none; padding: 10px; border-radius: 8px; font-weight: bold; cursor: pointer; }
        .btn-paid { flex: 1; background: #3b82f6; color: white; border: none; padding: 10px; border-radius: 8px; font-weight: 600; cursor: pointer; }
        .btn-skip { background: #475569; color: white; border: none; padding: 10px 14px; border-radius: 8px; cursor: pointer; }

        /* Student Sheet / Table */
        .form-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 15px; }
        input, select { width: 100%; padding: 11px; background: #0f172a; border: 1px solid #334155; border-radius: 8px; color: white; font-size: 13px; }
        .btn-primary { width: 100%; padding: 12px; background: #0284c7; color: white; border: none; border-radius: 8px; font-weight: bold; cursor: pointer; }
        
        table { width: 100%; border-collapse: collapse; margin-top: 15px; font-size: 13px; }
        th, td { padding: 10px; text-align: left; border-bottom: 1px solid #334155; }
        th { color: #94a3b8; font-weight: 600; }
        .status-pill { padding: 3px 8px; border-radius: 12px; font-size: 11px; font-weight: bold; }
        .status-paid { background: #065f46; color: #34d399; }
        .status-due { background: #78350f; color: #fbbf24; }
        .status-sent { background: #1e3a8a; color: #60a5fa; }
        .btn-delete { color: #ef4444; background: none; border: none; cursor: pointer; font-size: 14px; }

        /* Connection Section */
        .qr-box { background: white; padding: 10px; border-radius: 10px; display: inline-block; margin: 15px 0; }
        .qr-box img { width: 220px; height: 220px; display: block; }
        .code-display { font-size: 28px; font-weight: bold; letter-spacing: 5px; color: #38bdf8; background: #0f172a; border: 2px dashed #0284c7; padding: 12px; border-radius: 8px; margin: 10px 0; }
        .badge { padding: 6px 12px; border-radius: 20px; font-size: 11px; font-weight: bold; text-transform: uppercase; }
        .connected { background: #065f46; color: #34d399; }
        .initializing { background: #78350f; color: #fbbf24; }
    </style>
</head>
<body>
    <div class="container">
        <header>
            <h1>Tutor Fee Automation</h1>
            <p class="subtitle">Review fees, approve message drafts, and dispatch WhatsApp reminders</p>
        </header>

        <div class="nav-tabs">
            <button class="nav-btn active" onclick="switchTab('approvals')">
                🔔 Approvals <span id="approval-badge" class="badge-count" style="display:none;">0</span>
            </button>
            <button class="nav-btn" onclick="switchTab('students')">📋 Student List</button>
            <button class="nav-btn" onclick="switchTab('connection')">📱 WhatsApp Status</button>
        </div>

        <!-- 1. APPROVALS PANEL -->
        <div id="panel-approvals" class="panel active">
            <div id="approvals-container">
                <p style="text-align: center; color: #94a3b8; padding: 30px 0;">Checking for fees due today...</p>
            </div>
        </div>

        <!-- 2. STUDENTS SPREADSHEET PANEL -->
        <div id="panel-students" class="panel">
            <div class="card">
                <h3 style="margin-bottom: 15px; font-size: 15px; color: #38bdf8;">Add New Student</h3>
                <div class="form-grid">
                    <input type="text" id="stu-name" placeholder="Student / Parent Name" />
                    <input type="tel" id="stu-phone" placeholder="WhatsApp (e.g. 15551234567)" />
                    <input type="number" id="stu-amount" placeholder="Fee Amount (e.g. 150)" />
                    <select id="stu-day">
                        <option value="">Due Day of Every Month</option>
                        ${Array.from({length: 31}, (_, i) => `<option value="${i+1}">${i+1}th of every month</option>`).join('')}
                    </select>
                </div>
                <button class="btn-primary" onclick="addStudent()">+ Save Student to List</button>
            </div>

            <div class="card" style="overflow-x: auto;">
                <h3 style="margin-bottom: 10px; font-size: 15px; color: #38bdf8;">All Enrolled Students</h3>
                <table>
                    <thead>
                        <tr>
                            <th>Student</th>
                            <th>Phone</th>
                            <th>Fee</th>
                            <th>Due Day</th>
                            <th>Status</th>
                            <th></th>
                        </tr>
                    </thead>
                    <tbody id="students-table-body">
                        <!-- Populated dynamically -->
                    </tbody>
                </table>
            </div>
        </div>

        <!-- 3. WHATSAPP CONNECTION PANEL -->
        <div id="panel-connection" class="panel">
            <div class="card" style="text-align: center;">
                <div style="margin-bottom: 15px;">
                    Status: <span id="conn-badge" class="badge initializing">INITIALIZING</span>
                </div>

                <div id="auth-controls">
                    <div class="qr-box">
                        <img id="qr-img" src="" style="display:none;" />
                        <div id="qr-wait" style="color:black; padding: 90px 20px; font-size:12px; font-weight:bold;">Loading QR Code...</div>
                    </div>
                    <p style="font-size: 12px; color: #94a3b8;">Scan with WhatsApp &gt; Linked Devices</p>

                    <hr style="border:0; border-top:1px solid #334155; margin:15px 0;">

                    <p style="font-size: 13px; font-weight:bold; margin-bottom: 8px;">Or Link with Phone Number</p>
                    <input type="tel" id="pair-phone" placeholder="Enter phone with country code" style="max-width: 300px; margin-bottom: 10px;" />
                    <br>
                    <button class="btn-primary" style="max-width: 300px;" onclick="getPairCode()">Generate 8-Digit Code</button>
                    <div id="pair-result" style="display:none;">
                        <div class="code-display" id="pair-code-txt">----</div>
                    </div>
                </div>

                <div id="connected-notice" style="display:none; color: #34d399; padding: 20px 0;">
                    <h3>✓ WhatsApp Connected Live</h3>
                    <p style="color: #94a3b8; font-size: 13px; margin-top: 5px;">Your phone is linked. Fee reminders will be dispatched from your number upon approval.</p>
                </div>
            </div>
        </div>
    </div>

    <script>
        // Request Web Browser Notification Permission
        if ("Notification" in window && Notification.permission !== "granted") {
            Notification.requestPermission();
        }

        function switchTab(name) {
            document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
            document.querySelectorAll('.panel').forEach(p => p.classList.remove('active'));
            
            event.target.classList.add('active');
            document.getElementById('panel-' + name).classList.add('active');

            if (name === 'approvals') loadApprovals();
            if (name === 'students') loadStudents();
        }

        // 1. Load Approvals Queue
        async function loadApprovals() {
            const res = await fetch('/api/approvals');
            const list = await res.json();
            const container = document.getElementById('approvals-container');
            const badge = document.getElementById('approval-badge');

            if (list.length > 0) {
                badge.innerText = list.length;
                badge.style.display = 'inline-block';

                // Send browser notification if permission granted
                if (Notification.permission === "granted") {
                    new Notification("Fee Reminders Pending!", {
                        body: list.length + " student(s) have tuition fees due. Tap to approve.",
                        icon: "https://cdn-icons-png.flaticon.com/512/888/888879.png"
                    });
                }

                container.innerHTML = list.map(item => `
                    <div class="approval-card" id="card-\${item.id}">
                        <div class="approval-header">
                            <span class="student-name">\${item.name}</span>
                            <span class="fee-tag">$\${item.amount} DUE</span>
                        </div>
                        <p style="font-size:12px; color:#94a3b8;">WhatsApp: \${item.phone}</p>
                        <textarea class="msg-preview" id="msg-\${item.id}">\${item.draftMessage}</textarea>
                        <div class="btn-group">
                            <button class="btn-approve" onclick="approveAndSend('\${item.id}')">✓ Approve & Send WhatsApp</button>
                            <button class="btn-paid" onclick="markPaid('\${item.id}')">Mark Paid</button>
                            <button class="btn-skip" onclick="skipApproval('\${item.id}')">Snooze</button>
                        </div>
                    </div>
                `).join('');
            } else {
                badge.style.display = 'none';
                container.innerHTML = '<div class="card" style="text-align:center; color:#94a3b8; padding:30px 0;"><h3 style="color:#34d399; margin-bottom:8px;">✓ All Caught Up!</h3><p style="font-size:13px;">No pending fee reminders waiting for approval right now.</p></div>';
            }
        }

        async function approveAndSend(id) {
            const btn = event.target;
            btn.innerText = 'Sending message...';
            btn.disabled = true;

            const customText = document.getElementById('msg-' + id).value;

            const res = await fetch('/api/approve-reminder', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id, message: customText })
            });

            const data = await res.json();
            if (data.success) {
                document.getElementById('card-' + id).remove();
                alert('✅ Reminder delivered to student via WhatsApp!');
                loadApprovals();
            } else {
                alert('Error: ' + data.error);
                btn.innerText = '✓ Approve & Send WhatsApp';
                btn.disabled = false;
            }
        }

        async function markPaid(id) {
            await fetch('/api/mark-paid/' + id, { method: 'POST' });
            document.getElementById('card-' + id).remove();
            loadApprovals();
        }

        function skipApproval(id) {
            document.getElementById('card-' + id).remove();
        }

        // 2. Load Students
        async function loadStudents() {
            const res = await fetch('/api/students');
            const students = await res.json();
            const body = document.getElementById('students-table-body');

            body.innerHTML = students.map(s => `
                <tr>
                    <td><b>\${s.name}</b></td>
                    <td>\${s.phone}</td>
                    <td>$\${s.amount}</td>
                    <td>\${s.dueDay}th of month</td>
                    <td><span class="status-pill status-\${s.status || 'due'}">\${(s.status || 'due').toUpperCase()}</span></td>
                    <td><button class="btn-delete" onclick="deleteStudent('\${s.id}')">✕</button></td>
                </tr>
            `).join('');
        }

        async function addStudent() {
            const name = document.getElementById('stu-name').value.trim();
            const phone = document.getElementById('stu-phone').value.replace(/[^0-9]/g, '');
            const amount = document.getElementById('stu-amount').value.trim();
            const dueDay = document.getElementById('stu-day').value;

            if (!name || !phone || !amount || !dueDay) {
                alert('Please fill out all fields');
                return;
            }

            await fetch('/api/students', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name, phone, amount, dueDay: parseInt(dueDay) })
            });

            document.getElementById('stu-name').value = '';
            document.getElementById('stu-phone').value = '';
            document.getElementById('stu-amount').value = '';
            document.getElementById('stu-day').value = '';

            loadStudents();
            loadApprovals();
            alert('Student added successfully!');
        }

        async function deleteStudent(id) {
            if (!confirm('Remove this student from the list?')) return;
            await fetch('/api/students/' + id, { method: 'DELETE' });
            loadStudents();
        }

        // 3. WhatsApp Status & Pairing
        async function pollStatus() {
            try {
                const res = await fetch('/api/status');
                const data = await res.json();

                const badge = document.getElementById('conn-badge');
                badge.className = 'badge ' + data.status;
                badge.innerText = data.status.toUpperCase();

                if (data.status === 'connected') {
                    document.getElementById('auth-controls').style.display = 'none';
                    document.getElementById('connected-notice').style.display = 'block';
                } else {
                    document.getElementById('auth-controls').style.display = 'block';
                    document.getElementById('connected-notice').style.display = 'none';
                    if (data.qr) {
                        document.getElementById('qr-img').src = data.qr;
                        document.getElementById('qr-img').style.display = 'block';
                        document.getElementById('qr-wait').style.display = 'none';
                    }
                }
            } catch(e) {}
        }

        async function getPairCode() {
            const p = document.getElementById('pair-phone').value.replace(/[^0-9]/g, '');
            if (!p || p.length < 8) return alert('Enter phone number with country code');
            
            const res = await fetch('/api/request-code?phone=' + p);
            const data = await res.json();
            if (data.code) {
                document.getElementById('pair-code-txt').innerText = data.code;
                document.getElementById('pair-result').style.display = 'block';
            } else {
                alert(data.error || 'Failed to get code. Try scanning QR.');
            }
        }

        setInterval(pollStatus, 3000);
        pollStatus();
        loadApprovals();
    </script>
</body>
</html>`);
});

// ==========================================
// 2. BACKEND API ENDPOINTS
// ==========================================

// Get Pending Approvals (Students due today or overdue who haven't paid)
app.get('/api/approvals', (req, res) => {
    const today = new Date().getDate();
    const currentMonthKey = `${new Date().getFullYear()}-${new Date().getMonth() + 1}`;

    const pending = students
        .filter(s => {
            // Check if due day is today or overdue, and not paid this month
            const isDue = (today >= s.dueDay);
            const notPaid = (s.lastPaidMonth !== currentMonthKey);
            return isDue && notPaid && s.status !== 'sent';
        })
        .map(s => ({
            id: s.id,
            name: s.name,
            phone: s.phone,
            amount: s.amount,
            draftMessage: `Hi ${s.name}, this is a gentle reminder that your tuition fee of $${s.amount} is due for this month. Kindly let me know once transferred. Thank you!`
        }));

    res.json(pending);
});

// Tutor Clicks "Approve & Send"
app.post('/api/approve-reminder', async (req, res) => {
    const { id, message } = req.body;
    const student = students.find(s => s.id === id);

    if (!student) {
        return res.status(404).json({ success: false, error: 'Student not found.' });
    }

    if (!sock || connectionState !== 'connected') {
        return res.status(400).json({ success: false, error: 'WhatsApp is not connected! Go to WhatsApp Status tab.' });
    }

    try {
        const jid = `${student.phone}@s.whatsapp.net`;
        await sock.sendMessage(jid, { text: message });

        student.status = 'sent';
        student.lastSentDate = new Date().toISOString();
        saveStudents();

        updateLog(`Fee reminder sent to ${student.name} (${student.phone})`);
        res.json({ success: true });
    } catch (err) {
        updateLog(`Send error: ${err.message}`);
        res.status(500).json({ success: false, error: err.message });
    }
});

// Tutor Clicks "Mark Paid"
app.post('/api/mark-paid/:id', (req, res) => {
    const currentMonthKey = `${new Date().getFullYear()}-${new Date().getMonth() + 1}`;
    const student = students.find(s => s.id === req.params.id);

    if (student) {
        student.status = 'paid';
        student.lastPaidMonth = currentMonthKey;
        saveStudents();
    }
    res.json({ success: true });
});

// Student Management
app.get('/api/students', (req, res) => res.json(students));

app.post('/api/students', (req, res) => {
    const { name, phone, amount, dueDay } = req.body;
    const newStudent = {
        id: `${Date.now()}`,
        name,
        phone,
        amount,
        dueDay,
        status: 'due',
        lastPaidMonth: ''
    };
    students.push(newStudent);
    saveStudents();
    res.json({ success: true });
});

app.delete('/api/students/:id', (req, res) => {
    students = students.filter(s => s.id !== req.params.id);
    saveStudents();
    res.json({ success: true });
});

// WhatsApp Engine Status & Pairing APIs
app.get('/api/status', (req, res) => {
    res.json({ status: connectionState, qr: currentQR, lastLog });
});

app.get('/api/request-code', async (req, res) => {
    const phone = (req.query.phone || '').replace(/[^0-9]/g, '');
    if (!sock) return res.json({ error: 'Server initializing. Wait 5 seconds.' });
    try {
        const code = await sock.requestPairingCode(phone);
        res.json({ code });
    } catch (e) {
        res.json({ error: e.message });
    }
});

// ==========================================
// 3. CORE WHATSAPP CONNECTION ENGINE
// ==========================================
async function initWhatsApp() {
    connectionState = 'initializing';
    updateLog('Connecting to WhatsApp Web...');

    try {
        const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: [2, 3000, 1015901307] }));
        const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

        sock = makeWASocket({
            version,
            auth: state,
            logger: pino({ level: 'silent' }),
            browser: ['Mac OS', 'Safari', '17.4.1'],
            printQRInTerminal: false,
            connectTimeoutMs: 60000
        });

        sock.ev.on('creds.update', saveCreds);

        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                currentQR = await QRCode.toDataURL(qr);
                connectionState = 'waiting_qr';
                updateLog('QR ready to scan.');
            }

            if (connection === 'open') {
                connectionState = 'connected';
                currentQR = '';
                updateLog('WhatsApp linked and active!');
            }

            if (connection === 'close') {
                const code = lastDisconnect?.error?.output?.statusCode;
                const loggedOut = code === DisconnectReason.loggedOut;
                connectionState = 'initializing';
                currentQR = '';
                
                if (loggedOut && fs.existsSync(AUTH_DIR)) {
                    fs.rmSync(AUTH_DIR, { recursive: true, force: true });
                }
                setTimeout(() => initWhatsApp(), loggedOut ? 2000 : 4000);
            }
        });

    } catch (err) {
        updateLog(`Init error: ${err.message}`);
        setTimeout(() => initWhatsApp(), 5000);
    }
}

app.listen(PORT, '0.0.0.0', () => {
    updateLog(`Tutor Platform online on port ${PORT}`);
    initWhatsApp();
});
