import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

/*
  There is no health endpoint here, and this route must not become one by
  accident: a 200 would claim a probe scope that has never been defined.
  The conventional path answers in JSON instead of the HTML 404 page so a
  machine caller gets a parseable pointer to the real status surface.
*/
export function GET() {
  return NextResponse.json(
    { code: "NOT_FOUND", see: "/api/status" },
    { status: 404, headers: { "Cache-Control": "no-store" } },
  );
}
