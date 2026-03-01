const express = require('express');
const cors = require('cors');
const vesselsRouter = require('./routes/vessels');
require('dotenv').config();

const pool = require('./db');
const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors({
    origin: ['http://localhost:5173', 'http://localhost:3000'],
    methods: ['GET', 'POST', 'PUT', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization']
}));
app.use(express.json());
app.use('/api/vessels', vesselsRouter);

// Health check route
app.get('/health', (req, res) => {
    res.json({ 
        status: 'ok', 
        message: 'Maritime Dashboard API is running' 
    });
});

// Database test route
app.get('/db-test', async (req, res) => {
    try {
        const result = await pool.query('SELECT PostGIS_Version() as version');
        res.json({ 
            status: 'ok',
            postgis: result.rows[0].version 
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.listen(PORT, () => {
    console.log(`Maritime API running on port ${PORT}`);
});