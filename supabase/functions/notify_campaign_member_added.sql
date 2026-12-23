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

-- Trigger on campaign_members table
DROP TRIGGER IF EXISTS trigger_campaign_member_notification ON campaign_members;
CREATE TRIGGER trigger_campaign_member_notification
    AFTER INSERT ON campaign_members
    FOR EACH ROW
    EXECUTE FUNCTION notify_campaign_member_added();

REVOKE ALL ON FUNCTION public.notify_campaign_member_added() FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION public.notify_campaign_member_added() FROM anon;
GRANT EXECUTE ON FUNCTION public.notify_campaign_member_added() TO authenticated;
