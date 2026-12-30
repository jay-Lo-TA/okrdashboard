-- Preflight resolves dependencies only. Neither a pending question nor the
-- memory bodies cross this interface. Use the caller's existing grants.
CREATE FUNCTION public.chat_memory_matches(owner_id uuid, fragments text[])
RETURNS TABLE(id uuid, stamp text, scope jsonb)
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = pg_catalog AS $$
  WITH owned AS MATERIALIZED (
    SELECT m.id,m.updated_at,m.reuse_scope,
      lower(regexp_replace(normalize(m.content,NFKC), U&'[[:space:]\200B-\200F\2060\FEFF]', '', 'g')) AS value
    FROM public.memories m WHERE m.account_id=owner_id
  )
  SELECT m.id,m.updated_at::text,m.reuse_scope FROM owned m
  WHERE EXISTS (
    SELECT FROM generate_series(1,greatest(1,length(m.value)-3)) i
    WHERE encode(sha256(convert_to(owner_id::text || substr(m.value,i,4),'UTF8')),'hex') = ANY(fragments)
  )
$$;
