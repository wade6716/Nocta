#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function normalizeTagVersion(rawTag) {
  return String(rawTag || '')
    .trim()
    .replace(/^v/i, '');
}

export function parseCargoTomlVersion(cargoTomlContent) {
  const lines = String(cargoTomlContent || '').split(/\r?\n/);
  let inPackageSection = false;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    if (line.startsWith('[')) {
      inPackageSection = line === '[package]';
      continue;
    }

    if (inPackageSection) {
      const match = line.match(/^version\s*=\s*"([^"]+)"/);
      if (match) {
        return match[1].trim();
      }
    }
  }

  return null;
}

export function parseCargoLockVersion(cargoLockContent, packageName = 'nocta') {
  const blocks = String(cargoLockContent || '').split(/^\[\[package\]\]\s*$/m);
  const namePattern = new RegExp(`^name\\s*=\\s*"${packageName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"\\s*$`, 'm');

  for (const block of blocks) {
    if (!namePattern.test(block)) continue;
    const versionMatch = block.match(/^version\s*=\s*"([^"]+)"\s*$/m);
    if (versionMatch) {
      return versionMatch[1].trim();
    }
  }

  return null;
}

export function verifyVersionSync({ rootDir = process.cwd(), tag = '' } = {}) {
  const pkgPath = path.join(rootDir, 'package.json');
  const cargoTomlPath = path.join(rootDir, 'src-tauri', 'Cargo.toml');
  const cargoLockPath = path.join(rootDir, 'src-tauri', 'Cargo.lock');

  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const packageVersion = String(pkg.version || '').trim();
  const cargoTomlVersion = parseCargoTomlVersion(fs.readFileSync(cargoTomlPath, 'utf8'));
  const cargoLockVersion = parseCargoLockVersion(fs.readFileSync(cargoLockPath, 'utf8'), 'nocta');

  const errors = [];

  if (!packageVersion) {
    errors.push('package.json is missing a valid "version" field.');
  }
  if (!cargoTomlVersion) {
    errors.push('src-tauri/Cargo.toml is missing [package].version.');
  }
  if (!cargoLockVersion) {
    errors.push('src-tauri/Cargo.lock is missing [[package]] name = "nocta" version.');
  }

  if (packageVersion && cargoTomlVersion && packageVersion !== cargoTomlVersion) {
    errors.push(
      `Version mismatch: package.json (${packageVersion}) !== src-tauri/Cargo.toml (${cargoTomlVersion}).`
    );
  }

  if (packageVersion && cargoLockVersion && packageVersion !== cargoLockVersion) {
    errors.push(
      `Version mismatch: package.json (${packageVersion}) !== src-tauri/Cargo.lock[nocta] (${cargoLockVersion}).`
    );
  }

  const trimmedTag = String(tag || '').trim();
  const normalizedTag = trimmedTag ? normalizeTagVersion(trimmedTag) : '';
  if (trimmedTag && packageVersion && normalizedTag !== packageVersion) {
    errors.push(
      `Tag/version mismatch: --tag "${trimmedTag}" (normalized: ${normalizedTag}) !== package.json (${packageVersion}).`
    );
  }

  return {
    ok: errors.length === 0,
    packageVersion,
    cargoTomlVersion,
    cargoLockVersion,
    tag: trimmedTag || null,
    normalizedTag: normalizedTag || null,
    errors,
  };
}

function parseCliArgs(argv) {
  let tag = '';
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--tag' && i + 1 < argv.length) {
      tag = argv[++i];
    } else if (arg.startsWith('--tag=')) {
      tag = arg.slice('--tag='.length);
    }
  }
  return { tag };
}

function runCli() {
  const { tag } = parseCliArgs(process.argv.slice(2));
  const result = verifyVersionSync({ rootDir: process.cwd(), tag });

  if (!result.ok) {
    console.error('[verify-version-sync] FAILED:');
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  const tagNote = result.tag ? `, tag=${result.tag}` : '';
  console.log(
    `[verify-version-sync] OK: package.json=${result.packageVersion}, Cargo.toml=${result.cargoTomlVersion}, Cargo.lock(nocta)=${result.cargoLockVersion}${tagNote}`
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  runCli();
}
