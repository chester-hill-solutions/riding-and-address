/**
 * Incremental artifact set for NARIDX regions: state file, manifest and atomic per-city writes.
 *
 * The daily rotation builds a handful of cities per run, so a run must be resumable and every
 * individual city must land atomically. Write order per city is:
 *
 *   1. region blob   temp file then rename
 *   2. manifest      temp file then rename
 *   3. state file    temp file then rename
 *
 * The manifest is the public record of completed artifacts and therefore the authority on
 * resume: a city is skipped only when its manifest hash matches the bytes on disk. The state
 * file adds attempts, failures and the NAR vintage. If a run dies between steps, opening the
 * set reconciles state from the manifest instead of trusting a half-written pair.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { buildCityKey } from '../../src/oda-normalize';
import {
  buildAddressIndex,
  type AddressIndexBbox,
  type AddressIndexBuildInput,
  type AddressIndexBuildStats,
  type AddressIndexSample,
  type BuiltAddressRegion,
} from './address-index-build';

export const NAR_ATTRIBUTION =
  'Contains information licensed under the Statistics Canada Open Licence Agreement. ' +
  'Source: Statistics Canada, National Address Register (catalogue 46-26-0002).';

export interface AddressIndexManifestRegion {
  id: number;
  cityKey: string;
  city: string;
  file: string;
  sha256: string;
  bytes: number;
  gzBytes: number;
  streetCount: number;
  addressCount: number;
  pointCount: number;
  bbox: AddressIndexBbox;
}

export interface AddressIndexManifest {
  schema: 1;
  format: 'NARIDX';
  formatVersion: 1;
  narVintage: string;
  province: string;
  attribution: string;
  counts: { regions: number; streets: number; addresses: number; points: number };
  regions: AddressIndexManifestRegion[];
}

export interface AddressIndexStateRegion {
  id: number;
  status: 'done' | 'failed';
  file: string;
  sha256: string;
  bytes: number;
  gzBytes: number;
  streetCount: number;
  addressCount: number;
  pointCount: number;
  bbox: AddressIndexBbox;
  attempts: number;
  updatedAt: string;
  error?: string;
}

export interface AddressIndexState {
  schema: 1;
  narVintage: string;
  province: string;
  regions: Record<string, AddressIndexStateRegion>;
}

/** Normalize a caller city key: \`GUELPH|ON\`, \`GUELPH\` (with --province), or mixed case. */
export function normalizeCityKey(value: string, province: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error('Empty city key');
  const separator = trimmed.lastIndexOf('|');
  if (separator < 0) return buildCityKey(trimmed, province);
  return buildCityKey(trimmed.slice(0, separator), trimmed.slice(separator + 1).trim().toUpperCase());
}

export function sha256Hex(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

function slugForCityKey(cityKey: string): string {
  const slug = cityKey.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'region';
}

function atomicWriteFile(path: string, data: Uint8Array | string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, data);
  renameSync(temp, path);
}

function emptyManifest(vintage: string, province: string): AddressIndexManifest {
  return {
    schema: 1,
    format: 'NARIDX',
    formatVersion: 1,
    narVintage: vintage,
    province,
    attribution: NAR_ATTRIBUTION,
    counts: { regions: 0, streets: 0, addresses: 0, points: 0 },
    regions: [],
  };
}

function emptyState(vintage: string, province: string): AddressIndexState {
  return { schema: 1, narVintage: vintage, province, regions: {} };
}

function recount(regions: AddressIndexManifestRegion[]): AddressIndexManifest['counts'] {
  const counts = { regions: regions.length, streets: 0, addresses: 0, points: 0 };
  for (const region of regions) {
    counts.streets += region.streetCount;
    counts.addresses += region.addressCount;
    counts.points += region.pointCount;
  }
  return counts;
}

export interface AddressIndexArtifactStoreOptions {
  outDir: string;
  stateFile?: string;
  vintage: string;
  province: string;
  warn?: (message: string) => void;
}

export class AddressIndexArtifactStore {
  readonly outDir: string;
  readonly stateFile: string;
  readonly manifestFile: string;
  readonly vintage: string;
  readonly province: string;
  private manifest: AddressIndexManifest;
  private state: AddressIndexState;
  private nextId = 0;

  private constructor(
    options: AddressIndexArtifactStoreOptions,
    manifest: AddressIndexManifest,
    state: AddressIndexState
  ) {
    this.outDir = options.outDir;
    this.stateFile = options.stateFile ?? join(options.outDir, 'state.json');
    this.manifestFile = join(options.outDir, 'manifest.json');
    this.vintage = options.vintage;
    this.province = options.province;
    this.manifest = manifest;
    this.state = state;
  }

  static open(options: AddressIndexArtifactStoreOptions): AddressIndexArtifactStore {
    mkdirSync(join(options.outDir, 'regions'), { recursive: true });
    const manifestFile = join(options.outDir, 'manifest.json');
    const stateFile = options.stateFile ?? join(options.outDir, 'state.json');
    const warn = options.warn ?? (() => {});

    let manifest = emptyManifest(options.vintage, options.province);
    if (existsSync(manifestFile)) {
      const parsed = JSON.parse(readFileSync(manifestFile, 'utf8')) as AddressIndexManifest;
      if (parsed.narVintage === options.vintage && parsed.province === options.province) manifest = parsed;
      else {
        warn(
          `address-index: ignoring manifest for ${parsed.narVintage}/${parsed.province}; this run is ${options.vintage}/${options.province}`
        );
      }
    }

    let state = emptyState(options.vintage, options.province);
    if (existsSync(stateFile)) {
      const parsed = JSON.parse(readFileSync(stateFile, 'utf8')) as AddressIndexState;
      if (parsed.narVintage === options.vintage && parsed.province === options.province) state = parsed;
      else {
        warn(
          `address-index: discarding state for ${parsed.narVintage}/${parsed.province}; a vintage change never mixes releases`
        );
      }
    }

    // Reconcile: manifest entries are done, state entries without a manifest entry are not.
    const manifestKeys = new Set(manifest.regions.map((region) => region.cityKey));
    for (const region of manifest.regions) {
      const existing = state.regions[region.cityKey];
      if (!existing || existing.status !== 'done' || existing.sha256 !== region.sha256) {
        state.regions[region.cityKey] = {
          id: region.id,
          status: 'done',
          file: region.file,
          sha256: region.sha256,
          bytes: region.bytes,
          gzBytes: region.gzBytes,
          streetCount: region.streetCount,
          addressCount: region.addressCount,
          pointCount: region.pointCount,
          bbox: region.bbox,
          attempts: existing?.attempts ?? 1,
          updatedAt: existing?.updatedAt ?? new Date().toISOString(),
        };
      }
    }
    for (const cityKey of Object.keys(state.regions)) {
      if (state.regions[cityKey].status === 'done' && !manifestKeys.has(cityKey)) delete state.regions[cityKey];
    }

    const store = new AddressIndexArtifactStore(options, manifest, state);
    store.nextId = Math.max(-1, ...manifest.regions.map((region) => region.id), ...Object.values(state.regions).map((region) => region.id)) + 1;
    return store;
  }

  manifestSnapshot(): AddressIndexManifest {
    return JSON.parse(JSON.stringify(this.manifest)) as AddressIndexManifest;
  }

  stateSnapshot(): AddressIndexState {
    return JSON.parse(JSON.stringify(this.state)) as AddressIndexState;
  }

  isDone(cityKey: string): boolean {
    return this.state.regions[cityKey]?.status === 'done';
  }

  /** True when the manifest lists this city and the file on disk still hashes to the recorded value. */
  matchesExistingBlob(cityKey: string): boolean {
    const region = this.manifest.regions.find((entry) => entry.cityKey === cityKey);
    if (!region) return false;
    const path = join(this.outDir, region.file);
    if (!existsSync(path)) return false;
    return sha256Hex(readFileSync(path)) === region.sha256;
  }

  /** Stable id for a city: the one already recorded, else the next free integer. */
  allocateRegionId(cityKey: string): number {
    const existing =
      this.manifest.regions.find((region) => region.cityKey === cityKey) ?? this.state.regions[cityKey];
    if (existing) return existing.id;
    return this.nextId++;
  }

  writeRegion(region: BuiltAddressRegion): AddressIndexManifestRegion {
    const gz = gzipSync(region.bytes, { level: 9 });
    const file = `regions/${String(region.id).padStart(5, '0')}-${slugForCityKey(region.cityKey)}.naridx.gz`;
    atomicWriteFile(join(this.outDir, file), gz);

    const now = new Date().toISOString();
    const entry: AddressIndexManifestRegion = {
      id: region.id,
      cityKey: region.cityKey,
      city: region.city,
      file,
      sha256: sha256Hex(gz),
      bytes: region.bytes.length,
      gzBytes: gz.length,
      streetCount: region.streetCount,
      addressCount: region.addressCount,
      pointCount: region.pointCount,
      bbox: region.bbox,
    };

    this.manifest.regions = this.manifest.regions
      .filter((existing) => existing.cityKey !== region.cityKey)
      .concat(entry)
      .sort((a, b) => (a.cityKey < b.cityKey ? -1 : a.cityKey > b.cityKey ? 1 : 0));
    this.manifest.counts = recount(this.manifest.regions);

    const previous = this.state.regions[region.cityKey];
    this.state.regions[region.cityKey] = {
      id: entry.id,
      status: 'done',
      file: entry.file,
      sha256: entry.sha256,
      bytes: entry.bytes,
      gzBytes: entry.gzBytes,
      streetCount: entry.streetCount,
      addressCount: entry.addressCount,
      pointCount: entry.pointCount,
      bbox: entry.bbox,
      attempts: (previous?.attempts ?? 0) + 1,
      updatedAt: now,
    };

    atomicWriteFile(this.manifestFile, JSON.stringify(this.manifest, null, 2) + '\n');
    atomicWriteFile(this.stateFile, JSON.stringify(this.state, null, 2) + '\n');
    return entry;
  }

  recordFailure(cityKey: string, message: string, id?: number): void {
    const previous = this.state.regions[cityKey];
    const regionId = id ?? previous?.id ?? this.allocateRegionId(cityKey);
    const base: AddressIndexStateRegion = previous ?? {
      id: regionId,
      status: 'failed',
      file: '',
      sha256: '',
      bytes: 0,
      gzBytes: 0,
      streetCount: 0,
      addressCount: 0,
      pointCount: 0,
      bbox: { minLat: 0, minLon: 0, maxLat: 0, maxLon: 0 },
      attempts: 0,
      updatedAt: new Date().toISOString(),
    };
    this.state.regions[cityKey] = {
      ...base,
      id: regionId,
      status: 'failed',
      attempts: base.attempts + 1,
      updatedAt: new Date().toISOString(),
      error: message,
    };
    atomicWriteFile(this.stateFile, JSON.stringify(this.state, null, 2) + '\n');
  }
}

export interface AddressIndexJobInput extends Omit<AddressIndexBuildInput, 'selectRegion' | 'regionId' | 'onRegion'> {
  outDir: string;
  vintage: string;
  stateFile?: string;
  /** Explicit city keys to build (comma-separated on the CLI). */
  cities?: string[];
  /** Build at most this many not-yet-done cities, in NAR stream order. */
  limit?: number;
  /** Skip a city whose blob still matches the manifest hash. */
  resume?: boolean;
  warn?: (message: string) => void;
  /** Test hook: runs after a region's blob, manifest and state are all on disk. */
  onRegionWritten?: (entry: AddressIndexManifestRegion, index: number) => void;
}

export interface AddressIndexJobResult {
  manifest: AddressIndexManifest;
  state: AddressIndexState;
  builtCityKeys: string[];
  skippedCityKeys: string[];
  failedCityKeys: string[];
  /** Explicitly requested city keys that produced neither a region nor a failure. */
  missingCityKeys: string[];
  regions: BuiltAddressRegion[];
  samples: AddressIndexSample[];
  stats: AddressIndexBuildStats;
}

/**
 * Build, write and track one batch of regions.
 *
 * Selection: \`cities\` builds exactly those keys; \`limit\` builds the next N cities that are not
 * done yet, in the order they appear in the NAR stream; neither builds everything. \`resume\`
 * then drops any selected city whose existing blob still matches the manifest.
 */
export async function runAddressIndexJob(input: AddressIndexJobInput): Promise<AddressIndexJobResult> {
  const store = AddressIndexArtifactStore.open({
    outDir: input.outDir,
    stateFile: input.stateFile,
    vintage: input.vintage,
    province: input.province,
    warn: input.warn,
  });

  const explicit = input.cities?.length
    ? new Set(input.cities.map((value) => normalizeCityKey(value, input.province)))
    : null;
  const skipped: string[] = [];
  const built: string[] = [];
  const failed: string[] = [];
  let selected = 0;

  const result = await buildAddressIndex({
    ...input,
    selectRegion: (cityKey: string): boolean => {
      let take: boolean;
      if (explicit) take = explicit.has(cityKey);
      else if (input.limit !== undefined) take = !store.isDone(cityKey) && selected < input.limit;
      else take = true;
      if (!take) return false;
      if (input.resume && store.matchesExistingBlob(cityKey)) {
        skipped.push(cityKey);
        return false;
      }
      selected++;
      return true;
    },
    regionId: (cityKey: string): number => store.allocateRegionId(cityKey),
    onRegion: (region: BuiltAddressRegion): void => {
      let entry: AddressIndexManifestRegion;
      try {
        entry = store.writeRegion(region);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        store.recordFailure(region.cityKey, message, region.id);
        failed.push(region.cityKey);
        return;
      }
      built.push(region.cityKey);
      input.onRegionWritten?.(entry, built.length - 1);
    },
  });

  const missing = explicit
    ? [...explicit].filter((key) => !built.includes(key) && !skipped.includes(key) && !failed.includes(key))
    : [];

  return {
    manifest: store.manifestSnapshot(),
    state: store.stateSnapshot(),
    builtCityKeys: built,
    skippedCityKeys: skipped,
    failedCityKeys: failed,
    missingCityKeys: missing,
    regions: result.regions,
    samples: result.samples,
    stats: result.stats,
  };
}
