import { supabase } from '@/integrations/supabase/client';

/**
 * The login for a request that does not go through the backend client; empty
 * when nobody is signed in. Fails like a lost connection when the login has run
 * out and cannot be renewed right now: sent anyway it would be refused, and a
 * refusal looks like being signed out.
 */
export async function accessToken(): Promise<string> {
  const { data, error } = await supabase.auth.getSession();
  // Only the cloud client reports a login it keeps but cannot use.
  if (data?.session && error) throw new Error((error as { message: string }).message);
  return data?.session?.access_token ?? '';
}
