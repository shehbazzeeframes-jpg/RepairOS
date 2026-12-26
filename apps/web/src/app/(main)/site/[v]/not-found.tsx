import { Button } from '@astryxdesign/core/Button';
import { EmptyState } from '@astryxdesign/core/EmptyState';
import { Section } from '@astryxdesign/core/Section';
import { SiteFrame } from '@/components/site/SiteFrame';

/** Unknown `/legal/x`, `/help/x`, `/help/c/x` (spec §2.7): the not-found view inside the site frame. */
export default function SiteNotFound() {
  return (
    <SiteFrame section="help">
      <Section variant="transparent" padding={10}>
        <EmptyState
          headingLevel={1}
          title="Page not found"
          description="This page doesn't exist or has moved."
          actions={
            <>
              <Button label="Help center" href="/help" variant="primary" />
              <Button label="Home" href="/" variant="secondary" />
            </>
          }
        />
      </Section>
    </SiteFrame>
  );
}
