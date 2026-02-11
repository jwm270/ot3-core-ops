// ============================================
// CRITICAL DEPLOYMENT MARKER: 2025-11-20-17:45:00
// VERSION: v4.0 - CONVERTED TO SERVICE FUNCTION ARCHITECTURE
// ============================================
import { createClientFromRequest } from 'npm:@base44/sdk@0.8.4';
import { parseMegastek } from './megastek.js';

async function logToExternalFile(logPayload) {
  const VPS_URL = Deno.env.get('GPS_LOGGER_URL');

  if (!VPS_URL) {
    return { success: false, error: 'URL not configured' };
  }

  try {
    const res = await fetch(VPS_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(logPayload),
      signal: AbortSignal.timeout(5000)
    });

    if (res.ok) {
      return { success: true };
    } else {
      console.error(`[Bridge] ⚠️ VPS error ${res.status} for ${logPayload.device_id}`);
      return { success: false, error: `HTTP ${res.status}` };
    }
  } catch (err) {
    console.error(`[Bridge] ❌ VPS failed for ${logPayload.device_id}:`, err.message);
    return { success: false, error: err.message };
  }
}

function nowIso() {
  return new Date().toISOString();
}

function hoursBetween(a, b) {
  const msA = new Date(a).getTime();
  const msB = new Date(b).getTime();
  return Math.abs(msB - msA) / 3_600_000;
}

function haversineDistance(lat1, lon1, lat2, lon2) {
  const R = 6371; // Earth radius in km
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a = Math.sin(dLat/2) * Math.sin(dLat/2) +
            Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
            Math.sin(dLon/2) * Math.sin(dLon/2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  return R * c; // distance in km
}

function calculateSpeedFromPositionDelta(prevLat, prevLon, prevTime, newLat, newLon, newTime) {
  if (!prevLat || !prevLon || !prevTime || !newLat || !newLon || !newTime) {
    return null;
  }
  
  const distanceKm = haversineDistance(prevLat, prevLon, newLat, newLon);
  const timeDeltaMs = new Date(newTime).getTime() - new Date(prevTime).getTime();
  const timeDeltaHours = timeDeltaMs / 3_600_000;
  
  if (timeDeltaHours <= 0 || timeDeltaHours > 1) {
    return null; // Skip if time delta is invalid or too large (>1 hour)
  }
  
  const speedKmh = distanceKm / timeDeltaHours;
  
  // Apply noise floor
  const NOISE_FLOOR_KMH = 1.0;
  if (speedKmh < NOISE_FLOOR_KMH) return 0;
  
  return speedKmh;
}

const BATTERY_EMA_ALPHA = Number(Deno.env.get('BATTERY_EMA_ALPHA') || 0.25);
const LOW_PCT_FLOOR = Number(Deno.env.get('LOW_PCT_FLOOR') || 20);
const TARGET_TOP = Number(Deno.env.get('TARGET_TOP') || 80);
const MAX_CYCLES = Number(Deno.env.get('MAX_CYCLES') || 8);

const TAMPER_DETECTION_WINDOW_MIN = 60;
const TAMPER_CYCLE_THRESHOLD = 4;
const BELT_FAULT_COOLDOWN_H = 4;
const BELT_OFF_COOLDOWN_H = 4;
const BELT_CUT_COOLDOWN_H = 4;
const BELT_UNKNOWN_COOLDOWN_H = 2;
const LOW_BATTERY_ALERT_COOLDOWN_H = 6;
const SOS_ALERT_COOLDOWN_H = 1;

function dedupeAlertCooldown(lastAt, cooldownH, nowISO) {
  if (!lastAt) return true;
  return hoursBetween(lastAt, nowISO) >= cooldownH;
}

function clampPct(n) {
  if (n == null || !Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, n));
}

function ema(prev, sample, alpha = BATTERY_EMA_ALPHA) {
  if (prev == null) return sample;
  return alpha * sample + (1 - alpha) * prev;
}

function diffHours(aIso, bIso) {
  return (new Date(bIso).getTime() - new Date(aIso).getTime()) / 3_600_000;
}

function updateBatteryStatsOnDevice(base44, deviceRow, parsed, nowISO) {
  const currentPct = clampPct(parsed.battery_percentage);
  const isCharging = parsed.power_status === 'charging' || parsed.power_status === 'external';

  const s = Object.assign({
    last_sample_at: null,
    last_sample_pct: null,
    ema_discharge_pct_per_hour: null,
    ema_charge_pct_per_hour: null,
    last_unplugged_at: null,
    last_charge_started_at: null,
    last_charge_ended_at: null,
    battery_pct_at_unplug: null,
    battery_pct_at_plug_in: null,
    cycles: [],
    est_hours_to_empty: null,
    est_time_to_80: null,
    est_time_to_full: null,
    avg_cycle_hours: null,
    recent_readings: []
  }, deviceRow.battery_stats || {});

  const prevAt = s.last_sample_at;
  const prevPct = s.last_sample_pct;
  const wasCharging = !!deviceRow.is_charging;

  // Detect charge state transitions
  if (!wasCharging && isCharging) {
    s.last_charge_started_at = nowISO;
    s.battery_pct_at_plug_in = currentPct;
    if (s.last_unplugged_at && prevAt) {
      const hrs = Math.max(0, diffHours(s.last_unplugged_at, nowISO));
      s.cycles.push({
        start_at: s.last_unplugged_at,
        end_at: nowISO,
        hours: +hrs.toFixed(2),
        pct_start: s.battery_pct_at_unplug || prevPct,
        pct_end: currentPct,
        type: 'discharge'
      });
      if (s.cycles.length > MAX_CYCLES) s.cycles = s.cycles.slice(-MAX_CYCLES);
    }
  } else if (wasCharging && !isCharging) {
    s.last_unplugged_at = nowISO;
    s.last_charge_ended_at = nowISO;
    s.battery_pct_at_unplug = currentPct;
    if (s.last_charge_started_at && prevAt) {
      const hrs = Math.max(0, diffHours(s.last_charge_started_at, nowISO));
      s.cycles.push({
        start_at: s.last_charge_started_at,
        end_at: nowISO,
        hours: +hrs.toFixed(2),
        pct_start: s.battery_pct_at_plug_in || prevPct,
        pct_end: currentPct,
        type: 'charge'
      });
      if (s.cycles.length > MAX_CYCLES) s.cycles = s.cycles.slice(-MAX_CYCLES);
    }
  }

  // Update rate EMAs using this interval
  if (prevAt && prevPct != null && currentPct != null) {
    const dtH = Math.max(0, diffHours(prevAt, nowISO));
    if (dtH > 0.05) { // ~3 minutes minimum to avoid jitter
      const dPct = currentPct - prevPct;
      
      // Ignore microscopic changes (sensor noise)
      if (Math.abs(dPct) >= 0.5) {
        const rate = dPct / dtH;

        if (isCharging) {
          const chargeRate = Math.max(0, rate);
          if (Number.isFinite(chargeRate)) {
            s.ema_charge_pct_per_hour = ema(s.ema_charge_pct_per_hour, chargeRate);
          }
        } else {
          const dischargeRate = Math.max(0, -rate);
          if (Number.isFinite(dischargeRate)) {
            s.ema_discharge_pct_per_hour = ema(s.ema_discharge_pct_per_hour, dischargeRate);
          }
        }
      }
    }
  }

  // Store battery reading for charting (keep last 48 hours)
  if (currentPct != null) {
    s.recent_readings.push({
      timestamp: nowISO,
      battery_pct: currentPct,
      is_charging: isCharging
    });
    
    // Keep only last 48 hours of readings
    const cutoffTime = new Date(new Date(nowISO).getTime() - 48 * 60 * 60 * 1000).toISOString();
    s.recent_readings = s.recent_readings.filter(r => r.timestamp > cutoffTime);
  }

  // Live estimates
  if (!isCharging && currentPct != null && s.ema_discharge_pct_per_hour && s.ema_discharge_pct_per_hour > 0.01) {
    const usable = Math.max(0, currentPct - LOW_PCT_FLOOR);
    s.est_hours_to_empty = +(usable / s.ema_discharge_pct_per_hour).toFixed(1);
  } else {
    s.est_hours_to_empty = null;
  }

  if (isCharging && currentPct != null && s.ema_charge_pct_per_hour && s.ema_charge_pct_per_hour > 0.01) {
    const needTo80 = Math.max(0, TARGET_TOP - currentPct);
    const needTo100 = Math.max(0, 100 - currentPct);
    s.est_time_to_80 = +(needTo80 / s.ema_charge_pct_per_hour).toFixed(1);
    s.est_time_to_full = +(needTo100 / s.ema_charge_pct_per_hour).toFixed(1);
  } else {
    s.est_time_to_80 = null;
    s.est_time_to_full = null;
  }

  // Calculate typical discharge and charge times from recent cycles
  const recentChargeCycles = s.cycles.filter(c => c.type === 'charge').slice(-5);
  const recentDischargeCycles = s.cycles.filter(c => c.type === 'discharge').slice(-5);
  
  if (recentDischargeCycles.length > 0) {
    const avgDischargeHours = recentDischargeCycles.reduce((sum, c) => sum + c.hours, 0) / recentDischargeCycles.length;
    s.avg_discharge_hours = +avgDischargeHours.toFixed(1);
  } else {
    s.avg_discharge_hours = null;
  }
  
  if (recentChargeCycles.length > 0) {
    const avgChargeHours = recentChargeCycles.reduce((sum, c) => sum + c.hours, 0) / recentChargeCycles.length;
    s.avg_charge_hours = +avgChargeHours.toFixed(1);
  } else {
    s.avg_charge_hours = null;
  }

  if (s.cycles.length > 0) {
    const avg = s.cycles.reduce((a, c) => a + c.hours, 0) / s.cycles.length;
    s.avg_cycle_hours = +avg.toFixed(1);
  } else {
    s.avg_cycle_hours = null;
  }

  // Record latest sample for next delta
  if (currentPct != null) {
    s.last_sample_at = nowISO;
    s.last_sample_pct = currentPct;
  }

  return s;
}

function updateBeltMonitorOnDevice(base44, device, parsedData, nowISO) {
  const mon = Object.assign(
    {
      recent_events: [],
      last_check_at: null,
      flap_count_in_window: 0,
    },
    device.belt_monitor || {}
  );

  const beltStatus = parsedData.belt_status;
  mon.recent_events.push({ status: beltStatus, at: nowISO });

  const cutoffTime = new Date(new Date(nowISO).getTime() - TAMPER_DETECTION_WINDOW_MIN * 60_000).toISOString();
  mon.recent_events = mon.recent_events.filter(e => e.at > cutoffTime);

  let flapCount = 0;
  for (let i = 1; i < mon.recent_events.length; i++) {
    const prev = mon.recent_events[i - 1].status;
    const curr = mon.recent_events[i].status;
    // Don't count transitions involving 'unknown'
    if (prev !== 'unknown' && curr !== 'unknown' && prev !== curr) flapCount++;
  }
  mon.flap_count_in_window = flapCount;
  mon.last_check_at = nowISO;

  return mon;
}

async function handleEvent(base44, device, parsedData, nowISO) {
  const { belt_status, power_status, timestamp, event } = parsedData;
  
  // Only update last_seen + current position if data is CURRENT (within 5 minutes), not buffered/historical
  const gpsTimestamp = new Date(timestamp).getTime();
  const serverTimestamp = new Date(nowISO).getTime();
  const ageMinutes = (serverTimestamp - gpsTimestamp) / 60000;
  const isCurrentData = ageMinutes <= 5; // Data is current if GPS time within 5 min of server time
  
  const deviceUpdateData = {
    battery_percentage: parsedData.battery_percentage,
    battery_voltage: parsedData.battery_voltage,
    external_voltage: parsedData.external_voltage,
    power_status: parsedData.power_status,
    belt_status: parsedData.belt_status,
    status: 'active'
  };
  
  // Only update location and last_seen for current data, not buffered uploads
  if (isCurrentData) {
    deviceUpdateData.last_seen = nowISO;
    deviceUpdateData.latitude = parsedData.latitude;
    deviceUpdateData.longitude = parsedData.longitude;
  } else {
    console.log(`[Bridge] Buffered data from ${timestamp} (${ageMinutes.toFixed(0)} min old) - updating history only, not device position`);
  }

  const wasCharging = !!device.is_charging;
  
  // ============================================
  // IMPROVED CHARGING DETECTION (v2.0)
  // Primary: Detect charging from battery % increase over time
  // Secondary: Use power_status as a hint, but don't trust it alone
  // ============================================
  const lastBatteryPct = device.battery_stats?.last_sample_pct;
  const lastSampleAt = device.battery_stats?.last_sample_at;
  const currentBatteryPct = parsedData.battery_percentage;
  
  // Calculate time since last sample
  let hoursSinceLastSample = null;
  if (lastSampleAt) {
    hoursSinceLastSample = diffHours(lastSampleAt, nowISO);
  }
  
  // CHARGING DETECTION LOGIC:
  // 1. If battery increased by 1%+ in reasonable time (<2 hours), definitely charging
  // 2. If battery increased by any amount and power_status suggests external power, charging
  // 3. If battery stayed exactly same for extended period AND was previously charging, may still be charging (trickle)
  // 4. If battery decreased, NOT charging (overrides everything)
  
  let isNowCharging = false;
  let chargingReason = '';
  
  if (lastBatteryPct != null && currentBatteryPct != null) {
    const batteryDelta = currentBatteryPct - lastBatteryPct;
    
    if (batteryDelta > 0) {
      // Battery increased - definitely charging
      isNowCharging = true;
      chargingReason = `Battery INCREASED from ${lastBatteryPct}% to ${currentBatteryPct}% (+${batteryDelta}%)`;
    } else if (batteryDelta === 0 && wasCharging && hoursSinceLastSample !== null && hoursSinceLastSample < 1) {
      // Battery same, was charging recently, could be trickle charging at 100%
      if (currentBatteryPct >= 95) {
        isNowCharging = true;
        chargingReason = `Battery at ${currentBatteryPct}% (full), was charging, likely trickle charging`;
      } else {
        // Not full, battery not moving - stop considering as charging after short time
        isNowCharging = false;
        chargingReason = `Battery stable at ${currentBatteryPct}%, not near full - NOT charging`;
      }
    } else if (batteryDelta < 0) {
      // Battery decreased - definitely NOT charging
      isNowCharging = false;
      chargingReason = `Battery DECREASED from ${lastBatteryPct}% to ${currentBatteryPct}% (${batteryDelta}%) - NOT charging`;
    } else {
      // No previous data or exactly same - use current charging state
      isNowCharging = wasCharging;
      chargingReason = `No clear signal, maintaining previous state: ${wasCharging ? 'charging' : 'not charging'}`;
    }
  } else if (currentBatteryPct != null) {
    // First reading - check power_status as fallback
    isNowCharging = (power_status === 'charging' || power_status === 'external');
    chargingReason = `First reading, using power_status: ${power_status}`;
  }
  
  // Charging state change logging (only log transitions)
  if (wasCharging !== isNowCharging) {
    console.log(`[Bridge] ⚡ Charging state changed for ${device.device_id}: ${wasCharging ? 'charging' : 'not charging'} → ${isNowCharging ? 'charging' : 'not charging'} (${chargingReason})`);
  }

  if (!wasCharging && isNowCharging) {
    deviceUpdateData.is_charging = true;
    deviceUpdateData.last_charge_started_at = timestamp;
  } else if (wasCharging && !isNowCharging) {
    deviceUpdateData.is_charging = false;
    deviceUpdateData.last_charge_ended_at = timestamp;
    deviceUpdateData.last_unplugged_at = timestamp;
    deviceUpdateData.battery_percentage_at_unplug = parsedData.battery_percentage ?? null;
  } else {
    deviceUpdateData.is_charging = isNowCharging;
  }

  const updatedStats = updateBatteryStatsOnDevice(base44, device, parsedData, nowISO);
  deviceUpdateData.battery_stats = updatedStats;

  // Calculate actual speed from GPS position delta (more reliable than device-reported speed)
  console.log(`[Bridge] 🧮 Attempting speed calculation:`);
  console.log(`[Bridge]   Previous position: ${device.latitude}, ${device.longitude} at ${device.last_seen}`);
  console.log(`[Bridge]   New position: ${parsedData.latitude}, ${parsedData.longitude} at ${timestamp}`);

  const calculatedSpeedKmh = calculateSpeedFromPositionDelta(
    device.latitude,
    device.longitude,
    device.last_seen,
    parsedData.latitude,
    parsedData.longitude,
    timestamp
  );

  if (calculatedSpeedKmh !== null) {
    console.log(`[Bridge] 📍 Calculated speed from position: ${calculatedSpeedKmh.toFixed(2)} km/h (device reported: ${parsedData.speed_kmh} km/h)`);

    // Override device-reported speed with calculated speed
    parsedData.speed_kmh = Number(calculatedSpeedKmh.toFixed(2));
    parsedData.speed_mph = Number((calculatedSpeedKmh / 1.60934).toFixed(2));
    parsedData.speed_kts = Number((calculatedSpeedKmh / 1.852).toFixed(2));
    parsedData.is_moving = calculatedSpeedKmh >= 1.5;

    console.log(`[Bridge] ✅ Using calculated speed: ${parsedData.speed_mph} mph, is_moving: ${parsedData.is_moving}`);
  } else {
    console.log(`[Bridge] ⚠️ Speed calculation returned null - using device-reported: ${parsedData.speed_mph} mph`);
  }

  // Bubble up key metrics to device top-level for easier UI access
  deviceUpdateData.avg_depletion_rate_percent_per_hour = updatedStats.ema_discharge_pct_per_hour ?? null;
  deviceUpdateData.est_hours_to_empty = updatedStats.est_hours_to_empty ?? null;
  deviceUpdateData.est_time_to_80 = updatedStats.est_time_to_80 ?? null;
  deviceUpdateData.avg_battery_life_hours = updatedStats.avg_cycle_hours ?? null;
  
  // Recommended charge duration: time to charge from 20% to 90% (70% gain)
  if (updatedStats.ema_charge_pct_per_hour && updatedStats.ema_charge_pct_per_hour > 0.01) {
    const chargeTimeHours = 70 / updatedStats.ema_charge_pct_per_hour;
    deviceUpdateData.recommended_charge_duration_minutes = Math.round(chargeTimeHours * 60);
  } else {
    deviceUpdateData.recommended_charge_duration_minutes = null;
  }

  const updatedMonitor = updateBeltMonitorOnDevice(base44, device, parsedData, nowISO);
  deviceUpdateData.belt_monitor = updatedMonitor;

  const prevBeltStatus = device.belt_status;
  if (prevBeltStatus !== belt_status) {
    if (belt_status === 'cut' && dedupeAlertCooldown(device.last_belt_cut_alert_at, BELT_CUT_COOLDOWN_H, nowISO)) {
      await base44.asServiceRole.entities.AlertInstance.create({
        device_id: device.device_id,
        client_id: device.assigned_client_id || null,
        agency_id: device.agency_id || null,
        alert_type: 'belt_cut',
        severity_level: 'critical',
        timestamp: nowISO,
        additional_data: { belt_status, battery_percentage: parsedData.battery_percentage }
      });
      deviceUpdateData.last_belt_cut_alert_at = nowISO;
      console.log('[Bridge] Belt cut alert created');
    }

    if (belt_status === 'off' && prevBeltStatus === 'on' && dedupeAlertCooldown(device.last_belt_off_alert_at, BELT_OFF_COOLDOWN_H, nowISO)) {
      await base44.asServiceRole.entities.AlertInstance.create({
        device_id: device.device_id,
        client_id: device.assigned_client_id || null,
        agency_id: device.agency_id || null,
        alert_type: 'belt_off',
        severity_level: 'high',
        timestamp: nowISO,
        additional_data: { belt_status, battery_percentage: parsedData.battery_percentage }
      });
      deviceUpdateData.last_belt_off_alert_at = nowISO;
      console.log('[Bridge] Belt off alert created');
    }

    if (belt_status === 'unknown' && dedupeAlertCooldown(device.last_belt_unknown_alert_at, BELT_UNKNOWN_COOLDOWN_H, nowISO)) {
      await base44.asServiceRole.entities.AlertInstance.create({
        device_id: device.device_id,
        client_id: device.assigned_client_id || null,
        agency_id: device.agency_id || null,
        alert_type: 'belt_unknown_status',
        severity_level: 'high',
        timestamp: nowISO,
        additional_data: { belt_status, battery_percentage: parsedData.battery_percentage }
      });
      deviceUpdateData.last_belt_unknown_alert_at = nowISO;
      console.log('[Bridge] Belt unknown status alert created');
    }
  }

  if (updatedMonitor.flap_count_in_window >= TAMPER_CYCLE_THRESHOLD && dedupeAlertCooldown(device.last_belt_fault_alert_at, BELT_FAULT_COOLDOWN_H, nowISO)) {
    await base44.asServiceRole.entities.AlertInstance.create({
      device_id: device.device_id,
      client_id: device.assigned_client_id || null,
      agency_id: device.agency_id || null,
      alert_type: 'belt_tamper',
      severity_level: 'high',
      timestamp: nowISO,
      additional_data: { flap_count: updatedMonitor.flap_count_in_window }
    });
    deviceUpdateData.last_belt_fault_alert_at = nowISO;
    console.log('[Bridge] Belt tamper alert created');
  }

  if (event === 'sos' && dedupeAlertCooldown(device.last_sos_event_at, SOS_ALERT_COOLDOWN_H, nowISO)) {
    await base44.asServiceRole.entities.AlertInstance.create({
      device_id: device.device_id,
      client_id: device.assigned_client_id || null,
      agency_id: device.agency_id || null,
      alert_type: 'sos',
      severity_level: 'critical',
      timestamp: nowISO,
      additional_data: { latitude: parsedData.latitude, longitude: parsedData.longitude }
    });
    deviceUpdateData.last_sos_event_at = nowISO;
    console.log('[Bridge] SOS alert created');
  }

  const batteryPct = parsedData.battery_percentage;
  if (batteryPct != null && batteryPct <= 20 && !isNowCharging && dedupeAlertCooldown(device.last_low_battery_alert_at, LOW_BATTERY_ALERT_COOLDOWN_H, nowISO)) {
    await base44.asServiceRole.entities.AlertInstance.create({
      device_id: device.device_id,
      client_id: device.assigned_client_id || null,
      agency_id: device.agency_id || null,
      alert_type: 'low_battery',
      severity_level: 'medium',
      timestamp: nowISO,
      additional_data: { battery_percentage: batteryPct }
    });
    deviceUpdateData.last_low_battery_alert_at = nowISO;
    console.log('[Bridge] Low battery alert created');
  }

  await base44.asServiceRole.entities.Device.update(device.id, deviceUpdateData);

  // ============================================
  // ⚠️ CRITICAL DATA PERSISTENCE - PERMANENT STORAGE
  // Writing to LocationHistory for permanent record keeping
  // This is the PRIMARY data store for historical tracking
  // ============================================
  const lat = parsedData.latitude;
  const lon = parsedData.longitude;

  if (lat == null || lon == null || !Number.isFinite(lat) || !Number.isFinite(lon)) {
    console.warn('[Bridge] ⚠️ Skipping LocationHistory.create due to invalid lat/lon', {
      device_id: device.device_id,
      event,
      latitude: lat,
      longitude: lon,
      raw_payload_sample: sentence.substring(0, 100)
    });
  } else {
    try {
      // Determine correct agency_id: prefer device.agency_id, then assigned client's parent_agency_id, then default to On the 3's
      let agencyIdForLocationHistory = device.agency_id;
      if (!agencyIdForLocationHistory && device.assigned_client_id) {
        try {
          const assignedClient = await base44.asServiceRole.entities.Client.get(device.assigned_client_id);
          agencyIdForLocationHistory = assignedClient.parent_agency_id || '6983867e8661c9e77ce682ff';
        } catch (err) {
          console.log(`[Bridge] Could not fetch client ${device.assigned_client_id}, defaulting to On the 3's`);
          agencyIdForLocationHistory = '6983867e8661c9e77ce682ff';
        }
      }
      if (!agencyIdForLocationHistory) {
        agencyIdForLocationHistory = '6983867e8661c9e77ce682ff';
      }

      const locationRecord = await base44.asServiceRole.entities.LocationHistory.create({
       device_id: device.device_id,
       client_email: device.assigned_client_email || null,
       client_id: device.assigned_client_id || null,
       agency_id: agencyIdForLocationHistory,
        latitude: lat,
        longitude: lon,
        timestamp: timestamp,
        event: event,
        speed_kts: parsedData.speed_kts,
        speed_mph: parsedData.speed_mph,
        speed_kmh: parsedData.speed_kmh,
        is_moving: parsedData.is_moving,
        geofence_id: null,
        is_archived: false,
        additional_data: {
          battery_percentage: parsedData.battery_percentage,
          battery_voltage: parsedData.battery_voltage,
          external_voltage: parsedData.external_voltage,
          power_status: parsedData.power_status,
          belt_status: parsedData.belt_status,
          fix_status: parsedData.additional_data?.fix_status,
          gps_valid: parsedData.additional_data?.gps_valid,
          hdop: parsedData.additional_data?.hdop,
          sats: parsedData.additional_data?.sats
        }
      });
      } catch (error) {
      console.error(`[Bridge] ❌ ERROR: Failed to write LocationHistory for ${device.device_id}`);
      console.error(`[Bridge] Error message: ${error.message}`);
      console.error(`[Bridge] Error data:`, error.data || null);
      // 🔴 DO NOT THROW – we still want DeviceRecent + VPS logger to run
    }
  }
  // ============================================
  // END CRITICAL DATA PERSISTENCE
  // ============================================

  // Update DeviceRecent hot tail with PRECISE speed values
  const MAX_TAIL_POINTS = 12;
  try {
    const recentRecords = await base44.asServiceRole.entities.DeviceRecent.filter(
      { device_id: device.device_id },
      '-updated_at',
      1
      );

      const newPoint = {
      t: timestamp,
      lat: parsedData.latitude,
      lon: parsedData.longitude,
      spd: parsedData.speed_mph,
      evt: event
      };

    if (recentRecords.length > 0) {
      const existing = recentRecords[0];
      const updatedPoints = [newPoint, ...(existing.points || [])].slice(0, MAX_TAIL_POINTS);
      await base44.asServiceRole.entities.DeviceRecent.update(existing.id, {
        points: updatedPoints,
        updated_at: nowISO
      });
    } else {
      // Default device to On the 3's if no agency assigned
       const agencyIdForRecord = device.agency_id || '6983867e8661c9e77ce682ff';
       await base44.asServiceRole.entities.DeviceRecent.create({
         device_id: device.device_id,
         points: [newPoint],
         updated_at: nowISO
       });
     }
  } catch (error) {
    console.error('[Bridge] Failed to update DeviceRecent:', error);
  }

  // Check for pending command verifications
  try {
    const pendingVerifications = await base44.asServiceRole.entities.SmsCommandLog.filter({
      device_id: device.device_id,
      expects_device_response: true,
      verification_status: 'pending'
      });

    for (const verification of pendingVerifications) {
      // Check if this data is newer than when the command was sent
      const commandSentAt = new Date(verification.created_date).getTime();
      const dataTimestamp = new Date(timestamp).getTime();
      
      if (dataTimestamp > commandSentAt) {
        // We have new data after the command was sent - verification confirmed!
        const responseDelay = Math.round((dataTimestamp - commandSentAt) / 1000); // seconds
        
        await base44.asServiceRole.entities.SmsCommandLog.update(verification.id, {
          verification_status: 'confirmed',
          device_response_received_at: nowISO,
          verification_notes: `Device responded ${responseDelay}s after command. Event: ${event}, Lat: ${parsedData.latitude.toFixed(5)}, Lon: ${parsedData.longitude.toFixed(5)}`
        });
        
        console.log(`[Bridge] ✅ Command verification confirmed for ${verification.command_type} - response received after ${responseDelay}s`);
      }
    }
  } catch (error) {
    console.error('[Bridge] Failed to check command verifications:', error);
    // Don't fail the whole request if verification check fails
  }

  return deviceUpdateData;
}

Deno.serve(async (req) => {
  const nowISO = nowIso();

  try {
    const base44 = createClientFromRequest(req);

    const contentType = req.headers.get('content-type') || '';
    let envelope = null;
    let sentence = null;

    if (contentType.includes('application/json')) {
      const body = await req.json();
      envelope = body;
      sentence = typeof body.raw === 'string' ? body.raw : (body.payload || body.data || body.message || '');
    } else {
      const text = await req.text();
      try {
        const obj = JSON.parse(text);
        envelope = obj;
        sentence = obj.raw || '';
      } catch {
        sentence = text;
      }
    }

    console.log('[Bridge] ========================================');
    console.log('[Bridge] RAW PAYLOAD RECEIVED:');
    console.log('[Bridge] ' + sentence);
    console.log('[Bridge] ========================================');

    const raw = String(sentence ?? "").trim();

    // Only send frames megastek understands
    if (!raw.includes("$MGV")) {
      console.log("[Bridge] ignoring non-MGV frame");
      return Response.json({ success: true, ignored: true, reason: "non-MGV frame" }, { status: 200 });
    }

    // Extract remote IP for logging
    const remote = req.headers.get('x-forwarded-for') || req.headers.get('x-real-ip') || 'unknown';

    // --- RAW INGEST (persist raw in Base44) ---
    const ingest = await base44.asServiceRole.entities.RawIngest.create({
      ts: nowISO,
      imei: envelope?.imei || 'unknown',
      remote: remote,
      raw: sentence,
      parser: "megastek",
      parse_ok: false,
      parse_error: null,
    });
    console.log(`[Bridge] Created RawIngest record: ${ingest.id}`);

    // Parse directly using imported function (no HTTP call)
    console.log('[Bridge] Parsing with megastek...');
    const parsedData = parseMegastek(sentence);
    
    if (!parsedData) {
      console.error('[Bridge] Failed to parse payload');
      
      await base44.asServiceRole.entities.RawIngest.update(ingest.id, {
        parse_ok: false,
        parse_error: 'Parse returned null',
      });
      
      return Response.json({ error: 'Invalid payload format' }, { status: 400 });
    }

    // Mark raw persisted + parsed OK
    await base44.asServiceRole.entities.RawIngest.update(ingest.id, {
      parse_ok: true,
      parse_error: null,
    });
    console.log('[Bridge] Parsed data:', JSON.stringify(parsedData, null, 2));

    // Prefer IMEI from envelope when available
    const deviceId = (envelope && typeof envelope.imei === 'string') ? envelope.imei : parsedData.device_id;
    
    if (!deviceId) {
      console.error('[Bridge] No device ID in payload');
      return Response.json({ error: 'Missing device ID' }, { status: 400 });
    }

    const devices = await base44.asServiceRole.entities.Device.filter({ device_id: deviceId });
    if (devices.length === 0) {
      console.error(`[Bridge] Device not found: ${deviceId}`);
      return Response.json({ error: 'Device not found' }, { status: 404 });
    }

    const device = devices[0];

    const updatedDeviceData = await handleEvent(base44, device, parsedData, nowISO);

    // Build comprehensive payload for external VPS logger
    const logPayload = {
      received_at: nowISO,
      device_id: device.device_id,
      device_name: device.name,
      agency_id: device.agency_id ?? '6983867e8661c9e77ce682ff',
      client_email: device.assigned_client_email || null,
      client_id: device.assigned_client_id || null,
      event: parsedData.event,
      raw_sentence: sentence,
      parsed: parsedData,
      device_snapshot: updatedDeviceData,
    };

    // Log to VPS for permanent file-based storage
    const vpsResult = await logToExternalFile(logPayload);
    
    return Response.json({ success: true });

  } catch (error) {
    console.error('[Bridge] ========== ERROR ==========');
    console.error('[Bridge] Error:', error);
    console.error('[Bridge] Stack:', error.stack);
    return Response.json({
      error: error.message,
      stack: error.stack
    }, { status: 500 });
  }
});