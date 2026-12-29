// Makes a self-signed certificate for this machine's LAN addresses and keeps it in the data folder.
const fs = require('fs');
const os = require('os');
const path = require('path');
const selfsigned = require('selfsigned');

function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if (!item || item.family !== 'IPv4' || item.internal) continue;
      if (item.address.startsWith('169.254.')) continue; // link-local, not useful for sharing
      out.push(item.address);
    }
  }
  const rank = (ip) => {
    if (ip.startsWith('192.168.')) return 0;
    if (ip.startsWith('10.')) return 1;
    if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return 2;
    return 3;
  };
  return [...new Set(out)].sort((a, b) => rank(a) - rank(b));
}

function hostNames() {
  const name = os.hostname();
  const out = ['localhost'];
  if (/^[A-Za-z0-9.-]+$/.test(name)) {
    out.push(name);
    if (!name.includes('.')) out.push(`${name}.local`);
  }
  return out;
}

async function getTls(dataDir, { quiet = false } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const certFile = path.join(dataDir, 'cert.pem');
  const keyFile = path.join(dataDir, 'key.pem');
  const infoFile = path.join(dataDir, 'cert-info.json');
  const hosts = hostNames();
  const ips = ['127.0.0.1', ...lanAddresses()];
  const wanted = JSON.stringify({ hosts, ips });

  let info = null;
  try { info = JSON.parse(fs.readFileSync(infoFile, 'utf8')); } catch { /* first run */ }
  const valid = fs.existsSync(certFile) && fs.existsSync(keyFile) && info && JSON.stringify({ hosts: info.hosts, ips: info.ips }) === wanted;

  if (!valid) {
    const altNames = [
      ...hosts.map((value) => ({ type: 2, value })),
      ...ips.map((value) => ({ type: 7, ip: value })),
    ];
    const pems = await selfsigned.generate(
      [{ name: 'commonName', value: 'Music Room on this network' }],
      {
        days: 3650,
        keySize: 2048,
        algorithm: 'sha256',
        extensions: [
          { name: 'basicConstraints', cA: false },
          { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
          { name: 'extKeyUsage', serverAuth: true },
          { name: 'subjectAltName', altNames },
        ],
      },
    );
    fs.writeFileSync(certFile, pems.cert);
    fs.writeFileSync(keyFile, pems.private);
    fs.writeFileSync(infoFile, JSON.stringify({ hosts, ips }, null, 2));
    if (!quiet) console.log('Created a self-signed certificate for this network (valid 10 years).');
  }
  return {
    cert: fs.readFileSync(certFile),
    key: fs.readFileSync(keyFile),
    warnings: [],
    regenerate() { try { fs.rmSync(infoFile, { force: true }); } catch { /* ignore */ } },
  };
}

module.exports = { getTls, lanAddresses };
