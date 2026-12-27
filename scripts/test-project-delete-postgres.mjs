#!/usr/bin/env node
// Real PostgreSQL check for 20261228_project_delete.sql: a project goes with everything in it, or
// nothing changes. Every shipped migration runs first, so the foreign keys, triggers and policies
// that decide here are the real ones and not a copy.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runPostgres } from './task-work-postgres-runtime.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), migrations = path.join(root, 'supabase/migrations');
// The same three that scripts/build-release.mjs leaves out of a customer's schema.
const NOT_SHIPPED = ['20260331_create_orders.sql', '20260403_migrate_member_ids.sql', '20260404_clear_stale_auth_ids.sql'];
const MIGRATION = '20261228_project_delete.sql';
const TASKS = 18_000;
const q = value => "'" + String(value).replaceAll("'", "''") + "'";

export function plan() {
  const names = fs.readdirSync(migrations).filter(name => name.endsWith('.sql') && !NOT_SHIPPED.includes(name)).sort();
  const sql = [], labels = [];
  const raw = text => sql.push(text);
  const check = (label, expression) => { labels.push(label); raw(`SELECT pd_test.check((${expression}),${q(label)});`); };
  const error = (label, statement, code, message) => { labels.push(label); raw(`SELECT pd_test.expect_error(${q(label)},${q(statement)},${q(code)},${q(message)});`); };
  // Rows that the application writes through a command of its own. The triggers look away for these.
  const quietly = text => raw(`SET session_replication_role=replica;${text}SET session_replication_role=origin;`);
  const uid = n => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
  // The result is kept by the test's owner. The call itself runs as the signed-in person, like PostgREST does it.
  const call = (n, project, expected, bugs = 0, detail = null) => raw(`SELECT set_config('request.jwt.claims',${q(JSON.stringify({ sub: uid(n), role: 'authenticated' }))},false);
    SET ROLE authenticated;CREATE TEMP TABLE answer AS SELECT public.livo_project_delete(${q(project)},${expected === null ? 'NULL,NULL' : `${expected},${bugs}`},${detail === null ? 'NULL' : q(detail)}) AS value;RESET ROLE;
    DELETE FROM pd_test.answers;INSERT INTO pd_test.answers SELECT value FROM answer;DROP TABLE answer;`);
  const is = fields => Object.entries({ deleted: false, missing: false, pages: 0, hidden_pages: 0, releases: 0, approvals: 0, moved_approvals: 0, bugs: 0, too_large: false, ...fields })
    .map(([name, value]) => `(SELECT value FROM pd_test.answers)->${q(name)}=${q(JSON.stringify(value))}::jsonb`).join(' AND ');
  const before = () => raw("DELETE FROM pd_test.before;INSERT INTO pd_test.before SELECT pd_test.everything();");
  const same = 'pd_test.everything()=(SELECT value FROM pd_test.before)';
  /** The question and the deletion both name the reason, and every row is as it was. */
  const stands = (label, project, tasks, reason) => {
    before();
    call(1, project, null); check(`${label}: the look says so`, is({ tasks, ...reason }));
    call(1, project, tasks); check(`${label}: nothing is deleted`, `${is({ tasks, ...reason })} AND ${same}`);
  };
  /** A project of three tasks, one of them a subtask, with one of each thing that belongs to a task. */
  const project = id => raw(`INSERT INTO projects(id,line_id,name,key) VALUES(${q(id)},'line',${q('Example ' + id)},${q(id.toUpperCase())});
    INSERT INTO tasks(id,task_key,project_id,title,status_id,creator_id,sprint_id) SELECT ${q(id)}||'-'||n,upper(${q(id)})||'-'||n,${q(id)},'Task '||n,'todo','owner',CASE WHEN n=1 THEN ${q(uid(9))}::uuid END FROM generate_series(1,2) n;
    INSERT INTO tasks(id,task_key,project_id,parent_task_id,title,status_id,creator_id) VALUES(${q(id + '-3')},${q(id.toUpperCase() + '-3')},${q(id)},${q(id + '-1')},'Child','todo','owner');
    INSERT INTO comments(id,task_id,user_id,content) SELECT 'c-'||id,id,'owner','Example' FROM tasks WHERE project_id=${q(id)};
    INSERT INTO task_specs(task_id,background) SELECT id,'Example' FROM tasks WHERE project_id=${q(id)};
    INSERT INTO task_checks(id,task_id,text) SELECT 'k-'||id,id,'Example' FROM tasks WHERE project_id=${q(id)};
    INSERT INTO task_todos(id,task_id,text) SELECT 'o-'||id,id,'Example' FROM tasks WHERE project_id=${q(id)};
    INSERT INTO qa_project_coordination(id,coordinator_id,version,updated_by) VALUES(${q(id)},'admin',1,'owner');
    INSERT INTO qa_coordination_commands(id,project_id,actor_id,payload_hash,response) VALUES(${q('command-' + id)},${q(id)},'owner','x','{}');`);
  const rule = (id, projectId) => `INSERT INTO approval_rules(id,project_id,from_status,to_status,created_by) VALUES(${q(id)},${q(projectId)},'todo','done','owner');`;
  const request = (ruleId, task, status) => `INSERT INTO approval_requests(rule_id,task_id,requested_by,from_status,to_status,status) VALUES(${q(ruleId)},${q(task)},'owner','todo','done',${q(status)});`;

  check('anon cannot call it', "NOT has_function_privilege('anon','livo_project_delete(text,integer,integer,text)','EXECUTE')");
  check('a signed-in person can call it', "has_function_privilege('authenticated','livo_project_delete(text,integer,integer,text)','EXECUTE')");
  check('nobody calls the look by itself', "NOT has_function_privilege('anon','livo_project_delete_look(text)','EXECUTE') AND NOT has_function_privilege('authenticated','livo_project_delete_look(text)','EXECUTE')");
  check('every foreign key into tasks, comments and bugs has an index', `NOT EXISTS(SELECT 1 FROM pg_constraint c WHERE c.contype='f' AND c.confrelid IN('tasks'::regclass,'comments'::regclass,'qa_comments'::regclass,'qa_events'::regclass)
    AND NOT EXISTS(SELECT 1 FROM pg_index i WHERE i.indrelid=c.conrelid AND i.indkey[0]=c.conkey[1] AND i.indpred IS NULL))`);

  raw(`INSERT INTO auth.users(id,email) SELECT ('00000000-0000-0000-0000-00000000000'||n)::uuid,'person'||n||'@example.com' FROM generate_series(1,5) n;
    INSERT INTO members(id,auth_id,name,avatar,email,role,is_active) VALUES('owner',${q(uid(1))},'Owner','','person1@example.com','super_admin',true),('admin',${q(uid(2))},'Admin','','person2@example.com','admin',true),
      ('left',${q(uid(3))},'Left','','person3@example.com','super_admin',false),('member',${q(uid(4))},'Member','','person4@example.com','member',true);
    INSERT INTO product_lines(id,name) VALUES('line','Line');INSERT INTO statuses(id,name,sort_order) VALUES('todo','To do',90),('done','Done',91);
    UPDATE system_settings SET value='{"qa":true,"approvals":true}'::jsonb WHERE key='feature_toggles';`);
  quietly(`INSERT INTO sprints(id,name,is_active) VALUES(${q(uid(9))},'Sprint',true);`);
  for (const id of ['gone', 'approved', 'pages', 'released', 'waiting', 'moved', 'bugs', 'safe']) project(id);

  for (const [label, n] of [['an admin', 2], ['a super admin who has left', 3], ['a member', 4], ['a login without a member', 5]]) {
    before();
    raw(`SELECT set_config('request.jwt.claims',${q(JSON.stringify({ sub: uid(n), role: 'authenticated' }))},false);SET ROLE authenticated;`);
    error(`${label} cannot look`, "SELECT public.livo_project_delete('gone')", '42501', 'project_delete_forbidden');
    error(`${label} cannot delete`, "SELECT public.livo_project_delete('gone',3,0)", '42501', 'project_delete_forbidden');
    raw('RESET ROLE;'); check(`${label} changed nothing`, same);
  }
  raw(`SELECT set_config('request.jwt.claims',${q(JSON.stringify({ sub: uid(1), role: 'authenticated' }))},false);`);
  error('a number below zero is refused', "SELECT public.livo_project_delete('gone',-1,0)", '22023', 'project_delete_invalid');
  error('no project is refused', "SELECT public.livo_project_delete('',1,0)", '22023', 'project_delete_invalid');

  before(); call(1, 'gone', null); check('the look alone deletes nothing', `${is({ tasks: 3 })} AND ${same}`);
  for (const other of [2, 4]) { call(1, 'gone', other); check(`${other} tasks confirmed, three found: nothing is deleted`, `${is({ tasks: 3 })} AND ${same}`); }
  call(1, 'never', 0); check('a project that is not there is missing', `${is({ tasks: 0, missing: true })} AND ${same}`);

  error('tasks without bugs is refused', "SELECT public.livo_project_delete('gone',3)", '22023', 'project_delete_invalid');

  raw(`INSERT INTO task_dependencies(task_id,depends_on_task_id) VALUES('safe-1','gone-1');`);
  call(1, 'gone', 3);
  check('the project is deleted', `${is({ tasks: 3, deleted: true })} AND NOT EXISTS(SELECT 1 FROM projects WHERE id='gone')`);
  const left = (table, column = 'task_id') => `NOT EXISTS(SELECT 1 FROM ${table} WHERE ${column} LIKE 'gone%')`;
  check('and everything in it', ['comments', 'task_specs', 'task_checks', 'task_todos'].map(table => left(table)).join(' AND ')
    + ` AND ${left('tasks', 'project_id')} AND ${left('qa_project_coordination', 'id')} AND ${left('qa_coordination_commands', 'project_id')} AND ${left('task_dependencies', 'depends_on_task_id')}`);
  check('the other projects keep theirs', "(SELECT count(*) FROM tasks WHERE project_id='safe')=3 AND (SELECT count(*) FROM comments WHERE task_id LIKE 'safe%')=3");
  check('the sprint still knows the task', "EXISTS(SELECT 1 FROM sprint_task_history WHERE task_id='gone-1' AND outcome='removed')");
  check('the activity log says who and which', "(SELECT count(*) FROM activity_logs WHERE action='delete_project' AND user_id='owner' AND target_type='project' AND detail='Example gone (GONE)')=1");
  before(); call(1, 'gone', 3); check('a second try finds nothing and adds nothing', `${is({ tasks: 0, missing: true })} AND ${same}`);

  // A finished approval keeps its rule. The project alone could not be deleted, its tasks had to go first.
  quietly(rule(uid(21), 'approved') + request(uid(21), 'approved-1', 'approved'));
  error('the project alone is refused while a finished approval uses its rule', "DELETE FROM projects WHERE id='approved'", '23514', 'approval_rule_has_history');
  call(1, 'approved', 3); check('a project with finished approvals is deleted', `${is({ tasks: 3, deleted: true })} AND NOT EXISTS(SELECT 1 FROM approval_rules WHERE id=${q(uid(21))})`);

  quietly(`INSERT INTO kb_pages(id,title,project_id,created_by,updated_by) VALUES('page-open','Open','pages','owner','owner');
    INSERT INTO kb_pages(id,title,project_id,created_by,updated_by,private_draft_owner_id) VALUES('page-private','Private','pages','member','member','member');`);
  stands('pages', 'pages', 3, { pages: 2, hidden_pages: 1 });
  quietly(`INSERT INTO release_batches(id,title,owner_id,status,version,revision,data,updated_at) VALUES('batch','Release','owner','draft',1,1,'{}',now());
    INSERT INTO release_batch_projects(batch_id,project_id) VALUES('batch','released');INSERT INTO release_batch_tasks(batch_id,task_id) VALUES('batch','released-2');`);
  stands('a release', 'released', 3, { releases: 1 });
  quietly(rule(uid(22), 'waiting') + request(uid(22), 'waiting-1', 'pending'));
  stands('a task that waits for an approval', 'waiting', 3, { approvals: 1 });
  quietly(rule(uid(23), 'moved') + request(uid(23), 'safe-1', 'approved'));
  stands('an approval of a task that moved away', 'moved', 3, { moved_approvals: 1 });
  const bug = (id, projectId, state) => quietly(`INSERT INTO qa_issues(id,project_id,state,reporter_id,title,version,updated_at,data) VALUES(${q(id)},${q(projectId)},${q(state)},'owner','Example',1,now(),'{}');
    INSERT INTO qa_comments(id,issue_id,actor_id,body,created_at) VALUES(${q('comment-' + id)},${q(id)},'owner','Example',now());
    INSERT INTO qa_events(id,issue_id,actor_id,type,detail,version,created_at) VALUES(${q('event-' + id)},${q(id)},'owner','created','',1,now());
    INSERT INTO qa_attachments(id,issue_id,uploaded_by,file_name,mime_type,size,storage_path,comment_id,created_at) VALUES(${q('file-' + id)},${q(id)},'owner','a.png','image/png',10,${q(id + '/a')},${q('comment-' + id)},now());
    INSERT INTO qa_uploads(id,issue_id,actor_id,file_name,mime_type,size,storage_path,created_at,expires_at) VALUES(${q('file-' + id)},${q(id)},'owner','a.png','image/png',10,${q(id + '/a')},now(),now());
    INSERT INTO qa_slack_links(id,issue_id,team_id,channel_id,thread_ts,card_ts) VALUES(${q('slack-' + id)},${q(id)},'T','C',${q('1.' + id)},'2');
    INSERT INTO qa_commands(id,issue_id,actor_id,payload_hash,response) VALUES(${q('command-' + id)},${q(id)},'owner',repeat('a',64),'{}');
    INSERT INTO notifications(recipient_id,sender_id,type,content) VALUES('owner','admin','qa_update',${q(JSON.stringify({ kind: 'qa', issueId: id }))});`);
  const ofBugs = ['qa_issues', 'qa_comments', 'qa_events', 'qa_attachments', 'qa_uploads', 'qa_slack_links', 'qa_commands'];
  bug('bug-new', 'bugs', 'new'); bug('bug-closed', 'bugs', 'closed'); bug('bug-other', 'safe', 'new');
  before(); call(1, 'bugs', null); check('the look counts the bugs, closed ones too', `${is({ tasks: 3, bugs: 2 })} AND ${same}`);
  for (const other of [0, 1, 3]) { call(1, 'bugs', 3, other); check(`${other} bugs confirmed, two found: nothing is deleted`, `${is({ tasks: 3, bugs: 2 })} AND ${same}`); }
  call(1, 'bugs', 3, 2, 'Example, 3 tasks, 2 bugs');
  check('the bugs go with their project', `${is({ tasks: 3, bugs: 2, deleted: true })} AND NOT EXISTS(SELECT 1 FROM projects WHERE id='bugs')`);
  check('and the bug of another project keeps everything', ofBugs.map(table => `(SELECT count(*) FROM ${table})=1`).join(' AND ') + " AND (SELECT count(*) FROM notifications WHERE type='qa_update')=1");
  check('with one line in the activity log', "(SELECT count(*) FROM activity_logs WHERE action='delete_project' AND detail='Example, 3 tasks, 2 bugs')=1 AND NOT EXISTS(SELECT 1 FROM activity_logs WHERE action='delete_qa_issue')");

  // PostgREST stops a signed-in person's statement after eight seconds.
  quietly(`INSERT INTO projects(id,line_id,name,key) VALUES('large','line','Large','LARGE');
    INSERT INTO tasks(id,task_key,project_id,title,status_id,creator_id) SELECT 'large-'||n,'LARGE-'||n,'large','Task','todo','owner' FROM generate_series(1,${TASKS / 2}) n;
    INSERT INTO tasks(id,task_key,project_id,parent_task_id,title,status_id,creator_id) SELECT 'large-'||n,'LARGE-'||n,'large','large-'||(n-${TASKS / 2}),'Child','todo','owner' FROM generate_series(${TASKS / 2 + 1},${TASKS}) n;
    INSERT INTO comments(id,task_id,user_id,content) SELECT 'c-'||id,id,'owner','Example' FROM tasks WHERE project_id='large';
    INSERT INTO task_checks(id,task_id,text) SELECT 'k-'||id,id,'Example' FROM tasks WHERE project_id='large';
    INSERT INTO status_logs(id,task_id,to_status_id,changed_by) SELECT 's-'||id,id,'todo','owner' FROM tasks WHERE project_id='large';`);
  // A server that has run for a while knows how large its tables are.
  raw("ANALYZE;SET statement_timeout='8s';");
  call(1, 'large', TASKS); raw('RESET statement_timeout;');
  check(`${TASKS} tasks are deleted within the eight seconds`, `${is({ tasks: TASKS, deleted: true })} AND NOT EXISTS(SELECT 1 FROM comments WHERE id LIKE 'c-large%')`);
  raw("SELECT jsonb_build_object('status','passed','assertions',count(*)) FROM pd_test.results;");

  const helpers = `CREATE SCHEMA pd_test;CREATE TABLE pd_test.results(name text);CREATE TABLE pd_test.answers(value jsonb);CREATE TABLE pd_test.before(value jsonb);
    CREATE FUNCTION pd_test.check(ok boolean,label text) RETURNS void LANGUAGE plpgsql AS $$BEGIN IF ok IS NOT TRUE THEN RAISE EXCEPTION 'assertion failed: % (last answer %)',label,(SELECT value FROM pd_test.answers LIMIT 1);END IF;INSERT INTO pd_test.results VALUES(label);END$$;
    CREATE FUNCTION pd_test.expect_error(label text,statement text,code text,message text) RETURNS void LANGUAGE plpgsql SECURITY INVOKER AS $$BEGIN
      BEGIN EXECUTE statement;EXCEPTION WHEN OTHERS THEN IF SQLSTATE=code AND SQLERRM=message THEN PERFORM pd_test.passed(label);RETURN;END IF;RAISE EXCEPTION 'assertion failed: % raised % %',label,SQLSTATE,SQLERRM;END;
      RAISE EXCEPTION 'assertion failed: % raised nothing',label;END$$;
    CREATE FUNCTION pd_test.passed(label text) RETURNS void LANGUAGE sql SECURITY DEFINER AS $$INSERT INTO pd_test.results VALUES(label)$$;
    GRANT USAGE ON SCHEMA pd_test TO authenticated;
    -- The content of every table of the application, so that no test has to say which ones could change.
    CREATE FUNCTION pd_test.everything() RETURNS jsonb LANGUAGE plpgsql AS $$DECLARE t text;part text;result jsonb:='{}';BEGIN
      FOR t IN SELECT tablename FROM pg_tables WHERE schemaname='public' ORDER BY 1 LOOP
        EXECUTE format('SELECT count(*)||'':''||COALESCE(md5(string_agg(r::text,chr(10) ORDER BY r::text)),'''') FROM public.%I r',t) INTO part;result:=result||jsonb_build_object(t,part);END LOOP;RETURN result;END$$;`;
  const file = name => fs.readFileSync(path.join(migrations, name), 'utf8')
    // Extensions of the Supabase image. The migrations use the functions of pg_net only, which the fixture has.
    .replace(/^CREATE EXTENSION IF NOT EXISTS pg_(?:cron|net)\b.*$/gm, '');
  return {
    sql: ['SET client_min_messages=warning;', fs.readFileSync(path.join(root, 'scripts/lib/selfhost-postgres-fixture.sql'), 'utf8'), ...names.map(file), file(MIGRATION), helpers, ...sql].join('\n'),
    summary: { assertions: labels.length, migrations: names.length, tasks: TASKS, excluded: ['PostgREST', 'Realtime', 'two sessions at the same time'] },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2), prepared = plan();
  if (args.includes('--sql')) process.stdout.write(prepared.sql);
  else (args.includes('--run') ? runPostgres(prepared, args.includes('--report') ? args[args.indexOf('--report') + 1] : undefined) : Promise.resolve(prepared.summary))
    .then(result => console.log(JSON.stringify(result)))
    .catch(error => { console.error(JSON.stringify(error.report ?? { error: error.message })); process.exitCode = 1; });
}
