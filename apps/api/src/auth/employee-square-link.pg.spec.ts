/**
 * #14: an employee linked to their Square team member, against a real Postgres
 * engine (see testing/pglite.ts) for the uniqueness, plus the controller's names.
 */
import { assert } from 'riteway/vitest';
import { startPostgres } from '../testing/pglite';
import { PrismaService } from '../prisma/prisma.service';
import { EmployeeService } from './employee.service';
import { EmployeeController } from './employee.controller';

let prisma: PrismaService;
let stop: () => Promise<void>;
let service: EmployeeService;

beforeAll(async () => {
  ({ prisma, stop } = await startPostgres());
  const auth = { logAction: vi.fn().mockResolvedValue(undefined), hashPIN: (pin: string) => pin };
  service = new EmployeeService(prisma, auth as any);
}, 120_000);

afterAll(() => stop?.());

const newLocation = async () => (await prisma.location.create({ data: { squareId: `SQ-${Math.random()}`, name: 'Centro' } })).id;
const outcome = (promise: Promise<unknown>) => promise.then(() => 'done', (e: any) => e.response?.message ?? e.message);

describe('EmployeeService Square team member link', () => {
  test('linking, moving and unlinking', async () => {
    const locationId = await newLocation();
    const tm = `TM-${locationId}`;
    const ana = await service.createEmployee({ name: 'Ana', locationId, role: 'CASHIER', squareTeamMemberId: tm });
    const beto = await service.createEmployee({ name: 'Beto', locationId, role: 'CASHIER' });

    assert({
      given: 'Ana created linked to a team member, Beto without one',
      should: 'return the link on create and on get, null when unset',
      actual: [ana.squareTeamMemberId, (await service.getEmployee(ana.id)).squareTeamMemberId, beto.squareTeamMemberId],
      expected: [tm, tm, null],
    });

    assert({
      given: "Beto linked to Ana's team member, on update and on create",
      should: 'refuse each, naming who has it',
      actual: [
        await outcome(service.updateEmployee(beto.id, { squareTeamMemberId: tm })),
        await outcome(service.createEmployee({ name: 'Carla', locationId, role: 'CASHIER', squareTeamMemberId: tm })),
      ],
      expected: Array(2).fill('Ese miembro del equipo de Square ya está vinculado a Ana'),
    });

    await service.updateEmployee(ana.id, { squareTeamMemberId: null });
    await service.updateEmployee(beto.id, { squareTeamMemberId: tm });
    await service.updateEmployee(beto.id, { name: 'Beto R.' });

    assert({
      given: 'Ana unlinked, then Beto linked, then Beto renamed without the field',
      should: 'move the link to Beto and keep it when the field is left out, shown in the list too',
      actual: (await service.listEmployees({ locationId })).map((e) => [e.name, e.squareTeamMemberId]),
      expected: [['Ana', null], ['Beto R.', tm]],
    });
  });
});

describe('EmployeeController Square team member names', () => {
  const requestAs = (role: string) => ({ employee: { id: 'owner' }, currentLocation: { role, locationId: 'centro' } }) as any;
  const employees = {
    getEmployee: vi.fn(),
    listEmployees: vi.fn(),
    linkedSquareTeamMemberIds: vi.fn(),
  };
  const directory = vi.fn();
  const controller = new EmployeeController(employees as any, { teamMemberDirectory: directory } as any);

  test('names from Square, and a suggestion for the unlinked', async () => {
    directory.mockResolvedValue([
      { id: 'tm-ana', fullName: 'Ana López' },
      { id: 'tm-jose', fullName: 'José Pérez' },
      { id: 'tm-beto', fullName: 'Beto Ruiz' },
    ]);
    employees.listEmployees.mockResolvedValue([
      { id: 'e1', name: 'Ana', squareTeamMemberId: 'tm-ana' },
      { id: 'e2', name: 'jose perez', squareTeamMemberId: null },
      { id: 'e3', name: 'Carla', squareTeamMemberId: null },
      { id: 'e4', name: 'Viejo', squareTeamMemberId: 'tm-gone' },
    ]);
    employees.linkedSquareTeamMemberIds.mockResolvedValue(['tm-ana', 'tm-gone']);
    const { data } = await controller.listEmployees(requestAs('OWNER'));

    assert({
      given: 'a linked employee, an unlinked one whose name matches a member (case and accents aside), one matching nobody, one linked to a member Square no longer has',
      should: "give the member's name, and suggest the match only for the unlinked",
      actual: data.map((e: any) => [e.name, e.squareTeamMemberName, e.suggestedSquareTeamMember]),
      expected: [
        ['Ana', 'Ana López', null],
        ['jose perez', null, { id: 'tm-jose', fullName: 'José Pérez' }],
        ['Carla', null, null],
        ['Viejo', null, null],
      ],
    });
  });

  test('a member already linked is never suggested, and Square down', async () => {
    directory.mockResolvedValue([{ id: 'tm-ana', fullName: 'Ana' }]);
    employees.getEmployee.mockResolvedValue({ id: 'e9', name: 'Ana', squareTeamMemberId: null });
    employees.linkedSquareTeamMemberIds.mockResolvedValue(['tm-ana']);
    const taken = (await controller.getEmployee('e9')).data;

    directory.mockResolvedValue(null);
    employees.getEmployee.mockResolvedValue({ id: 'e1', name: 'Ana', squareTeamMemberId: 'tm-ana' });
    const down = (await controller.getEmployee('e1')).data;

    assert({
      given: "a second Ana whose namesake member is linked to the first, then Square failing",
      should: 'suggest nothing, then still answer with null names',
      actual: [taken.suggestedSquareTeamMember, [down.squareTeamMemberId, down.squareTeamMemberName, down.suggestedSquareTeamMember]],
      expected: [null, ['tm-ana', null, null]],
    });
  });
});
