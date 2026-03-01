const express = require('express');
const router = express.Router();
const pool = require('../db');

// GET /api/vessels - get all vessels with positions
router.get('/', async (req, res) => {
    try {
        const result = await pool.query(`
            SELECT 
                id,
                mmsi,
                vessel_name,
                vessel_type,
                flag,
                speed,
                course,
                heading,
                destination,
                status,
                timestamp,
                ST_X(position) as longitude,
                ST_Y(position) as latitude
            FROM vessels
            ORDER BY timestamp DESC
        `);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// GET /api/vessels/nearby - find vessels within radius
router.get('/nearby', async (req, res) => {
    const { lng, lat, radius_km } = req.query;

    if (!lng || !lat || !radius_km) {
        return res.status(400).json({ 
            error: 'Please provide lng, lat, and radius_km as query parameters' 
        });
    }

    try {
        const result = await pool.query(`
            SELECT 
                id,
                mmsi,
                vessel_name,
                vessel_type,
                flag,
                speed,
                course,
                heading,
                destination,
                ST_X(position) as longitude,
                ST_Y(position) as latitude,
                ST_Distance(
                    position::geography,
                    ST_MakePoint($1, $2)::geography
                ) / 1000 as distance_km
            FROM vessels
            WHERE ST_DWithin(
                position::geography,
                ST_MakePoint($1, $2)::geography,
                $3
            )
            ORDER BY distance_km ASC
        `, [lng, lat, radius_km * 1000]);

        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// POST /api/vessels - add a new vessel
router.post('/', async (req, res) => {
    const {
        mmsi, vessel_name, vessel_type, flag,
        length, width, draft, destination,
        status, speed, course, heading,
        longitude, latitude
    } = req.body;

    try {
        const result = await pool.query(`
            INSERT INTO vessels (
                mmsi, vessel_name, vessel_type, flag,
                length, width, draft, destination,
                status, speed, course, heading, position
            ) VALUES (
                $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
                ST_SetSRID(ST_MakePoint($13, $14), 4326)
            )
            ON CONFLICT (mmsi) 
            DO UPDATE SET
                speed = EXCLUDED.speed,
                course = EXCLUDED.course,
                heading = EXCLUDED.heading,
                position = EXCLUDED.position,
                destination = EXCLUDED.destination,
                status = EXCLUDED.status,
                timestamp = NOW()
            RETURNING id, mmsi, vessel_name
        `, [
            mmsi, vessel_name, vessel_type, flag,
            length, width, draft, destination,
            status, speed, course, heading,
            longitude, latitude
        ]);

        res.status(201).json(result.rows[0]);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// GET /api/vessels/:mmsi/track - get vessel voyage trail as GeoJSON
router.get('/:mmsi/track', async (req, res) => {
    const { mmsi } = req.params;
    const { hours = 24 } = req.query;

    try {
        // First check the vessel exists
        const vessel = await pool.query(
            `SELECT vessel_name, vessel_type, flag, speed, status
             FROM vessels WHERE mmsi = $1`,
            [mmsi]
        );

        if (vessel.rows.length === 0) {
            return res.status(404).json({ error: `Vessel ${mmsi} not found` });
        }

        // Get the track points ordered by time
        const tracks = await pool.query(
    `SELECT
        ST_X(position) as longitude,
        ST_Y(position) as latitude,
        speed,
        course,
        heading,
        timestamp
     FROM vessel_tracks
     WHERE mmsi = $1
     ORDER BY timestamp ASC`,
    [mmsi]
);

        // Build a GeoJSON FeatureCollection
        // This is the exact format Deck.gl expects for path rendering
        const geojson = {
            type: 'FeatureCollection',
            features: [
                {
                    type: 'Feature',
                    properties: {
                        mmsi,
                        vessel_name: vessel.rows[0].vessel_name,
                        vessel_type: vessel.rows[0].vessel_type,
                        flag: vessel.rows[0].flag,
                        point_count: tracks.rows.length
                    },
                    geometry: {
                        type: 'LineString',
                        coordinates: tracks.rows.map(p => [
                            p.longitude,
                            p.latitude
                        ])
                    }
                }
            ],
            // Include individual points as separate features
            // so the frontend can render speed/heading at each position
            trackPoints: tracks.rows.map(p => ({
                mmsi,
                longitude: parseFloat(p.longitude),
                latitude: parseFloat(p.latitude),
                speed: parseFloat(p.speed),
                course: parseFloat(p.course),
                heading: p.heading,
                timestamp: p.timestamp
            }))
        };

        res.json(geojson);

    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

module.exports = router;