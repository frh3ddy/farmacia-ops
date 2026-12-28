/** Descriptions can hold hand-typed costs, so a cashier is never sent one. */
import { assert } from 'riteway/vitest';
import { DataController } from '../data/data.controller';
import { withoutCosts } from './products.service';

const product = () => ({ id: 'p1', name: 'Paracetamol', squareDescription: 'Mx $ 124.86 agosto', suppliers: [] });

/** The old product list as `role` reads it. */
const listedAs = async (role: string) => {
  const controller = new DataController({ product: { findMany: async () => [product()] } } as any);
  const { data } = await controller.getProducts({ currentLocation: { locationId: 'centro', role } } as any);
  return data.map((p) => [p.name, 'squareDescription' in p]);
};

describe('a product as a cashier sees it', () => {
  test('the product reads', () => {
    assert({
      given: 'a product whose description has a cost typed in it',
      should: 'leave the description out',
      actual: 'squareDescription' in withoutCosts(product()),
      expected: false,
    });
  });

  test('the old product list', async () => {
    assert({
      given: 'the list read by a cashier and by a manager',
      should: 'send the description only to the manager',
      actual: [await listedAs('CASHIER'), await listedAs('MANAGER')],
      expected: [[['Paracetamol', false]], [['Paracetamol', true]]],
    });
  });
});
