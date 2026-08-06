// Soupz Spin - romanization tables and per-token transliteration.
//
// Extracted verbatim from display.js v0.3. The Korean, Devanagari, kana and
// Arabic/Urdu tables below are hand-curated and are preserved byte for byte -
// in particular URDU_WORD_EXCEPTIONS is deliberately non-exhaustive (it is a
// targeted patch for the highest-frequency ambiguous words in Urdu song
// lyrics, not a dictionary). Do not "complete" it.
//
// The only addition is the per-token entry point at the bottom. Running
// transliteration per word rather than per line means the romanized line has
// the same word indices as the original, so it can sweep in lockstep with the
// main line for free. For Korean, Devanagari and kana the mapping is
// per-character so token boundaries survive untouched, and the Arabic path
// already tokenizes on whitespace.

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


// --- Per-token entry points (the only new code in this file) ---------------

// A single token. Identical to transliterate(), named separately so the intent
// at the call site is explicit.
function transliterateToken(token) {
  return transliterate(token);
}

// Romanizes an array of {text} tokens, preserving index alignment with the
// source tokens. Returns null when nothing in the line needed romanizing, so
// the caller can skip building the second line entirely.
function transliterateTokens(tokens) {
  let any = false;
  const out = tokens.map((t) => {
    const roman = transliterate(t.text);
    if (roman !== null) any = true;
    return roman === null ? t.text : roman;
  });
  return any ? out : null;
}

export {
  containsHangul,
  containsDevanagari,
  containsKana,
  containsArabic,
  romanizeKorean,
  romanizeDevanagari,
  romanizeJapanese,
  romanizeArabic,
  transliterate,
  transliterateToken,
  transliterateTokens,
};
