// Downloads the official Tor Expert Bundle for one platform and verifies it
// against SHA-256 sums pinned from
// https://dist.torproject.org/torbrowser/<version>/sha256sums-signed-build.txt
// Usage: node scripts/fetch-tor.mjs <win|linux|mac> <x64|arm64>
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const TOR_VERSION = '16.0.4';
const PINNED = {
  'windows-x86_64': 'a604c095282582fb7a466a47c945715f0ea148cbe8bbfe71a070970c702dbbd9',
  'windows-i686': '321a3a27026edbf40d0576515ea0c133b9848e36dd0e4c0e3c318d1704ce9db9',
  'linux-x86_64': 'a5ac5838df392c793e98170ff86b4de01d85e9ac11a6471e5c8b6b60c83fc6c7',
  'linux-aarch64': 'e0d3c391e5e94a9052e2a88c3d37548923b6f4a1b6011645d399a0ee7932ce98',
  'macos-x86_64': 'ef8d2b4e251b4649816caccac4b1006c0b44aa1d61ee7f08f3e10bb7724a6fd0',
  'macos-aarch64': 'cad68d130daeaa24a10a6dd3c42174f5c20cbc0a91e84a9e0a88422fafebf0c8'
};
const OS_MAP = { win: 'windows', linux: 'linux', mac: 'macos' };
const ARCH_MAP = { x64: 'x86_64', arm64: 'aarch64', ia32: 'i686' };

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const hostOs = { win32: 'win', darwin: 'mac', linux: 'linux' }[process.platform];
const targetOs = process.argv[2] || hostOs;
const targetArch = process.argv[3] || process.arch;
const key = `${OS_MAP[targetOs]}-${ARCH_MAP[targetArch]}`;
const expected = PINNED[key];
if (!expected) {
  console.error(`No pinned Tor bundle for ${targetOs}/${targetArch}`);
  process.exit(1);
}

const outDir = join(root, 'vendor', 'tor', `${targetOs}-${targetArch}`);
const stamp = join(outDir, '.version');
if (existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === `${TOR_VERSION}:${expected}`) {
  console.log(`Tor ${TOR_VERSION} already present in ${outDir}`);
  process.exit(0);
}

const file = `tor-expert-bundle-${key}-${TOR_VERSION}.tar.gz`;
const url = `https://dist.torproject.org/torbrowser/${TOR_VERSION}/${file}`;
console.log(`Downloading ${url}`);
const res = await fetch(url);
if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
const buf = Buffer.from(await res.arrayBuffer());
const actual = createHash('sha256').update(buf).digest('hex');
if (actual !== expected) {
  throw new Error(`SHA-256 mismatch for ${file}\n expected ${expected}\n got      ${actual}`);
}
console.log(`SHA-256 OK (${actual})`);

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
// Relative paths + cwd: GNU tar (Git Bash) would read "C:\..." as a remote host.
const tmp = join(outDir, file);
writeFileSync(tmp, buf);
execFileSync('tar', ['-xzf', file], { cwd: outDir, stdio: 'inherit' });
rmSync(tmp, { force: true });
writeFileSync(stamp, `${TOR_VERSION}:${expected}\n`);
console.log(`Extracted to ${outDir}`);
