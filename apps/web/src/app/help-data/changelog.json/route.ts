import { ChangelogEntry, type ChangelogFile } from '@repairos/contracts';
import { readContentDir } from '@/lib/content-files';

/** `/help-data/changelog.json` (spec sprint7 §0.2, §5.4, §10.2): `content/changelog/*.md` compiled at build time. */
export const dynamic = 'force-static';

export async function GET() {
  const files = await readContentDir('changelog');
  const entries = files.map((f) => {
    const parsed = ChangelogEntry.safeParse({ ...f.front, id: f.id, body: f.body });
    // Contract ask 11: a bad frontmatter fails the build instead of shipping a broken entry.
    if (!parsed.success) throw new Error(`content/changelog/${f.id}.md: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
    return parsed.data;
  });
  const body: ChangelogFile = { entries };
  return Response.json(body);
}
