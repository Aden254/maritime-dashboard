const { Pool } = require('pg');
require('dotenv').config();

const pool = new Pool({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT,
    database: process.env.DB_NAME,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    max: 5,              // stay within Supabase session-mode limit of 15
    idleTimeoutMillis: 30000,
});

pool.on('connect', () => {
    console.log('Connected to maritime_db');
});

pool.on('error', (err) => {
    console.error('Database error:', err);
    process.exit(-1);
});

module.exports = pool;