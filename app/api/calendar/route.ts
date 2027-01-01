import { NextResponse } from "next/server";

import { getSupabaseServer } from "@/lib/supabase-server";
import { auth } from "@/auth";
import { getErrorMessage } from "@/lib/utils/error";
import { apiLimiter, rateLimitResponse } from "@/lib/ratelimit";
import { refreshWearStats } from "@/lib/services/wear-stats";

async function ownsOutfit(
  supabase: ReturnType<typeof getSupabaseServer>,
  userId: string,
  outfitId: string,
) {
  const { data, error } = await supabase
    .from("Outfit")
    .select("id")
    .eq("id", outfitId)
    .eq("userId", userId)
    .maybeSingle();

  if (error) throw error;

  return data !== null;
}

const outfitNotFound = () =>
  NextResponse.json({ error: "Outfit not found" }, { status: 404 });

export async function GET(req: Request) {
  const session = await auth();

  if (!session?.user?.id)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { success, reset } = await apiLimiter().limit(
    `user:${session.user.id}`,
  );

  if (!success) return rateLimitResponse(reset);

  const { searchParams } = new URL(req.url);
  const start = searchParams.get("start");
  const end = searchParams.get("end");

  const supabase = getSupabaseServer();

  let query = supabase
    .from("WearLog")
    .select(
      `
      id, wornAt, occasion, weather, temperature, location, notes, outfitId, clothesId,
      outfit:Outfit(id, name, imageUrl, description, timesWorn),
      clothes:Clothes(id, name, imageUrl, category, brand)
    `,
    )
    .eq("userId", session.user.id)
    .order("wornAt", { ascending: true });

  if (start && end) {
    query = query
      .gte("wornAt", `${start}T00:00:00`)
      .lte("wornAt", `${end}T23:59:59`);
  }

  const { data, error } = await query;

  if (error)
    return NextResponse.json(
      { error: getErrorMessage(error) },
      { status: 500 },
    );

  return NextResponse.json(data);
}

export async function POST(req: Request) {
  const session = await auth();

  if (!session?.user?.id)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { success, reset } = await apiLimiter().limit(
    `user:${session.user.id}`,
  );

  if (!success) return rateLimitResponse(reset);

  const body = await req.json();
  const { date, outfitId, occasion, weather, temperature, location, notes } =
    body;
  const timestamp = `${date}T12:00:00`;

  const supabase = getSupabaseServer();

  try {
    if (!(await ownsOutfit(supabase, session.user.id, outfitId))) {
      return outfitNotFound();
    }

    // IMPROVED: Check for duplicate logs on same date
    const { data: existingLog } = await supabase
      .from("WearLog")
      .select("id")
      .eq("userId", session.user.id)
      .eq("outfitId", outfitId)
      .eq("wornAt", timestamp)
      .limit(1);

    if (existingLog && existingLog.length > 0) {
      return NextResponse.json(
        { error: "This outfit is already logged for this date" },
        { status: 400 },
      );
    }

    const { data: outfitItems } = await supabase
      .from("OutfitClothes")
      .select("clothesId")
      .eq("outfitId", outfitId);

    if (!outfitItems || outfitItems.length === 0) {
      return NextResponse.json(
        { error: "Outfit has no items" },
        { status: 400 },
      );
    }

    const clothesIds = outfitItems.map((item) => item.clothesId);

    const logs = clothesIds.map((clothesId) => ({
      userId: session.user?.id,
      clothesId,
      outfitId,
      wornAt: timestamp,
      occasion,
      weather,
      temperature: temperature ? parseInt(temperature) : null,
      location,
      notes,
    }));

    const { error } = await supabase.from("WearLog").insert(logs);

    if (error) throw error;

    // Update both outfit and individual clothes stats
    await refreshWearStats(supabase, session.user.id, {
      clothesIds,
      outfitId,
      outfitDetails: { weather, temperature, location },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json(
      { error: getErrorMessage(error) },
      { status: 500 },
    );
  }
}

export async function PUT(req: Request) {
  const session = await auth();

  if (!session?.user?.id)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { success, reset } = await apiLimiter().limit(
    `user:${session.user.id}`,
  );

  if (!success) return rateLimitResponse(reset);

  const body = await req.json();
  const {
    originalDate,
    outfitId,
    newDate,
    occasion,
    weather,
    temperature,
    location,
    notes,
  } = body;
  const oldTimestamp = `${originalDate}T12:00:00`;
  const newTimestamp = `${newDate}T12:00:00`;

  const supabase = getSupabaseServer();

  try {
    if (!(await ownsOutfit(supabase, session.user.id, outfitId))) {
      return outfitNotFound();
    }

    // IMPROVED: Check for conflicts if changing date
    if (originalDate !== newDate) {
      const { data: existingLog } = await supabase
        .from("WearLog")
        .select("id")
        .eq("userId", session.user.id)
        .eq("outfitId", outfitId)
        .eq("wornAt", newTimestamp)
        .limit(1);

      if (existingLog && existingLog.length > 0) {
        return NextResponse.json(
          { error: "This outfit is already logged for the new date" },
          { status: 400 },
        );
      }
    }

    // Get affected clothes IDs before update
    const { data: affectedLogs } = await supabase
      .from("WearLog")
      .select("clothesId")
      .eq("userId", session.user.id)
      .eq("outfitId", outfitId)
      .eq("wornAt", oldTimestamp);

    const clothesIds = affectedLogs?.map((log: any) => log.clothesId) || [];

    const { error } = await supabase
      .from("WearLog")
      .update({
        wornAt: newTimestamp,
        occasion,
        weather,
        temperature: temperature ? parseInt(temperature) : null,
        location,
        notes,
      })
      .eq("userId", session.user.id)
      .eq("outfitId", outfitId)
      .eq("wornAt", oldTimestamp);

    if (error) throw error;

    // Update stats
    await refreshWearStats(supabase, session.user.id, {
      clothesIds,
      outfitId,
      outfitDetails: { weather, temperature, location },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json(
      { error: getErrorMessage(error) },
      { status: 500 },
    );
  }
}

export async function DELETE(req: Request) {
  const session = await auth();

  if (!session?.user?.id)
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });

  const { success, reset } = await apiLimiter().limit(
    `user:${session.user.id}`,
  );

  if (!success) return rateLimitResponse(reset);

  const { searchParams } = new URL(req.url);
  const outfitId = searchParams.get("outfitId");
  const date = searchParams.get("date");

  if (!outfitId || !date)
    return NextResponse.json({ error: "Missing params" }, { status: 400 });

  const supabase = getSupabaseServer();
  const timestamp = `${date}T12:00:00`;

  try {
    if (!(await ownsOutfit(supabase, session.user.id, outfitId))) {
      return outfitNotFound();
    }

    // Get affected clothes IDs before deletion
    const { data: affectedLogs } = await supabase
      .from("WearLog")
      .select("clothesId")
      .eq("userId", session.user.id)
      .eq("outfitId", outfitId)
      .eq("wornAt", timestamp);

    const clothesIds = affectedLogs?.map((log: any) => log.clothesId) || [];

    const { error } = await supabase
      .from("WearLog")
      .delete()
      .eq("userId", session.user.id)
      .eq("outfitId", outfitId)
      .eq("wornAt", timestamp);

    if (error) throw error;

    // Update stats after deletion
    await refreshWearStats(supabase, session.user.id, {
      clothesIds,
      outfitId,
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json(
      { error: getErrorMessage(error) },
      { status: 500 },
    );
  }
}
