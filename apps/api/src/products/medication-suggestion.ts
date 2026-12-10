import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { stripAccents } from '../common/strip-accents';
import {
  mergeParsedProductNames,
  medicineEntryToParsed,
  parseProductName,
  type MedicineEntry,
  type ParsedProductName,
} from '../inventory-migration/product-name-parser';
import medicineByVariationRaw from '../inventory-migration/medicine-by-variation.json';

const CURATED = medicineByVariationRaw as unknown as Record<string, MedicineEntry>;
const normalize = (s: string) => stripAccents(s.toLowerCase()).replace(/\s+/g, ' ').trim();
// ponytail: built once, ~3k entries; the file is the same data the cutover read.
const curatedByName = new Map<string, MedicineEntry>(Object.values(CURATED).filter((e) => e.esMedicamento).map((e) => [normalize(e.name), e]));

export type MedicationSuggestion = Pick<ParsedProductName, 'ingredients' | 'form' | 'route' | 'formOptions' | 'routeOptions' | 'concentrationOptions' | 'presentation' | 'brand' | 'confidence'> & {
  source: 'CURATED' | 'NAME';
};

const toSuggestion = (parsed: ParsedProductName, source: MedicationSuggestion['source']): MedicationSuggestion | null =>
  parsed.confidence === 'LOW' && parsed.ingredients.length === 0
    ? null
    : {
        source,
        ingredients: parsed.ingredients,
        form: parsed.form,
        route: parsed.route,
        formOptions: parsed.formOptions,
        routeOptions: parsed.routeOptions,
        concentrationOptions: parsed.concentrationOptions,
        presentation: parsed.presentation,
        brand: parsed.brand,
        confidence: parsed.confidence,
      };

/**
 * "Detectado del nombre": the cutover's name parser as a read-only suggestion. Writes nothing;
 * the app shows it and the owner confirms it through the link routes.
 */
@Injectable()
export class MedicationSuggestionService {
  constructor(private readonly prisma: PrismaService) {}

  /** For a name being typed. null when the parser cannot tell (LOW, no ingredients). */
  fromName(name: string) {
    const text = typeof name === 'string' ? name.trim() : '';
    return { suggestion: text ? toSuggestion(parseProductName(text), 'NAME') : null };
  }

  /**
   * For a product with no definition: the curated entry of its Square variation (or of the same
   * catalog name) backfilled by the name parse, else the name parse alone.
   */
  async forProduct(productId: string) {
    const product = await this.prisma.product.findUnique({ where: { id: productId }, include: { catalogMappings: { select: { squareVariationId: true } } } });
    if (!product) throw new NotFoundException('Producto no encontrado');
    if (product.medicationDefinitionId) {
      throw new BadRequestException({ success: false, code: 'ALREADY_A_MEDICATION', message: 'Este producto ya es un medicamento', definitionId: product.medicationDefinitionId });
    }
    const byVariation = product.catalogMappings.map((m) => CURATED[m.squareVariationId]).find((e) => e?.esMedicamento);
    const entry = byVariation ?? curatedByName.get(normalize(product.name));
    const nameParse = parseProductName(product.name);
    if (!entry) return { suggestion: toSuggestion(nameParse, 'NAME') };
    return { suggestion: toSuggestion(mergeParsedProductNames(medicineEntryToParsed(entry), nameParse), 'CURATED') };
  }
}
