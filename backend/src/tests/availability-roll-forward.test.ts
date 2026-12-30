import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { AvailabilityService } from '../modules/scheduling/availability.service';

/**
 * The roll-forward job: a recurring availability rule keeps producing bookable slots after the window it was created with has passed.
 * The repository is replaced by an in-memory stand-in so each rule of the job (what it adds, what it never touches) is checked on its own.
 * Time is fixed at 2026-12-13 10:00 UTC; the office is in Etc/GMT-3 (UTC+3), so "today" there is 2026-12-13.
 */

const NOW = new Date('2026-12-13T10:00:00.000Z');
const TZ = 'Etc/GMT-3';

type Slot = { host_id: number; start_time: Date; end_time: Date; is_booked: boolean; slot_state: string; availability_rule_id: number };

function setup(rules: any[], slots: Slot[] = [], latestByRule: Record<number, Date | null> = {}) {
  const marks: Array<[number, string]> = [];
  const created: Slot[] = [];
  const updated: unknown[] = [];
  const repository = {
    findAllRules: jest.fn(async () => rules),
    findOfficeTimezone: jest.fn(async () => TZ),
    findLatestSlotStartForRule: jest.fn(async (id: number) => (id in latestByRule ? latestByRule[id] : null)),
    markRuleMaterialized: jest.fn(async (id: number, key: string) => { marks.push([id, key]); return [1]; }),
    findSlotByHostWindow: jest.fn(async (host: number, start: Date) => slots.find((s) => s.host_id === host && s.start_time.getTime() === start.getTime()) ?? null),
    createSlot: jest.fn(async (payload: any) => { created.push(payload); slots.push(payload); return payload; }),
    updateSlot: jest.fn(async (slot: any, payload: any) => { updated.push(payload); return slot; }),
  };
  const service = new AvailabilityService();
  (service as any).repository = repository;
  return { service, repository, marks, created, updated };
}

/** A daily 09:00-11:00 rule, which makes two one-hour slots a day. */
const dailyRule = (over: Record<string, unknown> = {}) => ({
  id: 1, host_id: 7, office_id: 5, recurrence_type: 'DAILY', day_of_week: 0, start_time: '09:00:00', end_time: '11:00:00', is_available: true, slots_materialized_through: null, ...over,
});
/** The date (office time) a created slot is on. */
const dayOf = (slot: Slot) => new Date(slot.start_time.getTime() + 3 * 3_600_000).toISOString().slice(0, 10);

beforeEach(() => { jest.useFakeTimers().setSystemTime(NOW); });
afterEach(() => { jest.useRealTimers(); jest.restoreAllMocks(); });

describe('rollForwardSlots', () => {
  it('adds only the dates after the last date already written, up to the horizon, and records how far it went', async () => {
    const { service, created, marks } = setup([dailyRule({ slots_materialized_through: '2026-12-20' })]);
    const result = await service.rollForwardSlots({ horizonDays: 14 });
    // today is 12-13, so the horizon is 12-27; 12-20 is already done, so 12-21 .. 12-27 (7 days, 2 slots each)
    expect(new Set(created.map(dayOf))).toEqual(new Set(['2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25', '2026-12-26', '2026-12-27']));
    expect(created).toHaveLength(14);
    expect(marks).toEqual([[1, '2026-12-27']]);
    expect(result).toMatchObject({ rules: 1, rolled: 1, upToDate: 0, slotsCreated: 14, failed: 0 });
  });

  it('does nothing for a rule that is already written up to the horizon', async () => {
    const { service, created, marks } = setup([dailyRule({ slots_materialized_through: '2026-12-27' })]);
    expect(await service.rollForwardSlots({ horizonDays: 14 })).toMatchObject({ rolled: 0, upToDate: 1, slotsCreated: 0 });
    expect(created).toHaveLength(0);
    expect(marks).toHaveLength(0);
  });

  it('never writes again a slot a host deleted inside the window', async () => {
    // Written through 12-26; the host deleted every slot of 12-15. The job must not bring them back.
    const { service, created } = setup([dailyRule({ slots_materialized_through: '2026-12-26' })], []);
    await service.rollForwardSlots({ horizonDays: 14 });
    expect(created.map(dayOf)).not.toContain('2026-12-15');
    expect(new Set(created.map(dayOf))).toEqual(new Set(['2026-12-27']));
  });

  it('leaves an existing slot exactly as it is, booked or not', async () => {
    const start = new Date('2026-12-27T06:00:00.000Z'); // 09:00 office time
    const existing: Slot = { host_id: 7, start_time: start, end_time: new Date(start.getTime() + 3_600_000), is_booked: false, slot_state: 'BLOCKED', availability_rule_id: 1 };
    const { service, created, updated } = setup([dailyRule({ slots_materialized_through: '2026-12-26' })], [existing]);
    await service.rollForwardSlots({ horizonDays: 14 });
    expect(updated).toHaveLength(0); // an existing slot is not rewritten
    expect(existing.slot_state).toBe('BLOCKED');
    expect(created.filter((s) => s.start_time.getTime() === start.getTime())).toHaveLength(0);
    expect(created).toHaveLength(1); // only the other hour of 12-27, which did not exist
  });

  it('takes the marker of a rule that has none from its latest slot, once, and does not touch earlier dates', async () => {
    const latest = new Date('2026-12-24T06:00:00.000Z');
    const { service, created, marks } = setup([dailyRule()], [], { 1: latest });
    await service.rollForwardSlots({ horizonDays: 14 });
    expect(Math.min(...created.map((s) => s.start_time.getTime()))).toBeGreaterThanOrEqual(new Date('2026-12-25T00:00:00.000Z').getTime() - 3 * 3_600_000);
    expect(new Set(created.map(dayOf))).toEqual(new Set(['2026-12-25', '2026-12-26', '2026-12-27']));
    expect(marks).toEqual([[1, '2026-12-27']]);
  });

  it('starts from today for a rule that has no marker and no slots at all', async () => {
    const { service, created } = setup([dailyRule()], [], {});
    await service.rollForwardSlots({ horizonDays: 7 });
    // 09:00 and 10:00 today are already past at 13:00 office time; 11:00 would be the end, so today gives nothing, then 12-14 .. 12-20
    expect(new Set(created.map(dayOf))).toEqual(new Set(['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20']));
  });

  it('writes a rule whose last slot is long past (the original defect) from today forward', async () => {
    const { service, created, marks } = setup([dailyRule()], [], { 1: new Date('2026-10-30T06:00:00.000Z') });
    await service.rollForwardSlots({ horizonDays: 7 });
    expect(Math.min(...created.map((s) => s.start_time.getTime()))).toBeGreaterThan(NOW.getTime());
    expect(marks).toEqual([[1, '2026-12-20']]);
  });

  it('carries on past a rule that fails, counts it, and retries it next time (its marker is not moved)', async () => {
    const good = dailyRule({ id: 2, host_id: 8, slots_materialized_through: '2026-12-20' });
    const bad = dailyRule({ id: 1, slots_materialized_through: '2026-12-20' });
    const { service, repository, marks, created } = setup([bad, good]);
    (repository.findSlotByHostWindow as any).mockImplementation(async (host: number) => { if (host === 7) throw new Error('database went away'); return null; });
    const result = await service.rollForwardSlots({ horizonDays: 14 });
    expect(result).toMatchObject({ rules: 2, rolled: 1, failed: 1 });
    expect(marks).toEqual([[2, '2026-12-27']]);
    expect(created.every((s) => s.host_id === 8)).toBe(true);
  });

  it('ignores a second call while one is running', async () => {
    const { service, repository } = setup([dailyRule({ slots_materialized_through: '2026-12-26' })]);
    let release!: () => void;
    (repository.findAllRules as any).mockImplementation(() => new Promise((r) => { release = () => r([]); }));
    const first = service.rollForwardSlots({ horizonDays: 14 });
    expect(await service.rollForwardSlots({ horizonDays: 14 })).toMatchObject({ rules: 0, rolled: 0 });
    release();
    await first;
    expect(repository.findAllRules).toHaveBeenCalledTimes(1);
  });

  it('writes BLOCKED slots for a rule that blocks time, and honours a weekly rule\'s day', async () => {
    const weekly = dailyRule({ recurrence_type: 'WEEKLY', day_of_week: 3, is_available: false, slots_materialized_through: '2026-12-13' }); // Wednesday
    const { service, created } = setup([weekly]);
    await service.rollForwardSlots({ horizonDays: 21 });
    expect(new Set(created.map(dayOf))).toEqual(new Set(['2026-12-16', '2026-12-23', '2026-12-30']));
    expect(created.every((s) => s.slot_state === 'BLOCKED')).toBe(true);
  });
});

describe('creating, editing and rebuilding still mark how far the slots go', () => {
  it('rebuildOfficeSlots writes the horizon again and records its end', async () => {
    const rule = dailyRule();
    const { service, repository, marks } = setup([rule]);
    (repository as any).findRulesByOffice = jest.fn(async () => [rule]);
    (repository as any).deleteFutureUnbookedSlotsForRule = jest.fn(async () => 0);
    await service.rebuildOfficeSlots(5, 10);
    expect(marks).toEqual([[1, '2026-12-23']]);
  });
});
