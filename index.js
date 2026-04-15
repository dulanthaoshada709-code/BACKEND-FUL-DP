const express = require('express');
const app = express();
const path = require('path');
const PORT = process.env.PORT || 8000;

// Import the pairing router
const pairingRouter = require('./pair');

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Routes
app.use('/code', pairingRouter);

// Serve the main HTML file for the root path
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'main.html'));
});

// Start server
app.listen(PORT, () => {
  console.log(`✅ Server running on port ${PORT}`);
});