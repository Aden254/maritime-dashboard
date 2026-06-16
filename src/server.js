const express = require('express');
const cors = require('cors');
require('dotenv').config();

const pool = require('./db');
const { connect, emitter } = require('./services/aisIngestor');

const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json());

// Pass the live emitter into the vessels router
const vesselsRouter = require('./routes/vessels')(emitter);
app.use('/api/vessels', vesselsRouter);

app.get('/health', (req, res) => {
    res.json({ status: 'ok', message: 'Maritime Dashboard API is running' });
});

app.get('/db-test', async (req, res) => {
    try {
        const result = await pool.query('SELECT PostGIS_Version() as version');
        res.json({ status: 'ok', postgis: result.rows[0].version });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.listen(PORT, () => {
    console.log(`Maritime API running on port ${PORT}`);
    connect(); // Start live AIS ingestion
});
