import { Prisma } from '@prisma/client';

/**
 * Sueltos come from boxes, so a suelto's use is its box's use (Fredy, 2026-12-24).
 * CTEs over `stores` (a condition on ProductLooseLink's "locationId"):
 * - suelto_link: each link to a box with a known number of pieces. `listed` is
 *   whether that store's catalog has the box: a suelto is silenced by a box that
 *   is listed (it alerts for both) or still has stock to open, not by one gone.
 * - box_use: per store and box, the units a day its sueltos sell, in boxes, their
 *   weeks with sales and last sale, and the stock of the suelto's other boxes.
 *   A suelto with several boxes counts for one: the box last received.
 * `sellable` is a CTE of ("productId", "locationId", sellable) named `inv`.
 */
export const sueltoCtes = (stores: Prisma.Sql) => Prisma.sql`
    suelto_link AS (
      SELECT k."locationId", k."looseProductId" AS loose, k."boxProductId" AS box, b.quantity AS pieces,
             (b."tracksInventory" AND NOT b."isDiscontinued"
                AND (b."soldOnlyAtLocationId" IS NULL OR b."soldOnlyAtLocationId" = k."locationId")) AS listed,
             (SELECT MAX(r."receivedAt") FROM "InventoryReceiving" r WHERE r."productId" = k."boxProductId" AND r."locationId" = k."locationId") AS last_received
        FROM "ProductLooseLink" k JOIN "Product" b ON b.id = k."boxProductId"
       WHERE ${stores} AND b.quantity > 0
    ),
    use_box AS (
      SELECT DISTINCT ON ("locationId", loose) "locationId", loose, box, pieces
        FROM suelto_link ORDER BY "locationId", loose, listed DESC, last_received DESC NULLS LAST, box
    ),
    box_use AS (
      SELECT u."locationId", u.box,
             SUM(st."unitsSold"::float8 / NULLIF(st."windowDays", 0) / u.pieces) AS rate,
             MAX(st."weeksWithSales") AS weeks,
             MAX(st."lastSoldAt") AS last_sold_at,
             -- ponytail: other boxes' stock counted as this box's, whatever their size
             SUM((SELECT COALESCE(SUM(i.sellable), 0) FROM suelto_link o JOIN inv i ON i."productId" = o.box AND i."locationId" = o."locationId"
                   WHERE o."locationId" = u."locationId" AND o.loose = u.loose AND o.box <> u.box))::int AS others
        FROM use_box u
        LEFT JOIN "ProductStockStats" st ON st."productId" = u.loose AND st."locationId" = u."locationId"
       GROUP BY 1, 2
    )`;
