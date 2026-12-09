import { PrismaClient, PharmaceuticalForm, AdministrationRoute } from '@prisma/client';

/** Find-or-create by name (case-insensitive), same pattern as Laboratory. */
export async function findOrCreateActiveIngredient(prisma: PrismaClient, name: string): Promise<string> {
  const trimmed = name.trim();
  const existing = await prisma.activeIngredient.findFirst({
    where: { name: { equals: trimmed, mode: 'insensitive' } },
  });
  if (existing) return existing.id;
  const created = await prisma.activeIngredient.create({ data: { name: trimmed } });
  return created.id;
}

export type MedicationDefinitionIngredientInput = {
  activeIngredientId: string;
  concentrationValue?: number;
  concentrationUnit?: string;
};

export type MedicationDefinitionInput = {
  name: string;
  form: PharmaceuticalForm;
  route: AdministrationRoute;
  strength: string;
  ingredients: MedicationDefinitionIngredientInput[];
};

/**
 * A MedicationDefinition's real identity is (ingredient set, strength, form,
 * route) — not a single-column DB constraint, so this narrows candidates by
 * (form, route, strength) in SQL then compares the ingredient set in JS
 * before creating a new row. Per-ingredient concentración doesn't factor into
 * identity (it's derived-naming/display data), only the ingredient id set does.
 */
export const sameStrength = (a: string, b: string) => a.replace(/\s+/g, '').toLowerCase() === b.replace(/\s+/g, '').toLowerCase();

/** An existing definition with this form, route, strength ("500mg" = "500 mg") and ingredient set. */
export async function findMatchingDefinitionId(
  prisma: PrismaClient,
  input: { form: PharmaceuticalForm; route: AdministrationRoute; strength: string; ingredientIds: string[] },
): Promise<string | null> {
  const wanted = [...input.ingredientIds].sort();
  const candidates = await prisma.medicationDefinition.findMany({
    // The ingredient set is narrowed in SQL (every ingredient is one of the wanted, each wanted is present),
    // so only same-set definitions are loaded; just the strength spacing is compared here.
    where: {
      form: input.form,
      route: input.route,
      ingredients: { every: { activeIngredientId: { in: wanted } } },
      AND: wanted.map((id) => ({ ingredients: { some: { activeIngredientId: id } } })),
    },
    include: { ingredients: { select: { activeIngredientId: true } } },
  });
  for (const candidate of candidates) {
    const ids = candidate.ingredients.map((i) => i.activeIngredientId).sort();
    if (sameStrength(candidate.strength, input.strength) && ids.length === wanted.length && ids.every((id, i) => id === wanted[i])) {
      return candidate.id;
    }
  }
  return null;
}

export async function findOrCreateMedicationDefinition(
  prisma: PrismaClient,
  input: MedicationDefinitionInput,
): Promise<string> {
  const found = await findMatchingDefinitionId(prisma, { ...input, ingredientIds: input.ingredients.map((i) => i.activeIngredientId) });
  if (found) return found;
  const created = await prisma.medicationDefinition.create({
    data: {
      name: input.name,
      form: input.form,
      route: input.route,
      strength: input.strength,
      ingredients: {
        create: input.ingredients.map((ingredient, index) => ({
          activeIngredientId: ingredient.activeIngredientId,
          concentrationValue: ingredient.concentrationValue,
          concentrationUnit: ingredient.concentrationUnit,
          order: index + 1,
        })),
      },
    },
  });
  return created.id;
}
