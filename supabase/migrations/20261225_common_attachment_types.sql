-- Accept Office documents, MOV, HEIC/HEIF, RAR and 7z on bug attachments and task comments, and CSV and JSON on bugs.
-- Buckets keep any type an installation added itself; a bucket without a list already accepts everything.
DO $types$
DECLARE
  target text; definition text; types text[]; quoted text;
  known constant text:=$known$'text/markdown','application/zip','text/plain'$known$;
  added constant text[]:=ARRAY[
    'image/heic','image/heif','video/quicktime',
    'application/msword','application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.ms-powerpoint','application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'application/vnd.rar','application/x-7z-compressed'];
  bugs constant text[]:=added||ARRAY['text/csv','application/json'];
BEGIN
  UPDATE storage.buckets SET allowed_mime_types=allowed_mime_types
    ||ARRAY(SELECT t FROM unnest(bugs) t WHERE t<>ALL(allowed_mime_types))
  WHERE id IN ('qa-evidence','task-comment-media') AND NOT allowed_mime_types@>bugs;

  FOREACH target IN ARRAY ARRAY['public.livo_task_comment_upload_init(text,text,text,text,bigint)','public.livo_qa_restore(uuid,jsonb,boolean)'] LOOP
    types:=CASE WHEN target LIKE 'public.livo_qa_restore%' THEN bugs ELSE added END;
    SELECT string_agg(quote_literal(t),',' ORDER BY n) INTO quoted FROM unnest(types) WITH ORDINALITY u(t,n);
    SELECT pg_get_functiondef(target::regprocedure) INTO definition;
    IF position(quoted IN definition)=0 THEN
      IF (length(definition)-length(replace(definition,known,'')))/length(known)<>1 THEN
        RAISE EXCEPTION 'attachment_types_patch_unrecognized: %',target;
      END IF;
      EXECUTE replace(definition,known,known||','||quoted);
    END IF;
  END LOOP;
END;
$types$;
