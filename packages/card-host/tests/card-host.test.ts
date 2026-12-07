import { describe, expect, it } from 'vite-plus/test';
import { assertHealthyCard, HOST_PROFILES, sandboxCsp, type RenderedCard } from '../src/index.ts';

function healthyCard(overrides: Partial<RenderedCard> = {}): RenderedCard {
  return {
    text: 'Calendar events',
    heights: [80, 320],
    sizedAfterResult: true,
    errors: [],
    cspViolations: [],
    layout: {
      clientWidth: 420,
      scrollWidth: 420,
      clientHeight: 320,
      scrollHeight: 320,
      reportedHeight: 320,
      horizontalOverflow: false,
      verticalOverflow: false,
    },
    screenshot: Buffer.alloc(0),
    html: '<article>Calendar events</article>',
    openedLinks: [],
    navigated: false,
    ...overrides,
  };
}

describe('card-host helpers', () => {
  it('defines narrow Claude and wide ChatGPT host profiles', () => {
    expect(HOST_PROFILES['claude-inline'].width).toBe(420);
    expect(HOST_PROFILES['chatgpt-inline'].width).toBe(680);
  });

  it('builds a locked-down sandbox CSP header', () => {
    const header = sandboxCsp({ connectDomains: [], resourceDomains: [], frameDomains: [] });
    expect(header).toContain("frame-src 'none'");
    expect(header).toContain("object-src 'none'");
  });

  it('accepts a healthy rendered card', () => {
    expect(() => assertHealthyCard(healthyCard(), 'calendar')).not.toThrow();
  });

  it('rejects console errors, CSP violations, missing resize, overflow, and navigation', () => {
    expect(() =>
      assertHealthyCard(healthyCard({ errors: ['Uncaught Error'] }), 'calendar'),
    ).toThrow('console errors');

    expect(() =>
      assertHealthyCard(
        healthyCard({ cspViolations: ['connect-src (https://evil.example)'] }),
        'calendar',
      ),
    ).toThrow('CSP violations');

    expect(() => assertHealthyCard(healthyCard({ sizedAfterResult: false }), 'calendar')).toThrow(
      'did not report its size',
    );

    expect(() =>
      assertHealthyCard(
        healthyCard({
          layout: {
            ...healthyCard().layout,
            scrollWidth: 510,
            horizontalOverflow: true,
          },
        }),
        'calendar',
      ),
    ).toThrow('horizontal overflow');

    expect(() =>
      assertHealthyCard(
        healthyCard({
          layout: {
            ...healthyCard().layout,
            scrollHeight: 450,
            verticalOverflow: true,
          },
        }),
        'calendar',
      ),
    ).toThrow('vertical overflow');

    expect(() => assertHealthyCard(healthyCard({ navigated: true }), 'calendar')).toThrow(
      'unexpectedly navigated',
    );
  });
});
