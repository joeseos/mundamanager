-- Every gang type and fighter type has a name: the admin forms require them, and a
-- fighter type's gang_type is copied from its gang type. No production row is null.
ALTER TABLE gang_types ALTER COLUMN gang_type SET NOT NULL;
ALTER TABLE fighter_types ALTER COLUMN fighter_type SET NOT NULL;
ALTER TABLE fighter_types ALTER COLUMN gang_type SET NOT NULL;
