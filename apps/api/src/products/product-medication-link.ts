import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { AdministrationRoute, PharmaceuticalForm } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { deriveName, derivePresentation, type Substance } from './derived-naming';
import { MedicationSuggestionService } from './medication-suggestion';
import { findMatchingDefinitionId, findOrCreateActiveIngredient, findOrCreateMedicationDefinition } from './medication-definition';

type IngredientInput = { name?: string; activeIngredientId?: string; concentrationValue?: number; concentrationUnit?: string };
export type DefinitionInput = { name?: string; form: PharmaceuticalForm; route: AdministrationRoute; strength: string; ingredients: IngredientInput[] };
export type LinkInput = { definitionId?: string; definition?: DefinitionInput };

const FORMS = Object.values(PharmaceuticalForm);
const ROUTES = Object.values(AdministrationRoute);
const MAX_INGREDIENTS = 10;
type ResolvedIngredient = { activeIngredientId: string; concentrationValue?: number; concentrationUnit?: string };

const refuse = (code: string, message: string, extra: object = {}, Exception: typeof BadRequestException = BadRequestException) =>
  new Exception({ success: false, code, message, ...extra });
const invalid = (field: string, message: string) => refuse('DEFINITION_INVALID', message, { field });

/**
 * Links an existing product to a medication (#21, "Vincular a un medicamento") and
 * back (unlink), and feeds the picker. The shared MedicationDefinition is found or
 * created here and never edited or deleted; the product keeps its name and category.
 */
@Injectable()
export class ProductMedicationLinkService {
  /** The read-only "Detectado del nombre" suggestions; kept here so the controller's constructor stays as it is. */
  readonly suggestions: MedicationSuggestionService;

  constructor(private readonly prisma: PrismaService) {
    this.suggestions = new MedicationSuggestionService(prisma);
  }

  options() {
    return { forms: FORMS as string[], routes: ROUTES as string[] };
  }

  async searchDefinitions(q: string) {
    const term = typeof q === 'string' ? q.trim() : '';
    if (!term) return [];
    const rows = await this.prisma.medicationDefinition.findMany({
      where: {
        OR: [
          { name: { contains: term, mode: 'insensitive' } },
          { ingredients: { some: { activeIngredient: { name: { contains: term, mode: 'insensitive' } } } } },
        ],
      },
      include: { ingredients: { orderBy: { order: 'asc' }, include: { activeIngredient: true } } },
      orderBy: { name: 'asc' },
      take: 20,
    });
    return rows.map((d) => ({
      id: d.id,
      name: d.name,
      form: d.form,
      route: d.route,
      strength: d.strength,
      ingredients: d.ingredients.map((i) => ({
        name: i.activeIngredient.name,
        concentrationValue: i.concentrationValue === null ? null : Number(i.concentrationValue),
        concentrationUnit: i.concentrationUnit,
      })),
    }));
  }

  /** Links a product to an existing definition or to one built from the input (found or created). */
  async link(productId: string, input: LinkInput) {
    const product = await this.prisma.product.findUnique({ where: { id: productId } });
    if (!product) throw new NotFoundException('Producto no encontrado');
    if (product.isDiscontinued) throw refuse('PRODUCT_ARCHIVED', 'Un producto archivado no se edita');
    if (product.medicationDefinitionId) {
      throw refuse('ALREADY_A_MEDICATION', 'Este producto ya es un medicamento', { definitionId: product.medicationDefinitionId });
    }
    const definitionId = await this.resolveDefinition(input);

    // A presentación already on the product is kept (as its manual one); otherwise the derived one.
    let presentation = product.manualPresentation ?? product.presentation;
    if (!presentation) {
      const found = await this.substances(definitionId);
      presentation = derivePresentation(found.form, found.substances, product.quantity, product.primaryPackaging, product.secondaryPackaging, product.primaryContent);
    }
    // Guarded on "still unlinked": two links at once cannot both win.
    const { count } = await this.prisma.product.updateMany({
      where: { id: productId, medicationDefinitionId: null },
      data: { medicationDefinitionId: definitionId, presentation, ...(product.manualPresentation === null && product.presentation && { manualPresentation: product.presentation }) },
    });
    if (count === 0) {
      const now = await this.prisma.product.findUniqueOrThrow({ where: { id: productId }, select: { medicationDefinitionId: true } });
      throw refuse('ALREADY_A_MEDICATION', 'Este producto ya es un medicamento', { definitionId: now.medicationDefinitionId });
    }
    const updated = await this.prisma.product.findUniqueOrThrow({ where: { id: productId } });
    return { product: updated, definitionId };
  }

  /** Moves a linked product to another definition (existing or built from the input) in one call; receta and controlado stay. */
  async relink(productId: string, input: LinkInput) {
    const product = await this.prisma.product.findUnique({ where: { id: productId } });
    if (!product) throw new NotFoundException('Producto no encontrado');
    if (product.isDiscontinued) throw refuse('PRODUCT_ARCHIVED', 'Un producto archivado no se edita');
    if (!product.medicationDefinitionId) throw refuse('NOT_A_MEDICATION', 'Este producto no es un medicamento');
    const definitionId = await this.resolveDefinition(input);
    if (definitionId === product.medicationDefinitionId && input.definition) await this.assertNothingLost(definitionId, input.definition);

    // The derived presentación follows the new definition; a manual one stays.
    let presentation = product.presentation;
    if (product.manualPresentation === null) {
      const found = await this.substances(definitionId);
      presentation = derivePresentation(found.form, found.substances, product.quantity, product.primaryPackaging, product.secondaryPackaging, product.primaryContent);
    }
    // Guarded on the definition we read: two relinks at once cannot both win.
    const { count } = await this.prisma.product.updateMany({
      where: { id: productId, medicationDefinitionId: product.medicationDefinitionId },
      data: { medicationDefinitionId: definitionId, presentation },
    });
    if (count === 0) throw refuse('CHANGED_MEANWHILE', 'El medicamento cambió mientras tanto; vuelve a intentar');
    return { product: await this.prisma.product.findUniqueOrThrow({ where: { id: productId } }), definitionId };
  }

  /**
   * The existing definition that `definition` would link to (same rule as create: ingredients,
   * strength, form, route; "500mg" = "500 mg"), with how many products use it, or null.
   * Creates nothing: an ingredient name nobody has yet simply means no match.
   */
  async matchDefinition(def: DefinitionInput) {
    if (!FORMS.includes(def?.form)) throw invalid('form', 'La forma farmacéutica no es válida');
    if (!ROUTES.includes(def.route)) throw invalid('route', 'La vía de administración no es válida');
    const strength = typeof def.strength === 'string' ? def.strength.trim() : '';
    if (!strength) throw invalid('strength', 'Escribe la concentración');
    const ingredients = await this.resolveIngredients(def.ingredients, false);
    if (!ingredients) return { definition: null };
    const id = await findMatchingDefinitionId(this.prisma as never, { form: def.form, route: def.route, strength, ingredientIds: ingredients.map((i) => i.activeIngredientId) });
    if (!id) return { definition: null };
    const [found] = await this.prisma.medicationDefinition.findMany({
      where: { id },
      include: { ingredients: { orderBy: { order: 'asc' }, include: { activeIngredient: true } }, _count: { select: { products: true } } },
    });
    return {
      definition: {
        id,
        name: found.name,
        form: found.form,
        route: found.route,
        strength: found.strength,
        productCount: found._count.products,
        ingredients: found.ingredients.map((i) => ({ name: i.activeIngredient.name, concentrationValue: i.concentrationValue === null ? null : Number(i.concentrationValue), concentrationUnit: i.concentrationUnit })),
      },
    };
  }

  /** Clears the link and the medication-only flags (receta, controlado); name, category, presentation stay, and the shared definition is never deleted. */
  async unlink(productId: string) {
    const product = await this.prisma.product.findUnique({ where: { id: productId } });
    if (!product) throw new NotFoundException('Producto no encontrado');
    if (product.isDiscontinued) throw refuse('PRODUCT_ARCHIVED', 'Un producto archivado no se edita');
    if (!product.medicationDefinitionId) throw refuse('NOT_A_MEDICATION', 'Este producto no es un medicamento');
    const updated = await this.prisma.product.update({ where: { id: productId }, data: { medicationDefinitionId: null, requiresPrescription: false, isControlled: false } });
    return { product: updated };
  }

  /**
   * A body that resolves to the product's current definition changes nothing, because the match
   * ignores name and concentrations. Refuse when it asked for either, so the edit is not silently lost.
   */
  private async assertNothingLost(definitionId: string, def: DefinitionInput) {
    const current = await this.prisma.medicationDefinition.findUniqueOrThrow({ where: { id: definitionId }, include: { ingredients: true } });
    const wanted = (await this.resolveIngredients(def.ingredients, false)) ?? [];
    const sameDose = wanted.every((w) => {
      const c = current.ingredients.find((i) => i.activeIngredientId === w.activeIngredientId);
      return c && (w.concentrationValue ?? null) === (c.concentrationValue === null ? null : Number(c.concentrationValue)) && (w.concentrationUnit ?? null) === c.concentrationUnit;
    });
    const sameName = !def.name?.trim() || def.name.trim() === current.name;
    if (!sameName || !sameDose) {
      throw refuse('NO_CHANGE', 'Ese cambio no se guarda: el nombre y la dosis por ingrediente no cambian el medicamento. Cambia la concentración, la forma, la vía o los ingredientes');
    }
  }

  private async resolveDefinition(input: LinkInput): Promise<string> {
    const hasId = input?.definitionId !== undefined;
    const hasDefinition = input?.definition !== undefined;
    if (hasId && hasDefinition) throw invalid('definitionId', 'Manda definitionId o definition, no ambos');
    if (!hasId && !hasDefinition) throw invalid('definition', 'Falta definitionId o definition');
    if (hasDefinition) return this.definitionFrom(input.definition!);
    if (typeof input.definitionId !== 'string' || !(await this.prisma.medicationDefinition.findUnique({ where: { id: input.definitionId } }))) {
      throw refuse('DEFINITION_NOT_FOUND', 'El medicamento no existe', {}, NotFoundException as never);
    }
    return input.definitionId;
  }

  private async definitionFrom(def: DefinitionInput): Promise<string> {
    if (!FORMS.includes(def?.form)) throw invalid('form', 'La forma farmacéutica no es válida');
    if (!ROUTES.includes(def.route)) throw invalid('route', 'La vía de administración no es válida');
    const strength = typeof def.strength === 'string' ? def.strength.trim() : '';
    if (!strength) throw invalid('strength', 'Escribe la concentración');
    if (def.name !== undefined && typeof def.name !== 'string') throw invalid('name', 'El nombre debe ser texto');
    const ingredients = await this.resolveIngredients(def.ingredients);
    const name = def.name?.trim() || (await this.generatedName(ingredients, def.form));
    return findOrCreateMedicationDefinition(this.prisma as never, { name, form: def.form, route: def.route, strength, ingredients });
  }

  /** With `create` false an ingredient name nobody has returns null instead of being added. */
  private async resolveIngredients(list: IngredientInput[]): Promise<ResolvedIngredient[]>;
  private async resolveIngredients(list: IngredientInput[], create: false): Promise<ResolvedIngredient[] | null>;
  private async resolveIngredients(list: IngredientInput[], create = true): Promise<ResolvedIngredient[] | null> {
    if (!Array.isArray(list) || list.length === 0 || list.length > MAX_INGREDIENTS) {
      throw invalid('ingredients', `Pon de 1 a ${MAX_INGREDIENTS} ingredientes activos`);
    }
    const ingredients: ResolvedIngredient[] = [];
    for (const raw of list) {
      let activeIngredientId: string;
      if (raw?.activeIngredientId !== undefined) {
        if (typeof raw.activeIngredientId !== 'string' || !(await this.prisma.activeIngredient.findUnique({ where: { id: raw.activeIngredientId } }))) {
          throw invalid('ingredients', 'Un ingrediente activo no existe');
        }
        activeIngredientId = raw.activeIngredientId;
      } else if (typeof raw?.name === 'string' && raw.name.trim()) {
        if (create) activeIngredientId = await findOrCreateActiveIngredient(this.prisma as never, raw.name);
        else {
          const known = await this.prisma.activeIngredient.findFirst({ where: { name: { equals: raw.name.trim(), mode: 'insensitive' } } });
          if (!known) return null;
          activeIngredientId = known.id;
        }
      } else throw invalid('ingredients', 'Cada ingrediente necesita nombre o activeIngredientId');
      if (raw.concentrationValue !== undefined && (typeof raw.concentrationValue !== 'number' || !(raw.concentrationValue > 0))) {
        throw invalid('ingredients', 'La concentración debe ser un número mayor que cero');
      }
      ingredients.push({ activeIngredientId, concentrationValue: raw.concentrationValue, concentrationUnit: raw.concentrationUnit?.trim() || undefined });
    }
    if (new Set(ingredients.map((i) => i.activeIngredientId)).size !== ingredients.length) {
      throw invalid('ingredients', 'Un ingrediente activo está repetido');
    }
    return ingredients;
  }

  private async generatedName(ingredients: { activeIngredientId: string; concentrationValue?: number; concentrationUnit?: string }[], form: PharmaceuticalForm) {
    const rows = await this.prisma.activeIngredient.findMany({ where: { id: { in: ingredients.map((i) => i.activeIngredientId) } } });
    const substances: Substance[] = ingredients.map((i, order) => ({
      name: rows.find((r) => r.id === i.activeIngredientId)!.name,
      value: i.concentrationValue ?? null,
      unit: i.concentrationUnit ?? null,
      order,
    }));
    return deriveName(substances, form);
  }

  private async substances(definitionId: string) {
    const definition = await this.prisma.medicationDefinition.findUniqueOrThrow({
      where: { id: definitionId },
      include: { ingredients: { include: { activeIngredient: true } } },
    });
    const substances: Substance[] = definition.ingredients.map((i) => ({
      name: i.activeIngredient.name,
      value: i.concentrationValue !== null ? Number(i.concentrationValue) : null,
      unit: i.concentrationUnit,
      order: i.order,
    }));
    return { form: definition.form, substances };
  }
}
