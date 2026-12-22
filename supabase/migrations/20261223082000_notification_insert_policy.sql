-- Notification types that are also emailed are created by the server or by a
-- trigger. Users keep inserting the in-app types, with links to this site only.
--
-- Apply after the deploy is live: older server code inserts campaign_challenge
-- and campaign_trade as the signed-in user.

-- Same body as supabase/functions/notify_campaign_member_added.sql
-- SECURITY DEFINER: campaign_invite is emailed, so only the server inserts it.
CREATE OR REPLACE FUNCTION notify_campaign_member_added()
RETURNS TRIGGER
SECURITY DEFINER
SET search_path = public AS $$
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
       COALESCE(auth.uid(), NEW.invited_by),  -- the signed-in inviter
       'campaign_invite',
       'You have been invited to the campaign "' || COALESCE(campaign_name_var, 'Unknown Campaign') || '". Click the link below to access the campaign.',
       'https://www.mundamanager.com/campaigns/' || NEW.campaign_id,
       false
   );
   
   RETURN NEW;
END;
$$ LANGUAGE plpgsql;

REVOKE ALL ON FUNCTION public.notify_campaign_member_added() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.notify_campaign_member_added() FROM anon;
GRANT EXECUTE ON FUNCTION public.notify_campaign_member_added() TO authenticated;

-- Same body as supabase/functions/notify_gang_invite.sql
CREATE OR REPLACE FUNCTION notify_gang_invite()
RETURNS TRIGGER AS $$
DECLARE
   gang_name_var TEXT;
   campaign_name_var TEXT;
   inviter_name_var TEXT;
   owner_id_var UUID;
   inviter_id_var UUID := COALESCE(auth.uid(), NEW.invited_by);
BEGIN
   -- Only notify for PENDING status (not for ACCEPTED - user added their own gang)
   IF NEW.status != 'PENDING' THEN
      RETURN NEW;
   END IF;

   -- Get the gang name and owner
   SELECT name, user_id INTO gang_name_var, owner_id_var
   FROM gangs
   WHERE id = NEW.gang_id;

   -- Get the campaign name
   SELECT campaign_name INTO campaign_name_var
   FROM campaigns
   WHERE id = NEW.campaign_id;

   -- Get the inviter's username
   SELECT username INTO inviter_name_var
   FROM profiles
   WHERE id = inviter_id_var;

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
       owner_id_var,  -- The gang owner receives the notification
       inviter_id_var,  -- The person who added the gang
       'gang_invite',
       COALESCE(inviter_name_var, 'Someone') || ' wants to add your gang "' || COALESCE(gang_name_var, 'Unknown Gang') || '" to the campaign "' || COALESCE(campaign_name_var, 'Unknown Campaign') || '".',
       'https://www.mundamanager.com/campaigns/' || NEW.campaign_id || '?gangId=' || NEW.gang_id,
       false
   );

   RETURN NEW;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = public;

DROP POLICY IF EXISTS "Users can create notifications" ON public.notifications;
CREATE POLICY "Users can create notifications" ON public.notifications
  FOR INSERT TO authenticated
  WITH CHECK (
    sender_id = (SELECT auth.uid())
    AND is_html = false
    AND (link IS NULL OR link ~ '^(https://www\.mundamanager\.com)?/([A-Za-z0-9]|$)')
    AND (
      type NOT IN (
        'campaign_invite', 'gang_invite', 'friend_request', 'campaign_join_request',
        'campaign_challenge', 'campaign_trade', 'user_message', 'campaign_message',
        'mm_staff_message', 'mm_announcement'
      )
      OR (type IN ('mm_staff_message', 'mm_announcement') AND (SELECT private.is_admin()))
    )
  );
