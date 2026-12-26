import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { HelpArticleBody } from './HelpArticleBody';

const SOURCE = `# Set up tax

Intro paragraph.

:::market GB
Prices include **VAT**.
:::

:::market US
Add your combined sales tax rate.
:::

:::note
Check with your accountant.
:::

:::details Printer offline
Turn it off and on.
:::

Placeholder [LEGAL: governing law] here.
`;

describe('HelpArticleBody', () => {
  it('renders market blocks under headings, callouts, details and legal markers', () => {
    const html = renderToStaticMarkup(<HelpArticleBody source={SOURCE} />);
    expect(html).toContain('<h2');
    expect(html).toContain('In the UK');
    expect(html).toContain('In the US');
    expect(html).toContain('VAT');
    expect(html).toContain('Check with your accountant');
    expect(html).toContain('Printer offline');
    expect(html).toContain('Legal text needed');
    expect(html).toContain('governing law');
    expect(html).not.toContain(':::');
  });

  it('shows only the chosen market', () => {
    const html = renderToStaticMarkup(<HelpArticleBody source={SOURCE} market="GB" />);
    expect(html).toContain('In the UK');
    expect(html).not.toContain('In the US');
  });
});
