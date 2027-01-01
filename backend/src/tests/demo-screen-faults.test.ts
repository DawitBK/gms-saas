import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, jest } from '@jest/globals';
import { ServiceController } from '../modules/services/service.controller';

/**
 * Seen on 2026-12-31 clicking through the demo: the Services screen stopped at 20 services, the department filters listed "Finance" four times,
 * finished visits still said "Awaiting" approval, and System Health said "All systems nominal" over 354 failed e-mails.
 */
const read = (...parts: string[]) => fs.readFileSync(path.resolve(__dirname, '..', '..', '..', 'frontend', ...parts), 'utf8');
// Loaded by path: the frontend is outside this package's rootDir, and has no test runner of its own.
const lib = (name: string) => require(path.resolve(__dirname, '..', '..', '..', 'frontend', 'shared', 'lib', name));
const { departmentLabel } = lib('department-label') as { departmentLabel: (d: object, oneOffice: boolean) => string };
const { approvalLabel } = lib('approval-label') as { approvalLabel: (visit: object, waiting?: string) => string };

describe('GET /services', () => {
  async function limitFor(query: Record<string, unknown>) {
    const execute = jest.fn(async () => ({ services: [], total: 0, page: 1, limit: 1, totalPages: 0 }));
    const controller = Object.create(ServiceController.prototype) as any;
    const made = new (ServiceController as any)(...Array(8).fill({ execute }));
    Object.assign(controller, made);
    const res: any = { set: jest.fn(), status: jest.fn(() => res), json: jest.fn(() => res) };
    await controller.list({ query, user: { id: 1 }, userRoles: ['super_admin'] } as any, res);
    return (execute.mock.calls[0] as any[])[0].limit;
  }
  // The route's schema has already filled in page 1 and limit 20 when the caller sent neither.
  it('sends the whole list to a caller that asks for it, and 20 to one that does not', async () => {
    expect(await limitFor({ page: 1, limit: 2000 })).toBe(2000);
    expect(await limitFor({ page: 1, limit: 20 })).toBe(20);
  });
  it('the Services screen asks for the whole list', () => {
    const call = read('features', 'management', 'api.ts').match(/async listServices\([\s\S]*?\n  \}/)![0];
    expect(call).toMatch(/limit: 2000/);
  });
});

describe('department filters', () => {
  const finance = { name: 'Finance', Office: { name: 'Head Office' } };
  it('name the office while several offices are listed, and not once one is chosen', () => {
    expect(departmentLabel(finance, false)).toBe('Finance (Head Office)');
    expect(departmentLabel(finance, true)).toBe('Finance');
    expect(departmentLabel({ name: 'Finance' }, false)).toBe('Finance');
  });
  it.each([['services', 'AdminServicesPage.tsx'], ['hosts', 'page.tsx']])('the %s screen uses it', (dir, file) => {
    expect(read('app', 'admin', dir, file)).toContain('departmentLabel(');
  });
});

describe('the Approval box of a visit', () => {
  it.each(['EXPIRED', 'CANCELLED', 'COMPLETED', 'NO_SHOW'])('does not call a visit that is %s "awaiting"', (status) => {
    expect(approvalLabel({ status, latest_approval: null })).toBe('No decision recorded');
  });
  it('still says so for a visit that waits, and shows a decision when there is one', () => {
    expect(approvalLabel({ status: 'PENDING' }, 'AWAITING')).toBe('AWAITING');
    expect(approvalLabel({ status: 'ESCALATED' })).toBe('Awaiting');
    expect(approvalLabel({ status: 'EXPIRED', latest_approval: { status: 'APPROVED' } })).toBe('APPROVED');
  });
});

it('System Health counts the jobs that failed in the background queues', () => {
  const source = read('features', 'operations', 'components', 'IntegrationHealthPanel.tsx');
  const total = source.match(/const totalFailures =[\s\S]*?;\n/)![0];
  expect(total).toContain('q.failed');
});
