import { NextResponse } from 'next/server';
import { loadChangelog } from '@/lib/content/load';

/** Changelog and announcements (PB2, spec §0.2) as JSON for What's new and the announcement banner in the app. */
export const dynamic = 'force-static';

export function GET() {
  return NextResponse.json({ entries: loadChangelog() });
}
