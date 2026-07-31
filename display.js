(function () {
  const bgA = document.getElementById('bgA');
  const bgB = document.getElementById('bgB');
  const chipArtA = document.getElementById('chipArtA');
  const chipArtB = document.getElementById('chipArtB');
  const heroArtA = document.getElementById('heroArtA');
  const heroArtB = document.getElementById('heroArtB');
  const chipTitle = document.getElementById('chipTitle');
  const chipArtist = document.getElementById('chipArtist');
  const lyricsWrap = document.getElementById('lyricsWrap');
  const lyricsEl = document.getElementById('lyrics');
  const noLyricsEl = document.getElementById('noLyrics');
  const progressFill = document.getElementById('progressFill');
  const sampler = document.getElementById('colorSampler');
  const heroTitle = document.getElementById('heroTitle');
  const heroArtist = document.getElementById('heroArtist');
  const controls = document.getElementById('controls');
  const btnPrev = document.getElementById('btnPrev');
  const btnNext = document.getElementById('btnNext');
  const btnPlayPause = document.getElementById('btnPlayPause');
  const btnToggleView = document.getElementById('btnToggleView');

  // --- Inline SVG icons (no emoji, anywhere) ---
  const ICON_PLAY = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>';
  const ICON_PAUSE = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5h4v14H6zM14 5h4v14h-4z"/></svg>';
  const ICON_NEXT = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M6 5l8.5 7L6 19V5z"/><rect x="16" y="5" width="2" height="14"/></svg>';
  const ICON_PREV = '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M18 5l-8.5 7L18 19V5z"/><rect x="6" y="5" width="2" height="14"/></svg>';
  const ICON_ART = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L6 20"/></svg>';
  const ICON_LYRICS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><line x1="4" y1="7" x2="20" y2="7"/><line x1="4" y1="12" x2="16" y2="12"/><line x1="4" y1="17" x2="20" y2="17"/></svg>';
  const ICON_SPLIT = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="2"/><line x1="12" y1="4" x2="12" y2="20"/></svg>';

  btnPrev.innerHTML = ICON_PREV;
  btnNext.innerHTML = ICON_NEXT;

  // --- Crossfade helper: swaps between two stacked layers, preloading the
  // new image first so we never flash a half-loaded frame. Used for the
  // backdrop and both art slots, this is the actual fix for "art/bg switch
  // is instant", swapping .src or background-image directly can't be
  // animated by CSS no matter what transition is declared on it. ---
  function makeCrossfader(elA, elB, applyFn) {
    let active = 'A';
    return function crossfadeTo(value) {
      const showEl = active === 'A' ? elB : elA;
      const hideEl = active === 'A' ? elA : elB;
      const loader = new Image();
      const commit = () => {
        applyFn(showEl, value);
        requestAnimationFrame(() => {
          showEl.classList.add('visible');
          hideEl.classList.remove('visible');
        });
        active = active === 'A' ? 'B' : 'A';
      };
      loader.onload = commit;
      loader.onerror = commit; // don't get stuck if the URL 404s
      loader.src = value;
    };
  }

  const crossfadeBg = makeCrossfader(bgA, bgB, (el, url) => { el.style.backgroundImage = `url("${url}")`; });
  const crossfadeChipArt = makeCrossfader(chipArtA, chipArtB, (el, url) => { el.src = url; });
  const crossfadeHeroArt = makeCrossfader(heroArtA, heroArtB, (el, url) => { el.src = url; });

  let lastArtUrl = null;
  let lastTrackKey = null;
  let lines = []; // [{ time, text }]
  let lineEls = [];
  let activeIndex = -1;

  // Interpolation state for 60fps sweep. The poll only fires every 200ms
  // but the karaoke gradient needs to advance every frame. We track wall-clock
  // time at the last poll and the song position at that moment, then compute
  // where we *should* be on any given animation frame.
  let rafLastPollAt = 0;
  let rafLastSongTime = 0;
  let rafPaused = true;

  // --- Romanization: detect script, run the matching table. Korean,
  // Devanagari (Hindi/Marathi/Sanskrit/Nepali), Japanese kana, and Arabic
  // are built. Other scripts would each need their own table the same way.

  function containsHangul(text) { return /[\uAC00-\uD7A3]/.test(text); }
  function containsDevanagari(text) { return /[\u0900-\u097F]/.test(text); }
  function containsKana(text) { return /[\u3040-\u30FF]/.test(text); }
  function containsArabic(text) { return /[\u0600-\u06FF]/.test(text); }

  const HANGUL_INITIALS = ['g', 'kk', 'n', 'd', 'tt', 'r', 'm', 'b', 'pp', 's', 'ss', '', 'j', 'jj', 'ch', 'k', 't', 'p', 'h'];
  const HANGUL_MEDIALS = ['a', 'ae', 'ya', 'yae', 'eo', 'e', 'yeo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we', 'wi', 'yu', 'eu', 'ui', 'i'];
  const HANGUL_FINALS = ['', 'k', 'k', 'k', 'n', 'n', 'n', 't', 'l', 'k', 'm', 'l', 'l', 'l', 'p', 'l', 'm', 'p', 'p', 't', 't', 'ng', 't', 't', 'k', 't', 'p', 't'];

  function romanizeKorean(text) {
    let out = '';
    for (const ch of text) {
      const code = ch.codePointAt(0) - 0xac00;
      if (code >= 0 && code <= 11171) {
        const initial = Math.floor(code / 588);
        const medial = Math.floor((code % 588) / 28);
        const final = code % 28;
        out += HANGUL_INITIALS[initial] + HANGUL_MEDIALS[medial] + HANGUL_FINALS[final];
      } else {
        out += ch;
      }
    }
    return out;
  }

  const DEV_CONSONANTS = {
    'क': 'ka', 'ख': 'kha', 'ग': 'ga', 'घ': 'gha', 'ङ': 'nga',
    'च': 'cha', 'छ': 'chha', 'ज': 'ja', 'झ': 'jha', 'ञ': 'nya',
    'ट': 'ta', 'ठ': 'tha', 'ड': 'da', 'ढ': 'dha', 'ण': 'na',
    'त': 'ta', 'थ': 'tha', 'द': 'da', 'ध': 'dha', 'न': 'na',
    'प': 'pa', 'फ': 'pha', 'ब': 'ba', 'भ': 'bha', 'म': 'ma',
    'य': 'ya', 'र': 'ra', 'ल': 'la', 'व': 'va',
    'श': 'sha', 'ष': 'sha', 'स': 'sa', 'ह': 'ha',
    'ळ': 'la',
    'क़': 'qa', 'ख़': 'kha', 'ग़': 'gha', 'ज़': 'za', 'ड़': 'ra', 'ढ़': 'rha', 'फ़': 'fa',
  };
  const DEV_VOWELS = { 'अ': 'a', 'आ': 'aa', 'इ': 'i', 'ई': 'ii', 'उ': 'u', 'ऊ': 'uu', 'ऋ': 'ri', 'ए': 'e', 'ऐ': 'ai', 'ओ': 'o', 'औ': 'au' };
  const DEV_MATRAS = { 'ा': 'aa', 'ि': 'i', 'ी': 'ii', 'ु': 'u', 'ू': 'uu', 'ृ': 'ri', 'े': 'e', 'ै': 'ai', 'ो': 'o', 'ौ': 'au' };

  function romanizeDevanagari(text) {
    let out = '';
    let pendingConsonant = false;
    for (const ch of text) {
      if (DEV_CONSONANTS[ch]) {
        out += DEV_CONSONANTS[ch];
        pendingConsonant = true;
      } else if (DEV_MATRAS[ch]) {
        if (pendingConsonant) out = out.slice(0, -1);
        out += DEV_MATRAS[ch];
        pendingConsonant = false;
      } else if (ch === '\u094D') {
        if (pendingConsonant) out = out.slice(0, -1);
        pendingConsonant = false;
      } else if (DEV_VOWELS[ch]) {
        out += DEV_VOWELS[ch];
        pendingConsonant = false;
      } else if (ch === '\u0902' || ch === '\u0901') {
        out += 'n';
        pendingConsonant = false;
      } else if (ch === '\u0903') {
        out += 'h';
        pendingConsonant = false;
      } else if (ch === '\u093D') {
        out += "'";
        pendingConsonant = false;
      } else if (ch === '\u0964' || ch === '\u0965') {
        out += '.';
        pendingConsonant = false;
      } else {
        out += ch;
        pendingConsonant = false;
      }
    }
    return out;
  }

  const KANA_MAP = {
    'あ':'a','い':'i','う':'u','え':'e','お':'o',
    'か':'ka','き':'ki','く':'ku','け':'ke','こ':'ko',
    'さ':'sa','し':'shi','す':'su','せ':'se','そ':'so',
    'た':'ta','ち':'chi','つ':'tsu','て':'te','と':'to',
    'な':'na','に':'ni','ぬ':'nu','ね':'ne','の':'no',
    'は':'ha','ひ':'hi','ふ':'fu','へ':'he','ほ':'ho',
    'ま':'ma','み':'mi','む':'mu','め':'me','も':'mo',
    'や':'ya','ゆ':'yu','よ':'yo',
    'ら':'ra','り':'ri','る':'ru','れ':'re','ろ':'ro',
    'わ':'wa','ゐ':'wi','ゑ':'we','を':'wo','ん':'n',
    'が':'ga','ぎ':'gi','ぐ':'gu','げ':'ge','ご':'go',
    'ざ':'za','じ':'ji','ず':'zu','ぜ':'ze','ぞ':'zo',
    'だ':'da','ぢ':'ji','づ':'zu','で':'de','ど':'do',
    'ば':'ba','び':'bi','ぶ':'bu','べ':'be','ぼ':'bo',
    'ぱ':'pa','ぴ':'pi','ぷ':'pu','ぺ':'pe','ぽ':'po',
    'ゔ':'vu','ぁ':'a','ぃ':'i','ぅ':'u','ぇ':'e','ぉ':'o','ゃ':'ya','ゅ':'yu','ょ':'yo',
    'きゃ':'kya','きゅ':'kyu','きょ':'kyo','しゃ':'sha','しゅ':'shu','しょ':'sho',
    'ちゃ':'cha','ちゅ':'chu','ちょ':'cho','にゃ':'nya','にゅ':'nyu','にょ':'nyo',
    'ひゃ':'hya','ひゅ':'hyu','ひょ':'hyo','みゃ':'mya','みゅ':'myu','みょ':'myo',
    'りゃ':'rya','りゅ':'ryu','りょ':'ryo','ぎゃ':'gya','ぎゅ':'gyu','ぎょ':'gyo',
    'じゃ':'ja','じゅ':'ju','じょ':'jo','びゃ':'bya','びゅ':'byu','びょ':'byo',
    'ぴゃ':'pya','ぴゅ':'pyu','ぴょ':'pyo',
    'ア':'a','イ':'i','ウ':'u','エ':'e','オ':'o',
    'カ':'ka','キ':'ki','ク':'ku','ケ':'ke','コ':'ko',
    'サ':'sa','シ':'shi','ス':'su','セ':'se','ソ':'so',
    'タ':'ta','チ':'chi','ツ':'tsu','テ':'te','ト':'to',
    'ナ':'na','ニ':'ni','ヌ':'nu','ネ':'ne','ノ':'no',
    'ハ':'ha','ヒ':'hi','フ':'fu','ヘ':'he','ホ':'ho',
    'マ':'ma','ミ':'mi','ム':'mu','メ':'me','モ':'mo',
    'ヤ':'ya','ユ':'yu','ヨ':'yo',
    'ラ':'ra','リ':'ri','ル':'ru','レ':'re','ロ':'ro',
    'ワ':'wa','ヰ':'wi','ヱ':'we','ヲ':'wo','ン':'n',
    'ガ':'ga','ギ':'gi','グ':'gu','ゲ':'ge','ゴ':'go',
    'ザ':'za','ジ':'ji','ズ':'zu','ゼ':'ze','ゾ':'zo',
    'ダ':'da','ヂ':'ji','ヅ':'zu','デ':'de','ド':'do',
    'バ':'ba','ビ':'bi','ブ':'bu','ベ':'be','ボ':'bo',
    'パ':'pa','ピ':'pi','プ':'pu','ペ':'pe','ポ':'po',
    'ヴ':'vu','ァ':'a','ィ':'i','ゥ':'u','ェ':'e','ォ':'o','ャ':'ya','ュ':'yu','ョ':'yo',
    'キャ':'kya','キュ':'kyu','キョ':'kyo','シャ':'sha','シュ':'shu','ショ':'sho',
    'チャ':'cha','チュ':'chu','チョ':'cho','ニャ':'nya','ニュ':'nyu','ニョ':'nyo',
    'ヒャ':'hya','ヒュ':'hyu','ヒョ':'hyo','ミャ':'mya','ミュ':'myu','ミョ':'myo',
    'リャ':'rya','リュ':'ryu','リョ':'ryo','ギャ':'gya','ギュ':'gyu','ギョ':'gyo',
    'ジャ':'ja','ジュ':'ju','ジョ':'jo','ビャ':'bya','ビュ':'byu','ビョ':'byo',
    'ピャ':'pya','ピュ':'pyu','ピョ':'pyo',
    'ファ':'fa','フィ':'fi','フェ':'fe','フォ':'fo','フュ':'fyu',
    'ヴァ':'va','ヴィ':'vi','ヴェ':'ve','ヴォ':'vo',
    'ティ':'ti','ディ':'di','トゥ':'tu','ドゥ':'du',
    'ウィ':'wi','ウェ':'we','ウォ':'wo','チェ':'che','シェ':'she','ジェ':'je','ツィ':'tsi',
  };

  function romanizeJapanese(text) {
    const chars = Array.from(text);
    let out = '';
    let i = 0;
    while (i < chars.length) {
      const two = chars[i] + (chars[i + 1] || '');
      if (KANA_MAP[two]) { out += KANA_MAP[two]; i += 2; continue; }

      const ch = chars[i];
      if (ch === 'っ' || ch === 'ッ') {
        const lookahead2 = chars[i + 1] + (chars[i + 2] || '');
        const next = KANA_MAP[lookahead2] || KANA_MAP[chars[i + 1]] || '';
        if (next) out += next[0];
        i += 1; continue;
      }
      if (ch === 'ー') {
        out += out.slice(-1);
        i += 1; continue;
      }
      if (KANA_MAP[ch]) { out += KANA_MAP[ch]; i += 1; continue; }

      out += ch; // kanji, punctuation, latin, numbers, left untouched
      i += 1;
    }
    return out;
  }

  const ARABIC_CONSONANTS = {
    // Core Arabic consonants
    'ب':'b','ت':'t','ث':'th','ج':'j','ح':'h','خ':'kh','د':'d','ذ':'dh',
    'ر':'r','ز':'z','س':'s','ش':'sh','ص':'s','ض':'d','ط':'t','ظ':'z',
    'ع':"'",'غ':'gh','ف':'f','ق':'q','ك':'k','ل':'l','م':'m','ن':'n','ه':'h',
    'ة':'h',
    // Urdu-specific letters (superset of Arabic script, different Unicode codepoints).
    // These are the ones most commonly missing in Urdu song lyrics:
    'پ':'p',   // U+067E  peh
    'چ':'ch',  // U+0686  tcheh
    'ژ':'zh',  // U+0698  jeh
    'ٹ':'t',   // U+0679  tteh (retroflex t)
    'ڈ':'d',   // U+0688  ddal (retroflex d)
    'ڑ':'r',   // U+0691  rreh (retroflex r)
    'گ':'g',   // U+06AF  gaf
    'ک':'k',   // U+06A9  keheh (Urdu kaf, most common Urdu k)
    'ہ':'h',   // U+06C1  heh goal (the standard Urdu "h")
    'ھ':'h',   // U+06BE  heh doachashmee (aspiration marker, simplify to h)
    'ں':'n',   // U+06BA  noon ghunna (nasal n, very common in Urdu)
    'ے':'e',   // U+06D2  yeh barree (end-of-word e/ay sound)
    'ؤ':'w',   // U+0624  waw with hamza
    'ئ':'y',   // U+0626  yeh with hamza
  };
  const ARABIC_SEMI = {
    'و': 'w',
    'ي': 'y',   // Arabic yeh (U+064A)
    'ی': 'i',   // U+06CC Farsi/Urdu yeh, very common in Urdu, not in Arabic table
  };
  const ARABIC_ALEF = { 'ا': 'a', 'أ': 'a', 'إ': 'i', 'آ': 'aa', 'ى': 'a' };
  const ARABIC_HAMZA = { 'ء': "'" };
  const ARABIC_DIACRITICS = {
    '\u064E': 'a', '\u0650': 'i', '\u064F': 'u', '\u0652': '',
    '\u064B': 'an', '\u064D': 'in', '\u064C': 'un',
  };
  const ARABIC_SHADDA = '\u0651';

  // High-frequency Urdu words where the pure character-by-character mapping
  // above gives a genuinely wrong result, because و and ی/ے are ambiguous
  // between "consonant" and "vowel" depending on the specific word, and a
  // letter table has no way to know which one applies. These are the words
  // that show up constantly in Urdu song lyrics specifically (pronouns,
  // "hai/hain/nahin", "dil", "pyaar"...), so fixing just this list covers a
  // disproportionate share of real lyric lines. Not exhaustive on purpose,
  // this is a targeted patch for the worst offenders, not a full dictionary.
  const URDU_WORD_EXCEPTIONS = {
    'وہ': 'voh', 'یہ': 'yeh', 'ہے': 'hai', 'ہیں': 'hain', 'ہو': 'ho', 'ہوں': 'hoon',
    'ہوا': 'hua', 'ہوئی': 'hui', 'میں': 'mein', 'نہیں': 'nahin', 'کیا': 'kya',
    'کیوں': 'kyun', 'کوئی': 'koi', 'کچھ': 'kuchh', 'تم': 'tum', 'تمہیں': 'tumhein',
    'تمہارا': 'tumhara', 'تمہاری': 'tumhari', 'ہم': 'hum', 'ہمیں': 'humein',
    'ہمارا': 'hamara', 'دل': 'dil', 'دلوں': 'dilon', 'پیار': 'pyaar',
    'محبت': 'mohabbat', 'زندگی': 'zindagi', 'تو': 'tu', 'سے': 'se', 'کے': 'ke',
    'کی': 'ki', 'کا': 'ka', 'کو': 'ko', 'اور': 'aur', 'ہاں': 'haan', 'نہ': 'na',
    'ہر': 'har', 'جو': 'jo', 'میرا': 'mera', 'میری': 'meri', 'میرے': 'mere',
    'تیرا': 'tera', 'تیری': 'teri', 'تیرے': 'tere', 'اس': 'is', 'اپنا': 'apna',
    'اپنی': 'apni', 'اپنے': 'apne', 'ساتھ': 'saath', 'آنکھوں': 'aankhon',
    'خواب': 'khwaab', 'رات': 'raat', 'دن': 'din', 'وقت': 'waqt', 'دنیا': 'duniya',
    'خدا': 'khuda', 'اللہ': 'allah', 'یار': 'yaar', 'جان': 'jaan', 'بس': 'bas',
    'اب': 'ab', 'پھر': 'phir', 'کہاں': 'kahan', 'یہاں': 'yahan', 'وہاں': 'wahan',
    'کیسے': 'kaise', 'ایسے': 'aise', 'جیسے': 'jaise',
    // Added after testing surfaced these specifically: common words where و
    // is a long "oo" vowel (not the consonant "w") or ی is "ee" mid-word,
    // same ambiguity class as the pronouns above.
    'پھول': 'phool', 'دور': 'door', 'روز': 'roz', 'خوش': 'khush',
    'سوچ': 'soch', 'روح': 'rooh', 'نور': 'noor', 'خوشی': 'khushi',
    'خوبصورت': 'khoobsurat',
  };

  function romanizeArabicWord(word) {
    let out = '';
    let lastConsonant = '';
    for (const ch of word) {
      if (ch === ARABIC_SHADDA) { out += lastConsonant; continue; }
      if (ARABIC_DIACRITICS[ch] !== undefined) { out += ARABIC_DIACRITICS[ch]; continue; }
      if (ARABIC_CONSONANTS[ch]) { out += ARABIC_CONSONANTS[ch]; lastConsonant = ARABIC_CONSONANTS[ch]; continue; }
      if (ARABIC_SEMI[ch]) { out += ARABIC_SEMI[ch]; lastConsonant = ARABIC_SEMI[ch]; continue; }
      if (ARABIC_ALEF[ch]) { out += ARABIC_ALEF[ch]; continue; }
      if (ARABIC_HAMZA[ch]) { out += ARABIC_HAMZA[ch]; continue; }
      out += ch;
    }
    return out;
  }

  function romanizeArabic(text) {
    // Split on whitespace (keeping the whitespace itself so spacing is
    // preserved exactly), strip punctuation off each token so "وہ،" still
    // matches the dictionary entry for "وہ", check the exception list first,
    // and only fall back to the mechanical per-letter version if the word
    // isn't one of the known-ambiguous ones above.
    return text.split(/(\s+)/).map((token) => {
      if (/^\s*$/.test(token)) return token;
      const lead = (token.match(/^[،؟!۔"'\-.,!?;:()]+/) || [''])[0];
      const trail = (token.match(/[،؟!۔"'\-.,!?;:()]+$/) || [''])[0];
      const core = token.slice(lead.length, token.length - trail.length || undefined);
      const roman = URDU_WORD_EXCEPTIONS[core] || romanizeArabicWord(core);
      return lead + roman + trail;
    }).join('');
  }

  function transliterate(text) {
    if (containsHangul(text)) return romanizeKorean(text);
    if (containsDevanagari(text)) return romanizeDevanagari(text);
    if (containsKana(text)) return romanizeJapanese(text);
    if (containsArabic(text)) return romanizeArabic(text);
    return null;
  }

  function parseLRC(lrc) {
    if (!lrc) return [];
    const out = [];
    const re = /\[(\d{2}):(\d{2}(?:\.\d{1,2})?)\]([^\[]*)/g;
    let m;
    while ((m = re.exec(lrc))) {
      const min = parseInt(m[1], 10);
      const sec = parseFloat(m[2]);
      const text = m[3].trim();
      if (text) out.push({ time: min * 60 + sec, text });
    }
    return out.sort((a, b) => a.time - b.time);
  }

  function setAccentFromImage(url) {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const ctx = sampler.getContext('2d');
        ctx.drawImage(img, 0, 0, 20, 20);
        const data = ctx.getImageData(0, 0, 20, 20).data;
        let r = 0, g = 0, b = 0, n = 0;
        for (let i = 0; i < data.length; i += 4) {
          r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
        }
        r = Math.round(r / n); g = Math.round(g / n); b = Math.round(b / n);
        const boost = (c) => Math.min(255, Math.round(c * 1.25 + 30));
        document.documentElement.style.setProperty('--accent', `rgb(${boost(r)}, ${boost(g)}, ${boost(b)})`);
      } catch (e) {
        // tainted canvas, keep default accent, fine
      }
    };
    img.src = url;
  }

  // --- Lyrics: build the DOM once per track, then only toggle classes and
  // move a transform on every tick. Never destroy/recreate a line node,
  // that's what was killing the CSS transitions before. ---

  function buildLyricsDom() {
    lyricsEl.style.transition = 'none';
    lyricsEl.innerHTML = '';
    lineEls = lines.map((line) => {
      const div = document.createElement('div');
      div.className = 'line';

      const main = document.createElement('div');
      main.className = 'main';
      const sweep = document.createElement('span');
      sweep.className = 'sweep';
      sweep.textContent = line.text;
      main.appendChild(sweep);
      div.appendChild(main);

      const roman = transliterate(line.text);
      if (roman) {
        const sub = document.createElement('div');
        sub.className = 'translit';
        sub.textContent = roman;
        div.appendChild(sub);
      }

      lyricsEl.appendChild(div);
      return div;
    });
    activeIndex = -1;
    lyricsEl.style.transform = 'translateY(0px)';
    requestAnimationFrame(() => { lyricsEl.style.transition = ''; });
  }

  function updateScrollPosition() {
    if (activeIndex < 0 || !lineEls[activeIndex]) return;
    const containerHeight = lyricsWrap.clientHeight;
    const activeEl = lineEls[activeIndex];
    const lineCenter = activeEl.offsetTop + activeEl.offsetHeight / 2;
    lyricsEl.style.transform = `translateY(${containerHeight / 2 - lineCenter}px)`;
  }

  function updateActiveLine(currentTime) {
    if (!lines.length) return;
    let idx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].time <= currentTime) idx = i;
      else break;
    }

    if (idx !== activeIndex) {
      activeIndex = idx;
      lineEls.forEach((el, i) => {
        const dist = Math.abs(i - activeIndex);
        el.classList.toggle('active', dist === 0);
        el.classList.toggle('near',   dist === 1);
        el.classList.toggle('near2',  dist === 2);
      });
      updateScrollPosition();
    }
    // sweep is updated in the rAF loop, not here
  }

  function render(state) {
    const art = state.hiResArt || state.artUrl;
    if (art && art !== lastArtUrl) {
      crossfadeBg(art);
      crossfadeChipArt(art);
      crossfadeHeroArt(art);
      setAccentFromImage(art);
      lastArtUrl = art;
    }

    chipTitle.textContent = state.title || 'Open YouTube Music and press play';
    chipArtist.textContent = state.artist || '';
    heroTitle.textContent = state.title || '';
    heroArtist.textContent = state.artist || '';
    btnPlayPause.innerHTML = state.paused ? ICON_PLAY : ICON_PAUSE;

    if (state.duration) {
      progressFill.style.width = `${Math.min(100, (state.currentTime / state.duration) * 100)}%`;
    }

    if (state.trackKey !== lastTrackKey) {
      lastTrackKey = state.trackKey;

      progressFill.style.transition = 'none';
      progressFill.style.width = '0%';
      requestAnimationFrame(() => { progressFill.style.transition = 'width 0.2s linear'; });

      lines = state.lyricsType === 'synced' ? parseLRC(state.lyrics) : [];
      buildLyricsDom();

      if (lines.length) {
        noLyricsEl.hidden = true;
      } else if (state.lyricsType === 'plain') {
        noLyricsEl.hidden = false;
        noLyricsEl.textContent = 'no synced lyrics, found plain lyrics only';
      } else {
        noLyricsEl.hidden = false;
        noLyricsEl.textContent = 'no lyrics found, vibing only';
      }
    }

    updateActiveLine(state.currentTime);

    // Record wall-clock time + song position for the rAF sweep interpolator
    rafLastPollAt = performance.now();
    rafLastSongTime = state.currentTime;
    rafPaused = state.paused;
  }

  // --- 60fps karaoke sweep via requestAnimationFrame interpolation ---
  // Decoupled from the 200ms poll: uses elapsed wall-clock time since the
  // last poll to compute where the song *should* be right now, giving a
  // buttery smooth gradient advance without touching the DOM otherwise.
  function sweepRaf() {
    if (!rafPaused && activeIndex >= 0 && lines.length) {
      const elapsed = (performance.now() - rafLastPollAt) / 1000;
      const interpolated = rafLastSongTime + elapsed;
      const start = lines[activeIndex].time;
      const end = lines[activeIndex + 1] ? lines[activeIndex + 1].time : start + 4;
      const pct = Math.max(0, Math.min(100, ((interpolated - start) / (end - start)) * 100));
      lyricsEl.style.setProperty('--sweep', `${pct}%`);
    }
    requestAnimationFrame(sweepRaf);
  }
  requestAnimationFrame(sweepRaf);

  // --- Poll the background script for state instead of holding a long-lived
  // connection. MV3 kills the background script after ~30s idle; a one-shot
  // message correctly wakes it back up, a persistent port does not. ---
  async function pollState() {
    try {
      const state = await chrome.runtime.sendMessage({ type: 'get-state' });
      if (state) render(state);
    } catch (e) {
      // background script not ready yet, next poll will catch it
    }
  }
  setInterval(pollState, 200);
  pollState();

  function sendControl(action) {
    chrome.runtime.sendMessage({ type: 'control', action }).catch(() => {});
  }

  // --- Controls: show on movement, hide after 5s idle ---
  let idleTimer;
  function showControls() {
    controls.classList.add('visible');
    document.body.classList.remove('idle');
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      controls.classList.remove('visible');
      document.body.classList.add('idle');
    }, 5000);
  }
  document.addEventListener('mousemove', showControls);
  document.addEventListener('mousedown', showControls);
  showControls();

  btnPlayPause.addEventListener('click', () => sendControl('playpause'));
  btnNext.addEventListener('click', () => sendControl('next'));
  btnPrev.addEventListener('click', () => sendControl('prev'));

  // --- View mode: cycles lyrics -> art -> split -> lyrics, persisted ---
  const VIEW_MODES = ['lyrics', 'art', 'split'];
  const ICONS_BY_NEXT_MODE = { lyrics: ICON_LYRICS, art: ICON_ART, split: ICON_SPLIT };
  let currentMode = 'lyrics';

  function applyViewMode(mode) {
    document.body.classList.remove('mode-art', 'mode-split');
    if (mode === 'art') document.body.classList.add('mode-art');
    else if (mode === 'split') document.body.classList.add('mode-split');
    const nextMode = VIEW_MODES[(VIEW_MODES.indexOf(mode) + 1) % VIEW_MODES.length];
    btnToggleView.innerHTML = ICONS_BY_NEXT_MODE[nextMode];
    requestAnimationFrame(updateScrollPosition); // half-width column needs a re-centered scroll position
  }

  chrome.storage.local.get('np_view_mode').then(({ np_view_mode }) => {
    if (VIEW_MODES.includes(np_view_mode)) currentMode = np_view_mode;
    applyViewMode(currentMode);
  });

  btnToggleView.addEventListener('click', () => {
    currentMode = VIEW_MODES[(VIEW_MODES.indexOf(currentMode) + 1) % VIEW_MODES.length];
    chrome.storage.local.set({ np_view_mode: currentMode });
    applyViewMode(currentMode);
  });
})();
