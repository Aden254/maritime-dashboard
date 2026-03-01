const fs = require('fs');
const path = require('path');
const csv = require('csv-parser');
const pool = require('../db');

const AIS_FILE = path.join(__dirname, '../../data/raw/AIS_2023_01_01.csv');
const BATCH_SIZE = 1000;
const MAX_ROWS = 50000; // Import first 50k rows for now

// AIS vessel type codes worth knowing
const VALID_VESSEL_TYPES = new Set([
    30,  // Fishing
    31,  // Towing
    32,  // Towing large
    33,  // Dredging
    35,  // Military
    36,  // Sailing
    37,  // Pleasure craft
    51,  // Search and rescue
    60,  // Passenger
    61,  // Passenger - Hazardous A
    70,  // Cargo
    71,  // Cargo - Hazardous A
    80,  // Tanker
    81,  // Tanker - Hazardous A
    90,  // Other
]);

let batch = [];
let totalInserted = 0;
let totalSkipped = 0;
let rowCount = 0;

// Clean and validate a raw AIS row
function parseRow(row) {
    const lat = parseFloat(row.LAT);
    const lon = parseFloat(row.LON);
    const sog = parseFloat(row.SOG);
    const cog = parseFloat(row.COG);
    let heading = parseInt(row.Heading);
    const vesselType = parseInt(row.VesselType);
    const status = parseInt(row.Status);

    // Validate coordinates - must be real geographic values
    if (isNaN(lat) || isNaN(lon)) return null;
    if (lat < -90 || lat > 90) return null;
    if (lon < -180 || lon > 180) return null;
    // Reject null island coordinates
    if (lat === 0 && lon === 0) return null;

    // 511 means heading not available in AIS spec
    if (heading === 511 || isNaN(heading)) heading = null;

    // Clean up speed and course
    // 50 knots is the practical maximum for any real commercial vessel
    const speed = isNaN(sog) || sog > 50 ? 0 : sog;
    const course = isNaN(cog) ? null : cog;

    // Must have MMSI
    if (!row.MMSI || row.MMSI.trim() === '') return null;

    return {
        mmsi: row.MMSI.trim().substring(0, 9),
        vessel_name: row.VesselName ? row.VesselName.trim().substring(0, 255) : null,
        vessel_type: isNaN(vesselType) ? null : vesselType,
        flag: null, // Not in this dataset
        length: parseFloat(row.Length) || null,
        width: parseFloat(row.Width) || null,
        draft: parseFloat(row.Draft) || null,
        destination: null, // Not in this dataset
        status: isNaN(status) ? null : status,
        speed: speed,
        course: course,
        heading: heading,
        longitude: lon,
        latitude: lat,
        timestamp: row.BaseDateTime || null,
    };
}

// Insert a batch of rows using a single query
async function insertBatch(rows) {
    if (rows.length === 0) return;

    const client = await pool.connect();

    try {
        await client.query('BEGIN');

        // Deduplicate rows by MMSI - keep only the latest position per vessel
        // This prevents "ON CONFLICT DO UPDATE command cannot affect row a second time"
        const deduped = Object.values(
            rows.reduce((acc, row) => {
                if (!acc[row.mmsi] || row.timestamp > acc[row.mmsi].timestamp) {
                    acc[row.mmsi] = row;
                }
                return acc;
            }, {})
        );

        // Insert deduplicated rows into vessels (upsert - keeps latest position)
        const vesselValues = [];
        const vesselPlaceholders = deduped.map((row, i) => {
            const base = i * 14;
            vesselValues.push(
                row.mmsi, row.vessel_name, row.vessel_type, row.flag,
                row.length, row.width, row.draft, row.destination,
                row.status, row.speed, row.course, row.heading,
                row.longitude, row.latitude
            );
            return `($${base+1}, $${base+2}, $${base+3}, $${base+4},
                     $${base+5}, $${base+6}, $${base+7}, $${base+8},
                     $${base+9}, $${base+10}, $${base+11}, $${base+12},
                     ST_SetSRID(ST_MakePoint($${base+13}, $${base+14}), 4326))`;
        });

        await client.query(`
            INSERT INTO vessels (
                mmsi, vessel_name, vessel_type, flag,
                length, width, draft, destination,
                status, speed, course, heading, position
            ) VALUES ${vesselPlaceholders.join(', ')}
            ON CONFLICT (mmsi) DO UPDATE SET
                speed = EXCLUDED.speed,
                course = EXCLUDED.course,
                heading = EXCLUDED.heading,
                position = EXCLUDED.position,
                status = EXCLUDED.status,
                timestamp = NOW()
        `, vesselValues);

        // Insert ALL rows into vessel_tracks (no deduplication - we want full history)
        const trackValues = [];
        const trackPlaceholders = rows.map((row, i) => {
            const base = i * 7;
            trackValues.push(
                row.mmsi, row.longitude, row.latitude,
                row.speed, row.course, row.heading,
                row.timestamp
            );
            return `($${base+1}, ST_SetSRID(ST_MakePoint($${base+2}, $${base+3}), 4326),
                     $${base+4}, $${base+5}, $${base+6}, $${base+7})`;
        });

        await client.query(`
            INSERT INTO vessel_tracks (
                mmsi, position, speed, course, heading, timestamp
            ) VALUES ${trackPlaceholders.join(', ')}
        `, trackValues);

        await client.query('COMMIT');

    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}




// Main import function
async function importAIS() {
    console.log('Starting AIS import...');
    console.log(`File: ${AIS_FILE}`);
    console.log(`Batch size: ${BATCH_SIZE}`);
    console.log(`Max rows: ${MAX_ROWS}`);
    console.log('---');

    const stream = fs.createReadStream(AIS_FILE)
        .pipe(csv());

    for await (const row of stream) {
        if (rowCount >= MAX_ROWS) break;
        rowCount++;

        const parsed = parseRow(row);

        if (!parsed) {
            totalSkipped++;
            continue;
        }

        batch.push(parsed);

        if (batch.length >= BATCH_SIZE) {
            try {
                await insertBatch(batch);
                totalInserted += batch.length;
                console.log(`Inserted ${totalInserted} vessels...`);
                batch = [];
            } catch (err) {
                console.error('Batch insert error:', err.message);
                batch = [];
            }
        }
    }

    // Insert any remaining rows
    if (batch.length > 0) {
        try {
            await insertBatch(batch);
            totalInserted += batch.length;
        } catch (err) {
            console.error('Final batch error:', err.message);
        }
    }

    console.log('---');
    console.log(`Import complete`);
    console.log(`Total processed: ${rowCount}`);
    console.log(`Total inserted: ${totalInserted}`);
    console.log(`Total skipped: ${totalSkipped}`);

    await pool.end();
}

importAIS().catch(err => {
    console.error('Import failed:', err);
    process.exit(1);
});