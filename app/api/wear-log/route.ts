import { NextResponse } from "next/server";

import { getSupabaseServer } from "@/lib/supabase-server";
import { auth } from "@/auth";
import { getErrorMessage } from "@/lib/utils/error";
import { apiLimiter, rateLimitResponse } from "@/lib/ratelimit";
import { refreshWearStats } from "@/lib/services/wear-stats";

export async function POST(req: Request) {
  const session = await auth();

  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  const { success, reset } = await apiLimiter().limit(
    `user:${session.user.id}`,
  );

  if (!success) return rateLimitResponse(reset);

  const body = await req.json();
  const { items, date } = body;

  if (!items || !Array.isArray(items)) {
    return NextResponse.json({ error: "Invalid items" }, { status: 400 });
  }

  const supabase = getSupabaseServer();

  try {
    const clothesIds = [...new Set<string>(items)];
    const { data: owned, error: ownedError } = await supabase
      .from("Clothes")
      .select("id")
      .eq("userId", session.user.id)
      .in("id", clothesIds);

    if (ownedError) throw ownedError;
    if (owned.length !== clothesIds.length) {
      return NextResponse.json({ error: "Item not found" }, { status: 404 });
    }

    // Prepare the logs
    const logs = clothesIds.map((itemId: string) => ({
      userId: session.user?.id,
      clothesId: itemId,
      wornAt: date || new Date().toISOString(),
    }));

    // Insert into WearLog table
    const { error } = await supabase.from("WearLog").insert(logs);

    if (error) throw error;

    await refreshWearStats(supabase, session.user.id, { clothesIds });

    return NextResponse.json({ success: true });
  } catch (error) {
    return NextResponse.json(
      { error: getErrorMessage(error) },
      { status: 500 },
    );
  }
}
