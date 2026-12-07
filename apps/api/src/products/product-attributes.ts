import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

const MAX_ATTRIBUTES = 20;
const MAX_KEY = 40;
const MAX_VALUE = 200;

export type Attribute = { key: string; value: string };
const refuse = (code: string, message: string, key?: string) =>
  new BadRequestException({ success: false, code, message, ...(key !== undefined && { key }) });

/** Trimmed keys, unique ignoring case, at most 20, each 1–40 chars. */
function cleanKeys(keys: unknown[], what: string): string[] {
  if (!Array.isArray(keys)) throw refuse('ATTRIBUTE_INVALID', `${what} debe ser una lista`);
  if (keys.length > MAX_ATTRIBUTES) throw refuse('ATTRIBUTE_LIMIT', `Máximo ${MAX_ATTRIBUTES} atributos`);
  const seen = new Set<string>();
  return keys.map((raw) => {
    const key = typeof raw === 'string' ? raw.trim() : '';
    if (!key || key.length > MAX_KEY) throw refuse('ATTRIBUTE_INVALID', `El nombre del atributo debe tener de 1 a ${MAX_KEY} letras`, key || '');
    if (seen.has(key.toLowerCase())) throw refuse('ATTRIBUTE_KEY_DUPLICATE', `El atributo "${key}" está repetido`, key);
    seen.add(key.toLowerCase());
    return key;
  });
}

/** A product's free-form attributes and the per-category suggested keys (#21 6c). App only: never sent to Square. */
@Injectable()
export class ProductAttributeService {
  constructor(private readonly prisma: PrismaService) {}

  async getAttributes(productId: string): Promise<Attribute[]> {
    const rows = await this.prisma.productAttribute.findMany({ where: { productId }, orderBy: { position: 'asc' } });
    return rows.map(({ key, value }) => ({ key, value }));
  }

  /** Replaces the whole list. An archived product is refused. */
  async setAttributes(productId: string, body: { attributes?: Attribute[] }): Promise<Attribute[]> {
    const product = await this.prisma.product.findUnique({ where: { id: productId }, select: { isDiscontinued: true } });
    if (!product) throw new NotFoundException('Producto no encontrado');
    if (product.isDiscontinued) throw refuse('PRODUCT_ARCHIVED', 'Un producto archivado no se edita');
    const input = body?.attributes;
    if (!Array.isArray(input)) throw refuse('ATTRIBUTE_INVALID', 'attributes debe ser una lista');
    const keys = cleanKeys(input.map((a) => a?.key), 'attributes');
    const rows = input.map((a, position) => {
      const value = typeof a?.value === 'string' ? a.value.trim() : '';
      if (!value || value.length > MAX_VALUE) throw refuse('ATTRIBUTE_INVALID', `El valor de "${keys[position]}" debe tener de 1 a ${MAX_VALUE} letras`, keys[position]);
      return { productId, key: keys[position], value, position };
    });
    await this.prisma.$transaction([
      this.prisma.productAttribute.deleteMany({ where: { productId } }),
      this.prisma.productAttribute.createMany({ data: rows }),
    ]);
    return this.getAttributes(productId);
  }

  async getTemplate(categoryId: string): Promise<{ keys: string[] }> {
    if (!(await this.prisma.category.findUnique({ where: { id: categoryId } }))) throw new NotFoundException('Categoría no encontrada');
    const rows = await this.prisma.categoryAttributeKey.findMany({ where: { categoryId }, orderBy: { position: 'asc' } });
    return { keys: rows.map((r) => r.key) };
  }

  async setTemplate(categoryId: string, body: { keys?: string[] }): Promise<{ keys: string[] }> {
    if (!(await this.prisma.category.findUnique({ where: { id: categoryId } }))) throw new NotFoundException('Categoría no encontrada');
    const keys = cleanKeys(body?.keys as unknown[], 'keys');
    await this.prisma.$transaction([
      this.prisma.categoryAttributeKey.deleteMany({ where: { categoryId } }),
      this.prisma.categoryAttributeKey.createMany({ data: keys.map((key, position) => ({ categoryId, key, position })) }),
    ]);
    return this.getTemplate(categoryId);
  }

  /** Suggestion chips: the category's template keys first, then every used key by how many products carry it (case merged). */
  async attributeKeys(categoryId?: string): Promise<{ keys: { key: string; count: number }[] }> {
    const used = await this.prisma.productAttribute.groupBy({ by: ['key'], _count: { _all: true } });
    const merged = new Map<string, { key: string; count: number; top: number }>();
    for (const { key, _count } of used) {
      const entry = merged.get(key.toLowerCase());
      if (!entry) merged.set(key.toLowerCase(), { key, count: _count._all, top: _count._all });
      else {
        entry.count += _count._all;
        if (_count._all > entry.top) Object.assign(entry, { key, top: _count._all });
      }
    }
    const template = categoryId ? (await this.getTemplate(categoryId)).keys : [];
    const first = template.map((key) => ({ key, count: merged.get(key.toLowerCase())?.count ?? 0 }));
    const inTemplate = new Set(template.map((k) => k.toLowerCase()));
    const rest = [...merged.entries()]
      .filter(([lower]) => !inTemplate.has(lower))
      .map(([, { key, count }]) => ({ key, count }))
      .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
    return { keys: [...first, ...rest] };
  }
}
