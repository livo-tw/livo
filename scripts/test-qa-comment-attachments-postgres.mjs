import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { plan as retentionPlan } from './test-qa-upload-retention-postgres.mjs';
import { runPostgres } from './task-work-postgres-runtime.mjs';
import { runNativePostgres } from './native-postgres-runtime.mjs';
import { qaSlackDeliveryProbe } from './lib/qa-slack-delivery-postgres.mjs';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const name='20261118_qa_comment_attachments.sql',migration=fs.readFileSync(path.join(root,'supabase/migrations',name),'utf8');
const workflowName='20261123_qa_workflow_attachments.sql';
const workflowMigration=fs.readFileSync(path.join(root,'supabase/migrations',workflowName),'utf8');
const inboxName='20261207_qa_bounded_external_inbox.sql';
const inboxMigration=fs.readFileSync(path.join(root,'supabase/migrations',inboxName),'utf8');
const memberGate=fs.readFileSync(path.join(root,'supabase/migrations/20261019_active_member_gate.sql'),'utf8');
const mentionName='20261207_qa_comment_mentions.sql';
const mentionMigration=fs.readFileSync(path.join(root,'supabase/migrations',mentionName),'utf8');
const typesName='20261224_markdown_zip_attachments.sql',taskMediaName='20261119_task_comment_attachments.sql';
const typesMigration=fs.readFileSync(path.join(root,'supabase/migrations',typesName),'utf8');
const commonName='20261225_common_attachment_types.sql',commonMigration=fs.readFileSync(path.join(root,'supabase/migrations',commonName),'utf8');
const taskMediaMigration=fs.readFileSync(path.join(root,'supabase/migrations',taskMediaName),'utf8');
const quote=v=>"'"+String(v).replaceAll("'","''")+"'",json=v=>quote(JSON.stringify(v))+'::jsonb';
export function plan(){
 const base=retentionPlan(),slack=qaSlackDeliveryProbe(),cases=[];let assertions=base.summary.assertions+slack.assertions;
 const check=(label,sql)=>{assertions++;cases.push('SELECT qa_test.check(('+sql+'),'+quote(label)+');');};
 // Execute a mutating RPC before a separate SQL assertion. An uncorrelated
 // count subquery in the same SELECT can be an InitPlan evaluated before the RPC.
 const rpcThenCheck=(label,rpc,sql)=>{assertions++;cases.push(`DO $test$ DECLARE result jsonb; BEGIN
  result:=${rpc};
  PERFORM qa_test.check((${sql}),${quote(label)});
 END; $test$;`);};
 const error=(label,sql,code,message)=>{assertions++;cases.push('SELECT qa_test.expect_error('+[label,sql,code,message].map(quote).join(',')+');');};
 const member="(SELECT auth_id FROM public.members WHERE id='m-member')",external="'00000000-0000-0000-0000-000000000011'::uuid";
 const issue='comment-attachment-issue',other='comment-attachment-other';
 const data=id=>({id,workspaceId:'default',projectId:'p-test',state:'new',reporterId:'m-member',assigneeId:null,qaOwnerId:null,title:'Synthetic comment attachments',actual:'Synthetic only',observedEnvironment:'Stage',observedVersion:'',steps:'',expected:'',component:'',severity:'untriaged',priority:3,dueDate:null,fixCycle:0,fixSummary:'',targets:[],runs:[],taskIds:[],resolution:null,resolutionReason:'',duplicateOfId:null,closedAt:null,closedBy:null,reopenedAt:null,holdReason:'',reopenReason:'',version:1,createdAt:'2026-11-10T00:00:00Z',updatedAt:'2026-11-10T00:00:00Z',handoff:null,customFields:{}});
 const comment=(id,ids,body='')=>({id,issueId:issue,actorId:'m-member',body,attachmentIds:ids,createdAt:'2026-11-10T00:00:00Z'});
 const commit=(id,ids,body='',auth=member,command=id+'-command',mentionIds)=>`public.livo_qa_commit(${auth},${quote(issue)},${quote(command)},${quote('a'.repeat(64))},NULL,'comment',${json({...comment(id,ids,body),actorId:auth===external?'eqa-example':'m-member'})},${json({id:id+'-event',type:'comment',recipients:[],mentionIds})})`;
 cases.push('RESET ROLE;',migration,migration,workflowMigration,workflowMigration,memberGate,slack.setup,
  'ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS email_confirmed_at timestamptz;',
  'ALTER TABLE auth.users ADD COLUMN IF NOT EXISTS banned_until timestamptz;',
  inboxMigration,inboxMigration,mentionMigration,mentionMigration,'SET ROLE service_role;',"UPDATE public.system_settings SET value='{\"qa\":true}' WHERE key='feature_toggles';",
  "UPDATE public.external_qa_accounts SET is_active=true WHERE id='eqa-example'; INSERT INTO public.external_qa_project_grants(account_id,project_id) VALUES('eqa-example','p-test') ON CONFLICT DO NOTHING;");
 for(const id of[issue,other])cases.push(`INSERT INTO qa_issues(id,project_id,state,reporter_id,title,version,updated_at,data) VALUES(${quote(id)},'p-test','new','m-member','Synthetic comment attachments',1,now(),${json(data(id))});`);
 const reserve=(id,actor='m-member',issueId=issue,purpose='comment',object=true)=>{
  cases.push(`INSERT INTO qa_uploads(id,issue_id,actor_id,file_name,mime_type,size,storage_path,created_at,expires_at,purpose) VALUES(${quote(id)},${quote(issueId)},${quote(actor)},'example.png','image/png',7,${quote('default/'+issueId+'/'+id)},now(),now()+interval '2 hours',${quote(purpose)});`);
  if(object)cases.push(`INSERT INTO storage.objects(bucket_id,name,metadata) VALUES('qa-evidence',${quote('default/'+issueId+'/'+id)},'{"size":7,"mimetype":"image/png"}');`);
 };
 reserve('comment-png');reserve('comment-video');
 check('finalize verifies a comment object without publishing an attachment',`public.livo_qa_finalize_upload(${member},'comment-png')->>'id'='comment-png' AND NOT EXISTS(SELECT 1 FROM qa_attachments WHERE id='comment-png')`);
 check('pending bytes are downloadable by their uploader',`public.livo_qa_attachment_for_download(${member},'comment-png')->>'id'='comment-png'`);
 error('another project-authorized actor cannot download private pending bytes',`SELECT public.livo_qa_attachment_for_download(${external},'comment-png')`,'P0002','qa_attachment_not_found');
 rpcThenCheck('attachment-only comment atomically publishes every reserved file',commit('attachment-only',['comment-png','comment-video']),"result->>'id'='attachment-only' AND (SELECT count(*) FROM qa_attachments WHERE comment_id='attachment-only')=2");
 check('published reservations are marked complete',"(SELECT count(*) FROM qa_uploads WHERE id IN ('comment-png','comment-video') AND completed_at IS NOT NULL)=2");
 rpcThenCheck('lost response replay returns the original comment and never inserts another',commit('fresh-server-generated-id',['comment-png','comment-video'],'',member,'attachment-only-command'),`result->>'id'='attachment-only' AND (SELECT count(*) FROM qa_comments WHERE issue_id=${quote(issue)})=1`);
 check('all authorized bug readers can download the now-published file',`public.livo_qa_attachment_for_download(${external},'comment-png')->>'comment_id'='attachment-only'`);
 check('external detail returns the association without pending uploads',`public.livo_qa_external_read(${external},'get',${json({id:issue})})->'attachments' @> '[{"id":"comment-png","commentId":"attachment-only"}]'::jsonb`);
 reserve('wrong-owner','m-admin');reserve('wrong-issue','m-member',other);reserve('wrong-purpose','m-member',issue,'issue');reserve('missing-bytes','m-member',issue,'comment',false);reserve('expired-comment');reserve('cleaning-comment');
 cases.push("UPDATE qa_uploads SET expires_at=now()-interval '1 day' WHERE id='expired-comment'; UPDATE qa_uploads SET cleanup_token='owned-cleanup' WHERE id='cleaning-comment';");
 for(const id of['wrong-owner','wrong-issue','wrong-purpose','expired-comment','cleaning-comment'])error('reject '+id,`SELECT ${commit('reject-'+id,[id])}`,'22023','qa_invalid_comment_attachments');
 error('missing object aborts the original comment transaction',`SELECT ${commit('reject-missing-bytes',['missing-bytes'])}`,'22023','qa_upload_incomplete');
 error('empty comment without attachments is rejected',`SELECT ${commit('reject-empty',[])}`,'22023','qa_invalid_comment_attachments');
 error('duplicate attachments are rejected',`SELECT ${commit('reject-duplicate',['comment-png','comment-png'])}`,'22023','qa_invalid_comment_attachments');
 error('more than ten attachments are rejected',`SELECT ${commit('reject-eleven',Array.from({length:11},(_,i)=>'file-'+i))}`,'22023','qa_invalid_comment_attachments');
 check('all rejected transactions roll back comments and command receipts',"NOT EXISTS(SELECT 1 FROM qa_comments WHERE id LIKE 'reject-%') AND NOT EXISTS(SELECT 1 FROM qa_commands WHERE id LIKE 'reject-%')");
 error('a published file cannot move to another comment',`SELECT ${commit('reject-rebind',['comment-png'])}`,'22023','qa_invalid_comment_attachments');

 const inProgress={...data(other),state:'in_progress',assigneeId:'m-member',qaOwnerId:'m-member'};
 const target={id:'workflow-target',environment:'Stage',component:'',build:'example-build',required:true,
  deployedAt:null,deployedBy:null,deploymentEvidence:''};
 const fixed={...inProgress,state:'verification',version:2,fixCycle:1,fixSummary:'',targets:[target],updatedAt:'2026-11-10T00:01:00Z'};
 const deployedAt='2026-11-10T00:02:00Z';
 const deployed={...fixed,version:3,updatedAt:deployedAt,targets:[{...target,deployedAt,deployedBy:'m-member'}]};
 const verifiedAt='2026-11-10T00:03:00Z';
 const verified={...deployed,version:4,updatedAt:verifiedAt,state:'closed',resolution:'fixed',closedAt:verifiedAt,closedBy:'m-member',
  runs:[{id:'workflow-run',targetId:target.id,sequence:1,fixCycle:1,environment:target.environment,component:target.component,
    build:target.build,testerId:'m-member',result:'pass',note:'',createdAt:verifiedAt}]};
 const workflow=(eventId,type,next,attachmentIds,command=eventId+'-command')=>
  `public.livo_qa_commit(${member},${quote(other)},${quote(command)},${quote('b'.repeat(64))},${next.version-1},'command',${json(next)},${json({id:eventId,type,attachmentIds,recipients:[]})})`;
 cases.push(`UPDATE qa_issues SET state='in_progress',assignee_id='m-member',qa_owner_id='m-member',data=${json(inProgress)} WHERE id=${quote(other)};`);
 for(const id of ['workflow-fix-file','workflow-deploy-file','workflow-verify-file','workflow-extra-file'])reserve(id,'m-member',other);
 reserve('workflow-missing-file','m-member',other,'comment',false);
 error('missing verification evidence aborts the original fix transaction',
  `SELECT ${workflow('workflow-rollback','submit_fix',fixed,['workflow-fix-file','workflow-missing-file'])}`,'22023','qa_upload_incomplete');
 check('failed workflow command leaves revision, event, receipt and staged files intact',
  `(SELECT version FROM qa_issues WHERE id=${quote(other)})=1 AND NOT EXISTS(SELECT 1 FROM qa_events WHERE id='workflow-rollback')
  AND NOT EXISTS(SELECT 1 FROM qa_commands WHERE id='workflow-rollback-command')
  AND NOT EXISTS(SELECT 1 FROM qa_uploads WHERE id='workflow-fix-file' AND completed_at IS NOT NULL)`);
 rpcThenCheck('fix publishes to the exact immutable event',
  workflow('workflow-fix','submit_fix',fixed,['workflow-fix-file']),
  "result->>'state'='verification' AND EXISTS(SELECT 1 FROM qa_attachments WHERE id='workflow-fix-file' AND event_id='workflow-fix' AND comment_id IS NULL)");
 error('stale issue version preserves staged files without publishing a second event',
  `SELECT ${workflow('workflow-stale','submit_fix',fixed,['workflow-extra-file'])}`,'PT409','version_conflict');
 check('stale attempt never marks upload complete',
  "NOT EXISTS(SELECT 1 FROM qa_attachments WHERE id='workflow-extra-file') AND NOT EXISTS(SELECT 1 FROM qa_uploads WHERE id='workflow-extra-file' AND completed_at IS NOT NULL)");
 error('workflow attachment cannot be reassigned or shared with a second event',
  `SELECT ${workflow('workflow-rebind','record_deployment',deployed,['workflow-fix-file'])}`,'22023','qa_invalid_event_attachments');
 rpcThenCheck('deployment evidence uses the target timestamp and corresponding event',
  workflow('workflow-deploy','record_deployment',deployed,['workflow-deploy-file']),
  `result->>'version'='3' AND EXISTS(SELECT 1 FROM qa_attachments a JOIN qa_events e ON e.id=a.event_id
    WHERE a.id='workflow-deploy-file' AND e.id='workflow-deploy' AND e.created_at=${quote(deployedAt)}::timestamptz)`);
 rpcThenCheck('PASS auto-closes while publishing verification evidence',
  workflow('workflow-verify','record_verification',verified,['workflow-verify-file']),
  "result->>'state'='closed' AND EXISTS(SELECT 1 FROM qa_attachments WHERE id='workflow-verify-file' AND event_id='workflow-verify')");
 rpcThenCheck('lost verification response replays the original evidence and event',
  workflow('different-generated-id','record_verification',verified,['workflow-verify-file'],'workflow-verify-command'),
  `result->>'version'='4' AND (SELECT count(*) FROM qa_attachments WHERE issue_id=${quote(other)})=3
    AND NOT EXISTS(SELECT 1 FROM qa_events WHERE id='different-generated-id')`);
 check('external detail includes authorized event association and excludes pending files',
  `public.livo_qa_external_read(${external},'get',${json({id:other})})->'attachments' @> '[{"id":"workflow-verify-file","eventId":"workflow-verify"}]'::jsonb
    AND NOT (public.livo_qa_external_read(${external},'get',${json({id:other})})->'attachments' @> '[{"id":"workflow-extra-file"}]'::jsonb)`);
 cases.push(`SELECT public.livo_qa_external_reserve_upload(${external},${quote(issue)},'comment-external-pending','example.png','image/png',7,'comment'); INSERT INTO storage.objects(bucket_id,name,metadata) VALUES('qa-evidence',${quote('default/'+issue+'/comment-external-pending')},'{"size":7,"mimetype":"image/png"}');`);
 check('external pending files stay out of authorized detail',`NOT (public.livo_qa_external_read(${external},'get',${json({id:issue})})->'attachments' @> '[{"id":"comment-external-pending"}]'::jsonb)`);
 cases.push(`UPDATE public.qa_issues SET qa_owner_id='m-qa',data=jsonb_set(data,'{qaOwnerId}','"m-qa"'::jsonb) WHERE id=${quote(issue)};
   UPDATE public.members SET is_active=false WHERE id='m-assignee';
   INSERT INTO public.external_qa_accounts(id,auth_id,name) VALUES('eqa-mention-fixture','00000000-0000-0000-0000-000000000012','External fixture');
   INSERT INTO public.external_qa_project_grants(account_id,project_id) VALUES('eqa-mention-fixture','p-test');`);
 const mentionRecipients=['m-member','m-admin','m-admin','m-qa','m-assignee','eqa-example','not-a-member'];
 rpcThenCheck('QA mentions give active eligible internal recipients one notice; ordinary comments retain their event',
  commit('qa-mention-test',[],'@Admin @QA',member,'qa-mention-test-command',mentionRecipients),
  `result->>'id'='qa-mention-test' AND (SELECT array_agg(recipient_id||':'||(content::jsonb->>'event') ORDER BY recipient_id)
    FROM public.notifications WHERE content::jsonb->>'commentId'='qa-mention-test' AND content::jsonb->>'mentioned'='true')
    =ARRAY['m-admin:mention','m-qa:comment']
    AND (SELECT count(*) FROM public.notifications WHERE content::jsonb->>'commentId'='qa-mention-test')=2`);
 rpcThenCheck('replaying the QA comment does not notify anyone again',
  commit('new-id-for-same-comment',[],'@Admin @QA',member,'qa-mention-test-command',mentionRecipients),
  "result->>'id'='qa-mention-test' AND (SELECT count(*) FROM public.notifications WHERE content::jsonb->>'commentId'='qa-mention-test')=2");
 rpcThenCheck('external authors only mention active internal accounts in their projected roster',
  commit('qa-external-mention-test',[],'@QA @Super @Inactive @External',external,'qa-external-mention-command',['m-qa','m-super','m-assignee','eqa-mention-fixture']),
  `result->>'id'='qa-external-mention-test' AND (SELECT array_agg(recipient_id ORDER BY recipient_id)
    FROM public.notifications WHERE content::jsonb->>'commentId'='qa-external-mention-test' AND content::jsonb->>'mentioned'='true')=ARRAY['m-qa','m-super']
    AND NOT EXISTS(SELECT 1 FROM public.notifications WHERE content::jsonb->>'commentId'='qa-external-mention-test' AND recipient_id IN ('m-assignee','eqa-mention-fixture'))`);
 error('the transaction rejects malformed mention IDs',
  `SELECT ${commit('reject-mention-id',[],'@Invalid',member,'invalid-mention-id-command',['!invalid'])}`,'22023','qa_invalid_comment_mentions');
 cases.push("UPDATE public.members SET is_active=true WHERE id='m-assignee'; DELETE FROM external_qa_project_grants WHERE account_id='eqa-example' AND project_id='p-test';");
 error('revocation between upload and publish rejects the current transaction',`SELECT ${commit('reject-revoked',['comment-external-pending'],'',external)}`,'42501','qa_forbidden');
 error('revocation also rejects pending download',`SELECT public.livo_qa_attachment_for_download(${external},'comment-external-pending')`,'42501','qa_forbidden');
 check('unpublished expired comment objects remain eligible for the existing cleanup',"public.livo_qa_upload_cleanup('claim','{\"limit\":25}') @> '[{\"id\":\"expired-comment\"}]'::jsonb");
 // All notice production cases use the current transaction entry point.
 const owner="'00000000-0000-0000-0000-000000000012'::uuid";
 cases.push(`RESET ROLE;
  UPDATE auth.users SET email_confirmed_at=now() WHERE id=${external};
  INSERT INTO auth.users(id,email,email_confirmed_at) VALUES(${owner},'external-owner@example.com',now());
  SET ROLE service_role;`);
 const inboxIssue='external-inbox-issue',inboxOwner='eqa-mention-fixture',inboxReporter='eqa-example';
 const created={...data(inboxIssue),reporterId:inboxReporter,assigneeId:'m-member',qaOwnerId:inboxOwner};
 const inboxCommit=(source,type,next,auth=member,kind='command',commandId=source+'-command')=>
  `public.livo_qa_commit(${auth},${quote(inboxIssue)},${quote(commandId)},${quote('c'.repeat(64))},
    ${next.version-1},${quote(kind)},${json(next)},${json({id:source,type,recipients:[],deliveryAppBase:'https://livo.example.com'})})`;
 const inboxList=(auth=owner)=>`public.livo_qa_external_inbox(${auth},'list')`;
 const noticeCount=(where)=>`(SELECT count(*) FROM public.qa_external_notifications n WHERE n.issue_id=${quote(inboxIssue)} AND ${where})`;
 const ownerAssignedEmail=`(SELECT count(*) FROM public.qa_email_fallback_receipts r
   JOIN public.qa_external_notifications n ON r.event_key='qa-external-inbox:'||n.id
   JOIN qa_test.email_requests p ON p.id=r.request_id
   WHERE n.issue_id=${quote(inboxIssue)} AND n.event='assigned' AND r.recipient_kind='external_qa'
     AND r.recipient_id=${quote(inboxOwner)} AND p.body->'to'='["external-owner@example.com"]'::jsonb
     AND p.body->>'html' LIKE '%https://livo.example.com/?qa=external-inbox-issue%'
     AND p.body::text NOT LIKE '%Synthetic comment attachments%')`;
 cases.push("INSERT INTO external_qa_project_grants(account_id,project_id) VALUES('eqa-example','p-test');",
  "INSERT INTO public.email_config(id,api_key,from_address) VALUES ('singleton','example-config','mail@example.com') ON CONFLICT (id) DO UPDATE SET api_key=excluded.api_key,from_address=excluded.from_address;");
 rpcThenCheck('authorized external QA owner receives one assignment on a newly created bug',
   inboxCommit('external-inbox-created','created',created,external,'create'),
   `${noticeCount("n.event='assigned' AND n.account_id='eqa-mention-fixture'")}=1 AND ${inboxList()}->>'unreadCount'='1'
     AND ${ownerAssignedEmail}=1`);
 rpcThenCheck('retrying the same issue creation keeps one external assignment',
   inboxCommit('external-inbox-lost-response','created',created,external,'create','external-inbox-created-command'),
   `${noticeCount("n.event='assigned'")}=1 AND ${ownerAssignedEmail}=1`);
 const manualPending={...created,state:'verification',version:2,updatedAt:'2026-11-10T01:01:00Z'};
 const manualPassed={...manualPending,state:'verified',version:3,updatedAt:'2026-11-10T01:02:00Z'};
 rpcThenCheck('manual awaiting verification notifies the external owner without reporting a deployment',
   inboxCommit('external-inbox-manual-pending','set_state',manualPending),
   `${noticeCount("n.event='awaiting_verification' AND n.environments=ARRAY[]::text[]")}=1`);
 rpcThenCheck('manual verification passed is distinct from a closed outcome',
   inboxCommit('external-inbox-manual-passed','set_state',manualPassed),
   `${noticeCount("n.event='verified'")}=1 AND ${noticeCount("n.event='closed'")}=0`);
 const readyTarget={...target,id:'inbox-stage',environment:'Stage'};
 const optionalTarget={...target,id:'inbox-optional',environment:'Prod',required:false};
 const beforeDeployment={...manualPassed,fixCycle:1,targets:[readyTarget,optionalTarget]};
 cases.push(`UPDATE public.qa_issues SET data=${json(beforeDeployment)} WHERE id=${quote(inboxIssue)};`);
 const firstAt='2026-11-10T01:03:00Z';
 const firstDeployment={...beforeDeployment,version:4,updatedAt:firstAt,
   targets:[{...readyTarget,deployedAt:firstAt,deployedBy:'m-member'},optionalTarget]};
 rpcThenCheck('external QA receives ready only when a required target was actually deployed',
   inboxCommit('external-inbox-first-deploy','record_deployment',firstDeployment),
   `${noticeCount("n.event='ready' AND n.environments=ARRAY['Stage']")}=1`);
 const overwriteAt='2026-11-10T01:04:00Z';
 const overwritten={...firstDeployment,version:5,updatedAt:overwriteAt,
   targets:[{...firstDeployment.targets[0],deployedAt:overwriteAt,deploymentEvidence:'Updated evidence'},optionalTarget]};
 rpcThenCheck('an evidence overwrite does not generate a second ready notice',
   inboxCommit('external-inbox-overwrite','record_deployment',overwritten),
   `${noticeCount("n.event='ready'")}=1`);
 const optionalAt='2026-11-10T01:05:00Z';
 const optionalDeployed={...overwritten,version:6,updatedAt:optionalAt,
   targets:[overwritten.targets[0],{...optionalTarget,deployedAt:optionalAt,deployedBy:'m-member'}]};
 rpcThenCheck('an optional target does not change external readiness',
   inboxCommit('external-inbox-optional','record_deployment',optionalDeployed),
   `${noticeCount("n.event='ready'")}=1`);
 const pendingRequired={...readyTarget,id:'inbox-second-required',environment:'Prod'};
 const beforePartial={...optionalDeployed,state:'verification',targets:[...optionalDeployed.targets,pendingRequired]};
 cases.push(`UPDATE public.qa_issues SET state='verification',data=${json(beforePartial)} WHERE id=${quote(inboxIssue)};`);
 const passAt='2026-11-10T01:05:20Z';
 const partialRun={id:'external-inbox-partial-run',targetId:readyTarget.id,sequence:1,fixCycle:1,
   environment:readyTarget.environment,component:readyTarget.component,build:readyTarget.build,createdAt:passAt,
   testerId:inboxOwner,result:'pass',note:''};
 const partial={...beforePartial,version:7,updatedAt:passAt,runs:[partialRun]};
 rpcThenCheck('partial PASS does not notify the external owner or reporter',
   inboxCommit('external-inbox-partial-pass','record_verification',partial,owner),
   `${noticeCount("n.source_id='external-inbox-partial-pass'")}=0`);
 const blockedAt='2026-11-10T01:05:40Z';
 const blockedRun={...partialRun,id:'external-inbox-blocked-run',sequence:2,createdAt:blockedAt,result:'blocked'};
 const blocked={...partial,version:8,updatedAt:blockedAt,runs:[partialRun,blockedRun]};
 rpcThenCheck('BLOCKED evidence does not notify the external owner or reporter',
   inboxCommit('external-inbox-blocked','record_verification',blocked,owner),
   `${noticeCount("n.source_id='external-inbox-blocked'")}=0`);
 const handoffAt='2026-11-10T01:06:00Z';
 const requested={...blocked,version:9,updatedAt:handoffAt,
   handoff:{id:'external-inbox-handoff',nextOwnerId:inboxOwner,requestedBy:'m-member',requestedAt:handoffAt,
     reason:'Confirm behavior',externalDependency:'',replyBy:null,acceptedBy:null,acceptedAt:null,
     resolvedBy:null,resolvedAt:null,resolutionEvidence:''}};
 rpcThenCheck('a formal handoff notifies only the currently granted external target',
   inboxCommit('external-inbox-handoff-event','request_handoff',requested),
   `${noticeCount("n.event='handoff_requested' AND n.account_id='eqa-mention-fixture'")}=1`);
 const closedAt='2026-11-10T01:07:00Z';
 const final={...requested,version:10,updatedAt:closedAt,state:'closed',resolution:'fixed',closedAt,closedBy:'m-member'};
 rpcThenCheck('the original external reporter gets the closed outcome',
   inboxCommit('external-inbox-close','set_state',final),
   `${noticeCount("n.event='closed' AND n.account_id='eqa-example'")}=1
   AND ${noticeCount("n.event='closed' AND n.account_id='eqa-mention-fixture'")}=0`);
 const note={...comment('external-inbox-comment',[],'Only the issue detail shows the text'),issueId:inboxIssue};
 const inboxComment=`public.livo_qa_commit(${member},${quote(inboxIssue)},'external-inbox-comment-command',${quote('d'.repeat(64))},NULL,
   'comment',${json(note)},${json({id:'external-inbox-comment-event',type:'comment',recipients:[]})})`;
 rpcThenCheck('ordinary participant comments notify external owner and reporter using only scoped metadata',
   inboxComment,`${noticeCount("n.event='comment'")}=2 AND ${inboxList()}::text NOT LIKE '%Only the issue detail shows the text%'`);
 const ownerNotice=`(SELECT n.id FROM public.qa_external_notifications n WHERE n.issue_id=${quote(inboxIssue)}
   AND n.event='assigned' AND n.account_id=${quote(inboxOwner)})`;
 const mark=(auth=owner)=>`public.livo_qa_external_inbox(${auth},'read',${ownerNotice})`;
 const emailTarget=(account=inboxOwner)=>`public.livo_qa_external_inbox_email_target(${ownerNotice},${quote(account)})`;
 check('external Email resolves only the confirmed current login bound to the exact notice owner',
   `${emailTarget()}='external-owner@example.com' AND ${emailTarget(inboxReporter)} IS NULL`);
 cases.push(`RESET ROLE; UPDATE auth.users SET banned_until=now()+interval '1 day' WHERE id=${owner}; SET ROLE service_role;`);
 check('banning the bound GoTrue login blocks the external Email address',`${emailTarget()} IS NULL`);
 cases.push(`RESET ROLE; UPDATE auth.users SET banned_until=NULL,email_confirmed_at=NULL WHERE id=${owner}; SET ROLE service_role;`);
 check('the external Email address must be confirmed in GoTrue',`${emailTarget()} IS NULL`);
 cases.push(`RESET ROLE; UPDATE auth.users SET email='renamed-owner@example.com',email_confirmed_at=now() WHERE id=${owner}; SET ROLE service_role;`);
 check('the bound GoTrue contact is resolved afresh for a later delivery',`${emailTarget()}='renamed-owner@example.com'`);
 error('an external account cannot mark another account’s notification',`SELECT ${mark(external)}`,'P0002','qa_notification_not_found');
 rpcThenCheck('mark read is idempotent and updates only this account',
   mark(),`result->>'isRead'='true' AND ${inboxList()}->>'unreadCount'='5'`);
 rpcThenCheck('repeating mark read preserves the visible unread count',
   mark(),`result->>'isRead'='true' AND ${inboxList()}->>'unreadCount'='5'`);
 cases.push(`UPDATE public.qa_issues SET project_id='p-other' WHERE id=${quote(inboxIssue)};`);
 check('moving an issue out of scope hides all its original external notifications',
   `${inboxList()}->>'unreadCount'='0' AND jsonb_array_length(${inboxList()}->'notifications')=0`);
 error('move also hides the notification from mark read',`SELECT ${mark()}`,'P0002','qa_notification_not_found');
 check('a moved issue prevents the external mail pipeline from resolving a former address',`${emailTarget()} IS NULL`);
 cases.push(`UPDATE public.qa_issues SET project_id='p-test' WHERE id=${quote(inboxIssue)};
   DELETE FROM public.external_qa_project_grants WHERE account_id=${quote(inboxOwner)} AND project_id='p-test';`);
 check('live project grant revocation hides the external inbox rows',
   `${inboxList()}->>'unreadCount'='0' AND jsonb_array_length(${inboxList()}->'notifications')=0`);
 error('revoked project grant prevents further mark read',`SELECT ${mark()}`,'P0002','qa_notification_not_found');
 check('grant revocation prevents further Email resolution',`${emailTarget()} IS NULL`);
 cases.push(`UPDATE public.external_qa_accounts SET is_active=false WHERE id=${quote(inboxOwner)};`);
 error('external account deactivation blocks even historical notification reads',`SELECT ${inboxList()}`,'42501','qa_forbidden');
 error('a bound internal member cannot read the external-only inbox',`SELECT ${inboxList(member)}`,'42501','qa_forbidden');
 const remove=`public.livo_qa_delete('00000000-0000-0000-0000-000000000003',${quote(inboxIssue)},${final.version})`;
 rpcThenCheck('deleting an issue also clears its external inbox rows',remove,`${noticeCount('true')}=0`);
 cases.push("UPDATE public.email_config SET api_key='' WHERE id='singleton';",'RESET ROLE; SET ROLE authenticated;');
 error('an authenticated browser has no direct external inbox table query',
   'SELECT * FROM public.qa_external_notifications','42501','permission denied');
 error('an authenticated browser cannot call the service-only inbox RPC',
   `SELECT ${inboxList()}`,'42501','permission denied');
 error('a browser cannot resolve an external recipient address',
   `SELECT public.livo_qa_external_inbox_email_target('00000000-0000-0000-0000-000000000055',${quote(inboxOwner)})`,
   '42501','permission denied');
 error('member SQL cannot invoke the service publication helper',`SELECT public.livo_qa_publish_comment_attachments(${member},${quote(issue)},'{}')`,'42501','permission denied');
 // Markdown and ZIP: a full install has the task comment functions beside the QA ones.
 const asMember="SET ROLE authenticated; SELECT set_config('request.jwt.claim.sub',(SELECT auth_id::text FROM qa_test.type_member),false);";
 const word='application/vnd.openxmlformats-officedocument.wordprocessingml.document';
 const typeId=n=>'40000000-0000-4000-8000-00000000000'+n;
 cases.push(`RESET ROLE; CREATE TABLE qa_test.type_member AS SELECT auth_id FROM public.members WHERE id='m-member'; GRANT SELECT ON qa_test.type_member TO authenticated;
  CREATE TABLE IF NOT EXISTS public.comments(id text PRIMARY KEY,task_id text NOT NULL REFERENCES public.tasks(id),user_id text NOT NULL,content text NOT NULL);
  UPDATE public.members SET is_active=true WHERE id='m-member';`,taskMediaMigration,
  `UPDATE storage.buckets SET allowed_mime_types=allowed_mime_types||'audio/mpeg'::text WHERE id='qa-evidence';
   CREATE TABLE qa_test.type_functions AS SELECT oid,proowner,proacl,prosecdef,proconfig FROM pg_proc WHERE oid IN ('public.livo_qa_restore(uuid,jsonb,boolean)'::regprocedure,'public.livo_task_comment_upload_init(text,text,text,text,bigint)'::regprocedure);`,
  asMember);
 error('Markdown task comment upload is refused before the migration',`SELECT public.livo_task_comment_upload_init('t-test','${typeId(1)}','notes.md','text/markdown',7)`,'22023','invalid_file');
 cases.push('RESET ROLE;',typesMigration,typesMigration);
 check('repeated migration lists each new type once and keeps types an installation added',
  `(SELECT bool_and((SELECT count(*) FROM unnest(b.allowed_mime_types) t WHERE t IN ('text/markdown','application/zip'))=2 AND 'text/plain'=ANY(b.allowed_mime_types)) AND count(*)=2
    FROM storage.buckets b WHERE b.id IN ('qa-evidence','task-comment-media')) AND (SELECT 'audio/mpeg'=ANY(allowed_mime_types) FROM storage.buckets WHERE id='qa-evidence')`);
 check('patched functions keep their identity, owner, grants and settings',
  `(SELECT count(*)=2 FROM qa_test.type_functions b JOIN pg_proc p ON p.oid=b.oid AND p.proowner=b.proowner AND p.proacl IS NOT DISTINCT FROM b.proacl AND p.prosecdef=b.prosecdef AND p.proconfig IS NOT DISTINCT FROM b.proconfig)`);
 cases.push(asMember);
 error('Word task comment upload is refused before its migration',`SELECT public.livo_task_comment_upload_init('t-test','${typeId(4)}','plan.docx','${word}',7)`,'22023','invalid_file');
 cases.push('RESET ROLE;',commonMigration,commonMigration);
 check('repeated common types migration adds each type once to both buckets and keeps installation types',
  `(SELECT bool_and((SELECT count(*)=count(DISTINCT t) FROM unnest(b.allowed_mime_types) t) AND b.allowed_mime_types@>ARRAY['${word}','video/quicktime','image/heic','application/vnd.rar','application/x-7z-compressed','text/csv','application/json','application/zip']) AND count(*)=2
    FROM storage.buckets b WHERE b.id IN ('qa-evidence','task-comment-media')) AND (SELECT 'audio/mpeg'=ANY(allowed_mime_types) FROM storage.buckets WHERE id='qa-evidence')`);
 check('functions patched twice keep their identity, owner, grants and settings, and list each type once',
  `(SELECT count(*)=2 FROM qa_test.type_functions b JOIN pg_proc p ON p.oid=b.oid AND p.proowner=b.proowner AND p.proacl IS NOT DISTINCT FROM b.proacl AND p.prosecdef=b.prosecdef AND p.proconfig IS NOT DISTINCT FROM b.proconfig
    WHERE array_length(string_to_array(p.prosrc,'''application/x-7z-compressed'''),1)=2 AND array_length(string_to_array(p.prosrc,'''text/csv'''),1)=2)`);
 cases.push(asMember);
 rpcThenCheck('Word task comment upload is reserved with its exact type',`public.livo_task_comment_upload_init('t-test','${typeId(4)}','plan.docx','${word}',7)`,`result->>'mime_type'='${word}'`);
 rpcThenCheck('Markdown task comment upload is reserved with its exact type',`public.livo_task_comment_upload_init('t-test','${typeId(1)}','notes.md','text/markdown',7)`,"result->>'mime_type'='text/markdown'");
 rpcThenCheck('ZIP task comment upload is reserved with its exact type',`public.livo_task_comment_upload_init('t-test','${typeId(2)}','logs.zip','application/zip',7)`,"result->>'mime_type'='application/zip'");
 error('HTML task comment upload stays refused',`SELECT public.livo_task_comment_upload_init('t-test','${typeId(3)}','page.html','text/html',7)`,'22023','invalid_file');
 cases.push('RESET ROLE; SET ROLE service_role;');
 const restoreTypes=mime=>`public.livo_qa_restore('00000000-0000-0000-0000-000000000003',${json({qa_issues:[],qa_commands:[],qa_events:[],qa_comments:[],qa_uploads:[],qa_slack_links:[],
  qa_attachments:[{id:'restored-file',workspace_id:'default',issue_id:issue,uploaded_by:'m-member',file_name:'example',mime_type:mime,size:7,storage_path:`default/${issue}/restored-file`,created_at:'2026-11-10T00:00:00Z'}]})},true)`;
 for(const mime of ['text/markdown','application/zip',word,'text/csv'])check(`backup with a ${mime} attachment passes restore validation`,`${restoreTypes(mime)}->>'validateOnly'='true'`);
 error('backup with an HTML attachment is still refused',`SELECT ${restoreTypes('text/html')}`,'22023','invalid_issue');
 cases.push(slack.sql,"RESET ROLE; SELECT json_build_object('status','passed','assertions',(SELECT count(*) FROM qa_test.results));");
 return{sql:[base.sql,...cases].join('\n'),summary:{assertions,migrationApplications:2,migrations:[...base.summary.migrations,name,workflowName,...slack.migrations,inboxName,mentionName,taskMediaName,typesName,commonName]}};
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const args=process.argv.slice(2),option=k=>args.includes(k)?args[args.indexOf(k)+1]:undefined,current=plan();
 const pending=args.includes('--native')?runNativePostgres(current,{binaryDir:option('--pg-bin'),clientPackage:option('--pg-client-package'),reportPath:option('--report')}):args.includes('--run')?runPostgres(current,option('--report')):Promise.resolve(current.summary);
 pending.then(r=>console.log(JSON.stringify(r))).catch(e=>{console.error(JSON.stringify(e.report??{error:e.message}));process.exitCode=1;});
}
