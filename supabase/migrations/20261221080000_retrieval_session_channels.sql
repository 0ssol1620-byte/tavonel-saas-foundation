-- Retrieval session channels (s55 LME research R2 session channel + R3 session hop).
-- FILE ONLY in this commit: not applied. Apply BEFORE deploying any code that calls either RPC
-- (docs/runbooks/RELEASE_ORDER.md, migrations first). No application code calls them yet, and
-- the application flags that will are default OFF, so applying this file alone is inert.
--
-- Purely additive: two NEW functions, no table, column, index or existing-function change.
-- Because no existing function body is replaced, there is no predecessor-hash header to carry
-- (20261212140000 needs one only because it replaces the lexical and dense RPC bodies).
--
-- Session = foundation_retrieval_units.document_id. Both RPCs are computed on the fly from rows
-- that already exist; nothing is materialised, so there is no new write path and nothing to
-- backfill:
--
--   search_foundation_retrieval_sessions  (R2)
--     Ranks the sessions of one compile run and returns, for the best p_limit sessions, their
--     top-3 units by user-turn cosine. Session score = 0.5/(60+rank_bm25) + 0.5/(60+rank_dense):
--       * BM25 (k1 = 1.2, b = 0.75) over the whole session as ONE document, built from the stored
--         search_tokens of its section units. It is deliberately not ts_rank_cd: the measured gain
--         is for session-level BM25. Query tokens must be in the same folded form the compiler
--         wrote into search_tokens; they are only ever compared for equality, never parsed.
--       * dense = 0.5*max(user_cos) + 0.25*second(user_cos) + 0.25*cos(query, centroid_full),
--         where user_cos uses the companion (user-turn) profile and centroid_full is the average
--         of the primary full-text profile vectors of the session. A missing second unit counts
--         as 0, matching the research harness.
--     The caller picks the representative unit of each session; this RPC only supplies candidates.
--
--   search_foundation_retrieval_session_hop  (R3)
--     Session-to-session evidence propagation over an ALREADY FUSED list. The caller passes the
--     fused unit ids with their fused scores. The top p_seed_sessions sessions by their best
--     fused score seed the hop; every other session o receives
--         add[o] = sum over seeds s of  max(0, cos(centroid(s), centroid(o)) - p_offset) * seed_score(s)
--     and the RPC returns add only for the units the caller passed in. It never returns a unit the
--     caller did not already hold, so the hop cannot introduce a candidate: a unit the access
--     gates already refused is not in the input and therefore cannot come back.
--
-- Scope and safety, both functions:
--   * Every read is bounded by workspace_key AND compile_run_id. A unit id from another tenant or
--     run joins to nothing and is dropped.
--   * Section units only for session statistics (sessions are conversational documents); the hop
--     input may name any unit type and resolves it to its document.
--   * Units with an active quarantine row are excluded from every statistic, as in 20261212140000.
--   * World-size guard: a run with more than 5000 units raises *_world_too_large instead of
--     scanning it. On-the-fly aggregation is only sound for small per-world corpora (the
--     LongMemEval world is ~250 units); 5000 is a safety ceiling, not a tuned number. Larger
--     worlds need materialised session/centroid tables, which are intentionally not built here.
--   * A profile with no embeddings in the run returns an empty result (compile not done, or the
--     companion was never written), mirroring the dense RPC. A dimension that disagrees with the
--     query or inside the profile raises, instead of producing a meaningless cosine.
--
-- Security posture matches 0023/0052/20261212140000: security definer, empty search_path (the
-- pgvector operators and the vector avg() aggregate are qualified with public.), execute granted
-- to service_role only. No browser-facing role can reach either function.
begin;

create or replace function public.search_foundation_retrieval_sessions(
  p_workspace_key text,
  p_compile_run_id text,
  p_user_profile_id text,
  p_full_profile_id text,
  p_query_embedding double precision[],
  p_query_tokens text[],
  p_limit integer
)
returns table (
  document_id text,
  unit_id text,
  user_cos double precision,
  unit_rank integer,
  session_rank integer,
  session_score double precision
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  c_max_world_units constant integer := 5000;
  c_units_per_session constant integer := 3;
  v_query public.vector;
  v_dimension integer;
  v_world_units integer;
  v_min_dimension integer;
  v_max_dimension integer;
  v_tokens text[];
begin
  if p_workspace_key is null or p_compile_run_id is null
     or p_user_profile_id is null or p_full_profile_id is null then
    raise exception 'retrieval_session_search_requires_scope';
  end if;
  if p_limit is null or p_limit < 1 or p_limit > 50 then
    raise exception 'retrieval_session_search_limit_out_of_bounds';
  end if;
  if p_query_embedding is null then
    raise exception 'retrieval_session_search_requires_embedding';
  end if;
  v_dimension := cardinality(p_query_embedding);
  if v_dimension < 1 or v_dimension > 8192 then
    raise exception 'retrieval_session_search_dimension_out_of_bounds';
  end if;
  if p_query_tokens is null or cardinality(p_query_tokens) > 256 then
    raise exception 'retrieval_session_search_token_limit_out_of_bounds';
  end if;
  v_tokens := array(
    select distinct q.t
    from unnest(p_query_tokens) as q(t)
    where q.t is not null and q.t <> ''
    order by q.t
  );
  if cardinality(v_tokens) = 0 then
    raise exception 'retrieval_session_search_requires_tokens';
  end if;

  select count(*)::integer into v_world_units
  from (
    select 1
    from public.foundation_retrieval_units wu
    where wu.workspace_key = p_workspace_key
      and wu.compile_run_id = p_compile_run_id
    limit c_max_world_units + 1
  ) bounded;
  if v_world_units > c_max_world_units then
    raise exception 'retrieval_session_search_world_too_large';
  end if;
  if v_world_units = 0 then
    return;
  end if;

  -- Companion (user-turn) profile: absent in this run means R2 has nothing to say.
  select min(e.dimension), max(e.dimension) into v_min_dimension, v_max_dimension
  from public.foundation_retrieval_embeddings e
  join public.foundation_retrieval_units u
    on u.workspace_key = e.workspace_key and u.unit_id = e.unit_id
  where e.workspace_key = p_workspace_key
    and e.retrieval_profile_id = p_user_profile_id
    and u.compile_run_id = p_compile_run_id
    and u.unit_type = 'section';
  if v_min_dimension is null then
    return;
  end if;
  if v_min_dimension <> v_dimension or v_max_dimension <> v_dimension then
    raise exception 'retrieval_session_search_dimension_mismatch: stored %-% vs query %',
      v_min_dimension, v_max_dimension, v_dimension;
  end if;

  -- Primary (full-text) profile: the session centroid is built from it.
  select min(e.dimension), max(e.dimension) into v_min_dimension, v_max_dimension
  from public.foundation_retrieval_embeddings e
  join public.foundation_retrieval_units u
    on u.workspace_key = e.workspace_key and u.unit_id = e.unit_id
  where e.workspace_key = p_workspace_key
    and e.retrieval_profile_id = p_full_profile_id
    and u.compile_run_id = p_compile_run_id
    and u.unit_type = 'section';
  if v_min_dimension is null then
    return;
  end if;
  if v_min_dimension <> v_dimension or v_max_dimension <> v_dimension then
    raise exception 'retrieval_session_search_dimension_mismatch: stored %-% vs query %',
      v_min_dimension, v_max_dimension, v_dimension;
  end if;

  v_query := p_query_embedding::public.vector;

  return query
  with sec as (
    select u.unit_id, u.document_id, u.search_tokens
    from public.foundation_retrieval_units u
    where u.workspace_key = p_workspace_key
      and u.compile_run_id = p_compile_run_id
      and u.unit_type = 'section'
      and not exists (
        select 1
        from public.foundation_retrieval_unit_quarantines q
        where q.workspace_key = u.workspace_key
          and q.unit_id = u.unit_id
          and q.cleared_at is null
      )
  ),
  qt as (
    select t.term from unnest(v_tokens) as t(term)
  ),
  doc_len as (
    select s.document_id,
           coalesce(sum(cardinality(s.search_tokens)), 0)::double precision as len
    from sec s
    group by s.document_id
  ),
  corpus as (
    select count(*)::double precision as n_docs,
           case when avg(d.len) > 0 then avg(d.len)::double precision else 1::double precision end as avg_len
    from doc_len d
  ),
  tf as (
    select s.document_id, tok.term, count(*)::double precision as f
    from sec s
    cross join lateral unnest(s.search_tokens) as tok(term)
    join qt on qt.term = tok.term
    group by s.document_id, tok.term
  ),
  df as (
    select tf.term, count(*)::double precision as n
    from tf
    group by tf.term
  ),
  bm25 as (
    select d.document_id,
           coalesce(sum(
             ln(1 + (c.n_docs - df.n + 0.5) / (df.n + 0.5))
             * (tf.f * 2.2) / (tf.f + 1.2 * (0.25 + 0.75 * (d.len / c.avg_len)))
           ), 0)::double precision as score
    from doc_len d
    cross join corpus c
    left join tf on tf.document_id = d.document_id
    left join df on df.term = tf.term
    group by d.document_id
  ),
  unit_cos as (
    select s.document_id, s.unit_id,
           (1 - coalesce(
              nullif((e.embedding operator(public.<=>) v_query)::double precision, 'NaN'::double precision),
              1))::double precision as ucos
    from sec s
    join public.foundation_retrieval_embeddings e
      on e.workspace_key = p_workspace_key
     and e.unit_id = s.unit_id
     and e.retrieval_profile_id = p_user_profile_id
  ),
  ranked_units as (
    select uc.document_id, uc.unit_id, uc.ucos,
           row_number() over (
             partition by uc.document_id
             order by uc.ucos desc, uc.unit_id collate "C" asc
           )::integer as rn
    from unit_cos uc
  ),
  centroid as (
    select s.document_id, public.avg(e.embedding) as c
    from sec s
    join public.foundation_retrieval_embeddings e
      on e.workspace_key = p_workspace_key
     and e.unit_id = s.unit_id
     and e.retrieval_profile_id = p_full_profile_id
    group by s.document_id
  ),
  centroid_cos as (
    select ce.document_id,
           (1 - coalesce(
              nullif((ce.c operator(public.<=>) v_query)::double precision, 'NaN'::double precision),
              1))::double precision as ccos
    from centroid ce
  ),
  session_dense as (
    select d.document_id,
           (0.5 * coalesce(max(ru.ucos) filter (where ru.rn = 1), 0)
            + 0.25 * coalesce(max(ru.ucos) filter (where ru.rn = 2), 0)
            + 0.25 * coalesce(max(cc.ccos), 0))::double precision as score
    from doc_len d
    left join ranked_units ru on ru.document_id = d.document_id
    left join centroid_cos cc on cc.document_id = d.document_id
    group by d.document_id
  ),
  ranks as (
    select d.document_id,
           row_number() over (order by b.score desc, d.document_id collate "C" asc) as r_bm25,
           row_number() over (order by sd.score desc, d.document_id collate "C" asc) as r_dense
    from doc_len d
    join bm25 b on b.document_id = d.document_id
    join session_dense sd on sd.document_id = d.document_id
  ),
  scored as (
    select r.document_id,
           (0.5 / (60 + r.r_bm25) + 0.5 / (60 + r.r_dense))::double precision as score
    from ranks r
  ),
  top_sessions as (
    select sc.document_id, sc.score,
           (row_number() over (order by sc.score desc, sc.document_id collate "C" asc))::integer as srank
    from scored sc
    order by sc.score desc, sc.document_id collate "C" asc
    limit p_limit
  )
  select ts.document_id, ru.unit_id, ru.ucos, ru.rn, ts.srank, ts.score
  from top_sessions ts
  join ranked_units ru
    on ru.document_id = ts.document_id and ru.rn <= c_units_per_session
  order by ts.srank asc, ru.rn asc;
end;
$$;

create or replace function public.search_foundation_retrieval_session_hop(
  p_workspace_key text,
  p_compile_run_id text,
  p_full_profile_id text,
  p_unit_ids text[],
  p_unit_scores double precision[],
  p_seed_sessions integer,
  p_offset double precision
)
returns table (
  unit_id text,
  hop_add double precision
)
language plpgsql
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  c_max_world_units constant integer := 5000;
  c_max_input_units constant integer := 200;
  v_world_units integer;
  v_min_dimension integer;
  v_max_dimension integer;
begin
  if p_workspace_key is null or p_compile_run_id is null or p_full_profile_id is null then
    raise exception 'retrieval_session_hop_requires_scope';
  end if;
  if p_unit_ids is null or p_unit_scores is null
     or cardinality(p_unit_ids) < 1 or cardinality(p_unit_ids) > c_max_input_units
     or cardinality(p_unit_ids) <> cardinality(p_unit_scores)
     or exists (select 1 from unnest(p_unit_ids) as i(id) where i.id is null)
     or exists (
       select 1 from unnest(p_unit_scores) as s(score)
       where s.score is null or s.score = 'NaN'::double precision
          or s.score = 'Infinity'::double precision or s.score < 0
     ) then
    raise exception 'retrieval_session_hop_input_out_of_bounds';
  end if;
  if p_seed_sessions is null or p_seed_sessions < 1 or p_seed_sessions > 10 then
    raise exception 'retrieval_session_hop_seeds_out_of_bounds';
  end if;
  if p_offset is null or p_offset < -1 or p_offset > 1 then
    raise exception 'retrieval_session_hop_offset_out_of_bounds';
  end if;

  select count(*)::integer into v_world_units
  from (
    select 1
    from public.foundation_retrieval_units wu
    where wu.workspace_key = p_workspace_key
      and wu.compile_run_id = p_compile_run_id
    limit c_max_world_units + 1
  ) bounded;
  if v_world_units > c_max_world_units then
    raise exception 'retrieval_session_hop_world_too_large';
  end if;
  if v_world_units = 0 then
    return;
  end if;

  select min(e.dimension), max(e.dimension) into v_min_dimension, v_max_dimension
  from public.foundation_retrieval_embeddings e
  join public.foundation_retrieval_units u
    on u.workspace_key = e.workspace_key and u.unit_id = e.unit_id
  where e.workspace_key = p_workspace_key
    and e.retrieval_profile_id = p_full_profile_id
    and u.compile_run_id = p_compile_run_id
    and u.unit_type = 'section';
  if v_min_dimension is null then
    return;
  end if;
  if v_min_dimension <> v_max_dimension then
    raise exception 'retrieval_session_hop_dimension_mismatch: stored %-%',
      v_min_dimension, v_max_dimension;
  end if;

  return query
  with input as (
    select i.id as unit_id, max(i.score) as score
    from unnest(p_unit_ids, p_unit_scores) as i(id, score)
    group by i.id
  ),
  scoped as (
    select inp.unit_id, inp.score, u.document_id
    from input inp
    join public.foundation_retrieval_units u
      on u.workspace_key = p_workspace_key
     and u.compile_run_id = p_compile_run_id
     and u.unit_id = inp.unit_id
    where not exists (
      select 1
      from public.foundation_retrieval_unit_quarantines q
      where q.workspace_key = u.workspace_key
        and q.unit_id = u.unit_id
        and q.cleared_at is null
    )
  ),
  centroid as (
    select u.document_id, public.avg(e.embedding) as c
    from public.foundation_retrieval_units u
    join public.foundation_retrieval_embeddings e
      on e.workspace_key = u.workspace_key
     and e.unit_id = u.unit_id
     and e.retrieval_profile_id = p_full_profile_id
    where u.workspace_key = p_workspace_key
      and u.compile_run_id = p_compile_run_id
      and u.unit_type = 'section'
      and not exists (
        select 1
        from public.foundation_retrieval_unit_quarantines q
        where q.workspace_key = u.workspace_key
          and q.unit_id = u.unit_id
          and q.cleared_at is null
      )
    group by u.document_id
  ),
  doc_score as (
    select sc.document_id, max(sc.score) as score
    from scoped sc
    group by sc.document_id
  ),
  seeds as (
    select ds.document_id, ds.score
    from doc_score ds
    join centroid ce on ce.document_id = ds.document_id
    order by ds.score desc, ds.document_id collate "C" asc
    limit p_seed_sessions
  ),
  doc_add as (
    select o.document_id,
           sum(
             greatest(
               0,
               (1 - coalesce(
                  nullif((sd_c.c operator(public.<=>) o.c)::double precision, 'NaN'::double precision),
                  1)) - p_offset
             ) * sd.score
           )::double precision as add_score
    from seeds sd
    join centroid sd_c on sd_c.document_id = sd.document_id
    join centroid o on o.document_id <> sd.document_id
    group by o.document_id
  )
  select sc.unit_id, da.add_score
  from scoped sc
  join doc_add da on da.document_id = sc.document_id
  where da.add_score > 0
  order by da.add_score desc, sc.unit_id collate "C" asc;
end;
$$;

revoke all on function public.search_foundation_retrieval_sessions(
  text, text, text, text, double precision[], text[], integer
) from public, anon, authenticated;
grant execute on function public.search_foundation_retrieval_sessions(
  text, text, text, text, double precision[], text[], integer
) to service_role;

revoke all on function public.search_foundation_retrieval_session_hop(
  text, text, text, text[], double precision[], integer, double precision
) from public, anon, authenticated;
grant execute on function public.search_foundation_retrieval_session_hop(
  text, text, text, text[], double precision[], integer, double precision
) to service_role;

commit;
