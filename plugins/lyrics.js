const { Module } = require("../main");
const axios = require("axios");

const USER_AGENT = "Raganork-MD-LyricsPlugin/2.0 (https://github.com/souravkl11/raganork-md)";
const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

// Clean query variations to maximize hit rate (handles "Song - Artist", "(Official Audio)", "ft.", etc.)
function buildQueryVariants(rawQuery) {
  const cleaned = rawQuery
    .replace(/\((?:official|lyric|audio|video|visualizer|prod\.?|feat\.?|ft\.?).*?\)/gi, "")
    .replace(/\[(?:official|lyric|audio|video|visualizer|prod\.?|feat\.?|ft\.?).*?\]/gi, "")
    .replace(/\b(?:feat\.?|ft\.?)\s+[^-–]+/gi, "")
    .replace(/\s+/g, " ")
    .trim();

  const variants = new Set([rawQuery.trim()]);
  if (cleaned && cleaned !== rawQuery.trim()) variants.add(cleaned);

  // If formatted as "Artist - Title" or "Title - Artist", also try space-joined without dash
  if (cleaned.includes(" - ") || cleaned.includes(" – ")) {
    const parts = cleaned.split(/\s[-–]\s/).map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 2) {
      variants.add(`${parts[0]} ${parts[1]}`);
      variants.add(`${parts[1]} ${parts[0]}`);
      variants.add(parts[0]);
      variants.add(parts[1]);
    }
  }

  return Array.from(variants).filter(Boolean);
}

// Helper: Format song structure tags like [Verse 1], [Chorus], [Bridge], [Outro] cleanly
function formatLyricsStructure(rawLyrics) {
  if (!rawLyrics) return "";
  return rawLyrics
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    // Bold standalone section headers like [Chorus], [Verse 1], [Pre-Chorus], [Bridge], [Intro], [Outro], [Hook]
    .replace(/^\s*(\[[^\]\n]{1,60}\])\s*$/gm, "\n*$1*")
    // Also catch parenthetical section headers on their own line like (Chorus) or (Verse 2)
    .replace(
      /^\s*(\((?:intro|verse|pre-?chorus|chorus|post-?chorus|hook|bridge|outro|refrain|interlude|solo|instrumental|break|part)[^)\n]{0,45}\))\s*$/gim,
      "\n*$1*"
    )
    // Collapse 3+ consecutive newlines down to 2
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Helper: Decode common HTML entities
function decodeHtmlEntities(str) {
  if (!str) return "";
  return str
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#039;/g, "'")
    .replace(/&#x27;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&apos;/g, "'")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(dec));
}

// Helper: Fetch album cover art & link via Deezer public search API
async function fetchCoverArt(title, artist) {
  try {
    const q = `${title} ${artist}`.trim();
    const res = await axios.get("https://api.deezer.com/search", {
      params: { q, limit: 1 },
      timeout: 5000,
    });
    const track = res.data?.data?.[0];
    if (track) {
      return {
        coverUrl: track.album?.cover_big || track.album?.cover_medium || track.album?.cover || null,
        sourceUrl: track.link || "https://lrclib.net",
      };
    }
  } catch (_) {}
  return { coverUrl: null, sourceUrl: "https://lrclib.net" };
}

// Provider 1: LRCLIB (Fastest, massive catalog, supports title + lyric snippet search)
async function searchLrclib(query) {
  try {
    const res = await axios.get("https://lrclib.net/api/search", {
      params: { q: query },
      headers: { "User-Agent": USER_AGENT },
      timeout: 7000,
    });

    if (Array.isArray(res.data) && res.data.length > 0) {
      const match = res.data.find((item) => item.plainLyrics && item.plainLyrics.trim().length > 0);
      if (match) {
        return {
          title: match.trackName || match.name,
          artist: match.artistName,
          album: match.albumName,
          duration: match.duration,
          lyrics: match.plainLyrics.trim(),
          instrumental: Boolean(match.instrumental),
          coverUrl: null,
          sourceUrl: "https://lrclib.net",
        };
      }
    }
  } catch (_) {}
  return null;
}

// Provider 2: Genius Unauthenticated Public API + Page Extractor (Best for unreleased, leaks, SoundCloud, hip-hop, Afrobeats)
async function searchGenius(query) {
  try {
    const searchRes = await axios.get("https://genius.com/api/search/multi", {
      params: { q: query, per_page: 5 },
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "application/json",
      },
      timeout: 8000,
    });

    const sections = searchRes.data?.response?.sections || [];
    let songHit = null;

    for (const sec of sections) {
      if (sec.type === "song" || sec.type === "top_hit") {
        const hit = (sec.hits || []).find((h) => h.type === "song" && h.result?.url);
        if (hit) {
          songHit = hit.result;
          break;
        }
      }
    }

    if (!songHit || !songHit.url) return null;

    const pageRes = await axios.get(songHit.url, {
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "text/html,application/xhtml+xml",
      },
      timeout: 9000,
    });

    const html = String(pageRes.data || "");

    // Extract all data-lyrics-container blocks from Genius HTML
    const containerRegex = /<div[^>]*data-lyrics-container="true"[^>]*>([\s\S]*?)<\/div>(?=\s*(?:<div[^>]*data-lyrics-container|<div class="LyricsFooter|<div[^>]*class="RightSidebar|<\/div>\s*<div[^>]*class="Lyrics))/gi;
    let blocks = [];
    let m;
    while ((m = containerRegex.exec(html)) !== null) {
      blocks.push(m[1]);
    }

    // Fallback regex if Genius slightly alters trailing wrapper div structure
    if (blocks.length === 0) {
      const altRegex = /data-lyrics-container="true"[^>]*>([\s\S]*?)<\/div>/gi;
      while ((m = altRegex.exec(html)) !== null) {
        blocks.push(m[1]);
      }
    }

    if (blocks.length === 0) return null;

    const parsedText = blocks
      .map((block) =>
        decodeHtmlEntities(
          block
            .replace(/<br\s*\/?>/gi, "\n")
            .replace(/<\/p>/gi, "\n\n")
            .replace(/<[^>]+>/g, "")
        )
      )
      .join("\n\n")
      .trim();

    if (!parsedText || parsedText.length < 15) return null;

    return {
      title: songHit.title || songHit.title_with_featured,
      artist: songHit.primary_artist?.name || songHit.artist_names || "Unknown Artist",
      album: "",
      duration: null,
      lyrics: parsedText,
      instrumental: false,
      coverUrl: songHit.song_art_image_url || songHit.header_image_thumbnail_url || null,
      sourceUrl: songHit.url,
    };
  } catch (_) {}
  return null;
}

// Provider 3: Lyrist API (Aggregates Genius & Musixmatch cleanly)
async function searchLyrist(query) {
  try {
    const res = await axios.get(`https://lyrist.vercel.app/api/${encodeURIComponent(query)}`, {
      timeout: 7000,
    });
    if (res.data?.lyrics && res.data.lyrics.trim().length > 0) {
      return {
        title: res.data.title || query,
        artist: res.data.artist || "Unknown Artist",
        album: "",
        duration: null,
        lyrics: res.data.lyrics.trim(),
        instrumental: false,
        coverUrl: res.data.image || null,
        sourceUrl: "https://genius.com",
      };
    }
  } catch (_) {}
  return null;
}

// Provider 4: Lyrics.ovh + Deezer suggestion resolver
async function searchLyricsOvh(query) {
  try {
    const suggestRes = await axios.get(
      `https://api.lyrics.ovh/suggest/${encodeURIComponent(query)}`,
      { timeout: 7000 }
    );

    const hits = suggestRes.data?.data;
    if (!Array.isArray(hits) || hits.length === 0) return null;

    for (const track of hits.slice(0, 3)) {
      const artist = track.artist?.name;
      const title = track.title;
      if (!artist || !title) continue;

      try {
        const lyrRes = await axios.get(
          `https://api.lyrics.ovh/v1/${encodeURIComponent(artist)}/${encodeURIComponent(title)}`,
          { timeout: 7000 }
        );
        if (lyrRes.data?.lyrics && lyrRes.data.lyrics.trim().length > 0) {
          return {
            title,
            artist,
            album: track.album?.title || "",
            duration: track.duration || null,
            lyrics: lyrRes.data.lyrics.trim(),
            instrumental: false,
            coverUrl: track.album?.cover_big || track.album?.cover_medium || null,
            sourceUrl: track.link || "https://lyrics.ovh",
          };
        }
      } catch (_) {}
    }
  } catch (_) {}
  return null;
}

// Provider 5: ChartLyrics XML API (Deep catalog fallback)
async function searchChartLyrics(query) {
  try {
    const parts = query.split(/\s[-–]\s/);
    let url = "";
    if (parts.length >= 2) {
      url = `http://api.chartlyrics.com/apiv1.asmx/SearchLyricDirect?artist=${encodeURIComponent(
        parts[0].trim()
      )}&song=${encodeURIComponent(parts[1].trim())}`;
    } else {
      const searchRes = await axios.get(
        `http://api.chartlyrics.com/apiv1.asmx/SearchLyricText?lyricText=${encodeURIComponent(query)}`,
        { timeout: 7000 }
      );
      const xml = String(searchRes.data || "");
      const idMatch = xml.match(/<LyricId>(\d+)<\/LyricId>/);
      const checkMatch = xml.match(/<LyricChecksum>([^<]+)<\/LyricChecksum>/);
      if (!idMatch || !checkMatch || idMatch[1] === "0") return null;
      url = `http://api.chartlyrics.com/apiv1.asmx/GetLyric?lyricId=${idMatch[1]}&lyricCheckSum=${encodeURIComponent(
        checkMatch[1]
      )}`;
    }

    const res = await axios.get(url, { timeout: 7000 });
    const xml = String(res.data || "");
    const lyricMatch = xml.match(/<Lyric>([\s\S]*?)<\/Lyric>/);
    const songMatch = xml.match(/<LyricSong>([^<]*)<\/LyricSong>/);
    const artistMatch = xml.match(/<LyricArtist>([^<]*)<\/LyricArtist>/);
    const coverMatch = xml.match(/<LyricCovertArtUrl>([^<]*)<\/LyricCovertArtUrl>/);

    const rawLyric = lyricMatch ? decodeHtmlEntities(lyricMatch[1]).trim() : "";
    if (rawLyric && rawLyric.length > 15) {
      return {
        title: songMatch ? decodeHtmlEntities(songMatch[1]).trim() : query,
        artist: artistMatch ? decodeHtmlEntities(artistMatch[1]).trim() : "Unknown Artist",
        album: "",
        duration: null,
        lyrics: rawLyric,
        instrumental: false,
        coverUrl: coverMatch && coverMatch[1].startsWith("http") ? coverMatch[1].trim() : null,
        sourceUrl: "http://www.chartlyrics.com",
      };
    }
  } catch (_) {}
  return null;
}

// Silent multi-provider waterfall search across query variants
async function findLyricsRobustly(rawQuery) {
  const variants = buildQueryVariants(rawQuery);
  const providers = [
    searchLrclib,
    searchGenius,
    searchLyrist,
    searchLyricsOvh,
    searchChartLyrics,
  ];

  for (const variant of variants) {
    for (const provider of providers) {
      const hit = await provider(variant);
      if (hit && hit.lyrics && hit.lyrics.trim().length > 0) {
        return hit;
      }
    }
  }
  return null;
}

// Format seconds to mm:ss
function formatDuration(sec) {
  if (!sec || isNaN(sec)) return null;
  const mins = Math.floor(sec / 60);
  const secs = Math.floor(sec % 60);
  return `${mins}:${secs < 10 ? "0" : ""}${secs}`;
}

Module(
  {
    pattern: "lyrics ?(.*)",
    fromMe: false,
    desc: "Searches and fetches full song lyrics by title, artist, unreleased tracks, or lyric phrase",
    usage:
      ".lyrics <song name or artist>\n" +
      "• .lyrics Blinding Lights - The Weeknd\n" +
      "• .lyrics <paste a line from the song>\n" +
      "• Reply to any message with .lyrics to search that text",
    use: "search",
  },
  async (message, match) => {
    try {
      // Extract query from command arguments OR replied message text
      let query = (match[1] || "").trim();
      if (!query && message.reply_message) {
        query = (
          message.reply_message.text ||
          message.reply_message.caption ||
          ""
        ).trim();
      }

      if (!query) {
        return await message.sendReply(
          "_Please provide a song name, artist, or lyric snippet._\n\n" +
          "*Examples:*\n" +
          "• *.lyrics Essence Wizkid*\n" +
          "• *.lyrics I'm blinded by the lights*\n" +
          "• _Or reply to a message containing a song title with_ *.lyrics*"
        );
      }

      // Send quick reaction while searching
      try {
        await message.client.sendMessage(message.jid, {
          react: { text: "🔍", key: message.data.key },
        });
      } catch (_) {}

      // Run silent waterfall search across all providers & cleaned query variants
      const result = await findLyricsRobustly(query);

      if (!result) {
        try {
          await message.client.sendMessage(message.jid, {
            react: { text: "❌", key: message.data.key },
          });
        } catch (_) {}
        return await message.sendReply(
          `_Sorry, I couldn't find lyrics for_ *"${query}"*.\n_Try checking the spelling or adding the artist's name._`
        );
      }

      // Fetch album cover thumbnail if not already provided
      if (!result.coverUrl) {
        const art = await fetchCoverArt(result.title, result.artist);
        result.coverUrl = art.coverUrl;
        result.sourceUrl = art.sourceUrl;
      }

      // Clean and bold song structure tags ([Verse 1], [Chorus], [Bridge], etc.)
      const formattedLyrics = formatLyricsStructure(result.lyrics);

      // Build clean metadata header + quick audio download shortcut footer
      const timeStr = formatDuration(result.duration);
      let header = `🎵 *${result.title}* — _${result.artist}_`;
      if (result.album) header += `\n💿 *Album:* ${result.album}`;
      if (timeStr) header += `  |  ⏱️ ${timeStr}`;

      const downloadShortcut =
        `\n\n────────────────────\n` +
        `🎧 *Download Audio:* Type *.song ${result.title} ${result.artist}* or *.play ${result.title} ${result.artist}*`;

      // Exact requested opening line + blank line + formatted lyrics + download shortcut
      const fullResponse =
        `Here are your lyrics, enjoyy!\n\n` +
        `${header}\n` +
        `────────────────────\n\n` +
        `${formattedLyrics}` +
        `${downloadShortcut}`;

      // Helper to send the first reply with album cover thumbnail card (and safe fallback)
      const sendFirstReplyWithCover = async (textToSend) => {
        if (result.coverUrl) {
          try {
            const imgRes = await axios.get(result.coverUrl, {
              responseType: "arraybuffer",
              timeout: 5000,
            });
            const thumbBuffer = Buffer.from(imgRes.data);

            return await message.client.sendMessage(
              message.jid,
              {
                text: textToSend,
                contextInfo: {
                  externalAdReply: {
                    title: result.title,
                    body: `${result.artist}${result.album ? ` • ${result.album}` : ""}`,
                    mediaType: 1,
                    thumbnail: thumbBuffer,
                    sourceUrl: result.sourceUrl,
                    showAdAttribution: false,
                  },
                },
              },
              { quoted: message.data }
            );
          } catch (_) {}
        }
        return await message.sendReply(textToSend);
      };

      // Split into chunks only if lyrics exceed WhatsApp's safe single-message limit (~4000 chars)
      const MAX_LEN = 3800;
      if (fullResponse.length <= MAX_LEN) {
        await sendFirstReplyWithCover(fullResponse);
      } else {
        const lines = fullResponse.split("\n");
        let chunk = "";
        let isFirstChunk = true;
        for (const line of lines) {
          if ((chunk + "\n" + line).length > MAX_LEN) {
            if (isFirstChunk) {
              await sendFirstReplyWithCover(chunk.trim());
              isFirstChunk = false;
            } else {
              await message.sendReply(chunk.trim());
            }
            chunk = line;
          } else {
            chunk += (chunk ? "\n" : "") + line;
          }
        }
        if (chunk.trim()) {
          if (isFirstChunk) {
            await sendFirstReplyWithCover(chunk.trim());
          } else {
            await message.sendReply(chunk.trim());
          }
        }
      }

      try {
        await message.client.sendMessage(message.jid, {
          react: { text: "✅", key: message.data.key },
        });
      } catch (_) {}
    } catch (err) {
      await message.sendReply("_An error occurred while fetching lyrics. Please try again in a moment._");
    }
  }
);
