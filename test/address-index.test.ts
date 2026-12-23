import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ADDRESS_INDEX_SECTIONS,
  AddressIndexReader,
  ByteReader,
  readAddressIndexHeader,
} from '../src/address-index';
import {
  buildAddressIndex,
  csvRecords,
  encodeCivicDeltas,
  inspectAddressCoverage,
  type AddressIndexBuildResult,
  type CsvChunkSource,
} from '../scripts/lib/address-index-build';
import {
  runAddressIndexJob,
  sha256Hex,
  type AddressIndexJobInput,
  type AddressIndexManifest,
  type AddressIndexState,
} from '../scripts/lib/address-index-artifacts';

const FIXTURE_DIR = 'test/fixtures/address-index';
const GUELPH = 'GUELPH|ON';
const KENORA = 'KENORA|ON';

/** Feed text in deliberately awkward chunk sizes so CSV/varint state crosses boundaries. */
function textSource(name: string, text: string, chunkSize = 7): CsvChunkSource {
  const bytes = new TextEncoder().encode(text);
  return {
    name,
    chunks: (async function* () {
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        yield bytes.subarray(offset, offset + chunkSize);
      }
    })(),
  };
}

function fixtureSources() {
  return {
    addressSources: [textSource('addresses.csv', readFileSync(`${FIXTURE_DIR}/addresses.csv`, 'utf8'), 11)],
    locationSources: [textSource('locations.csv', readFileSync(`${FIXTURE_DIR}/locations.csv`, 'utf8'), 13)],
  };
}

function buildFixture() {
  return buildAddressIndex({ ...fixtureSources(), province: 'ON' });
}

function regionOf(result: AddressIndexBuildResult, cityKey: string) {
  const region = result.regions.find((entry) => entry.cityKey === cityKey);
  if (!region) throw new Error(`Missing region ${cityKey}`);
  return region;
}

function goldenPath(cityKey: string): string {
  return join(FIXTURE_DIR, `golden-${cityKey.split('|')[0].toLowerCase()}.naridx`);
}

function workspace(): string {
  return mkdtempSync(join(tmpdir(), 'naridx-test-'));
}

function runJob(outDir: string, extra: Partial<AddressIndexJobInput> = {}) {
  return runAddressIndexJob({
    ...fixtureSources(),
    province: 'ON',
    vintage: '202606',
    outDir,
    ...extra,
  });
}

function readManifest(outDir: string): AddressIndexManifest {
  return JSON.parse(readFileSync(join(outDir, 'manifest.json'), 'utf8')) as AddressIndexManifest;
}

function readState(outDir: string): AddressIndexState {
  return JSON.parse(readFileSync(join(outDir, 'state.json'), 'utf8')) as AddressIndexState;
}

describe('csvRecords', () => {
  it('streams quoted records across chunk boundaries', async () => {
    const text = 'A,B,C\r\n1,"two, and a\nnewline",3\r\n4,5,6\r\n';
    const rows: Array<Record<string, string>> = [];
    for await (const row of csvRecords(textSource('inline', text, 3).chunks)) rows.push(row);
    expect(rows).toEqual([
      { A: '1', B: 'two, and a\nnewline', C: '3' },
      { A: '4', B: '5', C: '6' },
    ]);
  });
});

describe('address index builder', () => {
  it('encodes the fixture deterministically and matches the golden artifact', async () => {
    const first = await buildFixture();
    expect(first.regions.map((region) => region.cityKey)).toEqual([GUELPH, KENORA]);

    const second = await buildFixture();
    expect(second.regions.map((region) => Array.from(region.bytes))).toEqual(
      first.regions.map((region) => Array.from(region.bytes))
    );

    for (const region of first.regions) {
      const path = goldenPath(region.cityKey);
      if (process.env.UPDATE_GOLDEN === '1') writeFileSync(path, region.bytes);
      expect(Buffer.from(region.bytes).equals(readFileSync(path)), `golden bytes for ${region.cityKey}`).toBe(true);
    }
  });

  it('drops rows without a location join and records per-row coordinate source', async () => {
    const result = await buildFixture();
    expect(result.stats.skippedNoLocation).toBe(1);
    expect(result.stats.skippedNoStreet).toBe(1);
    const guelph = AddressIndexReader.parse(regionOf(result, GUELPH).bytes);
    expect(guelph.exact('MAIN|ST', '10').map((match) => match.coordSource)).toEqual(['BF', 'BF']);
    expect(guelph.exact('MAIN|ST', '12')).toEqual([
      { lat: 43.11, lon: -80.11, hasUnit: false, hasPostal: false, coordSource: 'BG' },
    ]);
  });
});

describe('address index reader', () => {
  it('answers exact street + civic queries', async () => {
    const result = await buildFixture();
    const guelph = AddressIndexReader.parse(regionOf(result, GUELPH).bytes);

    const ten = guelph.exact('MAIN|ST', '10');
    expect(ten).toHaveLength(2);
    expect(ten.every((match) => match.lat === 43.2 && match.lon === -80.2)).toBe(true);
    expect(ten.map((match) => match.hasUnit).sort()).toEqual([false, true]);

    expect(guelph.exact('MAIN|ST', '12A')[0]).toMatchObject({ lat: 43.11, lon: -80.11, hasPostal: true });
    expect(guelph.exact('MAIN|ST', '12 1/2')[0]).toMatchObject({ lat: 43.14, lon: -80.14, coordSource: 'BF' });
    // Non-standard civic: stored in OVERFLOW and resolved by its raw string.
    expect(guelph.exact('MAIN|ST', '101/2')[0]).toMatchObject({ lat: 43.14, lon: -80.14 });
    expect(guelph.exact('MAIN|ST', '999')).toEqual([]);
    expect(guelph.exact('NOPE|RD', '10')).toEqual([]);
  });

  it('answers street prefix queries', async () => {
    const result = await buildFixture();
    const guelph = AddressIndexReader.parse(regionOf(result, GUELPH).bytes);
    expect(guelph.prefix('MAIN')).toEqual([
      { streetKey: 'MAIN|ST', addressCount: 7, civicMin: 10, civicMax: 100 },
    ]);
    expect(guelph.prefix('').map((street) => street.streetKey)).toEqual(['ALPHA|AVE', 'DELTA|DR', 'MAIN|ST']);
    expect(guelph.prefix('Z')).toEqual([]);
  });

  it('exposes header counts and bbox', async () => {
    const result = await buildFixture();
    const guelphBytes = regionOf(result, GUELPH).bytes;
    const header = readAddressIndexHeader(guelphBytes);
    expect(header.regionId).toBe(0);
    expect(header.streetCount).toBe(3);
    expect(header.addressCount).toBe(9);
    expect(header.bbox).toEqual({ minLat: 43.11, minLon: -80.2, maxLat: 43.2, maxLon: -80.11 });
    expect(header.sections.has(ADDRESS_INDEX_SECTIONS.UNITS)).toBe(false);
  });
});

describe('address index invariants', () => {
  it('keeps streets sorted and civic tokens non-decreasing', async () => {
    const result = await buildFixture();
    for (const region of result.regions) {
      const reader = AddressIndexReader.parse(region.bytes);
      for (let i = 1; i < reader.streetKeys.length; i++) {
        expect(
          Buffer.compare(Buffer.from(reader.streetKeys[i - 1]), Buffer.from(reader.streetKeys[i]))
        ).toBeLessThan(0);
      }
      for (let street = 0; street < reader.streetCount; street++) {
        const tokens = reader.tokensForStreet(street);
        for (let i = 1; i < tokens.length; i++) expect(tokens[i]).toBeGreaterThanOrEqual(tokens[i - 1]);
      }
    }
  });

  it('refuses to encode civic tokens that are out of order', () => {
    expect(() => encodeCivicDeltas([10, 5])).toThrow(/non-decreasing/);
    expect(Array.from(encodeCivicDeltas([5, 5, 10]))).toEqual([5, 0, 5]);
  });

  it('rejects a region whose street table is unsorted', async () => {
    const result = await buildFixture();
    const region = result.regions[0];
    const header = readAddressIndexHeader(region.bytes);
    const streets = header.sections.get(ADDRESS_INDEX_SECTIONS.STREETS);
    if (!streets) throw new Error('Missing STREETS section');
    const corrupted = region.bytes.slice();
    const reader = new ByteReader(corrupted, streets.offset, streets.length);
    reader.varint();
    reader.varint();
    corrupted[reader.offset] = 0xff;
    expect(() => AddressIndexReader.parse(corrupted)).toThrow(/not strictly sorted/);
  });

  it('rejects an artifact with a bad magic', async () => {
    const result = await buildFixture();
    const corrupted = result.regions[0].bytes.slice();
    corrupted[0] = 0x00;
    expect(() => AddressIndexReader.parse(corrupted)).toThrow(/magic/);
  });
});

describe('incremental artifact set', () => {
  it('resumes an interrupted batch without rebuilding written cities', async () => {
    const outDir = workspace();
    await expect(
      runJob(outDir, {
        onRegionWritten: (_entry, index) => {
          if (index === 0) throw new Error('simulated crash');
        },
      })
    ).rejects.toThrow('simulated crash');

    const before = readState(outDir);
    const doneKeys = Object.keys(before.regions).filter((key) => before.regions[key].status === 'done');
    expect(doneKeys).toHaveLength(1);
    const doneKey = doneKeys[0];
    const file = join(outDir, before.regions[doneKey].file);
    const hash = sha256Hex(readFileSync(file));
    const attempts = before.regions[doneKey].attempts;

    const resumed = await runJob(outDir, { resume: true });
    expect(resumed.builtCityKeys).not.toContain(doneKey);
    expect(resumed.skippedCityKeys).toContain(doneKey);
    expect(resumed.builtCityKeys).toHaveLength(1);

    const after = readState(outDir);
    expect(after.regions[doneKey].attempts).toBe(attempts);
    expect(sha256Hex(readFileSync(file))).toBe(hash);
  });

  it('skips completed cities on resume', async () => {
    const outDir = workspace();
    await runJob(outDir);
    const again = await runJob(outDir, { resume: true });
    expect(again.builtCityKeys).toEqual([]);
    expect([...again.skippedCityKeys].sort()).toEqual([GUELPH, KENORA]);
    expect(again.manifest.regions).toHaveLength(2);
  });

  it('rebuilds a corrupted region blob', async () => {
    const outDir = workspace();
    await runJob(outDir);
    const manifest = readManifest(outDir);
    const target = manifest.regions[0];
    const file = join(outDir, target.file);
    writeFileSync(file, 'corrupt');

    const repaired = await runJob(outDir, { resume: true, cities: [target.cityKey] });
    expect(repaired.builtCityKeys).toEqual([target.cityKey]);
    expect(sha256Hex(readFileSync(file))).toBe(target.sha256);
  });

  it('keeps the manifest and state consistent after every city', async () => {
    const outDir = workspace();
    const seen: string[] = [];
    await runJob(outDir, {
      onRegionWritten: (entry) => {
        seen.push(entry.cityKey);
        const manifest = readManifest(outDir);
        expect(manifest.regions.map((region) => region.cityKey).sort()).toEqual([...seen].sort());
        expect(manifest.counts.regions).toBe(manifest.regions.length);
        for (const region of manifest.regions) {
          expect(sha256Hex(readFileSync(join(outDir, region.file)))).toBe(region.sha256);
        }
        const state = readState(outDir);
        for (const region of manifest.regions) {
          expect(state.regions[region.cityKey].sha256).toBe(region.sha256);
          expect(state.regions[region.cityKey].status).toBe('done');
        }
      },
    });
    expect(seen).toHaveLength(2);
  });

  it('takes the next n unprocessed cities', async () => {
    const outDir = workspace();
    const first = await runJob(outDir, { limit: 1 });
    expect(first.builtCityKeys).toHaveLength(1);
    const second = await runJob(outDir, { limit: 1 });
    expect(second.builtCityKeys).toHaveLength(1);
    expect(second.builtCityKeys[0]).not.toBe(first.builtCityKeys[0]);
    const third = await runJob(outDir, { limit: 1 });
    expect(third.builtCityKeys).toEqual([]);
  });

  it('re-encodes a city to identical bytes and hash', async () => {
    const outDir = workspace();
    const first = await runJob(outDir, { cities: [GUELPH] });
    const file = join(outDir, first.manifest.regions[0].file);
    const before = readFileSync(file);
    const second = await runJob(outDir, { cities: [GUELPH] });
    expect(readFileSync(file).equals(before)).toBe(true);
    expect(second.manifest.regions[0].sha256).toBe(first.manifest.regions[0].sha256);
  });

  it('invalidates state when the NAR vintage changes', async () => {
    const outDir = workspace();
    await runJob(outDir);
    const changed = await runJob(outDir, { vintage: '202512', resume: true, cities: [GUELPH] });
    expect(changed.builtCityKeys).toEqual([GUELPH]);
    expect(changed.skippedCityKeys).toEqual([]);
    expect(changed.manifest.narVintage).toBe('202512');
    expect(changed.manifest.regions.map((region) => region.cityKey)).toEqual([GUELPH]);
    expect(changed.state.regions[GUELPH].attempts).toBe(1);
  });
});

const INLINE_FIXTURE = `${FIXTURE_DIR}/addresses-inline.csv`;

/** The December 2026 layout: coordinates inline in the Addresses rows, no Locations table. */
function inlineSources() {
  return {
    addressSources: [
      textSource('addresses-inline.csv', readFileSync(INLINE_FIXTURE, 'utf8'), 17),
    ],
  };
}

describe('inline coordinates (202612 format)', () => {
  it('builds without a Locations table and prefers the blockface point', async () => {
    const result = await buildAddressIndex({ ...inlineSources(), province: 'ON' });
    expect(result.regions.map((region) => region.cityKey)).toEqual([GUELPH, KENORA]);
    const guelph = AddressIndexReader.parse(regionOf(result, GUELPH).bytes);
    expect(guelph.exact('MAIN|ST', '10')).toEqual([
      { lat: 43.2, lon: -80.2, hasUnit: true, hasPostal: true, coordSource: 'BF' },
    ]);
    expect(guelph.exact('MAIN|ST', '100')[0]).toMatchObject({ lat: 43.13, lon: -80.13, coordSource: 'BF' });
  });

  it('falls back to the building point when no blockface point exists', async () => {
    const result = await buildAddressIndex({ ...inlineSources(), province: 'ON' });
    const guelph = AddressIndexReader.parse(regionOf(result, GUELPH).bytes);
    expect(guelph.exact('MAIN|ST', '12')).toEqual([
      { lat: 43.11, lon: -80.11, hasUnit: false, hasPostal: false, coordSource: 'BG' },
    ]);
  });

  it('skips rows with no inline coordinates', async () => {
    const result = await buildAddressIndex({ ...inlineSources(), province: 'ON' });
    expect(result.stats.skippedNoCoordinates).toBe(1);
    expect(result.stats.skippedNoLocation).toBe(0);
    expect(AddressIndexReader.parse(regionOf(result, GUELPH).bytes).exact('ALPHA|AVE', '5')).toEqual([]);
  });

  it('keeps the Locations join when locations are supplied', async () => {
    // addr-i4 has no inline point, but its LOC_GUID exists in the June Locations fixture.
    const result = await buildAddressIndex({
      ...inlineSources(),
      locationSources: fixtureSources().locationSources,
      province: 'ON',
    });
    expect(result.stats.skippedNoCoordinates).toBe(0);
    const guelph = AddressIndexReader.parse(regionOf(result, GUELPH).bytes);
    expect(guelph.exact('ALPHA|AVE', '5')[0]).toMatchObject({ lat: 43.14, lon: -80.14, coordSource: 'BF' });
  });
});

describe('address coverage inspection', () => {
  it('reports parts, columns and coordinate shares', async () => {
    const report = await inspectAddressCoverage({
      addressSources: inlineSources().addressSources,
      province: 'ON',
    });
    expect(report.parts).toEqual([{ name: 'addresses-inline.csv', rows: 6 }]);
    expect(report.rows).toBe(6);
    expect(report.blockface).toBe(3);
    expect(report.building).toBe(2);
    expect(report.missing).toBe(1);
    expect(report.both).toBe(2);
    expect(report.distinctCityKeys).toBe(2);
    expect(report.columns).toContain('BF_REPPOINT_LATITUDE');
  });

  it('fails when a required column is missing', async () => {
    const csv =
      'LOC_GUID,MAIL_MUN_NAME,PROV_CODE,MAIL_STREET_NAME,BF_REPPOINT_LATITUDE,BF_REPPOINT_LONGITUDE\n' +
      'loc-1,GUELPH,ON,MAIN,43.2,-80.2\n';
    await expect(
      inspectAddressCoverage({ addressSources: [textSource('bad.csv', csv)], province: 'ON' })
    ).rejects.toThrow(/CIVIC_NO/);
  });

  it('fails when no coordinate columns exist', async () => {
    const csv = 'LOC_GUID,CIVIC_NO,MAIL_MUN_NAME,PROV_CODE,MAIL_STREET_NAME\nloc-1,10,GUELPH,ON,MAIN\n';
    await expect(
      inspectAddressCoverage({ addressSources: [textSource('old.csv', csv)], province: 'ON' })
    ).rejects.toThrow(/coordinate columns/);
  });
});
