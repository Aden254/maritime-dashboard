const WebSocket = require('ws');
const { EventEmitter } = require('events');
const pool = require('../db');
require('dotenv').config();

const emitter = new EventEmitter();

// In-memory vessel state — keyed by MMSI
// Throttle: only write to DB if 30s elapsed OR vessel moved >0.01 degrees
const lastSeen = new Map();

// Write queue: accumulate updates, flush to DB every 5 seconds
const writeQueue = new Map(); // mmsi -> vessel object (last wins)

function shouldUpdate(mmsi, lng, lat) {
    const prev = lastSeen.get(mmsi);
    if (!prev) return true;
    const elapsed = Date.now() - prev.time;
    if (elapsed < 30000) {
        const moved = Math.abs(lng - prev.lng) + Math.abs(lat - prev.lat);
        if (moved < 0.01) return false;
    }
    return true;
}

function parseAISMessage(msg) {
    const p = msg.Message?.PositionReport || msg.Message?.StandardClassBPositionReport;
    const meta = msg.MetaData;
    if (!p || !meta) return null;

    const lat = p.Latitude;
    const lng = p.Longitude;
    const mmsi = String(meta.MMSI);

    if (!mmsi || isNaN(lat) || isNaN(lng)) return null;
    if (lat === 0 && lng === 0) return null;
    if (lat < -90 || lat > 90 || lng < -180 || lng > 180) return null;

    let heading = p.TrueHeading;
    if (heading === 511 || isNaN(heading)) heading = null;

    const speed = (!isNaN(p.Sog) && p.Sog <= 50) ? p.Sog : 0;
    const course = !isNaN(p.Cog) ? p.Cog : null;

    return {
        mmsi,
        vessel_name: meta.ShipName?.trim() || null,
        vessel_type: p.Type || null,
        flag: null,
        speed,
        course,
        heading,
        status: p.NavigationalStatus ?? null,
        longitude: lng,
        latitude: lat,
    };
}

// Flush the write queue to Supabase
async function flushQueue() {
    if (writeQueue.size === 0) return;

    const batch = Array.from(writeQueue.values());
    writeQueue.clear();

    for (const v of batch) {
        try {
            await pool.query(`
                INSERT INTO vessels (
                    mmsi, vessel_name, vessel_type, flag,
                    status, speed, course, heading, position
                ) VALUES (
                    $1, $2, $3, $4, $5, $6, $7, $8,
                    ST_SetSRID(ST_MakePoint($9, $10), 4326)
                )
                ON CONFLICT ON CONSTRAINT vessels_mmsi_key DO UPDATE SET
                    vessel_name = COALESCE(EXCLUDED.vessel_name, vessels.vessel_name),
                    speed       = EXCLUDED.speed,
                    course      = EXCLUDED.course,
                    heading     = EXCLUDED.heading,
                    position    = EXCLUDED.position,
                    status      = EXCLUDED.status,
                    timestamp   = NOW()
            `, [
                v.mmsi, v.vessel_name, v.vessel_type, v.flag,
                v.status, v.speed, v.course, v.heading,
                v.longitude, v.latitude
            ]);

            await pool.query(`
                INSERT INTO vessel_tracks (mmsi, position, speed, course, heading, timestamp)
                VALUES ($1, ST_SetSRID(ST_MakePoint($2, $3), 4326), $4, $5, $6, NOW())
                ON CONFLICT DO NOTHING
            `, [v.mmsi, v.longitude, v.latitude, v.speed, v.course, v.heading]);

        } catch (err) {
            console.error('[AIS] DB write error:', err.message);
        }
    }

    console.log(`[AIS] Flushed ${batch.length} vessel updates to DB`);
}

// Flush every 5 seconds
setInterval(flushQueue, 5000);

function connect() {
    const ws = new WebSocket('wss://stream.aisstream.io/v0/stream');

    ws.on('open', () => {
        console.log('[AIS] Connected to AISStream');
        ws.send(JSON.stringify({
            APIKey: process.env.AISSTREAM_API_KEY,
            BoundingBoxes: [[[-180, -90], [180, 90]]],
            FilterMessageTypes: ['PositionReport', 'StandardClassBPositionReport']
        }));
    });

    ws.on('message', (raw) => {
        try {
            const msg = JSON.parse(raw);
            const vessel = parseAISMessage(msg);
            if (!vessel) return;
            if (!shouldUpdate(vessel.mmsi, vessel.longitude, vessel.latitude)) return;

            lastSeen.set(vessel.mmsi, {
                time: Date.now(),
                lng: vessel.longitude,
                lat: vessel.latitude,
            });

            // Queue for DB write
            writeQueue.set(vessel.mmsi, vessel);

            // Emit immediately for SSE — no DB round-trip needed
            emitter.emit('vesselUpdate', vessel);
        } catch (err) {
            console.error('[AIS] Parse error:', err.message);
        }
    });

    ws.on('close', () => {
        console.log('[AIS] Disconnected — reconnecting in 5s...');
        setTimeout(connect, 5000);
    });

    ws.on('error', (err) => {
        console.error('[AIS] WebSocket error:', err.message);
    });
}

module.exports = { connect, emitter };
