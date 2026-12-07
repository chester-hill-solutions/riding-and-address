/**
 * NARIDX v1: the packed per-city address block index.
 *
 * The index is the client-side half of address search: CanCoder builds one artifact per
 * CanCoder city region, the browser downloads that region (gzip on the wire) and answers
 * street/address queries from memory without a round trip.
 *
 * Everything here is environment-neutral (Uint8Array + TextEncoder/TextDecoder) so the same
 * reader runs in a Worker, in a browser and in the Node test suite. The builder lives in
 * scripts/lib/address-index-build.ts.
 *
 * Layout (all integers little-endian):
 *
 *   header
 *     magic     4 bytes  "NARI"
 *     version   u16      ADDRESS_INDEX_VERSION
 *     flags     u16      reserved, 0 in v1
 *     regionId  u32      index into the manifest's region list
 *     bbox      4 x i32  minLat, minLon, maxLat, maxLon at 1e-5 degrees
 *     counts    3 x u32  streetCount, addressCount, pointCount
 *     sections  u8 count, then count x (id u8, offset u32, length u32)
 *
 * Section offsets are absolute from the start of the artifact. Section ids are listed in
 * ADDRESS_INDEX_SECTIONS; UNITS and POSTALS are reserved and never emitted in v1.
 */

import { parseCivicNumber } from './oda-normalize';

export const ADDRESS_INDEX_MAGIC = 'NARI';
export const ADDRESS_INDEX_VERSION = 1;

/** Section ids. 8 and 9 are reserved for the unit and postal tables of a later wave. */
export const ADDRESS_INDEX_SECTIONS = {
  STREETS: 1,
  STREET_META: 2,
  CIVICS: 3,
  POINT_IDS: 4,
  POINTS: 5,
  FLAGS: 6,
  OVERFLOW: 7,
  UNITS: 8,
  POSTALS: 9,
} as const;

export const ADDRESS_FLAG_HAS_UNIT = 1 << 0;
export const ADDRESS_FLAG_HAS_POSTAL = 1 << 1;
/** The row's coordinates came from the blockface rep-point rather than the building point. */
export const ADDRESS_FLAG_COORD_BF = 1 << 2;

/** The low 5 bits of a civic token hold the suffix code; 31 marks an OVERFLOW reference. */
const CIVIC_SUFFIX_OVERFLOW = 31;
const CIVIC_TOKEN_RADIX = 32;

/**
 * Civic token: (numeric * 2 + halfFlag) * 32 + suffixCode.
 *
 * halfFlag distinguishes `12` from `12 1/2`; suffixCode is A=1 .. Z=26, 0 for no suffix.
 * Anything the formula cannot express (other fractions, multi-letter suffixes, unparseable
 * strings) is written to OVERFLOW and referenced as overflowIndex * 64 + 31.
 */
export function civicToken(numeric: number, half: boolean, suffixCode: number): number {
  if (!Number.isSafeInteger(numeric) || numeric < 0) throw new Error(`Civic numeric must be a non-negative integer: ${numeric}`);
  if (!Number.isSafeInteger(suffixCode) || suffixCode < 0 || suffixCode >= CIVIC_SUFFIX_OVERFLOW) {
    throw new Error(`Civic suffix code out of range: ${suffixCode}`);
  }
  return (numeric * 2 + (half ? 1 : 0)) * CIVIC_TOKEN_RADIX + suffixCode;
}

export function overflowCivicToken(overflowIndex: number): number {
  if (!Number.isSafeInteger(overflowIndex) || overflowIndex < 0) throw new Error(`Overflow index must be a non-negative integer: ${overflowIndex}`);
  return overflowIndex * 64 + CIVIC_SUFFIX_OVERFLOW;
}

export interface DecodedCivicToken {
  numeric: number;
  half: boolean;
  /** 0 for no suffix, 1..26 for A..Z, 31 for an OVERFLOW reference. */
  suffixCode: number;
  /** Set only when `suffixCode` is 31. */
  overflowIndex: number | null;
}

export function decodeCivicToken(token: number): DecodedCivicToken {
  const suffixCode = token % CIVIC_TOKEN_RADIX;
  if (suffixCode === CIVIC_SUFFIX_OVERFLOW) {
    return { numeric: 0, half: false, suffixCode, overflowIndex: Math.floor(token / 64) };
  }
  const rest = Math.floor(token / CIVIC_TOKEN_RADIX);
  return { numeric: Math.floor(rest / 2), half: rest % 2 === 1, suffixCode, overflowIndex: null };
}

export interface CivicQueryToken {
  /** The standard token, or -1 when the query must be resolved through OVERFLOW. */
  token: number;
  /** Normalized raw string to look for in OVERFLOW, or null for a standard token. */
  overflowRaw: string | null;
}

/** Canonical form of a civic string stored in OVERFLOW: upper-case, trimmed, single-spaced. */
export function normalizeOverflowCivic(raw: string): string {
  return raw.trim().toUpperCase().replace(/\s+/g, ' ');
}

/** Encode a caller's civic string the same way the builder encoded stored civics. */
export function civicQueryToken(raw: string): CivicQueryToken {
  const parsed = parseCivicNumber(raw);
  if (parsed && parsed.numeric !== null) {
    const suffix = parsed.suffix;
    if ((parsed.fraction === '' || parsed.fraction === '1/2') && /^[A-Z]?$/.test(suffix)) {
      return {
        token: civicToken(parsed.numeric, parsed.fraction === '1/2', suffix ? suffix.charCodeAt(0) - 64 : 0),
        overflowRaw: null,
      };
    }
  }
  return { token: -1, overflowRaw: normalizeOverflowCivic(parsed?.raw ?? raw) };
}

/** Growable little-endian byte writer shared by the builder and the format tests. */
export class ByteWriter {
  private buffer: Uint8Array;
  private length = 0;

  constructor(initialCapacity = 256) {
    this.buffer = new Uint8Array(Math.max(16, initialCapacity));
  }

  private ensure(extra: number): void {
    if (this.length + extra <= this.buffer.length) return;
    let capacity = this.buffer.length;
    while (capacity < this.length + extra) capacity *= 2;
    const next = new Uint8Array(capacity);
    next.set(this.buffer.subarray(0, this.length));
    this.buffer = next;
  }

  u8(value: number): void {
    this.ensure(1);
    this.buffer[this.length++] = value & 0xff;
  }

  u16(value: number): void {
    this.u8(value);
    this.u8(value >>> 8);
  }

  u32(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0 || value > 0xffffffff) throw new Error(`u32 out of range: ${value}`);
    this.u8(value);
    this.u8(value >>> 8);
    this.u8(value >>> 16);
    this.u8(value >>> 24);
  }

  i32(value: number): void {
    if (!Number.isInteger(value) || value < -0x80000000 || value > 0x7fffffff) throw new Error(`i32 out of range: ${value}`);
    this.u32(value >>> 0);
  }

  /** LEB128 for non-negative safe integers (bitwise operators are avoided above 32 bits). */
  varint(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`varint needs a non-negative safe integer: ${value}`);
    while (value >= 0x80) {
      this.u8((value % 128) | 0x80);
      value = Math.floor(value / 128);
    }
    this.u8(value);
  }

  zigzag(value: number): void {
    if (!Number.isSafeInteger(value)) throw new Error(`zigzag needs a safe integer: ${value}`);
    this.varint(value >= 0 ? value * 2 : -value * 2 - 1);
  }

  bytes(data: Uint8Array): void {
    this.ensure(data.length);
    this.buffer.set(data, this.length);
    this.length += data.length;
  }

  get size(): number {
    return this.length;
  }

  toBytes(): Uint8Array {
    return this.buffer.slice(0, this.length);
  }
}

/** Bounds-checked reader counterpart to ByteWriter. */
export class ByteReader {
  offset: number;
  private readonly data: Uint8Array;
  private readonly end: number;

  constructor(data: Uint8Array, offset = 0, length = data.length - offset) {
    if (offset < 0 || length < 0 || offset + length > data.length) throw new Error('ByteReader range outside buffer');
    this.data = data;
    this.offset = offset;
    this.end = offset + length;
  }

  get remaining(): number {
    return this.end - this.offset;
  }

  u8(): number {
    if (this.offset >= this.end) throw new Error('Unexpected end of index section');
    return this.data[this.offset++];
  }

  u16(): number {
    return this.u8() | (this.u8() << 8);
  }

  u32(): number {
    return (this.u8() | (this.u8() << 8) | (this.u8() << 16) | (this.u8() << 24)) >>> 0;
  }

  i32(): number {
    return this.u32() | 0;
  }

  varint(): number {
    let result = 0;
    let scale = 1;
    for (let i = 0; i < 8; i++) {
      const byte = this.u8();
      result += (byte & 0x7f) * scale;
      if ((byte & 0x80) === 0) {
        if (!Number.isSafeInteger(result)) throw new Error('Varint exceeds safe integer range');
        return result;
      }
      scale *= 128;
    }
    throw new Error('Varint is too long');
  }

  zigzag(): number {
    const value = this.varint();
    return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
  }

  bytes(length: number): Uint8Array {
    if (length < 0 || this.offset + length > this.end) throw new Error('Unexpected end of index section');
    const slice = this.data.subarray(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }
}

export function compareBytes(a: Uint8Array, b: Uint8Array): number {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  }
  return a.length === b.length ? 0 : a.length < b.length ? -1 : 1;
}

export function startsWithBytes(value: Uint8Array, prefix: Uint8Array): boolean {
  if (prefix.length > value.length) return false;
  for (let i = 0; i < prefix.length; i++) if (value[i] !== prefix[i]) return false;
  return true;
}

export interface AddressIndexBbox {
  minLat: number;
  minLon: number;
  maxLat: number;
  maxLon: number;
}

export interface AddressIndexStreetSummary {
  streetKey: string;
  addressCount: number;
  civicMin: number;
  civicMax: number;
}

export interface AddressIndexMatch {
  lat: number;
  lon: number;
  hasUnit: boolean;
  hasPostal: boolean;
  coordSource: 'BF' | 'BG';
}

export interface AddressIndexSection {
  offset: number;
  length: number;
}

export interface AddressIndexHeader {
  version: number;
  flags: number;
  regionId: number;
  bbox: AddressIndexBbox;
  streetCount: number;
  addressCount: number;
  pointCount: number;
  sections: ReadonlyMap<number, AddressIndexSection>;
  /** Bytes consumed by the header, i.e. where the first section payload starts. */
  headerBytes: number;
}

/** Parse and validate just the NARIDX header, without decoding any section. */
export function readAddressIndexHeader(bytes: Uint8Array): AddressIndexHeader {
  const reader = new ByteReader(bytes);
  const magic = reader.bytes(4);
  if (magic[0] !== 0x4e || magic[1] !== 0x41 || magic[2] !== 0x52 || magic[3] !== 0x49) {
    throw new Error('Not a NARIDX artifact (bad magic)');
  }
  const version = reader.u16();
  if (version !== ADDRESS_INDEX_VERSION) throw new Error(`Unsupported NARIDX version: ${version}`);
  const flags = reader.u16();
  const regionId = reader.u32();
  const bbox: AddressIndexBbox = {
    minLat: reader.i32() / 1e5,
    minLon: reader.i32() / 1e5,
    maxLat: reader.i32() / 1e5,
    maxLon: reader.i32() / 1e5,
  };
  const streetCount = reader.u32();
  const addressCount = reader.u32();
  const pointCount = reader.u32();
  const sectionCount = reader.u8();
  const sections = new Map<number, AddressIndexSection>();
  for (let i = 0; i < sectionCount; i++) {
    const id = reader.u8();
    const offset = reader.u32();
    const length = reader.u32();
    if (sections.has(id)) throw new Error(`Duplicate section id ${id}`);
    if (offset + length > bytes.length) throw new Error(`Section ${id} runs past the end of the artifact`);
    sections.set(id, { offset, length });
  }
  return { version, flags, regionId, bbox, streetCount, addressCount, pointCount, sections, headerBytes: reader.offset };
}

const encoder = new TextEncoder();

function sectionBytes(
  sections: ReadonlyMap<number, AddressIndexSection>,
  bytes: Uint8Array,
  id: number,
  required: boolean
): Uint8Array {
  const entry = sections.get(id);
  if (!entry) {
    if (required) throw new Error(`Missing required section ${id}`);
    return new Uint8Array(0);
  }
  return bytes.subarray(entry.offset, entry.offset + entry.length);
}

function decodeStreets(section: Uint8Array, streetCount: number): { keys: string[]; bytes: Uint8Array[] } {
  const reader = new ByteReader(section);
  const decoder = new TextDecoder();
  const keys: string[] = [];
  const bytes: Uint8Array[] = [];
  let previous = new Uint8Array(0);
  while (reader.remaining > 0) {
    const common = reader.varint();
    const suffixLength = reader.varint();
    if (common > previous.length) throw new Error('Street front-code prefix exceeds the previous street');
    const suffix = reader.bytes(suffixLength);
    const current = new Uint8Array(common + suffixLength);
    current.set(previous.subarray(0, common));
    current.set(suffix, common);
    if (keys.length > 0 && compareBytes(current, previous) <= 0) {
      throw new Error(`Street table is not strictly sorted at entry ${keys.length}`);
    }
    keys.push(decoder.decode(current));
    bytes.push(current);
    previous = current;
  }
  if (keys.length !== streetCount) {
    throw new Error(`Street count mismatch: header ${streetCount}, decoded ${keys.length}`);
  }
  return { keys, bytes };
}

interface StreetMeta {
  addressCounts: number[];
  civicMin: number[];
  civicMax: number[];
  addressStart: Uint32Array;
}

function decodeStreetMeta(section: Uint8Array, streetCount: number, addressCount: number): StreetMeta {
  const reader = new ByteReader(section);
  const addressCounts: number[] = [];
  const civicMin: number[] = [];
  const civicMax: number[] = [];
  const addressStart = new Uint32Array(streetCount + 1);
  for (let street = 0; street < streetCount; street++) {
    const count = reader.varint();
    addressCounts.push(count);
    civicMin.push(reader.varint());
    civicMax.push(reader.varint());
    addressStart[street + 1] = addressStart[street] + count;
  }
  if (reader.remaining !== 0) throw new Error('Trailing bytes in STREET_META');
  if (addressStart[streetCount] !== addressCount) {
    throw new Error(`Address count mismatch: header ${addressCount}, street meta ${addressStart[streetCount]}`);
  }
  return { addressCounts, civicMin, civicMax, addressStart };
}

function decodeCivics(section: Uint8Array, streetCount: number, addressStart: Uint32Array): Uint32Array {
  const reader = new ByteReader(section);
  const tokens = new Uint32Array(addressStart[streetCount]);
  for (let street = 0; street < streetCount; street++) {
    let token = 0;
    for (let i = addressStart[street]; i < addressStart[street + 1]; i++) {
      token += reader.varint();
      if (token > 0xffffffff) throw new Error('Civic token exceeds u32');
      tokens[i] = token;
    }
  }
  if (reader.remaining !== 0) throw new Error('Trailing bytes in CIVICS');
  return tokens;
}

function decodePointIds(section: Uint8Array, addressCount: number): Uint32Array {
  const reader = new ByteReader(section);
  const pointIds = new Uint32Array(addressCount);
  for (let i = 0; i < addressCount; i++) pointIds[i] = reader.varint();
  if (reader.remaining !== 0) throw new Error('Trailing bytes in POINT_IDS');
  return pointIds;
}

function decodePoints(
  section: Uint8Array,
  streetCount: number,
  addressStart: Uint32Array,
  pointIds: Uint32Array,
  pointCount: number
): { pointStart: Uint32Array; lat: Int32Array; lon: Int32Array } {
  const reader = new ByteReader(section);
  // A street's point count is one past its largest local id (ids are dense from zero).
  const pointStart = new Uint32Array(streetCount + 1);
  for (let street = 0; street < streetCount; street++) {
    let maxId = -1;
    for (let i = addressStart[street]; i < addressStart[street + 1]; i++) maxId = Math.max(maxId, pointIds[i]);
    pointStart[street + 1] = pointStart[street] + maxId + 1;
  }
  if (pointStart[streetCount] !== pointCount) {
    throw new Error(`Point count mismatch: header ${pointCount}, decoded ${pointStart[streetCount]}`);
  }
  const lat = new Int32Array(pointCount);
  const lon = new Int32Array(pointCount);
  for (let street = 0; street < streetCount; street++) {
    let currentLat = 0;
    let currentLon = 0;
    for (let point = pointStart[street]; point < pointStart[street + 1]; point++) {
      currentLat += reader.zigzag();
      currentLon += reader.zigzag();
      if (Math.abs(currentLat) > 90_000_000 || Math.abs(currentLon) > 180_000_000) {
        throw new Error('Point outside WGS84 range');
      }
      lat[point] = currentLat;
      lon[point] = currentLon;
    }
  }
  if (reader.remaining !== 0) throw new Error('Trailing bytes in POINTS');
  return { pointStart, lat, lon };
}

function decodeOverflow(section: Uint8Array): string[] {
  const reader = new ByteReader(section);
  const decoder = new TextDecoder();
  const overflow: string[] = [];
  while (reader.remaining > 0) overflow.push(decoder.decode(reader.bytes(reader.varint())));
  return overflow;
}

function validateSections(input: {
  addressCount: number;
  streetCount: number;
  tokens: Uint32Array;
  pointIds: Uint32Array;
  pointStart: Uint32Array;
  addressStart: Uint32Array;
  overflow: string[];
  flags: Uint8Array;
}): void {
  if (input.flags.length !== input.addressCount) throw new Error('FLAGS length does not match address count');
  for (let i = 0; i < input.addressCount; i++) {
    const decoded = decodeCivicToken(input.tokens[i]);
    if (decoded.overflowIndex !== null && decoded.overflowIndex >= input.overflow.length) {
      throw new Error(`Address ${i} references missing OVERFLOW entry ${decoded.overflowIndex}`);
    }
  }
  for (let street = 0; street < input.streetCount; street++) {
    const points = input.pointStart[street + 1] - input.pointStart[street];
    for (let i = input.addressStart[street]; i < input.addressStart[street + 1]; i++) {
      if (input.pointIds[i] >= points) {
        throw new Error(`Address ${i} references point ${input.pointIds[i]} of ${points}`);
      }
    }
  }
}

/**
 * Loaded NARIDX region. Parsing is eager: the artifact is small (city regions are p50 ~0.5 KB,
 * max ~452 KB gzipped), and pre-decoding the varint streams is what makes queries warm.
 *
 * `parse` validates the structural invariants (sorted streets, non-decreasing civic tokens,
 * in-range point ids and overflow references) and throws rather than serve a corrupt region.
 */
export class AddressIndexReader {
  readonly regionId: number;
  readonly flags: number;
  readonly bbox: AddressIndexBbox;
  readonly streetCount: number;
  readonly addressCount: number;
  readonly pointCount: number;
  readonly streetKeys: readonly string[];
  readonly overflow: readonly string[];

  private readonly streetBytes: Uint8Array[];
  private readonly streetAddressCount: number[];
  private readonly streetCivicMin: number[];
  private readonly streetCivicMax: number[];
  private readonly addressStart: Uint32Array;
  private readonly tokens: Uint32Array;
  private readonly pointIds: Uint32Array;
  private readonly pointStart: Uint32Array;
  private readonly pointLat: Int32Array;
  private readonly pointLon: Int32Array;
  private readonly addressFlags: Uint8Array;

  private constructor(fields: {
    regionId: number;
    flags: number;
    bbox: AddressIndexBbox;
    streetKeys: string[];
    streetBytes: Uint8Array[];
    streetAddressCount: number[];
    streetCivicMin: number[];
    streetCivicMax: number[];
    addressStart: Uint32Array;
    tokens: Uint32Array;
    pointIds: Uint32Array;
    pointStart: Uint32Array;
    pointLat: Int32Array;
    pointLon: Int32Array;
    addressFlags: Uint8Array;
    overflow: string[];
  }) {
    this.regionId = fields.regionId;
    this.flags = fields.flags;
    this.bbox = fields.bbox;
    this.streetKeys = fields.streetKeys;
    this.streetBytes = fields.streetBytes;
    this.streetAddressCount = fields.streetAddressCount;
    this.streetCivicMin = fields.streetCivicMin;
    this.streetCivicMax = fields.streetCivicMax;
    this.addressStart = fields.addressStart;
    this.tokens = fields.tokens;
    this.pointIds = fields.pointIds;
    this.pointStart = fields.pointStart;
    this.pointLat = fields.pointLat;
    this.pointLon = fields.pointLon;
    this.addressFlags = fields.addressFlags;
    this.overflow = fields.overflow;
    this.streetCount = fields.streetKeys.length;
    this.addressCount = fields.tokens.length;
    this.pointCount = fields.pointLat.length;
  }

  static parse(bytes: Uint8Array): AddressIndexReader {
    const header = readAddressIndexHeader(bytes);
    const streets = decodeStreets(
      sectionBytes(header.sections, bytes, ADDRESS_INDEX_SECTIONS.STREETS, true),
      header.streetCount
    );
    const meta = decodeStreetMeta(
      sectionBytes(header.sections, bytes, ADDRESS_INDEX_SECTIONS.STREET_META, true),
      header.streetCount,
      header.addressCount
    );
    const tokens = decodeCivics(
      sectionBytes(header.sections, bytes, ADDRESS_INDEX_SECTIONS.CIVICS, true),
      header.streetCount,
      meta.addressStart
    );
    const pointIds = decodePointIds(
      sectionBytes(header.sections, bytes, ADDRESS_INDEX_SECTIONS.POINT_IDS, true),
      header.addressCount
    );
    const points = decodePoints(
      sectionBytes(header.sections, bytes, ADDRESS_INDEX_SECTIONS.POINTS, true),
      header.streetCount,
      meta.addressStart,
      pointIds,
      header.pointCount
    );
    const addressFlags = sectionBytes(header.sections, bytes, ADDRESS_INDEX_SECTIONS.FLAGS, true);
    const overflow = decodeOverflow(
      sectionBytes(header.sections, bytes, ADDRESS_INDEX_SECTIONS.OVERFLOW, false)
    );
    validateSections({
      addressCount: header.addressCount,
      streetCount: header.streetCount,
      tokens,
      pointIds,
      pointStart: points.pointStart,
      addressStart: meta.addressStart,
      overflow,
      flags: addressFlags,
    });
    return new AddressIndexReader({
      regionId: header.regionId,
      flags: header.flags,
      bbox: header.bbox,
      streetKeys: streets.keys,
      streetBytes: streets.bytes,
      streetAddressCount: meta.addressCounts,
      streetCivicMin: meta.civicMin,
      streetCivicMax: meta.civicMax,
      addressStart: meta.addressStart,
      tokens,
      pointIds,
      pointStart: points.pointStart,
      pointLat: points.lat,
      pointLon: points.lon,
      addressFlags,
      overflow,
    });
  }

  /** Index of an exact street key, or -1. */
  private findStreet(streetKey: string): number {
    const target = encoder.encode(streetKey);
    let low = 0;
    let high = this.streetCount - 1;
    while (low <= high) {
      const mid = (low + high) >>> 1;
      const cmp = compareBytes(this.streetBytes[mid], target);
      if (cmp === 0) return mid;
      if (cmp < 0) low = mid + 1;
      else high = mid - 1;
    }
    return -1;
  }

  private matchAt(street: number, address: number): AddressIndexMatch {
    const point = this.pointStart[street] + this.pointIds[address];
    const flags = this.addressFlags[address];
    return {
      lat: this.pointLat[point] / 1e5,
      lon: this.pointLon[point] / 1e5,
      hasUnit: (flags & ADDRESS_FLAG_HAS_UNIT) !== 0,
      hasPostal: (flags & ADDRESS_FLAG_HAS_POSTAL) !== 0,
      coordSource: (flags & ADDRESS_FLAG_COORD_BF) !== 0 ? 'BF' : 'BG',
    };
  }

  /** Every address on the street at the given civic token (units share a civic). */
  exact(streetKey: string, civic: string): AddressIndexMatch[] {
    const street = this.findStreet(streetKey);
    if (street < 0) return [];
    const query = civicQueryToken(civic);
    const matches: AddressIndexMatch[] = [];
    for (let address = this.addressStart[street]; address < this.addressStart[street + 1]; address++) {
      const token = this.tokens[address];
      let hit: boolean;
      if (query.overflowRaw === null) {
        hit = token === query.token;
      } else {
        const decoded = decodeCivicToken(token);
        hit = decoded.overflowIndex !== null && this.overflow[decoded.overflowIndex] === query.overflowRaw;
      }
      if (hit) matches.push(this.matchAt(street, address));
    }
    return matches;
  }

  /** Streets whose key starts with the normalized prefix, in sorted order. */
  prefix(streetPrefix: string): AddressIndexStreetSummary[] {
    const target = encoder.encode(streetPrefix);
    let low = 0;
    let high = this.streetCount;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (compareBytes(this.streetBytes[mid], target) < 0) low = mid + 1;
      else high = mid;
    }
    const out: AddressIndexStreetSummary[] = [];
    for (let i = low; i < this.streetCount && startsWithBytes(this.streetBytes[i], target); i++) {
      out.push({
        streetKey: this.streetKeys[i],
        addressCount: this.streetAddressCount[i],
        civicMin: this.streetCivicMin[i],
        civicMax: this.streetCivicMax[i],
      });
    }
    return out;
  }

  /** Address tokens of one street, for invariant checks and debugging. */
  tokensForStreet(street: number): Uint32Array {
    return this.tokens.subarray(this.addressStart[street], this.addressStart[street + 1]);
  }
}
