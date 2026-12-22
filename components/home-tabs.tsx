"use client"

import { useState, useEffect, useCallback, useMemo } from 'react'
import { useSearchParams } from 'next/navigation'
import type { Campaign } from '@/app/lib/get-user-campaigns'
import type { Gang } from '@/app/lib/get-user-gangs'
import type { CustomEquipment } from '@/app/lib/customise/custom-equipment'
import type { CustomSkill } from '@/app/lib/customise/custom-skills'
import type { CustomFighterType } from '@/types/fighter'
import type { CustomGangType } from '@/app/actions/customise/custom-gang-types'
import type { CustomTradingPost } from '@/app/actions/customise/custom-trading-posts'
import type { CustomCollectionWithItems } from '@/app/lib/customise/custom-collections'
import type { UserCampaign } from '@/types/campaign'
import { CustomiseGangTypes } from '@/components/customise/custom-gang-types'
import { CustomiseTradingPosts } from '@/components/customise/custom-trading-posts'
import { CustomiseCollections } from '@/components/customise/custom-collections'
import { CustomiseEquipment } from '@/components/customise/custom-equipment'
import { CustomiseFighters } from '@/components/customise/custom-fighters'
import { CustomiseSkills } from '@/components/customise/custom-skills'
import { GangsTab } from '@/components/home/gangs-tab'
import { CampaignsTab } from '@/components/home/campaigns-tab'
import { sameEditionForDisplay } from '@/types/edition'
import { useHomeEdition } from '@/hooks/use-home-edition'
import { EditionToggle } from '@/components/home/edition-toggle'

type TabKey = 'gangs' | 'campaigns' | 'customassets'
const TAB_KEYS: TabKey[] = ['gangs', 'campaigns', 'customassets']
const tabIndexFromParam = (tab: string | null) => Math.max(TAB_KEYS.indexOf(tab as TabKey), 0);

interface HomeTabsProps {
  gangs: Gang[];
  campaigns: Campaign[];
  userId: string;
  customEquipment: CustomEquipment[];
  customFighterTypes: CustomFighterType[];
  customSkills: CustomSkill[];
  customGangTypes: CustomGangType[];
  customTradingPosts: CustomTradingPost[];
  customCollections: CustomCollectionWithItems[];
  userCampaigns: UserCampaign[];
}

export default function HomeTabs({
  gangs,
  campaigns,
  userId,
  customEquipment,
  customFighterTypes,
  customSkills,
  customGangTypes,
  customTradingPosts,
  customCollections,
  userCampaigns
}: HomeTabsProps) {
  const searchParams = useSearchParams();
  // URL is the source of truth, so a fresh load of /?tab=... lands on the right tab.
  const activeTab = tabIndexFromParam(searchParams.get('tab'));
  const [fighterTypes, setFighterTypes] = useState<CustomFighterType[]>(customFighterTypes);
  const [prevCustomFighterTypes, setPrevCustomFighterTypes] = useState(customFighterTypes);
  if (customFighterTypes !== prevCustomFighterTypes) {
    setPrevCustomFighterTypes(customFighterTypes);
    setFighterTypes(customFighterTypes);
  }
  // Custom Assets shares the home edition store with the Gangs and Campaigns tabs.
  // The selected edition both filters these lists and becomes the edition of
  // anything created here, so each Customise component can gate its fields on a
  // single editionSlug rather than inspecting every row.
  const { editionSlug, setEditionSlug } = useHomeEdition();
  const matchesCustomEdition = useCallback(
    (itemEditionSlug: string | null | undefined) =>
      sameEditionForDisplay(itemEditionSlug, editionSlug),
    [editionSlug]
  );

  const filteredEquipment = useMemo(
    () => customEquipment.filter(item => matchesCustomEdition(item.edition_slug)),
    [customEquipment, matchesCustomEdition]
  );
  const filteredFighterTypes = useMemo(
    () => fighterTypes.filter(item => matchesCustomEdition(item.edition_slug)),
    [fighterTypes, matchesCustomEdition]
  );
  const filteredSkills = useMemo(
    () => customSkills.filter(item => matchesCustomEdition(item.edition_slug)),
    [customSkills, matchesCustomEdition]
  );
  const filteredGangTypes = useMemo(
    () => customGangTypes.filter(item => matchesCustomEdition(item.edition_slug)),
    [customGangTypes, matchesCustomEdition]
  );
  const filteredTradingPosts = useMemo(
    () => customTradingPosts.filter(item => matchesCustomEdition(item.edition_slug)),
    [customTradingPosts, matchesCustomEdition]
  );
  const filteredCollections = useMemo(
    () => customCollections.filter(item => matchesCustomEdition(item.edition_slug)),
    [customCollections, matchesCustomEdition]
  );

  const handleGangTypeUpdated = useCallback((gangTypeId: string, newName: string): CustomFighterType[] => {
    const previous = fighterTypes;
    setFighterTypes(prev =>
      prev.map(f =>
        f.custom_gang_type_id === gangTypeId ? { ...f, gang_type: newName } : f
      )
    );
    return previous;
  }, [fighterTypes]);

  const handleGangTypeUpdateRollback = useCallback((previousFighters: CustomFighterType[]) => {
    setFighterTypes(previousFighters);
  }, []);

  const updateUrlParam = useCallback((tab: TabKey) => {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    if (url.searchParams.get('tab') === tab) return;
    url.searchParams.set('tab', tab);
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  }, []);

  const handleTabChange = useCallback((tabIndex: number) => {
    updateUrlParam(TAB_KEYS[tabIndex]);
  }, [updateUrlParam]);

  useEffect(() => {
    const handleTabSwitch = (event: Event) => {
      const customEvent = event as CustomEvent<TabKey>;
      const tab = customEvent.detail;
      if (!tab) return;

      const tabIndex = TAB_KEYS.indexOf(tab);
      if (tabIndex === -1) return;
      handleTabChange(tabIndex);
    };

    window.addEventListener('homeTabSwitch', handleTabSwitch as EventListener);

    return () => {
      window.removeEventListener('homeTabSwitch', handleTabSwitch as EventListener);
    };
  }, [handleTabChange]);

  const tabTitles = ['Gangs', 'Campaigns', 'Custom Assets'];

  return (
    <div className="w-full">
      {/* Tab Navigation */}
      <div className="bg-card shadow-md rounded-lg mb-4 flex justify-center">
        {tabTitles.map((title, index) => (
          <button
            key={index}
            onClick={() => handleTabChange(index)}
            className={`md:[word-spacing:0vw] [word-spacing:100vw] flex-1 md:p-4 p-2 leading-none text-center transition-colors ${
              activeTab === index
                ? 'text-foreground font-medium border-b-0 border-primary'
                : 'text-muted-foreground hover:text-foreground'
            }`}
          >
            {title}
          </button>
        ))}
      </div>

      {/* Tab Content */}
      <div className="space-y-4">
        {activeTab === 0 && <GangsTab gangs={gangs} />}

        {activeTab === 1 && <CampaignsTab campaigns={campaigns} />}

        {activeTab === 2 && (
          <div className="bg-card shadow-md rounded-lg p-4 space-y-6">
            <div>
              <div className="flex items-center justify-between gap-2 mb-2">
                <h2 className="text-xl md:text-2xl font-bold">Custom Assets</h2>
                <EditionToggle value={editionSlug} onChange={setEditionSlug} />
              </div>
              <p className="text-muted-foreground">
                Create your own Gang Types, Fighters, Equipment, Skills, Skill sets and Trading Posts and share them to campaigns you&apos;re an Arbitrator of. Bundle them into Asset Collections to apply a whole themed set to a campaign at once, or copy another arbitrator&apos;s asset collection into your account. Custom Territories and Scenarios are created in the campaign pages.
              </p>
            </div>

            <CustomiseEquipment
              initialEquipment={filteredEquipment}
              customFighterTypes={filteredFighterTypes}
              editionSlug={editionSlug}
              userId={userId}
              userCampaigns={userCampaigns}
            />

            <CustomiseFighters
              initialFighters={filteredFighterTypes}
              customEquipment={filteredEquipment}
              editionSlug={editionSlug}
              userId={userId}
              userCampaigns={userCampaigns}
            />

            <CustomiseSkills
              initialSkills={filteredSkills}
              editionSlug={editionSlug}
              userId={userId}
              userCampaigns={userCampaigns}
            />

            <CustomiseGangTypes
              initialGangTypes={filteredGangTypes}
              editionSlug={editionSlug}
              userId={userId}
              userCampaigns={userCampaigns}
              onGangTypeUpdated={handleGangTypeUpdated}
              onGangTypeUpdateRollback={handleGangTypeUpdateRollback}
            />

            <CustomiseTradingPosts
              initialTradingPosts={filteredTradingPosts}
              editionSlug={editionSlug}
              userId={userId}
              userCampaigns={userCampaigns}
            />

            {/* Collections work like the other custom assets: always editable here; the
                Share action gates itself to campaigns the user arbitrates. */}
            <CustomiseCollections
              initialCollections={filteredCollections}
              editionSlug={editionSlug}
              userId={userId}
              userCampaigns={userCampaigns}
              customEquipment={filteredEquipment}
              customFighterTypes={filteredFighterTypes}
              customSkills={filteredSkills}
              customGangTypes={filteredGangTypes}
              customTradingPosts={filteredTradingPosts}
            />
          </div>
        )}
      </div>
    </div>
  );
}
