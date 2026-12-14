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

// Data storage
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
let isConnecting = false;
let lastDisconnectReason = '';

async function startWhatsApp() {
  if (isConnecting) return;
  isConnecting = true;

  try {
    const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
    const { version } = await fetchLatestBaileysVersion();

    sock = makeWASocket({
      version,
      auth: state,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: ['Tutor Assistant', 'Chrome', '1.0.0']
    });

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        try {
          qrCodeDataUrl = await QRCode.toDataURL(qr, { width: 300, margin: 2 });
        } catch (err) {
          console.error('QR generation error:', err);
        }
      }

      if (connection === 'close') {
        isWhatsAppConnected = false;
        isConnecting = false;
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut;
        lastDisconnectReason = `Closed (code: ${statusCode || 'unknown'})`;
        console.log('WhatsApp connection closed. Reconnecting:', shouldReconnect);

        if (shouldReconnect) {
          setTimeout(() => startWhatsApp(), 5000);
        } else {
          qrCodeDataUrl = null;
        }
      } else if (connection === 'open') {
        isWhatsAppConnected = true;
        isConnecting = false;
        qrCodeDataUrl = null;
        lastDisconnectReason = '';
        console.log('>>> WhatsApp Connected Successfully!');
      }
    });
  } catch (err) {
    isConnecting = false;
    console.error('Failed to start WhatsApp socket:', err);
    setTimeout(() => startWhatsApp(), 5000);
  }
}

startWhatsApp();

// Daily Cron Job (Runs every day at 09:00 AM)
cron.schedule('0 9 * * *', () => {
  console.log('Running daily fee check...');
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

// REST API Endpoints

// 1. WhatsApp Status
app.get('/api/status', (req, res) => {
  res.json({
    connected: isWhatsAppConnected,
    qr: qrCodeDataUrl,
    disconnectReason: lastDisconnectReason
  });
});

// 2. Request Mobile Pairing Code
app.get('/api/request-code', async (req, res) => {
  try {
    const rawPhone = req.query.phone;
    if (!rawPhone) {
      return res.status(400).json({ error: 'Please provide a phone number.' });
    }
    if (!sock) {
      return res.status(500).json({ error: 'WhatsApp service is initializing. Please wait 5 seconds and retry.' });
    }

    const cleanPhone = String(rawPhone).replace(/[^0-9]/g, '');
    if (cleanPhone.length < 8) {
      return res.status(400).json({ error: 'Phone number too short. Include country code without + or spaces.' });
    }

    const code = await sock.requestPairingCode(cleanPhone);
    res.json({ success: true, code });
  } catch (err) {
    console.error('Pairing code error:', err);
    res.status(500).json({ error: err.message || 'Failed to request pairing code.' });
  }
});

// 3. Get Student List
app.get('/api/students', (req, res) => {
  res.json(loadStudents());
});

// 4. Add Student
app.post('/api/students', (req, res) => {
  try {
    const { name, phone, amount, dueDay } = req.body;
    if (!name || !phone || !amount || !dueDay) {
      return res.status(400).json({ error: 'All fields (Name, Phone, Amount, Due Day) are required.' });
    }

    const cleanPhone = String(phone).replace(/[^0-9]/g, '');
    if (cleanPhone.length < 7) {
      return res.status(400).json({ error: 'Phone number must include country code (e.g. 15551234567 or 919876543210).' });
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

// 5. Delete Student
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

// 6. Get Pending Approvals (Fee Reminders Due)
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
      draftMessage: `Hello ${s.name}, this is a friendly reminder that your monthly tutoring fee of $${s.amount} is due on the ${s.dueDay}th. Please arrange payment at your earliest convenience. Thank you!`
    }));

  res.json(pending);
});

// 7. Approve & Dispatch Fee Reminder Message
app.post('/api/approve-reminder', async (req, res) => {
  try {
    const { studentId, message } = req.body;

    if (!studentId || !message) {
      return res.status(400).json({ error: 'Missing student ID or message text.' });
    }

    if (!isWhatsAppConnected || !sock) {
      return res.status(400).json({
        error: 'WhatsApp is NOT connected yet. Please open the "WhatsApp Status" tab to scan the QR code or link your number.'
      });
    }

    const students = loadStudents();
    const student = students.find((s) => String(s.id) === String(studentId));
    if (!student) {
      return res.status(404).json({ error: 'Student record not found.' });
    }

    const cleanPhone = String(student.phone).replace(/[^0-9]/g, '');
    if (cleanPhone.length < 7) {
      return res.status(400).json({ error: 'Invalid phone number format: ' + student.phone });
    }

    const jid = `${cleanPhone}@s.whatsapp.net`;
    await sock.sendMessage(jid, { text: String(message).trim() });

    student.status = 'sent';
    saveStudents(students);

    res.json({ success: true, message: `Message sent successfully to ${student.name} (${cleanPhone})` });
  } catch (err) {
    console.error('Error in approve-reminder:', err);
    res.status(500).json({ error: 'WhatsApp delivery failed: ' + (err.message || 'Unknown network error') });
  }
});

// 8. Direct / Test Message Endpoint
app.post('/api/send-direct', async (req, res) => {
  try {
    const { phone, message } = req.body;

    if (!phone || !message) {
      return res.status(400).json({ error: 'Phone number and message text are required.' });
    }

    if (!isWhatsAppConnected || !sock) {
      return res.status(400).json({
        error: 'WhatsApp is NOT connected yet. Please open the "WhatsApp Status" tab to link your phone.'
      });
    }

    const cleanPhone = String(phone).replace(/[^0-9]/g, '');
    if (cleanPhone.length < 7) {
      return res.status(400).json({ error: 'Phone number too short. Enter full number with country code.' });
    }

    const jid = `${cleanPhone}@s.whatsapp.net`;
    await sock.sendMessage(jid, { text: String(message).trim() });

    res.json({ success: true, message: `Direct message delivered to ${cleanPhone}` });
  } catch (err) {
    console.error('Error in send-direct:', err);
    res.status(500).json({ error: 'Delivery failed: ' + (err.message || 'Check if number exists on WhatsApp') });
  }
});

// 9. Mark Student Fee as Paid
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

// 10. Web Dashboard UI
app.get('/', (req, res) => {
  res.send(getDashboardHtml());
});

function getDashboardHtml() {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no">
  <title>Tutor Fee & WhatsApp Automation</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
    body { background-color: #f1f5f9; color: #1e293b; padding-bottom: 50px; }
    header { background: #0f172a; color: white; padding: 18px 20px; display: flex; justify-content: space-between; align-items: center; }
    header h1 { font-size: 1.15rem; font-weight: 600; }
    .status-badge { font-size: 0.8rem; padding: 5px 12px; border-radius: 20px; font-weight: 600; }
    .connected { background: #22c55e; color: white; }
    .disconnected { background: #ef4444; color: white; }
    nav { display: flex; background: white; border-bottom: 1px solid #e2e8f0; position: sticky; top: 0; z-index: 10; }
    nav button { flex: 1; padding: 14px 10px; border: none; background: none; font-size: 0.9rem; font-weight: 600; color: #64748b; cursor: pointer; border-bottom: 3px solid transparent; }
    nav button.active { color: #2563eb; border-bottom-color: #2563eb; background: #f8fafc; }
    .container { max-width: 750px; margin: 20px auto; padding: 0 16px; }
    .tab-content { display: none; }
    .tab-content.active { display: block; }
    .card { background: white; border-radius: 12px; padding: 18px; margin-bottom: 16px; box-shadow: 0 1px 3px rgba(0,0,0,0.06); border: 1px solid #e2e8f0; }
    .card h2 { font-size: 1.05rem; margin-bottom: 12px; color: #0f172a; }
    .form-group { margin-bottom: 12px; }
    .form-group label { display: block; font-size: 0.82rem; font-weight: 600; color: #475569; margin-bottom: 4px; }
    .form-group input, .form-group textarea { width: 100%; padding: 10px 12px; border: 1px solid #cbd5e1; border-radius: 8px; font-size: 0.95rem; }
    .btn { display: inline-block; width: 100%; padding: 12px; border-radius: 8px; border: none; font-size: 0.95rem; font-weight: 600; cursor: pointer; text-align: center; }
    .btn-primary { background: #2563eb; color: white; }
    .btn-success { background: #16a34a; color: white; }
    .btn-danger { background: #dc2626; color: white; }
    .btn-secondary { background: #e2e8f0; color: #334155; }
    .btn-group { display: flex; gap: 8px; margin-top: 10px; }
    .student-item { display: flex; justify-content: space-between; align-items: center; padding: 12px 0; border-bottom: 1px solid #f1f5f9; }
    .student-item:last-child { border-bottom: none; }
    .empty-state { text-align: center; color: #94a3b8; padding: 30px 10px; font-size: 0.95rem; }
    .qr-container { text-align: center; padding: 15px; }
    .qr-container img { max-width: 250px; border-radius: 8px; border: 1px solid #e2e8f0; }
    .notice { background: #eff6ff; border-left: 4px solid #2563eb; padding: 12px; border-radius: 6px; font-size: 0.85rem; color: #1e40af; margin-bottom: 16px; }
  </style>
</head>
<body>
  <header>
    <h1>Tutor Fee Automation</h1>
    <span id="header-status" class="status-badge disconnected">Connecting...</span>
  </header>

  <nav>
    <button class="active" onclick="switchTab('approvals')">Approvals</button>
    <button onclick="switchTab('students')">Students</button>
    <button onclick="switchTab('status')">WhatsApp</button>
  </nav>

  <div class="container">
    <!-- TAB 1: APPROVALS -->
    <div id="tab-approvals" class="tab-content active">
      <div class="notice">
        Review generated fee reminders before they are sent. Clicking "Send" dispatches the message directly from your WhatsApp number.
      </div>
      <div id="approvals-list">
        <div class="empty-state">Loading pending reminders...</div>
      </div>
    </div>

    <!-- TAB 2: STUDENTS -->
    <div id="tab-students" class="tab-content">
      <div class="card">
        <h2>Add New Student</h2>
        <form id="add-student-form" onsubmit="addStudent(event)">
          <div class="form-group">
            <label>Student Full Name</label>
            <input type="text" id="std-name" placeholder="e.g. Alex Johnson" required>
          </div>
          <div class="form-group">
            <label>WhatsApp Phone (With Country Code, No +)</label>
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
          <div class="empty-state">Loading student records...</div>
        </div>
      </div>
    </div>

    <!-- TAB 3: WHATSAPP STATUS & TEST -->
    <div id="tab-status" class="tab-content">
      <div class="card">
        <h2>WhatsApp Link Status</h2>
        <p id="status-desc" style="font-size:0.9rem; color:#64748b; margin-bottom:12px;">Checking connection state...</p>
        <div id="qr-box" class="qr-container" style="display:none;">
          <p style="font-size:0.85rem; color:#475569; margin-bottom:8px;">Scan with WhatsApp > Linked Devices:</p>
          <img id="qr-image" src="" alt="WhatsApp QR Code">
        </div>

        <div style="margin-top:16px;">
          <label style="font-size:0.85rem; font-weight:600; color:#475569;">Or Link via 8-Digit Pairing Code:</label>
          <div style="display:flex; gap:8px; margin-top:6px;">
            <input type="text" id="pairing-phone" placeholder="Phone with country code (e.g. 15551234567)" style="flex:1; padding:10px; border:1px solid #cbd5e1; border-radius:8px;">
            <button class="btn btn-secondary" style="width:auto; padding:0 14px;" onclick="requestCode()">Get Code</button>
          </div>
          <div id="pairing-code-display" style="display:none; margin-top:12px; padding:12px; background:#f8fafc; border:1px dashed #2563eb; border-radius:8px; text-align:center;">
            <p style="font-size:0.8rem; color:#64748b;">Enter this code on your WhatsApp notification:</p>
            <h3 id="pairing-code-text" style="font-size:1.4rem; color:#2563eb; letter-spacing:4px; margin-top:4px;"></h3>
          </div>
        </div>
      </div>

      <!-- Quick Test Message Card -->
      <div class="card">
        <h2>Send Quick Test Message</h2>
        <p style="font-size:0.85rem; color:#64748b; margin-bottom:12px;">Send an immediate test WhatsApp message to verify connection:</p>
        <div class="form-group">
          <label>Recipient WhatsApp Number (with country code)</label>
          <input type="text" id="test-phone" placeholder="e.g. 15551234567">
        </div>
        <div class="form-group">
          <label>Test Message Text</label>
          <input type="text" id="test-message" value="Hello! This is a test message from your Tutor Fee Assistant.">
        </div>
        <button class="btn btn-primary" onclick="sendTestMessage()">Send Test Message</button>
      </div>
    </div>
  </div>

  <script>
    function switchTab(tab) {
      document.querySelectorAll('.tab-content').forEach(function(el) { el.classList.remove('active'); });
      document.querySelectorAll('nav button').forEach(function(el) { el.classList.remove('active'); });
      document.getElementById('tab-' + tab).classList.add('active');
      event.target.classList.add('active');

      if (tab === 'approvals') loadApprovals();
      if (tab === 'students') loadStudents();
      if (tab === 'status') loadStatus();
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
          badge.textContent = 'Not Linked';
          badge.className = 'status-badge disconnected';
          desc.textContent = 'WhatsApp is disconnected. Scan QR code or request pairing code below.';
          if (data.qr) {
            qrImg.src = data.qr;
            qrBox.style.display = 'block';
          } else {
            qrBox.style.display = 'none';
          }
        }
      } catch (err) {
        console.error('Error fetching status:', err);
      }
    }

    async function requestCode() {
      var phone = document.getElementById('pairing-phone').value.trim();
      if (!phone) {
        alert('Please enter your phone number with country code first.');
        return;
      }
      try {
        var res = await fetch('/api/request-code?phone=' + encodeURIComponent(phone));
        var data = await res.json();
        if (res.ok && data.code) {
          document.getElementById('pairing-code-display').style.display = 'block';
          document.getElementById('pairing-code-text').textContent = data.code;
        } else {
          alert('Error: ' + (data.error || 'Failed to generate code'));
        }
      } catch (err) {
        alert('Network error: ' + err.message);
      }
    }

    async function sendTestMessage() {
      var phone = document.getElementById('test-phone').value.trim();
      var msg = document.getElementById('test-message').value.trim();
      if (!phone || !msg) {
        alert('Please provide both recipient phone number and message.');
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
          alert('Error (' + res.status + '): ' + (data.error || 'Failed to send test message'));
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
            '<h2>' + item.name + ' ($' + item.amount + ' due on ' + item.dueDay + 'th)</h2>' +
            '<p style="font-size:0.8rem; color:#64748b; margin-bottom:8px;">Phone: +' + item.phone + '</p>' +
            '<div class="form-group">' +
              '<textarea id="msg-' + item.id + '" rows="4">' + item.draftMessage + '</textarea>' +
            '</div>' +
            '<div class="btn-group">' +
              '<button class="btn btn-primary" onclick="approveReminder(\'' + item.id + '\')">Send WhatsApp Reminder</button>' +
              '<button class="btn btn-success" onclick="markPaid(\'' + item.id + '\')">Mark as Paid</button>' +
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
          alert(data.message || 'Reminder sent successfully via WhatsApp!');
          loadApprovals();
        } else {
          alert('Error (' + res.status + '): ' + (data.error || 'Failed to dispatch message'));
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
          alert(data.message || 'Student fee marked as paid.');
          loadApprovals();
        } else {
          alert('Error: ' + (data.error || 'Failed to update'));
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
          list.innerHTML = '<div class="empty-state">No students added yet. Fill out the form above to add your first student.</div>';
          return;
        }

        var html = '';
        for (var i = 0; i < data.length; i++) {
          var s = data[i];
          html += '<div class="student-item">' +
            '<div>' +
              '<strong>' + s.name + '</strong>' +
              '<div style="font-size:0.8rem; color:#64748b;">+' + s.phone + ' • $' + s.amount + '/mo • Due day: ' + s.dueDay + 'th</div>' +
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

    // Initial load & background status polling
    loadApprovals();
    loadStatus();
    setInterval(loadStatus, 5000);
  </script>
</body>
</html>`;
}

app.listen(PORT, '0.0.0.0', () => {
  console.log(`>>> Tutor Automation Server running on port ${PORT}`);
});
