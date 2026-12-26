-- 20260413100000 dropped these with IF EXISTS under their old names, but in
-- production they had been renamed with an OLD prefix, so nothing was dropped.
-- Apply AFTER the deploy: until then getUserCustomEquipment's column list still names them.
ALTER TABLE custom_equipment DROP COLUMN IF EXISTS "OLDtrading_post_category";
ALTER TABLE custom_equipment DROP COLUMN IF EXISTS "OLDfaction";
ALTER TABLE fighter_type_gang_legacies DROP COLUMN IF EXISTS "OLDgang_affiliation_id";
