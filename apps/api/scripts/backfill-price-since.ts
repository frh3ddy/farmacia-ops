/**
 * One-time fill of CatalogMapping.priceChangedAt from the price-date list
 * (src/products/price-since-backfill.ts). A dry run saves nothing.
 *
 * Usage:
 *   npm run backfill-price-since -w apps/api -- <list.csv>           # dry run: counts
 *   npm run backfill-price-since -w apps/api -- <list.csv> --yes     # writes, and saves what it wrote
 *   npm run backfill-price-since -w apps/api -- --undo <written.json>
 * Against production, only when the owner says so.
 */
import path from 'path';
import { readFileSync, writeFileSync } from 'fs';
import dotenv from 'dotenv';
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { backfillPriceSince, parsePriceSinceCsv, undoPriceSince } from '../src/products/price-since-backfill';

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL not set');
  const args = process.argv.slice(2);
  const undo = args.includes('--undo');
  const save = args.includes('--yes');
  const input = args.find((a) => !a.startsWith('--'));
  if (!input) throw new Error('Give the list (.csv), or --undo <written.json>');
  const from = process.env.INIT_CWD ?? process.cwd(); // where npm was run
  const text = readFileSync(path.resolve(from, input), 'utf8');

  const pool = new Pool({ connectionString });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    console.log(`DB host: ${new URL(connectionString).hostname} · ${undo ? 'UNDOING' : save ? 'WRITING' : 'dry run'}`);
    if (undo) {
      console.log(`Cleared ${await undoPriceSince(prisma, JSON.parse(text))}`);
      return;
    }
    const rows = parsePriceSinceCsv(text);
    // Next to the list, which is kept outside the repo.
    const stem = path.resolve(from, path.dirname(input), `price-since-written-${new Date().toISOString().replace(/[:.]/g, '-')}`);
    const { counts, written } = await backfillPriceSince(prisma, rows, {
      apply: save,
      beforeWrite: (plan) => {
        writeFileSync(`${stem}-plan.json`, JSON.stringify(plan));
        console.log(`Undo list if this run stops half way: ${stem}-plan.json`);
      },
    });
    console.log(`${rows.length} rows`, counts);
    if (!save) return;
    writeFileSync(`${stem}.json`, JSON.stringify(written));
    console.log(`Wrote ${written.length}. Undo list: ${stem}.json`);
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
