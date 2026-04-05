/**
 * Spacecraft Tracking Module for AstroHopper
 * 
 * Provides real-time RA/Dec positions for spacecraft like Artemis II
 * by fetching state vectors from JPL Horizons JSON API.
 * 
 * Also supports pre-computed trajectory data for offline use.
 */

const SpacecraftTracker = (function() {
    'use strict';

    // Constants
    const DEG_TO_RAD = Math.PI / 180;
    const RAD_TO_DEG = 180 / Math.PI;
    const J2000_OBLIQUITY = 23.439291 * DEG_TO_RAD;
    const JPL_API_URL = 'https://ssd.jpl.nasa.gov/api/horizons.api';

    // Spacecraft registry
    const spacecraft = {};

    // Observer location (can be set from geolocation)
    let observerLat = 0;
    let observerLon = 0;
    let observerAlt = 0;  // km above sea level

    // Cache for JPL requests (avoid hammering the API)
    const jplCache = {};
    const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes

    /**
     * Set observer location for topocentric calculations
     * @param {number} lat - Latitude in degrees
     * @param {number} lon - Longitude in degrees  
     * @param {number} [alt] - Altitude in km (default: 0)
     */
    function setObserverLocation(lat, lon, alt = 0) {
        observerLat = lat;
        observerLon = lon;
        observerAlt = alt;
        console.log(`SpacecraftTracker: Observer location set to ${lat.toFixed(4)}°, ${lon.toFixed(4)}°`);
    }

    /**
     * Get current observer location
     */
    function getObserverLocation() {
        return { lat: observerLat, lon: observerLon, alt: observerAlt };
    }

    /**
     * Register a spacecraft for tracking
     * @param {string} id - Unique identifier (e.g., 'artemisII')
     * @param {Object} config - Configuration object
     */
    function register(id, config) {
        spacecraft[id] = {
            name: config.name || id,
            jplId: config.jplId || null,  // JPL Horizons ID (e.g., '-1024' for Artemis II)
            color: config.color || '#00ffff',
            lastUpdate: null,
            position: null,  // { ra, dec, distance }
            trajectory: config.trajectory || null,  // Pre-computed trajectory points
            missionStart: config.missionStart || null,
            showTrail: config.showTrail !== false,
            trailPoints: [],
            useJPL: config.useJPL !== false  // Prefer live JPL data
        };
        
        // If JPL is enabled, start fetching immediately
        if (spacecraft[id].useJPL && spacecraft[id].jplId) {
            updateFromJPL(id).catch(err => console.warn(`Initial JPL fetch failed for ${id}:`, err));
        }
        
        return spacecraft[id];
    }

    /**
     * Convert ecliptic J2000 coordinates to equatorial J2000
     */
    function eclipticToEquatorial(x, y, z) {
        const cosE = Math.cos(J2000_OBLIQUITY);
        const sinE = Math.sin(J2000_OBLIQUITY);
        return {
            x: x,
            y: y * cosE - z * sinE,
            z: y * sinE + z * cosE
        };
    }

    /**
     * Convert Cartesian coordinates to RA/Dec (degrees)
     */
    function cartesianToRaDec(x, y, z) {
        const r = Math.sqrt(x*x + y*y + z*z);
        let ra = Math.atan2(y, x) * RAD_TO_DEG;
        if (ra < 0) ra += 360;
        const dec = Math.asin(z / r) * RAD_TO_DEG;
        return { ra, dec, distance: r };
    }

    /**
     * Interpolate trajectory position at given time
     * @param {Array} trajectory - Array of [hours, x, y, z, velocity] points
     * @param {Date} missionStart - Mission start date
     * @param {Date} targetTime - Time to get position for
     */
    function interpolateTrajectory(trajectory, missionStart, targetTime) {
        const hoursSinceStart = (targetTime - missionStart) / 3600000;

        // Find surrounding points
        let i = 0;
        while (i < trajectory.length - 1 && trajectory[i + 1][0] < hoursSinceStart) {
            i++;
        }

        if (i >= trajectory.length - 1) {
            const last = trajectory[trajectory.length - 1];
            return { x: last[1], y: last[2], z: last[3], v: last[4], hours: hoursSinceStart };
        }

        if (hoursSinceStart < trajectory[0][0]) {
            const first = trajectory[0];
            return { x: first[1], y: first[2], z: first[3], v: first[4], hours: hoursSinceStart };
        }

        // Linear interpolation
        const p1 = trajectory[i];
        const p2 = trajectory[i + 1];
        const t = (hoursSinceStart - p1[0]) / (p2[0] - p1[0]);

        return {
            x: p1[1] + t * (p2[1] - p1[1]),
            y: p1[2] + t * (p2[2] - p1[2]),
            z: p1[3] + t * (p2[3] - p1[3]),
            v: p1[4] + t * (p2[4] - p1[4]),
            hours: hoursSinceStart
        };
    }

    /**
     * Format date for JPL Horizons API
     */
    function formatJPLDate(date) {
        const y = date.getUTCFullYear();
        const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 
                        'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
        const m = months[date.getUTCMonth()];
        const d = date.getUTCDate().toString().padStart(2, '0');
        const h = date.getUTCHours().toString().padStart(2, '0');
        const min = date.getUTCMinutes().toString().padStart(2, '0');
        return `${y}-${m}-${d} ${h}:${min}`;
    }

    /**
     * Parse RA from HMS format (HH MM SS.ss)
     */
    function parseRA_HMS(str) {
        const parts = str.trim().split(/\s+/);
        if (parts.length >= 3) {
            const h = parseFloat(parts[0]);
            const m = parseFloat(parts[1]);
            const s = parseFloat(parts[2]);
            return (h + m/60 + s/3600) * 15; // Convert hours to degrees
        }
        return parseFloat(str); // Assume degrees if parsing fails
    }

    /**
     * Parse Dec from DMS format (sDD MM SS.s)
     */
    function parseDec_DMS(str) {
        const parts = str.trim().split(/\s+/);
        if (parts.length >= 3) {
            const d = parseFloat(parts[0]);
            const m = parseFloat(parts[1]);
            const s = parseFloat(parts[2]);
            const sign = d < 0 ? -1 : 1;
            return sign * (Math.abs(d) + m/60 + s/3600);
        }
        return parseFloat(str); // Assume degrees if parsing fails
    }

    /**
     * Fetch position from JPL Horizons JSON API
     * @param {string} jplId - JPL spacecraft ID
     * @returns {Promise<Object>} Position data
     */
    async function fetchFromJPL(jplId) {
        const now = new Date();
        const cacheKey = `${jplId}_${Math.floor(now.getTime() / CACHE_TTL_MS)}_${observerLat.toFixed(2)}_${observerLon.toFixed(2)}`;
        
        // Check cache
        if (jplCache[cacheKey]) {
            return jplCache[cacheKey];
        }

        const startTime = formatJPLDate(now);
        const endTime = formatJPLDate(new Date(now.getTime() + 3600000));

        // Build center parameter - topocentric if we have observer location
        let center, siteCoord;
        if (observerLat !== 0 || observerLon !== 0) {
            // Topocentric: use 'coord@399' with SITE_COORD
            center = "'coord@399'";
            // SITE_COORD format: 'lon,lat,alt' (East longitude, geodetic lat, km altitude)
            siteCoord = `'${observerLon.toFixed(6)},${observerLat.toFixed(6)},${(observerAlt || 0).toFixed(3)}'`;
        } else {
            // Geocentric fallback
            center = "'500@399'";
            siteCoord = null;
        }

        const params = new URLSearchParams({
            format: 'json',
            COMMAND: `'${jplId}'`,
            OBJ_DATA: 'NO',
            MAKE_EPHEM: 'YES',
            EPHEM_TYPE: 'OBSERVER',
            CENTER: center,
            QUANTITIES: "'1,20,4'",  // RA/Dec, delta, Alt/Az
            ANG_FORMAT: 'HMS',
            START_TIME: `'${startTime}'`,
            STOP_TIME: `'${endTime}'`,
            STEP_SIZE: "'30 min'"
        });
        
        // Add site coordinates for topocentric
        if (siteCoord) {
            params.append('SITE_COORD', siteCoord);
        }

        console.log(`Fetching JPL Horizons data for ${jplId} (${siteCoord ? 'topocentric' : 'geocentric'})...`);

        try {
            const response = await fetch(`${JPL_API_URL}?${params}`);
            
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}: ${response.statusText}`);
            }
            
            const data = await response.json();
            
            if (data.error) {
                throw new Error(data.error);
            }
            
            // Parse the result text to extract RA/Dec
            if (data.result) {
                const lines = data.result.split('\n');
                let inData = false;
                
                for (const line of lines) {
                    if (line.includes('$$SOE')) {
                        inData = true;
                        continue;
                    }
                    if (line.includes('$$EOE')) break;
                    
                    if (inData && line.trim()) {
                        // Format: Date RA(HMS) Dec(DMS) delta deldot
                        // Example: 2026-Apr-05 08:00     16 26 32.63 -26 42 52.7   0.00195   0.91
                        const match = line.match(/(\d{4}-\w{3}-\d{2}\s+\d{2}:\d{2})\s+(\d+\s+\d+\s+[\d.]+)\s+([-\d]+\s+\d+\s+[\d.]+)\s+([\d.]+)/);
                        
                        if (match) {
                            const ra = parseRA_HMS(match[2]);
                            const dec = parseDec_DMS(match[3]);
                            const distanceAU = parseFloat(match[4]);
                            const distanceKm = distanceAU * 149597870.7;
                            
                            const result = { 
                                ra, 
                                dec, 
                                distance: distanceKm,
                                source: 'jpl',
                                timestamp: new Date()
                            };
                            
                            // Cache the result
                            jplCache[cacheKey] = result;
                            
                            console.log(`JPL position: RA=${ra.toFixed(4)}°, Dec=${dec.toFixed(4)}°, dist=${(distanceKm/1000).toFixed(0)}k km`);
                            return result;
                        }
                    }
                }
            }
            
            console.warn('Could not parse JPL response');
            return null;
        } catch (error) {
            console.warn('Failed to fetch from JPL Horizons:', error.message);
            return null;
        }
    }

    /**
     * Get current position of a spacecraft
     * @param {string} id - Spacecraft ID
     * @param {Date} [time] - Optional time (defaults to now)
     * @returns {Object|null} Position {ra, dec, distance} or null
     */
    function getPosition(id, time = new Date()) {
        const sc = spacecraft[id];
        if (!sc) return null;

        // If we have a recent JPL position, use it
        if (sc.position && sc.position.source === 'jpl' && sc.lastUpdate) {
            const age = Date.now() - sc.lastUpdate.getTime();
            if (age < CACHE_TTL_MS) {
                return sc.position;
            }
        }

        // Fall back to pre-computed trajectory if available
        if (sc.trajectory && sc.missionStart) {
            const missionStart = new Date(sc.missionStart);
            const pos = interpolateTrajectory(sc.trajectory, missionStart, time);
            
            // Trajectory data is in scene coordinates (Y-up, units = 1000km)
            const x_ecl = pos.x * 1000;
            const y_ecl = -pos.z * 1000;
            const z_ecl = pos.y * 1000;

            const eq = eclipticToEquatorial(x_ecl, y_ecl, z_ecl);
            const result = cartesianToRaDec(eq.x, eq.y, eq.z);
            result.source = 'trajectory';
            
            // Don't overwrite JPL position with trajectory
            if (!sc.position || sc.position.source !== 'jpl') {
                sc.position = result;
                sc.lastUpdate = time;
            }
            
            // Add to trail
            if (sc.showTrail && sc.trailPoints.length < 500) {
                const lastPt = sc.trailPoints[sc.trailPoints.length - 1];
                if (!lastPt || (time - lastPt.time) > 60000) { // At least 1 minute apart
                    sc.trailPoints.push({ ra: result.ra, dec: result.dec, time: time });
                }
            }
            
            return sc.position || result;
        }

        return sc.position;
    }

    /**
     * Async update position from JPL (for real-time tracking)
     * @param {string} id - Spacecraft ID
     */
    async function updateFromJPL(id) {
        const sc = spacecraft[id];
        if (!sc || !sc.jplId) return null;

        const position = await fetchFromJPL(sc.jplId);
        if (position) {
            sc.position = position;
            sc.lastUpdate = new Date();
            
            if (sc.showTrail) {
                const lastPt = sc.trailPoints[sc.trailPoints.length - 1];
                if (!lastPt || (sc.lastUpdate - lastPt.time) > 60000) {
                    sc.trailPoints.push({ 
                        ra: position.ra, 
                        dec: position.dec, 
                        time: sc.lastUpdate 
                    });
                }
                // Limit trail length
                while (sc.trailPoints.length > 500) {
                    sc.trailPoints.shift();
                }
            }
        }
        return position;
    }

    /**
     * Start automatic periodic updates from JPL
     * @param {string} id - Spacecraft ID
     * @param {number} intervalMs - Update interval in milliseconds (default: 5 min)
     */
    function startAutoUpdate(id, intervalMs = 5 * 60 * 1000) {
        const sc = spacecraft[id];
        if (!sc) return;
        
        // Clear existing interval if any
        if (sc._updateInterval) {
            clearInterval(sc._updateInterval);
        }
        
        // Start periodic updates
        sc._updateInterval = setInterval(() => {
            updateFromJPL(id).catch(err => console.warn(`Auto-update failed for ${id}:`, err));
        }, intervalMs);
        
        // Do immediate update
        updateFromJPL(id).catch(err => console.warn(`Initial update failed for ${id}:`, err));
        
        console.log(`Started auto-update for ${sc.name} every ${intervalMs/1000}s`);
    }

    /**
     * Stop automatic updates
     * @param {string} id - Spacecraft ID
     */
    function stopAutoUpdate(id) {
        const sc = spacecraft[id];
        if (sc && sc._updateInterval) {
            clearInterval(sc._updateInterval);
            delete sc._updateInterval;
        }
    }

    /**
     * Load trajectory data from external source
     * @param {Array} trajectory - Trajectory array from trajectory_data.js
     * @param {string} missionStart - Mission start date string
     */
    function loadTrajectory(trajectory, missionStart) {
        // Store in module scope if needed
    }

    /**
     * Get all registered spacecraft as AstroHopper star objects
     * @param {Date} [time] - Optional time
     * @returns {Array} Array of star-like objects for rendering
     */
    function getAllAsStars(time = new Date()) {
        const stars = [];
        for (const id in spacecraft) {
            const sc = spacecraft[id];
            const pos = getPosition(id, time);
            if (pos) {
                stars.push({
                    name: sc.name,
                    RA: pos.ra,
                    DE: pos.dec,
                    AM: 3.5,  // Artificial magnitude for visibility
                    t: 'Sp',  // Type: Spacecraft
                    color: sc.color,
                    _scId: id,
                    _distance: pos.distance,
                    _source: pos.source
                });
            }
        }
        return stars;
    }

    /**
     * Get trail points for rendering path
     * @param {string} id - Spacecraft ID
     * @returns {Array} Trail points [{ra, dec, time}, ...]
     */
    function getTrail(id) {
        const sc = spacecraft[id];
        return sc ? sc.trailPoints : [];
    }

    /**
     * Get the full trajectory for a given timespan (for path rendering)
     * @param {string} id - Spacecraft ID
     * @param {Date} startTime - Start time
     * @param {Date} endTime - End time
     * @param {number} stepMinutes - Step size in minutes
     */
    function getTrajectoryPath(id, startTime, endTime, stepMinutes = 30) {
        const points = [];
        const step = stepMinutes * 60000;
        for (let t = startTime.getTime(); t <= endTime.getTime(); t += step) {
            const pos = getPosition(id, new Date(t));
            if (pos) {
                points.push({ ra: pos.ra, dec: pos.dec, time: new Date(t) });
            }
        }
        return points;
    }

    /**
     * Clear all spacecraft
     */
    function clear() {
        for (const id in spacecraft) {
            stopAutoUpdate(id);
            delete spacecraft[id];
        }
    }

    /**
     * Get status info for debugging
     */
    function getStatus(id) {
        const sc = spacecraft[id];
        if (!sc) return null;
        return {
            name: sc.name,
            jplId: sc.jplId,
            hasPosition: !!sc.position,
            positionSource: sc.position?.source,
            lastUpdate: sc.lastUpdate,
            trailLength: sc.trailPoints.length,
            autoUpdate: !!sc._updateInterval
        };
    }

    // Public API
    return {
        register,
        getPosition,
        updateFromJPL,
        startAutoUpdate,
        stopAutoUpdate,
        loadTrajectory,
        getAllAsStars,
        getTrail,
        getTrajectoryPath,
        getStatus,
        clear,
        // Expose registry for debugging
        get spacecraft() { return spacecraft; }
    };
})();

// Export for module systems if available
if (typeof module !== 'undefined' && module.exports) {
    module.exports = SpacecraftTracker;
}
