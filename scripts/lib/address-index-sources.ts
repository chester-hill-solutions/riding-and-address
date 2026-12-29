/**
 * NAR CSV sources for the address-index builder: the province's Addresses/Locations parts
 * from either the release zip or a directory of extracted CSVs.
 *
 * Streaming only: a province is ~1.7 GB compressed, so nothing here buffers a whole file.
 */

import { execFileSync, spawn } from 'node:child_process';
import { createReadStream, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { selectNarEntries } from '../../src/nar-import';
import type { CsvChunkSource } from './address-index-build';

export type NarFolder = 'Addresses' | 'Locations';

/** Entry names inside a NAR zip, one per line. */
export function listZipEntries(zipPath: string): string[] {
  let text: string;
  try {
    // zipinfo first: the 202612 archive's central directory is readable by zipinfo but
    // unzip -Z1 rejects it with "End-of-central-directory signature not found".
    text = execFileSync('zipinfo', ['-1', zipPath], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    text = execFileSync('unzip', ['-Z1', zipPath], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  }
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/**
 * Stream one zip entry through \`unzip -p\`.
 *
 * Child stdout is consumed incrementally and the child is killed if the consumer stops early,
 * so an aborted build cannot leave a blocked unzip behind.
 */
export async function* zipEntryChunks(zipPath: string, entry: string): AsyncGenerator<Uint8Array> {
  const child = spawn('unzip', ['-p', zipPath, entry], { stdio: ['ignore', 'pipe', 'pipe'] });
  const stderr: Buffer[] = [];
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
  const closed = new Promise<number | null>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });
  try {
    for await (const chunk of child.stdout) yield chunk as Uint8Array;
  } finally {
    child.stdout.destroy();
    if (child.exitCode === null) child.kill();
  }
  const code = await closed;
  if (code !== 0) {
    throw new Error(`unzip -p ${zipPath} ${entry} exited ${code}: ${Buffer.concat(stderr).toString().trim()}`);
  }
}

async function* fileChunks(path: string): AsyncGenerator<Uint8Array> {
  for await (const chunk of createReadStream(path)) yield chunk as Uint8Array;
}

/**
 * The province's CSV parts from a zip or a directory, as streaming sources.
 * \`selectNarEntries\` owns which parts belong to a province, so split files are never missed.
 */
export function csvSources(path: string, folder: NarFolder, province: string): CsvChunkSource[] {
  if (statSync(path).isDirectory()) {
    const files = readdirSync(path)
      .filter((file) => file.toLowerCase().endsWith('.csv'))
      .sort();
    return selectNarEntries(files.map((file) => `${folder}/${file}`), folder, province).map((entry) => ({
      name: entry,
      chunks: fileChunks(join(path, basename(entry))),
    }));
  }
  return selectNarEntries(listZipEntries(path), folder, province).map((entry) => ({
    name: entry,
    chunks: zipEntryChunks(path, entry),
  }));
}
