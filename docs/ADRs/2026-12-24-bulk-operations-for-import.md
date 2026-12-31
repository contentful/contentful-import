# Adopt Contentful's Bulk APIs for Entry/Asset Create and Publish

## Status

Proposed

## Context

`contentful-import` pushes content to a destination space by issuing one HTTP request per operation per entity. Creating (or updating) an entry is one request; publishing it is another; an asset additionally needs a per-locale `process` call before it can be published. None of this is batched today.

At small scale this is unnoticeable. At the scale this tool is actually used for - imports in the tens of thousands of entries and assets - it adds up to tens of thousands of sequential or lightly-concurrent HTTP round trips, and publishing in particular is bottlenecked further by being fully serial (see "Current per-entity behavior" below).

Contentful's Content Management API offers two separate mechanisms for operating on many entities in one request instead of one request per entity:

1. **Bulk Action API** (`POST /bulk_actions` and friends) - covers `publish`, `unpublish`, and `validate` for both Entries and Assets. Up to 200 entity links per call, up to 5 active bulk actions per space concurrently. A locale-scoped variant exists (publish/unpublish only specific locale fields rather than the whole entity) but is gated to Premium/Enterprise plans.
2. **Bulk Entry Content Operations API** (`POST /bulk_operations/entries/*`) - covers `create`, `update`, `delete`, and `export`, but **entries only, no assets**. Requires uploading a JSON file of up to 10,000 entries first, then triggering the operation against that upload. Only one such operation can be in flight per space at a time - it is a serialized job queue, not something that can be fanned out concurrently the way Bulk Actions can.

These are genuinely separate APIs with different entity coverage, different limits, and different SDK support (the Bulk Action API is available in the installed `contentful-management` client; the Bulk Entry Content Operations API has no SDK client method at all and requires raw REST calls through the client's escape hatch).

Neither API covers everything in the import pipeline:

- **Content types** have no bulk create, update, or publish path anywhere in the CMA.
- **Assets** have no bulk create, update, or processing path anywhere in the CMA. The only "bulk" asset feature that exists at all is a manual multi-file picker in the Contentful web app - not something a CLI import tool can use.
- **Archive/unarchive**, for any entity type, has no bulk path in either API.

### Current per-entity behavior

- Entry/content-type/asset **create** (`lib/tasks/push-to-space/creation.ts`) already runs with bounded concurrency - `Promise.all` over a shared rate-limited queue, not strictly one-at-a-time.
- Entry/asset **publish** (`lib/tasks/push-to-space/publishing.ts`, `runQueue`) is a strictly sequential loop: one `await` per entity, with a retry pass for failures. This has been concurrency-1 since at least 2021 (the behavior predates a later refactor that kept it unchanged), and is the single most serialized step in the whole pipeline.

### Benchmark

A prototype was built and benchmarked against a real ~19,500-entry / ~8,700-asset fixture, pushed into a throwaway space, comparing the existing per-entity pipeline against a version using both bulk APIs for entry create and entry/asset publish (whole-entity publish only, no locale scoping):

| Category | Per-entity (today) | Bulk APIs | Speedup |
|---|---|---|---|
| Entry create | 1983s | 101s | ~19.6x |
| Entry publish | 3570s | 120s | ~29.8x |
| Asset publish | 1323s | 29s | ~45.6x |
| Asset create/process (no bulk path exists) | 2693s | 2679s | ~1.0x (unchanged) |
| **Total wall-clock** | **9602s (~2h40m)** | **2962s (~49m)** | **~3.2x overall** |

The categories a bulk API can touch went from ~72% of total run time to ~8% once batched. Asset create/process - the one category with no bulk path in either API - becomes the dominant remaining cost once the rest is optimized, growing from ~28% to ~90% of total time in the bulk-ops run. This matters for scoping future work: once this change ships, further import-speed improvements will have to come from somewhere other than batching, for any space with a meaningful number of assets.

The prototype's benchmark only exercised entry *create* into an *empty* destination space with a *single locale*. It does not validate entry update, locale-scoped publish, or bulk unpublish/validate - those remain real unknowns, not just untested edge cases, and need their own validation before being relied on.

## Decision

Adopt both bulk APIs, scoped to what they actually cover, with per-entity behavior kept as the fallback path everywhere a bulk operation can fail or isn't entitled:

- **Entry create and update**: batch through the Bulk Entry Content Operations API (10,000-entry chunks, uploaded then triggered, processed sequentially per the API's one-job-per-space constraint). Any chunk the API rejects falls back to today's per-entity create/update path for just the rejected items.
- **Entry and asset publish, whole-entity**: batch through the Bulk Action API (200-item batches, several batches in flight concurrently up to the API's limit). Any batch that fails falls back to today's per-entity publish path for just that batch.
- **Entry and asset publish, locale-scoped**: use the Bulk Action API's locale-scoped variant where entitled. Since that variant is Premium/Enterprise-only and this tool ships to customers on every plan, detect the lack of entitlement and fall back to the existing per-entity locale-scoped publish path rather than fail the import. This reuses an entitlement-detection-and-fallback pattern already present in this codebase for the equivalent per-entity case (catch the specific "not entitled" error once, warn once per run rather than once per entity, fall back automatically).
- **Content types, asset create/process/upload, and archive/unarchive** stay on the per-entity path permanently - there is nothing to batch, because no bulk endpoint exists for any of them today.

## Consequences

- Import of entry/asset-heavy spaces gets substantially faster and uses far fewer HTTP requests, with the effect scaling up as entry count grows - the win is largest exactly where the current per-entity approach hurts most.
- Asset create/process becomes the dominant cost for asset-heavy imports once this ships. Any future work aimed at making large imports faster should target that, not entry/publish batching, since there is no further room there without Contentful adding a bulk asset endpoint.
- The importer needs real entitlement-detection logic for locale-scoped bulk publish, and must not simply fail an import for customers without that entitlement.
- Every bulk code path needs a working per-entity fallback for the portion of a batch/chunk the bulk API rejects - partial failure within a 200-item publish batch or a 10,000-entry create chunk must not take down the rest of that batch/chunk.
- Entry update, locale-scoped publish, and bulk unpublish/validate are not yet validated by a real benchmark and should not be assumed to behave like create/whole-entity-publish until they are.
- Validating this at the scale the benchmark used (tens of thousands of entries) takes tens of minutes, which doesn't belong in the fast, PR-blocking test suite. Coverage splits in two: small, scenario-focused tests (one per bulk code path: create, update, whole-entity publish, locale-scoped publish, ExO) run on every PR, built the same way this repo's existing ExO integration tests are - minimal fixture content constructed in code, not a large static JSON file. Large-volume validation runs as a separate, non-blocking job on a periodic schedule and on demand, using a fixture sized like the one this ADR's benchmark used.
