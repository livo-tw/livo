// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

type Row = Record<string, unknown>;
type Fixture = {
  exec: (sql: string) => void; rows: (sql: string) => Row[]; row: (sql: string) => Row | null; jwt: () => Promise<string>;
  enableJiraImport: () => Promise<void>; close: () => void;
  call: (body: Row, bearer: string, options: { url: string }) => Promise<{ status: number; body: Row }>;
};
// Same as memberInvitationsCloud.test.ts: Worker globals stay out of the app's type check.
const fixtureModulePath = '../../../scripts/lib/member-invitations-d1-fixture.mjs';
const { createMemberInvitationsFixture } = await import(fixtureModulePath) as { createMemberInvitationsFixture: () => Promise<Fixture> };

let fixture: Fixture;
beforeEach(async () => {
  fixture = await createMemberInvitationsFixture();
  await fixture.enableJiraImport();
  fixture.exec("INSERT INTO statuses(workspace_id,id,name,is_done) VALUES('a','a-s9','Done',1)");
});
afterEach(() => fixture.close());

const line = (key: string, status: string, sprint: string, created = '2024-03-15 10:30', resolved = '') =>
  `Example ${key},${key},${status},ONE,Example Project,${created},${resolved},${sprint}`;
const load = async (...lines: string[]) => fixture.call({
  csv: ['Summary,Issue key,Status,Project key,Project name,Created,Resolved,Sprint', ...lines].join('\n'),
}, await fixture.jwt(), { url: 'https://api.example.com/api/functions/import-jira' });
const cards = () => fixture.rows(`SELECT t.task_key AS card, s.name AS sprint, s.is_active AS running
  FROM tasks t LEFT JOIN sprints s ON s.id=t.sprint_id ORDER BY t.task_key`).map(row => ({ ...row }));

describe('sprints of a Jira export', () => {
  it('come in finished, keep their closed cards and hand the open ones to the running sprint', async () => {
    const result = await load(
      line('ONE-1', 'Done', 'Sprint 1', '2024-03-15 10:30', '2024-03-20 09:00'), line('ONE-2', 'To Do', 'Sprint 1'),
      line('ONE-3', 'Done', 'Sprint 2', '2024-04-01 10:30', '2024-04-05 09:00'), line('ONE-4', 'Done', ''));
    expect(result).toMatchObject({ status: 200, body: { success: true, warnings: [], stats: { tasksInserted: 4, sprintsCreated: 2 } } });
    const running = fixture.row('SELECT name FROM sprints WHERE is_active=1') as { name: string };
    expect(cards()).toEqual([
      { card: 'ONE-1', sprint: 'Sprint 1', running: 0 }, { card: 'ONE-2', sprint: running.name, running: 1 },
      { card: 'ONE-3', sprint: 'Sprint 2', running: 0 }, { card: 'ONE-4', sprint: null, running: null },
    ]);
    expect(fixture.rows(`SELECT name,substr(started_at,1,10) AS started,substr(completed_at,1,10) AS completed,completed_count AS done,pending_count AS open
      FROM sprints WHERE is_active=0 ORDER BY name`).map(row => ({ ...row }))).toEqual([
      { name: 'Sprint 1', started: '2024-03-15', completed: '2024-03-20', done: 1, open: 1 },
      { name: 'Sprint 2', started: '2024-04-01', completed: '2024-04-05', done: 1, open: 0 },
    ]);
    // What the cards looked like when Jira closed the sprint is not in the file, so it stays unknown.
    expect(fixture.rows(`SELECT s.name AS sprint, h.task_key AS card, h.outcome FROM sprint_task_history h JOIN sprints s ON s.id=h.sprint_id
      WHERE s.is_active=0 ORDER BY 1,2`).map(row => ({ ...row }))).toEqual([
      { sprint: 'Sprint 1', card: 'ONE-1', outcome: 'unknown' }, { sprint: 'Sprint 1', card: 'ONE-2', outcome: 'unknown' },
      { sprint: 'Sprint 2', card: 'ONE-3', outcome: 'unknown' },
    ]);
  });

  it('are left out with a warning when they cannot be written, and the cards still arrive', async () => {
    fixture.exec("CREATE TRIGGER refuse_example BEFORE INSERT ON sprints WHEN NEW.name='Sprint 1' BEGIN SELECT RAISE(ABORT,'refused'); END");
    const result = await load(line('ONE-1', 'Done', 'Sprint 1'), line('ONE-2', 'Done', 'Sprint 2'));
    expect(result).toMatchObject({ status: 200, body: { warnings: ['sprints'], stats: { tasksInserted: 2, sprintsCreated: 1 } } });
    expect(cards()).toEqual([{ card: 'ONE-1', sprint: null, running: null }, { card: 'ONE-2', sprint: 'Sprint 2', running: 0 }]);
  });
});
