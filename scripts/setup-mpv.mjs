#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import os from 'os';
import crypto from 'crypto';
import { execFileSync } from 'child_process';
import { pipeline } from 'stream/promises';
import { pathToFileURL } from 'url';

const TARGET_DIR = path.join(process.cwd(), 'src-tauri', 'lib');
const TEMP_DIR = path.join(TARGET_DIR, 'temp');

export function resolveReleaseBaseUrl(repoSlug, tagEnvName) {
  const pinnedTag = String(process.env[tagEnvName] || '').trim();
  if (pinnedTag) {
    return `https://github.com/${repoSlug}/releases/download/${encodeURIComponent(pinnedTag)}`;
  }
  return `https://github.com/${repoSlug}/releases/latest/download`;
}

const WRAPPER_BASE_URL = resolveReleaseBaseUrl('nini22P/libmpv-wrapper', 'NOCTA_MPV_WRAPPER_TAG');
const MPV_BASE_URL = resolveReleaseBaseUrl('zhongfly/mpv-winbuild', 'NOCTA_MPV_WINBUILD_TAG');

const COLORS = {
  Reset: "\x1b[0m",
  Red: "\x1b[31m",
  Green: "\x1b[32m",
  Yellow: "\x1b[33m",
  Cyan: "\x1b[36m",
  Gray: "\x1b[90m",
};

function log(message, color = COLORS.Reset) {
  console.log(`${color}${message}${COLORS.Reset}`);
}

function errorExit(message) {
  console.error(`${COLORS.Red}Error: ${message}${COLORS.Reset}`);
  process.exit(1);
}

function parseArgs() {
  const args = process.argv.slice(2);
  let targetPlatform = null;
  let targetArch = null;
  let wrapperOnly = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--platform' && i + 1 < args.length) {
      targetPlatform = args[++i].toLowerCase();
    } else if (args[i] === '--arch' && i + 1 < args.length) {
      targetArch = args[++i].toLowerCase();
    } else if (args[i] === '--wrapper-only') {
      wrapperOnly = true;
    }
  }

  // Normalize platform
  let osName = '';
  let wrapperLibName = '';
  const currentPlatform = targetPlatform || os.platform();

  if (currentPlatform === 'win32' || currentPlatform === 'windows') {
    osName = 'windows';
    wrapperLibName = 'libmpv-wrapper.dll';
  } else if (currentPlatform === 'darwin' || currentPlatform === 'macos') {
    osName = 'macos';
    wrapperLibName = 'libmpv-wrapper.dylib';
  } else if (currentPlatform === 'linux') {
    osName = 'linux';
    wrapperLibName = 'libmpv-wrapper.so';
  } else {
    errorExit(`Unsupported platform: ${currentPlatform}`);
  }

  // Normalize arch
  let archName = '';
  const currentArch = targetArch || os.arch();

  if (currentArch === 'x64' || currentArch === 'x86_64') {
    archName = 'x86_64';
  } else if (currentArch === 'arm64' || currentArch === 'aarch64') {
    archName = 'aarch64';
  } else {
    errorExit(`Unsupported architecture: ${currentArch}`);
  }

  return { osName, archName, wrapperLibName, wrapperOnly };
}

async function downloadFile(url, destPath) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch ${url}: HTTP ${res.status} ${res.statusText}`);
  if (!res.body) throw new Error(`Response body is empty for ${url}`);
  const fileStream = fs.createWriteStream(destPath);
  await pipeline(res.body, fileStream);
}

async function fetchSha256Manifest(shaUrl) {
  const response = await fetch(shaUrl);
  if (!response.ok) {
    throw new Error(`Failed to fetch ${shaUrl}: HTTP ${response.status} ${response.statusText}`);
  }
  return response.text();
}

export function parseSha256Entry(shaContent, matchFileName) {
  const lines = String(shaContent || '').split(/\r?\n/);
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const match = trimmed.match(/^([a-fA-F0-9]{64})\s+\*?(.+)$/);
    if (!match) continue;
    const expectedSha256 = match[1].toLowerCase();
    const rawFileName = match[2].trim();
    const fileName = path.basename(rawFileName);
    if (!fileName || fileName !== rawFileName.replace(/^\.\//, '')) continue;
    if (matchFileName(fileName)) {
      return { expectedSha256, fileName };
    }
  }
  return null;
}

export async function verifyFileSha256(filePath, expectedSha256) {
  const normalizedExpected = String(expectedSha256 || '').trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(normalizedExpected)) {
    throw new Error(`Invalid expected SHA-256 digest: "${expectedSha256}"`);
  }

  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), hash);
  const actualSha256 = hash.digest('hex').toLowerCase();

  if (actualSha256 !== normalizedExpected) {
    try {
      fs.rmSync(filePath, { force: true });
    } catch {}
    throw new Error(
      `SHA-256 checksum mismatch for ${path.basename(filePath)}: expected ${normalizedExpected}, got ${actualSha256}`
    );
  }

  return actualSha256;
}

function runCmd(cmd, args) {
  try {
    execFileSync(cmd, args, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function resetDir(dir) {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  fs.mkdirSync(dir, { recursive: true });
}

function tryNativeExtract(archivePath, extractDir) {
  const ext = path.extname(archivePath).toLowerCase();
  const sevenZipBins =
    process.platform === 'win32'
      ? ['7z', 'C:\\Program Files\\7-Zip\\7z.exe', 'C:\\Program Files (x86)\\7-Zip\\7z.exe']
      : ['7z'];

  for (const bin of sevenZipBins) {
    if (runCmd(bin, ['x', archivePath, `-o${extractDir}`, '-y'])) {
      return bin;
    }
    resetDir(extractDir);
  }

  if (ext === '.zip') {
    if (process.platform !== 'win32' && runCmd('unzip', ['-oq', archivePath, '-d', extractDir])) {
      return 'unzip';
    }
    resetDir(extractDir);

    if (runCmd('tar', ['-xf', archivePath, '-C', extractDir])) {
      return 'tar';
    }
    resetDir(extractDir);
  }

  return null;
}

async function extractArchive(archivePath, extractDir) {
  resetDir(extractDir);

  const archiveName = path.basename(archivePath);
  const archiveDir = path.dirname(archivePath);

  log(`  Extracting ${archiveName}...`, COLORS.Cyan);

  const nativeTool = tryNativeExtract(archivePath, extractDir);
  if (nativeTool) {
    log(`  -> Extracted with native ${nativeTool}`, COLORS.Gray);
    return;
  }

  const { default: SevenZip } = await import('7z-wasm');
  const sevenZip = await SevenZip({
    print: () => {},
    printErr: () => {},
  });

  const mountSrc = "/archive_source";
  const mountDest = "/archive_dest";

  sevenZip.FS.mkdir(mountSrc);
  sevenZip.FS.mkdir(mountDest);

  sevenZip.FS.mount(sevenZip.NODEFS, { root: archiveDir }, mountSrc);
  sevenZip.FS.mount(sevenZip.NODEFS, { root: extractDir }, mountDest);

  const vArchivePath = `${mountSrc}/${archiveName}`;
  const args = ["x", vArchivePath, `-o${mountDest}`, "-y"];

  try {
    sevenZip.callMain(args);
  } catch (err) {
    if (!err || err.status !== 0) {
      throw new Error(`7z extraction failed: ${err}`);
    }
  } finally {
    try {
      sevenZip.FS.unmount(mountSrc);
      sevenZip.FS.unmount(mountDest);
    } catch {}
  }
}

function findAndMove(searchDir, fileName, destDir) {
  let foundPath = null;

  function search(dir) {
    const files = fs.readdirSync(dir);
    for (const file of files) {
      const fullPath = path.join(dir, file);
      if (file.startsWith('.')) continue;

      try {
        const stat = fs.statSync(fullPath);
        if (stat.isDirectory()) {
          search(fullPath);
        } else if (file === fileName) {
          foundPath = fullPath;
          return;
        }
      } catch {}
      if (foundPath) return;
    }
  }

  search(searchDir);

  if (foundPath) {
    const destPath = path.join(destDir, fileName);
    try { if (fs.existsSync(destPath)) fs.unlinkSync(destPath); } catch {}
    fs.renameSync(foundPath, destPath);
    try { fs.chmodSync(destPath, 0o755); } catch {}
    log(`  -> ${fileName} downloaded successfully to ${destPath}`, COLORS.Green);
  } else {
    throw new Error(`${fileName} not found in extracted files.`);
  }
}

async function run() {
  const { osName, archName, wrapperLibName, wrapperOnly } = parseArgs();
  log(`\n=== Setup libmpv dependencies ===`, COLORS.Yellow);
  log(`Target: ${osName} (${archName})`, COLORS.Yellow);

  if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });
  if (!fs.existsSync(TARGET_DIR)) fs.mkdirSync(TARGET_DIR, { recursive: true });

  // 1. Download and extract libmpv-wrapper
  log("\n[1/2] Processing libmpv-wrapper...", COLORS.Cyan);
  if (process.env.NOCTA_MPV_WRAPPER_TAG) {
    log(`  Using pinned NOCTA_MPV_WRAPPER_TAG=${process.env.NOCTA_MPV_WRAPPER_TAG}`, COLORS.Gray);
  }
  try {
    const shaUrl = `${WRAPPER_BASE_URL}/sha256.txt`;
    const shaContent = await fetchSha256Manifest(shaUrl);
    const searchKey = `libmpv-wrapper-${osName}-${archName}`;
    const entry = parseSha256Entry(shaContent, (name) => name.includes(searchKey));
    if (!entry) throw new Error(`Could not find valid SHA-256 entry for '${searchKey}' in ${shaUrl}.`);

    const { fileName, expectedSha256 } = entry;
    log(`  Found wrapper release: ${fileName}`, COLORS.Yellow);
    const zipPath = path.join(TEMP_DIR, fileName);

    log("  Downloading wrapper...");
    await downloadFile(`${WRAPPER_BASE_URL}/${fileName}`, zipPath);
    const actualHash = await verifyFileSha256(zipPath, expectedSha256);
    log(`  -> SHA-256 verified (${actualHash.slice(0, 16)}...)`, COLORS.Gray);

    const extractDir = path.join(TEMP_DIR, 'wrapper_extract');
    await extractArchive(zipPath, extractDir);
    findAndMove(extractDir, wrapperLibName, TARGET_DIR);
  } catch (err) {
    errorExit(`Failed to process libmpv-wrapper: ${err.message}`);
  }

  // 2. Download and extract libmpv on Windows
  if (wrapperOnly) {
    log('\n[2/2] Skipping core libmpv setup (--wrapper-only)', COLORS.Gray);
  } else if (osName === 'windows') {
    log("\n[2/2] Processing libmpv core for Windows...", COLORS.Cyan);
    if (process.env.NOCTA_MPV_WINBUILD_TAG) {
      log(`  Using pinned NOCTA_MPV_WINBUILD_TAG=${process.env.NOCTA_MPV_WINBUILD_TAG}`, COLORS.Gray);
    }
    try {
      const shaUrl = `${MPV_BASE_URL}/sha256.txt`;
      const shaContent = await fetchSha256Manifest(shaUrl);
      const searchKey = `mpv-dev-lgpl-${archName}`;
      const entry = parseSha256Entry(
        shaContent,
        (name) => name.includes(searchKey) && !name.includes('v3')
      );
      if (!entry) {
        throw new Error(`Could not find valid SHA-256 entry for '${searchKey}' (non-v3) in ${shaUrl}.`);
      }

      const { fileName, expectedSha256 } = entry;
      log(`  Found mpv release: ${fileName}`, COLORS.Yellow);
      const archivePath = path.join(TEMP_DIR, fileName);

      log("  Downloading mpv library (this may take a moment)...");
      await downloadFile(`${MPV_BASE_URL}/${fileName}`, archivePath);
      const actualHash = await verifyFileSha256(archivePath, expectedSha256);
      log(`  -> SHA-256 verified (${actualHash.slice(0, 16)}...)`, COLORS.Gray);

      const extractDir = path.join(TEMP_DIR, 'libmpv_extract');
      await extractArchive(archivePath, extractDir);
      findAndMove(extractDir, 'libmpv-2.dll', TARGET_DIR);
    } catch (err) {
      errorExit(`Failed to process libmpv: ${err.message}`);
    }
  } else if (osName === 'macos') {
    log(`\n[2/2] Checking local Homebrew libmpv for macOS...`, COLORS.Cyan);
    const macCandidates = [
      '/opt/homebrew/opt/mpv/lib/libmpv.2.dylib',
      '/opt/homebrew/lib/libmpv.dylib',
      '/usr/local/opt/mpv/lib/libmpv.2.dylib',
      '/usr/local/lib/libmpv.dylib',
    ];
    const foundMacMpv = macCandidates.find((p) => fs.existsSync(p));
    if (foundMacMpv) {
      const dest1 = path.join(TARGET_DIR, 'libmpv.dylib');
      const dest2 = path.join(TARGET_DIR, 'libmpv.2.dylib');
      try { if (fs.existsSync(dest1)) fs.unlinkSync(dest1); } catch {}
      try { if (fs.existsSync(dest2)) fs.unlinkSync(dest2); } catch {}
      fs.copyFileSync(foundMacMpv, dest1);
      fs.copyFileSync(foundMacMpv, dest2);
      try { fs.chmodSync(dest1, 0o755); } catch {}
      try { fs.chmodSync(dest2, 0o755); } catch {}
      log(`  -> Copied ${foundMacMpv} to ${dest1}`, COLORS.Green);
    } else {
      errorExit(
        "macOS libmpv not found. Install it first with 'brew install mpv', then rerun 'pnpm setup-mpv'.",
      );
    }
  } else {
    log(`\n[2/2] Skipping libmpv download for ${osName} (uses system libmpv)`, COLORS.Gray);
    if (osName === 'linux') {
      log("NOTE: On Linux, ensure libmpv is installed via 'sudo apt install libmpv-dev'", COLORS.Yellow);
    }
  }

  log("\nCleaning up temporary files...", COLORS.Gray);
  try {
    fs.rmSync(TEMP_DIR, { recursive: true, force: true });
  } catch {}

  log(`\nSUCCESS! All libraries are set up in src-tauri/lib\n`, COLORS.Green);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  run().catch((err) => {
    errorExit(err.message);
  });
}
