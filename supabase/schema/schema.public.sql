--
-- PostgreSQL database dump
--


-- Dumped from database version 17.11
-- Dumped by pg_dump version 17.12 (Ubuntu 17.12-1.pgdg26.04+1)

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Name: public; Type: SCHEMA; Schema: -; Owner: -
--



--
-- Name: SCHEMA public; Type: COMMENT; Schema: -; Owner: -
--

COMMENT ON SCHEMA public IS 'standard public schema';


--
-- Name: alignment; Type: TYPE; Schema: public; Owner: -
--

CREATE TYPE public.alignment AS ENUM (
    'Outlaw',
    'Law Abiding',
    'Unaligned'
);


--
-- Name: accept_campaign_join_request(uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.accept_campaign_join_request(p_campaign_id uuid, p_user_id uuid) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
   v_request_id uuid;
   v_is_member boolean;
BEGIN
   -- Only campaign OWNER/ARBITRATOR or a site admin may accept.
   IF NOT (private.is_admin() OR private.is_arb(p_campaign_id)) THEN
      RETURN 'not_authorized';
   END IF;

   -- Lock the pending request to serialize concurrent accepts.
   SELECT id INTO v_request_id
   FROM campaign_join_requests
   WHERE campaign_id = p_campaign_id AND user_id = p_user_id
   FOR UPDATE;

   IF v_request_id IS NULL THEN
      RETURN 'no_request';
   END IF;

   SELECT EXISTS (
      SELECT 1 FROM campaign_members
      WHERE campaign_id = p_campaign_id AND user_id = p_user_id
   ) INTO v_is_member;

   IF NOT v_is_member THEN
      -- auth.uid() is the acting arbitrator even inside SECURITY DEFINER. This
      -- INSERT fires notify_campaign_member_added, sending the requester their
      -- acceptance notice ("you've been invited"), inside this same transaction.
      INSERT INTO campaign_members (campaign_id, user_id, role, invited_at, invited_by)
      VALUES (p_campaign_id, p_user_id, 'MEMBER', now(), auth.uid());
   END IF;

   DELETE FROM campaign_join_requests WHERE id = v_request_id;

   -- Clear the "wants to join" notifications this request fanned out to every
   -- OWNER/ARBITRATOR, so no stale copies linger once it is handled.
   DELETE FROM notifications
   WHERE type = 'campaign_join_request'
     AND sender_id = p_user_id
     AND link = 'https://www.mundamanager.com/campaigns/' || p_campaign_id;

   IF v_is_member THEN
      RETURN 'already_member';
   END IF;
   RETURN 'accepted';
END;
$$;


--
-- Name: accept_campaign_trade(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.accept_campaign_trade(p_trade_id uuid) RETURNS text
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'private'
    AS $$
DECLARE
    v_campaign_id uuid;
    v_proposer uuid;
    v_counterparty uuid;
    v_status text;
    v_parent uuid;
    v_root uuid;
    v_listing_proposer uuid;
    v_listing_counterparty uuid;
    v_listing_status text;
    v_listing_has_goods boolean;
    v_goods_trade_id uuid;
    v_pay_trade_id uuid;
    v_captor uuid;
    v_fighter_id uuid;
    v_has_captive boolean := false;
    v_equip_giver uuid;
    v_equip_id uuid;
    v_has_equipment boolean := false;
    v_has_custom boolean := false;
    v_has_credits boolean := false;
    v_credit_giver uuid;
    v_credit_amount numeric;
    v_credit_payee uuid;
    v_receiver uuid;
    v_captured boolean;
    v_killed boolean;
    v_enslaved boolean;
    v_holder uuid;
    v_original uuid;
    v_fighter_name text;
    v_captor_alignment text;
    v_receiver_alignment text;
    v_low uuid;
    v_high uuid;
    v_equip_gang uuid;
    v_equip_stash boolean;
    v_equip_fighter uuid;
    v_equip_vehicle uuid;
    v_equip_granted uuid;
    v_equip_cost numeric;
    v_child_cost numeric;
    v_stash_value numeric;
    v_equip_receiver uuid;
    v_item record;
    v_payee uuid;
    v_payer_cg uuid;
    v_payee_cg uuid;
    v_giver_row uuid;
    v_recv_row uuid;
BEGIN
    SELECT parent_trade_id
    INTO v_parent
    FROM campaign_trades
    WHERE id = p_trade_id;
    IF NOT FOUND THEN
        RETURN 'not_found';
    END IF;

    v_root := COALESCE(v_parent, p_trade_id);

    PERFORM 1
    FROM campaign_trades
    WHERE id = v_root
       OR id = p_trade_id
       OR (parent_trade_id = v_root AND status = 'open')
    ORDER BY id
    FOR UPDATE;

    SELECT campaign_id, proposer_gang_id, counterparty_gang_id, status, parent_trade_id
    INTO v_campaign_id, v_proposer, v_counterparty, v_status, v_parent
    FROM campaign_trades
    WHERE id = p_trade_id;
    IF NOT FOUND THEN
        RETURN 'not_found';
    END IF;
    v_root := COALESCE(v_parent, p_trade_id);
    IF v_status IS DISTINCT FROM 'open' THEN
        RETURN 'not_open';
    END IF;
    IF v_proposer IS NULL THEN
        RETURN 'invalid';
    END IF;

    IF v_parent IS NOT NULL THEN
        IF v_counterparty IS NULL THEN
            RETURN 'invalid';
        END IF;

        SELECT proposer_gang_id, counterparty_gang_id, status
        INTO v_listing_proposer, v_listing_counterparty, v_listing_status
        FROM campaign_trades
        WHERE id = v_parent;
        IF NOT FOUND THEN
            RETURN 'not_found';
        END IF;
        IF v_listing_status IS DISTINCT FROM 'open' THEN
            RETURN 'not_open';
        END IF;
        IF v_listing_proposer IS NULL THEN
            RETURN 'invalid';
        END IF;
        IF v_listing_counterparty IS NULL THEN
            IF v_counterparty IS DISTINCT FROM v_listing_proposer THEN
                RETURN 'invalid';
            END IF;
        ELSE
            IF v_proposer IS DISTINCT FROM v_listing_counterparty
               OR v_counterparty IS DISTINCT FROM v_listing_proposer THEN
                RETURN 'invalid';
            END IF;
        END IF;

        v_listing_has_goods := EXISTS (
            SELECT 1 FROM campaign_trade_items
            WHERE trade_id = v_parent AND kind IN ('captive', 'equipment', 'custom')
        );
        IF v_listing_has_goods THEN
            v_goods_trade_id := v_parent;
            v_pay_trade_id := p_trade_id;
        ELSE
            v_goods_trade_id := p_trade_id;
            v_pay_trade_id := v_parent;
        END IF;
    ELSE
        IF v_counterparty IS NULL THEN
            RETURN 'invalid';
        END IF;
        v_goods_trade_id := p_trade_id;
        v_pay_trade_id := p_trade_id;
    END IF;

    IF NOT (
        private.is_admin()
        OR private.is_gang_arb(v_counterparty)
        OR EXISTS (
            SELECT 1 FROM gangs g
            WHERE g.id = v_counterparty AND g.user_id = (SELECT auth.uid())
        )
    ) THEN
        RETURN 'not_authorized';
    END IF;

    SELECT giving_gang_id, amount
    INTO v_credit_giver, v_credit_amount
    FROM campaign_trade_items
    WHERE trade_id = v_pay_trade_id AND kind = 'credits';
    IF FOUND THEN
        IF v_credit_amount IS NULL OR v_credit_amount < 0 THEN
            RETURN 'invalid';
        END IF;
        v_has_credits := true;
        v_credit_payee := CASE
            WHEN v_credit_giver = v_proposer THEN v_counterparty
            ELSE v_proposer
        END;
        IF v_credit_payee IS NULL
            OR v_credit_giver IS DISTINCT FROM v_proposer
            AND v_credit_giver IS DISTINCT FROM v_counterparty THEN
            RETURN 'invalid';
        END IF;
    END IF;

    SELECT giving_gang_id, fighter_id
    INTO v_captor, v_fighter_id
    FROM campaign_trade_items
    WHERE trade_id = v_goods_trade_id AND kind = 'captive';
    IF FOUND AND v_fighter_id IS NOT NULL THEN
        v_has_captive := true;
    END IF;

    SELECT giving_gang_id, fighter_equipment_id
    INTO v_equip_giver, v_equip_id
    FROM campaign_trade_items
    WHERE trade_id = v_goods_trade_id AND kind = 'equipment';
    IF FOUND AND v_equip_id IS NOT NULL THEN
        v_has_equipment := true;
    END IF;

    v_has_custom := EXISTS (
        SELECT 1 FROM campaign_trade_items
        WHERE trade_id = v_goods_trade_id
          AND kind = 'custom'
          AND char_length(btrim(COALESCE(description, ''))) >= 1
    );

    IF NOT v_has_captive AND NOT v_has_equipment AND NOT v_has_custom THEN
        RETURN 'invalid';
    END IF;

    IF v_has_captive THEN
        v_receiver := CASE
            WHEN v_proposer = v_captor THEN v_counterparty
            ELSE v_proposer
        END;
        IF v_receiver IS NULL THEN
            RETURN 'invalid';
        END IF;

        SELECT captured, killed, enslaved, captured_by_gang_id, gang_id, fighter_name
        INTO v_captured, v_killed, v_enslaved, v_holder, v_original, v_fighter_name
        FROM fighters
        WHERE id = v_fighter_id
        FOR UPDATE;
        IF NOT FOUND
            OR NOT v_captured
            OR COALESCE(v_killed, false)
            OR COALESCE(v_enslaved, false)
            OR v_holder IS DISTINCT FROM v_captor THEN
            RETURN 'captive_unavailable';
        END IF;

        SELECT alignment INTO v_captor_alignment FROM gangs WHERE id = v_captor;
        SELECT alignment INTO v_receiver_alignment FROM gangs WHERE id = v_receiver;
        IF v_captor_alignment = 'Law Abiding'
            AND v_receiver_alignment = 'Outlaw'
            AND v_receiver IS DISTINCT FROM v_original THEN
            RETURN 'alignment_blocked';
        END IF;
    END IF;

    IF v_has_equipment THEN
        v_equip_receiver := CASE
            WHEN v_proposer = v_equip_giver THEN v_counterparty
            ELSE v_proposer
        END;
        IF v_equip_receiver IS NULL THEN
            RETURN 'invalid';
        END IF;

        SELECT
            gang_id,
            gang_stash,
            fighter_id,
            vehicle_id,
            granted_by_equipment_id,
            COALESCE(purchase_cost, 0)
        INTO
            v_equip_gang,
            v_equip_stash,
            v_equip_fighter,
            v_equip_vehicle,
            v_equip_granted,
            v_equip_cost
        FROM fighter_equipment
        WHERE id = v_equip_id
        FOR UPDATE;
        IF NOT FOUND
            OR v_equip_stash IS NOT TRUE
            OR v_equip_gang IS DISTINCT FROM v_equip_giver
            OR v_equip_fighter IS NOT NULL
            OR v_equip_vehicle IS NOT NULL
            OR v_equip_granted IS NOT NULL THEN
            RETURN 'equipment_unavailable';
        END IF;

        PERFORM 1 FROM fighter_equipment
        WHERE granted_by_equipment_id = v_equip_id
        FOR UPDATE;

        SELECT COALESCE(SUM(COALESCE(purchase_cost, 0)), 0)
        INTO v_child_cost
        FROM fighter_equipment
        WHERE granted_by_equipment_id = v_equip_id;
        v_stash_value := COALESCE(v_equip_cost, 0) + COALESCE(v_child_cost, 0);
    END IF;

    IF v_proposer < v_counterparty THEN
        v_low := v_proposer;
        v_high := v_counterparty;
    ELSE
        v_low := v_counterparty;
        v_high := v_proposer;
    END IF;
    PERFORM 1 FROM gangs WHERE id = v_low FOR UPDATE;
    PERFORM 1 FROM gangs WHERE id = v_high FOR UPDATE;

    IF v_has_credits AND v_credit_amount > 0 THEN
        UPDATE gangs
        SET credits = COALESCE(credits, 0) - v_credit_amount,
            wealth = GREATEST(0, COALESCE(wealth, 0) - v_credit_amount)
        WHERE id = v_credit_giver
          AND COALESCE(credits, 0) >= v_credit_amount;
        IF NOT FOUND THEN
            RETURN 'insufficient_credits';
        END IF;

        UPDATE gangs
        SET credits = COALESCE(credits, 0) + v_credit_amount,
            wealth = COALESCE(wealth, 0) + v_credit_amount
        WHERE id = v_credit_payee;
    END IF;

    FOR v_item IN
        SELECT giving_gang_id, amount
        FROM campaign_trade_items
        WHERE trade_id = v_pay_trade_id AND kind = 'reputation'
    LOOP
        IF v_item.amount IS NULL OR v_item.amount < 0 THEN
            RAISE EXCEPTION 'invalid';
        END IF;
        IF v_item.amount = 0 THEN
            CONTINUE;
        END IF;
        v_payee := CASE
            WHEN v_item.giving_gang_id = v_proposer THEN v_counterparty
            ELSE v_proposer
        END;
        IF v_payee IS NULL
            OR (
                v_item.giving_gang_id IS DISTINCT FROM v_proposer
                AND v_item.giving_gang_id IS DISTINCT FROM v_counterparty
            ) THEN
            RAISE EXCEPTION 'invalid';
        END IF;

        UPDATE gangs
        SET reputation = COALESCE(reputation, 0) - v_item.amount
        WHERE id = v_item.giving_gang_id
          AND COALESCE(reputation, 0) >= v_item.amount;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'insufficient_reputation';
        END IF;

        UPDATE gangs
        SET reputation = COALESCE(reputation, 0) + v_item.amount
        WHERE id = v_payee;
    END LOOP;

    FOR v_item IN
        SELECT giving_gang_id, amount, campaign_type_resource_id, campaign_resource_id
        FROM campaign_trade_items
        WHERE trade_id = v_pay_trade_id AND kind = 'campaign_resource'
    LOOP
        IF v_item.amount IS NULL OR v_item.amount < 0 THEN
            RAISE EXCEPTION 'invalid';
        END IF;
        IF v_item.amount = 0 THEN
            CONTINUE;
        END IF;
        IF num_nonnulls(v_item.campaign_type_resource_id, v_item.campaign_resource_id) IS DISTINCT FROM 1 THEN
            RAISE EXCEPTION 'invalid';
        END IF;
        v_payee := CASE
            WHEN v_item.giving_gang_id = v_proposer THEN v_counterparty
            ELSE v_proposer
        END;
        IF v_payee IS NULL
            OR (
                v_item.giving_gang_id IS DISTINCT FROM v_proposer
                AND v_item.giving_gang_id IS DISTINCT FROM v_counterparty
            ) THEN
            RAISE EXCEPTION 'invalid';
        END IF;

        SELECT id INTO v_payer_cg
        FROM campaign_gangs
        WHERE campaign_id = v_campaign_id
          AND gang_id = v_item.giving_gang_id
          AND status = 'ACCEPTED';
        IF NOT FOUND THEN
            RAISE EXCEPTION 'invalid';
        END IF;
        SELECT id INTO v_payee_cg
        FROM campaign_gangs
        WHERE campaign_id = v_campaign_id
          AND gang_id = v_payee
          AND status = 'ACCEPTED';
        IF NOT FOUND THEN
            RAISE EXCEPTION 'invalid';
        END IF;

        IF v_item.campaign_type_resource_id IS NOT NULL THEN
            INSERT INTO campaign_gang_resources (
                campaign_gang_id, campaign_type_resource_id, quantity
            ) VALUES (
                v_payee_cg, v_item.campaign_type_resource_id, 0
            )
            ON CONFLICT (campaign_gang_id, campaign_type_resource_id) DO NOTHING;
        ELSE
            INSERT INTO campaign_gang_resources (
                campaign_gang_id, campaign_resource_id, quantity
            ) VALUES (
                v_payee_cg, v_item.campaign_resource_id, 0
            )
            ON CONFLICT (campaign_gang_id, campaign_resource_id) DO NOTHING;
        END IF;

        SELECT id INTO v_giver_row
        FROM campaign_gang_resources
        WHERE campaign_gang_id = v_payer_cg
          AND campaign_type_resource_id IS NOT DISTINCT FROM v_item.campaign_type_resource_id
          AND campaign_resource_id IS NOT DISTINCT FROM v_item.campaign_resource_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'insufficient_resources';
        END IF;

        SELECT id INTO v_recv_row
        FROM campaign_gang_resources
        WHERE campaign_gang_id = v_payee_cg
          AND campaign_type_resource_id IS NOT DISTINCT FROM v_item.campaign_type_resource_id
          AND campaign_resource_id IS NOT DISTINCT FROM v_item.campaign_resource_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'invalid';
        END IF;

        IF v_giver_row < v_recv_row THEN
            PERFORM 1 FROM campaign_gang_resources WHERE id = v_giver_row FOR UPDATE;
            PERFORM 1 FROM campaign_gang_resources WHERE id = v_recv_row FOR UPDATE;
        ELSIF v_giver_row > v_recv_row THEN
            PERFORM 1 FROM campaign_gang_resources WHERE id = v_recv_row FOR UPDATE;
            PERFORM 1 FROM campaign_gang_resources WHERE id = v_giver_row FOR UPDATE;
        ELSE
            PERFORM 1 FROM campaign_gang_resources WHERE id = v_giver_row FOR UPDATE;
        END IF;

        UPDATE campaign_gang_resources
        SET quantity = quantity - v_item.amount,
            updated_at = now()
        WHERE id = v_giver_row
          AND quantity >= v_item.amount;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'insufficient_resources';
        END IF;

        UPDATE campaign_gang_resources
        SET quantity = quantity + v_item.amount,
            updated_at = now()
        WHERE id = v_recv_row;
    END LOOP;

    IF v_has_captive THEN
        IF v_receiver = v_original THEN
            UPDATE fighters
            SET captured = false,
                captured_by_gang_id = NULL,
                updated_at = now()
            WHERE id = v_fighter_id;

            DELETE FROM fighter_effects
            WHERE fighter_id = v_fighter_id
              AND effect_name = 'Captured';

            INSERT INTO gang_logs (gang_id, user_id, action_type, description, fighter_id)
            VALUES (
                v_original,
                (SELECT auth.uid()),
                'fighter_released',
                'Fighter "' || COALESCE(v_fighter_name, 'Unknown') || '" was released from captivity.',
                v_fighter_id
            );
        ELSE
            UPDATE fighters
            SET captured_by_gang_id = v_receiver,
                updated_at = now()
            WHERE id = v_fighter_id;
        END IF;
    END IF;

    IF v_has_equipment THEN
        IF v_stash_value > 0 THEN
            UPDATE gangs
            SET wealth = GREATEST(0, COALESCE(wealth, 0) - v_stash_value)
            WHERE id = v_equip_giver;

            UPDATE gangs
            SET wealth = COALESCE(wealth, 0) + v_stash_value
            WHERE id = v_equip_receiver;
        END IF;

        UPDATE fighter_equipment
        SET gang_id = v_equip_receiver,
            gang_stash = true,
            fighter_id = NULL,
            vehicle_id = NULL,
            updated_at = now()
        WHERE id = v_equip_id
           OR granted_by_equipment_id = v_equip_id;
    END IF;

    UPDATE campaign_trade_items
    SET locked = false,
        updated_at = now()
    WHERE locked
      AND trade_id IN (
          SELECT id FROM campaign_trades
          WHERE parent_trade_id = v_root
            AND id IS DISTINCT FROM p_trade_id
            AND status = 'open'
      );

    UPDATE campaign_trades
    SET status = 'declined',
        resolved_at = now(),
        updated_at = now()
    WHERE parent_trade_id = v_root
      AND id IS DISTINCT FROM p_trade_id
      AND status = 'open';

    UPDATE campaign_trades
    SET status = 'fulfilled',
        resolved_at = now(),
        updated_at = now()
    WHERE id IN (p_trade_id, v_root);

    UPDATE campaign_trade_items
    SET locked = false,
        updated_at = now()
    WHERE trade_id IN (p_trade_id, v_root) AND locked;

    RETURN 'ok';
EXCEPTION
    WHEN raise_exception THEN
        -- Rolls back every write in this function, including an earlier credit
        -- or reputation leg, then reports the outcome to the caller.
        IF SQLERRM IN (
            'invalid',
            'insufficient_credits',
            'insufficient_reputation',
            'insufficient_resources'
        ) THEN
            RETURN SQLERRM;
        END IF;
        RAISE;
END;
$$;


--
-- Name: add_fighter_injury(uuid, uuid, uuid, uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.add_fighter_injury(in_fighter_id uuid, in_injury_type_id uuid, in_user_id uuid, in_target_equipment_id uuid DEFAULT NULL::uuid, in_hatred_target_id uuid DEFAULT NULL::uuid) RETURNS TABLE(result json)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'auth', 'private'
    AS $$
DECLARE
    new_effect_id UUID;
    effect_type_record RECORD;
    modifier_record RECORD;
    v_is_admin BOOLEAN;
    v_user_has_access BOOLEAN;
    v_gang_id UUID;
    v_fighter_owner_id UUID;
    injury_count INTEGER;
    is_partially_deafened BOOLEAN;
    v_merged_tsd JSONB;
    v_hatred_target TEXT;
    v_target_name TEXT;
    v_target_colour TEXT;
    v_target_gang_id UUID;
    v_fighter_edition_id UUID;
    v_shares_campaign BOOLEAN;
BEGIN
    -- Set user context for is_admin check
    PERFORM set_config('request.jwt.claim.sub', in_user_id::text, true);

    -- Check if user is an admin
    SELECT private.is_admin() INTO v_is_admin;

    -- Get the gang_id and user_id for the fighter
    SELECT gang_id, user_id INTO v_gang_id, v_fighter_owner_id
    FROM fighters
    WHERE id = in_fighter_id;

    -- If not admin, check if user owns the gang OR is an arbitrator for a campaign containing the gang
    IF NOT v_is_admin THEN
        SELECT EXISTS (
            SELECT 1
            FROM gangs
            WHERE id = v_gang_id AND user_id = in_user_id
        ) OR EXISTS (
            SELECT 1
            FROM campaign_gangs cg
            WHERE cg.gang_id = v_gang_id AND cg.status = 'ACCEPTED' AND private.is_arb(cg.campaign_id)
        ) INTO v_user_has_access;

        IF NOT v_user_has_access THEN
            RAISE EXCEPTION 'User does not have permission to add effects to this fighter';
        END IF;
    END IF;

    -- Get the effect type details from fighter_effect_types
    SELECT * INTO effect_type_record
    FROM fighter_effect_types
    WHERE id = in_injury_type_id;

    -- Validate that the effect type exists
    IF effect_type_record.id IS NULL THEN
        RAISE EXCEPTION 'The provided fighter effect type ID does not exist';
    END IF;

    -- Validate the effect type's category. 'lasting damages' is here because an
    -- N26 vehicle IS a fighter: it has no `vehicles` row, so its damage must hang
    -- off fighter_effects.fighter_id (which this function writes) rather than
    -- vehicle_id (which add_vehicle_effect writes, for N23 vehicles).
    IF effect_type_record.fighter_effect_category_id NOT IN (
        SELECT id FROM fighter_effect_categories
        WHERE category_name IN ('injuries', 'rig-glitches', 'lasting damages')
    ) THEN
        RAISE EXCEPTION 'The provided fighter effect type is not an injury, rig glitch or lasting damage';
    END IF;

    -- Check if this is "Partially Deafened"
    is_partially_deafened := effect_type_record.effect_name = 'Partially Deafened';
    
    -- Base type_specific_data for the new effect row (template + optional Hatred (X) target)
    v_merged_tsd := COALESCE(effect_type_record.type_specific_data, '{}'::jsonb);

    v_hatred_target := effect_type_record.type_specific_data->>'hatred_target';

    -- Always optional: skirmish play has no opponent to name.
    IF in_hatred_target_id IS NOT NULL THEN
        IF v_hatred_target IS NULL THEN
            RAISE EXCEPTION 'This lasting injury does not take a Hatred target';
        END IF;

        -- Membership must be ACCEPTED, matching the permission check above: this
        -- function is SECURITY DEFINER and directly callable, so it is the
        -- enforcement boundary, not the UI's candidate list.
        IF v_hatred_target = 'gang' THEN
            IF in_hatred_target_id = v_gang_id THEN
                RAISE EXCEPTION 'Hatred target gang cannot be the fighter''s own gang';
            END IF;

            SELECT EXISTS (
                SELECT 1
                FROM campaign_gangs cg1
                INNER JOIN campaign_gangs cg2 ON cg1.campaign_id = cg2.campaign_id
                WHERE cg1.gang_id = v_gang_id
                  AND cg2.gang_id = in_hatred_target_id
                  AND cg1.status = 'ACCEPTED'
                  AND cg2.status = 'ACCEPTED'
            ) INTO v_shares_campaign;

            IF NOT COALESCE(v_shares_campaign, false) THEN
                RAISE EXCEPTION 'Hatred target gang must share a campaign with the fighter''s gang';
            END IF;

            SELECT g.name, g.gang_colour::text
            INTO STRICT v_target_name, v_target_colour
            FROM gangs g
            WHERE g.id = in_hatred_target_id;

        ELSIF v_hatred_target = 'gang_type' THEN
            -- Global catalog, so no campaign constraint (works in skirmish).
            -- Edition must match, or an N23 type could land on an N26 fighter.
            -- Official types only.
            SELECT COALESCE(gt.edition_id, cgt.edition_id)
            INTO v_fighter_edition_id
            FROM gangs g
            LEFT JOIN gang_types gt ON gt.id = g.gang_type_id
            LEFT JOIN custom_gang_types cgt ON cgt.id = g.custom_gang_type_id
            WHERE g.id = v_gang_id;

            SELECT gt.gang_type
            INTO v_target_name
            FROM gang_types gt
            WHERE gt.id = in_hatred_target_id
              AND gt.edition_id IS NOT DISTINCT FROM v_fighter_edition_id;

            IF v_target_name IS NULL THEN
                RAISE EXCEPTION 'Hatred target gang type does not exist in the fighter''s edition';
            END IF;

            v_target_colour := NULL;

        ELSIF v_hatred_target = 'fighter' THEN
            SELECT f.fighter_name, f.gang_id
            INTO v_target_name, v_target_gang_id
            FROM fighters f
            WHERE f.id = in_hatred_target_id;

            IF v_target_gang_id IS NULL THEN
                RAISE EXCEPTION 'Hatred target fighter does not exist';
            END IF;

            IF v_target_gang_id = v_gang_id THEN
                RAISE EXCEPTION 'Hatred target fighter cannot belong to the fighter''s own gang';
            END IF;

            SELECT EXISTS (
                SELECT 1
                FROM campaign_gangs cg1
                INNER JOIN campaign_gangs cg2 ON cg1.campaign_id = cg2.campaign_id
                WHERE cg1.gang_id = v_gang_id
                  AND cg2.gang_id = v_target_gang_id
                  AND cg1.status = 'ACCEPTED'
                  AND cg2.status = 'ACCEPTED'
            ) INTO v_shares_campaign;

            IF NOT COALESCE(v_shares_campaign, false) THEN
                RAISE EXCEPTION 'Hatred target fighter must belong to a gang sharing a campaign with the fighter''s gang';
            END IF;

            v_target_colour := NULL;

        ELSE
            RAISE EXCEPTION 'Unknown Hatred target kind: %', v_hatred_target;
        END IF;

        -- Denormalised snapshots; deliberately not kept in sync on rename.
        v_merged_tsd := v_merged_tsd || jsonb_build_object(
            'hatred_target_kind', v_hatred_target,
            'hatred_target_id', in_hatred_target_id::text,
            'hatred_target_name', v_target_name,
            'hatred_target_colour', v_target_colour
        );
    END IF;

    -- Count existing instances of this injury for the fighter
    SELECT COUNT(*) INTO injury_count
    FROM fighter_effects
    WHERE fighter_id = in_fighter_id
    AND fighter_effect_type_id = in_injury_type_id;

    -- Insert the new fighter effect with fighter owner's user_id
    INSERT INTO fighter_effects (
        fighter_id,
        fighter_effect_type_id,
        effect_name,
        type_specific_data,
        user_id,
        fighter_equipment_id
    )
    VALUES (
        in_fighter_id,
        in_injury_type_id,
        effect_type_record.effect_name,
        v_merged_tsd,
        v_fighter_owner_id,
        in_target_equipment_id
    )
    RETURNING id INTO new_effect_id;

    -- Create the modifiers associated with this effect type
    -- For "Partially Deafened", only add the leadership modifier if this isn't the first instance
    FOR modifier_record IN
        SELECT * FROM fighter_effect_type_modifiers
        WHERE fighter_effect_type_id = in_injury_type_id
    LOOP
        -- Skip leadership modifier for first instance of Partially Deafened
        IF NOT (is_partially_deafened AND injury_count = 0 AND modifier_record.stat_name = 'leadership') THEN
            INSERT INTO fighter_effect_modifiers (
                fighter_effect_id,
                stat_name,
                numeric_value
            )
            VALUES (
                new_effect_id,
                modifier_record.stat_name,
                modifier_record.default_numeric_value
            );
        END IF;
    END LOOP;

    -- Always new rows, as grantSkillsForEffects does: reusing a skill the
    -- fighter already has would let removing the injury delete it.
    -- fighter_effect_id cascades the skills away with the injury.
    INSERT INTO fighter_skills (
        fighter_id,
        skill_id,
        user_id,
        fighter_effect_id
    )
    SELECT in_fighter_id, granted.skill_id::UUID, v_fighter_owner_id, new_effect_id
    FROM jsonb_array_elements_text(effect_type_record.type_specific_data->'skill_ids') AS granted(skill_id);

    -- Return the newly created effect
    RETURN QUERY
    SELECT json_build_object(
        'id', fe.id,
        'created_at', fe.created_at,
        'fighter_id', fe.fighter_id,
        'user_id', fe.user_id,
        'effect_name', fe.effect_name,
        'effect_type', (
            SELECT json_build_object(
                'id', fet.id,
                'effect_name', fet.effect_name,
                'category', (
                    SELECT json_build_object(
                        'id', fec.id,
                        'category_name', fec.category_name
                    )
                    FROM fighter_effect_categories fec
                    WHERE fec.id = fet.fighter_effect_category_id
                )
            )
            FROM fighter_effect_types fet
            WHERE fet.id = fe.fighter_effect_type_id
        ),
        'type_specific_data', fe.type_specific_data,
        'modifiers', (
            SELECT json_agg(
                json_build_object(
                    'id', fem.id,
                    'stat_name', fem.stat_name,
                    'numeric_value', fem.numeric_value
                )
            )
            FROM fighter_effect_modifiers fem
            WHERE fem.fighter_effect_id = fe.id
        ),
        'related_skills', (
            SELECT COALESCE(json_agg(
                json_build_object(
                    'fighter_skill_id', fs.id,
                    'skill_id', fs.skill_id
                )
            ), '[]'::json)
            FROM fighter_skills fs
            WHERE fs.fighter_effect_id = fe.id
        )
    ) as result
    FROM fighter_effects fe
    WHERE fe.id = new_effect_id;
END;
$$;


--
-- Name: add_vehicle_effect(uuid, uuid, uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.add_vehicle_effect(in_vehicle_id uuid, in_fighter_effect_type_id uuid, in_user_id uuid, in_fighter_effect_category_id uuid DEFAULT NULL::uuid) RETURNS json
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'auth', 'private'
    AS $$
DECLARE
    new_effect_id UUID;
    effect_type_record RECORD;
    modifier_record RECORD;
    v_is_admin BOOLEAN;
    v_user_has_access BOOLEAN;
    v_gang_id UUID;
    v_gang_owner_id UUID;
    v_category_id UUID;
BEGIN
    -- Validate inputs
    IF in_vehicle_id IS NULL THEN
        RAISE EXCEPTION 'vehicle_id must be provided';
    END IF;
    IF in_fighter_effect_type_id IS NULL THEN
        RAISE EXCEPTION 'fighter_effect_type_id must be provided';
    END IF;
    IF in_user_id IS NULL THEN
        RAISE EXCEPTION 'user_id must be provided';
    END IF;

    -- Set user context for is_admin check
    PERFORM set_config('request.jwt.claim.sub', in_user_id::text, true);

    -- Admin check
    SELECT private.is_admin() INTO v_is_admin;

    -- Authorize via vehicle.gang_id and get gang owner's user_id
    SELECT v.gang_id, g.user_id INTO v_gang_id, v_gang_owner_id
    FROM vehicles v
    JOIN gangs g ON v.gang_id = g.id
    WHERE v.id = in_vehicle_id;

    IF v_gang_id IS NULL THEN
        RAISE EXCEPTION 'Vehicle not found';
    END IF;

    IF NOT v_is_admin THEN
        SELECT EXISTS (
            SELECT 1 FROM gangs WHERE id = v_gang_id AND user_id = in_user_id
        ) OR EXISTS (
            SELECT 1
            FROM campaign_gangs cg
            WHERE cg.gang_id = v_gang_id AND cg.status = 'ACCEPTED' AND private.is_arb(cg.campaign_id)
        ) INTO v_user_has_access;

        IF NOT v_user_has_access THEN
            RAISE EXCEPTION 'User does not have permission to add effects to this vehicle';
        END IF;
    END IF;

    -- Get effect type
    SELECT * INTO effect_type_record
    FROM fighter_effect_types
    WHERE id = in_fighter_effect_type_id;

    IF effect_type_record.id IS NULL THEN
        RAISE EXCEPTION 'The provided fighter effect type ID does not exist';
    END IF;

    -- Determine category
    IF in_fighter_effect_category_id IS NULL THEN
        v_category_id := effect_type_record.fighter_effect_category_id;
    ELSE
        v_category_id := in_fighter_effect_category_id;
        IF effect_type_record.fighter_effect_category_id != v_category_id THEN
            RAISE EXCEPTION 'The provided fighter effect type does not belong to the specified category';
        END IF;
    END IF;

    -- Insert effect linked only to vehicle_id (fighter_id = NULL) with gang owner's user_id
    INSERT INTO fighter_effects (
        fighter_id,
        fighter_effect_type_id,
        effect_name,
        type_specific_data,
        user_id,
        vehicle_id
    )
    VALUES (
        NULL,
        in_fighter_effect_type_id,
        effect_type_record.effect_name,
        effect_type_record.type_specific_data,
        v_gang_owner_id,
        in_vehicle_id
    )
    RETURNING id INTO new_effect_id;

    -- Insert default modifiers
    FOR modifier_record IN
        SELECT * FROM fighter_effect_type_modifiers
        WHERE fighter_effect_type_id = in_fighter_effect_type_id
    LOOP
        INSERT INTO fighter_effect_modifiers (
            fighter_effect_id,
            stat_name,
            numeric_value
        )
        VALUES (
            new_effect_id,
            modifier_record.stat_name,
            modifier_record.default_numeric_value
        );
    END LOOP;

    -- Return created effect
    RETURN (
      SELECT json_build_object(
        'id', fe.id,
        'created_at', fe.created_at,
        'fighter_id', fe.fighter_id,   -- will be null
        'vehicle_id', fe.vehicle_id,
        'user_id', fe.user_id,
        'effect_name', fe.effect_name,
        'effect_type', (
            SELECT json_build_object(
                'id', fet.id,
                'effect_name', fet.effect_name,
                'category', (
                    SELECT json_build_object(
                        'id', fec.id,
                        'category_name', fec.category_name
                    )
                    FROM fighter_effect_categories fec
                    WHERE fec.id = fet.fighter_effect_category_id
                )
            )
            FROM fighter_effect_types fet
            WHERE fet.id = fe.fighter_effect_type_id
        ),
        'type_specific_data', fe.type_specific_data,
        'fighter_effect_modifiers', (
            SELECT json_agg(
                json_build_object(
                    'id', fem.id,
                    'stat_name', fem.stat_name,
                    'numeric_value', fem.numeric_value
                )
            )
            FROM fighter_effect_modifiers fem
            WHERE fem.fighter_effect_id = fe.id
        )
      )
      FROM fighter_effects fe
      WHERE fe.id = new_effect_id
    );
END;
$$;


--
-- Name: check_permission(uuid, uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.check_permission(p_user_id uuid, p_campaign_id uuid DEFAULT NULL::uuid, p_gang_id uuid DEFAULT NULL::uuid) RETURNS json
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_is_admin BOOLEAN := FALSE;
  v_campaign_role TEXT := NULL;
BEGIN
  SELECT (user_role = 'admin') INTO v_is_admin
  FROM profiles
  WHERE id = p_user_id;

  v_is_admin := COALESCE(v_is_admin, FALSE);

  IF p_campaign_id IS NOT NULL THEN
    SELECT
      CASE
        WHEN bool_or(cm.role = 'OWNER') THEN 'OWNER'
        WHEN bool_or(cm.role = 'ARBITRATOR') THEN 'ARBITRATOR'
        WHEN bool_or(cm.role = 'MEMBER') THEN 'MEMBER'
        ELSE NULL
      END INTO v_campaign_role
    FROM campaign_members cm
    WHERE cm.campaign_id = p_campaign_id
      AND cm.user_id = p_user_id;

  ELSIF p_gang_id IS NOT NULL THEN
    SELECT
      CASE
        WHEN bool_or(cm.role = 'OWNER') THEN 'OWNER'
        WHEN bool_or(cm.role = 'ARBITRATOR') THEN 'ARBITRATOR'
        WHEN bool_or(cm.role = 'MEMBER') THEN 'MEMBER'
        ELSE NULL
      END INTO v_campaign_role
    FROM campaign_gangs cg
    INNER JOIN campaign_members cm ON cm.campaign_id = cg.campaign_id AND cm.user_id = p_user_id
    WHERE cg.gang_id = p_gang_id
      AND cg.status = 'ACCEPTED';
  END IF;

  RETURN json_build_object(
    'is_admin', v_is_admin,
    'campaign_role', v_campaign_role
  );
END;
$$;


--
-- Name: FUNCTION check_permission(p_user_id uuid, p_campaign_id uuid, p_gang_id uuid); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.check_permission(p_user_id uuid, p_campaign_id uuid, p_gang_id uuid) IS 'Returns { is_admin, campaign_role } for a user. Accepts campaign_id directly or resolves it from gang_id via campaign_gangs. Used for all app-level permission checks.';


SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: email_deliveries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.email_deliveries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    notification_id uuid NOT NULL,
    user_id uuid NOT NULL,
    status text DEFAULT 'pending'::text NOT NULL,
    provider text,
    provider_message_id text,
    attempts integer DEFAULT 0 NOT NULL,
    last_error text,
    next_attempt_at timestamp with time zone DEFAULT now() NOT NULL,
    locked_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    sent_at timestamp with time zone,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    CONSTRAINT email_deliveries_status_check CHECK ((status = ANY (ARRAY['pending'::text, 'processing'::text, 'sent'::text, 'skipped'::text, 'failed'::text, 'abandoned'::text])))
);


--
-- Name: claim_email_deliveries(integer); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.claim_email_deliveries(batch_size integer DEFAULT 25) RETURNS SETOF public.email_deliveries
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
   RETURN QUERY
   WITH due AS (
      SELECT id
      FROM email_deliveries
      WHERE status = 'pending'
         OR (status = 'failed' AND attempts < 5 AND next_attempt_at <= now())
         OR (status = 'processing' AND locked_at < now() - interval '10 minutes')
      ORDER BY created_at
      FOR UPDATE SKIP LOCKED
      LIMIT batch_size
   )
   UPDATE email_deliveries d
      SET status = 'processing',
          attempts = d.attempts + 1,
          locked_at = now(),
          updated_at = now()
     FROM due
    WHERE d.id = due.id
   RETURNING d.*;
END;
$$;


--
-- Name: copy_custom_collection(uuid, text); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.copy_custom_collection(p_collection_id uuid, p_name text DEFAULT NULL::text) RETURNS uuid
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
DECLARE
  v_user uuid := auth.uid();
  v_new_collection uuid := gen_random_uuid();
  v_items jsonb;
  v_new_items jsonb;
  v_name text;
  v_description text;
  v_edition uuid;
  v_before bigint;
  v_after bigint;
  -- closure id-sets
  v_eq uuid[] := '{}';   -- custom_equipment
  v_st uuid[] := '{}';   -- custom_skill_types
  v_sk uuid[] := '{}';   -- custom_skills
  v_gt uuid[] := '{}';   -- custom_gang_types
  v_ft uuid[] := '{}';   -- custom_fighter_types
  v_tp uuid[] := '{}';   -- custom_trading_posts
  -- old(text) -> new(text) id maps
  v_map_eq jsonb;
  v_map_st jsonb;
  v_map_sk jsonb;
  v_map_gt jsonb;
  v_map_ft jsonb;
  v_map_tp jsonb;
  v_map_tpe jsonb;       -- custom_trading_post_equipment
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;

  SELECT p.items, p.name, p.description, p.edition_id
    INTO v_items, v_name, v_description, v_edition
  FROM public.custom_collections p
  WHERE p.id = p_collection_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Collection not found';
  END IF;

  -- Seed closure id-sets from the collection's items jsonb.
  v_eq := COALESCE((SELECT array_agg(x.id) FROM jsonb_to_recordset(v_items) AS x(type text, id uuid)
                    WHERE x.type = 'equipment' AND x.id IS NOT NULL), '{}');
  v_ft := COALESCE((SELECT array_agg(x.id) FROM jsonb_to_recordset(v_items) AS x(type text, id uuid)
                    WHERE x.type = 'fighter_type' AND x.id IS NOT NULL), '{}');
  v_gt := COALESCE((SELECT array_agg(x.id) FROM jsonb_to_recordset(v_items) AS x(type text, id uuid)
                    WHERE x.type = 'gang_type' AND x.id IS NOT NULL), '{}');
  v_sk := COALESCE((SELECT array_agg(x.id) FROM jsonb_to_recordset(v_items) AS x(type text, id uuid)
                    WHERE x.type = 'skill' AND x.id IS NOT NULL), '{}');
  v_tp := COALESCE((SELECT array_agg(x.id) FROM jsonb_to_recordset(v_items) AS x(type text, id uuid)
                    WHERE x.type = 'trading_post' AND x.id IS NOT NULL), '{}');

  -- Transitive closure: pull in every custom item referenced by collected items so
  -- the copy is self-contained. Loop until no new ids are discovered.
  LOOP
    v_before := cardinality(v_eq) + cardinality(v_st) + cardinality(v_sk)
              + cardinality(v_gt) + cardinality(v_ft) + cardinality(v_tp);

    -- fighter types belonging to in-scope gang types, as their author defined them.
    -- Scoped to the owner: SELECT RLS here is USING (true), so an unscoped pull also
    -- clones fighters other users attached to the same gang type.
    v_ft := ARRAY(SELECT DISTINCT f FROM (
              SELECT unnest(v_ft) AS f
              UNION SELECT cft.id FROM public.custom_fighter_types cft
                    JOIN public.custom_gang_types cgt ON cgt.id = cft.custom_gang_type_id
                    WHERE cft.custom_gang_type_id = ANY(v_gt) AND cft.user_id = cgt.user_id
            ) s WHERE f IS NOT NULL);

    -- gang types referenced by in-scope fighter types and trading posts
    v_gt := ARRAY(SELECT DISTINCT g FROM (
              SELECT unnest(v_gt) AS g
              UNION SELECT cft.custom_gang_type_id FROM public.custom_fighter_types cft
                    WHERE cft.id = ANY(v_ft) AND cft.custom_gang_type_id IS NOT NULL
              UNION SELECT a.custom_gang_type_id FROM public.custom_trading_post_availability a
                    JOIN public.custom_trading_post_equipment te ON te.id = a.custom_trading_post_equipment_id
                    WHERE te.custom_trading_post_id = ANY(v_tp) AND a.custom_gang_type_id IS NOT NULL
              UNION SELECT pr.custom_gang_type_id FROM public.custom_trading_post_pricing pr
                    JOIN public.custom_trading_post_equipment te ON te.id = pr.custom_trading_post_equipment_id
                    WHERE te.custom_trading_post_id = ANY(v_tp) AND pr.custom_gang_type_id IS NOT NULL
            ) s WHERE g IS NOT NULL);

    -- skill types referenced by in-scope fighter skill access and skills
    v_st := ARRAY(SELECT DISTINCT t FROM (
              SELECT unnest(v_st) AS t
              UNION SELECT sa.custom_skill_type_id FROM public.fighter_type_skill_access sa
                    WHERE sa.custom_fighter_type_id = ANY(v_ft) AND sa.custom_skill_type_id IS NOT NULL
              UNION SELECT cs.custom_skill_type_id FROM public.custom_skills cs
                    WHERE cs.id = ANY(v_sk) AND cs.custom_skill_type_id IS NOT NULL
            ) s WHERE t IS NOT NULL);

    -- all skills belonging to in-scope skill types, as their author defined them.
    -- Owner-scoped for the same reason as the fighter closure above.
    v_sk := ARRAY(SELECT DISTINCT k FROM (
              SELECT unnest(v_sk) AS k
              UNION SELECT cs.id FROM public.custom_skills cs
                    JOIN public.custom_skill_types cst ON cst.id = cs.custom_skill_type_id
                    WHERE cs.custom_skill_type_id = ANY(v_st) AND cs.user_id = cst.user_id
            ) s WHERE k IS NOT NULL);

    -- equipment referenced by fighter defaults / fighter equipment / trading posts
    v_eq := ARRAY(SELECT DISTINCT e FROM (
              SELECT unnest(v_eq) AS e
              UNION SELECT fd.custom_equipment_id FROM public.fighter_defaults fd
                    WHERE fd.custom_fighter_type_id = ANY(v_ft) AND fd.custom_equipment_id IS NOT NULL
              UNION SELECT fe.custom_equipment_id FROM public.custom_fighter_type_equipment fe
                    WHERE fe.custom_fighter_type_id = ANY(v_ft) AND fe.custom_equipment_id IS NOT NULL
              UNION SELECT te.custom_equipment_id FROM public.custom_trading_post_equipment te
                    WHERE te.custom_trading_post_id = ANY(v_tp) AND te.custom_equipment_id IS NOT NULL
            ) s WHERE e IS NOT NULL);

    v_after := cardinality(v_eq) + cardinality(v_st) + cardinality(v_sk)
             + cardinality(v_gt) + cardinality(v_ft) + cardinality(v_tp);

    EXIT WHEN v_after = v_before;
  END LOOP;

  -- Build old->new id maps (pre-generate new ids).
  v_map_st  := COALESCE((SELECT jsonb_object_agg(u::text, gen_random_uuid()::text) FROM unnest(v_st) u), '{}'::jsonb);
  v_map_sk  := COALESCE((SELECT jsonb_object_agg(u::text, gen_random_uuid()::text) FROM unnest(v_sk) u), '{}'::jsonb);
  v_map_eq  := COALESCE((SELECT jsonb_object_agg(u::text, gen_random_uuid()::text) FROM unnest(v_eq) u), '{}'::jsonb);
  v_map_gt  := COALESCE((SELECT jsonb_object_agg(u::text, gen_random_uuid()::text) FROM unnest(v_gt) u), '{}'::jsonb);
  v_map_ft  := COALESCE((SELECT jsonb_object_agg(u::text, gen_random_uuid()::text) FROM unnest(v_ft) u), '{}'::jsonb);
  v_map_tp  := COALESCE((SELECT jsonb_object_agg(u::text, gen_random_uuid()::text) FROM unnest(v_tp) u), '{}'::jsonb);
  v_map_tpe := COALESCE((SELECT jsonb_object_agg(te.id::text, gen_random_uuid()::text)
                         FROM public.custom_trading_post_equipment te
                         WHERE te.custom_trading_post_id = ANY(v_tp)), '{}'::jsonb);

  -- Clone in topological order. Custom FKs remapped via maps; standard/global FKs kept.

  INSERT INTO public.custom_skill_types (id, created_at, user_id, name, edition_id)
  SELECT (v_map_st ->> st.id::text)::uuid, now(), v_user, st.name, st.edition_id
  FROM public.custom_skill_types st WHERE st.id = ANY(v_st);

  INSERT INTO public.custom_skills (id, created_at, user_id, skill_name, skill_type_id, custom_skill_type_id, description)
  SELECT (v_map_sk ->> cs.id::text)::uuid, now(), v_user, cs.skill_name, cs.skill_type_id,
         (v_map_st ->> cs.custom_skill_type_id::text)::uuid, cs.description
  FROM public.custom_skills cs WHERE cs.id = ANY(v_sk);

  INSERT INTO public.custom_equipment (id, created_at, user_id, equipment_name, availability, cost, variant,
                                       equipment_category, equipment_category_id, equipment_type, is_editable,
                                       is_consumable, description, edition_id)
  SELECT (v_map_eq ->> ce.id::text)::uuid, now(), v_user, ce.equipment_name, ce.availability, ce.cost, ce.variant,
         ce.equipment_category, ce.equipment_category_id, ce.equipment_type, true,
         ce.is_consumable, ce.description, ce.edition_id
  FROM public.custom_equipment ce WHERE ce.id = ANY(v_eq);

  INSERT INTO public.custom_weapon_profiles (id, custom_equipment_id, created_at, profile_name, range_short,
                                             range_long, acc_short, acc_long, strength, ap, damage, lethality,
                                             ammo, traits, weapon_group_id, sort_order, user_id)
  SELECT gen_random_uuid(), (v_map_eq ->> wp.custom_equipment_id::text)::uuid, now(), wp.profile_name, wp.range_short,
         wp.range_long, wp.acc_short, wp.acc_long, wp.strength, wp.ap, wp.damage, wp.lethality,
         wp.ammo, wp.traits, (v_map_eq ->> wp.weapon_group_id::text)::uuid, wp.sort_order, v_user
  FROM public.custom_weapon_profiles wp WHERE wp.custom_equipment_id = ANY(v_eq);

  INSERT INTO public.custom_gang_types (id, created_at, user_id, gang_type, alignment, trading_post_type_id,
                                        description, edition_id)
  SELECT (v_map_gt ->> gt.id::text)::uuid, now(), v_user, gt.gang_type, gt.alignment, gt.trading_post_type_id,
         gt.description, gt.edition_id
  FROM public.custom_gang_types gt WHERE gt.id = ANY(v_gt);

  INSERT INTO public.custom_fighter_types (id, created_at, user_id, fighter_type, gang_type, cost, movement,
                                           weapon_skill, ballistic_skill, strength, toughness, wounds, initiative,
                                           attacks, leadership, cool, willpower, intelligence, gang_type_id,
                                           special_rules, free_skill,
                                           fighter_subtypes, custom_gang_type_id, description, edition_id, save,
                                           starting_xp, is_vehicle)
  SELECT (v_map_ft ->> cft.id::text)::uuid, now(), v_user, cft.fighter_type, cft.gang_type, cft.cost, cft.movement,
         cft.weapon_skill, cft.ballistic_skill, cft.strength, cft.toughness, cft.wounds, cft.initiative,
         cft.attacks, cft.leadership, cft.cool, cft.willpower, cft.intelligence, cft.gang_type_id,
         cft.special_rules, cft.free_skill,
         cft.fighter_subtypes, (v_map_gt ->> cft.custom_gang_type_id::text)::uuid, cft.description, cft.edition_id,
         cft.save, cft.starting_xp, cft.is_vehicle
  FROM public.custom_fighter_types cft WHERE cft.id = ANY(v_ft);

  INSERT INTO public.fighter_type_skill_access (id, fighter_type_id, skill_type_id, access_level,
                                                custom_fighter_type_id, custom_skill_type_id)
  SELECT gen_random_uuid(), sa.fighter_type_id, sa.skill_type_id, sa.access_level,
         (v_map_ft ->> sa.custom_fighter_type_id::text)::uuid, (v_map_st ->> sa.custom_skill_type_id::text)::uuid
  FROM public.fighter_type_skill_access sa WHERE sa.custom_fighter_type_id = ANY(v_ft);

  INSERT INTO public.fighter_defaults (id, created_at, fighter_type_id, equipment_id, skill_id,
                                       custom_fighter_type_id, custom_equipment_id)
  SELECT gen_random_uuid(), now(), fd.fighter_type_id, fd.equipment_id, fd.skill_id,
         (v_map_ft ->> fd.custom_fighter_type_id::text)::uuid, (v_map_eq ->> fd.custom_equipment_id::text)::uuid
  FROM public.fighter_defaults fd WHERE fd.custom_fighter_type_id = ANY(v_ft);

  INSERT INTO public.custom_fighter_type_equipment (id, created_at, user_id, equipment_id, custom_equipment_id,
                                                    custom_fighter_type_id)
  SELECT gen_random_uuid(), now(), v_user, fe.equipment_id, (v_map_eq ->> fe.custom_equipment_id::text)::uuid,
         (v_map_ft ->> fe.custom_fighter_type_id::text)::uuid
  FROM public.custom_fighter_type_equipment fe WHERE fe.custom_fighter_type_id = ANY(v_ft);

  INSERT INTO public.custom_trading_posts (id, created_at, user_id, custom_trading_post_name, description, edition_id)
  SELECT (v_map_tp ->> tp.id::text)::uuid, now(), v_user, tp.custom_trading_post_name, tp.description, tp.edition_id
  FROM public.custom_trading_posts tp WHERE tp.id = ANY(v_tp);

  INSERT INTO public.custom_trading_post_equipment (id, created_at, user_id, custom_trading_post_id, equipment_id,
                                                    custom_equipment_id, cost_override, availability_override,
                                                    sort_order, cost_type_resource_id, cost_campaign_resource_id,
                                                    cost_reputation, cost_resource_amount, banned)
  SELECT (v_map_tpe ->> te.id::text)::uuid, now(), v_user, (v_map_tp ->> te.custom_trading_post_id::text)::uuid,
         te.equipment_id, (v_map_eq ->> te.custom_equipment_id::text)::uuid, te.cost_override, te.availability_override,
         te.sort_order, te.cost_type_resource_id, te.cost_campaign_resource_id,
         te.cost_reputation, te.cost_resource_amount, te.banned
  FROM public.custom_trading_post_equipment te WHERE te.custom_trading_post_id = ANY(v_tp);

  INSERT INTO public.custom_trading_post_availability (id, created_at, user_id, custom_trading_post_equipment_id,
                                                       gang_type_id, custom_gang_type_id, gang_origin_id,
                                                       gang_subtype_id, campaign_type_allegiance_id, alignment,
                                                       availability)
  SELECT gen_random_uuid(), now(), v_user, (v_map_tpe ->> a.custom_trading_post_equipment_id::text)::uuid,
         a.gang_type_id, (v_map_gt ->> a.custom_gang_type_id::text)::uuid, a.gang_origin_id,
         a.gang_subtype_id, a.campaign_type_allegiance_id, a.alignment, a.availability
  FROM public.custom_trading_post_availability a
  WHERE (v_map_tpe ? a.custom_trading_post_equipment_id::text);

  INSERT INTO public.custom_trading_post_pricing (id, created_at, user_id, custom_trading_post_equipment_id,
                                                  gang_type_id, custom_gang_type_id, gang_origin_id,
                                                  fighter_type_id, adjusted_cost)
  SELECT gen_random_uuid(), now(), v_user, (v_map_tpe ->> pr.custom_trading_post_equipment_id::text)::uuid,
         pr.gang_type_id, (v_map_gt ->> pr.custom_gang_type_id::text)::uuid, pr.gang_origin_id,
         pr.fighter_type_id, pr.adjusted_cost
  FROM public.custom_trading_post_pricing pr
  WHERE (v_map_tpe ? pr.custom_trading_post_equipment_id::text);

  -- Build the new collection's items, remapping each entry's id; drop unresolved entries.
  v_new_items := COALESCE((
    SELECT jsonb_agg(jsonb_build_object('type', x.type, 'id', mapped.nid))
    FROM jsonb_to_recordset(v_items) AS x(type text, id uuid)
    CROSS JOIN LATERAL (
      SELECT CASE x.type
        WHEN 'equipment'    THEN v_map_eq ->> x.id::text
        WHEN 'fighter_type' THEN v_map_ft ->> x.id::text
        WHEN 'gang_type'    THEN v_map_gt ->> x.id::text
        WHEN 'skill'        THEN v_map_sk ->> x.id::text
        WHEN 'trading_post' THEN v_map_tp ->> x.id::text
      END AS nid
    ) mapped
    WHERE mapped.nid IS NOT NULL
  ), '[]'::jsonb);

  INSERT INTO public.custom_collections (id, created_at, user_id, name, description, items, edition_id)
  VALUES (v_new_collection, now(), v_user, COALESCE(p_name, v_name), v_description, v_new_items, v_edition);
  RETURN v_new_collection;
END;
$$;


--
-- Name: forum_threads; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.forum_threads (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    number bigint NOT NULL,
    category_id uuid NOT NULL,
    title text NOT NULL,
    author_id uuid,
    is_pinned boolean DEFAULT false NOT NULL,
    is_locked boolean DEFAULT false NOT NULL,
    post_count integer DEFAULT 0 NOT NULL,
    last_post_at timestamp with time zone DEFAULT now() NOT NULL,
    last_post_author_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    updated_by uuid,
    article_published_at timestamp with time zone,
    imported_author_id uuid,
    CONSTRAINT forum_threads_title_length CHECK (((char_length(btrim(title)) >= 1) AND (char_length(btrim(title)) <= 150)))
);


--
-- Name: COLUMN forum_threads.number; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.forum_threads.number IS 'Short public id for URLs: /forum/<category slug>/<number>-<title slug>.';


--
-- Name: COLUMN forum_threads.post_count; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.forum_threads.post_count IS 'Posts in the thread, the opening post included. Replies = post_count - 1.';


--
-- Name: COLUMN forum_threads.article_published_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.forum_threads.article_published_at IS 'When a moderator published the thread as an article; NULL when it is not one. Articles are listed newest first by it.';


--
-- Name: create_forum_thread(uuid, text, text, uuid[], jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.create_forum_thread(p_category_id uuid, p_title text, p_content text, p_tag_ids uuid[] DEFAULT '{}'::uuid[], p_poll jsonb DEFAULT NULL::jsonb) RETURNS public.forum_threads
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
DECLARE
  thread forum_threads%ROWTYPE;
BEGIN
  INSERT INTO forum_threads (category_id, title, author_id)
  VALUES (p_category_id, p_title, auth.uid())
  RETURNING * INTO thread;

  INSERT INTO forum_posts (thread_id, author_id, content, poll)
  VALUES (thread.id, auth.uid(), p_content, p_poll);

  PERFORM set_forum_thread_tags(thread.id, p_tag_ids);

  RETURN thread;
END;
$$;


--
-- Name: create_notification_send(uuid, text, uuid, text, integer, text, uuid[], timestamp with time zone); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.create_notification_send(p_sender_id uuid, p_type text, p_campaign_id uuid, p_text text, p_expires_in_days integer, p_audience text, p_receiver_ids uuid[], p_logged_in_since timestamp with time zone DEFAULT NULL::timestamp with time zone) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_receiver_ids uuid[];
  v_sample uuid[];
  v_expires_at timestamptz;
  v_send_id uuid;
  v_link text;
  v_today_start timestamptz;
BEGIN
  IF p_expires_in_days IS NULL OR p_expires_in_days < 1 OR p_expires_in_days > 365 THEN
    RAISE EXCEPTION 'expires_in_days must be between 1 and 365';
  END IF;

  IF p_text IS NULL OR btrim(p_text) = '' THEN
    RAISE EXCEPTION 'message text is required';
  END IF;

  -- Same visible-text cap as NOTIFICATION_BROADCAST_MAX_LENGTH in utils/notifications.ts.
  IF char_length(regexp_replace(p_text, '<[^>]*>', '', 'g')) > 1000 THEN
    RAISE EXCEPTION 'message must be at most 1000 characters';
  END IF;

  IF p_audience NOT IN ('all', 'selected') THEN
    RAISE EXCEPTION 'audience must be all or selected';
  END IF;

  IF p_type NOT IN ('mm_announcement', 'mm_staff_message', 'campaign_message') THEN
    RAISE EXCEPTION 'unsupported notification type';
  END IF;

  IF p_type = 'campaign_message' THEN
    IF p_campaign_id IS NULL THEN
      RAISE EXCEPTION 'campaign_id is required';
    END IF;
  ELSIF p_campaign_id IS NOT NULL THEN
    RAISE EXCEPTION 'campaign_id must be null';
  END IF;

  v_link := CASE
    WHEN p_type = 'campaign_message' THEN '/campaigns/' || p_campaign_id::text
  END;

  IF p_logged_in_since IS NOT NULL
     AND (p_type = 'campaign_message' OR p_audience = 'selected') THEN
    RAISE EXCEPTION 'logged_in_since only applies to all-user sends';
  END IF;

  IF p_audience = 'all' AND p_type = 'campaign_message' THEN
    SELECT COALESCE(array_agg(DISTINCT cm.user_id), '{}'::uuid[])
    INTO v_receiver_ids
    FROM public.campaign_members cm
    WHERE cm.campaign_id = p_campaign_id
      AND cm.user_id IS NOT NULL;
  ELSIF p_audience = 'all' THEN
    -- Null keeps every profile. Otherwise keep a login or a session refresh at or
    -- after the cutoff. refreshed_at has no time zone and is stored as UTC.
    SELECT COALESCE(array_agg(p.id), '{}'::uuid[])
    INTO v_receiver_ids
    FROM public.profiles p
    JOIN auth.users u ON u.id = p.id
    WHERE p_logged_in_since IS NULL
       OR u.last_sign_in_at >= p_logged_in_since
       OR EXISTS (
         SELECT 1
         FROM auth.sessions s
         WHERE s.user_id = u.id
           AND (s.refreshed_at AT TIME ZONE 'UTC') >= p_logged_in_since
       );
  ELSE
    SELECT COALESCE(array_agg(DISTINCT receiver.receiver_id), '{}'::uuid[])
    INTO v_receiver_ids
    FROM unnest(COALESCE(p_receiver_ids, '{}')) AS receiver(receiver_id)
    WHERE receiver.receiver_id IS NOT NULL;
  END IF;

  IF v_receiver_ids IS NULL OR cardinality(v_receiver_ids) = 0 THEN
    RAISE EXCEPTION 'no recipients';
  END IF;

  IF p_type = 'campaign_message' AND p_audience = 'selected' THEN
    IF EXISTS (
      SELECT 1
      FROM unnest(v_receiver_ids) AS receiver(receiver_id)
      WHERE NOT EXISTS (
        SELECT 1
        FROM public.campaign_members cm
        WHERE cm.campaign_id = p_campaign_id
          AND cm.user_id = receiver.receiver_id
      )
    ) THEN
      RAISE EXCEPTION 'recipients must be campaign members';
    END IF;
  ELSIF p_type <> 'campaign_message' AND p_audience = 'selected' THEN
    IF EXISTS (
      SELECT 1
      FROM unnest(v_receiver_ids) AS receiver(receiver_id)
      WHERE NOT EXISTS (
        SELECT 1 FROM public.profiles p WHERE p.id = receiver.receiver_id
      )
    ) THEN
      RAISE EXCEPTION 'recipients must be existing users';
    END IF;
  END IF;

  IF p_type = 'campaign_message' THEN
    PERFORM pg_advisory_xact_lock(hashtextextended(p_campaign_id::text, 0));
    v_today_start := (timezone('utc', now()))::date::timestamp AT TIME ZONE 'utc';
    IF (
      SELECT count(*)
      FROM public.notification_sends
      WHERE campaign_id = p_campaign_id
        AND type = 'campaign_message'
        AND created_at >= v_today_start
    ) >= 5 THEN
      RAISE EXCEPTION 'campaign_message_daily_cap';
    END IF;

    -- Same sender cap as CAMPAIGN_MESSAGE_SENDER_DAILY_CAP in utils/notifications.ts.
    -- App admins are not exempt: this counts every campaign_message they send.
    PERFORM pg_advisory_xact_lock(hashtextextended(p_sender_id::text, 1));
    IF (
      SELECT count(*)
      FROM public.notification_sends
      WHERE sender_id = p_sender_id
        AND type = 'campaign_message'
        AND created_at >= v_today_start
    ) >= 10 THEN
      RAISE EXCEPTION 'campaign_message_sender_daily_cap';
    END IF;
  END IF;

  SELECT COALESCE(array_agg(sample_id ORDER BY sample_id), '{}'::uuid[])
  INTO v_sample
  FROM (
    SELECT receiver.receiver_id AS sample_id
    FROM unnest(v_receiver_ids) AS receiver(receiver_id)
    ORDER BY receiver.receiver_id
    LIMIT 3
  ) sample;

  v_expires_at := now() + make_interval(days => p_expires_in_days);

  INSERT INTO public.notification_sends (
    sender_id,
    type,
    campaign_id,
    text,
    recipient_count,
    sample_receiver_ids,
    logged_in_since
  ) VALUES (
    p_sender_id,
    p_type,
    p_campaign_id,
    p_text,
    cardinality(v_receiver_ids),
    v_sample,
    p_logged_in_since
  )
  RETURNING id INTO v_send_id;

  INSERT INTO public.notifications (
    text,
    type,
    is_html,
    sender_id,
    receiver_id,
    dismissed,
    link,
    expires_at,
    send_id
  )
  SELECT
    p_text,
    p_type,
    true,
    p_sender_id,
    receiver.receiver_id,
    false,
    v_link,
    v_expires_at,
    v_send_id
  FROM unnest(v_receiver_ids) AS receiver(receiver_id);

  RETURN jsonb_build_object('id', v_send_id, 'count', cardinality(v_receiver_ids));
END;
$$;


--
-- Name: custom_access_token_hook(jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.custom_access_token_hook(event jsonb) RETURNS jsonb
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO ''
    AS $$
DECLARE
  claims jsonb;
  profile_row record;
BEGIN
  claims := event->'claims';

  SELECT
    user_role,
    username,
    patreon_tier_id,
    patreon_tier_title,
    patron_status
  INTO profile_row
  FROM public.profiles
  WHERE id = (event->>'user_id')::uuid;

  IF NOT FOUND THEN
    RETURN event;
  END IF;

  claims := jsonb_set(
    claims,
    '{user_profile}',
    jsonb_build_object(
      'user_role', COALESCE(profile_row.user_role, 'user'),
      'username', profile_row.username,
      'patreon_tier_id', profile_row.patreon_tier_id,
      'patreon_tier_title', profile_row.patreon_tier_title,
      'patron_status', profile_row.patron_status
    )
  );

  event := jsonb_set(event, '{claims}', claims);

  RETURN event;
END;
$$;


--
-- Name: custom_shared_set_edition(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.custom_shared_set_edition() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
DECLARE
  v_campaign_edition uuid;
  v_item_edition uuid;
BEGIN
  IF NEW.campaign_id IS NULL THEN
    RAISE EXCEPTION 'custom_shared.campaign_id is required to resolve the share edition';
  END IF;

  SELECT ct.edition_id INTO v_campaign_edition
  FROM public.campaigns c
  JOIN public.campaign_types ct ON ct.id = c.campaign_type_id
  WHERE c.id = NEW.campaign_id;

  SELECT COALESCE(
    (SELECT edition_id FROM public.custom_equipment     WHERE id = NEW.custom_equipment_id),
    (SELECT edition_id FROM public.custom_fighter_types WHERE id = NEW.custom_fighter_type_id),
    (SELECT edition_id FROM public.custom_gang_types    WHERE id = NEW.custom_gang_type_id),
    (SELECT edition_id FROM public.custom_trading_posts WHERE id = NEW.custom_trading_post_id),
    (SELECT COALESCE(ct.edition_id, st.edition_id)
       FROM public.custom_skills s
       LEFT JOIN public.custom_skill_types ct ON ct.id = s.custom_skill_type_id
       LEFT JOIN public.skill_types        st ON st.id = s.skill_type_id
      WHERE s.id = NEW.custom_skill_id),
    (SELECT edition_id FROM public.custom_collections  WHERE id = NEW.custom_collection_id)
  ) INTO v_item_edition;

  -- A null on either side makes no claim, so it must not block: legacy rows and items whose
  -- edition was dropped by copy_custom_collection have none and stay writable.
  IF v_campaign_edition IS NOT NULL
     AND v_item_edition IS NOT NULL
     AND v_campaign_edition <> v_item_edition THEN
    RAISE EXCEPTION 'Cannot share a custom asset to a campaign from a different edition';
  END IF;

  -- Never default an unresolved edition to n23: outside display filtering an unknown
  -- edition makes no claim, so refuse rather than record one the campaign does not have.
  IF v_campaign_edition IS NULL THEN
    RAISE EXCEPTION 'Campaign % has no edition; cannot resolve the share edition', NEW.campaign_id;
  END IF;

  NEW.edition_id := v_campaign_edition;

  RETURN NEW;
END;
$$;


--
-- Name: enforce_gang_fighter_limit(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.enforce_gang_fighter_limit() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  max_fighters constant integer := 50;
  current_count integer;
BEGIN
  IF NEW.gang_id IS NULL
     OR (TG_OP = 'UPDATE' AND NEW.gang_id IS NOT DISTINCT FROM OLD.gang_id) THEN
    RETURN NEW;
  END IF;

  -- Serialize concurrent inserts into the same gang so two requests can't both see 49
  PERFORM pg_advisory_xact_lock(hashtextextended(NEW.gang_id::text, 0));

  SELECT count(*) INTO current_count
  FROM public.fighters
  WHERE gang_id = NEW.gang_id;

  IF current_count >= max_fighters THEN
    RAISE EXCEPTION 'Max % fighters are allowed', max_fighters
      USING ERRCODE = 'MM001';
  END IF;

  RETURN NEW;
END;
$$;


--
-- Name: enqueue_notification_email(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.enqueue_notification_email() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
   IF NEW.type IN ('campaign_invite', 'gang_invite', 'friend_request', 'campaign_join_request', 'campaign_challenge', 'campaign_message', 'mm_staff_message', 'mm_announcement', 'campaign_trade') THEN
      INSERT INTO email_deliveries (notification_id, user_id)
      VALUES (NEW.id, NEW.receiver_id)
      ON CONFLICT (notification_id) DO NOTHING;
   END IF;

   RETURN NEW;
END;
$$;


--
-- Name: enqueue_onboarding_notifications(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.enqueue_onboarding_notifications() RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_welcome_count integer := 0;
  v_nudge_count integer := 0;
  v_welcome_html text :=
    '<p>Welcome to Munda Manager.</p>'
    || '<p>The <a href="/user-guide">User Guide</a> is the place for the fiddly bits — Venator skill access and gang legacy, Spyrer tier upgrades, Gene-Smithing, Chem-alchemy, Archaeo-Cyberteknika, and more.</p>'
    || '<p>If you need a hand, join <a href="https://discord.gg/ZWXXqd5NUt">Discord</a> and post in #feature-requests-and-support. Catalogue or rules mistakes go in #data-is-wrong; bugs in #stuff-is-broken.</p>';
  v_nudge_no_gang_html text :=
    '<p>You signed up a month ago and don''t have a gang yet.</p>'
    || '<p>The <a href="/user-guide">User Guide</a> walks through creating a gang and those house-specific setups (Venator skill access, Spyrer tiers, Gene-Smithing, and so on).</p>'
    || '<p>If something is in the way, join <a href="https://discord.gg/ZWXXqd5NUt">Discord</a> and tell us in #feature-requests-and-support.</p>';
  v_nudge_has_gang_html text :=
    '<p>You started a gang on Munda Manager a while ago, then things went quiet.</p>'
    || '<p>The <a href="/user-guide">User Guide</a> is there when you pick it up again — Venator skill access, Spyrer tiers, Gene-Smithing, Chem-alchemy, and the rest of the fiddly bits.</p>'
    || '<p>If you got stuck, join <a href="https://discord.gg/ZWXXqd5NUt">Discord</a> and post in #feature-requests-and-support. Catalogue mistakes go in #data-is-wrong; bugs in #stuff-is-broken.</p>';
BEGIN
  WITH due AS (
    SELECT p.id
    FROM public.profiles p
    JOIN auth.users u ON u.id = p.id
    WHERE p.welcome_notified_at IS NULL
      AND u.email_confirmed_at IS NOT NULL
      AND u.last_sign_in_at IS NOT NULL
      AND GREATEST(u.email_confirmed_at, u.last_sign_in_at) <= now() - interval '30 minutes'
      AND GREATEST(u.email_confirmed_at, u.last_sign_in_at) > now() - interval '1 day'
    FOR UPDATE OF p SKIP LOCKED
  ),
  ins AS (
    INSERT INTO public.notifications (
      text, type, is_html, sender_id, receiver_id, dismissed, link
    )
    SELECT
      v_welcome_html,
      'mm_staff_message',
      true,
      'b09cb332-f4a9-4c9c-815f-2d8a36f265cb'::uuid,
      due.id,
      false,
      '/user-guide'
    FROM due
    RETURNING receiver_id
  )
  UPDATE public.profiles p
  SET welcome_notified_at = now()
  FROM ins
  WHERE p.id = ins.receiver_id;

  GET DIAGNOSTICS v_welcome_count = ROW_COUNT;

  WITH due AS (
    SELECT
      p.id,
      EXISTS (
        SELECT 1 FROM public.gangs g WHERE g.user_id = p.id
      ) AS has_gang
    FROM public.profiles p
    JOIN auth.users u ON u.id = p.id
    WHERE p.welcome_notified_at IS NOT NULL
      AND p.inactive_nudge_notified_at IS NULL
      AND p.welcome_notified_at <= now() - interval '1 month'
      AND u.last_sign_in_at IS NOT NULL
      AND u.last_sign_in_at <= p.welcome_notified_at + interval '3 days'
      AND NOT EXISTS (
        SELECT 1
        FROM auth.sessions s
        WHERE s.user_id = u.id
          AND (s.refreshed_at AT TIME ZONE 'UTC')
            > p.welcome_notified_at + interval '3 days'
      )
    FOR UPDATE OF p SKIP LOCKED
  ),
  ins AS (
    INSERT INTO public.notifications (
      text, type, is_html, sender_id, receiver_id, dismissed, link
    )
    SELECT
      CASE WHEN due.has_gang THEN v_nudge_has_gang_html ELSE v_nudge_no_gang_html END,
      'mm_staff_message',
      true,
      'b09cb332-f4a9-4c9c-815f-2d8a36f265cb'::uuid,
      due.id,
      false,
      '/user-guide'
    FROM due
    RETURNING receiver_id
  )
  UPDATE public.profiles p
  SET inactive_nudge_notified_at = now()
  FROM ins
  WHERE p.id = ins.receiver_id;

  GET DIAGNOSTICS v_nudge_count = ROW_COUNT;

  RETURN jsonb_build_object(
    'welcome', v_welcome_count,
    'inactive_nudge', v_nudge_count
  );
END;
$$;


--
-- Name: forum_article_submissions_before_write(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.forum_article_submissions_before_write() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'private'
    AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF EXISTS (SELECT 1 FROM forum_threads t WHERE t.id = NEW.thread_id AND t.article_published_at IS NOT NULL) THEN
      RAISE EXCEPTION 'This thread is already an article' USING ERRCODE = 'MM002';
    END IF;
    NEW.status := 'submitted';
    NEW.review_note := NULL;
    NEW.submitted_at := now();
    NEW.reviewed_at := NULL;
    NEW.reviewed_by := NULL;
    RETURN NEW;
  END IF;

  IF OLD.status = 'submitted' AND NEW.status <> 'submitted' AND private.is_forum_moderator() THEN
    NEW.reviewed_at := now();
    NEW.reviewed_by := auth.uid();
  ELSIF OLD.status = 'changes_requested' AND NEW.status = 'submitted'
    AND NEW.review_note IS NOT DISTINCT FROM OLD.review_note
    AND EXISTS (SELECT 1 FROM forum_threads t WHERE t.id = NEW.thread_id AND t.author_id = auth.uid()) THEN
    NEW.submitted_at := now();
  ELSE
    RAISE EXCEPTION 'Only the author can resubmit, and only moderators can answer a submission'
      USING ERRCODE = 'MM002';
  END IF;
  RETURN NEW;
END;
$$;


--
-- Name: forum_poll_votes_before_insert(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.forum_poll_votes_before_insert() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  poll jsonb;
  is_locked boolean;
BEGIN
  SELECT p.poll, t.is_locked INTO poll, is_locked
  FROM forum_posts p
  JOIN forum_threads t ON t.id = p.thread_id
  WHERE p.id = NEW.post_id AND p.deleted_at IS NULL
  -- Waits for a poll being changed at the same moment, whose votes it clears
  FOR SHARE OF p;

  IF poll IS NULL OR NEW.option < 0 OR NEW.option >= jsonb_array_length(poll->'options') THEN
    RAISE EXCEPTION 'This poll has no such answer'
      USING ERRCODE = 'MM002';
  END IF;
  IF is_locked THEN
    RAISE EXCEPTION 'This poll is closed'
      USING ERRCODE = 'MM002';
  END IF;

  IF NOT (poll->>'multiple')::boolean THEN
    -- One vote at a time for the user on this poll, so two at once can't both stay
    PERFORM pg_advisory_xact_lock(hashtext(NEW.post_id::text || NEW.user_id::text));
    DELETE FROM forum_poll_votes v WHERE v.post_id = NEW.post_id AND v.user_id = NEW.user_id;
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END;
$$;


--
-- Name: forum_post_likes_after_write(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.forum_post_likes_after_write() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
  UPDATE forum_posts p
  SET like_count = p.like_count + CASE WHEN TG_OP = 'INSERT' THEN 1 ELSE -1 END
  WHERE p.id = CASE WHEN TG_OP = 'INSERT' THEN NEW.post_id ELSE OLD.post_id END;
  RETURN NULL;
END;
$$;


--
-- Name: forum_posts_before_insert(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.forum_posts_before_insert() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'private'
    AS $$
DECLARE
  is_moderator constant boolean := private.is_forum_moderator();
  thread forum_threads%ROWTYPE;
BEGIN
  IF NOT is_moderator THEN
    -- One post at a time per user, so parallel inserts can't all pass the check below
    PERFORM pg_advisory_xact_lock(hashtextextended('forum_post:' || NEW.author_id::text, 0));
    IF EXISTS (
      SELECT 1 FROM forum_posts p
      WHERE p.author_id = NEW.author_id
      AND p.created_at > now() - interval '15 seconds'
    ) THEN
      RAISE EXCEPTION 'Please wait a few seconds before posting again'
        USING ERRCODE = 'MM002';
    END IF;
  END IF;

  -- Locks the thread row, so concurrent replies get consecutive numbers
  SELECT * INTO thread FROM forum_threads t WHERE t.id = NEW.thread_id FOR UPDATE;
  IF thread.is_locked AND NOT is_moderator THEN
    RAISE EXCEPTION 'This thread is locked'
      USING ERRCODE = 'MM002';
  END IF;

  NEW.post_number := thread.post_count + 1;
  NEW.like_count := 0;
  NEW.created_at := now();
  NEW.updated_at := NULL;
  NEW.deleted_at := NULL;
  NEW.deleted_by := NULL;

  UPDATE forum_threads t
  SET post_count = t.post_count + 1,
      last_post_at = NEW.created_at,
      last_post_author_id = NEW.author_id
  WHERE t.id = NEW.thread_id;

  RETURN NEW;
END;
$$;


--
-- Name: forum_posts_before_update(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.forum_posts_before_update() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'private'
    AS $$
BEGIN
  IF OLD.deleted_at IS NOT NULL THEN
    IF NEW.content IS DISTINCT FROM OLD.content OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
      RAISE EXCEPTION 'This post has been removed'
        USING ERRCODE = 'MM002';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.deleted_at IS NOT NULL THEN
    INSERT INTO forum_post_revisions (post_id, thread_id, post_number, author_id, content, kind, created_by)
    VALUES (OLD.id, OLD.thread_id, OLD.post_number, OLD.author_id, OLD.content, 'delete', auth.uid());
    NEW.deleted_at := now();
    NEW.deleted_by := auth.uid();
    NEW.content := '';
  ELSIF NEW.content IS DISTINCT FROM OLD.content THEN
    -- FOR SHARE waits for a lock being set at the same moment
    IF NOT private.is_forum_moderator()
      AND (SELECT t.is_locked FROM forum_threads t WHERE t.id = OLD.thread_id FOR SHARE) THEN
      RAISE EXCEPTION 'This thread is locked'
        USING ERRCODE = 'MM002';
    END IF;
    INSERT INTO forum_post_revisions (post_id, thread_id, post_number, author_id, content, kind, created_by)
    VALUES (OLD.id, OLD.thread_id, OLD.post_number, OLD.author_id, OLD.content, 'edit', auth.uid());
    NEW.updated_at := now();
  END IF;

  RETURN NEW;
END;
$$;


--
-- Name: forum_posts_poll_rules(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.forum_posts_poll_rules() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'private'
    AS $$
BEGIN
  IF NEW.poll IS NOT NULL AND NEW.post_number <> 1 THEN
    RAISE EXCEPTION 'Only a thread''s opening post can have a poll'
      USING ERRCODE = 'MM002';
  END IF;
  IF NEW.poll IS NOT NULL AND (
    jsonb_typeof(NEW.poll->'question') IS DISTINCT FROM 'string'
    OR length(NEW.poll->>'question') NOT BETWEEN 1 AND 200
    OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(NEW.poll->'options') o
      WHERE jsonb_typeof(o) <> 'string' OR length(o #>> '{}') NOT BETWEEN 1 AND 100
    )
  ) THEN
    RAISE EXCEPTION 'This poll isn''t valid'
      USING ERRCODE = 'MM002';
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.poll IS DISTINCT FROM OLD.poll AND NOT private.is_forum_moderator() THEN
    IF (SELECT t.is_locked FROM forum_threads t WHERE t.id = OLD.thread_id) THEN
      RAISE EXCEPTION 'This thread is locked'
        USING ERRCODE = 'MM002';
    END IF;
    IF EXISTS (SELECT 1 FROM forum_poll_votes v WHERE v.post_id = NEW.id) THEN
      RAISE EXCEPTION 'The poll has votes, so it can''t be changed'
        USING ERRCODE = 'MM002';
    END IF;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.poll IS DISTINCT FROM OLD.poll THEN
    DELETE FROM forum_poll_votes v WHERE v.post_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;


--
-- Name: forum_threads_after_write(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.forum_threads_after_write() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND NEW.category_id IS DISTINCT FROM OLD.category_id) THEN
    UPDATE forum_categories c
    SET thread_count = c.thread_count - 1
    WHERE c.id = OLD.category_id;
  END IF;

  IF TG_OP = 'INSERT' OR (TG_OP = 'UPDATE' AND NEW.category_id IS DISTINCT FROM OLD.category_id) THEN
    UPDATE forum_categories c
    SET thread_count = c.thread_count + 1
    WHERE c.id = NEW.category_id;
  END IF;

  RETURN NULL;
END;
$$;


--
-- Name: forum_threads_before_delete(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.forum_threads_before_delete() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
  INSERT INTO forum_post_revisions (post_id, thread_id, thread_title, post_number, author_id, content, kind, created_by)
  SELECT p.id, OLD.id, OLD.title, p.post_number, p.author_id, p.content, 'delete', auth.uid()
  FROM forum_posts p
  WHERE p.thread_id = OLD.id
  AND p.deleted_at IS NULL;
  RETURN OLD;
END;
$$;


--
-- Name: forum_threads_before_write(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.forum_threads_before_write() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public', 'private'
    AS $$
DECLARE
  is_moderator constant boolean := private.is_forum_moderator();
  new_account_thread_limit constant integer := 3;
  account_created timestamp with time zone;
  recent_threads integer;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.post_count := 0;
    NEW.last_post_at := now();
    NEW.last_post_author_id := NEW.author_id;
    NEW.created_at := now();
    NEW.updated_at := NULL;
    NEW.updated_by := NULL;
    NEW.article_published_at := NULL;
    IF NOT is_moderator THEN
      NEW.is_pinned := false;
      NEW.is_locked := false;

      SELECT p.created_at INTO account_created FROM profiles p WHERE p.id = NEW.author_id;
      IF account_created IS NULL OR account_created > now() - interval '1 day' THEN
        SELECT count(*) INTO recent_threads
        FROM forum_threads t
        WHERE t.author_id = NEW.author_id
        AND t.created_at > now() - interval '1 day';
        IF recent_threads >= new_account_thread_limit THEN
          RAISE EXCEPTION 'New accounts can start % threads a day', new_account_thread_limit
            USING ERRCODE = 'MM002';
        END IF;
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF NOT is_moderator AND (
    NEW.is_pinned IS DISTINCT FROM OLD.is_pinned
    OR NEW.is_locked IS DISTINCT FROM OLD.is_locked
    OR NEW.category_id IS DISTINCT FROM OLD.category_id
    OR NEW.article_published_at IS DISTINCT FROM OLD.article_published_at
  ) THEN
    RAISE EXCEPTION 'Only moderators can pin, lock, move or publish threads'
      USING ERRCODE = 'MM002';
  END IF;
  IF NOT is_moderator AND OLD.is_locked AND NEW.title IS DISTINCT FROM OLD.title THEN
    RAISE EXCEPTION 'This thread is locked'
      USING ERRCODE = 'MM002';
  END IF;
  -- Publishing stamps the time here, so the client only says whether it's an article
  IF NEW.article_published_at IS NOT NULL THEN
    NEW.article_published_at := coalesce(OLD.article_published_at, now());
  END IF;
  -- Publishing ends the author's suggestion
  IF OLD.article_published_at IS NULL AND NEW.article_published_at IS NOT NULL THEN
    DELETE FROM forum_article_submissions WHERE thread_id = NEW.id;
  END IF;
  NEW.updated_at := now();
  NEW.updated_by := auth.uid();
  RETURN NEW;
END;
$$;


--
-- Name: gang_types_parent_must_be_root(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.gang_types_parent_must_be_root() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
BEGIN
  IF NEW.parent_gang_type_id IS NOT NULL THEN
    IF EXISTS (
      SELECT 1
      FROM public.gang_types
      WHERE id = NEW.parent_gang_type_id
        AND parent_gang_type_id IS NOT NULL
    ) THEN
      RAISE EXCEPTION 'parent_gang_type_id must reference a root gang type';
    END IF;

    IF EXISTS (
      SELECT 1
      FROM public.gang_types
      WHERE parent_gang_type_id = NEW.id
    ) THEN
      RAISE EXCEPTION 'cannot set parent_gang_type_id on a gang type that is already a parent of other gang lists';
    END IF;
  END IF;

  RETURN NEW;
END;
$$;


--
-- Name: gang_types_propagate_parent_gang_type_name(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.gang_types_propagate_parent_gang_type_name() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
BEGIN
  IF OLD.gang_type IS DISTINCT FROM NEW.gang_type THEN
    UPDATE public.gang_types
    SET parent_gang_type_name = NEW.gang_type
    WHERE parent_gang_type_id = NEW.id
      AND parent_gang_type_name IS DISTINCT FROM NEW.gang_type;
  END IF;

  RETURN NULL;
END;
$$;


--
-- Name: gang_types_set_parent_gang_type_name(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.gang_types_set_parent_gang_type_name() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
BEGIN
  IF NEW.parent_gang_type_id IS NULL THEN
    NEW.parent_gang_type_name := NULL;
  ELSE
    SELECT parent.gang_type
    INTO NEW.parent_gang_type_name
    FROM public.gang_types AS parent
    WHERE parent.id = NEW.parent_gang_type_id;
  END IF;

  RETURN NEW;
END;
$$;


--
-- Name: get_available_skills(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_available_skills(fighter_id uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
    v_result jsonb;
    v_fighter_subtypes jsonb;
    v_gang_origin_id uuid;
    v_gang_id uuid;
    v_fighter_type_id uuid;
    v_custom_fighter_type_id uuid;
    v_origin_skill_type_id uuid;
    v_edition_id uuid;
    v_cumulative_xp boolean; -- Edition earns Advancements by rank instead of buying them
    v_is_vehicle boolean;
    v_is_walker boolean;
BEGIN
    -- Get fighter subtypes, gang origin ID, gang ID, fighter type IDs, the gang's
    -- edition, and verify fighter exists
    SELECT f.fighter_subtypes, g.gang_origin_id, f.gang_id, f.fighter_type_id, f.custom_fighter_type_id,
           COALESCE(gt.edition_id, cgt.edition_id),
           f.is_vehicle,
           f.is_vehicle AND f.fighter_subtypes ? 'Walker'
    INTO v_fighter_subtypes, v_gang_origin_id, v_gang_id, v_fighter_type_id, v_custom_fighter_type_id,
         v_edition_id, v_is_vehicle, v_is_walker
    FROM fighters f
    JOIN gangs g ON g.id = f.gang_id
    LEFT JOIN gang_types gt ON gt.id = g.gang_type_id
    LEFT JOIN custom_gang_types cgt ON cgt.id = g.custom_gang_type_id
    WHERE f.id = get_available_skills.fighter_id;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Fighter not found with ID %', get_available_skills.fighter_id;
    END IF;

    -- Resolved once here, as get_fighter_available_advancements does.
    v_cumulative_xp := v_edition_id IS NOT NULL
        AND v_edition_id = (SELECT id FROM editions WHERE slug = 'n26');

    -- Skill Set whose name matches the gang Origin (e.g. "Trocken Mining Clan")
    SELECT st.id
    INTO v_origin_skill_type_id
    FROM gang_origins go
    JOIN skill_types st ON lower(trim(st.name)) = lower(trim(go.origin_name))
    WHERE go.id = v_gang_origin_id;

    -- Build the result as JSON using CTEs to combine standard + custom skills
    WITH standard_skills AS (
        SELECT
            s.id AS skill_id,
            s.name AS skill_name,
            false AS is_custom,
            s.skill_type_id,
            st.name AS skill_type_name,
            st.legendary_name,
            COALESCE(
                sao.access_level,
                ftsa.access_level,
                CASE
                    WHEN s.skill_type_id = v_origin_skill_type_id THEN 'primary'
                    ELSE NULL
                END
            ) AS effective_access_level,
            NOT EXISTS (
                SELECT 1 FROM fighter_skills fs
                WHERE fs.fighter_id = get_available_skills.fighter_id
                AND fs.skill_id = s.id
            ) AS available,
            COALESCE(skill_effect.skill_cost, 0) AS skill_cost,
            s.usable_by
        FROM skills s
        JOIN skill_types st ON st.id = s.skill_type_id
        LEFT JOIN fighter_type_skill_access ftsa ON ftsa.skill_type_id = s.skill_type_id
            AND (
                (v_custom_fighter_type_id IS NOT NULL AND ftsa.custom_fighter_type_id = v_custom_fighter_type_id)
                OR (v_custom_fighter_type_id IS NULL AND ftsa.fighter_type_id = v_fighter_type_id)
            )
        LEFT JOIN fighter_skill_access_override sao ON sao.fighter_id = get_available_skills.fighter_id
            AND sao.skill_type_id = s.skill_type_id
        LEFT JOIN LATERAL (
            SELECT COALESCE((fet.type_specific_data->>'cost')::int, 0) AS skill_cost
            FROM fighter_effect_types fet
            WHERE (fet.type_specific_data->>'skill_id')::uuid = s.id
            LIMIT 1
        ) skill_effect ON true
        WHERE (s.gang_origin_id IS NULL OR s.gang_origin_id = v_gang_origin_id)
        AND COALESCE(
            sao.access_level,
            ftsa.access_level,
            CASE
                WHEN s.skill_type_id = v_origin_skill_type_id THEN 'primary'
                ELSE 'none'
            END,
            'none'
        ) != 'denied'
    ),
    visible_custom_skills AS (
        SELECT
            cs.id AS skill_id,
            cs.skill_name AS skill_name,
            true AS is_custom,
            COALESCE(cs.skill_type_id, cs.custom_skill_type_id) AS skill_type_id,
            COALESCE(st.name, cst.name) AS skill_type_name,
            COALESCE(st.legendary_name, false) AS legendary_name,
            COALESCE(
                sao.access_level,
                ftsa.access_level,
                -- Origin grants apply to standard skill_types only, not custom_skill_type_id
                CASE
                    WHEN cs.skill_type_id = v_origin_skill_type_id THEN 'primary'
                    ELSE NULL
                END
            ) AS effective_access_level,
            NOT EXISTS (
                SELECT 1 FROM fighter_skills fs
                WHERE fs.fighter_id = get_available_skills.fighter_id
                AND fs.custom_skill_id = cs.id
            ) AS available,
            0 AS skill_cost,
            NULL::text[] AS usable_by
        FROM custom_skills cs
        LEFT JOIN skill_types st ON st.id = cs.skill_type_id
        LEFT JOIN custom_skill_types cst ON cst.id = cs.custom_skill_type_id
        -- Visibility: owned by current user OR shared to fighter's gang's campaign
        LEFT JOIN (
            SELECT DISTINCT csh.custom_skill_id
            FROM custom_shared csh
            JOIN campaign_gangs cg ON cg.campaign_id = csh.campaign_id
            WHERE cg.gang_id = v_gang_id
        ) shared ON shared.custom_skill_id = cs.id
        -- Access level joins: match on skill_type_id OR custom_skill_type_id
        LEFT JOIN fighter_type_skill_access ftsa ON (
                (ftsa.skill_type_id IS NOT NULL AND ftsa.skill_type_id = cs.skill_type_id)
                OR (ftsa.custom_skill_type_id IS NOT NULL AND ftsa.custom_skill_type_id = cs.custom_skill_type_id)
            )
            AND (
                (v_custom_fighter_type_id IS NOT NULL AND ftsa.custom_fighter_type_id = v_custom_fighter_type_id)
                OR (v_custom_fighter_type_id IS NULL AND ftsa.fighter_type_id = v_fighter_type_id)
            )
        LEFT JOIN fighter_skill_access_override sao ON sao.fighter_id = get_available_skills.fighter_id
            AND (sao.skill_type_id = cs.skill_type_id OR sao.custom_skill_type_id = cs.custom_skill_type_id)
        WHERE (cs.user_id = auth.uid() OR shared.custom_skill_id IS NOT NULL)
        AND COALESCE(
            sao.access_level,
            ftsa.access_level,
            -- Origin grants apply to standard skill_types only, not custom_skill_type_id
            CASE
                WHEN cs.skill_type_id = v_origin_skill_type_id THEN 'primary'
                ELSE 'none'
            END,
            'none'
        ) != 'denied'
    ),
    all_skills AS (
        SELECT * FROM standard_skills
        UNION ALL
        SELECT * FROM visible_custom_skills
    )
    SELECT jsonb_build_object(
        'fighter_id', get_available_skills.fighter_id,
        'fighter_subtypes', v_fighter_subtypes,
        'skills', COALESCE(
            jsonb_agg(
                jsonb_build_object(
                    'skill_id', a.skill_id,
                    'skill_name', a.skill_name,
                    'is_custom', a.is_custom,
                    'skill_type_id', a.skill_type_id,
                    'skill_type_name', a.skill_type_name,
                    'effective_access_level', a.effective_access_level,
                    'available', a.available,
                    'usable_by', to_jsonb(a.usable_by),
                    'usable', (
                        a.usable_by IS NULL
                        OR (NOT v_is_vehicle AND 'fighter' = ANY (a.usable_by))
                        OR (v_is_vehicle AND 'vehicle' = ANY (a.usable_by))
                        OR (v_is_walker AND 'walker' = ANY (a.usable_by))
                    ),
                    'cost', a.skill_cost,
                    'available_acquisition_types', CASE
                        -- Special costs for Legendary Names
                        WHEN a.legendary_name = TRUE THEN
                            jsonb_build_array(
                                jsonb_build_object(
                                    'type_id', 'selected',
                                    'name', 'Selected',
                                    'xp_cost', 6,
                                    'credit_cost', 5
                                ),
                                jsonb_build_object(
                                    'type_id', 'random',
                                    'name', 'Random',
                                    'xp_cost', 3,
                                    'credit_cost', 5
                                )
                            )
                        -- Regular skill costs. The subtype list is an N23 rule — it omits
                        -- Gangers and Exotic Beasts, who buy at flat cost off their own
                        -- table. A rank-based edition has no such split.
                        WHEN v_cumulative_xp
                          OR v_fighter_subtypes ?| array['Leader', 'Champion', 'Juve', 'Specialist', 'Crew', 'Prospect', 'Brute', 'Exotic Beast Specialist']
                        THEN jsonb_build_array(
                            jsonb_build_object(
                                'type_id', 'primary_selected',
                                'name', 'Selected Primary',
                                'xp_cost', 9,
                                'credit_cost', 20
                            ),
                            jsonb_build_object(
                                'type_id', 'primary_random',
                                'name', 'Random Primary',
                                'xp_cost', 6,
                                'credit_cost', 20
                            ),
                            jsonb_build_object(
                                'type_id', 'secondary_selected',
                                'name', 'Selected Secondary',
                                'xp_cost', 12,
                                'credit_cost', 35
                            ),
                            jsonb_build_object(
                                'type_id', 'secondary_random',
                                'name', 'Random Secondary',
                                'xp_cost', 9,
                                'credit_cost', 35
                            ),
                            jsonb_build_object(
                                'type_id', 'any_random',
                                'name', 'Random Any',
                                'xp_cost', 15,
                                'credit_cost', 50
                            )
                        )
                        ELSE '[]'::jsonb
                    END
                )
                ORDER BY a.skill_type_name, a.skill_name
            ),
            '[]'::jsonb
        )
    )
    INTO v_result
    FROM all_skills a;

    RETURN v_result;
END;
$$;


--
-- Name: get_equipment_detailed_data(uuid, text, uuid, boolean, boolean, uuid, uuid, uuid, uuid[], uuid[], boolean); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_equipment_detailed_data(gang_type_id uuid DEFAULT NULL::uuid, equipment_category text DEFAULT NULL::text, fighter_type_id uuid DEFAULT NULL::uuid, fighter_type_equipment boolean DEFAULT NULL::boolean, equipment_tradingpost boolean DEFAULT NULL::boolean, fighter_id uuid DEFAULT NULL::uuid, only_equipment_id uuid DEFAULT NULL::uuid, gang_id uuid DEFAULT NULL::uuid, campaign_trading_post_type_ids uuid[] DEFAULT NULL::uuid[], campaign_custom_trading_post_ids uuid[] DEFAULT NULL::uuid[], include_legacy boolean DEFAULT true) RETURNS TABLE(id uuid, equipment_name text, availability text, base_cost numeric, adjusted_cost numeric, trade_points text, equipment_category text, equipment_type text, created_at timestamp with time zone, fighter_type_equipment boolean, equipment_tradingpost boolean, is_custom boolean, weapon_profiles jsonb, vehicle_upgrade_slot text, grants_equipment jsonb, is_editable boolean, trading_post_names text[], cost_resource_name text, cost_resource_amount numeric, cost_type_resource_id uuid, cost_campaign_resource_id uuid, banned boolean, stash_only boolean, min_count integer, max_count integer)
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $_$
    SELECT * FROM private.equipment_detailed_rows($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11);
$_$;


--
-- Name: get_equipment_effects_jsonb(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_equipment_effects_jsonb(p_equipment_id uuid) RETURNS jsonb
    LANGUAGE sql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
    SELECT COALESCE(
        jsonb_agg(
            jsonb_build_object(
                'id', eft.id,
                'effect_name', eft.effect_name,
                'fighter_effect_category_id', eft.fighter_effect_category_id,
                'type_specific_data', eft.type_specific_data,
                'sort_order', eft.sort_order,
                'fighter_effect_categories', CASE
                    WHEN efc.id IS NOT NULL THEN jsonb_build_object('id', efc.id, 'category_name', efc.category_name)
                    ELSE NULL
                END,
                'modifiers', COALESCE((
                    SELECT jsonb_agg(jsonb_build_object(
                        'id', efm.id,
                        'fighter_effect_type_id', efm.fighter_effect_type_id,
                        'stat_name', efm.stat_name,
                        'default_numeric_value', efm.default_numeric_value,
                        'operation', efm.operation
                    ))
                    FROM fighter_effect_type_modifiers efm
                    WHERE efm.fighter_effect_type_id = eft.id
                ), '[]'::jsonb)
            )
        ),
        '[]'::jsonb
    )
    FROM fighter_effect_types eft
    LEFT JOIN fighter_effect_categories efc ON efc.id = eft.fighter_effect_category_id
    WHERE (eft.type_specific_data->>'equipment_id')::uuid = p_equipment_id;
$$;


--
-- Name: get_fighter_available_advancements(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_fighter_available_advancements(fighter_id uuid) RETURNS jsonb
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_result jsonb;
  v_fighter_xp integer;
  v_advancements_category_id UUID;
  v_fighter_subtypes jsonb;
  v_uses_flat_cost boolean; -- Flag for fighters that use flat costs (Ganger and Exotic Beast)
  v_edition_id UUID;
  v_cumulative_xp boolean; -- Edition earns Advancements by rank instead of buying them
BEGIN
  -- Get fighter's current XP and fighter subtypes
  SELECT f.xp, f.fighter_subtypes
  INTO v_fighter_xp, v_fighter_subtypes
  FROM fighters f
  WHERE f.id = get_fighter_available_advancements.fighter_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'Fighter not found with ID %', get_fighter_available_advancements.fighter_id;
  END IF;

  -- Resolve the fighter's edition from its gang, the same way add_fighter_injury
  -- does. Advancement rows are edition-scoped, so without this an N23 fighter
  -- would be offered N26 Advancements and vice versa.
  SELECT COALESCE(gt.edition_id, cgt.edition_id)
  INTO v_edition_id
  FROM fighters f
  JOIN gangs g ON g.id = f.gang_id
  LEFT JOIN gang_types gt ON gt.id = g.gang_type_id
  LEFT JOIN custom_gang_types cgt ON cgt.id = g.custom_gang_type_id
  WHERE f.id = get_fighter_available_advancements.fighter_id;

  -- SQL cannot read the capability registry in types/edition.ts, so the slug is
  -- resolved to an id once here rather than compared per row.
  v_cumulative_xp := v_edition_id IS NOT NULL
    AND v_edition_id = (SELECT id FROM editions WHERE slug = 'n26');

  -- Determine if the fighter uses flat costs based on their subtypes
  -- Only Gangers and Exotic Beasts use flat costs, and only where XP is spent:
  -- an edition that earns Advancements by rank has no cost to make flat.
  v_uses_flat_cost := NOT v_cumulative_xp
    AND v_fighter_subtypes ?| array['Ganger', 'Exotic Beast'];

  -- Get the advancements category ID
  SELECT id INTO v_advancements_category_id
  FROM fighter_effect_categories
  WHERE category_name = 'advancements';
  
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Advancements category not found';
  END IF;

  -- Build the final result as JSON
  WITH effect_type_costs AS (
    -- Get base costs from fighter_effect_types table
    SELECT 
      fet.id AS fighter_effect_type_id,
      fet.effect_name,
      COALESCE((fet.type_specific_data->>'xp_cost')::integer, 5) AS base_xp_cost,
      COALESCE((fet.type_specific_data->>'credits_increase')::integer, 10) AS base_credits_increase
    FROM fighter_effect_types fet
    WHERE fet.fighter_effect_category_id = v_advancements_category_id
      AND fet.edition_id IS NOT DISTINCT FROM v_edition_id
  ),
  advancement_counts AS (
    -- Count how many times each fighter has advanced each characteristic
    SELECT 
      fe.fighter_effect_type_id,
      COUNT(*) as times_increased
    FROM fighter_effects fe
    JOIN fighter_effect_types fet ON fet.id = fe.fighter_effect_type_id
    WHERE fe.fighter_id = get_fighter_available_advancements.fighter_id
    AND fet.fighter_effect_category_id = v_advancements_category_id
    GROUP BY fe.fighter_effect_type_id
  ),
  available_advancements AS (
    -- Get all possible characteristic improvements and determine availability
    SELECT 
      etc.fighter_effect_type_id as id,
      etc.effect_name as characteristic_name,
      LOWER(REPLACE(etc.effect_name, ' ', '_')) as characteristic_code,
      etc.base_xp_cost,
      -- Calculate XP cost based on fighter subtype and characteristic
      CASE
        -- Advancements are earned by rank, not bought: nothing to pay
        WHEN v_cumulative_xp THEN 0
        -- For Gangers and Exotic Beasts: fixed 6 XP cost
        WHEN v_uses_flat_cost THEN 6
        -- For Juves and Prospects: base cost only (no escalating penalty)
        WHEN v_fighter_subtypes ?| array['Juve', 'Prospect'] THEN etc.base_xp_cost
        -- For other fighters: base cost + (2 * times increased)
        WHEN COALESCE(ac.times_increased, 0) = 0 THEN etc.base_xp_cost
        ELSE etc.base_xp_cost + (2 * ac.times_increased)
      END as xp_cost,
      -- Calculate credits increase based on fighter subtype and characteristic
      CASE
        -- Flat per characteristic, straight off the edition's own catalog rows
        WHEN v_cumulative_xp THEN etc.base_credits_increase
        -- For Gangers and Exotic Beasts: credits based on advancement table
        WHEN v_uses_flat_cost THEN
          CASE
            -- Weapon Skill or Ballistic Skill
            WHEN etc.effect_name ILIKE '%weapon skill%' OR etc.effect_name ILIKE '%ballistic skill%' THEN 20
            -- Strength or Toughness
            WHEN etc.effect_name ILIKE '%strength%' OR etc.effect_name ILIKE '%toughness%' THEN 30
            -- Movement, Initiative, Leadership, or Cool
            WHEN etc.effect_name ILIKE '%movement%' OR etc.effect_name ILIKE '%initiative%' OR
                 etc.effect_name ILIKE '%leadership%' OR etc.effect_name ILIKE '%cool%' THEN 10
            -- Willpower or Intelligence
            WHEN etc.effect_name ILIKE '%willpower%' OR etc.effect_name ILIKE '%intelligence%' THEN 5
            -- Default for other characteristics
            ELSE 10
          END
        -- For all other fighters (including Juves and Prospects): use the base credits increase
        ELSE etc.base_credits_increase
      END as credits_increase,
      COALESCE(ac.times_increased, 0) as times_increased,
      true as is_available,
      -- Check if fighter has enough XP based on the calculated cost
      CASE
        -- Nothing is spent, so affordability never blocks. Whether an
        -- Advancement is actually owed is a rank question the caller answers.
        WHEN v_cumulative_xp THEN true
        WHEN v_uses_flat_cost THEN v_fighter_xp >= 6
        WHEN v_fighter_subtypes ?| array['Juve', 'Prospect'] THEN v_fighter_xp >= etc.base_xp_cost
        WHEN COALESCE(ac.times_increased, 0) = 0 THEN v_fighter_xp >= etc.base_xp_cost
        ELSE v_fighter_xp >= (etc.base_xp_cost + (2 * ac.times_increased))
      END as has_enough_xp
    FROM effect_type_costs etc
    LEFT JOIN advancement_counts ac ON ac.fighter_effect_type_id = etc.fighter_effect_type_id
  ),
  categorized_advancements AS (
    SELECT
      characteristic_name,
      jsonb_build_object(
        'id', id,
        'characteristic_code', characteristic_code,
        'times_increased', times_increased,
        'base_xp_cost', base_xp_cost,
        'xp_cost', xp_cost,
        'credits_increase', credits_increase,
        'is_available', is_available,
        'has_enough_xp', has_enough_xp,
        'can_purchase', is_available AND has_enough_xp,
        'uses_flat_cost', v_uses_flat_cost -- Add flag to indicate flat costs are applied
      ) as advancement_info
    FROM available_advancements
  )
  SELECT jsonb_build_object(
    'fighter_id', get_fighter_available_advancements.fighter_id,
    'current_xp', v_fighter_xp,
    'fighter_subtypes', v_fighter_subtypes,
    'uses_flat_cost', v_uses_flat_cost,
    -- Ganger/Exotic Beast: Specialist table row (random Primary skill) — same flat costs as other ganger advances.
    -- v_uses_flat_cost is already false for rank-based editions, which promote Specialists by their own rules.
    'ganger_to_specialist_advancement', CASE WHEN v_uses_flat_cost THEN jsonb_build_object(
      'xp_cost', 6,
      'credits_increase', 20
    ) ELSE NULL END,
    'characteristics', COALESCE(
      (SELECT jsonb_object_agg(
        characteristic_name,
        advancement_info
      )
      FROM categorized_advancements),
      '{}'::jsonb
    )
  )
  INTO v_result;

  RETURN v_result;
END;
$$;


--
-- Name: get_fighter_types_with_cost(uuid, uuid, boolean, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_fighter_types_with_cost(p_gang_type_id uuid DEFAULT NULL::uuid, p_gang_affiliation_id uuid DEFAULT NULL::uuid, p_is_gang_addition boolean DEFAULT NULL::boolean, p_gang_id uuid DEFAULT NULL::uuid) RETURNS TABLE(id uuid, fighter_type text, fighter_subtypes jsonb, gang_type text, cost numeric, gang_type_id uuid, special_rules text[], movement numeric, weapon_skill numeric, ballistic_skill numeric, strength numeric, toughness numeric, wounds numeric, initiative numeric, leadership numeric, cool numeric, willpower numeric, intelligence numeric, attacks numeric, save numeric, min_count integer, max_count integer, alignment public.alignment, is_gang_addition boolean, alliance_id uuid, alliance_crew_name text, default_equipment jsonb, equipment_selection jsonb, total_cost numeric, specialisation jsonb, fighter_variant text, available_legacies jsonb, free_skill boolean, delegation_cost numeric, is_dramatis_personae boolean, edition_slug text, starting_xp numeric, is_vehicle boolean, is_gang_subtype boolean, gang_subtype_name text, is_granted_with_fighter boolean, is_associated_pet boolean, associated_pet_owner_id uuid)
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
    v_gang_type_id   uuid;
    v_gang_origin_id uuid;
    v_gang_subtypes  jsonb := '[]'::jsonb;
    v_has_gang       boolean := false;
BEGIN
    IF p_gang_id IS NOT NULL THEN
        -- The gang's own gang type, not p_gang_type_id, which the include-all caller passes NULL.
        SELECT g.gang_type_id, g.gang_origin_id, COALESCE(g.gang_subtypes, '[]'::jsonb)
          INTO v_gang_type_id, v_gang_origin_id, v_gang_subtypes
          FROM gangs g
         WHERE g.id = p_gang_id;

        -- SELECT INTO nulls every target when no row matches, discarding the '[]' initialiser;
        -- a NULL there would skip subtype and origin rules while gang-type rules still fired.
        v_has_gang := FOUND;
        IF NOT v_has_gang THEN
            v_gang_subtypes := '[]'::jsonb;
        END IF;
    END IF;

    RETURN QUERY
    WITH rules AS (
        -- Every non-NULL axis must match, as get_equipment_detailed_data does for its own tables.
        SELECT a.fighter_type_id, a.fighter_subtype, a.excluded, a.gang_subtype_id
        FROM fighter_type_availability a
        WHERE v_has_gang
          -- Gang additions are one pool for every gang: the gang is passed for its count limits,
          -- not to grant or deny.
          AND p_is_gang_addition IS NOT TRUE
          AND (a.gang_subtype_id IS NULL OR v_gang_subtypes ? a.gang_subtype_id::text)
          AND (a.gang_origin_id  IS NULL OR a.gang_origin_id = v_gang_origin_id)
          AND (a.gang_type_id    IS NULL OR a.gang_type_id  = v_gang_type_id)
    ),
    granted AS (
        -- DISTINCT ON so two subtypes granting the same fighter yield one row, not a duplicate.
        SELECT DISTINCT ON (r.fighter_type_id)
               r.fighter_type_id,
               gst.subtype AS subtype_name
        FROM rules r
        LEFT JOIN gang_subtype_types gst ON gst.id = r.gang_subtype_id
        WHERE NOT r.excluded
        ORDER BY r.fighter_type_id, gst.subtype NULLS LAST
    ),
    base AS (
    SELECT
        ft.id,
        ft.fighter_type,
        ft.fighter_subtypes,
        ft.gang_type,
        -- Use adjusted_cost if available, otherwise use original cost
        COALESCE(ftgc.adjusted_cost, ft.cost) as cost,
        ft.gang_type_id,
        ft.special_rules::text[],
        ft.movement,
        ft.weapon_skill,
        ft.ballistic_skill,
        ft.strength,
        ft.toughness,
        ft.wounds,
        ft.initiative,
        ft.leadership,
        ft.cool,
        ft.willpower,
        ft.intelligence,
        ft.attacks,
        ft.save,
        lim.min_count,
        lim.max_count,
        ft.alignment,
        ft.is_gang_addition,
        ft.alliance_id,
        ft.alliance_crew_name,
        (
            SELECT COALESCE(jsonb_agg(
                jsonb_build_object(
                    'id', e.id,
                    'equipment_name', e.equipment_name,
                    'equipment_type', e.equipment_type,
                    'equipment_category', e.equipment_category,
                    'cost', 0,
                    'availability', e.availability,
                    'is_editable', COALESCE(e.is_editable, false),
                    -- Grant options with names, so the add-fighter modal can offer a choice grant
                    'grants_equipment', CASE
                        WHEN e.grants_equipment->'options' IS NOT NULL THEN
                            jsonb_set(e.grants_equipment, '{options}', COALESCE((
                                SELECT jsonb_agg(opt || jsonb_build_object('equipment_name', COALESCE(ge.equipment_name, 'Unknown')) ORDER BY ord)
                                FROM jsonb_array_elements(e.grants_equipment->'options') WITH ORDINALITY AS o(opt, ord)
                                LEFT JOIN equipment ge ON ge.id = (opt->>'equipment_id')::uuid
                            ), '[]'::jsonb))
                        ELSE e.grants_equipment
                    END
                )
            ), '[]'::jsonb)
            FROM fighter_defaults fd
            JOIN equipment e ON e.id = fd.equipment_id
            WHERE fd.fighter_type_id = ft.id
        ) AS default_equipment,
        (
            SELECT 
                CASE 
                    WHEN fes.equipment_selection IS NOT NULL THEN
                        jsonb_build_object(
                            'single', jsonb_build_object(
                                'wargear', COALESCE(
                                    CASE 
                                        WHEN jsonb_typeof(fes.equipment_selection->'single'->'wargear') = 'array' 
                                             AND jsonb_array_length(fes.equipment_selection->'single'->'wargear') > 0
                                             AND jsonb_typeof(fes.equipment_selection->'single'->'wargear'->0) = 'array'
                                        THEN (
                                            SELECT jsonb_agg(
                                                (
                                                    SELECT jsonb_agg(
                                                        jsonb_build_object(
                                                            'id', (item_data->>'id')::uuid,
                                                            'equipment_name', e.equipment_name,
                                                            'equipment_type', e.equipment_type,
                                                            'equipment_category', e.equipment_category,
                                                            'cost', (item_data->>'cost')::numeric,
                                                            'quantity', (item_data->>'quantity')::integer,
                                                            'is_default', (item_data->>'is_default')::boolean,
                                                            'is_editable', COALESCE(e.is_editable, false),
                                                            'replacement_mode', item_data->>'replacement_mode',
                                                            'replacements', COALESCE(
                                                                (
                                                                    SELECT jsonb_agg(
                                                                        jsonb_build_object(
                                                                            'id', (repl->>'id')::uuid,
                                                                            'equipment_name', re.equipment_name,
                                                                            'equipment_type', re.equipment_type,
                                                                            'equipment_category', re.equipment_category,
                                                                            'cost', (repl->>'cost')::numeric,
                                                                            'max_quantity', (repl->>'max_quantity')::integer,
                                                                            'is_editable', COALESCE(re.is_editable, false)
                                                                        )
                                                                    )
                                                                    FROM jsonb_array_elements(item_data->'replacements') AS repl
                                                                    LEFT JOIN equipment re ON re.id = (repl->>'id')::uuid
                                                                    WHERE re.id IS NOT NULL
                                                                ),
                                                                '[]'::jsonb
                                                            )
                                                        )
                                                    )
                                                    FROM jsonb_array_elements(group_data) AS item_data
                                                    LEFT JOIN equipment e ON e.id = (item_data->>'id')::uuid
                                                    WHERE e.id IS NOT NULL
                                                )
                                            )
                                            FROM jsonb_array_elements(fes.equipment_selection->'single'->'wargear') AS group_data
                                            WHERE jsonb_array_length(group_data) > 0
                                        )
                                        ELSE (
                                            SELECT CASE 
                                                WHEN COUNT(*) > 0 THEN jsonb_build_array(jsonb_agg(
                                                    jsonb_build_object(
                                                        'id', (item_data->>'id')::uuid,
                                                        'equipment_name', e.equipment_name,
                                                        'equipment_type', e.equipment_type,
                                                        'equipment_category', e.equipment_category,
                                                        'cost', (item_data->>'cost')::numeric,
                                                        'quantity', (item_data->>'quantity')::integer,
                                                        'is_default', (item_data->>'is_default')::boolean,
                                                        'is_editable', COALESCE(e.is_editable, false),
                                                        'replacement_mode', item_data->>'replacement_mode',
                                                        'replacements', COALESCE(
                                                            (
                                                                SELECT jsonb_agg(
                                                                    jsonb_build_object(
                                                                        'id', (repl->>'id')::uuid,
                                                                        'equipment_name', re.equipment_name,
                                                                        'equipment_type', re.equipment_type,
                                                                        'equipment_category', re.equipment_category,
                                                                        'cost', (repl->>'cost')::numeric,
                                                                        'max_quantity', (repl->>'max_quantity')::integer,
                                                                        'is_editable', COALESCE(re.is_editable, false)
                                                                    )
                                                                )
                                                                FROM jsonb_array_elements(item_data->'replacements') AS repl
                                                                LEFT JOIN equipment re ON re.id = (repl->>'id')::uuid
                                                                WHERE re.id IS NOT NULL
                                                            ),
                                                            '[]'::jsonb
                                                        )
                                                    )
                                                ))
                                                ELSE '[]'::jsonb
                                            END
                                            FROM jsonb_array_elements(fes.equipment_selection->'single'->'wargear') AS item_data
                                            LEFT JOIN equipment e ON e.id = (item_data->>'id')::uuid
                                            WHERE e.id IS NOT NULL
                                        )
                                    END,
                                    '[]'::jsonb
                                ),
                                'weapons', COALESCE(
                                    CASE 
                                        WHEN jsonb_typeof(fes.equipment_selection->'single'->'weapons') = 'array' 
                                             AND jsonb_array_length(fes.equipment_selection->'single'->'weapons') > 0
                                             AND jsonb_typeof(fes.equipment_selection->'single'->'weapons'->0) = 'array'
                                        THEN (
                                            SELECT jsonb_agg(
                                                (
                                                    SELECT jsonb_agg(
                                                        jsonb_build_object(
                                                            'id', (item_data->>'id')::uuid,
                                                            'equipment_name', e.equipment_name,
                                                            'equipment_type', e.equipment_type,
                                                            'equipment_category', e.equipment_category,
                                                            'cost', (item_data->>'cost')::numeric,
                                                            'quantity', (item_data->>'quantity')::integer,
                                                            'is_default', (item_data->>'is_default')::boolean,
                                                            'is_editable', COALESCE(e.is_editable, false),
                                                            'replacement_mode', item_data->>'replacement_mode',
                                                            'replacements', COALESCE(
                                                                (
                                                                    SELECT jsonb_agg(
                                                                        jsonb_build_object(
                                                                            'id', (repl->>'id')::uuid,
                                                                            'equipment_name', re.equipment_name,
                                                                            'equipment_type', re.equipment_type,
                                                                            'equipment_category', re.equipment_category,
                                                                            'cost', (repl->>'cost')::numeric,
                                                                            'max_quantity', (repl->>'max_quantity')::integer,
                                                                            'is_editable', COALESCE(re.is_editable, false)
                                                                        )
                                                                    )
                                                                    FROM jsonb_array_elements(item_data->'replacements') AS repl
                                                                    LEFT JOIN equipment re ON re.id = (repl->>'id')::uuid
                                                                    WHERE re.id IS NOT NULL
                                                                ),
                                                                '[]'::jsonb
                                                            )
                                                        )
                                                    )
                                                    FROM jsonb_array_elements(group_data) AS item_data
                                                    LEFT JOIN equipment e ON e.id = (item_data->>'id')::uuid
                                                    WHERE e.id IS NOT NULL
                                                )
                                            )
                                            FROM jsonb_array_elements(fes.equipment_selection->'single'->'weapons') AS group_data
                                            WHERE jsonb_array_length(group_data) > 0
                                        )
                                        ELSE (
                                            SELECT CASE 
                                                WHEN COUNT(*) > 0 THEN jsonb_build_array(jsonb_agg(
                                                    jsonb_build_object(
                                                        'id', (item_data->>'id')::uuid,
                                                        'equipment_name', e.equipment_name,
                                                        'equipment_type', e.equipment_type,
                                                        'equipment_category', e.equipment_category,
                                                        'cost', (item_data->>'cost')::numeric,
                                                        'quantity', (item_data->>'quantity')::integer,
                                                        'is_default', (item_data->>'is_default')::boolean,
                                                        'is_editable', COALESCE(e.is_editable, false),
                                                        'replacement_mode', item_data->>'replacement_mode',
                                                        'replacements', COALESCE(
                                                            (
                                                                SELECT jsonb_agg(
                                                                    jsonb_build_object(
                                                                        'id', (repl->>'id')::uuid,
                                                                        'equipment_name', re.equipment_name,
                                                                        'equipment_type', re.equipment_type,
                                                                        'equipment_category', re.equipment_category,
                                                                        'cost', (repl->>'cost')::numeric,
                                                                        'max_quantity', (repl->>'max_quantity')::integer,
                                                                        'is_editable', COALESCE(re.is_editable, false)
                                                                    )
                                                                )
                                                                FROM jsonb_array_elements(item_data->'replacements') AS repl
                                                                LEFT JOIN equipment re ON re.id = (repl->>'id')::uuid
                                                                WHERE re.id IS NOT NULL
                                                            ),
                                                            '[]'::jsonb
                                                        )
                                                    )
                                                ))
                                                ELSE '[]'::jsonb
                                            END
                                            FROM jsonb_array_elements(fes.equipment_selection->'single'->'weapons') AS item_data
                                            LEFT JOIN equipment e ON e.id = (item_data->>'id')::uuid
                                            WHERE e.id IS NOT NULL
                                        )
                                    END,
                                    '[]'::jsonb
                                )
                            ),
                            'multiple', jsonb_build_object(
                                'wargear', COALESCE(
                                    CASE 
                                        WHEN jsonb_typeof(fes.equipment_selection->'multiple'->'wargear') = 'array' 
                                             AND jsonb_array_length(fes.equipment_selection->'multiple'->'wargear') > 0
                                             AND jsonb_typeof(fes.equipment_selection->'multiple'->'wargear'->0) = 'array'
                                        THEN (
                                            SELECT jsonb_agg(
                                                (
                                                    SELECT jsonb_agg(
                                                        jsonb_build_object(
                                                            'id', (item_data->>'id')::uuid,
                                                            'equipment_name', e.equipment_name,
                                                            'equipment_type', e.equipment_type,
                                                            'equipment_category', e.equipment_category,
                                                            'cost', (item_data->>'cost')::numeric,
                                                            'quantity', (item_data->>'quantity')::integer,
                                                            'is_default', (item_data->>'is_default')::boolean,
                                                            'is_editable', COALESCE(e.is_editable, false),
                                                            'replacement_mode', item_data->>'replacement_mode',
                                                            'replacements', COALESCE(
                                                                (
                                                                    SELECT jsonb_agg(
                                                                        jsonb_build_object(
                                                                            'id', (repl->>'id')::uuid,
                                                                            'equipment_name', re.equipment_name,
                                                                            'equipment_type', re.equipment_type,
                                                                            'equipment_category', re.equipment_category,
                                                                            'cost', (repl->>'cost')::numeric,
                                                                            'max_quantity', (repl->>'max_quantity')::integer,
                                                                            'is_editable', COALESCE(re.is_editable, false)
                                                                        )
                                                                    )
                                                                    FROM jsonb_array_elements(item_data->'replacements') AS repl
                                                                    LEFT JOIN equipment re ON re.id = (repl->>'id')::uuid
                                                                    WHERE re.id IS NOT NULL
                                                                ),
                                                                '[]'::jsonb
                                                            )
                                                        )
                                                    )
                                                    FROM jsonb_array_elements(group_data) AS item_data
                                                    LEFT JOIN equipment e ON e.id = (item_data->>'id')::uuid
                                                    WHERE e.id IS NOT NULL
                                                )
                                            )
                                            FROM jsonb_array_elements(fes.equipment_selection->'multiple'->'wargear') AS group_data
                                            WHERE jsonb_array_length(group_data) > 0
                                        )
                                        ELSE (
                                            SELECT CASE 
                                                WHEN COUNT(*) > 0 THEN jsonb_build_array(jsonb_agg(
                                                    jsonb_build_object(
                                                        'id', (item_data->>'id')::uuid,
                                                        'equipment_name', e.equipment_name,
                                                        'equipment_type', e.equipment_type,
                                                        'equipment_category', e.equipment_category,
                                                        'cost', (item_data->>'cost')::numeric,
                                                        'quantity', (item_data->>'quantity')::integer,
                                                        'is_default', (item_data->>'is_default')::boolean,
                                                        'is_editable', COALESCE(e.is_editable, false),
                                                        'replacement_mode', item_data->>'replacement_mode',
                                                        'replacements', COALESCE(
                                                            (
                                                                SELECT jsonb_agg(
                                                                    jsonb_build_object(
                                                                        'id', (repl->>'id')::uuid,
                                                                        'equipment_name', re.equipment_name,
                                                                        'equipment_type', re.equipment_type,
                                                                        'equipment_category', re.equipment_category,
                                                                        'cost', (repl->>'cost')::numeric,
                                                                        'max_quantity', (repl->>'max_quantity')::integer,
                                                                        'is_editable', COALESCE(re.is_editable, false)
                                                                    )
                                                                )
                                                                FROM jsonb_array_elements(item_data->'replacements') AS repl
                                                                LEFT JOIN equipment re ON re.id = (repl->>'id')::uuid
                                                                WHERE re.id IS NOT NULL
                                                            ),
                                                            '[]'::jsonb
                                                        )
                                                    )
                                                ))
                                                ELSE '[]'::jsonb
                                            END
                                            FROM jsonb_array_elements(fes.equipment_selection->'multiple'->'wargear') AS item_data
                                            LEFT JOIN equipment e ON e.id = (item_data->>'id')::uuid
                                            WHERE e.id IS NOT NULL
                                        )
                                    END,
                                    '[]'::jsonb
                                ),
                                'weapons', COALESCE(
                                    CASE 
                                        WHEN jsonb_typeof(fes.equipment_selection->'multiple'->'weapons') = 'array' 
                                             AND jsonb_array_length(fes.equipment_selection->'multiple'->'weapons') > 0
                                             AND jsonb_typeof(fes.equipment_selection->'multiple'->'weapons'->0) = 'array'
                                        THEN (
                                            SELECT jsonb_agg(
                                                (
                                                    SELECT jsonb_agg(
                                                        jsonb_build_object(
                                                            'id', (item_data->>'id')::uuid,
                                                            'equipment_name', e.equipment_name,
                                                            'equipment_type', e.equipment_type,
                                                            'equipment_category', e.equipment_category,
                                                            'cost', (item_data->>'cost')::numeric,
                                                            'quantity', (item_data->>'quantity')::integer,
                                                            'is_default', (item_data->>'is_default')::boolean,
                                                            'is_editable', COALESCE(e.is_editable, false),
                                                            'replacement_mode', item_data->>'replacement_mode',
                                                            'replacements', COALESCE(
                                                                (
                                                                    SELECT jsonb_agg(
                                                                        jsonb_build_object(
                                                                            'id', (repl->>'id')::uuid,
                                                                            'equipment_name', re.equipment_name,
                                                                            'equipment_type', re.equipment_type,
                                                                            'equipment_category', re.equipment_category,
                                                                            'cost', (repl->>'cost')::numeric,
                                                                            'max_quantity', (repl->>'max_quantity')::integer,
                                                                            'is_editable', COALESCE(re.is_editable, false)
                                                                        )
                                                                    )
                                                                    FROM jsonb_array_elements(item_data->'replacements') AS repl
                                                                    LEFT JOIN equipment re ON re.id = (repl->>'id')::uuid
                                                                    WHERE re.id IS NOT NULL
                                                                ),
                                                                '[]'::jsonb
                                                            )
                                                        )
                                                    )
                                                    FROM jsonb_array_elements(group_data) AS item_data
                                                    LEFT JOIN equipment e ON e.id = (item_data->>'id')::uuid
                                                    WHERE e.id IS NOT NULL
                                                )
                                            )
                                            FROM jsonb_array_elements(fes.equipment_selection->'multiple'->'weapons') AS group_data
                                            WHERE jsonb_array_length(group_data) > 0
                                        )
                                        ELSE (
                                            SELECT CASE 
                                                WHEN COUNT(*) > 0 THEN jsonb_build_array(jsonb_agg(
                                                    jsonb_build_object(
                                                        'id', (item_data->>'id')::uuid,
                                                        'equipment_name', e.equipment_name,
                                                        'equipment_type', e.equipment_type,
                                                        'equipment_category', e.equipment_category,
                                                        'cost', (item_data->>'cost')::numeric,
                                                        'quantity', (item_data->>'quantity')::integer,
                                                        'is_default', (item_data->>'is_default')::boolean,
                                                        'is_editable', COALESCE(e.is_editable, false),
                                                        'replacement_mode', item_data->>'replacement_mode',
                                                        'replacements', COALESCE(
                                                            (
                                                                SELECT jsonb_agg(
                                                                    jsonb_build_object(
                                                                        'id', (repl->>'id')::uuid,
                                                                        'equipment_name', re.equipment_name,
                                                                        'equipment_type', re.equipment_type,
                                                                        'equipment_category', re.equipment_category,
                                                                        'cost', (repl->>'cost')::numeric,
                                                                        'max_quantity', (repl->>'max_quantity')::integer,
                                                                        'is_editable', COALESCE(re.is_editable, false)
                                                                    )
                                                                )
                                                                FROM jsonb_array_elements(item_data->'replacements') AS repl
                                                                LEFT JOIN equipment re ON re.id = (repl->>'id')::uuid
                                                                WHERE re.id IS NOT NULL
                                                            ),
                                                            '[]'::jsonb
                                                        )
                                                    )
                                                ))
                                                ELSE '[]'::jsonb
                                            END
                                            FROM jsonb_array_elements(fes.equipment_selection->'multiple'->'weapons') AS item_data
                                            LEFT JOIN equipment e ON e.id = (item_data->>'id')::uuid
                                            WHERE e.id IS NOT NULL
                                        )
                                    END,
                                    '[]'::jsonb
                                )
                            ),
                            'optional', jsonb_build_object(
                                'wargear', COALESCE(
                                    CASE 
                                        WHEN jsonb_typeof(fes.equipment_selection->'optional'->'wargear') = 'array' 
                                             AND jsonb_array_length(fes.equipment_selection->'optional'->'wargear') > 0
                                             AND jsonb_typeof(fes.equipment_selection->'optional'->'wargear'->0) = 'array'
                                        THEN (
                                            SELECT jsonb_agg(
                                                (
                                                    SELECT jsonb_agg(
                                                        jsonb_build_object(
                                                            'id', (item_data->>'id')::uuid,
                                                            'equipment_name', e.equipment_name,
                                                            'equipment_type', e.equipment_type,
                                                            'equipment_category', e.equipment_category,
                                                            'cost', (item_data->>'cost')::numeric,
                                                            'quantity', (item_data->>'quantity')::integer,
                                                            'is_default', (item_data->>'is_default')::boolean,
                                                            'is_editable', COALESCE(e.is_editable, false),
                                                            'replacement_mode', item_data->>'replacement_mode',
                                                            'replacements', COALESCE(
                                                                (
                                                                    SELECT jsonb_agg(
                                                                        jsonb_build_object(
                                                                            'id', (repl->>'id')::uuid,
                                                                            'equipment_name', re.equipment_name,
                                                                            'equipment_type', re.equipment_type,
                                                                            'equipment_category', re.equipment_category,
                                                                            'cost', (repl->>'cost')::numeric,
                                                                            'max_quantity', (repl->>'max_quantity')::integer,
                                                                            'is_editable', COALESCE(re.is_editable, false)
                                                                        )
                                                                    )
                                                                    FROM jsonb_array_elements(item_data->'replacements') AS repl
                                                                    LEFT JOIN equipment re ON re.id = (repl->>'id')::uuid
                                                                    WHERE re.id IS NOT NULL
                                                                ),
                                                                '[]'::jsonb
                                                            )
                                                        )
                                                    )
                                                    FROM jsonb_array_elements(group_data) AS item_data
                                                    LEFT JOIN equipment e ON e.id = (item_data->>'id')::uuid
                                                    WHERE e.id IS NOT NULL
                                                )
                                            )
                                            FROM jsonb_array_elements(fes.equipment_selection->'optional'->'wargear') AS group_data
                                            WHERE jsonb_array_length(group_data) > 0
                                        )
                                        ELSE (
                                            SELECT CASE 
                                                WHEN COUNT(*) > 0 THEN jsonb_build_array(jsonb_agg(
                                                    jsonb_build_object(
                                                        'id', (item_data->>'id')::uuid,
                                                        'equipment_name', e.equipment_name,
                                                        'equipment_type', e.equipment_type,
                                                        'equipment_category', e.equipment_category,
                                                        'cost', (item_data->>'cost')::numeric,
                                                        'quantity', (item_data->>'quantity')::integer,
                                                        'is_default', (item_data->>'is_default')::boolean,
                                                        'is_editable', COALESCE(e.is_editable, false),
                                                        'replacement_mode', item_data->>'replacement_mode',
                                                        'replacements', COALESCE(
                                                            (
                                                                SELECT jsonb_agg(
                                                                    jsonb_build_object(
                                                                        'id', (repl->>'id')::uuid,
                                                                        'equipment_name', re.equipment_name,
                                                                        'equipment_type', re.equipment_type,
                                                                        'equipment_category', re.equipment_category,
                                                                        'cost', (repl->>'cost')::numeric,
                                                                        'max_quantity', (repl->>'max_quantity')::integer,
                                                                        'is_editable', COALESCE(re.is_editable, false)
                                                                    )
                                                                )
                                                                FROM jsonb_array_elements(item_data->'replacements') AS repl
                                                                LEFT JOIN equipment re ON re.id = (repl->>'id')::uuid
                                                                WHERE re.id IS NOT NULL
                                                            ),
                                                            '[]'::jsonb
                                                        )
                                                    )
                                                ))
                                                ELSE '[]'::jsonb
                                            END
                                            FROM jsonb_array_elements(fes.equipment_selection->'optional'->'wargear') AS item_data
                                            LEFT JOIN equipment e ON e.id = (item_data->>'id')::uuid
                                            WHERE e.id IS NOT NULL
                                        )
                                    END,
                                    '[]'::jsonb
                                ),
                                'weapons', COALESCE(
                                    CASE 
                                        WHEN jsonb_typeof(fes.equipment_selection->'optional'->'weapons') = 'array' 
                                             AND jsonb_array_length(fes.equipment_selection->'optional'->'weapons') > 0
                                             AND jsonb_typeof(fes.equipment_selection->'optional'->'weapons'->0) = 'array'
                                        THEN (
                                            SELECT jsonb_agg(
                                                (
                                                    SELECT jsonb_agg(
                                                        jsonb_build_object(
                                                            'id', (item_data->>'id')::uuid,
                                                            'equipment_name', e.equipment_name,
                                                            'equipment_type', e.equipment_type,
                                                            'equipment_category', e.equipment_category,
                                                            'cost', (item_data->>'cost')::numeric,
                                                            'quantity', (item_data->>'quantity')::integer,
                                                            'is_default', (item_data->>'is_default')::boolean,
                                                            'is_editable', COALESCE(e.is_editable, false),
                                                            'replacement_mode', item_data->>'replacement_mode',
                                                            'replacements', COALESCE(
                                                                (
                                                                    SELECT jsonb_agg(
                                                                        jsonb_build_object(
                                                                            'id', (repl->>'id')::uuid,
                                                                            'equipment_name', re.equipment_name,
                                                                            'equipment_type', re.equipment_type,
                                                                            'equipment_category', re.equipment_category,
                                                                            'cost', (repl->>'cost')::numeric,
                                                                            'max_quantity', (repl->>'max_quantity')::integer,
                                                                            'is_editable', COALESCE(re.is_editable, false)
                                                                        )
                                                                    )
                                                                    FROM jsonb_array_elements(item_data->'replacements') AS repl
                                                                    LEFT JOIN equipment re ON re.id = (repl->>'id')::uuid
                                                                    WHERE re.id IS NOT NULL
                                                                ),
                                                                '[]'::jsonb
                                                            )
                                                        )
                                                    )
                                                    FROM jsonb_array_elements(group_data) AS item_data
                                                    LEFT JOIN equipment e ON e.id = (item_data->>'id')::uuid
                                                    WHERE e.id IS NOT NULL
                                                )
                                            )
                                            FROM jsonb_array_elements(fes.equipment_selection->'optional'->'weapons') AS group_data
                                            WHERE jsonb_array_length(group_data) > 0
                                        )
                                        ELSE (
                                            SELECT CASE 
                                                WHEN COUNT(*) > 0 THEN jsonb_build_array(jsonb_agg(
                                                    jsonb_build_object(
                                                        'id', (item_data->>'id')::uuid,
                                                        'equipment_name', e.equipment_name,
                                                        'equipment_type', e.equipment_type,
                                                        'equipment_category', e.equipment_category,
                                                        'cost', (item_data->>'cost')::numeric,
                                                        'quantity', (item_data->>'quantity')::integer,
                                                        'is_default', (item_data->>'is_default')::boolean,
                                                        'is_editable', COALESCE(e.is_editable, false),
                                                        'replacement_mode', item_data->>'replacement_mode',
                                                        'replacements', COALESCE(
                                                            (
                                                                SELECT jsonb_agg(
                                                                    jsonb_build_object(
                                                                        'id', (repl->>'id')::uuid,
                                                                        'equipment_name', re.equipment_name,
                                                                        'equipment_type', re.equipment_type,
                                                                        'equipment_category', re.equipment_category,
                                                                        'cost', (repl->>'cost')::numeric,
                                                                        'max_quantity', (repl->>'max_quantity')::integer,
                                                                        'is_editable', COALESCE(re.is_editable, false)
                                                                    )
                                                                )
                                                                FROM jsonb_array_elements(item_data->'replacements') AS repl
                                                                LEFT JOIN equipment re ON re.id = (repl->>'id')::uuid
                                                                WHERE re.id IS NOT NULL
                                                            ),
                                                            '[]'::jsonb
                                                        )
                                                    )
                                                ))
                                                ELSE '[]'::jsonb
                                            END
                                            FROM jsonb_array_elements(fes.equipment_selection->'optional'->'weapons') AS item_data
                                            LEFT JOIN equipment e ON e.id = (item_data->>'id')::uuid
                                            WHERE e.id IS NOT NULL
                                        )
                                    END,
                                    '[]'::jsonb
                                )
                            ),
                            'optional_single', jsonb_build_object(
                                'wargear', COALESCE(
                                    CASE 
                                        WHEN jsonb_typeof(fes.equipment_selection->'optional_single'->'wargear') = 'array' 
                                             AND jsonb_array_length(fes.equipment_selection->'optional_single'->'wargear') > 0
                                             AND jsonb_typeof(fes.equipment_selection->'optional_single'->'wargear'->0) = 'array'
                                        THEN (
                                            SELECT jsonb_agg(
                                                (
                                                    SELECT jsonb_agg(
                                                        jsonb_build_object(
                                                            'id', (item_data->>'id')::uuid,
                                                            'equipment_name', e.equipment_name,
                                                            'equipment_type', e.equipment_type,
                                                            'equipment_category', e.equipment_category,
                                                            'cost', (item_data->>'cost')::numeric,
                                                            'quantity', (item_data->>'quantity')::integer,
                                                            'is_default', (item_data->>'is_default')::boolean,
                                                            'is_editable', COALESCE(e.is_editable, false),
                                                            'replacement_mode', item_data->>'replacement_mode',
                                                            'replacements', COALESCE(
                                                                (
                                                                    SELECT jsonb_agg(
                                                                        jsonb_build_object(
                                                                            'id', (repl->>'id')::uuid,
                                                                            'equipment_name', re.equipment_name,
                                                                            'equipment_type', re.equipment_type,
                                                                            'equipment_category', re.equipment_category,
                                                                            'cost', (repl->>'cost')::numeric,
                                                                            'max_quantity', (repl->>'max_quantity')::integer,
                                                                            'is_editable', COALESCE(re.is_editable, false)
                                                                        )
                                                                    )
                                                                    FROM jsonb_array_elements(item_data->'replacements') AS repl
                                                                    LEFT JOIN equipment re ON re.id = (repl->>'id')::uuid
                                                                    WHERE re.id IS NOT NULL
                                                                ),
                                                                '[]'::jsonb
                                                            )
                                                        )
                                                    )
                                                    FROM jsonb_array_elements(group_data) AS item_data
                                                    LEFT JOIN equipment e ON e.id = (item_data->>'id')::uuid
                                                    WHERE e.id IS NOT NULL
                                                )
                                            )
                                            FROM jsonb_array_elements(fes.equipment_selection->'optional_single'->'wargear') AS group_data
                                            WHERE jsonb_array_length(group_data) > 0
                                        )
                                        ELSE (
                                            SELECT CASE 
                                                WHEN COUNT(*) > 0 THEN jsonb_build_array(jsonb_agg(
                                                    jsonb_build_object(
                                                        'id', (item_data->>'id')::uuid,
                                                        'equipment_name', e.equipment_name,
                                                        'equipment_type', e.equipment_type,
                                                        'equipment_category', e.equipment_category,
                                                        'cost', (item_data->>'cost')::numeric,
                                                        'quantity', (item_data->>'quantity')::integer,
                                                        'is_default', (item_data->>'is_default')::boolean,
                                                        'is_editable', COALESCE(e.is_editable, false),
                                                        'replacement_mode', item_data->>'replacement_mode',
                                                        'replacements', COALESCE(
                                                            (
                                                                SELECT jsonb_agg(
                                                                    jsonb_build_object(
                                                                        'id', (repl->>'id')::uuid,
                                                                        'equipment_name', re.equipment_name,
                                                                        'equipment_type', re.equipment_type,
                                                                        'equipment_category', re.equipment_category,
                                                                        'cost', (repl->>'cost')::numeric,
                                                                        'max_quantity', (repl->>'max_quantity')::integer,
                                                                        'is_editable', COALESCE(re.is_editable, false)
                                                                    )
                                                                )
                                                                FROM jsonb_array_elements(item_data->'replacements') AS repl
                                                                LEFT JOIN equipment re ON re.id = (repl->>'id')::uuid
                                                                WHERE re.id IS NOT NULL
                                                            ),
                                                            '[]'::jsonb
                                                        )
                                                    )
                                                ))
                                                ELSE '[]'::jsonb
                                            END
                                            FROM jsonb_array_elements(fes.equipment_selection->'optional_single'->'wargear') AS item_data
                                            LEFT JOIN equipment e ON e.id = (item_data->>'id')::uuid
                                            WHERE e.id IS NOT NULL
                                        )
                                    END,
                                    '[]'::jsonb
                                ),
                                'weapons', COALESCE(
                                    CASE 
                                        WHEN jsonb_typeof(fes.equipment_selection->'optional_single'->'weapons') = 'array' 
                                             AND jsonb_array_length(fes.equipment_selection->'optional_single'->'weapons') > 0
                                             AND jsonb_typeof(fes.equipment_selection->'optional_single'->'weapons'->0) = 'array'
                                        THEN (
                                            SELECT jsonb_agg(
                                                (
                                                    SELECT jsonb_agg(
                                                        jsonb_build_object(
                                                            'id', (item_data->>'id')::uuid,
                                                            'equipment_name', e.equipment_name,
                                                            'equipment_type', e.equipment_type,
                                                            'equipment_category', e.equipment_category,
                                                            'cost', (item_data->>'cost')::numeric,
                                                            'quantity', (item_data->>'quantity')::integer,
                                                            'is_default', (item_data->>'is_default')::boolean,
                                                            'is_editable', COALESCE(e.is_editable, false),
                                                            'replacement_mode', item_data->>'replacement_mode',
                                                            'replacements', COALESCE(
                                                                (
                                                                    SELECT jsonb_agg(
                                                                        jsonb_build_object(
                                                                            'id', (repl->>'id')::uuid,
                                                                            'equipment_name', re.equipment_name,
                                                                            'equipment_type', re.equipment_type,
                                                                            'equipment_category', re.equipment_category,
                                                                            'cost', (repl->>'cost')::numeric,
                                                                            'max_quantity', (repl->>'max_quantity')::integer,
                                                                            'is_editable', COALESCE(re.is_editable, false)
                                                                        )
                                                                    )
                                                                    FROM jsonb_array_elements(item_data->'replacements') AS repl
                                                                    LEFT JOIN equipment re ON re.id = (repl->>'id')::uuid
                                                                    WHERE re.id IS NOT NULL
                                                                ),
                                                                '[]'::jsonb
                                                            )
                                                        )
                                                    )
                                                    FROM jsonb_array_elements(group_data) AS item_data
                                                    LEFT JOIN equipment e ON e.id = (item_data->>'id')::uuid
                                                    WHERE e.id IS NOT NULL
                                                )
                                            )
                                            FROM jsonb_array_elements(fes.equipment_selection->'optional_single'->'weapons') AS group_data
                                            WHERE jsonb_array_length(group_data) > 0
                                        )
                                        ELSE (
                                            SELECT CASE 
                                                WHEN COUNT(*) > 0 THEN jsonb_build_array(jsonb_agg(
                                                    jsonb_build_object(
                                                        'id', (item_data->>'id')::uuid,
                                                        'equipment_name', e.equipment_name,
                                                        'equipment_type', e.equipment_type,
                                                        'equipment_category', e.equipment_category,
                                                        'cost', (item_data->>'cost')::numeric,
                                                        'quantity', (item_data->>'quantity')::integer,
                                                        'is_default', (item_data->>'is_default')::boolean,
                                                        'is_editable', COALESCE(e.is_editable, false),
                                                        'replacement_mode', item_data->>'replacement_mode',
                                                        'replacements', COALESCE(
                                                            (
                                                                SELECT jsonb_agg(
                                                                    jsonb_build_object(
                                                                        'id', (repl->>'id')::uuid,
                                                                        'equipment_name', re.equipment_name,
                                                                        'equipment_type', re.equipment_type,
                                                                        'equipment_category', re.equipment_category,
                                                                        'cost', (repl->>'cost')::numeric,
                                                                        'max_quantity', (repl->>'max_quantity')::integer,
                                                                        'is_editable', COALESCE(re.is_editable, false)
                                                                    )
                                                                )
                                                                FROM jsonb_array_elements(item_data->'replacements') AS repl
                                                                LEFT JOIN equipment re ON re.id = (repl->>'id')::uuid
                                                                WHERE re.id IS NOT NULL
                                                            ),
                                                            '[]'::jsonb
                                                        )
                                                    )
                                                ))
                                                ELSE '[]'::jsonb
                                            END
                                            FROM jsonb_array_elements(fes.equipment_selection->'optional_single'->'weapons') AS item_data
                                            LEFT JOIN equipment e ON e.id = (item_data->>'id')::uuid
                                            WHERE e.id IS NOT NULL
                                        )
                                    END,
                                    '[]'::jsonb
                                )
                            )
                        )
                    ELSE NULL
                END
            FROM fighter_equipment_selections fes
            WHERE fes.fighter_type_id = ft.id
            LIMIT 1
        ) AS equipment_selection,
        -- Use adjusted_cost for total_cost if available, otherwise use original cost
        COALESCE(ftgc.adjusted_cost, ft.cost) AS total_cost,
        CASE
            WHEN fspec.id IS NOT NULL THEN
                jsonb_build_object(
                    'id', fspec.id,
                    'specialisation_name', fspec.specialisation_name
                )
            ELSE NULL
        END AS specialisation,
        ft.fighter_variant,
        COALESCE(
            (
                SELECT jsonb_agg(
                    jsonb_build_object(
                        'id', fgl.id,
                        'name', fgl.name
                    )
                )
                FROM fighter_type_gang_legacies ftgl
                JOIN fighter_gang_legacy fgl ON fgl.id = ftgl.fighter_gang_legacy_id
                WHERE ftgl.fighter_type_id = ft.id
            ),
            '[]'::jsonb
        ) AS available_legacies,
        ft.free_skill,
        ft.delegation_cost,
        ft.is_dramatis_personae,
        ed.slug AS edition_slug,
        ft.starting_xp,
        ft.is_vehicle,
        (g.subtype_name IS NOT NULL) AS is_gang_subtype,
        g.subtype_name AS gang_subtype_name
    FROM fighter_types ft
    LEFT JOIN fighter_type_gang_cost ftgc ON ftgc.fighter_type_id = ft.id
        AND ftgc.gang_type_id = p_gang_type_id
        AND (ftgc.gang_affiliation_id IS NULL OR ftgc.gang_affiliation_id = p_gang_affiliation_id)
    LEFT JOIN fighter_specialisations fspec ON fspec.id = ft.fighter_specialisation_id
    LEFT JOIN editions ed ON ed.id = ft.edition_id
    LEFT JOIN granted g ON g.fighter_type_id = ft.id
    -- The most specific rule wins whole: gang subtype, then origin, then gang type, then a rule
    -- for every gang. Without a gang only the every-gang rules can match. Two equally specific
    -- rules can both match (a gang with two subtypes); id breaks the tie so the pick is stable.
    LEFT JOIN LATERAL (
        SELECT cl.min_count, cl.max_count
        FROM count_limits cl
        WHERE cl.fighter_type_id = ft.id
          AND (cl.gang_type_id    IS NULL OR cl.gang_type_id   = v_gang_type_id)
          AND (cl.gang_origin_id  IS NULL OR cl.gang_origin_id = v_gang_origin_id)
          AND (cl.gang_subtype_id IS NULL OR v_gang_subtypes ? cl.gang_subtype_id::text)
        ORDER BY (cl.gang_subtype_id IS NOT NULL) DESC,
                 (cl.gang_origin_id  IS NOT NULL) DESC,
                 (cl.gang_type_id    IS NOT NULL) DESC,
                 cl.id
        LIMIT 1
    ) lim ON true
    WHERE
        (
            CASE
                -- Gang additions: cross-gang pool, filtered only by the flag
                WHEN p_is_gang_addition = true THEN ft.is_gang_addition = true
                -- Roster: fighters belonging to this gang type (plus affiliation-cost
                -- overrides). Matches the previous get_add_fighter_details behaviour,
                -- including this gang type's own gang-addition-flagged fighters.
                WHEN p_is_gang_addition = false THEN (
                    ft.gang_type_id = p_gang_type_id
                    OR (ftgc.fighter_type_id IS NOT NULL
                        AND ftgc.gang_affiliation_id IS NOT NULL
                        AND ftgc.gang_affiliation_id = p_gang_affiliation_id)
                )
                -- Include-all (both params NULL): every fighter type
                ELSE true
            END
            AND NOT EXISTS (
                SELECT 1
                FROM rules r
                WHERE r.excluded
                  -- A deny only removes the gang's own gang type's fighters; without the anchor
                  -- an include-all call would strip every match in the game.
                  AND ft.gang_type_id = v_gang_type_id
                  AND (
                      r.fighter_type_id = ft.id
                      OR (r.fighter_subtype IS NOT NULL
                          AND ft.fighter_subtypes ? r.fighter_subtype)
                  )
            )
        )
        -- Outside the parens so a grant survives a deny, and reaches the hidden 'Subtype: <name>'
        -- pools the CASE above excludes.
        OR g.fighter_type_id IS NOT NULL
    ),
    -- One row per pet whose exotic_beasts equipment is default gear on another fighter type.
    -- owner_id is set when one of those fighter types is a dramatis personae: prefer a gang
    -- addition, then the lowest id, so the pick does not depend on scan order.
    -- Only the gang-additions picker reads owner_id, and its result set is the gang additions,
    -- so this matches "owner present in this result" without a second read of base.
    pet_grants AS (
        SELECT
            eb.fighter_type_id AS pet_id,
            (array_agg(fd.fighter_type_id ORDER BY owner.is_gang_addition DESC NULLS LAST, fd.fighter_type_id)
                FILTER (WHERE owner.is_dramatis_personae))[1] AS owner_id
        FROM exotic_beasts eb
        JOIN fighter_defaults fd
          ON fd.equipment_id = eb.equipment_id
         AND fd.fighter_type_id IS DISTINCT FROM eb.fighter_type_id
        JOIN fighter_types owner ON owner.id = fd.fighter_type_id
        WHERE eb.fighter_type_id IS NOT NULL
        GROUP BY eb.fighter_type_id
    )
    SELECT
        base.*,
        (pg.pet_id IS NOT NULL) AS is_granted_with_fighter,
        (pg.owner_id IS NOT NULL) AS is_associated_pet,
        pg.owner_id AS associated_pet_owner_id
    FROM base
    LEFT JOIN pet_grants pg ON pg.pet_id = base.id;
END;
$$;


--
-- Name: get_gang_details(uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_gang_details(p_gang_id uuid) RETURNS TABLE(id uuid, name text, gang_type text, gang_type_id uuid, gang_colour text, credits numeric, reputation numeric, rating numeric, alignment public.alignment, positioning jsonb, note text, stash json, created_at timestamp with time zone, last_updated timestamp with time zone, fighters json, campaigns json, vehicles json, alliance_id uuid, alliance_name text, alliance_type text, gang_subtypes json, edition_slug text)
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
   RETURN QUERY
   WITH fighter_ids AS (
       SELECT f.id AS f_id
       FROM fighters f
       WHERE f.gang_id = p_gang_id
   ),
   -- Two indexed lookups joined by UNION, not one OR: with an OR the planner
   -- cannot estimate the vehicle count, so it walks whole vehicle_id indexes on
   -- fighter_equipment and fighter_effects, and sequentially scans
   -- fighter_effect_modifiers for the vehicles' effects.
   vehicle_ids AS (
       SELECT v.id AS v_id
       FROM vehicles v
       WHERE v.gang_id = p_gang_id
       UNION
       SELECT v.id
       FROM vehicles v
       WHERE v.fighter_id IN (SELECT f_id FROM fighter_ids)
   ),
   -- Every fighter_equipment row of the gang's fighters and vehicles. An OR of
   -- fighter_id and vehicle_id forces a sequential scan of the whole table.
   gang_equipment_ids AS (
       SELECT fe.id AS fe_id
       FROM fighter_equipment fe
       WHERE fe.fighter_id IN (SELECT f_id FROM fighter_ids)
       UNION
       SELECT fe.id
       FROM fighter_equipment fe
       WHERE fe.vehicle_id IN (SELECT v_id FROM vehicle_ids)
   ),
   gang_fighters AS (
       SELECT
           f.id AS f_id,
           f.gang_id,
           f.fighter_name,
           f.label,
           f.fighter_type,
           f.fighter_type_id,
           f.fighter_subtypes,
           f.fighter_specialisation_id,
           f.fighter_variant,
           f.xp,
           f.kills,
           f.position,
           f.movement,
           f.weapon_skill,
           f.ballistic_skill,
           f.strength,
           f.toughness,
           f.wounds,
           f.initiative,
           f.attacks,
           f.leadership,
           f.cool,
           f.willpower,
           f.intelligence,
           f.credits as base_credits,
           f.cost_adjustment,
           f.special_rules,
           f.note,
           f.killed,
           f.starved,
           f.retired,
           f.enslaved,
           f.recovery,
           f.free_skill,
           f.image_url
       FROM fighters f
       WHERE f.id IN (SELECT f_id FROM fighter_ids)
   ),
   fighter_effect_modifier_agg AS (
       SELECT 
           fem.fighter_effect_id,
           json_agg(
               json_build_object(
                   'id', fem.id,
                   'fighter_effect_id', fem.fighter_effect_id,
                   'stat_name', fem.stat_name,
                   'numeric_value', fem.numeric_value
               )
           ) as modifiers
       FROM fighter_effect_modifiers fem
       WHERE fem.fighter_effect_id IN (
           SELECT fe.id 
           FROM fighter_effects fe
           WHERE fe.fighter_id IN (SELECT f_id FROM fighter_ids)
       )
       GROUP BY fem.fighter_effect_id
   ),
   vehicle_effect_modifier_agg AS (
       SELECT 
           fem.fighter_effect_id,
           json_agg(
               json_build_object(
                   'id', fem.id,
                   'fighter_effect_id', fem.fighter_effect_id,
                   'stat_name', fem.stat_name,
                   'numeric_value', fem.numeric_value
               )
           ) as modifiers
       FROM fighter_effect_modifiers fem
       WHERE fem.fighter_effect_id IN (
           SELECT fe.id 
           FROM fighter_effects fe
           WHERE fe.vehicle_id IN (SELECT v_id FROM vehicle_ids)
       )
       GROUP BY fem.fighter_effect_id
   ),
   fighter_effects_raw AS (
       SELECT 
           fe.id,
           fe.fighter_id,
           NULL::uuid as vehicle_id,
           fe.effect_name,
           fe.type_specific_data,
           fe.created_at,
           fe.updated_at,
           fet.effect_name as effect_type_name,
           fet.id as effect_type_id,
           fec.category_name,
           fec.id as category_id,
           COALESCE(fem.modifiers, '[]'::json) as modifiers
       FROM fighter_effects fe
       LEFT JOIN fighter_effect_types fet ON fe.fighter_effect_type_id = fet.id
       LEFT JOIN fighter_effect_categories fec ON fet.fighter_effect_category_id = fec.id
       LEFT JOIN fighter_effect_modifier_agg fem ON fem.fighter_effect_id = fe.id
       WHERE fe.fighter_id IN (SELECT f_id FROM fighter_ids)
   ),
   vehicle_effects_raw AS (
       SELECT 
           fe.id,
           NULL::uuid as fighter_id,
           fe.vehicle_id,
           fe.effect_name,
           fe.type_specific_data,
           fe.created_at,
           fe.updated_at,
           fet.effect_name as effect_type_name,
           fet.id as effect_type_id,
           fec.category_name,
           fec.id as category_id,
           COALESCE(vem.modifiers, '[]'::json) as modifiers
       FROM fighter_effects fe
       LEFT JOIN fighter_effect_types fet ON fe.fighter_effect_type_id = fet.id
       LEFT JOIN fighter_effect_categories fec ON fet.fighter_effect_category_id = fec.id
       LEFT JOIN vehicle_effect_modifier_agg vem ON vem.fighter_effect_id = fe.id
       WHERE fe.vehicle_id IN (SELECT v_id FROM vehicle_ids)
   ),
   fighter_effect_categories AS (
       SELECT DISTINCT 
           fer.fighter_id,
           COALESCE(fer.category_name, 'uncategorized') as category_name
       FROM fighter_effects_raw fer
   ),
   vehicle_effect_categories AS (
       SELECT DISTINCT 
           ver.vehicle_id,
           COALESCE(ver.category_name, 'uncategorized') as category_name
       FROM vehicle_effects_raw ver
   ),
   fighter_effects_by_category AS (
       SELECT 
           fer.fighter_id,
           COALESCE(fer.category_name, 'uncategorized') as category_name,
           json_agg(
               json_build_object(
                   'id', fer.id,
                   'effect_name', fer.effect_name,
                   'type_specific_data', fer.type_specific_data,
                   'created_at', fer.created_at,
                   'updated_at', fer.updated_at,
                   'fighter_effect_modifiers', fer.modifiers
               )
           ) as effects
       FROM fighter_effects_raw fer
       GROUP BY fer.fighter_id, COALESCE(fer.category_name, 'uncategorized')
   ),
   vehicle_effects_by_category AS (
       SELECT 
           ver.vehicle_id,
           COALESCE(ver.category_name, 'uncategorized') as category_name,
           json_agg(
               json_build_object(
                   'id', ver.id,
                   'effect_name', ver.effect_name,
                   'type_specific_data', ver.type_specific_data,
                   'created_at', ver.created_at,
                   'updated_at', ver.updated_at,
                   'fighter_effect_modifiers', ver.modifiers
               )
           ) as effects
       FROM vehicle_effects_raw ver
       GROUP BY ver.vehicle_id, COALESCE(ver.category_name, 'uncategorized')
   ),
   fighter_effects AS (
       SELECT 
           fec.fighter_id,
           json_object_agg(
               fec.category_name,
               COALESCE(
                   (SELECT febc.effects 
                    FROM fighter_effects_by_category febc 
                    WHERE febc.fighter_id = fec.fighter_id 
                    AND febc.category_name = fec.category_name),
                   '[]'::json
               )
           ) as effects
       FROM fighter_effect_categories fec
       GROUP BY fec.fighter_id
   ),
   vehicle_effects AS (
       SELECT 
           vec.vehicle_id,
           json_object_agg(
               vec.category_name,
               COALESCE(
                   (SELECT vebc.effects 
                    FROM vehicle_effects_by_category vebc 
                    WHERE vebc.vehicle_id = vec.vehicle_id 
                    AND vebc.category_name = vec.category_name),
                   '[]'::json
               )
           ) as effects
       FROM vehicle_effect_categories vec
       GROUP BY vec.vehicle_id
   ),
   fighter_effects_credits AS (
       SELECT
           fer.fighter_id,
           COALESCE(
               SUM(
                   CASE
                       WHEN fer.type_specific_data->>'credits_increase' IS NOT NULL THEN 
                           (fer.type_specific_data->>'credits_increase')::integer
                       ELSE 0
                   END
               ),
               0
           )::numeric AS total_effect_credits
       FROM fighter_effects_raw fer
       GROUP BY fer.fighter_id
   ),
   vehicle_effects_credits AS (
       SELECT
           ver.vehicle_id,
           COALESCE(
               SUM(
                   CASE
                       WHEN ver.type_specific_data->>'credits_increase' IS NOT NULL THEN 
                           (ver.type_specific_data->>'credits_increase')::integer
                       ELSE 0
                   END
               ),
               0
           )::numeric AS total_effect_credits
       FROM vehicle_effects_raw ver
       GROUP BY ver.vehicle_id
   ),
   fighter_skills_agg AS (
       SELECT 
           fs.fighter_id,
           SUM(fs.credits_increase)::numeric as total_skills_credits,
           SUM(fs.xp_cost) as total_skills_xp
       FROM fighter_skills fs
       WHERE fs.fighter_id IN (SELECT f_id FROM fighter_ids)
       GROUP BY fs.fighter_id
   ),
   fighter_skills_json AS (
       SELECT 
           fs.fighter_id,
           json_object_agg(
               s.name,
               json_build_object(
                   'id', fs.id,
                   'credits_increase', fs.credits_increase,
                   'xp_cost', fs.xp_cost,
                   'is_advance', fs.is_advance,
                   'acquired_at', fs.created_at
               )
           ) as skills
       FROM fighter_skills fs
       JOIN skills s ON s.id = fs.skill_id
       WHERE fs.fighter_id IN (SELECT f_id FROM fighter_ids)
       GROUP BY fs.fighter_id
   ),
   fighter_skills AS (
       SELECT 
           f.f_id AS fighter_id,
           COALESCE(fsa.total_skills_credits, 0)::numeric as total_skills_credits,
           COALESCE(fsj.skills, '{}'::json) as skills,
           COALESCE(fsa.total_skills_xp, 0) as total_skills_xp
       FROM gang_fighters f
       LEFT JOIN fighter_skills_agg fsa ON fsa.fighter_id = f.f_id
       LEFT JOIN fighter_skills_json fsj ON fsj.fighter_id = f.f_id
   ),
   fighter_equipment_costs AS (
       SELECT 
           fe.fighter_id,
           COALESCE(SUM(fe.purchase_cost), 0)::numeric as total_equipment_cost
       FROM fighter_equipment fe
       WHERE fe.fighter_id IN (SELECT f_id FROM fighter_ids)
       GROUP BY fe.fighter_id
   ),
   weapon_profiles_deduplicated AS (
       SELECT DISTINCT wp.id, wp.equipment_id, wp.profile_name, wp.range_short, wp.range_long, 
                      wp.acc_short, wp.acc_long, wp.strength, wp.ap, wp.damage, wp.ammo, 
                      wp.traits, wp.weapon_group_id, wp.sort_order,
                      fe.id AS fe_id, fe.is_master_crafted
       FROM weapon_profiles wp
       JOIN fighter_equipment fe ON fe.equipment_id = wp.equipment_id
       WHERE fe.id IN (SELECT fe_id FROM gang_equipment_ids)
       AND fe.equipment_id IS NOT NULL
   ),
   weapon_profiles_grouped AS (
       SELECT 
           wpd.fe_id,
           wpd.equipment_id,
           json_agg(
               json_build_object(
                   'id', wpd.id,
                   'profile_name', wpd.profile_name,
                   'range_short', wpd.range_short,
                   'range_long', wpd.range_long,
                   'acc_short', wpd.acc_short,
                   'acc_long', wpd.acc_long,
                   'strength', wpd.strength,
                   'ap', wpd.ap,
                   'damage', wpd.damage,
                   'ammo', wpd.ammo,
                   'traits', wpd.traits,
                   'weapon_group_id', wpd.weapon_group_id, 
                   'sort_order', wpd.sort_order,
                   'is_master_crafted', wpd.is_master_crafted
               )
               ORDER BY wpd.sort_order NULLS LAST, wpd.profile_name
           ) as profiles
       FROM weapon_profiles_deduplicated wpd
       GROUP BY wpd.fe_id, wpd.equipment_id
   ),
   custom_weapon_profiles_grouped AS (
       SELECT 
           fe.id as fe_id,
           fe.custom_equipment_id as equipment_id,
           json_agg(
               json_build_object(
                   'id', cwp.id,
                   'profile_name', cwp.profile_name,
                   'range_short', cwp.range_short,
                   'range_long', cwp.range_long,
                   'acc_short', cwp.acc_short,
                   'acc_long', cwp.acc_long,
                   'strength', cwp.strength,
                   'ap', cwp.ap,
                   'damage', cwp.damage,
                   'ammo', cwp.ammo,
                   'traits', cwp.traits,
                   'weapon_group_id', cwp.weapon_group_id,
                   'sort_order', cwp.sort_order,
                   'is_master_crafted', fe.is_master_crafted
               )
               ORDER BY cwp.sort_order NULLS LAST, cwp.profile_name
           ) as profiles
       FROM fighter_equipment fe
       JOIN custom_weapon_profiles cwp ON (cwp.custom_equipment_id = fe.custom_equipment_id OR cwp.weapon_group_id = fe.custom_equipment_id)
       WHERE fe.custom_equipment_id IS NOT NULL
       AND fe.id IN (SELECT fe_id FROM gang_equipment_ids)
       GROUP BY fe.id, fe.custom_equipment_id
   ),
   fighter_equipment_details AS (
       SELECT 
           fe.fighter_id,
           json_agg(
               json_build_object(
                   'fighter_weapon_id', fe.id,
                   'equipment_id', COALESCE(e.id, ce.id),
                   'custom_equipment_id', ce.id,
                   'equipment_name', COALESCE(e.equipment_name, ce.equipment_name),
                   'equipment_type', COALESCE(e.equipment_type, ce.equipment_type),
                   'equipment_category', COALESCE(e.equipment_category, ce.equipment_category),
                   'cost', fe.purchase_cost,
                   'weapon_profiles', CASE 
                       WHEN COALESCE(e.equipment_type, ce.equipment_type) = 'weapon' AND e.id IS NOT NULL THEN 
                           COALESCE((SELECT wpg.profiles FROM weapon_profiles_grouped wpg WHERE wpg.equipment_id = e.id AND wpg.fe_id = fe.id), '[]'::json)
                       WHEN COALESCE(e.equipment_type, ce.equipment_type) = 'weapon' AND ce.id IS NOT NULL THEN 
                           COALESCE((SELECT cwpg.profiles FROM custom_weapon_profiles_grouped cwpg WHERE cwpg.equipment_id = ce.id AND cwpg.fe_id = fe.id), '[]'::json)
                       ELSE NULL 
                   END
               )
           ) as equipment
       FROM fighter_equipment fe
       LEFT JOIN equipment e ON e.id = fe.equipment_id
       LEFT JOIN custom_equipment ce ON ce.id = fe.custom_equipment_id
       WHERE fe.fighter_id IN (SELECT f_id FROM fighter_ids)
       AND (fe.equipment_id IS NOT NULL OR fe.custom_equipment_id IS NOT NULL)
       GROUP BY fe.fighter_id
   ),

   vehicle_equipment_costs AS (
       SELECT 
           ve.vehicle_id,
           COALESCE(SUM(ve.purchase_cost), 0)::numeric as total_equipment_cost
       FROM fighter_equipment ve
       WHERE ve.vehicle_id IS NOT NULL
       AND ve.vehicle_id IN (SELECT v_id FROM vehicle_ids)
       GROUP BY ve.vehicle_id
   ),
   vehicle_equipment_details AS (
       SELECT 
           ve.vehicle_id,
           json_agg(
               json_build_object(
                   'vehicle_weapon_id', ve.id,
                   'equipment_id', COALESCE(e.id, ce.id),
                   'custom_equipment_id', ce.id,
                   'equipment_name', COALESCE(e.equipment_name, ce.equipment_name),
                   'equipment_type', COALESCE(e.equipment_type, ce.equipment_type),
                   'equipment_category', COALESCE(e.equipment_category, ce.equipment_category),
                   'cost', ve.purchase_cost,
                   'weapon_profiles', CASE 
                       WHEN COALESCE(e.equipment_type, ce.equipment_type) = 'weapon' AND e.id IS NOT NULL THEN 
                           COALESCE((SELECT wpg.profiles FROM weapon_profiles_grouped wpg WHERE wpg.equipment_id = e.id AND wpg.fe_id = ve.id), '[]'::json)
                       WHEN COALESCE(e.equipment_type, ce.equipment_type) = 'weapon' AND ce.id IS NOT NULL THEN 
                           COALESCE((SELECT cwpg.profiles FROM custom_weapon_profiles_grouped cwpg WHERE cwpg.equipment_id = ce.id AND cwpg.fe_id = ve.id), '[]'::json)
                       ELSE NULL 
                   END

               )
           ) as equipment
       FROM fighter_equipment ve
       LEFT JOIN equipment e ON e.id = ve.equipment_id
       LEFT JOIN custom_equipment ce ON ce.id = ve.custom_equipment_id
       WHERE ve.vehicle_id IS NOT NULL
       AND ve.vehicle_id IN (SELECT v_id FROM vehicle_ids)
       AND (ve.equipment_id IS NOT NULL OR ve.custom_equipment_id IS NOT NULL)
       GROUP BY ve.vehicle_id
   ),
   gang_vehicles AS (
       SELECT 
           v.id,
           v.fighter_id,
           v.gang_id,
           v.created_at,
           v.movement,
           v.front,
           v.side,
           v.rear,
           v.hull_points,
           v.handling,
           v.save,
           v.body_slots,
           v.body_slots_occupied,
           v.drive_slots,
           v.drive_slots_occupied,
           v.engine_slots,
           v.engine_slots_occupied,
           v.special_rules,
           v.vehicle_name,
           v.cost,
           v.vehicle_type_id,
           v.vehicle_type,
           COALESCE(vep.equipment, '[]'::json) as equipment,
           COALESCE(vec.total_equipment_cost, 0)::numeric as total_equipment_cost,
           COALESCE(ve.effects, '{}'::json) as effects,
           COALESCE(vec2.total_effect_credits, 0)::numeric as total_effect_credits
       FROM vehicles v
       LEFT JOIN vehicle_equipment_costs vec ON vec.vehicle_id = v.id
       LEFT JOIN vehicle_equipment_details vep ON vep.vehicle_id = v.id
       LEFT JOIN vehicle_effects ve ON ve.vehicle_id = v.id
       LEFT JOIN vehicle_effects_credits vec2 ON vec2.vehicle_id = v.id
       WHERE v.id IN (SELECT v_id FROM vehicle_ids)
   ),
   gang_owned_vehicles AS (
       SELECT 
           gv.id,
           gv.gang_id,
           gv.created_at,
           gv.vehicle_type_id,
           gv.vehicle_type,
           gv.cost,
           gv.vehicle_name,
           vt.movement,
           vt.front,
           vt.side,
           vt.rear,
           vt.hull_points,
           vt.handling,
           vt.save,
           vt.body_slots,
           vt.drive_slots,
           vt.engine_slots,
           gv.body_slots_occupied,
           gv.drive_slots_occupied,
           gv.engine_slots_occupied,
           vt.special_rules,
           gv.equipment,
           gv.total_equipment_cost,
           gv.effects,
           gv.total_effect_credits
       FROM gang_vehicles gv
       JOIN vehicle_types vt ON vt.id = gv.vehicle_type_id
       WHERE gv.gang_id = p_gang_id AND gv.fighter_id IS NULL
   ),
   fighter_vehicle_costs AS (
       SELECT
           gv.fighter_id,
           (SUM(gv.cost) + SUM(COALESCE(gv.total_equipment_cost, 0)) + SUM(COALESCE(gv.total_effect_credits, 0)))::numeric as total_vehicle_cost
       FROM gang_vehicles gv
       WHERE gv.fighter_id IN (SELECT f_id FROM fighter_ids)
       GROUP BY gv.fighter_id
   ),
   fighter_vehicles_json AS (
       SELECT
           gv.fighter_id,
           json_agg(
               json_build_object(
                   'id', gv.id,
                   'created_at', gv.created_at,
                   'vehicle_type_id', gv.vehicle_type_id,
                   'vehicle_type', gv.vehicle_type,
                   'cost', gv.cost,
                   'vehicle_name', gv.vehicle_name,
                   'movement', gv.movement,
                   'front', gv.front,
                   'side', gv.side,
                   'rear', gv.rear,
                   'hull_points', gv.hull_points,
                   'handling', gv.handling,
                   'save', gv.save,
                   'body_slots', gv.body_slots,
                   'body_slots_occupied', gv.body_slots_occupied,
                   'drive_slots', gv.drive_slots,
                   'drive_slots_occupied', gv.drive_slots_occupied,
                   'engine_slots', gv.engine_slots,
                   'engine_slots_occupied', gv.engine_slots_occupied,
                   'special_rules', gv.special_rules,
                   'equipment', gv.equipment,
                   'total_equipment_cost', gv.total_equipment_cost,
                   'effects', gv.effects,
                   'total_effect_credits', gv.total_effect_credits
               )
           ) as vehicles
       FROM gang_vehicles gv
       WHERE gv.fighter_id IN (SELECT f_id FROM fighter_ids)
       GROUP BY gv.fighter_id
   ),
   complete_fighters AS (
       SELECT 
           f.f_id AS id,
           f.fighter_name,
           f.label,
           f.fighter_type,
           f.fighter_type_id,
           f.fighter_subtypes,
           json_build_object(
             'fighter_specialisation', fspec.specialisation_name,
             'fighter_specialisation_id', fspec.id
           ) AS fighter_specialisation,
           f.fighter_variant,
           ft.alliance_crew_name,
           f.xp,
           f.kills,
           f.position,
           f.movement,
           f.weapon_skill,
           f.ballistic_skill,
           f.strength,
           f.toughness,
           f.wounds,
           f.initiative,
           f.attacks,
           f.leadership,
           f.cool,
           f.willpower,
           f.intelligence,
           f.special_rules,
           f.note,
           f.killed,
           f.starved,
           f.retired,
           f.enslaved,
           f.recovery,
           f.free_skill,
           f.cost_adjustment,
           f.image_url,
           (COALESCE(f.base_credits, 0) + 
            COALESCE(fec.total_equipment_cost, 0) + 
            COALESCE(fsk.total_skills_credits, 0) +
            COALESCE(fef.total_effect_credits, 0) +
            COALESCE(f.cost_adjustment, 0) +
            COALESCE(fvc.total_vehicle_cost, 0))::numeric as total_credits,
           COALESCE(fed.equipment, '[]'::json) as equipment,
           COALESCE(fe.effects, '{}'::json) as effects,
           COALESCE(fsk.skills, '{}'::json) as skills,
           COALESCE(fvj.vehicles, '[]'::json) as vehicles
       FROM gang_fighters f
       LEFT JOIN fighter_specialisations fspec ON fspec.id = f.fighter_specialisation_id
       LEFT JOIN fighter_types ft ON ft.id = f.fighter_type_id
       LEFT JOIN fighter_equipment_costs fec ON fec.fighter_id = f.f_id
       LEFT JOIN fighter_equipment_details fed ON fed.fighter_id = f.f_id
       LEFT JOIN fighter_skills fsk ON fsk.fighter_id = f.f_id
       LEFT JOIN fighter_effects fe ON fe.fighter_id = f.f_id
       LEFT JOIN fighter_effects_credits fef ON fef.fighter_id = f.f_id
       LEFT JOIN fighter_vehicle_costs fvc ON fvc.fighter_id = f.f_id
       LEFT JOIN fighter_vehicles_json fvj ON fvj.fighter_id = f.f_id
   ),
   gang_totals AS (
       SELECT COALESCE(SUM(total_credits), 0)::numeric as total_gang_rating
       FROM complete_fighters
       WHERE killed = FALSE AND retired = FALSE AND enslaved = FALSE
   ),
   gang_stash AS (
       SELECT 
           gs.gang_id,
           json_agg(
               json_build_object(
                   'id', gs.id,
                   'created_at', gs.created_at,
                   'equipment_id', gs.equipment_id,
                   'custom_equipment_id', gs.custom_equipment_id,
                   'equipment_name', COALESCE(e.equipment_name, ce.equipment_name),
                   'equipment_type', COALESCE(e.equipment_type, ce.equipment_type),
                   'equipment_category', COALESCE(e.equipment_category, ce.equipment_category),
                   'cost', gs.cost,
                   'type', 'equipment'
               )
           ) as stash_items
       FROM gang_stash gs
       LEFT JOIN equipment e ON e.id = gs.equipment_id
       LEFT JOIN custom_equipment ce ON ce.id = gs.custom_equipment_id
       WHERE gs.gang_id = p_gang_id
       AND (gs.equipment_id IS NOT NULL OR gs.custom_equipment_id IS NOT NULL)
       GROUP BY gs.gang_id
   ),
   campaign_territories AS (
       SELECT 
           ct.campaign_id,
           json_agg(
               json_build_object(
                   'id', ct.id,
                   'created_at', ct.created_at,
                   'territory_id', ct.territory_id,
                   'territory_name', ct.territory_name,
                   'ruined', ct.ruined
               )
           ) as territories
       FROM campaign_territories ct
       WHERE ct.gang_id = p_gang_id
       GROUP BY ct.campaign_id
   ),
   gang_campaigns AS (
       SELECT 
           cg.gang_id,
           json_agg(
               json_build_object(
                   'campaign_id', c.id,
                   'campaign_name', c.campaign_name,
                   'role', cg.role,
                   'status', cg.status,
                   'invited_at', cg.invited_at,
                   'joined_at', cg.joined_at,
                   'invited_by', cg.invited_by,
                   'territories', COALESCE(
                       (SELECT ct.territories 
                        FROM campaign_territories ct 
                        WHERE ct.campaign_id = c.id),
                       '[]'::json
                   )
               )
           ) as campaigns
       FROM campaign_gangs cg
       JOIN campaigns c ON c.id = cg.campaign_id
       WHERE cg.gang_id = p_gang_id
       GROUP BY cg.gang_id
   ),
   gang_subtype_info AS (
       SELECT 
           COALESCE(
               json_agg(
                   json_build_object(
                       'id', gst.id,
                       'subtype', gst.subtype
                   )
                   ORDER BY gst.subtype
               ),
               '[]'::json
           ) as subtype_info
       FROM gang_subtype_types gst
       JOIN gangs g ON g.id = p_gang_id
       WHERE gst.id::text IN (
           SELECT jsonb_array_elements_text(g.gang_subtypes)
       )
   ),
   all_fighters_json AS (
       SELECT json_agg(
           json_build_object(
               'id', cf.id,
               'fighter_name', cf.fighter_name,
               'label', cf.label,
               'fighter_type', cf.fighter_type,
               'fighter_subtypes', cf.fighter_subtypes,
               'fighter_specialisation', cf.fighter_specialisation,
               'fighter_variant', cf.fighter_variant,
               'alliance_crew_name', cf.alliance_crew_name,
               'position', cf.position,
               'xp', cf.xp,
               'kills', cf.kills,
               'credits', cf.total_credits,
               'movement', cf.movement,
               'weapon_skill', cf.weapon_skill,
               'ballistic_skill', cf.ballistic_skill,
               'strength', cf.strength,
               'toughness', cf.toughness,
               'wounds', cf.wounds,
               'initiative', cf.initiative,
               'attacks', cf.attacks,
               'leadership', cf.leadership,
               'cool', cf.cool,
               'willpower', cf.willpower,
               'intelligence', cf.intelligence,
               'equipment', cf.equipment,
               'effects', cf.effects,
               'skills', cf.skills,
               'vehicles', cf.vehicles,
               'cost_adjustment', cf.cost_adjustment,
               'special_rules', CASE 
                   WHEN cf.special_rules IS NULL THEN '[]'::json
                   ELSE to_json(cf.special_rules)
               END,
               'note', cf.note,
               'killed', cf.killed,
               'starved', cf.starved,
               'retired', cf.retired,
               'enslaved', cf.enslaved,
               'recovery', cf.recovery,
               'free_skill', cf.free_skill,
               'image_url', cf.image_url
           )
       ) as fighters_json
       FROM complete_fighters cf
   ),
   gang_owned_vehicles_json AS (
       SELECT json_agg(
           json_build_object(
               'id', v.id,
               'created_at', v.created_at,
               'vehicle_type_id', v.vehicle_type_id,
               'vehicle_type', v.vehicle_type,
               'cost', v.cost,
               'vehicle_name', v.vehicle_name,
               'movement', v.movement,
               'front', v.front,
               'side', v.side,
               'rear', v.rear,
               'hull_points', v.hull_points,
               'handling', v.handling,
               'save', v.save,
               'body_slots', v.body_slots,
               'drive_slots', v.drive_slots,
               'engine_slots', v.engine_slots,
               'body_slots_occupied', v.body_slots_occupied,
               'drive_slots_occupied', v.drive_slots_occupied,
               'engine_slots_occupied', v.engine_slots_occupied,
               'special_rules', v.special_rules,
               'equipment', v.equipment,
               'total_equipment_cost', v.total_equipment_cost,
               'effects', v.effects,
               'total_effect_credits', v.total_effect_credits
           )
       ) as vehicles_json
       FROM gang_owned_vehicles v
       WHERE v.gang_id = p_gang_id
   )
   SELECT 
       g.id,
       g.name,
       g.gang_type,
       g.gang_type_id,
       g.gang_colour,
       g.credits,
       g.reputation,
       (SELECT total_gang_rating FROM gang_totals) as rating,
       g.alignment,
       g.positioning,
       g.note,
       COALESCE((SELECT gs.stash_items FROM gang_stash gs WHERE gs.gang_id = g.id), '[]'::json) as stash,
       g.created_at,
       g.last_updated,
       COALESCE((SELECT afj.fighters_json FROM all_fighters_json afj), '[]'::json) as fighters,
       COALESCE((SELECT gc.campaigns FROM gang_campaigns gc WHERE gc.gang_id = g.id), '[]'::json) as campaigns,
       COALESCE((SELECT govj.vehicles_json FROM gang_owned_vehicles_json govj), '[]'::json) as vehicles,
       g.alliance_id,
       a.alliance_name,
       a.alliance_type,
       (SELECT subtype_info FROM gang_subtype_info) as gang_subtypes,
       ed.slug AS edition_slug
   FROM gangs g
   LEFT JOIN gang_types gt ON gt.id = g.gang_type_id
   LEFT JOIN custom_gang_types cgt ON cgt.id = g.custom_gang_type_id
   LEFT JOIN editions ed ON ed.id = COALESCE(gt.edition_id, cgt.edition_id)
   LEFT JOIN alliances a ON a.id = g.alliance_id
   WHERE g.id = p_gang_id;
END;
$$;


--
-- Name: get_gang_permissions(uuid, uuid); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.get_gang_permissions(p_user_id uuid, p_gang_id uuid) RETURNS json
    LANGUAGE plpgsql STABLE SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  v_is_admin BOOLEAN := FALSE;
  v_is_owner BOOLEAN := FALSE;
  v_campaign_role TEXT := NULL;
  v_is_campaign_owner BOOLEAN := FALSE;
  v_is_campaign_arbitrator BOOLEAN := FALSE;
  v_can_edit BOOLEAN := FALSE;
  v_can_delete BOOLEAN := FALSE;
BEGIN
  -- Check if user is admin (profiles.user_role = 'admin')
  SELECT (user_role = 'admin') INTO v_is_admin
  FROM profiles
  WHERE id = p_user_id;

  -- Default to false if user not found
  v_is_admin := COALESCE(v_is_admin, FALSE);

  -- Check if user owns the gang (gangs.user_id = p_user_id)
  SELECT (user_id = p_user_id) INTO v_is_owner
  FROM gangs
  WHERE id = p_gang_id;

  -- Default to false if gang not found
  v_is_owner := COALESCE(v_is_owner, FALSE);

  -- Get highest campaign role for this user across all campaigns containing this gang
  -- Role hierarchy: OWNER > ARBITRATOR > MEMBER
  -- Only consider ACCEPTED gang assignments (security fix for PR 1)
  SELECT
    CASE
      WHEN bool_or(cm.role = 'OWNER') THEN 'OWNER'
      WHEN bool_or(cm.role = 'ARBITRATOR') THEN 'ARBITRATOR'
      WHEN bool_or(cm.role = 'MEMBER') THEN 'MEMBER'
      ELSE NULL
    END INTO v_campaign_role
  FROM campaign_gangs cg
  INNER JOIN campaign_members cm ON cm.campaign_id = cg.campaign_id AND cm.user_id = p_user_id
  WHERE cg.gang_id = p_gang_id
    AND cg.status = 'ACCEPTED';

  -- Determine campaign permission flags
  v_is_campaign_owner := (v_campaign_role = 'OWNER');
  v_is_campaign_arbitrator := (v_campaign_role = 'ARBITRATOR');

  -- Calculate composite permissions
  v_can_edit := v_is_owner OR v_is_admin OR v_is_campaign_owner OR v_is_campaign_arbitrator;
  v_can_delete := v_is_owner OR v_is_admin OR v_is_campaign_owner OR v_is_campaign_arbitrator;

  -- Return JSON matching UserPermissions interface
  RETURN json_build_object(
    'isOwner', v_is_owner,
    'isAdmin', v_is_admin,
    'canEdit', v_can_edit,
    'canDelete', v_can_delete,
    'canView', TRUE,
    'userId', p_user_id
  );
END;
$$;


--
-- Name: FUNCTION get_gang_permissions(p_user_id uuid, p_gang_id uuid); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.get_gang_permissions(p_user_id uuid, p_gang_id uuid) IS 'Returns gang permissions for a user. Consolidates 3 queries (profiles, gangs, campaign_members) into 1 RPC call. Used for both gang and fighter permissions.';


--
-- Name: handle_new_user(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.handle_new_user() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO ''
    AS $$
BEGIN
  INSERT INTO public.profiles (id, username)
  VALUES (
    NEW.id,
    NEW.raw_user_meta_data ->> 'username'
  );
  RETURN NEW;
END;
$$;


--
-- Name: notify_campaign_join_request(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.notify_campaign_join_request() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
   campaign_name_var TEXT;
   requester_name_var TEXT;
BEGIN
   -- Get the campaign name
   SELECT campaign_name INTO campaign_name_var
   FROM campaigns
   WHERE id = NEW.campaign_id;

   -- Get the requester's username
   SELECT username INTO requester_name_var
   FROM profiles
   WHERE id = NEW.user_id;

   -- One notification per OWNER/ARBITRATOR. DISTINCT because campaign_members
   -- can hold duplicate rows per user. sender_id carries the requester and the
   -- link carries the campaign, which is all the accept/decline UI needs.
   INSERT INTO notifications (
       receiver_id,
       sender_id,
       type,
       text,
       link,
       dismissed
   )
   SELECT DISTINCT
       cm.user_id,
       NEW.user_id,
       'campaign_join_request',
       COALESCE(requester_name_var, 'Someone') || ' wants to join your campaign "' || COALESCE(campaign_name_var, 'Unknown Campaign') || '".',
       'https://www.mundamanager.com/campaigns/' || NEW.campaign_id,
       false
   FROM campaign_members cm
   WHERE cm.campaign_id = NEW.campaign_id
     AND cm.role IN ('OWNER', 'ARBITRATOR')
     AND cm.user_id <> NEW.user_id;

   RETURN NEW;
END;
$$;


--
-- Name: notify_campaign_member_added(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.notify_campaign_member_added() RETURNS trigger
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
DECLARE
   campaign_name_var TEXT;
BEGIN
   -- Skip self-invite notifications (e.g. campaign creator auto-membership)
   IF NEW.user_id = NEW.invited_by THEN
      RETURN NEW;
   END IF;

   -- Get the campaign name
   SELECT campaign_name INTO campaign_name_var
   FROM campaigns 
   WHERE id = NEW.campaign_id;
   
   -- Insert notification for the newly added member
   INSERT INTO notifications (
       receiver_id,
       sender_id,
       type,
       text,
       link,
       dismissed
   ) VALUES (
       NEW.user_id,
       NEW.invited_by,
       'campaign_invite',
       'You have been invited to the campaign "' || COALESCE(campaign_name_var, 'Unknown Campaign') || '". Click the link below to access the campaign.',
       'https://www.mundamanager.com/campaigns/' || NEW.campaign_id,
       false
   );
   
   RETURN NEW;
END;
$$;


--
-- Name: notify_friend_request_sent(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.notify_friend_request_sent() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
   requester_username_var TEXT;
BEGIN
   -- Get the requester's username
   SELECT username INTO requester_username_var
   FROM profiles 
   WHERE id = NEW.requester_id;
   
   -- Insert notification for the addressee (person receiving the friend request)
   INSERT INTO notifications (
       receiver_id,
       sender_id,
       type,
       text,
       link,
       dismissed,
       expires_at
   ) VALUES (
       NEW.addressee_id,
       NEW.requester_id,
       'friend_request',
       COALESCE(requester_username_var, 'Someone') || ' sent you a friend request.',
       NULL,
       false,
       NOW() + INTERVAL '30 days'
   );
   
   RETURN NEW;
END;
$$;


--
-- Name: notify_gang_invite(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.notify_gang_invite() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
   gang_name_var TEXT;
   campaign_name_var TEXT;
   inviter_name_var TEXT;
BEGIN
   -- Only notify for PENDING status (not for ACCEPTED - user added their own gang)
   IF NEW.status != 'PENDING' THEN
      RETURN NEW;
   END IF;

   -- Get the gang name
   SELECT name INTO gang_name_var
   FROM gangs
   WHERE id = NEW.gang_id;

   -- Get the campaign name
   SELECT campaign_name INTO campaign_name_var
   FROM campaigns
   WHERE id = NEW.campaign_id;

   -- Get the inviter's username
   SELECT username INTO inviter_name_var
   FROM profiles
   WHERE id = NEW.invited_by;

   -- Insert notification for the gang owner
   -- Link includes gangId as query param so UI can parse it for accept/decline
   INSERT INTO notifications (
       receiver_id,
       sender_id,
       type,
       text,
       link,
       dismissed
   ) VALUES (
       NEW.user_id,  -- The gang owner receives the notification
       NEW.invited_by,  -- The person who added the gang
       'gang_invite',
       COALESCE(inviter_name_var, 'Someone') || ' wants to add your gang "' || COALESCE(gang_name_var, 'Unknown Gang') || '" to the campaign "' || COALESCE(campaign_name_var, 'Unknown Campaign') || '".',
       'https://www.mundamanager.com/campaigns/' || NEW.campaign_id || '?gangId=' || NEW.gang_id,
       false
   );

   RETURN NEW;
END;
$$;


--
-- Name: prevent_campaign_owner_delete(); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.prevent_campaign_owner_delete() RETURNS trigger
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM campaign_members WHERE user_id = OLD.id AND role = 'OWNER') THEN
    RAISE EXCEPTION 'User % is the Owner of a campaign', OLD.id
      USING HINT = 'Hand the campaign over to an Arbitrator or delete it first.';
  END IF;
  RETURN OLD;
END;
$$;


--
-- Name: replace_fighter_skill_access_overrides(uuid, uuid[], jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.replace_fighter_skill_access_overrides(p_fighter_id uuid, p_owned_skill_type_ids uuid[], p_overrides jsonb) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
DECLARE
  v_user uuid := auth.uid();
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  IF p_fighter_id IS NULL THEN
    RAISE EXCEPTION 'fighter_id is required';
  END IF;

  IF p_owned_skill_type_ids IS NOT NULL AND cardinality(p_owned_skill_type_ids) > 0 THEN
    DELETE FROM public.fighter_skill_access_override
    WHERE fighter_id = p_fighter_id
      AND skill_type_id = ANY (p_owned_skill_type_ids);
  END IF;

  INSERT INTO public.fighter_skill_access_override (
    fighter_id, skill_type_id, access_level, user_id
  )
  SELECT p_fighter_id, o.skill_type_id, o.access_level, v_user
  FROM jsonb_to_recordset(COALESCE(p_overrides, '[]'::jsonb))
    AS o(skill_type_id uuid, access_level text)
  WHERE o.skill_type_id IS NOT NULL
    AND o.access_level IS NOT NULL;
END;
$$;


--
-- Name: FUNCTION replace_fighter_skill_access_overrides(p_fighter_id uuid, p_owned_skill_type_ids uuid[], p_overrides jsonb); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.replace_fighter_skill_access_overrides(p_fighter_id uuid, p_owned_skill_type_ids uuid[], p_overrides jsonb) IS 'Atomically rewrites fighter_skill_access_override rows for one fighter and the given skill types. SECURITY INVOKER: RLS of the caller still applies.';


--
-- Name: replace_gang_skill_set_ranks(uuid, jsonb, uuid[], jsonb); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.replace_gang_skill_set_ranks(p_gang_id uuid, p_ranks jsonb, p_owned_skill_type_ids uuid[], p_overrides jsonb) RETURNS void
    LANGUAGE plpgsql
    SET search_path TO 'public'
    AS $$
DECLARE
  v_user uuid := auth.uid();
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'Not authenticated';
  END IF;
  IF p_gang_id IS NULL THEN
    RAISE EXCEPTION 'gang_id is required';
  END IF;

  DELETE FROM public.gang_skill_set_ranks
  WHERE gang_id = p_gang_id;

  INSERT INTO public.gang_skill_set_ranks (gang_id, rank, skill_type_id)
  SELECT p_gang_id, r.rank, r.skill_type_id
  FROM jsonb_to_recordset(COALESCE(p_ranks, '[]'::jsonb))
    AS r(rank int, skill_type_id uuid)
  WHERE r.rank IS NOT NULL AND r.skill_type_id IS NOT NULL;

  IF p_owned_skill_type_ids IS NOT NULL AND cardinality(p_owned_skill_type_ids) > 0 THEN
    DELETE FROM public.fighter_skill_access_override
    WHERE fighter_id IN (SELECT id FROM public.fighters WHERE gang_id = p_gang_id)
      AND skill_type_id = ANY (p_owned_skill_type_ids);
  END IF;

  INSERT INTO public.fighter_skill_access_override (
    fighter_id, skill_type_id, access_level, user_id
  )
  SELECT o.fighter_id, o.skill_type_id, o.access_level, v_user
  FROM jsonb_to_recordset(COALESCE(p_overrides, '[]'::jsonb))
    AS o(fighter_id uuid, skill_type_id uuid, access_level text, user_id uuid)
  WHERE o.fighter_id IS NOT NULL
    AND o.skill_type_id IS NOT NULL
    AND o.access_level IS NOT NULL
    AND o.fighter_id IN (SELECT id FROM public.fighters WHERE gang_id = p_gang_id);
END;
$$;


--
-- Name: FUNCTION replace_gang_skill_set_ranks(p_gang_id uuid, p_ranks jsonb, p_owned_skill_type_ids uuid[], p_overrides jsonb); Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON FUNCTION public.replace_gang_skill_set_ranks(p_gang_id uuid, p_ranks jsonb, p_owned_skill_type_ids uuid[], p_overrides jsonb) IS 'Atomically replaces gang_skill_set_ranks for a gang and rewrites fighter_skill_access_override rows for the owned skill types. SECURITY INVOKER: RLS of the caller still applies.';


--
-- Name: set_forum_thread_tags(uuid, uuid[]); Type: FUNCTION; Schema: public; Owner: -
--

CREATE FUNCTION public.set_forum_thread_tags(p_thread_id uuid, p_tag_ids uuid[]) RETURNS public.forum_threads
    LANGUAGE plpgsql SECURITY DEFINER
    SET search_path TO 'public'
    AS $$
DECLARE
  max_tags constant integer := 3;
  thread forum_threads%ROWTYPE;
BEGIN
  -- FOR UPDATE waits for a lock being set at the same moment
  SELECT * INTO thread FROM forum_threads t WHERE t.id = p_thread_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'This thread no longer exists'
      USING ERRCODE = 'MM002';
  END IF;
  IF NOT private.is_forum_moderator() THEN
    IF thread.author_id IS DISTINCT FROM auth.uid() THEN
      RAISE EXCEPTION 'Only the thread''s author and moderators can change its tags'
        USING ERRCODE = 'MM002';
    END IF;
    IF thread.is_locked THEN
      RAISE EXCEPTION 'This thread is locked'
        USING ERRCODE = 'MM002';
    END IF;
  END IF;
  IF cardinality(p_tag_ids) > max_tags THEN
    RAISE EXCEPTION 'A thread can have at most % tags', max_tags
      USING ERRCODE = 'MM002';
  END IF;

  DELETE FROM forum_thread_tags tt
  WHERE tt.thread_id = p_thread_id
  AND tt.tag_id <> ALL (coalesce(p_tag_ids, '{}'));

  INSERT INTO forum_thread_tags (thread_id, tag_id)
  SELECT p_thread_id, tag.id FROM forum_tags tag WHERE tag.id = ANY (p_tag_ids)
  ON CONFLICT DO NOTHING;

  RETURN thread;
END;
$$;


--
-- Name: alliances; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.alliances (
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    alliance_type text,
    alliance_name text,
    alignment text,
    strong_alliance uuid,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    alliance_crew_name text,
    edition_id uuid,
    tithe_cost numeric
);


--
-- Name: COLUMN alliances.tithe_cost; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.alliances.tithe_cost IS 'N26 Tithe Price: credits a gang pays from its Stash to form or break this alliance, and adds to its rating while allied. Prefills the editable tithe in the gang edit modal; updateGang moves rating by it on an alliance change. NULL is no tithe.';


--
-- Name: live_battle_fighters; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.live_battle_fighters (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    live_battle_id uuid NOT NULL,
    participant_id uuid NOT NULL,
    fighter_id uuid NOT NULL,
    live_battle_record jsonb DEFAULT '{"injuries": [], "xp_earned": 0, "conditions": [], "activations": 1}'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    loadout_id uuid
);

ALTER TABLE ONLY public.live_battle_fighters REPLICA IDENTITY FULL;


--
-- Name: COLUMN live_battle_fighters.live_battle_record; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.live_battle_fighters.live_battle_record IS 'Tracks xp gained and injuries added in this live battle';


--
-- Name: battle_session_fighters; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.battle_session_fighters WITH (security_invoker='true') AS
 SELECT id,
    live_battle_id AS battle_session_id,
    participant_id,
    fighter_id,
    live_battle_record AS session_record,
    created_at,
    loadout_id
   FROM public.live_battle_fighters;


--
-- Name: live_battle_participants; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.live_battle_participants (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    live_battle_id uuid NOT NULL,
    user_id uuid NOT NULL,
    gang_id uuid NOT NULL,
    role text DEFAULT 'none'::text NOT NULL,
    gang_rating_snapshot integer,
    credits_earned integer DEFAULT 0 NOT NULL,
    reputation_change integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    ready boolean DEFAULT false,
    is_winner boolean DEFAULT false NOT NULL,
    claimed_territory boolean DEFAULT false NOT NULL,
    resource_changes jsonb DEFAULT '[]'::jsonb NOT NULL,
    side_job_id uuid,
    side_job_completed boolean DEFAULT false NOT NULL,
    side_job_name text,
    CONSTRAINT live_battle_participants_one_side_job_check CHECK (((side_job_id IS NULL) OR (side_job_name IS NULL))),
    CONSTRAINT live_battle_participants_role_check CHECK ((role = ANY (ARRAY['attacker'::text, 'defender'::text, 'none'::text])))
);

ALTER TABLE ONLY public.live_battle_participants REPLICA IDENTITY FULL;


--
-- Name: COLUMN live_battle_participants.side_job_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.live_battle_participants.side_job_id IS 'N26 Side Job this gang rolled: a scenario_table_entries row of the core side_job table or of its house''s. Copied into campaign_battles.participants on completion.';


--
-- Name: COLUMN live_battle_participants.side_job_name; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.live_battle_participants.side_job_name IS 'N26 custom Side Job this gang named by hand instead of rolling one. NULL while side_job_id is set. Copied into campaign_battles.participants on completion.';


--
-- Name: battle_session_participants; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.battle_session_participants WITH (security_invoker='true') AS
 SELECT id,
    live_battle_id AS battle_session_id,
    user_id,
    gang_id,
    role,
    gang_rating_snapshot,
    credits_earned,
    reputation_change,
    created_at,
    ready,
    is_winner,
    claimed_territory,
    resource_changes,
    side_job_id,
    side_job_completed,
    side_job_name
   FROM public.live_battle_participants;


--
-- Name: live_battles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.live_battles (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by uuid,
    campaign_id uuid,
    scenario text,
    status text DEFAULT '''pre_battle''::text'::text NOT NULL,
    winner_gang_id uuid,
    campaign_battle_id uuid,
    round integer DEFAULT 1 NOT NULL,
    claimed_territory text,
    edition_id uuid,
    deployment_id uuid,
    objective_id uuid,
    crew_selection_id uuid,
    crew_selection_name text,
    deployment_name text,
    objective_name text,
    CONSTRAINT live_battles_one_crew_selection_check CHECK (((crew_selection_id IS NULL) OR (crew_selection_name IS NULL))),
    CONSTRAINT live_battles_one_deployment_check CHECK (((deployment_id IS NULL) OR (deployment_name IS NULL))),
    CONSTRAINT live_battles_one_objective_check CHECK (((objective_id IS NULL) OR (objective_name IS NULL))),
    CONSTRAINT live_battles_status_check CHECK ((status = ANY (ARRAY['pre_battle'::text, 'active'::text, 'post_battle'::text, 'completed'::text])))
);

ALTER TABLE ONLY public.live_battles REPLICA IDENTITY FULL;


--
-- Name: COLUMN live_battles.edition_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.live_battles.edition_id IS 'Ruleset the live battle is played under. Derived server-side at creation from the campaign type, or from the creating gang for skirmish live battles. Nullable: a null edition resolves to NO_CAPABILITIES in the app rather than silently serving another edition''s rules.';


--
-- Name: COLUMN live_battles.deployment_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.live_battles.deployment_id IS 'N26 Deployment for this live battle. Copied to campaign_battles.deployment_id on completion.';


--
-- Name: COLUMN live_battles.objective_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.live_battles.objective_id IS 'N26 Objective for this live battle. Copied to campaign_battles.objective_id on completion.';


--
-- Name: COLUMN live_battles.crew_selection_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.live_battles.crew_selection_id IS 'N26 Crew selection for this live battle. Its scenario_crew_selection_rules fill in the crew picker.';


--
-- Name: COLUMN live_battles.crew_selection_name; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.live_battles.crew_selection_name IS 'N26 custom Crew named by hand instead of rolled. NULL while crew_selection_id is set. Copied into campaign_battles on completion.';


--
-- Name: COLUMN live_battles.deployment_name; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.live_battles.deployment_name IS 'N26 custom Deployment named by hand instead of rolled. NULL while deployment_id is set. Copied into campaign_battles on completion.';


--
-- Name: COLUMN live_battles.objective_name; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.live_battles.objective_name IS 'N26 custom Objective named by hand instead of rolled. NULL while objective_id is set. Copied into campaign_battles on completion.';


--
-- Name: battle_sessions; Type: VIEW; Schema: public; Owner: -
--

CREATE VIEW public.battle_sessions WITH (security_invoker='true') AS
 SELECT id,
    created_at,
    updated_at,
    created_by,
    campaign_id,
    scenario,
    status,
    winner_gang_id,
    campaign_battle_id,
    round,
    claimed_territory,
    edition_id,
    deployment_id,
    objective_id,
    crew_selection_id,
    crew_selection_name,
    deployment_name,
    objective_name
   FROM public.live_battles;


--
-- Name: campaign_allegiances; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_allegiances (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    campaign_id uuid NOT NULL,
    allegiance_name text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone
);


--
-- Name: TABLE campaign_allegiances; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.campaign_allegiances IS 'Custom allegiances created by arbitrators/owners for specific campaigns';


--
-- Name: campaign_battles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_battles (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    scenario_id uuid,
    note text,
    campaign_id uuid,
    participants jsonb,
    updated_at timestamp with time zone,
    scenario text,
    territory_id uuid,
    cycle integer,
    campaign_territory_id uuid,
    status text DEFAULT 'played'::text NOT NULL,
    challenger_gang_id uuid,
    challenged_gang_id uuid,
    deployment_id uuid,
    objective_id uuid,
    crew_selection_id uuid,
    crew_selection_name text,
    deployment_name text,
    objective_name text,
    challenge_order integer,
    CONSTRAINT campaign_battles_one_crew_selection_check CHECK (((crew_selection_id IS NULL) OR (crew_selection_name IS NULL))),
    CONSTRAINT campaign_battles_one_deployment_check CHECK (((deployment_id IS NULL) OR (deployment_name IS NULL))),
    CONSTRAINT campaign_battles_one_objective_check CHECK (((objective_id IS NULL) OR (objective_name IS NULL))),
    CONSTRAINT campaign_battles_status_check CHECK ((status = ANY (ARRAY['challenge_pending'::text, 'challenge_issued'::text, 'challenge_accepted'::text, 'challenge_declined'::text, 'played'::text])))
);


--
-- Name: COLUMN campaign_battles.participants; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_battles.participants IS 'One object per gang: gang_id and role (attacker, defender or none: a scenario role), with optional is_winner and claimed_territory, and on n26 optional side_job_id (a scenario_table_entries row of a side_job table) or side_job_name (a custom Side Job), and side_job_completed.';


--
-- Name: COLUMN campaign_battles.status; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_battles.status IS 'Lifecycle of the battle log. Challenges start at challenge_issued and become played once the report is filed. Battles logged directly are born played.';


--
-- Name: COLUMN campaign_battles.deployment_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_battles.deployment_id IS 'N26 Deployment rolled for this battle: a scenario_table_entries row of a deployment table.';


--
-- Name: COLUMN campaign_battles.objective_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_battles.objective_id IS 'N26 Objective rolled for this battle: a scenario_table_entries row of an objective table.';


--
-- Name: COLUMN campaign_battles.crew_selection_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_battles.crew_selection_id IS 'N26 Crew selection rolled for this battle: a scenario_table_entries row of a crew_selection table.';


--
-- Name: COLUMN campaign_battles.crew_selection_name; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_battles.crew_selection_name IS 'N26 custom Crew named by hand instead of rolled. NULL while crew_selection_id is set.';


--
-- Name: COLUMN campaign_battles.deployment_name; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_battles.deployment_name IS 'N26 custom Deployment named by hand instead of rolled. NULL while deployment_id is set.';


--
-- Name: COLUMN campaign_battles.objective_name; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_battles.objective_name IS 'N26 custom Objective named by hand instead of rolled. NULL while objective_id is set.';


--
-- Name: campaign_gang_resources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_gang_resources (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    campaign_gang_id uuid NOT NULL,
    campaign_type_resource_id uuid,
    campaign_resource_id uuid,
    quantity numeric DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone,
    CONSTRAINT resource_type_check CHECK ((((campaign_type_resource_id IS NOT NULL) AND (campaign_resource_id IS NULL)) OR ((campaign_type_resource_id IS NULL) AND (campaign_resource_id IS NOT NULL))))
);


--
-- Name: TABLE campaign_gang_resources; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.campaign_gang_resources IS 'Resource quantities accumulated by gangs in campaigns';


--
-- Name: campaign_gangs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_gangs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    campaign_id uuid,
    user_id uuid NOT NULL,
    role text,
    status text,
    invited_at timestamp with time zone,
    joined_at timestamp with time zone,
    invited_by uuid,
    gang_id uuid,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone,
    campaign_member_id uuid,
    campaign_type_allegiance_id uuid,
    campaign_allegiance_id uuid
);


--
-- Name: COLUMN campaign_gangs.campaign_type_allegiance_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_gangs.campaign_type_allegiance_id IS 'Gang''s allegiance from predefined campaign type allegiances for this campaign';


--
-- Name: COLUMN campaign_gangs.campaign_allegiance_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_gangs.campaign_allegiance_id IS 'Gang''s allegiance from custom campaign allegiances for this campaign';


--
-- Name: campaign_join_requests; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_join_requests (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    campaign_id uuid NOT NULL,
    user_id uuid NOT NULL
);


--
-- Name: campaign_map_objects; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_map_objects (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    campaign_map_id uuid NOT NULL,
    object_type text NOT NULL,
    geometry jsonb NOT NULL,
    properties jsonb DEFAULT '{}'::jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now()
);


--
-- Name: campaign_maps; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_maps (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    campaign_id uuid NOT NULL,
    background_image_url text NOT NULL,
    hex_grid_enabled boolean DEFAULT false NOT NULL,
    hex_size numeric DEFAULT 50 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now()
);


--
-- Name: campaign_members; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_members (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    user_id uuid NOT NULL,
    campaign_id uuid,
    invited_by uuid,
    role text,
    invited_at timestamp with time zone DEFAULT now(),
    joined_at timestamp with time zone,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone,
    is_favourite boolean DEFAULT false NOT NULL,
    favourite_order integer,
    CONSTRAINT campaign_members_role_check CHECK ((role = ANY (ARRAY['ADMIN'::text, 'MEMBER'::text, 'OWNER'::text, 'ARBITRATOR'::text])))
);


--
-- Name: TABLE campaign_members; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.campaign_members IS 'members of a campaign';


--
-- Name: campaign_portraits; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_portraits (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    storage_path text NOT NULL,
    credit jsonb NOT NULL,
    style text NOT NULL,
    campaign_type_id uuid NOT NULL,
    CONSTRAINT campaign_portraits_credit_check CHECK (((jsonb_typeof(credit) = 'object'::text) AND (btrim(COALESCE((credit ->> 'name'::text), ''::text)) <> ''::text))),
    CONSTRAINT campaign_portraits_storage_path_check CHECK (((storage_path <> ''::text) AND (storage_path !~ '^/'::text))),
    CONSTRAINT campaign_portraits_style_check CHECK ((style = ANY (ARRAY['colour'::text, 'black & white'::text, 'ai-assisted'::text])))
);


--
-- Name: TABLE campaign_portraits; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.campaign_portraits IS 'Catalogue of shared campaign portraits in the campaign-type-images bucket. One file belongs to one campaign type.';


--
-- Name: COLUMN campaign_portraits.storage_path; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_portraits.storage_path IS 'Object path inside the campaign-type-images bucket, such as admin/law_and_misrule.webp.';


--
-- Name: COLUMN campaign_portraits.credit; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_portraits.credit IS 'Artist credit: name, url, and optional suffix. Shown with the portrait.';


--
-- Name: COLUMN campaign_portraits.style; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_portraits.style IS 'Portrait treatment used as a gallery filter: colour, black & white, or ai-assisted.';


--
-- Name: COLUMN campaign_portraits.campaign_type_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_portraits.campaign_type_id IS 'Campaign type this portrait belongs to. Renaming the type does not detach the portrait. A type with portraits cannot be deleted until its portraits, and their files, are removed through admin.';


--
-- Name: campaign_resources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_resources (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    campaign_id uuid NOT NULL,
    resource_name text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone
);


--
-- Name: TABLE campaign_resources; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.campaign_resources IS 'Custom resources created by arbitrators/owners for specific campaigns';


--
-- Name: campaign_territories; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_territories (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    territory_id uuid,
    campaign_id uuid,
    owner jsonb,
    territory_name text,
    gang_id uuid,
    ruined boolean DEFAULT false,
    updated_at timestamp with time zone,
    default_gang_territory boolean DEFAULT false,
    playing_card text,
    description text,
    map_object_id uuid,
    map_hex_coords jsonb,
    show_name_on_map boolean DEFAULT true,
    credits numeric
);


--
-- Name: campaign_trade_items; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_trade_items (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    trade_id uuid NOT NULL,
    giving_gang_id uuid NOT NULL,
    kind text NOT NULL,
    fighter_id uuid,
    fighter_equipment_id uuid,
    amount numeric,
    campaign_type_resource_id uuid,
    campaign_resource_id uuid,
    description text,
    locked boolean DEFAULT true NOT NULL,
    CONSTRAINT campaign_trade_items_columns_check CHECK ((((kind = 'captive'::text) AND (fighter_equipment_id IS NULL) AND (amount IS NULL) AND (campaign_type_resource_id IS NULL) AND (campaign_resource_id IS NULL) AND (char_length(btrim(COALESCE(description, ''::text))) >= 1) AND ((NOT locked) OR (fighter_id IS NOT NULL))) OR ((kind = 'equipment'::text) AND (fighter_id IS NULL) AND (amount IS NULL) AND (campaign_type_resource_id IS NULL) AND (campaign_resource_id IS NULL) AND (char_length(btrim(COALESCE(description, ''::text))) >= 1) AND ((NOT locked) OR (fighter_equipment_id IS NOT NULL))) OR ((kind = ANY (ARRAY['credits'::text, 'reputation'::text])) AND (amount IS NOT NULL) AND (amount >= (0)::numeric) AND (fighter_id IS NULL) AND (fighter_equipment_id IS NULL) AND (campaign_type_resource_id IS NULL) AND (campaign_resource_id IS NULL) AND (description IS NULL)) OR ((kind = 'campaign_resource'::text) AND (amount IS NOT NULL) AND (amount >= (0)::numeric) AND (fighter_id IS NULL) AND (fighter_equipment_id IS NULL) AND (char_length(btrim(COALESCE(description, ''::text))) >= 1) AND ((NOT locked) OR (num_nonnulls(campaign_type_resource_id, campaign_resource_id) = 1)) AND (num_nonnulls(campaign_type_resource_id, campaign_resource_id) <= 1)) OR ((kind = 'custom'::text) AND (char_length(btrim(COALESCE(description, ''::text))) >= 1) AND (fighter_id IS NULL) AND (fighter_equipment_id IS NULL) AND (amount IS NULL) AND (campaign_type_resource_id IS NULL) AND (campaign_resource_id IS NULL)))),
    CONSTRAINT campaign_trade_items_kind_check CHECK ((kind = ANY (ARRAY['captive'::text, 'equipment'::text, 'credits'::text, 'reputation'::text, 'campaign_resource'::text, 'custom'::text])))
);


--
-- Name: TABLE campaign_trade_items; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.campaign_trade_items IS 'What a gang gives in a trade. Captive and equipment rows with locked=true cannot appear on two open trades. description is the name snapshot (and the custom text). custom is recorded only; players settle it at the table.';


--
-- Name: COLUMN campaign_trade_items.giving_gang_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_trade_items.giving_gang_id IS 'The gang handing this over. For a captive that is the captor (captured_by_gang_id); fighters.gang_id does not change.';


--
-- Name: COLUMN campaign_trade_items.kind; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_trade_items.kind IS 'captive / equipment / credits / reputation / campaign_resource / custom. A later kind is a small migration.';


--
-- Name: COLUMN campaign_trade_items.amount; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_trade_items.amount IS 'Credits, reputation or campaign resource quantity. Same numeric type as gangs.credits and campaign_gang_resources.quantity.';


--
-- Name: COLUMN campaign_trade_items.description; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_trade_items.description IS 'Display name snapshot for captive, equipment and campaign_resource, and the free-text body for custom. Survives SET NULL on the live FKs.';


--
-- Name: COLUMN campaign_trade_items.locked; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_trade_items.locked IS 'True while the trade is open. False after the trade is fulfilled, declined or cancelled. Stash and captive actions refuse when a matching locked row exists.';


--
-- Name: campaign_trades; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_trades (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    resolved_at timestamp with time zone,
    campaign_id uuid NOT NULL,
    proposer_gang_id uuid NOT NULL,
    counterparty_gang_id uuid,
    parent_trade_id uuid,
    title character varying(100) NOT NULL,
    note text,
    status text DEFAULT 'open'::text NOT NULL,
    CONSTRAINT campaign_trades_bid_has_counterparty CHECK (((parent_trade_id IS NULL) OR (counterparty_gang_id IS NOT NULL))),
    CONSTRAINT campaign_trades_not_own_counterparty CHECK (((counterparty_gang_id IS NULL) OR (proposer_gang_id <> counterparty_gang_id))),
    CONSTRAINT campaign_trades_not_self CHECK ((parent_trade_id IS DISTINCT FROM id)),
    CONSTRAINT campaign_trades_status_check CHECK ((status = ANY (ARRAY['open'::text, 'fulfilled'::text, 'declined'::text, 'cancelled'::text]))),
    CONSTRAINT campaign_trades_title_length CHECK (((char_length(btrim((title)::text)) >= 1) AND (char_length(btrim((title)::text)) <= 100)))
);


--
-- Name: TABLE campaign_trades; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.campaign_trades IS 'A campaign trade: a direct proposal, an open listing, or a bid on a listing or a direct aimed at the bidder (parent_trade_id). Completes only when fulfilled.';


--
-- Name: COLUMN campaign_trades.counterparty_gang_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_trades.counterparty_gang_id IS 'The gang that must accept. Null on an open listing; any gang in the campaign can bid.';


--
-- Name: COLUMN campaign_trades.parent_trade_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_trades.parent_trade_id IS 'Set on a bid, pointing at the listing or the direct aimed at the bidder. Null on a listing or a direct.';


--
-- Name: campaign_triumphs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_triumphs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    triumph text,
    criteria text,
    campaign_type_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone
);


--
-- Name: campaign_type_allegiances; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_type_allegiances (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    campaign_type_id uuid NOT NULL,
    allegiance_name text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone
);


--
-- Name: TABLE campaign_type_allegiances; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.campaign_type_allegiances IS 'Predefined allegiances available for each campaign type (e.g., Imperial House, Lady Credo''s Rebellion for Succession campaigns)';


--
-- Name: campaign_type_resources; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_type_resources (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    campaign_type_id uuid NOT NULL,
    resource_name text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone
);


--
-- Name: TABLE campaign_type_resources; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.campaign_type_resources IS 'Predefined resources available for each campaign type (e.g., Exploration Points for Underhells, Meat and Scavenging Rolls for Uprising)';


--
-- Name: campaign_types; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaign_types (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    campaign_type_name text,
    description text,
    image_url text,
    trading_posts jsonb,
    edition_id uuid,
    phases jsonb
);


--
-- Name: COLUMN campaign_types.phases; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaign_types.phases IS 'Ordered phase names suggested to arbitrators of this campaign type. Null when the type has none.';


--
-- Name: campaigns; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.campaigns (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    campaign_name text,
    campaign_type_id uuid,
    status text,
    updated_at timestamp with time zone,
    note text,
    description text,
    image_url text,
    trading_posts jsonb,
    discord_channel_id text,
    discord_guild_id text,
    discord_channel_type integer DEFAULT 0 NOT NULL,
    created_by uuid DEFAULT auth.uid(),
    custom_trading_posts jsonb,
    allow_join_requests boolean DEFAULT false NOT NULL,
    current_cycle integer,
    current_phase text,
    campaign_portrait_id uuid,
    discord_dice_rolls boolean DEFAULT false NOT NULL,
    discord_dice_roll_channel_id text,
    allow_trading boolean DEFAULT false NOT NULL,
    CONSTRAINT campaigns_current_cycle_positive CHECK (((current_cycle IS NULL) OR (current_cycle >= 1))),
    CONSTRAINT campaigns_current_phase_length CHECK (((current_phase IS NULL) OR ((char_length(current_phase) >= 1) AND (char_length(current_phase) <= 50))))
);


--
-- Name: COLUMN campaigns.status; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaigns.status IS 'Campaign status: Active or Closed. Defaults to Active for new campaigns.';


--
-- Name: COLUMN campaigns.current_phase; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaigns.current_phase IS 'Free-text name of the phase the campaign is in. Null when the campaign does not track phases.';


--
-- Name: COLUMN campaigns.campaign_portrait_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaigns.campaign_portrait_id IS 'Selected shared portrait from campaign_portraits. Null for a custom upload, the campaign type image, or no catalogue image.';


--
-- Name: COLUMN campaigns.allow_trading; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.campaigns.allow_trading IS 'When true, owners of gangs in this campaign can propose and accept trades. A trade completes only when the counterparty (or listing author) accepts.';


--
-- Name: count_limits; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.count_limits (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    fighter_type_id uuid,
    gang_type_id uuid,
    gang_origin_id uuid,
    gang_subtype_id uuid,
    min_count integer,
    max_count integer,
    equipment_id uuid,
    for_fighter_type_id uuid
);


--
-- Name: COLUMN count_limits.fighter_type_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.count_limits.fighter_type_id IS 'The fighter type being limited ("0-1 Stimmer"). Set this or equipment_id.';


--
-- Name: COLUMN count_limits.gang_type_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.count_limits.gang_type_id IS 'Restricts the rule to gangs of this gang type. NULL applies regardless of gang type.';


--
-- Name: COLUMN count_limits.gang_origin_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.count_limits.gang_origin_id IS 'Restricts the rule to gangs with this origin. NULL applies regardless of origin.';


--
-- Name: COLUMN count_limits.gang_subtype_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.count_limits.gang_subtype_id IS 'Restricts the rule to gangs holding this subtype. NULL applies regardless of subtype.';


--
-- Name: COLUMN count_limits.min_count; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.count_limits.min_count IS 'Fewest allowed, shown as "2+". NULL is no minimum.';


--
-- Name: COLUMN count_limits.max_count; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.count_limits.max_count IS 'Most allowed, shown as "0-1". NULL is no maximum.';


--
-- Name: COLUMN count_limits.equipment_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.count_limits.equipment_id IS 'The equipment being limited ("0-1 Grapnel launcher"). Set this or fighter_type_id.';


--
-- Name: COLUMN count_limits.for_fighter_type_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.count_limits.for_fighter_type_id IS 'Equipment rules only: restricts the rule to fighters of this type. NULL applies to any fighter.';


--
-- Name: custom_collections; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_collections (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    user_id uuid NOT NULL,
    name text NOT NULL,
    description text,
    items jsonb DEFAULT '[]'::jsonb NOT NULL,
    edition_id uuid
);


--
-- Name: custom_equipment; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_equipment (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    equipment_name text,
    "OLDtrading_post_category" text,
    availability text,
    cost numeric,
    "OLDfaction" text,
    variant text,
    equipment_category text,
    equipment_category_id uuid,
    equipment_type text,
    user_id uuid NOT NULL,
    is_editable boolean DEFAULT false,
    is_consumable boolean DEFAULT false,
    description text,
    edition_id uuid NOT NULL,
    trade_points text DEFAULT '0'::text NOT NULL
);


--
-- Name: COLUMN custom_equipment.trade_points; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.custom_equipment.trade_points IS 'N26 Trade Points cost (text: numeric string or E). Surfaced/charged only for N26 gangs.';


--
-- Name: custom_fighter_type_equipment; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_fighter_type_equipment (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    equipment_id uuid,
    custom_equipment_id uuid,
    custom_fighter_type_id uuid,
    user_id uuid
);


--
-- Name: custom_fighter_types; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_fighter_types (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    fighter_type text,
    gang_type text,
    cost numeric,
    movement numeric,
    weapon_skill numeric,
    ballistic_skill numeric,
    strength numeric,
    toughness numeric,
    wounds numeric,
    initiative numeric,
    attacks numeric,
    leadership numeric,
    cool numeric,
    willpower numeric,
    intelligence numeric,
    gang_type_id uuid,
    special_rules jsonb,
    free_skill boolean,
    user_id uuid,
    custom_gang_type_id uuid,
    description text,
    edition_id uuid NOT NULL,
    save numeric,
    fighter_subtypes jsonb DEFAULT '[]'::jsonb NOT NULL,
    starting_xp numeric,
    is_vehicle boolean DEFAULT false NOT NULL,
    fighter_variant text
);


--
-- Name: COLUMN custom_fighter_types.starting_xp; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.custom_fighter_types.starting_xp IS 'XP a fighter of this custom type starts with at recruitment. Copied to fighters.starting_xp and seeds fighters.xp when the fighter is added. NULL means N/A: the type cannot gain XP.';


--
-- Name: COLUMN custom_fighter_types.fighter_variant; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.custom_fighter_types.fighter_variant IS 'Type variant label, authored by the owning user. Free text by design: there is no custom variant catalog, and none is needed.';


--
-- Name: custom_gang_types; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_gang_types (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    user_id uuid NOT NULL,
    gang_type text NOT NULL,
    alignment public.alignment,
    trading_post_type_id uuid,
    description text,
    edition_id uuid NOT NULL
);


--
-- Name: TABLE custom_gang_types; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.custom_gang_types IS 'Table for custom gang types';


--
-- Name: custom_shared; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_shared (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    custom_equipment_id uuid,
    custom_fighter_type_id uuid,
    campaign_id uuid,
    user_id uuid,
    custom_skill_id uuid,
    custom_gang_type_id uuid,
    custom_trading_post_id uuid,
    custom_collection_id uuid,
    edition_id uuid NOT NULL
);


--
-- Name: COLUMN custom_shared.edition_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.custom_shared.edition_id IS 'Ruleset this share applies under, derived from the campaign by the custom_shared_set_edition trigger. The shared item''s own edition must not conflict.';


--
-- Name: custom_skill_types; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_skill_types (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    name text,
    user_id uuid,
    edition_id uuid NOT NULL
);


--
-- Name: custom_skills; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_skills (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    skill_name text,
    user_id uuid,
    skill_type_id uuid,
    custom_skill_type_id uuid,
    description text,
    CONSTRAINT chk_custom_skills_skill_type_exclusive CHECK ((((skill_type_id IS NOT NULL) AND (custom_skill_type_id IS NULL)) OR ((skill_type_id IS NULL) AND (custom_skill_type_id IS NOT NULL))))
);


--
-- Name: custom_trading_post_availability; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_trading_post_availability (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    user_id uuid NOT NULL,
    custom_trading_post_equipment_id uuid NOT NULL,
    gang_type_id uuid,
    custom_gang_type_id uuid,
    gang_origin_id uuid,
    gang_subtype_id uuid,
    campaign_type_allegiance_id uuid,
    alignment public.alignment,
    availability text
);


--
-- Name: TABLE custom_trading_post_availability; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.custom_trading_post_availability IS 'Per-item access restrictions and availability ratings by gang type, origin, variant, allegiance, and/or alignment. No rows means available to everyone; one or more rows act as an allowlist.';


--
-- Name: COLUMN custom_trading_post_availability.gang_subtype_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.custom_trading_post_availability.gang_subtype_id IS 'When set, this custom trading-post availability rule applies only to gangs holding this subtype.';


--
-- Name: custom_trading_post_equipment; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_trading_post_equipment (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    user_id uuid NOT NULL,
    custom_trading_post_id uuid NOT NULL,
    equipment_id uuid,
    custom_equipment_id uuid,
    cost_override numeric,
    availability_override text,
    sort_order integer,
    cost_type_resource_id uuid,
    cost_campaign_resource_id uuid,
    cost_reputation boolean DEFAULT false NOT NULL,
    cost_resource_amount numeric,
    banned boolean DEFAULT false NOT NULL,
    CONSTRAINT chk_cost_resource_exclusive CHECK ((num_nonnulls(cost_type_resource_id, cost_campaign_resource_id, NULLIF(cost_reputation, false)) <= 1)),
    CONSTRAINT chk_equipment_exclusive CHECK ((num_nonnulls(equipment_id, custom_equipment_id) = 1))
);


--
-- Name: custom_trading_post_pricing; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_trading_post_pricing (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    user_id uuid NOT NULL,
    custom_trading_post_equipment_id uuid NOT NULL,
    gang_type_id uuid,
    custom_gang_type_id uuid,
    gang_origin_id uuid,
    fighter_type_id uuid,
    adjusted_cost numeric
);


--
-- Name: TABLE custom_trading_post_pricing; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.custom_trading_post_pricing IS 'Per-item adjusted cost by gang type, origin, and/or fighter type. Overrides the equipment-level cost_override for matching contexts.';


--
-- Name: custom_trading_posts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_trading_posts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    user_id uuid NOT NULL,
    custom_trading_post_name text NOT NULL,
    description text,
    edition_id uuid
);


--
-- Name: custom_weapon_profiles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.custom_weapon_profiles (
    custom_equipment_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    profile_name text,
    range_short text NOT NULL,
    range_long text NOT NULL,
    acc_short text NOT NULL,
    acc_long text NOT NULL,
    strength text NOT NULL,
    ap text NOT NULL,
    damage text NOT NULL,
    ammo text NOT NULL,
    traits text,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    weapon_group_id uuid,
    sort_order numeric,
    user_id uuid,
    lethality text
);


--
-- Name: COLUMN custom_weapon_profiles.lethality; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.custom_weapon_profiles.lethality IS 'N26 Lethality characteristic. NULL for pre-N26 profiles, which use damage instead.';


--
-- Name: editions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.editions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    slug text NOT NULL,
    released_at date,
    is_current boolean DEFAULT false NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    CONSTRAINT editions_slug_format_chk CHECK ((slug ~ '^[a-z][a-z0-9_]*$'::text))
);


--
-- Name: COLUMN editions.slug; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.editions.slug IS 'Stable identifier for an edition so application code can reference it without hardcoding UUIDs.';


--
-- Name: COLUMN editions.is_current; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.editions.is_current IS 'Picks the default edition for pages that have no gang or campaign context to derive an edition from. It does NOT mark other editions unsupported, and catalog rows must never be filtered on it.';


--
-- Name: equipment; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.equipment (
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    equipment_name text,
    availability text,
    cost numeric,
    variants text,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    equipment_category text NOT NULL,
    equipment_type text,
    core_equipment boolean,
    equipment_category_id uuid NOT NULL,
    updated_at timestamp with time zone,
    is_editable boolean DEFAULT false,
    grants_equipment jsonb,
    is_consumable boolean DEFAULT false,
    edition_id uuid,
    trade_points text DEFAULT '0'::text NOT NULL,
    stash_only boolean DEFAULT false NOT NULL
);


--
-- Name: COLUMN equipment.equipment_category; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.equipment.equipment_category IS 'Category of equipment';


--
-- Name: COLUMN equipment.core_equipment; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.equipment.core_equipment IS 'If the equipment is a weapon or wargear that is not available in the TP or deletable';


--
-- Name: COLUMN equipment.trade_points; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.equipment.trade_points IS 'N26 Trade Points cost (text: numeric string or E). Surfaced/charged only for N26 gangs.';


--
-- Name: COLUMN equipment.stash_only; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.equipment.stash_only IS 'Only bought into the gang stash, and stays there: never bought for or moved to a fighter or vehicle.';


--
-- Name: equipment_availability; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.equipment_availability (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    discount numeric,
    availability text,
    gang_type_id uuid,
    equipment_id uuid,
    gang_origin_id uuid,
    gang_subtype_id uuid,
    exclusive boolean DEFAULT false NOT NULL
);


--
-- Name: COLUMN equipment_availability.gang_subtype_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.equipment_availability.gang_subtype_id IS 'When set, this availability row applies only to gangs whose gang_subtypes contains this id.';


--
-- Name: equipment_categories; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.equipment_categories (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    category_name text,
    edition_id uuid
);


--
-- Name: equipment_discounts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.equipment_discounts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    equipment_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    gang_type_id uuid,
    fighter_type_id uuid,
    adjusted_cost numeric,
    gang_origin_id uuid,
    trade_points text
);


--
-- Name: COLUMN equipment_discounts.trade_points; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.equipment_discounts.trade_points IS 'N26 Trade Points override (text: numeric string or E). NULL falls back to equipment.trade_points.';


--
-- Name: exotic_beasts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.exotic_beasts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    fighter_type_id uuid,
    equipment_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone
);


--
-- Name: fighter_defaults; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_defaults (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    fighter_type_id uuid,
    equipment_id uuid,
    skill_id uuid,
    updated_at timestamp with time zone,
    custom_fighter_type_id uuid,
    custom_equipment_id uuid
);


--
-- Name: fighter_effect_categories; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_effect_categories (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    category_name text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone
);


--
-- Name: fighter_effect_modifiers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_effect_modifiers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    stat_name text,
    fighter_effect_id uuid,
    numeric_value integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    operation text,
    user_id uuid
);


--
-- Name: fighter_effect_type_modifiers; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_effect_type_modifiers (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    fighter_effect_type_id uuid,
    stat_name text,
    default_numeric_value integer,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    operation text
);


--
-- Name: fighter_effect_types; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_effect_types (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    effect_name text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    fighter_effect_category_id uuid,
    type_specific_data jsonb,
    sort_order numeric,
    edition_id uuid
);


--
-- Name: fighter_effects; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_effects (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    effect_name text,
    fighter_id uuid,
    fighter_effect_type_id uuid,
    type_specific_data jsonb,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    vehicle_id uuid,
    user_id uuid DEFAULT auth.uid(),
    fighter_equipment_id uuid,
    target_equipment_id uuid,
    fighter_skill_id uuid,
    sort_order numeric
);


--
-- Name: fighter_equipment; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_equipment (
    equipment_id uuid,
    fighter_id uuid,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    purchase_cost numeric,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone,
    original_cost numeric,
    vehicle_id uuid,
    user_id uuid DEFAULT auth.uid(),
    is_master_crafted boolean DEFAULT false NOT NULL,
    custom_equipment_id uuid,
    gang_stash boolean DEFAULT false,
    gang_id uuid,
    loadout_id integer,
    is_editable boolean DEFAULT false,
    granted_by_equipment_id uuid,
    cost_resource jsonb,
    fighter_skill_id uuid
);


--
-- Name: COLUMN fighter_equipment.cost_resource; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighter_equipment.cost_resource IS 'Resource used to pay, e.g. {"name": "Exploration Points", "amount": 3}. Null = credits.';


--
-- Name: COLUMN fighter_equipment.fighter_skill_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighter_equipment.fighter_skill_id IS 'fighter_skills row that granted this item. Deleted with the skill; cannot be sold or moved to the stash. Null = not granted by a skill.';


--
-- Name: fighter_equipment_selections; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_equipment_selections (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    fighter_type_id uuid,
    equipment_selection jsonb,
    updated_at timestamp with time zone
);


--
-- Name: TABLE fighter_equipment_selections; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.fighter_equipment_selections IS 'Table that have all the related equipment that fighters with selections can choose, for example hanger-ons etc.';


--
-- Name: fighter_exotic_beasts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_exotic_beasts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    fighter_owner_id uuid,
    fighter_pet_id uuid,
    fighter_equipment_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone
);


--
-- Name: fighter_gang_legacy; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_gang_legacy (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    name text,
    fighter_type_id uuid,
    edition_id uuid
);


--
-- Name: fighter_injuries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_injuries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    fighter_id uuid,
    code_1 text,
    characteristic_1 numeric,
    code_2 text,
    characteristic_2 numeric,
    injury_id uuid,
    injury_name text,
    fighter_skill_id uuid
);


--
-- Name: fighter_loadout_equipment; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_loadout_equipment (
    loadout_id uuid NOT NULL,
    fighter_equipment_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone
);


--
-- Name: fighter_loadouts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_loadouts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    fighter_id uuid NOT NULL,
    loadout_name text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    user_id uuid,
    updated_at timestamp with time zone
);


--
-- Name: fighter_ooa_records; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_ooa_records (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    causing_fighter_id uuid,
    causing_gang_id uuid,
    causing_fighter_name text,
    causing_fighter_gang_name text,
    injured_fighter_id uuid,
    injured_gang_id uuid,
    injured_fighter_name text,
    injured_gang_name text,
    event_type text NOT NULL,
    vehicle_type text,
    vehicle_name text,
    campaign_id uuid,
    user_id uuid DEFAULT auth.uid(),
    injured_fighter_type text,
    causing_fighter_type text,
    causing_fighter_subtypes jsonb DEFAULT '[]'::jsonb NOT NULL,
    injured_fighter_subtypes jsonb DEFAULT '[]'::jsonb NOT NULL,
    CONSTRAINT fighter_ooa_records_event_type_check CHECK ((event_type = ANY (ARRAY['out_of_action'::text, 'vehicle_wrecked'::text])))
);


--
-- Name: fighter_skill_access_override; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_skill_access_override (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    fighter_id uuid NOT NULL,
    skill_type_id uuid,
    access_level text NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone,
    user_id uuid,
    custom_skill_type_id uuid,
    CONSTRAINT chk_fsao_skill_type_xor CHECK ((((skill_type_id IS NOT NULL) AND (custom_skill_type_id IS NULL)) OR ((skill_type_id IS NULL) AND (custom_skill_type_id IS NOT NULL)))),
    CONSTRAINT fighter_skill_access_override_access_level_check CHECK ((access_level = ANY (ARRAY['primary'::text, 'secondary'::text, 'allowed'::text, 'denied'::text])))
);


--
-- Name: fighter_skills; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_skills (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    fighter_id uuid,
    updated_at timestamp with time zone,
    skill_id uuid,
    is_advance boolean DEFAULT false NOT NULL,
    credits_increase bigint,
    xp_cost numeric,
    fighter_injury_id uuid,
    user_id uuid,
    custom_skill_id uuid,
    fighter_effect_id uuid
);


--
-- Name: COLUMN fighter_skills.fighter_effect_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighter_skills.fighter_effect_id IS 'Effect (injury or gear effect) of the same fighter that granted this skill. Deleted with the effect. Null = not granted by an effect.';


--
-- Name: fighter_specialisations; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_specialisations (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    specialisation_name text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone
);


--
-- Name: TABLE fighter_specialisations; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.fighter_specialisations IS 'N26 Specialisations: variants within a single fighter type. Formerly fighter_sub_types. Unrelated to the rulebook term "Subtypes", which maps to fighter_subtypes.';


--
-- Name: fighter_subtypes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_subtypes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    subtype_name text,
    standard_subtype boolean DEFAULT false,
    edition_id uuid
);


--
-- Name: TABLE fighter_subtypes; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.fighter_subtypes IS 'Fighter roles (Leader, Champion, Ganger, ...). Called "Subtypes" by the N26 rulebook; formerly fighter_classes. NOT related to fighter_specialisations. One row per subtype per edition, matched across editions on subtype_name.';


--
-- Name: COLUMN fighter_subtypes.subtype_name; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighter_subtypes.subtype_name IS 'Subtype identity. Unique per edition (fighter_subtypes_edition_subtype_name_idx) and the value stored in fighters/fighter_types.fighter_subtypes; match on this across editions.';


--
-- Name: fighter_type_availability; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_type_availability (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    fighter_type_id uuid,
    fighter_subtype text,
    gang_type_id uuid,
    gang_origin_id uuid,
    gang_subtype_id uuid,
    excluded boolean DEFAULT false NOT NULL,
    CONSTRAINT fighter_type_availability_scope_chk CHECK ((num_nonnulls(gang_type_id, gang_origin_id, gang_subtype_id) >= 1)),
    CONSTRAINT fighter_type_availability_target_chk CHECK ((((fighter_type_id IS NOT NULL) <> (fighter_subtype IS NOT NULL)) AND (excluded OR (fighter_type_id IS NOT NULL))))
);


--
-- Name: COLUMN fighter_type_availability.fighter_type_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighter_type_availability.fighter_type_id IS 'The fighter type this row acts on. Required for a grant -- "grant every Brute" names no fighter to add -- which fighter_type_availability_target_chk enforces.';


--
-- Name: COLUMN fighter_type_availability.fighter_subtype; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighter_type_availability.fighter_subtype IS 'Deny-only alternative to fighter_type_id: every fighter carrying this subtype name, matched against fighter_types.fighter_subtypes. A name rather than an FK because subtypes are stored as names in jsonb arrays throughout; see 20260806120000.';


--
-- Name: COLUMN fighter_type_availability.gang_type_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighter_type_availability.gang_type_id IS 'Restricts the row to gangs of this gang type. NULL applies regardless of gang type.';


--
-- Name: COLUMN fighter_type_availability.gang_origin_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighter_type_availability.gang_origin_id IS 'Restricts the row to gangs with this origin (gangs.gang_origin_id). NULL applies regardless of origin.';


--
-- Name: COLUMN fighter_type_availability.gang_subtype_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighter_type_availability.gang_subtype_id IS 'Restricts the row to gangs holding this subtype (gangs.gang_subtypes contains the id). Per-edition, so an N26 rule cannot reach the N23 re-issue of the same subtype. NULL applies regardless of subtype.';


--
-- Name: COLUMN fighter_type_availability.excluded; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighter_type_availability.excluded IS 'false grants the fighter type to gangs matching this row''s scope; true denies it, removing it from the gang type''s own pool even where the base catalogue offers it. A deny never strips a fighter that a grant supplied.';


--
-- Name: CONSTRAINT fighter_type_availability_scope_chk ON fighter_type_availability; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON CONSTRAINT fighter_type_availability_scope_chk ON public.fighter_type_availability IS 'At least one scope axis must be set; an all-NULL scope would apply to every gang in the game.';


--
-- Name: fighter_type_equipment; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_type_equipment (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    equipment_id uuid,
    fighter_type_id uuid,
    vehicle_type_id uuid,
    updated_at timestamp with time zone,
    custom_fighter_type_id uuid,
    gang_type_id uuid,
    gang_origin_id uuid,
    gang_subtype_id uuid,
    fighter_subtype text,
    excluded boolean DEFAULT false NOT NULL,
    fighter_specialisation_id uuid
);


--
-- Name: COLUMN fighter_type_equipment.gang_subtype_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighter_type_equipment.gang_subtype_id IS 'Restricts the row to gangs holding this subtype (gangs.gang_subtypes contains the id). NULL applies regardless of subtype.';


--
-- Name: COLUMN fighter_type_equipment.fighter_subtype; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighter_type_equipment.fighter_subtype IS 'Restricts the row to fighters carrying this subtype name, matched against fighters.fighter_subtypes. A name rather than an FK because subtypes are stored as names in jsonb arrays throughout; see 20260806120000. NULL applies regardless of subtype. Set with fighter_type_id NULL for a rule spanning every gang.';


--
-- Name: COLUMN fighter_type_equipment.excluded; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighter_type_equipment.excluded IS 'false grants the item (the original meaning of a row); true denies it, removing the item from the Equipment List of fighters matching this row''s scope even when another row or a gang-wide equipment_availability entry would have granted it. Equipment List only -- it does not gate Trading Post access.';


--
-- Name: COLUMN fighter_type_equipment.fighter_specialisation_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighter_type_equipment.fighter_specialisation_id IS 'Restricts the row to fighters with this specialisation (fighters.fighter_specialisation_id). NULL applies regardless of specialisation. Set with fighter_type_id NULL so the row follows the fighter through a promotion.';


--
-- Name: fighter_type_gang_cost; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_type_gang_cost (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    fighter_type_id uuid,
    gang_type_id uuid,
    adjusted_cost numeric,
    gang_affiliation_id uuid
);


--
-- Name: TABLE fighter_type_gang_cost; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.fighter_type_gang_cost IS 'Joining table for outcasts and their delegation fighters';


--
-- Name: fighter_type_gang_legacies; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_type_gang_legacies (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    fighter_type_id uuid,
    fighter_gang_legacy_id uuid,
    "OLDgang_affiliation_id" uuid
);


--
-- Name: fighter_type_skill_access; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_type_skill_access (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    fighter_type_id uuid,
    skill_type_id uuid,
    access_level text NOT NULL,
    custom_fighter_type_id uuid,
    custom_skill_type_id uuid,
    CONSTRAINT fighter_type_skill_access_access_level_check CHECK ((access_level = ANY (ARRAY['primary'::text, 'secondary'::text, 'allowed'::text])))
);


--
-- Name: fighter_types; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighter_types (
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    fighter_type text,
    gang_type text,
    cost numeric,
    movement numeric,
    weapon_skill numeric,
    ballistic_skill numeric,
    strength numeric,
    toughness numeric,
    wounds numeric,
    initiative numeric,
    leadership numeric,
    cool numeric,
    willpower numeric,
    intelligence numeric,
    attacks numeric,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    gang_type_id uuid NOT NULL,
    special_rules jsonb[],
    free_skill boolean,
    is_gang_addition boolean DEFAULT false,
    limitation numeric,
    alignment public.alignment,
    fighter_specialisation_id uuid,
    updated_at timestamp with time zone,
    fighter_specialisation text,
    alliance_id uuid,
    alliance_crew_name text,
    is_spyrer boolean DEFAULT false,
    delegation_cost numeric,
    is_dramatis_personae boolean DEFAULT false NOT NULL,
    edition_id uuid,
    save numeric,
    fighter_subtypes jsonb DEFAULT '[]'::jsonb NOT NULL,
    starting_xp numeric,
    is_vehicle boolean DEFAULT false NOT NULL,
    fighter_variant text
);


--
-- Name: COLUMN fighter_types.edition_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighter_types.edition_id IS 'Denormalized from gang_types via the composite FK on (gang_type_id, edition_id); derived server-side from the chosen gang type, never accepted from clients.';


--
-- Name: COLUMN fighter_types.starting_xp; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighter_types.starting_xp IS 'XP a fighter of this type starts with at recruitment. Copied to fighters.starting_xp and seeds fighters.xp when the fighter is added. NULL means N/A: the type cannot gain XP.';


--
-- Name: COLUMN fighter_types.fighter_variant; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighter_types.fighter_variant IS 'Type variant label (Bonecrusher, Natborn). Distinguishes sibling rows of the same fighter_type. Not a specialisation -- that is the Specialist pick, on fighter_specialisation_id.';


--
-- Name: fighters; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.fighters (
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    fighter_name text,
    fighter_type text,
    credits numeric,
    movement numeric,
    weapon_skill numeric,
    ballistic_skill numeric,
    strength numeric,
    toughness numeric,
    wounds numeric,
    initiative numeric,
    leadership numeric,
    cool numeric,
    willpower numeric,
    intelligence numeric,
    attacks numeric,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    fighter_type_id uuid,
    gang_id uuid,
    kills numeric DEFAULT '0'::numeric,
    xp numeric DEFAULT '0'::numeric,
    special_rules jsonb[],
    "position" integer DEFAULT 0 NOT NULL,
    total_xp numeric DEFAULT '0'::numeric,
    free_skill boolean,
    updated_at timestamp with time zone,
    starved boolean DEFAULT false NOT NULL,
    killed boolean DEFAULT false NOT NULL,
    retired boolean DEFAULT false NOT NULL,
    enslaved boolean DEFAULT false NOT NULL,
    note text,
    cost_adjustment numeric DEFAULT '0'::numeric,
    label text,
    recovery boolean DEFAULT false NOT NULL,
    user_id uuid DEFAULT auth.uid(),
    fighter_specialisation_id uuid,
    fighter_specialisation text,
    fighter_pet_id uuid,
    image_url text,
    note_backstory text,
    captured boolean DEFAULT false NOT NULL,
    fighter_gang_legacy_id uuid,
    custom_fighter_type_id uuid,
    current_loadout integer,
    kill_count numeric,
    active_loadout_id uuid,
    selected_archetype_id uuid,
    captured_by_gang_id uuid,
    save numeric,
    fighter_subtypes jsonb DEFAULT '[]'::jsonb NOT NULL,
    is_vehicle boolean DEFAULT false NOT NULL,
    starting_xp numeric,
    fighter_variant text,
    promoted_from_prospect boolean DEFAULT false NOT NULL,
    CONSTRAINT fighters_label_check CHECK ((length(label) <= 5))
);


--
-- Name: TABLE fighters; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.fighters IS 'users records';


--
-- Name: COLUMN fighters.kill_count; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighters.kill_count IS 'kill_count is used to keep track of spyrers kill count';


--
-- Name: COLUMN fighters.save; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighters.save IS 'N26 Save characteristic (e.g. 4 renders as 4+). NULL for pre-N26 fighters.';


--
-- Name: COLUMN fighters.starting_xp; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighters.starting_xp IS 'XP this fighter was recruited with, copied from its (custom_)fighter_type at recruitment. NULL means N/A: the type cannot gain XP. Fixed thereafter: Advancements are earned on XP above this value, so it must not follow later edits to the fighter type.';


--
-- Name: COLUMN fighters.fighter_variant; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighters.fighter_variant IS 'Type variant label, following the fighter type. The variant follows the type; the specialisation follows the fighter.';


--
-- Name: COLUMN fighters.promoted_from_prospect; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.fighters.promoted_from_prospect IS 'True when the N26 Prospect→Ganger+Specialist promotion has been applied. Read by openAdvancementsFor to deduct one Advancement (the roll the promotion traded in). Written by applyN26ProspectPromotion, cleared by its undo path, preserved on copy.';


--
-- Name: forum_article_submissions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.forum_article_submissions (
    thread_id uuid NOT NULL,
    status text DEFAULT 'submitted'::text NOT NULL,
    review_note text,
    submitted_at timestamp with time zone DEFAULT now() NOT NULL,
    reviewed_at timestamp with time zone,
    reviewed_by uuid,
    CONSTRAINT forum_article_submissions_review_note_length CHECK ((char_length(review_note) <= 2000)),
    CONSTRAINT forum_article_submissions_status_check CHECK ((status = ANY (ARRAY['submitted'::text, 'changes_requested'::text, 'declined'::text])))
);


--
-- Name: TABLE forum_article_submissions; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.forum_article_submissions IS 'Threads their authors suggested as articles, until a moderator publishes them. Author and moderators only.';


--
-- Name: COLUMN forum_article_submissions.review_note; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.forum_article_submissions.review_note IS 'What the moderator told the author: the changes asked for, or why it was declined.';


--
-- Name: forum_categories; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.forum_categories (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    description text,
    "position" integer DEFAULT 0 NOT NULL,
    moderators_only boolean DEFAULT false NOT NULL,
    thread_count integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    image_url text,
    CONSTRAINT forum_categories_image_url_https CHECK (((image_url IS NULL) OR (image_url ~ '^https://[^[:space:]]+$'::text))),
    CONSTRAINT forum_categories_slug_format CHECK ((slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$'::text))
);


--
-- Name: COLUMN forum_categories."position"; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.forum_categories."position" IS 'Order on the forum index, lowest first.';


--
-- Name: COLUMN forum_categories.moderators_only; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.forum_categories.moderators_only IS 'Only moderators can start threads here (e.g. Announcements). Anyone can still reply.';


--
-- Name: COLUMN forum_categories.image_url; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.forum_categories.image_url IS 'Public https URL of the image shown beside this category. Null hides the image.';


--
-- Name: forum_imported_authors; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.forum_imported_authors (
    id uuid NOT NULL,
    xf_user_id integer,
    username text NOT NULL,
    profile_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone
);


--
-- Name: forum_poll_votes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.forum_poll_votes (
    post_id uuid NOT NULL,
    user_id uuid NOT NULL,
    option smallint NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: forum_post_likes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.forum_post_likes (
    post_id uuid NOT NULL,
    user_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: forum_post_revisions; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.forum_post_revisions (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    post_id uuid,
    content text NOT NULL,
    kind text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    created_by uuid,
    thread_id uuid,
    thread_title text,
    post_number integer,
    author_id uuid,
    CONSTRAINT forum_post_revisions_kind_check CHECK ((kind = ANY (ARRAY['edit'::text, 'delete'::text])))
);


--
-- Name: TABLE forum_post_revisions; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.forum_post_revisions IS 'The content a post had before each edit (kind edit) or before it was removed (kind delete). Moderators only.';


--
-- Name: COLUMN forum_post_revisions.post_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.forum_post_revisions.post_id IS 'NULL once the post is deleted with its thread; the other columns still say where it was and who wrote it.';


--
-- Name: COLUMN forum_post_revisions.thread_title; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.forum_post_revisions.thread_title IS 'Set on the revisions kept when a thread is deleted.';


--
-- Name: forum_posts; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.forum_posts (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    thread_id uuid NOT NULL,
    post_number integer NOT NULL,
    author_id uuid,
    content text NOT NULL,
    like_count integer DEFAULT 0 NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    deleted_at timestamp with time zone,
    deleted_by uuid,
    imported_author_id uuid,
    poll jsonb,
    CONSTRAINT forum_posts_content_length CHECK ((char_length(content) <= 50000)),
    CONSTRAINT forum_posts_poll_check CHECK (((poll IS NULL) OR ((jsonb_typeof((poll -> 'question'::text)) = 'string'::text) AND (jsonb_typeof((poll -> 'options'::text)) = 'array'::text) AND ((jsonb_array_length((poll -> 'options'::text)) >= 2) AND (jsonb_array_length((poll -> 'options'::text)) <= 10)) AND (jsonb_typeof((poll -> 'multiple'::text)) = 'boolean'::text))))
);


--
-- Name: COLUMN forum_posts.author_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.forum_posts.author_id IS 'NULL once the account is deleted; shown as "Unknown User".';


--
-- Name: COLUMN forum_posts.content; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.forum_posts.content IS 'Rich-text HTML (TipTap output). Sanitized when pages read it. Emptied when the post is removed; the text is kept in forum_post_revisions.';


--
-- Name: COLUMN forum_posts.updated_at; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.forum_posts.updated_at IS 'Set when the content is edited; shown as "edited".';


--
-- Name: forum_reports; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.forum_reports (
    post_id uuid NOT NULL,
    reporter_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    reason text NOT NULL,
    CONSTRAINT forum_reports_reason_length CHECK (((char_length(btrim(reason)) >= 1) AND (char_length(btrim(reason)) <= 500)))
);


--
-- Name: TABLE forum_reports; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.forum_reports IS 'Posts members reported to the moderators, one row per member and post, until a moderator dismisses them.';


--
-- Name: forum_tags; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.forum_tags (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    CONSTRAINT forum_tags_name_length CHECK (((char_length(btrim(name)) >= 1) AND (char_length(btrim(name)) <= 40)))
);


--
-- Name: TABLE forum_tags; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.forum_tags IS 'Tags for forum threads, edited in the database. Renaming one renames it on every thread.';


--
-- Name: forum_thread_reads; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.forum_thread_reads (
    user_id uuid NOT NULL,
    thread_id uuid NOT NULL,
    last_read_at timestamp with time zone NOT NULL
);


--
-- Name: TABLE forum_thread_reads; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.forum_thread_reads IS 'The time of the last post each user has read in each forum thread. A thread with a later post is unread.';


--
-- Name: forum_thread_tags; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.forum_thread_tags (
    thread_id uuid NOT NULL,
    tag_id uuid NOT NULL
);


--
-- Name: TABLE forum_thread_tags; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.forum_thread_tags IS 'The tags on each forum thread, at most 3.';


--
-- Name: forum_threads_number_seq; Type: SEQUENCE; Schema: public; Owner: -
--

ALTER TABLE public.forum_threads ALTER COLUMN number ADD GENERATED ALWAYS AS IDENTITY (
    SEQUENCE NAME public.forum_threads_number_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1
);


--
-- Name: friends; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.friends (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    requester_id uuid NOT NULL,
    addressee_id uuid NOT NULL,
    status character varying(20) NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone DEFAULT now(),
    CONSTRAINT friends_check CHECK ((requester_id <> addressee_id)),
    CONSTRAINT friends_status_check CHECK (((status)::text = ANY (ARRAY[('pending'::character varying)::text, ('accepted'::character varying)::text, ('blocked'::character varying)::text])))
);


--
-- Name: gang_affiliation; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gang_affiliation (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    name text,
    fighter_type_id uuid,
    edition_id uuid
);


--
-- Name: gang_logs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gang_logs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    gang_id uuid NOT NULL,
    user_id uuid,
    action_type text NOT NULL,
    description text NOT NULL,
    fighter_id uuid,
    created_at timestamp with time zone DEFAULT now(),
    vehicle_id uuid
);


--
-- Name: gang_origin_categories; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gang_origin_categories (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    category_name text
);


--
-- Name: gang_origins; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gang_origins (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    origin_name text,
    gang_origin_category_id uuid,
    edition_id uuid
);


--
-- Name: gang_portraits; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gang_portraits (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    storage_path text NOT NULL,
    credit jsonb NOT NULL,
    group_label text NOT NULL,
    style text NOT NULL,
    label text,
    CONSTRAINT gang_portraits_credit_check CHECK (((jsonb_typeof(credit) = 'object'::text) AND (btrim(COALESCE((credit ->> 'name'::text), ''::text)) <> ''::text))),
    CONSTRAINT gang_portraits_group_label_check CHECK ((btrim(group_label) <> ''::text)),
    CONSTRAINT gang_portraits_label_check CHECK (((label IS NULL) OR (btrim(label) <> ''::text))),
    CONSTRAINT gang_portraits_storage_path_check CHECK (((storage_path <> ''::text) AND (storage_path !~ '^/'::text))),
    CONSTRAINT gang_portraits_style_check CHECK ((style = ANY (ARRAY['colour'::text, 'black & white'::text, 'ai-assisted'::text])))
);


--
-- Name: TABLE gang_portraits; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.gang_portraits IS 'Catalogue of shared gang portraits in the gang-type-images bucket. One file belongs to one gallery section.';


--
-- Name: COLUMN gang_portraits.storage_path; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gang_portraits.storage_path IS 'Object path inside the gang-type-images bucket, such as djidiouf/house_cawdor.webp.';


--
-- Name: COLUMN gang_portraits.credit; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gang_portraits.credit IS 'Artist credit: name, url, and optional suffix. Shown with the portrait.';


--
-- Name: COLUMN gang_portraits.group_label; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gang_portraits.group_label IS 'Gallery section title, such as House Cawdor. Not a foreign key to gang_types.';


--
-- Name: COLUMN gang_portraits.style; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gang_portraits.style IS 'Portrait treatment used as a gallery filter: colour, black & white, or ai-assisted.';


--
-- Name: COLUMN gang_portraits.label; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gang_portraits.label IS 'Extra name within a section, such as Faith or Pride 1. Null on the main portrait.';


--
-- Name: gang_rules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gang_rules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    fighter_effect_type_id uuid NOT NULL,
    gang_type_id uuid NOT NULL,
    gang_origin_id uuid,
    gang_subtype_id uuid,
    excluded boolean DEFAULT false NOT NULL
);


--
-- Name: TABLE gang_rules; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.gang_rules IS 'Which gangs a gang-rules fighter effect type applies to. The rule applies when at least one of its non-excluded rows matches the gang and none of its excluded rows does.';


--
-- Name: COLUMN gang_rules.gang_type_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gang_rules.gang_type_id IS 'Required: a gang rule is a gang type''s rule, e.g. Van Saar, even when a subtype such as Malstrain Corrupted cancels it. Its fighters are the ones the rule applies to.';


--
-- Name: COLUMN gang_rules.excluded; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gang_rules.excluded IS 'true denies the rule to gangs matching this row''s scope, e.g. a subtype that cancels a house rule. A deny wins over any grant of the same rule.';


--
-- Name: gang_skill_set_ranks; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gang_skill_set_ranks (
    gang_id uuid NOT NULL,
    rank integer NOT NULL,
    skill_type_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    CONSTRAINT gang_skill_set_ranks_rank_check CHECK (((rank >= 1) AND (rank <= 4)))
);


--
-- Name: gang_stash; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gang_stash (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    gang_id uuid,
    equipment_id uuid,
    cost numeric,
    is_master_crafted boolean DEFAULT false NOT NULL,
    custom_equipment_id uuid
);


--
-- Name: gang_subtype_types; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gang_subtype_types (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    subtype text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    edition_id uuid
);


--
-- Name: TABLE gang_subtype_types; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.gang_subtype_types IS 'Gang subtype catalog (Chaos Corrupted, Wasteland, Skirmish, …). Formerly gang_variant_types.';


--
-- Name: COLUMN gang_subtype_types.subtype; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gang_subtype_types.subtype IS 'Display name of the gang subtype. Unique enough in practice per edition; matched by gangs.gang_subtypes UUID array.';


--
-- Name: gang_tactics_cards; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gang_tactics_cards (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    gang_id uuid NOT NULL,
    tactics_cards_id uuid NOT NULL,
    description text
);


--
-- Name: gang_types; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gang_types (
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    gang_type text,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    alignment public.alignment,
    is_hidden boolean DEFAULT false,
    trading_post_type_id uuid,
    affiliation boolean DEFAULT false,
    gang_origin_category_id uuid,
    edition_id uuid,
    parent_gang_type_id uuid,
    parent_gang_type_name text,
    CONSTRAINT gang_types_parent_not_self_check CHECK ((parent_gang_type_id IS DISTINCT FROM id)),
    CONSTRAINT gang_types_parent_requires_edition_check CHECK (((parent_gang_type_id IS NULL) OR (edition_id IS NOT NULL)))
);


--
-- Name: COLUMN gang_types.parent_gang_type_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gang_types.parent_gang_type_id IS 'House this gang list belongs to. House Escher: Wyld Hunt stores House Escher''s id here; House Escher itself stores null. Each row keeps its own fighter types.';


--
-- Name: COLUMN gang_types.parent_gang_type_name; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gang_types.parent_gang_type_name IS 'House name copied from the parent gang type. Null on root types. Owned by gang_types_set_parent_gang_type_name and gang_types_propagate_parent_gang_type_name; do not write it from the app.';


--
-- Name: gangs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.gangs (
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    user_id uuid,
    name text,
    gang_type text,
    credits numeric,
    last_updated timestamp with time zone,
    reputation numeric,
    rating numeric,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    gang_type_id uuid,
    alignment public.alignment,
    positioning jsonb,
    note text,
    alliance_id uuid,
    gang_subtypes jsonb,
    gang_colour text,
    image_url text,
    note_backstory text,
    gang_affiliation_id uuid,
    gang_origin_id uuid,
    wealth numeric,
    hidden boolean DEFAULT false,
    is_favourite boolean DEFAULT false NOT NULL,
    favourite_order integer,
    custom_gang_type_id uuid,
    note_private text,
    note_private_updated_at timestamp with time zone,
    trade_points numeric DEFAULT 0 NOT NULL,
    gang_portrait_id uuid,
    CONSTRAINT chk_gang_type_exclusive CHECK ((num_nonnulls(gang_type_id, custom_gang_type_id) = 1))
);


--
-- Name: COLUMN gangs.gang_subtypes; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gangs.gang_subtypes IS 'JSONB array of gang_subtype_types.id values held by this gang. Formerly gangs.gang_variants.';


--
-- Name: COLUMN gangs.trade_points; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gangs.trade_points IS 'N26 Trade Points resource. Only surfaced/edited for gangs whose gang type uses edition n26.';


--
-- Name: COLUMN gangs.gang_portrait_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.gangs.gang_portrait_id IS 'Selected shared portrait from gang_portraits. Null for a custom upload, the silhouette, or no catalogue image.';


--
-- Name: notification_sends; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.notification_sends (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    sender_id uuid,
    type text NOT NULL,
    campaign_id uuid,
    text text NOT NULL,
    recipient_count integer NOT NULL,
    sample_receiver_ids uuid[] DEFAULT '{}'::uuid[] NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    logged_in_since timestamp with time zone,
    CONSTRAINT notification_sends_recipient_count_check CHECK ((recipient_count >= 0)),
    CONSTRAINT notification_sends_type_check CHECK ((type = ANY (ARRAY['mm_announcement'::text, 'mm_staff_message'::text, 'campaign_message'::text])))
);


--
-- Name: TABLE notification_sends; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.notification_sends IS 'One composed notification send. Sent history reads this table, not the per-recipient notification rows.';


--
-- Name: COLUMN notification_sends.logged_in_since; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.notification_sends.logged_in_since IS 'Login cutoff for an admin all-user send. Null means every profile, including people who never logged in.';


--
-- Name: notifications; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.notifications (
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    text character varying NOT NULL,
    type character varying NOT NULL,
    sender_id uuid,
    receiver_id uuid NOT NULL,
    dismissed boolean DEFAULT false NOT NULL,
    link text,
    expires_at timestamp with time zone DEFAULT (now() + '30 days'::interval) NOT NULL,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    is_html boolean DEFAULT false NOT NULL,
    send_id uuid,
    CONSTRAINT notifications_type_check CHECK (((type)::text = ANY (ARRAY['info'::text, 'warning'::text, 'error'::text, 'campaign_invite'::text, 'friend_request'::text, 'battle_invite'::text, 'gang_invite'::text, 'campaign_join_request'::text, 'campaign_challenge'::text, 'user_message'::text, 'campaign_message'::text, 'mm_staff_message'::text, 'mm_announcement'::text, 'forum_reply'::text, 'forum_mention'::text, 'forum_article'::text, 'campaign_trade'::text])))
);

ALTER TABLE ONLY public.notifications REPLICA IDENTITY FULL;


--
-- Name: COLUMN notifications.is_html; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.notifications.is_html IS 'True when text is sanitized TipTap HTML. False is plain text, with optional **bold**.';


--
-- Name: profiles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.profiles (
    id uuid NOT NULL,
    username text NOT NULL,
    updated_at timestamp with time zone DEFAULT timezone('utc'::text, now()) NOT NULL,
    user_role text DEFAULT 'user'::text,
    patreon_user_id text,
    patron_status text,
    patreon_tier_title text,
    patreon_tier_id text,
    patreon_discord_role_ids text[],
    created_at timestamp with time zone DEFAULT timezone('utc'::text, now()),
    avatar_url text,
    CONSTRAINT username_format CHECK ((username ~ '^[a-zA-Z0-9_-]+$'::text)),
    CONSTRAINT username_length CHECK (((char_length(username) >= 3) AND (char_length(username) <= 20)))
);


--
-- Name: scenario_crew_selection_rules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.scenario_crew_selection_rules (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    scenario_table_entry_id uuid NOT NULL,
    role text,
    chosen_count text DEFAULT '0'::text NOT NULL,
    random_count text DEFAULT '0'::text NOT NULL,
    reinforcement_count smallint,
    reinforcements_per_round text,
    reinforcements_from_round smallint,
    CONSTRAINT scenario_crew_selection_rules_dice_format_check CHECK (((chosen_count ~ '^([0-9]+|[0-9]*D[0-9]+(\+[0-9]+)?)$'::text) AND (random_count ~ '^([0-9]+|[0-9]*D[0-9]+(\+[0-9]+)?)$'::text) AND ((reinforcements_per_round IS NULL) OR (reinforcements_per_round ~ '^([0-9]+|[0-9]*D[0-9]+(\+[0-9]+)?)$'::text)))),
    CONSTRAINT scenario_crew_selection_rules_reinforcements_check CHECK ((((reinforcement_count IS NULL) = (reinforcements_per_round IS NULL)) AND ((reinforcement_count IS NULL) = (reinforcements_from_round IS NULL)))),
    CONSTRAINT scenario_crew_selection_rules_role_check CHECK ((role = ANY (ARRAY['attacker'::text, 'defender'::text])))
);


--
-- Name: COLUMN scenario_crew_selection_rules.role; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.scenario_crew_selection_rules.role IS 'Scenario role this row applies to (attacker or defender, as in live_battle_participants.role). NULL applies to both gangs.';


--
-- Name: COLUMN scenario_crew_selection_rules.chosen_count; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.scenario_crew_selection_rules.chosen_count IS 'Fighters the player picks: the X of Custom (X), or of Hybrid (X+Y).';


--
-- Name: COLUMN scenario_crew_selection_rules.random_count; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.scenario_crew_selection_rules.random_count IS 'Fighters drawn at random after the picks: the X of Random (X), or the Y of Hybrid (X+Y).';


--
-- Name: COLUMN scenario_crew_selection_rules.reinforcement_count; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.scenario_crew_selection_rules.reinforcement_count IS 'The X of the Reinforcements (X) rule. NULL when the rule is not in play.';


--
-- Name: COLUMN scenario_crew_selection_rules.reinforcements_per_round; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.scenario_crew_selection_rules.reinforcements_per_round IS 'Reinforcements arriving each round, in dice notation (''D3'').';


--
-- Name: COLUMN scenario_crew_selection_rules.reinforcements_from_round; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.scenario_crew_selection_rules.reinforcements_from_round IS 'First round reinforcements arrive in.';


--
-- Name: scenario_table_entries; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.scenario_table_entries (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    edition_id uuid NOT NULL,
    scenario_table_id uuid NOT NULL,
    name text NOT NULL,
    d6_min smallint NOT NULL,
    d6_max smallint NOT NULL,
    CONSTRAINT scenario_table_entries_d6_order_check CHECK ((d6_min <= d6_max))
);


--
-- Name: scenario_tables; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.scenario_tables (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    edition_id uuid NOT NULL,
    gang_type_id uuid,
    table_type text NOT NULL,
    name text NOT NULL,
    CONSTRAINT scenario_tables_table_type_check CHECK ((table_type = ANY (ARRAY['deployment'::text, 'objective'::text, 'side_job'::text, 'crew_selection'::text])))
);


--
-- Name: COLUMN scenario_tables.gang_type_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.scenario_tables.gang_type_id IS 'Gang type this table belongs to. NULL is the edition''s core table for its table_type, offered to every gang. A value also covers that type''s alternate lists via gang_types.parent_gang_type_id.';


--
-- Name: COLUMN scenario_tables.table_type; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.scenario_tables.table_type IS 'Which of the four scenario generation tables this is: deployment, objective, side_job or crew_selection.';


--
-- Name: scenarios; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.scenarios (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    scenario_name text,
    campaign_type_id uuid,
    scenario_tags text,
    scenario_number numeric,
    edition_id uuid
);


--
-- Name: skill_access_archetypes; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.skill_access_archetypes (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    name text NOT NULL,
    description text,
    skill_access jsonb DEFAULT '[]'::jsonb NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone,
    fighter_subtype_id uuid
);


--
-- Name: skill_types; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.skill_types (
    id uuid DEFAULT extensions.uuid_generate_v4() NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone,
    name text NOT NULL,
    legendary_name boolean DEFAULT false NOT NULL,
    edition_id uuid
);


--
-- Name: skills; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.skills (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now(),
    updated_at timestamp with time zone,
    name text,
    skill_type_id uuid,
    gang_origin_id uuid,
    grants_equipment jsonb,
    usable_by text[],
    CONSTRAINT skills_usable_by_check CHECK (((usable_by IS NULL) OR ((cardinality(usable_by) > 0) AND (usable_by <@ ARRAY['fighter'::text, 'walker'::text, 'vehicle'::text]))))
);


--
-- Name: COLUMN skills.grants_equipment; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.skills.grants_equipment IS 'Equipment a fighter receives with this skill, e.g. {"selection_type": "fixed", "options": [{"equipment_id": "...", "additional_cost": 0}]}. Same shape as equipment.grants_equipment; only fixed grants are used. Null = grants nothing.';


--
-- Name: COLUMN skills.usable_by; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.skills.usable_by IS 'N26 roster kinds that may use this skill. Null = no restriction. Allowed values: fighter, walker, vehicle. Book tags map to {fighter}, {fighter,walker}, {fighter,vehicle}.';


--
-- Name: tactics_cards; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tactics_cards (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    edition_id uuid NOT NULL,
    name text NOT NULL,
    d66_min smallint,
    d66_max smallint,
    tactics_cards_pack_id uuid NOT NULL,
    CONSTRAINT tactics_cards_d66_order_check CHECK (((d66_min IS NULL) OR (d66_min <= d66_max))),
    CONSTRAINT tactics_cards_d66_pair_check CHECK ((((d66_min IS NULL) AND (d66_max IS NULL)) OR ((d66_min IS NOT NULL) AND (d66_max IS NOT NULL))))
);


--
-- Name: tactics_cards_packs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.tactics_cards_packs (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    edition_id uuid NOT NULL,
    gang_type_id uuid,
    name text NOT NULL
);


--
-- Name: COLUMN tactics_cards_packs.gang_type_id; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.tactics_cards_packs.gang_type_id IS 'Gang type this deck belongs to. NULL is the edition''s core deck, offered to every gang and used when no pack is picked. A value also covers that type''s alternate lists via gang_types.parent_gang_type_id.';


--
-- Name: territories; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.territories (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    campaign_type_id uuid,
    territory_name text NOT NULL,
    updated_at timestamp with time zone,
    playing_card text,
    edition_id uuid,
    credits numeric,
    controlled_gang_type_id uuid,
    controlled_credits numeric
);


--
-- Name: trading_post_equipment; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.trading_post_equipment (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    trading_post_type_id uuid,
    equipment_id uuid,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone
);


--
-- Name: trading_post_types; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.trading_post_types (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    trading_post_name text,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    edition_id uuid
);


--
-- Name: user_guides; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_guides (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    edition_id uuid NOT NULL,
    content text DEFAULT ''::text NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone,
    updated_by uuid
);


--
-- Name: TABLE user_guides; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON TABLE public.user_guides IS 'Admin-editable user guide, one HTML document per edition. Rendered on /user-guide.';


--
-- Name: COLUMN user_guides.content; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.user_guides.content IS 'Full guide as rich-text HTML (TipTap output). Headings drive the generated table of contents.';


--
-- Name: user_notification_preferences; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.user_notification_preferences (
    user_id uuid NOT NULL,
    notification_type text NOT NULL,
    enabled boolean NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    updated_at timestamp with time zone DEFAULT now() NOT NULL
);


--
-- Name: vehicle_types; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.vehicle_types (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    vehicle_type text,
    movement numeric,
    front numeric,
    side numeric,
    rear numeric,
    hull_points numeric,
    handling numeric,
    save numeric,
    body_slots numeric,
    drive_slots numeric,
    engine_slots numeric,
    special_rules jsonb,
    body_slots_occupied numeric,
    drive_slots_occupied numeric,
    engine_slots_occupied numeric,
    gang_type_id uuid,
    cost numeric,
    hardpoints jsonb,
    edition_id uuid
);


--
-- Name: vehicles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.vehicles (
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    vehicle_name text,
    movement numeric,
    front numeric,
    side numeric,
    rear numeric,
    hull_points numeric,
    handling numeric,
    save numeric,
    body_slots numeric,
    drive_slots numeric,
    engine_slots numeric,
    special_rules jsonb,
    fighter_id uuid,
    body_slots_occupied numeric,
    drive_slots_occupied numeric,
    engine_slots_occupied numeric,
    vehicle_type_id uuid,
    cost numeric,
    vehicle_type text,
    gang_id uuid,
    updated_at timestamp with time zone DEFAULT now(),
    hardpoints numeric
);


--
-- Name: weapon_profiles; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.weapon_profiles (
    equipment_id uuid NOT NULL,
    created_at timestamp with time zone DEFAULT now() NOT NULL,
    profile_name text,
    range_short text NOT NULL,
    range_long text NOT NULL,
    acc_short text NOT NULL,
    acc_long text NOT NULL,
    strength text NOT NULL,
    ap text NOT NULL,
    damage text NOT NULL,
    ammo text NOT NULL,
    traits text,
    id uuid DEFAULT gen_random_uuid() NOT NULL,
    weapon_group_id uuid,
    sort_order numeric,
    lethality text
);


--
-- Name: COLUMN weapon_profiles.lethality; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON COLUMN public.weapon_profiles.lethality IS 'N26 Lethality characteristic. NULL for pre-N26 profiles, which use damage instead.';


--
-- Name: alliances alliances_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.alliances
    ADD CONSTRAINT alliances_pkey PRIMARY KEY (id);


--
-- Name: campaign_allegiances campaign_allegiances_campaign_id_allegiance_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_allegiances
    ADD CONSTRAINT campaign_allegiances_campaign_id_allegiance_name_key UNIQUE (campaign_id, allegiance_name);


--
-- Name: campaign_allegiances campaign_allegiances_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_allegiances
    ADD CONSTRAINT campaign_allegiances_pkey PRIMARY KEY (id);


--
-- Name: campaign_battles campaign_battles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_battles
    ADD CONSTRAINT campaign_battles_pkey PRIMARY KEY (id);


--
-- Name: campaign_gang_resources campaign_gang_resources_campaign_gang_id_campaign_resource__key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_gang_resources
    ADD CONSTRAINT campaign_gang_resources_campaign_gang_id_campaign_resource__key UNIQUE (campaign_gang_id, campaign_resource_id);


--
-- Name: campaign_gang_resources campaign_gang_resources_campaign_gang_id_campaign_type_reso_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_gang_resources
    ADD CONSTRAINT campaign_gang_resources_campaign_gang_id_campaign_type_reso_key UNIQUE (campaign_gang_id, campaign_type_resource_id);


--
-- Name: campaign_gang_resources campaign_gang_resources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_gang_resources
    ADD CONSTRAINT campaign_gang_resources_pkey PRIMARY KEY (id);


--
-- Name: campaign_join_requests campaign_join_requests_campaign_user_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_join_requests
    ADD CONSTRAINT campaign_join_requests_campaign_user_key UNIQUE (campaign_id, user_id);


--
-- Name: campaign_join_requests campaign_join_requests_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_join_requests
    ADD CONSTRAINT campaign_join_requests_pkey PRIMARY KEY (id);


--
-- Name: campaign_map_objects campaign_map_objects_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_map_objects
    ADD CONSTRAINT campaign_map_objects_pkey PRIMARY KEY (id);


--
-- Name: campaign_maps campaign_maps_campaign_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_maps
    ADD CONSTRAINT campaign_maps_campaign_id_key UNIQUE (campaign_id);


--
-- Name: campaign_maps campaign_maps_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_maps
    ADD CONSTRAINT campaign_maps_pkey PRIMARY KEY (id);


--
-- Name: campaign_gangs campaign_members_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_gangs
    ADD CONSTRAINT campaign_members_pkey PRIMARY KEY (id);


--
-- Name: campaign_members campaign_members_pkey1; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_members
    ADD CONSTRAINT campaign_members_pkey1 PRIMARY KEY (id);


--
-- Name: campaign_portraits campaign_portraits_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_portraits
    ADD CONSTRAINT campaign_portraits_pkey PRIMARY KEY (id);


--
-- Name: campaign_portraits campaign_portraits_storage_path_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_portraits
    ADD CONSTRAINT campaign_portraits_storage_path_key UNIQUE (storage_path);


--
-- Name: campaign_resources campaign_resources_campaign_id_resource_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_resources
    ADD CONSTRAINT campaign_resources_campaign_id_resource_name_key UNIQUE (campaign_id, resource_name);


--
-- Name: campaign_resources campaign_resources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_resources
    ADD CONSTRAINT campaign_resources_pkey PRIMARY KEY (id);


--
-- Name: territories campaign_territories_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.territories
    ADD CONSTRAINT campaign_territories_pkey PRIMARY KEY (id);


--
-- Name: campaign_territories campaign_territories_pkey1; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_territories
    ADD CONSTRAINT campaign_territories_pkey1 PRIMARY KEY (id);


--
-- Name: campaign_trade_items campaign_trade_items_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_trade_items
    ADD CONSTRAINT campaign_trade_items_pkey PRIMARY KEY (id);


--
-- Name: campaign_trades campaign_trades_id_campaign_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_trades
    ADD CONSTRAINT campaign_trades_id_campaign_id_key UNIQUE (id, campaign_id);


--
-- Name: campaign_trades campaign_trades_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_trades
    ADD CONSTRAINT campaign_trades_pkey PRIMARY KEY (id);


--
-- Name: campaign_triumphs campaign_triumphs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_triumphs
    ADD CONSTRAINT campaign_triumphs_pkey PRIMARY KEY (id);


--
-- Name: campaign_type_allegiances campaign_type_allegiances_campaign_type_id_allegiance_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_type_allegiances
    ADD CONSTRAINT campaign_type_allegiances_campaign_type_id_allegiance_name_key UNIQUE (campaign_type_id, allegiance_name);


--
-- Name: campaign_type_allegiances campaign_type_allegiances_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_type_allegiances
    ADD CONSTRAINT campaign_type_allegiances_pkey PRIMARY KEY (id);


--
-- Name: campaign_type_resources campaign_type_resources_campaign_type_id_resource_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_type_resources
    ADD CONSTRAINT campaign_type_resources_campaign_type_id_resource_name_key UNIQUE (campaign_type_id, resource_name);


--
-- Name: campaign_type_resources campaign_type_resources_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_type_resources
    ADD CONSTRAINT campaign_type_resources_pkey PRIMARY KEY (id);


--
-- Name: campaign_types campaign_types_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_types
    ADD CONSTRAINT campaign_types_pkey PRIMARY KEY (id);


--
-- Name: campaigns campaigns_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaigns
    ADD CONSTRAINT campaigns_pkey PRIMARY KEY (id);


--
-- Name: count_limits count_limits_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.count_limits
    ADD CONSTRAINT count_limits_pkey PRIMARY KEY (id);


--
-- Name: custom_collections custom_collections_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_collections
    ADD CONSTRAINT custom_collections_pkey PRIMARY KEY (id);


--
-- Name: custom_equipment custom_equipment_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_equipment
    ADD CONSTRAINT custom_equipment_pkey PRIMARY KEY (id);


--
-- Name: custom_fighter_type_equipment custom_fighter_type_equipment_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_fighter_type_equipment
    ADD CONSTRAINT custom_fighter_type_equipment_pkey PRIMARY KEY (id);


--
-- Name: custom_fighter_types custom_fighters_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_fighter_types
    ADD CONSTRAINT custom_fighters_pkey PRIMARY KEY (id);


--
-- Name: custom_gang_types custom_gang_types_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_gang_types
    ADD CONSTRAINT custom_gang_types_pkey PRIMARY KEY (id);


--
-- Name: custom_shared custom_shared_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_shared
    ADD CONSTRAINT custom_shared_pkey PRIMARY KEY (id);


--
-- Name: custom_skill_types custom_skill_types_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_skill_types
    ADD CONSTRAINT custom_skill_types_pkey PRIMARY KEY (id);


--
-- Name: custom_skills custom_skills_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_skills
    ADD CONSTRAINT custom_skills_pkey PRIMARY KEY (id);


--
-- Name: custom_trading_post_availability custom_trading_post_availability_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_availability
    ADD CONSTRAINT custom_trading_post_availability_pkey PRIMARY KEY (id);


--
-- Name: custom_trading_post_equipment custom_trading_post_equipment_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_equipment
    ADD CONSTRAINT custom_trading_post_equipment_pkey PRIMARY KEY (id);


--
-- Name: custom_trading_post_pricing custom_trading_post_pricing_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_pricing
    ADD CONSTRAINT custom_trading_post_pricing_pkey PRIMARY KEY (id);


--
-- Name: custom_trading_posts custom_trading_posts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_posts
    ADD CONSTRAINT custom_trading_posts_pkey PRIMARY KEY (id);


--
-- Name: custom_weapon_profiles custom_weapon_profiles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_weapon_profiles
    ADD CONSTRAINT custom_weapon_profiles_pkey PRIMARY KEY (id);


--
-- Name: editions editions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.editions
    ADD CONSTRAINT editions_pkey PRIMARY KEY (id);


--
-- Name: editions editions_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.editions
    ADD CONSTRAINT editions_slug_key UNIQUE (slug);


--
-- Name: email_deliveries email_deliveries_notification_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_deliveries
    ADD CONSTRAINT email_deliveries_notification_id_key UNIQUE (notification_id);


--
-- Name: email_deliveries email_deliveries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_deliveries
    ADD CONSTRAINT email_deliveries_pkey PRIMARY KEY (id);


--
-- Name: equipment_categories equipment_categories_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.equipment_categories
    ADD CONSTRAINT equipment_categories_pkey PRIMARY KEY (id);


--
-- Name: equipment_discounts equipment_discounts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.equipment_discounts
    ADD CONSTRAINT equipment_discounts_pkey PRIMARY KEY (id);


--
-- Name: equipment_availability equipment_rarity_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.equipment_availability
    ADD CONSTRAINT equipment_rarity_pkey PRIMARY KEY (id);


--
-- Name: exotic_beasts exotic_beasts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.exotic_beasts
    ADD CONSTRAINT exotic_beasts_pkey PRIMARY KEY (id);


--
-- Name: fighter_effect_categories fighter_effect_categories_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_effect_categories
    ADD CONSTRAINT fighter_effect_categories_pkey PRIMARY KEY (id);


--
-- Name: fighter_effect_modifiers fighter_effect_stat_modifiers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_effect_modifiers
    ADD CONSTRAINT fighter_effect_stat_modifiers_pkey PRIMARY KEY (id);


--
-- Name: fighter_effect_type_modifiers fighter_effect_type_modifiers_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_effect_type_modifiers
    ADD CONSTRAINT fighter_effect_type_modifiers_pkey PRIMARY KEY (id);


--
-- Name: fighter_effect_types fighter_effect_types_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_effect_types
    ADD CONSTRAINT fighter_effect_types_pkey PRIMARY KEY (id);


--
-- Name: fighter_effects fighter_effects_id_fighter_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_effects
    ADD CONSTRAINT fighter_effects_id_fighter_id_key UNIQUE (id, fighter_id);


--
-- Name: fighter_effects fighter_effects_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_effects
    ADD CONSTRAINT fighter_effects_pkey PRIMARY KEY (id);


--
-- Name: fighter_equipment_selections fighter_equipment_selections_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_equipment_selections
    ADD CONSTRAINT fighter_equipment_selections_pkey PRIMARY KEY (id);


--
-- Name: fighter_exotic_beasts fighter_exotic_beasts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_exotic_beasts
    ADD CONSTRAINT fighter_exotic_beasts_pkey PRIMARY KEY (id);


--
-- Name: fighter_gang_legacy fighter_gang_legacy_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_gang_legacy
    ADD CONSTRAINT fighter_gang_legacy_pkey PRIMARY KEY (id);


--
-- Name: fighter_injuries fighter_injuries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_injuries
    ADD CONSTRAINT fighter_injuries_pkey PRIMARY KEY (id);


--
-- Name: fighter_loadout_equipment fighter_loadout_equipment_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_loadout_equipment
    ADD CONSTRAINT fighter_loadout_equipment_pkey PRIMARY KEY (loadout_id, fighter_equipment_id);


--
-- Name: fighter_loadouts fighter_loadouts_fighter_id_loadout_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_loadouts
    ADD CONSTRAINT fighter_loadouts_fighter_id_loadout_name_key UNIQUE (fighter_id, loadout_name);


--
-- Name: fighter_loadouts fighter_loadouts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_loadouts
    ADD CONSTRAINT fighter_loadouts_pkey PRIMARY KEY (id);


--
-- Name: fighter_ooa_records fighter_ooa_records_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_ooa_records
    ADD CONSTRAINT fighter_ooa_records_pkey PRIMARY KEY (id);


--
-- Name: fighter_skill_access_override fighter_skill_access_override_custom_skill_type_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_skill_access_override
    ADD CONSTRAINT fighter_skill_access_override_custom_skill_type_id_key UNIQUE (fighter_id, custom_skill_type_id);


--
-- Name: fighter_skill_access_override fighter_skill_access_override_fighter_id_skill_type_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_skill_access_override
    ADD CONSTRAINT fighter_skill_access_override_fighter_id_skill_type_id_key UNIQUE (fighter_id, skill_type_id);


--
-- Name: fighter_skill_access_override fighter_skill_access_override_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_skill_access_override
    ADD CONSTRAINT fighter_skill_access_override_pkey PRIMARY KEY (id);


--
-- Name: fighter_skills fighter_skills_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_skills
    ADD CONSTRAINT fighter_skills_pkey PRIMARY KEY (id);


--
-- Name: fighter_specialisations fighter_specialisations_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_specialisations
    ADD CONSTRAINT fighter_specialisations_pkey PRIMARY KEY (id);


--
-- Name: fighter_defaults fighter_starting_weapons_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_defaults
    ADD CONSTRAINT fighter_starting_weapons_pkey PRIMARY KEY (id);


--
-- Name: fighter_subtypes fighter_subtypes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_subtypes
    ADD CONSTRAINT fighter_subtypes_pkey PRIMARY KEY (id);


--
-- Name: fighter_type_availability fighter_type_availability_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_availability
    ADD CONSTRAINT fighter_type_availability_pkey PRIMARY KEY (id);


--
-- Name: fighter_type_equipment fighter_type_equipment_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_equipment
    ADD CONSTRAINT fighter_type_equipment_pkey PRIMARY KEY (id);


--
-- Name: fighter_type_gang_cost fighter_type_gang_cost_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_gang_cost
    ADD CONSTRAINT fighter_type_gang_cost_pkey PRIMARY KEY (id);


--
-- Name: fighter_type_gang_legacies fighter_type_gang_lineage_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_gang_legacies
    ADD CONSTRAINT fighter_type_gang_lineage_pkey PRIMARY KEY (id);


--
-- Name: fighter_type_skill_access fighter_type_skill_access_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_skill_access
    ADD CONSTRAINT fighter_type_skill_access_pkey PRIMARY KEY (id);


--
-- Name: fighter_types fighter_types_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_types
    ADD CONSTRAINT fighter_types_pkey PRIMARY KEY (id);


--
-- Name: fighter_equipment fighter_weapons_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_equipment
    ADD CONSTRAINT fighter_weapons_pkey PRIMARY KEY (id);


--
-- Name: fighters fighters_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighters
    ADD CONSTRAINT fighters_pkey PRIMARY KEY (id);


--
-- Name: forum_article_submissions forum_article_submissions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_article_submissions
    ADD CONSTRAINT forum_article_submissions_pkey PRIMARY KEY (thread_id);


--
-- Name: forum_categories forum_categories_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_categories
    ADD CONSTRAINT forum_categories_pkey PRIMARY KEY (id);


--
-- Name: forum_categories forum_categories_slug_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_categories
    ADD CONSTRAINT forum_categories_slug_key UNIQUE (slug);


--
-- Name: forum_imported_authors forum_imported_authors_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_imported_authors
    ADD CONSTRAINT forum_imported_authors_pkey PRIMARY KEY (id);


--
-- Name: forum_imported_authors forum_imported_authors_xf_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_imported_authors
    ADD CONSTRAINT forum_imported_authors_xf_user_id_key UNIQUE (xf_user_id);


--
-- Name: forum_poll_votes forum_poll_votes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_poll_votes
    ADD CONSTRAINT forum_poll_votes_pkey PRIMARY KEY (post_id, user_id, option);


--
-- Name: forum_post_likes forum_post_likes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_post_likes
    ADD CONSTRAINT forum_post_likes_pkey PRIMARY KEY (post_id, user_id);


--
-- Name: forum_post_revisions forum_post_revisions_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_post_revisions
    ADD CONSTRAINT forum_post_revisions_pkey PRIMARY KEY (id);


--
-- Name: forum_posts forum_posts_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_posts
    ADD CONSTRAINT forum_posts_pkey PRIMARY KEY (id);


--
-- Name: forum_posts forum_posts_thread_number_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_posts
    ADD CONSTRAINT forum_posts_thread_number_key UNIQUE (thread_id, post_number);


--
-- Name: forum_reports forum_reports_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_reports
    ADD CONSTRAINT forum_reports_pkey PRIMARY KEY (post_id, reporter_id);


--
-- Name: forum_tags forum_tags_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_tags
    ADD CONSTRAINT forum_tags_name_key UNIQUE (name);


--
-- Name: forum_tags forum_tags_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_tags
    ADD CONSTRAINT forum_tags_pkey PRIMARY KEY (id);


--
-- Name: forum_thread_reads forum_thread_reads_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_thread_reads
    ADD CONSTRAINT forum_thread_reads_pkey PRIMARY KEY (user_id, thread_id);


--
-- Name: forum_thread_tags forum_thread_tags_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_thread_tags
    ADD CONSTRAINT forum_thread_tags_pkey PRIMARY KEY (thread_id, tag_id);


--
-- Name: forum_threads forum_threads_number_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_threads
    ADD CONSTRAINT forum_threads_number_key UNIQUE (number);


--
-- Name: forum_threads forum_threads_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_threads
    ADD CONSTRAINT forum_threads_pkey PRIMARY KEY (id);


--
-- Name: friends friends_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.friends
    ADD CONSTRAINT friends_pkey PRIMARY KEY (id);


--
-- Name: friends friends_requester_id_addressee_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.friends
    ADD CONSTRAINT friends_requester_id_addressee_id_key UNIQUE (requester_id, addressee_id);


--
-- Name: gang_logs gang_activity_logs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_logs
    ADD CONSTRAINT gang_activity_logs_pkey PRIMARY KEY (id);


--
-- Name: gang_affiliation gang_affiliation_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_affiliation
    ADD CONSTRAINT gang_affiliation_pkey PRIMARY KEY (id);


--
-- Name: gang_origin_categories gang_origin_categories_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_origin_categories
    ADD CONSTRAINT gang_origin_categories_pkey PRIMARY KEY (id);


--
-- Name: gang_origins gang_origins_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_origins
    ADD CONSTRAINT gang_origins_pkey PRIMARY KEY (id);


--
-- Name: gang_portraits gang_portraits_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_portraits
    ADD CONSTRAINT gang_portraits_pkey PRIMARY KEY (id);


--
-- Name: gang_portraits gang_portraits_storage_path_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_portraits
    ADD CONSTRAINT gang_portraits_storage_path_key UNIQUE (storage_path);


--
-- Name: gang_rules gang_rules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_rules
    ADD CONSTRAINT gang_rules_pkey PRIMARY KEY (id);


--
-- Name: gang_skill_set_ranks gang_skill_set_ranks_gang_id_skill_type_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_skill_set_ranks
    ADD CONSTRAINT gang_skill_set_ranks_gang_id_skill_type_id_key UNIQUE (gang_id, skill_type_id);


--
-- Name: gang_skill_set_ranks gang_skill_set_ranks_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_skill_set_ranks
    ADD CONSTRAINT gang_skill_set_ranks_pkey PRIMARY KEY (gang_id, rank);


--
-- Name: gang_stash gang_stash_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_stash
    ADD CONSTRAINT gang_stash_pkey PRIMARY KEY (id);


--
-- Name: gang_subtype_types gang_subtype_types_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_subtype_types
    ADD CONSTRAINT gang_subtype_types_pkey PRIMARY KEY (id);


--
-- Name: gang_tactics_cards gang_tactics_cards_gang_id_tactics_cards_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_tactics_cards
    ADD CONSTRAINT gang_tactics_cards_gang_id_tactics_cards_id_key UNIQUE (gang_id, tactics_cards_id);


--
-- Name: gang_tactics_cards gang_tactics_cards_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_tactics_cards
    ADD CONSTRAINT gang_tactics_cards_pkey PRIMARY KEY (id);


--
-- Name: gang_types gang_types_id_edition_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_types
    ADD CONSTRAINT gang_types_id_edition_id_key UNIQUE (id, edition_id);


--
-- Name: gang_types gang_types_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_types
    ADD CONSTRAINT gang_types_pkey PRIMARY KEY (id);


--
-- Name: gangs gangs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gangs
    ADD CONSTRAINT gangs_pkey PRIMARY KEY (id);


--
-- Name: live_battle_fighters live_battle_fighters_live_battle_id_fighter_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battle_fighters
    ADD CONSTRAINT live_battle_fighters_live_battle_id_fighter_id_key UNIQUE (live_battle_id, fighter_id);


--
-- Name: live_battle_fighters live_battle_fighters_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battle_fighters
    ADD CONSTRAINT live_battle_fighters_pkey PRIMARY KEY (id);


--
-- Name: live_battle_participants live_battle_participants_live_battle_id_gang_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battle_participants
    ADD CONSTRAINT live_battle_participants_live_battle_id_gang_id_key UNIQUE (live_battle_id, gang_id);


--
-- Name: live_battle_participants live_battle_participants_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battle_participants
    ADD CONSTRAINT live_battle_participants_pkey PRIMARY KEY (id);


--
-- Name: live_battles live_battles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battles
    ADD CONSTRAINT live_battles_pkey PRIMARY KEY (id);


--
-- Name: notification_sends notification_sends_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notification_sends
    ADD CONSTRAINT notification_sends_pkey PRIMARY KEY (id);


--
-- Name: notifications notifications_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notifications
    ADD CONSTRAINT notifications_pkey PRIMARY KEY (id);


--
-- Name: profiles profiles_patreon_user_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_patreon_user_id_key UNIQUE (patreon_user_id);


--
-- Name: profiles profiles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_pkey PRIMARY KEY (id);


--
-- Name: profiles profiles_username_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_username_key UNIQUE (username);


--
-- Name: scenario_crew_selection_rules scenario_crew_selection_rules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scenario_crew_selection_rules
    ADD CONSTRAINT scenario_crew_selection_rules_pkey PRIMARY KEY (id);


--
-- Name: scenario_crew_selection_rules scenario_crew_selection_rules_scenario_table_entry_id_role_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scenario_crew_selection_rules
    ADD CONSTRAINT scenario_crew_selection_rules_scenario_table_entry_id_role_key UNIQUE NULLS NOT DISTINCT (scenario_table_entry_id, role);


--
-- Name: scenario_table_entries scenario_table_entries_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scenario_table_entries
    ADD CONSTRAINT scenario_table_entries_pkey PRIMARY KEY (id);


--
-- Name: scenario_table_entries scenario_table_entries_scenario_table_id_d6_min_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scenario_table_entries
    ADD CONSTRAINT scenario_table_entries_scenario_table_id_d6_min_key UNIQUE (scenario_table_id, d6_min);


--
-- Name: scenario_table_entries scenario_table_entries_scenario_table_id_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scenario_table_entries
    ADD CONSTRAINT scenario_table_entries_scenario_table_id_name_key UNIQUE (scenario_table_id, name);


--
-- Name: scenario_tables scenario_tables_edition_id_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scenario_tables
    ADD CONSTRAINT scenario_tables_edition_id_name_key UNIQUE (edition_id, name);


--
-- Name: scenario_tables scenario_tables_edition_type_gang_type_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scenario_tables
    ADD CONSTRAINT scenario_tables_edition_type_gang_type_key UNIQUE NULLS NOT DISTINCT (edition_id, table_type, gang_type_id);


--
-- Name: scenario_tables scenario_tables_id_edition_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scenario_tables
    ADD CONSTRAINT scenario_tables_id_edition_id_key UNIQUE (id, edition_id);


--
-- Name: scenario_tables scenario_tables_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scenario_tables
    ADD CONSTRAINT scenario_tables_pkey PRIMARY KEY (id);


--
-- Name: scenarios scenarios_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scenarios
    ADD CONSTRAINT scenarios_pkey PRIMARY KEY (id);


--
-- Name: skill_access_archetypes skill_access_archetypes_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skill_access_archetypes
    ADD CONSTRAINT skill_access_archetypes_pkey PRIMARY KEY (id);


--
-- Name: skill_types skill_types_edition_id_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skill_types
    ADD CONSTRAINT skill_types_edition_id_name_key UNIQUE (edition_id, name);


--
-- Name: CONSTRAINT skill_types_edition_id_name_key ON skill_types; Type: COMMENT; Schema: public; Owner: -
--

COMMENT ON CONSTRAINT skill_types_edition_id_name_key ON public.skill_types IS 'Skill-set names are unique within an edition, not globally.';


--
-- Name: skill_types skill_types_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skill_types
    ADD CONSTRAINT skill_types_pkey PRIMARY KEY (id);


--
-- Name: skills skills_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skills
    ADD CONSTRAINT skills_pkey PRIMARY KEY (id);


--
-- Name: tactics_cards_packs tactics_cards_packs_edition_id_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tactics_cards_packs
    ADD CONSTRAINT tactics_cards_packs_edition_id_name_key UNIQUE (edition_id, name);


--
-- Name: tactics_cards_packs tactics_cards_packs_id_edition_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tactics_cards_packs
    ADD CONSTRAINT tactics_cards_packs_id_edition_id_key UNIQUE (id, edition_id);


--
-- Name: tactics_cards_packs tactics_cards_packs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tactics_cards_packs
    ADD CONSTRAINT tactics_cards_packs_pkey PRIMARY KEY (id);


--
-- Name: tactics_cards tactics_cards_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tactics_cards
    ADD CONSTRAINT tactics_cards_pkey PRIMARY KEY (id);


--
-- Name: tactics_cards tactics_cards_tactics_cards_pack_id_name_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tactics_cards
    ADD CONSTRAINT tactics_cards_tactics_cards_pack_id_name_key UNIQUE (tactics_cards_pack_id, name);


--
-- Name: trading_post_equipment trading_post_equipment_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.trading_post_equipment
    ADD CONSTRAINT trading_post_equipment_pkey PRIMARY KEY (id);


--
-- Name: trading_post_types trading_post_types_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.trading_post_types
    ADD CONSTRAINT trading_post_types_pkey PRIMARY KEY (id);


--
-- Name: fighter_equipment_selections unique_fighter_type_id; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_equipment_selections
    ADD CONSTRAINT unique_fighter_type_id UNIQUE (fighter_type_id);


--
-- Name: user_guides user_guides_edition_id_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_guides
    ADD CONSTRAINT user_guides_edition_id_key UNIQUE (edition_id);


--
-- Name: user_guides user_guides_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_guides
    ADD CONSTRAINT user_guides_pkey PRIMARY KEY (id);


--
-- Name: user_notification_preferences user_notification_preferences_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_notification_preferences
    ADD CONSTRAINT user_notification_preferences_pkey PRIMARY KEY (user_id, notification_type);


--
-- Name: vehicle_types vehicle_types_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vehicle_types
    ADD CONSTRAINT vehicle_types_pkey PRIMARY KEY (id);


--
-- Name: vehicles vehicles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vehicles
    ADD CONSTRAINT vehicles_pkey PRIMARY KEY (id);


--
-- Name: weapon_profiles weapon_profiles_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.weapon_profiles
    ADD CONSTRAINT weapon_profiles_pkey PRIMARY KEY (id);


--
-- Name: equipment weapons_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.equipment
    ADD CONSTRAINT weapons_pkey PRIMARY KEY (id);


--
-- Name: alliances_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX alliances_edition_id_idx ON public.alliances USING btree (edition_id);


--
-- Name: campaign_battles_campaign_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_battles_campaign_id_idx ON public.campaign_battles USING btree (campaign_id);


--
-- Name: campaign_battles_campaign_id_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_battles_campaign_id_status_idx ON public.campaign_battles USING btree (campaign_id, status);


--
-- Name: campaign_battles_campaign_territory_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_battles_campaign_territory_id_idx ON public.campaign_battles USING btree (campaign_territory_id);


--
-- Name: campaign_battles_challenged_gang_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_battles_challenged_gang_id_idx ON public.campaign_battles USING btree (challenged_gang_id);


--
-- Name: campaign_battles_challenger_gang_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_battles_challenger_gang_id_idx ON public.campaign_battles USING btree (challenger_gang_id);


--
-- Name: campaign_battles_crew_selection_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_battles_crew_selection_id_idx ON public.campaign_battles USING btree (crew_selection_id) WHERE (crew_selection_id IS NOT NULL);


--
-- Name: campaign_battles_cycle_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_battles_cycle_idx ON public.campaign_battles USING btree (cycle);


--
-- Name: campaign_battles_deployment_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_battles_deployment_id_idx ON public.campaign_battles USING btree (deployment_id) WHERE (deployment_id IS NOT NULL);


--
-- Name: campaign_battles_objective_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_battles_objective_id_idx ON public.campaign_battles USING btree (objective_id) WHERE (objective_id IS NOT NULL);


--
-- Name: campaign_battles_scenario_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_battles_scenario_id_idx ON public.campaign_battles USING btree (scenario_id);


--
-- Name: campaign_gangs_campaign_member_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_gangs_campaign_member_id_idx ON public.campaign_gangs USING btree (campaign_member_id);


--
-- Name: campaign_gangs_invited_by_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_gangs_invited_by_idx ON public.campaign_gangs USING btree (invited_by);


--
-- Name: campaign_map_objects_campaign_map_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_map_objects_campaign_map_id_idx ON public.campaign_map_objects USING btree (campaign_map_id);


--
-- Name: campaign_members_campaign_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_members_campaign_id_idx ON public.campaign_members USING btree (campaign_id);


--
-- Name: campaign_members_invited_by_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_members_invited_by_idx ON public.campaign_members USING btree (invited_by);


--
-- Name: campaign_members_is_favourite_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_members_is_favourite_idx ON public.campaign_members USING btree (is_favourite);


--
-- Name: campaign_portraits_campaign_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_portraits_campaign_type_id_idx ON public.campaign_portraits USING btree (campaign_type_id);


--
-- Name: campaign_portraits_style_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_portraits_style_idx ON public.campaign_portraits USING btree (style);


--
-- Name: campaign_territories_gang_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_territories_gang_id_idx ON public.campaign_territories USING btree (gang_id);


--
-- Name: campaign_territories_territory_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_territories_territory_id_idx ON public.campaign_territories USING btree (territory_id);


--
-- Name: campaign_territories_territory_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_territories_territory_name_idx ON public.campaign_territories USING btree (territory_name);


--
-- Name: campaign_trade_items_captive_locked; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX campaign_trade_items_captive_locked ON public.campaign_trade_items USING btree (fighter_id) WHERE (locked AND (fighter_id IS NOT NULL));


--
-- Name: campaign_trade_items_equipment_locked; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX campaign_trade_items_equipment_locked ON public.campaign_trade_items USING btree (fighter_equipment_id) WHERE (locked AND (fighter_equipment_id IS NOT NULL));


--
-- Name: campaign_trade_items_giving_gang_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_trade_items_giving_gang_id_idx ON public.campaign_trade_items USING btree (giving_gang_id);


--
-- Name: campaign_trade_items_trade_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_trade_items_trade_id_idx ON public.campaign_trade_items USING btree (trade_id);


--
-- Name: campaign_trades_campaign_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_trades_campaign_created_idx ON public.campaign_trades USING btree (campaign_id, created_at DESC);


--
-- Name: campaign_trades_counterparty_gang_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_trades_counterparty_gang_id_idx ON public.campaign_trades USING btree (counterparty_gang_id);


--
-- Name: campaign_trades_parent_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_trades_parent_id_idx ON public.campaign_trades USING btree (parent_trade_id);


--
-- Name: campaign_trades_proposer_gang_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_trades_proposer_gang_id_idx ON public.campaign_trades USING btree (proposer_gang_id);


--
-- Name: campaign_types_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaign_types_edition_id_idx ON public.campaign_types USING btree (edition_id);


--
-- Name: campaigns_campaign_portrait_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaigns_campaign_portrait_id_idx ON public.campaigns USING btree (campaign_portrait_id) WHERE (campaign_portrait_id IS NOT NULL);


--
-- Name: campaigns_campaign_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaigns_campaign_type_id_idx ON public.campaigns USING btree (campaign_type_id);


--
-- Name: campaigns_created_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaigns_created_at_idx ON public.campaigns USING btree (created_at);


--
-- Name: campaigns_discord_guild_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaigns_discord_guild_id_idx ON public.campaigns USING btree (discord_guild_id);


--
-- Name: campaigns_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX campaigns_status_idx ON public.campaigns USING btree (status);


--
-- Name: count_limits_equipment_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX count_limits_equipment_id_idx ON public.count_limits USING btree (equipment_id);


--
-- Name: count_limits_fighter_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX count_limits_fighter_type_id_idx ON public.count_limits USING btree (fighter_type_id);


--
-- Name: custom_collections_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_collections_edition_id_idx ON public.custom_collections USING btree (edition_id);


--
-- Name: custom_equipment_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_equipment_edition_id_idx ON public.custom_equipment USING btree (edition_id);


--
-- Name: custom_equipment_equipment_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_equipment_equipment_name_idx ON public.custom_equipment USING btree (equipment_name);


--
-- Name: custom_equipment_is_editable_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_equipment_is_editable_idx ON public.custom_equipment USING btree (is_editable);


--
-- Name: custom_equipment_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_equipment_user_id_idx ON public.custom_equipment USING btree (user_id);


--
-- Name: custom_fighter_types_custom_gang_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_fighter_types_custom_gang_type_id_idx ON public.custom_fighter_types USING btree (custom_gang_type_id);


--
-- Name: custom_fighter_types_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_fighter_types_edition_id_idx ON public.custom_fighter_types USING btree (edition_id);


--
-- Name: custom_fighter_types_free_skill_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_fighter_types_free_skill_idx ON public.custom_fighter_types USING btree (free_skill);


--
-- Name: custom_fighter_types_save_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_fighter_types_save_idx ON public.custom_fighter_types USING btree (save);


--
-- Name: custom_fighter_types_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_fighter_types_user_id_idx ON public.custom_fighter_types USING btree (user_id);


--
-- Name: custom_gang_types_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_gang_types_edition_id_idx ON public.custom_gang_types USING btree (edition_id);


--
-- Name: custom_shared_campaign_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_shared_campaign_id_idx ON public.custom_shared USING btree (campaign_id);


--
-- Name: custom_shared_custom_equipment_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_shared_custom_equipment_id_idx ON public.custom_shared USING btree (custom_equipment_id);


--
-- Name: custom_shared_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_shared_edition_id_idx ON public.custom_shared USING btree (edition_id);


--
-- Name: custom_skill_types_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_skill_types_edition_id_idx ON public.custom_skill_types USING btree (edition_id);


--
-- Name: custom_skill_types_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_skill_types_user_id_idx ON public.custom_skill_types USING btree (user_id);


--
-- Name: custom_trading_posts_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_trading_posts_edition_id_idx ON public.custom_trading_posts USING btree (edition_id);


--
-- Name: custom_weapon_profiles_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_weapon_profiles_user_id_idx ON public.custom_weapon_profiles USING btree (user_id);


--
-- Name: custom_weapon_profiles_weapon_group_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX custom_weapon_profiles_weapon_group_id_idx ON public.custom_weapon_profiles USING btree (weapon_group_id);


--
-- Name: editions_created_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX editions_created_at_idx ON public.editions USING btree (created_at);


--
-- Name: editions_single_current_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX editions_single_current_idx ON public.editions USING btree (is_current) WHERE is_current;


--
-- Name: email_deliveries_due_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX email_deliveries_due_idx ON public.email_deliveries USING btree (next_attempt_at) WHERE (status = ANY (ARRAY['pending'::text, 'failed'::text]));


--
-- Name: email_deliveries_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX email_deliveries_user_id_idx ON public.email_deliveries USING btree (user_id);


--
-- Name: equipment_availability_equipment_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX equipment_availability_equipment_id_idx ON public.equipment_availability USING btree (equipment_id);


--
-- Name: equipment_availability_gang_origin_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX equipment_availability_gang_origin_id_idx ON public.equipment_availability USING btree (gang_origin_id);


--
-- Name: equipment_categories_category_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX equipment_categories_category_name_idx ON public.equipment_categories USING btree (category_name);


--
-- Name: equipment_categories_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX equipment_categories_edition_id_idx ON public.equipment_categories USING btree (edition_id);


--
-- Name: equipment_discounts_fighter_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX equipment_discounts_fighter_type_id_idx ON public.equipment_discounts USING btree (fighter_type_id);


--
-- Name: equipment_discounts_gang_origin_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX equipment_discounts_gang_origin_id_idx ON public.equipment_discounts USING btree (gang_origin_id);


--
-- Name: equipment_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX equipment_edition_id_idx ON public.equipment USING btree (edition_id);


--
-- Name: equipment_equipment_category_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX equipment_equipment_category_id_idx ON public.equipment USING btree (equipment_category_id);


--
-- Name: equipment_equipment_category_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX equipment_equipment_category_idx ON public.equipment USING btree (equipment_category);


--
-- Name: equipment_equipment_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX equipment_equipment_name_idx ON public.equipment USING btree (equipment_name);


--
-- Name: equipment_is_editable_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX equipment_is_editable_idx ON public.equipment USING btree (is_editable);


--
-- Name: exotic_beasts_fighter_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX exotic_beasts_fighter_type_id_idx ON public.exotic_beasts USING btree (fighter_type_id);


--
-- Name: fighter_defaults_fighter_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_defaults_fighter_type_id_idx ON public.fighter_defaults USING btree (fighter_type_id);


--
-- Name: fighter_defaults_skill_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_defaults_skill_id_idx ON public.fighter_defaults USING btree (skill_id);


--
-- Name: fighter_effect_modifiers_user_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_effect_modifiers_user_id_idx ON public.fighter_effect_modifiers USING btree (user_id);


--
-- Name: fighter_effect_type_modifiers_fighter_effect_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_effect_type_modifiers_fighter_effect_type_id_idx ON public.fighter_effect_type_modifiers USING btree (fighter_effect_type_id);


--
-- Name: fighter_effect_type_modifiers_stat_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_effect_type_modifiers_stat_name_idx ON public.fighter_effect_type_modifiers USING btree (stat_name);


--
-- Name: fighter_effect_types_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_effect_types_edition_id_idx ON public.fighter_effect_types USING btree (edition_id);


--
-- Name: fighter_effect_types_effect_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_effect_types_effect_name_idx ON public.fighter_effect_types USING btree (effect_name);


--
-- Name: fighter_effect_types_fighter_effect_category_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_effect_types_fighter_effect_category_id_idx ON public.fighter_effect_types USING btree (fighter_effect_category_id);


--
-- Name: fighter_effects_fighter_effect_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_effects_fighter_effect_type_id_idx ON public.fighter_effects USING btree (fighter_effect_type_id);


--
-- Name: fighter_effects_fighter_equipment_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_effects_fighter_equipment_id_idx ON public.fighter_effects USING btree (fighter_equipment_id);


--
-- Name: fighter_effects_fighter_skill_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_effects_fighter_skill_id_idx ON public.fighter_effects USING btree (fighter_skill_id) WHERE (fighter_skill_id IS NOT NULL);


--
-- Name: fighter_equipment_custom_equipment_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_equipment_custom_equipment_id_idx ON public.fighter_equipment USING btree (custom_equipment_id);


--
-- Name: fighter_equipment_equipment_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_equipment_equipment_id_idx ON public.fighter_equipment USING btree (equipment_id);


--
-- Name: fighter_equipment_fighter_skill_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_equipment_fighter_skill_id_idx ON public.fighter_equipment USING btree (fighter_skill_id) WHERE (fighter_skill_id IS NOT NULL);


--
-- Name: fighter_equipment_vehicle_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_equipment_vehicle_id_idx ON public.fighter_equipment USING btree (vehicle_id);


--
-- Name: fighter_exotic_beasts_fighter_equipment_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_exotic_beasts_fighter_equipment_id_idx ON public.fighter_exotic_beasts USING btree (fighter_equipment_id);


--
-- Name: fighter_exotic_beasts_fighter_owner_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_exotic_beasts_fighter_owner_id_idx ON public.fighter_exotic_beasts USING btree (fighter_owner_id);


--
-- Name: fighter_exotic_beasts_fighter_pet_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_exotic_beasts_fighter_pet_id_idx ON public.fighter_exotic_beasts USING btree (fighter_pet_id);


--
-- Name: fighter_gang_legacy_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_gang_legacy_edition_id_idx ON public.fighter_gang_legacy USING btree (edition_id);


--
-- Name: fighter_injuries_fighter_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_injuries_fighter_id_idx ON public.fighter_injuries USING btree (fighter_id);


--
-- Name: fighter_ooa_records_campaign_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_ooa_records_campaign_id_idx ON public.fighter_ooa_records USING btree (campaign_id) WHERE (campaign_id IS NOT NULL);


--
-- Name: fighter_ooa_records_causing_fighter_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_ooa_records_causing_fighter_id_idx ON public.fighter_ooa_records USING btree (causing_fighter_id);


--
-- Name: fighter_ooa_records_causing_gang_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_ooa_records_causing_gang_id_idx ON public.fighter_ooa_records USING btree (causing_gang_id);


--
-- Name: fighter_ooa_records_injured_fighter_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_ooa_records_injured_fighter_id_idx ON public.fighter_ooa_records USING btree (injured_fighter_id);


--
-- Name: fighter_ooa_records_injured_gang_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_ooa_records_injured_gang_id_idx ON public.fighter_ooa_records USING btree (injured_gang_id) WHERE (injured_gang_id IS NOT NULL);


--
-- Name: fighter_skill_access_override_fighter_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_skill_access_override_fighter_id_idx ON public.fighter_skill_access_override USING btree (fighter_id);


--
-- Name: fighter_skills_custom_skill_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_skills_custom_skill_id_idx ON public.fighter_skills USING btree (custom_skill_id);


--
-- Name: fighter_skills_fighter_effect_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_skills_fighter_effect_id_idx ON public.fighter_skills USING btree (fighter_effect_id) WHERE (fighter_effect_id IS NOT NULL);


--
-- Name: fighter_skills_fighter_injury_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_skills_fighter_injury_id_idx ON public.fighter_skills USING btree (fighter_injury_id) WHERE (fighter_injury_id IS NOT NULL);


--
-- Name: fighter_skills_skill_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_skills_skill_id_idx ON public.fighter_skills USING btree (skill_id);


--
-- Name: fighter_specialisations_specialisation_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_specialisations_specialisation_name_idx ON public.fighter_specialisations USING btree (specialisation_name);


--
-- Name: fighter_subtypes_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_subtypes_edition_id_idx ON public.fighter_subtypes USING btree (edition_id);


--
-- Name: fighter_subtypes_edition_subtype_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX fighter_subtypes_edition_subtype_name_idx ON public.fighter_subtypes USING btree (edition_id, subtype_name) WHERE (edition_id IS NOT NULL);


--
-- Name: fighter_subtypes_subtype_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_subtypes_subtype_name_idx ON public.fighter_subtypes USING btree (subtype_name);


--
-- Name: fighter_type_availability_fighter_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_type_availability_fighter_type_id_idx ON public.fighter_type_availability USING btree (fighter_type_id);


--
-- Name: fighter_type_availability_gang_origin_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_type_availability_gang_origin_id_idx ON public.fighter_type_availability USING btree (gang_origin_id);


--
-- Name: fighter_type_availability_gang_subtype_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_type_availability_gang_subtype_id_idx ON public.fighter_type_availability USING btree (gang_subtype_id);


--
-- Name: fighter_type_availability_gang_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_type_availability_gang_type_id_idx ON public.fighter_type_availability USING btree (gang_type_id);


--
-- Name: fighter_type_availability_scope_uidx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX fighter_type_availability_scope_uidx ON public.fighter_type_availability USING btree (fighter_type_id, fighter_subtype, gang_type_id, gang_origin_id, gang_subtype_id) NULLS NOT DISTINCT;


--
-- Name: fighter_type_equipment_equipment_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_type_equipment_equipment_id_idx ON public.fighter_type_equipment USING btree (equipment_id);


--
-- Name: fighter_type_equipment_fighter_scope_uidx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX fighter_type_equipment_fighter_scope_uidx ON public.fighter_type_equipment USING btree (equipment_id, fighter_type_id, custom_fighter_type_id, fighter_subtype, gang_subtype_id, gang_type_id, gang_origin_id, fighter_specialisation_id) NULLS NOT DISTINCT WHERE (vehicle_type_id IS NULL);


--
-- Name: fighter_type_equipment_fighter_specialisation_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_type_equipment_fighter_specialisation_id_idx ON public.fighter_type_equipment USING btree (fighter_specialisation_id) WHERE (fighter_specialisation_id IS NOT NULL);


--
-- Name: fighter_type_equipment_fighter_subtype_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_type_equipment_fighter_subtype_idx ON public.fighter_type_equipment USING btree (fighter_subtype);


--
-- Name: fighter_type_equipment_gang_subtype_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_type_equipment_gang_subtype_id_idx ON public.fighter_type_equipment USING btree (gang_subtype_id);


--
-- Name: fighter_type_equipment_vehicle_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_type_equipment_vehicle_type_id_idx ON public.fighter_type_equipment USING btree (vehicle_type_id) WHERE (vehicle_type_id IS NOT NULL);


--
-- Name: fighter_type_skill_access_custom_skill_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_type_skill_access_custom_skill_type_id_idx ON public.fighter_type_skill_access USING btree (custom_skill_type_id);


--
-- Name: fighter_types_cool_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_types_cool_idx ON public.fighter_types USING btree (cool);


--
-- Name: fighter_types_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_types_edition_id_idx ON public.fighter_types USING btree (edition_id);


--
-- Name: fighter_types_fighter_specialisation_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_types_fighter_specialisation_id_idx ON public.fighter_types USING btree (fighter_specialisation_id);


--
-- Name: fighter_types_fighter_type_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_types_fighter_type_idx ON public.fighter_types USING btree (fighter_type);


--
-- Name: fighter_types_fighter_variant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_types_fighter_variant_idx ON public.fighter_types USING btree (fighter_variant);


--
-- Name: fighter_types_gang_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_types_gang_type_id_idx ON public.fighter_types USING btree (gang_type_id);


--
-- Name: fighter_types_gang_type_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_types_gang_type_idx ON public.fighter_types USING btree (gang_type);


--
-- Name: fighter_types_intelligence_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_types_intelligence_idx ON public.fighter_types USING btree (intelligence);


--
-- Name: fighter_types_is_spyrer_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_types_is_spyrer_idx ON public.fighter_types USING btree (is_spyrer);


--
-- Name: fighter_types_is_vehicle_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_types_is_vehicle_idx ON public.fighter_types USING btree (is_vehicle);


--
-- Name: fighter_types_leadership_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_types_leadership_idx ON public.fighter_types USING btree (leadership);


--
-- Name: fighter_types_save_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighter_types_save_idx ON public.fighter_types USING btree (save);


--
-- Name: fighters_active_loadout_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighters_active_loadout_id_idx ON public.fighters USING btree (active_loadout_id) WHERE (active_loadout_id IS NOT NULL);


--
-- Name: fighters_captured_by_gang_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighters_captured_by_gang_id_idx ON public.fighters USING btree (captured_by_gang_id);


--
-- Name: fighters_custom_fighter_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighters_custom_fighter_type_id_idx ON public.fighters USING btree (custom_fighter_type_id) WHERE (custom_fighter_type_id IS NOT NULL);


--
-- Name: fighters_fighter_pet_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighters_fighter_pet_id_idx ON public.fighters USING btree (fighter_pet_id) WHERE (fighter_pet_id IS NOT NULL);


--
-- Name: fighters_fighter_pet_id_idx1; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighters_fighter_pet_id_idx1 ON public.fighters USING btree (fighter_pet_id);


--
-- Name: fighters_fighter_specialisation_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighters_fighter_specialisation_id_idx ON public.fighters USING btree (fighter_specialisation_id);


--
-- Name: fighters_fighter_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighters_fighter_type_id_idx ON public.fighters USING btree (fighter_type_id);


--
-- Name: fighters_fighter_variant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX fighters_fighter_variant_idx ON public.fighters USING btree (fighter_variant);


--
-- Name: forum_article_submissions_queue_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX forum_article_submissions_queue_idx ON public.forum_article_submissions USING btree (submitted_at) WHERE (status = 'submitted'::text);


--
-- Name: forum_article_submissions_reviewed_by_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX forum_article_submissions_reviewed_by_idx ON public.forum_article_submissions USING btree (reviewed_by);


--
-- Name: forum_poll_votes_user_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX forum_poll_votes_user_idx ON public.forum_poll_votes USING btree (user_id);


--
-- Name: forum_post_likes_user_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX forum_post_likes_user_idx ON public.forum_post_likes USING btree (user_id);


--
-- Name: forum_post_revisions_author_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX forum_post_revisions_author_id_idx ON public.forum_post_revisions USING btree (author_id);


--
-- Name: forum_post_revisions_post_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX forum_post_revisions_post_idx ON public.forum_post_revisions USING btree (post_id, created_at);


--
-- Name: forum_post_revisions_thread_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX forum_post_revisions_thread_id_idx ON public.forum_post_revisions USING btree (thread_id);


--
-- Name: forum_posts_author_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX forum_posts_author_created_idx ON public.forum_posts USING btree (author_id, created_at DESC);


--
-- Name: forum_posts_imported_author_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX forum_posts_imported_author_id_idx ON public.forum_posts USING btree (imported_author_id);


--
-- Name: forum_reports_reporter_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX forum_reports_reporter_idx ON public.forum_reports USING btree (reporter_id);


--
-- Name: forum_thread_reads_thread_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX forum_thread_reads_thread_idx ON public.forum_thread_reads USING btree (thread_id);


--
-- Name: forum_threads_article_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX forum_threads_article_idx ON public.forum_threads USING btree (article_published_at DESC) WHERE (article_published_at IS NOT NULL);


--
-- Name: forum_threads_author_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX forum_threads_author_created_idx ON public.forum_threads USING btree (author_id, created_at DESC);


--
-- Name: forum_threads_category_list_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX forum_threads_category_list_idx ON public.forum_threads USING btree (category_id, is_pinned DESC, last_post_at DESC);


--
-- Name: forum_threads_imported_author_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX forum_threads_imported_author_id_idx ON public.forum_threads USING btree (imported_author_id);


--
-- Name: gang_affiliation_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gang_affiliation_edition_id_idx ON public.gang_affiliation USING btree (edition_id);


--
-- Name: gang_origins_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gang_origins_edition_id_idx ON public.gang_origins USING btree (edition_id);


--
-- Name: gang_origins_gang_origin_category_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gang_origins_gang_origin_category_id_idx ON public.gang_origins USING btree (gang_origin_category_id);


--
-- Name: gang_portraits_style_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gang_portraits_style_idx ON public.gang_portraits USING btree (style);


--
-- Name: gang_rules_scope_uidx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX gang_rules_scope_uidx ON public.gang_rules USING btree (fighter_effect_type_id, gang_type_id, gang_origin_id, gang_subtype_id) NULLS NOT DISTINCT;


--
-- Name: gang_stash_gang_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gang_stash_gang_id_idx ON public.gang_stash USING btree (gang_id);


--
-- Name: gang_subtype_types_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gang_subtype_types_edition_id_idx ON public.gang_subtype_types USING btree (edition_id);


--
-- Name: gang_tactics_cards_tactics_cards_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gang_tactics_cards_tactics_cards_id_idx ON public.gang_tactics_cards USING btree (tactics_cards_id);


--
-- Name: gang_types_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gang_types_edition_id_idx ON public.gang_types USING btree (edition_id);


--
-- Name: gang_types_gang_type_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gang_types_gang_type_idx ON public.gang_types USING btree (gang_type);


--
-- Name: gang_types_parent_gang_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gang_types_parent_gang_type_id_idx ON public.gang_types USING btree (parent_gang_type_id);


--
-- Name: gang_types_trading_post_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gang_types_trading_post_type_id_idx ON public.gang_types USING btree (trading_post_type_id);


--
-- Name: gangs_created_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gangs_created_at_idx ON public.gangs USING btree (created_at);


--
-- Name: gangs_credits_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gangs_credits_idx ON public.gangs USING btree (credits);


--
-- Name: gangs_custom_gang_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gangs_custom_gang_type_id_idx ON public.gangs USING btree (custom_gang_type_id);


--
-- Name: gangs_gang_portrait_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gangs_gang_portrait_id_idx ON public.gangs USING btree (gang_portrait_id) WHERE (gang_portrait_id IS NOT NULL);


--
-- Name: gangs_gang_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gangs_gang_type_id_idx ON public.gangs USING btree (gang_type_id);


--
-- Name: gangs_gang_type_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gangs_gang_type_idx ON public.gangs USING btree (gang_type);


--
-- Name: gangs_hidden_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gangs_hidden_idx ON public.gangs USING btree (hidden);


--
-- Name: gangs_is_favourite_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gangs_is_favourite_idx ON public.gangs USING btree (is_favourite);


--
-- Name: gangs_last_updated_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gangs_last_updated_idx ON public.gangs USING btree (last_updated);


--
-- Name: gangs_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gangs_name_idx ON public.gangs USING btree (name);


--
-- Name: gangs_reputation_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX gangs_reputation_idx ON public.gangs USING btree (reputation);


--
-- Name: idx_campaign_allegiances_campaign_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_campaign_allegiances_campaign_id ON public.campaign_allegiances USING btree (campaign_id);


--
-- Name: idx_campaign_gang_resources_campaign_gang_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_campaign_gang_resources_campaign_gang_id ON public.campaign_gang_resources USING btree (campaign_gang_id);


--
-- Name: idx_campaign_gang_resources_campaign_resource_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_campaign_gang_resources_campaign_resource_id ON public.campaign_gang_resources USING btree (campaign_resource_id);


--
-- Name: idx_campaign_gang_resources_campaign_type_resource_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_campaign_gang_resources_campaign_type_resource_id ON public.campaign_gang_resources USING btree (campaign_type_resource_id);


--
-- Name: idx_campaign_gangs_campaign_allegiance_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_campaign_gangs_campaign_allegiance_id ON public.campaign_gangs USING btree (campaign_allegiance_id);


--
-- Name: idx_campaign_gangs_campaign_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_campaign_gangs_campaign_id ON public.campaign_gangs USING btree (campaign_id);


--
-- Name: idx_campaign_gangs_campaign_type_allegiance_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_campaign_gangs_campaign_type_allegiance_id ON public.campaign_gangs USING btree (campaign_type_allegiance_id);


--
-- Name: idx_campaign_gangs_gang_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_campaign_gangs_gang_id ON public.campaign_gangs USING btree (gang_id);


--
-- Name: idx_campaign_gangs_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_campaign_gangs_user_id ON public.campaign_gangs USING btree (user_id);


--
-- Name: idx_campaign_join_requests_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_campaign_join_requests_user_id ON public.campaign_join_requests USING btree (user_id);


--
-- Name: idx_campaign_members_campaign_user_role; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_campaign_members_campaign_user_role ON public.campaign_members USING btree (campaign_id, user_id, role);


--
-- Name: idx_campaign_members_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_campaign_members_user_id ON public.campaign_members USING btree (user_id);


--
-- Name: idx_campaign_resources_campaign_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_campaign_resources_campaign_id ON public.campaign_resources USING btree (campaign_id);


--
-- Name: idx_campaign_territories_campaign_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_campaign_territories_campaign_id ON public.campaign_territories USING btree (campaign_id);


--
-- Name: idx_campaign_type_allegiances_campaign_type_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_campaign_type_allegiances_campaign_type_id ON public.campaign_type_allegiances USING btree (campaign_type_id);


--
-- Name: idx_campaign_type_resources_campaign_type_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_campaign_type_resources_campaign_type_id ON public.campaign_type_resources USING btree (campaign_type_id);


--
-- Name: idx_cfte_fighter_type_custom_equipment; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_cfte_fighter_type_custom_equipment ON public.custom_fighter_type_equipment USING btree (custom_fighter_type_id, custom_equipment_id);


--
-- Name: idx_cfte_fighter_type_equipment; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_cfte_fighter_type_equipment ON public.custom_fighter_type_equipment USING btree (custom_fighter_type_id, equipment_id);


--
-- Name: idx_ctp_availability_equipment_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ctp_availability_equipment_id ON public.custom_trading_post_availability USING btree (custom_trading_post_equipment_id);


--
-- Name: idx_ctp_equipment_trading_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ctp_equipment_trading_post_id ON public.custom_trading_post_equipment USING btree (custom_trading_post_id);


--
-- Name: idx_ctp_equipment_unique_custom_equipment; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_ctp_equipment_unique_custom_equipment ON public.custom_trading_post_equipment USING btree (custom_trading_post_id, custom_equipment_id) WHERE (custom_equipment_id IS NOT NULL);


--
-- Name: idx_ctp_equipment_unique_equipment; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX idx_ctp_equipment_unique_equipment ON public.custom_trading_post_equipment USING btree (custom_trading_post_id, equipment_id) WHERE (equipment_id IS NOT NULL);


--
-- Name: idx_ctp_pricing_equipment_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ctp_pricing_equipment_id ON public.custom_trading_post_pricing USING btree (custom_trading_post_equipment_id);


--
-- Name: idx_custom_collections_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_custom_collections_user_id ON public.custom_collections USING btree (user_id);


--
-- Name: idx_custom_fighter_types_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_custom_fighter_types_user_id ON public.custom_fighter_types USING btree (user_id);


--
-- Name: idx_custom_gang_types_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_custom_gang_types_user_id ON public.custom_gang_types USING btree (user_id);


--
-- Name: idx_custom_shared_custom_collection_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_custom_shared_custom_collection_id ON public.custom_shared USING btree (custom_collection_id);


--
-- Name: idx_custom_shared_custom_gang_type_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_custom_shared_custom_gang_type_id ON public.custom_shared USING btree (custom_gang_type_id);


--
-- Name: idx_custom_shared_custom_trading_post_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_custom_shared_custom_trading_post_id ON public.custom_shared USING btree (custom_trading_post_id);


--
-- Name: idx_custom_skills_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_custom_skills_user_id ON public.custom_skills USING btree (user_id);


--
-- Name: idx_custom_trading_posts_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_custom_trading_posts_user_id ON public.custom_trading_posts USING btree (user_id);


--
-- Name: idx_custom_weapon_profiles_equipment; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_custom_weapon_profiles_equipment ON public.custom_weapon_profiles USING btree (custom_equipment_id);


--
-- Name: idx_ea_equipment_gang_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_ea_equipment_gang_type ON public.equipment_availability USING btree (equipment_id, gang_type_id);


--
-- Name: idx_equipment_discounts_composite; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_equipment_discounts_composite ON public.equipment_discounts USING btree (equipment_id, gang_type_id);


--
-- Name: idx_equipment_discounts_equipment_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_equipment_discounts_equipment_id ON public.equipment_discounts USING btree (equipment_id);


--
-- Name: idx_fet_equipment_id_jsonb; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fet_equipment_id_jsonb ON public.fighter_effect_types USING btree (((type_specific_data ->> 'equipment_id'::text))) WHERE ((type_specific_data ->> 'equipment_id'::text) IS NOT NULL);


--
-- Name: idx_fighter_effect_modifiers_fighter_effect_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fighter_effect_modifiers_fighter_effect_id ON public.fighter_effect_modifiers USING btree (fighter_effect_id);


--
-- Name: idx_fighter_effects_fighter_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fighter_effects_fighter_id ON public.fighter_effects USING btree (fighter_id);


--
-- Name: idx_fighter_effects_target_equipment_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fighter_effects_target_equipment_id ON public.fighter_effects USING btree (target_equipment_id);


--
-- Name: idx_fighter_effects_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fighter_effects_user_id ON public.fighter_effects USING btree (user_id);


--
-- Name: idx_fighter_effects_vehicle_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fighter_effects_vehicle_id ON public.fighter_effects USING btree (vehicle_id);


--
-- Name: idx_fighter_equipment_fighter_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fighter_equipment_fighter_id ON public.fighter_equipment USING btree (fighter_id);


--
-- Name: idx_fighter_equipment_gang_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fighter_equipment_gang_id ON public.fighter_equipment USING btree (gang_id);


--
-- Name: idx_fighter_equipment_gang_stash; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fighter_equipment_gang_stash ON public.fighter_equipment USING btree (gang_id, gang_stash) WHERE (gang_stash = true);


--
-- Name: idx_fighter_equipment_granted_by_equipment_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fighter_equipment_granted_by_equipment_id ON public.fighter_equipment USING btree (granted_by_equipment_id);


--
-- Name: idx_fighter_exotic_beasts_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fighter_exotic_beasts_owner ON public.fighter_exotic_beasts USING btree (fighter_owner_id);


--
-- Name: idx_fighter_loadouts_fighter; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fighter_loadouts_fighter ON public.fighter_loadouts USING btree (fighter_id);


--
-- Name: idx_fighter_loadouts_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fighter_loadouts_user_id ON public.fighter_loadouts USING btree (user_id);


--
-- Name: idx_fighter_skills_fighter_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fighter_skills_fighter_id ON public.fighter_skills USING btree (fighter_id);


--
-- Name: idx_fighter_skills_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fighter_skills_user_id ON public.fighter_skills USING btree (user_id);


--
-- Name: idx_fighter_type_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fighter_type_id ON public.fighter_type_skill_access USING btree (fighter_type_id);


--
-- Name: idx_fighters_captured_by_gang; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fighters_captured_by_gang ON public.fighters USING btree (captured_by_gang_id) WHERE (captured = true);


--
-- Name: idx_fighters_gang_id_full; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fighters_gang_id_full ON public.fighters USING btree (gang_id);


--
-- Name: idx_fighters_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fighters_user_id ON public.fighters USING btree (user_id);


--
-- Name: idx_friends_addressee; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_friends_addressee ON public.friends USING btree (addressee_id);


--
-- Name: idx_fsao_custom_skill_type_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fsao_custom_skill_type_id ON public.fighter_skill_access_override USING btree (custom_skill_type_id);


--
-- Name: idx_fte_fighter_type_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_fte_fighter_type_id ON public.fighter_type_equipment USING btree (fighter_type_id);


--
-- Name: idx_gang_logs_action_type; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gang_logs_action_type ON public.gang_logs USING btree (action_type);


--
-- Name: idx_gang_logs_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gang_logs_created_at ON public.gang_logs USING btree (created_at DESC);


--
-- Name: idx_gang_logs_fighter_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gang_logs_fighter_id ON public.gang_logs USING btree (fighter_id);


--
-- Name: idx_gang_logs_gang_created; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gang_logs_gang_created ON public.gang_logs USING btree (gang_id, created_at DESC);


--
-- Name: idx_gang_logs_gang_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gang_logs_gang_id ON public.gang_logs USING btree (gang_id);


--
-- Name: idx_gang_logs_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gang_logs_user_id ON public.gang_logs USING btree (user_id);


--
-- Name: idx_gangs_user_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_gangs_user_id ON public.gangs USING btree (user_id);


--
-- Name: idx_loadout_equipment_fighter_equipment; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_loadout_equipment_fighter_equipment ON public.fighter_loadout_equipment USING btree (fighter_equipment_id);


--
-- Name: idx_profiles_created_at; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_profiles_created_at ON public.profiles USING btree (created_at);


--
-- Name: idx_skill_type_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_skill_type_id ON public.fighter_type_skill_access USING btree (skill_type_id);


--
-- Name: idx_tpe_tp_type_equipment; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_tpe_tp_type_equipment ON public.trading_post_equipment USING btree (trading_post_type_id, equipment_id);


--
-- Name: idx_vehicles_fighter_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_vehicles_fighter_id ON public.vehicles USING btree (fighter_id) WHERE (fighter_id IS NOT NULL);


--
-- Name: idx_vehicles_gang_id; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX idx_vehicles_gang_id ON public.vehicles USING btree (gang_id);


--
-- Name: live_battle_fighters_created_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battle_fighters_created_at_idx ON public.live_battle_fighters USING btree (created_at);


--
-- Name: live_battle_fighters_fighter_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battle_fighters_fighter_idx ON public.live_battle_fighters USING btree (fighter_id);


--
-- Name: live_battle_fighters_live_battle_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battle_fighters_live_battle_idx ON public.live_battle_fighters USING btree (live_battle_id);


--
-- Name: live_battle_fighters_loadout_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battle_fighters_loadout_id_idx ON public.live_battle_fighters USING btree (loadout_id) WHERE (loadout_id IS NOT NULL);


--
-- Name: live_battle_fighters_participant_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battle_fighters_participant_idx ON public.live_battle_fighters USING btree (participant_id);


--
-- Name: live_battle_participants_gang_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battle_participants_gang_idx ON public.live_battle_participants USING btree (gang_id);


--
-- Name: live_battle_participants_live_battle_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battle_participants_live_battle_idx ON public.live_battle_participants USING btree (live_battle_id);


--
-- Name: live_battle_participants_side_job_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battle_participants_side_job_id_idx ON public.live_battle_participants USING btree (side_job_id) WHERE (side_job_id IS NOT NULL);


--
-- Name: live_battle_participants_user_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battle_participants_user_idx ON public.live_battle_participants USING btree (user_id);


--
-- Name: live_battles_campaign_battle_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battles_campaign_battle_id_idx ON public.live_battles USING btree (campaign_battle_id);


--
-- Name: live_battles_campaign_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battles_campaign_id_idx ON public.live_battles USING btree (campaign_id);


--
-- Name: live_battles_created_by_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battles_created_by_idx ON public.live_battles USING btree (created_by);


--
-- Name: live_battles_crew_selection_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battles_crew_selection_id_idx ON public.live_battles USING btree (crew_selection_id) WHERE (crew_selection_id IS NOT NULL);


--
-- Name: live_battles_deployment_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battles_deployment_id_idx ON public.live_battles USING btree (deployment_id) WHERE (deployment_id IS NOT NULL);


--
-- Name: live_battles_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battles_edition_id_idx ON public.live_battles USING btree (edition_id);


--
-- Name: live_battles_objective_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battles_objective_id_idx ON public.live_battles USING btree (objective_id) WHERE (objective_id IS NOT NULL);


--
-- Name: live_battles_round_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battles_round_idx ON public.live_battles USING btree (round);


--
-- Name: live_battles_status_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battles_status_idx ON public.live_battles USING btree (status);


--
-- Name: live_battles_updated_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battles_updated_at_idx ON public.live_battles USING btree (updated_at);


--
-- Name: live_battles_winner_gang_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX live_battles_winner_gang_id_idx ON public.live_battles USING btree (winner_gang_id);


--
-- Name: notification_sends_campaign_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX notification_sends_campaign_created_idx ON public.notification_sends USING btree (campaign_id, created_at DESC) WHERE (type = 'campaign_message'::text);


--
-- Name: notification_sends_type_created_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX notification_sends_type_created_idx ON public.notification_sends USING btree (type, created_at DESC);


--
-- Name: notifications_created_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX notifications_created_at_idx ON public.notifications USING btree (created_at);


--
-- Name: notifications_expires_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX notifications_expires_at_idx ON public.notifications USING btree (expires_at);


--
-- Name: notifications_receiver_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX notifications_receiver_id_idx ON public.notifications USING btree (receiver_id);


--
-- Name: notifications_send_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX notifications_send_id_idx ON public.notifications USING btree (send_id) WHERE (send_id IS NOT NULL);


--
-- Name: notifications_type_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX notifications_type_idx ON public.notifications USING btree (type);


--
-- Name: scenario_tables_gang_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX scenario_tables_gang_type_id_idx ON public.scenario_tables USING btree (gang_type_id);


--
-- Name: scenarios_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX scenarios_edition_id_idx ON public.scenarios USING btree (edition_id);


--
-- Name: scenarios_scenario_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX scenarios_scenario_name_idx ON public.scenarios USING btree (scenario_name);


--
-- Name: scenarios_scenario_number_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX scenarios_scenario_number_idx ON public.scenarios USING btree (scenario_number);


--
-- Name: skill_types_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX skill_types_edition_id_idx ON public.skill_types USING btree (edition_id);


--
-- Name: skill_types_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX skill_types_name_idx ON public.skill_types USING btree (name);


--
-- Name: skills_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX skills_name_idx ON public.skills USING btree (name);


--
-- Name: skills_skill_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX skills_skill_type_id_idx ON public.skills USING btree (skill_type_id);


--
-- Name: tactics_cards_packs_edition_core_uidx; Type: INDEX; Schema: public; Owner: -
--

CREATE UNIQUE INDEX tactics_cards_packs_edition_core_uidx ON public.tactics_cards_packs USING btree (edition_id) WHERE (gang_type_id IS NULL);


--
-- Name: tactics_cards_packs_gang_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tactics_cards_packs_gang_type_id_idx ON public.tactics_cards_packs USING btree (gang_type_id);


--
-- Name: tactics_cards_tactics_cards_pack_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX tactics_cards_tactics_cards_pack_id_idx ON public.tactics_cards USING btree (tactics_cards_pack_id);


--
-- Name: territories_campaign_type_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX territories_campaign_type_id_idx ON public.territories USING btree (campaign_type_id);


--
-- Name: territories_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX territories_edition_id_idx ON public.territories USING btree (edition_id);


--
-- Name: territories_territory_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX territories_territory_name_idx ON public.territories USING btree (territory_name);


--
-- Name: trading_post_equipment_equipment_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX trading_post_equipment_equipment_id_idx ON public.trading_post_equipment USING btree (equipment_id);


--
-- Name: trading_post_types_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX trading_post_types_edition_id_idx ON public.trading_post_types USING btree (edition_id);


--
-- Name: user_notification_preferences_notification_type_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX user_notification_preferences_notification_type_idx ON public.user_notification_preferences USING btree (notification_type);


--
-- Name: vehicle_types_edition_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX vehicle_types_edition_id_idx ON public.vehicle_types USING btree (edition_id);


--
-- Name: vehicles_engine_slots_occupied_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX vehicles_engine_slots_occupied_idx ON public.vehicles USING btree (engine_slots_occupied);


--
-- Name: vehicles_fighter_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX vehicles_fighter_id_idx ON public.vehicles USING btree (fighter_id);


--
-- Name: vehicles_vehicle_name_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX vehicles_vehicle_name_idx ON public.vehicles USING btree (vehicle_name);


--
-- Name: weapon_profiles_created_at_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX weapon_profiles_created_at_idx ON public.weapon_profiles USING btree (created_at);


--
-- Name: weapon_profiles_equipment_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX weapon_profiles_equipment_id_idx ON public.weapon_profiles USING btree (equipment_id);


--
-- Name: weapon_profiles_weapon_group_id_idx; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX weapon_profiles_weapon_group_id_idx ON public.weapon_profiles USING btree (weapon_group_id);


--
-- Name: campaign_battles campaign_battles; Type: TRIGGER; Schema: public; Owner: -
--



--
-- Name: campaign_battles campaign_battles_completed; Type: TRIGGER; Schema: public; Owner: -
--



--
-- Name: custom_shared custom_shared_set_edition; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER custom_shared_set_edition BEFORE INSERT OR UPDATE ON public.custom_shared FOR EACH ROW EXECUTE FUNCTION public.custom_shared_set_edition();


--
-- Name: fighters enforce_gang_fighter_limit; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER enforce_gang_fighter_limit BEFORE INSERT OR UPDATE OF gang_id ON public.fighters FOR EACH ROW EXECUTE FUNCTION public.enforce_gang_fighter_limit();


--
-- Name: forum_article_submissions forum_article_submissions_before_write; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER forum_article_submissions_before_write BEFORE INSERT OR UPDATE ON public.forum_article_submissions FOR EACH ROW EXECUTE FUNCTION public.forum_article_submissions_before_write();


--
-- Name: forum_poll_votes forum_poll_votes_before_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER forum_poll_votes_before_insert BEFORE INSERT ON public.forum_poll_votes FOR EACH ROW EXECUTE FUNCTION public.forum_poll_votes_before_insert();


--
-- Name: forum_post_likes forum_post_likes_after_write; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER forum_post_likes_after_write AFTER INSERT OR DELETE ON public.forum_post_likes FOR EACH ROW EXECUTE FUNCTION public.forum_post_likes_after_write();


--
-- Name: forum_posts forum_posts_before_insert; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER forum_posts_before_insert BEFORE INSERT ON public.forum_posts FOR EACH ROW EXECUTE FUNCTION public.forum_posts_before_insert();


--
-- Name: forum_posts forum_posts_before_update; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER forum_posts_before_update BEFORE UPDATE OF content, deleted_at ON public.forum_posts FOR EACH ROW EXECUTE FUNCTION public.forum_posts_before_update();


--
-- Name: forum_posts forum_posts_poll_rules; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER forum_posts_poll_rules BEFORE INSERT OR UPDATE OF poll ON public.forum_posts FOR EACH ROW EXECUTE FUNCTION public.forum_posts_poll_rules();


--
-- Name: forum_threads forum_threads_after_write; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER forum_threads_after_write AFTER INSERT OR DELETE OR UPDATE OF category_id ON public.forum_threads FOR EACH ROW EXECUTE FUNCTION public.forum_threads_after_write();


--
-- Name: forum_threads forum_threads_before_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER forum_threads_before_delete BEFORE DELETE ON public.forum_threads FOR EACH ROW EXECUTE FUNCTION public.forum_threads_before_delete();


--
-- Name: forum_threads forum_threads_before_write; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER forum_threads_before_write BEFORE INSERT OR UPDATE OF category_id, title, is_pinned, is_locked, article_published_at ON public.forum_threads FOR EACH ROW EXECUTE FUNCTION public.forum_threads_before_write();


--
-- Name: gang_types gang_types_parent_must_be_root; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER gang_types_parent_must_be_root BEFORE INSERT OR UPDATE OF parent_gang_type_id ON public.gang_types FOR EACH ROW EXECUTE FUNCTION public.gang_types_parent_must_be_root();


--
-- Name: gang_types gang_types_propagate_parent_gang_type_name; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER gang_types_propagate_parent_gang_type_name AFTER UPDATE OF gang_type ON public.gang_types FOR EACH ROW EXECUTE FUNCTION public.gang_types_propagate_parent_gang_type_name();


--
-- Name: gang_types gang_types_set_parent_gang_type_name; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER gang_types_set_parent_gang_type_name BEFORE INSERT OR UPDATE ON public.gang_types FOR EACH ROW EXECUTE FUNCTION public.gang_types_set_parent_gang_type_name();


--
-- Name: campaign_join_requests on_campaign_join_request; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER on_campaign_join_request AFTER INSERT ON public.campaign_join_requests FOR EACH ROW EXECUTE FUNCTION public.notify_campaign_join_request();


--
-- Name: campaign_gangs on_gang_invite; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER on_gang_invite AFTER INSERT ON public.campaign_gangs FOR EACH ROW EXECUTE FUNCTION public.notify_gang_invite();


--
-- Name: profiles prevent_campaign_owner_delete; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER prevent_campaign_owner_delete BEFORE DELETE ON public.profiles FOR EACH ROW EXECUTE FUNCTION public.prevent_campaign_owner_delete();


--
-- Name: email_deliveries send-notification-email; Type: TRIGGER; Schema: public; Owner: -
--



--
-- Name: campaign_members trigger_campaign_member_notification; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trigger_campaign_member_notification AFTER INSERT ON public.campaign_members FOR EACH ROW EXECUTE FUNCTION public.notify_campaign_member_added();


--
-- Name: notifications trigger_enqueue_notification_email; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trigger_enqueue_notification_email AFTER INSERT ON public.notifications FOR EACH ROW EXECUTE FUNCTION public.enqueue_notification_email();


--
-- Name: friends trigger_friend_request_notification; Type: TRIGGER; Schema: public; Owner: -
--

CREATE TRIGGER trigger_friend_request_notification AFTER INSERT ON public.friends FOR EACH ROW EXECUTE FUNCTION public.notify_friend_request_sent();


--
-- Name: alliances alliances_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.alliances
    ADD CONSTRAINT alliances_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: live_battles battle_sessions_crew_selection_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battles
    ADD CONSTRAINT battle_sessions_crew_selection_id_fkey FOREIGN KEY (crew_selection_id) REFERENCES public.scenario_table_entries(id) ON DELETE RESTRICT;


--
-- Name: live_battles battle_sessions_deployment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battles
    ADD CONSTRAINT battle_sessions_deployment_id_fkey FOREIGN KEY (deployment_id) REFERENCES public.scenario_table_entries(id) ON DELETE RESTRICT;


--
-- Name: live_battles battle_sessions_objective_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battles
    ADD CONSTRAINT battle_sessions_objective_id_fkey FOREIGN KEY (objective_id) REFERENCES public.scenario_table_entries(id) ON DELETE RESTRICT;


--
-- Name: campaign_allegiances campaign_allegiances_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_allegiances
    ADD CONSTRAINT campaign_allegiances_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.campaigns(id) ON DELETE CASCADE;


--
-- Name: campaign_battles campaign_battles_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_battles
    ADD CONSTRAINT campaign_battles_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.campaigns(id) ON DELETE CASCADE;


--
-- Name: campaign_battles campaign_battles_campaign_territory_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_battles
    ADD CONSTRAINT campaign_battles_campaign_territory_id_fkey FOREIGN KEY (campaign_territory_id) REFERENCES public.campaign_territories(id) ON DELETE SET NULL;


--
-- Name: campaign_battles campaign_battles_challenged_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_battles
    ADD CONSTRAINT campaign_battles_challenged_gang_id_fkey FOREIGN KEY (challenged_gang_id) REFERENCES public.gangs(id) ON DELETE SET NULL;


--
-- Name: campaign_battles campaign_battles_challenger_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_battles
    ADD CONSTRAINT campaign_battles_challenger_gang_id_fkey FOREIGN KEY (challenger_gang_id) REFERENCES public.gangs(id) ON DELETE SET NULL;


--
-- Name: campaign_battles campaign_battles_crew_selection_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_battles
    ADD CONSTRAINT campaign_battles_crew_selection_id_fkey FOREIGN KEY (crew_selection_id) REFERENCES public.scenario_table_entries(id) ON DELETE RESTRICT;


--
-- Name: campaign_battles campaign_battles_deployment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_battles
    ADD CONSTRAINT campaign_battles_deployment_id_fkey FOREIGN KEY (deployment_id) REFERENCES public.scenario_table_entries(id) ON DELETE RESTRICT;


--
-- Name: campaign_battles campaign_battles_objective_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_battles
    ADD CONSTRAINT campaign_battles_objective_id_fkey FOREIGN KEY (objective_id) REFERENCES public.scenario_table_entries(id) ON DELETE RESTRICT;


--
-- Name: campaign_battles campaign_battles_territory_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_battles
    ADD CONSTRAINT campaign_battles_territory_id_fkey FOREIGN KEY (territory_id) REFERENCES public.territories(id) ON DELETE SET NULL;


--
-- Name: campaign_gang_resources campaign_gang_resources_campaign_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_gang_resources
    ADD CONSTRAINT campaign_gang_resources_campaign_gang_id_fkey FOREIGN KEY (campaign_gang_id) REFERENCES public.campaign_gangs(id) ON DELETE CASCADE;


--
-- Name: campaign_gang_resources campaign_gang_resources_campaign_resource_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_gang_resources
    ADD CONSTRAINT campaign_gang_resources_campaign_resource_id_fkey FOREIGN KEY (campaign_resource_id) REFERENCES public.campaign_resources(id) ON DELETE CASCADE;


--
-- Name: campaign_gang_resources campaign_gang_resources_campaign_type_resource_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_gang_resources
    ADD CONSTRAINT campaign_gang_resources_campaign_type_resource_id_fkey FOREIGN KEY (campaign_type_resource_id) REFERENCES public.campaign_type_resources(id) ON DELETE CASCADE;


--
-- Name: campaign_gangs campaign_gangs_campaign_allegiance_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_gangs
    ADD CONSTRAINT campaign_gangs_campaign_allegiance_id_fkey FOREIGN KEY (campaign_allegiance_id) REFERENCES public.campaign_allegiances(id) ON DELETE SET NULL;


--
-- Name: campaign_gangs campaign_gangs_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_gangs
    ADD CONSTRAINT campaign_gangs_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.campaigns(id) ON DELETE CASCADE;


--
-- Name: campaign_gangs campaign_gangs_campaign_member_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_gangs
    ADD CONSTRAINT campaign_gangs_campaign_member_id_fkey FOREIGN KEY (campaign_member_id) REFERENCES public.campaign_members(id) ON DELETE CASCADE;


--
-- Name: campaign_gangs campaign_gangs_campaign_type_allegiance_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_gangs
    ADD CONSTRAINT campaign_gangs_campaign_type_allegiance_id_fkey FOREIGN KEY (campaign_type_allegiance_id) REFERENCES public.campaign_type_allegiances(id) ON DELETE SET NULL;


--
-- Name: campaign_gangs campaign_gangs_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_gangs
    ADD CONSTRAINT campaign_gangs_gang_id_fkey FOREIGN KEY (gang_id) REFERENCES public.gangs(id) ON DELETE CASCADE;


--
-- Name: campaign_gangs campaign_gangs_invited_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_gangs
    ADD CONSTRAINT campaign_gangs_invited_by_fkey FOREIGN KEY (invited_by) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: campaign_gangs campaign_gangs_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_gangs
    ADD CONSTRAINT campaign_gangs_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: campaign_join_requests campaign_join_requests_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_join_requests
    ADD CONSTRAINT campaign_join_requests_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.campaigns(id) ON DELETE CASCADE;


--
-- Name: campaign_join_requests campaign_join_requests_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_join_requests
    ADD CONSTRAINT campaign_join_requests_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: campaign_map_objects campaign_map_objects_campaign_map_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_map_objects
    ADD CONSTRAINT campaign_map_objects_campaign_map_id_fkey FOREIGN KEY (campaign_map_id) REFERENCES public.campaign_maps(id) ON DELETE CASCADE;


--
-- Name: campaign_maps campaign_maps_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_maps
    ADD CONSTRAINT campaign_maps_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.campaigns(id) ON DELETE CASCADE;


--
-- Name: campaign_members campaign_members_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_members
    ADD CONSTRAINT campaign_members_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.campaigns(id) ON DELETE CASCADE;


--
-- Name: campaign_members campaign_members_invited_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_members
    ADD CONSTRAINT campaign_members_invited_by_fkey FOREIGN KEY (invited_by) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: campaign_members campaign_members_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_members
    ADD CONSTRAINT campaign_members_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: campaign_portraits campaign_portraits_campaign_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_portraits
    ADD CONSTRAINT campaign_portraits_campaign_type_id_fkey FOREIGN KEY (campaign_type_id) REFERENCES public.campaign_types(id) ON DELETE RESTRICT;


--
-- Name: campaign_resources campaign_resources_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_resources
    ADD CONSTRAINT campaign_resources_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.campaigns(id) ON DELETE CASCADE;


--
-- Name: campaign_territories campaign_territories_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_territories
    ADD CONSTRAINT campaign_territories_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.campaigns(id) ON DELETE CASCADE;


--
-- Name: campaign_territories campaign_territories_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_territories
    ADD CONSTRAINT campaign_territories_gang_id_fkey FOREIGN KEY (gang_id) REFERENCES public.gangs(id) ON DELETE SET NULL;


--
-- Name: campaign_territories campaign_territories_map_object_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_territories
    ADD CONSTRAINT campaign_territories_map_object_id_fkey FOREIGN KEY (map_object_id) REFERENCES public.campaign_map_objects(id) ON DELETE SET NULL;


--
-- Name: campaign_territories campaign_territories_territory_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_territories
    ADD CONSTRAINT campaign_territories_territory_id_fkey FOREIGN KEY (territory_id) REFERENCES public.territories(id) ON DELETE CASCADE;


--
-- Name: campaign_trade_items campaign_trade_items_campaign_resource_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_trade_items
    ADD CONSTRAINT campaign_trade_items_campaign_resource_id_fkey FOREIGN KEY (campaign_resource_id) REFERENCES public.campaign_resources(id) ON DELETE SET NULL;


--
-- Name: campaign_trade_items campaign_trade_items_campaign_type_resource_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_trade_items
    ADD CONSTRAINT campaign_trade_items_campaign_type_resource_id_fkey FOREIGN KEY (campaign_type_resource_id) REFERENCES public.campaign_type_resources(id) ON DELETE SET NULL;


--
-- Name: campaign_trade_items campaign_trade_items_fighter_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_trade_items
    ADD CONSTRAINT campaign_trade_items_fighter_equipment_id_fkey FOREIGN KEY (fighter_equipment_id) REFERENCES public.fighter_equipment(id) ON DELETE SET NULL;


--
-- Name: campaign_trade_items campaign_trade_items_fighter_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_trade_items
    ADD CONSTRAINT campaign_trade_items_fighter_id_fkey FOREIGN KEY (fighter_id) REFERENCES public.fighters(id) ON DELETE SET NULL;


--
-- Name: campaign_trade_items campaign_trade_items_giving_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_trade_items
    ADD CONSTRAINT campaign_trade_items_giving_gang_id_fkey FOREIGN KEY (giving_gang_id) REFERENCES public.gangs(id) ON DELETE CASCADE;


--
-- Name: campaign_trade_items campaign_trade_items_trade_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_trade_items
    ADD CONSTRAINT campaign_trade_items_trade_id_fkey FOREIGN KEY (trade_id) REFERENCES public.campaign_trades(id) ON DELETE CASCADE;


--
-- Name: campaign_trades campaign_trades_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_trades
    ADD CONSTRAINT campaign_trades_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.campaigns(id) ON DELETE CASCADE;


--
-- Name: campaign_trades campaign_trades_counterparty_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_trades
    ADD CONSTRAINT campaign_trades_counterparty_gang_id_fkey FOREIGN KEY (counterparty_gang_id) REFERENCES public.gangs(id) ON DELETE CASCADE;


--
-- Name: campaign_trades campaign_trades_parent_campaign_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_trades
    ADD CONSTRAINT campaign_trades_parent_campaign_fkey FOREIGN KEY (parent_trade_id, campaign_id) REFERENCES public.campaign_trades(id, campaign_id) ON DELETE CASCADE;


--
-- Name: campaign_trades campaign_trades_proposer_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_trades
    ADD CONSTRAINT campaign_trades_proposer_gang_id_fkey FOREIGN KEY (proposer_gang_id) REFERENCES public.gangs(id) ON DELETE CASCADE;


--
-- Name: campaign_triumphs campaign_triumphs_campaign_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_triumphs
    ADD CONSTRAINT campaign_triumphs_campaign_type_id_fkey FOREIGN KEY (campaign_type_id) REFERENCES public.campaign_types(id) ON DELETE CASCADE;


--
-- Name: campaign_type_allegiances campaign_type_allegiances_campaign_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_type_allegiances
    ADD CONSTRAINT campaign_type_allegiances_campaign_type_id_fkey FOREIGN KEY (campaign_type_id) REFERENCES public.campaign_types(id) ON DELETE CASCADE;


--
-- Name: campaign_type_resources campaign_type_resources_campaign_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_type_resources
    ADD CONSTRAINT campaign_type_resources_campaign_type_id_fkey FOREIGN KEY (campaign_type_id) REFERENCES public.campaign_types(id) ON DELETE CASCADE;


--
-- Name: campaign_types campaign_types_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaign_types
    ADD CONSTRAINT campaign_types_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: campaigns campaigns_campaign_portrait_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaigns
    ADD CONSTRAINT campaigns_campaign_portrait_id_fkey FOREIGN KEY (campaign_portrait_id) REFERENCES public.campaign_portraits(id) ON DELETE SET NULL;


--
-- Name: campaigns campaigns_campaign_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaigns
    ADD CONSTRAINT campaigns_campaign_type_id_fkey FOREIGN KEY (campaign_type_id) REFERENCES public.campaign_types(id) ON DELETE RESTRICT;


--
-- Name: campaigns campaigns_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.campaigns
    ADD CONSTRAINT campaigns_created_by_fkey FOREIGN KEY (created_by) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: count_limits count_limits_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.count_limits
    ADD CONSTRAINT count_limits_equipment_id_fkey FOREIGN KEY (equipment_id) REFERENCES public.equipment(id) ON DELETE CASCADE;


--
-- Name: count_limits count_limits_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.count_limits
    ADD CONSTRAINT count_limits_fighter_type_id_fkey FOREIGN KEY (fighter_type_id) REFERENCES public.fighter_types(id) ON DELETE CASCADE;


--
-- Name: count_limits count_limits_for_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.count_limits
    ADD CONSTRAINT count_limits_for_fighter_type_id_fkey FOREIGN KEY (for_fighter_type_id) REFERENCES public.fighter_types(id) ON DELETE CASCADE;


--
-- Name: count_limits count_limits_gang_origin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.count_limits
    ADD CONSTRAINT count_limits_gang_origin_id_fkey FOREIGN KEY (gang_origin_id) REFERENCES public.gang_origins(id) ON DELETE CASCADE;


--
-- Name: count_limits count_limits_gang_subtype_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.count_limits
    ADD CONSTRAINT count_limits_gang_subtype_id_fkey FOREIGN KEY (gang_subtype_id) REFERENCES public.gang_subtype_types(id) ON DELETE CASCADE;


--
-- Name: count_limits count_limits_gang_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.count_limits
    ADD CONSTRAINT count_limits_gang_type_id_fkey FOREIGN KEY (gang_type_id) REFERENCES public.gang_types(id) ON DELETE CASCADE;


--
-- Name: custom_collections custom_collections_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_collections
    ADD CONSTRAINT custom_collections_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: custom_collections custom_collections_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_collections
    ADD CONSTRAINT custom_collections_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: custom_equipment custom_equipment_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_equipment
    ADD CONSTRAINT custom_equipment_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: custom_equipment custom_equipment_equipment_category_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_equipment
    ADD CONSTRAINT custom_equipment_equipment_category_id_fkey FOREIGN KEY (equipment_category_id) REFERENCES public.equipment_categories(id) ON DELETE CASCADE;


--
-- Name: custom_equipment custom_equipment_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_equipment
    ADD CONSTRAINT custom_equipment_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: custom_fighter_type_equipment custom_fighter_type_equipment_custom_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_fighter_type_equipment
    ADD CONSTRAINT custom_fighter_type_equipment_custom_equipment_id_fkey FOREIGN KEY (custom_equipment_id) REFERENCES public.custom_equipment(id) ON DELETE CASCADE;


--
-- Name: custom_fighter_type_equipment custom_fighter_type_equipment_custom_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_fighter_type_equipment
    ADD CONSTRAINT custom_fighter_type_equipment_custom_fighter_type_id_fkey FOREIGN KEY (custom_fighter_type_id) REFERENCES public.custom_fighter_types(id) ON DELETE CASCADE;


--
-- Name: custom_fighter_type_equipment custom_fighter_type_equipment_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_fighter_type_equipment
    ADD CONSTRAINT custom_fighter_type_equipment_equipment_id_fkey FOREIGN KEY (equipment_id) REFERENCES public.equipment(id) ON DELETE CASCADE;


--
-- Name: custom_fighter_type_equipment custom_fighter_type_equipment_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_fighter_type_equipment
    ADD CONSTRAINT custom_fighter_type_equipment_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: custom_fighter_types custom_fighter_types_custom_gang_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_fighter_types
    ADD CONSTRAINT custom_fighter_types_custom_gang_type_id_fkey FOREIGN KEY (custom_gang_type_id) REFERENCES public.custom_gang_types(id) ON DELETE SET NULL;


--
-- Name: custom_fighter_types custom_fighter_types_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_fighter_types
    ADD CONSTRAINT custom_fighter_types_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: custom_fighter_types custom_fighter_types_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_fighter_types
    ADD CONSTRAINT custom_fighter_types_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: custom_gang_types custom_gang_types_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_gang_types
    ADD CONSTRAINT custom_gang_types_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: custom_gang_types custom_gang_types_trading_post_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_gang_types
    ADD CONSTRAINT custom_gang_types_trading_post_type_id_fkey FOREIGN KEY (trading_post_type_id) REFERENCES public.trading_post_types(id) ON DELETE SET NULL;


--
-- Name: custom_gang_types custom_gang_types_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_gang_types
    ADD CONSTRAINT custom_gang_types_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: custom_shared custom_shared_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_shared
    ADD CONSTRAINT custom_shared_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.campaigns(id) ON DELETE CASCADE;


--
-- Name: custom_shared custom_shared_custom_collection_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_shared
    ADD CONSTRAINT custom_shared_custom_collection_id_fkey FOREIGN KEY (custom_collection_id) REFERENCES public.custom_collections(id) ON DELETE SET NULL;


--
-- Name: custom_shared custom_shared_custom_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_shared
    ADD CONSTRAINT custom_shared_custom_equipment_id_fkey FOREIGN KEY (custom_equipment_id) REFERENCES public.custom_equipment(id) ON DELETE CASCADE;


--
-- Name: custom_shared custom_shared_custom_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_shared
    ADD CONSTRAINT custom_shared_custom_fighter_type_id_fkey FOREIGN KEY (custom_fighter_type_id) REFERENCES public.custom_fighter_types(id) ON DELETE CASCADE;


--
-- Name: custom_shared custom_shared_custom_gang_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_shared
    ADD CONSTRAINT custom_shared_custom_gang_type_id_fkey FOREIGN KEY (custom_gang_type_id) REFERENCES public.custom_gang_types(id) ON DELETE CASCADE;


--
-- Name: custom_shared custom_shared_custom_skill_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_shared
    ADD CONSTRAINT custom_shared_custom_skill_id_fkey FOREIGN KEY (custom_skill_id) REFERENCES public.custom_skills(id) ON DELETE CASCADE;


--
-- Name: custom_shared custom_shared_custom_trading_post_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_shared
    ADD CONSTRAINT custom_shared_custom_trading_post_id_fkey FOREIGN KEY (custom_trading_post_id) REFERENCES public.custom_trading_posts(id) ON DELETE CASCADE;


--
-- Name: custom_shared custom_shared_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_shared
    ADD CONSTRAINT custom_shared_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: custom_shared custom_shared_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_shared
    ADD CONSTRAINT custom_shared_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: custom_skill_types custom_skill_types_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_skill_types
    ADD CONSTRAINT custom_skill_types_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: custom_skill_types custom_skill_types_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_skill_types
    ADD CONSTRAINT custom_skill_types_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: custom_skills custom_skills_custom_skill_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_skills
    ADD CONSTRAINT custom_skills_custom_skill_type_id_fkey FOREIGN KEY (custom_skill_type_id) REFERENCES public.custom_skill_types(id) ON DELETE CASCADE;


--
-- Name: custom_skills custom_skills_skill_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_skills
    ADD CONSTRAINT custom_skills_skill_type_id_fkey FOREIGN KEY (skill_type_id) REFERENCES public.skill_types(id) ON DELETE CASCADE;


--
-- Name: custom_skills custom_skills_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_skills
    ADD CONSTRAINT custom_skills_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: custom_trading_post_availability custom_trading_post_availabil_custom_trading_post_equipmen_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_availability
    ADD CONSTRAINT custom_trading_post_availabil_custom_trading_post_equipmen_fkey FOREIGN KEY (custom_trading_post_equipment_id) REFERENCES public.custom_trading_post_equipment(id) ON DELETE CASCADE;


--
-- Name: custom_trading_post_availability custom_trading_post_availabili_campaign_type_allegiance_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_availability
    ADD CONSTRAINT custom_trading_post_availabili_campaign_type_allegiance_id_fkey FOREIGN KEY (campaign_type_allegiance_id) REFERENCES public.campaign_type_allegiances(id) ON DELETE CASCADE;


--
-- Name: custom_trading_post_availability custom_trading_post_availability_custom_gang_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_availability
    ADD CONSTRAINT custom_trading_post_availability_custom_gang_type_id_fkey FOREIGN KEY (custom_gang_type_id) REFERENCES public.custom_gang_types(id) ON DELETE CASCADE;


--
-- Name: custom_trading_post_availability custom_trading_post_availability_gang_origin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_availability
    ADD CONSTRAINT custom_trading_post_availability_gang_origin_id_fkey FOREIGN KEY (gang_origin_id) REFERENCES public.gang_origins(id) ON DELETE CASCADE;


--
-- Name: custom_trading_post_availability custom_trading_post_availability_gang_subtype_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_availability
    ADD CONSTRAINT custom_trading_post_availability_gang_subtype_id_fkey FOREIGN KEY (gang_subtype_id) REFERENCES public.gang_subtype_types(id) ON DELETE CASCADE;


--
-- Name: custom_trading_post_availability custom_trading_post_availability_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_availability
    ADD CONSTRAINT custom_trading_post_availability_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: custom_trading_post_equipment custom_trading_post_equipment_cost_campaign_resource_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_equipment
    ADD CONSTRAINT custom_trading_post_equipment_cost_campaign_resource_id_fkey FOREIGN KEY (cost_campaign_resource_id) REFERENCES public.campaign_resources(id) ON DELETE SET NULL;


--
-- Name: custom_trading_post_equipment custom_trading_post_equipment_cost_type_resource_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_equipment
    ADD CONSTRAINT custom_trading_post_equipment_cost_type_resource_id_fkey FOREIGN KEY (cost_type_resource_id) REFERENCES public.campaign_type_resources(id) ON DELETE SET NULL;


--
-- Name: custom_trading_post_equipment custom_trading_post_equipment_custom_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_equipment
    ADD CONSTRAINT custom_trading_post_equipment_custom_equipment_id_fkey FOREIGN KEY (custom_equipment_id) REFERENCES public.custom_equipment(id) ON DELETE CASCADE;


--
-- Name: custom_trading_post_equipment custom_trading_post_equipment_custom_trading_post_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_equipment
    ADD CONSTRAINT custom_trading_post_equipment_custom_trading_post_id_fkey FOREIGN KEY (custom_trading_post_id) REFERENCES public.custom_trading_posts(id) ON DELETE CASCADE;


--
-- Name: custom_trading_post_equipment custom_trading_post_equipment_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_equipment
    ADD CONSTRAINT custom_trading_post_equipment_equipment_id_fkey FOREIGN KEY (equipment_id) REFERENCES public.equipment(id) ON DELETE CASCADE;


--
-- Name: custom_trading_post_equipment custom_trading_post_equipment_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_equipment
    ADD CONSTRAINT custom_trading_post_equipment_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: custom_trading_post_pricing custom_trading_post_pricing_custom_gang_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_pricing
    ADD CONSTRAINT custom_trading_post_pricing_custom_gang_type_id_fkey FOREIGN KEY (custom_gang_type_id) REFERENCES public.custom_gang_types(id) ON DELETE CASCADE;


--
-- Name: custom_trading_post_pricing custom_trading_post_pricing_custom_trading_post_equipment__fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_pricing
    ADD CONSTRAINT custom_trading_post_pricing_custom_trading_post_equipment__fkey FOREIGN KEY (custom_trading_post_equipment_id) REFERENCES public.custom_trading_post_equipment(id) ON DELETE CASCADE;


--
-- Name: custom_trading_post_pricing custom_trading_post_pricing_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_pricing
    ADD CONSTRAINT custom_trading_post_pricing_fighter_type_id_fkey FOREIGN KEY (fighter_type_id) REFERENCES public.fighter_types(id) ON DELETE CASCADE;


--
-- Name: custom_trading_post_pricing custom_trading_post_pricing_gang_origin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_pricing
    ADD CONSTRAINT custom_trading_post_pricing_gang_origin_id_fkey FOREIGN KEY (gang_origin_id) REFERENCES public.gang_origins(id) ON DELETE CASCADE;


--
-- Name: custom_trading_post_pricing custom_trading_post_pricing_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_post_pricing
    ADD CONSTRAINT custom_trading_post_pricing_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: custom_trading_posts custom_trading_posts_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_posts
    ADD CONSTRAINT custom_trading_posts_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: custom_trading_posts custom_trading_posts_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_trading_posts
    ADD CONSTRAINT custom_trading_posts_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: custom_weapon_profiles custom_weapon_profiles_custom_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.custom_weapon_profiles
    ADD CONSTRAINT custom_weapon_profiles_custom_equipment_id_fkey FOREIGN KEY (custom_equipment_id) REFERENCES public.custom_equipment(id) ON DELETE CASCADE;


--
-- Name: email_deliveries email_deliveries_notification_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_deliveries
    ADD CONSTRAINT email_deliveries_notification_id_fkey FOREIGN KEY (notification_id) REFERENCES public.notifications(id) ON DELETE CASCADE;


--
-- Name: email_deliveries email_deliveries_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.email_deliveries
    ADD CONSTRAINT email_deliveries_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: equipment_availability equipment_availability_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.equipment_availability
    ADD CONSTRAINT equipment_availability_equipment_id_fkey FOREIGN KEY (equipment_id) REFERENCES public.equipment(id) ON DELETE CASCADE;


--
-- Name: equipment_availability equipment_availability_gang_origin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.equipment_availability
    ADD CONSTRAINT equipment_availability_gang_origin_id_fkey FOREIGN KEY (gang_origin_id) REFERENCES public.gang_origins(id) ON DELETE CASCADE;


--
-- Name: equipment_availability equipment_availability_gang_subtype_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.equipment_availability
    ADD CONSTRAINT equipment_availability_gang_subtype_id_fkey FOREIGN KEY (gang_subtype_id) REFERENCES public.gang_subtype_types(id) ON DELETE CASCADE;


--
-- Name: equipment_categories equipment_categories_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.equipment_categories
    ADD CONSTRAINT equipment_categories_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: equipment_discounts equipment_discounts_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.equipment_discounts
    ADD CONSTRAINT equipment_discounts_equipment_id_fkey FOREIGN KEY (equipment_id) REFERENCES public.equipment(id) ON DELETE CASCADE;


--
-- Name: equipment_discounts equipment_discounts_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.equipment_discounts
    ADD CONSTRAINT equipment_discounts_fighter_type_id_fkey FOREIGN KEY (fighter_type_id) REFERENCES public.fighter_types(id) ON DELETE CASCADE;


--
-- Name: equipment_discounts equipment_discounts_gang_origin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.equipment_discounts
    ADD CONSTRAINT equipment_discounts_gang_origin_id_fkey FOREIGN KEY (gang_origin_id) REFERENCES public.gang_origins(id) ON DELETE CASCADE;


--
-- Name: equipment equipment_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.equipment
    ADD CONSTRAINT equipment_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: exotic_beasts exotic_beasts_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.exotic_beasts
    ADD CONSTRAINT exotic_beasts_equipment_id_fkey FOREIGN KEY (equipment_id) REFERENCES public.equipment(id) ON DELETE CASCADE;


--
-- Name: exotic_beasts exotic_beasts_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.exotic_beasts
    ADD CONSTRAINT exotic_beasts_fighter_type_id_fkey FOREIGN KEY (fighter_type_id) REFERENCES public.fighter_types(id) ON DELETE CASCADE;


--
-- Name: fighter_defaults fighter_defaults_custom_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_defaults
    ADD CONSTRAINT fighter_defaults_custom_equipment_id_fkey FOREIGN KEY (custom_equipment_id) REFERENCES public.custom_equipment(id) ON DELETE CASCADE;


--
-- Name: fighter_defaults fighter_defaults_custom_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_defaults
    ADD CONSTRAINT fighter_defaults_custom_fighter_type_id_fkey FOREIGN KEY (custom_fighter_type_id) REFERENCES public.custom_fighter_types(id) ON DELETE CASCADE;


--
-- Name: fighter_defaults fighter_defaults_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_defaults
    ADD CONSTRAINT fighter_defaults_equipment_id_fkey FOREIGN KEY (equipment_id) REFERENCES public.equipment(id) ON DELETE CASCADE;


--
-- Name: fighter_defaults fighter_defaults_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_defaults
    ADD CONSTRAINT fighter_defaults_fighter_type_id_fkey FOREIGN KEY (fighter_type_id) REFERENCES public.fighter_types(id) ON DELETE CASCADE;


--
-- Name: fighter_defaults fighter_defaults_skill_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_defaults
    ADD CONSTRAINT fighter_defaults_skill_id_fkey FOREIGN KEY (skill_id) REFERENCES public.skills(id);


--
-- Name: fighter_effect_modifiers fighter_effect_stat_modifiers_fighter_effect_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_effect_modifiers
    ADD CONSTRAINT fighter_effect_stat_modifiers_fighter_effect_id_fkey FOREIGN KEY (fighter_effect_id) REFERENCES public.fighter_effects(id) ON DELETE CASCADE;


--
-- Name: fighter_effect_type_modifiers fighter_effect_type_modifiers_fighter_effect_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_effect_type_modifiers
    ADD CONSTRAINT fighter_effect_type_modifiers_fighter_effect_type_id_fkey FOREIGN KEY (fighter_effect_type_id) REFERENCES public.fighter_effect_types(id) ON DELETE CASCADE;


--
-- Name: fighter_effect_types fighter_effect_types_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_effect_types
    ADD CONSTRAINT fighter_effect_types_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: fighter_effect_types fighter_effect_types_fighter_effect_category_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_effect_types
    ADD CONSTRAINT fighter_effect_types_fighter_effect_category_id_fkey FOREIGN KEY (fighter_effect_category_id) REFERENCES public.fighter_effect_categories(id) ON DELETE CASCADE;


--
-- Name: fighter_effects fighter_effects_fighter_effect_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_effects
    ADD CONSTRAINT fighter_effects_fighter_effect_type_id_fkey FOREIGN KEY (fighter_effect_type_id) REFERENCES public.fighter_effect_types(id) ON DELETE CASCADE;


--
-- Name: fighter_effects fighter_effects_fighter_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_effects
    ADD CONSTRAINT fighter_effects_fighter_equipment_id_fkey FOREIGN KEY (fighter_equipment_id) REFERENCES public.fighter_equipment(id) ON DELETE CASCADE;


--
-- Name: fighter_effects fighter_effects_fighter_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_effects
    ADD CONSTRAINT fighter_effects_fighter_id_fkey FOREIGN KEY (fighter_id) REFERENCES public.fighters(id) ON DELETE CASCADE;


--
-- Name: fighter_effects fighter_effects_fighter_skill_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_effects
    ADD CONSTRAINT fighter_effects_fighter_skill_id_fkey FOREIGN KEY (fighter_skill_id) REFERENCES public.fighter_skills(id) ON DELETE CASCADE;


--
-- Name: fighter_effects fighter_effects_target_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_effects
    ADD CONSTRAINT fighter_effects_target_equipment_id_fkey FOREIGN KEY (target_equipment_id) REFERENCES public.fighter_equipment(id) ON DELETE CASCADE;


--
-- Name: fighter_effects fighter_effects_vehicle_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_effects
    ADD CONSTRAINT fighter_effects_vehicle_id_fkey FOREIGN KEY (vehicle_id) REFERENCES public.vehicles(id) ON DELETE CASCADE;


--
-- Name: fighter_equipment fighter_equipment_custom_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_equipment
    ADD CONSTRAINT fighter_equipment_custom_equipment_id_fkey FOREIGN KEY (custom_equipment_id) REFERENCES public.custom_equipment(id) ON DELETE SET NULL;


--
-- Name: fighter_equipment fighter_equipment_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_equipment
    ADD CONSTRAINT fighter_equipment_equipment_id_fkey FOREIGN KEY (equipment_id) REFERENCES public.equipment(id) ON DELETE CASCADE;


--
-- Name: fighter_equipment fighter_equipment_fighter_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_equipment
    ADD CONSTRAINT fighter_equipment_fighter_id_fkey FOREIGN KEY (fighter_id) REFERENCES public.fighters(id) ON DELETE CASCADE;


--
-- Name: fighter_equipment fighter_equipment_fighter_skill_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_equipment
    ADD CONSTRAINT fighter_equipment_fighter_skill_id_fkey FOREIGN KEY (fighter_skill_id) REFERENCES public.fighter_skills(id) ON DELETE CASCADE;


--
-- Name: fighter_equipment fighter_equipment_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_equipment
    ADD CONSTRAINT fighter_equipment_gang_id_fkey FOREIGN KEY (gang_id) REFERENCES public.gangs(id) ON DELETE CASCADE;


--
-- Name: fighter_equipment fighter_equipment_granted_by_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_equipment
    ADD CONSTRAINT fighter_equipment_granted_by_equipment_id_fkey FOREIGN KEY (granted_by_equipment_id) REFERENCES public.fighter_equipment(id) ON DELETE CASCADE;


--
-- Name: fighter_equipment_selections fighter_equipment_selections_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_equipment_selections
    ADD CONSTRAINT fighter_equipment_selections_fighter_type_id_fkey FOREIGN KEY (fighter_type_id) REFERENCES public.fighter_types(id) ON DELETE CASCADE;


--
-- Name: fighter_equipment fighter_equipment_vehicle_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_equipment
    ADD CONSTRAINT fighter_equipment_vehicle_id_fkey FOREIGN KEY (vehicle_id) REFERENCES public.vehicles(id) ON DELETE CASCADE;


--
-- Name: fighter_exotic_beasts fighter_exotic_beasts_fighter_owner_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_exotic_beasts
    ADD CONSTRAINT fighter_exotic_beasts_fighter_owner_id_fkey FOREIGN KEY (fighter_owner_id) REFERENCES public.fighters(id) ON DELETE CASCADE;


--
-- Name: fighter_gang_legacy fighter_gang_legacy_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_gang_legacy
    ADD CONSTRAINT fighter_gang_legacy_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: fighter_gang_legacy fighter_gang_legacy_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_gang_legacy
    ADD CONSTRAINT fighter_gang_legacy_fighter_type_id_fkey FOREIGN KEY (fighter_type_id) REFERENCES public.fighter_types(id) ON DELETE CASCADE;


--
-- Name: fighter_injuries fighter_injuries_fighter_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_injuries
    ADD CONSTRAINT fighter_injuries_fighter_id_fkey FOREIGN KEY (fighter_id) REFERENCES public.fighters(id) ON DELETE CASCADE;


--
-- Name: fighter_loadout_equipment fighter_loadout_equipment_fighter_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_loadout_equipment
    ADD CONSTRAINT fighter_loadout_equipment_fighter_equipment_id_fkey FOREIGN KEY (fighter_equipment_id) REFERENCES public.fighter_equipment(id) ON DELETE CASCADE;


--
-- Name: fighter_loadout_equipment fighter_loadout_equipment_loadout_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_loadout_equipment
    ADD CONSTRAINT fighter_loadout_equipment_loadout_id_fkey FOREIGN KEY (loadout_id) REFERENCES public.fighter_loadouts(id) ON DELETE CASCADE;


--
-- Name: fighter_loadouts fighter_loadouts_fighter_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_loadouts
    ADD CONSTRAINT fighter_loadouts_fighter_id_fkey FOREIGN KEY (fighter_id) REFERENCES public.fighters(id) ON DELETE CASCADE;


--
-- Name: fighter_loadouts fighter_loadouts_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_loadouts
    ADD CONSTRAINT fighter_loadouts_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: fighter_ooa_records fighter_ooa_records_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_ooa_records
    ADD CONSTRAINT fighter_ooa_records_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.campaigns(id) ON DELETE SET NULL;


--
-- Name: fighter_ooa_records fighter_ooa_records_causing_fighter_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_ooa_records
    ADD CONSTRAINT fighter_ooa_records_causing_fighter_id_fkey FOREIGN KEY (causing_fighter_id) REFERENCES public.fighters(id) ON DELETE SET NULL;


--
-- Name: fighter_ooa_records fighter_ooa_records_causing_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_ooa_records
    ADD CONSTRAINT fighter_ooa_records_causing_gang_id_fkey FOREIGN KEY (causing_gang_id) REFERENCES public.gangs(id) ON DELETE SET NULL;


--
-- Name: fighter_ooa_records fighter_ooa_records_injured_fighter_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_ooa_records
    ADD CONSTRAINT fighter_ooa_records_injured_fighter_id_fkey FOREIGN KEY (injured_fighter_id) REFERENCES public.fighters(id) ON DELETE SET NULL;


--
-- Name: fighter_ooa_records fighter_ooa_records_injured_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_ooa_records
    ADD CONSTRAINT fighter_ooa_records_injured_gang_id_fkey FOREIGN KEY (injured_gang_id) REFERENCES public.gangs(id) ON DELETE SET NULL;


--
-- Name: fighter_ooa_records fighter_ooa_records_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_ooa_records
    ADD CONSTRAINT fighter_ooa_records_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: fighter_skill_access_override fighter_skill_access_override_custom_skill_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_skill_access_override
    ADD CONSTRAINT fighter_skill_access_override_custom_skill_type_id_fkey FOREIGN KEY (custom_skill_type_id) REFERENCES public.custom_skill_types(id) ON DELETE CASCADE;


--
-- Name: fighter_skill_access_override fighter_skill_access_override_fighter_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_skill_access_override
    ADD CONSTRAINT fighter_skill_access_override_fighter_id_fkey FOREIGN KEY (fighter_id) REFERENCES public.fighters(id) ON DELETE CASCADE;


--
-- Name: fighter_skill_access_override fighter_skill_access_override_skill_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_skill_access_override
    ADD CONSTRAINT fighter_skill_access_override_skill_type_id_fkey FOREIGN KEY (skill_type_id) REFERENCES public.skill_types(id) ON DELETE CASCADE;


--
-- Name: fighter_skill_access_override fighter_skill_access_override_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_skill_access_override
    ADD CONSTRAINT fighter_skill_access_override_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: fighter_skills fighter_skills_custom_skill_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_skills
    ADD CONSTRAINT fighter_skills_custom_skill_id_fkey FOREIGN KEY (custom_skill_id) REFERENCES public.custom_skills(id) ON DELETE CASCADE;


--
-- Name: fighter_skills fighter_skills_fighter_effect_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_skills
    ADD CONSTRAINT fighter_skills_fighter_effect_id_fkey FOREIGN KEY (fighter_effect_id, fighter_id) REFERENCES public.fighter_effects(id, fighter_id) ON DELETE CASCADE;


--
-- Name: fighter_skills fighter_skills_fighter_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_skills
    ADD CONSTRAINT fighter_skills_fighter_id_fkey FOREIGN KEY (fighter_id) REFERENCES public.fighters(id) ON DELETE CASCADE;


--
-- Name: fighter_skills fighter_skills_fighter_injury_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_skills
    ADD CONSTRAINT fighter_skills_fighter_injury_id_fkey FOREIGN KEY (fighter_injury_id) REFERENCES public.fighter_injuries(id) ON DELETE CASCADE;


--
-- Name: fighter_skills fighter_skills_skill_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_skills
    ADD CONSTRAINT fighter_skills_skill_id_fkey FOREIGN KEY (skill_id) REFERENCES public.skills(id);


--
-- Name: fighter_subtypes fighter_subtypes_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_subtypes
    ADD CONSTRAINT fighter_subtypes_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: fighter_type_availability fighter_type_availability_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_availability
    ADD CONSTRAINT fighter_type_availability_fighter_type_id_fkey FOREIGN KEY (fighter_type_id) REFERENCES public.fighter_types(id) ON DELETE CASCADE;


--
-- Name: fighter_type_availability fighter_type_availability_gang_origin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_availability
    ADD CONSTRAINT fighter_type_availability_gang_origin_id_fkey FOREIGN KEY (gang_origin_id) REFERENCES public.gang_origins(id) ON DELETE CASCADE;


--
-- Name: fighter_type_availability fighter_type_availability_gang_subtype_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_availability
    ADD CONSTRAINT fighter_type_availability_gang_subtype_id_fkey FOREIGN KEY (gang_subtype_id) REFERENCES public.gang_subtype_types(id) ON DELETE CASCADE;


--
-- Name: fighter_type_availability fighter_type_availability_gang_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_availability
    ADD CONSTRAINT fighter_type_availability_gang_type_id_fkey FOREIGN KEY (gang_type_id) REFERENCES public.gang_types(id) ON DELETE CASCADE;


--
-- Name: fighter_type_equipment fighter_type_equipment_custom_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_equipment
    ADD CONSTRAINT fighter_type_equipment_custom_fighter_type_id_fkey FOREIGN KEY (custom_fighter_type_id) REFERENCES public.custom_fighter_types(id) ON DELETE CASCADE;


--
-- Name: fighter_type_equipment fighter_type_equipment_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_equipment
    ADD CONSTRAINT fighter_type_equipment_equipment_id_fkey FOREIGN KEY (equipment_id) REFERENCES public.equipment(id) ON DELETE CASCADE;


--
-- Name: fighter_type_equipment fighter_type_equipment_fighter_specialisation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_equipment
    ADD CONSTRAINT fighter_type_equipment_fighter_specialisation_id_fkey FOREIGN KEY (fighter_specialisation_id) REFERENCES public.fighter_specialisations(id) ON DELETE CASCADE;


--
-- Name: fighter_type_equipment fighter_type_equipment_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_equipment
    ADD CONSTRAINT fighter_type_equipment_fighter_type_id_fkey FOREIGN KEY (fighter_type_id) REFERENCES public.fighter_types(id) ON DELETE CASCADE;


--
-- Name: fighter_type_equipment fighter_type_equipment_gang_origin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_equipment
    ADD CONSTRAINT fighter_type_equipment_gang_origin_id_fkey FOREIGN KEY (gang_origin_id) REFERENCES public.gang_origins(id) ON DELETE CASCADE;


--
-- Name: fighter_type_equipment fighter_type_equipment_gang_subtype_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_equipment
    ADD CONSTRAINT fighter_type_equipment_gang_subtype_id_fkey FOREIGN KEY (gang_subtype_id) REFERENCES public.gang_subtype_types(id) ON DELETE CASCADE;


--
-- Name: fighter_type_equipment fighter_type_equipment_gang_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_equipment
    ADD CONSTRAINT fighter_type_equipment_gang_type_id_fkey FOREIGN KEY (gang_type_id) REFERENCES public.gang_types(id) ON DELETE CASCADE;


--
-- Name: fighter_type_equipment fighter_type_equipment_vehicle_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_equipment
    ADD CONSTRAINT fighter_type_equipment_vehicle_type_id_fkey FOREIGN KEY (vehicle_type_id) REFERENCES public.vehicle_types(id) ON DELETE CASCADE;


--
-- Name: fighter_type_gang_cost fighter_type_gang_cost_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_gang_cost
    ADD CONSTRAINT fighter_type_gang_cost_fighter_type_id_fkey FOREIGN KEY (fighter_type_id) REFERENCES public.fighter_types(id) ON DELETE CASCADE;


--
-- Name: fighter_type_gang_cost fighter_type_gang_cost_gang_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_gang_cost
    ADD CONSTRAINT fighter_type_gang_cost_gang_type_id_fkey FOREIGN KEY (gang_type_id) REFERENCES public.gang_types(id) ON DELETE CASCADE;


--
-- Name: fighter_type_gang_legacies fighter_type_gang_lineage_fighter_gang_legacy_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_gang_legacies
    ADD CONSTRAINT fighter_type_gang_lineage_fighter_gang_legacy_id_fkey FOREIGN KEY (fighter_gang_legacy_id) REFERENCES public.fighter_gang_legacy(id) ON DELETE CASCADE;


--
-- Name: fighter_type_gang_legacies fighter_type_gang_lineage_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_gang_legacies
    ADD CONSTRAINT fighter_type_gang_lineage_fighter_type_id_fkey FOREIGN KEY (fighter_type_id) REFERENCES public.fighter_types(id) ON DELETE CASCADE;


--
-- Name: fighter_type_skill_access fighter_type_skill_access_custom_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_skill_access
    ADD CONSTRAINT fighter_type_skill_access_custom_fighter_type_id_fkey FOREIGN KEY (custom_fighter_type_id) REFERENCES public.custom_fighter_types(id) ON DELETE CASCADE;


--
-- Name: fighter_type_skill_access fighter_type_skill_access_custom_skill_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_skill_access
    ADD CONSTRAINT fighter_type_skill_access_custom_skill_type_id_fkey FOREIGN KEY (custom_skill_type_id) REFERENCES public.custom_skill_types(id) ON DELETE CASCADE;


--
-- Name: fighter_type_skill_access fighter_type_skill_access_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_skill_access
    ADD CONSTRAINT fighter_type_skill_access_fighter_type_id_fkey FOREIGN KEY (fighter_type_id) REFERENCES public.fighter_types(id) ON DELETE CASCADE;


--
-- Name: fighter_type_skill_access fighter_type_skill_access_skill_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_type_skill_access
    ADD CONSTRAINT fighter_type_skill_access_skill_type_id_fkey FOREIGN KEY (skill_type_id) REFERENCES public.skill_types(id) ON DELETE CASCADE;


--
-- Name: fighter_types fighter_types_alliance_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_types
    ADD CONSTRAINT fighter_types_alliance_id_fkey FOREIGN KEY (alliance_id) REFERENCES public.alliances(id) ON DELETE SET NULL;


--
-- Name: fighter_types fighter_types_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_types
    ADD CONSTRAINT fighter_types_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: fighter_types fighter_types_fighter_specialisation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_types
    ADD CONSTRAINT fighter_types_fighter_specialisation_id_fkey FOREIGN KEY (fighter_specialisation_id) REFERENCES public.fighter_specialisations(id);


--
-- Name: fighter_types fighter_types_gang_type_edition_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_types
    ADD CONSTRAINT fighter_types_gang_type_edition_fkey FOREIGN KEY (gang_type_id, edition_id) REFERENCES public.gang_types(id, edition_id) ON UPDATE CASCADE;


--
-- Name: fighter_types fighter_types_gang_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_types
    ADD CONSTRAINT fighter_types_gang_type_id_fkey FOREIGN KEY (gang_type_id) REFERENCES public.gang_types(id) ON DELETE CASCADE;


--
-- Name: fighters fighters_active_loadout_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighters
    ADD CONSTRAINT fighters_active_loadout_id_fkey FOREIGN KEY (active_loadout_id) REFERENCES public.fighter_loadouts(id) ON DELETE SET NULL;


--
-- Name: fighters fighters_captured_by_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighters
    ADD CONSTRAINT fighters_captured_by_gang_id_fkey FOREIGN KEY (captured_by_gang_id) REFERENCES public.gangs(id) ON DELETE SET NULL;


--
-- Name: fighters fighters_custom_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighters
    ADD CONSTRAINT fighters_custom_fighter_type_id_fkey FOREIGN KEY (custom_fighter_type_id) REFERENCES public.custom_fighter_types(id) ON DELETE SET NULL;


--
-- Name: fighters fighters_fighter_gang_legacy_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighters
    ADD CONSTRAINT fighters_fighter_gang_legacy_id_fkey FOREIGN KEY (fighter_gang_legacy_id) REFERENCES public.fighter_gang_legacy(id) ON DELETE SET NULL;


--
-- Name: fighters fighters_fighter_specialisation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighters
    ADD CONSTRAINT fighters_fighter_specialisation_id_fkey FOREIGN KEY (fighter_specialisation_id) REFERENCES public.fighter_specialisations(id) ON DELETE SET NULL;


--
-- Name: fighters fighters_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighters
    ADD CONSTRAINT fighters_fighter_type_id_fkey FOREIGN KEY (fighter_type_id) REFERENCES public.fighter_types(id) ON DELETE CASCADE;


--
-- Name: fighters fighters_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighters
    ADD CONSTRAINT fighters_gang_id_fkey FOREIGN KEY (gang_id) REFERENCES public.gangs(id) ON DELETE CASCADE;


--
-- Name: fighters fighters_selected_archetype_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighters
    ADD CONSTRAINT fighters_selected_archetype_id_fkey FOREIGN KEY (selected_archetype_id) REFERENCES public.skill_access_archetypes(id) ON DELETE SET NULL;


--
-- Name: fighters fighters_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighters
    ADD CONSTRAINT fighters_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: fighter_exotic_beasts fk_fighter_equipment_cascade; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighter_exotic_beasts
    ADD CONSTRAINT fk_fighter_equipment_cascade FOREIGN KEY (fighter_equipment_id) REFERENCES public.fighter_equipment(id) ON DELETE CASCADE;


--
-- Name: fighters fk_fighter_pet_ownership; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.fighters
    ADD CONSTRAINT fk_fighter_pet_ownership FOREIGN KEY (fighter_pet_id) REFERENCES public.fighter_exotic_beasts(id) ON DELETE CASCADE;


--
-- Name: forum_article_submissions forum_article_submissions_reviewed_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_article_submissions
    ADD CONSTRAINT forum_article_submissions_reviewed_by_fkey FOREIGN KEY (reviewed_by) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: forum_article_submissions forum_article_submissions_thread_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_article_submissions
    ADD CONSTRAINT forum_article_submissions_thread_id_fkey FOREIGN KEY (thread_id) REFERENCES public.forum_threads(id) ON DELETE CASCADE;


--
-- Name: forum_imported_authors forum_imported_authors_profile_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_imported_authors
    ADD CONSTRAINT forum_imported_authors_profile_id_fkey FOREIGN KEY (profile_id) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: forum_poll_votes forum_poll_votes_post_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_poll_votes
    ADD CONSTRAINT forum_poll_votes_post_id_fkey FOREIGN KEY (post_id) REFERENCES public.forum_posts(id) ON DELETE CASCADE;


--
-- Name: forum_poll_votes forum_poll_votes_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_poll_votes
    ADD CONSTRAINT forum_poll_votes_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: forum_post_likes forum_post_likes_post_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_post_likes
    ADD CONSTRAINT forum_post_likes_post_id_fkey FOREIGN KEY (post_id) REFERENCES public.forum_posts(id) ON DELETE CASCADE;


--
-- Name: forum_post_likes forum_post_likes_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_post_likes
    ADD CONSTRAINT forum_post_likes_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: forum_post_revisions forum_post_revisions_author_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_post_revisions
    ADD CONSTRAINT forum_post_revisions_author_id_fkey FOREIGN KEY (author_id) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: forum_post_revisions forum_post_revisions_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_post_revisions
    ADD CONSTRAINT forum_post_revisions_created_by_fkey FOREIGN KEY (created_by) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: forum_post_revisions forum_post_revisions_post_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_post_revisions
    ADD CONSTRAINT forum_post_revisions_post_id_fkey FOREIGN KEY (post_id) REFERENCES public.forum_posts(id) ON DELETE SET NULL;


--
-- Name: forum_posts forum_posts_author_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_posts
    ADD CONSTRAINT forum_posts_author_id_fkey FOREIGN KEY (author_id) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: forum_posts forum_posts_deleted_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_posts
    ADD CONSTRAINT forum_posts_deleted_by_fkey FOREIGN KEY (deleted_by) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: forum_posts forum_posts_imported_author_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_posts
    ADD CONSTRAINT forum_posts_imported_author_id_fkey FOREIGN KEY (imported_author_id) REFERENCES public.forum_imported_authors(id) ON DELETE SET NULL;


--
-- Name: forum_posts forum_posts_thread_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_posts
    ADD CONSTRAINT forum_posts_thread_id_fkey FOREIGN KEY (thread_id) REFERENCES public.forum_threads(id) ON DELETE CASCADE;


--
-- Name: forum_reports forum_reports_post_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_reports
    ADD CONSTRAINT forum_reports_post_id_fkey FOREIGN KEY (post_id) REFERENCES public.forum_posts(id) ON DELETE CASCADE;


--
-- Name: forum_reports forum_reports_reporter_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_reports
    ADD CONSTRAINT forum_reports_reporter_id_fkey FOREIGN KEY (reporter_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: forum_thread_reads forum_thread_reads_thread_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_thread_reads
    ADD CONSTRAINT forum_thread_reads_thread_id_fkey FOREIGN KEY (thread_id) REFERENCES public.forum_threads(id) ON DELETE CASCADE;


--
-- Name: forum_thread_reads forum_thread_reads_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_thread_reads
    ADD CONSTRAINT forum_thread_reads_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: forum_thread_tags forum_thread_tags_tag_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_thread_tags
    ADD CONSTRAINT forum_thread_tags_tag_id_fkey FOREIGN KEY (tag_id) REFERENCES public.forum_tags(id) ON DELETE CASCADE;


--
-- Name: forum_thread_tags forum_thread_tags_thread_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_thread_tags
    ADD CONSTRAINT forum_thread_tags_thread_id_fkey FOREIGN KEY (thread_id) REFERENCES public.forum_threads(id) ON DELETE CASCADE;


--
-- Name: forum_threads forum_threads_author_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_threads
    ADD CONSTRAINT forum_threads_author_id_fkey FOREIGN KEY (author_id) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: forum_threads forum_threads_category_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_threads
    ADD CONSTRAINT forum_threads_category_id_fkey FOREIGN KEY (category_id) REFERENCES public.forum_categories(id) ON DELETE RESTRICT;


--
-- Name: forum_threads forum_threads_imported_author_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_threads
    ADD CONSTRAINT forum_threads_imported_author_id_fkey FOREIGN KEY (imported_author_id) REFERENCES public.forum_imported_authors(id) ON DELETE SET NULL;


--
-- Name: forum_threads forum_threads_last_post_author_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_threads
    ADD CONSTRAINT forum_threads_last_post_author_id_fkey FOREIGN KEY (last_post_author_id) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: forum_threads forum_threads_updated_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.forum_threads
    ADD CONSTRAINT forum_threads_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: friends friends_addressee_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.friends
    ADD CONSTRAINT friends_addressee_id_fkey FOREIGN KEY (addressee_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: friends friends_requester_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.friends
    ADD CONSTRAINT friends_requester_id_fkey FOREIGN KEY (requester_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: gang_affiliation gang_affiliation_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_affiliation
    ADD CONSTRAINT gang_affiliation_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: gang_affiliation gang_affiliation_fighter_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_affiliation
    ADD CONSTRAINT gang_affiliation_fighter_type_id_fkey FOREIGN KEY (fighter_type_id) REFERENCES public.fighter_types(id) ON DELETE CASCADE;


--
-- Name: gang_logs gang_logs_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_logs
    ADD CONSTRAINT gang_logs_gang_id_fkey FOREIGN KEY (gang_id) REFERENCES public.gangs(id) ON DELETE CASCADE;


--
-- Name: gang_origins gang_origins_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_origins
    ADD CONSTRAINT gang_origins_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: gang_origins gang_origins_gang_origin_category_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_origins
    ADD CONSTRAINT gang_origins_gang_origin_category_id_fkey FOREIGN KEY (gang_origin_category_id) REFERENCES public.gang_origin_categories(id) ON DELETE CASCADE;


--
-- Name: gang_rules gang_rules_fighter_effect_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_rules
    ADD CONSTRAINT gang_rules_fighter_effect_type_id_fkey FOREIGN KEY (fighter_effect_type_id) REFERENCES public.fighter_effect_types(id) ON DELETE CASCADE;


--
-- Name: gang_rules gang_rules_gang_origin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_rules
    ADD CONSTRAINT gang_rules_gang_origin_id_fkey FOREIGN KEY (gang_origin_id) REFERENCES public.gang_origins(id) ON DELETE CASCADE;


--
-- Name: gang_rules gang_rules_gang_subtype_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_rules
    ADD CONSTRAINT gang_rules_gang_subtype_id_fkey FOREIGN KEY (gang_subtype_id) REFERENCES public.gang_subtype_types(id) ON DELETE CASCADE;


--
-- Name: gang_rules gang_rules_gang_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_rules
    ADD CONSTRAINT gang_rules_gang_type_id_fkey FOREIGN KEY (gang_type_id) REFERENCES public.gang_types(id) ON DELETE CASCADE;


--
-- Name: gang_skill_set_ranks gang_skill_set_ranks_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_skill_set_ranks
    ADD CONSTRAINT gang_skill_set_ranks_gang_id_fkey FOREIGN KEY (gang_id) REFERENCES public.gangs(id) ON DELETE CASCADE;


--
-- Name: gang_skill_set_ranks gang_skill_set_ranks_skill_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_skill_set_ranks
    ADD CONSTRAINT gang_skill_set_ranks_skill_type_id_fkey FOREIGN KEY (skill_type_id) REFERENCES public.skill_types(id) ON DELETE RESTRICT;


--
-- Name: gang_stash gang_stash_custom_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_stash
    ADD CONSTRAINT gang_stash_custom_equipment_id_fkey FOREIGN KEY (custom_equipment_id) REFERENCES public.custom_equipment(id) ON DELETE SET NULL;


--
-- Name: gang_stash gang_stash_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_stash
    ADD CONSTRAINT gang_stash_equipment_id_fkey FOREIGN KEY (equipment_id) REFERENCES public.equipment(id) ON DELETE CASCADE;


--
-- Name: gang_stash gang_stash_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_stash
    ADD CONSTRAINT gang_stash_gang_id_fkey FOREIGN KEY (gang_id) REFERENCES public.gangs(id) ON DELETE CASCADE;


--
-- Name: gang_subtype_types gang_subtype_types_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_subtype_types
    ADD CONSTRAINT gang_subtype_types_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: gang_tactics_cards gang_tactics_cards_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_tactics_cards
    ADD CONSTRAINT gang_tactics_cards_gang_id_fkey FOREIGN KEY (gang_id) REFERENCES public.gangs(id) ON DELETE CASCADE;


--
-- Name: gang_tactics_cards gang_tactics_cards_tactics_cards_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_tactics_cards
    ADD CONSTRAINT gang_tactics_cards_tactics_cards_id_fkey FOREIGN KEY (tactics_cards_id) REFERENCES public.tactics_cards(id) ON DELETE RESTRICT;


--
-- Name: gang_types gang_types_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_types
    ADD CONSTRAINT gang_types_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: gang_types gang_types_gang_origin_category_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_types
    ADD CONSTRAINT gang_types_gang_origin_category_id_fkey FOREIGN KEY (gang_origin_category_id) REFERENCES public.gang_origin_categories(id) ON DELETE SET NULL;


--
-- Name: gang_types gang_types_parent_gang_type_edition_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_types
    ADD CONSTRAINT gang_types_parent_gang_type_edition_fkey FOREIGN KEY (parent_gang_type_id, edition_id) REFERENCES public.gang_types(id, edition_id) ON UPDATE CASCADE ON DELETE RESTRICT;


--
-- Name: gang_types gang_types_trading_post_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gang_types
    ADD CONSTRAINT gang_types_trading_post_type_id_fkey FOREIGN KEY (trading_post_type_id) REFERENCES public.trading_post_types(id) ON DELETE SET NULL;


--
-- Name: gangs gangs_alliance_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gangs
    ADD CONSTRAINT gangs_alliance_id_fkey FOREIGN KEY (alliance_id) REFERENCES public.alliances(id) ON DELETE SET NULL;


--
-- Name: gangs gangs_custom_gang_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gangs
    ADD CONSTRAINT gangs_custom_gang_type_id_fkey FOREIGN KEY (custom_gang_type_id) REFERENCES public.custom_gang_types(id) ON DELETE CASCADE;


--
-- Name: gangs gangs_gang_affiliation_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gangs
    ADD CONSTRAINT gangs_gang_affiliation_id_fkey FOREIGN KEY (gang_affiliation_id) REFERENCES public.gang_affiliation(id) ON DELETE SET NULL;


--
-- Name: gangs gangs_gang_origin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gangs
    ADD CONSTRAINT gangs_gang_origin_id_fkey FOREIGN KEY (gang_origin_id) REFERENCES public.gang_origins(id) ON DELETE SET NULL;


--
-- Name: gangs gangs_gang_portrait_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gangs
    ADD CONSTRAINT gangs_gang_portrait_id_fkey FOREIGN KEY (gang_portrait_id) REFERENCES public.gang_portraits(id) ON DELETE SET NULL;


--
-- Name: gangs gangs_gang_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gangs
    ADD CONSTRAINT gangs_gang_type_id_fkey FOREIGN KEY (gang_type_id) REFERENCES public.gang_types(id) ON DELETE CASCADE;


--
-- Name: gangs gangs_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.gangs
    ADD CONSTRAINT gangs_user_id_fkey FOREIGN KEY (user_id) REFERENCES public.profiles(id) ON DELETE CASCADE;


--
-- Name: live_battle_fighters live_battle_fighters_fighter_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battle_fighters
    ADD CONSTRAINT live_battle_fighters_fighter_id_fkey FOREIGN KEY (fighter_id) REFERENCES public.fighters(id) ON DELETE CASCADE;


--
-- Name: live_battle_fighters live_battle_fighters_live_battle_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battle_fighters
    ADD CONSTRAINT live_battle_fighters_live_battle_id_fkey FOREIGN KEY (live_battle_id) REFERENCES public.live_battles(id) ON DELETE CASCADE;


--
-- Name: live_battle_fighters live_battle_fighters_loadout_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battle_fighters
    ADD CONSTRAINT live_battle_fighters_loadout_id_fkey FOREIGN KEY (loadout_id) REFERENCES public.fighter_loadouts(id) ON DELETE SET NULL;


--
-- Name: live_battle_fighters live_battle_fighters_participant_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battle_fighters
    ADD CONSTRAINT live_battle_fighters_participant_id_fkey FOREIGN KEY (participant_id) REFERENCES public.live_battle_participants(id) ON DELETE CASCADE;


--
-- Name: live_battle_participants live_battle_participants_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battle_participants
    ADD CONSTRAINT live_battle_participants_gang_id_fkey FOREIGN KEY (gang_id) REFERENCES public.gangs(id) ON DELETE CASCADE;


--
-- Name: live_battle_participants live_battle_participants_live_battle_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battle_participants
    ADD CONSTRAINT live_battle_participants_live_battle_id_fkey FOREIGN KEY (live_battle_id) REFERENCES public.live_battles(id) ON DELETE CASCADE;


--
-- Name: live_battle_participants live_battle_participants_side_job_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battle_participants
    ADD CONSTRAINT live_battle_participants_side_job_id_fkey FOREIGN KEY (side_job_id) REFERENCES public.scenario_table_entries(id) ON DELETE RESTRICT;


--
-- Name: live_battle_participants live_battle_participants_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battle_participants
    ADD CONSTRAINT live_battle_participants_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: live_battles live_battles_campaign_battle_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battles
    ADD CONSTRAINT live_battles_campaign_battle_id_fkey FOREIGN KEY (campaign_battle_id) REFERENCES public.campaign_battles(id) ON DELETE SET NULL;


--
-- Name: live_battles live_battles_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battles
    ADD CONSTRAINT live_battles_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.campaigns(id) ON DELETE SET NULL;


--
-- Name: live_battles live_battles_created_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battles
    ADD CONSTRAINT live_battles_created_by_fkey FOREIGN KEY (created_by) REFERENCES auth.users(id) ON DELETE SET NULL;


--
-- Name: live_battles live_battles_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battles
    ADD CONSTRAINT live_battles_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: live_battles live_battles_winner_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.live_battles
    ADD CONSTRAINT live_battles_winner_gang_id_fkey FOREIGN KEY (winner_gang_id) REFERENCES public.gangs(id) ON DELETE SET NULL;


--
-- Name: notification_sends notification_sends_campaign_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notification_sends
    ADD CONSTRAINT notification_sends_campaign_id_fkey FOREIGN KEY (campaign_id) REFERENCES public.campaigns(id) ON DELETE CASCADE;


--
-- Name: notification_sends notification_sends_sender_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notification_sends
    ADD CONSTRAINT notification_sends_sender_id_fkey FOREIGN KEY (sender_id) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: notifications notifications_receiver_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notifications
    ADD CONSTRAINT notifications_receiver_id_fkey FOREIGN KEY (receiver_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: notifications notifications_send_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notifications
    ADD CONSTRAINT notifications_send_id_fkey FOREIGN KEY (send_id) REFERENCES public.notification_sends(id) ON DELETE SET NULL;


--
-- Name: notifications notifications_sender_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.notifications
    ADD CONSTRAINT notifications_sender_id_fkey FOREIGN KEY (sender_id) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: profiles profiles_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.profiles
    ADD CONSTRAINT profiles_id_fkey FOREIGN KEY (id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: scenario_crew_selection_rules scenario_crew_selection_rules_scenario_table_entry_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scenario_crew_selection_rules
    ADD CONSTRAINT scenario_crew_selection_rules_scenario_table_entry_id_fkey FOREIGN KEY (scenario_table_entry_id) REFERENCES public.scenario_table_entries(id) ON DELETE CASCADE;


--
-- Name: scenario_table_entries scenario_table_entries_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scenario_table_entries
    ADD CONSTRAINT scenario_table_entries_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: scenario_table_entries scenario_table_entries_scenario_table_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scenario_table_entries
    ADD CONSTRAINT scenario_table_entries_scenario_table_id_fkey FOREIGN KEY (scenario_table_id) REFERENCES public.scenario_tables(id) ON DELETE RESTRICT;


--
-- Name: scenario_table_entries scenario_table_entries_table_edition_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scenario_table_entries
    ADD CONSTRAINT scenario_table_entries_table_edition_fkey FOREIGN KEY (scenario_table_id, edition_id) REFERENCES public.scenario_tables(id, edition_id) ON UPDATE CASCADE;


--
-- Name: scenario_tables scenario_tables_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scenario_tables
    ADD CONSTRAINT scenario_tables_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: scenario_tables scenario_tables_gang_type_edition_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scenario_tables
    ADD CONSTRAINT scenario_tables_gang_type_edition_fkey FOREIGN KEY (gang_type_id, edition_id) REFERENCES public.gang_types(id, edition_id) ON UPDATE CASCADE;


--
-- Name: scenario_tables scenario_tables_gang_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scenario_tables
    ADD CONSTRAINT scenario_tables_gang_type_id_fkey FOREIGN KEY (gang_type_id) REFERENCES public.gang_types(id) ON DELETE CASCADE;


--
-- Name: scenarios scenarios_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.scenarios
    ADD CONSTRAINT scenarios_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: skill_access_archetypes skill_access_archetypes_fighter_subtype_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skill_access_archetypes
    ADD CONSTRAINT skill_access_archetypes_fighter_subtype_id_fkey FOREIGN KEY (fighter_subtype_id) REFERENCES public.fighter_subtypes(id) ON DELETE SET NULL;


--
-- Name: skill_types skill_types_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skill_types
    ADD CONSTRAINT skill_types_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: skills skills_gang_origin_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skills
    ADD CONSTRAINT skills_gang_origin_id_fkey FOREIGN KEY (gang_origin_id) REFERENCES public.gang_origins(id) ON DELETE SET NULL;


--
-- Name: skills skills_skill_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.skills
    ADD CONSTRAINT skills_skill_type_id_fkey FOREIGN KEY (skill_type_id) REFERENCES public.skill_types(id) ON DELETE RESTRICT;


--
-- Name: tactics_cards tactics_cards_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tactics_cards
    ADD CONSTRAINT tactics_cards_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: tactics_cards tactics_cards_pack_edition_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tactics_cards
    ADD CONSTRAINT tactics_cards_pack_edition_fkey FOREIGN KEY (tactics_cards_pack_id, edition_id) REFERENCES public.tactics_cards_packs(id, edition_id) ON UPDATE CASCADE;


--
-- Name: tactics_cards_packs tactics_cards_packs_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tactics_cards_packs
    ADD CONSTRAINT tactics_cards_packs_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: tactics_cards_packs tactics_cards_packs_gang_type_edition_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tactics_cards_packs
    ADD CONSTRAINT tactics_cards_packs_gang_type_edition_fkey FOREIGN KEY (gang_type_id, edition_id) REFERENCES public.gang_types(id, edition_id) ON UPDATE CASCADE;


--
-- Name: tactics_cards_packs tactics_cards_packs_gang_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tactics_cards_packs
    ADD CONSTRAINT tactics_cards_packs_gang_type_id_fkey FOREIGN KEY (gang_type_id) REFERENCES public.gang_types(id) ON DELETE CASCADE;


--
-- Name: tactics_cards tactics_cards_tactics_cards_pack_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.tactics_cards
    ADD CONSTRAINT tactics_cards_tactics_cards_pack_id_fkey FOREIGN KEY (tactics_cards_pack_id) REFERENCES public.tactics_cards_packs(id) ON DELETE RESTRICT;


--
-- Name: territories territories_controlled_gang_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.territories
    ADD CONSTRAINT territories_controlled_gang_type_id_fkey FOREIGN KEY (controlled_gang_type_id) REFERENCES public.gang_types(id) ON DELETE SET NULL;


--
-- Name: territories territories_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.territories
    ADD CONSTRAINT territories_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: trading_post_equipment trading_post_equipment_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.trading_post_equipment
    ADD CONSTRAINT trading_post_equipment_equipment_id_fkey FOREIGN KEY (equipment_id) REFERENCES public.equipment(id) ON DELETE CASCADE;


--
-- Name: trading_post_equipment trading_post_equipment_trading_post_type_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.trading_post_equipment
    ADD CONSTRAINT trading_post_equipment_trading_post_type_id_fkey FOREIGN KEY (trading_post_type_id) REFERENCES public.trading_post_types(id) ON DELETE CASCADE;


--
-- Name: trading_post_types trading_post_types_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.trading_post_types
    ADD CONSTRAINT trading_post_types_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: user_guides user_guides_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_guides
    ADD CONSTRAINT user_guides_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE CASCADE;


--
-- Name: user_guides user_guides_updated_by_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_guides
    ADD CONSTRAINT user_guides_updated_by_fkey FOREIGN KEY (updated_by) REFERENCES public.profiles(id) ON DELETE SET NULL;


--
-- Name: user_notification_preferences user_notification_preferences_user_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.user_notification_preferences
    ADD CONSTRAINT user_notification_preferences_user_id_fkey FOREIGN KEY (user_id) REFERENCES auth.users(id) ON DELETE CASCADE;


--
-- Name: vehicle_types vehicle_types_edition_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vehicle_types
    ADD CONSTRAINT vehicle_types_edition_id_fkey FOREIGN KEY (edition_id) REFERENCES public.editions(id) ON DELETE RESTRICT;


--
-- Name: vehicles vehicles_fighter_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vehicles
    ADD CONSTRAINT vehicles_fighter_id_fkey FOREIGN KEY (fighter_id) REFERENCES public.fighters(id) ON DELETE SET NULL;


--
-- Name: vehicles vehicles_gang_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.vehicles
    ADD CONSTRAINT vehicles_gang_id_fkey FOREIGN KEY (gang_id) REFERENCES public.gangs(id) ON DELETE CASCADE;


--
-- Name: weapon_profiles weapon_profiles_equipment_id_fkey; Type: FK CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.weapon_profiles
    ADD CONSTRAINT weapon_profiles_equipment_id_fkey FOREIGN KEY (equipment_id) REFERENCES public.equipment(id) ON DELETE CASCADE;


--
-- Name: campaign_trade_items Admins can delete campaign trade items; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Admins can delete campaign trade items" ON public.campaign_trade_items FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_trades Admins can delete campaign trades; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Admins can delete campaign trades" ON public.campaign_trades FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_trade_items Admins can insert campaign trade items; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Admins can insert campaign trade items" ON public.campaign_trade_items FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_trades Admins can insert campaign trades; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Admins can insert campaign trades" ON public.campaign_trades FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_trade_items Admins can update campaign trade items; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Admins can update campaign trade items" ON public.campaign_trade_items FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_trades Admins can update campaign trades; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Admins can update campaign trades" ON public.campaign_trades FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_gangs Admins, arbitrators, or gang     owners can update campaign_gan; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Admins, arbitrators, or gang
   owners can update campaign_gan" ON public.campaign_gangs FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR ( SELECT private.is_arb(campaign_gangs.campaign_id) AS is_arb) OR (user_id = ( SELECT auth.uid() AS uid)))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR ( SELECT private.is_arb(campaign_gangs.campaign_id) AS is_arb) OR (user_id = ( SELECT auth.uid() AS uid))));


--
-- Name: live_battle_fighters Admins, arbs or own participant can delete fighters; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Admins, arbs or own participant can delete fighters" ON public.live_battle_fighters FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (EXISTS ( SELECT 1
   FROM public.live_battles bs
  WHERE ((bs.id = live_battle_fighters.live_battle_id) AND private.is_arb(bs.campaign_id)))) OR (participant_id IN ( SELECT bsp.id
   FROM public.live_battle_participants bsp
  WHERE (bsp.user_id = ( SELECT auth.uid() AS uid))))));


--
-- Name: live_battle_fighters Admins, arbs or own participant can insert fighters; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Admins, arbs or own participant can insert fighters" ON public.live_battle_fighters FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (EXISTS ( SELECT 1
   FROM public.live_battles bs
  WHERE ((bs.id = live_battle_fighters.live_battle_id) AND private.is_arb(bs.campaign_id)))) OR (participant_id IN ( SELECT bsp.id
   FROM public.live_battle_participants bsp
  WHERE (bsp.user_id = ( SELECT auth.uid() AS uid))))));


--
-- Name: live_battle_fighters Admins, arbs or own participant can update fighters; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Admins, arbs or own participant can update fighters" ON public.live_battle_fighters FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (EXISTS ( SELECT 1
   FROM public.live_battles bs
  WHERE ((bs.id = live_battle_fighters.live_battle_id) AND private.is_arb(bs.campaign_id)))) OR (participant_id IN ( SELECT bsp.id
   FROM public.live_battle_participants bsp
  WHERE (bsp.user_id = ( SELECT auth.uid() AS uid)))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (EXISTS ( SELECT 1
   FROM public.live_battles bs
  WHERE ((bs.id = live_battle_fighters.live_battle_id) AND private.is_arb(bs.campaign_id)))) OR (participant_id IN ( SELECT bsp.id
   FROM public.live_battle_participants bsp
  WHERE (bsp.user_id = ( SELECT auth.uid() AS uid))))));


--
-- Name: live_battles Admins, arbs, creator or participants can delete live battle; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Admins, arbs, creator or participants can delete live battle" ON public.live_battles FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR ( SELECT private.is_arb(live_battles.campaign_id) AS is_arb) OR (created_by = ( SELECT auth.uid() AS uid)) OR (id IN ( SELECT bsp.live_battle_id AS battle_session_id
   FROM public.live_battle_participants bsp
  WHERE (bsp.user_id = ( SELECT auth.uid() AS uid))))));


--
-- Name: live_battles Admins, arbs, creator or participants can update live battle; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Admins, arbs, creator or participants can update live battle" ON public.live_battles FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR ( SELECT private.is_arb(live_battles.campaign_id) AS is_arb) OR (created_by = ( SELECT auth.uid() AS uid)) OR (id IN ( SELECT bsp.live_battle_id AS battle_session_id
   FROM public.live_battle_participants bsp
  WHERE (bsp.user_id = ( SELECT auth.uid() AS uid)))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR ( SELECT private.is_arb(live_battles.campaign_id) AS is_arb) OR (created_by = ( SELECT auth.uid() AS uid)) OR (id IN ( SELECT bsp.live_battle_id AS battle_session_id
   FROM public.live_battle_participants bsp
  WHERE (bsp.user_id = ( SELECT auth.uid() AS uid))))));


--
-- Name: live_battle_participants Admins, arbs, creator or self can delete participants; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Admins, arbs, creator or self can delete participants" ON public.live_battle_participants FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (EXISTS ( SELECT 1
   FROM public.live_battles bs
  WHERE ((bs.id = live_battle_participants.live_battle_id) AND ((bs.created_by = ( SELECT auth.uid() AS uid)) OR private.is_arb(bs.campaign_id))))) OR (user_id = ( SELECT auth.uid() AS uid))));


--
-- Name: live_battle_participants Admins, arbs, creator or self can insert participants; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Admins, arbs, creator or self can insert participants" ON public.live_battle_participants FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (EXISTS ( SELECT 1
   FROM public.live_battles bs
  WHERE ((bs.id = live_battle_participants.live_battle_id) AND ((bs.created_by = ( SELECT auth.uid() AS uid)) OR private.is_arb(bs.campaign_id))))) OR (user_id = ( SELECT auth.uid() AS uid))));


--
-- Name: live_battle_participants Admins, arbs, creator or self can update participants; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Admins, arbs, creator or self can update participants" ON public.live_battle_participants FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (EXISTS ( SELECT 1
   FROM public.live_battles bs
  WHERE ((bs.id = live_battle_participants.live_battle_id) AND ((bs.created_by = ( SELECT auth.uid() AS uid)) OR private.is_arb(bs.campaign_id))))) OR (user_id = ( SELECT auth.uid() AS uid)))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (EXISTS ( SELECT 1
   FROM public.live_battles bs
  WHERE ((bs.id = live_battle_participants.live_battle_id) AND ((bs.created_by = ( SELECT auth.uid() AS uid)) OR private.is_arb(bs.campaign_id))))) OR (user_id = ( SELECT auth.uid() AS uid))));


--
-- Name: custom_collections Allow authenticated users to create custom collections; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to create custom collections" ON public.custom_collections FOR INSERT TO authenticated WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_equipment Allow authenticated users to create custom equipment; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to create custom equipment" ON public.custom_equipment FOR INSERT TO authenticated WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_fighter_type_equipment Allow authenticated users to create custom fighter type equip; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to create custom fighter type equip" ON public.custom_fighter_type_equipment FOR INSERT TO authenticated WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_fighter_types Allow authenticated users to create custom fighter types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to create custom fighter types" ON public.custom_fighter_types FOR INSERT TO authenticated WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_gang_types Allow authenticated users to create custom gang types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to create custom gang types" ON public.custom_gang_types FOR INSERT TO authenticated WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_shared Allow authenticated users to create custom shares; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to create custom shares" ON public.custom_shared FOR INSERT TO authenticated WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_skill_types Allow authenticated users to create custom skill types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to create custom skill types" ON public.custom_skill_types FOR INSERT TO authenticated WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_skills Allow authenticated users to create custom skills; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to create custom skills" ON public.custom_skills FOR INSERT TO authenticated WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_trading_post_availability Allow authenticated users to create custom trading post availab; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to create custom trading post availab" ON public.custom_trading_post_availability FOR INSERT TO authenticated WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_trading_post_equipment Allow authenticated users to create custom trading post equipme; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to create custom trading post equipme" ON public.custom_trading_post_equipment FOR INSERT TO authenticated WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_trading_post_pricing Allow authenticated users to create custom trading post pricing; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to create custom trading post pricing" ON public.custom_trading_post_pricing FOR INSERT TO authenticated WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_trading_posts Allow authenticated users to create custom trading posts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to create custom trading posts" ON public.custom_trading_posts FOR INSERT TO authenticated WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_weapon_profiles Allow authenticated users to create custom weapon profiles; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to create custom weapon profiles" ON public.custom_weapon_profiles FOR INSERT TO authenticated WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: campaign_battles Allow authenticated users to view campaign battles; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view campaign battles" ON public.campaign_battles FOR SELECT TO authenticated USING (true);


--
-- Name: campaign_gangs Allow authenticated users to view campaign gangs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view campaign gangs" ON public.campaign_gangs FOR SELECT TO authenticated USING (true);


--
-- Name: campaign_members Allow authenticated users to view campaign members; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view campaign members" ON public.campaign_members FOR SELECT TO authenticated USING (true);


--
-- Name: campaign_portraits Allow authenticated users to view campaign portraits; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view campaign portraits" ON public.campaign_portraits FOR SELECT TO authenticated USING (true);


--
-- Name: campaign_territories Allow authenticated users to view campaign territories; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view campaign territories" ON public.campaign_territories FOR SELECT TO authenticated USING (true);


--
-- Name: campaign_triumphs Allow authenticated users to view campaign_triumphs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view campaign_triumphs" ON public.campaign_triumphs FOR SELECT TO authenticated USING (true);


--
-- Name: campaign_types Allow authenticated users to view campaign_types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view campaign_types" ON public.campaign_types FOR SELECT TO authenticated USING (true);


--
-- Name: campaigns Allow authenticated users to view campaigns; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view campaigns" ON public.campaigns FOR SELECT TO authenticated USING (true);


--
-- Name: count_limits Allow authenticated users to view count_limits; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view count_limits" ON public.count_limits FOR SELECT TO authenticated USING (true);


--
-- Name: custom_collections Allow authenticated users to view custom collections; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view custom collections" ON public.custom_collections FOR SELECT TO authenticated USING (true);


--
-- Name: custom_equipment Allow authenticated users to view custom equipment; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view custom equipment" ON public.custom_equipment FOR SELECT TO authenticated USING (true);


--
-- Name: custom_fighter_type_equipment Allow authenticated users to view custom fighter type equip; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view custom fighter type equip" ON public.custom_fighter_type_equipment FOR SELECT TO authenticated USING (true);


--
-- Name: custom_fighter_types Allow authenticated users to view custom fighter types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view custom fighter types" ON public.custom_fighter_types FOR SELECT TO authenticated USING (true);


--
-- Name: custom_gang_types Allow authenticated users to view custom gang types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view custom gang types" ON public.custom_gang_types FOR SELECT TO authenticated USING (true);


--
-- Name: custom_shared Allow authenticated users to view custom shares; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view custom shares" ON public.custom_shared FOR SELECT TO authenticated USING (true);


--
-- Name: custom_skill_types Allow authenticated users to view custom skill types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view custom skill types" ON public.custom_skill_types FOR SELECT TO authenticated USING (true);


--
-- Name: custom_skills Allow authenticated users to view custom skills; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view custom skills" ON public.custom_skills FOR SELECT TO authenticated USING (true);


--
-- Name: custom_trading_post_availability Allow authenticated users to view custom trading post availabil; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view custom trading post availabil" ON public.custom_trading_post_availability FOR SELECT TO authenticated USING (true);


--
-- Name: custom_trading_post_equipment Allow authenticated users to view custom trading post equipment; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view custom trading post equipment" ON public.custom_trading_post_equipment FOR SELECT TO authenticated USING (true);


--
-- Name: custom_trading_post_pricing Allow authenticated users to view custom trading post pricing; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view custom trading post pricing" ON public.custom_trading_post_pricing FOR SELECT TO authenticated USING (true);


--
-- Name: custom_trading_posts Allow authenticated users to view custom trading posts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view custom trading posts" ON public.custom_trading_posts FOR SELECT TO authenticated USING (true);


--
-- Name: custom_weapon_profiles Allow authenticated users to view custom weapon profiles; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view custom weapon profiles" ON public.custom_weapon_profiles FOR SELECT TO authenticated USING (true);


--
-- Name: editions Allow authenticated users to view editions; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view editions" ON public.editions FOR SELECT TO authenticated USING (true);


--
-- Name: equipment_discounts Allow authenticated users to view equipment_discounts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view equipment_discounts" ON public.equipment_discounts FOR SELECT TO authenticated USING (true);


--
-- Name: equipment_availability Allow authenticated users to view equipment_rarity; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view equipment_rarity" ON public.equipment_availability FOR SELECT TO authenticated USING (true);


--
-- Name: exotic_beasts Allow authenticated users to view exotic_beasts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view exotic_beasts" ON public.exotic_beasts FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_effect_modifiers Allow authenticated users to view fighter effect modifiers; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter effect modifiers" ON public.fighter_effect_modifiers FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_effects Allow authenticated users to view fighter effects; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter effects" ON public.fighter_effects FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_exotic_beasts Allow authenticated users to view fighter exotic beasts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter exotic beasts" ON public.fighter_exotic_beasts FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_ooa_records Allow authenticated users to view fighter ooa records; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter ooa records" ON public.fighter_ooa_records FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_skill_access_override Allow authenticated users to view fighter skill access override; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter skill access override" ON public.fighter_skill_access_override FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_skills Allow authenticated users to view fighter skills; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter skills" ON public.fighter_skills FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_effect_categories Allow authenticated users to view fighter_effect_categories; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter_effect_categories" ON public.fighter_effect_categories FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_effect_type_modifiers Allow authenticated users to view fighter_effect_type_modifiers; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter_effect_type_modifiers" ON public.fighter_effect_type_modifiers FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_effect_types Allow authenticated users to view fighter_effect_types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter_effect_types" ON public.fighter_effect_types FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_equipment Allow authenticated users to view fighter_equipment; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter_equipment" ON public.fighter_equipment FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_gang_legacy Allow authenticated users to view fighter_gang_legacy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter_gang_legacy" ON public.fighter_gang_legacy FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_injuries Allow authenticated users to view fighter_injuries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter_injuries" ON public.fighter_injuries FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_loadouts Allow authenticated users to view fighter_loadouts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter_loadouts" ON public.fighter_loadouts FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_specialisations Allow authenticated users to view fighter_specialisations; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter_specialisations" ON public.fighter_specialisations FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_type_availability Allow authenticated users to view fighter_type_availability; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter_type_availability" ON public.fighter_type_availability FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_type_equipment Allow authenticated users to view fighter_type_equipment; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter_type_equipment" ON public.fighter_type_equipment FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_type_gang_cost Allow authenticated users to view fighter_type_gang_cost; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter_type_gang_cost" ON public.fighter_type_gang_cost FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_type_gang_legacies Allow authenticated users to view fighter_type_gang_lineage; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter_type_gang_lineage" ON public.fighter_type_gang_legacies FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_type_skill_access Allow authenticated users to view fighter_type_skill_access; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter_type_skill_access" ON public.fighter_type_skill_access FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_types Allow authenticated users to view fighter_types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighter_types" ON public.fighter_types FOR SELECT TO authenticated USING (true);


--
-- Name: fighters Allow authenticated users to view fighters; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view fighters" ON public.fighters FOR SELECT TO authenticated USING (true);


--
-- Name: gang_portraits Allow authenticated users to view gang portraits; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view gang portraits" ON public.gang_portraits FOR SELECT TO authenticated USING (true);


--
-- Name: gang_skill_set_ranks Allow authenticated users to view gang skill set ranks; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view gang skill set ranks" ON public.gang_skill_set_ranks FOR SELECT TO authenticated USING (true);


--
-- Name: gang_tactics_cards Allow authenticated users to view gang tactic cards; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view gang tactic cards" ON public.gang_tactics_cards FOR SELECT TO authenticated USING (true);


--
-- Name: gang_affiliation Allow authenticated users to view gang_affiliation; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view gang_affiliation" ON public.gang_affiliation FOR SELECT TO authenticated USING (true);


--
-- Name: gang_origin_categories Allow authenticated users to view gang_origin_categories; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view gang_origin_categories" ON public.gang_origin_categories FOR SELECT TO authenticated USING (true);


--
-- Name: gang_origins Allow authenticated users to view gang_origins; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view gang_origins" ON public.gang_origins FOR SELECT TO authenticated USING (true);


--
-- Name: gang_rules Allow authenticated users to view gang_rules; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view gang_rules" ON public.gang_rules FOR SELECT TO authenticated USING (true);


--
-- Name: gang_stash Allow authenticated users to view gang_stash; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view gang_stash" ON public.gang_stash FOR SELECT TO authenticated USING (true);


--
-- Name: gang_subtype_types Allow authenticated users to view gang_subtype_types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view gang_subtype_types" ON public.gang_subtype_types FOR SELECT TO authenticated USING (true);


--
-- Name: gang_types Allow authenticated users to view gang_types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view gang_types" ON public.gang_types FOR SELECT TO authenticated USING (true);


--
-- Name: gangs Allow authenticated users to view gangs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view gangs" ON public.gangs FOR SELECT TO authenticated USING (true);


--
-- Name: live_battle_fighters Allow authenticated users to view live battle fighters; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view live battle fighters" ON public.live_battle_fighters FOR SELECT TO authenticated USING (true);


--
-- Name: live_battle_participants Allow authenticated users to view live battle participants; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view live battle participants" ON public.live_battle_participants FOR SELECT TO authenticated USING (true);


--
-- Name: live_battles Allow authenticated users to view live battles; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view live battles" ON public.live_battles FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_loadout_equipment Allow authenticated users to view loadout equipment; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view loadout equipment" ON public.fighter_loadout_equipment FOR SELECT TO authenticated USING (true);


--
-- Name: scenario_crew_selection_rules Allow authenticated users to view scenario crew selection rules; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view scenario crew selection rules" ON public.scenario_crew_selection_rules FOR SELECT TO authenticated USING (true);


--
-- Name: scenario_table_entries Allow authenticated users to view scenario table entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view scenario table entries" ON public.scenario_table_entries FOR SELECT TO authenticated USING (true);


--
-- Name: scenario_tables Allow authenticated users to view scenario tables; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view scenario tables" ON public.scenario_tables FOR SELECT TO authenticated USING (true);


--
-- Name: scenarios Allow authenticated users to view scenarios; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view scenarios" ON public.scenarios FOR SELECT TO authenticated USING (true);


--
-- Name: skill_access_archetypes Allow authenticated users to view skill_access_archetypes; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view skill_access_archetypes" ON public.skill_access_archetypes FOR SELECT TO authenticated USING (true);


--
-- Name: skill_types Allow authenticated users to view skill_types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view skill_types" ON public.skill_types FOR SELECT TO authenticated USING (true);


--
-- Name: skills Allow authenticated users to view skills; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view skills" ON public.skills FOR SELECT TO authenticated USING (true);


--
-- Name: tactics_cards_packs Allow authenticated users to view tactic card packs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view tactic card packs" ON public.tactics_cards_packs FOR SELECT TO authenticated USING (true);


--
-- Name: tactics_cards Allow authenticated users to view tactic cards; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view tactic cards" ON public.tactics_cards FOR SELECT TO authenticated USING (true);


--
-- Name: territories Allow authenticated users to view territories; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view territories" ON public.territories FOR SELECT TO authenticated USING (true);


--
-- Name: trading_post_equipment Allow authenticated users to view trading_post_equipment; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view trading_post_equipment" ON public.trading_post_equipment FOR SELECT TO authenticated USING (true);


--
-- Name: trading_post_types Allow authenticated users to view trading_post_types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view trading_post_types" ON public.trading_post_types FOR SELECT TO authenticated USING (true);


--
-- Name: vehicle_types Allow authenticated users to view vehicle_types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view vehicle_types" ON public.vehicle_types FOR SELECT TO authenticated USING (true);


--
-- Name: weapon_profiles Allow authenticated users to view weapon_profiles; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow authenticated users to view weapon_profiles" ON public.weapon_profiles FOR SELECT TO authenticated USING (true);


--
-- Name: campaign_territories Allow campaign members to update territories; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Allow campaign members to update territories" ON public.campaign_territories FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE (cm.user_id = ( SELECT auth.uid() AS uid)))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE (cm.user_id = ( SELECT auth.uid() AS uid))))));


--
-- Name: forum_imported_authors Anyone can read imported authors; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Anyone can read imported authors" ON public.forum_imported_authors FOR SELECT USING (true);


--
-- Name: campaign_allegiances Anyone can view campaign allegiances; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Anyone can view campaign allegiances" ON public.campaign_allegiances FOR SELECT USING (true);


--
-- Name: campaign_gang_resources Anyone can view campaign gang resources; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Anyone can view campaign gang resources" ON public.campaign_gang_resources FOR SELECT TO authenticated USING (true);


--
-- Name: campaign_resources Anyone can view campaign resources; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Anyone can view campaign resources" ON public.campaign_resources FOR SELECT TO authenticated USING (true);


--
-- Name: campaign_type_allegiances Anyone can view campaign type allegiances; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Anyone can view campaign type allegiances" ON public.campaign_type_allegiances FOR SELECT USING (true);


--
-- Name: campaign_type_resources Anyone can view campaign type resources; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Anyone can view campaign type resources" ON public.campaign_type_resources FOR SELECT TO authenticated USING (true);


--
-- Name: forum_poll_votes App server can count poll votes; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "App server can count poll votes" ON public.forum_poll_votes FOR SELECT TO app_server USING (true);


--
-- Name: campaign_trade_items App server can view campaign trade items; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "App server can view campaign trade items" ON public.campaign_trade_items FOR SELECT TO app_server USING (true);


--
-- Name: campaign_trades App server can view campaign trades; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "App server can view campaign trades" ON public.campaign_trades FOR SELECT TO app_server USING (true);


--
-- Name: live_battles Authenticated users can create live battles; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Authenticated users can create live battles" ON public.live_battles FOR INSERT TO authenticated WITH CHECK ((private.is_admin() OR private.is_arb(campaign_id) OR (created_by = auth.uid())));


--
-- Name: forum_article_submissions Authors and moderators can update submissions; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Authors and moderators can update submissions" ON public.forum_article_submissions FOR UPDATE TO authenticated USING ((( SELECT private.is_forum_moderator() AS is_forum_moderator) OR (EXISTS ( SELECT 1
   FROM public.forum_threads t
  WHERE ((t.id = forum_article_submissions.thread_id) AND (t.author_id = ( SELECT auth.uid() AS uid)))))));


--
-- Name: forum_threads Authors and moderators can update threads; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Authors and moderators can update threads" ON public.forum_threads FOR UPDATE TO authenticated USING (((author_id = ( SELECT auth.uid() AS uid)) OR ( SELECT private.is_forum_moderator() AS is_forum_moderator))) WITH CHECK (((author_id = ( SELECT auth.uid() AS uid)) OR ( SELECT private.is_forum_moderator() AS is_forum_moderator)));


--
-- Name: forum_article_submissions Authors and moderators can view submissions; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Authors and moderators can view submissions" ON public.forum_article_submissions FOR SELECT TO authenticated USING ((( SELECT private.is_forum_moderator() AS is_forum_moderator) OR (EXISTS ( SELECT 1
   FROM public.forum_threads t
  WHERE ((t.id = forum_article_submissions.thread_id) AND (t.author_id = ( SELECT auth.uid() AS uid)))))));


--
-- Name: forum_posts Authors can edit their posts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Authors can edit their posts" ON public.forum_posts FOR UPDATE TO authenticated USING ((author_id = ( SELECT auth.uid() AS uid))) WITH CHECK (((author_id = ( SELECT auth.uid() AS uid)) AND (deleted_at IS NULL)));


--
-- Name: forum_article_submissions Authors can submit their threads; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Authors can submit their threads" ON public.forum_article_submissions FOR INSERT TO authenticated WITH CHECK ((EXISTS ( SELECT 1
   FROM public.forum_threads t
  WHERE ((t.id = forum_article_submissions.thread_id) AND (t.author_id = ( SELECT auth.uid() AS uid))))));


--
-- Name: campaign_battles Battle participants or campaign admins can delete battles; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Battle participants or campaign admins can delete battles" ON public.campaign_battles FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR ( SELECT private.is_arb(campaign_battles.campaign_id) AS is_arb) OR (EXISTS ( SELECT 1
   FROM (jsonb_array_elements(((campaign_battles.participants #>> '{}'::text[]))::jsonb) p(value)
     JOIN public.gangs g ON ((g.id = ((p.value ->> 'gang_id'::text))::uuid)))
  WHERE (g.user_id = ( SELECT auth.uid() AS uid))))));


--
-- Name: campaign_battles Battle participants or campaign admins can update battles; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Battle participants or campaign admins can update battles" ON public.campaign_battles FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR ( SELECT private.is_arb(campaign_battles.campaign_id) AS is_arb) OR (EXISTS ( SELECT 1
   FROM (jsonb_array_elements(((campaign_battles.participants #>> '{}'::text[]))::jsonb) p(value)
     JOIN public.gangs g ON ((g.id = ((p.value ->> 'gang_id'::text))::uuid)))
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR ( SELECT private.is_arb(campaign_battles.campaign_id) AS is_arb) OR (EXISTS ( SELECT 1
   FROM (jsonb_array_elements(((campaign_battles.participants #>> '{}'::text[]))::jsonb) p(value)
     JOIN public.gangs g ON ((g.id = ((p.value ->> 'gang_id'::text))::uuid)))
  WHERE (g.user_id = ( SELECT auth.uid() AS uid))))));


--
-- Name: campaign_members Campaign OWNER/ARBITRATOR or system admin can delete members, m; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Campaign OWNER/ARBITRATOR or system admin can delete members, m" ON public.campaign_members FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR (campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['ARBITRATOR'::text, 'OWNER'::text])))))));


--
-- Name: campaign_map_objects Campaign map objects are viewable by everyone; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Campaign map objects are viewable by everyone" ON public.campaign_map_objects FOR SELECT USING (true);


--
-- Name: campaign_maps Campaign maps are viewable by everyone; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Campaign maps are viewable by everyone" ON public.campaign_maps FOR SELECT USING (true);


--
-- Name: campaign_gangs Campaign members can delete gangs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Campaign members can delete gangs" ON public.campaign_gangs FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR ( SELECT private.is_arb(campaign_gangs.campaign_id) AS is_arb) OR ((campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = 'MEMBER'::text)))) AND (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))))));


--
-- Name: campaign_battles Campaign members can insert battle logs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Campaign members can insert battle logs" ON public.campaign_battles FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR ( SELECT private.is_arb(campaign_battles.campaign_id) AS is_arb) OR (campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = 'MEMBER'::text))))));


--
-- Name: campaign_gangs Campaign members can insert gangs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Campaign members can insert gangs" ON public.campaign_gangs FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR ( SELECT private.is_arb(campaign_gangs.campaign_id) AS is_arb) OR ((campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = 'MEMBER'::text)))) AND (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))))));


--
-- Name: campaign_allegiances Campaign owners and arbitrators can delete campaign allegiances; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Campaign owners and arbitrators can delete campaign allegiances" ON public.campaign_allegiances FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['OWNER'::text, 'ARBITRATOR'::text])))))));


--
-- Name: campaign_resources Campaign owners and arbitrators can delete campaign resources; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Campaign owners and arbitrators can delete campaign resources" ON public.campaign_resources FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['OWNER'::text, 'ARBITRATOR'::text])))))));


--
-- Name: campaign_allegiances Campaign owners and arbitrators can insert campaign allegiances; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Campaign owners and arbitrators can insert campaign allegiances" ON public.campaign_allegiances FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['OWNER'::text, 'ARBITRATOR'::text])))))));


--
-- Name: campaign_resources Campaign owners and arbitrators can insert campaign resources; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Campaign owners and arbitrators can insert campaign resources" ON public.campaign_resources FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['OWNER'::text, 'ARBITRATOR'::text])))))));


--
-- Name: campaign_allegiances Campaign owners and arbitrators can update campaign allegiances; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Campaign owners and arbitrators can update campaign allegiances" ON public.campaign_allegiances FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['OWNER'::text, 'ARBITRATOR'::text]))))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['OWNER'::text, 'ARBITRATOR'::text])))))));


--
-- Name: campaign_resources Campaign owners and arbitrators can update campaign resources; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Campaign owners and arbitrators can update campaign resources" ON public.campaign_resources FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['OWNER'::text, 'ARBITRATOR'::text]))))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['OWNER'::text, 'ARBITRATOR'::text])))))));


--
-- Name: editions Editions are viewable by everyone; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Editions are viewable by everyone" ON public.editions FOR SELECT USING (true);


--
-- Name: fighter_exotic_beasts Fighter owner, admin or arb can create exotic beasts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Fighter owner, admin or arb can create exotic beasts" ON public.fighter_exotic_beasts FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (COALESCE(fighter_owner_id, fighter_pet_id) IN ( SELECT f.id
   FROM public.fighters f
  WHERE (f.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM (public.fighters f
     JOIN public.campaign_gangs cg ON ((cg.gang_id = f.gang_id)))
  WHERE ((f.id = COALESCE(fighter_exotic_beasts.fighter_owner_id, fighter_exotic_beasts.fighter_pet_id)) AND (cg.status = 'ACCEPTED'::text) AND ( SELECT private.is_arb(cg.campaign_id) AS is_arb))))));


--
-- Name: fighter_exotic_beasts Fighter owner, admin or arb can delete exotic beasts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Fighter owner, admin or arb can delete exotic beasts" ON public.fighter_exotic_beasts FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (fighter_owner_id IN ( SELECT f.id
   FROM public.fighters f
  WHERE (f.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM (public.fighters f
     JOIN public.campaign_gangs cg ON ((cg.gang_id = f.gang_id)))
  WHERE ((f.id = fighter_exotic_beasts.fighter_owner_id) AND (cg.status = 'ACCEPTED'::text) AND ( SELECT private.is_arb(cg.campaign_id) AS is_arb))))));


--
-- Name: fighter_exotic_beasts Fighter owner, admin or arb can update exotic beasts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Fighter owner, admin or arb can update exotic beasts" ON public.fighter_exotic_beasts FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (fighter_owner_id IN ( SELECT f.id
   FROM public.fighters f
  WHERE (f.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM (public.fighters f
     JOIN public.campaign_gangs cg ON ((cg.gang_id = f.gang_id)))
  WHERE ((f.id = fighter_exotic_beasts.fighter_owner_id) AND (cg.status = 'ACCEPTED'::text) AND ( SELECT private.is_arb(cg.campaign_id) AS is_arb)))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (fighter_owner_id IN ( SELECT f.id
   FROM public.fighters f
  WHERE (f.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM (public.fighters f
     JOIN public.campaign_gangs cg ON ((cg.gang_id = f.gang_id)))
  WHERE ((f.id = fighter_exotic_beasts.fighter_owner_id) AND (cg.status = 'ACCEPTED'::text) AND ( SELECT private.is_arb(cg.campaign_id) AS is_arb))))));


--
-- Name: forum_categories Forum categories are viewable by everyone; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Forum categories are viewable by everyone" ON public.forum_categories FOR SELECT USING (true);


--
-- Name: forum_posts Forum posts are viewable by everyone; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Forum posts are viewable by everyone" ON public.forum_posts FOR SELECT USING (true);


--
-- Name: forum_tags Forum tags are viewable by everyone; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Forum tags are viewable by everyone" ON public.forum_tags FOR SELECT USING (true);


--
-- Name: forum_thread_tags Forum thread tags are viewable by everyone; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Forum thread tags are viewable by everyone" ON public.forum_thread_tags FOR SELECT USING (true);


--
-- Name: forum_threads Forum threads are viewable by everyone; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Forum threads are viewable by everyone" ON public.forum_threads FOR SELECT USING (true);


--
-- Name: fighter_ooa_records Gang owner, admin or arb can delete fighter ooa records; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Gang owner, admin or arb can delete fighter ooa records" ON public.fighter_ooa_records FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (causing_gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(causing_gang_id)));


--
-- Name: fighter_ooa_records Gang owner, admin or arb can insert fighter ooa records; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Gang owner, admin or arb can insert fighter ooa records" ON public.fighter_ooa_records FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (causing_gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(causing_gang_id)));


--
-- Name: fighter_ooa_records Gang owner, admin or arb can update fighter ooa records; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Gang owner, admin or arb can update fighter ooa records" ON public.fighter_ooa_records FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (causing_gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(causing_gang_id))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (causing_gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(causing_gang_id)));


--
-- Name: campaign_gang_resources Gang owners and campaign managers can delete campaign gang reso; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Gang owners and campaign managers can delete campaign gang reso" ON public.campaign_gang_resources FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (campaign_gang_id IN ( SELECT cg.id
   FROM (public.campaign_gangs cg
     JOIN public.gangs g ON ((cg.gang_id = g.id)))
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR (campaign_gang_id IN ( SELECT cg.id
   FROM (public.campaign_gangs cg
     JOIN public.campaign_members cm ON ((cm.campaign_id = cg.campaign_id)))
  WHERE ((cg.status = 'ACCEPTED'::text) AND (cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['OWNER'::text, 'ARBITRATOR'::text])))))));


--
-- Name: campaign_gang_resources Gang owners and campaign managers can insert campaign gang reso; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Gang owners and campaign managers can insert campaign gang reso" ON public.campaign_gang_resources FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (campaign_gang_id IN ( SELECT cg.id
   FROM (public.campaign_gangs cg
     JOIN public.gangs g ON ((cg.gang_id = g.id)))
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR (campaign_gang_id IN ( SELECT cg.id
   FROM (public.campaign_gangs cg
     JOIN public.campaign_members cm ON ((cm.campaign_id = cg.campaign_id)))
  WHERE ((cg.status = 'ACCEPTED'::text) AND (cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['OWNER'::text, 'ARBITRATOR'::text])))))));


--
-- Name: campaign_gang_resources Gang owners and campaign managers can update campaign gang reso; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Gang owners and campaign managers can update campaign gang reso" ON public.campaign_gang_resources FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (campaign_gang_id IN ( SELECT cg.id
   FROM (public.campaign_gangs cg
     JOIN public.gangs g ON ((cg.gang_id = g.id)))
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR (campaign_gang_id IN ( SELECT cg.id
   FROM (public.campaign_gangs cg
     JOIN public.campaign_members cm ON ((cm.campaign_id = cg.campaign_id)))
  WHERE ((cg.status = 'ACCEPTED'::text) AND (cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['OWNER'::text, 'ARBITRATOR'::text]))))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (campaign_gang_id IN ( SELECT cg.id
   FROM (public.campaign_gangs cg
     JOIN public.gangs g ON ((cg.gang_id = g.id)))
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR (campaign_gang_id IN ( SELECT cg.id
   FROM (public.campaign_gangs cg
     JOIN public.campaign_members cm ON ((cm.campaign_id = cg.campaign_id)))
  WHERE ((cg.status = 'ACCEPTED'::text) AND (cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['OWNER'::text, 'ARBITRATOR'::text])))))));


--
-- Name: fighters Gang owners, admins, or arbitrators can create fighters; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Gang owners, admins, or arbitrators can create fighters" ON public.fighters FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(gang_id)));


--
-- Name: campaign_trade_items Members, arbs or admin can view trade items; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Members, arbs or admin can view trade items" ON public.campaign_trade_items FOR SELECT TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (EXISTS ( SELECT 1
   FROM (public.campaign_trades t
     JOIN public.campaign_members cm ON ((cm.campaign_id = t.campaign_id)))
  WHERE ((t.id = campaign_trade_items.trade_id) AND (cm.user_id = ( SELECT auth.uid() AS uid))))) OR ( SELECT private.is_arb(( SELECT t.campaign_id
           FROM public.campaign_trades t
          WHERE (t.id = campaign_trade_items.trade_id))) AS is_arb)));


--
-- Name: campaign_trades Members, arbs or admin can view trades; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Members, arbs or admin can view trades" ON public.campaign_trades FOR SELECT TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (EXISTS ( SELECT 1
   FROM public.campaign_members cm
  WHERE ((cm.campaign_id = campaign_trades.campaign_id) AND (cm.user_id = ( SELECT auth.uid() AS uid))))) OR ( SELECT private.is_arb(campaign_trades.campaign_id) AS is_arb)));


--
-- Name: forum_threads Moderators can delete threads; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Moderators can delete threads" ON public.forum_threads FOR DELETE TO authenticated USING (( SELECT private.is_forum_moderator() AS is_forum_moderator));


--
-- Name: forum_reports Moderators can dismiss reports; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Moderators can dismiss reports" ON public.forum_reports FOR DELETE TO authenticated USING (( SELECT private.is_forum_moderator() AS is_forum_moderator));


--
-- Name: forum_posts Moderators can edit and remove posts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Moderators can edit and remove posts" ON public.forum_posts FOR UPDATE TO authenticated USING (( SELECT private.is_forum_moderator() AS is_forum_moderator)) WITH CHECK (( SELECT private.is_forum_moderator() AS is_forum_moderator));


--
-- Name: forum_post_revisions Moderators can view post revisions; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Moderators can view post revisions" ON public.forum_post_revisions FOR SELECT TO authenticated USING (( SELECT private.is_forum_moderator() AS is_forum_moderator));


--
-- Name: forum_reports Moderators can view reports; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Moderators can view reports" ON public.forum_reports FOR SELECT TO authenticated USING (( SELECT private.is_forum_moderator() AS is_forum_moderator));


--
-- Name: campaign_portraits Only admin can create campaign portraits; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create campaign portraits" ON public.campaign_portraits FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_triumphs Only admin can create campaign_triumphs entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create campaign_triumphs entries" ON public.campaign_triumphs FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_types Only admin can create campaign_types entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create campaign_types entries" ON public.campaign_types FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: editions Only admin can create editions entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create editions entries" ON public.editions FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: equipment_discounts Only admin can create equipment_discounts entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create equipment_discounts entries" ON public.equipment_discounts FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: equipment_availability Only admin can create equipment_rarity entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create equipment_rarity entries" ON public.equipment_availability FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: exotic_beasts Only admin can create exotic_beasts entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create exotic_beasts entries" ON public.exotic_beasts FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_effect_type_modifiers Only admin can create fighter_effect_type_modifiers entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create fighter_effect_type_modifiers entries" ON public.fighter_effect_type_modifiers FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_effect_types Only admin can create fighter_effect_types entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create fighter_effect_types entries" ON public.fighter_effect_types FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_specialisations Only admin can create fighter_specialisations entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create fighter_specialisations entries" ON public.fighter_specialisations FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_type_gang_cost Only admin can create fighter_type_gang_cost entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create fighter_type_gang_cost entries" ON public.fighter_type_gang_cost FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_portraits Only admin can create gang portraits; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create gang portraits" ON public.gang_portraits FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_types Only admin can create gang_types entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create gang_types entries" ON public.gang_types FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: scenario_crew_selection_rules Only admin can create scenario crew selection rules; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create scenario crew selection rules" ON public.scenario_crew_selection_rules FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: scenario_table_entries Only admin can create scenario table entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create scenario table entries" ON public.scenario_table_entries FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: scenario_tables Only admin can create scenario tables; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create scenario tables" ON public.scenario_tables FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: scenarios Only admin can create scenarios entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create scenarios entries" ON public.scenarios FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: skill_types Only admin can create skill_types entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create skill_types entries" ON public.skill_types FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: skills Only admin can create skills entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create skills entries" ON public.skills FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: tactics_cards_packs Only admin can create tactic card packs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create tactic card packs" ON public.tactics_cards_packs FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: tactics_cards Only admin can create tactic cards; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create tactic cards" ON public.tactics_cards FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: territories Only admin can create territories entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create territories entries" ON public.territories FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: trading_post_equipment Only admin can create trading_post_equipment entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create trading_post_equipment entries" ON public.trading_post_equipment FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: trading_post_types Only admin can create trading_post_types entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can create trading_post_types entries" ON public.trading_post_types FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_portraits Only admin can delete campaign portraits; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete campaign portraits" ON public.campaign_portraits FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_triumphs Only admin can delete campaign_triumphs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete campaign_triumphs" ON public.campaign_triumphs FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_types Only admin can delete campaign_types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete campaign_types" ON public.campaign_types FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: editions Only admin can delete editions; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete editions" ON public.editions FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: equipment_discounts Only admin can delete equipment_discounts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete equipment_discounts" ON public.equipment_discounts FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: equipment_availability Only admin can delete equipment_rarity; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete equipment_rarity" ON public.equipment_availability FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: exotic_beasts Only admin can delete exotic_beasts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete exotic_beasts" ON public.exotic_beasts FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_effect_categories Only admin can delete fighter_effect_categories; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete fighter_effect_categories" ON public.fighter_effect_categories FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_effect_type_modifiers Only admin can delete fighter_effect_type_modifiers; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete fighter_effect_type_modifiers" ON public.fighter_effect_type_modifiers FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_effect_types Only admin can delete fighter_effect_types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete fighter_effect_types" ON public.fighter_effect_types FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_specialisations Only admin can delete fighter_specialisations; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete fighter_specialisations" ON public.fighter_specialisations FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_type_gang_cost Only admin can delete fighter_type_gang_cost; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete fighter_type_gang_cost" ON public.fighter_type_gang_cost FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_portraits Only admin can delete gang portraits; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete gang portraits" ON public.gang_portraits FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_origin_categories Only admin can delete gang_origin_categories; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete gang_origin_categories" ON public.gang_origin_categories FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_origins Only admin can delete gang_origins; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete gang_origins" ON public.gang_origins FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_types Only admin can delete gang_types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete gang_types" ON public.gang_types FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: scenario_crew_selection_rules Only admin can delete scenario crew selection rules; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete scenario crew selection rules" ON public.scenario_crew_selection_rules FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: scenario_table_entries Only admin can delete scenario table entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete scenario table entries" ON public.scenario_table_entries FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: scenario_tables Only admin can delete scenario tables; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete scenario tables" ON public.scenario_tables FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: scenarios Only admin can delete scenarios; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete scenarios" ON public.scenarios FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: skill_types Only admin can delete skill_types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete skill_types" ON public.skill_types FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: skills Only admin can delete skills; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete skills" ON public.skills FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: tactics_cards_packs Only admin can delete tactic card packs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete tactic card packs" ON public.tactics_cards_packs FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: tactics_cards Only admin can delete tactic cards; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete tactic cards" ON public.tactics_cards FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: territories Only admin can delete territories; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete territories" ON public.territories FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: trading_post_equipment Only admin can delete trading_post_equipment; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete trading_post_equipment" ON public.trading_post_equipment FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: trading_post_types Only admin can delete trading_post_types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can delete trading_post_types" ON public.trading_post_types FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_effect_categories Only admin can insert fighter_effect_categories; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can insert fighter_effect_categories" ON public.fighter_effect_categories FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_origin_categories Only admin can insert gang_origin_categories; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can insert gang_origin_categories" ON public.gang_origin_categories FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_origins Only admin can insert gang_origins; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can insert gang_origins" ON public.gang_origins FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_portraits Only admin can update campaign portraits; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update campaign portraits" ON public.campaign_portraits FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_triumphs Only admin can update campaign_triumphs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update campaign_triumphs" ON public.campaign_triumphs FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_types Only admin can update campaign_types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update campaign_types" ON public.campaign_types FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: editions Only admin can update editions; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update editions" ON public.editions FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: equipment_discounts Only admin can update equipment_discounts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update equipment_discounts" ON public.equipment_discounts FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: equipment_availability Only admin can update equipment_rarity; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update equipment_rarity" ON public.equipment_availability FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: exotic_beasts Only admin can update exotic_beasts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update exotic_beasts" ON public.exotic_beasts FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_effect_categories Only admin can update fighter_effect_categories; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update fighter_effect_categories" ON public.fighter_effect_categories FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_effect_type_modifiers Only admin can update fighter_effect_type_modifiers; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update fighter_effect_type_modifiers" ON public.fighter_effect_type_modifiers FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_effect_types Only admin can update fighter_effect_types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update fighter_effect_types" ON public.fighter_effect_types FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_specialisations Only admin can update fighter_specialisations; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update fighter_specialisations" ON public.fighter_specialisations FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_type_gang_cost Only admin can update fighter_type_gang_cost; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update fighter_type_gang_cost" ON public.fighter_type_gang_cost FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_portraits Only admin can update gang portraits; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update gang portraits" ON public.gang_portraits FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_origin_categories Only admin can update gang_origin_categories; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update gang_origin_categories" ON public.gang_origin_categories FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_origins Only admin can update gang_origins; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update gang_origins" ON public.gang_origins FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_types Only admin can update gang_types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update gang_types" ON public.gang_types FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: scenario_crew_selection_rules Only admin can update scenario crew selection rules; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update scenario crew selection rules" ON public.scenario_crew_selection_rules FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: scenario_table_entries Only admin can update scenario table entries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update scenario table entries" ON public.scenario_table_entries FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: scenario_tables Only admin can update scenario tables; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update scenario tables" ON public.scenario_tables FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: scenarios Only admin can update scenarios; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update scenarios" ON public.scenarios FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: skill_types Only admin can update skill_types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update skill_types" ON public.skill_types FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: skills Only admin can update skills; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update skills" ON public.skills FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: tactics_cards_packs Only admin can update tactic card packs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update tactic card packs" ON public.tactics_cards_packs FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: tactics_cards Only admin can update tactic cards; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update tactic cards" ON public.tactics_cards FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: territories Only admin can update territories; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update territories" ON public.territories FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: trading_post_equipment Only admin can update trading_post_equipment; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update trading_post_equipment" ON public.trading_post_equipment FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: trading_post_types Only admin can update trading_post_types; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admin can update trading_post_types" ON public.trading_post_types FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: user_guides Only admins can create user guides; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admins can create user guides" ON public.user_guides FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_type_allegiances Only admins can delete campaign type allegiances; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admins can delete campaign type allegiances" ON public.campaign_type_allegiances FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_type_resources Only admins can delete campaign type resources; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admins can delete campaign type resources" ON public.campaign_type_resources FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_type_allegiances Only admins can insert campaign type allegiances; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admins can insert campaign type allegiances" ON public.campaign_type_allegiances FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_type_resources Only admins can insert campaign type resources; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admins can insert campaign type resources" ON public.campaign_type_resources FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_type_allegiances Only admins can update campaign type allegiances; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admins can update campaign type allegiances" ON public.campaign_type_allegiances FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_type_resources Only admins can update campaign type resources; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admins can update campaign type resources" ON public.campaign_type_resources FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: user_guides Only admins can update user guides; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admins can update user guides" ON public.user_guides FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: campaign_map_objects Only admins or campaign arbs can delete campaign map objects; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admins or campaign arbs can delete campaign map objects" ON public.campaign_map_objects FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (EXISTS ( SELECT 1
   FROM public.campaign_maps m
  WHERE ((m.id = campaign_map_objects.campaign_map_id) AND ( SELECT private.is_arb(m.campaign_id) AS is_arb))))));


--
-- Name: campaign_maps Only admins or campaign arbs can delete campaign maps; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admins or campaign arbs can delete campaign maps" ON public.campaign_maps FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR ( SELECT private.is_arb(campaign_maps.campaign_id) AS is_arb)));


--
-- Name: campaign_map_objects Only admins or campaign arbs can insert campaign map objects; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admins or campaign arbs can insert campaign map objects" ON public.campaign_map_objects FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (EXISTS ( SELECT 1
   FROM public.campaign_maps m
  WHERE ((m.id = campaign_map_objects.campaign_map_id) AND ( SELECT private.is_arb(m.campaign_id) AS is_arb))))));


--
-- Name: campaign_maps Only admins or campaign arbs can insert campaign maps; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admins or campaign arbs can insert campaign maps" ON public.campaign_maps FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR ( SELECT private.is_arb(campaign_maps.campaign_id) AS is_arb)));


--
-- Name: campaign_map_objects Only admins or campaign arbs can update campaign map objects; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admins or campaign arbs can update campaign map objects" ON public.campaign_map_objects FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (EXISTS ( SELECT 1
   FROM public.campaign_maps m
  WHERE ((m.id = campaign_map_objects.campaign_map_id) AND ( SELECT private.is_arb(m.campaign_id) AS is_arb)))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (EXISTS ( SELECT 1
   FROM public.campaign_maps m
  WHERE ((m.id = campaign_map_objects.campaign_map_id) AND ( SELECT private.is_arb(m.campaign_id) AS is_arb))))));


--
-- Name: campaign_maps Only admins or campaign arbs can update campaign maps; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only admins or campaign arbs can update campaign maps" ON public.campaign_maps FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR ( SELECT private.is_arb(campaign_maps.campaign_id) AS is_arb))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR ( SELECT private.is_arb(campaign_maps.campaign_id) AS is_arb)));


--
-- Name: campaigns Only campaign ADMIN/OWNER or admin can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only campaign ADMIN/OWNER or admin can delete" ON public.campaigns FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['ADMIN'::text, 'OWNER'::text])))))));


--
-- Name: campaign_territories Only campaign ADMIN/OWNER or system admin can delete campaign t; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only campaign ADMIN/OWNER or system admin can delete campaign t" ON public.campaign_territories FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['ADMIN'::text, 'OWNER'::text, 'ARBITRATOR'::text])))))));


--
-- Name: campaign_territories Only campaign ADMIN/OWNER or system admin can insert campaign t; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only campaign ADMIN/OWNER or system admin can insert campaign t" ON public.campaign_territories FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['ADMIN'::text, 'OWNER'::text, 'ARBITRATOR'::text])))))));


--
-- Name: campaign_members Only campaign ARBITRATOR/OWNER or system admin can invite membe; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only campaign ARBITRATOR/OWNER or system admin can invite membe" ON public.campaign_members FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR ((user_id = ( SELECT auth.uid() AS uid)) AND (role = 'OWNER'::text)) OR (campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['ARBITRATOR'::text, 'OWNER'::text])))))));


--
-- Name: campaign_members Only campaign ARBITRATOR/OWNER or system admin can update membe; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only campaign ARBITRATOR/OWNER or system admin can update membe" ON public.campaign_members FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['ARBITRATOR'::text, 'OWNER'::text]))))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (campaign_id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['ARBITRATOR'::text, 'OWNER'::text])))))));


--
-- Name: campaigns Only campaign OWNER/ARBITRATOR or system admin can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only campaign OWNER/ARBITRATOR or system admin can update" ON public.campaigns FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['OWNER'::text, 'ARBITRATOR'::text]))))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (id IN ( SELECT cm.campaign_id
   FROM public.campaign_members cm
  WHERE ((cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['OWNER'::text, 'ARBITRATOR'::text])))))));


--
-- Name: custom_collections Only custom collection owner or admin can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom collection owner or admin can delete" ON public.custom_collections FOR DELETE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_collections Only custom collection owner or admin can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom collection owner or admin can update" ON public.custom_collections FOR UPDATE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin))) WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_equipment Only custom equipment owner or admin can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom equipment owner or admin can delete" ON public.custom_equipment FOR DELETE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_equipment Only custom equipment owner or admin can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom equipment owner or admin can update" ON public.custom_equipment FOR UPDATE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin))) WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_fighter_type_equipment Only custom fighter type equipment owner or admin can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom fighter type equipment owner or admin can delete" ON public.custom_fighter_type_equipment FOR DELETE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_fighter_type_equipment Only custom fighter type equipment owner or admin can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom fighter type equipment owner or admin can update" ON public.custom_fighter_type_equipment FOR UPDATE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin))) WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_fighter_types Only custom fighter type owner or admin can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom fighter type owner or admin can delete" ON public.custom_fighter_types FOR DELETE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_fighter_types Only custom fighter type owner or admin can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom fighter type owner or admin can update" ON public.custom_fighter_types FOR UPDATE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin))) WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_gang_types Only custom gang type owner or admin can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom gang type owner or admin can delete" ON public.custom_gang_types FOR DELETE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_gang_types Only custom gang type owner or admin can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom gang type owner or admin can update" ON public.custom_gang_types FOR UPDATE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin))) WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_shared Only custom share owner or admin can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom share owner or admin can delete" ON public.custom_shared FOR DELETE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_shared Only custom share owner or admin can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom share owner or admin can update" ON public.custom_shared FOR UPDATE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin))) WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_skills Only custom skill owner or admin can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom skill owner or admin can delete" ON public.custom_skills FOR DELETE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_skills Only custom skill owner or admin can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom skill owner or admin can update" ON public.custom_skills FOR UPDATE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin))) WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_skill_types Only custom skill type owner or admin can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom skill type owner or admin can delete" ON public.custom_skill_types FOR DELETE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_skill_types Only custom skill type owner or admin can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom skill type owner or admin can update" ON public.custom_skill_types FOR UPDATE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin))) WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_trading_post_availability Only custom trading post availability owner or admin can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom trading post availability owner or admin can delete" ON public.custom_trading_post_availability FOR DELETE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_trading_post_availability Only custom trading post availability owner or admin can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom trading post availability owner or admin can update" ON public.custom_trading_post_availability FOR UPDATE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin))) WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_trading_post_equipment Only custom trading post equipment owner or admin can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom trading post equipment owner or admin can delete" ON public.custom_trading_post_equipment FOR DELETE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_trading_post_equipment Only custom trading post equipment owner or admin can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom trading post equipment owner or admin can update" ON public.custom_trading_post_equipment FOR UPDATE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin))) WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_trading_posts Only custom trading post owner or admin can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom trading post owner or admin can delete" ON public.custom_trading_posts FOR DELETE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_trading_posts Only custom trading post owner or admin can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom trading post owner or admin can update" ON public.custom_trading_posts FOR UPDATE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin))) WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_trading_post_pricing Only custom trading post pricing owner or admin can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom trading post pricing owner or admin can delete" ON public.custom_trading_post_pricing FOR DELETE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_trading_post_pricing Only custom trading post pricing owner or admin can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom trading post pricing owner or admin can update" ON public.custom_trading_post_pricing FOR UPDATE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin))) WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_weapon_profiles Only custom weapon profile owner or admin can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom weapon profile owner or admin can delete" ON public.custom_weapon_profiles FOR DELETE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: custom_weapon_profiles Only custom weapon profile owner or admin can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only custom weapon profile owner or admin can update" ON public.custom_weapon_profiles FOR UPDATE TO authenticated USING (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin))) WITH CHECK (((( SELECT auth.uid() AS uid) = user_id) OR ( SELECT private.is_admin() AS is_admin)));


--
-- Name: fighter_effects Only fighter effect owner or admin can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only fighter effect owner or admin can delete" ON public.fighter_effects FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR ((fighter_id IS NOT NULL) AND (EXISTS ( SELECT 1
   FROM public.fighters f
  WHERE ((f.id = fighter_effects.fighter_id) AND private.is_gang_arb(f.gang_id))))) OR ((vehicle_id IS NOT NULL) AND (EXISTS ( SELECT 1
   FROM public.vehicles v
  WHERE ((v.id = fighter_effects.vehicle_id) AND private.is_gang_arb(v.gang_id)))))));


--
-- Name: fighter_effects Only fighter effect owner or admin can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only fighter effect owner or admin can update" ON public.fighter_effects FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR ((fighter_id IS NOT NULL) AND (EXISTS ( SELECT 1
   FROM public.fighters f
  WHERE ((f.id = fighter_effects.fighter_id) AND private.is_gang_arb(f.gang_id))))) OR ((vehicle_id IS NOT NULL) AND (EXISTS ( SELECT 1
   FROM public.vehicles v
  WHERE ((v.id = fighter_effects.vehicle_id) AND private.is_gang_arb(v.gang_id))))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR ((fighter_id IS NOT NULL) AND (EXISTS ( SELECT 1
   FROM public.fighters f
  WHERE ((f.id = fighter_effects.fighter_id) AND private.is_gang_arb(f.gang_id))))) OR ((vehicle_id IS NOT NULL) AND (EXISTS ( SELECT 1
   FROM public.vehicles v
  WHERE ((v.id = fighter_effects.vehicle_id) AND private.is_gang_arb(v.gang_id)))))));


--
-- Name: fighter_injuries Only fighter owner or admin can delete injuries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only fighter owner or admin can delete injuries" ON public.fighter_injuries FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (fighter_id IN ( SELECT f.id
   FROM public.fighters f
  WHERE (f.user_id = ( SELECT auth.uid() AS uid))))));


--
-- Name: fighter_injuries Only fighter owner or admin can update injuries; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only fighter owner or admin can update injuries" ON public.fighter_injuries FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (fighter_id IN ( SELECT f.id
   FROM public.fighters f
  WHERE (f.user_id = ( SELECT auth.uid() AS uid)))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (fighter_id IN ( SELECT f.id
   FROM public.fighters f
  WHERE (f.user_id = ( SELECT auth.uid() AS uid))))));


--
-- Name: fighters Only fighter owner, admin, or arbitrator can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only fighter owner, admin, or arbitrator can delete" ON public.fighters FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR private.is_gang_arb(gang_id)));


--
-- Name: fighters Only fighter owner, admin, or arbitrator can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only fighter owner, admin, or arbitrator can update" ON public.fighters FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR private.is_gang_arb(gang_id))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR private.is_gang_arb(gang_id)));


--
-- Name: fighter_skills Only fighter skill owner or admin can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only fighter skill owner or admin can delete" ON public.fighter_skills FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR (EXISTS ( SELECT 1
   FROM public.fighters f
  WHERE ((f.id = fighter_skills.fighter_id) AND private.is_gang_arb(f.gang_id))))));


--
-- Name: fighter_skills Only fighter skill owner or admin can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only fighter skill owner or admin can update" ON public.fighter_skills FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR (EXISTS ( SELECT 1
   FROM public.fighters f
  WHERE ((f.id = fighter_skills.fighter_id) AND private.is_gang_arb(f.gang_id)))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR (EXISTS ( SELECT 1
   FROM public.fighters f
  WHERE ((f.id = fighter_skills.fighter_id) AND private.is_gang_arb(f.gang_id))))));


--
-- Name: gangs Only gang owner or admin can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only gang owner or admin can delete" ON public.gangs FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid))));


--
-- Name: gang_stash Only gang owner or admin can delete stash items; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only gang owner or admin can delete stash items" ON public.gang_stash FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid))))));


--
-- Name: gang_stash Only gang owner or admin can update stash items; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only gang owner or admin can update stash items" ON public.gang_stash FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid))))));


--
-- Name: gangs Only gang owner, admin, or arbitrator can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only gang owner, admin, or arbitrator can update" ON public.gangs FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR private.is_gang_arb(id))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR private.is_gang_arb(id)));


--
-- Name: gang_logs Only gang owners or admins can delete logs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only gang owners or admins can delete logs" ON public.gang_logs FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid))))));


--
-- Name: fighter_skill_access_override Only override owner or admin can delete; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only override owner or admin can delete" ON public.fighter_skill_access_override FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR (fighter_id IN ( SELECT f.id
   FROM public.fighters f
  WHERE (f.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM public.fighters f
  WHERE ((f.id = fighter_skill_access_override.fighter_id) AND private.is_gang_arb(f.gang_id))))));


--
-- Name: fighter_skill_access_override Only override owner or admin can update; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Only override owner or admin can update" ON public.fighter_skill_access_override FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR (fighter_id IN ( SELECT f.id
   FROM public.fighters f
  WHERE (f.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM public.fighters f
  WHERE ((f.id = fighter_skill_access_override.fighter_id) AND private.is_gang_arb(f.gang_id)))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR (fighter_id IN ( SELECT f.id
   FROM public.fighters f
  WHERE (f.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM public.fighters f
  WHERE ((f.id = fighter_skill_access_override.fighter_id) AND private.is_gang_arb(f.gang_id))))));


--
-- Name: profiles Public profiles are viewable by everyone; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Public profiles are viewable by everyone" ON public.profiles FOR SELECT USING (true);


--
-- Name: campaign_join_requests Requester, arbitrators or admin can delete join requests; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Requester, arbitrators or admin can delete join requests" ON public.campaign_join_requests FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR ( SELECT private.is_arb(campaign_join_requests.campaign_id) AS is_arb)));


--
-- Name: campaign_join_requests Requester, arbitrators or admin can view join requests; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Requester, arbitrators or admin can view join requests" ON public.campaign_join_requests FOR SELECT TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR ( SELECT private.is_arb(campaign_join_requests.campaign_id) AS is_arb)));


--
-- Name: user_guides User guides are viewable by everyone; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "User guides are viewable by everyone" ON public.user_guides FOR SELECT USING (true);


--
-- Name: fighter_equipment Users can create equipment for their gang; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can create equipment for their gang" ON public.fighter_equipment FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(gang_id)));


--
-- Name: friends Users can create friendship requests; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can create friendship requests" ON public.friends FOR INSERT TO authenticated WITH CHECK ((( SELECT auth.uid() AS uid) = requester_id));


--
-- Name: fighter_loadout_equipment Users can create loadout equipment for their fighters; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can create loadout equipment for their fighters" ON public.fighter_loadout_equipment FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (loadout_id IN ( SELECT fl.id
   FROM public.fighter_loadouts fl
  WHERE (fl.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM (public.fighter_loadouts fl
     JOIN public.fighters f ON ((f.id = fl.fighter_id)))
  WHERE ((fl.id = fighter_loadout_equipment.loadout_id) AND private.is_gang_arb(f.gang_id))))));


--
-- Name: fighter_loadouts Users can create loadouts for their gang fighters; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can create loadouts for their gang fighters" ON public.fighter_loadouts FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR (EXISTS ( SELECT 1
   FROM public.fighters f
  WHERE ((f.id = fighter_loadouts.fighter_id) AND private.is_gang_arb(f.gang_id))))));


--
-- Name: notifications Users can create notifications; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can create notifications" ON public.notifications FOR INSERT TO authenticated WITH CHECK (((sender_id = ( SELECT auth.uid() AS uid)) AND (is_html = false) AND (((type)::text <> ALL (ARRAY['user_message'::text, 'campaign_message'::text, 'mm_staff_message'::text, 'mm_announcement'::text])) OR (((type)::text = ANY (ARRAY['mm_staff_message'::text, 'mm_announcement'::text])) AND ( SELECT private.is_admin() AS is_admin)))));


--
-- Name: fighter_skill_access_override Users can create skill access overrides for their own fighters; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can create skill access overrides for their own fighters" ON public.fighter_skill_access_override FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR ((fighter_id IS NOT NULL) AND ((fighter_id IN ( SELECT f.id
   FROM public.fighters f
  WHERE (f.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM public.fighters f
  WHERE ((f.id = fighter_skill_access_override.fighter_id) AND private.is_gang_arb(f.gang_id))))))));


--
-- Name: gang_skill_set_ranks Users can create skill set ranks for their gang; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can create skill set ranks for their gang" ON public.gang_skill_set_ranks FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(gang_id)));


--
-- Name: fighter_skills Users can create skills for their own fighters; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can create skills for their own fighters" ON public.fighter_skills FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR ((fighter_id IS NOT NULL) AND ((fighter_id IN ( SELECT f.id
   FROM public.fighters f
  WHERE (f.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM public.fighters f
  WHERE ((f.id = fighter_skills.fighter_id) AND private.is_gang_arb(f.gang_id))))))));


--
-- Name: gang_tactics_cards Users can create tactic cards for their gang; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can create tactic cards for their gang" ON public.gang_tactics_cards FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(gang_id)));


--
-- Name: user_notification_preferences Users can create their own notification preferences; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can create their own notification preferences" ON public.user_notification_preferences FOR INSERT TO authenticated WITH CHECK ((( SELECT auth.uid() AS uid) = user_id));


--
-- Name: fighter_equipment Users can delete equipment from their gang; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can delete equipment from their gang" ON public.fighter_equipment FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(gang_id)));


--
-- Name: fighter_loadout_equipment Users can delete loadout equipment for their fighters; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can delete loadout equipment for their fighters" ON public.fighter_loadout_equipment FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (loadout_id IN ( SELECT fl.id
   FROM public.fighter_loadouts fl
  WHERE (fl.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM (public.fighter_loadouts fl
     JOIN public.fighters f ON ((f.id = fl.fighter_id)))
  WHERE ((fl.id = fighter_loadout_equipment.loadout_id) AND private.is_gang_arb(f.gang_id))))));


--
-- Name: fighter_loadouts Users can delete loadouts for their gang fighters; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can delete loadouts for their gang fighters" ON public.fighter_loadouts FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR (EXISTS ( SELECT 1
   FROM public.fighters f
  WHERE ((f.id = fighter_loadouts.fighter_id) AND private.is_gang_arb(f.gang_id))))));


--
-- Name: gang_skill_set_ranks Users can delete skill set ranks from their gang; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can delete skill set ranks from their gang" ON public.gang_skill_set_ranks FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(gang_id)));


--
-- Name: gang_tactics_cards Users can delete tactic cards from their gang; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can delete tactic cards from their gang" ON public.gang_tactics_cards FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(gang_id)));


--
-- Name: friends Users can delete their own friendships; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can delete their own friendships" ON public.friends FOR DELETE TO authenticated USING (((( SELECT auth.uid() AS uid) = requester_id) OR (( SELECT auth.uid() AS uid) = addressee_id)));


--
-- Name: user_notification_preferences Users can delete their own notification preferences; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can delete their own notification preferences" ON public.user_notification_preferences FOR DELETE TO authenticated USING ((( SELECT auth.uid() AS uid) = user_id));


--
-- Name: notifications Users can delete their own notifications; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can delete their own notifications" ON public.notifications FOR DELETE TO authenticated USING ((( SELECT auth.uid() AS uid) = receiver_id));


--
-- Name: gang_logs Users can insert logs for their gangs or campaign gangs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can insert logs for their gangs or campaign gangs" ON public.gang_logs FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR (gang_id IN ( SELECT cg.gang_id
   FROM (public.campaign_gangs cg
     JOIN public.campaign_members cm ON ((cm.campaign_id = cg.campaign_id)))
  WHERE ((cg.status = 'ACCEPTED'::text) AND (cm.user_id = ( SELECT auth.uid() AS uid)) AND (cm.role = ANY (ARRAY['OWNER'::text, 'ARBITRATOR'::text, 'MEMBER'::text])))))));


--
-- Name: profiles Users can insert their own profile; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can insert their own profile" ON public.profiles FOR INSERT TO authenticated WITH CHECK ((id = ( SELECT auth.uid() AS uid)));


--
-- Name: forum_post_likes Users can like posts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can like posts" ON public.forum_post_likes FOR INSERT TO authenticated WITH CHECK (((user_id = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM public.forum_posts p
  WHERE ((p.id = forum_post_likes.post_id) AND (p.deleted_at IS NULL) AND (p.author_id IS DISTINCT FROM ( SELECT auth.uid() AS uid)))))));


--
-- Name: forum_thread_reads Users can mark threads read; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can mark threads read" ON public.forum_thread_reads FOR INSERT TO authenticated WITH CHECK ((user_id = ( SELECT auth.uid() AS uid)));


--
-- Name: fighter_injuries Users can only create fighter_injuries for their own fighters; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can only create fighter_injuries for their own fighters" ON public.fighter_injuries FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (fighter_id IN ( SELECT f.id
   FROM public.fighters f
  WHERE (f.user_id = ( SELECT auth.uid() AS uid))))));


--
-- Name: gang_stash Users can only create stash items for gangs they own; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can only create stash items for gangs they own" ON public.gang_stash FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid))))));


--
-- Name: campaigns Users can only create their own campaigns; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can only create their own campaigns" ON public.campaigns FOR INSERT TO authenticated WITH CHECK ((created_by = ( SELECT auth.uid() AS uid)));


--
-- Name: fighter_effects Users can only create their own fighter effects; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can only create their own fighter effects" ON public.fighter_effects FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR ((fighter_id IS NOT NULL) AND ((fighter_id IN ( SELECT f.id
   FROM (public.fighters f
     JOIN public.gangs g ON ((f.gang_id = g.id)))
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM public.fighters f
  WHERE ((f.id = fighter_effects.fighter_id) AND private.is_gang_arb(f.gang_id)))))) OR ((vehicle_id IS NOT NULL) AND ((vehicle_id IN ( SELECT v.id
   FROM (public.vehicles v
     JOIN public.gangs g ON ((v.gang_id = g.id)))
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM public.vehicles v
  WHERE ((v.id = fighter_effects.vehicle_id) AND private.is_gang_arb(v.gang_id))))))));


--
-- Name: gangs Users can only create their own gangs; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can only create their own gangs" ON public.gangs FOR INSERT TO authenticated WITH CHECK ((user_id = ( SELECT auth.uid() AS uid)));


--
-- Name: forum_posts Users can post; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can post" ON public.forum_posts FOR INSERT TO authenticated WITH CHECK ((author_id = ( SELECT auth.uid() AS uid)));


--
-- Name: forum_post_likes Users can remove their likes; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can remove their likes" ON public.forum_post_likes FOR DELETE TO authenticated USING ((user_id = ( SELECT auth.uid() AS uid)));


--
-- Name: forum_reports Users can report posts; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can report posts" ON public.forum_reports FOR INSERT TO authenticated WITH CHECK (((reporter_id = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM public.forum_posts p
  WHERE ((p.id = forum_reports.post_id) AND (p.deleted_at IS NULL) AND (p.author_id IS DISTINCT FROM ( SELECT auth.uid() AS uid)))))));


--
-- Name: campaign_join_requests Users can request to join campaigns that allow it; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can request to join campaigns that allow it" ON public.campaign_join_requests FOR INSERT TO authenticated WITH CHECK (((user_id = ( SELECT auth.uid() AS uid)) AND (EXISTS ( SELECT 1
   FROM public.campaigns c
  WHERE ((c.id = campaign_join_requests.campaign_id) AND (c.allow_join_requests = true)))) AND (NOT (EXISTS ( SELECT 1
   FROM public.campaign_members cm
  WHERE ((cm.campaign_id = campaign_join_requests.campaign_id) AND (cm.user_id = ( SELECT auth.uid() AS uid))))))));


--
-- Name: forum_threads Users can start threads; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can start threads" ON public.forum_threads FOR INSERT TO authenticated WITH CHECK (((author_id = ( SELECT auth.uid() AS uid)) AND (( SELECT private.is_forum_moderator() AS is_forum_moderator) OR (NOT (EXISTS ( SELECT 1
   FROM public.forum_categories c
  WHERE ((c.id = forum_threads.category_id) AND c.moderators_only)))))));


--
-- Name: forum_poll_votes Users can take back their poll votes; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can take back their poll votes" ON public.forum_poll_votes FOR DELETE TO authenticated USING (((user_id = ( SELECT auth.uid() AS uid)) AND (NOT (EXISTS ( SELECT 1
   FROM (public.forum_posts p
     JOIN public.forum_threads t ON ((t.id = p.thread_id)))
  WHERE ((p.id = forum_poll_votes.post_id) AND t.is_locked))))));


--
-- Name: fighter_equipment Users can update equipment in their gang; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can update equipment in their gang" ON public.fighter_equipment FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(gang_id))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(gang_id)));


--
-- Name: fighter_loadout_equipment Users can update loadout equipment for their fighters; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can update loadout equipment for their fighters" ON public.fighter_loadout_equipment FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (loadout_id IN ( SELECT fl.id
   FROM public.fighter_loadouts fl
  WHERE (fl.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM (public.fighter_loadouts fl
     JOIN public.fighters f ON ((f.id = fl.fighter_id)))
  WHERE ((fl.id = fighter_loadout_equipment.loadout_id) AND private.is_gang_arb(f.gang_id)))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (loadout_id IN ( SELECT fl.id
   FROM public.fighter_loadouts fl
  WHERE (fl.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM (public.fighter_loadouts fl
     JOIN public.fighters f ON ((f.id = fl.fighter_id)))
  WHERE ((fl.id = fighter_loadout_equipment.loadout_id) AND private.is_gang_arb(f.gang_id))))));


--
-- Name: fighter_loadouts Users can update loadouts for their gang fighters; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can update loadouts for their gang fighters" ON public.fighter_loadouts FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR (EXISTS ( SELECT 1
   FROM public.fighters f
  WHERE ((f.id = fighter_loadouts.fighter_id) AND private.is_gang_arb(f.gang_id)))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (user_id = ( SELECT auth.uid() AS uid)) OR (EXISTS ( SELECT 1
   FROM public.fighters f
  WHERE ((f.id = fighter_loadouts.fighter_id) AND private.is_gang_arb(f.gang_id))))));


--
-- Name: profiles Users can update own profile; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can update own profile" ON public.profiles FOR UPDATE TO authenticated USING ((id = ( SELECT auth.uid() AS uid)));


--
-- Name: gang_tactics_cards Users can update tactic cards in their gang; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can update tactic cards in their gang" ON public.gang_tactics_cards FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(gang_id))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(gang_id)));


--
-- Name: friends Users can update their own friendships; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can update their own friendships" ON public.friends FOR UPDATE TO authenticated USING (((( SELECT auth.uid() AS uid) = requester_id) OR (( SELECT auth.uid() AS uid) = addressee_id))) WITH CHECK (((( SELECT auth.uid() AS uid) = requester_id) OR (( SELECT auth.uid() AS uid) = addressee_id)));


--
-- Name: user_notification_preferences Users can update their own notification preferences; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can update their own notification preferences" ON public.user_notification_preferences FOR UPDATE TO authenticated USING ((( SELECT auth.uid() AS uid) = user_id)) WITH CHECK ((( SELECT auth.uid() AS uid) = user_id));


--
-- Name: notifications Users can update their own notifications; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can update their own notifications" ON public.notifications FOR UPDATE TO authenticated USING ((( SELECT auth.uid() AS uid) = receiver_id)) WITH CHECK ((( SELECT auth.uid() AS uid) = receiver_id));


--
-- Name: forum_thread_reads Users can update their reads; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can update their reads" ON public.forum_thread_reads FOR UPDATE TO authenticated USING ((user_id = ( SELECT auth.uid() AS uid))) WITH CHECK ((user_id = ( SELECT auth.uid() AS uid)));


--
-- Name: gang_logs Users can view logs for their gangs or campaigns they moderate; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can view logs for their gangs or campaigns they moderate" ON public.gang_logs FOR SELECT TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(gang_id)));


--
-- Name: friends Users can view their own friendships; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can view their own friendships" ON public.friends FOR SELECT TO authenticated USING (((( SELECT auth.uid() AS uid) = requester_id) OR (( SELECT auth.uid() AS uid) = addressee_id)));


--
-- Name: forum_post_likes Users can view their own likes; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can view their own likes" ON public.forum_post_likes FOR SELECT TO authenticated USING ((user_id = ( SELECT auth.uid() AS uid)));


--
-- Name: user_notification_preferences Users can view their own notification preferences; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can view their own notification preferences" ON public.user_notification_preferences FOR SELECT TO authenticated USING ((( SELECT auth.uid() AS uid) = user_id));


--
-- Name: notifications Users can view their own notifications; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can view their own notifications" ON public.notifications FOR SELECT TO authenticated USING ((( SELECT auth.uid() AS uid) = receiver_id));


--
-- Name: forum_poll_votes Users can view their own poll votes; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can view their own poll votes" ON public.forum_poll_votes FOR SELECT TO authenticated USING ((user_id = ( SELECT auth.uid() AS uid)));


--
-- Name: forum_thread_reads Users can view their own reads; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can view their own reads" ON public.forum_thread_reads FOR SELECT TO authenticated USING ((user_id = ( SELECT auth.uid() AS uid)));


--
-- Name: forum_poll_votes Users can vote in polls; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY "Users can vote in polls" ON public.forum_poll_votes FOR INSERT TO authenticated WITH CHECK ((user_id = ( SELECT auth.uid() AS uid)));


--
-- Name: alliances; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.alliances ENABLE ROW LEVEL SECURITY;

--
-- Name: alliances alliances_admin_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY alliances_admin_delete_policy ON public.alliances FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: alliances alliances_admin_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY alliances_admin_insert_policy ON public.alliances FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: alliances alliances_admin_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY alliances_admin_update_policy ON public.alliances FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: alliances alliances_read_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY alliances_read_policy ON public.alliances FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_equipment_selections authenticated_view_fighter_equipment_selections; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY authenticated_view_fighter_equipment_selections ON public.fighter_equipment_selections FOR SELECT TO authenticated USING (true);


--
-- Name: vehicles authenticated_view_vehicles; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY authenticated_view_vehicles ON public.vehicles FOR SELECT TO authenticated USING (true);


--
-- Name: campaign_allegiances; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.campaign_allegiances ENABLE ROW LEVEL SECURITY;

--
-- Name: campaign_battles; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.campaign_battles ENABLE ROW LEVEL SECURITY;

--
-- Name: campaign_gang_resources; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.campaign_gang_resources ENABLE ROW LEVEL SECURITY;

--
-- Name: campaign_gangs; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.campaign_gangs ENABLE ROW LEVEL SECURITY;

--
-- Name: campaign_join_requests; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.campaign_join_requests ENABLE ROW LEVEL SECURITY;

--
-- Name: campaign_map_objects; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.campaign_map_objects ENABLE ROW LEVEL SECURITY;

--
-- Name: campaign_maps; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.campaign_maps ENABLE ROW LEVEL SECURITY;

--
-- Name: campaign_members; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.campaign_members ENABLE ROW LEVEL SECURITY;

--
-- Name: campaign_portraits; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.campaign_portraits ENABLE ROW LEVEL SECURITY;

--
-- Name: campaign_resources; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.campaign_resources ENABLE ROW LEVEL SECURITY;

--
-- Name: campaign_territories; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.campaign_territories ENABLE ROW LEVEL SECURITY;

--
-- Name: campaign_trade_items; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.campaign_trade_items ENABLE ROW LEVEL SECURITY;

--
-- Name: campaign_trades; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.campaign_trades ENABLE ROW LEVEL SECURITY;

--
-- Name: campaign_triumphs; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.campaign_triumphs ENABLE ROW LEVEL SECURITY;

--
-- Name: campaign_type_allegiances; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.campaign_type_allegiances ENABLE ROW LEVEL SECURITY;

--
-- Name: campaign_type_resources; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.campaign_type_resources ENABLE ROW LEVEL SECURITY;

--
-- Name: campaign_types; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.campaign_types ENABLE ROW LEVEL SECURITY;

--
-- Name: campaigns; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.campaigns ENABLE ROW LEVEL SECURITY;

--
-- Name: count_limits; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.count_limits ENABLE ROW LEVEL SECURITY;

--
-- Name: count_limits count_limits_admin_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY count_limits_admin_delete_policy ON public.count_limits FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: count_limits count_limits_admin_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY count_limits_admin_insert_policy ON public.count_limits FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: count_limits count_limits_admin_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY count_limits_admin_update_policy ON public.count_limits FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: custom_collections; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.custom_collections ENABLE ROW LEVEL SECURITY;

--
-- Name: custom_equipment; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.custom_equipment ENABLE ROW LEVEL SECURITY;

--
-- Name: custom_fighter_type_equipment; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.custom_fighter_type_equipment ENABLE ROW LEVEL SECURITY;

--
-- Name: custom_fighter_types; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.custom_fighter_types ENABLE ROW LEVEL SECURITY;

--
-- Name: custom_gang_types; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.custom_gang_types ENABLE ROW LEVEL SECURITY;

--
-- Name: custom_shared; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.custom_shared ENABLE ROW LEVEL SECURITY;

--
-- Name: custom_skill_types; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.custom_skill_types ENABLE ROW LEVEL SECURITY;

--
-- Name: custom_skills; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.custom_skills ENABLE ROW LEVEL SECURITY;

--
-- Name: custom_trading_post_availability; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.custom_trading_post_availability ENABLE ROW LEVEL SECURITY;

--
-- Name: custom_trading_post_equipment; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.custom_trading_post_equipment ENABLE ROW LEVEL SECURITY;

--
-- Name: custom_trading_post_pricing; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.custom_trading_post_pricing ENABLE ROW LEVEL SECURITY;

--
-- Name: custom_trading_posts; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.custom_trading_posts ENABLE ROW LEVEL SECURITY;

--
-- Name: custom_weapon_profiles; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.custom_weapon_profiles ENABLE ROW LEVEL SECURITY;

--
-- Name: editions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.editions ENABLE ROW LEVEL SECURITY;

--
-- Name: email_deliveries; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.email_deliveries ENABLE ROW LEVEL SECURITY;

--
-- Name: equipment; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.equipment ENABLE ROW LEVEL SECURITY;

--
-- Name: equipment equipment_admin_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY equipment_admin_delete_policy ON public.equipment FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: equipment equipment_admin_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY equipment_admin_insert_policy ON public.equipment FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: equipment equipment_admin_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY equipment_admin_update_policy ON public.equipment FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: equipment_availability; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.equipment_availability ENABLE ROW LEVEL SECURITY;

--
-- Name: equipment_categories; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.equipment_categories ENABLE ROW LEVEL SECURITY;

--
-- Name: equipment_categories equipment_categories_admin_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY equipment_categories_admin_delete_policy ON public.equipment_categories FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: equipment_categories equipment_categories_admin_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY equipment_categories_admin_insert_policy ON public.equipment_categories FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: equipment_categories equipment_categories_admin_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY equipment_categories_admin_update_policy ON public.equipment_categories FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: equipment_categories equipment_categories_read_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY equipment_categories_read_policy ON public.equipment_categories FOR SELECT TO authenticated USING (true);


--
-- Name: equipment_discounts; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.equipment_discounts ENABLE ROW LEVEL SECURITY;

--
-- Name: equipment equipment_read_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY equipment_read_policy ON public.equipment FOR SELECT TO authenticated USING (true);


--
-- Name: exotic_beasts; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.exotic_beasts ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_defaults; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_defaults ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_defaults fighter_defaults_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_defaults_delete_policy ON public.fighter_defaults FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR ((custom_fighter_type_id IS NOT NULL) AND (custom_fighter_type_id IN ( SELECT cft.id
   FROM public.custom_fighter_types cft
  WHERE (cft.user_id = ( SELECT auth.uid() AS uid)))))));


--
-- Name: fighter_defaults fighter_defaults_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_defaults_insert_policy ON public.fighter_defaults FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR ((custom_fighter_type_id IS NOT NULL) AND (custom_fighter_type_id IN ( SELECT cft.id
   FROM public.custom_fighter_types cft
  WHERE (cft.user_id = ( SELECT auth.uid() AS uid)))))));


--
-- Name: fighter_defaults fighter_defaults_select_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_defaults_select_policy ON public.fighter_defaults FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_defaults fighter_defaults_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_defaults_update_policy ON public.fighter_defaults FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR ((custom_fighter_type_id IS NOT NULL) AND (custom_fighter_type_id IN ( SELECT cft.id
   FROM public.custom_fighter_types cft
  WHERE (cft.user_id = ( SELECT auth.uid() AS uid))))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR ((custom_fighter_type_id IS NOT NULL) AND (custom_fighter_type_id IN ( SELECT cft.id
   FROM public.custom_fighter_types cft
  WHERE (cft.user_id = ( SELECT auth.uid() AS uid)))))));


--
-- Name: fighter_effect_categories; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_effect_categories ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_effect_modifiers; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_effect_modifiers ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_effect_modifiers fighter_effect_modifiers_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_effect_modifiers_delete_policy ON public.fighter_effect_modifiers FOR DELETE USING ((( SELECT private.is_admin() AS is_admin) OR (fighter_effect_id IN ( SELECT fe.id
   FROM public.fighter_effects fe
  WHERE (fe.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM (public.fighter_effects fe
     JOIN public.fighters f ON ((f.id = fe.fighter_id)))
  WHERE ((fe.id = fighter_effect_modifiers.fighter_effect_id) AND private.is_gang_arb(f.gang_id)))) OR (EXISTS ( SELECT 1
   FROM (public.fighter_effects fe
     JOIN public.vehicles v ON ((v.id = fe.vehicle_id)))
  WHERE ((fe.id = fighter_effect_modifiers.fighter_effect_id) AND private.is_gang_arb(v.gang_id))))));


--
-- Name: fighter_effect_modifiers fighter_effect_modifiers_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_effect_modifiers_insert_policy ON public.fighter_effect_modifiers FOR INSERT WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (fighter_effect_id IN ( SELECT fe.id
   FROM public.fighter_effects fe
  WHERE (fe.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM (public.fighter_effects fe
     JOIN public.fighters f ON ((f.id = fe.fighter_id)))
  WHERE ((fe.id = fighter_effect_modifiers.fighter_effect_id) AND private.is_gang_arb(f.gang_id)))) OR (EXISTS ( SELECT 1
   FROM (public.fighter_effects fe
     JOIN public.vehicles v ON ((v.id = fe.vehicle_id)))
  WHERE ((fe.id = fighter_effect_modifiers.fighter_effect_id) AND private.is_gang_arb(v.gang_id))))));


--
-- Name: fighter_effect_modifiers fighter_effect_modifiers_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_effect_modifiers_update_policy ON public.fighter_effect_modifiers FOR UPDATE USING ((( SELECT private.is_admin() AS is_admin) OR (fighter_effect_id IN ( SELECT fe.id
   FROM public.fighter_effects fe
  WHERE (fe.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM (public.fighter_effects fe
     JOIN public.fighters f ON ((f.id = fe.fighter_id)))
  WHERE ((fe.id = fighter_effect_modifiers.fighter_effect_id) AND private.is_gang_arb(f.gang_id)))) OR (EXISTS ( SELECT 1
   FROM (public.fighter_effects fe
     JOIN public.vehicles v ON ((v.id = fe.vehicle_id)))
  WHERE ((fe.id = fighter_effect_modifiers.fighter_effect_id) AND private.is_gang_arb(v.gang_id)))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (fighter_effect_id IN ( SELECT fe.id
   FROM public.fighter_effects fe
  WHERE (fe.user_id = ( SELECT auth.uid() AS uid)))) OR (EXISTS ( SELECT 1
   FROM (public.fighter_effects fe
     JOIN public.fighters f ON ((f.id = fe.fighter_id)))
  WHERE ((fe.id = fighter_effect_modifiers.fighter_effect_id) AND private.is_gang_arb(f.gang_id)))) OR (EXISTS ( SELECT 1
   FROM (public.fighter_effects fe
     JOIN public.vehicles v ON ((v.id = fe.vehicle_id)))
  WHERE ((fe.id = fighter_effect_modifiers.fighter_effect_id) AND private.is_gang_arb(v.gang_id))))));


--
-- Name: fighter_effect_type_modifiers; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_effect_type_modifiers ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_effect_types; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_effect_types ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_effects; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_effects ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_equipment; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_equipment ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_equipment_selections; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_equipment_selections ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_equipment_selections fighter_equipment_selections_admin_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_equipment_selections_admin_delete_policy ON public.fighter_equipment_selections FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_equipment_selections fighter_equipment_selections_admin_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_equipment_selections_admin_insert_policy ON public.fighter_equipment_selections FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_equipment_selections fighter_equipment_selections_admin_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_equipment_selections_admin_update_policy ON public.fighter_equipment_selections FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_exotic_beasts; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_exotic_beasts ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_gang_legacy; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_gang_legacy ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_gang_legacy fighter_gang_legacy_admin_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_gang_legacy_admin_delete_policy ON public.fighter_gang_legacy FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_gang_legacy fighter_gang_legacy_admin_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_gang_legacy_admin_insert_policy ON public.fighter_gang_legacy FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_gang_legacy fighter_gang_legacy_admin_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_gang_legacy_admin_update_policy ON public.fighter_gang_legacy FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_injuries; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_injuries ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_loadout_equipment; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_loadout_equipment ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_loadouts; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_loadouts ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_ooa_records; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_ooa_records ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_skill_access_override; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_skill_access_override ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_skills; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_skills ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_specialisations; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_specialisations ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_subtypes; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_subtypes ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_subtypes fighter_subtypes_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_subtypes_delete_policy ON public.fighter_subtypes FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_subtypes fighter_subtypes_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_subtypes_insert_policy ON public.fighter_subtypes FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_subtypes fighter_subtypes_select_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_subtypes_select_policy ON public.fighter_subtypes FOR SELECT TO authenticated USING (true);


--
-- Name: fighter_subtypes fighter_subtypes_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_subtypes_update_policy ON public.fighter_subtypes FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_type_availability; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_type_availability ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_type_availability fighter_type_availability_admin_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_type_availability_admin_delete_policy ON public.fighter_type_availability FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_type_availability fighter_type_availability_admin_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_type_availability_admin_insert_policy ON public.fighter_type_availability FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_type_availability fighter_type_availability_admin_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_type_availability_admin_update_policy ON public.fighter_type_availability FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_type_equipment; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_type_equipment ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_type_equipment fighter_type_equipment_admin_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_type_equipment_admin_delete_policy ON public.fighter_type_equipment FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_type_equipment fighter_type_equipment_admin_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_type_equipment_admin_insert_policy ON public.fighter_type_equipment FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_type_equipment fighter_type_equipment_admin_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_type_equipment_admin_update_policy ON public.fighter_type_equipment FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_type_gang_cost; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_type_gang_cost ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_type_gang_legacies; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_type_gang_legacies ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_type_gang_legacies fighter_type_gang_legacies_admin_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_type_gang_legacies_admin_delete_policy ON public.fighter_type_gang_legacies FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_type_gang_legacies fighter_type_gang_legacies_admin_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_type_gang_legacies_admin_insert_policy ON public.fighter_type_gang_legacies FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_type_gang_legacies fighter_type_gang_legacies_admin_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_type_gang_legacies_admin_update_policy ON public.fighter_type_gang_legacies FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_type_skill_access; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_type_skill_access ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_type_skill_access fighter_type_skill_access_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_type_skill_access_delete_policy ON public.fighter_type_skill_access FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR ((custom_fighter_type_id IS NOT NULL) AND (custom_fighter_type_id IN ( SELECT cft.id
   FROM public.custom_fighter_types cft
  WHERE (cft.user_id = ( SELECT auth.uid() AS uid)))))));


--
-- Name: fighter_type_skill_access fighter_type_skill_access_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_type_skill_access_insert_policy ON public.fighter_type_skill_access FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR ((custom_fighter_type_id IS NOT NULL) AND (custom_fighter_type_id IN ( SELECT cft.id
   FROM public.custom_fighter_types cft
  WHERE (cft.user_id = ( SELECT auth.uid() AS uid)))))));


--
-- Name: fighter_type_skill_access fighter_type_skill_access_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_type_skill_access_update_policy ON public.fighter_type_skill_access FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR ((custom_fighter_type_id IS NOT NULL) AND (custom_fighter_type_id IN ( SELECT cft.id
   FROM public.custom_fighter_types cft
  WHERE (cft.user_id = ( SELECT auth.uid() AS uid))))))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR ((custom_fighter_type_id IS NOT NULL) AND (custom_fighter_type_id IN ( SELECT cft.id
   FROM public.custom_fighter_types cft
  WHERE (cft.user_id = ( SELECT auth.uid() AS uid)))))));


--
-- Name: fighter_types; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighter_types ENABLE ROW LEVEL SECURITY;

--
-- Name: fighter_types fighter_types_admin_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_types_admin_delete_policy ON public.fighter_types FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_types fighter_types_admin_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_types_admin_insert_policy ON public.fighter_types FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighter_types fighter_types_admin_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY fighter_types_admin_update_policy ON public.fighter_types FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: fighters; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.fighters ENABLE ROW LEVEL SECURITY;

--
-- Name: forum_article_submissions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.forum_article_submissions ENABLE ROW LEVEL SECURITY;

--
-- Name: forum_categories; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.forum_categories ENABLE ROW LEVEL SECURITY;

--
-- Name: forum_categories forum_categories_admin_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY forum_categories_admin_delete_policy ON public.forum_categories FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: forum_categories forum_categories_admin_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY forum_categories_admin_insert_policy ON public.forum_categories FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: forum_categories forum_categories_admin_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY forum_categories_admin_update_policy ON public.forum_categories FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: forum_imported_authors; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.forum_imported_authors ENABLE ROW LEVEL SECURITY;

--
-- Name: forum_imported_authors forum_imported_authors_admin_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY forum_imported_authors_admin_delete_policy ON public.forum_imported_authors FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: forum_imported_authors forum_imported_authors_admin_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY forum_imported_authors_admin_insert_policy ON public.forum_imported_authors FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: forum_imported_authors forum_imported_authors_admin_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY forum_imported_authors_admin_update_policy ON public.forum_imported_authors FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: forum_poll_votes; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.forum_poll_votes ENABLE ROW LEVEL SECURITY;

--
-- Name: forum_post_likes; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.forum_post_likes ENABLE ROW LEVEL SECURITY;

--
-- Name: forum_post_revisions; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.forum_post_revisions ENABLE ROW LEVEL SECURITY;

--
-- Name: forum_posts; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.forum_posts ENABLE ROW LEVEL SECURITY;

--
-- Name: forum_reports; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.forum_reports ENABLE ROW LEVEL SECURITY;

--
-- Name: forum_tags; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.forum_tags ENABLE ROW LEVEL SECURITY;

--
-- Name: forum_thread_reads; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.forum_thread_reads ENABLE ROW LEVEL SECURITY;

--
-- Name: forum_thread_tags; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.forum_thread_tags ENABLE ROW LEVEL SECURITY;

--
-- Name: forum_threads; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.forum_threads ENABLE ROW LEVEL SECURITY;

--
-- Name: friends; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.friends ENABLE ROW LEVEL SECURITY;

--
-- Name: gang_affiliation; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.gang_affiliation ENABLE ROW LEVEL SECURITY;

--
-- Name: gang_affiliation gang_affiliation_admin_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY gang_affiliation_admin_delete_policy ON public.gang_affiliation FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_affiliation gang_affiliation_admin_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY gang_affiliation_admin_insert_policy ON public.gang_affiliation FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_affiliation gang_affiliation_admin_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY gang_affiliation_admin_update_policy ON public.gang_affiliation FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_logs; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.gang_logs ENABLE ROW LEVEL SECURITY;

--
-- Name: gang_origin_categories; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.gang_origin_categories ENABLE ROW LEVEL SECURITY;

--
-- Name: gang_origins; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.gang_origins ENABLE ROW LEVEL SECURITY;

--
-- Name: gang_portraits; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.gang_portraits ENABLE ROW LEVEL SECURITY;

--
-- Name: gang_rules; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.gang_rules ENABLE ROW LEVEL SECURITY;

--
-- Name: gang_rules gang_rules_admin_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY gang_rules_admin_delete_policy ON public.gang_rules FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_rules gang_rules_admin_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY gang_rules_admin_insert_policy ON public.gang_rules FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_rules gang_rules_admin_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY gang_rules_admin_update_policy ON public.gang_rules FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_skill_set_ranks; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.gang_skill_set_ranks ENABLE ROW LEVEL SECURITY;

--
-- Name: gang_stash; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.gang_stash ENABLE ROW LEVEL SECURITY;

--
-- Name: gang_subtype_types; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.gang_subtype_types ENABLE ROW LEVEL SECURITY;

--
-- Name: gang_subtype_types gang_subtype_types_admin_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY gang_subtype_types_admin_delete_policy ON public.gang_subtype_types FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_subtype_types gang_subtype_types_admin_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY gang_subtype_types_admin_insert_policy ON public.gang_subtype_types FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_subtype_types gang_subtype_types_admin_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY gang_subtype_types_admin_update_policy ON public.gang_subtype_types FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: gang_tactics_cards; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.gang_tactics_cards ENABLE ROW LEVEL SECURITY;

--
-- Name: gang_types; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.gang_types ENABLE ROW LEVEL SECURITY;

--
-- Name: gangs; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.gangs ENABLE ROW LEVEL SECURITY;

--
-- Name: live_battle_fighters; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.live_battle_fighters ENABLE ROW LEVEL SECURITY;

--
-- Name: live_battle_participants; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.live_battle_participants ENABLE ROW LEVEL SECURITY;

--
-- Name: live_battles; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.live_battles ENABLE ROW LEVEL SECURITY;

--
-- Name: notification_sends; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.notification_sends ENABLE ROW LEVEL SECURITY;

--
-- Name: notifications; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.notifications ENABLE ROW LEVEL SECURITY;

--
-- Name: profiles; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.profiles ENABLE ROW LEVEL SECURITY;

--
-- Name: scenario_crew_selection_rules; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.scenario_crew_selection_rules ENABLE ROW LEVEL SECURITY;

--
-- Name: scenario_table_entries; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.scenario_table_entries ENABLE ROW LEVEL SECURITY;

--
-- Name: scenario_tables; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.scenario_tables ENABLE ROW LEVEL SECURITY;

--
-- Name: scenarios; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.scenarios ENABLE ROW LEVEL SECURITY;

--
-- Name: skill_access_archetypes; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.skill_access_archetypes ENABLE ROW LEVEL SECURITY;

--
-- Name: skill_access_archetypes skill_access_archetypes_admin_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY skill_access_archetypes_admin_delete_policy ON public.skill_access_archetypes FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: skill_access_archetypes skill_access_archetypes_admin_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY skill_access_archetypes_admin_insert_policy ON public.skill_access_archetypes FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: skill_access_archetypes skill_access_archetypes_admin_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY skill_access_archetypes_admin_update_policy ON public.skill_access_archetypes FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: skill_types; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.skill_types ENABLE ROW LEVEL SECURITY;

--
-- Name: skills; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.skills ENABLE ROW LEVEL SECURITY;

--
-- Name: tactics_cards; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.tactics_cards ENABLE ROW LEVEL SECURITY;

--
-- Name: tactics_cards_packs; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.tactics_cards_packs ENABLE ROW LEVEL SECURITY;

--
-- Name: territories; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.territories ENABLE ROW LEVEL SECURITY;

--
-- Name: trading_post_equipment; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.trading_post_equipment ENABLE ROW LEVEL SECURITY;

--
-- Name: trading_post_types; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.trading_post_types ENABLE ROW LEVEL SECURITY;

--
-- Name: user_guides; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.user_guides ENABLE ROW LEVEL SECURITY;

--
-- Name: user_notification_preferences; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.user_notification_preferences ENABLE ROW LEVEL SECURITY;

--
-- Name: vehicle_types; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.vehicle_types ENABLE ROW LEVEL SECURITY;

--
-- Name: vehicle_types vehicle_types_admin_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY vehicle_types_admin_delete_policy ON public.vehicle_types FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: vehicle_types vehicle_types_admin_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY vehicle_types_admin_insert_policy ON public.vehicle_types FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: vehicle_types vehicle_types_admin_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY vehicle_types_admin_update_policy ON public.vehicle_types FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: vehicles; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.vehicles ENABLE ROW LEVEL SECURITY;

--
-- Name: vehicles vehicles_user_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY vehicles_user_delete_policy ON public.vehicles FOR DELETE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(gang_id)));


--
-- Name: vehicles vehicles_user_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY vehicles_user_insert_policy ON public.vehicles FOR INSERT TO authenticated WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(gang_id)));


--
-- Name: vehicles vehicles_user_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY vehicles_user_update_policy ON public.vehicles FOR UPDATE TO authenticated USING ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(gang_id))) WITH CHECK ((( SELECT private.is_admin() AS is_admin) OR (gang_id IN ( SELECT g.id
   FROM public.gangs g
  WHERE (g.user_id = ( SELECT auth.uid() AS uid)))) OR private.is_gang_arb(gang_id)));


--
-- Name: weapon_profiles; Type: ROW SECURITY; Schema: public; Owner: -
--

ALTER TABLE public.weapon_profiles ENABLE ROW LEVEL SECURITY;

--
-- Name: weapon_profiles weapon_profiles_admin_delete_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY weapon_profiles_admin_delete_policy ON public.weapon_profiles FOR DELETE TO authenticated USING (( SELECT private.is_admin() AS is_admin));


--
-- Name: weapon_profiles weapon_profiles_admin_insert_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY weapon_profiles_admin_insert_policy ON public.weapon_profiles FOR INSERT TO authenticated WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- Name: weapon_profiles weapon_profiles_admin_update_policy; Type: POLICY; Schema: public; Owner: -
--

CREATE POLICY weapon_profiles_admin_update_policy ON public.weapon_profiles FOR UPDATE TO authenticated USING (( SELECT private.is_admin() AS is_admin)) WITH CHECK (( SELECT private.is_admin() AS is_admin));


--
-- PostgreSQL database dump complete
--


