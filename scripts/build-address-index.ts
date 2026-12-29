#!/usr/bin/env npx tsx
/**
 * Build NARIDX v1 address-index region artifacts from the StatCan National Address Register.
 *
 * One pass over the province's Addresses CSVs (and, for older releases, one over its
 * Locations CSVs), joined on LOC_GUID when Locations exist, packed per CanCoder city region.
 * The artifact set is incremental: each run can build a bounded batch of cities, write them
 * atomically, and resume where it stopped.
 *
 * Releases up to 202606 ship coordinates in a separate Locations table; from 202612 the
 * Addresses rows carry BG/BF_REPPOINT coordinates inline and --locations must be omitted.
 *
 * Usage:
 *   bun run build:address-index -- --addresses <zip|dir> [options]
 *
 *   --addresses <path>    NAR release zip or a directory of Addresses CSVs (required)
 *   --locations <path>    NAR release zip or a directory of Locations CSVs (202606 and earlier;
 *                         omit for 202612+, whose Addresses rows carry coordinates inline)
 *   --province <PR>       Two-letter province code (default ON)
 *   --version <YYYYMM>    NAR vintage recorded in the manifest/state (default 202606)
 *   --out <dir>           Artifact directory (default .address-index)
 *   --state-file <path>   Progress file (default <out>/state.json)
 *   --cities <a,b>        Build exactly these city keys, e.g. "GUELPH|ON,KENORA|ON"
 *   --limit <n>           Build the next n cities that are not done yet, in NAR stream order
 *   --resume              Skip cities whose region blob still matches the manifest hash
 *   --sample-limit <n>    Keep n round-trip samples per city (default 0)
 *   --coverage            Stream the Addresses parts and report shape/coordinate coverage only
 *
 * Daily 20-city batch, December 2026 format:
 *   bun run build:address-index -- --addresses "$NAR_ZIP" \
 *     --province ON --version 202612 --out .address-index --limit 20 --resume
 *
 * June 2026 format (still supported):
 *   bun run build:address-index -- --addresses "$NAR_ZIP" --locations "$NAR_LOCATIONS" \
 *     --province ON --version 202606 --out .address-index --limit 20 --resume
 *
 * Artifacts are generated data: they belong in the gitignored artifact directory, never in git.
 */

import { NAR_DEFAULTS } from '../src/nar-import';
import { runAddressIndexJob } from './lib/address-index-artifacts';
import { inspectAddressCoverage } from './lib/address-index-build';
import { csvSources } from './lib/address-index-sources';

interface Options {
  addresses?: string;
  locations?: string;
  province: string;
  version: string;
  outDir: string;
  stateFile?: string;
  cities?: string[];
  limit?: number;
  resume: boolean;
  sampleLimit: number;
  coverage: boolean;
  help: boolean;
}

function parseInteger(value: string, flag: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 0) throw new Error(`${flag} needs a non-negative integer: ${value}`);
  return parsed;
}

function parseCities(value: string): string[] {
  return value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
}

function parseArgs(argv: string[]): Options {
  const options: Options = {
    province: 'ON',
    version: NAR_DEFAULTS.VERSION,
    outDir: '.address-index',
    resume: false,
    sampleLimit: 0,
    coverage: false,
    help: false,
  };
  const valueOptions: Record<string, (value: string) => void> = {
    '--addresses': (value) => { options.addresses = value; },
    '--locations': (value) => { options.locations = value; },
    '--province': (value) => { options.province = value.trim().toUpperCase(); },
    '--version': (value) => { options.version = value.trim(); },
    '--out': (value) => { options.outDir = value; },
    '--state-file': (value) => { options.stateFile = value; },
    '--cities': (value) => { options.cities = parseCities(value); },
    '--limit': (value) => { options.limit = parseInteger(value, '--limit'); },
    '--sample-limit': (value) => { options.sampleLimit = parseInteger(value, '--sample-limit'); },
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--resume') {
      options.resume = true;
      continue;
    }
    if (arg === '--coverage') {
      options.coverage = true;
      continue;
    }
    if (arg === '--help' || arg === '-h') {
      options.help = true;
      continue;
    }
    const apply = valueOptions[arg];
    if (!apply) throw new Error(`Unknown argument: ${arg}`);
    const value = argv[++i];
    if (value === undefined) throw new Error(`Missing value for ${arg}`);
    apply(value);
  }
  return options;
}

const writeOut = (text: string): void => { process.stdout.write(text); };
const writeErr = (text: string): void => { process.stderr.write(text.endsWith('\n') ? text : text + '\n'); };

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  if (options.help || !options.addresses) {
    writeErr(
      'usage: build-address-index --addresses <zip|dir> [--locations <zip|dir>] ' +
        '[--province ON] [--version 202606] [--out .address-index] [--state-file path] ' +
        '[--cities A|ON,B|ON] [--limit n] [--resume] [--sample-limit n] [--coverage]'
    );
    process.exitCode = options.help ? 0 : 1;
    return;
  }

  const addressSources = csvSources(options.addresses, 'Addresses', options.province);
  if (options.coverage) {
    const coverage = await inspectAddressCoverage({ addressSources, province: options.province });
    writeOut(JSON.stringify(coverage, null, 2) + '\n');
    return;
  }

  const result = await runAddressIndexJob({
    addressSources,
    locationSources: options.locations ? csvSources(options.locations, 'Locations', options.province) : undefined,
    province: options.province,
    vintage: options.version,
    outDir: options.outDir,
    stateFile: options.stateFile,
    cities: options.cities,
    limit: options.limit,
    resume: options.resume,
    sampleLimit: options.sampleLimit,
    warn: (message) => writeErr(message),
    onProgress: (event) => {
      if (event.rows % 1_000_000 === 0) {
        writeErr(`[address-index] ${event.phase} rows=${event.rows} regions=${event.regions}`);
      }
    },
  });

  const summary = {
    province: result.manifest.province,
    narVintage: result.manifest.narVintage,
    regions: result.manifest.counts.regions,
    streets: result.manifest.counts.streets,
    addresses: result.manifest.counts.addresses,
    points: result.manifest.counts.points,
    built: result.builtCityKeys,
    skipped: result.skippedCityKeys,
    failed: result.failedCityKeys,
    missing: result.missingCityKeys,
    stats: result.stats,
  };
  writeOut(JSON.stringify(summary, null, 2) + '\n');
  if (result.failedCityKeys.length || result.missingCityKeys.length) process.exitCode = 1;
}

main().catch((error) => {
  writeErr(error instanceof Error ? error.stack ?? error.message : String(error));
  process.exitCode = 1;
});
