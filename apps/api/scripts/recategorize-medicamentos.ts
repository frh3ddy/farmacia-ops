/**
 * One-time cleanup: moves products filed under "Medicamentos" that are not medicines to their
 * category, from the owner-reviewed list tasks/medicamentos-moves-2026-12-09.json
 * ([{ productId, name, toCategory, toSubcategory }]). Square has no category here, so nothing
 * goes to Square. A dry run saves nothing and prints what it would do and what it would skip.
 *
 * Usage:
 *   npm run recategorize-medicamentos -w apps/api            # dry run
 *   npm run recategorize-medicamentos -w apps/api -- --yes   # moves them
 * Against production, only when the owner says so.
 */
import path from 'path';
import { readFileSync } from 'fs';
import dotenv from 'dotenv';
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });

import { PrismaClient } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';

type Move = { productId: string; name: string; toCategory: string; toSubcategory: string | null };
const LIST = path.resolve(__dirname, '../../../tasks/medicamentos-moves-2026-12-09.json');

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) throw new Error('DATABASE_URL not set');
  const save = process.argv.includes('--yes');
  const moves: Move[] = JSON.parse(readFileSync(LIST, 'utf8'));
  const pool = new Pool({ connectionString });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  try {
    console.log(`DB host: ${new URL(connectionString).hostname} · ${save ? 'MOVING' : 'dry run'} · ${moves.length} in the list`);
    const medicamentos = await prisma.category.findFirstOrThrow({ where: { name: 'Medicamentos', parentId: null } });

    // The target category: the subcategory under its parent, or the top-level category itself.
    const targets = new Map<string, string>();
    const targetOf = async ({ toCategory, toSubcategory }: Move) => {
      const key = `${toCategory} > ${toSubcategory ?? ''}`;
      if (!targets.has(key)) {
        const parent = await prisma.category.findMany({ where: { name: toCategory, parentId: null } });
        const found = toSubcategory ? await prisma.category.findMany({ where: { name: toSubcategory, parentId: parent[0]?.id ?? '-' } }) : parent;
        if (found.length !== 1) throw new Error(`Target "${key}" matches ${found.length} categories; fix the list`);
        targets.set(key, found[0].id);
      }
      return targets.get(key)!;
    };

    const toMove: { move: Move; categoryId: string }[] = [];
    const skipped: string[] = [];
    for (const move of moves) {
      const product = await prisma.product.findUnique({ where: { id: move.productId } });
      if (!product) skipped.push(`${move.name}: not found`);
      else if (product.name !== move.name) skipped.push(`${move.name}: renamed to "${product.name}"`);
      else if (product.categoryId !== medicamentos.id) skipped.push(`${move.name}: no longer in Medicamentos`);
      else if (product.medicationDefinitionId) skipped.push(`${move.name}: now linked to a medication`);
      else toMove.push({ move, categoryId: await targetOf(move) });
    }
    console.log(`Would move ${toMove.length}; skipping ${skipped.length}`);
    skipped.forEach((s) => console.log(`  skip · ${s}`));

    if (!save) return;
    // Each update is guarded by the state we just checked, so a product changed meanwhile is left alone.
    let moved = 0;
    for (const { move, categoryId } of toMove) {
      const { count } = await prisma.product.updateMany({
        where: { id: move.productId, categoryId: medicamentos.id, medicationDefinitionId: null },
        data: { categoryId },
      });
      moved += count;
    }
    console.log(`Moved ${moved} of ${toMove.length}`);
  } finally {
    await prisma.$disconnect();
    await pool.end();
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
