const express = require('express');
const router = express.Router();
const deviceController = require('../controllers/deviceController');
const { rateLimit } = require('../middleware/rateLimit');

// STAGE B (2026-12-05): both device endpoints were unthrottled. Register
// is an unauthenticated upsert and resolve returns the bound username for
// a deviceHash — per-IP buckets stop hash-probing / write-flood loops
// (shared rateLimit, so 429s carry Retry-After). Honest clients call
// register once per install/login and resolve once per reinstall.
const deviceRegisterRateLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 10,
    message: 'Too many device registrations. Try again in a minute.'
});
const deviceResolveRateLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 20,
    message: 'Too many device lookups. Try again in a minute.'
});
const { authenticateUser } = require('../middleware/auth');

// PHASE B — Kamal ID device identity. Mounted at /api/device in app.js
// (matches the existing /api/* convention — no /v1 prefix).
router.post('/register', deviceRegisterRateLimit, deviceController.registerDevice);
router.post('/resolve', deviceResolveRateLimit, deviceController.resolveDevice);

// P5 A3 — phone-to-phone relay (auth + apne bound devices + consent).
router.post('/relay/consent', authenticateUser, deviceController.relayConsent);
router.get('/relay/devices', authenticateUser, deviceController.relayDevices);
router.post('/relay/send', authenticateUser, deviceController.relaySend);
router.get('/relay/poll', authenticateUser, deviceController.relayPoll);
router.post('/relay/ack', authenticateUser, deviceController.relayAck);

// P8 D18/D19 — Lost Phone + Baby Monitor (deploy + Firebase owed).
router.post('/lost/consent', authenticateUser, deviceController.lostConsent);
router.post('/lost/send', authenticateUser, deviceController.lostSend);
router.get('/lost/poll', authenticateUser, deviceController.lostPoll);
router.post('/lost/ack', authenticateUser, deviceController.lostAck);

module.exports = router;
