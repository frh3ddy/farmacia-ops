import { assert } from 'riteway/vitest';
import { EmployeeController } from './employee.controller';

// Ana is a cashier at Centro, Beto a manager at Centro, Caro a cashier at Norte only.
const people: Record<string, object> = {
  ana: { id: 'ana', assignments: [{ locationId: 'centro', role: 'CASHIER', isActive: true }] },
  beto: { id: 'beto', assignments: [{ locationId: 'centro', role: 'MANAGER', isActive: true }] },
  caro: { id: 'caro', assignments: [{ locationId: 'norte', role: 'CASHIER', isActive: true }] },
  dani: { id: 'dani', assignments: [{ locationId: 'centro', role: 'CASHIER', isActive: false }] },
};

/** 'reset', or the refusal's HTTP status, for `role` at Centro unlocking `target`. */
async function unlock(role: string, target: string, self = 'me') {
  const service = {
    getEmployee: vi.fn().mockImplementation(async (id: string) => people[id] ?? { id, assignments: [] }),
    resetPINLockout: vi.fn().mockResolvedValue({ success: true }),
  };
  const here = { locationId: 'centro', role, isActive: true };
  const req = { employee: { id: self }, currentLocation: here, accessibleLocations: [here] } as any; // fixture: only the fields the controller reads
  return new EmployeeController(service as any, {} as any).resetPINLockout(target, req).then(
    () => (service.resetPINLockout.mock.calls.length ? 'reset' : 'not reset'),
    (e) => e.getStatus?.(),
  );
}

describe('EmployeeController.resetPINLockout', () => {
  test('a manager', async () => {
    assert({
      given: 'a Centro manager unlocking a Centro cashier, a Centro manager, a Norte-only cashier and a former Centro cashier',
      should: 'unlock only the Centro cashier (same rule as setting a PIN)',
      actual: [await unlock('MANAGER', 'ana'), await unlock('MANAGER', 'beto'), await unlock('MANAGER', 'caro'), await unlock('MANAGER', 'dani')],
      expected: ['reset', 403, 404, 404],
    });
  });

  test('the owner', async () => {
    assert({
      given: 'the owner unlocking a manager here and a cashier at another store',
      should: 'unlock both',
      actual: [await unlock('OWNER', 'beto'), await unlock('OWNER', 'caro')],
      expected: ['reset', 'reset'],
    });
  });
});

describe('EmployeeController.resetPINLockout messages', () => {
  test('someone not at this store', async () => {
    const service = { getEmployee: vi.fn().mockResolvedValue(people.caro), resetPINLockout: vi.fn() };
    const here = { locationId: 'centro', role: 'MANAGER', isActive: true };
    const req = { employee: { id: 'me' }, currentLocation: here, accessibleLocations: [here] } as any; // fixture: only the fields the controller reads
    const message = await new EmployeeController(service as any, {} as any).resetPINLockout('caro', req).catch((e) => e.response?.message);

    assert({
      given: 'a Centro manager unlocking a Norte-only cashier',
      should: 'say so in Spanish',
      actual: message,
      expected: 'Ese empleado no trabaja en esta sucursal',
    });
  });
});
