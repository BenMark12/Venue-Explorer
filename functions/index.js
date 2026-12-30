const { onDocumentCreated } = require('firebase-functions/v2/firestore');
const { onCall, HttpsError } = require('firebase-functions/v2/https');
const { setGlobalOptions } = require('firebase-functions/v2');
const admin = require('firebase-admin');
const Anthropic = require('@anthropic-ai/sdk');

admin.initializeApp();
const db = admin.firestore();

setGlobalOptions({ maxInstances: 5, timeoutSeconds: 120, memory: '256MiB' });

const ENRICHMENT_PROMPT = (name, type, location) => `
You are a restaurant and bar research assistant. For the venue below, provide structured information in valid JSON only — no markdown, no explanation, just the raw JSON object.

Venue: "${name}"
Type: "${type}"
Location: "${location}"

Return this exact JSON structure:
{
  "michelin": {
    "listed": true or false,
    "stars": 0, 1, 2, or 3 (0 if listed in guide but no stars, null if not listed at all)
  },
  "worlds50best": {
    "listed": true or false,
    "rank": number or null
  },
  "priceRange": "£", "££", "£££", or "££££",
  "website": "url or null",
  "reviewSummary": "2-3 sentence summary of what critics and diners say about this venue. Be specific and factual.",
  "reviewExtracts": [
    "Publication or source: quote or paraphrase",
    "Publication or source: quote or paraphrase"
  ],
  "cuisineStyle": "brief description e.g. Modern British, Japanese Omakase",
  "knownFor": "one sentence on what this venue is best known for"
}

Be accurate. If you are not confident a venue is on the Michelin guide or World's 50 Best, set listed to false. Only include factual information you are confident about.
`;

// Hotels get their own enrichment shape. Keep in sync with enrich-venues.js and the
// drawer rendering in index.html.
const HOTEL_ENRICHMENT_PROMPT = (name, type, location) => `
You are a hotel research assistant. For the hotel below, provide structured information in valid JSON only — no markdown, no explanation, just the raw JSON object.

Hotel: "${name}"
Type: "${type}"
Location: "${location}"

Return this exact JSON structure:
{
  "michelinKeys": {
    "listed": true or false,
    "keys": 0, 1, 2, or 3 (0 if selected by the Michelin Guide without a Key, null if not listed at all)
  },
  "worlds50bestHotels": {
    "listed": true or false,
    "rank": number or null
  },
  "starRating": 1, 2, 3, 4, or 5 (official star rating), or null if unknown,
  "priceRange": "£", "££", "£££", or "££££" (per night, relative to the local market),
  "website": "url or null",
  "reviewSummary": "2-3 sentence summary of what critics and guests say about this hotel. Be specific and factual.",
  "reviewExtracts": [
    "Publication or source: quote or paraphrase",
    "Publication or source: quote or paraphrase"
  ],
  "hotelStyle": "brief description e.g. Boutique Georgian townhouse, Grand luxury palace hotel",
  "knownFor": "one sentence on what this hotel is best known for"
}

Be accurate. If you are not confident a hotel holds Michelin Keys or is on The World's 50 Best Hotels list, set listed to false. Only include factual information you are confident about.
`;

const isHotelType = (type) => /hotel/i.test(type || '');
// Scores run 1–100. Venues saved while the scale was 1–10 have no scoreScale field:
// convert them here (x10). Keep in sync with toScoreScale100() in index.html.
const scoreOn100 = (v, score) => {
  const n = Number(score);
  if (v.scoreScale === 100 || score === null || score === undefined || score === '' || !isFinite(n)) return score;
  return Math.round(n * 100) / 10;
};
// Upcoming bookings and wish list entries live in `venues` too, but haven't been visited
// or rated: they are enriched like venues, but kept out of recommendations
const isPlan = (v) => v.status === 'upcoming' || v.status === 'wishlist';
const enrichmentPromptFor = (venue) =>
  (isHotelType(venue.type) ? HOTEL_ENRICHMENT_PROMPT : ENRICHMENT_PROMPT)(venue.name, venue.type, venue.location);

// ── Cloud Function: auto-enrich when a new venue document is created ──
exports.enrichVenueOnCreate = onDocumentCreated('venues/{venueId}', async (event) => {
  const snap = event.data;
  if (!snap) return null;

  const venue = snap.data();
  // Venues added in the app, and upcoming / wish list places (source 'plan')
  if (venue.source !== 'user' && !isPlan(venue)) return null;
  if (venue.enriched) return null;

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    console.error('No Anthropic API key. Add ANTHROPIC_API_KEY to functions/.env');
    return null;
  }

  const client = new Anthropic({ apiKey });

  try {
    console.log(`Enriching: ${venue.name}`);
    const message = await client.messages.create({
      model: 'claude-opus-4-6',
      max_tokens: 1024,
      messages: [{ role: 'user', content: enrichmentPromptFor(venue) }]
    });

    let raw = message.content[0].text.trim();
    raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
    const enrichment = JSON.parse(raw);

    await snap.ref.update({
      ...enrichment,
      enriched: true,
      enrichedAt: admin.firestore.FieldValue.serverTimestamp()
    });

    console.log(`Enriched: ${venue.name}`);
  } catch (e) {
    console.error(`Failed to enrich ${venue.name}:`, e.message);
  }

  return null;
});

// ── Cloud Function: AI venue recommendation ──
exports.recommendVenues = onCall({ timeoutSeconds: 60, memory: '256MiB' }, async (request) => {
  const query = (request.data && request.data.query || '').trim();
  if (!query) throw new HttpsError('invalid-argument', 'A search query is required.');

  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) throw new HttpsError('internal', 'API key not configured.');

  // Fetch all venues from Firestore
  const snapshot = await db.collection('venues').get();
  const venues = [];
  snapshot.forEach(doc => {
    const v = doc.data();
    if (isPlan(v)) return;
    venues.push({
      name: v.name,
      type: v.type,
      location: v.location,
      reason: v.reason,
      food: scoreOn100(v, v.food),
      service: scoreOn100(v, v.service),
      experience: scoreOn100(v, v.experience),
      overall: scoreOn100(v, v.overall),
      scoreScale: 100,
      liked: v.liked || '',
      cuisineStyle: v.cuisineStyle || '',
      knownFor: v.knownFor || '',
      reviewSummary: v.reviewSummary || '',
      michelin: v.michelin || null,
      worlds50best: v.worlds50best || null,
      priceRange: v.priceRange || '',
      hotelStyle: v.hotelStyle || '',
      michelinKeys: v.michelinKeys || null,
      worlds50bestHotels: v.worlds50bestHotels || null,
      starRating: v.starRating || null,
    });
  });

  if (venues.length === 0) throw new HttpsError('not-found', 'No venues found.');

  const venueList = venues.map((v, i) =>
    `${i + 1}. ${v.name} (${v.type}, ${v.location})
   Overall: ${v.overall}/100 | ${isHotelType(v.type) ? 'Rooms' : 'Food'}: ${v.food} | Service: ${v.service} | ${isHotelType(v.type) ? 'Location' : 'Experience'}: ${v.experience}
   Occasion: ${v.reason}
   ${v.cuisineStyle ? `Cuisine: ${v.cuisineStyle}` : ''}
   ${v.hotelStyle ? `Hotel style: ${v.hotelStyle}` : ''}
   ${v.knownFor ? `Known for: ${v.knownFor}` : ''}
   ${v.reviewSummary ? `Critics: ${v.reviewSummary}` : ''}
   Personal notes: ${v.liked}
   ${v.michelin && v.michelin.listed ? `Michelin: ${v.michelin.stars > 0 ? v.michelin.stars + ' star(s)' : 'listed'}` : ''}
   ${v.worlds50best && v.worlds50best.listed ? `World's 50 Best: #${v.worlds50best.rank}` : ''}
   ${v.michelinKeys && v.michelinKeys.listed ? `Michelin Keys: ${v.michelinKeys.keys > 0 ? v.michelinKeys.keys + ' key(s)' : 'selected'}` : ''}
   ${v.worlds50bestHotels && v.worlds50bestHotels.listed ? `World's 50 Best Hotels${v.worlds50bestHotels.rank ? ': #' + v.worlds50bestHotels.rank : ''}` : ''}
   ${v.starRating ? `Star rating: ${v.starRating}-star` : ''}`
  ).join('\n\n');

  const prompt = `You are a personal dining, drinks and hotel advisor with deep knowledge of restaurants, bars and hotels. Based on the user's request, recommend the top 3 venues from the list below.

All scores are the user's own ratings out of 100. Venues of type "Hotel" are places to stay; for them the Rooms score replaces Food and the Location score replaces Experience. Recommend hotels when the user is looking for somewhere to stay, and restaurants or bars when they want to eat or drink. Only mix the two if the request asks for both. If fewer than 3 venues genuinely fit, return only those that do.

User is looking for: "${query}"

Available venues:
${venueList}

Return valid JSON only — no markdown, no explanation. Use this exact structure:
{
  "recommendations": [
    {
      "name": "exact venue name from the list",
      "rank": 1,
      "rationale": "2-3 sentences explaining specifically why this venue matches the request, referencing its scores, reviews, and what makes it right for this occasion"
    },
    {
      "name": "exact venue name from the list",
      "rank": 2,
      "rationale": "..."
    },
    {
      "name": "exact venue name from the list",
      "rank": 3,
      "rationale": "..."
    }
  ],
  "summary": "One sentence explaining the overall theme of your recommendations"
}

Only recommend venues from the list. Be specific in your rationale — reference the actual scores, cuisine, occasion type, and review details.`;

  const client = new Anthropic({ apiKey });
  const message = await client.messages.create({
    model: 'claude-opus-4-6',
    max_tokens: 1024,
    messages: [{ role: 'user', content: prompt }]
  });

  let raw = message.content[0].text.trim();
  raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
  const result = JSON.parse(raw);

  // Attach full venue data to each recommendation so the UI can render it
  result.recommendations = result.recommendations.map(rec => {
    const venue = venues.find(v => v.name === rec.name);
    return { ...rec, venue };
  });

  return result;
});
