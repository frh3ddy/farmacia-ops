import { assert } from 'riteway/vitest';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';

/** Two phones registered at Centro, with their stored token hashes. */
const prisma = {
  employeeLocationAssignment: { findFirst: async () => ({ role: 'OWNER', isActive: true }) },
  device: {
    findMany: async () => [
      { id: 'mine', name: 'iPhone', deviceToken: 'hash-mine' },
      { id: 'other', name: 'Caja', deviceToken: 'hash-other' },
    ],
  },
};

/** The device list as a session on `sessionDevice` gets it. */
const listedFrom = async (sessionDevice: string | null) => {
  const controller = new AuthController(new AuthService(prisma as any), {} as any, {} as any);
  const req = { employee: { id: 'e1' }, session: { deviceToken: sessionDevice }, currentLocation: { locationId: 'centro' } };
  return (await controller.getActiveDevices(req as any)).data;
};

describe('GET /auth/devices', () => {
  test('which device is asking', async () => {
    const mine = await listedFrom('hash-mine');

    assert({
      given: 'a session on one of the two devices',
      should: 'mark that one only, and send no token or hash',
      actual: [mine.map((d) => [d.id, d.isCurrent]), JSON.stringify(mine).includes('hash-')],
      expected: [[['mine', true], ['other', false]], false],
    });

    assert({
      given: 'a session on a device not in this list, and one with no device',
      should: 'mark none',
      actual: [...(await listedFrom('hash-elsewhere')), ...(await listedFrom(null))].map((d) => d.isCurrent),
      expected: [false, false, false, false],
    });
  });
});
