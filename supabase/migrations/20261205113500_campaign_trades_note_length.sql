-- Cap campaign trade descriptions at 400 characters, the limit the trade modal and
-- createCampaignTrade enforce. No existing note is longer (longest 68, 2026-12-05).
ALTER TABLE public.campaign_trades
    ADD CONSTRAINT campaign_trades_note_length
        CHECK (note IS NULL OR char_length(note) <= 400);
