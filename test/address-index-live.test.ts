/**
 * Real-NAR round trips, gated behind ADDRESS_INDEX_LIVE=1 because they stream the whole
 * Ontario release (minutes, ~1 GB of CSV).
 *
 *   ADDRESS_INDEX_LIVE=1 \
 *   NAR_ZIP=/path/to/nar-202606.zip \
 *   NAR_LOCATIONS=/path/to/Locations \
 *   bunx vitest run test/address-index-live.test.ts
 *
 * NAR_ZIP and NAR_LOCATIONS each accept a release zip or a directory of extracted CSVs.
 */
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { AddressIndexReader } from '../src/address-index';
import { runAddressIndexJob } from '../scripts/lib/address-index-artifacts';
import { csvSources } from '../scripts/lib/address-index-sources';

const LIVE = process.env.ADDRESS_INDEX_LIVE === '1';
const NAR_ZIP = process.env.NAR_ZIP ?? '';
const NAR_LOCATIONS = process.env.NAR_LOCATIONS ?? '';
const VINTAGE = process.env.NAR_VERSION ?? '202606';
const CITIES = ['GUELPH|ON', 'OTTAWA|ON', 'KENORA|ON'];

describe.skipIf(!LIVE)('address index over the real NAR', () => {
  it(
    'round-trips Guelph, Ottawa and Kenora and measures the artifacts',
    async () => {
      expect(NAR_ZIP, 'set NAR_ZIP to the NAR release zip').not.toBe('');
      expect(NAR_LOCATIONS, 'set NAR_LOCATIONS to the Locations directory or zip').not.toBe('');

      const outDir = mkdtempSync(join(tmpdir(), 'naridx-live-'));
      const result = await runAddressIndexJob({
        addressSources: csvSources(NAR_ZIP, 'Addresses', 'ON'),
        locationSources: csvSources(NAR_LOCATIONS, 'Locations', 'ON'),
        province: 'ON',
        vintage: VINTAGE,
        outDir,
        cities: CITIES,
        sampleLimit: 20,
      });

      expect(result.builtCityKeys.sort()).toEqual([...CITIES].sort());
      expect(result.manifest.counts.regions).toBe(3);

      const readers = new Map<string, AddressIndexReader>();
      for (const region of result.manifest.regions) {
        process.stdout.write(
          `${region.cityKey}: ${region.bytes} B raw, ${region.gzBytes} B gz, ${region.streetCount} streets, ${region.addressCount} addresses, ${region.pointCount} points\n`
        );
        expect(region.gzBytes).toBeGreaterThan(0);
        // City-sized sanity floors: a broken filter would produce a handful of streets.
        expect(region.streetCount).toBeGreaterThan(100);
        expect(region.addressCount).toBeGreaterThan(1000);
        readers.set(
          region.cityKey,
          AddressIndexReader.parse(gunzipSync(readFileSync(join(outDir, region.file))))
        );
      }

      expect(result.samples.length).toBeGreaterThan(0);
      for (const sample of result.samples) {
        const reader = readers.get(sample.cityKey);
        if (!reader) throw new Error(`Missing reader for ${sample.cityKey}`);
        const matches = reader.exact(sample.streetKey, sample.civic);
        const lat = Math.round(sample.lat * 1e5) / 1e5;
        const lon = Math.round(sample.lon * 1e5) / 1e5;
        expect(
          matches.some((match) => match.lat === lat && match.lon === lon && match.coordSource === sample.coordSource),
          `${sample.cityKey} ${sample.streetKey} ${sample.civic}`
        ).toBe(true);
      }
    },
    1_800_000
  );
});
