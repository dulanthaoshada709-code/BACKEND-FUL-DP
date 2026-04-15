const express = require('express');
const fs = require('fs-extra');
const path = require('path');
const os = require('os');
const router = express.Router();
const pino = require('pino');
const multer = require('multer');
const { MongoClient } = require('mongodb');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  delay,
  makeCacheableSignalKeyStore
} = require('baileys');

// ---------- CONFIGURATION ----------
const MONGO_URI = process.env.MONGO_URI || 'your-mongodb-uri-here';
const MONGO_DB = process.env.MONGO_DB || 'whatsapp_dp';

// ---------- MULTER (File Upload) ----------
const upload = multer({ dest: 'uploads/' });

// ---------- GLOBAL STATE ----------
const activeSockets = new Map();

// ---------- MONGO SETUP ----------
let mongoClient, mongoDB, sessionsCol;

async function initMongo() {
  if (mongoClient && mongoClient.topology?.isConnected) return;
  mongoClient = new MongoClient(MONGO_URI);
  await mongoClient.connect();
  mongoDB = mongoClient.db(MONGO_DB);
  sessionsCol = mongoDB.collection('sessions');
  await sessionsCol.createIndex({ number: 1 }, { unique: true });
  console.log('✅ Mongo connected');
}

async function saveCredsToMongo(number, creds, keys = null) {
  await initMongo();
  const sanitized = number.replace(/[^0-9]/g, '');
  await sessionsCol.updateOne(
    { number: sanitized },
    { $set: { number: sanitized, creds, keys, updatedAt: new Date() } },
    { upsert: true }
  );
}

async function loadCredsFromMongo(number) {
  await initMongo();
  const sanitized = number.replace(/[^0-9]/g, '');
  return await sessionsCol.findOne({ number: sanitized });
}

// ---------- WHATSAPP PAIRING FUNCTION ----------
async function startPairing(number, res) {
  const sanitizedNumber = number.replace(/[^0-9]/g, '');
  const sessionPath = path.join(os.tmpdir(), `session_${sanitizedNumber}`);
  fs.ensureDirSync(sessionPath);

  try {
    const mongoDoc = await loadCredsFromMongo(sanitizedNumber);
    if (mongoDoc?.creds) {
      fs.writeFileSync(path.join(sessionPath, 'creds.json'), JSON.stringify(mongoDoc.creds, null, 2));
      if (mongoDoc.keys) fs.writeFileSync(path.join(sessionPath, 'keys.json'), JSON.stringify(mongoDoc.keys, null, 2));
    }
  } catch (e) {}

  const { state, saveCreds } = await useMultiFileAuthState(sessionPath);
  const logger = pino({ level: 'silent' });

  const socket = makeWASocket({
    auth: { creds: state.creds, keys: makeCacheableSignalKeyStore(state.keys, logger) },
    printQRInTerminal: false,
    logger,
    browser: ['Ubuntu', 'Chrome', '20.0.04']
  });

  socket.ev.on('creds.update', async () => {
    await saveCreds();
    try {
      const credsPath = path.join(sessionPath, 'creds.json');
      if (fs.existsSync(credsPath)) {
        const creds = JSON.parse(fs.readFileSync(credsPath, 'utf8'));
        await saveCredsToMongo(sanitizedNumber, creds, state.keys);
      }
    } catch (e) {}
  });

  socket.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect } = update;
    if (connection === 'open') {
      activeSockets.set(sanitizedNumber, socket);
      console.log(`✅ Session opened for ${sanitizedNumber}`);
    }
    if (connection === 'close') {
      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const isLoggedOut = statusCode === 401 || lastDisconnect?.error?.message?.includes('logged out');
      if (isLoggedOut) {
        activeSockets.delete(sanitizedNumber);
        try { fs.removeSync(sessionPath); } catch (e) {}
        console.log(`❌ Logged out: ${sanitizedNumber}`);
      } else {
        console.log(`🔄 Reconnecting ${sanitizedNumber}...`);
        setTimeout(() => startPairing(sanitizedNumber, { headersSent: false, send: () => {}, status: () => ({}) }), 5000);
      }
    }
  });

  if (!socket.authState.creds.registered) {
    let code;
    for (let i = 0; i < 3; i++) {
      try {
        await delay(1500);
        code = await socket.requestPairingCode(sanitizedNumber);
        break;
      } catch (e) {
        if (i === 2) throw e;
        await delay(2000);
      }
    }
    if (!res.headersSent) res.json({ code });
  } else {
    activeSockets.set(sanitizedNumber, socket);
    if (!res.headersSent) res.json({ status: 'already_connected' });
  }
}

// ---------- API ENDPOINTS ----------
router.get('/code', async (req, res) => {
  const { number } = req.query;
  if (!number) return res.status(400).json({ error: 'Number is required' });
  const sanitized = number.replace(/[^0-9]/g, '');
  if (activeSockets.has(sanitized)) {
    return res.json({ status: 'already_connected' });
  }
  try {
    await startPairing(number, res);
  } catch (error) {
    console.error(error);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to generate code' });
  }
});

router.post('/update-dp', upload.single('photo'), async (req, res) => {
  try {
    const { number } = req.body;
    const photoFile = req.file;

    if (!number || !photoFile) {
      return res.status(400).json({ error: 'Number and photo are required' });
    }

    const sanitized = String(number).replace(/[^0-9]/g, '');
    const socket = activeSockets.get(sanitized);

    if (!socket) {
      return res.status(404).json({ error: 'No active session. Pair first.' });
    }

    const imageBuffer = fs.readFileSync(photoFile.path);
    await socket.updateProfilePicture(socket.user.id, { url: imageBuffer });
    fs.unlinkSync(photoFile.path);

    res.json({ success: true, message: 'Profile picture updated' });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'DP update failed' });
  }
});

router.get('/ping', (req, res) => {
  res.json({ status: 'ok', activeSessions: activeSockets.size });
});

module.exports = router;