// Use the same workspace, project and member scope for reads and outbound notices.
export const QA_MEMBER_ISSUE_READ = `FROM qa_issues q
  JOIN projects p ON p.workspace_id=q.workspace_id AND p.id=q.project_id
  JOIN members reader ON reader.workspace_id=q.workspace_id AND reader.is_active=1
  JOIN system_settings s ON s.workspace_id=reader.workspace_id AND s.key='feature_toggles'
    AND json_type(s.value,'$.qa')='true'
  WHERE q.workspace_id=? AND q.id=?`;
