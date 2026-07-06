import { chromium } from 'playwright';
import * as cheerio from 'cheerio';
import type { EventItem, VenueInfo, OrganizerInfo } from '../types';
import { parseDate, stripHtml, detectFormat, buildLocation } from '../utils/normalize';
import { BaseScraper, ScraperOptions } from './base';

const HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml',
  'Accept-Language': 'en-US,en;q=0.9',
};

interface PartifulJsonLdEvent {
  '@type': string;
  name?: string;
  url?: string;
  startDate?: string;
  endDate?: string;
  description?: string;
  eventAttendanceMode?: string;
  image?: string;
  organizer?: { name?: string; url?: string }[];
  location?: { address?: string };
}

interface PartifulMapsInfo {
  name?: string;
  addressLines?: string[];
  approximateLocation?: { lat?: number; lng?: number };
  googleMapsUrl?: string;
}

interface PartifulLocationInfo {
  type?: string; // 'structured', 'online', etc.
  displayName?: string;
  displayAddressLines?: string[];
  mapsInfo?: PartifulMapsInfo;
}

interface PartifulEventRaw {
  id: string;
  title: string;
  description?: string;
  startDate: string;
  endDate?: string;
  timezone?: string;
  hostName?: string;
  image?: string;
  isPublic?: boolean;
  status?: string;
  locationInfo?: PartifulLocationInfo;
}

interface PartifulSectionItem {
  id: string;
  type: string;
  event?: PartifulEventRaw;
}

interface PartifulSection {
  id: string;
  title: string;
  region?: string;
  items: PartifulSectionItem[];
}

interface PartifulNextData {
  props?: {
    pageProps?: {
      // trendingSections values are section objects (not arrays of events)
      trendingSections?: Record<string, PartifulSection>;
      events?: PartifulEventRaw[];
    };
  };
}

export class PartifulScraper extends BaseScraper {
  constructor(options: ScraperOptions) {
    super(options);
  }

  async scrape(): Promise<EventItem[]> {
    const browser = await chromium.launch({ headless: true });
    try {
      const context = await browser.newContext({
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      });
      const page = await context.newPage();

      await this.randomDelay();
      await page.goto('https://partiful.com/explore', {
        waitUntil: 'domcontentloaded',
        timeout: 30000,
      });

      // Partiful is a Next.js SSG app — trending data is in __NEXT_DATA__
      const nextData = await page.evaluate((): unknown => {
        const el = document.getElementById('__NEXT_DATA__');
        if (!el || !el.textContent) return null;
        try { return JSON.parse(el.textContent); } catch { return null; }
      });

      const sectionKeys = (nextData as PartifulNextData)?.props?.pageProps?.trendingSections
        ? Object.keys((nextData as PartifulNextData).props!.pageProps!.trendingSections!)
        : [];
      console.log(`[partiful] __NEXT_DATA__ found=${!!nextData} sectionKeys=${JSON.stringify(sectionKeys)}`);

      if (!nextData) return [];
      return this.extractFromNextData(nextData as PartifulNextData);
    } finally {
      await browser.close();
    }
  }

  /** Fetch and parse a single Partiful event page directly (no search crawl, no Playwright —
   *  the JSON-LD Event block is present in the initial server-rendered HTML). */
  async scrapeEventUrl(url: string): Promise<EventItem | null> {
    try {
      const res = await this.withRetry(() => this.fetch(url, { headers: HEADERS }));
      if (!res.ok) return null;
      return this.parseEventPage(await res.text());
    } catch {
      return null;
    }
  }

  /** Parse the Event JSON-LD block from an individual Partiful event page. */
  parseEventPage(html: string): EventItem | null {
    const ev = this.parseEventJsonLd(html);
    if (!ev) {
      console.warn(`[partiful] no JSON-LD Event found for event page`);
      return null;
    }
    return this.normalizeJsonLdEvent(ev, new Date().toISOString());
  }

  /** Extract the first @type Event block from <script type="application/ld+json"> tags. */
  private parseEventJsonLd(html: string): PartifulJsonLdEvent | null {
    const $ = cheerio.load(html);
    let result: PartifulJsonLdEvent | null = null;
    $('script[type="application/ld+json"]').each((_, el) => {
      if (result) return false;
      try {
        const raw: unknown = JSON.parse($(el).html() ?? '{}');
        const entries = Array.isArray(raw) ? raw : [raw];
        for (const ev of entries as PartifulJsonLdEvent[]) {
          if (ev['@type'] !== 'Event' || !ev.name || !ev.url || !ev.startDate) continue;
          result = ev;
          return false;
        }
      } catch {
        // malformed JSON-LD — skip
      }
    });
    return result;
  }

  /** Map a JSON-LD event entry (from an individual event page) to the canonical EventItem shape. */
  private normalizeJsonLdEvent(ev: PartifulJsonLdEvent, scrapedAt: string): EventItem {
    const address = ev.location?.address;
    const venue: VenueInfo | undefined = address ? { address } : undefined;
    const isOnline = ev.eventAttendanceMode?.includes('OnlineEventAttendanceMode') ?? false;
    const desc = stripHtml(ev.description ?? '');
    const organizer = ev.organizer?.map((o) => o.name).filter(Boolean).join(', ') || undefined;
    const organizers: OrganizerInfo[] | undefined = ev.organizer
      ?.filter((o): o is { name: string; url?: string } => !!o.name)
      .map((o) => ({ name: o.name, url: o.url }));

    return {
      name: ev.name!,
      url: ev.url!,
      startAt: parseDate(ev.startDate!),
      endDate: ev.endDate ? parseDate(ev.endDate) : undefined,
      description: desc,
      location: address ?? buildLocation(undefined, undefined),
      venue,
      isOnline,
      format: detectFormat(ev.name!, desc),
      isFree: false,
      ticketPrice: undefined,
      imageUrl: ev.image,
      organizer,
      organizers: organizers?.length ? organizers : undefined,
      source: 'partiful' as const,
      scrapedAt,
    };
  }

  extractFromNextData(data: PartifulNextData): EventItem[] {
    const pageProps = data?.props?.pageProps;
    if (!pageProps) return [];

    const rawEvents: PartifulEventRaw[] = [];

    // trendingSections[city] = { items: [{ event: {...} }] }
    const sections = pageProps.trendingSections;
    if (sections && typeof sections === 'object') {
      for (const section of Object.values(sections)) {
        if (!section?.items) continue;
        for (const item of section.items) {
          if (item?.event?.id) rawEvents.push(item.event);
        }
      }
    }

    // fallback: flat events array
    if (Array.isArray(pageProps.events)) {
      rawEvents.push(...pageProps.events);
    }

    // deduplicate by id
    const seen = new Set<string>();
    const unique = rawEvents.filter((ev) => {
      if (!ev.id || seen.has(ev.id)) return false;
      seen.add(ev.id);
      return true;
    });

    const query = this.input.query?.toLowerCase();
    const now = new Date().toISOString();

    return unique
      .filter((ev) => ev.isPublic !== false && ev.status !== 'CANCELLED')
      .filter((ev) => {
        if (!query) return true;
        const text = `${ev.title} ${ev.description ?? ''}`.toLowerCase();
        return text.includes(query);
      })
      .slice(0, this.maxResults)
      .map((ev) => this.normalizeEvent(ev, now));
  }

  private normalizeEvent(ev: PartifulEventRaw, scrapedAt: string): EventItem {
    const loc = ev.locationInfo;
    const isOnline = loc?.type === 'online';
    const address = loc?.displayAddressLines?.join(', ') || loc?.displayName;
    const venue: VenueInfo | undefined = address
      ? { name: loc?.displayName, address }
      : undefined;

    const desc = stripHtml(ev.description ?? '');

    return {
      url: `https://partiful.com/e/${ev.id}`,
      name: ev.title,
      startAt: parseDate(ev.startDate),
      endDate: ev.endDate ? parseDate(ev.endDate) : undefined,
      description: desc,
      location: address ?? buildLocation(undefined, undefined),
      venue,
      isOnline,
      format: detectFormat(ev.title, desc),
      isFree: false,
      ticketPrice: undefined,
      imageUrl: ev.image,
      organizer: ev.hostName,
      source: 'partiful' as const,
      scrapedAt,
    };
  }
}
