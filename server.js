import express from 'express';
import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import cron from 'node-cron';
import fs from 'fs';
import path from 'path';

const app = express();
const PORT = process.env.PORT || 8080;

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Persistent Storage Directories
const DATA_DIR = path.resolve('./data');
const STUDENTS_FILE = path.join(DATA_DIR, 'students.json');
const AUTH_DIR = path.resolve('./auth_session');

if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}
if (!fs.existsSync(STUDENTS_FILE)) {
  fs.writeFileSync(STUDENTS_FILE, JSON.stringify([], null, 2));
}

function loadStudents() {
  try {
    const raw = fs.readFileSync(STUDENTS_FILE, 'utf-8');
    return JSON.parse(raw);
  } catch (e) {
    return [];
  }
}

function saveStudents(students) {
  fs.writeFileSync(STUDENTS_FILE, JSON.stringify(students, null, 2));
}

// WhatsApp Baileys State
let sock = null;
let qrCodeDataUrl = null;
let isWhatsAppConnected = false;
let isStarting = false;
let lastStatusNote = 'Initializing...';

async function startWhatsApp(isReset = false) {
  if (isStarting) return;
  isStarting = true;

  try {
    if (isReset) {
      if (sock) {
        try { sock.end(); } catch (e) {}
        sock = null;
      }
      if (fs.existsSync(AUTH_DIR)) {
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
      }
      isWhatsAppConnected = false;
      qrCodeDataUrl = null;
    }

    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: ['Chrome (Linux)', '', ''],
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 0,
      keepAliveIntervalMs: 10000
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          qrCodeDataUrl = await QRCode.toDataURL(qr, { width: 300, margin: 2 });
          lastStatusNote = 'Ready to scan QR code or enter pairing code.';
        } catch (err) {
          console.error('QR generation error:', err);
        }
      }

      if (connection === 'close') {
        isWhatsAppConnected = false;
        isStarting = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const isLoggedOut = statusCode === DisconnectReason.loggedOut;
        
        lastStatusNote = `Disconnected (code: ${statusCode || 'unknown'}).`;
        console.log(`WhatsApp closed. Status: ${statusCode}, LoggedOut: ${isLoggedOut}`);

        if (isLoggedOut) {
          // If logged out, wipe session so a fresh QR is generated immediately
          if (fs.existsSync(AUTH_DIR)) {
            fs.rmSync(AUTH_DIR, { recursive: true, force: true });
          }
          qrCodeDataUrl = null;
          setTimeout(() => startWhatsApp(true), 3000);
        } else {
          setTimeout(() => startWhatsApp(false), 5000);
        }
      } else if (connection === 'open') {
        isWhatsAppConnected = true;
        isStarting = false;
        qrCodeDataUrl = null;
        lastStatusNote = 'Connected & ready to send messages!';
        console.log('>>> WhatsApp is Connected and Active!');
      }
    });
  } catch (err) {
    isStarting = false;
    lastStatusNote = 'Start error: ' + err.message;
    console.error('Socket start failure:', err);
    setTimeout(() => startWhatsApp(false), 5000);
  }
}

// Initial Boot
startWhatsApp();

// Daily Cron Job (09:00 AM)
cron.schedule('0 9 * * *', () => {
  const students = loadStudents();
  const today = new Date();
  const currentDay = today.getDate();
  const currentMonth = today.getFullYear() + '-' + (today.getMonth() + 1);

  let updated = false;
  students.forEach((s) => {
    if (currentDay >= parseInt(s.dueDay, 10) && s.lastPaidMonth !== currentMonth) {
      if (s.status !== 'due' && s.status !== 'sent') {
        s.status = 'due';
        updated = true;
      }
    }
  });

  if (updated) saveStudents(students);
});

// API Routes

// 1. Connection Status
app.get('/api/status', (req, res) => {
  res.json({
    connected: isWhatsAppConnected,
    qr: qrCodeDataUrl,
    note: lastStatusNote
  });
});

// 2. Reset Session
app.post('/api/reset-session', async (req, res) => {
  try {
    console.log('Manual session reset requested from dashboard...');
    isStarting = false;
    await startWhatsApp(true);
    res.json({ success: true, message: 'Session cleared. Fresh QR code is generating...' });
  } catch (err) {
    res.status(500).json({ error: 'Failed to reset session: ' + err.message });
  }
});

// 3. Request 8-Digit Pairing Code
app.get('/api/request-code', async (req, res) => {
  try {
    const rawPhone = req.query.phone;
    if (!rawPhone) {
      return res.status(400).json({ error: 'Please enter your phone number.' });
    }
    if (!sock) {
      return res.status(500).json({ error: 'WhatsApp service is initializing. Try again in 5 seconds.' });
    }

    const cleanPhone = String(rawPhone).replace(/[^0-9]/g, '');
    if (cleanPhone.length < 8) {
      return res.status(400).json({ error: 'Phone number too short. Include country code (e.g. 15551234567 or 919876543210).' });
    }

    const code = await sock.requestPairingCode(cleanPhone);
    res.json({ success: true, code });
  } catch (err) {
    console.error('Pairing code error:', err);
    res.status(500).json({ error: err.message || 'Failed to request code. Click Reset Session and try again.' });
  }
});

// 4. Student CRUD
app.get('/api/students', (req, res) => {
  res.json(loadStudents());
});

app.post('/api/students', (req, res) => {
  try {
    const { name, phone, amount, dueDay } = req.body;
    if (!name || !phone || !amount || !dueDay) {
      return res.status(400).json({ error: 'All fields are required.' });
    }

    const cleanPhone = String(phone).replace(/[^0-9]/g, '');
    if (cleanPhone.length < 7) {
      return res.status(400).json({ error: 'Enter full phone number with country code.' });
    }

    const students = loadStudents();
    const newStudent = {
      id: String(Date.now()),
      name: String(name).trim(),
      phone: cleanPhone,
      amount: String(amount).trim(),
      dueDay: parseInt(dueDay, 10),
      status: 'pending',
      lastPaidMonth: ''
    };

    students.push(newStudent);
    saveStudents(students);
    res.json({ success: true, student: newStudent });
  } catch (err) {
    res.status(500).json({ error: 'Failed to add student: ' + err.message });
  }
});

app.delete('/api/students/:id', (req, res) => {
  try {
    let students = loadStudents();
    students = students.filter((s) => String(s.id) !== String(req.params.id));
    saveStudents(students);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Failed to delete student.' });
  }
});

// 5. Approvals List
app.get('/api/approvals', (req, res) => {
  const students = loadStudents();
  const today = new Date();
  const currentDay = today.getDate();
  const currentMonthKey = today.getFullYear() + '-' + (today.getMonth() + 1);

  const pending = students
    .filter((s) => {
      const isDue = currentDay >= parseInt(s.dueDay, 10);
      const notPaidThisMonth = s.lastPaidMonth !== currentMonthKey;
      return isDue && notPaidThisMonth && s.status !== 'sent';
    })
    .map((s) => ({
      id: s.id,
      name: s.name,
      phone: s.phone,
      amount: s.amount,
      dueDay: s.dueDay,
      draftMessage: `Hello ${s.name}, this is a friendly reminder that your monthly tutoring fee of $${s.amount} is due on the ${s.dueDay}th. Please arrange payment at your convenience. Thank you!`
    }));

  res.json(pending);
});

// 6. Send Approved Reminder
app.post('/api/approve-reminder', async (req, res) => {
  try {
    const { studentId, message } = req.body;

    if (!studentId || !message) {
      return res.status(400).json({ error: 'Missing student ID or message.' });
    }

    if (!isWhatsAppConnected || !sock) {
      return res.status(400).json({
        error: 'WhatsApp is NOT connected. Go to the "WhatsApp" tab to link your device first.'
      });
    }

    const students = loadStudents();
    const student = students.find((s) => String(s.id) === String(studentId));
    if (!student) {
      return res.status(404).json({ error: 'Student record not found.' });
    }

    const cleanPhone = String(student.phone).replace(/[^0-9]/g, '');
    const jid = `${cleanPhone}@s.whatsapp.net`;
    await sock.sendMessage(jid, { text: String(message).trim() });

    student.status = 'sent';
    saveStudents(students);

    res.json({ success: true, message: `Message sent to ${student.name} (+${cleanPhone})` });
  } catch (err) {
    console.error('Error sending reminder:', err);
    res.status(500).json({ error: 'WhatsApp delivery failed: ' + (err.message || 'Unknown network error') });
  }
});

// 7. Direct / Test Message
app.post('/api/send-direct', async (req, res) => {
  try {
    const { phone, message } = req.body;

    if (!phone || !message) {
      return res.status(400).json({ error: 'Recipient phone and message are required.' });
    }

    if (!isWhatsAppConnected || !sock) {
      return res.status(400).json({
        error: 'WhatsApp is NOT connected. Please link your phone on the WhatsApp tab.'
      });
    }

    const cleanPhone = String(phone).replace(/[^0-9]/g, '');
    const jid = `${cleanPhone}@s.whatsapp.net`;
    await sock.sendMessage(jid, { text: String(message).trim() });

    res.json({ success: true, message: `Direct message delivered to +${cleanPhone}` });
  } catch (err) {
    console.error('Error in send-direct:', err);
    res.status(500).json({ error: 'Delivery failed: ' + (err.message || 'Check recipient number') });
  }
});

// 8. Mark Paid
app.post('/api/mark-paid/:id', (req, res) => {
  try {
    const students = loadStudents();
    const student = students.find((s) => String(s.id) === String(req.params.id));

    if (!student) {
      return res.status(404).json({ error: 'Student not found.' });
    }

    const today = new Date();
    student.status = 'paid';
    student.lastPaidMonth = today.getFullYear() + '-' + (today.getMonth() + 1);
    saveStudents(students);

    res.json({ success: true, message: `Marked ${student.name} as paid for this month.` });
  } catch (err) {
    res.status(500).json({ error: 'Failed to update status.' });
  }
});

// 9. Dashboard UI
app.get('/', (req, res) => {
  res.send(getDashboardHtml());
});

function getDashboardHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>Tutor Fee Automation</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { background-color: #f1f5f9; color: #1e293b; padding-bottom: 50px; }
    header { background: #0f172a; color: white; padding: 16px 20px; display: flex; justify-content: space-between; align-items: center; }
    header h1 { font-size: 1.1rem; font-weight: 600; }
    .status-badge { font-size: 0.8rem; padding: 4px 10px; border-radius: 20px; font-weight: 600; }
    .connected { background: #22c55e; color: white; }
    .disconnected { background: #ef4444; color: white; }
    nav { display: flex; background: white; border-bottom: 1px solid #e2e8f0; position: sticky; top: 0; z-index: 10; }
    nav button { flex: 1; padding: 14px 10px; border: none; background: none; font-size: 0.9rem; font-weight: 600; color: #64748b; cursor: pointer; border-bottom: 3px solid transparent; }
    nav button.active { color: #2563eb; border-bottom-color: #2563eb; background: #f8fafc; }
    .container { max-width: 700px; margin: 16px auto; padding: 0 14px; }
    .tab-content { display: none; }
    .tab-content.active { display: block; }
    .card { background: white; border-radius: 12px; padding: 16px; margin-bottom: 14px; box-shadow: 0 1px 3px rgba(0,0,0,0.06); border: 1px solid #e2e8f0; }
    .card h2 { font-size: 1.05rem; margin-bottom: 10px; color: #0f172a; }
    .form-group { margin-bottom: 12px; }
    .form-group label { display: block; font-size: 0.82rem; font-weight: 600; color: #475569; margin-bottom: 4px; }
    .form-group input, .form-group textarea { width: 100%; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 0.95rem; }
    .btn { display: inline-block; width: 100%; padding: 12px; border-radius: 8px; border: none; font-size: 0.92rem; font-weight: 600; cursor: pointer; text-align: center; }
    .btn-primary { background: #2563eb; color: white; }
    .btn-success { background: #16a34a; color: white; }
    .btn-danger { background: #dc2626; color: white; }
    .btn-secondary { background: #e2e8f0; color: #334155; }
    .btn-group { display: flex; gap: 8px; margin-top: 10px; }
    .student-item { display: flex; justify-content: space-between; align-items: center; padding: 10px 0; border-bottom: 1px solid #f1f5f9; }
    .student-item:last-child { border-bottom: none; }
    .empty-state { text-align: center; color: #94a3b8; padding: 25px 10px; font-size: 0.9rem; }
    .qr-container { text-align: center; padding: 12px; background: #f8fafc; border-radius: 8px; margin-bottom: 12px; }
    .qr-container img { max-width: 230px; border-radius: 8px; border: 1px solid #cbd5e1; }
    .notice { background: #eff6ff; border-left: 4px solid #2563eb; padding: 10px 12px; border-radius: 6px; font-size: 0.85rem; color: #1e40af; margin-bottom: 14px; }
  </style>
</head>
<body>
  <header>
    <h1>Tutor Fee Automation</h1>
    <span id="header-status" class="status-badge disconnected">Disconnected</span>
  </header>

  <nav>
    <button id="btn-approvals" class="active" onclick="switchTab('approvals')">Approvals</button>
    <button id="btn-students" onclick="switchTab('students')">Students</button>
    <button id="btn-status" onclick="switchTab('status')">WhatsApp</button>
  </nav>

  <div class="container">
    <!-- TAB 1: APPROVALS -->
    <div id="tab-approvals" class="tab-content active">
      <div class="notice">
        Pending fee reminders due for this month. Edit the draft if needed and tap "Send" to dispatch from your WhatsApp number.
      </div>
      <div id="approvals-list">
        <div class="empty-state">Loading reminders...</div>
      </div>
    </div>

    <!-- TAB 2: STUDENTS -->
    <div id="tab-students" class="tab-content">
      <div class="card">
        <h2>Add Student</h2>
        <form id="add-student-form" onsubmit="addStudent(event)">
          <div class="form-group">
            <label>Student Full Name</label>
            <input type="text" id="std-name" placeholder="e.g. Alex Johnson" required>
          </div>
          <div class="form-group">
            <label>WhatsApp Phone (With Country Code)</label>
            <input type="text" id="std-phone" placeholder="e.g. 15551234567 or 919876543210" required>
          </div>
          <div class="form-group">
            <label>Monthly Fee Amount ($)</label>
            <input type="number" id="std-amount" placeholder="e.g. 150" required>
          </div>
          <div class="form-group">
            <label>Monthly Due Day (1 - 31)</label>
            <input type="number" id="std-dueday" min="1" max="31" placeholder="e.g. 5" required>
          </div>
          <button type="submit" class="btn btn-primary">Save Student</button>
        </form>
      </div>

      <div class="card">
        <h2>Enrolled Students</h2>
        <div id="students-list">
          <div class="empty-state">Loading records...</div>
        </div>
      </div>
    </div>

    <!-- TAB 3: WHATSAPP LINK -->
    <div id="tab-status" class="tab-content">
      <div class="card">
        <h2>Link Your WhatsApp</h2>
        <p id="status-desc" style="font-size:0.85rem; color:#64748b; margin-bottom:12px;">Checking connection status...</p>
        
        <div id="qr-box" class="qr-container" style="display:none;">
          <p style="font-size:0.82rem; color:#475569; margin-bottom:6px;">Scan with WhatsApp > Linked Devices:</p>
          <img id="qr-image" src="" alt="WhatsApp QR Code">
        </div>

        <div style="margin-top:10px;">
          <label style="font-size:0.82rem; font-weight:600; color:#475569;">Or Link via 8-Digit Pairing Code:</label>
          <div style="display:flex; gap:8px; margin-top:6px;">
            <input type="text" id="pairing-phone" placeholder="Phone with country code (e.g. 15551234567)" style="flex:1; padding:10px; border:1px solid #cbd5e1; border-radius:8px; font-size:0.9rem;">
            <button class="btn btn-secondary" style="width:auto; padding:0 12px; font-size:0.85rem;" onclick="requestCode()">Get Code</button>
          </div>
          <div id="pairing-code-display" style="display:none; margin-top:10px; padding:10px; background:#eff6ff; border:1px dashed #2563eb; border-radius:8px; text-align:center;">
            <p style="font-size:0.8rem; color:#1e40af;">Enter this code on your phone's WhatsApp notification:</p>
            <h3 id="pairing-code-text" style="font-size:1.5rem; color:#2563eb; letter-spacing:4px; margin-top:4px;"></h3>
          </div>
        </div>

        <div style="margin-top:20px; border-top:1px solid #f1f5f9; padding-top:12px;">
          <button class="btn btn-danger" style="font-size:0.85rem; padding:10px;" onclick="resetSession()">Reset WhatsApp Session</button>
          <p style="font-size:0.75rem; color:#94a3b8; text-align:center; margin-top:4px;">Use if WhatsApp is stuck or not showing a new QR code.</p>
        </div>
      </div>

      <div class="card">
        <h2>Send Direct Test Message</h2>
        <div class="form-group">
          <label>Recipient WhatsApp Number (With Country Code)</label>
          <input type="text" id="test-phone" placeholder="e.g. 15551234567">
        </div>
        <div class="form-group">
          <label>Message</label>
          <input type="text" id="test-message" value="Hello! This is a test message from your Tutor Fee Assistant.">
        </div>
        <button class="btn btn-primary" onclick="sendTestMessage()">Send Test WhatsApp Message</button>
      </div>
    </div>
  </div>

  <script>
    function switchTab(tabName) {
      var tabs = ['approvals', 'students', 'status'];
      for (var i = 0; i < tabs.length; i++) {
        var t = tabs[i];
        var tabEl = document.getElementById('tab-' + t);
        var btnEl = document.getElementById('btn-' + t);
        if (t === tabName) {
          if (tabEl) tabEl.classList.add('active');
          if (btnEl) btnEl.classList.add('active');
        } else {
          if (tabEl) tabEl.classList.remove('active');
          if (btnEl) btnEl.classList.remove('active');
        }
      }

      if (tabName === 'approvals') loadApprovals();
      if (tabName === 'students') loadStudents();
      if (tabName === 'status') loadStatus();
    }

    async function loadStatus() {
      try {
        var res = await fetch('/api/status');
        var data = await res.json();
        var badge = document.getElementById('header-status');
        var desc = document.getElementById('status-desc');
        var qrBox = document.getElementById('qr-box');
        var qrImg = document.getElementById('qr-image');

        if (data.connected) {
          badge.textContent = 'Connected';
          badge.className = 'status-badge connected';
          desc.textContent = 'WhatsApp is linked and ready to send reminders.';
          qrBox.style.display = 'none';
        } else {
          badge.textContent = 'Disconnected';
          badge.className = 'status-badge disconnected';
          desc.textContent = data.note || 'Scan QR or request pairing code below.';
          if (data.qr) {
            qrImg.src = data.qr;
            qrBox.style.display = 'block';
          } else {
            qrBox.style.display = 'none';
          }
        }
      } catch (err) {
        console.error('Status fetch error:', err);
      }
    }

    async function resetSession() {
      if (!confirm('This will wipe your current WhatsApp session and generate a fresh QR code. Continue?')) return;
      try {
        var res = await fetch('/api/reset-session', { method: 'POST' });
        var data = await res.json();
        alert(data.message || 'Session reset initiated.');
        loadStatus();
      } catch (err) {
        alert('Network error: ' + err.message);
      }
    }

    async function requestCode() {
      var phone = document.getElementById('pairing-phone').value.trim();
      if (!phone) {
        alert('Please enter your WhatsApp phone number with country code.');
        return;
      }
      try {
        var res = await fetch('/api/request-code?phone=' + encodeURIComponent(phone));
        var data = await res.json();
        if (res.ok && data.code) {
          document.getElementById('pairing-code-display').style.display = 'block';
          document.getElementById('pairing-code-text').textContent = data.code;
        } else {
          alert('Error: ' + (data.error || 'Failed to request pairing code'));
        }
      } catch (err) {
        alert('Network error: ' + err.message);
      }
    }

    async function sendTestMessage() {
      var phone = document.getElementById('test-phone').value.trim();
      var msg = document.getElementById('test-message').value.trim();
      if (!phone || !msg) {
        alert('Please provide recipient phone number and message.');
        return;
      }
      try {
        var res = await fetch('/api/send-direct', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ phone: phone, message: msg })
        });
        var data = await res.json();
        if (res.ok) {
          alert('Test message sent successfully via WhatsApp!');
        } else {
          alert('Error: ' + (data.error || 'Failed to send message'));
        }
      } catch (err) {
        alert('Network error: ' + err.message);
      }
    }

    async function loadApprovals() {
      try {
        var res = await fetch('/api/approvals');
        var data = await res.json();
        var list = document.getElementById('approvals-list');

        if (!data || data.length === 0) {
          list.innerHTML = '<div class="card empty-state">No fee reminders due right now. You are all caught up!</div>';
          return;
        }

        var html = '';
        for (var i = 0; i < data.length; i++) {
          var item = data[i];
          html += '<div class="card">' +
            '<h2>' + item.name + ' ($' + item.amount + ' due ' + item.dueDay + 'th)</h2>' +
            '<p style="font-size:0.8rem; color:#64748b; margin-bottom:8px;">Phone: +' + item.phone + '</p>' +
            '<div class="form-group">' +
              '<textarea id="msg-' + item.id + '" rows="4">' + item.draftMessage + '</textarea>' +
            '</div>' +
            '<div class="btn-group">' +
              '<button class="btn btn-primary" onclick="approveReminder(\'' + item.id + '\')">Send WhatsApp Reminder</button>' +
              '<button class="btn btn-success" onclick="markPaid(\'' + item.id + '\')">Mark Paid</button>' +
            '</div>' +
          '</div>';
        }
        list.innerHTML = html;
      } catch (err) {
        console.error('Error loading approvals:', err);
      }
    }

    async function approveReminder(id) {
      var textarea = document.getElementById('msg-' + id);
      if (!textarea) return;
      var messageText = textarea.value.trim();

      if (!messageText) {
        alert('Message text cannot be empty.');
        return;
      }

      try {
        var res = await fetch('/api/approve-reminder', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ studentId: id, message: messageText })
        });
        var data = await res.json();
        if (res.ok) {
          alert(data.message || 'Reminder sent successfully!');
          loadApprovals();
        } else {
          alert('Error: ' + (data.error || 'Failed to dispatch message'));
        }
      } catch (err) {
        alert('Network error: ' + err.message);
      }
    }

    async function markPaid(id) {
      try {
        var res = await fetch('/api/mark-paid/' + id, { method: 'POST' });
        var data = await res.json();
        if (res.ok) {
          alert(data.message || 'Fee marked as paid.');
          loadApprovals();
        } else {
          alert('Error: ' + (data.error || 'Failed to mark paid'));
        }
      } catch (err) {
        alert('Network error: ' + err.message);
      }
    }

    async function loadStudents() {
      try {
        var res = await fetch('/api/students');
        var data = await res.json();
        var list = document.getElementById('students-list');

        if (!data || data.length === 0) {
          list.innerHTML = '<div class="empty-state">No students added yet. Add your first student above.</div>';
          return;
        }

        var html = '';
        for (var i = 0; i < data.length; i++) {
          var s = data[i];
          html += '<div class="student-item">' +
            '<div>' +
              '<strong>' + s.name + '</strong>' +
              '<div style="font-size:0.8rem; color:#64748b;">+' + s.phone + ' • $' + s.amount + '/mo • Due: ' + s.dueDay + 'th</div>' +
            '</div>' +
            '<button class="btn btn-danger" style="width:auto; padding:6px 12px; font-size:0.8rem;" onclick="deleteStudent(\'' + s.id + '\')">Delete</button>' +
          '</div>';
        }
        list.innerHTML = html;
      } catch (err) {
        console.error('Error loading students:', err);
      }
    }

    async function addStudent(e) {
      e.preventDefault();
      var name = document.getElementById('std-name').value.trim();
      var phone = document.getElementById('std-phone').value.trim();
      var amount = document.getElementById('std-amount').value.trim();
      var dueDay = document.getElementById('std-dueday').value.trim();

      try {
        var res = await fetch('/api/students', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: name, phone: phone, amount: amount, dueDay: dueDay })
        });
        var data = await res.json();
        if (res.ok) {
          alert('Student added successfully!');
          document.getElementById('add-student-form').reset();
          loadStudents();
        } else {
          alert('Error: ' + (data.error || 'Failed to add student'));
        }
      } catch (err) {
        alert('Network error: ' + err.message);
      }
    }

    async function deleteStudent(id) {
      if (!confirm('Are you sure you want to delete this student?')) return;
      try {
        var res = await fetch('/api/students/' + id, { method: 'DELETE' });
        if (res.ok) {
          loadStudents();
        } else {
          alert('Failed to delete student.');
        }
      } catch (err) {
        alert('Network error: ' + err.message);
      }
    }

    // Initialize
    loadApprovals();
    loadStatus();
    setInterval(loadStatus, 4000);
  </script>
</body>
</html>`;
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`>>> Server running on port ${PORT}`);
});
