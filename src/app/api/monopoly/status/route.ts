import { NextResponse } from "next/server";
import { getMonopolyStatus } from "@/lib/parsers/providers/monopolyRunner";

export const runtime = "nodejs";

export async function GET() {
  const status = await getMonopolyStatus();
  return NextResponse.json(status, {
    headers: { "Cache-Control": "no-store" },
  });
}
