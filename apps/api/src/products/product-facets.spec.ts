import { assert } from 'riteway/vitest';
import { ProductsController } from './products.controller';

/** GET /products and /products/facets: how the board's facet params reach the service, and who may filter by supplier. */
function routes(role: string) {
  const service = {
    getProducts: vi.fn(async () => ({ success: true, data: [] })),
    getFacets: vi.fn(async () => ({ success: true, data: { categories: [], attributes: [] } })),
  };
  const controller = new ProductsController(service as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  const centro = { locationId: 'centro', role, isActive: true };
  const req = { currentLocation: centro, accessibleLocations: [centro] } as any; // fixture: only the fields the controller reads
  const list = (q: Record<string, unknown>) => controller.getProducts('centro', '1', '50', '', '', req, undefined, q);
  const facets = (q: Record<string, unknown>, filter = '') => controller.getFacets('centro', 'para', filter, q, req);
  const statusOf = (p: Promise<unknown>) => p.then(() => 200, (e: any) => e.getStatus());
  const codeOf = (p: Promise<unknown>) => p.then(() => null, (e: any) => e.getResponse().code);
  return { service, list, facets, statusOf, codeOf };
}

describe('the board facets on the product routes', () => {
  test('params reach the list and the facets', async () => {
    const { service, list, facets } = routes('OWNER');
    await list({ categoryId: 'c1', subcategoryId: ' s1 ', supplierId: 'v1', attr: ['Forma:Tabletas', 'Estéril:Sí'] });
    await list({ attr: 'Forma:Tabletas' });
    await facets({ categoryId: 'c1' });
    const listed = (service.getProducts.mock.calls as any[]).map((c) => c[1]);
    const faceted = (service.getFacets.mock.calls as any[])[0];

    assert({
      given: 'repeated, single and absent attr params, and a facets call',
      should: 'pass trimmed ids and an attrs array (empty when absent), and ask for suppliers when the caller may see them',
      actual: [
        [listed[0].categoryId, listed[0].subcategoryId, listed[0].supplierId, listed[0].attrs],
        listed[1].attrs,
        [faceted[1].search, faceted[1].categoryId, faceted[2]],
      ],
      expected: [['c1', 's1', 'v1', ['Forma:Tabletas', 'Estéril:Sí']], ['Forma:Tabletas'], ['para', 'c1', true]],
    });
  });

  test('a cashier and suppliers', async () => {
    const { service, list, facets, statusOf, codeOf } = routes('CASHIER');
    const refused = [await statusOf(list({ supplierId: 'v1' })), await codeOf(facets({ supplierId: 'v1' }))];
    await facets({});

    assert({
      given: 'a cashier filtering by supplier, and then asking for the facets',
      should: 'refuse the supplier filter with 403 SUPPLIER_FORBIDDEN and ask the service to leave suppliers out',
      actual: [refused, (service.getFacets.mock.calls as any[])[0][2]],
      expected: [[403, 'SUPPLIER_FORBIDDEN'], false],
    });
  });

  test('a cashier and the cost chips', async () => {
    const { service, facets, statusOf } = routes('CASHIER');
    const refused = [await statusOf(facets({}, 'lowMargin')), await statusOf(facets({}, 'atRisk'))];

    assert({
      given: 'a cashier asking for the facets under the margin chip and the at-risk chip',
      should: 'refuse both with 403, as the list does, and never reach the service',
      actual: [refused, service.getFacets.mock.calls.length],
      expected: [[403, 403], 0],
    });
  });
});
