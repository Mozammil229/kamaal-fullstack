'use strict';

// DEVICE BAN (2026-12-26) — POST /api/security/fingerprint.
// Mounted at /api/security in app.js BEFORE socialRoutes (us ki blanket
// authenticateUser guest fingerprint ko 401 kar degi — wahi trap jo
// donut/news/ops/web/pwaAuth mounts par likha hai).
// 30/min per IP: asal client app khulne par aik bar bhejta hai; bucket
// write-flood rokta hai, asal user ko tang nahi karta.

const express = require('express');
const router = express.Router();
const deviceBanController = require('../controllers/deviceBanController');
const { rateLimit } = require('../middleware/rateLimit');

const fingerprintRateLimit = rateLimit({
    windowMs: 60 * 1000,
    max: 30,
    message: 'Too many requests. Try again in a minute.'
});

router.post('/fingerprint', fingerprintRateLimit, deviceBanController.fingerprint);

module.exports = router;
