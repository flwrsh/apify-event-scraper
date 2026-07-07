import { Actor } from 'apify';
import type { InputSchema, EventItem, SourceId } from './types';
import { EventbriteScraper } from './scrapers/eventbrite';
import { MeetupScraper } from './scrapers/meetup';
import { LumaScraper } from './scrapers/luma';
import { PartifulScraper } from './scrapers/partiful';
import { HopinScraper } from './scrapers/hopin';
import { HumanitixScraper } from './scrapers/humanitix';
import { applyFilters } from './filters';
import { deduplicate } from './deduplicator';

// meetup omitted: Cloudflare Bot Management blocks datacenter IPs unconditionally
const DEFAULT_SOURCES: SourceId[] = ['eventbrite', 'luma', 'partiful', 'hopin', 'humanitix'];

interface RunStats {
  source: SourceId;
  fetched: number;
  filtered: number;
  errors: number;
}

async function main(): Promise<void> {
  await Actor.init();
  try {
    const rawInput = await Actor.getInput<Partial<InputSchema>>();
    const input: InputSchema = {
      sources: rawInput?.sources ?? DEFAULT_SOURCES,
      eventUrls: rawInput?.eventUrls,
      query: rawInput?.query,
      location: rawInput?.location,
      dateFrom: rawInput?.dateFrom,
      dateTo: rawInput?.dateTo,
      eventTypes: rawInput?.eventTypes,
      industries: rawInput?.industries,
      format: rawInput?.format ?? 'both',
      priceType: rawInput?.priceType ?? 'both',
      language: rawInput?.language,
      maxResults: rawInput?.maxResults ?? 200,
      maxResultsPerSource: rawInput?.maxResultsPerSource ?? 50,
    };

    const allEvents: EventItem[] = [];
    const stats: RunStats[] = [];

    if (input.eventUrls?.length) {
      // eventUrls means "fetch exactly these event pages" — skip the source search-crawl entirely.
      const partifulUrls = input.eventUrls.filter((url) => {
        try {
          return new URL(url).hostname.includes('partiful.com');
        } catch {
          return false;
        }
      });

      for (const url of input.eventUrls) {
        if (!partifulUrls.includes(url)) {
          console.warn(`[main] skipping unsupported event URL: ${url}`);
        }
      }

      const urlResults = await Promise.allSettled(
        partifulUrls.map((url) => new PartifulScraper({ input }).scrapeEventUrl(url)),
      );

      const urlEvents: EventItem[] = [];
      let urlErrors = 0;
      for (let i = 0; i < urlResults.length; i++) {
        const result = urlResults[i];
        if (result.status === 'fulfilled' && result.value) {
          urlEvents.push(result.value);
        } else if (result.status === 'rejected') {
          urlErrors++;
          console.error(`[partiful] scrapeEventUrl failed for ${partifulUrls[i]}:`, result.reason);
        }
      }

      const filtered = applyFilters(urlEvents, input);
      stats.push({ source: 'partiful', fetched: urlEvents.length, filtered: filtered.length, errors: urlErrors });
      allEvents.push(...filtered);
      console.log(`[partiful] eventUrls fetched=${urlEvents.length} filtered=${filtered.length}`);
    } else {
      const scraperMap: Record<SourceId, () => Promise<EventItem[]>> = {
        eventbrite: () => new EventbriteScraper({ input }).scrape(),
        meetup: () => new MeetupScraper({ input }).scrape(),
        luma: () => new LumaScraper({ input }).scrape(),
        partiful: () => new PartifulScraper({ input }).scrape(),
        hopin: () => new HopinScraper({ input }).scrape(),
        humanitix: () => new HumanitixScraper({ input }).scrape(),
      };

      const results = await Promise.allSettled(
        input.sources.map(async (source) => {
          const events = await scraperMap[source]();
          return { source, events };
        }),
      );

      for (let i = 0; i < results.length; i++) {
        const result = results[i];
        const source = input.sources[i];
        if (result.status === 'fulfilled') {
          const { events } = result.value;
          const filtered = applyFilters(events, input);
          stats.push({ source, fetched: events.length, filtered: filtered.length, errors: 0 });
          allEvents.push(...filtered);
          console.log(`[${source}] fetched=${events.length} filtered=${filtered.length}`);
        } else {
          stats.push({ source, fetched: 0, filtered: 0, errors: 1 });
          console.error(`[${source}] failed:`, result.reason);
        }
      }
    }

    const deduped = deduplicate(allEvents).slice(0, input.maxResults);

    if (deduped.length === 0) {
      console.warn('Warning: no events matched the filters');
    }

    const dataset = await Actor.openDataset();
    await dataset.pushData(deduped);

    console.log(`Done. Total events after dedup: ${deduped.length}`);
    console.log('Per-source stats:', JSON.stringify(stats, null, 2));

    await Actor.exit();
  } catch (err) {
    console.error('Fatal error in main:', err);
    await Actor.exit({ exitCode: 1 });
  }
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(1);
});
