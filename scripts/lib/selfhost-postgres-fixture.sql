-- What a self-hosted Supabase has before LIVO's own schema: roles, auth, storage, realtime, pg_net.
-- Only the names and column types that the migrations use, so that every one of them runs on a
-- plain PostgreSQL. No production data and no service behind any of it.
CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN BYPASSRLS;
CREATE ROLE authenticator NOLOGIN NOINHERIT; CREATE ROLE supabase_admin NOLOGIN SUPERUSER;
CREATE ROLE supabase_auth_admin NOLOGIN; CREATE ROLE supabase_storage_admin NOLOGIN; CREATE ROLE supabase_realtime_admin NOLOGIN;
CREATE SCHEMA extensions; CREATE EXTENSION pgcrypto SCHEMA extensions; CREATE EXTENSION "uuid-ossp" SCHEMA extensions;
SET search_path=public,extensions;
GRANT USAGE ON SCHEMA public,extensions TO anon,authenticated,service_role;
-- As in the shipped roles: a new table or function is open to all three until a migration says otherwise.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO anon,authenticated,service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON FUNCTIONS TO anon,authenticated,service_role;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON SEQUENCES TO anon,authenticated,service_role;

CREATE SCHEMA auth;
CREATE TABLE auth.users(id uuid PRIMARY KEY,instance_id uuid,aud text,role text,email text,encrypted_password text,email_confirmed_at timestamptz,
  invited_at timestamptz,confirmation_token text,recovery_token text,last_sign_in_at timestamptz,raw_app_meta_data jsonb,raw_user_meta_data jsonb,
  is_super_admin boolean,created_at timestamptz,updated_at timestamptz,phone text,banned_until timestamptz,deleted_at timestamptz,is_sso_user boolean DEFAULT false);
CREATE TABLE auth.identities(id uuid,provider_id text,user_id uuid,identity_data jsonb,provider text,created_at timestamptz,updated_at timestamptz,email text);
CREATE TABLE auth.sessions(id uuid,user_id uuid,created_at timestamptz,updated_at timestamptz,not_after timestamptz);
CREATE TABLE auth.refresh_tokens(id bigint,token text,user_id text,session_id uuid,revoked boolean);
CREATE TABLE auth.audit_log_entries(instance_id uuid,id uuid PRIMARY KEY,payload json,created_at timestamptz,ip_address text NOT NULL DEFAULT '');
CREATE FUNCTION auth.jwt() RETURNS jsonb LANGUAGE sql STABLE AS $$ SELECT COALESCE(NULLIF(current_setting('request.jwt.claims',true),'')::jsonb,'{}') $$;
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE AS $$ SELECT NULLIF(auth.jwt()->>'sub','')::uuid $$;
CREATE FUNCTION auth.role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT auth.jwt()->>'role' $$;
CREATE FUNCTION auth.email() RETURNS text LANGUAGE sql STABLE AS $$ SELECT auth.jwt()->>'email' $$;
GRANT USAGE ON SCHEMA auth TO anon,authenticated,service_role;

CREATE SCHEMA storage;
CREATE TABLE storage.buckets(id text PRIMARY KEY,name text,owner uuid,public boolean DEFAULT false,file_size_limit bigint,allowed_mime_types text[],
  created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now());
CREATE TABLE storage.objects(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),bucket_id text,name text,owner uuid,owner_id text,
  created_at timestamptz DEFAULT now(),updated_at timestamptz DEFAULT now(),metadata jsonb,path_tokens text[]);
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY; ALTER TABLE storage.buckets ENABLE ROW LEVEL SECURITY;
CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql AS $$ SELECT string_to_array(name,'/') $$;
GRANT USAGE ON SCHEMA storage TO anon,authenticated,service_role;
GRANT ALL ON ALL TABLES IN SCHEMA storage TO anon,authenticated,service_role;

CREATE PUBLICATION supabase_realtime;
CREATE SCHEMA realtime;
CREATE TABLE realtime.subscription(id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,subscription_id uuid,entity regclass,claims jsonb);
CREATE TABLE realtime.messages(extension text,topic text,payload jsonb);
ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
CREATE FUNCTION realtime.topic() RETURNS text LANGUAGE sql STABLE AS $$ SELECT NULLIF(current_setting('realtime.topic',true),'') $$;
CREATE SCHEMA net;
CREATE FUNCTION net.http_post(url text,body jsonb DEFAULT '{}',params jsonb DEFAULT '{}',headers jsonb DEFAULT '{}',timeout_milliseconds integer DEFAULT 5000)
  RETURNS bigint LANGUAGE sql AS $$ SELECT 1::bigint $$;
