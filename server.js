import express from 'express';
import cors from 'cors';
import sharp from 'sharp';
import QRCode from 'qrcode';
import net from 'net';
import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import http from 'http';
import os from 'os';
import dns from 'dns';
import { promisify } from 'util';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);


// --- CONFIGURATION MANAGEMENT ---
const configFile = process.env.CONFIG_FILE_PATH || path.join(__dirname, 'config.json');
let config = {
  printerIp: "192.168.178.176",
  printerPort: 9100,
  paperWidthMm: 80,
  printerDpi: 203,
  dashboardPort: 3010,
  cameraPort: 3011,
  dashboardPassword: "admin"
};

function loadConfig() {
  try {
    if (fs.existsSync(configFile)) {
      const data = fs.readFileSync(configFile, 'utf8');
      config = { ...config, ...JSON.parse(data) };
      console.log('[CONFIG] Configuration loaded.');
    }
  } catch (err) {
    console.error('[CONFIG] Failed to load config, using defaults:', err.message);
  }
}

function saveConfig() {
  try {
    fs.writeFileSync(configFile, JSON.stringify(config, null, 2), 'utf8');
    console.log('[CONFIG] Configuration saved.');
  } catch (err) {
    console.error('[CONFIG] Failed to save config:', err.message);
  }
}

loadConfig();

// --- IN-MEMORY LOGGING ---
const logs = [];
function addLog(msg, type = 'info') {
  const logEntry = {
    id: Date.now() + Math.random().toString(36).substr(2, 5),
    timestamp: new Date().toISOString(),
    message: msg,
    type: type
  };
  logs.push(logEntry);
  if (logs.length > 200) {
    logs.shift();
  }
  const color = type === 'error' ? '\x1b[31m' : type === 'success' ? '\x1b[32m' : '\x1b[36m';
  console.log(`${color}[${type.toUpperCase()}] ${logEntry.timestamp} - ${msg}\x1b[0m`);
}

addLog('Server starting up...');

// --- PRINTER CONNECTIVITY BACKGROUND CHECKER ---
let isPrinterOnline = false;

function checkPrinterOnline(ip, port, timeout = 1000) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let resolved = false;

    socket.setTimeout(timeout);

    socket.connect(port, ip, () => {
      if (!resolved) {
        resolved = true;
        resolve(true);
        socket.destroy();
      }
    });

    socket.on('error', () => {
      if (!resolved) {
        resolved = true;
        resolve(false);
        socket.destroy();
      }
    });

    socket.on('timeout', () => {
      if (!resolved) {
        resolved = true;
        resolve(false);
        socket.destroy();
      }
    });
  });
}

async function updatePrinterOnlineStatus() {
  isPrinterOnline = await checkPrinterOnline(config.printerIp, config.printerPort, 1000);
}

// Start periodic checker: check immediately and then every 10 seconds
updatePrinterOnlineStatus();
setInterval(updatePrinterOnlineStatus, 10000);

// --- PRINTER QUEUE & PACING LOGIC ---
const printQueue = [];
let isPrinting = false;

function processPrintQueue() {
  if (isPrinting || printQueue.length === 0) return;
  isPrinting = true;

  const { payload, retries, resolve, reject } = printQueue.shift();

  const client = new net.Socket();
  client.setTimeout(30000); // 30 seconds timeout

  addLog(`Connecting to printer at ${config.printerIp}:${config.printerPort}...`);

  client.connect(config.printerPort, config.printerIp, () => {
    addLog(`Printer connected. Sending ${payload.length} bytes in paced chunks...`, 'success');
    
    const CHUNK_SIZE = 2048; // 2 KB chunks
    let offset = 0;
    let drainCount = 0;

    function sendNextChunk() {
      if (offset >= payload.length) {
        addLog(`All data sent. Closing connection...`);
        setTimeout(() => {
          client.end();
          resolve({ success: true, message: 'Druckauftrag erfolgreich gesendet.' });
        }, 1000);
        return;
      }

      const end = Math.min(offset + CHUNK_SIZE, payload.length);
      const chunk = payload.slice(offset, end);
      offset = end;

      const canContinue = client.write(chunk, (err) => {
        if (err) addLog(`Error writing chunk at offset ${offset}: ${err.message}`, 'error');
      });

      if (canContinue) {
        setTimeout(sendNextChunk, 15); // Pacing delay to protect printer's network chip
      } else {
        drainCount++;
        addLog(`Printer buffer full (Backpressure #${drainCount} at ${(offset / payload.length * 100).toFixed(1)}%). Waiting for drain...`);
        client.once('drain', () => {
          addLog(`Printer buffer cleared. Resuming...`);
          setTimeout(sendNextChunk, 15);
        });
      }
    }

    sendNextChunk();
  });

  client.on('error', (err) => {
    addLog(`Printer connection error: ${err.message}`, 'error');
    if (retries < 2) {
      addLog(`Retrying print job (Attempt ${retries + 1})...`);
      printQueue.unshift({ payload, retries: retries + 1, resolve, reject });
    } else {
      addLog(`Failed print job after maximum retries.`, 'error');
      reject(err);
    }
    client.destroy();
  });

  client.on('timeout', () => {
    addLog(`Printer timeout: No response received within 30s.`, 'error');
    client.destroy();
    reject(new Error('Timeout bei der Verbindung zum Drucker.'));
  });

  client.on('close', (hadError) => {
    const pauseTime = hadError ? 5000 : 1000;
    if (hadError) addLog(`Waiting ${pauseTime / 1000}s for printer network recovery...`);

    setTimeout(() => {
      isPrinting = false;
      processPrintQueue();
    }, pauseTime);
  });
}

function queuePrintJob(payload) {
  return new Promise((resolve, reject) => {
    printQueue.push({ payload, retries: 0, resolve, reject });
    processPrintQueue();
  });
}

async function printImageBuffer(imageBuffer, printerWidth) {
  try {
    const ESC = '\x1B';
    const GS = '\x1D';
    const INIT = ESC + '@';
    const CUT_PARTIAL = GS + 'V' + '\x42' + '\x00';

    const widthToUse = printerWidth || Math.floor((config.paperWidthMm / 25.4) * config.printerDpi);

    // 1. Process image with sharp: convert to single-channel greyscale, resize to widthToUse
    const { data, info } = await sharp(imageBuffer, { failOn: 'none' })
      .greyscale()
      .resize(widthToUse)
      .raw()
      .toBuffer({ resolveWithObject: true });

    const width = info.width;
    const height = info.height;
    const xBytes = Math.ceil(width / 8);

    // 2. Set dense line spacing (0 spacing) for high density image printing
    const setLineSpacing = Buffer.from([0x1B, 0x33, 0]);
    const resetLineSpacing = Buffer.from([0x1B, 0x32]);

    // 3. GS v 0 header
    const header = Buffer.from([
      0x1D, 0x76, 0x30, 0x00,               // GS v 0 command
      xBytes & 0xFF, (xBytes >> 8) & 0xFF,  // width in bytes
      height & 0xFF, (height >> 8) & 0xFF   // height in pixels
    ]);

    // 4. Bitpack 1-byte raw pixels (0=black, 255=white) into printer format (1=black, 0=white)
    const rasterData = Buffer.alloc(xBytes * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const pixelIndex = (y * width + x);
        if (data[pixelIndex] < 10) { // If it's pure black (< 10) to avoid printing simulated dot-gain
          const byteIndex = y * xBytes + Math.floor(x / 8);
          const bitPosition = 7 - (x % 8);
          rasterData[byteIndex] |= (1 << bitPosition);
        }
      }
    }

    // 5. Construct full payload
    const payload = Buffer.concat([
      Buffer.from(INIT, 'latin1'),
      setLineSpacing,
      Buffer.from(ESC + 'a' + '\x01', 'latin1'), // Center align
      header,
      rasterData,
      resetLineSpacing,
      Buffer.from(CUT_PARTIAL, 'latin1')
    ]);

    addLog(`Image payload prepared (${payload.length} bytes). Queueing print job...`);
    await queuePrintJob(payload);
    addLog(`Image printed successfully.`, 'success');
  } catch (err) {
    addLog(`Error processing image buffer for printing: ${err.message}`, 'error');
    throw err;
  }
}

async function printText(text) {
  try {
    const ESC = '\x1B';
    const GS = '\x1D';
    const INIT = ESC + '@';
    const CUT_PARTIAL = GS + 'V' + '\x42' + '\x00';

    const payload = Buffer.concat([
      Buffer.from(INIT, 'latin1'),
      Buffer.from(ESC + 'a' + '\x01', 'latin1'), // Center align
      Buffer.from('\n\n' + text + '\n\n\n\n', 'latin1'),
      Buffer.from(CUT_PARTIAL, 'latin1')
    ]);

    addLog(`Text payload prepared. Queueing print job...`);
    await queuePrintJob(payload);
    addLog(`Text printed successfully.`, 'success');
  } catch (err) {
    addLog(`Error queueing text print: ${err.message}`, 'error');
    throw err;
  }
}


const reverseDns = promisify(dns.reverse);

// Helper to get local IPv4 subnets
function getLocalSubnets() {
  const interfaces = os.networkInterfaces();
  const subnets = [];
  
  for (const name of Object.keys(interfaces)) {
    if (name.startsWith('lo') || name.startsWith('docker') || name.startsWith('br-') || name.startsWith('veth')) {
      continue;
    }
    for (const netInterface of interfaces[name]) {
      if (netInterface.family === 'IPv4' && !netInterface.internal) {
        const ip = netInterface.address;
        if (ip.startsWith('172.17.') || ip.startsWith('172.18.') || ip.startsWith('172.19.') || ip.startsWith('10.21.')) {
          continue;
        }
        const parts = ip.split('.');
        if (parts.length === 4) {
          subnets.push(parts.slice(0, 3).join('.'));
        }
      }
    }
  }
  return [...new Set(subnets)];
}

// Helper to check if port 9100 is open on an IP
function checkPrinterPort(ip, port = 9100, timeout = 500) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let resolved = false;
    socket.setTimeout(timeout);
    
    socket.connect(port, ip, () => {
      resolved = true;
      socket.destroy();
      resolve(true);
    });
    
    socket.on('error', () => {
      if (!resolved) resolve(false);
    });
    
    socket.on('timeout', () => {
      if (!resolved) {
        socket.destroy();
        resolve(false);
      }
    });
  });
}

// Helper to resolve reverse DNS hostname
async function getHostname(ip) {
  try {
    const hostnames = await reverseDns(ip);
    return hostnames && hostnames.length > 0 ? hostnames[0] : 'Netzwerk-Drucker';
  } catch (err) {
    return 'ESC/POS Drucker';
  }
}

// Helper to scan a subnet prefix with limited concurrency to avoid SYN flood drops
async function scanSubnet(subnetPrefix) {
  const foundPrinters = [];
  const ips = [];
  for (let i = 1; i <= 254; i++) {
    ips.push(`${subnetPrefix}.${i}`);
  }

  const limit = 40;
  const tasks = ips.map(ip => async () => {
    const isOpen = await checkPrinterPort(ip, 9100, 1000);
    if (isOpen) {
      const hostname = await getHostname(ip);
      foundPrinters.push({ ip, name: hostname });
    }
  });

  const executing = [];
  for (const task of tasks) {
    const p = task();
    if (limit <= tasks.length) {
      const e = p.then(() => executing.splice(executing.indexOf(e), 1));
      executing.push(e);
      if (executing.length >= limit) {
        await Promise.race(executing);
      }
    }
  }
  await Promise.all(executing);
  return foundPrinters;
}

// --- DASHBOARD SERVER (Port 3010) ---
const appDashboard = express();
let currentDashboardToken = null;

appDashboard.use(cors());
appDashboard.use(express.json());

// Disable caching to ensure updates are delivered instantly
appDashboard.use((req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  next();
});

// Serve static assets for the Dashboard
appDashboard.use(express.static(path.join(__dirname, 'public/dashboard')));
appDashboard.use(express.static(path.join(__dirname, 'public')));

// Login endpoint
appDashboard.post('/api/login', (req, res) => {
  const { password } = req.body;
  if (password === config.dashboardPassword) {
    if (!config.activeDashboardToken) {
      config.activeDashboardToken = crypto.randomBytes(32).toString('hex');
      saveConfig();
    }
    currentDashboardToken = config.activeDashboardToken;
    res.json({ success: true, token: currentDashboardToken });
    addLog('Dashboard: Admin logged in successfully.');
  } else {
    res.status(401).json({ error: 'Falsches Passwort.' });
    addLog('Dashboard: Failed login attempt.', 'error');
  }
});

// Middleware to authenticate dashboard api requests
const authenticateDashboard = (req, res, next) => {
  const authHeader = req.headers['authorization'];
  const token = authHeader && authHeader.split(' ')[1];
  
  if (token && (token === currentDashboardToken || token === config.activeDashboardToken)) {
    next();
  } else {
    res.status(401).json({ error: 'Nicht autorisiert.' });
  }
};

appDashboard.get('/api/scan-printers', authenticateDashboard, async (req, res) => {
  addLog('Dashboard: Starting local network printer scan...');
  try {
    const primarySubnets = getLocalSubnets();
    
    // Add current printer IP subnet if available
    if (config.printerIp && typeof config.printerIp === 'string') {
      const parts = config.printerIp.trim().split('.');
      if (parts.length === 4) {
        primarySubnets.push(parts.slice(0, 3).join('.'));
      }
    }

    // Always scan the hotspot subnet 192.168.4.x as a primary target
    primarySubnets.push('192.168.4');
    
    // Add client IP subnet if available, splitting multi-hop proxies
    const xff = req.headers['x-forwarded-for'];
    const clientIp = xff ? xff.split(',')[0].trim() : req.socket.remoteAddress;
    if (clientIp) {
      const cleanIp = clientIp.includes('::ffff:') ? clientIp.split('::ffff:')[1] : clientIp;
      const parts = cleanIp.split('.');
      if (parts.length === 4 && !cleanIp.startsWith('127.') && !cleanIp.startsWith('10.21.')) {
        primarySubnets.push(parts.slice(0, 3).join('.'));
      }
    }
    
    const uniquePrimary = [...new Set(primarySubnets)];
    addLog(`Dashboard: Scanning primary subnets: ${uniquePrimary.join(', ')}`);
    
    let printers = [];
    for (const subnet of uniquePrimary) {
      const results = await scanSubnet(subnet);
      printers = printers.concat(results);
    }
    
    // If no printers found, do fallback scan on standard subnets
    if (printers.length === 0) {
      const fallbacks = ['192.168.178', '192.168.1', '192.168.0', '192.168.2', '192.168.4'];
      const uniqueFallbacks = fallbacks.filter(fb => !uniquePrimary.includes(fb));
      
      if (uniqueFallbacks.length > 0) {
        addLog(`Dashboard: No printers in primary subnets. Scanning fallback subnets: ${uniqueFallbacks.join(', ')}`);
        for (const subnet of uniqueFallbacks) {
          const results = await scanSubnet(subnet);
          printers = printers.concat(results);
          if (printers.length > 0) {
            break; // Stop scanning once we find a printer to keep response time short
          }
        }
      }
    }
    
    addLog(`Dashboard: Scan complete. Found ${printers.length} printers.`);
    res.json({ success: true, printers });
  } catch (err) {
    addLog(`Dashboard: Printer scan failed: ${err.message}`, 'error');
    res.status(500).json({ error: 'Drucker-Scan fehlgeschlagen.' });
  }
});

appDashboard.get('/api/config', authenticateDashboard, async (req, res) => {
  // Determine camera connection URL based on hostname
  const host = req.headers.host ? req.headers.host.split(':')[0] : 'localhost';
  const cameraUrl = `http://${host}:${config.cameraPort}/`;
  
  let qrCodeDataUrl = '';
  try {
    qrCodeDataUrl = await QRCode.toDataURL(cameraUrl, { margin: 2, width: 250 });
  } catch (err) {
    addLog(`Error generating QR data URL: ${err.message}`, 'error');
  }

  res.json({
    printerIp: config.printerIp,
    printerPort: config.printerPort,
    paperWidthMm: config.paperWidthMm,
    printerDpi: config.printerDpi,
    dashboardPort: config.dashboardPort,
    cameraPort: config.cameraPort,
    cameraUrl,
    qrCodeDataUrl
  });
});

appDashboard.post('/api/config', authenticateDashboard, (req, res) => {
  const { printerIp, printerPort, paperWidthMm, printerDpi, dashboardPassword } = req.body;

  if (printerIp) config.printerIp = printerIp;
  if (printerPort) config.printerPort = parseInt(printerPort, 10);
  if (paperWidthMm) config.paperWidthMm = parseInt(paperWidthMm, 10);
  if (printerDpi) config.printerDpi = parseInt(printerDpi, 10);
  if (dashboardPassword && dashboardPassword.trim() !== '') {
    config.dashboardPassword = dashboardPassword;
    config.activeDashboardToken = crypto.randomBytes(32).toString('hex');
    currentDashboardToken = config.activeDashboardToken;
  }

  saveConfig();
  updatePrinterOnlineStatus();
  res.json({ success: true, message: 'Einstellungen gespeichert.' });
  addLog('Dashboard: Configuration updated.');
});

// Endpoint to print the camera connection QR Code
appDashboard.post('/api/print-qr', authenticateDashboard, async (req, res) => {
  const host = req.headers.host ? req.headers.host.split(':')[0] : 'localhost';
  const cameraUrl = `http://${host}:${config.cameraPort}/`;
  
  addLog(`Dashboard: Generating and printing connection QR Code for: ${cameraUrl}`);
  try {
    const qrPngBuffer = await QRCode.toBuffer(cameraUrl, {
      type: 'png',
      width: 250,
      margin: 2
    });
    
    const ESC = '\x1B';
    const GS = '\x1D';
    const INIT = ESC + '@';
    const CUT = GS + 'V' + '\x42' + '\x00';
    
    const headerText = Buffer.from(
      INIT + 
      ESC + 'a' + '\x01' + // Centered alignment
      ESC + '!' + '\x38' + // Quadruple size font (double width, double height, bold)
      'BON-KAMERA\n' + 
      ESC + '!' + '\x00' + // Reset font size
      'CAMERA APPLIKATION LINK\n\n'
    );
    
    const footerText = Buffer.from(
      '\n\n' +
      'SCAN TO CONNECT DEVICE AS CAMERA\n' +
      cameraUrl + '\n\n' +
      '================================\n' +
      CUT
    );
    
    const qrRasterData = await printImageBuffer(qrPngBuffer, 250);
    
    const printPayload = Buffer.concat([headerText, qrRasterData, footerText]);
    await queuePrintJob(printPayload);
    
    addLog(`Dashboard: QR Code printed successfully.`);
    res.json({ success: true, message: 'QR-Code erfolgreich gedruckt.' });
  } catch (err) {
    addLog(`Dashboard: Failed to generate/print QR Code: ${err.message}`, 'error');
    res.status(500).json({ error: 'QR-Code-Druck fehlgeschlagen.' });
  }
});

appDashboard.get('/api/logs', authenticateDashboard, (req, res) => {
  res.json(logs);
});

appDashboard.get('/api/status', authenticateDashboard, (req, res) => {
  res.json({
    queueLength: printQueue.length,
    isPrinting: isPrinting,
    printerIp: config.printerIp,
    printerPort: config.printerPort,
    printerOnline: isPrinterOnline
  });
});

appDashboard.post('/api/test-print', authenticateDashboard, async (req, res) => {
  try {
    const text = req.body.text || "Drucker Test-Bon\nVerbindung steht!";
    await printText(text);
    res.json({ success: true, message: 'Test-Bon gedruckt!' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Fallback index.html serve for single page router
appDashboard.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public/dashboard/index.html'));
});


// --- CAMERA SERVER (Port 3011) ---
const appCamera = express();

appCamera.use(cors());
appCamera.use(express.json({ limit: '20mb' }));

// Disable caching to ensure updates are delivered instantly
appCamera.use((req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  next();
});

// Serve static assets for the Camera App
appCamera.use(express.static(path.join(__dirname, 'public/camera')));
appCamera.use(express.static(path.join(__dirname, 'public')));

// Public config route to fetch calculated printer pixel width and paper stats
appCamera.get('/api/config', (req, res) => {
  const pixelWidth = Math.floor((config.paperWidthMm / 25.4) * config.printerDpi);
  res.json({
    paperWidthMm: config.paperWidthMm,
    printerDpi: config.printerDpi,
    printerWidth: pixelWidth
  });
});

// Camera direct printing endpoint
appCamera.post('/api/print', async (req, res) => {
  const { image, printerWidth } = req.body;
  if (!image || !image.startsWith('data:image/png;base64,')) {
    return res.status(400).json({ error: 'Ungültiges Bildformat. data:image/png;base64,... erforderlich.' });
  }

  if (printQueue.length >= 5) {
    addLog('Camera: Print queue full (5+ items in queue), rejecting print request.', 'error');
    return res.status(429).json({ error: 'Zu viele Druckaufträge in der Warteschlange. Bitte einen Moment warten!' });
  }

  try {
    const base64Data = image.replace(/^data:image\/png;base64,/, "");
    const imageBuffer = Buffer.from(base64Data, 'base64');
    const width = parseInt(printerWidth, 10) || Math.floor((config.paperWidthMm / 25.4) * config.printerDpi);

    addLog('Camera: Captured image received. Formatting print buffer...');
    
    // We run printing asynchronously to not block the request
    printImageBuffer(imageBuffer, width).catch(err => {
      addLog(`Async print failure: ${err.message}`, 'error');
    });

    res.json({ success: true, message: 'Druckauftrag in der Warteschlange!' });
  } catch (err) {
    addLog(`Camera: Print API error: ${err.message}`, 'error');
    res.status(500).json({ error: 'Drucken fehlgeschlagen.' });
  }
});

// Fallback index.html serve for single page router
appCamera.get('*', (req, res) => {
  res.sendFile(path.join(__dirname, 'public/camera/index.html'));
});


// --- START BOTH SERVERS ---
const dashServer = http.createServer(appDashboard).listen(config.dashboardPort, '0.0.0.0', () => {
  addLog(`Dashboard running on http://localhost:${config.dashboardPort} (HTTP)`, 'success');
});

const camServer = http.createServer(appCamera).listen(config.cameraPort, '0.0.0.0', () => {
  addLog(`Camera interface running on http://localhost:${config.cameraPort} (HTTP)`, 'success');
});

// Graceful shutdown
process.on('SIGTERM', () => {
  addLog('SIGTERM received, shutting down servers...');
  dashServer.close();
  camServer.close();
});
