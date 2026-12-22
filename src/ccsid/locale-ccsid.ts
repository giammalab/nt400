import { getConverter, CcsidError } from './registry';

/**
 * Client language → "most likely" EBCDIC CCSID of the system, as in JT400
 * ExecutionEnvironment.getBestGuessAS400Ccsid(). It is used where the server
 * does not declare a usable CCSID, i.e. in the IBM i messages of the Signon
 * Server replies: they always declare 65535, even though the text is in the
 * CCSID of the system.
 *
 * Table = JT400 ConversionMaps.localeCcsidMap_ (JTOpen 21.0.6); keys in the
 * format of java.util.Locale.toString().
 */
export const LOCALE_CCSID: Readonly<Record<string, number>> = {
  ar: 420, ar_SA: 420, be: 1025, bg: 1025, ca: 284, cht: 937, cht_CN: 937,
  cs: 870, da: 277, de: 273, de_AT_EURO: 1141, de_CH: 500, de_DE: 273,
  de_DE_EURO: 1141, de_LU_EURO: 1141, el: 875, el_GR_EURO: 4971, en: 37,
  en_BE: 500, en_CN: 1388, en_IE_EURO: 1140, en_JP: 1399, en_KR: 1364,
  en_SG: 1388, en_TW: 937, es: 284, es_ES: 284, es_ES_EURO: 1145, et: 1122,
  fi: 278, fi_FI_EURO: 1143, fr: 297, fr_BE: 500, fr_BE_EURO: 1148,
  fr_CA: 37, fr_CH: 500, fr_FR: 297, fr_FR_EURO: 1147, fr_LU_EURO: 1147,
  hr: 870, hu: 870, is: 871, it: 280, it_CH: 500, it_IT_EURO: 1144,
  iw: 424, ja: 1399, ji: 424, ka: 1025, kk: 1025, ko: 1364, ko_KR: 1364,
  lo: 1132, lt: 1112, lv: 1112, mk: 1025, nl: 37, nl_BE: 500,
  nl_BE_EURO: 1148, nl_NL: 37, nl_NL_EURO: 1140, no: 277, pl: 870, pt: 500,
  pt_BR: 37, pt_PT: 37, pt_PT_EURO: 1140, ro: 870, ru: 1025, sh: 870,
  sk: 870, sl: 870, sq: 500, sr: 1025, sv: 278, sv_SE: 278, th: 838,
  th_TH: 838, tr: 1026, uk: 1123, uz: 1025, vi: 1130, zh: 1388,
  zh_CN: 1388, zh_HK: 937, zh_SG: 1388, zh_TW: 937,
};

/** Language codes that java.util.Locale still reports in their old form. */
const JAVA_LEGACY_LANGUAGE: Readonly<Record<string, string>> = { he: 'iw', yi: 'ji', id: 'in' };

/**
 * Language of the process in the format of Locale.toString() (`it-IT` → `it_IT`).
 * The script (`zh-Hant-TW`) is dropped: JT400 reaches the same result by
 * removing the last part of `zh_TW_#Hant`.
 */
export function clientLocale(): string {
  let tag: string;
  try {
    tag = Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return '';
  }
  const parts = tag.split('-');
  const lang  = parts[0].toLowerCase();
  const region = parts.slice(1).find(p => /^([A-Za-z]{2}|\d{3})$/.test(p));
  const javaLang = JAVA_LEGACY_LANGUAGE[lang] ?? lang;
  return region ? `${javaLang}_${region.toUpperCase()}` : javaLang;
}

/**
 * JT400 algorithm: look the language up as it is, then without the last
 * `_...`, as long as something is left; no match → 37.
 */
export function guessCcsidFromLocale(locale: string = clientLocale()): number {
  let key = locale;
  while (key) {
    const ccsid = LOCALE_CCSID[key];
    if (ccsid !== undefined) return ccsid;
    const cut = key.lastIndexOf('_');
    if (cut < 0) break;
    key = key.substring(0, cut);
  }
  return 37;
}

/**
 * CCSID used to decode the Signon Server messages: the one given by the
 * application (`messageCCSID`, like the JT400 property
 * com.ibm.as400.access.AS400.fallbackCCSID) or the guess from the client
 * language. It is resolved BEFORE connecting: a CCSID that nt400 does not
 * support is a CcsidError right away, instead of an unreadable message or of
 * an error that would hide the signon one.
 */
export function resolveMessageCCSID(messageCCSID?: number): number {
  if (messageCCSID !== undefined) {
    getConverter(messageCCSID);                 // CcsidError if not available
    return messageCCSID;
  }
  const locale = clientLocale();
  const ccsid  = guessCcsidFromLocale(locale);
  try {
    getConverter(ccsid);
  } catch (e) {
    if (!(e instanceof CcsidError)) throw e;
    throw new CcsidError(ccsid, e.code,
      `${e.message}. It is the CCSID guessed from the client language (${locale || 'unknown'}) for the ` +
      `signon messages: set the CCSID of the system with the messageCCSID option`);
  }
  return ccsid;
}
