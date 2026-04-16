const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const cors = require('cors');
const UAParser = require('ua-parser-js');

const app = express();
const PORT = process.env.PORT || 3000;

// ── Supabase ──
const sb = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY
);

// ── Middleware ──
app.use(cors({ origin: ['https://qrtkcode.com', 'https://www.qrtkcode.com'] }));
app.use(express.json());

// ── Health check ──
app.get('/', (req, res) => {
  res.json({ status: 'QR Forge backend running', time: new Date().toISOString() });
});

// ══ SCAN REDIRECT ══
// Every dynamic QR code points to: https://your-render-app.onrender.com/r/:qrId
// This logs the scan then redirects to the real destination
app.get('/r/:qrId', async (req, res) => {
  const { qrId } = req.params;

  try {
    // 1. Look up the QR code destination
    const { data: qr, error } = await sb
      .from('qr_codes')
      .select('id, destination_url, is_active, total_scans')
      .eq('id', qrId)
      .single();

    if (error || !qr) {
      return res.redirect('https://qrtkcode.com/?scan_error=not_found');
    }

    if (!qr.is_active) {
      return res.redirect('https://qrtkcode.com/?scan_error=inactive');
    }

    // 2. Parse device info from User-Agent
    const ua = new UAParser(req.headers['user-agent']);
    const device = ua.getDevice().type || 'desktop';
    const os = ua.getOS().name || 'Unknown';
    const browser = ua.getBrowser().name || 'Unknown';

    // 3. Get approximate location from IP
    const ip = req.headers['x-forwarded-for']?.split(',')[0] || req.socket.remoteAddress || '';
    let country = 'Unknown';
    let city = 'Unknown';

    try {
      // Free IP geolocation — no API key needed
      const geoRes = await fetch(`http://ip-api.com/json/${ip}?fields=country,city,status`);
      const geo = await geoRes.json();
      if (geo.status === 'success') {
        country = geo.country || 'Unknown';
        city = geo.city || 'Unknown';
      }
    } catch (e) {
      // Geo lookup failed — continue anyway
    }

    // 4. Log the scan event
    await sb.from('scan_events').insert({
      qr_code_id: qrId,
      scanned_at: new Date().toISOString(),
      device_type: device,
      os: os,
      browser: browser,
      country: country,
      city: city,
      ip_hash: Buffer.from(ip).toString('base64').slice(0, 16) // hashed for privacy
    });

    // 5. Update total scan count
    await sb
      .from('qr_codes')
      .update({ total_scans: (qr.total_scans || 0) + 1, last_scanned_at: new Date().toISOString() })
      .eq('id', qrId);

    // 6. Redirect to destination
    res.redirect(302, qr.destination_url);

  } catch (err) {
    console.error('Scan error:', err.message);
    res.redirect('https://qrtkcode.com');
  }
});

// ══ GET SCAN ANALYTICS ══
// Called by the dashboard to load real analytics for a QR code
app.get('/analytics/:qrId', async (req, res) => {
  const { qrId } = req.params;
  const authHeader = req.headers.authorization;

  if (!authHeader) return res.status(401).json({ error: 'Unauthorised' });

  try {
    // Verify the user owns this QR code
    const token = authHeader.replace('Bearer ', '');
    const { data: { user }, error: authErr } = await sb.auth.getUser(token);
    if (authErr || !user) return res.status(401).json({ error: 'Invalid token' });

    const { data: qr } = await sb
      .from('qr_codes')
      .select('id, user_id')
      .eq('id', qrId)
      .single();

    if (!qr || qr.user_id !== user.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    // Get all scan events
    const { data: scans } = await sb
      .from('scan_events')
      .select('*')
      .eq('qr_code_id', qrId)
      .order('scanned_at', { ascending: false });

    const events = scans || [];

    // Build analytics summary
    const today = new Date().toISOString().split('T')[0];
    const scansToday = events.filter(s => s.scanned_at.startsWith(today)).length;

    // Country breakdown
    const countryMap = {};
    events.forEach(s => {
      countryMap[s.country] = (countryMap[s.country] || 0) + 1;
    });
    const topCountries = Object.entries(countryMap)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([country, count]) => ({ country, count, pct: Math.round(count / events.length * 100) }));

    // Device breakdown
    const deviceMap = {};
    events.forEach(s => { deviceMap[s.device_type] = (deviceMap[s.device_type] || 0) + 1; });

    // Daily scans for chart (last 30 days)
    const daily = {};
    const now = new Date();
    for (let i = 29; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      daily[d.toISOString().split('T')[0]] = 0;
    }
    events.forEach(s => {
      const day = s.scanned_at.split('T')[0];
      if (daily[day] !== undefined) daily[day]++;
    });

    res.json({
      total: events.length,
      today: scansToday,
      unique: new Set(events.map(s => s.ip_hash)).size,
      topCountries,
      devices: deviceMap,
      daily: Object.entries(daily).map(([date, count]) => ({ date, count })),
      recentScans: events.slice(0, 10)
    });

  } catch (err) {
    console.error('Analytics error:', err.message);
    res.status(500).json({ error: 'Server error' });
  }
});

// ══ UPDATE REDIRECT URL ══
// Lets Pro users change the destination of a dynamic QR code
app.patch('/qr/:qrId/redirect', async (req, res) => {
  const { qrId } = req.params;
  const { destination_url } = req.body;
  const authHeader = req.headers.authorization;

  if (!authHeader || !destination_url) {
    return res.status(400).json({ error: 'Missing token or URL' });
  }

  try {
    const token = authHeader.replace('Bearer ', '');
    const { data: { user }, error: authErr } = await sb.auth.getUser(token);
    if (authErr || !user) return res.status(401).json({ error: 'Invalid token' });

    const { data: qr } = await sb
      .from('qr_codes')
      .select('user_id')
      .eq('id', qrId)
      .single();

    if (!qr || qr.user_id !== user.id) {
      return res.status(403).json({ error: 'Forbidden' });
    }

    await sb
      .from('qr_codes')
      .update({ destination_url, updated_at: new Date().toISOString() })
      .eq('id', qrId);

    res.json({ success: true, destination_url });

  } catch (err) {
    res.status(500).json({ error: 'Server error' });
  }
});

// ── Start ──
app.listen(PORT, () => {
  console.log(`QR Forge backend running on port ${PORT}`);
});
