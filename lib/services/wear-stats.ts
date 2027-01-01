import type { SupabaseClient } from "@supabase/supabase-js";

import * as Sentry from "@sentry/nextjs";

import {
  analyticsKey,
  cacheDel,
  clothesListKey,
  outfitsKey,
  ownedClothesKey,
} from "@/lib/redis";

interface OutfitWearDetails {
  weather?: string;
  temperature?: string | number;
  location?: string;
}

interface WearChange {
  clothesIds: string[];
  outfitId?: string;
  outfitDetails?: OutfitWearDetails;
}

/** An outfit logs one row per item, so wears are counted by day, not by row. */
async function countWears(
  supabase: SupabaseClient,
  userId: string,
  column: "clothesId" | "outfitId",
  id: string,
) {
  const { data, error } = await supabase
    .from("WearLog")
    .select("wornAt")
    .eq("userId", userId)
    .eq(column, id)
    .order("wornAt", { ascending: false });

  if (error) throw error;

  const days = new Set(data.map((log) => String(log.wornAt).split("T")[0]));

  return { total: days.size, last: data[0]?.wornAt ?? null };
}

async function updateItem(
  supabase: SupabaseClient,
  userId: string,
  clothesId: string,
) {
  const { total, last } = await countWears(
    supabase,
    userId,
    "clothesId",
    clothesId,
  );
  // Clothes uses lowercase column names here; Outfit uses camelCase.
  const { error } = await supabase
    .from("Clothes")
    .update({ timesworn: total, lastwornat: last })
    .eq("id", clothesId)
    .eq("userId", userId);

  if (error) throw error;
}

async function updateOutfit(
  supabase: SupabaseClient,
  userId: string,
  outfitId: string,
  { weather, temperature, location }: OutfitWearDetails = {},
) {
  const { total, last } = await countWears(
    supabase,
    userId,
    "outfitId",
    outfitId,
  );
  const { error } = await supabase
    .from("Outfit")
    .update({
      timesWorn: total,
      lastWornAt: last,
      ...(weather && { weatherWorn: weather }),
      ...(temperature && { temperatureWorn: parseInt(String(temperature)) }),
      ...(location && { locationWorn: location }),
    })
    .eq("id", outfitId)
    .eq("userId", userId);

  if (error) throw error;
}

/**
 * Recount wears after logs were added, moved or deleted.
 *
 * The log is already saved by then, so a failure is reported rather than
 * thrown: an error response would invite the user to log the same wear again.
 */
export async function refreshWearStats(
  supabase: SupabaseClient,
  userId: string,
  { clothesIds, outfitId, outfitDetails }: WearChange,
) {
  const updates = [...new Set(clothesIds)].map((id) =>
    updateItem(supabase, userId, id),
  );

  if (outfitId) {
    updates.push(updateOutfit(supabase, userId, outfitId, outfitDetails));
  }

  for (const result of await Promise.allSettled(updates)) {
    if (result.status === "rejected") {
      Sentry.captureException(result.reason, {
        tags: { feature: "wear-stats" },
      });
    }
  }

  await cacheDel(
    analyticsKey(userId),
    ownedClothesKey(userId),
    clothesListKey(userId, "owned"),
    clothesListKey(userId, "wishlist"),
    outfitsKey(userId),
  );
}
