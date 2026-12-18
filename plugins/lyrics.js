'use strict';

/**
 * Raganork-MD / Baileys — Lyrics search plugin
 *
 * Command: .lyrics <song name> [artist]
 *
 * This plugin searches song metadata and returns direct links to public
 * lyrics-provider pages. It does not copy or republish full copyrighted
 * lyrics in WhatsApp. Provider pages remain the source of the lyrics.
 *
 * Installation filename: lyrics.js
 */

const { Module } = require('../main');

const GENIUS_SEARCH_URL = 'https://genius.com/api/search/multi';
const ITUNES_SEARCH_URL = 'https://itunes.apple.com/search';
const REQUEST_TIMEOUT_MS = 9000;
const CACHE_TTL_MS = 5 * 60 * 1000;
const COOLDOWN_MS = 2500;
const MAX_QUERY_LENGTH = 150;
const MAX_CACHE_ENTRIES = 150;

const searchCache = new Map();
const userCooldowns = new Map();

const HELP = [
  '*LYRICS SEARCH* 🎵',
  '',
  '`.lyrics <song name>` — find a song and open its lyrics pages.',
  '`.lyrics <song name> - <artist>` — narrow the search to a particular artist.',
  '`.lyrics help` — show these instructions.',
  '',
  '*How it works*',
  '• Searches the Genius song catalogue for a likely match.',
  '• Uses Apple song metadata as a fallback when the first search is unavailable.',
  '• Provides direct searches on Genius, Musixmatch, AZLyrics and Lyrics.com.',
  '• Shows the matched title and artist when reliable metadata is available.',
  '',
  '*Availability and attribution*',
  'Lyrics are displayed on the provider websites, not copied into WhatsApp. Each result links to its source so the provider and rights information remain with the original page. Credits alone do not grant permission to republish complete song lyrics.',
  '',
  '_Works in groups and private chats. Access follows the bot’s current public/private mode._',
].join('\n');

function cleanText(value, limit = 140) {
  return String(value || '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, limit);
}

function normalizeText(value) {
  return cleanText(value, 300)
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function scoreMatch(query, title, artist) {
  const normalizedQuery = normalizeText(query);
  const normalizedTitle = normalizeText(title);
  const normalizedArtist = normalizeText(artist);
  const queryTokens = normalizedQuery.split(/\s+/).filter(Boolean);
  const titleTokens = new Set(normalizedTitle.split(/\s+/).filter(Boolean));
  const artistTokens = new Set(normalizedArtist.split(/\s+/).filter(Boolean));

  let score = 0;
  for (const token of queryTokens) {
    if (titleTokens.has(token)) score += 4;
    else if (artistTokens.has(token)) score += 2;
  }

  if (normalizedTitle && normalizedTitle === normalizedQuery) score += 100;
  if (
    normalizedTitle && normalizedArtist &&
    `${normalizedTitle} ${normalizedArtist}` === normalizedQuery
  ) score += 120;
  if (normalizedQuery && normalizedTitle && normalizedQuery.includes(normalizedTitle)) score += 12;

  return score;
}

async function fetchJson(url) {
  if (typeof fetch === 'function') {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Mozilla/5.0 (compatible; RaganorkLyricsSearch/1.0)',
        },
        signal: controller.signal,
      });

      if (!response.ok) {
        throw new Error(`HTTP ${response.status}`);
      }

      const body = await response.text();
      if (body.length > 2 * 1024 * 1024) {
        throw new Error('Search response was unexpectedly large');
      }

      return JSON.parse(body);
    } finally {
      clearTimeout(timer);
    }
  }

  // Compatibility fallback for deployments without Node's global fetch.
  const axios = require('axios');
  const response = await axios.get(url, {
    timeout: REQUEST_TIMEOUT_MS,
    maxContentLength: 2 * 1024 * 1024,
    headers: {
      Accept: 'application/json',
      'User-Agent': 'Mozilla/5.0 (compatible; RaganorkLyricsSearch/1.0)',
    },
  });
  return response.data;
}

function extractGeniusSongs(data) {
  const sections = data?.response?.sections;
  if (!Array.isArray(sections)) return [];

  const songs = [];
  for (const section of sections) {
    if (section?.type !== 'song' || !Array.isArray(section.hits)) continue;

    for (const hit of section.hits) {
      const result = hit?.result;
      if (!result || typeof result !== 'object') continue;

      const title = cleanText(result.title, 160);
      const artist = cleanText(
        result.artist_names || result.primary_artist?.name,
        160
      );
      const url = typeof result.url === 'string' ? result.url : '';

      if (!title || !artist || !/^https:\/\/genius\.com\//i.test(url)) continue;

      songs.push({
        title,
        artist,
        url,
        source: 'Genius',
        releaseDate: cleanText(result.release_date_for_display, 40),
        album: cleanText(result.album?.name, 100),
      });
    }
  }

  return songs;
}

async function searchGenius(query) {
  const url = `${GENIUS_SEARCH_URL}?per_page=8&q=${encodeURIComponent(query)}`;
  const data = await fetchJson(url);
  const songs = extractGeniusSongs(data);
  if (!songs.length) return null;

  songs.sort((a, b) =>
    scoreMatch(query, b.title, b.artist) - scoreMatch(query, a.title, a.artist)
  );
  return songs[0];
}

async function searchAppleMetadata(query) {
  const url = `${ITUNES_SEARCH_URL}?entity=song&limit=8&term=${encodeURIComponent(query)}`;
  const data = await fetchJson(url);
  const results = Array.isArray(data?.results) ? data.results : [];
  if (!results.length) return null;

  const ranked = results
    .filter((item) => item && item.trackName && item.artistName)
    .sort((a, b) =>
      scoreMatch(query, b.trackName, b.artistName) -
      scoreMatch(query, a.trackName, a.artistName)
    );

  const best = ranked[0];
  if (!best) return null;

  return {
    title: cleanText(best.trackName, 160),
    artist: cleanText(best.artistName, 160),
    album: cleanText(best.collectionName, 100),
    releaseDate: best.releaseDate
      ? cleanText(String(best.releaseDate).slice(0, 10), 20)
      : '',
    url: typeof best.trackViewUrl === 'string' ? best.trackViewUrl : '',
    source: 'Apple song catalogue',
  };
}

function providerLinks(query) {
  const encoded = encodeURIComponent(query);
  return [
    { name: 'Genius', url: `https://genius.com/search?q=${encoded}` },
    { name: 'Musixmatch', url: `https://www.musixmatch.com/search/${encoded}` },
    { name: 'AZLyrics', url: `https://search.azlyrics.com/search.php?q=${encoded}` },
    { name: 'Lyrics.com', url: `https://www.lyrics.com/serp.php?st=${encoded}&qtype=2` },
  ];
}

function formatResult(query, match) {
  const links = providerLinks(
    match?.title && match?.artist
      ? `${match.title} ${match.artist}`
      : query
  );

  const lines = [
    'Here are your lyrics, enjoyy!',
    '',
  ];

  if (match?.title && match?.artist) {
    lines.push(`🎵 *${match.title}*`);
    lines.push(`🎤 *${match.artist}*`);
    if (match.album) lines.push(`💿 ${match.album}`);
    if (match.releaseDate) lines.push(`📅 ${match.releaseDate}`);
    lines.push('');

    if (match.source === 'Genius' && match.url) {
      lines.push('*Best song match — Genius*');
      lines.push(match.url);
    } else {
      lines.push(`_Song match identified via ${match.source}; open a lyrics provider below._`);
    }
  } else {
    lines.push(`I couldn't confirm one exact song match for *${cleanText(query, 120)}*, so I've included direct searches on the main lyrics catalogues.`);
  }

  lines.push('');
  lines.push('*More lyrics sources*');
  for (const link of links) {
    lines.push(`• *${link.name}:* ${link.url}`);
  }
  lines.push('');
  lines.push('_Source links are provided for attribution and to let you read the lyrics on the original provider pages. Songwriting and publishing rights remain with their respective owners._');

  return lines.join('\n');
}

function pruneMaps() {
  const now = Date.now();

  for (const [key, value] of searchCache) {
    if (now - value.savedAt > CACHE_TTL_MS) searchCache.delete(key);
  }

  for (const [key, timestamp] of userCooldowns) {
    if (now - timestamp > COOLDOWN_MS * 3) userCooldowns.delete(key);
  }

  while (searchCache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = searchCache.keys().next().value;
    searchCache.delete(oldestKey);
  }
}

async function lookupSong(query) {
  const cacheKey = normalizeText(query);
  const cached = searchCache.get(cacheKey);
  if (cached && Date.now() - cached.savedAt < CACHE_TTL_MS) {
    return cached.match;
  }

  let match = null;

  try {
    match = await searchGenius(query);
  } catch (error) {
    console.warn('[lyrics] Genius search unavailable:', error?.message || error);
  }

  if (!match) {
    try {
      match = await searchAppleMetadata(query);
    } catch (error) {
      console.warn('[lyrics] Apple metadata fallback unavailable:', error?.message || error);
    }
  }

  searchCache.set(cacheKey, { match, savedAt: Date.now() });
  pruneMaps();
  return match;
}

Module(
  {
    pattern: 'lyrics ?(.*)',
    desc: 'Find a song and open lyrics from Genius, Musixmatch, AZLyrics and Lyrics.com',
    usage: '.lyrics <song name> [artist] | .lyrics help',
    use: 'search',
    type: 'search',
  },
  async (message, match) => {
    const rawQuery = cleanText(match?.[1] || '', MAX_QUERY_LENGTH + 10);

    if (!rawQuery || /^help$/i.test(rawQuery)) {
      return await message.sendReply(HELP);
    }

    const query = rawQuery
      .replace(/^(["'`])([\s\S]*)\1$/, '$2')
      .trim()
      .slice(0, MAX_QUERY_LENGTH);

    if (query.length < 2) {
      return await message.sendReply('_Please enter a song title. Example: `.lyrics Pretty Little Fears - J. Cole`_');
    }

    const cooldownKey = `${message.jid || 'chat'}:${message.sender || 'unknown'}`;
    const now = Date.now();
    const lastUsed = userCooldowns.get(cooldownKey) || 0;

    if (now - lastUsed < COOLDOWN_MS) {
      return await message.sendReply('_Please wait a moment before searching again._');
    }
    userCooldowns.set(cooldownKey, now);
    pruneMaps();

    try {
      const song = await lookupSong(query);
      return await message.sendReply(formatResult(query, song));
    } catch (error) {
      console.error('[lyrics] Search failed:', error?.stack || error);
      return await message.sendReply(
        `I couldn't complete the automatic song lookup just now. You can still search these lyrics catalogues:\n\n${providerLinks(query)
          .map((item) => `• *${item.name}:* ${item.url}`)
          .join('\n')}`
      );
    }
  }
);
