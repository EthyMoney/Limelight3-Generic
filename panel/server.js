'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { LimelightHardware } = require('./hw');

const PORT = parseInt(process.env.PORT || '5801', 10);
const HOST = process.env.HOST || '0.0.0.0';
const INDEX_PATH = path.join(__dirname, 'public', 'index.html');
const MAX_BODY = 64 * 1024;

const hw = new LimelightHardware();

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        req.destroy();
        reject(new Error('Body too large'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    // Optional HTTP Basic Auth (via PANEL_AUTH env or saved config)
    if (!hw.checkBasicAuth(req.headers.authorization)) {
      const msg = 'Authentication required';
      res.writeHead(401, {
        'WWW-Authenticate': 'Basic realm="Limelight 3 Panel", charset="UTF-8"',
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Length': Buffer.byteLength(msg),
      });
      res.end(msg);
      return;
    }

    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const p = url.pathname;

    if ((req.method === 'GET' || req.method === 'HEAD') && (p === '/' || p === '/index.html')) {
      const html = fs.readFileSync(INDEX_PATH);
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Content-Length': html.length,
      });
      res.end(req.method === 'HEAD' ? undefined : html);
      return;
    }

    if (req.method === 'GET' && p === '/stream.mjpg') {
      res.writeHead(200, {
        'Content-Type': 'multipart/x-mixed-replace; boundary=frame',
        'Cache-Control': 'no-store, no-cache, must-revalidate, private',
        Pragma: 'no-cache',
        Connection: 'close',
      });
      hw.addStreamClient(res);
      req.on('close', () => hw.removeStreamClient(res));
      res.on('error', () => hw.removeStreamClient(res));
      return;
    }

    if (req.method === 'GET' && p === '/api/state') {
      return sendJson(res, 200, await hw.getFullState());
    }

    if (req.method === 'GET' && p === '/api/history') {
      return sendJson(res, 200, { history: hw.history });
    }

    if (req.method === 'GET' && p === '/api/hardware') {
      return sendJson(res, 200, await hw.getHardwareInfo());
    }

    if (req.method === 'POST' && p === '/api/i2c/scan') {
      return sendJson(res, 200, await hw.scanI2c());
    }

    if (req.method === 'GET' && p === '/api/eeprom') {
      const size = parseInt(url.searchParams.get('size') || '256', 10);
      const raw = url.searchParams.get('raw') === '1';
      const data = await hw.readEeprom(size);
      if (raw) {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Disposition': `attachment; filename="limelight3-eeprom-0x50-${data.size}b.bin"`,
          'Cache-Control': 'no-store',
          'Content-Length': data.raw.length,
        });
        res.end(data.raw);
        return;
      }
      const { raw: _omit, ...meta } = data;
      return sendJson(res, 200, meta);
    }

    if (req.method === 'GET' && p === '/api/logs') {
      const source = url.searchParams.get('source') === 'kernel' ? 'kernel' : 'service';
      const lines = parseInt(url.searchParams.get('lines') || '80', 10);
      return sendJson(res, 200, await hw.getLogs(source, lines));
    }

    if (req.method === 'GET' && p === '/api/network') {
      return sendJson(res, 200, await hw.getNetworkConfig());
    }

    if (req.method === 'POST' && p === '/api/network') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, await hw.updateNetworkConfig(body));
    }

    if (req.method === 'POST' && p === '/api/leds/illumination') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, hw.updateIllumination(body));
    }

    if (req.method === 'POST' && p === '/api/leds/status') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, hw.updateStatusLeds(body));
    }

    if (req.method === 'POST' && p === '/api/leds/identify') {
      hw.identifyUnit();
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'POST' && p === '/api/safety') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, hw.updateSafety(body));
    }

    if (req.method === 'POST' && p === '/api/crosshair') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, hw.updateCrosshair(body));
    }

    if (req.method === 'POST' && p === '/api/auth') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, hw.updateAuth(body));
    }

    if (req.method === 'POST' && p === '/api/profiles/save') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, { profiles: hw.saveProfile(body.name) });
    }

    if (req.method === 'POST' && p === '/api/profiles/apply') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, await hw.applyProfile(body.name));
    }

    if (req.method === 'POST' && p === '/api/profiles/delete') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, { profiles: hw.deleteProfile(body.name) });
    }

    if (req.method === 'GET' && p === '/api/config/export') {
      const body = JSON.stringify(hw.exportConfig(), null, 2) + '\n';
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="limelight3-config.json"',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
      });
      res.end(body);
      return;
    }

    if (req.method === 'POST' && p === '/api/config/import') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, await hw.importConfig(body));
    }

    if (req.method === 'POST' && p === '/api/camera/config') {
      const body = await readJsonBody(req);
      return sendJson(res, 200, await hw.updateCameraConfig(body));
    }

    if (req.method === 'POST' && p === '/api/camera/stream') {
      const body = await readJsonBody(req);
      if (body.action === 'start') await hw.startStream();
      else if (body.action === 'stop') await hw.stopStream();
      else return sendJson(res, 400, { error: 'action must be start or stop' });
      return sendJson(res, 200, hw.getCameraState());
    }

    if (req.method === 'GET' && p === '/api/camera/snapshot') {
      const fullRes = url.searchParams.get('full') === '1';
      const download = url.searchParams.get('download') === '1';
      const jpeg = await hw.captureSnapshot(fullRes);
      const headers = {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'no-store',
        'Content-Length': jpeg.length,
      };
      if (download) {
        const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
        headers['Content-Disposition'] = `attachment; filename="limelight3-${ts}.jpg"`;
      }
      res.writeHead(200, headers);
      res.end(jpeg);
      return;
    }

    if (req.method === 'POST' && p === '/api/system/power') {
      const body = await readJsonBody(req);
      if (body.confirm !== true || !['reboot', 'poweroff'].includes(body.action)) {
        return sendJson(res, 400, { error: 'Invalid power action or missing confirm:true' });
      }
      sendJson(res, 200, { ok: true, action: body.action });
      setTimeout(() => {
        execFile('sudo', ['-n', '/usr/bin/systemctl', body.action], () => {});
      }, 300);
      return;
    }

    sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    if (!res.headersSent) {
      const status = /invalid|required|must be|not found|too large|enforced|maximum|thermal/i.test(err.message || '') ? 400 : 500;
      sendJson(res, status, { error: err.message || 'Internal error' });
    } else {
      res.end();
    }
  }
});

let shuttingDown = false;
async function onSignal(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${sig}, shutting down...`);
  server.close();
  await hw.shutdown();
  process.exit(0);
}

process.on('SIGTERM', () => onSignal('SIGTERM'));
process.on('SIGINT', () => onSignal('SIGINT'));

hw.init().then(() => {
  server.listen(PORT, HOST, () => {
    console.log(`Limelight 3 Panel listening on http://${HOST}:${PORT}`);
  });
});
