/**
 * The stem of a Russian word — the Snowball Russian stemmer (snowballstem.org/algorithms/russian/stemmer.html), so
 * that the forms of one word are one word on the session start (T-190: «переключение», «переключения» and
 * «переключился» were three words, each with its weight). The word comes folded (lower case, «ё» as «е»); a word with
 * no Cyrillic letters is its own stem.
 */

const VOWELS = 'аеиоуыэюя';
const isVowel = (c: string | undefined): boolean => !!c && VOWELS.includes(c);

/** Endings of a class, longest first: the longest one the word has is the one taken. */
const byLength = (xs: string[]): string[] => [...xs].sort((a, b) => b.length - a.length);

/** Group 1 endings come after «а» or «я» (which stays); group 2 ones after anything. */
const PERFECTIVE_GERUND = { g1: byLength(['в', 'вши', 'вшись']), g2: byLength(['ив', 'ивши', 'ившись', 'ыв', 'ывши', 'ывшись']) };
const ADJECTIVE = byLength(['ее', 'ие', 'ые', 'ое', 'ими', 'ыми', 'ей', 'ий', 'ый', 'ой', 'ем', 'им', 'ым', 'ом', 'его', 'ого', 'ему', 'ому', 'их', 'ых', 'ую', 'юю', 'ая', 'яя', 'ою', 'ею']);
const PARTICIPLE = { g1: byLength(['ем', 'нн', 'вш', 'ющ', 'щ']), g2: byLength(['ивш', 'ывш', 'ующ']) };
const REFLEXIVE = byLength(['ся', 'сь']);
const VERB = {
  g1: byLength(['ла', 'на', 'ете', 'йте', 'ли', 'й', 'л', 'ем', 'н', 'ло', 'но', 'ет', 'ют', 'ны', 'ть', 'ешь', 'нно']),
  g2: byLength(['ила', 'ыла', 'ена', 'ейте', 'уйте', 'ите', 'или', 'ыли', 'ей', 'уй', 'ил', 'ыл', 'им', 'ым', 'ен', 'ило', 'ыло', 'ено', 'ят', 'ует', 'уют', 'ит', 'ыт', 'ены', 'ить', 'ыть', 'ишь', 'ую', 'ю']),
};
const NOUN = byLength(['а', 'ев', 'ов', 'ие', 'ье', 'е', 'иями', 'ями', 'ами', 'еи', 'ии', 'и', 'ией', 'ей', 'ой', 'ий', 'й', 'иям', 'ям', 'ием', 'ем', 'ам', 'ом', 'о', 'у', 'ах', 'иях', 'ях', 'ы', 'ь', 'ию', 'ью', 'ю', 'ия', 'ья', 'я']);
const SUPERLATIVE = byLength(['ейш', 'ейше']);
const DERIVATIONAL = byLength(['ост', 'ость']);

/** The longest of `endings` that `s` ends with; '' — none. */
function ending(s: string, endings: readonly string[]): string {
  return endings.find((e) => s.length >= e.length && s.endsWith(e)) ?? '';
}

/**
 * The longest ending of a class with groups that `s` has; a group 1 one counts only after «а» / «я» inside `s` — when
 * the longest is a group 1 one without it, there is none (as Snowball's `among` does).
 */
function groupEnding(s: string, g: { g1: readonly string[]; g2: readonly string[] }): string {
  const one = ending(s, g.g1);
  const two = ending(s, g.g2);
  if (two.length >= one.length) return two;
  return s.length > one.length && 'ая'.includes(s[s.length - one.length - 1]) ? one : '';
}

/** An adjectival ending: an adjective one, with a participle one before it when there is one. */
function adjectivalEnding(s: string): string {
  const adj = ending(s, ADJECTIVE);
  if (!adj) return '';
  const part = groupEnding(s.slice(0, s.length - adj.length), PARTICIPLE);
  return part + adj;
}

/** Where RV starts (after the first vowel) and where R2 starts — as indexes into `w`. */
function regions(w: string): { rv: number; r2: number } {
  let rv = w.length;
  for (let i = 0; i < w.length; i++) {
    if (isVowel(w[i])) {
      rv = i + 1;
      break;
    }
  }
  // R1: after the first non-vowel that follows a vowel; R2: the same inside R1
  const after = (from: number): number => {
    for (let i = from + 1; i < w.length; i++) if (!isVowel(w[i]) && isVowel(w[i - 1])) return i + 1;
    return w.length;
  };
  const r1 = after(0);
  return { rv, r2: after(r1) };
}

export function stem(word: string): string {
  if (!/[а-я]/.test(word)) return word;
  const { rv, r2 } = regions(word);
  if (rv >= word.length) return word;
  const head = word.slice(0, rv);
  let s = word.slice(rv);
  const cut = (e: string) => (s = s.slice(0, s.length - e.length));

  // step 1: a perfective gerund; else a reflexive ending, then an adjectival, a verb or a noun one
  const gerund = groupEnding(s, PERFECTIVE_GERUND);
  if (gerund) cut(gerund);
  else {
    cut(ending(s, REFLEXIVE));
    const adjectival = adjectivalEnding(s);
    if (adjectival) cut(adjectival);
    else {
      const verb = groupEnding(s, VERB);
      if (verb) cut(verb);
      else cut(ending(s, NOUN));
    }
  }
  // step 2: a closing «и»
  if (s.endsWith('и')) cut('и');
  // step 3: a derivational ending inside R2
  const der = ending(s, DERIVATIONAL);
  if (der && rv + s.length - der.length >= r2) cut(der);
  // step 4: «нн» → «н»; a superlative ending then «нн» → «н»; else a closing «ь»
  if (s.endsWith('нн')) cut('н');
  else {
    const sup = ending(s, SUPERLATIVE);
    if (sup) {
      cut(sup);
      if (s.endsWith('нн')) cut('н');
    } else if (s.endsWith('ь')) cut('ь');
  }
  return head + s;
}
