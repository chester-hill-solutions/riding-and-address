/**
 * Builder for the NARIDX v1 per-city address block index.
 *
 * Streams the NAR Addresses CSVs and the Locations CSVs (one pass over each), joins them on
 * LOC_GUID, and packs one artifact per CanCoder city region. Everything address-shaped is
 * delegated to the existing normalizers (normalizeNarRow / buildCityKey / buildStreetKey), so
 * the index agrees with the ODA/NAR import and the lookup cascade about what a city, a street
 * and a civic number are.
 *
 * Memory is bounded by the selected regions plus the location join table, not by the province:
 * «selectRegion» is asked once per city key and declined cities are never buffered. That is what
 * makes the daily city-by-city rotation possible.
 */

import {
  ADDRESS_FLAG_COORD_BF,
  ADDRESS_FLAG_HAS_POSTAL,
  ADDRESS_FLAG_HAS_UNIT,
  ADDRESS_INDEX_SECTIONS,
  ADDRESS_INDEX_VERSION,
  ByteWriter,
  civicToken,
  compareBytes,
  normalizeOverflowCivic,
  overflowCivicToken,
} from '../../src/address-index';
import { narCoordinates, narRowCity, narRowProvince, normalizeNarRow } from '../../src/nar-normalize';
import { buildCityKey, parseCivicNumber, type NormalizedOdaRow } from '../../src/oda-normalize';

const encoder = new TextEncoder();

export interface CsvChunkSource {
  /** File/entry name, used in error messages and progress output. */
  name: string;
  chunks: AsyncIterable<Uint8Array>;
}

/**
 * Streaming RFC-4180 record reader.
 *
 * The NAR files are quoted CSV, so a record can span chunk boundaries and a quoted field can
 * contain a comma or a newline. State lives across chunks, so the caller's chunk size is free.
 * The header row is consumed, the UTF-8 BOM stripped, and every value trimmed - the same
 * contract as the existing whole-file parseCsv in scripts/lib/nar-stage.ts.
 */
export interface CsvRecordOptions {
  /** Called once with the header columns, for callers that validate the file shape. */
  onHeader?: (columns: readonly string[]) => void;
}

export async function* csvRecords(
  chunks: AsyncIterable<Uint8Array>,
  name = 'csv',
  options: CsvRecordOptions = {}
): AsyncGenerator<Record<string, string>> {
  const decoder = new TextDecoder();
  let headers: string[] | null = null;
  let cells: string[] = [];
  let cell = '';
  let quoted = false;
  let closedQuote = false;
  let atStart = true;

  function finishRow(): Record<string, string> | null {
    cells.push(cell);
    cell = '';
    closedQuote = false;
    const values = cells;
    cells = [];
    if (!values.some((value) => value.trim())) return null;
    if (!headers) {
      headers = values.map((value) => value.trim());
      if (headers.some((value) => !value) || new Set(headers).size !== headers.length) {
        throw new Error(`${name}: missing or duplicate CSV header`);
      }
      options.onHeader?.(headers);
      return null;
    }
    const header = headers;
    if (values.length !== header.length) {
      throw new Error(`${name}: row has ${values.length} columns, expected ${header.length}`);
    }
    const record: Record<string, string> = {};
    for (let column = 0; column < header.length; column++) record[header[column]] = values[column].trim();
    return record;
  }

  function* feed(text: string): Generator<Record<string, string>> {
    if (atStart && text) {
      text = text.replace(/^\uFEFF/, '');
      atStart = false;
    }
    for (let i = 0; i < text.length; i++) {
      const char = text[i];
      if (quoted) {
        if (char !== '"') {
          cell += char;
          continue;
        }
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
          continue;
        }
        quoted = false;
        closedQuote = true;
        continue;
      }
      if (char === '"') {
        if (cell || closedQuote) throw new Error(`${name}: unexpected CSV quote`);
        quoted = true;
        continue;
      }
      if (char === ',') {
        cells.push(cell);
        cell = '';
        closedQuote = false;
        continue;
      }
      if (char === '\r' || char === '\n') {
        if (char === '\r' && text[i + 1] === '\n') i++;
        const record = finishRow();
        if (record) yield record;
        continue;
      }
      if (closedQuote) throw new Error(`${name}: text after a closing CSV quote`);
      cell += char;
    }
  }

  for await (const chunk of chunks) yield* feed(decoder.decode(chunk, { stream: true }));
  yield* feed(decoder.decode());
  if (quoted) throw new Error(`${name}: unclosed CSV quote`);
  // A final record without a trailing newline.
  if (cell || cells.length || closedQuote) yield* feed('\n');
}

// ---------------------------------------------------------------------------
// Join table
// ---------------------------------------------------------------------------

/**
 * LOC_GUID -> coordinate join table.
 *
 * Parallel typed arrays keep the map value a small integer: a Map<string, {lat, lon, ...}> would
 * allocate an object per location (millions across Ontario), while a Map<string, number> cannot
 * hold a WGS84 pair plus the source bit exactly in one double.
 */
class LocationTable {
  private readonly index = new Map<string, number>();
  private lat = new Int32Array(1024);
  private lon = new Int32Array(1024);
  private blockface = new Uint8Array(1024);
  private count = 0;

  get size(): number {
    return this.count;
  }

  /** Row index for a LOC_GUID, or -1. */
  indexOf(guid: string): number {
    return this.index.get(guid) ?? -1;
  }

  latitude(row: number): number {
    return this.lat[row];
  }

  longitude(row: number): number {
    return this.lon[row];
  }

  isBlockface(row: number): boolean {
    return this.blockface[row] === 1;
  }

  /** Returns false when the GUID already existed; a blockface point upgrades a building one. */
  add(guid: string, lat: number, lon: number, blockface: boolean): boolean {
    const existing = this.index.get(guid);
    if (existing !== undefined) {
      if (blockface && this.blockface[existing] === 0) {
        this.lat[existing] = lat;
        this.lon[existing] = lon;
        this.blockface[existing] = 1;
      }
      return false;
    }
    if (this.count === this.lat.length) this.grow();
    const row = this.count++;
    this.index.set(guid, row);
    this.lat[row] = lat;
    this.lon[row] = lon;
    this.blockface[row] = blockface ? 1 : 0;
    return true;
  }

  private grow(): void {
    const capacity = this.lat.length * 2;
    const lat = new Int32Array(capacity);
    lat.set(this.lat);
    this.lat = lat;
    const lon = new Int32Array(capacity);
    lon.set(this.lon);
    this.lon = lon;
    const blockface = new Uint8Array(capacity);
    blockface.set(this.blockface);
    this.blockface = blockface;
  }
}

/** Fixed-point WGS84 range check shared by the location and address passes. */
function isPointInRange(lat: number, lon: number): boolean {
  return (
    Number.isSafeInteger(lat) &&
    Number.isSafeInteger(lon) &&
    Math.abs(lat) <= 90_000_000 &&
    Math.abs(lon) <= 180_000_000
  );
}

// ---------------------------------------------------------------------------
// Region accumulation
// ---------------------------------------------------------------------------

interface StreetBuilder {
  key: string;
  tokens: number[];
  lats: number[];
  lons: number[];
  flags: number[];
  civicMin: number;
  civicMax: number;
  /** Raw civic strings the token formula cannot express, deduplicated per street. */
  overflow: Map<string, number> | null;
}

interface RegionBuilder {
  cityKey: string;
  city: string;
  streets: Map<string, StreetBuilder>;
  /** Region-local OVERFLOW strings; a civic token with suffix 31 indexes this list. */
  overflow: string[];
}

export interface AddressIndexBbox {
  minLat: number;
  minLon: number;
  maxLat: number;
  maxLon: number;
}

export interface BuiltAddressRegion {
  id: number;
  cityKey: string;
  city: string;
  bytes: Uint8Array;
  bbox: AddressIndexBbox;
  streetCount: number;
  addressCount: number;
  pointCount: number;
  overflowCount: number;
}

export interface AddressIndexSample {
  cityKey: string;
  streetKey: string;
  civic: string;
  lat: number;
  lon: number;
  coordSource: 'BF' | 'BG';
  hasUnit: boolean;
  hasPostal: boolean;
}

export interface AddressIndexBuildStats {
  locationRows: number;
  addressRows: number;
  locationBlockface: number;
  locationBuilding: number;
  locationWithoutCoordinates: number;
  locationInvalidCoordinates: number;
  duplicateLocationGuids: number;
  skippedNoCity: number;
  skippedNoProvince: number;
  skippedOtherProvince: number;
  skippedNotSelected: number;
  /** Rows the Locations join could not resolve (join mode). */
  skippedNoLocation: number;
  /** Rows with no inline blockface or building coordinates (inline mode). */
  skippedNoCoordinates: number;
  skippedUnnormalizable: number;
  skippedNoStreet: number;
  skippedInvalidCoordinates: number;
}

export interface AddressIndexProgress {
  phase: 'locations' | 'addresses';
  rows: number;
  regions: number;
}

export interface AddressIndexBuildInput {
  addressSources: CsvChunkSource[];
  /**
   * Locations CSVs, as shipped up to the June 2026 release. Optional: since December 2026
   * the Addresses file carries the coordinates inline and the archive has no Locations table.
   * Supplying this keeps the LOC_GUID join; omitting it reads each row's own columns.
   */
  locationSources?: CsvChunkSource[];
  province: string;
  /** Asked once per city key; false means the city is never buffered. Default: all. */
  selectRegion?: (cityKey: string) => boolean;
  /** Region id written into the header. Default: index after sorting regions by city key. */
  regionId?: (cityKey: string) => number;
  /** Called after each region is encoded, in city-key order. */
  onRegion?: (region: BuiltAddressRegion) => void;
  /** First N address rows per city kept as round-trip samples. */
  sampleLimit?: number;
  onProgress?: (event: AddressIndexProgress) => void;
}

export interface AddressIndexBuildResult {
  province: string;
  regions: BuiltAddressRegion[];
  stats: AddressIndexBuildStats;
  samples: AddressIndexSample[];
}

const PROGRESS_ROWS = 100_000;

function emptyStats(): AddressIndexBuildStats {
  return {
    locationRows: 0,
    addressRows: 0,
    locationBlockface: 0,
    locationBuilding: 0,
    locationWithoutCoordinates: 0,
    locationInvalidCoordinates: 0,
    duplicateLocationGuids: 0,
    skippedNoCity: 0,
    skippedNoProvince: 0,
    skippedOtherProvince: 0,
    skippedNotSelected: 0,
    skippedNoLocation: 0,
    skippedNoCoordinates: 0,
    skippedUnnormalizable: 0,
    skippedNoStreet: 0,
    skippedInvalidCoordinates: 0,
  };
}

/**
 * Civic token for one stored address, allocating an OVERFLOW entry when the formula cannot
 * express the string. Standard tokens also update the street's numeric range.
 */
function civicTokenFor(rawCivic: string, street: StreetBuilder, region: RegionBuilder): number {
  const parsed = parseCivicNumber(rawCivic);
  if (
    parsed &&
    parsed.numeric !== null &&
    /^[A-Z]?$/.test(parsed.suffix) &&
    (parsed.fraction === '' || parsed.fraction === '1/2')
  ) {
    const token = civicToken(
      parsed.numeric,
      parsed.fraction === '1/2',
      parsed.suffix ? parsed.suffix.charCodeAt(0) - 64 : 0
    );
    street.civicMin = Math.min(street.civicMin, parsed.numeric);
    street.civicMax = Math.max(street.civicMax, parsed.numeric);
    return token;
  }

  const raw = normalizeOverflowCivic(parsed?.raw ?? rawCivic);
  if (!street.overflow) street.overflow = new Map();
  let index = street.overflow.get(raw);
  if (index === undefined) {
    index = region.overflow.length;
    region.overflow.push(raw);
    street.overflow.set(raw, index);
  }
  return overflowCivicToken(index);
}

// ---------------------------------------------------------------------------
// Encoding
// ---------------------------------------------------------------------------

/** LEB128 civic-token deltas: first absolute, then non-negative differences. */
export function encodeCivicDeltas(tokens: ReadonlyArray<number>): Uint8Array {
  const writer = new ByteWriter(tokens.length || 1);
  let previous = 0;
  for (const token of tokens) {
    if (!Number.isSafeInteger(token) || token < previous) {
      throw new Error(`Civic tokens must be non-decreasing: ${token} after ${previous}`);
    }
    writer.varint(token - previous);
    previous = token;
  }
  return writer.toBytes();
}

interface StreetWriters {
  streets: ByteWriter;
  meta: ByteWriter;
  civics: ByteWriter;
  pointIds: ByteWriter;
  points: ByteWriter;
  flags: ByteWriter;
}

function emptyBbox(): AddressIndexBbox {
  return { minLat: Infinity, minLon: Infinity, maxLat: -Infinity, maxLon: -Infinity };
}

function expandBbox(bbox: AddressIndexBbox, lat: number, lon: number): AddressIndexBbox {
  return {
    minLat: Math.min(bbox.minLat, lat),
    minLon: Math.min(bbox.minLon, lon),
    maxLat: Math.max(bbox.maxLat, lat),
    maxLon: Math.max(bbox.maxLon, lon),
  };
}

function unionBbox(a: AddressIndexBbox, b: AddressIndexBbox): AddressIndexBbox {
  return {
    minLat: Math.min(a.minLat, b.minLat),
    minLon: Math.min(a.minLon, b.minLon),
    maxLat: Math.max(a.maxLat, b.maxLat),
    maxLon: Math.max(a.maxLon, b.maxLon),
  };
}

/** Encode one street's six parallel streams and return its counts and point extent. */
function encodeStreet(
  street: StreetBuilder,
  bytes: Uint8Array,
  previousStreet: Uint8Array,
  writers: StreetWriters
): { addresses: number; points: number; bbox: AddressIndexBbox } {
  // STREETS: front-coded against the previous key in UTF-8 byte order.
  let common = 0;
  while (
    common < previousStreet.length &&
    common < bytes.length &&
    previousStreet[common] === bytes[common]
  ) {
    common++;
  }
  writers.streets.varint(common);
  writers.streets.varint(bytes.length - common);
  writers.streets.bytes(bytes.subarray(common));

  const order = Array.from(street.tokens.keys()).sort(
    (a, b) => street.tokens[a] - street.tokens[b] || a - b
  );

  // STREET_META: addressCount, civicMin, civicMax.
  writers.meta.varint(order.length);
  writers.meta.varint(Number.isFinite(street.civicMin) ? street.civicMin : 0);
  writers.meta.varint(Number.isFinite(street.civicMax) ? street.civicMax : 0);

  // CIVICS: deltas within the street, in civic order.
  writers.civics.bytes(encodeCivicDeltas(order.map((address) => street.tokens[address])));

  // POINT_IDS + POINTS: dedupe against the previous address only. After the civic sort,
  // units of one building and neighbouring civics on one blockface are adjacent, so this
  // captures the shared points without a per-street map.
  const lat: number[] = [];
  const lon: number[] = [];
  let bbox = emptyBbox();
  for (const address of order) {
    const addressLat = street.lats[address];
    const addressLon = street.lons[address];
    const last = lat.length - 1;
    let pointId: number;
    if (last >= 0 && lat[last] === addressLat && lon[last] === addressLon) {
      pointId = last;
    } else {
      lat.push(addressLat);
      lon.push(addressLon);
      pointId = lat.length - 1;
    }
    writers.pointIds.varint(pointId);
    writers.flags.u8(street.flags[address]);
    bbox = expandBbox(bbox, addressLat, addressLon);
  }

  let previousLat = 0;
  let previousLon = 0;
  for (let point = 0; point < lat.length; point++) {
    writers.points.zigzag(lat[point] - previousLat);
    writers.points.zigzag(lon[point] - previousLon);
    previousLat = lat[point];
    previousLon = lon[point];
  }

  return { addresses: order.length, points: lat.length, bbox };
}

function bytesOf(map: Map<string, Uint8Array>, key: string): Uint8Array {
  const bytes = map.get(key);
  if (!bytes) throw new Error(`Missing encoded street: ${key}`);
  return bytes;
}

function encodeRegion(region: RegionBuilder, id: number): BuiltAddressRegion {
  const streetKeys = [...region.streets.keys()];
  const encodedKeys = new Map(streetKeys.map((key) => [key, encoder.encode(key)]));
  streetKeys.sort((a, b) => compareBytes(bytesOf(encodedKeys, a), bytesOf(encodedKeys, b)));

  const writers: StreetWriters = {
    streets: new ByteWriter(),
    meta: new ByteWriter(),
    civics: new ByteWriter(),
    pointIds: new ByteWriter(),
    points: new ByteWriter(),
    flags: new ByteWriter(),
  };
  let previousStreet: Uint8Array = new Uint8Array(0);
  let addressCount = 0;
  let pointCount = 0;
  let bbox = emptyBbox();

  for (const key of streetKeys) {
    const street = region.streets.get(key);
    if (!street) throw new Error(`Missing street: ${key}`);
    const bytes = bytesOf(encodedKeys, key);
    const encoded = encodeStreet(street, bytes, previousStreet, writers);
    previousStreet = bytes;
    addressCount += encoded.addresses;
    pointCount += encoded.points;
    bbox = unionBbox(bbox, encoded.bbox);
  }

  const overflow = new ByteWriter();
  for (const value of region.overflow) {
    const bytes = encoder.encode(value);
    overflow.varint(bytes.length);
    overflow.bytes(bytes);
  }

  const payloads: Array<{ id: number; data: Uint8Array }> = [
    { id: ADDRESS_INDEX_SECTIONS.STREETS, data: writers.streets.toBytes() },
    { id: ADDRESS_INDEX_SECTIONS.STREET_META, data: writers.meta.toBytes() },
    { id: ADDRESS_INDEX_SECTIONS.CIVICS, data: writers.civics.toBytes() },
    { id: ADDRESS_INDEX_SECTIONS.POINT_IDS, data: writers.pointIds.toBytes() },
    { id: ADDRESS_INDEX_SECTIONS.POINTS, data: writers.points.toBytes() },
    { id: ADDRESS_INDEX_SECTIONS.FLAGS, data: writers.flags.toBytes() },
    { id: ADDRESS_INDEX_SECTIONS.OVERFLOW, data: overflow.toBytes() },
  ];

  const headerSize = 4 + 2 + 2 + 4 + 16 + 12 + 1 + payloads.length * 9;
  let total = headerSize;
  for (const payload of payloads) total += payload.data.length;

  const out = new ByteWriter(total);
  out.u8(0x4e); // N
  out.u8(0x41); // A
  out.u8(0x52); // R
  out.u8(0x49); // I
  out.u16(ADDRESS_INDEX_VERSION);
  out.u16(0);
  out.u32(id);
  out.i32(bbox.minLat);
  out.i32(bbox.minLon);
  out.i32(bbox.maxLat);
  out.i32(bbox.maxLon);
  out.u32(streetKeys.length);
  out.u32(addressCount);
  out.u32(pointCount);
  out.u8(payloads.length);
  let offset = headerSize;
  for (const payload of payloads) {
    out.u8(payload.id);
    out.u32(offset);
    out.u32(payload.data.length);
    offset += payload.data.length;
  }
  for (const payload of payloads) out.bytes(payload.data);
  if (out.size !== total) throw new Error(`Region encoded to ${out.size} bytes, expected ${total}`);

  return {
    id,
    cityKey: region.cityKey,
    city: region.city,
    bytes: out.toBytes(),
    bbox: {
      minLat: bbox.minLat / 1e5,
      minLon: bbox.minLon / 1e5,
      maxLat: bbox.maxLat / 1e5,
      maxLon: bbox.maxLon / 1e5,
    },
    streetCount: streetKeys.length,
    addressCount,
    pointCount,
    overflowCount: region.overflow.length,
  };
}

// ---------------------------------------------------------------------------
// Build passes
// ---------------------------------------------------------------------------

async function loadLocations(
  input: AddressIndexBuildInput,
  stats: AddressIndexBuildStats
): Promise<LocationTable> {
  const locations = new LocationTable();
  for (const source of input.locationSources ?? []) {
    for await (const row of csvRecords(source.chunks, source.name)) {
      stats.locationRows++;
      const guid = (row.LOC_GUID ?? '').trim();
      if (!guid) continue;
      const coords = narCoordinates(row);
      if (!coords) {
        stats.locationWithoutCoordinates++;
        continue;
      }
      const lat = Math.round(coords.lat * 1e5);
      const lon = Math.round(coords.lon * 1e5);
      if (!isPointInRange(lat, lon)) {
        stats.locationInvalidCoordinates++;
        continue;
      }
      if (coords.source === 'BF') stats.locationBlockface++;
      else stats.locationBuilding++;
      if (!locations.add(guid, lat, lon, coords.source === 'BF')) stats.duplicateLocationGuids++;
    }
    input.onProgress?.({ phase: 'locations', rows: stats.locationRows, regions: 0 });
  }
  return locations;
}

interface AddressContext {
  input: AddressIndexBuildInput;
  stats: AddressIndexBuildStats;
  locations: LocationTable;
  /** True when Locations CSVs were supplied: join by LOC_GUID instead of inline columns. */
  usesLocationJoin: boolean;
  regions: Map<string, RegionBuilder>;
  selection: Map<string, boolean>;
  samples: AddressIndexSample[];
  sampleCounts: Map<string, number>;
}

interface ResolvedAddressPoint {
  lat: number;
  lon: number;
  /** The point came from the blockface rep-point, not the building point. */
  blockface: boolean;
}

/**
 * Coordinates for one address row.
 *
 * Join mode (Locations supplied, 202606 and earlier) keeps the existing behaviour exactly:
 * the row must resolve through LOC_GUID, and the location's blockface flag is the source.
 * Inline mode (202612+) reads the row's own columns with the same BF-over-BG preference.
 */
function resolveAddressPoint(context: AddressContext, row: Record<string, string>): ResolvedAddressPoint | null {
  if (context.usesLocationJoin) {
    const guid = (row.LOC_GUID ?? '').trim();
    const location = guid ? context.locations.indexOf(guid) : -1;
    if (location < 0) return null;
    return {
      lat: context.locations.latitude(location) / 1e5,
      lon: context.locations.longitude(location) / 1e5,
      blockface: context.locations.isBlockface(location),
    };
  }
  const inline = narCoordinates(row);
  if (!inline) return null;
  return { lat: inline.lat, lon: inline.lon, blockface: inline.source === 'BF' };
}

/** Ask «selectRegion» once per city key and remember the answer for the rest of the stream. */
function selectedCity(cityKey: string, input: AddressIndexBuildInput, selection: Map<string, boolean>): boolean {
  let selected = selection.get(cityKey);
  if (selected === undefined) {
    selected = input.selectRegion ? input.selectRegion(cityKey) : true;
    selection.set(cityKey, selected);
  }
  return selected;
}

function storeAddress(
  context: AddressContext,
  normalized: NormalizedOdaRow,
  lat: number,
  lon: number,
  blockface: boolean
): void {
  let region = context.regions.get(normalized.cityKey);
  if (!region) {
    region = { cityKey: normalized.cityKey, city: normalized.city, streets: new Map(), overflow: [] };
    context.regions.set(normalized.cityKey, region);
  }
  let street = region.streets.get(normalized.streetKey);
  if (!street) {
    street = {
      key: normalized.streetKey,
      tokens: [],
      lats: [],
      lons: [],
      flags: [],
      civicMin: Infinity,
      civicMax: -Infinity,
      overflow: null,
    };
    region.streets.set(normalized.streetKey, street);
  }

  const flags =
    (normalized.unit ? ADDRESS_FLAG_HAS_UNIT : 0) |
    (normalized.postalCode ? ADDRESS_FLAG_HAS_POSTAL : 0) |
    (blockface ? ADDRESS_FLAG_COORD_BF : 0);
  street.tokens.push(civicTokenFor(normalized.civicNumber, street, region));
  street.lats.push(lat);
  street.lons.push(lon);
  street.flags.push(flags);

  const sampleLimit = context.input.sampleLimit;
  if (!sampleLimit) return;
  const sampled = context.sampleCounts.get(normalized.cityKey) ?? 0;
  if (sampled >= sampleLimit) return;
  context.sampleCounts.set(normalized.cityKey, sampled + 1);
  context.samples.push({
    cityKey: normalized.cityKey,
    streetKey: normalized.streetKey,
    civic: normalized.civicNumber,
    lat: normalized.lat,
    lon: normalized.lon,
    coordSource: blockface ? 'BF' : 'BG',
    hasUnit: Boolean(normalized.unit),
    hasPostal: Boolean(normalized.postalCode),
  });
}

function addAddressRow(context: AddressContext, row: Record<string, string>): void {
  const city = narRowCity(row);
  if (!city) {
    context.stats.skippedNoCity++;
    return;
  }
  const province = narRowProvince(row);
  if (!province) {
    context.stats.skippedNoProvince++;
    return;
  }
  if (province !== context.input.province) {
    context.stats.skippedOtherProvince++;
    return;
  }
  const cityKey = buildCityKey(city, province);
  if (!selectedCity(cityKey, context.input, context.selection)) {
    context.stats.skippedNotSelected++;
    return;
  }

  const point = resolveAddressPoint(context, row);
  if (!point) {
    if (context.usesLocationJoin) context.stats.skippedNoLocation++;
    else context.stats.skippedNoCoordinates++;
    return;
  }
  const normalized = normalizeNarRow(row, { lat: point.lat, lon: point.lon });
  if (!normalized) {
    context.stats.skippedUnnormalizable++;
    return;
  }
  if (!normalized.streetKey) {
    context.stats.skippedNoStreet++;
    return;
  }
  const lat = Math.round(normalized.lat * 1e5);
  const lon = Math.round(normalized.lon * 1e5);
  if (!isPointInRange(lat, lon)) {
    context.stats.skippedInvalidCoordinates++;
    return;
  }
  storeAddress(context, normalized, lat, lon, point.blockface);
}

async function accumulateRegions(
  input: AddressIndexBuildInput,
  locations: LocationTable,
  stats: AddressIndexBuildStats,
  usesLocationJoin: boolean
): Promise<{ regions: Map<string, RegionBuilder>; samples: AddressIndexSample[] }> {
  const context: AddressContext = {
    input,
    stats,
    locations,
    usesLocationJoin,
    regions: new Map(),
    selection: new Map(),
    samples: [],
    sampleCounts: new Map(),
  };
  for (const source of input.addressSources) {
    for await (const row of csvRecords(source.chunks, source.name)) {
      stats.addressRows++;
      if (stats.addressRows % PROGRESS_ROWS === 0) {
        input.onProgress?.({ phase: 'addresses', rows: stats.addressRows, regions: context.regions.size });
      }
      addAddressRow(context, row);
    }
  }
  return { regions: context.regions, samples: context.samples };
}

/** Encode in city-key order so a full build is deterministic; ids come from the caller when the artifact set already has them. */
function encodeRegions(input: AddressIndexBuildInput, regions: Map<string, RegionBuilder>): BuiltAddressRegion[] {
  const cityKeys = [...regions.keys()];
  const encodedKeys = new Map(cityKeys.map((key) => [key, encoder.encode(key)]));
  cityKeys.sort((a, b) => compareBytes(bytesOf(encodedKeys, a), bytesOf(encodedKeys, b)));

  const built: BuiltAddressRegion[] = [];
  for (let index = 0; index < cityKeys.length; index++) {
    const cityKey = cityKeys[index];
    const region = regions.get(cityKey);
    if (!region) throw new Error(`Missing region: ${cityKey}`);
    const id = input.regionId ? input.regionId(cityKey) : index;
    const encoded = encodeRegion(region, id);
    built.push(encoded);
    input.onRegion?.(encoded);
  }
  return built;
}

export async function buildAddressIndex(input: AddressIndexBuildInput): Promise<AddressIndexBuildResult> {
  const stats = emptyStats();
  const usesLocationJoin = (input.locationSources?.length ?? 0) > 0;
  const locations = await loadLocations(input, stats);
  const { regions, samples } = await accumulateRegions(input, locations, stats, usesLocationJoin);
  const built = encodeRegions(input, regions);
  return { province: input.province, regions: built, stats, samples };
}

// ---------------------------------------------------------------------------
// Archive shape / coordinate coverage
// ---------------------------------------------------------------------------

/**
 * Columns the builder needs, grouped: one member of each group is enough.
 * Mailing fields are preferred but official/CSD fallbacks are always accepted.
 */
const REQUIRED_ADDRESS_COLUMN_GROUPS: ReadonlyArray<readonly string[]> = [
  ['CIVIC_NO'],
  ['MAIL_MUN_NAME', 'CSD_ENG_NAME'],
  ['MAIL_STREET_NAME', 'OFFICIAL_STREET_NAME'],
  ['MAIL_PROV_ABVN', 'PROV_CODE'],
];

export interface NarAddressCoverage {
  province: string;
  parts: Array<{ name: string; rows: number }>;
  /** Header columns of the first part. */
  columns: string[];
  rows: number;
  /** Rows resolved to the blockface rep-point. */
  blockface: number;
  /** Rows resolved to the building point because no blockface point existed. */
  building: number;
  /** Rows with neither coordinate pair. */
  missing: number;
  /** Rows carrying both pairs (blockface wins; counted for information). */
  both: number;
  otherProvince: number;
  noCity: number;
  distinctCityKeys: number;
}

function validateAddressColumns(name: string, columns: readonly string[]): void {
  const present = new Set(columns);
  for (const group of REQUIRED_ADDRESS_COLUMN_GROUPS) {
    if (!group.some((column) => present.has(column))) {
      throw new Error(`${name}: missing required column (one of ${group.join(', ')}`);
    }
  }
  const hasCoordinatePair = ['BF_REPPOINT', 'BG'].some(
    (prefix) => present.has(`${prefix}_LATITUDE`) && present.has(`${prefix}_LONGITUDE`)
  );
  if (!hasCoordinatePair) {
    throw new Error(`${name}: no coordinate columns (BF_REPPOINT_* or BG_*)`);
  }
}

/**
 * Stream the Addresses parts and report their shape and coordinate coverage, without
 * building anything. Validates the header of every part and the inline coordinate columns,
 * which is what a release-format switch has to prove before a build is trusted.
 */
export async function inspectAddressCoverage(input: {
  addressSources: CsvChunkSource[];
  province: string;
}): Promise<NarAddressCoverage> {
  const coverage: NarAddressCoverage = {
    province: input.province,
    parts: [],
    columns: [],
    rows: 0,
    blockface: 0,
    building: 0,
    missing: 0,
    both: 0,
    otherProvince: 0,
    noCity: 0,
    distinctCityKeys: 0,
  };
  const cityKeys = new Set<string>();

  for (const source of input.addressSources) {
    let columns: readonly string[] = [];
    let partRows = 0;
    for await (const row of csvRecords(source.chunks, source.name, {
      onHeader: (header) => {
        columns = header;
      },
    })) {
      coverage.rows++;
      partRows++;
      const city = narRowCity(row);
      const province = narRowProvince(row);
      if (!city) coverage.noCity++;
      if (province !== input.province) {
        coverage.otherProvince++;
        continue;
      }
      if (city) cityKeys.add(buildCityKey(city, province));
      const blockface =
        Boolean((row.BF_REPPOINT_LATITUDE ?? '').trim()) && Boolean((row.BF_REPPOINT_LONGITUDE ?? '').trim());
      const building = Boolean((row.BG_LATITUDE ?? '').trim()) && Boolean((row.BG_LONGITUDE ?? '').trim());
      if (blockface) coverage.blockface++;
      else if (building) coverage.building++;
      else coverage.missing++;
      if (blockface && building) coverage.both++;
    }
    validateAddressColumns(source.name, columns);
    if (coverage.columns.length === 0) coverage.columns = [...columns];
    coverage.parts.push({ name: source.name, rows: partRows });
  }

  coverage.distinctCityKeys = cityKeys.size;
  return coverage;
}
