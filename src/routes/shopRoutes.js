const express = require('express');
const router = express.Router();
const { authenticateUser } = require('../middleware/auth');
const shopController = require('../controllers/shopController');

// P5 A11 — shop price live search (auth lazmi, abuse cap).
router.get('/shop/search', authenticateUser, shopController.shopSearch);

module.exports = router;
