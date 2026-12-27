import { assert } from 'riteway/vitest';
import { ROLES_KEY } from '../auth/guards/auth.guard';
import { YastasController } from './yastas.controller';

describe('YastasController.recordLoad()', () => {
  test('who may record a top-up', () => {
    assert({
      given: 'the top-up route',
      should: 'leave cashiers out (LocationGuard then checks the body locationId)',
      actual: Reflect.getMetadata(ROLES_KEY, YastasController.prototype.recordLoad),
      expected: ['OWNER', 'MANAGER', 'ACCOUNTANT'],
    });
  });
});
