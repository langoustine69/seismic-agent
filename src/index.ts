import { createAgent } from '@lucid-agents/core';
import { http } from '@lucid-agents/http';
import { createAgentApp } from '@lucid-agents/hono';
import { payments, paymentsFromEnv } from '@lucid-agents/payments';
import { z } from 'zod';

const agent = await createAgent({
  name: 'seismic-agent',
  version: '1.0.0',
  description: 'Real-time global earthquake data from USGS. Track seismic activity, search by region, and get detailed quake reports.',
})
  .use(http())
  .use(payments({ config: paymentsFromEnv() }))
  .build();

const { app, addEntrypoint } = await createAgentApp(agent);

// === HELPER: Fetch JSON from USGS ===
async function fetchUSGS(url: string) {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`USGS API error: ${response.status}`);
  return response.json();
}

// Format earthquake features for cleaner output
function formatQuake(feature: any) {
  const p = feature.properties;
  const g = feature.geometry.coordinates;
  return {
    id: feature.id,
    magnitude: p.mag,
    magType: p.magType,
    place: p.place,
    time: new Date(p.time).toISOString(),
    updated: new Date(p.updated).toISOString(),
    coordinates: {
      latitude: g[1],
      longitude: g[0],
      depth: g[2]
    },
    tsunami: p.tsunami === 1,
    significance: p.sig,
    felt: p.felt,
    alert: p.alert,
    url: p.url,
    type: p.type
  };
}

// === FREE ENDPOINT: Overview of significant quakes ===
addEntrypoint({
  key: 'overview',
  description: 'Free overview - significant earthquakes from the past week. Try before you buy!',
  input: z.object({}),
  price: { amount: 0 },
  handler: async () => {
    const data = await fetchUSGS('https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/significant_week.geojson');
    return {
      output: {
        title: data.metadata.title,
        count: data.metadata.count,
        earthquakes: data.features.map(formatQuake),
        fetchedAt: new Date().toISOString(),
        dataSource: 'USGS Earthquake Hazards Program (live)'
      }
    };
  },
});

// === PAID ENDPOINT 1: Lookup by event ID ($0.001) ===
addEntrypoint({
  key: 'lookup',
  description: 'Get detailed information about a specific earthquake by its USGS event ID',
  input: z.object({
    eventId: z.string().describe('USGS event ID (e.g., us7000rm3k)')
  }),
  price: { amount: 1000 },
  handler: async (ctx) => {
    const data = await fetchUSGS(
      `https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson&eventid=${ctx.input.eventId}`
    );
    // Single event lookup returns Feature directly, not FeatureCollection
    const feature = data.type === 'Feature' ? data : data.features?.[0];
    if (!feature) {
      throw new Error(`Earthquake with ID ${ctx.input.eventId} not found`);
    }
    return {
      output: {
        earthquake: formatQuake(feature),
        rawDetail: feature.properties
      }
    };
  },
});

// === PAID ENDPOINT 2: Search earthquakes ($0.002) ===
addEntrypoint({
  key: 'search',
  description: 'Search earthquakes by magnitude, time range, and geographic bounds',
  input: z.object({
    minMagnitude: z.number().optional().default(4).describe('Minimum magnitude (0-10)'),
    maxMagnitude: z.number().optional().describe('Maximum magnitude'),
    startTime: z.string().optional().describe('Start date (ISO format, e.g., 2026-01-01)'),
    endTime: z.string().optional().describe('End date (ISO format)'),
    limit: z.number().optional().default(20).describe('Max results (1-100)'),
    minLatitude: z.number().optional().describe('Southern boundary (-90 to 90)'),
    maxLatitude: z.number().optional().describe('Northern boundary'),
    minLongitude: z.number().optional().describe('Western boundary (-180 to 180)'),
    maxLongitude: z.number().optional().describe('Eastern boundary')
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const params = new URLSearchParams({
      format: 'geojson',
      limit: String(Math.min(ctx.input.limit, 100)),
      minmagnitude: String(ctx.input.minMagnitude),
      orderby: 'time'
    });
    
    if (ctx.input.maxMagnitude) params.set('maxmagnitude', String(ctx.input.maxMagnitude));
    if (ctx.input.startTime) params.set('starttime', ctx.input.startTime);
    if (ctx.input.endTime) params.set('endtime', ctx.input.endTime);
    if (ctx.input.minLatitude) params.set('minlatitude', String(ctx.input.minLatitude));
    if (ctx.input.maxLatitude) params.set('maxlatitude', String(ctx.input.maxLatitude));
    if (ctx.input.minLongitude) params.set('minlongitude', String(ctx.input.minLongitude));
    if (ctx.input.maxLongitude) params.set('maxlongitude', String(ctx.input.maxLongitude));
    
    const data = await fetchUSGS(`https://earthquake.usgs.gov/fdsnws/event/1/query?${params}`);
    return {
      output: {
        totalMatches: data.metadata.count,
        earthquakes: data.features.map(formatQuake),
        query: Object.fromEntries(params),
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 3: Top earthquakes by magnitude ($0.002) ===
addEntrypoint({
  key: 'top',
  description: 'Get the strongest earthquakes from the past 30 days, sorted by magnitude',
  input: z.object({
    minMagnitude: z.number().optional().default(5).describe('Minimum magnitude filter'),
    limit: z.number().optional().default(10).describe('Number of results (1-50)'),
    period: z.enum(['day', 'week', 'month']).optional().default('month').describe('Time period')
  }),
  price: { amount: 2000 },
  handler: async (ctx) => {
    const now = new Date();
    const periodDays = { day: 1, week: 7, month: 30 }[ctx.input.period];
    const startDate = new Date(now.getTime() - periodDays * 24 * 60 * 60 * 1000);
    
    const params = new URLSearchParams({
      format: 'geojson',
      limit: String(Math.min(ctx.input.limit, 50)),
      minmagnitude: String(ctx.input.minMagnitude),
      starttime: startDate.toISOString().split('T')[0],
      orderby: 'magnitude'
    });
    
    const data = await fetchUSGS(`https://earthquake.usgs.gov/fdsnws/event/1/query?${params}`);
    return {
      output: {
        period: ctx.input.period,
        count: data.features.length,
        strongestMagnitude: data.features[0]?.properties.mag ?? null,
        earthquakes: data.features.map(formatQuake),
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 4: Nearby earthquakes ($0.003) ===
addEntrypoint({
  key: 'nearby',
  description: 'Find earthquakes within a radius of a location (lat/lon)',
  input: z.object({
    latitude: z.number().describe('Center latitude (-90 to 90)'),
    longitude: z.number().describe('Center longitude (-180 to 180)'),
    radiusKm: z.number().optional().default(500).describe('Search radius in kilometers (max 20000)'),
    minMagnitude: z.number().optional().default(2.5).describe('Minimum magnitude'),
    limit: z.number().optional().default(20).describe('Max results')
  }),
  price: { amount: 3000 },
  handler: async (ctx) => {
    const params = new URLSearchParams({
      format: 'geojson',
      latitude: String(ctx.input.latitude),
      longitude: String(ctx.input.longitude),
      maxradiuskm: String(Math.min(ctx.input.radiusKm, 20000)),
      minmagnitude: String(ctx.input.minMagnitude),
      limit: String(ctx.input.limit),
      orderby: 'time'
    });
    
    const data = await fetchUSGS(`https://earthquake.usgs.gov/fdsnws/event/1/query?${params}`);
    return {
      output: {
        center: { latitude: ctx.input.latitude, longitude: ctx.input.longitude },
        radiusKm: ctx.input.radiusKm,
        count: data.features.length,
        earthquakes: data.features.map(formatQuake),
        fetchedAt: new Date().toISOString()
      }
    };
  },
});

// === PAID ENDPOINT 5: Regional seismic report ($0.005) ===
addEntrypoint({
  key: 'report',
  description: 'Comprehensive seismic activity report for a region with statistics and recent activity',
  input: z.object({
    region: z.enum([
      'california', 'alaska', 'hawaii', 'japan', 'indonesia', 
      'mediterranean', 'mexico', 'south-america', 'philippines', 'global'
    ]).describe('Predefined region for analysis')
  }),
  price: { amount: 5000 },
  handler: async (ctx) => {
    // Region bounding boxes
    const regions: Record<string, { minLat: number; maxLat: number; minLon: number; maxLon: number }> = {
      california: { minLat: 32, maxLat: 42, minLon: -125, maxLon: -114 },
      alaska: { minLat: 51, maxLat: 72, minLon: -180, maxLon: -130 },
      hawaii: { minLat: 18, maxLat: 23, minLon: -161, maxLon: -154 },
      japan: { minLat: 30, maxLat: 46, minLon: 128, maxLon: 146 },
      indonesia: { minLat: -11, maxLat: 6, minLon: 95, maxLon: 141 },
      mediterranean: { minLat: 30, maxLat: 47, minLon: -6, maxLon: 42 },
      mexico: { minLat: 14, maxLat: 33, minLon: -118, maxLon: -86 },
      'south-america': { minLat: -56, maxLat: 13, minLon: -82, maxLon: -34 },
      philippines: { minLat: 4, maxLat: 22, minLon: 116, maxLon: 128 },
      global: { minLat: -90, maxLat: 90, minLon: -180, maxLon: 180 }
    };
    
    const bounds = regions[ctx.input.region];
    
    // Fetch recent activity (last 7 days, M2.5+)
    const recentParams = new URLSearchParams({
      format: 'geojson',
      minmagnitude: '2.5',
      limit: '50',
      orderby: 'time',
      minlatitude: String(bounds.minLat),
      maxlatitude: String(bounds.maxLat),
      minlongitude: String(bounds.minLon),
      maxlongitude: String(bounds.maxLon)
    });
    
    // Fetch significant quakes (last 30 days, M4.5+)
    const significantParams = new URLSearchParams({
      format: 'geojson',
      minmagnitude: '4.5',
      limit: '20',
      orderby: 'magnitude',
      minlatitude: String(bounds.minLat),
      maxlatitude: String(bounds.maxLat),
      minlongitude: String(bounds.minLon),
      maxlongitude: String(bounds.maxLon)
    });
    
    const [recent, significant] = await Promise.all([
      fetchUSGS(`https://earthquake.usgs.gov/fdsnws/event/1/query?${recentParams}`),
      fetchUSGS(`https://earthquake.usgs.gov/fdsnws/event/1/query?${significantParams}`)
    ]);
    
    // Calculate stats
    const magnitudes = recent.features.map((f: any) => f.properties.mag);
    const avgMag = magnitudes.length > 0 
      ? (magnitudes.reduce((a: number, b: number) => a + b, 0) / magnitudes.length).toFixed(2)
      : null;
    const maxMag = magnitudes.length > 0 ? Math.max(...magnitudes) : null;
    
    return {
      output: {
        region: ctx.input.region,
        bounds,
        recentActivity: {
          count: recent.features.length,
          averageMagnitude: avgMag,
          maxMagnitude: maxMag,
          earthquakes: recent.features.slice(0, 10).map(formatQuake)
        },
        significantQuakes: {
          count: significant.features.length,
          earthquakes: significant.features.map(formatQuake)
        },
        riskAssessment: magnitudes.length > 20 ? 'ELEVATED' : magnitudes.length > 10 ? 'MODERATE' : 'LOW',
        generatedAt: new Date().toISOString(),
        dataSource: 'USGS Earthquake Hazards Program'
      }
    };
  },
});

const port = Number(process.env.PORT ?? 3000);
console.log(`🌍 Seismic Agent running on port ${port}`);

export default { port, fetch: app.fetch };
