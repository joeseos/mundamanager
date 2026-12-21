-- Apply BEFORE merge. Equipment selection replacements in strict groups get their copy count
-- under `quantity` (the key defaults already use), next to `max_quantity` so the app before the
-- deploy keeps working. 20261220090100 drops `max_quantity` after the deploy.

CREATE FUNCTION pg_temp.copy_strict_quantity(j jsonb) RETURNS jsonb
LANGUAGE plpgsql AS $$
BEGIN
  IF jsonb_typeof(j) = 'array' THEN
    RETURN (SELECT COALESCE(jsonb_agg(pg_temp.copy_strict_quantity(v) ORDER BY o), '[]'::jsonb)
            FROM jsonb_array_elements(j) WITH ORDINALITY AS a(v, o));
  ELSIF jsonb_typeof(j) = 'object' THEN
    IF j->>'replacement_mode' = 'strict' AND jsonb_typeof(j->'replacements') = 'array' THEN
      RETURN jsonb_set(j, '{replacements}', (
        SELECT COALESCE(jsonb_agg(
                 CASE WHEN r ? 'max_quantity' THEN r || jsonb_build_object('quantity', r->'max_quantity') ELSE r END
                 ORDER BY o), '[]'::jsonb)
        FROM jsonb_array_elements(j->'replacements') WITH ORDINALITY AS a(r, o)));
    END IF;
    RETURN (SELECT COALESCE(jsonb_object_agg(k, pg_temp.copy_strict_quantity(v)), '{}'::jsonb)
            FROM jsonb_each(j) AS e(k, v));
  END IF;
  RETURN j;
END;
$$;

UPDATE fighter_equipment_selections
SET equipment_selection = pg_temp.copy_strict_quantity(equipment_selection)
WHERE equipment_selection::text LIKE '%"strict"%';

DROP FUNCTION pg_temp.copy_strict_quantity(jsonb);
