import { NextResponse } from 'next/server'
import { and, asc, eq, inArray, isNull, or } from "drizzle-orm";
import { createClient } from "@/utils/supabase/server";
import { getUserIdFromClaims } from "@/utils/auth";
import { checkPermission } from "@/utils/user-permissions";
import { clientErrorMessage, getAppDb, withUserWrite } from "@/utils/db/client";
import {
  countLimits,
  equipmentDiscounts,
  fighterDefaults,
  fighterEquipmentSelections,
  fighterSpecialisations,
  fighterTypeAvailability,
  fighterTypeEquipment,
  fighterTypeGangCost,
  fighterTypes,
  fighterTypeSkillAccess,
  gangTypes,
} from "@/utils/db/schema";
import { CountLimit, DefaultEquipmentRow, FighterTypeGrant, FighterTypeRow } from "@/types/fighter-type";

function isNonEmptyArray(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0;
}

/** The signed-in admin's id, or null for anyone else. */
async function getAdminId() {
  const userId = await getUserIdFromClaims(await createClient());
  return userId && (await checkPermission(userId)).is_admin ? userId : null;
}

/**
 * The equipment list rows this screen owns: grants that apply to the fighter type
 * unconditionally. Anything scoped belongs to the equipment admin and must not
 * be read here, because the save deletes everything it reads — so this is
 * applied to the reads and the delete alike.
 */
const ownedEquipmentList = (fighterTypeId: string) => and(
  eq(fighterTypeEquipment.fighter_type_id, fighterTypeId),
  isNull(fighterTypeEquipment.gang_origin_id),
  isNull(fighterTypeEquipment.gang_subtype_id),
  isNull(fighterTypeEquipment.gang_type_id),
  isNull(fighterTypeEquipment.fighter_subtype),
  isNull(fighterTypeEquipment.fighter_specialisation_id),
  eq(fighterTypeEquipment.excluded, false)
);

/**
 * The availability rows this screen owns: those naming this fighter type, plus blanket subtype
 * rules on a subtype it carries. The save deletes everything it reads, so read and delete share
 * this scope.
 */
const ownedAvailability = (fighterTypeId: string, subtypeNames: string[]) => or(
  eq(fighterTypeAvailability.fighter_type_id, fighterTypeId),
  subtypeNames.length > 0
    ? and(isNull(fighterTypeAvailability.fighter_type_id), inArray(fighterTypeAvailability.fighter_subtype, subtypeNames))
    : undefined
);

// One fighter type with its related records (?id=), or the list, optionally of one gang type
export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const id = searchParams.get('id');
  const gang_type_id = searchParams.get('gang_type_id');

  if (!await getAdminId()) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  try {
    const db = getAppDb();

    if (id) {
      const [fighterType] = await db
        .select({
          id: fighterTypes.id,
          fighter_type: fighterTypes.fighter_type,
          gang_type_id: fighterTypes.gang_type_id,
          gang_type: fighterTypes.gang_type,
          edition_id: fighterTypes.edition_id,
          fighter_subtypes: fighterTypes.fighter_subtypes,
          fighter_specialisation_id: fighterTypes.fighter_specialisation_id,
          fighter_variant: fighterTypes.fighter_variant,
          cost: fighterTypes.cost,
          movement: fighterTypes.movement,
          weapon_skill: fighterTypes.weapon_skill,
          ballistic_skill: fighterTypes.ballistic_skill,
          strength: fighterTypes.strength,
          toughness: fighterTypes.toughness,
          wounds: fighterTypes.wounds,
          initiative: fighterTypes.initiative,
          leadership: fighterTypes.leadership,
          cool: fighterTypes.cool,
          willpower: fighterTypes.willpower,
          intelligence: fighterTypes.intelligence,
          attacks: fighterTypes.attacks,
          save: fighterTypes.save,
          starting_xp: fighterTypes.starting_xp,
          special_rules: fighterTypes.special_rules,
          free_skill: fighterTypes.free_skill,
          is_gang_addition: fighterTypes.is_gang_addition,
          is_spyrer: fighterTypes.is_spyrer,
          is_vehicle: fighterTypes.is_vehicle,
          is_dramatis_personae: fighterTypes.is_dramatis_personae,
          alignment: fighterTypes.alignment,
          delegation_cost: fighterTypes.delegation_cost,
        })
        .from(fighterTypes)
        .where(eq(fighterTypes.id, id));
      if (!fighterType) throw new Error('Fighter type not found');

      // Independent of each other, so fetched together
      const [discounts, limits, gangCosts, availability, selection, defaults, equipmentList, skillAccess] = await Promise.all([
        db.select({ equipment_id: equipmentDiscounts.equipment_id, adjusted_cost: equipmentDiscounts.adjusted_cost })
          .from(equipmentDiscounts)
          .where(eq(equipmentDiscounts.fighter_type_id, id)),
        db.select({
          gang_type_id: countLimits.gang_type_id,
          gang_origin_id: countLimits.gang_origin_id,
          gang_subtype_id: countLimits.gang_subtype_id,
          min_count: countLimits.min_count,
          max_count: countLimits.max_count,
        })
          .from(countLimits)
          .where(eq(countLimits.fighter_type_id, id)),
        db.select({
          id: fighterTypeGangCost.id,
          fighter_type_id: fighterTypeGangCost.fighter_type_id,
          gang_type_id: fighterTypeGangCost.gang_type_id,
          adjusted_cost: fighterTypeGangCost.adjusted_cost,
          gang_affiliation_id: fighterTypeGangCost.gang_affiliation_id,
        })
          .from(fighterTypeGangCost)
          .where(eq(fighterTypeGangCost.fighter_type_id, id)),
        db.select({
          fighter_type_id: fighterTypeAvailability.fighter_type_id,
          fighter_subtype: fighterTypeAvailability.fighter_subtype,
          gang_type_id: fighterTypeAvailability.gang_type_id,
          gang_origin_id: fighterTypeAvailability.gang_origin_id,
          gang_subtype_id: fighterTypeAvailability.gang_subtype_id,
          excluded: fighterTypeAvailability.excluded,
        })
          .from(fighterTypeAvailability)
          .where(ownedAvailability(id, fighterType.fighter_subtypes)),
        db.select({ equipment_selection: fighterEquipmentSelections.equipment_selection })
          .from(fighterEquipmentSelections)
          .where(eq(fighterEquipmentSelections.fighter_type_id, id)),
        db.select({
          id: fighterDefaults.id,
          equipment_id: fighterDefaults.equipment_id,
          skill_id: fighterDefaults.skill_id,
          target_fighter_default_id: fighterDefaults.target_fighter_default_id,
        })
          .from(fighterDefaults)
          .where(eq(fighterDefaults.fighter_type_id, id)),
        db.select({ equipment_id: fighterTypeEquipment.equipment_id })
          .from(fighterTypeEquipment)
          .where(ownedEquipmentList(id)),
        db.select({ skill_type_id: fighterTypeSkillAccess.skill_type_id, access_level: fighterTypeSkillAccess.access_level })
          .from(fighterTypeSkillAccess)
          .where(eq(fighterTypeSkillAccess.fighter_type_id, id)),
      ]);

      return NextResponse.json({
        ...fighterType,
        default_equipment: defaults.filter(d => d.equipment_id).map(d => ({
          id: d.id,
          equipment_id: d.equipment_id,
          target_fighter_default_id: d.target_fighter_default_id,
        })),
        default_skills: defaults.filter(d => d.skill_id).map(d => d.skill_id),
        equipment_list: equipmentList.map(e => e.equipment_id),
        equipment_discounts: discounts,
        equipment_selection: selection[0]?.equipment_selection || null,
        gang_type_costs: gangCosts,
        skill_access: skillAccess,
        availability,
        count_limits: limits,
      });
    }

    // The list, optionally of one gang type: the columns the admin screens read
    const fighterTypeList: FighterTypeRow[] = await db
      .select({
        id: fighterTypes.id,
        fighter_type: fighterTypes.fighter_type,
        fighter_subtypes: fighterTypes.fighter_subtypes,
        gang_type_id: fighterTypes.gang_type_id,
        gang_type: fighterTypes.gang_type,
        edition_id: fighterTypes.edition_id,
        fighter_variant: fighterTypes.fighter_variant,
        fighter_specialisation: fighterSpecialisations.specialisation_name,
      })
      .from(fighterTypes)
      .leftJoin(fighterSpecialisations, eq(fighterSpecialisations.id, fighterTypes.fighter_specialisation_id))
      .where(gang_type_id ? eq(fighterTypes.gang_type_id, gang_type_id) : undefined)
      .orderBy(asc(fighterTypes.gang_type), asc(fighterTypes.fighter_type), asc(fighterTypes.id));

    return NextResponse.json(fighterTypeList);

  } catch (error) {
    console.error('Error in GET fighter-types:', error);
    return NextResponse.json(
      { error: 'Failed to fetch fighter types' },
      { status: 500 }
    );
  }
}

// Create a fighter type
export async function POST(request: Request) {
  return saveFighterType(request, null);
}

// Update an existing fighter type and its related records
export async function PATCH(request: Request) {
  const id = new URL(request.url).searchParams.get('id');
  if (!id) {
    return NextResponse.json({ error: 'Fighter type ID is required' }, { status: 400 });
  }
  return saveFighterType(request, id);
}

/**
 * Add and Edit Fighter Type share one form, so they share one save: the
 * fighter_types row is inserted or updated, then every related table is
 * replaced the same way, in one transaction. On a new fighter type the
 * deletes find nothing.
 */
async function saveFighterType(request: Request, existingId: string | null) {
  const action = existingId ? 'updating' : 'creating';

  try {
    const adminId = await getAdminId();
    if (!adminId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const data = await request.json();
    const db = getAppDb();

    // edition_id is derived from the gang type, never taken from the client
    // (the composite FK on (gang_type_id, edition_id) rejects mismatches)
    const [gangType] = await db
      .select({ gang_type: gangTypes.gang_type, edition_id: gangTypes.edition_id })
      .from(gangTypes)
      .where(eq(gangTypes.id, data.gang_type_id));
    if (!gangType) throw new Error('Gang type not found');

    // Availability is validated before any write: a 400 partway through a six-table save would
    // leave the fighter type half-updated.
    const availabilityRows: FighterTypeGrant[] | null =
      data.availability === undefined ? null : (Array.isArray(data.availability) ? data.availability : []);
    let ownedSubtypes: string[] = [];

    if (availabilityRows) {
      // A new fighter type has no stored subtypes yet, so it owns no blanket subtype rules.
      if (existingId) {
        const [stored] = await db
          .select({ fighter_subtypes: fighterTypes.fighter_subtypes })
          .from(fighterTypes)
          .where(eq(fighterTypes.id, existingId));
        if (!stored) throw new Error('Fighter type not found');

        // Only subtypes the client both loaded and still has. Bounding the delete by the submitted
        // list alone would drop blanket rules the GET never returned; by the stored list alone it
        // would drop ones the client deliberately left out.
        const storedSubtypes = new Set(stored.fighter_subtypes);
        const submitted: string[] = Array.isArray(data.fighter_subtypes) ? data.fighter_subtypes : [];
        ownedSubtypes = submitted.filter(name => storedSubtypes.has(name));
      }

      // A rule without a fighter subtype targets this fighter type, whose id is set on insert.
      for (const row of availabilityRows) {
        // Mirrors target_chk and scope_chk, for a readable 400 over a constraint name.
        if (row.fighter_subtype && !row.excluded) {
          return NextResponse.json(
            { error: 'A fighter subtype rule names no fighter to add, so it can only be a deny' },
            { status: 400 }
          );
        }
        if (!row.gang_type_id && !row.gang_origin_id && !row.gang_subtype_id) {
          return NextResponse.json(
            { error: 'An availability rule needs at least one of gang type, gang origin or gang subtype' },
            { status: 400 }
          );
        }
        if (row.fighter_subtype && !ownedSubtypes.includes(row.fighter_subtype)) {
          return NextResponse.json(
            { error: `Save the subtype '${row.fighter_subtype}' on this fighter type before adding a rule for it` },
            { status: 400 }
          );
        }
      }
    }

    // A tab opened before rows replaced plain ids would save defaults with no equipment
    if (data.default_equipment?.some((row: DefaultEquipmentRow) => typeof row?.equipment_id !== 'string')) {
      return NextResponse.json({ error: 'Reload the page and save again' }, { status: 400 });
    }

    const fighterTypeRow = {
      fighter_type: data.fighter_type,
      cost: data.cost,
      gang_type_id: data.gang_type_id,
      gang_type: gangType.gang_type,
      edition_id: gangType.edition_id,
      fighter_subtypes: Array.isArray(data.fighter_subtypes) ? data.fighter_subtypes : [],
      fighter_variant: data.fighter_variant ?? null,
      fighter_specialisation_id: data.fighter_specialisation_id ?? null,
      movement: data.movement,
      weapon_skill: data.weapon_skill,
      ballistic_skill: data.ballistic_skill,
      strength: data.strength,
      toughness: data.toughness,
      wounds: data.wounds,
      initiative: data.initiative,
      attacks: data.attacks,
      leadership: data.leadership,
      cool: data.cool,
      willpower: data.willpower,
      intelligence: data.intelligence,
      save: data.save ?? null,
      // null is N/A: a type that can never gain XP
      starting_xp: data.starting_xp ?? null,
      special_rules: data.special_rules,
      free_skill: data.free_skill,
      is_gang_addition: data.is_gang_addition,
      is_spyrer: data.is_spyrer,
      is_vehicle: data.is_vehicle,
      is_dramatis_personae: data.is_dramatis_personae,
      alignment: data.alignment,
      delegation_cost: data.delegation_cost ?? null,
      updated_at: new Date().toISOString()
    };

    // Every select type counts, optional_single included: a fighter type whose
    // only selection is optional_single would otherwise lose its row on save.
    const hasSelection = Object.values(data.equipment_selection ?? {}).some(
      groups => Object.values(groups as Record<string, unknown>).some(isNonEmptyArray)
    );

    await withUserWrite(adminId, async (tx) => {
      let id: string;
      if (existingId) {
        await tx.update(fighterTypes).set(fighterTypeRow).where(eq(fighterTypes.id, existingId));
        id = existingId;
      } else {
        const [inserted] = await tx.insert(fighterTypes).values(fighterTypeRow).returning({ id: fighterTypes.id });
        id = inserted.id;
      }

      await tx.delete(fighterDefaults).where(eq(fighterDefaults.fighter_type_id, id));

      // Equipment defaults keep the ids the client sent, since an accessory's
      // target_fighter_default_id points at another row in this list.
      if (data.default_equipment?.length > 0) {
        await tx.insert(fighterDefaults).values((data.default_equipment as DefaultEquipmentRow[]).map(row => ({
          id: row.id,
          fighter_type_id: id,
          equipment_id: row.equipment_id,
          skill_id: null,
          target_fighter_default_id: row.target_fighter_default_id,
        })));
      }

      if (data.default_skills?.length > 0) {
        await tx.insert(fighterDefaults).values((data.default_skills as string[]).map(skillId => ({
          fighter_type_id: id,
          skill_id: skillId,
          equipment_id: null,
        })));
      }

      if (data.equipment_list) {
        await tx.delete(fighterTypeEquipment).where(ownedEquipmentList(id));
        if (data.equipment_list.length > 0) {
          await tx.insert(fighterTypeEquipment).values((data.equipment_list as string[]).map(equipment_id => ({
            fighter_type_id: id,
            equipment_id,
          })));
        }
      }

      if (data.equipment_discounts) {
        await tx.delete(equipmentDiscounts).where(eq(equipmentDiscounts.fighter_type_id, id));
        if (data.equipment_discounts.length > 0) {
          await tx.insert(equipmentDiscounts).values(
            (data.equipment_discounts as Array<{ equipment_id: string; adjusted_cost: number }>).map(row => ({
              equipment_id: row.equipment_id,
              fighter_type_id: id,
              adjusted_cost: row.adjusted_cost,
            }))
          );
        }
      }

      if (hasSelection) {
        await tx.insert(fighterEquipmentSelections)
          .values({ fighter_type_id: id, equipment_selection: data.equipment_selection })
          .onConflictDoUpdate({
            target: fighterEquipmentSelections.fighter_type_id,
            set: { equipment_selection: data.equipment_selection },
          });
      } else {
        await tx.delete(fighterEquipmentSelections).where(eq(fighterEquipmentSelections.fighter_type_id, id));
      }

      if (Array.isArray(data.gang_type_costs)) {
        await tx.delete(fighterTypeGangCost).where(eq(fighterTypeGangCost.fighter_type_id, id));
        if (data.gang_type_costs.length > 0) {
          await tx.insert(fighterTypeGangCost).values(
            (data.gang_type_costs as Array<{ gang_type_id: string; adjusted_cost: number; gang_affiliation_id?: string | null }>).map(cost => ({
              fighter_type_id: id,
              gang_type_id: cost.gang_type_id,
              adjusted_cost: cost.adjusted_cost,
              gang_affiliation_id: cost.gang_affiliation_id || null,
            }))
          );
        }
      }

      if (availabilityRows) {
        await tx.delete(fighterTypeAvailability).where(ownedAvailability(id, ownedSubtypes));

        // scope_uidx is NULLS NOT DISTINCT, so a repeated scope is a unique violation.
        const seen = new Set<string>();
        const availabilityRecords = availabilityRows
          .map(row => ({
            fighter_type_id: row.fighter_subtype ? null : id,
            fighter_subtype: row.fighter_subtype ?? null,
            gang_type_id: row.gang_type_id ?? null,
            gang_origin_id: row.gang_origin_id ?? null,
            gang_subtype_id: row.gang_subtype_id ?? null,
            excluded: row.excluded ?? false,
            updated_at: new Date().toISOString()
          }))
          .filter(record => {
            const key = `${record.fighter_type_id ?? ''}|${record.fighter_subtype ?? ''}|${record.gang_type_id ?? ''}|${record.gang_origin_id ?? ''}|${record.gang_subtype_id ?? ''}`;
            if (seen.has(key)) return false;
            seen.add(key);
            return true;
          });

        if (availabilityRecords.length > 0) {
          await tx.insert(fighterTypeAvailability).values(availabilityRecords);
        }
      }

      // Only when sent: a client whose rules never loaded sends none, and must not wipe them.
      if (Array.isArray(data.count_limits)) {
        await tx.delete(countLimits).where(eq(countLimits.fighter_type_id, id));
        if (data.count_limits.length > 0) {
          await tx.insert(countLimits).values((data.count_limits as CountLimit[]).map(row => ({
            fighter_type_id: id,
            gang_type_id: row.gang_type_id ?? null,
            gang_origin_id: row.gang_origin_id ?? null,
            gang_subtype_id: row.gang_subtype_id ?? null,
            min_count: row.min_count ?? null,
            max_count: row.max_count ?? null,
            updated_at: new Date().toISOString()
          })));
        }
      }

      if (Array.isArray(data.skill_access)) {
        await tx.delete(fighterTypeSkillAccess).where(eq(fighterTypeSkillAccess.fighter_type_id, id));
        if (data.skill_access.length > 0) {
          await tx.insert(fighterTypeSkillAccess).values(
            (data.skill_access as Array<{ skill_type_id: string; access_level: 'primary' | 'secondary' | 'allowed' }>).map(row => ({
              fighter_type_id: id,
              skill_type_id: row.skill_type_id,
              access_level: row.access_level,
            }))
          );
        }
      }
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error(`Error ${action} fighter type:`, error);
    return NextResponse.json(
      {
        error: `Error ${action} fighter type`,
        details: clientErrorMessage(error, 'Unknown error')
      },
      { status: 500 }
    );
  }
}
