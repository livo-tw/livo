import { supabase } from '@/integrations/supabase/client';

/** What the server finds in a project (worker/src/projectDelete.ts and livo_project_delete). */
export interface ProjectContents {
  deleted: boolean;
  missing: boolean;
  tasks: number;
  bugs: number;
  pages: number;
  /** Of the pages, those that this person cannot see. */
  hidden_pages: number;
  releases: number;
  approvals: number;
  moved_approvals: number;
  too_large: boolean;
}
export type ProjectDeleteFailure = 'forbidden' | 'too_large' | 'failed' | 'unknown';
/** `said` is the reason in the server's own words. */
export type ProjectDeleteResult = { found: ProjectContents; failure?: undefined; said?: undefined } | { found?: undefined; failure: ProjectDeleteFailure; said?: string };

export const projectBlocked = (found: ProjectContents) =>
  !!(found.pages || found.releases || found.approvals || found.moved_approvals || found.too_large);

/** The name as the page shows it: several spaces look like one. */
const shownName = (name: string) => name.normalize('NFKC').replace(/\s+/g, ' ').trim();
export const isProjectName = (typed: string, name: string) => shownName(typed) === shownName(name);

/** The hosted service refuses some requests with a sentence next to the code, for example when
 *  a workspace is view only. Codes and database errors on their own are not for people. */
const inWords = (error: { code?: string; message?: string } | null) =>
  error?.message && /^[a-z]+(_[a-z]+)*$/.test(error.code ?? '') && !/^\w+$/.test(error.message) ? error.message : undefined;

async function call(params: Record<string, unknown>): Promise<ProjectDeleteResult> {
  try {
    const { data, error } = await supabase.rpc('livo_project_delete', params as { p_project_id: string });
    if (!error && data) return { found: data as unknown as ProjectContents };
    if (error?.message === 'project_delete_forbidden') return { failure: 'forbidden' };
    // PostgreSQL stopped a statement that took too long, and took back what it had done.
    if ((error as { code?: string } | null)?.code === '57014') return { failure: 'too_large' };
    return { failure: 'failed', said: inWords(error) };
  } catch { return { failure: 'failed' }; }
}

/** What is in the project and what stands in the way. Changes nothing. */
export const lookIntoProject = (projectId: string) => call({ p_project_id: projectId });

/**
 * Deletes the project if it still holds what the person was shown. When no clear answer comes
 * back, looks again: the server either did all of it or nothing.
 */
export async function deleteProject(projectId: string, shown: ProjectContents, detail: string): Promise<ProjectDeleteResult> {
  const result = await call({ p_project_id: projectId, p_expected_tasks: shown.tasks, p_expected_bugs: shown.bugs, p_detail: detail });
  if (result.failure !== 'failed') return result;
  const { found } = await lookIntoProject(projectId);
  if (!found) return result.said ? result : { failure: 'unknown' };
  return found.missing ? { found: { ...found, deleted: true } } : result;
}
