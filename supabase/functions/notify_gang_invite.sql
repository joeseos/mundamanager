-- Trigger function to notify gang owner when their gang is invited to a campaign (PENDING status)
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

-- Create trigger on campaign_gangs table
DROP TRIGGER IF EXISTS on_gang_invite ON campaign_gangs;
CREATE TRIGGER on_gang_invite
    AFTER INSERT ON campaign_gangs
    FOR EACH ROW
    EXECUTE FUNCTION notify_gang_invite();

REVOKE ALL ON FUNCTION public.notify_gang_invite() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.notify_gang_invite() FROM anon;
GRANT EXECUTE ON FUNCTION public.notify_gang_invite() TO authenticated;
GRANT EXECUTE ON FUNCTION public.notify_gang_invite() TO service_role;
