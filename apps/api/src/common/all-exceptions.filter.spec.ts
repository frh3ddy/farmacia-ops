import { HttpException, HttpStatus, Logger } from '@nestjs/common';
import { assert } from 'riteway/vitest';
import { AllExceptionsFilter } from './all-exceptions.filter';

/** The warnings logged while the filter answers `exception` for a manager's GET /inventory/reports/cogs. */
function warningsFor(exception: unknown) {
  const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  const request = {
    method: 'GET',
    path: '/inventory/reports/cogs',
    ip: '10.0.0.7',
    employee: { id: 'e1' },
    headers: { 'x-session-token': 'secret-session', authorization: 'Bearer secret-device' },
  };
  const response = { status: () => response, json: () => response };
  const host = { switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }) } as any;

  new AllExceptionsFilter().catch(exception, host);
  const messages = warn.mock.calls.map(([message]) => String(message));
  warn.mockRestore();
  return messages;
}

const refused = (status: HttpStatus, message: string) => new HttpException({ success: false, message }, status);

describe('AllExceptionsFilter', () => {
  test('refused request', () => {
    // Regression: 403s were answered and forgotten, so probing other stores'
    // data or owner-only routes left no trace (OWASP A09).
    assert({
      given: 'a request refused with 403',
      should: 'log who asked for what, and why it was refused',
      actual: warningsFor(refused(HttpStatus.FORBIDDEN, 'No tienes acceso a esta sucursal')),
      expected: ['[ACCESS] 403 GET /inventory/reports/cogs employee=e1 ip=10.0.0.7: No tienes acceso a esta sucursal'],
    });
  });

  test('unauthenticated request', () => {
    const lines = warningsFor(refused(HttpStatus.UNAUTHORIZED, 'Invalid session'));

    assert({
      given: 'a request refused with 401',
      should: 'log it without the session or device token',
      actual: { logged: lines.length, leaksToken: lines.some((m) => m.includes('secret')) },
      expected: { logged: 1, leaksToken: false },
    });
  });

  test('locked out', () => {
    assert({
      given: 'a request refused with 429 by a login lockout',
      should: 'log it like any other refusal',
      actual: warningsFor(refused(HttpStatus.TOO_MANY_REQUESTS, 'Demasiados intentos fallidos. Intenta de nuevo en 15 minutos.')),
      expected: ['[ACCESS] 429 GET /inventory/reports/cogs employee=e1 ip=10.0.0.7: Demasiados intentos fallidos. Intenta de nuevo en 15 minutos.'],
    });
  });

  test('other errors', () => {
    assert({
      given: 'a request that fails with 400',
      should: 'not log an access warning',
      actual: warningsFor(refused(HttpStatus.BAD_REQUEST, 'quantity is required')),
      expected: [],
    });
  });
});

/** The JSON body the filter answers for `exception`. */
function bodyFor(exception: unknown) {
  let body: unknown;
  const response = { status: () => response, json: (b: unknown) => { body = b; return response; } };
  const request = { method: 'POST', path: '/auth/pin-login', ip: '10.0.0.7', headers: {} };
  const host = { switchToHttp: () => ({ getRequest: () => request, getResponse: () => response }) } as any;
  vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
  new AllExceptionsFilter().catch(exception, host);
  vi.restoreAllMocks();
  return body;
}

describe('AllExceptionsFilter response body', () => {
  test('error details the app reads', () => {
    const lockedUntil = new Date('2026-11-15T18:30:00.000Z');
    assert({
      given: 'a 401 lockout with code ACCOUNT_LOCKED, lockedUntil and secondsRemaining',
      should: 'pass all three through next to the message',
      actual: bodyFor(new HttpException(
        { success: false, message: 'Cuenta bloqueada', code: 'ACCOUNT_LOCKED', lockedUntil, secondsRemaining: 900 },
        HttpStatus.UNAUTHORIZED,
      )),
      expected: { success: false, message: 'Cuenta bloqueada', code: 'ACCOUNT_LOCKED', lockedUntil, secondsRemaining: 900 },
    });
  });

  test('the product a bulk change refused', () => {
    assert({
      given: 'a 400 from a bulk pause naming the product it refused',
      should: 'pass its productId through, so the app can point at it',
      actual: bodyFor(new HttpException({ success: false, message: 'Recarga Yastás: este producto no lleva existencias', productId: 'p-9' }, HttpStatus.BAD_REQUEST)),
      expected: { success: false, message: 'Recarga Yastás: este producto no lleva existencias', productId: 'p-9' },
    });
  });

    test('anything else in the body', () => {
    assert({
      given: 'an error body with fields the app does not read',
      should: 'drop them',
      actual: bodyFor(new HttpException({ success: false, message: 'PIN incorrecto', employeeId: 'e1' }, HttpStatus.UNAUTHORIZED)),
      expected: { success: false, message: 'PIN incorrecto' },
    });
  });
});

describe('AllExceptionsFilter app fields', () => {
  test('an expired-stock refusal', () => {
    const json = vi.fn();
    const response = { status: () => response, json };
    const host = { switchToHttp: () => ({ getRequest: () => ({}), getResponse: () => response }) } as any;
    const body = { code: 'EXPIRED_STOCK', message: 'x', productId: 'p1', productName: 'P', expiredUnits: 2, products: [{ productId: 'p1' }] };

    new AllExceptionsFilter().catch(new HttpException(body, HttpStatus.CONFLICT), host);

    assert({
      given: 'a refusal naming what is expired',
      should: 'send the app every field it needs',
      actual: json.mock.calls[0][0],
      expected: { success: false, ...body },
    });
  });
});

describe('AllExceptionsFilter not enough stock', () => {
  test('the units on hand', () => {
    const json = vi.fn();
    const response = { status: () => response, json };
    const host = { switchToHttp: () => ({ getRequest: () => ({}), getResponse: () => response }) } as any;

    new AllExceptionsFilter().catch(new HttpException({ code: 'INSUFFICIENT_STOCK', message: 'x', available: 3 }, HttpStatus.BAD_REQUEST), host);

    assert({
      given: 'a refusal for not enough stock',
      should: 'tell the app how many there are',
      actual: json.mock.calls[0][0].available,
      expected: 3,
    });
  });
});
