/**
 * Install managed zk: download the official release → unpack to ~/.dsh/zdiary/bin → actually run --version.
 *
 * Only "it runs" counts: downloading without verifying execution is not installed.
 * Mirror: set ZK_DOWNLOAD_BASE (e.g. https://ghproxy.example.com/https://github.com) to change the source.
 */
import fs from 'node:fs';
import path from 'node:path';
import { BIN_DIR, CACHE_DIR } from '../config/paths.js';
import { run } from './exec.js';
import { zkAsset } from './platform.js';
import { managedBin, versionOf, ZkError } from './zk.js';
/** Human-readable source label: after installation users should know whom they just trusted */
export function sourceLabel(mirror) {
    return mirror ? `custom mirror ${mirror}` : 'github.com';
}
export async function installZk(version, signal) {
    const target = zkAsset(version);
    if (!target) {
        throw new ZkError(`Automatic installation is not supported on this platform (${process.platform}/${process.arch})`, 'Install zk yourself and set its path under Settings → "zk path": https://github.com/zk-org/zk#installation');
    }
    const mirror = (process.env.ZK_DOWNLOAD_BASE ?? '').replace(/\/+$/, '') || null;
    fs.mkdirSync(BIN_DIR, { recursive: true });
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    const tarFile = path.join(CACHE_DIR, target.asset);
    let res;
    try {
        res = await fetch(target.url, { signal, redirect: 'follow' });
    }
    catch (err) {
        throw new ZkError('Failed to download zk: ' + String(err instanceof Error ? err.message : err), 'Check your network or set a mirror with ZK_DOWNLOAD_BASE; alternatively install zk yourself and set "zk path"');
    }
    if (!res.ok || !res.body) {
        throw new ZkError(`Failed to download zk: HTTP ${res.status}`, target.url);
    }
    fs.writeFileSync(tarFile, Buffer.from(await res.arrayBuffer()));
    try {
        await run('tar', ['-xzf', tarFile, '-C', BIN_DIR, target.bin], { signal, timeoutMs: 120_000 });
    }
    catch (err) {
        throw new ZkError('Failed to unpack (requires system tar)', String(err instanceof Error ? err.message : err) + ' — or unpack manually and place zk in ' + BIN_DIR);
    }
    finally {
        try {
            fs.unlinkSync(tarFile);
        }
        catch { /* leftovers in the cache dir are harmless */ }
    }
    const bin = managedBin();
    if (!fs.existsSync(bin))
        throw new ZkError('zk executable not found after unpacking', bin);
    try {
        fs.chmodSync(bin, 0o755);
    }
    catch { /* not needed on Windows */ }
    const actual = await versionOf(bin);
    if (!actual)
        throw new ZkError('Installed zk failed to run', bin);
    // Mirrors do not provide checksums (upstream releases have no checksums.txt either); at least report where it came from
    return { path: bin, version: actual, asset: target.asset, url: target.url, mirror };
}
