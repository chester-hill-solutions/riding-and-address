# Address index artifacts (NARIDX v1)

Client-side address search needs the street/civic/point data for a city in one small download.
This pipeline builds those downloads from the StatCan National Address Register (NAR), one
packed binary per CanCoder city region, and keeps the set buildable city by city.

- Builder: `scripts/build-address-index.ts` (core in `scripts/lib/address-index-build.ts`)
- Reader: `src/address-index.ts` (`AddressIndexReader`)
- Artifacts: `.address-index/` by default - gitignored, never committed
- Attribution: Statistics Canada Open Licence, catalogue 46-26-0002

## NARIDX v1 layout

All integers are little-endian. Degrees are fixed point at 1e-5.

| Part | Encoding |
|---|---|
| magic | 4 bytes `NARI` |
| version | u16 (1) |
| flags | u16 (reserved, 0) |
| region id | u32, stable for the life of the artifact set (allocated once, stored in the manifest/state) |
| bbox | 4 x i32: minLat, minLon, maxLat, maxLon |
| counts | 3 x u32: streets, addresses, points |
| sections | u8 count, then (id u8, offset u32, length u32) |

Section ids: 1 STREETS, 2 STREET_META, 3 CIVICS, 4 POINT_IDS, 5 POINTS, 6 FLAGS, 7 OVERFLOW.
8 (UNITS) and 9 (POSTALS) are reserved for later waves and never emitted in v1.

- **STREETS** - sorted front-coded UTF-8 street keys (`buildStreetKey` output): varint common
  prefix with the previous key, varint suffix length, suffix bytes. Strictly increasing in byte order.
- **STREET_META** - per street: varint addressCount, civicMin, civicMax (numeric civics only;
  0 when a street has none).
- **CIVICS** - per address, in street order: varint civic-token delta (first token absolute).
  `civicToken = (numeric * 2 + halfFlag) * 32 + suffixCode`, A=1..Z=26, halfFlag for `1/2`.
  Non-standard strings (other fractions, unparseable civics) live in OVERFLOW and are referenced
  as `overflowIndex * 64 + 31` (suffix code 31 is reserved).
- **POINT_IDS** - per address: varint local point id within its street.
- **POINTS** - per street: first point zigzag(lat), zigzag(lon), then zigzag deltas. Points are
  deduplicated against the previous address only, after the civic sort.
- **FLAGS** - one byte per address: bit0 hasUnit, bit1 hasPostal, bit2 coordinate source is the
  blockface rep-point (BF) rather than the building point (BG).
- **OVERFLOW** - length-prefixed UTF-8 strings, indexed by token.

The reader validates street sortedness, civic monotonicity, point-id ranges and overflow
references on load, so a corrupt region fails loudly instead of answering wrongly.

## Source formats

The index is built from whichever NAR layout the release ships:

- **202606 and earlier** - two split CSV sets joined on `LOC_GUID`: `Addresses/Address_<code>[_part_N].csv`
  plus `Locations/Location_<code>[_part_N].csv`, which is the only place WGS84 coordinates live.
  Pass `--locations`.
- **202612 and later** - there is no Locations table. Each Addresses row carries
  `BG_LATITUDE`/`BG_LONGITUDE` and `BF_REPPOINT_LATITUDE`/`BF_REPPOINT_LONGITUDE` (plus projected
  X/Y). Omit `--locations`; the builder reads the row's own columns.

Coordinate source is recorded per row in both layouts: blockface (`BF_REPPOINT`) is preferred,
building (`BG`) is the fallback, and FLAGS bit2 says which one a row used. The two are never
blended.

Validate a new release before building:

    bun run build:address-index -- --addresses "$NAR_ZIP" --province ON --coverage

It streams the Addresses parts and reports their names, header columns, row count and the
BF/BG/missing coordinate shares.

## Incremental builds

The daily job does not rebuild the province. It streams the NAR once, keeps only the selected
cities in memory, and writes each city atomically:

    # 20 cities per day, December 2026 format (inline coordinates)
    bun run build:address-index -- --addresses "$NAR_ZIP" \
      --province ON --version 202612 --out .address-index --limit 20 --resume

    # June 2026 format (Locations join) is still supported
    bun run build:address-index -- --addresses "$NAR_ZIP" --locations "$NAR_LOCATIONS" \
      --province ON --version 202606 --out .address-index --limit 20 --resume

Flags: `--cities A|ON,B|ON` (explicit keys), `--limit n` (next n not-done cities in NAR stream
order), `--state-file` (default `<out>/state.json`), `--resume` (skip a city whose blob still
matches the manifest hash), `--out`, `--coverage`.

## Measuring

    ADDRESS_INDEX_LIVE=1 NAR_ZIP=... NAR_LOCATIONS=...       bunx vitest run test/address-index-live.test.ts

The live test builds Guelph, Ottawa and Kenora, prints raw/gzip size per region and round-trips
sampled addresses through the reader.
