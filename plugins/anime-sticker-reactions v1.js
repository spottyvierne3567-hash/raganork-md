'use strict';

/**
 * Raganork-MD / Baileys — Anime Sticker Reactions
 *
 * One-file, data-driven reaction family.
 *
 * Highlights
 * - Every reaction is a real, independently registered Raganork command.
 * - Each reaction has one canonical menu entry and five unique aliases.
 * - Aliases are case-insensitive, accept spaces where appropriate, and are
 *   resolved by .info without creating duplicate menu entries.
 * - Normal command permissions follow Raganork MODE automatically:
 *   public = everyone; private = owner/sudo. .funmedia is owner/sudo only.
 * - Media priority: Gifukai (live-discovered exact anime actions and optional
 *   gender pairings), Nekos.best (live-discovered SFW GIF categories), then
 *   Waifu.pics (SFW endpoints). No generic search guesses or NSFW endpoints.
 * - Optional user-set gender preferences are in-memory only; the bot never
 *   guesses gender from names, numbers, profile photos, or message content.
 * - Uses Raganork's own GIF-to-video, animated WebP, EXIF, and native
 *   sticker-audio implementations.
 * - No Neon tables, database models, or per-reaction persistent state.
 *   Only the selected media mode is persisted via Raganork's setVar().
 */

const { Module, commands } = require('../main');
const config = require('../config');
const axios = require('axios');
const fs = require('fs');
const ffmpeg = require('fluent-ffmpeg');
const { commandName, helpPrefix } = require('../core/plugins/registry');
const { uniqueTempPath, runFfmpeg } = require('../core/helpers');
const { sticker: makeAnimatedSticker, addExif } = require('./utils/mediaProcessors');
const { fetchPublicBuffer } = require('./utils/upload');
const { setVar } = require('./manage');

const PLUGIN_TAG = '[anime-reactions]';
const REQUEST_TIMEOUT_MS = 9000;
const MAX_API_JSON_BYTES = 2 * 1024 * 1024;
const MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const MAX_SFX_BYTES = 2 * 1024 * 1024;
const NEKOS_ENDPOINT_TTL_MS = 15 * 60 * 1000;
const GIFUKAI_ACTION_TTL_MS = 15 * 60 * 1000;
const EMPTY_ENDPOINT_RETRY_MS = 30 * 1000;
const GIFUKAI_API_BASE = 'https://api.gifukai.com/v1';
const MEDIA_CACHE_TTL_MS = 2 * 60 * 1000;
const MEDIA_CACHE_MAX_ITEMS = 6;
const RECENT_MEDIA_PER_COMMAND = 4;
const MAX_GENDER_PREFERENCES = 5000;
const VALID_MEDIA_MODES = new Set(['sticker', 'gif', 'video', 'audiosticker']);

const USER_AGENT = 'Raganork-MD Anime Reactions/1.0 (https://github.com/spottyvierne3567-hash/raganork-md)';

// These are the published SFW Waifu.pics reaction endpoints. The API itself
// remains the authority at runtime: unavailable endpoints are simply skipped.
const WAIFU_SFW_TAGS = new Set([
  'waifu', 'neko', 'shinobu', 'megumin', 'bully', 'cuddle', 'cry', 'hug',
  'awoo', 'kiss', 'lick', 'pat', 'smug', 'bonk', 'yeet', 'blush', 'smile',
  'wave', 'highfive', 'handhold', 'nom', 'bite', 'glomp', 'slap', 'wink',
  'poke', 'dance', 'cringe', 'happy', 'kill',
]);

const CATEGORY = {
  AFFECTION: 'affection',
  CHAOS: 'chaos',
  EMOTION: 'emotion',
  SOCIAL: 'social',
  PLAYFUL: 'playful',
};

/**
 * Reaction catalogue.
 *
 * providers.nekos / providers.waifu contain exact or deliberately close,
 * documented SFW categories. searchTerms remain descriptive catalogue hints
 * for a future approved search provider; current retrieval never relies on
 * broad text search or fuzzy result matching.
 */
const REACTIONS = {
  // ── AFFECTION ────────────────────────────────────────────────────────────
  hug: {
    aliases: ['embrace', 'squeeze', 'hugme', 'hold', 'arms'], emoji: '🫂',
    category: CATEGORY.AFFECTION, action: 'hugs', solo: 'is sending out a warm hug',
    providers: { nekos: ['hug'], waifu: ['hug'] }, searchTerms: ['hug', 'embrace'],
  },
  kiss: {
    aliases: ['smooch', 'peck', 'kissme', 'muah', 'kissu'], emoji: '💋',
    category: CATEGORY.AFFECTION, action: 'kisses', solo: 'blows a sweet kiss',
    providers: { nekos: ['kiss', 'peck', 'blowkiss'], waifu: ['kiss'] }, searchTerms: ['kiss', 'smooch', 'peck'],
  },
  cuddle: {
    aliases: ['cuddles', 'spoon', 'snug', 'cozy', 'cuddleme'], emoji: '🥰',
    category: CATEGORY.AFFECTION, action: 'cuddles with', solo: 'is getting cosy and ready for cuddles',
    providers: { nekos: ['cuddle'], waifu: ['cuddle'] }, searchTerms: ['cuddle', 'cuddling', 'snuggle'],
  },
  pat: {
    aliases: ['headpat', 'patpat', 'pats', 'pet', 'headrub'], emoji: '🫳',
    category: CATEGORY.AFFECTION, action: 'gives headpats to', solo: 'is requesting gentle headpats',
    providers: { nekos: ['pat'], waifu: ['pat'] }, searchTerms: ['headpat', 'pat', 'head pats'],
  },
  nuzzle: {
    aliases: ['nuzz', 'nuzzleme', 'cheekrub', 'rub', 'snuzzle'], emoji: '💞',
    category: CATEGORY.AFFECTION, action: 'nuzzles', solo: 'is giving the softest little nuzzle',
    providers: { nekos: ['cuddle'], waifu: ['cuddle'] }, searchTerms: ['nuzzle', 'cheek nuzzle', 'anime cuddle'],
  },
  love: {
    aliases: ['loveyou', 'loveu', 'ily', 'adore', 'heart'], emoji: '❤️',
    category: CATEGORY.AFFECTION, action: 'sends lots of love to', solo: 'is radiating pure affection',
    providers: { nekos: ['blowkiss', 'hug', 'kiss'], waifu: ['hug', 'kiss'] }, searchTerms: ['love', 'blow kiss', 'affection'],
  },
  holdhands: {
    aliases: ['handhold', 'holdhand', 'holdmyhand', 'hands', 'intertwine'],
    phrases: ['hold hands', 'hold my hand'], emoji: '🤝',
    category: CATEGORY.AFFECTION, action: 'holds hands with', solo: 'holds out a hand for someone to take',
    providers: { nekos: ['handhold'], waifu: ['handhold'] }, searchTerms: ['handholding', 'hold hands'],
  },
  comfort: {
    aliases: ['console', 'soothe', 'comfortme', 'hugtight', 'therethere'], emoji: '💖',
    category: CATEGORY.AFFECTION, action: 'comforts', solo: 'is sending a little comfort and reassurance',
    providers: { nekos: ['hug', 'pat'], waifu: ['hug', 'pat'] }, searchTerms: ['comfort', 'consoling', 'reassurance'],
  },
  blush: {
    aliases: ['blushing', 'blushy', 'blushed', 'blushies', 'shyblush'], emoji: '😊',
    category: CATEGORY.AFFECTION, action: 'makes', solo: 'is blushing furiously',
    providers: { nekos: ['blush'], waifu: ['blush'] }, searchTerms: ['blush', 'blushing'],
  },
  highfive: {
    aliases: ['high5', 'high-five', 'five', 'uphigh', 'slaphand'], phrases: ['high five'], emoji: '🙌',
    category: CATEGORY.AFFECTION, action: 'high-fives', solo: 'puts a hand up for a high-five',
    providers: { nekos: ['highfive'], waifu: ['highfive'] }, searchTerms: ['high five', 'highfive'],
  },
  boop: {
    aliases: ['boops', 'boopme', 'noseboop', 'bop', 'boopboop'], emoji: '👉',
    category: CATEGORY.AFFECTION, action: 'boops', solo: 'boops the air for good luck',
    providers: { nekos: ['poke'], waifu: ['poke'] }, searchTerms: ['nose boop', 'boop', 'anime poke'],
  },
  lick: {
    aliases: ['licks', 'lickme', 'tongue', 'nomlick', 'licklick'], emoji: '👅',
    category: CATEGORY.AFFECTION, action: 'licks', solo: 'sticks out a cheeky tongue',
    providers: { nekos: ['lick'], waifu: ['lick'] }, searchTerms: ['lick', 'anime lick'],
  },
  feed: {
    aliases: ['feedme', 'eat', 'yum', 'givefood', 'snack'], emoji: '🍜',
    category: CATEGORY.AFFECTION, action: 'feeds', solo: 'is hungry and looking for snacks',
    providers: { nekos: ['feed', 'nom'], waifu: ['nom'] }, searchTerms: ['feed', 'feeding', 'nom'],
  },
  snuggle: {
    aliases: ['snuggles', 'snuggleme', 'cuddleup', 'snuggy', 'nestle'], emoji: '🧸',
    category: CATEGORY.AFFECTION, action: 'snuggles up with', solo: 'is snuggling under a warm blanket',
    providers: { nekos: ['cuddle'], waifu: ['cuddle'] }, searchTerms: ['snuggle', 'snuggling', 'cuddle'],
  },

  // ── AGGRESSIVE / CHAOTIC (playful, anime-style) ──────────────────────────
  slap: {
    aliases: ['smack', 'slaps', 'slapme', 'hitface', 'bitchslap'], emoji: '👋',
    category: CATEGORY.CHAOS, action: 'slaps', solo: 'slaps the air dramatically',
    providers: { nekos: ['slap'], waifu: ['slap'] }, searchTerms: ['slap', 'smack'],
  },
  punch: {
    aliases: ['hit', 'punches', 'punchme', 'jab', 'sock'], emoji: '👊',
    category: CATEGORY.CHAOS, action: 'punches', solo: 'throws a dramatic anime punch',
    providers: { nekos: ['punch'], waifu: [] }, searchTerms: ['punch', 'anime punch'],
  },
  // .kick is a native Raganork moderation command. This reaction is .animekick.
  animekick: {
    aliases: ['boot', 'stomp', 'sweep', 'roundhouse', 'dropkick'], emoji: '🦵',
    category: CATEGORY.CHAOS, action: 'kicks', solo: 'kicks the air with dramatic flair',
    providers: { nekos: ['kick'], waifu: ['kick'] }, searchTerms: ['kick', 'anime kick'],
  },
  bonk: {
    aliases: ['bonks', 'bonkme', 'bonked', 'headbonk', 'bonky'], emoji: '🔨',
    category: CATEGORY.CHAOS, action: 'bonks', solo: 'bonks the nearest imaginary object',
    providers: { nekos: ['bonk'], waifu: ['bonk'] }, searchTerms: ['bonk', 'head bonk'],
  },
  bite: {
    aliases: ['bites', 'biteme', 'nibble', 'chomp', 'nom'], emoji: '🦷',
    category: CATEGORY.CHAOS, action: 'gives', solo: 'does a tiny, dramatic chomp',
    providers: { nekos: ['bite'], waifu: ['bite'] }, searchTerms: ['bite', 'nibble', 'chomp'],
  },
  yeet: {
    aliases: ['yeeted', 'toss', 'fling', 'chuck', 'throwaway'], emoji: '🚀',
    category: CATEGORY.CHAOS, action: 'yeets', solo: 'yeets the chaos into orbit',
    providers: { nekos: ['yeet'], waifu: ['yeet'] }, searchTerms: ['yeet', 'throw'],
  },
  poke: {
    aliases: ['pokes', 'pokeme', 'prod', 'tap', 'pokepoke'], phrases: ['poke poke'], emoji: '👉',
    category: CATEGORY.CHAOS, action: 'pokes', solo: 'pokes around curiously',
    providers: { nekos: ['poke'], waifu: ['poke'] }, searchTerms: ['poke', 'prod'],
  },
  bully: {
    aliases: ['bullyme', 'pickon', 'torment', 'mean', 'bullybully'], emoji: '😈',
    category: CATEGORY.CHAOS, action: 'playfully bullies', solo: 'has entered full menace mode',
    providers: { nekos: [], waifu: ['bully'] }, searchTerms: ['bully', 'teasing bully'],
  },
  choke: {
    aliases: ['chokeme', 'chokehold', 'strangle', 'grip', 'chokeout'], emoji: '😵',
    category: CATEGORY.CHAOS, action: 'puts in a dramatic chokehold', solo: 'is dramatically choking on surprise',
    providers: { nekos: [], waifu: [] }, searchTerms: ['chokehold', 'anime choke', 'strangle'],
  },
  throw: {
    aliases: ['throwit', 'hurl', 'lob', 'tossit', 'chuckit'], emoji: '☄️',
    category: CATEGORY.CHAOS, action: 'throws', solo: 'throws the imaginary furniture across the room',
    providers: { nekos: ['yeet'], waifu: ['yeet'] }, searchTerms: ['throw', 'yeet', 'toss'],
  },
  kill: {
    aliases: ['murder', 'killme', 'stab', 'eliminate', 'endme'], emoji: '💀',
    category: CATEGORY.CHAOS, action: 'dramatically defeats', solo: 'has dramatically perished in anime fashion',
    providers: { nekos: [], waifu: ['kill'] }, searchTerms: ['anime dramatic defeat', 'anime death reaction'],
  },
  tease: {
    aliases: ['teases', 'teaseme', 'mock', 'taunt', 'teasing'], emoji: '😜',
    category: CATEGORY.CHAOS, action: 'teases', solo: 'sticks out a tongue in playful teasing',
    providers: { nekos: ['teehee'], waifu: [] }, searchTerms: ['tease', 'teasing', 'taunt'],
  },
  glare: {
    aliases: ['glares', 'deathstare', 'glareat', 'evileye', 'stareangry'], phrases: ['evil eye'], emoji: '😒',
    category: CATEGORY.CHAOS, action: 'glares at', solo: 'sends a deadly anime glare',
    providers: { nekos: ['angry', 'stare'], waifu: [] }, searchTerms: ['glare', 'death stare', 'angry stare'],
  },
  scream: {
    aliases: ['screams', 'yell', 'screamat', 'shout', 'aaaah'], phrases: ['scream at'], emoji: '😱',
    category: CATEGORY.CHAOS, action: 'screams at', solo: 'lets out an absolutely enormous scream',
    providers: { nekos: [], waifu: [] }, searchTerms: ['scream', 'screaming', 'yell'],
  },
  run: {
    aliases: ['runs', 'flee', 'runaway', 'sprint', 'dash'], emoji: '🏃',
    category: CATEGORY.CHAOS, action: 'runs away from', solo: 'runs away at maximum speed',
    providers: { nekos: ['run'], waifu: [] }, searchTerms: ['run away', 'running away', 'flee'],
  },

  // ── EMOTIONS / EXPRESSIONS ──────────────────────────────────────────────
  cry: {
    aliases: ['crying', 'sob', 'tears', 'weep', 'bawl'], emoji: '😭',
    category: CATEGORY.EMOTION, action: 'cries with', solo: 'bursts into tears',
    providers: { nekos: ['cry'], waifu: ['cry'] }, searchTerms: ['cry', 'crying', 'sob'],
  },
  laugh: {
    aliases: ['laughing', 'lol', 'lmao', 'giggle', 'rofl'], emoji: '😂',
    category: CATEGORY.EMOTION, action: 'laughs with', solo: 'bursts into uncontrollable laughter',
    providers: { nekos: ['laugh'], waifu: [] }, searchTerms: ['laugh', 'laughing', 'giggle'],
  },
  smile: {
    aliases: ['smiling', 'grin', 'smiles', 'cheer', 'beam'], emoji: '😁',
    category: CATEGORY.EMOTION, action: 'smiles at', solo: 'shares a bright little smile',
    providers: { nekos: ['smile'], waifu: ['smile'] }, searchTerms: ['smile', 'grin'],
  },
  angry: {
    aliases: ['mad', 'rage', 'furious', 'annoyed', 'triggered'], emoji: '😡',
    category: CATEGORY.EMOTION, action: 'gets angry at', solo: 'is absolutely fuming',
    providers: { nekos: ['angry'], waifu: [] }, searchTerms: ['angry', 'rage', 'furious'],
  },
  pout: {
    aliases: ['pouting', 'pouty', 'sulk', 'poutface', 'poutyface'], emoji: '😗',
    category: CATEGORY.EMOTION, action: 'pouts at', solo: 'has activated maximum pout',
    providers: { nekos: ['pout'], waifu: [] }, searchTerms: ['pout', 'pouting', 'sulking'],
  },
  wink: {
    aliases: ['winks', 'winkwink', 'winky', 'flirtwink', 'winkie'], emoji: '😉',
    category: CATEGORY.EMOTION, action: 'winks at', solo: 'sends a cheeky wink',
    providers: { nekos: ['wink'], waifu: ['wink'] }, searchTerms: ['wink', 'winking'],
  },
  stare: {
    aliases: ['stares', 'staring', 'gaze', 'look', 'eye'], emoji: '👀',
    category: CATEGORY.EMOTION, action: 'stares at', solo: 'stares into the distance',
    providers: { nekos: ['stare'], waifu: [] }, searchTerms: ['stare', 'staring', 'gaze'],
  },
  shy: {
    aliases: ['bashful', 'timid', 'shyface', 'shyshy', 'shyness'], phrases: ['shy shy'], emoji: '🫣',
    category: CATEGORY.EMOTION, action: 'makes', solo: 'is feeling terribly shy',
    providers: { nekos: ['blush'], waifu: ['blush'] }, searchTerms: ['shy', 'bashful', 'blushing'],
  },
  dance: {
    aliases: ['dancing', 'dances', 'groove', 'boogie', 'dancey'], emoji: '💃',
    category: CATEGORY.EMOTION, action: 'dances with', solo: 'breaks into a spontaneous dance',
    providers: { nekos: ['dance'], waifu: ['dance'] }, searchTerms: ['dance', 'dancing'],
  },
  facepalm: {
    aliases: ['facepalms', 'smh', 'palm', 'doh', 'facepalmme'], emoji: '🤦',
    category: CATEGORY.EMOTION, action: 'facepalms at', solo: 'has witnessed something facepalm-worthy',
    providers: { nekos: ['facepalm'], waifu: [] }, searchTerms: ['facepalm', 'anime facepalm'],
  },
  shrug: {
    aliases: ['shrugs', 'shrugging', 'idk', 'dunno', 'meh'], emoji: '🤷',
    category: CATEGORY.EMOTION, action: 'shrugs at', solo: 'has absolutely no idea what is happening',
    providers: { nekos: ['shrug'], waifu: [] }, searchTerms: ['shrug', 'idk'],
  },
  wave: {
    aliases: ['waves', 'waving', 'hi', 'hello', 'heyy'], emoji: '👋',
    category: CATEGORY.EMOTION, action: 'waves to', solo: 'waves hello to everyone',
    providers: { nekos: ['wave'], waifu: ['wave'] }, searchTerms: ['wave hello', 'waving'],
  },
  happy: {
    aliases: ['happiness', 'joy', 'cheerful', 'happi', 'yay'], emoji: '😄',
    category: CATEGORY.EMOTION, action: 'celebrates with', solo: 'is overflowing with happiness',
    providers: { nekos: ['happy'], waifu: ['happy'] }, searchTerms: ['happy', 'happiness', 'joy'],
  },
  excited: {
    aliases: ['excite', 'hype', 'hyped', 'exciteddd', 'wohoo'], emoji: '🤩',
    category: CATEGORY.EMOTION, action: 'gets excited with', solo: 'is ridiculously excited',
    providers: { nekos: ['happy', 'clap', 'spin'], waifu: ['happy'] }, searchTerms: ['excited', 'hype', 'celebration'],
  },
  scared: {
    aliases: ['fear', 'afraid', 'spooked', 'scareddd', 'eek'], emoji: '😨',
    category: CATEGORY.EMOTION, action: 'gets scared with', solo: 'has been thoroughly spooked',
    providers: { nekos: ['shocked'], waifu: [] }, searchTerms: ['scared', 'afraid', 'spooked', 'fear'],
  },
  shocked: {
    aliases: ['shock', 'surprised', 'surprise', 'omg', 'gasp'], emoji: '😲',
    category: CATEGORY.EMOTION, action: 'is shocked by', solo: 'has just witnessed something unbelievable',
    providers: { nekos: ['shocked'], waifu: [] }, searchTerms: ['shocked', 'surprised', 'gasp'],
  },
  confused: {
    aliases: ['confuse', 'huh', 'what', 'lost', 'puzzled'], emoji: '😵‍💫',
    category: CATEGORY.EMOTION, action: 'is confused by', solo: 'is trying very hard to understand',
    providers: { nekos: ['confused'], waifu: [] }, searchTerms: ['confused', 'puzzled', 'huh'],
  },
  bored: {
    aliases: ['boring', 'boreddd', 'uninterested', 'yawn', 'sleepybored'], emoji: '🥱',
    category: CATEGORY.EMOTION, action: 'is bored by', solo: 'is experiencing legendary levels of boredom',
    providers: { nekos: ['bored', 'yawn'], waifu: [] }, searchTerms: ['bored', 'boredom', 'yawn'],
  },
  smug: {
    aliases: ['smugface', 'smirk', 'smuggy', 'cocky', 'smugmode'], emoji: '😏',
    category: CATEGORY.EMOTION, action: 'smirks at', solo: 'is wearing the most smug expression',
    providers: { nekos: ['smug'], waifu: ['smug'] }, searchTerms: ['smug', 'smirk', 'cocky'],
  },
  think: {
    aliases: ['thinking', 'hmm', 'ponder', 'thought', 'thinkingface'], emoji: '🤔',
    category: CATEGORY.EMOTION, action: 'ponders with', solo: 'is thinking very hard',
    providers: { nekos: ['think'], waifu: [] }, searchTerms: ['thinking', 'ponder', 'hmm'],
  },
  sigh: {
    aliases: ['sighs', 'sighhh', 'exhale', 'ugh', 'sighsigh'], emoji: '😮‍💨',
    category: CATEGORY.EMOTION, action: 'sighs at', solo: 'lets out the longest sigh',
    providers: { nekos: [], waifu: [] }, searchTerms: ['sigh', 'sighing', 'exasperated'],
  },
  beg: {
    aliases: ['begging', 'plead', 'pleading', 'please', 'begme'], emoji: '🥺',
    category: CATEGORY.EMOTION, action: 'begs', solo: 'is giving the most persuasive puppy eyes',
    providers: { nekos: [], waifu: [] }, searchTerms: ['beg', 'begging', 'puppy eyes', 'pleading'],
  },

  // ── SOCIAL / DAILY ───────────────────────────────────────────────────────
  goodnight: {
    aliases: ['gn', 'night', 'sleepwell', 'oyasumi', 'nightnight'], emoji: '🌙',
    category: CATEGORY.SOCIAL, action: 'wishes a good night to', solo: 'wishes everyone a peaceful good night',
    providers: { nekos: ['sleep'], waifu: [] }, searchTerms: ['goodnight', 'good night', 'sleep'],
  },
  goodmorning: {
    aliases: ['gm', 'morning', 'ohayo', 'morninggg', 'wakeup'], emoji: '🌅',
    category: CATEGORY.SOCIAL, action: 'wishes a good morning to', solo: 'wishes everyone a beautiful morning',
    providers: { nekos: [], waifu: [] }, searchTerms: ['good morning', 'morning greeting', 'wake up'],
  },
  sorry: {
    aliases: ['sorr', 'apologies', 'apologize', 'mybad', 'gomen'], emoji: '🥹',
    category: CATEGORY.SOCIAL, action: 'apologises to', solo: 'offers a heartfelt apology',
    providers: { nekos: [], waifu: [] }, searchTerms: ['sorry', 'apology', 'apologize'],
  },
  congrats: {
    aliases: ['congratulations', 'gg', 'welldone', 'proud', 'celebration'], emoji: '🎉',
    category: CATEGORY.SOCIAL, action: 'congratulates', solo: 'is celebrating a win',
    providers: { nekos: ['clap', 'happy'], waifu: [] }, searchTerms: ['congratulations', 'celebration', 'well done'],
  },
  animewelcome: {
    // .welcome is already a native group-greeting command. Use .animewelcome here.
    aliases: ['wb', 'greet', 'greeting', 'salutations', 'goodtoseeyou'], emoji: '🎀',
    category: CATEGORY.SOCIAL, action: 'welcomes', solo: 'welcomes everyone with open arms',
    providers: { nekos: ['wave', 'hug'], waifu: ['wave', 'hug'] }, searchTerms: ['welcome', 'greeting', 'hello'],
  },
  sleep: {
    aliases: ['sleepy', 'sleeps', 'nap', 'snooze', 'zzz'], emoji: '😴',
    category: CATEGORY.SOCIAL, action: 'falls asleep beside', solo: 'is drifting off to sleep',
    providers: { nekos: ['sleep'], waifu: [] }, searchTerms: ['sleep', 'sleeping', 'nap'],
  },
  peek: {
    aliases: ['peeks', 'peekaboo', 'peeking', 'lookin', 'sneak'], emoji: '👀',
    category: CATEGORY.SOCIAL, action: 'peeks at', solo: 'is peeking from around the corner',
    providers: { nekos: ['lurk'], waifu: [] }, searchTerms: ['peek', 'peekaboo', 'peeking'],
  },
  salute: {
    aliases: ['salutes', 'sir', 'yessir', 'saluteme', 'respect'], phrases: ['yes sir'], emoji: '🫡',
    category: CATEGORY.SOCIAL, action: 'salutes', solo: 'stands at attention and salutes',
    providers: { nekos: ['salute'], waifu: [] }, searchTerms: ['salute', 'respect'],
  },
  hide: {
    aliases: ['hides', 'hiding', 'hideme', 'hidehide', 'duck'], phrases: ['hide me'], emoji: '🫥',
    category: CATEGORY.SOCIAL, action: 'hides from', solo: 'has disappeared into the shadows',
    providers: { nekos: ['lurk'], waifu: [] }, searchTerms: ['hide', 'hiding', 'disappear'],
  },

  // ── EXTRA REACTIONS ──────────────────────────────────────────────────────
  tickle: {
    aliases: ['tickles', 'tickleme', 'itch', 'itchy', 'tickytick'], emoji: '😂',
    category: CATEGORY.PLAYFUL, action: 'tickles', solo: 'is preparing the tickle attack',
    providers: { nekos: ['tickle'], waifu: [] }, searchTerms: ['tickle', 'tickling'],
  },
  glomp: {
    aliases: ['glomps', 'tacklehug', 'pouncehug', 'leaphug', 'smushhug'], emoji: '💥',
    category: CATEGORY.PLAYFUL, action: 'glomps', solo: 'launches into a full-force friendly glomp',
    providers: { nekos: ['glomp'], waifu: ['glomp'] }, searchTerms: ['glomp', 'anime tackle hug'],
  },
  handshake: {
    aliases: ['shakehands', 'shakehand', 'clasp', 'formalhello', 'brofist'], emoji: '🤝',
    category: CATEGORY.PLAYFUL, action: 'shakes hands with', solo: 'offers a firm handshake',
    providers: { nekos: ['handshake'], waifu: [] }, searchTerms: ['handshake', 'shaking hands'],
  },
  nod: {
    aliases: ['nods', 'nodding', 'yep', 'agree', 'approval'], emoji: '🙂',
    category: CATEGORY.PLAYFUL, action: 'nods to', solo: 'gives a firm approving nod',
    providers: { nekos: ['nod'], waifu: [] }, searchTerms: ['nod', 'nodding', 'agree'],
  },
  clap: {
    aliases: ['claps', 'clapping', 'applause', 'bravo', 'bigclap'], emoji: '👏',
    category: CATEGORY.PLAYFUL, action: 'applauds', solo: 'starts a round of applause',
    providers: { nekos: ['clap'], waifu: [] }, searchTerms: ['clap', 'applause', 'clapping'],
  },
  nope: {
    aliases: ['nah', 'nahh', 'noooo', 'rathernot', 'nothanks'], emoji: '🙅',
    category: CATEGORY.PLAYFUL, action: 'firmly disagrees with', solo: 'has decided that the answer is absolutely no',
    providers: { nekos: ['nope'], waifu: [] }, searchTerms: ['nope', 'no', 'disagree'],
  },
  thumbsup: {
    aliases: ['thumb', 'upthumb', 'goodjob', 'wellplayed', 'upvote'], emoji: '👍',
    category: CATEGORY.PLAYFUL, action: 'gives a thumbs-up to', solo: 'gives a big thumbs-up',
    providers: { nekos: ['thumbsup'], waifu: [] }, searchTerms: ['thumbs up', 'approval', 'good job'],
  },
  spin: {
    aliases: ['spins', 'spinning', 'twirl', 'twirls', 'whirl'], emoji: '💫',
    category: CATEGORY.PLAYFUL, action: 'spins around with', solo: 'does a dramatic little spin',
    providers: { nekos: ['spin'], waifu: [] }, searchTerms: ['spin', 'twirl', 'spinning'],
  },
  wag: {
    aliases: ['wags', 'wagging', 'tailwag', 'tailwags', 'waggy'], emoji: '🐾',
    category: CATEGORY.PLAYFUL, action: 'wags excitedly at', solo: 'is wagging with excitement',
    providers: { nekos: ['wag'], waifu: [] }, searchTerms: ['wag', 'tail wag', 'wagging'],
  },
  bleh: {
    aliases: ['blehs', 'blehh', 'tongueout', 'blehface', 'raspberry'], emoji: '😛',
    category: CATEGORY.PLAYFUL, action: 'sticks out a tongue at', solo: 'sticks out a tongue in peak silliness',
    providers: { nekos: ['bleh'], waifu: [] }, searchTerms: ['bleh', 'tongue out', 'raspberry'],
  },
  carry: {
    aliases: ['carries', 'carryme', 'piggyback', 'liftme', 'scoopup'], emoji: '🫶',
    category: CATEGORY.PLAYFUL, action: 'carries', solo: 'offers someone a piggyback ride',
    providers: { nekos: ['carry'], waifu: [] }, searchTerms: ['carry', 'piggyback', 'carrying'],
  },
  kabedon: {
    aliases: ['wallslam', 'wallpin', 'wallpress', 'animewall', 'walltrap'], emoji: '💘',
    category: CATEGORY.PLAYFUL, action: 'does a dramatic kabedon to', solo: 'practises a dramatic kabedon pose',
    providers: { nekos: ['kabedon'], waifu: [] }, searchTerms: ['kabedon', 'wall slam', 'anime wall pin'],
  },
  tableflip: {
    aliases: ['tablethrow', 'deskflip', 'ragequit', 'upsettable', 'fuming'], emoji: '💢',
    category: CATEGORY.PLAYFUL, action: 'tableflips in front of', solo: 'flips an imaginary table in pure frustration',
    providers: { nekos: ['tableflip'], waifu: [] }, searchTerms: ['table flip', 'tableflip', 'rage'],
  },
  sip: {
    aliases: ['sips', 'sipping', 'drinktea', 'siptea', 'slurp'], emoji: '🧋',
    category: CATEGORY.PLAYFUL, action: 'shares a sip with', solo: 'takes a quiet sip and observes the chaos',
    providers: { nekos: ['sip'], waifu: [] }, searchTerms: ['sip', 'drinking tea', 'slurp'],
  },
  lurk: {
    aliases: ['lurks', 'lurking', 'observe', 'sneakpeek', 'peep'], emoji: '🕵️',
    category: CATEGORY.PLAYFUL, action: 'quietly lurks near', solo: 'is silently observing from the shadows',
    providers: { nekos: ['lurk'], waifu: [] }, searchTerms: ['lurk', 'sneaking', 'peeking'],
  },
};

// ── CATALOGUE VALIDATION / LOOKUP ────────────────────────────────────────────
function normalizeCommandKey(value) {
  return String(value || '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

function escapeRegex(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function caseInsensitiveLiteral(value) {
  let output = '';
  let inWhitespace = false;
  for (const char of String(value)) {
    if (/\s/.test(char)) {
      if (!inWhitespace) output += '\\s+';
      inWhitespace = true;
      continue;
    }
    inWhitespace = false;
    if (/[a-z]/i.test(char)) output += `[${char.toLowerCase()}${char.toUpperCase()}]`;
    else output += escapeRegex(char);
  }
  return output;
}

const RESERVED_PREFIXES = [
  'kick', 'welcome', 'info', 'menu', 'sticker', 'stickeraudio', 'gif',
  'video', 'photo', 'forward', 'send', 'react', 'edit', 'rotate', 'flip',
  'restart', 'retry', 'setvar', 'getvar', 'delvar', 'setenv', 'delsudo',
  'alias', 'afk', 'autodl', 'chatbot', 'mention', 'delete', 'autovv',
  'testalive', 'attp', 'tts', 'upload', 'fancy', 'filter', 'delfilter',
  'testfilter', 'stickcmd', 'unstick', 'getstick', 'diff', 'getjids',
  'users', 'uptime', 'schedule', 'cancel', 'age', 'cntd', 'ping', 'vv',
  'ai', 'mem', 'hatch', 'log', 'img', 'find', 'mp3', 'slow', 'sped',
  'bass', 'doc', 'square', 'resize', 'compress', 'zap', 'spoiler', 'trim',
  'black', 'avmix', 'vmix', 'circle', 'interp', 'take', 'mp4', 'url',
  'clear', 'pdf', 'insta', 'fb', 'story', 'pinterest', 'tiktok', 'song',
  'yts', 'ytv', 'yta', 'play', 'spotify',
  // Additional native Raganork commands found in the repository's actual plugins.
  'add', 'promote', 'requests', 'leave', 'quoted', 'demote', 'mute', 'unmute',
  'jid', 'invite', 'revoke', 'glock', 'gunlock', 'gname', 'gdesc', 'common',
  'tag', 'block', 'join', 'unblock', 'pp', 'gpp', 'gstatus',
  'warn', 'rmwarn', 'resetwarn', 'setwarnlimit',
  'allvar', 'language', 'adminaccess', 'settings', 'mode', 'antidelete',
  'disappear', 'toggle', 'install', 'plugin', 'remove', 'pupdate',
  'games', 'setalive', 'setinfo', 'setname', 'setowner', 'setimage',
  'platform', 'voicemail', 'callreject', 'antibot', 'antispam', 'pdm',
  'antidemote', 'antipromote', 'antilink', 'antistatus', 'antiword',
  'automute', 'autounmute', 'getmute', 'antifake', 'msgs', 'inactive',
  'reload', 'reboot', 'update',
];

const ALIAS_TO_MAIN = new Map();

// Register canonical names first so aliases cannot silently steal a future
// main command. A punctuated/space-separated alias that normalizes to its own
// canonical command (for example high-five -> highfive) is a harmless synonym.
for (const [mainName, reaction] of Object.entries(REACTIONS)) {
  if (!Array.isArray(reaction.aliases) || reaction.aliases.length !== 5) {
    throw new Error(`${PLUGIN_TAG} ${mainName} must have exactly five aliases.`);
  }
  const normalizedMain = normalizeCommandKey(mainName);
  if (!normalizedMain || ALIAS_TO_MAIN.has(normalizedMain)) {
    throw new Error(`${PLUGIN_TAG} duplicate reaction command: ${mainName}`);
  }
  for (const reserved of RESERVED_PREFIXES) {
    if (mainName.startsWith(reserved)) {
      throw new Error(`${PLUGIN_TAG} ${mainName} conflicts with reserved Raganork command prefix: ${reserved}`);
    }
  }
  ALIAS_TO_MAIN.set(normalizedMain, mainName);
}

for (const [mainName, reaction] of Object.entries(REACTIONS)) {
  const normalizedMain = normalizeCommandKey(mainName);
  for (const alias of reaction.aliases) {
    const normalizedAlias = normalizeCommandKey(alias);
    if (!normalizedAlias) throw new Error(`${PLUGIN_TAG} empty alias on ${mainName}`);
    const existing = ALIAS_TO_MAIN.get(normalizedAlias);
    if (existing && existing !== mainName) {
      throw new Error(`${PLUGIN_TAG} duplicate alias/command name: ${alias} (${existing} / ${mainName})`);
    }
    for (const reserved of RESERVED_PREFIXES) {
      if (normalizedAlias.startsWith(reserved)) {
        throw new Error(`${PLUGIN_TAG} alias \"${alias}\" conflicts with reserved Raganork prefix: ${reserved}`);
      }
    }
    ALIAS_TO_MAIN.set(normalizedAlias, mainName);
  }
  for (const phrase of reaction.phrases || []) {
    const normalizedPhrase = normalizeCommandKey(phrase);
    if (!normalizedPhrase) continue;
    const existing = ALIAS_TO_MAIN.get(normalizedPhrase);
    if (existing && existing !== mainName) {
      throw new Error(`${PLUGIN_TAG} duplicate phrase alias: ${phrase} (${existing} / ${mainName})`);
    }
    ALIAS_TO_MAIN.set(normalizedPhrase, mainName);
  }
}

const FUNGENDER_ALIASES = ['mygender', 'setgender', 'pairgender', 'animegender', 'genderpref'];
if (ALIAS_TO_MAIN.has('fungender')) throw new Error(`${PLUGIN_TAG} duplicate command: fungender`);
ALIAS_TO_MAIN.set('fungender', 'fungender');
for (const alias of FUNGENDER_ALIASES) {
  const normalized = normalizeCommandKey(alias);
  if (!normalized || ALIAS_TO_MAIN.has(normalized)) throw new Error(`${PLUGIN_TAG} duplicate gender preference alias: ${alias}`);
  for (const reserved of RESERVED_PREFIXES) {
    if (normalized.startsWith(reserved)) throw new Error(`${PLUGIN_TAG} gender alias "${alias}" conflicts with reserved Raganork prefix: ${reserved}`);
  }
  ALIAS_TO_MAIN.set(normalized, 'fungender');
}

// ── PROVIDER DISCOVERY / SAFE MEDIA RETRIEVAL ─────────────────────────────────
let nekosEndpointCache = { expiresAt: 0, endpoints: new Set() };
let gifukaiActionCache = { expiresAt: 0, actions: new Set() };
const mediaBufferCache = new Map();
const recentMediaByCommand = new Map();
// User preferences are deliberately ephemeral and account-scoped. No gender
// data is written to Neon, Sequelize, config variables, or disk.
const genderPreferences = new Map();

function logProviderFailure(provider, error) {
  const message = error?.message || String(error || 'unknown error');
  if (config.DEBUG) console.warn(`${PLUGIN_TAG} ${provider}: ${message}`);
}

async function getNekosEndpoints() {
  if (Date.now() < nekosEndpointCache.expiresAt) return nekosEndpointCache.endpoints;
  try {
    const response = await axios.get('https://nekos.best/api/v2/endpoints', {
      timeout: REQUEST_TIMEOUT_MS,
      maxContentLength: MAX_API_JSON_BYTES,
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    });
    const body = response.data;
    const endpoints = new Set(
      body && typeof body === 'object' && !Array.isArray(body)
        ? Object.keys(body).map((key) => key.toLowerCase())
        : []
    );
    nekosEndpointCache = {
      endpoints,
      expiresAt: Date.now() + (endpoints.size ? NEKOS_ENDPOINT_TTL_MS : EMPTY_ENDPOINT_RETRY_MS),
    };
  } catch (error) {
    logProviderFailure('Nekos.best endpoint discovery', error);
    nekosEndpointCache = { endpoints: new Set(), expiresAt: Date.now() + EMPTY_ENDPOINT_RETRY_MS };
  }
  return nekosEndpointCache.endpoints;
}

async function getGifukaiActions() {
  if (Date.now() < gifukaiActionCache.expiresAt) return gifukaiActionCache.actions;
  try {
    const response = await axios.get(`${GIFUKAI_API_BASE}/actions`, {
      timeout: REQUEST_TIMEOUT_MS,
      maxContentLength: MAX_API_JSON_BYTES,
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
    });
    const rawActions = response.data?.actions;
    const names = Array.isArray(rawActions)
      ? rawActions.map((item) => typeof item === 'string' ? item : item?.action || item?.name)
      : rawActions && typeof rawActions === 'object'
        ? Object.keys(rawActions)
        : [];
    const actions = new Set(names.filter((name) => typeof name === 'string').map((name) => name.toLowerCase()));
    gifukaiActionCache = {
      actions,
      expiresAt: Date.now() + (actions.size ? GIFUKAI_ACTION_TTL_MS : EMPTY_ENDPOINT_RETRY_MS),
    };
  } catch (error) {
    logProviderFailure('Gifukai action discovery', error);
    gifukaiActionCache = { actions: new Set(), expiresAt: Date.now() + EMPTY_ENDPOINT_RETRY_MS };
  }
  return gifukaiActionCache.actions;
}

function isTrustedMediaUrl(rawUrl, provider) {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== 'https:') return false;
    const host = url.hostname.toLowerCase();
    if (provider === 'gifukai') return host === 'cdn.gifukai.com';
    if (provider === 'nekos') return host === 'nekos.best' || host.endsWith('.nekos.best');
    if (provider === 'waifu') return host === 'waifu.pics' || host.endsWith('.waifu.pics');
  } catch (_) {}
  return false;
}

function isGifBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 10) return false;
  const signature = buffer.subarray(0, 6).toString('ascii');
  return signature === 'GIF87a' || signature === 'GIF89a';
}

function chooseNotRecentlyUsed(commandName, urls) {
  if (!urls.length) return null;
  const recent = recentMediaByCommand.get(commandName) || [];
  const fresh = urls.filter((url) => !recent.includes(url));
  const pool = fresh.length ? fresh : urls;
  const chosen = pool[Math.floor(Math.random() * pool.length)];
  const nextRecent = [chosen, ...recent.filter((item) => item !== chosen)].slice(0, RECENT_MEDIA_PER_COMMAND);
  recentMediaByCommand.set(commandName, nextRecent);
  return chosen;
}

async function downloadVerifiedGif(url, provider) {
  if (!isTrustedMediaUrl(url, provider)) throw new Error('Provider returned an untrusted media host.');
  const cached = mediaBufferCache.get(url);
  if (cached && cached.expiresAt > Date.now()) return Buffer.from(cached.buffer);

  const response = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout: 15000,
    maxContentLength: MAX_MEDIA_BYTES,
    maxBodyLength: MAX_MEDIA_BYTES,
    maxRedirects: 0,
    headers: { 'User-Agent': USER_AGENT, Accept: 'image/gif,*/*;q=0.5' },
  });
  const buffer = Buffer.from(response.data);
  if (buffer.length > MAX_MEDIA_BYTES) throw new Error('The reaction GIF is too large.');
  if (!isGifBuffer(buffer)) throw new Error('The provider did not return a valid GIF file.');

  mediaBufferCache.set(url, { buffer, expiresAt: Date.now() + MEDIA_CACHE_TTL_MS });
  while (mediaBufferCache.size > MEDIA_CACHE_MAX_ITEMS) {
    mediaBufferCache.delete(mediaBufferCache.keys().next().value);
  }
  return buffer;
}

const GIFUKAI_ACTION_OVERRIDES = {
  animekick: 'kick',
  holdhands: 'handhold',
};

async function lookupGifukai(reaction, command, pairing) {
  const action = String(reaction.gifukaiAction || GIFUKAI_ACTION_OVERRIDES[command] || command).toLowerCase();
  const actions = await getGifukaiActions();
  if (!actions.has(action)) return null;

  // Pairing is actor-first, target-second (f/m). When either person has no
  // opt-in preference, omit the filter rather than inferring their gender.
  const requestedPairings = pairing ? [pairing, null] : [null];
  for (const requestedPairing of requestedPairings) {
    try {
      const response = await axios.get(`${GIFUKAI_API_BASE}/${encodeURIComponent(action)}`, {
        params: requestedPairing ? { pairing: requestedPairing } : {},
        timeout: REQUEST_TIMEOUT_MS,
        maxContentLength: MAX_API_JSON_BYTES,
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      });
      const body = response.data || {};
      const returnedAction = String(body.action || action).toLowerCase();
      const url = body.url;
      if (returnedAction !== action || typeof url !== 'string' || !isTrustedMediaUrl(url, 'gifukai')) continue;
      try {
        const buffer = await downloadVerifiedGif(url, 'gifukai');
        const recentKey = `${command}:${requestedPairing || 'random'}`;
        const recent = recentMediaByCommand.get(recentKey) || [];
        // Gifukai returns one random asset per request. We record recent results
        // for diagnostics, but never reject a valid action solely because the
        // provider happens to repeat an asset: that would create a false
        // 'no media available' failure for otherwise valid reactions.
        recentMediaByCommand.set(recentKey, [url, ...recent].slice(0, RECENT_MEDIA_PER_COMMAND));
        return { buffer, provider: 'Gifukai', tag: action, anime: body.anime || null, pairing: requestedPairing || null };
      } catch (error) {
        logProviderFailure(`Gifukai ${action} media`, error);
      }
    } catch (error) {
      logProviderFailure(`Gifukai ${action}${requestedPairing ? ` (${requestedPairing})` : ''}`, error);
    }
  }
  return null;
}

async function lookupNekos(reaction, command) {
  const endpoints = await getNekosEndpoints();
  for (const tag of reaction.providers.nekos || []) {
    if (!endpoints.has(tag)) continue;
    try {
      const response = await axios.get(`https://nekos.best/api/v2/${encodeURIComponent(tag)}`, {
        params: { amount: 8 },
        timeout: REQUEST_TIMEOUT_MS,
        maxContentLength: MAX_API_JSON_BYTES,
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      });
      const results = Array.isArray(response.data?.results) ? response.data.results : [];
      const candidates = results
        .map((item) => item?.url)
        .filter((url) => typeof url === 'string' && isTrustedMediaUrl(url, 'nekos'));
      const ordered = [];
      while (candidates.length) {
        const index = Math.floor(Math.random() * candidates.length);
        ordered.push(candidates.splice(index, 1)[0]);
      }
      const selected = chooseNotRecentlyUsed(command, ordered) || ordered[0];
      const attempts = selected ? [selected, ...ordered.filter((url) => url !== selected)] : ordered;
      // A single stale CDN object should not discard the rest of a healthy API batch.
      for (const candidate of attempts) {
        try {
          return { buffer: await downloadVerifiedGif(candidate, 'nekos'), provider: 'Nekos.best', tag };
        } catch (error) {
          logProviderFailure(`Nekos.best ${tag} media`, error);
        }
      }
    } catch (error) {
      logProviderFailure(`Nekos.best ${tag}`, error);
    }
  }
  return null;
}

async function lookupWaifu(reaction, command) {
  for (const tag of reaction.providers.waifu || []) {
    if (!WAIFU_SFW_TAGS.has(tag)) continue;
    try {
      const response = await axios.get(`https://api.waifu.pics/sfw/${encodeURIComponent(tag)}`, {
        timeout: REQUEST_TIMEOUT_MS,
        maxContentLength: MAX_API_JSON_BYTES,
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
      });
      const url = response.data?.url;
      if (typeof url !== 'string' || !isTrustedMediaUrl(url, 'waifu')) continue;
      const recent = recentMediaByCommand.get(command) || [];
      if (recent.includes(url)) continue;
      const buffer = await downloadVerifiedGif(url, 'waifu');
      recentMediaByCommand.set(command, [url, ...recent].slice(0, RECENT_MEDIA_PER_COMMAND));
      return { buffer, provider: 'Waifu.pics', tag };
    } catch (error) {
      logProviderFailure(`Waifu.pics ${tag}`, error);
    }
  }
  return null;
}

async function resolveReactionMedia(command, reaction, pairing) {
  const providers = [
    () => lookupGifukai(reaction, command, pairing),
    () => lookupNekos(reaction, command),
    () => lookupWaifu(reaction, command),
  ];
  for (const lookup of providers) {
    const found = await lookup();
    if (found?.buffer && isGifBuffer(found.buffer)) return found;
  }
  return null;
}

// ── TARGET RESOLUTION / CAPTIONS ────────────────────────────────────────────
function cleanLabel(value, maxLength = 40) {
  return String(value || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/[\r\n@*_~`]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLength);
}

function isIndividualJid(jid) {
  return typeof jid === 'string' && /@(s\.whatsapp\.net|lid)$/.test(jid);
}

function jidDigits(jid) {
  if (!jid || typeof jid !== 'string') return '';
  return jid.split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
}

function mentionLabel(jid, fallback) {
  const digits = jidDigits(jid);
  return digits ? `@${digits}` : (fallback || 'someone');
}

function getActorJid(message) {
  const jid = message.sender || message.data?.key?.participant || message.data?.key?.remoteJid;
  return isIndividualJid(jid) ? jid : null;
}

function getReplyTarget(message, actorJid) {
  const reply = message.reply_message;
  if (!reply) return null;
  let jid = reply.jid || reply.data?.key?.participant || reply.data?.key?.participantAlt;
  if (!jid && reply.fromMe) jid = actorJid;
  if (!jid && message.isGroup) jid = reply.remoteJid;
  if (!jid && !message.isGroup && reply.remoteJid && reply.remoteJid !== message.client.user?.id) {
    jid = reply.remoteJid;
  }
  return isIndividualJid(jid) ? jid : null;
}

function resolveTarget(message, actorJid) {
  const mentions = Array.isArray(message.mention) ? message.mention : [];
  const mentionedTarget = mentions.find((jid) => isIndividualJid(jid) && jid !== actorJid);
  if (mentionedTarget) return mentionedTarget;
  return getReplyTarget(message, actorJid);
}

function genderPreferenceKey(message, jid) {
  const account = String(message.client?.user?.id || 'default').split(':')[0].toLowerCase();
  return `${account}|${jid}`;
}

function getReactionPairing(message, actorJid, targetJid) {
  const actorGender = actorJid ? genderPreferences.get(genderPreferenceKey(message, actorJid)) : null;
  if (targetJid) {
    const targetGender = genderPreferences.get(genderPreferenceKey(message, targetJid));
    return actorGender && targetGender ? `${actorGender}${targetGender}` : null;
  }
  return actorGender || null;
}

function getQuotedMessage(message) {
  return message.reply_message && message.quoted ? message.quoted : message.data;
}

function buildCaption(message, reaction, targetJid) {
  const actorJid = getActorJid(message);
  const actorName = cleanLabel(message.senderName, 35) || cleanLabel(jidDigits(actorJid), 25) || 'Someone';
  const actor = actorJid ? mentionLabel(actorJid, actorName) : actorName;
  const mentions = [];
  if (actorJid) mentions.push(actorJid);

  if (targetJid) {
    const target = mentionLabel(targetJid, 'someone');
    if (targetJid !== actorJid) mentions.push(targetJid);
    return {
      caption: `✦ *${actor} ${reaction.action} ${target}! ${reaction.emoji}*`,
      mentions: [...new Set(mentions)],
    };
  }

  return {
    caption: `✦ *${actor} ${reaction.solo}. ${reaction.emoji}*`,
    mentions: [...new Set(mentions)],
  };
}

function getBotName() {
  const configured = String(config.BOT_INFO || '').split(';')[0].trim();
  return cleanLabel(configured || config.BOT_NAME || 'Raganork', 45) || 'Raganork';
}

function getStickerMetadata(message, reaction) {
  const botName = getBotName();
  const username = cleanLabel(message.senderName, 35) || cleanLabel(jidDigits(getActorJid(message)), 25) || 'user';
  return {
    packname: `${botName}•${username}`,
    author: botName,
    categories: [reaction.emoji],
  };
}

// ── TEMPORARY MEDIA CONVERSION ───────────────────────────────────────────────
async function convertGifToMp4(gifPath) {
  const outputPath = uniqueTempPath('anime-reaction.mp4');
  try {
    await runFfmpeg(
      ffmpeg(gifPath)
        .noAudio()
        .videoCodec('libx264')
        .outputOptions([
          '-pix_fmt yuv420p',
          '-movflags +faststart',
          '-t 12',
          '-an',
        ])
        .format('mp4'),
      outputPath,
    );
    return outputPath;
  } catch (error) {
    await fs.promises.unlink(outputPath).catch(() => {});
    throw new Error(`GIF-to-video conversion failed: ${error.message}`);
  }
}

async function renderSyntheticSfx(category) {
  const presets = {
    [CATEGORY.AFFECTION]: { frequency: 880, duration: 0.32, fadeStart: 0.18, volume: 0.18 },
    [CATEGORY.CHAOS]: { frequency: 165, duration: 0.28, fadeStart: 0.11, volume: 0.30 },
    [CATEGORY.EMOTION]: { frequency: 587, duration: 0.34, fadeStart: 0.20, volume: 0.18 },
    [CATEGORY.SOCIAL]: { frequency: 1046, duration: 0.26, fadeStart: 0.15, volume: 0.16 },
    [CATEGORY.PLAYFUL]: { frequency: 740, duration: 0.24, fadeStart: 0.13, volume: 0.20 },
  };
  const preset = presets[category] || presets[CATEGORY.PLAYFUL];
  const outputPath = uniqueTempPath('anime-reaction-sfx.wav');
  try {
    await runFfmpeg(
      ffmpeg()
        .input(`sine=frequency=${preset.frequency}:sample_rate=48000:duration=${preset.duration}`)
        .inputFormat('lavfi')
        .audioFilters(`afade=t=out:st=${preset.fadeStart}:d=${(preset.duration - preset.fadeStart).toFixed(2)},volume=${preset.volume}`)
        .audioCodec('pcm_s16le')
        .audioChannels(1)
        .audioFrequency(48000)
        .format('wav'),
      outputPath,
    );
    return await fs.promises.readFile(outputPath);
  } finally {
    await fs.promises.unlink(outputPath).catch(() => {});
  }
}

function isRecognizedAudioBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return false;
  // Ogg/Opus, WAV, MP3 (ID3 or frame sync), and ISO-BMFF audio containers.
  if (buffer.subarray(0, 4).toString('ascii') === 'OggS') return true;
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WAVE') return true;
  if (buffer.subarray(0, 3).toString('ascii') === 'ID3') return true;
  if (buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0) return true;
  return buffer.subarray(4, 8).toString('ascii') === 'ftyp';
}

async function getReactionSfx(reaction) {
  const key = `FUN_SFX_${String(reaction.category || CATEGORY.PLAYFUL).toUpperCase()}`;
  const customUrl = config[key] || process.env[key];
  if (customUrl && /^https:\/\//i.test(String(customUrl))) {
    try {
      const buffer = await fetchPublicBuffer(String(customUrl), {
        maxBytes: MAX_SFX_BYTES,
        timeout: 12000,
      });
      if (!isRecognizedAudioBuffer(buffer)) throw new Error('The custom SFX URL did not return a recognized audio file.');
      return buffer;
    } catch (error) {
      logProviderFailure(`${key} custom audio`, error);
    }
  }
  return renderSyntheticSfx(reaction.category);
}

async function sendCaption(message, caption, mentions, quoted) {
  return message.sendMessage(caption, 'text', { quoted, mentions });
}

async function sendReaction(message, command, reaction) {
  const actorJid = getActorJid(message);
  const targetJid = resolveTarget(message, actorJid);
  const quoted = getQuotedMessage(message);
  const { caption, mentions } = buildCaption(message, reaction, targetJid);
  const pairing = getReactionPairing(message, actorJid, targetJid);
  const media = await resolveReactionMedia(command, reaction, pairing);

  if (!media) {
    return message.sendReply(
      `I couldn't find a verified SFW anime GIF for *${command}* right now. Please try again later; I won't send an unrelated reaction.`,
      'text',
      { quoted },
    );
  }

  const sourcePath = uniqueTempPath('anime-reaction-source.gif');
  let videoPath = null;
  let stickerPath = null;
  let exifPath = null;

  try {
    await fs.promises.writeFile(sourcePath, media.buffer);
    const mode = getMediaMode();

    if (mode === 'gif' || mode === 'video') {
      videoPath = await convertGifToMp4(sourcePath);
      const videoBuffer = await fs.promises.readFile(videoPath);
      await message.sendReply(videoBuffer, 'video', {
        caption,
        mentions,
        quoted,
        gifPlayback: mode === 'gif',
      });
      return { provider: media.provider, mode };
    }

    stickerPath = await makeAnimatedSticker(sourcePath, 'video');
    exifPath = await addExif(await fs.promises.readFile(stickerPath), getStickerMetadata(message, reaction));
    const stickerBuffer = await fs.promises.readFile(exifPath);

    if (mode === 'audiosticker') {
      const audioBuffer = await getReactionSfx(reaction);
      await message.sendReply(stickerBuffer, 'sticker', {
        audio: audioBuffer,
        emojis: reaction.emoji,
        quoted,
      });
    } else {
      await message.sendReply(stickerBuffer, 'sticker', {
        emojis: reaction.emoji,
        quoted,
      });
    }

    // WhatsApp stickers cannot display a text caption. Send the caption directly
    // after the sticker so it appears immediately underneath it in the chat.
    await sendCaption(message, caption, mentions, quoted);
    return { provider: media.provider, mode };
  } finally {
    for (const file of [sourcePath, videoPath, stickerPath, exifPath]) {
      if (file) await fs.promises.unlink(file).catch(() => {});
    }
  }
}

// ── MEDIA MODE / OWNER CONTROLS ──────────────────────────────────────────────
function getMediaMode() {
  const raw = String(config.FUN_MEDIA_MODE || config.FUN_MEDIA || 'sticker').toLowerCase().trim();
  return VALID_MEDIA_MODES.has(raw) ? raw : 'sticker';
}

function providerStatus() {
  return [
    '• Gifukai — curated action-specific anime GIFs; optional gender pairing.',
    '• Nekos.best — live-discovered, fully SFW GIF categories.',
    '• Waifu.pics — curated SFW endpoint fallback.',
    '• Tenor — unavailable: its API was retired on June 30, 2026.',
    '• GIPHY — not wired: its documented Search API is client-side, while this plugin runs on the bot server.',
    '• KLIPY — not wired: custom server-side integrations/caching require prior approval.',
    '',
    'Only HTTPS GIFs from approved provider hosts are accepted. Each source must identify the requested action; no generic random GIFs are substituted.',
  ].join('\n');
}

function buildFunMediaHelp() {
  const p = helpPrefix();
  return [
    '*🎭 FUN MEDIA SETTINGS*',
    '',
    `Current mode: *${getMediaMode()}*`,
    '',
    `\`${p}funmedia sticker\` — animated WebP stickers`,
    `\`${p}funmedia gif\` — looping WhatsApp GIF playback`,
    `\`${p}funmedia video\` — standard MP4 video messages`,
    `\`${p}funmedia audiosticker\` — native animated sticker with attached audio`,
    `\`${p}funmedia status\` — show current settings`,
    `\`${p}funmedia providers\` — show media sources`,
    `\`${p}funmedia clearcache\` — clear cached reaction media and refresh provider discovery`,
    `\`${p}funmedia test\` — test the complete media pipeline`,
    `\`${p}funmedia reset\` — restore sticker mode`,
    `\`${p}fungender male|female|any\` — optional GIF pairing preference (set by each user)`,
    '',
    '*Optional custom audio effects*',
    `\`${p}setvar FUN_SFX_AFFECTION=https://...\``,
    `\`${p}setvar FUN_SFX_CHAOS=https://...\``,
    `\`${p}setvar FUN_SFX_EMOTION=https://...\``,
    `\`${p}setvar FUN_SFX_SOCIAL=https://...\``,
    `\`${p}setvar FUN_SFX_PLAYFUL=https://...\``,
    '_Use direct HTTPS audio-file URLs. Without a custom file, audiosticker uses a short generated tone._',
    '',
    '_Owner and sudo only. The selected media mode is persisted through Raganork configuration. Gender preferences are voluntary and memory-only._',
  ].join('\n');
}

const funMediaCommand = Module(
  {
    name: 'anime-sticker-reactions',
    pattern: `(?:funmedia|${caseInsensitiveLiteral('funmedia')})(?:\\s+(.*))?$`,
    fromMe: true,
    use: 'fun',
    desc: 'Controls the format used by anime reaction commands. Owner/sudo only. Modes: sticker, gif, video, audiosticker.',
    usage: '.funmedia [sticker|gif|video|audiosticker|status|providers|clearcache|test|reset]',
  },
  async (message, match) => {
    const input = String(match?.[1] || '').trim().toLowerCase();
    if (!input || input === 'help') return message.sendReply(buildFunMediaHelp());

    if (input === 'status') {
      return message.sendReply(`*FUN MEDIA STATUS*\n\nMode: *${getMediaMode()}*\n\n${providerStatus()}`);
    }
    if (input === 'providers') return message.sendReply(providerStatus());
    if (input === 'clearcache') {
      mediaBufferCache.clear();
      recentMediaByCommand.clear();
      nekosEndpointCache = { expiresAt: 0, endpoints: new Set() };
      gifukaiActionCache = { expiresAt: 0, actions: new Set() };
      return message.sendReply('🧹 Reaction media cache cleared. The next reaction will refresh provider data.');
    }
    if (input === 'reset') {
      await setVar('FUN_MEDIA_MODE', 'sticker');
      return message.sendReply('✨ Media mode restored to *sticker*.');
    }
    if (input === 'test') {
      await message.sendReply(`🧪 Testing reaction media in *${getMediaMode()}* mode...`);
      const result = await sendReaction(message, 'hug', REACTIONS.hug);
      if (result?.provider) {
        return message.sendReply(`✅ Test passed. Source: *${result.provider}* · Mode: *${result.mode}*`);
      }
      return;
    }
    if (!VALID_MEDIA_MODES.has(input)) {
      return message.sendReply(`Unknown mode.\n\n${buildFunMediaHelp()}`);
    }

    await setVar('FUN_MEDIA_MODE', input);
    return message.sendReply(`✨ Anime reaction media mode set to *${input}*.\nAll reaction commands will use this format.`);
  },
);

// ── REGISTER USER GENDER PREFERENCE + ALL REACTIONS ─────────────────────────
const ownCommands = [funMediaCommand];
const p = helpPrefix();
const genderAlternatives = [
  escapeRegex('fungender'),
  caseInsensitiveLiteral('fungender'),
  ...FUNGENDER_ALIASES.map(caseInsensitiveLiteral),
];
const genderPattern = `(?:${[...new Set(genderAlternatives)].join('|')})(?:\\s+(.*))?$`;
const genderDescription = `Sets your own optional GIF pairing preference; it never guesses or changes anyone else's preference. Aliases include: ${FUNGENDER_ALIASES.join(', ')}.`;

const fungenderCommand = Module(
  {
    pattern: genderPattern,
    use: 'fun',
    desc: genderDescription,
    usage: '.fungender [male|female|any] — your preference is temporary and clears when the bot restarts.',
  },
  async (message, match) => {
    const actorJid = getActorJid(message);
    if (!actorJid) return message.sendReply('I could not identify your WhatsApp account for this preference.');

    const input = String(match?.[1] || '').trim().toLowerCase();
    const key = genderPreferenceKey(message, actorJid);
    const current = genderPreferences.get(key) || null;
    const label = (value) => value === 'f' ? 'female' : value === 'm' ? 'male' : 'any / random';

    if (!input || input === 'status' || input === 'help') {
      return message.sendReply([
        '*🎀 YOUR ANIME GIF PAIRING PREFERENCE*',
        '',
        `Current preference: *${label(current)}*`,
        '',
        '`.fungender female` — use female character pairings when available.',
        '`.fungender male` — use male character pairings when available.',
        '`.fungender any` — clear your preference and use random pairings.',
        '',
        '_This only affects GIF selection when the provider has a matching action and both participants have opted in. It is stored in memory only and resets when the bot restarts._',
      ].join('\n'));
    }

    if (['female', 'f', 'woman'].includes(input)) {
      genderPreferences.set(key, 'f');
      if (genderPreferences.size > MAX_GENDER_PREFERENCES) {
        genderPreferences.delete(genderPreferences.keys().next().value);
      }
      return message.sendReply('🌸 Your GIF pairing preference is now *female*.');
    }
    if (['male', 'm', 'man'].includes(input)) {
      genderPreferences.set(key, 'm');
      if (genderPreferences.size > MAX_GENDER_PREFERENCES) {
        genderPreferences.delete(genderPreferences.keys().next().value);
      }
      return message.sendReply('✨ Your GIF pairing preference is now *male*.');
    }
    if (['any', 'random', 'clear', 'off'].includes(input)) {
      genderPreferences.delete(key);
      return message.sendReply('🎲 Your GIF pairing preference has been cleared. Pairings will be random.');
    }
    return message.sendReply('Use `.fungender male`, `.fungender female`, or `.fungender any`.');
  },
);
ownCommands.push(fungenderCommand);

for (const [mainName, reaction] of Object.entries(REACTIONS)) {
  const phrases = reaction.phrases || [];
  // Keep the canonical lowercase literal first: Raganork's commandName()
  // extracts the first alphanumeric token from rawPattern for .info/.menu.
  const alternatives = [
    escapeRegex(mainName),
    caseInsensitiveLiteral(mainName),
    ...reaction.aliases.map(caseInsensitiveLiteral),
    ...phrases.map(caseInsensitiveLiteral),
  ];
  const uniqueAlternatives = [...new Set(alternatives)];
  const pattern = `(?:${uniqueAlternatives.join('|')})(?:\\s+(.*))?$`;
  const aliases = reaction.aliases.join(', ');
  const desc = `Anime ${reaction.category} reaction. Aliases include: ${aliases}.`;
  const usage = `${p}${mainName} [@user] — or reply to a message with ${p}${mainName}.`;

  const registered = Module(
    {
      pattern,
      use: 'fun',
      desc,
      usage,
    },
    async (message, match) => {
      try {
        return await sendReaction(message, mainName, reaction);
      } catch (error) {
        console.error(`${PLUGIN_TAG} ${mainName} failed:`, error?.stack || error);
        return message.sendReply(
          `I couldn't complete *${mainName}* this time. The media provider or conversion service may be temporarily unavailable.`,
        );
      }
    },
  );
  ownCommands.push(registered);
}

// The .menu implementation includes every registered pattern, even commands
// marked excludeFromCommands. We therefore register NO hidden alias commands.
// Instead, wrap the existing .info handler so aliases resolve to their main
// command without duplicating anything in .menu or .list.
function installInfoAliasAdapter() {
  const infoCommand = commands.find((cmd) => cmd.pattern && commandName(cmd) === 'info');
  if (!infoCommand || typeof infoCommand.function !== 'function' || infoCommand.function.__animeReactionAliasAdapter) return;

  const original = infoCommand.function;
  const aliasAware = async (message, match) => {
    const requested = normalizeCommandKey(match?.[1] || '');
    const canonical = ALIAS_TO_MAIN.get(requested);
    if (!canonical) return original(message, match);
    const adjustedMatch = Array.from(match || []);
    adjustedMatch[1] = canonical;
    return original(message, adjustedMatch);
  };
  Object.defineProperty(aliasAware, '__animeReactionAliasAdapter', { value: true });
  infoCommand.function = aliasAware;
}

function placeFunCategoryAfterUtility() {
  const existingFun = ownCommands.filter((cmd) => commands.includes(cmd));
  if (!existingFun.length) return;

  // In this Raganork loader, chatbot.js is loaded before commands.js/fancy.js,
  // so the AI category can exist in the registry before Utility is registered.
  // Move the existing AI block as a block, then place FUN directly between the
  // last Utility entry and AI. All commands within each block retain their
  // original order; no existing handler or implementation is changed.
  const existingAi = commands.filter((cmd) => cmd.use === 'ai' && !existingFun.includes(cmd));
  const moving = new Set([...existingFun, ...existingAi]);
  const retained = commands.filter((cmd) => !moving.has(cmd));
  commands.splice(0, commands.length, ...retained);

  const lastUtility = commands.reduce(
    (last, cmd, index) => (cmd.pattern && cmd.use === 'utility' ? index : last),
    -1,
  );
  const insertAt = lastUtility !== -1 ? lastUtility + 1 : commands.length;
  commands.splice(insertAt, 0, ...existingFun, ...existingAi);
}

installInfoAliasAdapter();
placeFunCategoryAfterUtility();

console.log(`${PLUGIN_TAG} loaded ${Object.keys(REACTIONS).length} reactions, .funmedia, .fungender, and ${ALIAS_TO_MAIN.size - Object.keys(REACTIONS).length - 1} aliases/phrases; mode=${getMediaMode()}.`);

// Exported for offline tests and diagnostics; Raganork's plugin loader ignores
// module.exports and uses the Module() registrations above.
module.exports = {
  REACTIONS,
  ALIAS_TO_MAIN,
  normalizeCommandKey,
  getMediaMode,
  getGifukaiActions,
  getReactionPairing,
  genderPreferences,
  getActorJid,
  resolveTarget,
  buildCaption,
  resolveReactionMedia,
  sendReaction,
};
