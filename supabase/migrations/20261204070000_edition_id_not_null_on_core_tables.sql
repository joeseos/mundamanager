-- Every catalog row belongs to an edition. edition_id has been nullable on the
-- core tables since editions were added; every write path now sets it.

-- Equipment effects saved from the admin equipment page were written without
-- edition_id. They take the edition of the equipment they belong to.
UPDATE public.fighter_effect_types fet
SET edition_id = e.edition_id,
    updated_at = now()
FROM public.equipment e
WHERE fet.edition_id IS NULL
  AND e.id::text = fet.type_specific_data->>'equipment_id';

ALTER TABLE public.alliances ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.campaign_types ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.custom_collections ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.custom_trading_posts ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.equipment ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.equipment_categories ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.fighter_effect_types ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.fighter_gang_legacy ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.fighter_subtypes ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.fighter_types ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.gang_affiliation ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.gang_origins ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.gang_subtype_types ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.gang_types ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.live_battles ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.scenarios ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.skill_types ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.territories ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.trading_post_types ALTER COLUMN edition_id SET NOT NULL;
ALTER TABLE public.vehicle_types ALTER COLUMN edition_id SET NOT NULL;
