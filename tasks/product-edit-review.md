# Product edit review (PATCH /products/:id)

**Branch**: `feature/product-edit` (off `main`, not merged)
**Scope**: name, description, category, SKU and barcode. Barcode tables, merge and archive are not built.

## Churn (aidd-churn, 90 days)

| File | On `main` | On this branch | Note |
|---|---|---|---|
| `products/products.service.ts` | 5,257,200 (2,022 LoC, Cx 65) | 5,729,750 (2,150 LoC, Cx 65) | Already the top hotspot. +9%, under the 15% bar, so no split now. |
| `products/products.controller.ts` | 215,208 (549 LoC, Cx 14) | 231,826 (571 LoC) | Fine. |

**Recommendation:** put merge and archive in a new file (for example `product-lifecycle.service.ts`) rather than adding them to `products.service.ts`.

## OWASP Top 10

- A01 Access control: `@Roles('OWNER')` behind `AuthGuard`. A test covers the 403 for non-owners.
- A02 Crypto: not applicable.
- A03 Injection: Prisma parameterised; no raw SQL; barcode format checked.
- A04 Insecure design: Square saved first; SKU race answers 409.
- A05 Misconfiguration: no new config. Validation lives in the service, like the other product routes.
- A06 Vulnerable components: no new dependencies.
- A07 Auth failures: unchanged.
- A08 Integrity: the Square item is fetched and sent back whole.
- A09 Logging: Square refusals are logged with the product id. No audit trail of who edited (the other product routes have none either). Open.
- A10 SSRF: not applicable.

**Open:** name and description have no length limit.

## Defects found in review (both fixed, failing test committed first)

1. SKU taken by another edit while Square saves returned 500. Now 409 `SKU_TAKEN`. Commits `104c76c` (test), `d8a8746` (fix).
2. `null` in a field skipped validation and crashed with 500. Now 400 in Spanish. Commits `8ed37e4` (test), `7ecbc1f` (fix).

## Known flaky test (not this branch)

`apps/api/src/products/product-barcode.pg.spec.ts` "four digits and three digits" failed once in a full run and passed on four reruns. Random 13-digit barcodes can collide. Not fixed.

## Verification

Full `npm test` passes (124 API files, 15 web files). API and web typechecks are clean.
