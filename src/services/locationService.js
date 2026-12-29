import crypto from 'crypto';
import pool from '../config/db.js';
import NdpaService from './ndpaService.js';
import AiWarningService from './aiWarningService.js';

// Lightweight in-memory reverse-geocode cache (rounded to ~1.1km grid to stay polite with OSM Nominatim)
const geocodeCache = new Map();
const MAX_CACHE_ENTRIES = 500;

export class LocationService {
  /**
   * Validates latitude/longitude payload from browser Geolocation API or Capacitor Geolocation.
   */
  static validateCoordinates(raw) {
    if (!raw || typeof raw !== 'object') {
      return { valid: false, reason: 'Location data is missing.' };
    }

    const latVal = raw.latitude ?? raw.lat;
    const lonVal = raw.longitude ?? raw.lng ?? raw.lon;
    const accVal = raw.accuracy_meters ?? raw.accuracy ?? null;

    if (latVal === undefined || latVal === null || latVal === '' || lonVal === undefined || lonVal === null || lonVal === '') {
      return { valid: false, reason: 'Latitude and longitude are required.' };
    }

    const latitude = Number(latVal);
    const longitude = Number(lonVal);

    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      return { valid: false, reason: 'Location coordinates must be valid numbers.' };
    }
    if (latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
      return { valid: false, reason: 'Location coordinates are out of range.' };
    }
    if (latitude === 0 && longitude === 0) {
      return { valid: false, reason: 'Unresolved GPS coordinates (0, 0) are not valid.' };
    }

    let accuracyMeters = null;
    if (accVal !== undefined && accVal !== null && accVal !== '') {
      const parsedAcc = Math.round(Number(accVal));
      if (Number.isFinite(parsedAcc) && parsedAcc >= 0) {
        accuracyMeters = Math.min(100000, parsedAcc);
      }
    }

    return {
      valid: true,
      latitude: Number(latitude.toFixed(7)),
      longitude: Number(longitude.toFixed(7)),
      accuracy_meters: accuracyMeters
    };
  }

  /**
   * Great-circle distance in kilometers between two GPS points.
   */
  static haversineKm(lat1, lon1, lat2, lon2) {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const R = 6371;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  /**
   * Best-effort reverse geocoding (City, State, Country) via OpenStreetMap Nominatim
   * with a strict timeout and coordinate fallback so login & deals never slow down.
   */
  static async reverseGeocodeBestEffort(latitude, longitude) {
    const fallback = `${Number(latitude).toFixed(4)}, ${Number(longitude).toFixed(4)}`;
    const cacheKey = `${Number(latitude).toFixed(2)},${Number(longitude).toFixed(2)}`;

    if (geocodeCache.has(cacheKey)) {
      return geocodeCache.get(cacheKey);
    }

    if (process.env.DISABLE_REVERSE_GEOCODE === 'true') {
      return fallback;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1800);

    try {
      const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=10&lat=${encodeURIComponent(latitude)}&lon=${encodeURIComponent(longitude)}`;
      const res = await fetch(url, {
        headers: {
          'Accept': 'application/json',
          'User-Agent': 'DigitalWatchdog/1.0 (https://www.univaswatchdog.com; security@univaswatchdog.com)'
        },
        signal: controller.signal
      });
      if (!res.ok) return fallback;

      const data = await res.json().catch(() => null);
      const addr = data?.address || {};
      const city = addr.city || addr.town || addr.village || addr.suburb || addr.county || addr.state_district || null;
      const state = addr.state || addr.region || null;
      const country = addr.country || null;

      const parts = [city, state && state !== city ? state : null, country].filter(Boolean);
      const label = parts.length > 0 ? parts.join(', ').slice(0, 195) : fallback;

      if (geocodeCache.size >= MAX_CACHE_ENTRIES) {
        const firstKey = geocodeCache.keys().next().value;
        geocodeCache.delete(firstKey);
      }
      geocodeCache.set(cacheKey, label);
      return label;
    } catch {
      return fallback;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Records an optional user location check (login or deal milestone).
   * Always allows the user to continue smoothly when permission is 'denied'.
   */
  static async recordUserLocation({
    userId,
    dealId = null,
    eventType = 'user_login',
    permissionStatus = 'granted',
    location = null,
    ipAddress = null,
    userAgent = null
  }) {
    if (!userId) return { recorded: false, reason: 'missing_user' };

    const safeEvent = String(eventType || 'user_login').slice(0, 64);
    const safeIp = ipAddress ? String(ipAddress).slice(0, 64) : null;
    const status = permissionStatus === 'denied' ? 'denied' : 'granted';

    if (status === 'denied') {
      await pool.query(
        `INSERT INTO user_location_logs (
          id, actor_type, actor_id, deal_id, event_type, permission_status,
          latitude, longitude, accuracy_meters, location_label, ip_address, created_at
        ) VALUES (?, 'user', ?, ?, ?, 'denied', NULL, NULL, NULL, NULL, ?, NOW())`,
        [crypto.randomUUID(), userId, dealId || null, safeEvent, safeIp]
      ).catch(() => {});

      await pool.query(
        `UPDATE users
         SET location_permission_status = 'denied',
             updated_at = NOW()
         WHERE id = ?`,
        [userId]
      ).catch(() => {});

      return {
        recorded: true,
        permission_status: 'denied',
        location_label: null
      };
    }

    const parsed = this.validateCoordinates(location);
    if (!parsed.valid) {
      return { recorded: false, reason: parsed.reason };
    }

    // Read previous saved location before updating so we can check for impossible travel
    const [prevRows] = await pool.query(
      `SELECT last_latitude, last_longitude, last_location_label, last_location_at, location_permission_status
       FROM users WHERE id = ?`,
      [userId]
    ).catch(() => [[]]);
    const prev = prevRows[0] || null;

    const label = await this.reverseGeocodeBestEffort(parsed.latitude, parsed.longitude);
    const logId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO user_location_logs (
        id, actor_type, actor_id, deal_id, event_type, permission_status,
        latitude, longitude, accuracy_meters, location_label, ip_address, created_at
      ) VALUES (?, 'user', ?, ?, ?, 'granted', ?, ?, ?, ?, ?, NOW())`,
      [
        logId,
        userId,
        dealId || null,
        safeEvent,
        parsed.latitude,
        parsed.longitude,
        parsed.accuracy_meters,
        label,
        safeIp
      ]
    );

    await pool.query(
      `UPDATE users
       SET last_latitude = ?,
           last_longitude = ?,
           last_location_accuracy = ?,
           last_location_label = ?,
           last_location_at = NOW(),
           location_permission_status = 'granted',
           updated_at = NOW()
       WHERE id = ?`,
      [parsed.latitude, parsed.longitude, parsed.accuracy_meters, label, userId]
    );

    // Record NDPA consent ledger entry when transitioning into 'granted'
    if (prev?.location_permission_status !== 'granted') {
      await NdpaService.recordConsent({
        userId,
        consentType: 'device_location',
        status: 'granted',
        consentText: 'User opted in to optional device location checks on login and deal milestones.',
        ipAddress: safeIp,
        userAgent
      }).catch(() => {});
    }

    // AI Fraud Signal: Impossible travel (> 500 km jump within 2 hours)
    let impossibleTravelWarning = null;
    if (prev?.last_latitude != null && prev?.last_longitude != null && prev?.last_location_at) {
      const distKm = this.haversineKm(
        Number(prev.last_latitude),
        Number(prev.last_longitude),
        parsed.latitude,
        parsed.longitude
      );
      const hoursElapsed = (Date.now() - new Date(prev.last_location_at).getTime()) / (1000 * 60 * 60);
      if (distKm >= 500 && hoursElapsed >= 0 && hoursElapsed <= 2) {
        const roundedKm = Math.round(distKm).toLocaleString();
        const mins = Math.max(1, Math.round(hoursElapsed * 60));
        impossibleTravelWarning = await AiWarningService.recordIdentityOrSecuritySignal({
          userId,
          category: 'impossible_travel_location',
          severity: 'high',
          riskScore: 68,
          title: 'Unusual Location Jump Detected',
          message: `Your account was used from two very far locations (${prev.last_location_label || 'previous spot'} and ${label} — about ${roundedKm} km apart) in under ${mins} minute${mins === 1 ? '' : 's'}. If this was not you, change your password right away.`,
          signals: [`Location jumped ~${roundedKm} km in ${mins} minute${mins === 1 ? '' : 's'} (${prev.last_location_label || 'previous'} → ${label})`]
        }).catch(() => null);
      }
    }

    return {
      recorded: true,
      id: logId,
      permission_status: 'granted',
      latitude: parsed.latitude,
      longitude: parsed.longitude,
      accuracy_meters: parsed.accuracy_meters,
      location_label: label,
      recorded_at: new Date().toISOString(),
      ai_warning: impossibleTravelWarning
    };
  }

  /**
   * Records mandatory Admin Console sign-in or moderation location.
   */
  static async recordAdminLocation({
    adminId,
    authSource = 'admin_account',
    dealId = null,
    eventType = 'admin_login',
    location,
    ipAddress = null
  }) {
    const parsed = this.validateCoordinates(location);
    if (!parsed.valid) {
      return { recorded: false, reason: parsed.reason };
    }

    const label = await this.reverseGeocodeBestEffort(parsed.latitude, parsed.longitude);
    const safeEvent = String(eventType || 'admin_login').slice(0, 64);
    const safeIp = ipAddress ? String(ipAddress).slice(0, 64) : null;
    const logId = crypto.randomUUID();

    await pool.query(
      `INSERT INTO user_location_logs (
        id, actor_type, actor_id, deal_id, event_type, permission_status,
        latitude, longitude, accuracy_meters, location_label, ip_address, created_at
      ) VALUES (?, 'admin', ?, ?, ?, 'granted', ?, ?, ?, ?, ?, NOW())`,
      [
        logId,
        adminId,
        dealId || null,
        safeEvent,
        parsed.latitude,
        parsed.longitude,
        parsed.accuracy_meters,
        label,
        safeIp
      ]
    );

    if (safeEvent === 'admin_login') {
      if (authSource === 'admin_account') {
        await pool.query(
          `UPDATE admin_accounts
           SET last_login_latitude = ?,
               last_login_longitude = ?,
               last_login_location_accuracy = ?,
               last_login_location_label = ?
           WHERE id = ?`,
          [parsed.latitude, parsed.longitude, parsed.accuracy_meters, label, adminId]
        ).catch(() => {});
      } else {
        await pool.query(
          `UPDATE users
           SET last_latitude = ?,
               last_longitude = ?,
               last_location_accuracy = ?,
               last_location_label = ?,
               last_location_at = NOW(),
               location_permission_status = 'granted',
               updated_at = NOW()
           WHERE id = ?`,
          [parsed.latitude, parsed.longitude, parsed.accuracy_meters, label, adminId]
        ).catch(() => {});
      }
    }

    return {
      recorded: true,
      id: logId,
      latitude: parsed.latitude,
      longitude: parsed.longitude,
      accuracy_meters: parsed.accuracy_meters,
      location_label: label
    };
  }

  /**
   * Helper to extract optional location payload from any deal milestone request body
   * without ever failing or delaying the deal action if user denied location.
   */
  static async captureOptionalMilestoneFromBody(req, { dealId, eventType }) {
    try {
      const bodyLoc = req.body?.location;
      if (!bodyLoc || typeof bodyLoc !== 'object') return null;

      const perm = bodyLoc.permission_status === 'denied' ? 'denied' : 'granted';
      if (perm === 'denied') {
        return await this.recordUserLocation({
          userId: req.userId,
          dealId,
          eventType,
          permissionStatus: 'denied',
          ipAddress: req.ip || null,
          userAgent: req.headers['user-agent'] || null
        });
      }

      const check = this.validateCoordinates(bodyLoc);
      if (!check.valid) return null;

      return await this.recordUserLocation({
        userId: req.userId,
        dealId,
        eventType,
        permissionStatus: 'granted',
        location: bodyLoc,
        ipAddress: req.ip || null,
        userAgent: req.headers['user-agent'] || null
      });
    } catch {
      return null;
    }
  }
}

export default LocationService;
