const express = require('express');
const { Client, LocalAuth } = require('whatsapp-web.js');
const { install, Browser, detectBrowserPlatform } = require('@puppeteer/browsers');
const qrcode = require('qrcode');
const multer = require('multer');
const csv = require('csv-parser');
const fs = require('fs');
const path = require('path');

const app = express();

// Ensure uploads directory exists on container boot
const uploadDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadDir)) {
    fs.mkdirSync(uploadDir, { recursive: true });
}

const upload = multer({ dest: uploadDir });

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

let client = null;
let qrCodeDataUrl = null;
let clientStatus = 'INITIALIZING'; // INITIALIZING, QR_READY, READY, DISCONNECTED
let isSending = false;
let logs = [];

function addLog(message) {
    const time = new Date().toLocaleTimeString('en-IN', { timeZone: 'Asia/Kolkata' });
    logs.unshift(`[${time}] ${message}`);
    if (logs.length > 150) logs.pop();
    console.log(`[${time}] ${message}`);
}

// REPLACE your old ensureChromeInstalled() with this version:
async function ensureChromeInstalled() {
    const cacheDir = '/tmp/chrome-cache';
    const platform = detectBrowserPlatform();
    const version = '146.0.7680.31';

    fs.mkdirSync(cacheDir, { recursive: true });
    addLog(`Ensuring Chrome ${version} in ${cacheDir}...`);

    const installPromise = install({
        browser: Browser.CHROME,
        buildId: version,
        cacheDir,
        platform
    });

    const timeoutPromise = new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Chrome download timed out after 120s')), 120000)
    );

    const installed = await Promise.race([installPromise, timeoutPromise]);
    addLog(`Chrome ready at: ${installed.executablePath}`);
    return installed.executablePath;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function formatPhoneNumber(rawNumber) {
    let cleaned = String(rawNumber).replace(/\D/g, '');
    if (cleaned.length === 10) {
        cleaned = '91' + cleaned;
    }
    return `${cleaned}@c.us`;
}

async function processQueue(contacts, delaySeconds) {
    isSending = true;
    addLog(`Campaign started: ${contacts.length} messages | Gap: ${delaySeconds}s`);

    for (let i = 0; i < contacts.length; i++) {
        if (!isSending) {
            addLog('Campaign stopped manually.');
            break;
        }

        const { phone, message } = contacts[i];
        if (!phone || !message) {
            addLog(`Row ${i + 1}: Skipped (empty phone or message).`);
            continue;
        }

        const chatId = formatPhoneNumber(phone);

        try {
            const isRegistered = await client.isRegisteredUser(chatId);
            if (!isRegistered) {
                addLog(`Row ${i + 1}: ${phone} is not on WhatsApp. Skipped.`);
            } else {
                await client.sendMessage(chatId, message);
                addLog(`Row ${i + 1}: Sent to ${phone}`);
            }
        } catch (err) {
            addLog(`Row ${i + 1}: Error sending to ${phone} - ${err.message}`);
        }

        if (i < contacts.length - 1 && isSending) {
            addLog(`Waiting ${delaySeconds}s before next message...`);
            await sleep(delaySeconds * 1000);
        }
    }

    isSending = false;
    addLog('Campaign finished.');
}

app.get('/health', (req, res) => {
    res.status(200).json({ status: 'ok', whatsapp: clientStatus });
});

app.get('/api/status', (req, res) => {
    res.json({
        status: clientStatus,
        qr: qrCodeDataUrl,
        isSending,
        logs
    });
});

app.post('/api/send-csv', upload.single('file'), (req, res) => {
    if (clientStatus !== 'READY' || !client) {
        return res.status(400).json({ error: 'WhatsApp is not connected yet.' });
    }
    if (isSending) {
        return res.status(400).json({ error: 'A campaign is already running.' });
    }
    if (!req.file) {
        return res.status(400).json({ error: 'Please upload a CSV file.' });
    }

    const delaySeconds = Math.max(1, parseInt(req.body.delay, 10) || 10);
    const results = [];

    fs.createReadStream(req.file.path)
        .pipe(csv())
        .on('data', (row) => {
            const phone = row.phone || row.Phone || row['phone number'] || row['Phone Number'];
            const message = row.message || row.Message || row['message body'] || row['Message Body'];
            results.push({ phone, message });
        })
        .on('end', () => {
            fs.unlink(req.file.path, () => {});
            if (results.length === 0) {
                return res.status(400).json({ error: 'CSV is empty or missing phone/message columns.' });
            }
            processQueue(results, delaySeconds);
            res.json({ success: true, count: results.length });
        })
        .on('error', (err) => {
            res.status(500).json({ error: `CSV parse error: ${err.message}` });
        });
});

app.post('/api/stop', (req, res) => {
    isSending = false;
    res.json({ success: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, '0.0.0.0', () => {
    console.log(`Server listening on port ${PORT}`);
});

(async () => {
    try {
        const executablePath = await ensureChromeInstalled();

        client = new Client({
            authStrategy: new LocalAuth({ dataPath: '/tmp/wwebjs_session' }),
            puppeteer: {
                executablePath,
                headless: true,
                args: [
                    '--no-sandbox',
                    '--disable-setuid-sandbox',
                    '--disable-dev-shm-usage',
                    '--disable-accelerated-2d-canvas',
                    '--no-first-run',
                    '--no-zygote',
                    '--disable-gpu',
                    '--single-process'
                ]
            }
        });

        client.on('qr', async (qr) => {
            clientStatus = 'QR_READY';
            qrCodeDataUrl = await qrcode.toDataURL(qr);
            addLog('QR Code generated. Scan from dashboard.');
        });

        client.on('ready', () => {
            clientStatus = 'READY';
            qrCodeDataUrl = null;
            addLog('WhatsApp client connected and ready!');
        });

        client.on('auth_failure', (msg) => {
            clientStatus = 'DISCONNECTED';
            addLog(`Authentication failure: ${msg}`);
        });

        client.on('disconnected', (reason) => {
            clientStatus = 'DISCONNECTED';
            addLog(`WhatsApp disconnected: ${reason}`);
        });

        await client.initialize();
    } catch (err) {
        clientStatus = 'DISCONNECTED';
        addLog(`Startup error: ${err.message}`);
        console.error(err);
    }
})();
