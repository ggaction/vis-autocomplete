-- Application revision conflicts must not enter PostgREST transaction retries.
-- Keep the signature, ownership checks, advisory lock, idempotency, and ACLs.
begin;
create or replace function public.save_project(project uuid, name text, document jsonb, expected integer, operation uuid, changes jsonb, thumbnail text default null)
returns integer language plpgsql security definer set search_path = '' as $$
declare current public.projects; previous integer;
begin
  if auth.uid() is null then raise exception 'Authentication required'; end if;
  if octet_length(document::text)>8388608 or octet_length(changes::text)>8388608 or length(thumbnail)>200000 then raise exception 'Project too large'; end if;
  if document is null or jsonb_typeof(document->'datasets') is distinct from 'array' or document->>'format' is distinct from 'visualization-autocomplete' or jsonb_typeof(changes) is distinct from 'array' or expected is null or expected<0 or operation is null then raise exception 'Invalid project'; end if;
  if exists(select 1 from jsonb_array_elements(document->'datasets') d where not exists
    (select 1 from public.datasets t where t.owner_id=auth.uid() and t.path=d->'importRef'->>'path')) then raise exception 'Unknown private dataset'; end if;
  perform pg_advisory_xact_lock(hashtextextended(project::text, 0));
  select * into current from public.projects where id=project for update;
  if found and current.owner_id<>auth.uid() then raise exception 'Project unavailable'; end if;
  select revision into previous from public.project_revisions where project_id=project and operation_id=operation;
  if found then return previous; end if;
  if coalesce(current.revision,0)<>expected then raise exception 'revision_conflict' using errcode='PT409'; end if;
  previous := expected+1;
  insert into public.projects(id,owner_id,title,snapshot,revision,thumbnail) values(project,auth.uid(),name,document,previous,thumbnail)
  on conflict(id) do update set title=excluded.title,snapshot=excluded.snapshot,revision=excluded.revision,thumbnail=excluded.thumbnail,updated_at=now();
  insert into public.project_revisions(project_id,revision,operation_id,changes,checkpoint)
    values(project,previous,operation,changes,case when previous=1 or previous%20=0 then document end);
  return previous;
end $$;


notify pgrst, 'reload schema';
commit;
