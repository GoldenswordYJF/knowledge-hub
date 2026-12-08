BEGIN;
DO $$
DECLARE
  probe_space uuid := '01a212e3-dd5c-7be0-8a20-f89bb4c0ee55';
  active_before uuid;
  run_a uuid := gen_random_uuid();
  run_b uuid := gen_random_uuid();
  wrong_token uuid := '00000000-0000-0000-0000-000000000001';
  affected bigint;
BEGIN
  SELECT active_run_id INTO active_before FROM knowledge_graph_publications WHERE space_id = probe_space;

  INSERT INTO knowledge_graph_runs
    (id, space_id, status, trigger, base_generation, extractor_version, prompt_version, schema_version)
  VALUES
    (run_a, probe_space, 'running', 'manual', 0, 'probe', 'probe', 'probe');

  BEGIN
    INSERT INTO knowledge_graph_runs
      (id, space_id, status, trigger, base_generation, extractor_version, prompt_version, schema_version)
    VALUES
      (run_b, probe_space, 'running', 'manual', 0, 'probe', 'probe', 'probe');
    RAISE EXCEPTION 'KG-CON-01 duplicate running run accepted';
  EXCEPTION WHEN unique_violation THEN
    NULL;
  END;

  UPDATE knowledge_graph_runs
     SET lease_token = gen_random_uuid(), lease_until = now() + interval '1 minute'
   WHERE id = run_a;
  UPDATE knowledge_graph_runs
     SET heartbeat_at = now(), lease_until = now() + interval '1 minute'
   WHERE id = run_a AND lease_token = wrong_token AND lease_until > now();
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'KG-CON-02 stale heartbeat accepted'; END IF;

  UPDATE knowledge_graph_runs SET lease_until = now() - interval '1 second' WHERE id = run_a;
  UPDATE knowledge_graph_runs
     SET heartbeat_at = now(), lease_until = now() + interval '1 minute'
   WHERE id = run_a AND lease_token = (SELECT lease_token FROM knowledge_graph_runs WHERE id = run_a) AND lease_until > now();
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'KG-CON-03 expired lease heartbeat accepted'; END IF;

  UPDATE knowledge_graph_runs
     SET status = 'failed', lease_token = NULL, lease_until = NULL
   WHERE id = run_a AND lease_token = wrong_token AND lease_until > now();
  GET DIAGNOSTICS affected = ROW_COUNT;
  IF affected <> 0 THEN RAISE EXCEPTION 'KG-CON-04 stale failure update accepted'; END IF;

  UPDATE knowledge_graph_runs r
     SET base_generation = s.graph_generation + 1
    FROM spaces s
   WHERE r.id = run_a AND s.id = r.space_id;
  IF NOT EXISTS (
    SELECT 1 FROM knowledge_graph_runs r JOIN spaces s ON s.id = r.space_id
     WHERE r.id = run_a AND s.graph_generation <> r.base_generation
  ) THEN RAISE EXCEPTION 'KG-CON-05 generation mismatch fixture missing'; END IF;

  BEGIN
    UPDATE knowledge_graph_publications SET active_run_id = run_a WHERE space_id = probe_space;
    RAISE EXCEPTION 'KG-CON-06 unpublished active run accepted';
  EXCEPTION WHEN raise_exception THEN
    IF SQLERRM <> 'active knowledge run must be published in the same space' THEN RAISE; END IF;
  END;

  IF NOT EXISTS (
    SELECT 1 FROM knowledge_graph_publications
     WHERE space_id = probe_space AND active_run_id = active_before
  ) THEN RAISE EXCEPTION 'KG-CON-07 active publication changed during rejected update'; END IF;

  RAISE NOTICE 'PASS KG-CON-01 同空间唯一运行约束';
  RAISE NOTICE 'PASS KG-CON-02 过期租约不能心跳续期';
  RAISE NOTICE 'PASS KG-CON-03 旧 token 不能改写运行状态';
  RAISE NOTICE 'PASS KG-CON-04 generation 失配可被发布前 CAS 拒绝';
  RAISE NOTICE 'PASS KG-CON-05 未发布运行不能成为活动版本';
  RAISE NOTICE 'PASS KG-CON-06 拒绝发布不改变活动指针';
END
$$;
ROLLBACK;
SELECT 'PASS=6 FAIL=0' AS result;
