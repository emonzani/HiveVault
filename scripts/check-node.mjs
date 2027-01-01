/**
 * Checks that this Node.js has the security fixes the server needs. The server decodes data of
 * strangers with the libraries inside Node.js: a Brotli decoder that writes out of bounds
 * (CVE-2026-111497, exploited in the wild) and an undici that a web site can crash
 * (CVE-2026-141997). Used by install.sh, deploy-remote.sh and the Dockerfile; keep the
 * versions equal to "engines" in package.json.
 */
const MINIMUM = { 22: [24, 0], 24: [24, 0], 26: [15, 1] };

const [major, minor, patch] = process.versions.node.split(".").map(Number);
const min = MINIMUM[major];
const ok = min ? minor > min[0] || (minor === min[0] && patch >= min[1]) : major > 26;
if (!ok) {
  const list = Object.entries(MINIMUM).map(([m, [a, b]]) => `${m}.${a}.${b}`).join(", ");
  console.error(`Node.js ${process.versions.node} non ha le correzioni di sicurezza necessarie: serve almeno ${list} (secondo il ramo).`);
  process.exit(1);
}
