// @vitest-environment node
// Actual SQLite schema/triggers and Worker adapter. Only synthetic data.
import {DatabaseSync} from 'node:sqlite';
import {Worker} from 'node:worker_threads';
import {createHash,randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {beforeEach,afterEach,describe,it,expect,vi} from 'vitest';
vi.mock('../../worker/src/license',()=>({isProfessional:async()=>true}));
vi.mock('../../worker/src/notify',()=>({notifyChanges:vi.fn(()=>Promise.resolve())}));
vi.mock('../../worker/src/functions/emailNotify',()=>({sendNotificationEmails:()=>Promise.resolve()}));
vi.mock('../../worker/src/functions/webhooks',()=>({dispatchWebhooks:()=>Promise.resolve()}));
import {executeTaskWorkCommand} from '../../worker/src/taskWork';
import {canonicalTaskWorkPayload,parseTaskWorkCommand} from '../../worker/src/taskWorkCore';
import {runQuery} from '../../worker/src/db';
import {notifyChanges} from '../../worker/src/notify';
import {applyPostTenantSchemaUpgrades} from '../../worker/migrate/schema-upgrades.mjs';
import {assertTaskWorkImportSafe} from '../../worker/migrate/task-work-import-guard.mjs';

let db,env,beforeMutation,dir,filename,seq;
const actor=(id='member',workspaceId='a')=>({userId:id,email:id+'@example.test',member:{id,role:id==='admin'?'admin':id==='super'?'super_admin':'member',workspaceId}});
const rows=sql=>db.prepare(sql).all();
const task=(id='t')=>db.prepare('SELECT * FROM tasks WHERE id=?').get(id);
const command=(operation,fields={},taskId='t')=>({commandId:'work-native-'+(++seq),operation,taskId,...fields});
const add=(list='checks',taskId='t')=>command('add_item',{list,text:'Synthetic item',isDone:false},taskId);
const child=(fields={},taskId='t')=>command('create_subtask',{title:'Synthetic child',statusId:'todo',priority:'medium',assigneeId:'member',reviewerId:'other',dueDate:null,...fields},taskId);
const run=(c,who=actor())=>executeTaskWorkCommand(env,who,c);
const query=(table,op,values,id='t',who=actor())=>runQuery(env,{waitUntil:()=>{}},who,{table,op,values,filters:[{col:'id',op:'eq',val:id}]});
const assertAtomic=()=>{expect(rows('SELECT * FROM task_work_contexts')).toHaveLength(0);expect(rows('SELECT * FROM task_work_internal_versions')).toHaveLength(0);expect(rows('SELECT * FROM task_work_receipts')).toHaveLength(rows('SELECT * FROM task_work_events').length);};
// Bootstrap the real schema atomically; avoid a disk sync for every DDL statement. Test writes retain their original transactions.
beforeEach(()=>{
 seq=0;dir=fs.mkdtempSync(path.join(os.tmpdir(),'livo-task-work-native-'));filename=path.join(dir,'synthetic.sqlite');
 db=new DatabaseSync(filename);db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
 db.exec('BEGIN;');try{db.exec(fs.readFileSync(new URL('../../worker/schema.sql',import.meta.url),'utf8'));db.exec('COMMIT;');}catch(error){db.exec('ROLLBACK;');throw error;}
 db.exec(`INSERT INTO workspaces(id,name) VALUES('a','Synthetic A'),('b','Synthetic B');
 INSERT INTO product_lines(workspace_id,id,name) VALUES('a','la','A'),('b','lb','B');
 INSERT INTO projects(workspace_id,id,line_id,name,key,is_archived) VALUES('a','p','la','P','P',0),('a','q','la','Q','Q',0),('a','archived','la','Archived','AR',1),('b','foreign','lb','Foreign','F',0);
 INSERT INTO statuses(workspace_id,id,name) VALUES('a','todo','Todo'),('b','foreign-status','Todo');`);
 for(const id of ['member','other','admin','super','foreign-member']){
  const ws=id==='foreign-member'?'b':'a';
  db.prepare('INSERT INTO auth_users(id,email) VALUES(?,?)').run(id,id+'@example.test');
  db.prepare('INSERT INTO members(workspace_id,id,name,avatar,email,role,auth_id) VALUES(?,?,?,?,?,?,?)').run(ws,id,id,'',id+'@example.test',actor(id).member.role,id);
 }
 for(const [id,p,ws,s,creator] of [['t','p','a','todo','member'],['t2','p','a','todo','member'],['t3','p','a','todo','member'],['tq','q','a','todo','member'],['ta','archived','a','todo','member'],['tf','foreign','b','foreign-status','foreign-member']])
  db.prepare('INSERT INTO tasks(workspace_id,id,task_key,project_id,title,status_id,creator_id,assignee_id,reviewer_id) VALUES(?,?,?,?,?,?,?,?,?)').run(ws,id,id,p,'Synthetic task',s,creator,creator,ws==='a'?'other':creator);
 beforeMutation=null;
 class Statement{
  constructor(sql){this.sql=sql;this.args=[];}
  bind(...args){this.args=args;return this;}
  check(){if(beforeMutation&&/^\s*INSERT INTO task_work_contexts/i.test(this.sql)){const fn=beforeMutation;beforeMutation=null;fn();}}
  async first(){this.check();return db.prepare(this.sql).get(...this.args)??null;}
  async all(){this.check();return{results:db.prepare(this.sql).all(...this.args),success:true};}
  async run(){this.check();return{meta:db.prepare(this.sql).run(...this.args),success:true};}
 }
 env={DB:{prepare:sql=>new Statement(sql),batch:async statements=>{db.exec('BEGIN');try{const out=[];for(const s of statements)out.push(await s.all());db.exec('COMMIT');return out;}catch(e){db.exec('ROLLBACK');throw e;}}}};
});
afterEach(()=>{db?.close();if(dir&&path.resolve(dir).startsWith(path.resolve(os.tmpdir())+path.sep)&&path.basename(dir).startsWith('livo-task-work-native-'))fs.rmSync(dir,{recursive:true,force:true});});

describe('TaskWork native SQLite parity',()=>{
 it('reapplies real post-tenant upgrades twice preserving versions and receipts',async()=>{
  const c=add(),r=await run(c);
  await run(command('update_item',{list:'checks',itemId:r.record.id,expectedVersion:0,text:'Changed'}));
  for(let i=0;i<2;i++)await applyPostTenantSchemaUpgrades({queryRows:async sql=>rows(sql),applyFile:async file=>db.exec(fs.readFileSync(new URL('../../worker/migrate/'+file,import.meta.url),'utf8')),log:()=>{}});
  expect(rows('SELECT version FROM task_checks')[0].version).toBe(1);expect(rows('SELECT * FROM task_work_receipts')).toHaveLength(2);expect((await run(c)).replayed).toBe(true);prepareDetails();expect((await run(child({details:fullDetails()}))).record).toBeTruthy();assertAtomic();
 });
 for(const role of ['member','admin','super'])it(role+' can mutate by current floor but cannot forge receipt tables',async()=>{
  expect((await run(add(),actor(role))).replayed).toBe(false);
  for(const table of ['task_work_receipts','task_work_events','task_work_contexts','task_work_internal_versions'])expect((await query(table,'insert',{id:'forged'},'forged',actor(role))).error).toBeTruthy();
  assertAtomic();
 });
 for(const mode of ['inactive','banned','ambiguous','archived','cross-workspace'])it('rejects '+mode+' live authority',async()=>{
  if(mode==='inactive')db.exec("UPDATE members SET is_active=0 WHERE id='member'");
  if(mode==='banned')db.exec("UPDATE auth_users SET banned=1 WHERE id='member'");
  if(mode==='ambiguous')db.exec("INSERT INTO members(workspace_id,id,name,avatar,email,auth_id) VALUES('a','duplicate','Duplicate','','duplicate@example.com','member')");
  await expect(run(add('checks',mode==='archived'?'ta':mode==='cross-workspace'?'tf':'t'))).rejects.toThrow(/work_(unavailable|forbidden)/);assertAtomic();expect(rows('SELECT * FROM task_checks')).toHaveLength(0);
 });
 for(const mode of ['inactive','archived','banned'])it('rechecks '+mode+' between pre-read and transactional write',async()=>{
  beforeMutation=()=>db.exec(mode==='inactive'?"UPDATE members SET is_active=0 WHERE id='member'":mode==='archived'?"UPDATE projects SET is_archived=1 WHERE id='p'":"UPDATE auth_users SET banned=1 WHERE id='member'");
  await expect(run(add())).rejects.toThrow(/work_(unavailable|forbidden)/);assertAtomic();expect(rows('SELECT * FROM task_checks')).toHaveLength(0);
 });
 it('replays current and legacy receipts without rerunning the command or accepting a different body or actor',async()=>{
  const c=add(),first=await run(c);
  const receiptType=db.prepare("SELECT json_type(result_json,'$.record') AS type FROM task_work_receipts WHERE workspace_id='a' AND id=?");
  expect(receiptType.get(c.commandId).type).toBe('object');
  expect(await run(c)).toEqual({...first,replayed:true});
  db.prepare("UPDATE task_work_receipts SET result_json=json_set(result_json,'$.record',?) WHERE workspace_id='a' AND id=?")
   .run(JSON.stringify(first.record),c.commandId);
  expect(await run(c)).toEqual({...first,replayed:true});
  expect(receiptType.get(c.commandId).type).toBe('text');
  expect(rows('SELECT * FROM task_checks')).toHaveLength(1);
  await expect(run({...c,text:'Different'})).rejects.toThrow('work_command_reused');
  await expect(run(c,actor('other'))).rejects.toThrow('work_command_reused');
  expect((await query('tasks','update',{title:'Current title',assignee_id:'other'})).error).toBeFalsy();
  const refreshed=await run(c);expect(refreshed.task.title).toBe('Current title');expect(refreshed.task.assignee_revision).toBe(1);expect(refreshed.eventId).toBe(first.eventId);
  db.exec("UPDATE members SET is_active=0 WHERE id='member'");
  await expect(run(c)).rejects.toThrow(/work_(unavailable|forbidden)/);assertAtomic();
 });
 for(const list of ['checks','todos'])it(list+' add/edit/toggle/delete CAS and generic update revision',async()=>{
  const added=await run(add(list)),id=added.record.id;
  const edited=await run(command('update_item',{list,itemId:id,expectedVersion:0,text:'Changed',isDone:true}));
  expect(edited.record.version).toBe(1);expect(Boolean(edited.record.is_done)).toBe(true);
  await expect(run(command('delete_item',{list,itemId:id,expectedVersion:0}))).rejects.toThrow('work_conflict');
  await expect(run(command('update_item',{list,itemId:id,expectedVersion:1,text:'Wrong task'},'t2'))).rejects.toThrow('work_conflict');
  const generic=await query('task_'+list,'update',{text:'Generic edit'},id);expect(generic.error).toBeFalsy();
  expect(rows('SELECT version FROM task_'+list)[0].version).toBe(2);
  const removed=await run(command('delete_item',{list,itemId:id,expectedVersion:2}));expect(removed.removedId).toBe(id);
  expect(rows('SELECT * FROM task_'+list)).toHaveLength(0);assertAtomic();
 });
 it('acknowledgement is role-specific and A to B to A invalidates old revision',async()=>{
  const ack=command('acknowledge',{role:'assignee',expectedRevision:0});
  expect((await run(ack)).task.assignee_acknowledged_at).toBeTruthy();
  await expect(run(command('acknowledge',{role:'assignee',expectedRevision:0}),actor('admin'))).rejects.toThrow('work_forbidden');
  await expect(run(command('acknowledge',{role:'reviewer',expectedRevision:0}))).rejects.toThrow('work_forbidden');
  await run(command('acknowledge',{role:'reviewer',expectedRevision:0}),actor('other'));
  expect((await query('tasks','update',{assignee_id:'other'})).error).toBeFalsy();
  expect((await query('tasks','update',{assignee_id:'member'})).error).toBeFalsy();
  expect(task().assignee_revision).toBe(2);expect(task().assignee_acknowledged_at).toBeNull();
  await expect(run(command('acknowledge',{role:'assignee',expectedRevision:0}))).rejects.toThrow('work_conflict');
  await run(command('acknowledge',{role:'assignee',expectedRevision:2}));
  expect(task().status_id).toBe('todo');expect(task().approval_status).toBeNull();expect(task().reviewer_revision).toBe(0);assertAtomic();
 });
 it('generic clients cannot forge revision or acknowledgement fields',async()=>{
  expect((await query('tasks','update',{assignee_revision:4})).error).toBeTruthy();
  expect((await query('tasks','update',{assignee_acknowledged_at:'2027-01-01'})).error).toBeTruthy();
  const r=await run(add());expect((await query('task_checks','update',{version:99},r.record.id)).error).toBeTruthy();
  expect(task().assignee_revision).toBe(0);expect(rows('SELECT version FROM task_checks')[0].version).toBe(0);
 });
 it('create child atomically with parent project, creator, spec, log and receipt',async()=>{
  db.exec("INSERT INTO sprints(workspace_id,id,name) VALUES('a','parent-sprint','Synthetic sprint'); UPDATE tasks SET sprint_id='parent-sprint' WHERE id='t'");
  const c=child(),r=await run(c),id=r.record.id;
  expect(r.record.project_id).toBe('p');expect(r.record.parent_task_id).toBe('t');expect(task(id).creator_id).toBe('member');
  expect(task(id).sprint_id).toBe('parent-sprint');
  expect(rows('SELECT * FROM task_specs').filter(x=>x.task_id===id)).toHaveLength(1);
  expect(rows('SELECT * FROM status_logs').filter(x=>x.task_id===id)).toHaveLength(1);
  expect((await run(c)).record.id).toBe(id);
  await expect(run(child({},id))).rejects.toThrow('work_invalid_parent');assertAtomic();
 });
 for(const [label,fields,code] of [['foreign status',{statusId:'foreign-status'},'work_invalid_input'],['foreign member',{assigneeId:'foreign-member'},'work_member_unavailable'],['missing member',{reviewerId:'missing'},'work_member_unavailable']])it('child rejects '+label,async()=>{
  await expect(run(child(fields))).rejects.toThrow(code);expect(rows('SELECT * FROM tasks WHERE parent_task_id IS NOT NULL')).toHaveLength(0);assertAtomic();
 });
 it('required deadline and custom fields cannot be skipped',async()=>{
  db.exec(`INSERT INTO system_settings(workspace_id,key,value) VALUES('a','required_fields','{"dueDate":true}')`);
  await expect(run(child())).rejects.toThrow('work_required_fields');await run(child({dueDate:'2027-01-31'}));
  db.exec(`UPDATE system_settings SET value='{}'; INSERT INTO custom_fields(workspace_id,id,project_id,field_name,field_type,is_required) VALUES('a','required','p','Required','text',1)`);
  await expect(run(child())).rejects.toThrow('work_required_fields');assertAtomic();
 });
 it('shipped required_fields default lets a dated subtask through and keeps uncarried fields blocking',async()=>{
  const shipped=fs.readFileSync(new URL('../../worker/seed.sql',import.meta.url),'utf8').match(/'required_fields',\s*'(\{[^']*\})'/)[1];
  const setRequired=value=>db.prepare("INSERT INTO system_settings(workspace_id,key,value) VALUES('a','required_fields',?) ON CONFLICT DO UPDATE SET value=excluded.value").run(value);
  setRequired(shipped);
  expect(JSON.parse(shipped)).toMatchObject({title:true,project:true,dueDate:true});
  await expect(run(child())).rejects.toThrow('work_required_fields');
  expect((await run(child({dueDate:'2027-02-01'}))).record).toMatchObject({parent_task_id:'t',due_date:'2027-02-01'});
  setRequired(JSON.stringify({title:true,project:true,status:true,priority:true}));
  expect((await run(child({assigneeId:null,reviewerId:null}))).record).toMatchObject({parent_task_id:'t',due_date:null});
  setRequired(JSON.stringify({assignee:true,reviewer:true}));
  await expect(run(child({assigneeId:null}))).rejects.toThrow('work_required_fields');
  await expect(run(child({reviewerId:null}))).rejects.toThrow('work_required_fields');
  setRequired(JSON.stringify({title:true,project:true,background:true}));
  await expect(run(child({dueDate:'2027-02-01'}))).rejects.toThrow('work_required_fields');
  expect(rows('SELECT * FROM tasks WHERE parent_task_id IS NOT NULL')).toHaveLength(2);assertAtomic();
 });
 const fullDetails=()=>({background:'<p><img src="https://example.com/diagram.png"></p>',requirement:'Own requirement',notes:'Own notes',startDate:'2027-01-02',gitlabUrl:'https://example.com/code',checks:['Own check'],todos:['Own todo'],tagIds:['detail-tag'],deployments:[{environment:'Stage',status:'scheduled',deployDate:'2027-01-03'}],customFields:[{fieldId:'detail-text',valueText:'Own text'},{fieldId:'detail-textarea',valueText:'Own multiline'},{fieldId:'detail-number',valueNumber:0},{fieldId:'detail-boolean',valueBoolean:false},{fieldId:'detail-date',valueDate:'2027-01-04'},{fieldId:'detail-select',valueText:'Offered'},{fieldId:'detail-user',valueUserId:'other'}]});
 const prepareDetails=()=>{
  db.exec(`INSERT INTO task_specs(workspace_id,id,task_id,background,requirement,notes) VALUES('a','parent-spec','t','Parent background','Parent requirement','Parent notes');
   INSERT INTO tags(workspace_id,id,name,color) VALUES('a','detail-tag','Synthetic tag','#000000');
   INSERT INTO system_settings(workspace_id,key,value) VALUES('a','required_fields','{"background":true,"requirement":true,"notes":true,"startDate":true,"gitlabUrl":true,"checks":true,"todos":true,"tags":true,"deployments":true}');`);
  for(const type of ['text','textarea','number','boolean','date','select','user'])db.prepare('INSERT INTO custom_fields(workspace_id,id,project_id,field_name,field_type,options,is_required) VALUES(?,?,?,?,?,?,1)').run('a','detail-'+type,'p','Synthetic '+type,type,type==='select'?'["Offered","Other"]':null);
  db.exec(`INSERT INTO custom_fields(workspace_id,id,project_id,field_name,field_type,is_required) VALUES('b','detail-foreign','foreign','Foreign field','text',0);
   INSERT INTO custom_fields(workspace_id,id,project_id,field_name,field_type,is_required) VALUES('a','detail-project','q','Other project field','text',0)`);
 };
 for(const role of ['member','admin','super'])it(role+' atomically saves child-owned details, typed zero/false and receipt replay',async()=>{
  prepareDetails();const c=child({details:fullDetails()}),r=await run(c,actor(role)),id=r.record.id;
  expect(task(id)).toMatchObject({creator_id:role,parent_task_id:'t',project_id:'p',started_at:'2027-01-02',gitlab_url:'https://example.com/code'});
  expect(rows('SELECT * FROM task_specs').find(v=>v.task_id===id)).toMatchObject({background:c.details.background,requirement:'Own requirement',notes:'Own notes'});
  for(const table of ['task_checks','task_todos','task_tags','task_deployments'])expect(rows('SELECT * FROM '+table).filter(v=>v.task_id===id)).toHaveLength(1);
  expect(rows('SELECT * FROM task_custom_field_values').filter(v=>v.task_id===id)).toHaveLength(7);
  expect(rows("SELECT value_number FROM task_custom_field_values WHERE field_id='detail-number'")[0].value_number).toBe(0);
  expect(rows("SELECT value_boolean FROM task_custom_field_values WHERE field_id='detail-boolean'")[0].value_boolean).toBe(0);
  // Later metadata must not turn an already committed intent into a second child.
  db.exec("UPDATE custom_fields SET options='[\"Changed\"]' WHERE id='detail-select'");
  expect((await run(c,actor(role))).record.id).toBe(id);
  await expect(run({...c,details:{...c.details,notes:'Changed'}},actor(role))).rejects.toThrow('work_command_reused');
  expect(rows('SELECT * FROM tasks WHERE parent_task_id IS NOT NULL')).toHaveLength(1);assertAtomic();
 });
 for(const key of ['background','requirement','notes'])it('required '+key+' rejects visually empty rich text and accepts own media',async()=>{
  prepareDetails();await expect(run(child({details:{...fullDetails(),[key]:'<p><br>&nbsp;\u00a0</p>'}}))).rejects.toThrow('work_required_fields');
  expect((await run(child({details:{...fullDetails(),[key]:'<HR>'}}))).record).toBeTruthy();assertAtomic();
 });
 for(const key of ['startDate','gitlabUrl','checks','todos','tagIds','deployments'])it('required child supplementary '+key+' cannot be omitted',async()=>{
  prepareDetails();const details=fullDetails();delete details[key];await expect(run(child({details}))).rejects.toThrow('work_required_fields');
  expect(rows('SELECT * FROM tasks WHERE parent_task_id IS NOT NULL')).toHaveLength(0);assertAtomic();
 });
 for(const value of ['[]','"text"','null','1','not-json'])it('malformed required metadata '+value+' fails closed consistently with PostgreSQL',async()=>{
  prepareDetails();db.prepare("UPDATE system_settings SET value=? WHERE workspace_id='a' AND key='required_fields'").run(value);
  await expect(run(child({details:fullDetails()}))).rejects.toThrow('work_required_fields');
  expect(rows('SELECT * FROM tasks WHERE parent_task_id IS NOT NULL')).toHaveLength(0);assertAtomic();
 });
 const invalidDetails=[
  ['missing custom value',d=>({...d,customFields:d.customFields.filter(v=>v.fieldId!=='detail-number')}),'work_required_fields'],
  ['blank custom text',d=>({...d,customFields:d.customFields.map(v=>v.fieldId==='detail-text'?{...v,valueText:' \t\n\u00a0'}:v)}),'work_required_fields'],
  ['unoffered select',d=>({...d,customFields:d.customFields.map(v=>v.fieldId==='detail-select'?{...v,valueText:'Not offered'}:v)}),'work_invalid_input'],
  ['wrong typed column',d=>({...d,customFields:d.customFields.map(v=>v.fieldId==='detail-number'?{...v,valueText:'Bypass'}:v)}),'work_invalid_input'],
  ['invalid calendar date',d=>({...d,customFields:d.customFields.map(v=>v.fieldId==='detail-date'?{...v,valueDate:'2027-02-30'}:v)}),'work_invalid_input'],
  ['foreign workspace custom',d=>({...d,customFields:[...d.customFields,{fieldId:'detail-foreign',valueText:'Foreign'}]}),'work_invalid_input'],
  ['foreign project custom',d=>({...d,customFields:[...d.customFields,{fieldId:'detail-project',valueText:'Foreign'}]}),'work_invalid_input'],
  ['foreign workspace user',d=>({...d,customFields:d.customFields.map(v=>v.fieldId==='detail-user'?{...v,valueUserId:'foreign-member'}:v)}),'work_member_unavailable'],
  ['duplicate custom',d=>({...d,customFields:[...d.customFields,d.customFields[0]]}),'work_invalid_input'],
  ['unknown details',d=>({...d,projectId:'q'}),'work_invalid_input'],
  ['unknown tag',d=>({...d,tagIds:['missing-tag']}),'work_invalid_input'],
  ['unconfigured environment',d=>({...d,deployments:[{environment:'Staging',status:'scheduled'}]}),'work_invalid_input']
 ];
 for(const [label,mutate,code] of invalidDetails)it('child rejects '+label+' without partial rows',async()=>{
  prepareDetails();await expect(run(child({details:mutate(fullDetails())}))).rejects.toThrow(code);
  expect(rows('SELECT * FROM tasks WHERE parent_task_id IS NOT NULL')).toHaveLength(0);expect(rows('SELECT * FROM task_custom_field_values')).toHaveLength(0);assertAtomic();
 });
 for(const change of ['required','options','member','tag','environment'])it('child rechecks '+change+' live metadata within atomic write',async()=>{
  prepareDetails();beforeMutation=()=>{
   if(change==='required')db.exec("INSERT INTO custom_fields(workspace_id,id,project_id,field_name,field_type,is_required) VALUES('a','new-required','p','New required','text',1)");
   if(change==='options')db.exec("UPDATE custom_fields SET options='[\"Changed\"]' WHERE id='detail-select'");
   if(change==='member')db.exec("UPDATE members SET is_active=0 WHERE id='other'");
   if(change==='tag')db.exec("DELETE FROM tags WHERE id='detail-tag'");
   if(change==='environment')db.exec(`INSERT INTO system_settings(workspace_id,key,value) VALUES('a','deployment_environments','{"version":1,"values":["Changed"]}')`);
  };
  await expect(run(child({details:fullDetails()}))).rejects.toThrow(/work_(required_fields|invalid_input|member_unavailable)/);
  expect(rows('SELECT * FROM tasks WHERE parent_task_id IS NOT NULL')).toHaveLength(0);assertAtomic();
 });
 it('a late supplementary insert failure rolls back task, spec, relations, logs and receipt',async()=>{
  prepareDetails();let reachedLateInsert=false;db.function('work_test_details_reached',()=>{reachedLateInsert=true;return 1;});db.exec("CREATE TRIGGER details_forced_failure BEFORE INSERT ON task_custom_field_values WHEN NEW.field_id='detail-boolean' BEGIN SELECT work_test_details_reached(); SELECT RAISE(ABORT,'forced_details_failure'); END;");
  await expect(run(child({details:fullDetails()}))).rejects.toThrow('work_unavailable');expect(reachedLateInsert).toBe(true);
  for(const table of ['task_checks','task_todos','task_tags','task_deployments','task_custom_field_values','status_logs','task_work_receipts','task_work_events','activity_logs'])expect(rows('SELECT * FROM '+table)).toHaveLength(0);
  expect(rows('SELECT * FROM tasks WHERE parent_task_id IS NOT NULL')).toHaveLength(0);expect(rows('SELECT * FROM task_specs')).toHaveLength(1);assertAtomic();
 });
 it('legacy child payload keeps own specs blank and optional null custom values survive',async()=>{
  prepareDetails();db.exec("UPDATE system_settings SET value='{}' WHERE key='required_fields'; UPDATE custom_fields SET is_required=0");
  const legacy=child(),r=await run(legacy);expect(JSON.parse(canonicalTaskWorkPayload(legacy)).details).toBeUndefined();
  expect(rows('SELECT * FROM task_specs').find(v=>v.task_id===r.record.id)).toMatchObject({background:'',requirement:'',notes:''});
  const d=fullDetails();d.customFields=d.customFields.map(v=>Object.fromEntries(Object.entries(v).map(([k,val])=>[k,k==='fieldId'?val:null])));
  await run(child({details:d}));expect(rows('SELECT * FROM task_custom_field_values')).toHaveLength(7);assertAtomic();
 });
 it('a new subtask key skips a number held by a task moved to another project',async()=>{
  // P-7 moved to Q keeps its key; counting only P's tasks would hand out P-7 again and the
  // workspace-wide key check would refuse every retry.
  db.exec("INSERT INTO tasks(workspace_id,id,task_key,project_id,title,status_id,creator_id) VALUES('a','stay','P-6','p','Stays','todo','member'),('a','moved','P-7','q','Moved away','todo','member')");
  expect((await run(child())).record.task_key).toBe('P-8');
 });
 it('moving a parent moves its subtasks in the same statement and publishes them',async()=>{
  db.exec(`INSERT INTO tasks(workspace_id,id,task_key,project_id,title,status_id,creator_id,parent_task_id) VALUES
   ('a','c1','c1','p','Child one','todo','member','t'),('a','c2','c2','p','Child two','todo','member','t')`);
  // A legacy duplicate key (kept by the knowledge key guard) makes the move of t2 clash in project q.
  db.exec(`DROP TRIGGER kb_task_key_insert; INSERT INTO tasks(workspace_id,id,task_key,project_id,title,status_id,creator_id,parent_task_id) VALUES('a','clash','tq','p','Clashing child','todo','member','t2')`);
  vi.mocked(notifyChanges).mockClear();
  expect((await query('tasks','update',{project_id:'q'})).error).toBeFalsy();
  expect(rows("SELECT id,project_id,parent_task_id FROM tasks WHERE id IN ('t','c1','c2') ORDER BY id")).toEqual([
   {id:'c1',project_id:'q',parent_task_id:'t'},{id:'c2',project_id:'q',parent_task_id:'t'},{id:'t',project_id:'q',parent_task_id:null}]);
  const published=vi.mocked(notifyChanges).mock.calls.flatMap(call=>call[2]).filter(event=>event.table==='tasks').map(event=>[event.new.id,event.new.project_id]);
  expect(published.sort()).toEqual([['c1','q'],['c2','q'],['t','q']]);
  expect((await query('tasks','update',{project_id:'p'},'c1')).error?.message).toMatch('work_invalid_parent');
  expect((await query('tasks','update',{project_id:'q'},'t2')).error?.message).toMatch('work_conflict');
  expect(rows("SELECT id,project_id FROM tasks WHERE id IN ('t2','clash') ORDER BY id")).toEqual([{id:'clash',project_id:'p'},{id:'t2',project_id:'p'}]);
  expect((await query('tasks','update',{project_id:'p'})).error).toBeFalsy();
  expect(rows("SELECT DISTINCT project_id FROM tasks WHERE id IN ('t','c1','c2')")).toEqual([{project_id:'p'}]);
 });
 it('notifications can only be sent as the caller, except a super admin restoring history',async()=>{
  const write=(who,op,values,filters)=>runQuery(env,{waitUntil:()=>{}},who,{table:'notifications',op,values,...(filters?{filters}:{})});
  const note=(sender,content,fields={})=>({recipient_id:'other',sender_id:sender,type:'mention',task_id:'t',content,...fields});
  expect((await write(actor('member'),'insert',note('super','Spoofed'))).error?.code).toBe('42501');
  expect((await write(actor('member'),'insert',[note('member','Spoofed'),note('admin','Spoofed')])).error?.code).toBe('42501');
  expect((await write(actor('member'),'upsert',note('super','Spoofed',{id:'spoof-upsert',recipient_id:'member'}))).error?.code).toBe('42501');
  expect((await write(actor('admin'),'insert',note('member','Spoofed'))).error?.code).toBe('42501');
  expect((await write(actor('member'),'insert',note('member','Own mention'))).error).toBeFalsy();
  expect((await write(actor('super'),'insert',note('member','Restored history'))).error).toBeFalsy();
  const own=rows("SELECT id FROM notifications WHERE content='Own mention'")[0].id;
  // The recipient may mark it read but cannot re-address or re-attribute it.
  expect((await write(actor('other'),'update',{recipient_id:'member',sender_id:'super'},[{col:'id',op:'eq',val:own}])).error?.code).toBe('42501');
  expect((await write(actor('other'),'update',{is_read:true},[{col:'id',op:'eq',val:own}])).error).toBeFalsy();
  // An upsert naming an existing notification's id must not overwrite it.
  await write(actor('other'),'upsert',note('other','Taken over',{id:own,recipient_id:'other'}));
  expect(rows('SELECT recipient_id,sender_id,content,is_read FROM notifications ORDER BY content')).toEqual([
   {recipient_id:'other',sender_id:'member',content:'Own mention',is_read:1},{recipient_id:'other',sender_id:'member',content:'Restored history',is_read:0}]);
 });
 it('comments can only be written as the caller, except a super admin restoring history',async()=>{
  const write=(who,op,values,filters)=>runQuery(env,{waitUntil:()=>{}},who,{table:'comments',op,values,...(filters?{filters}:{})});
  const comment=(user,content,fields={})=>({task_id:'t',user_id:user,content,...fields});
  expect((await write(actor('member'),'insert',comment('super','Spoofed'))).error?.code).toBe('42501');
  expect((await write(actor('member'),'insert',[comment('member','Spoofed'),comment('admin','Spoofed')])).error?.code).toBe('42501');
  expect((await write(actor('member'),'upsert',comment('super','Spoofed',{id:'spoof-upsert'}))).error?.code).toBe('42501');
  expect((await write(actor('admin'),'insert',comment('member','Spoofed'))).error?.code).toBe('42501');
  expect((await write(actor('member'),'insert',comment('member','Own comment',{id:'own-comment'}))).error).toBeFalsy();
  expect((await write(actor('super'),'insert',comment('member','Restored history'))).error).toBeFalsy();
  // An admin may moderate the text but cannot re-attribute it.
  expect((await write(actor('admin'),'update',{user_id:'admin'},[{col:'id',op:'eq',val:'own-comment'}])).error?.code).toBe('42501');
  expect((await write(actor('member'),'update',{content:'Edited own comment'},[{col:'id',op:'eq',val:'own-comment'}])).error).toBeFalsy();
  // An upsert naming someone else's comment id must not overwrite or take it over.
  await write(actor('other'),'upsert',comment('other','Taken over',{id:'own-comment'}));
  await write(actor('admin'),'upsert',comment('admin','Taken over',{id:'own-comment'}));
  expect(rows("SELECT user_id,content FROM comments WHERE workspace_id='a' ORDER BY content")).toEqual([
   {user_id:'member',content:'Edited own comment'},{user_id:'member',content:'Restored history'}]);
  expect((await write(actor('member'),'upsert',comment('member','Upserted own comment',{id:'own-comment'}))).error).toBeFalsy();
  expect(rows("SELECT content FROM comments WHERE id='own-comment'")).toEqual([{content:'Upserted own comment'}]);
 });
 it('dependency preserves cross-project, rejects cross-tenant and multi-node cycles',async()=>{
  const edge=await run(command('add_dependency',{dependsOnTaskId:'tq'}));
  await expect(run(command('add_dependency',{dependsOnTaskId:'tq'}))).rejects.toThrow('work_conflict');
  await expect(run(command('add_dependency',{dependsOnTaskId:'tf'}))).rejects.toThrow('work_unavailable');
  await expect(run(command('add_dependency',{dependsOnTaskId:'ta'}))).rejects.toThrow('work_unavailable');
  await expect(run(command('add_dependency',{dependsOnTaskId:'t'}))).rejects.toThrow('work_cycle');
  await run(command('add_dependency',{dependsOnTaskId:'t2'}));await run(command('add_dependency',{dependsOnTaskId:'t3'},'t2'));
  await expect(run(command('add_dependency',{dependsOnTaskId:'t'},'t3'))).rejects.toThrow('work_cycle');
  const generic=await query('task_dependencies','insert',{id:'direct-cycle',task_id:'t3',depends_on_task_id:'t'});expect(generic.error).toBeTruthy();
  await expect(run(command('remove_dependency',{dependencyId:edge.record.id},'t2'))).rejects.toThrow('work_conflict');
  expect((await run(command('remove_dependency',{dependencyId:edge.record.id}))).removedId).toBe(edge.record.id);assertAtomic();
 });
 it('strict envelope rejects identity injection, nonboolean and malformed revisions',async()=>{
  for(const c of [{...add(),actorId:'admin'},{...add(),workspaceId:'b'},{...add(),isDone:'false'},command('acknowledge',{role:'assignee',expectedRevision:-1}),child({dueDate:'2027-02-30'})])await expect(run(c)).rejects.toThrow('work_invalid_input');
  expect(rows('SELECT * FROM task_work_events')).toHaveLength(0);
 });
 it('failed trailing side effect rolls back item, audit, context and receipt',async()=>{
  db.exec("CREATE TRIGGER synthetic_fail_activity BEFORE INSERT ON activity_logs BEGIN SELECT RAISE(ABORT,'synthetic_side_effect_failure'); END;");
  await expect(run(add())).rejects.toThrow();
  expect(rows('SELECT * FROM task_checks')).toHaveLength(0);expect(rows('SELECT * FROM task_work_events')).toHaveLength(0);assertAtomic();
 });
 it('Jira import history guard runs before any child deletion',async()=>{
  await run(add());db.exec("INSERT INTO comments(workspace_id,id,task_id,user_id,content) VALUES('a','keep-comment','t','member','Synthetic')");
  db.exec('BEGIN');try{expect(()=>db.exec("INSERT INTO task_planning_import_guard(workspace_id) VALUES('a'); DELETE FROM comments WHERE workspace_id='a'; DELETE FROM tasks WHERE workspace_id='a';")).toThrow('work_history_requires_restore');}finally{db.exec('ROLLBACK');}
  expect(rows("SELECT * FROM comments WHERE id='keep-comment'")).toHaveLength(1);expect(task()).toBeTruthy();expect(rows('SELECT * FROM task_work_events')).toHaveLength(1);assertAtomic();
 });
 it('cross-database import refuses losing revision acknowledgement or audit data',()=>{
  const tables=['task_work_events','task_work_receipts','tasks','task_checks','task_todos'];
  expect(()=>assertTaskWorkImportSafe(()=>[])).not.toThrow();
  for(const [name,row] of [['task_work_events',{}],['task_work_receipts',{}],['tasks',{assignee_revision:1}],['tasks',{reviewer_revision:1}],['tasks',{assignee_acknowledged_at:'2027-01-01'}],['task_checks',{version:1}],['task_todos',{version:1}]]){
   const fixture=Object.fromEntries(tables.map(n=>[n,n===name?[row]:[]]));expect(()=>assertTaskWorkImportSafe(n=>fixture[n]??[])).toThrow('work_history_requires_restore');
  }
 });
});

const insertSql='INSERT INTO task_work_contexts(workspace_id,id,auth_id,actor_id,task_id,operation,payload,payload_hash,event_id,record_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)';
async function twoConnections(a,b){
 const gate=new SharedArrayBuffer(4),flag=new Int32Array(gate);
 const source=`const {parentPort,workerData,threadId}=require('node:worker_threads');const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(workerData.filename);d.exec('PRAGMA foreign_keys=ON;PRAGMA busy_timeout=5000');parentPort.postMessage({ready:true});Atomics.wait(new Int32Array(workerData.gate),0,0);let result;try{d.exec('BEGIN IMMEDIATE');d.prepare(workerData.sql).run(...workerData.args);Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100);d.exec('COMMIT');result={status:'ok',threadId};}catch(e){try{d.exec('ROLLBACK')}catch{}result={status:'error',message:e.message,threadId};}d.close();parentPort.postMessage(result);`;
 const workers=[a,b].map(c=>{
  const canonical=canonicalTaskWorkPayload(parseTaskWorkCommand(c));
  const args=['a',c.commandId,'member','member',c.taskId,c.operation,canonical,createHash('sha256').update(canonical).digest('hex'),randomUUID(),randomUUID(),new Date().toISOString()];
  const w=new Worker(source,{eval:true,workerData:{filename,gate,sql:insertSql,args}});
  let readyResolve,resultResolve,resultReject;const ready=new Promise(r=>readyResolve=r),result=new Promise((r,j)=>{resultResolve=r;resultReject=j;});
  w.on('message',v=>v.ready?readyResolve():resultResolve(v));w.on('error',resultReject);return {w,ready,result};
 });
 try{await Promise.all(workers.map(x=>x.ready));Atomics.store(flag,0,1);Atomics.notify(flag,0,2);return await Promise.all(workers.map(x=>x.result));}
 finally{await Promise.all(workers.map(x=>x.w.terminate()));}
}
describe('TaskWork SQLite independent writer races',()=>{
 it('same command has one transaction winner then adapter replay',async()=>{
  const c=add(),results=await twoConnections(c,c);expect(new Set(results.map(x=>x.threadId)).size).toBe(2);
  expect(results.filter(x=>x.status==='ok')).toHaveLength(1);expect(results.find(x=>x.status==='error').message).toContain('work_command_reused');
  expect((await run(c)).replayed).toBe(true);expect(rows('SELECT * FROM task_checks')).toHaveLength(1);assertAtomic();
 });
 it('simultaneous opposite graph edges cannot both commit',async()=>{
  const results=await twoConnections(command('add_dependency',{dependsOnTaskId:'t2'}),command('add_dependency',{dependsOnTaskId:'t'},'t2'));
  expect(results.filter(x=>x.status==='ok')).toHaveLength(1);expect(results.find(x=>x.status==='error').message).toContain('work_cycle');expect(rows('SELECT * FROM task_dependencies')).toHaveLength(1);assertAtomic();
 });
 it('independent checklist writers enforce one expectedVersion winner',async()=>{
  const r=await run(add()),fields={list:'checks',itemId:r.record.id,expectedVersion:0};
  const results=await twoConnections(command('update_item',{...fields,text:'First'}),command('update_item',{...fields,isDone:true}));
  expect(results.filter(x=>x.status==='ok')).toHaveLength(1);expect(results.find(x=>x.status==='error').message).toContain('work_conflict');expect(rows('SELECT version FROM task_checks')[0].version).toBe(1);assertAtomic();
 });
 it('independent child writers generate distinct project task keys',async()=>{
  const results=await twoConnections(child(),child({},'t2'));expect(results.every(x=>x.status==='ok')).toBe(true);
  const children=rows('SELECT * FROM tasks WHERE parent_task_id IS NOT NULL');expect(children).toHaveLength(2);expect(new Set(children.map(x=>x.task_key)).size).toBe(2);assertAtomic();
 });
});
