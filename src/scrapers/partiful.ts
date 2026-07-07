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

/** Shape of pageProps.event on an individual event page's __NEXT_DATA__ — used as a fallback
 *  when the page has no JSON-LD Event block. Distinct from PartifulEventRaw (search-page shape):
 *  image and locationInfo are structured differently here. */
interface PartifulSingleEventRaw {
  id: string;
  title: string;
  description?: string;
  startDate: string;
  endDate?: string;
  image?: { url?: string };
  locationInfo?: { type?: string; mapsInfo?: { approximateLocation?: string } };
  status?: string;
  visibility?: string;
  owners?: { id: string; path?: string }[];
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
      return await this.parseEventPage(await res.text());
    } catch {
      return null;
    }
  }

  /** Parse an individual Partiful event page: prefer the JSON-LD Event block, falling back to
   *  __NEXT_DATA__ (same mechanism the search-page scraper uses) when JSON-LD is absent. */
  async parseEventPage(html: string): Promise<EventItem | null> {
    const jsonLd = this.parseEventJsonLd(html);
    if (jsonLd) return this.normalizeJsonLdEvent(jsonLd, new Date().toISOString());

    const nextData = this.parseEventNextData(html);
    if (nextData) return this.normalizeSingleEventNextData(nextData, new Date().toISOString());

    console.warn(`[partiful] no JSON-LD or __NEXT_DATA__ Event found for event page`);
    return null;
  }

  /** Resolve a Partiful user's display name via their public profile page — best-effort,
   *  used to enrich __NEXT_DATA__ owners[] (which only expose ids) with names. */
  private async fetchOrganizerName(userId: string): Promise<string | null> {
    try {
      const res = await this.fetch(`https://partiful.com/u/${userId}`, { headers: HEADERS });
      if (!res.ok) return null;
      const html = await res.text();
      const $ = cheerio.load(html);
      const raw = $('script#__NEXT_DATA__').html();
      if (!raw) return null;
      const data = JSON.parse(raw) as { props?: { pageProps?: { user?: { name?: string } } } };
      return data.props?.pageProps?.user?.name ?? null;
    } catch {
      return null;
    }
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

  /** Extract pageProps.event from #__NEXT_DATA__ on an individual event page. */
  private parseEventNextData(html: string): PartifulSingleEventRaw | null {
    const $ = cheerio.load(html);
    const raw = $('script#__NEXT_DATA__').html();
    if (!raw) return null;
    try {
      const data = JSON.parse(raw) as { props?: { pageProps?: { event?: PartifulSingleEventRaw } } };
      const ev = data.props?.pageProps?.event;
      if (!ev?.id || !ev.title || !ev.startDate) return null;
      return ev;
    } catch {
      return null;
    }
  }

  /** Map a single-event-page __NEXT_DATA__ entry to the canonical EventItem shape. owners[] only
   *  expose ids, so organizer names are resolved via a best-effort fetch to each owner's public
   *  profile page — a failed lookup just omits that organizer, it doesn't fail the event. */
  private async normalizeSingleEventNextData(ev: PartifulSingleEventRaw, scrapedAt: string): Promise<EventItem> {
    const address = ev.locationInfo?.mapsInfo?.approximateLocation;
    const venue: VenueInfo | undefined = address ? { address } : undefined;
    const isOnline = ev.locationInfo?.type === 'online';
    const desc = stripHtml(ev.description ?? '');

    const owners = ev.owners ?? [];
    const names = await Promise.all(owners.map((o) => this.fetchOrganizerName(o.id)));
    const organizers: OrganizerInfo[] = owners
      .map((o, i): OrganizerInfo | null =>
        names[i] ? { name: names[i]!, url: `https://partiful.com/u/${o.id}` } : null,
      )
      .filter((o): o is OrganizerInfo => o !== null);
    const organizer = organizers.length ? organizers.map((o) => o.name).join(', ') : undefined;

    return {
      name: ev.title,
      url: `https://partiful.com/e/${ev.id}`,
      startAt: parseDate(ev.startDate),
      endDate: ev.endDate ? parseDate(ev.endDate) : undefined,
      description: desc,
      location: address ?? buildLocation(undefined, undefined),
      venue,
      isOnline,
      format: detectFormat(ev.title, desc),
      isFree: false,
      ticketPrice: undefined,
      imageUrl: ev.image?.url,
      organizer,
      organizers: organizers.length ? organizers : undefined,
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
