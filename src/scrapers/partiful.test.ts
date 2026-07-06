import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { PartifulScraper } from './partiful';

const fixture = JSON.parse(
  readFileSync(join(__dirname, '__fixtures__/partiful.json'), 'utf-8')
);

const eventPageHtml = readFileSync(
  join(__dirname, '__fixtures__/partiful-event-page.html'),
  'utf-8'
);

const mockInput = {
  sources: ['partiful' as const],
  maxResults: 200,
  maxResultsPerSource: 50,
};

function makeMockFetch(body: string, status = 200): typeof globalThis.fetch {
  return vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    text: () => Promise.resolve(body),
  } as Response);
}

describe('PartifulScraper.extractFromNextData', () => {
  it('normalizes __NEXT_DATA__ fixture to EventItem[]', () => {
    const scraper = new PartifulScraper({ input: mockInput });
    const events = scraper.extractFromNextData(fixture);

    expect(events).toHaveLength(1);
    expect(events[0].name).toBe('NYC Founders Happy Hour');
    expect(events[0].isOnline).toBe(false);
    expect(events[0].organizer).toBe('Founders Network');
    expect(events[0].source).toBe('partiful');
    expect(events[0].scrapedAt).toBeTruthy();
    expect(events[0].url).toBe('https://partiful.com/e/evt-001');
    expect(events[0].endDate).toBe('2026-06-20T21:00:00.000Z');
  });

  it('virtual event → isOnline true', () => {
    const virtualFixture = {
      props: {
        pageProps: {
          trendingSections: {
            Online: {
              id: 'online-section',
              title: 'Online Events',
              items: [
                {
                  id: 'item-virtual-001',
                  type: 'event',
                  event: {
                    id: 'virtual-001',
                    title: 'Virtual Webinar',
                    startDate: '2026-07-01T10:00:00Z',
                    isPublic: true,
                    locationInfo: { type: 'online' },
                  },
                },
              ],
            },
          },
        },
      },
    };
    const scraper = new PartifulScraper({ input: mockInput });
    const events = scraper.extractFromNextData(virtualFixture);
    expect(events[0].isOnline).toBe(true);
  });

  it('private event filtered out', () => {
    const privateFixture = {
      props: {
        pageProps: {
          trendingSections: {
            NYC: {
              id: 'nyc-section',
              title: 'NYC Events',
              items: [
                {
                  id: 'item-private-001',
                  type: 'event',
                  event: {
                    id: 'private-001',
                    title: 'Private Party',
                    startDate: '2026-07-01T10:00:00Z',
                    isPublic: false,
                  },
                },
              ],
            },
          },
        },
      },
    };
    const scraper = new PartifulScraper({ input: mockInput });
    const events = scraper.extractFromNextData(privateFixture);
    expect(events).toHaveLength(0);
  });
});

describe('PartifulScraper.parseEventPage', () => {
  it('parses JSON-LD from an individual event page', () => {
    const scraper = new PartifulScraper({ input: mockInput });
    const event = scraper.parseEventPage(eventPageHtml);

    expect(event).not.toBeNull();
    expect(event!.name).toBe('The West Side Highway Run-In');
    expect(event!.url).toBe('https://partiful.com/e/WZKvv6OKB7dH4oOoQeCj');
    expect(event!.startAt).toBe('2026-08-12T22:00:00.000Z');
    expect(event!.isOnline).toBe(false);
    expect(event!.organizer).toBe('legday');
    expect(event!.organizers).toEqual([
      { name: 'legday', url: 'https://partiful.com/u/KueECMxKJTMws6GaSiMpBO7JJrU2' },
    ]);
    expect(event!.venue?.address).toContain('New York');
    expect(event!.source).toBe('partiful');
  });

  it('returns null when no JSON-LD Event block is present', () => {
    const scraper = new PartifulScraper({ input: mockInput });
    const html = `<html><head>
      <script type="application/ld+json">
      [{"@type":"Organization","name":"test"}]
      </script></head><body></body></html>`;
    expect(scraper.parseEventPage(html)).toBeNull();
  });

  it('pairs each organizer name with its own url when there are multiple co-hosts', () => {
    const scraper = new PartifulScraper({ input: mockInput });
    const html = `<html><head>
      <script type="application/ld+json">
      {
        "@type": "Event",
        "name": "Co-Hosted Mixer",
        "url": "https://partiful.com/e/co-hosted-mixer",
        "startDate": "2026-09-01T20:00:00.000Z",
        "organizer": [
          { "@type": "Person", "name": "Alice", "url": "https://partiful.com/u/alice" },
          { "@type": "Person", "name": "Bob", "url": "https://partiful.com/u/bob" }
        ]
      }
      </script></head><body></body></html>`;
    const event = scraper.parseEventPage(html);

    expect(event).not.toBeNull();
    expect(event!.organizer).toBe('Alice, Bob');
    expect(event!.organizers).toEqual([
      { name: 'Alice', url: 'https://partiful.com/u/alice' },
      { name: 'Bob', url: 'https://partiful.com/u/bob' },
    ]);
  });
});

describe('PartifulScraper.scrapeEventUrl', () => {
  it('fetches and parses a single event URL', async () => {
    const scraper = new PartifulScraper({ input: mockInput, fetchFn: makeMockFetch(eventPageHtml) });
    const event = await scraper.scrapeEventUrl('https://partiful.com/e/WZKvv6OKB7dH4oOoQeCj');

    expect(event).not.toBeNull();
    expect(event!.name).toBe('The West Side Highway Run-In');
  });

  it('returns null on non-ok response', async () => {
    const scraper = new PartifulScraper({ input: mockInput, fetchFn: makeMockFetch('', 404) });
    const event = await scraper.scrapeEventUrl('https://partiful.com/e/does-not-exist');
    expect(event).toBeNull();
  });
});
